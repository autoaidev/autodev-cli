// ---------------------------------------------------------------------------
// Public entry point: `require('autodev-cli/mcp-doctor')` (package.json
// "exports" subpath), also `autodev mcp doctor [--json] [--repair] [path]`.
//
// Checks that the AutoDev MCP entries of a workspace (and every `npx` entry next
// to them) will really start:
//   - what `npx … autodev-cli@<spec>` runs: npx's own install of it under
//     `<npm cache>/_npx/<hash>/` (broken = a partial install; npx then silently
//     runs whatever `autodev` is on PATH), or a stale copy;
//   - an older global `autodev` on PATH that npx falls back to;
//   - the entry's launcher with `--version`, compared with the CLI version its
//     arguments need (MIN_CLI_VERSIONS);
//   - node / npx on PATH;
//   - how long each npx server takes to answer `initialize`, and what Claude
//     Code itself logged about starting them (CONNECT_TIMEOUT) and its timeout.
// `--repair` deletes ONLY incomplete autodev-cli installs inside the user's own
// npx cache, then checks again. It never touches a global install (it prints the
// command for that) and never edits an MCP config.
//
// Nothing secret is printed: commands are shown masked (`--key ***`), entry env
// values are passed to the probes but never echoed, and any text a probe prints
// is scrubbed. AutoDev's own office bridge (`mcp-operate`) is never started as a
// probe — a second bridge takes the workspace's office connection over from the
// running one — so its start time is measured with `--version` instead.
//
// Stable contract (MCP_DOCTOR_API): the names exported here and the JSON shape of
// DoctorReport; the CLI internals behind them may move.
// ---------------------------------------------------------------------------

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CLI_VERSION } from './version';
import { runsAutodev } from './core/projectMcp';
import { loadWorkspaceMcpEntries, type StdioMcpEntry } from './core/mcpConfigFiles';
import {
  defaultNpmCache, inspectNpxInstall, isRemovableAutodevInstall, listNpxInstalls,
  npmSpecName, npmSpecRange, npxCacheHash, parseNpxArgs, type NpxCall, type NpxInstall,
} from './core/npxCache';
import {
  claudeMcpTimeout, claudePathKey, readClaudeMcpLogs, RECOMMENDED_MCP_TIMEOUT_MS,
  type ClaudeMcpLogSummary, type ClaudeMcpTimeout,
} from './core/claudeMcpLogs';
import { maskSettingValueRaw, redactSecrets, redactUrl } from './core/redactSecrets';
import { killProcessTree } from './core/killProcessTree';

/** Bumped only on a breaking change to this module's exports or the report shape. */
export const MCP_DOCTOR_API = 1;

/**
 * The first PUBLISHED autodev-cli version that accepts each `mcp-operate` argument
 * our writers emit (checked against the npm tarballs: 1.4.49 and 1.4.87–1.4.92 were
 * never published). An older CLI stops with `error: unknown option '<arg>'`.
 */
export const MIN_CLI_VERSIONS: ReadonlyArray<{ arg: string; since: string }> = [
  { arg: 'mcp-operate', since: '1.4.16' },
  { arg: '--url', since: '1.4.16' },
  { arg: '--key', since: '1.4.16' },
  { arg: '--no-socket', since: '1.4.17' },
  { arg: '--file-browser', since: '1.4.50' },
  { arg: '--git', since: '1.4.50' },
  { arg: '--vnc', since: '1.4.50' },
  { arg: '--rdp', since: '1.4.50' },
  { arg: '--mcp-update', since: '1.4.50' },
  { arg: '--http-port', since: '1.4.93' },
  { arg: '--http-host', since: '1.4.93' },
  { arg: '--skill-update', since: '1.4.93' },
  { arg: '--no-worker', since: '1.9.2' },
];

/** The oldest Node.js the CLI runs on (package.json engines). */
export const MIN_NODE_MAJOR = 18;

export type DoctorStatus = 'ok' | 'warn' | 'error';

export interface DoctorFinding {
  status: DoctorStatus;
  /** Plain-language reason. */
  reason: string;
  /** What to do about it. */
  fix?: string;
  /** The exact command to run, when there is one. */
  command?: string;
  /** `--repair` fixes this one. */
  repairable?: boolean;
}

export interface DoctorStart {
  /** `initialize` = time to answer the MCP handshake; `version` = time to print `--version` (AutoDev's bridge). */
  probe: 'initialize' | 'version';
  ms: number | null;
  result: 'ok' | 'timeout' | 'failed' | 'skipped';
}

export interface DoctorEntry {
  name: string;
  /** Config files (workspace-relative) that carry this exact entry. */
  files: string[];
  clients: string[];
  kind: 'autodev' | 'npx';
  /** The command line, secrets masked. */
  command: string;
  /** The npx package spec, e.g. `autodev-cli@latest`. */
  package?: string;
  /** AutoDev entries: the CLI version their arguments need. */
  needs?: { version: string; because: string[] };
  /** AutoDev entries: what `--version` printed, and where that CLI came from. */
  runs?: { version: string | null; from: string | null };
  /** npx entries: npx's install for this exact spec. */
  npxCache?: { dir: string; state: 'ok' | 'broken' | 'absent'; version: string | null; missing: string[]; repairable: boolean };
  start?: DoctorStart;
  /** What Claude Code logged about starting this server here. */
  claude?: ClaudeMcpLogSummary;
  status: DoctorStatus;
  findings: DoctorFinding[];
}

