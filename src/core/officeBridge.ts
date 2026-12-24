import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { McpJsonEntry } from './projectMcp';

// How `connect` / the MCP sync launches the office bridge (`pixel-office`).
//
// A bare `autodev` only works when that command stays on PATH after this process
// exits. `npx -y autodev-cli@latest` puts its copy on PATH for the duration of
// the command and then takes it away, so a client later fails with
// `spawn autodev ENOENT`. The same goes for a checkout run via `node cli.js`.
// A global install and the desktop app's `~/.autodev/bin/autodev` shim are real
// installs: clients can spawn `autodev`. A project's `node_modules/.bin` is not:
// npm puts it on PATH only while `npm exec` / `npx <bin>` / an npm script runs.
// Anything else is written as the npx form the desktop app uses for this entry.

export const OFFICE_BRIDGE_LINE_PREFIX = 'Office bridge command:';
export const OFFICE_BRIDGE_NPX_SPEC = 'autodev-cli@latest';

/** Flags this writer itself appends to `mcp-operate` (plus the old `--no-socket`). */
const OUR_FLAGS = new Set([
  '--file-browser', '--git', '--vnc', '--rdp', '--mcp-update', '--skill-update', '--no-socket',
]);

export type OfficeBridgeKind = 'npx' | 'local' | 'global' | 'shim' | 'none';
export type OfficeBridgeForm = 'autodev' | 'npx';

export interface OfficeBridgeProbe {
  root: string;
  /** Capability flags (`--git`, …), without `mcp-operate` or the workspace path. */
  extraArgs?: readonly string[];
  /** Write `.` instead of the absolute root in the npx form (a git-tracked .mcp.json is shared). */
  relativeRoot?: boolean;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** `process.argv[1]` — how this process was started. */
  scriptPath?: string;
}

export interface OfficeBridgeLaunch {
  command: string;
  args: string[];
  form: OfficeBridgeForm;
  /** npx cache, global install, desktop shim, or nothing resolvable. */
  kind: OfficeBridgeKind;
  /** One plain line: `Office bridge command: …`. */
  line: string;
}

/** A TOML basic string (double-quoted, backslash and quotes escaped). */
export function tomlBasicString(s: string): string {
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t') + '"';
}

/**
 * Quote one Windows argv element the way cmd.exe needs it. Safe tokens (including
 * `autodev-cli@latest` and ordinary paths) are left alone; spaces and cmd
 * metacharacters are wrapped. POSIX launchers receive the raw string.
 */
export function quoteWinArg(arg: string): string {
  return /^[A-Za-z0-9_\-.:\\/@=]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '""')}"`;
}

function norm(p: string): string {
  return p.replace(/\\/g, '/');
}

export function isNpxCachePath(p: string): boolean {
  return norm(p).includes('/_npx/');
}

/**
 * A `node_modules/.bin` PATH entry. npm/npx/yarn/pnpm put a project's (and every
 * ancestor's) `node_modules/.bin` on PATH only while `npm exec`, `npx <bin>` or an
 * npm script runs, so an `autodev` found there is gone when a client spawns it.
 * Global installs live in `<prefix>/bin` or `%APPDATA%\npm`, never in `.bin`.
 */
export function isLocalBinDir(dir: string): boolean {
  return /(^|\/)node_modules\/\.bin\/?$/i.test(norm(dir));
}

function sameDir(a: string, b: string, platform: NodeJS.Platform): boolean {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function isShimBasename(file: string, platform: NodeJS.Platform): boolean {
  const base = platform === 'win32' ? path.basename(file).toLowerCase() : path.basename(file);
  return base === 'autodev' || base === 'autodev.cmd' || base === 'autodev.exe';
}

export function isAppShimPath(file: string, home: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!isShimBasename(file, platform)) { return false; }
  const shimDir = path.resolve(home, '.autodev', 'bin');
  if (sameDir(path.dirname(file), shimDir, platform)) { return true; }
  // A PATH entry that itself lives in the npx cache is ephemeral even when
  // the symlink target is the shim. Do not follow it into ~/.autodev/bin.
  if (isNpxCachePath(file)) { return false; }
  try {
    if (sameDir(path.dirname(fs.realpathSync(file)), shimDir, platform)) { return true; }
  } catch { /* not on disk */ }
  return false;
}

