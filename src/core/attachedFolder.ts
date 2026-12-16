import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readJsonConfig } from './jsoncFile';
import { ensureGitExclude, gitConfirmsIgnored, ATTACHED_EXCLUDE_ENTRIES, type GitIgnoreMode } from './projectGitignore';
import { characterFoldersPath, listedCharacterFolderPaths } from './characterFolders';

// ---------------------------------------------------------------------------
// Attached folder = LOW-FOOTPRINT mode.
//
// The desktop app can point an office character at the USER'S OWN folder (their
// git repo, often one their VS Code Claude Code already runs in). It marks that
// workspace with `.autodev/settings.json` → `attachedFolder: true` (and
// `autodev office` writes the same when ~/.autodev/character-folders.json says
// the character is attached). In that mode, apart from the character's actual
// task work, AutoDev must:
//   - not change tracked files (no AGENTS.md/CLAUDE.md/copilot-instructions
//     ref blocks, no .claude/settings.json hooks/permissions, no .mcp.json /
//     .vscode/mcp.json / opencode.json / .grok/config.toml fan-out, no
//     ~/.claude.json trust/enable for this folder);
//   - not change how the user's own tools behave there (provider config for the
//     LOOP is handed to the loop's processes only: CLI args / env pointing at
//     files under .autodev/, and the hook script ignores events from any process
//     the loop did not start — see LOOP_ROOT_ENV);
//   - never put secrets where git can see them (`.autodev/` is ALWAYS in
//     .git/info/exclude, whatever gitIgnoreMode says).
// The loop's own queue + notes (TODO.md, SOUL.md, DONE.md) live under .autodev/,
// so a pre-existing user TODO.md is never treated as the work queue.
// ---------------------------------------------------------------------------

/**
 * Env marker the `autodev start` loop process sets for itself, and therefore for
 * every provider process it spawns (claude/opencode/copilot/grok inherit it).
 * Value: the workspace root. The generated hook scripts drop events in an
 * attached folder unless this is set to that folder — so the user's own Claude /
 * Copilot sessions there never report to the office.
 */
export const LOOP_ROOT_ENV = 'AUTODEV_LOOP_ROOT';

/** Files under `<root>/.autodev/` that carry the loop's per-process provider config in attached mode. */
export interface AttachedPaths {
  /** claude `--mcp-config` (+ `--strict-mcp-config`) */
  claudeMcp: string;
  /** claude `--settings` (hooks + permissions for the loop's claude only) */
  claudeSettings: string;
  /** claude `--add-dir`: `<dir>/.claude/skills/<slug>/SKILL.md` = AutoDev + office skills, never in the repo */
  claudeAddDir: string;
  /** OPENCODE_CONFIG_DIR (plugins/, AGENTS.md) */
  opencodeDir: string;
  /** OPENCODE_CONFIG (mcp + permission) */
  opencodeConfig: string;
  /** Office skills folded to prose for providers that can't load SKILL.md */
  skillsProse: string;
  /** The app-written key-less office MCP entry (read-only for the CLI) */
  officeMcp: string;
  /** Office-pushed (`mcp_update`) MCP entries — never written into the repo's .mcp.json */
  mcpRemote: string;
  /** Problems the user should see (the app displays it): see core/warnings.ts */
  warnings: string;
}

export function attachedPaths(root: string): AttachedPaths {
  const a = path.join(root, '.autodev');
  return {
    claudeMcp: path.join(a, 'claude-mcp.json'),
    claudeSettings: path.join(a, 'claude-settings.json'),
    claudeAddDir: path.join(a, 'claude'),
    opencodeDir: path.join(a, 'opencode'),
    opencodeConfig: path.join(a, 'opencode', 'opencode.json'),
    skillsProse: path.join(a, 'SKILLS.md'),
    officeMcp: path.join(a, 'office-mcp.json'),
    mcpRemote: path.join(a, 'mcp-remote.json'),
    warnings: path.join(a, 'warnings.json'),
  };
}

