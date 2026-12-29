import * as fs from 'fs';
import * as path from 'path';
import { parseJsonConfigText } from './jsoncFile';

// ---------------------------------------------------------------------------
// officeFileGuard — paths the office file browser must not create or change.
//
// `write` / `delete` / `rename` / `mkdir` already refuse the consent file.
// They also refuse, after resolving symlinks:
//   - `.git` at any depth inside the workspace (hooks, config, the gitdir file);
//   - the settings files that decide what runs here or what the office may do;
//   - a `.mcp.json` edit that adds or changes a stdio `command` server
//     (command / args / env) or `headersHelper`.
// An http(s) server whose command and headersHelper are untouched can still
// be edited. Ordinary source files can still be edited.
// ---------------------------------------------------------------------------

export const OFFICE_PATH_REFUSED =
  'Refusing to change this path. The file browser will not write, rename, delete, or create '
  + '.git (at any depth), the settings, hook, MCP and verify files that decide what runs here '
  + '(.autodev/settings.json, .autodev/consent.json, .autodev/CONTROL.md, .autodev/claude-settings.json, '
  + '.claude/settings.json, .vscode/tasks.json, .vscode/mcp.json, opencode.json, and the like), '
  + 'or a folder that holds one, including through a symlink.';

export const MCP_COMMAND_REFUSED =
  'Refusing to change .mcp.json: that would add or change a command (stdio) server or headersHelper. Edit it on this computer.';

/**
 * Workspace-relative files the office must not create, replace, or remove.
 * Each one decides what runs here: settings and gates, hooks, MCP command
 * servers for every provider the CLI configures (core/mcpConfigFiles), and the
 * verify commands of the verify_and_keep gate (run through a shell).
 */
const PROTECTED_FILES = [
  '.autodev/settings.json',
  '.autodev/consent.json',
  '.autodev/CONTROL.md',
  '.autodev/control.yml', // read before CONTROL.md (core/controlSpec)
  '.autodev/claude-settings.json',
  '.autodev/claude-mcp.json',
  '.autodev/office-mcp.json',
  '.autodev/mcp-remote.json',
  '.autodev/copilot-mcp.json',
  '.autodev/opencode/opencode.json',
  '.autodev/opencode/opencode.jsonc',
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.vscode/tasks.json',
  '.vscode/settings.json',
  '.vscode/mcp.json',
  '.cursor/mcp.json',
  '.github/copilot/settings.json',
  '.github/copilot/settings.local.json',
  '.grok/config.toml',
  'opencode.json',
  'opencode.jsonc',
  '.opencode.json',
  '.opencode/opencode.json',
  '.opencode/opencode.jsonc',
];

/**
 * Folders whose every file is code something here runs by itself: opencode
 * plugins and custom tools (project dir, and OPENCODE_CONFIG_DIR of an
 * attached loop), and the hook scripts every Claude/Copilot hook runs with
 * node (hooksManager keeps a file whose marker says the same or a newer
 * revision, so a write there would persist).
 */
const PROTECTED_DIRS = [
  '.opencode/plugins',
  '.opencode/plugin',
  '.opencode/tools',
  '.opencode/tool',
  '.autodev/opencode/plugins',
  '.autodev/opencode/plugin',
  '.autodev/opencode/tools',
  '.autodev/opencode/tool',
  '.autodev/scripts',
];

function foldRel(rel: string, platform: string): string {
  return rel.normalize('NFKC').split(/[\\/]+/)
    .filter((s) => s !== '' && s !== '.' && s !== '..')
    .map((seg) => {
      let s = seg.normalize('NFKC');
      if (platform !== 'linux') { s = s.replace(/[. ]+$/, '').toLowerCase(); }
      return s;
    })
    .join('/');
}

/** Follow the leaf and every ancestor symlink. Broken links are read, not skipped. */
function resolveForGuard(absPath: string, depth = 0): string {
  if (depth > 40) { return absPath; }
  // Native realpath: on Windows it expands 8.3 short names (`AUTODE~1`).
  try { return fs.realpathSync.native(absPath); } catch { /* missing, broken, or a loop */ }
  try {
    if (fs.lstatSync(absPath).isSymbolicLink()) {
      let target = fs.readlinkSync(absPath);
      if (!path.isAbsolute(target)) { target = path.resolve(path.dirname(absPath), target); }
      return resolveForGuard(target, depth + 1);
    }
  } catch { /* leaf does not exist yet */ }
  const parent = path.dirname(absPath);
  if (parent === absPath) { return absPath; }
  return path.join(resolveForGuard(parent, depth + 1), path.basename(absPath));
}