function classifyFile(file: string, home: string, platform: NodeJS.Platform): OfficeBridgeKind {
  // The path on PATH is what a later client spawns. An entry inside the npx
  // cache disappears when npx exits, even if its target is the desktop shim.
  // The shim directory itself stays, so it still counts when that is the PATH entry.
  if (isNpxCachePath(file)) { return 'npx'; }
  if (isAppShimPath(file, home, platform)) { return 'shim'; }
  if (isLocalBinDir(path.dirname(file))) { return 'local'; }
  let real = file;
  try { real = fs.realpathSync(file); } catch { /* keep the path we were given */ }
  if (isNpxCachePath(real)) { return 'npx'; }
  return 'global';
}

function scriptKind(script: string | undefined, home: string, platform: NodeJS.Platform): OfficeBridgeKind | null {
  if (!script) { return null; }
  if (isNpxCachePath(script)) { return 'npx'; }
  if (isAppShimPath(script, home, platform)) { return 'shim'; }
  const n = norm(script);
  if (n.includes('/node_modules/autodev-cli/') && !isNpxCachePath(script)) { return 'global'; }
  return null;
}

interface Hit { file: string; kind: OfficeBridgeKind }

/** Every `autodev` on PATH, in PATH order. npx's ephemeral bin is included and tagged. */
export function autodevOnPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): Hit[] {
  const win = platform === 'win32';
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const dirs = String(env[key] ?? '').split(win ? ';' : ':').map((d) => d.trim()).filter(Boolean);
  // The desktop shim and a global install are `autodev`, `autodev.cmd`, or
  // `autodev.exe`. A `.bat` / `.com` of the same name is not this CLI.
  const names = win ? ['autodev.exe', 'autodev.cmd', 'autodev'] : ['autodev'];
  const hits: Hit[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    for (const name of names) {
      const file = path.join(dir, name);
      if (seen.has(file)) { continue; }
      seen.add(file);
      try {
        if (!fs.statSync(file).isFile()) { continue; }
        if (!win) { fs.accessSync(file, fs.constants.X_OK); }
      } catch { continue; }
      hits.push({ file, kind: classifyFile(file, home, platform) });
    }
  }
  return hits;
}

function commandLine(command: string, args: readonly string[]): string {
  return [command, ...args].join(' ');
}

/**
 * The `pixel-office` stdio command for this process.
 * A global install or the desktop shim on PATH → `autodev mcp-operate .`.
 * Otherwise → `npx -y autodev-cli@latest mcp-operate <root>` (`cmd /c npx …` on
 * Windows, arguments unquoted). An `autodev` in a `node_modules/.bin` on PATH is
 * a local or npx copy, not an install.
 */
export function resolveOfficeBridgeLaunch(probe: OfficeBridgeProbe): OfficeBridgeLaunch {
  const platform = probe.platform ?? process.platform;
  const env = probe.env ?? process.env;
  const home = probe.home ?? os.homedir();
  const extra = [...(probe.extraArgs ?? [])];
  const hits = autodevOnPath(env, platform, home);
  const real = hits.find((h) => h.kind === 'shim' || h.kind === 'global');
  if (real) {
    const args = ['mcp-operate', '.', ...extra];
    return {
      command: 'autodev',
      args,
      form: 'autodev',
      kind: real.kind,
      line: `${OFFICE_BRIDGE_LINE_PREFIX} ${commandLine('autodev', args)}`,
    };
  }
  const fromScript = scriptKind(probe.scriptPath, home, platform);
  const kind: OfficeBridgeKind = hits.some((h) => h.kind === 'npx' || h.kind === 'local') || fromScript === 'npx' ? 'npx' : 'none';
  // Windows: `cmd /c npx …`, the form the desktop app writes and Claude Code's docs ask
  // for. Node refuses to spawn a `.cmd` without a shell, and clients quote argv
  // themselves, so the arguments are passed raw (a pre-quoted path arrives with quotes).
  const root = probe.relativeRoot ? '.' : absoluteRoot(probe.root, platform);
  const npxArgs = ['-y', OFFICE_BRIDGE_NPX_SPEC, 'mcp-operate', root, ...extra];
  const command = platform === 'win32' ? 'cmd' : 'npx';
  const args = platform === 'win32' ? ['/c', 'npx', ...npxArgs] : npxArgs;
  return {
    command,
    args,
    form: 'npx',
    kind,
    line: `${OFFICE_BRIDGE_LINE_PREFIX} ${commandLine(command, args)}`,
  };
}