export interface DoctorReport {
  api: number;
  /** The autodev-cli that ran the check. */
  doctorVersion: string;
  workspace: string;
  status: DoctorStatus;
  checkedAt: string;
  node: { path: string | null; version: string | null };
  npx: { path: string | null; version: string | null };
  npmCache: string | null;
  /** The `autodev` a bare name resolves to on PATH (npx's fallback). */
  autodevOnPath: { path: string; version: string | null; writable: boolean } | null;
  /** Every npx install of autodev-cli; `stale` = older than these entries need. */
  npxInstalls: Array<NpxInstall & { repairable: boolean; stale: boolean }>;
  claude: { timeout: ClaudeMcpTimeout; logs: ClaudeMcpLogSummary[] };
  entries: DoctorEntry[];
  /** Findings not tied to one entry (node, npx, the global autodev, Claude's timeout). */
  findings: DoctorFinding[];
  skipped: { remote: number; other: number; unreadable: Array<{ rel: string; error: string }> };
  /** After `--repair`: the npx folders that were deleted. */
  repaired?: string[];
}

export interface DoctorOptions {
  /** Environment for PATH lookups and probes (default process.env). */
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  /** npm cache folder (default: npm_config_cache, then `npm config get cache`). */
  npmCache?: string;
  /** Per-probe timeout in ms (default 60000). */
  timeoutMs?: number;
  /** Spawn each AutoDev entry's launcher with `--version` (default true). */
  versionProbe?: boolean;
  /** Time each npx server's `initialize` (default true). */
  startProbe?: boolean;
  /** For tests: "now" in ms. */
  now?: number;
}

/** Thrown for a bad workspace argument; the message is safe to show. */
export class McpDoctorError extends Error {
  constructor(message: string) { super(message); this.name = 'McpDoctorError'; }
}

// ── small helpers ──────────────────────────────────────────────────────────

/** -1 / 0 / 1 on the numeric x.y.z part (a pre-release tag is ignored). */
export function compareVersions(a: string, b: string): number {
  const p = (v: string): number[] => (/(\d+)\.(\d+)\.(\d+)/.exec(v) ?? ['', '0', '0', '0']).slice(1, 4).map(Number);
  const x = p(a); const y = p(b);
  for (let i = 0; i < 3; i++) { if (x[i]! !== y[i]!) { return x[i]! < y[i]! ? -1 : 1; } }
  return 0;
}

/** The newest `since` among the MIN_CLI_VERSIONS args in `cliArgs` (null: none known). */
export function requiredCliVersion(cliArgs: readonly string[]): { version: string; because: string[] } | null {
  let version: string | null = null;
  const because: string[] = [];
  for (const { arg, since } of MIN_CLI_VERSIONS) {
    const used = arg.startsWith('-')
      ? cliArgs.some((a) => a === arg || a.startsWith(arg + '='))
      : cliArgs[0] === arg;
    if (!used) { continue; }
    because.push(arg);
    if (!version || compareVersions(since, version) > 0) { version = since; }
  }
  return version ? { version, because: because.filter((a) => MIN_CLI_VERSIONS.find((m) => m.arg === a)!.since === version) } : null;
}

const worst = (xs: readonly DoctorStatus[]): DoctorStatus => xs.includes('error') ? 'error' : xs.includes('warn') ? 'warn' : 'ok';

function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith('AUTODEV_') || k === 'ELECTRON_RUN_AS_NODE') { continue; }
    out[k] = v;
  }
  return out;
}

function pathKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
}

/** Resolve a bare command on PATH (strict: only the env's PATH, PATHEXT on Windows). */
export function whichOnPath(bin: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | null {
  const win = platform === 'win32';
  if (/[\\/]/.test(bin)) { try { return fs.statSync(bin).isFile() ? bin : null; } catch { return null; } }
  const dirs = String(env[pathKey(env)] ?? '').split(win ? ';' : ':').map((d) => d.trim()).filter(Boolean);
  // Windows: PATHEXT first — Node's folder also holds an extension-less `npx` shell script.
  const exts = win ? [...String(env['PATHEXT'] || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean), ''] : [''];
  for (const d of dirs) {
    for (const ext of exts) {
      const f = path.join(d, bin + ext);
      try {
        if (!fs.statSync(f).isFile()) { continue; }
        if (!win) { fs.accessSync(f, fs.constants.X_OK); }
        return f;
      } catch { /* next */ }
    }
  }
  return null;
}

function parseVersion(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const m = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(line.trim());
    if (m) { return m[1]!; }
  }
  return null;
}

const SECRETISH = /(?:agt_|pat_|sk-)[A-Za-z0-9._-]{6,}|Bearer\s+\S+/i;

/** Values in an entry that must never be printed: env values, and args that are or follow a secret. */
function entrySecrets(e: StdioMcpEntry): string[] {
  const out: string[] = [];
  for (const v of Object.values(e.env)) { if (v && v.length >= 4) { out.push(v); } }
  const masked = maskSettingValueRaw('args', e.args) as unknown[];
  e.args.forEach((a, i) => { if (masked[i] !== a || SECRETISH.test(a)) { out.push(a); const eq = a.indexOf('='); if (eq > 0) { out.push(a.slice(eq + 1)); } } });
  return out.filter((s) => s.length >= 4);
}

const TOKEN_SHAPE = /\b(agt_|pat_)[A-Za-z0-9._-]{6,}/g;

