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
  + '.git (at any depth), .autodev/settings.json, .autodev/consent.json, .claude/settings.json, '
  + '.claude/settings.local.json, .vscode/tasks.json, or .vscode/settings.json, including through a symlink.';

export const MCP_COMMAND_REFUSED =
  'Refusing to change .mcp.json: that would add or change a command (stdio) server or headersHelper. Edit it on this computer.';

/** Workspace-relative files the office must not create, replace, or remove. */
const PROTECTED_FILES = [
  '.autodev/settings.json',
  '.autodev/consent.json',
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.vscode/tasks.json',
  '.vscode/settings.json',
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
  try { return fs.realpathSync(absPath); } catch { /* missing, broken, or a loop */ }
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
  try { realRoot = fs.realpathSync(root); } catch { realRoot = path.resolve(root); }
  const realAbs = resolveForGuard(path.resolve(absPath));
  const rel = path.relative(realRoot, realAbs);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { rel: foldRel(rel, platform), escaped: rel !== '' };
  }
  return { rel: foldRel(rel, platform), escaped: false };
}

function isProtectedRel(rel: string): boolean {
  if (!rel) { return false; }
  if (rel.split('/').includes('.git')) { return true; }
  return PROTECTED_FILES.includes(rel);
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
export function officeMutationRefusal(root: string, absPath: string, content?: string, platform: string = process.platform): string | null {
  const { rel, escaped } = relativeToRoot(root, absPath, platform);
  if (escaped || isProtectedRel(rel)) { return OFFICE_PATH_REFUSED; }
  if (rel.split('/').pop() !== '.mcp.json' || content === undefined) { return null; }
  let before = '';
  try { before = fs.readFileSync(absPath, 'utf8'); } catch { /* new file, or a directory */ }
  return mcpStdioOrHelperChanged(before, content) ? MCP_COMMAND_REFUSED : null;
}