/**
 * Env marker for an attached loop: the app and `autodev office` set
 * AUTODEV_ATTACHED=1 on the `autodev start` they spawn for an attached folder
 * (inherited by its provider processes and their mcp-operate bridges), so the
 * process treats its workspace as attached even before / without a readable
 * .autodev/settings.json.
 */
export const ATTACHED_ENV = 'AUTODEV_ATTACHED';

export function attachedByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = String(env[ATTACHED_ENV] ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

// Cached by settings.json mtime+size so hot paths (per-mapping archive reads, the
// file browser) can ask cheaply.
// attached: null = settings.json parses but has no `attachedFolder` (the map decides).
const _cache = new Map<string, { key: string; attached: boolean | null }>();
let _listed: { key: string; paths: Set<string> } | null = null;

function canon(p: string): string {
  let r = path.resolve(p);
  try { r = fs.realpathSync(r); } catch { /* keep lexical */ }
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

/** Is `root` one of the folders ~/.autodev/character-folders.json mentions (current or released)? */
export function isListedCharacterFolder(root: string, file: string = characterFoldersPath()): boolean {
  let key = 'none';
  try { const st = fs.statSync(file); key = `${file}:${st.size}:${st.mtimeMs}`; } catch { return false; }
  if (!_listed || _listed.key !== key) {
    _listed = { key, paths: new Set(listedCharacterFolderPaths(file).map(canon)) };
  }
  return _listed.paths.has(canon(root));
}

/**
 * True when `root` is an attached folder (the user's own project). FAILS CLOSED:
 *  - AUTODEV_ATTACHED=1 in this process's env → attached;
 *  - `.autodev/settings.json` parses → its `attachedFolder` when it has one;
 *    WITHOUT the key (e.g. a team's TRACKED settings.json that AutoDev never
 *    writes — the session-reuse case) → the folder map decides, below;
 *  - settings missing OR unparseable → attached iff the folder is listed in
 *    ~/.autodev/character-folders.json (as a current entry or a released one).
 * The map only ever counts as a POSITIVE match: an unreadable/corrupt map lists
 * nothing, so it never makes a normal folder attached.
 */
export function isAttachedRoot(root: string | null | undefined): boolean {
  if (!root) { return false; }
  if (attachedByEnv()) { return true; }
  const file = path.join(root, '.autodev', 'settings.json');
  let st: fs.Stats | null = null;
  try { st = fs.statSync(file); } catch { _cache.delete(file); }
  if (st) {
    const key = `${st.size}:${st.mtimeMs}`;
    const hit = _cache.get(file);
    if (hit && hit.key === key) {
      if (hit.attached !== null) { return hit.attached; }
    } else {
      const r = readJsonConfig(file);
      if (r.ok) {
        const attached = Object.prototype.hasOwnProperty.call(r.value, 'attachedFolder') ? r.value['attachedFolder'] === true : null;
        _cache.set(file, { key, attached });
        if (attached !== null) { return attached; }
      }
    }
  }
  return isListedCharacterFolder(root);
}

/** Where the loop's notes live (DONE.md archive, SOUL.md): `.autodev/` when attached, else the root. */
export function autodevNotesDir(root: string): string {
  return isAttachedRoot(root) ? path.join(root, '.autodev') : root;
}

/** The agent's identity anchor: `<root>/SOUL.md`, or `<root>/.autodev/SOUL.md` in an attached folder. */
export function soulFilePath(root: string): string {
  return path.join(autodevNotesDir(root), 'SOUL.md');
}

/** Workspace-relative SOUL.md path for prose / file:// refs (forward slashes). */
export function soulRelPath(root: string): string {
  return isAttachedRoot(root) ? '.autodev/SOUL.md' : 'SOUL.md';
}

/**
 * The loop's TODO file: an explicit `todoPath` (resolved against the root), else
 * `.autodev/TODO.md` in an attached folder, else `<root>/TODO.md`.
 */
export function resolveTodoPath(root: string, todoPathSetting?: string | null): string {
  const t = String(todoPathSetting ?? '').trim();
  if (t) { return path.resolve(root, t); }
  return path.join(root, isAttachedRoot(root) ? '.autodev' : '', 'TODO.md');
}

/**
 * Keep AutoDev's files out of git in an attached folder. `.autodev/` (secrets:
 * settings.json, per-process provider configs) is ALWAYS added to
 * .git/info/exclude — even for 'off'. 'gitignore' is treated as 'exclude' (the
 * user's tracked .gitignore is never edited in attached mode). Never throws.
 */
export function ensureAttachedIgnore(root: string, mode: GitIgnoreMode): string[] {
  const added = ensureGitExclude(root, ['.autodev/']);
  if (mode === 'off') { return added; }
  return [...added, ...ensureGitExclude(root, ATTACHED_EXCLUDE_ENTRIES)];
}

/**
 * ensureAttachedIgnore + CONFIRM (via git: nothing under .autodev/ tracked, and
 * .autodev/settings.json ignored) that `.autodev/` really is invisible to git —
 * works for a folder inside a parent repo too. `ok:false` = the caller must not
 * write the agent key there (fail closed).
 */
export function ensureAttachedIgnoreConfirmed(root: string, mode: GitIgnoreMode): { ok: true } | { ok: false; reason: string } {
  ensureAttachedIgnore(root, mode);
  const c = gitConfirmsIgnored(root, '.autodev');
  return c.ok ? { ok: true } : { ok: false, reason: c.reason };
}

/**
 * The absolute `autodev` launcher for an MCP `command` in a per-process config:
 * the app-installed shim (~/.autodev/bin/autodev[.cmd]) when present, else this
 * CLI run by a real node binary, else bare `autodev`. App-only users have no
 * `autodev` on PATH, so a bare command would never start.
 */
export function autodevLauncher(home: string = os.homedir()): { command: string; args: string[] } {
  const shim = path.join(home, '.autodev', 'bin', process.platform === 'win32' ? 'autodev.cmd' : 'autodev');
  try { if (fs.statSync(shim).isFile()) { return { command: shim, args: [] }; } } catch { /* no shim */ }
  const cliJs = path.join(__dirname, '..', 'cli.js');
  const exe = process.execPath;
  if (/^node(js)?(\.exe)?$/i.test(path.basename(exe)) && !process.versions.electron && fs.existsSync(cliJs)) {
    return { command: exe, args: [cliJs] };
  }
  return { command: 'autodev', args: [] };
}

/** Office MCP server names: `pixel-office` and the app's per-agent `pixel-office-<slug>`. */
export function isOfficeMcpName(name: string): boolean {
  return name === 'pixel-office' || name.startsWith('pixel-office-');
}

/**
 * The loop's per-process claude flags in an attached folder (empty otherwise):
 * `--settings` (hooks + permissions), `--mcp-config` + `--strict-mcp-config`
 * (exactly the loop's MCP set — the repo .mcp.json, incl. any user
 * `pixel-office-<slug>` entry, is NOT loaded, so there is one office connection)
 * and `--add-dir` (AutoDev + office skills under .autodev/claude/.claude/skills).
 * Only files that exist are passed, so a missing one never breaks the launch.
 */
export function claudeAttachedArgs(root: string): string[] {
  if (!isAttachedRoot(root)) { return []; }
  const p = attachedPaths(root);
  const out: string[] = [];
  const exists = (f: string): boolean => { try { fs.statSync(f); return true; } catch { return false; } };
  if (exists(p.claudeSettings)) { out.push('--settings', p.claudeSettings); }
  if (exists(p.claudeMcp)) { out.push('--mcp-config', p.claudeMcp, '--strict-mcp-config'); }
  if (exists(path.join(p.claudeAddDir, '.claude', 'skills'))) { out.push('--add-dir', p.claudeAddDir); }
  return out;
}

/** claudeAttachedArgs as a shell fragment (leading space when non-empty). */
export function claudeAttachedShellArgs(root: string): string {
  const a = claudeAttachedArgs(root);
  return a.length ? ' ' + a.map((x) => (x.startsWith('--') ? x : JSON.stringify(x))).join(' ') : '';
}

// ---------------------------------------------------------------------------
// Loop ⇄ the user's own session, for ONE character (mode 'loop' + connectSessions).
//
// The user's own session in an attached folder (e.g. VS Code Claude) reaches the
// office through its key-less `pixel-office-<slug>` .mcp.json entry → an
// `autodev mcp-operate <dir>` bridge. The AutoDev loop's own bridge is told
// apart by LOOP_ROOT_ENV (inherited from `autodev start`). When both run, the
// loop owns the office connection (presence + task/steer delivery; the bridge
// yields — mcp-operate's loopOwnsPresence). Neither side may do that silently:
// the session bridge drops a heartbeat marker so the loop can say so, and the
// bridge tells the user's session in its tool results.
// ---------------------------------------------------------------------------

export function sessionBridgeMarkerPath(root: string): string {
  return path.join(root, '.autodev', 'session-bridge.json');
}

/** Is this process the AutoDev loop's own bridge (vs the user's session bridge)? */
export function isLoopProcess(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!String(env[LOOP_ROOT_ENV] ?? '').trim();
}

/** Session bridge heartbeat (best effort). */
export function writeSessionBridgeMarker(root: string, pid: number = process.pid): void {
  try {
    const f = sessionBridgeMarkerPath(root);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ pid, ts: Date.now() }) + '\n', 'utf8');
  } catch { /* best effort */ }
}