/**
 * Absolute workspace path for the npx form. When the probed platform is
 * Windows, a drive or UNC path is left unchanged so a non-Windows test can
 * pass `C:\…` without `path.resolve` joining it onto the cwd.
 */
function absoluteRoot(root: string, platform: NodeJS.Platform): string {
  if (platform === 'win32' && (/^[A-Za-z]:[\\/]/.test(root) || root.startsWith('\\\\'))) { return root; }
  return path.resolve(root);
}

function unquoteWin(a: string): string {
  if (a.length >= 2 && a.startsWith('"') && a.endsWith('"')) {
    return a.slice(1, -1).replace(/""/g, '"');
  }
  return a;
}

function tailIsOurs(args: string[], root: string): boolean {
  // A missing path is not the `.` or `<root>` we write. Do not resolve a
  // relative name against cwd — that would reclaim whatever happens to match.
  if (args[0] !== 'mcp-operate' || args.length < 2) { return false; }
  const workspace = unquoteWin(args[1] ?? '');
  let pathOk = workspace === '.' || workspace === root;
  if (!pathOk && path.isAbsolute(workspace)) {
    try { pathOk = path.resolve(workspace) === path.resolve(root); } catch { pathOk = false; }
  }
  if (!pathOk) { return false; }
  return args.slice(2).every((a) => OUR_FLAGS.has(a));
}

/**
 * A `pixel-office` row this CLI wrote as a bare `autodev` (or the npx form) and
 * that a later sync may replace. An entry the user tagged `kind: "user"`, one
 * the office pushed, or one with its own env / `--url` / `--key` is theirs.
 */
export function isReclaimableBareBridge(entry: McpJsonEntry | undefined, root: string): boolean {
  if (!entry || entry._meta?.kind === 'user' || entry._meta?.kind === 'builtin' || entry._meta?.from === 'office') {
    return false;
  }
  if (entry.url || (entry.headers && Object.keys(entry.headers).length) || (entry.env && Object.keys(entry.env).length)) {
    return false;
  }
  const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
  // Only the bare command we write (`autodev`, `npx`, plus `.cmd`/`.exe`).
  // An absolute path such as `~/.autodev/bin/autodev` is someone else's row.
  const rawCmd = String(entry.command || '').trim();
  if (!rawCmd || /[/\\]/.test(rawCmd)) { return false; }
  const base = rawCmd.toLowerCase().replace(/\.(cmd|exe)$/i, '');
  if (base === 'autodev') { return tailIsOurs(args, root); }
  if (base === 'cmd' && /^\/c$/i.test(args[0] ?? '') && /^npx(\.cmd)?$/i.test(args[1] ?? '')) {
    return isReclaimableBareBridge({ command: 'npx', args: args.slice(2) }, root);
  }
  if (base === 'npx') {
    if (args[0] !== '-y' || args[1] !== OFFICE_BRIDGE_NPX_SPEC || args[2] !== 'mcp-operate') { return false; }
    return tailIsOurs(['mcp-operate', ...args.slice(3)], root);
  }
  return false;
}

/** The `[mcp_servers.<name>]` command/args lines, escaped the way the grok writer escapes them. */
export function officeBridgeTomlBlock(name: string, launch: { command: string; args: readonly string[] }): string {
  const key = /^[A-Za-z0-9_-]+$/.test(name) ? name : tomlBasicString(name);
  return [
    `[mcp_servers.${key}]`,
    `command = ${tomlBasicString(launch.command)}`,
    `args = [${launch.args.map((a) => tomlBasicString(a)).join(', ')}]`,
  ].join('\n');
}
