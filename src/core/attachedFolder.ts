import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readJsonConfig } from './jsoncFile';
import { ensureGitExclude, ATTACHED_EXCLUDE_ENTRIES, type GitIgnoreMode } from './projectGitignore';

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
  };
}

// Cached by settings.json mtime+size so hot paths (per-mapping archive reads, the
// file browser) can ask cheaply.
const _cache = new Map<string, { key: string; attached: boolean }>();

/** True when `<root>/.autodev/settings.json` says `attachedFolder: true`. */
export function isAttachedRoot(root: string | null | undefined): boolean {
  if (!root) { return false; }
  const file = path.join(root, '.autodev', 'settings.json');
  let st: fs.Stats;
  try { st = fs.statSync(file); } catch { _cache.delete(file); return false; }
  const key = `${st.size}:${st.mtimeMs}`;
  const hit = _cache.get(file);
  if (hit && hit.key === key) { return hit.attached; }
  const r = readJsonConfig(file);
  const attached = r.ok && r.value['attachedFolder'] === true;
  _cache.set(file, { key, attached });
  return attached;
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