export function clearSessionBridgeMarker(root: string, pid: number = process.pid): void {
  try {
    const f = sessionBridgeMarkerPath(root);
    const cur = JSON.parse(fs.readFileSync(f, 'utf8')) as { pid?: number };
    if (cur.pid === pid) { fs.unlinkSync(f); }
  } catch { /* none */ }
}

/** pid of a live, fresh (≤ 60 s) user-session bridge for this folder, or null. */
export function liveSessionBridge(root: string, now: number = Date.now()): number | null {
  try {
    const cur = JSON.parse(fs.readFileSync(sessionBridgeMarkerPath(root), 'utf8')) as { pid?: number; ts?: number };
    const pid = typeof cur.pid === 'number' ? cur.pid : 0;
    if (pid <= 0 || pid === process.pid || now - (cur.ts ?? 0) > 60_000) { return null; }
    try { process.kill(pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EPERM') { return null; } }
    return pid;
  } catch { return null; }
}

/** What the user's session is told (in a tool result) while the loop owns the connection. */
export function loopOwnsConnectionNotice(loopPid: number): string {
  return `Note from AutoDev: an AutoDev loop (pid ${loopPid}) is also running as this character in this folder and owns its office connection. Office tasks and messages are delivered to that loop, not to this session; this session's office tools keep working. Stop the loop (or set the character to "your own session" in the AutoDev app) if you want this session to receive them.`;
}

/**
 * ACP `mcpServers` for a grok-acp loop in an attached folder: the ONE office
 * entry of the loop's per-process set (`.autodev/claude-mcp.json` →
 * `pixel-office`, written by ConfigManager.syncAttachedMcp) in ACP stdio shape
 * `{ name, command, args, env:[{name,value}] }` — but ONLY when the repo's
 * .mcp.json (which grok reads itself) has no `pixel-office*` entry, so grok
 * ends up with exactly one office connection. [] otherwise / not attached.
 */
export function grokAttachedAcpMcpServers(root: string): Array<{ name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }> {
  if (!isAttachedRoot(root)) { return []; }
  const user = readJsonConfig(path.join(root, '.mcp.json'));
  const userServers = user.ok ? user.value['mcpServers'] : undefined;
  if (userServers && typeof userServers === 'object' && Object.keys(userServers).some(isOfficeMcpName)) { return []; }
  const own = readJsonConfig(attachedPaths(root).claudeMcp);
  const srv = own.ok ? (own.value['mcpServers'] as Record<string, { command?: unknown; args?: unknown; env?: unknown }> | undefined) : undefined;
  const e = srv?.['pixel-office'];
  if (!e || typeof e.command !== 'string' || !e.command) { return []; }
  const env = e.env && typeof e.env === 'object' ? Object.entries(e.env as Record<string, unknown>).map(([name, v]) => ({ name, value: String(v) })) : [];
  return [{ name: 'pixel-office', command: e.command, args: Array.isArray(e.args) ? e.args.map(String) : [], env }];
}