function relativeToRoot(root: string, absPath: string, platform: string): { rel: string; escaped: boolean } {
  let realRoot: string;
  try { realRoot = fs.realpathSync.native(root); } catch { realRoot = path.resolve(root); }
  const realAbs = resolveForGuard(path.resolve(absPath));
  const rel = path.relative(realRoot, realAbs);
  if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    return { rel: foldRel(rel, platform), escaped: rel !== '' };
  }
  return { rel: foldRel(rel, platform), escaped: false };
}

/** Compare with the lists above: case-folded the same way as `rel` off Linux. */
function listed(platform: string): { files: string[]; dirs: string[] } {
  const f = (x: string): string => (platform === 'linux' ? x : x.toLowerCase());
  return {
    files: PROTECTED_FILES.map(f),
    dirs: PROTECTED_DIRS.map(f),
  };
}

/**
 * `wholeTree` is set for delete and rename: those act on a folder's contents
 * too, so a folder that holds a protected file (`.claude`, `.autodev`) is
 * protected. Otherwise `mv staging .claude` would create .claude/settings.json.
 */
function isProtectedRel(rel: string, platform: string, wholeTree: boolean): boolean {
  if (!rel) { return false; }
  const parts = rel.split('/');
  if (parts.includes('.git')) { return true; }
  const { files, dirs } = listed(platform);
  if (files.includes(rel)) { return true; }
  if (dirs.some((d) => rel === d || rel.startsWith(d + '/'))) { return true; }
  if (wholeTree && [...files, ...dirs].some((p) => p.startsWith(rel + '/'))) { return true; }
  return false;
}

interface McpEntry {
  command?: unknown;
  args?: unknown;
  env?: unknown;
  headersHelper?: unknown;
}

function mcpServers(text: string): Record<string, McpEntry> | null {
  if (!text.trim()) { return {}; }
  const parsed = parseJsonConfigText(text);
  if (!parsed.ok) { return null; }
  const raw = parsed.value['mcpServers'];
  if (raw === undefined) { return {}; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return null; }
  return raw as Record<string, McpEntry>;
}

function entryFingerprint(entry: McpEntry | undefined): string {
  const e = entry ?? {};
  return JSON.stringify({
    command: e.command ?? null,
    args: e.args ?? null,
    env: e.env ?? null,
    headersHelper: e.headersHelper ?? null,
  });
}

function touchesStdio(entry: McpEntry | undefined): boolean {
  return !!entry && (entry.command !== undefined || entry.headersHelper !== undefined);
}

/**
 * True when `afterText` adds or changes a stdio command server (its command,
 * args, or env) or a headersHelper, compared with `beforeText`. Unparseable
 * new text that mentions either name fails closed. Removing a stdio server
 * counts as a change so one write cannot swap the command.
 */
export function mcpStdioOrHelperChanged(beforeText: string, afterText: string): boolean {
  const after = mcpServers(afterText);
  if (after === null) { return /headersHelper|["']command["']/i.test(afterText); }
  const before = mcpServers(beforeText) ?? {};
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const name of names) {
    const was = before[name];
    const now = after[name];
    if (!touchesStdio(was) && !touchesStdio(now)) { continue; }
    if (entryFingerprint(was) !== entryFingerprint(now)) { return true; }
  }
  return false;
}

/** True when `absPath` is a `.mcp.json` inside the workspace (symlinks resolved). */
export function isMcpConfigPath(root: string, absPath: string, platform: string = process.platform): boolean {
  const { rel, escaped } = relativeToRoot(root, absPath, platform);
  return !escaped && rel.split('/').pop() === '.mcp.json';
}

/**
 * Why this mutating file-browser action is refused, or null.
 * `content` is the new file text for a write, or the bytes being renamed onto
 * a `.mcp.json`. Omit it for delete and mkdir.
 */
export function officeMutationRefusal(
  root: string, absPath: string, content?: string, platform: string = process.platform,
  opts: { wholeTree?: boolean } = {},
): string | null {
  const { rel, escaped } = relativeToRoot(root, absPath, platform);
  if (escaped || isProtectedRel(rel, platform, opts.wholeTree === true)) { return OFFICE_PATH_REFUSED; }
  if (rel.split('/').pop() !== '.mcp.json' || content === undefined) { return null; }
  let before = '';
  try { before = fs.readFileSync(absPath, 'utf8'); } catch { /* new file, or a directory */ }
  return mcpStdioOrHelperChanged(before, content) ? MCP_COMMAND_REFUSED : null;
}

/**
 * True when `absPath` is outside `root` or is one of the protected paths
 * above (symlinks resolved). Used by backup restore: an archive must not
 * write what the office file browser may not.
 */
export function isOfficeProtectedPath(root: string, absPath: string, platform: string = process.platform): boolean {
  const { rel, escaped } = relativeToRoot(root, absPath, platform);
  return escaped || isProtectedRel(rel, platform, false) || rel.split('/').pop() === '.mcp.json';
}