function scrub(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of [...new Set(secrets)].sort((a, b) => b.length - a.length)) { out = out.split(s).join('***'); }
  return redactSecrets(redactUrl(out)).replace(TOKEN_SHAPE, '$1***');
}

/** The command line for display, with secrets masked. */
export function maskedCommandLine(command: string, args: readonly string[]): string {
  return (maskSettingValueRaw('args', [command, ...args]) as unknown[])
    .map((a) => { const s = redactSecrets(redactUrl(String(a))).replace(TOKEN_SHAPE, '$1***'); return /\s/.test(s) ? JSON.stringify(s) : s; })
    .join(' ');
}

// ── probes ─────────────────────────────────────────────────────────────────

interface ProbeResult { code: number | null; stdout: string; stderr: string; ms: number; timedOut: boolean; spawnError?: string; answered?: unknown }

function quoteWin(a: string): string { return /^[A-Za-z0-9_\-.:\\/@=]+$/.test(a) ? a : `"${a.replace(/"/g, '""')}"`; }

/**
 * Run `argv` once with a timeout and reap its whole tree. With `stdinLine` the
 * line is written to its stdin and the probe ends at the first stdout JSON-RPC
 * line whose id is `answerId` (an MCP initialize handshake).
 */
function runProbe(argv: string[], o: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; platform: NodeJS.Platform; stdinLine?: string; answerId?: string }): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const win = o.platform === 'win32';
    const [cmd, ...args] = argv;
    const needsShell = win && !/\.(exe|com)$/i.test(cmd!);
    let child: ReturnType<typeof spawn>;
    try {
      child = needsShell
        ? spawn([cmd!, ...args].map(quoteWin).join(' '), [], { cwd: o.cwd, env: o.env, shell: true, windowsHide: true, stdio: [o.stdinLine ? 'pipe' : 'ignore', 'pipe', 'pipe'] })
        : spawn(cmd!, args, { cwd: o.cwd, env: o.env, windowsHide: true, detached: !win, stdio: [o.stdinLine ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: null, stdout: '', stderr: '', ms: Date.now() - t0, timedOut: false, spawnError: (e as Error).message });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (r: Omit<ProbeResult, 'stdout' | 'stderr' | 'ms'> & { ms?: number }): void => {
      if (settled) { return; }
      settled = true;
      clearTimeout(timer);
      const ms = r.ms ?? Date.now() - t0;
      try { child.stdin?.end(); } catch { /* gone */ }
      if (child.pid) { try { killProcessTree(child.pid); } catch { /* best effort */ } }
      resolve({ ...r, ms, stdout, stderr });
    };
    const timer = setTimeout(() => finish({ code: null, timedOut: true }), o.timeoutMs);
    child.on('error', (e) => finish({ code: null, timedOut: false, spawnError: e.message }));
    child.on('close', (code) => finish({ code, timedOut: false }));
    child.stderr?.on('data', (b: Buffer) => { stderr = (stderr + b.toString('utf8')).slice(-16_384); });
    child.stdout?.on('data', (b: Buffer) => {
      stdout = (stdout + b.toString('utf8')).slice(-65_536);
      if (!o.answerId) { return; }
      for (const line of stdout.split('\n')) {
        if (!line.includes(o.answerId)) { continue; }
        try {
          const m = JSON.parse(line) as { id?: unknown };
          if (m.id === o.answerId) { finish({ code: null, timedOut: false, answered: m }); return; }
        } catch { /* partial line */ }
      }
    });
    child.stdin?.on('error', () => { /* reported by close */ });
    if (o.stdinLine) { child.stdin?.write(o.stdinLine + '\n'); }
  });
}

/** Last meaningful stderr/stdout line of a failed probe, secrets scrubbed. */
function failureText(r: ProbeResult, secrets: readonly string[]): string {
  if (r.spawnError) { return scrub(r.spawnError, secrets).slice(0, 200); }
  const lines = `${r.stderr}\n${r.stdout}`.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^npm (warn|notice)/i.test(l));
  const pick = lines.find((l) => /^error\b|unknown option|not found|ENOENT|EACCES|Cannot find/i.test(l)) ?? lines[lines.length - 1] ?? `exit code ${r.code}`;
  return scrub(pick, secrets).slice(0, 200);
}

// ── launch shape ───────────────────────────────────────────────────────────

interface Launch {
  /** `cmd /c` (Windows) in front of the real launcher. */
  wrapper: string[];
  runner: string;
  runnerArgs: string[];
  npx: NpxCall | null;
  /** Arguments after the launcher (what the CLI / server receives). */
  cliArgs: string[];
  /** argv that runs the same launcher with `--version`. */
  versionArgv: string[];
}

function launchOf(command: string, args: string[]): Launch {
  const base = (s: string): string => path.basename(s).toLowerCase().replace(/\.(cmd|exe|bat)$/, '');
  let wrapper: string[] = [];
  let runner = command;
  let runnerArgs = args;
  if (base(command) === 'cmd' && /^\/[cs]$/i.test(args[0] ?? '')) {
    const ci = args.findIndex((a) => /^\/c$/i.test(a));
    if (ci >= 0 && args[ci + 1]) { wrapper = [command, ...args.slice(0, ci + 1)]; runner = args[ci + 1]!; runnerArgs = args.slice(ci + 2); }
  }
  const b = base(runner);
  let npx: NpxCall | null = null;
  let prefix: string[] = [];
  let cliArgs = runnerArgs;
  if (b === 'npx') {
    npx = parseNpxArgs(runnerArgs);
    if (npx) { prefix = npx.launcher; cliArgs = npx.rest; }
  } else if ((b === 'node' || b === 'nodejs') && /\.[cm]?js$/i.test(runnerArgs[0] ?? '')) {
    prefix = [runnerArgs[0]!]; cliArgs = runnerArgs.slice(1);
  }
  return { wrapper, runner, runnerArgs, npx, cliArgs, versionArgv: [...wrapper, runner, ...prefix, '--version'] };
}

