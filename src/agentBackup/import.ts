import * as fs from 'fs';
import * as path from 'path';
import { AdmZipArchive } from './archive';
import { writeFileSecure } from '../core/secureFile';
import { ARCHIVE_PATHS, TOP_FOLDER, IDENTITY_KEYS, OPT_IN_KEYS, ROOT_DOCS, WORKSPACE_DIRS } from './layout';
import { isOfficeProtectedPath } from '../core/officeFileGuard';
import { isAttachedRoot } from '../core/attachedFolder';
import { readJsonConfig } from '../core/jsoncFile';
import { SESSION_BACKUP_PROVIDERS } from './sessionProviders';
import { parseManifest } from './manifest';

export interface ImportResult {
  destRoot: string;
  workspaceFiles: number;
  /** Provider id → number of session-trace files restored. */
  restoredByProvider: Record<string, number>;
  manifestRestored: boolean;
}

/**
 * settings.json keys a restore never takes from the archive: identity, opt-in
 * switches, and what makes this machine run something (`mcpServers` is
 * migrated into .mcp.json at loop start; `hooksScope: global` writes ~/.claude).
 */
const LOCAL_KEYS: readonly string[] = [...IDENTITY_KEYS, ...OPT_IN_KEYS, 'mcpServers', 'hooksScope'];

/**
 * Restore an agent backup ZIP into a destination folder and wire up its
 * session state so it resumes there. Mirrors {@link './export'} using the
 * same shared layout (DRY).
 *
 * The workspace `.autodev/` (including `session-state.json`) is restored
 * verbatim, so connected session IDs travel automatically — the per-provider
 * `restore()` calls place the matching traces into each host store.
 */
export async function restoreAgentBackup(zipPath: string, destRoot: string): Promise<ImportResult> {
  const archive = AdmZipArchive.open(zipPath);

  // Reject archives that aren't an agent backup.
  if (!archive.entryPaths().some(p => p.startsWith(`${TOP_FOLDER}/`))) {
    throw new Error('Not an AutoDev agent backup (missing agent-export/ root).');
  }

  // Preserve THIS agent's identity/connection settings across the restore —
  // the backup carries the source agent's settings.json (wsUrl/api_key/slug),
  // which would otherwise hijack this agent's identity.
  // An attached folder is the USER'S OWN project: a restore would overwrite
  // their AGENTS.md / TODO.md / skills with another workspace's — refuse.
  if (isAttachedRoot(destRoot)) {
    throw new Error(`refusing to restore a backup into ${destRoot}: it is an attached folder (the user's own project) — restore into an AutoDev workspace instead`);
  }
  const destSettingsPath = path.join(destRoot, '.autodev', 'settings.json');
  const preservedLocal: Record<string, unknown> = {};
  const cur = readJsonConfig(destSettingsPath);
  if (!cur.ok) {
    // Its identity can't be preserved — never replace an unreadable settings.json.
    throw new Error(`refusing to restore: ${destSettingsPath} does not parse (${cur.error}) — fix it first`);
  }
  // Identity AND opt-in switches: the destination's current values win. A key
  // the destination does not have is dropped, so a backup cannot introduce it.
  for (const k of LOCAL_KEYS) {
    if (cur.value[k] !== undefined) { preservedLocal[k] = cur.value[k]; }
  }
  // Bytes to put back if rewriting the restored file throws. Otherwise a
  // half-applied archive could leave the backup's switches on disk.
  let previousSettings: Buffer | null = null;
  if (cur.exists) {
    try { previousSettings = fs.readFileSync(destSettingsPath); } catch { /* preservedLocal already captured */ }
  }

  // 1. Workspace state + root docs back into the destination folder.
  // Only what export writes (ROOT_DOCS + WORKSPACE_DIRS), and never a file
  // that decides what runs here (.git, hooks, MCP command configs), nor through
  // a symlink out of the workspace. settings.json is rewritten below.
  // CONTROL.md is agent state that travels with the backup (restore itself is
  // opt-in on this computer via exportEnabled).
  const KEEP = new Set(['.autodev/settings.json', '.autodev/CONTROL.md', '.autodev/control.yml']);
  const workspaceFiles = archive.extractDir(ARCHIVE_PATHS.workspace, destRoot, (rel) => {
    const inScope = ROOT_DOCS.includes(rel) || WORKSPACE_DIRS.some((d) => rel.startsWith(d + '/'));
    if (!inScope) { return false; }
    return KEEP.has(rel) || !isOfficeProtectedPath(destRoot, path.join(destRoot, rel));
  });

  // Re-apply the preserved identity onto the restored settings.json.
  // Read JSONC, not only strict JSON. A crafted archive can be comments and
  // trailing commas that JSON.parse rejects; the settings loader would then
  // honor exportEnabled (and the other opt-in switches) left in the extracted
  // file. Unparseable text is dropped. The destination's own keys are written
  // back either way.
  if (fs.existsSync(destSettingsPath)) {
    try {
      const parsed = readJsonConfig(destSettingsPath);
      const restored: Record<string, unknown> = parsed.ok ? { ...parsed.value } : {};
      for (const k of LOCAL_KEYS) { delete restored[k]; }
      Object.assign(restored, preservedLocal);
      fs.mkdirSync(path.dirname(destSettingsPath), { recursive: true });
      // Restored settings.json carries the preserved serverApiKey/wsUrl identity
      // — write owner-only.
      writeFileSecure(destSettingsPath, JSON.stringify(restored, null, 2) + '\n');
    } catch {
      try {
        if (previousSettings) { writeFileSecure(destSettingsPath, previousSettings); }
        else { fs.rmSync(destSettingsPath, { force: true }); }
      } catch { /* the workspace restore already happened; settings stay as they were */ }
    }
  }

  // Start a FRESH provider session. The backup's session-state.json points at the
  // SOURCE agent's live session — resuming it would leak that agent's conversation
  // into this one and kick off a phantom "working" turn. Restore recovers the
  // workspace files; the session starts clean.
  try {
    const sessionState = path.join(destRoot, '.autodev', 'session-state.json');
    if (fs.existsSync(sessionState)) { fs.rmSync(sessionState); }
  } catch { /* best effort */ }

  // 2. Provider session traces into their host stores (Strategy).
  const restoredByProvider: Record<string, number> = {};
  for (const provider of SESSION_BACKUP_PROVIDERS) {
    const n = await provider.restore(destRoot, archive);
    if (n > 0) { restoredByProvider[provider.id] = n; }
  }

  const manifest = parseManifest(archive.readText(ARCHIVE_PATHS.manifest));
  return { destRoot, workspaceFiles, restoredByProvider, manifestRestored: !!manifest };
}

/**
 * Interactive command flow: pick a backup ZIP, pick a destination folder,
 * restore, then offer to open the restored workspace.
 */
