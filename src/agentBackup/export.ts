import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AdmZipArchive, Archive } from './archive';
import { ARCHIVE_PATHS, IDENTITY_KEYS, OPT_IN_KEYS, ROOT_DOCS, WORKSPACE_DIRS } from './layout';
import { isAttachedRoot } from '../core/attachedFolder';
import { parseJsonConfigText } from '../core/jsoncFile';
import { SESSION_BACKUP_PROVIDERS } from './sessionProviders';
import { ProviderManifestEntry, SessionManifest, readSessionState } from './manifest';

/**
 * Add the workspace `.autodev/` tree to the archive, but with `settings.json`
 * SANITIZED — the raw file holds the live WS auth token + endpoint (IDENTITY_KEYS)
 * written at connect time, and a backup ZIP is uploaded off-VM and served by the
 * download endpoint. Shipping the token would let anyone who fetches the export
 * connect AS the agent. Opt-in switches (OPT_IN_KEYS) are stripped too: a restore
 * must not turn them on. Every other `.autodev` file is added verbatim so
 * workspace-state portability is preserved. Symlinks are skipped (walk uses
 * isFile), which also avoids following a link out of the tree.
 */
function addSanitizedAutodev(root: string, archive: Archive): void {
  const srcDir = path.join(root, '.autodev');
  if (!fs.existsSync(srcDir)) { return; }
  const archiveBase = `${ARCHIVE_PATHS.workspace}/.autodev`;
  const walk = (absDir: string, relDir: string): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const abs = path.join(absDir, e.name);
      const rel = relDir ? `${relDir}/${e.name}` : e.name;
      if (e.isDirectory()) { walk(abs, rel); continue; }
      if (!e.isFile()) { continue; }
      // Skip the disposable graph snapshot cache — it is fully regenerable from
      // graph.jsonl (the source of truth, which IS backed up) and just bloats the
      // archive. The restored store full-replays graph.jsonl and re-snapshots later.
      if (rel === 'graph/graph.snapshot.json') { continue; }
      if (rel === 'settings.json') {
        archive.addBuffer(`${archiveBase}/settings.json`, sanitizeSettings(abs));
      } else {
        archive.addFile(abs, `${archiveBase}/${rel}`);
      }
    }
  };
  walk(srcDir, '');
}

/** Read settings.json and return it with all IDENTITY_KEYS stripped. Fails
 *  closed: an unreadable/malformed file yields an empty object rather than
 *  shipping the raw (token-bearing) contents. */
function sanitizeSettings(absPath: string): Buffer {
  let obj: Record<string, unknown> = {};
  try {
    // settings.json is JSONC. A comment must not make this fail open and ship
    // the raw file (it holds the WS token). Unparseable → empty object.
    const parsed = parseJsonConfigText(fs.readFileSync(absPath, 'utf8'));
    if (parsed.ok) { obj = { ...parsed.value }; }
  } catch { obj = {}; }
  for (const k of IDENTITY_KEYS) { delete obj[k]; }
  for (const k of OPT_IN_KEYS) { delete obj[k]; }
  return Buffer.from(JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

/**
 * Capture the `memory` MCP server's knowledge graph. @modelcontextprotocol/server-memory
 * stores it as `memory.jsonl` (legacy `memory.json`) BESIDE its own installed
 * package — under the npx cache (~/.npm/_npx/<hash>/…/dist), NOT the workspace —
 * so the sanitized `.autodev` walk never sees it. Collect it into the archive
 * under `.autodev/memories/` so a backup preserves the agent's long-term memory.
 * Best-effort: any missing store is silently skipped.
 */
function addMemoryStore(archive: Archive): void {
  const npxRoots = [
    process.env.npm_config_cache ? path.join(process.env.npm_config_cache, '_npx') : '',
    path.join(os.homedir(), '.npm', '_npx'),
  ].filter(Boolean);
  const seen = new Set<string>();
  for (const npxRoot of npxRoots) {
    let hashes: string[];
    try { hashes = fs.readdirSync(npxRoot); } catch { continue; }
    for (const h of hashes) {
      const dir = path.join(npxRoot, h, 'node_modules', '@modelcontextprotocol', 'server-memory', 'dist');
      for (const name of ['memory.jsonl', 'memory.json']) {
        const abs = path.join(dir, name);
        if (seen.has(abs)) { continue; }
        try { if (!fs.statSync(abs).isFile()) { continue; } } catch { continue; }
        seen.add(abs);
        archive.addFile(abs, `${ARCHIVE_PATHS.workspace}/.autodev/memories/${name}`);
      }
    }
  }
}

export interface ExportResult {
  destPath: string;
  /** Provider ids for which real traces were captured. */
  capturedProviders: string[];
  /** Per-provider manifest entries (portability, discovered IDs, etc.). */
  providers: Record<string, ProviderManifestEntry>;
}

/**
 * Pure (vscode-free) core: build and write the agent backup ZIP.
 * Called both by the VS Code command (with a dialog-chosen path) and directly
 * from the CLI (with a CLI-supplied path).
 */
export async function createAgentBackup(root: string, destPath: string): Promise<ExportResult> {
  // An attached folder is the USER'S OWN project: a backup would upload their
  // AGENTS.md / CLAUDE.md / TODO.md / skills off the machine — refuse.
  if (isAttachedRoot(root)) {
    throw new Error(`refusing to export ${root}: it is an attached folder (the user's own project) — its files are never uploaded`);
  }
  const archive = AdmZipArchive.create();

  // Workspace state directories (single source of truth in layout). The
  // `.autodev` tree is added via a sanitizing walk that strips the agent's WS
  // auth token from settings.json before it can leave the VM.
  for (const rel of WORKSPACE_DIRS) {
    if (rel === '.autodev') {
      addSanitizedAutodev(root, archive);
    } else {
      archive.addDir(path.join(root, rel), `${ARCHIVE_PATHS.workspace}/${rel}`);
    }
  }

  // The memory MCP graph lives outside the workspace (npx cache) — capture it
  // explicitly so long-term agent memory survives a backup/restore.
  addMemoryStore(archive);

  // Root-level agent docs.
  for (const f of ROOT_DOCS) {
    archive.addFile(path.join(root, f), `${ARCHIVE_PATHS.workspace}/${f}`);
  }

  // Provider session traces (Strategy — one entry per provider family).
  const sessionState = readSessionState(root);
  const providers: Record<string, ProviderManifestEntry> = {};
  const capturedProviders: string[] = [];
  for (const provider of SESSION_BACKUP_PROVIDERS) {
    const result = await provider.collect(root, archive);
    const connected: Record<string, string | null> = {};
    for (const key of provider.sessionStateKeys) {
      connected[key] = sessionState[key] ?? null;
    }
    providers[provider.id] = {
      portability: provider.portability,
      note: provider.note,
      discoveredSessionIds: result.discoveredIds,
      connectedSessionIds: connected,
      tracesCaptured: result.tracesCaptured,
    };
    if (result.tracesCaptured) { capturedProviders.push(provider.id); }
  }

  // Session-ID manifest (per-provider, honest portability tags).
  const manifest: SessionManifest = {
    exportedAt: new Date().toISOString(),
    workspaceRoot: root,
    providers,
  };
  archive.addBuffer(ARCHIVE_PATHS.manifest, Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
  archive.write(destPath);

  return { destPath, capturedProviders, providers };
}

/**
 * VS Code command handler: show a save dialog then call {@link createAgentBackup}.
 * Imports `vscode` lazily so this module stays loadable outside the extension host.
 */