// ── the check ──────────────────────────────────────────────────────────────

interface Ctx {
  root: string;
  env: NodeJS.ProcessEnv;
  home: string;
  platform: NodeJS.Platform;
  timeoutMs: number;
  now: number;
}

async function npmCacheDir(ctx: Ctx, given?: string): Promise<string | null> {
  if (given) { return given; }
  const fromEnv = ctx.env['npm_config_cache'] || ctx.env['NPM_CONFIG_CACHE'];
  if (fromEnv) { return fromEnv; }
  const npm = whichOnPath('npm', ctx.env, ctx.platform);
  if (npm) {
    const r = await runProbe([npm, 'config', 'get', 'cache'], { cwd: ctx.root, env: ctx.env, timeoutMs: Math.min(ctx.timeoutMs, 15_000), platform: ctx.platform });
    const line = r.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (r.code === 0 && line && path.isAbsolute(line)) { return line; }
  }
  return defaultNpmCache(ctx.env, ctx.platform, ctx.home);
}

async function binVersion(ctx: Ctx, bin: string | null): Promise<string | null> {
  if (!bin) { return null; }
  const r = await runProbe([bin, '--version'], { cwd: ctx.root, env: ctx.env, timeoutMs: Math.min(ctx.timeoutMs, 15_000), platform: ctx.platform });
  return r.code === 0 ? parseVersion(r.stdout) : null;
}

/** The autodev-cli package behind an `autodev` on PATH (npm's symlink, or the Windows .cmd shim's folder). */
function autodevPackageOf(bin: string): string | null {
  const candidates: string[] = [];
  try { candidates.push(path.dirname(path.dirname(fs.realpathSync(bin)))); } catch { /* not resolvable */ }
  candidates.push(path.join(path.dirname(bin), 'node_modules', 'autodev-cli'));
  candidates.push(path.join(path.dirname(bin), '..', 'lib', 'node_modules', 'autodev-cli'));
  for (const c of candidates) {
    try {
      const pj = JSON.parse(fs.readFileSync(path.join(c, 'package.json'), 'utf8')) as { name?: string };
      if (pj.name === 'autodev-cli') { return c; }
    } catch { /* next */ }
  }
  return null;
}

async function autodevOnPath(ctx: Ctx): Promise<DoctorReport['autodevOnPath']> {
  const bin = whichOnPath('autodev', ctx.env, ctx.platform);
  if (!bin) { return null; }
  const pkg = autodevPackageOf(bin);
  let version: string | null = null;
  if (pkg) { try { version = (JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')) as { version?: string }).version ?? null; } catch { /* spawn below */ } }
  if (!version) { version = await binVersion(ctx, bin); }
  let writable = false;
  try { fs.accessSync(pkg ?? path.dirname(bin), fs.constants.W_OK); writable = true; } catch { writable = false; }
  return { path: bin, version, writable };
}

function globalFix(ctx: Ctx, g: NonNullable<DoctorReport['autodevOnPath']>): { fix: string; command: string } {
  const shim = /[\\/]\.autodev[\\/]bin[\\/]autodev(\.cmd)?$/i.test(g.path);
  if (shim) { return { fix: 'It is the AutoDev app\'s launcher: update and restart the AutoDev app, which refreshes it.', command: '' }; }
  const sudo = !g.writable && ctx.platform !== 'win32' ? 'sudo ' : '';
  return {
    fix: `Update it, or remove it if you don't use it: \`${sudo}npm rm -g autodev-cli\`. AutoDev never changes a global install for you.`,
    command: `${sudo}npm i -g autodev-cli@latest`,
  };
}

function rel(ctx: Ctx, p: string): string {
  const h = ctx.home;
  return h && (p === h || p.startsWith(h + path.sep)) ? '~' + p.slice(h.length) : p;
}

function secs(ms: number): string { return ms >= 10_000 ? `${Math.round(ms / 1000)}s` : `${(ms / 1000).toFixed(1)}s`; }

function claudeTimeoutFix(timeout: ClaudeMcpTimeout, pkg?: string): string {
  const raise = timeout.effectiveMs < RECOMMENDED_MCP_TIMEOUT_MS
    ? `Give MCP servers longer to start: add "env": {"MCP_TIMEOUT": "${RECOMMENDED_MCP_TIMEOUT_MS}"} to ~/.claude/settings.json (your user settings — Claude Code ignores MCP_TIMEOUT in a project's .claude/settings files), then reload the window. `
    : '';
  const bin = pkg && !/^autodev-cli\b/.test(pkg)
    ? `Or install the server once (npm i -g ${npmSpecName(pkg)}) and point the entry at the installed command, so it starts without npx.`
    : 'Or start fewer copies at once (other MCP clients in the same window start their own).';
  return raise + bin;
}

function claudeLogFinding(name: string, s: ClaudeMcpLogSummary, timeout: ClaudeMcpTimeout, ctx: Ctx, pkg?: string): DoctorFinding | null {
  if (!s.timeouts || !s.lastTimeoutAt) { return null; }
  const at = Date.parse(s.lastTimeoutAt);
  if (Number.isFinite(at) && ctx.now - at > 3 * 24 * 3600_000) { return null; }
  const limit = s.timeoutMs ? secs(s.timeoutMs) : 'the time';
  const when = s.lastTimeoutAt.replace('T', ' ').slice(0, 16);
  const later = s.last === 'connected' ? ` Its latest start connected${s.lastConnectMs !== null ? ` (in ${secs(s.lastConnectMs)})` : ''}.` : '';
  return {
    status: 'warn',
    reason: `Claude Code gave “${name}” ${limit} to start and it didn't answer in time (CONNECT_TIMEOUT, ${when} UTC; ${s.timeouts} of the last ${s.attempts} starts). The machine was busy or npx was slow.${later}`,
    fix: claudeTimeoutFix(timeout, pkg),
  };
}

interface Group { entry: StdioMcpEntry; files: string[]; clients: string[] }

function groupEntries(entries: StdioMcpEntry[]): Group[] {
  const byKey = new Map<string, Group>();
  for (const e of entries) {
    const key = JSON.stringify([e.name, e.command, e.args, Object.entries(e.env).sort()]);
    const g = byKey.get(key);
    if (g) { if (!g.files.includes(e.rel)) { g.files.push(e.rel); } if (!g.clients.includes(e.client)) { g.clients.push(e.client); } }
    else { byKey.set(key, { entry: e, files: [e.rel], clients: [e.client] }); }
  }
  return [...byKey.values()];
}

/** Run the check for one workspace. Never writes anything. */
export async function runMcpDoctor(workspace: string, opts: DoctorOptions = {}): Promise<DoctorReport> {
  if (typeof workspace !== 'string' || !workspace) { throw new McpDoctorError('no workspace folder given'); }
  const root = path.resolve(workspace);
  try { if (!fs.statSync(root).isDirectory()) { throw new Error('x'); } } catch { throw new McpDoctorError(`not a folder: ${root}`); }
  const env = cleanEnv(opts.env ?? process.env);
  const ctx: Ctx = {
    root, env, home: opts.home ?? os.homedir(), platform: opts.platform ?? process.platform,
    timeoutMs: opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 60_000, now: opts.now ?? Date.now(),
  };
  const versionProbe = opts.versionProbe !== false;
  const startProbe = opts.startProbe !== false;
  const findings: DoctorFinding[] = [];

  const loaded = loadWorkspaceMcpEntries(root);
  const groups = groupEntries(loaded.entries);
  const mine = groups.filter((g) => runsAutodev(g.entry.command, g.entry.args) || !!launchOf(g.entry.command, g.entry.args).npx);
  const other = groups.length - mine.length;

  const nodePath = whichOnPath('node', env, ctx.platform);
  const npxPath = whichOnPath('npx', env, ctx.platform);
  const nodeVersion = await binVersion(ctx, nodePath);
  const npxVersion = await binVersion(ctx, npxPath);
  const npmCache = await npmCacheDir(ctx, opts.npmCache);
  const global = await autodevOnPath(ctx);
  const timeout = claudeMcpTimeout(root, { env, home: ctx.home, platform: ctx.platform });
  const logs = readClaudeMcpLogs(root, { env, home: ctx.home, platform: ctx.platform, now: ctx.now });

  const needsNode = mine.some((g) => { const l = launchOf(g.entry.command, g.entry.args); return !!l.npx || /^node(js)?(\.exe)?$/i.test(path.basename(l.runner)); });
  if (needsNode && !nodePath) {
    findings.push({ status: 'error', reason: 'Node.js (`node`) is not on PATH, so the npx/node MCP servers here can\'t start.', fix: `Install Node.js ${MIN_NODE_MAJOR} or newer (it includes npx), then restart the editor.` });
  } else if (needsNode && nodeVersion && Number(nodeVersion.split('.')[0]) < MIN_NODE_MAJOR) {
    findings.push({ status: 'error', reason: `Node.js ${nodeVersion} on PATH is too old (AutoDev needs ${MIN_NODE_MAJOR} or newer).`, fix: `Install Node.js ${MIN_NODE_MAJOR} or newer, then restart the editor.` });
  }
  if (mine.some((g) => !!launchOf(g.entry.command, g.entry.args).npx) && !npxPath && nodePath) {
    findings.push({ status: 'error', reason: '`npx` is not on PATH, so the npx MCP servers here can\'t start.', fix: 'Reinstall Node.js (npx ships with npm), then restart the editor.' });
  }

  const entries: DoctorEntry[] = [];
  const autodevHashes: string[] = [];
  const versionCache = new Map<string, ProbeResult>();
  let maxNeeded: string | null = null;

  for (const g of mine) {
    const e = g.entry;
    const secrets = entrySecrets(e);
    const l = launchOf(e.command, e.args);
    const isAutodev = runsAutodev(e.command, e.args);
    const probeEnv: NodeJS.ProcessEnv = { ...env, ...e.env };
    const envKey = JSON.stringify(Object.entries(e.env).sort());
    const out: DoctorEntry = {
      name: e.name, files: g.files, clients: g.clients, kind: isAutodev ? 'autodev' : 'npx',
      command: maskedCommandLine(e.command, e.args), status: 'ok', findings: [],
    };
    const spec = l.npx?.packages.find((p) => npmSpecName(p) === 'autodev-cli') ?? l.npx?.packages[0];
    if (spec) { out.package = spec; }
    const pkgName = spec ? npmSpecName(spec) : null;
    const hash = l.npx ? npxCacheHash(l.npx.packages) : null;
    if (hash && pkgName === 'autodev-cli') { autodevHashes.push(hash); }
    const claudeLog = logs.find((s) => s.server === claudePathKey(e.name));
    if (claudeLog) { out.claude = claudeLog; }

    if (l.npx && !npxPath) {
      out.findings.push({ status: 'error', reason: 'It is started with npx, which is not on PATH.' });
    }

    // What it really runs (AutoDev): the launcher with --version.
    let ran: string | null = null;
    let versionResult: ProbeResult | null = null;
    if (isAutodev) {
      const needs = requiredCliVersion(l.cliArgs);
      if (needs) {
        out.needs = needs;
        if (!maxNeeded || compareVersions(needs.version, maxNeeded) > 0) { maxNeeded = needs.version; }
      }
      if (versionProbe && !(l.npx && !npxPath)) {
        const key = JSON.stringify(l.versionArgv) + envKey;
        versionResult = versionCache.get(key) ?? await runProbe(l.versionArgv, { cwd: root, env: probeEnv, timeoutMs: ctx.timeoutMs, platform: ctx.platform });
        versionCache.set(key, versionResult);
        ran = versionResult.code === 0 ? parseVersion(versionResult.stdout) : null;
        out.start = { probe: 'version', ms: versionResult.timedOut ? null : versionResult.ms, result: versionResult.timedOut ? 'timeout' : ran ? 'ok' : 'failed' };
      }
    }

    // npx's own install for this exact spec (read after the probe, which may have refreshed it).
    let install: NpxInstall | null = null;
    if (hash && npmCache && pkgName) {
      const dir = path.join(npmCache, '_npx', hash);
      if (fs.existsSync(dir)) { install = inspectNpxInstall(dir, pkgName, ctx.platform); }
      out.npxCache = install
        ? { dir: install.dir, state: install.state, version: install.version, missing: install.missing, repairable: isRemovableAutodevInstall(install, npmCache, autodevHashes) }
        : { dir, state: 'absent', version: null, missing: [], repairable: false };
    }

    if (install?.state === 'broken') {
      const what = install.missing.slice(0, 3).join(', ') + (install.missing.length > 3 ? `, +${install.missing.length - 3} more` : '');
      if (pkgName === 'autodev-cli') {
        const fallback = global
          ? `the autodev on PATH instead (autodev-cli ${global.version ?? '?'} at ${rel(ctx, global.path)})`
          : 'nothing (there is no autodev on PATH), so the server fails to start';
        out.findings.push({
          status: 'error',
          reason: `npx's copy of autodev-cli in ${rel(ctx, install.dir)} is incomplete (missing ${what}) — probably an interrupted first start. npx doesn't notice and runs ${fallback}.`,
          fix: out.npxCache?.repairable ? 'Run the repair: it deletes only that folder, and npx downloads a fresh copy on the next start.' : `Delete that folder; npx downloads a fresh copy on the next start.`,
          command: out.npxCache?.repairable ? `autodev mcp doctor --repair ${JSON.stringify(root)}` : undefined,
          repairable: out.npxCache?.repairable,
        });
      } else {
        out.findings.push({
          status: 'error',
          reason: `npx's copy of ${pkgName} in ${rel(ctx, install.dir)} is incomplete (missing ${what}), so npx may fail to start it or run another copy.`,
          fix: 'Delete that folder; npx downloads a fresh copy on the next start. (The repair only deletes autodev-cli folders.)',
          command: ctx.platform === 'win32' ? `rmdir /s /q "${install.dir}"` : `rm -rf ${JSON.stringify(install.dir)}`,
        });
      }
    }

    if (isAutodev) {
      const needs = out.needs;
      if (versionResult) {
        if (versionResult.timedOut) {
          out.findings.push({
            status: 'warn',
            reason: `It didn't answer \`--version\` within ${secs(ctx.timeoutMs)}${l.npx ? ' (npx may still be downloading autodev-cli, or the network is slow)' : ''}.`,
            fix: 'Run the command below in a terminal to see what it does.',
            command: maskedCommandLine(l.versionArgv[0]!, l.versionArgv.slice(1)),
          });
        } else if (!ran) {
          out.findings.push({
            status: 'error',
            reason: `It doesn't start: ${failureText(versionResult, secrets)}.`,
            fix: l.npx ? 'Check node/npx below; if npx itself fails, run the command below in a terminal.' : 'Check that the command exists and runs.',
            command: maskedCommandLine(l.versionArgv[0]!, l.versionArgv.slice(1)),
          });
        }
      }
      let from: string | null = null;
      if (ran) {
        if (install?.state === 'ok' && install.version === ran) { from = `npx cache ${rel(ctx, install.dir)}`; }
        else if (global && global.version === ran && (install?.state === 'broken' || !l.npx)) { from = rel(ctx, global.path); }
        else if (!l.npx) { from = rel(ctx, whichOnPath(l.runner, env, ctx.platform) ?? l.runner); }
      }
      if (versionResult) { out.runs = { version: ran, from }; }
      if (ran && needs && compareVersions(ran, needs.version) < 0) {
        const viaGlobal = !!global && global.version === ran && (!l.npx || install?.state !== 'ok');
        const fix = install?.state === 'broken'
          ? undefined // the broken-install finding above already says what to do
          : viaGlobal ? globalFix(ctx, global!) : undefined;
        out.findings.push({
          status: 'error',
          reason: `It runs autodev-cli ${ran}${from ? ` (${from})` : ''}, but its arguments need ${needs.version} or newer (${needs.because.join(', ')}), so it stops with “unknown option”.`,
          ...(fix ? { fix: fix.fix, command: fix.command || undefined } : {}),
          ...(!fix && l.npx && install?.state !== 'broken' && spec && npmSpecRange(spec) && npmSpecRange(spec) !== 'latest'
            ? { fix: `The entry pins ${spec}; change it to autodev-cli@latest.` } : {}),
        });
      } else if (!ran && install?.state === 'ok' && needs && install.version && compareVersions(install.version, needs.version) < 0) {
        out.findings.push({
          status: 'warn',
          reason: `npx's cached copy is autodev-cli ${install.version}, older than the ${needs.version} this entry needs. npx updates it on the next start when it can reach the npm registry.`,
        });
      }
    } else if (startProbe && l.npx && npxPath) {
      // Generic npx server: time the MCP initialize handshake.
      const id = 'autodev-doctor';
      const init = JSON.stringify({ jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'autodev-mcp-doctor', version: CLI_VERSION } } });
      const r = await runProbe([...l.wrapper, l.runner, ...l.runnerArgs], { cwd: root, env: probeEnv, timeoutMs: ctx.timeoutMs, platform: ctx.platform, stdinLine: init, answerId: id });
      const answered = r.answered as { result?: unknown; error?: { message?: unknown } } | undefined;
      out.start = { probe: 'initialize', ms: answered ? r.ms : null, result: answered?.result ? 'ok' : r.timedOut ? 'timeout' : 'failed' };
      if (r.timedOut) {
        out.findings.push({ status: 'error', reason: `It didn't answer the MCP handshake within ${secs(ctx.timeoutMs)}.`, fix: claudeTimeoutFix(timeout, spec) });
      } else if (!answered?.result) {
        const why = answered?.error ? scrub(String(answered.error.message ?? 'error'), secrets).slice(0, 200) : failureText(r, secrets);
        out.findings.push({ status: 'error', reason: `It doesn't start: ${why}.` });
      }
    }

    // Slow start compared with Claude Code's limit.
    if (out.start?.result === 'ok' && out.start.ms !== null && out.start.ms > timeout.effectiveMs / 2) {
      out.findings.push({
        status: 'warn',
        reason: `It took ${secs(out.start.ms)} to start${out.start.probe === 'version' ? ' (npx resolving and launching autodev-cli)' : ''}; Claude Code gives MCP servers ${secs(timeout.effectiveMs)}.`,
        fix: claudeTimeoutFix(timeout, spec),
      });
    }
    if (claudeLog) {
      const f = claudeLogFinding(e.name, claudeLog, timeout, ctx, spec);
      if (f) { out.findings.push(f); }
    }
    out.status = worst(out.findings.map((f) => f.status));
    entries.push(out);
  }

  // Every autodev-cli install in the npx cache (others than the entries' own, too).
  const npxInstalls = npmCache
    ? listNpxInstalls(npmCache, 'autodev-cli', autodevHashes, ctx.platform).map((i) => ({
      ...i,
      repairable: isRemovableAutodevInstall(i, npmCache, autodevHashes),
      stale: !!(i.version && maxNeeded && compareVersions(i.version, maxNeeded) < 0),
    }))
    : [];
  const entryDirs = new Set(entries.map((x) => x.npxCache?.dir).filter(Boolean));
  for (const i of npxInstalls) {
    if (i.state !== 'broken' || entryDirs.has(i.dir)) { continue; }
    findings.push({
      status: 'warn',
      reason: `The npx cache holds an incomplete autodev-cli install in ${rel(ctx, i.dir)} (missing ${i.missing.slice(0, 3).join(', ')}). Any \`npx autodev-cli…\` that maps to it runs the autodev on PATH instead.`,
      fix: i.repairable ? 'Run the repair: it deletes only that folder.' : 'Delete that folder.',
      command: i.repairable ? `autodev mcp doctor --repair ${JSON.stringify(root)}` : undefined,
      repairable: i.repairable,
    });
  }

  if (global && maxNeeded && global.version && compareVersions(global.version, maxNeeded) < 0) {
    const fx = globalFix(ctx, global);
    findings.push({
      status: 'warn',
      reason: `An older autodev-cli ${global.version} is on PATH at ${rel(ctx, global.path)}. npx falls back to it when its own copy is broken, and it is too old for these entries (they need ${maxNeeded}).`,
      fix: fx.fix, command: fx.command || undefined,
    });
  }

  for (const ig of timeout.ignored) {
    findings.push({
      status: 'warn',
      reason: `${ig.file} sets MCP_TIMEOUT, but Claude Code ignores it there (it reads it only from ~/.claude/settings.json or the environment), so the timeout is ${secs(timeout.effectiveMs)}.`,
      fix: `Move it to ~/.claude/settings.json: "env": {"MCP_TIMEOUT": "${ig.value}"}.`,
    });
  }
  for (const s of logs) {
    if (entries.some((x) => x.claude?.server === s.server)) { continue; }
    const f = claudeLogFinding(s.server, s, timeout, ctx);
    if (f) { findings.push(f); }
  }
  for (const u of loaded.unreadable) {
    findings.push({ status: 'warn', reason: `${u.rel} is not valid JSON, so its MCP entries were not checked (and the editor can't read them either).` });
  }

  const status = worst([...entries.map((x) => x.status), ...findings.map((f) => f.status)]);
  return {
    api: MCP_DOCTOR_API,
    doctorVersion: CLI_VERSION,
    workspace: root,
    status,
    checkedAt: new Date(ctx.now).toISOString(),
    node: { path: nodePath, version: nodeVersion },
    npx: { path: npxPath, version: npxVersion },
    npmCache,
    autodevOnPath: global,
    npxInstalls,
    claude: { timeout, logs },
    entries,
    findings,
    skipped: { remote: loaded.remote, other, unreadable: loaded.unreadable },
  };
}

/**
 * Delete every incomplete autodev-cli install in the user's npx cache that the
 * check marks repairable (see isRemovableAutodevInstall), then run the check
 * again. Global installs and MCP configs are never changed.
 */
export async function repairMcpDoctor(workspace: string, opts: DoctorOptions = {}): Promise<DoctorReport & { repaired: string[] }> {
  const first = await runMcpDoctor(workspace, { ...opts, versionProbe: false, startProbe: false });
  const repaired: string[] = [];
  const known = first.entries.map((e) => e.npxCache?.dir).filter((d): d is string => !!d).map((d) => path.basename(d));
  for (const i of first.npxInstalls) {
    if (!i.repairable || !first.npmCache) { continue; }
    // Re-check right before deleting: same folder, still incomplete, still ours.
    const again = inspectNpxInstall(i.dir, 'autodev-cli', opts.platform ?? process.platform);
    if (!isRemovableAutodevInstall(again, first.npmCache, known)) { continue; }
    try { fs.rmSync(i.dir, { recursive: true, force: true }); repaired.push(i.dir); } catch { /* reported by the re-check */ }
  }
  const after = await runMcpDoctor(workspace, opts);
  return { ...after, repaired };
}

// ── text output ────────────────────────────────────────────────────────────

const MARK: Record<DoctorStatus, string> = { ok: '✓', warn: '!', error: '✗' };

/** The report as plain text (everything in it is already masked). */
export function formatMcpDoctorReport(r: DoctorReport): string {
  const lines: string[] = [];
  const home = os.homedir();
  const short = (p: string): string => (home && p.startsWith(home + path.sep) ? '~' + p.slice(home.length) : p);
  lines.push(`MCP doctor — ${r.workspace}`);
  lines.push(`  node ${r.node.version ?? (r.node.path ? '?' : 'not found')} · npx ${r.npx.version ?? (r.npx.path ? '?' : 'not found')} · npm cache ${r.npmCache ? short(r.npmCache) : '?'}`);
  lines.push(`  autodev on PATH: ${r.autodevOnPath ? `${short(r.autodevOnPath.path)} (autodev-cli ${r.autodevOnPath.version ?? '?'})` : 'none'}`);
  const t = r.claude.timeout;
  lines.push(`  Claude Code MCP start timeout: ${secs(t.effectiveMs)} (${t.source === 'default' ? 'default' : t.source === 'user-settings' ? short(t.where ?? '') : 'MCP_TIMEOUT in this environment'})`);
  if (r.repaired) {
    lines.push('');
    lines.push(r.repaired.length ? `Repaired — deleted ${r.repaired.length} incomplete npx install${r.repaired.length === 1 ? '' : 's'}:` : 'Repair: nothing to delete.');
    for (const d of r.repaired) { lines.push(`  ${short(d)}`); }
  }
  lines.push('');
  if (!r.entries.length) { lines.push('  No AutoDev or npx MCP entries in this workspace.'); }
  const finding = (f: DoctorFinding, indent: string): void => {
    lines.push(`${indent}${MARK[f.status]} ${f.reason}`);
    if (f.fix) { lines.push(`${indent}  fix: ${f.fix}`); }
    if (f.command) { lines.push(`${indent}  run: ${f.command}`); }
  };
  for (const e of r.entries) {
    lines.push(`${MARK[e.status]} ${e.name} — ${e.files.join(', ')}`);
    lines.push(`    runs  ${e.command}`);
    if (e.runs) { lines.push(`    got   ${e.runs.version ? `autodev-cli ${e.runs.version}` : 'no version'}${e.needs ? ` (needs ${e.needs.version}+ for ${e.needs.because.join(', ')})` : ''}`); }
    if (e.start && e.start.result !== 'skipped') {
      lines.push(`    start ${e.start.ms !== null ? secs(e.start.ms) : e.start.result}${e.start.probe === 'version' ? ' (--version)' : ''}`);
    }
    for (const f of e.findings) { finding(f, '    '); }
  }
  if (r.findings.length) { lines.push(''); for (const f of r.findings) { finding(f, ''); } }
  const errors = [...r.entries.flatMap((e) => e.findings), ...r.findings].filter((f) => f.status === 'error').length;
  const warns = [...r.entries.flatMap((e) => e.findings), ...r.findings].filter((f) => f.status === 'warn').length;
  const repairable = [...r.entries.flatMap((e) => e.findings), ...r.findings].some((f) => f.repairable);
  lines.push('');
  lines.push(`Result: ${r.status}${errors || warns ? ` — ${errors} problem${errors === 1 ? '' : 's'}, ${warns} warning${warns === 1 ? '' : 's'}` : ''}${r.skipped.remote || r.skipped.other ? ` (${r.skipped.remote} remote and ${r.skipped.other} other entries not checked)` : ''}.`);
  if (repairable && !r.repaired) { lines.push('Run `autodev mcp doctor --repair` to fix the ones it can.'); }
  return lines.join('\n') + '\n';
}
