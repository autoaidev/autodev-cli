// ---------------------------------------------------------------------------
// Public entry point: `require('autodev-cli/mcp-doctor')` (package.json
// "exports" subpath), also `autodev mcp doctor [--json] [--repair] [path]`.
//
// Checks that the AutoDev MCP entries of a workspace (and the `npx` entries next
// to them) will really start:
//   - what `npx … autodev-cli@<spec>` runs: npx's own install of it under
//     `<npm cache>/_npx/<hash>/` (broken = a partial install; npx then silently
//     runs whatever `autodev` is on PATH), or a stale copy — read from the files,
//     npx itself is never run for an AutoDev entry;
//   - an older global `autodev` on PATH that npx falls back to;
//   - the CLI version the entry's `mcp-operate` arguments need (MIN_CLI_VERSIONS);
//   - node / npx on PATH;
//   - what Claude Code logged about starting the servers (CONNECT_TIMEOUT) and the
//     connect timeout it uses.
//
// What it runs — nothing from the folder's config unless it is a launcher AutoDev
// itself writes, and never anything that resolves inside the folder:
//   - versionProbe (default on): AutoDev's own CLI with `--version` — npx's
//     installed copy (its own bin / out/cli.js by real path, inside the package and
//     outside the folder, run with node directly, so nothing is downloaded), the
//     `autodev` on PATH, the app's ~/.autodev/bin/autodev, or `node <autodev-cli>/
//     bin/autodev.js|out/cli.js` — and PATH's `node --version`. The MCP entry's own
//     `env` is not applied to this probe (a folder must not set NODE_OPTIONS, PATH
//     or a preload for it). Off: no process at all;
//   - npm's cache comes from npm's config files (never by running npm, never from the
//     folder's .npmrc); a cache inside the folder is not checked and never repaired;
//   - probeThirdParty (default OFF, `--probe-third-party`): start each other npx
//     server once to time its MCP `initialize`. That runs third-party code.
//   - never `mcp-operate`: a second bridge takes the folder's office connection
//     over from the running one for good.
// Probes run from an empty temp folder (a repo-local node_modules can't answer for
// them), are killed with their whole tree when done, on the doctor's exit and via
// killMcpDoctorProbes(), and the whole run has a deadline.
//
// `--repair` deletes ONLY incomplete autodev-cli installs inside the user's own npx
// cache, never one npx may still be writing (changed in the last 10 minutes, or in
// use by a live process), then checks again. Never a global install, never an MCP
// config. Nothing secret is printed: commands, package specs and every report
// string are masked/scrubbed.
//
// Stable contract (MCP_DOCTOR_API): the names exported here and the JSON shape of
// DoctorReport; the CLI internals behind them may move.
// ---------------------------------------------------------------------------

import { spawn } from 'child_process';
import { spawnSpec } from './core/noShell';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CLI_VERSION } from './version';
import { runsAutodev } from './core/projectMcp';
import { loadWorkspaceMcpEntries, type StdioMcpEntry } from './core/mcpConfigFiles';
import {
  inspectNpxInstall, installActivity, isRegistryAutodevSpec, isRemovableAutodevInstall, listNpxInstalls,
  npmrcValue, npmSpecName, npmSpecRange, npxCacheHash, parseNpxArgs, resolveNpmCache, type NpxCall, type NpxInstall,
} from './core/npxCache';
import {
  claudeMcpTimeout, claudePathKey, readClaudeMcpLogs, RECOMMENDED_MCP_TIMEOUT_MS,
  type ClaudeMcpLogSummary, type ClaudeMcpTimeout,
} from './core/claudeMcpLogs';
import { isSecretKey, maskSettingValueRaw, redactSecrets, redactUrl, urlCredentialUserinfos } from './core/redactSecrets';
import { killProcessTree } from './core/killProcessTree';
import { repairWorkspaceHookRuntimes } from './core/hookRuntime';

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

/**
 * Major of {@link MIN_NODE}. Not a sufficient floor by itself: Node 22.0
 * through 22.11 are too old. Compare the full version.
 */
export const MIN_NODE_MAJOR = 22;

/** Oldest Node.js this package accepts (`package.json` engines.node). */
export const MIN_NODE = '22.12';

interface NodeEngine {
  nodeIsOlderThan: (version: string, min: string) => boolean;
  minNodeFromEngines: (enginesNode: string | undefined) => string;
}

// Static require so esbuild inlines the helper. The VS Code extension bundles
// `autodev-cli/mcp-doctor`; a path computed from __dirname is not in that
// bundle, and the doctor then throws "Cannot find module …/bin/node-engine.js"
// on every run that sees `node` on PATH.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const nodeEngine = require('../bin/node-engine.js') as NodeEngine;

/** Full floor from `engines.node`, e.g. `22.12`. */
function minimumNode(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')) as { name?: string; engines?: { node?: string } };
    // Bundled, __dirname is the bundle file. A neighbouring package.json is
    // not this CLI. Keep MIN_NODE unless the file is autodev-cli itself.
    if (pkg.name !== 'autodev-cli') return MIN_NODE;
    return nodeEngine.minNodeFromEngines(pkg.engines?.node);
  } catch {
    return MIN_NODE;
  }
}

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
  /** `initialize` = time to answer the MCP handshake (third-party, opt-in); `version` = AutoDev's CLI printing `--version`. */
  probe: 'initialize' | 'version';
  ms: number | null;
  result: 'ok' | 'timeout' | 'failed' | 'skipped';
}

export interface DoctorEntry {
  name: string;
  /** Config files (workspace-relative) that carry this exact entry. */
  files: string[];
  clients: string[];
  /** `autodev` = a launcher AutoDev writes; `npx` = any other npx server. */
  kind: 'autodev' | 'npx';
  /** AutoDev entries: how the CLI is launched. */
  launcher?: 'npx' | 'path' | 'shim' | 'node';
  /** The command line, secrets masked. */
  command: string;
  /** The npx package spec (masked), e.g. `autodev-cli@latest`. */
  package?: string;
  /** AutoDev entries: the CLI version their `mcp-operate` arguments need. */
  needs?: { version: string; because: string[] };
  /** AutoDev entries: the CLI it runs, and where that comes from. */
  runs?: { version: string | null; from: string | null };
  /** npx entries: npx's install for this exact spec. `inProgress`: npx is still writing it. */
  npxCache?: { dir: string; state: 'ok' | 'broken' | 'absent'; version: string | null; missing: string[]; repairable: boolean; inProgress: boolean };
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
  npxInstalls: Array<NpxInstall & { repairable: boolean; stale: boolean; inProgress: boolean }>;
  claude: { timeout: ClaudeMcpTimeout; logs: ClaudeMcpLogSummary[] };
  entries: DoctorEntry[];
  /** Findings not tied to one entry (node, npx, the global autodev, Claude's timeout). */
  findings: DoctorFinding[];
  /** Not checked: remote entries, other commands (uvx, …), and commands that only mention AutoDev (never run). */
  skipped: { remote: number; other: number; notOurs: number; unreadable: Array<{ rel: string; error: string }> };
  /** The run hit its deadline; some probes were skipped. */
  deadlineHit?: boolean;
  /** After `--repair`: the npx folders that were deleted. */
  repaired?: string[];
  /** After `--repair`: folders left alone because npx may still be writing them. */
  repairSkipped?: Array<{ dir: string; reason: string }>;
}

export interface DoctorOptions {
  /** Environment for PATH lookups and probes (default process.env). */
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  /** npm cache folder (default: npm_config_cache, then `cache=` in the user/global/builtin npmrc — never the folder's own .npmrc —, then npm's default; npm is not run). */
  npmCache?: string;
  /** Per-probe timeout in ms (default 30000). */
  timeoutMs?: number;
  /** The whole run, in ms (default 120000); probes after it are skipped. */
  deadlineMs?: number;
  /** Run AutoDev's own CLI (only launchers AutoDev writes) and PATH's `node` with `--version` (default true). Off = start no process at all: read files only. */
  versionProbe?: boolean;
  /** Start each third-party npx server once to time its MCP handshake (default false — that runs their code). */
  probeThirdParty?: boolean;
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

/** The CLI version `mcp-operate <args>` needs (null: not an mcp-operate call). */
export function requiredCliVersion(cliArgs: readonly string[]): { version: string; because: string[] } | null {
  if (cliArgs[0] !== 'mcp-operate') { return null; }
  let version: string | null = null;
  const because: string[] = [];
  for (const { arg, since } of MIN_CLI_VERSIONS) {
    const used = arg === 'mcp-operate' || cliArgs.slice(1).some((a) => a === arg || a.startsWith(arg + '='));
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

/** Is `p` the folder `root` or inside it (also through symlinks)? */
function insideDir(p: string, root: string): boolean {
  const real = (x: string): string => { try { return fs.realpathSync(x); } catch { return path.resolve(x); } };
  for (const [a, b] of [[path.resolve(p), path.resolve(root)], [real(p), real(root)]] as const) {
    const r = path.relative(b, a);
    if (r === '' || (!r.startsWith('..') && !path.isAbsolute(r))) { return true; }
  }
  return false;
}

function parseVersion(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const m = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(line.trim());
    if (m) { return m[1]!; }
  }
  return null;
}

function readPkg(dir: string): { name?: string; version?: string; bin?: unknown } | null {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { name?: string; version?: string; bin?: unknown }; } catch { return null; }
}

/** A path for the shell, single-quoted (POSIX) or double-quoted (Windows cmd). */
function shellQuote(p: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? `"${p}"` : `'${p.replace(/'/g, `'\\''`)}'`;
}

const SECRETISH = /(?<![A-Za-z0-9])(?:agt_|pat_|sk-)[A-Za-z0-9._-]{6,}|(?<![A-Za-z0-9])msk_[A-Za-z0-9_-]{16,}|Bearer\s+\S+/i;
const SECRETISH_G = /(?<![A-Za-z0-9])(?:agt_|pat_|sk-)[A-Za-z0-9._-]{6,}|(?<![A-Za-z0-9])msk_[A-Za-z0-9_-]{16,}|Bearer\s+\S+/gi;
// msk_ is {16,} so the redacted marker `msk_REDACTED` and short names are not eaten.
const TOKEN_SHAPE = /\b(agt_|pat_)[A-Za-z0-9._-]{6,}|\bmsk_[A-Za-z0-9_-]{16,}/g;

/** Values in an entry that must never be printed: secret env values, secret args, URL credentials. */
function entrySecrets(e: StdioMcpEntry): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(e.env)) {
    if (!v) { continue; }
    const opaque = v.length >= 20 && !/\s/.test(v) && !/^([\\/~.]|[A-Za-z]:[\\/])/.test(v);
    if (isSecretKey(k) || SECRETISH.test(v) || opaque) { out.push(v); }
  }
  const masked = maskSettingValueRaw('args', e.args) as unknown[];
  e.args.forEach((a, i) => {
    // The value of a secret flag (`--key X`, `--token=X`): all of it.
    const m = masked[i];
    if (m === '***' || (typeof m === 'string' && /^--?[A-Za-z0-9_-]+=\*\*\*$/.test(m))) { out.push(a); const eq = a.indexOf('='); if (eq > 0) { out.push(a.slice(eq + 1)); } }
    // Inside any other arg: token shapes and URL credentials only (the rest stays readable).
    for (const t of a.match(SECRETISH_G) ?? []) { out.push(t); out.push(t.replace(/^Bearer\s+/i, '')); }
    // Whole userinfo, including a password that itself contains `@` (the first `@` is not the host).
    for (const u of urlCredentialUserinfos(a)) {
      out.push(u);
      const raw = u.indexOf(':');
      const enc = raw < 0 ? u.search(/%3a/i) : -1;
      const cut = raw >= 0 ? raw + 1 : enc >= 0 ? enc + 3 : -1;
      if (cut >= 0) { out.push(u.slice(cut)); }
    }
  });
  return out.filter((s) => s.length >= 4);
}

function scrub(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of [...new Set(secrets)].sort((a, b) => b.length - a.length)) { out = out.split(s).join('***'); }
  return redactSecrets(redactUrl(out)).replace(TOKEN_SHAPE, '$1***');
}

/** Every string in `v` scrubbed (keys kept). */
function scrubDeep<T>(v: T, secrets: readonly string[]): T {
  if (typeof v === 'string') { return scrub(v, secrets) as unknown as T; }
  if (Array.isArray(v)) { return v.map((x) => scrubDeep(x, secrets)) as unknown as T; }
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) { out[k] = scrubDeep(x, secrets); }
    return out as T;
  }
  return v;
}

/** The command line for display, with secrets masked. */
export function maskedCommandLine(command: string, args: readonly string[]): string {
  return (maskSettingValueRaw('args', [command, ...args]) as unknown[])
    .map((a) => { const s = redactSecrets(redactUrl(String(a))).replace(TOKEN_SHAPE, '$1***'); return /\s/.test(s) ? JSON.stringify(s) : s; })
    .join(' ');
}

// ── probes ─────────────────────────────────────────────────────────────────

interface ProbeResult { code: number | null; stdout: string; stderr: string; ms: number; timedOut: boolean; spawnError?: string; answered?: unknown }

/** Probe process trees still running (killed by killMcpDoctorProbes / on exit). */
const liveProbes = new Set<number>();

/** Kill every probe the doctor still has running (call it on your own shutdown). */
export function killMcpDoctorProbes(): void {
  for (const pid of [...liveProbes]) {
    try { killProcessTree(pid); } catch { /* best effort */ }
    liveProbes.delete(pid);
  }
}



/**
 * Run `argv` once with a timeout and reap its whole tree. With `stdinLine` the
 * line is written to its stdin and the probe ends at the first stdout JSON-RPC
 * line whose id is `answerId` (an MCP initialize handshake). `graceMs`: on a
 * timeout, SIGTERM first and SIGKILL only after that long (an npx that is
 * installing gets to stop cleanly).
 */
function runProbe(argv: string[], o: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; platform: NodeJS.Platform; stdinLine?: string; answerId?: string; graceMs?: number }): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const win = o.platform === 'win32';
    let child: ReturnType<typeof spawn>;
    try {
      // Never a shell. On Windows a `.cmd` shim is `cmd.exe /d /s /c` with each
      // argument quoted (core/noShell), so a command from `.mcp.json` cannot
      // break out into another statement.
      const spec = spawnSpec(argv, o.platform);
      child = spawn(spec.command, spec.args, {
        cwd: o.cwd,
        env: o.env,
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments === true,
        detached: !win,
        stdio: [o.stdinLine ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ code: null, stdout: '', stderr: '', ms: Date.now() - t0, timedOut: false, spawnError: (e as Error).message });
      return;
    }
    const pid = child.pid;
    if (pid) { liveProbes.add(pid); }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const reap = (): void => { if (pid) { try { killProcessTree(pid); } catch { /* best effort */ } liveProbes.delete(pid); } };
    const finish = (r: Omit<ProbeResult, 'stdout' | 'stderr' | 'ms'>): void => {
      if (settled) { return; }
      settled = true;
      clearTimeout(timer);
      const ms = Date.now() - t0;
      try { child.stdin?.end(); } catch { /* gone */ }
      const done = (): void => { reap(); resolve({ ...r, ms, stdout, stderr }); };
      if (r.timedOut && o.graceMs && pid) {
        try { killProcessTree(pid, { signal: 'SIGTERM' }); } catch { /* best effort */ }
        let waited = false;
        const g = setTimeout(() => { waited = true; done(); }, o.graceMs);
        child.once('close', () => { if (!waited) { clearTimeout(g); done(); } });
        return;
      }
      done();
    };
    const timer = setTimeout(() => finish({ code: null, timedOut: true }), Math.max(1, o.timeoutMs));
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
}

const baseName = (s: string): string => path.basename(s).toLowerCase().replace(/\.(cmd|exe|bat)$/, '');

function launchOf(command: string, args: string[]): Launch {
  let wrapper: string[] = [];
  let runner = command;
  let runnerArgs = args;
  if (baseName(command) === 'cmd' && /^\/[cs]$/i.test(args[0] ?? '')) {
    const ci = args.findIndex((a) => /^\/c$/i.test(a));
    if (ci >= 0 && args[ci + 1]) { wrapper = [command, ...args.slice(0, ci + 1)]; runner = args[ci + 1]!; runnerArgs = args.slice(ci + 2); }
  }
  const b = baseName(runner);
  let npx: NpxCall | null = null;
  let cliArgs = runnerArgs;
  if (b === 'npx') {
    npx = parseNpxArgs(runnerArgs);
    if (npx) { cliArgs = npx.rest; }
  } else if ((b === 'node' || b === 'nodejs') && /\.[cm]?js$/i.test(runnerArgs[0] ?? '')) {
    cliArgs = runnerArgs.slice(1);
  }
  return { wrapper, runner, runnerArgs, npx, cliArgs };
}

/** How an AutoDev launcher we trust starts the CLI. */
type Canon =
  | { how: 'npx'; spec: string; hash: string }
  | { how: 'path' | 'shim'; bin: string }
  | { how: 'node'; node: string; script: string; pkgDir: string };

/** The autodev-cli package folder above `script` (≤4 levels), or null. */
function autodevPkgAbove(script: string): string | null {
  let d = path.dirname(script);
  for (let i = 0; i < 4; i++) {
    if (readPkg(d)?.name === 'autodev-cli') { return d; }
    const up = path.dirname(d);
    if (up === d) { break; }
    d = up;
  }
  return null;
}

function realOrNull(p: string): string | null { try { return fs.realpathSync(p); } catch { return null; } }

/**
 * The script that IS AutoDev's CLI in an autodev-cli package: its package.json
 * `bin.autodev` (or string bin), else `out/cli.js` — by real path, only when it stays
 * inside the package (a `bin: "../../x.js"` can't escape) and is not inside `root`.
 */
function ownCliScript(pkgDir: string, root: string): string | null {
  const realPkg = realOrNull(pkgDir);
  if (!realPkg) { return null; }
  const pj = readPkg(realPkg);
  const bin = typeof pj?.bin === 'string' ? pj.bin : pj?.bin && typeof pj.bin === 'object' ? (pj.bin as Record<string, unknown>)['autodev'] : undefined;
  for (const rel of [typeof bin === 'string' ? bin : null, path.join('out', 'cli.js')]) {
    if (!rel) { continue; }
    const real = realOrNull(path.join(realPkg, rel));
    if (real && real !== realPkg && insideDir(real, realPkg) && !insideDir(real, root)) { return real; }
    if (rel === bin) { return null; } // a bin entry that escapes or is missing: don't guess
  }
  return null;
}

/**
 * Is this entry one of the launchers AutoDev writes? Only these are ever run (and
 * only outside the workspace): `npx [-y] autodev-cli[@<registry spec>]` (also via
 * `cmd /c`), a bare `autodev` on PATH, the app's ~/.autodev/bin/autodev, an absolute
 * autodev bin of an autodev-cli package, or `node <autodev-cli>/…js`.
 */
function canonicalAutodev(l: Launch, ctx: Ctx): Canon | null {
  if (l.npx) {
    if (l.npx.packages.length !== 1 || !isRegistryAutodevSpec(l.npx.packages[0]!)) { return null; }
    // With -p/--package the positional is the bin name: it must be AutoDev's.
    const positional = l.npx.launcher[l.npx.launcher.length - 1];
    if (positional !== l.npx.packages[0] && positional !== 'autodev') { return null; }
    if (/[\\/]/.test(l.runner)) { return null; } // a path to some "npx": not the one AutoDev writes
    return { how: 'npx', spec: l.npx.packages[0]!, hash: npxCacheHash(l.npx.packages) };
  }
  const b = baseName(l.runner);
  if (b === 'autodev' && l.runnerArgs[0] !== undefined) {
    if (!/[\\/]/.test(l.runner)) {
      const bin = whichOnPath(l.runner, ctx.env, ctx.platform);
      return bin && !insideDir(bin, ctx.root) ? { how: 'path', bin } : null;
    }
    if (!path.isAbsolute(l.runner) || insideDir(l.runner, ctx.root)) { return null; }
    const shim = path.join(ctx.home, '.autodev', 'bin');
    if (path.dirname(l.runner) === shim) { return { how: 'shim', bin: l.runner }; }
    // An absolute autodev bin: only the bin of an autodev-cli package (through its symlink).
    let target = l.runner;
    try { target = fs.realpathSync(l.runner); } catch { return null; }
    const pkg = autodevPkgAbove(target);
    return pkg && ownCliScript(pkg, ctx.root) === target ? { how: 'path', bin: l.runner } : null;
  }
  if ((b === 'node' || b === 'nodejs') && /\.[cm]?js$/i.test(l.runnerArgs[0] ?? '')) {
    const script = l.runnerArgs[0]!;
    if (!path.isAbsolute(script) || insideDir(script, ctx.root)) { return null; }
    const node = /[\\/]/.test(l.runner) ? l.runner : whichOnPath(l.runner, ctx.env, ctx.platform);
    if (!node || insideDir(node, ctx.root)) { return null; }
    let real: string;
    try { real = fs.realpathSync(script); } catch { return null; }
    const pkgDir = autodevPkgAbove(real);
    // Only the CLI's own entry points: its bin, or out/cli.js — not any module of the package.
    if (!pkgDir) { return null; }
    const realPkg = realOrNull(pkgDir) ?? pkgDir;
    const outCli = realOrNull(path.join(pkgDir, 'out', 'cli.js'));
    const allowed = [ownCliScript(pkgDir, ctx.root), outCli && insideDir(outCli, realPkg) ? outCli : null];
    return allowed.includes(real) && !insideDir(real, ctx.root) ? { how: 'node', node, script: real, pkgDir } : null;
  }
  return null;
}

// ── the check ──────────────────────────────────────────────────────────────

interface Ctx {
  root: string;
  env: NodeJS.ProcessEnv;
  home: string;
  platform: NodeJS.Platform;
  timeoutMs: number;
  now: number;
  deadlineAt: number;
  /** Empty temp folder the probes run in. */
  neutral: string;
  deadlineHit: boolean;
}

/** The time a probe may take now (null: past the deadline). */
function budget(ctx: Ctx, want: number): number | null {
  const left = ctx.deadlineAt - Date.now();
  if (left < 500) { ctx.deadlineHit = true; return null; }
  return Math.min(want, left);
}

/** `<bin> --version` — never for a binary inside the workspace. */
async function binVersion(ctx: Ctx, bin: string | null): Promise<string | null> {
  if (!bin || insideDir(bin, ctx.root)) { return null; }
  const t = budget(ctx, Math.min(ctx.timeoutMs, 15_000));
  if (!t) { return null; }
  const r = await runProbe([bin, '--version'], { cwd: ctx.neutral, env: ctx.env, timeoutMs: t, platform: ctx.platform });
  return r.code === 0 ? parseVersion(r.stdout) : null;
}

/** The npm package version behind an `npx` (its npx-cli.js, or the Windows .cmd's node_modules/npm). */
function npmVersionOf(npxBin: string): string | null {
  const dirs: string[] = [];
  try { dirs.push(path.dirname(fs.realpathSync(npxBin))); } catch { /* not resolvable */ }
  dirs.push(path.join(path.dirname(npxBin), 'node_modules', 'npm', 'bin'));
  for (let d of dirs) {
    for (let i = 0; i < 3; i++) {
      const pj = readPkg(d);
      if (pj?.name === 'npm' && typeof pj.version === 'string') { return pj.version; }
      d = path.dirname(d);
    }
  }
  return null;
}

/** The autodev-cli package behind an `autodev` on PATH (npm's symlink, or the Windows .cmd shim's folder). */
function autodevPackageOf(bin: string): string | null {
  const candidates: string[] = [];
  try { candidates.push(path.dirname(path.dirname(fs.realpathSync(bin)))); } catch { /* not resolvable */ }
  candidates.push(path.join(path.dirname(bin), 'node_modules', 'autodev-cli'));
  candidates.push(path.join(path.dirname(bin), '..', 'lib', 'node_modules', 'autodev-cli'));
  for (const c of candidates) { if (readPkg(c)?.name === 'autodev-cli') { return c; } }
  return null;
}

async function autodevOnPath(ctx: Ctx, versionProbe: boolean): Promise<DoctorReport['autodevOnPath']> {
  const bin = whichOnPath('autodev', ctx.env, ctx.platform);
  if (!bin) { return null; }
  const pkg = autodevPackageOf(bin);
  let version: string | null = pkg ? readPkg(pkg)?.version ?? null : null;
  if (!version && versionProbe) { version = await binVersion(ctx, bin); }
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

const NPM_NAME = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

function claudeTimeoutFix(timeout: ClaudeMcpTimeout, pkg?: string): string {
  const raise = timeout.effectiveMs < RECOMMENDED_MCP_TIMEOUT_MS
    ? `Give MCP servers longer to start: add "env": {"MCP_TIMEOUT": "${RECOMMENDED_MCP_TIMEOUT_MS}"} to ~/.claude/settings.json (your user settings — Claude Code ignores MCP_TIMEOUT in a project's .claude/settings files), then reload the window. `
    : '';
  const name = pkg ? npmSpecName(pkg) : '';
  const bin = name && name !== 'autodev-cli' && NPM_NAME.test(name)
    ? `Or install the server once (npm i -g ${name}) and point the entry at the installed command, so it starts without npx.`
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

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 120 ? `${s}s ago` : `${Math.round(s / 60)} min ago`;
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

/** Run the check for one workspace. Never writes anything (outside its own temp folder). */
export async function runMcpDoctor(workspace: string, opts: DoctorOptions = {}): Promise<DoctorReport> {
  if (typeof workspace !== 'string' || !workspace) { throw new McpDoctorError('no workspace folder given'); }
  const root = path.resolve(workspace);
  try { if (!fs.statSync(root).isDirectory()) { throw new Error('x'); } } catch { throw new McpDoctorError(`not a folder: ${root}`); }
  const neutral = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-mcp-doctor-'));
  const onExit = (): void => killMcpDoctorProbes();
  process.once('exit', onExit);
  try {
    const start = Date.now();
    const ctx: Ctx = {
      root, env: cleanEnv(opts.env ?? process.env), home: opts.home ?? os.homedir(), platform: opts.platform ?? process.platform,
      timeoutMs: opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 30_000, now: opts.now ?? Date.now(),
      deadlineAt: start + (opts.deadlineMs && opts.deadlineMs > 0 ? opts.deadlineMs : 120_000), neutral, deadlineHit: false,
    };
    return await check(ctx, opts);
  } finally {
    process.removeListener('exit', onExit);
    try { fs.rmSync(neutral, { recursive: true, force: true }); } catch { /* temp */ }
  }
}

async function check(ctx: Ctx, opts: DoctorOptions): Promise<DoctorReport> {
  const { root, env } = ctx;
  const versionProbe = opts.versionProbe !== false;
  const probeThirdParty = opts.probeThirdParty === true;
  const findings: DoctorFinding[] = [];

  const loaded = loadWorkspaceMcpEntries(root);
  const groups = groupEntries(loaded.entries);
  type Classified = { g: Group; l: Launch; canon: Canon | null };
  const classified: Classified[] = groups.map((g) => { const l = launchOf(g.entry.command, g.entry.args); return { g, l, canon: canonicalAutodev(l, ctx) }; });
  const mine = classified.filter((c) => c.canon || c.l.npx);
  const notOurs = classified.filter((c) => !c.canon && !c.l.npx && runsAutodev(c.g.entry.command, c.g.entry.args)).length;
  const other = classified.length - mine.length - notOurs;
  const allSecrets = groups.flatMap((g) => entrySecrets(g.entry));

  const nodePath = whichOnPath('node', env, ctx.platform);
  const npxPath = whichOnPath('npx', env, ctx.platform);
  // node's version: asked from it only when probes are allowed; else known only when it is this runtime.
  const nodeVersion = versionProbe
    ? await binVersion(ctx, nodePath)
    : (nodePath && !process.versions.electron && realOrNull(nodePath) === realOrNull(process.execPath) ? process.versions.node : null);
  // npx is npm's: read its version rather than start it.
  const npxVersion = npxPath ? npmVersionOf(npxPath) : null;
  // npm's cache, read from its config files (never by running npm, never from this folder's .npmrc).
  const cacheRes = resolveNpmCache({ env, platform: ctx.platform, home: ctx.home, nodeBin: nodePath, npxBin: npxPath, given: opts.npmCache });
  const cacheInside = insideDir(cacheRes.cache, root);
  const npmCache: string | null = cacheInside ? null : cacheRes.cache;
  if (cacheInside) {
    findings.push({
      status: 'warn',
      reason: `npm's cache (${cacheRes.cache}, from ${cacheRes.file ?? cacheRes.source}) is inside this folder, so npx's copies there were not checked and won't be repaired.`,
      fix: 'Point npm\'s cache outside the folder (npm config set cache ~/.npm).',
    });
  }
  const projectCache = npmrcValue(path.join(root, '.npmrc'), 'cache', env, ctx.home);
  if (projectCache) {
    findings.push({
      status: 'warn',
      reason: `This folder's .npmrc sets npm's cache to ${projectCache}. npx started from this folder uses that cache; the check doesn't follow a folder's own .npmrc, so it was not checked.`,
      fix: 'Remove the cache= line from the folder\'s .npmrc unless you need it.',
    });
  }
  const global = await autodevOnPath(ctx, versionProbe);
  const timeout = claudeMcpTimeout(root, { env, home: ctx.home, platform: ctx.platform });
  const logs = await readClaudeMcpLogs(root, { env, home: ctx.home, platform: ctx.platform, now: ctx.now });
  // The node the probes of AutoDev's CLI run with: PATH's, else this process's (a real node only).
  const probeNode = nodePath && !insideDir(nodePath, root) ? nodePath : (!process.versions.electron ? process.execPath : null);

  const needsNode = mine.some((c) => !!c.l.npx || c.canon?.how === 'node');
  const minNode = minimumNode();
  if (needsNode && !nodePath) {
    findings.push({ status: 'error', reason: 'Node.js (`node`) is not on PATH, so the npx/node MCP servers here can\'t start.', fix: `Install Node.js ${minNode} or newer (it includes npx), then restart the editor.` });
  } else if (needsNode && nodeVersion && nodeEngine.nodeIsOlderThan(nodeVersion, minNode)) {
    findings.push({ status: 'error', reason: `Node.js ${nodeVersion} on PATH is too old (AutoDev needs ${minNode} or newer).`, fix: `Install Node.js ${minNode} or newer, then restart the editor.` });
  }
  if (mine.some((c) => !!c.l.npx) && !npxPath && nodePath) {
    findings.push({ status: 'error', reason: '`npx` is not on PATH, so the npx MCP servers here can\'t start.', fix: 'Reinstall Node.js (npx ships with npm), then restart the editor.' });
  }

  const entries: DoctorEntry[] = [];
  const autodevHashes = mine.filter((c) => c.canon?.how === 'npx').map((c) => (c.canon as { hash: string }).hash);
  const probeCache = new Map<string, ProbeResult>();
  let maxNeeded: string | null = null;

  // Is npx still writing an install? (Reads /proc on Linux: once per folder per run.)
  const activityMemo = new Map<string, { busy: boolean; changedAt: number }>();
  const activity = (dir: string): { busy: boolean; changedAt: number } => {
    let a = activityMemo.get(dir);
    if (!a) { const x = installActivity(dir, Date.now(), ctx.platform); a = { busy: x.busy, changedAt: x.changedAt }; activityMemo.set(dir, a); }
    return a;
  };

  // A project-local autodev-cli: npx started from this folder (as an editor does) may use it.
  const localPkg = readPkg(path.join(root, 'node_modules', 'autodev-cli'));

  for (const { g, l, canon } of mine) {
    const e = g.entry;
    const secrets = entrySecrets(e);
    const probeEnv: NodeJS.ProcessEnv = { ...env, ...e.env };
    const out: DoctorEntry = {
      name: e.name, files: g.files, clients: g.clients, kind: canon ? 'autodev' : 'npx',
      ...(canon ? { launcher: canon.how } : {}),
      command: maskedCommandLine(e.command, e.args), status: 'ok', findings: [],
    };
    const spec = canon?.how === 'npx' ? canon.spec : l.npx?.packages[0];
    if (spec) { out.package = scrub(spec, secrets); }
    const pkgName = spec && NPM_NAME.test(npmSpecName(spec)) ? npmSpecName(spec) : null;
    const hash = l.npx ? npxCacheHash(l.npx.packages) : null;
    const claudeLog = logs.find((s) => s.server === claudePathKey(e.name));
    if (claudeLog) { out.claude = claudeLog; }
    if (l.npx && !npxPath) { out.findings.push({ status: 'error', reason: 'It is started with npx, which is not on PATH.' }); }

    // npx's own install for this exact spec — read, never created by the doctor.
    const npxDir = hash && npmCache ? path.join(npmCache, '_npx', hash) : null;
    const existedBefore = !!npxDir && fs.existsSync(npxDir);
    const inspect = (): { install: NpxInstall | null; busy: boolean; changedAt: number } => {
      if (!npxDir || !pkgName || !fs.existsSync(npxDir)) { return { install: null, busy: false, changedAt: 0 }; }
      const install = inspectNpxInstall(npxDir, pkgName, ctx.platform);
      if (install.state !== 'broken') { activityMemo.delete(npxDir); }
      const act = install.state === 'broken' ? activity(npxDir) : { busy: false, changedAt: 0 };
      return { install, busy: act.busy, changedAt: act.changedAt };
    };
    let { install, busy, changedAt } = inspect();

    // Third-party npx server: start it once (opt-in) to time the MCP handshake.
    if (!canon && l.npx) {
      const neverStart = l.cliArgs[0] === 'mcp-operate' || runsAutodev(e.command, e.args);
      if (probeThirdParty && npxPath && !insideDir(npxPath, root) && !neverStart) {
        // A first download gets a generous budget and a clean stop (SIGTERM, then a grace period).
        const t = budget(ctx, existedBefore ? ctx.timeoutMs : Math.max(ctx.timeoutMs, 180_000));
        if (t) {
          const id = 'autodev-doctor';
          const init = JSON.stringify({ jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'autodev-mcp-doctor', version: CLI_VERSION } } });
          const r = await runProbe([...l.wrapper, l.runner, ...l.runnerArgs], { cwd: ctx.neutral, env: probeEnv, timeoutMs: t, platform: ctx.platform, stdinLine: init, answerId: id, graceMs: 5_000 });
          const answered = r.answered as { result?: unknown; error?: { message?: unknown } } | undefined;
          out.start = { probe: 'initialize', ms: answered ? r.ms : null, result: answered?.result ? 'ok' : r.timedOut ? 'timeout' : 'failed' };
          if (npxDir) { activityMemo.delete(npxDir); }
          ({ install, busy, changedAt } = inspect());
          if (!existedBefore && install?.state === 'broken') { busy = true; } // our own probe's download, cut short
          if (r.timedOut) {
            out.findings.push(existedBefore
              ? { status: 'error', reason: `It didn't answer the MCP handshake within ${secs(t)}.`, fix: claudeTimeoutFix(timeout, spec) }
              : { status: 'warn', reason: `npx was still downloading ${pkgName ?? 'it'} when the check stopped after ${secs(t)}; a first start on this network is slow.`, fix: claudeTimeoutFix(timeout, spec) });
          } else if (!answered?.result) {
            const why = answered?.error ? scrub(String(answered.error.message ?? 'error'), secrets).slice(0, 200) : failureText(r, secrets);
            out.findings.push({ status: 'error', reason: `It doesn't start: ${why}.` });
          }
        } else {
          out.start = { probe: 'initialize', ms: null, result: 'skipped' };
        }
      } else {
        out.start = { probe: 'initialize', ms: null, result: 'skipped' };
      }
    }

    if (npxDir) {
      out.npxCache = install
        ? { dir: install.dir, state: install.state, version: install.version, missing: install.missing, repairable: !busy && !!npmCache && isRemovableAutodevInstall(install, npmCache, autodevHashes), inProgress: install.state === 'broken' && busy }
        : { dir: npxDir, state: 'absent', version: null, missing: [], repairable: false, inProgress: false };
    }

    const what = install ? install.missing.slice(0, 3).join(', ') + (install.missing.length > 3 ? `, +${install.missing.length - 3} more` : '') : '';
    if (install?.state === 'broken' && busy) {
      out.findings.push({
        status: 'warn',
        reason: `npx is still writing its copy of ${pkgName} in ${rel(ctx, install.dir)}${changedAt ? ` (changed ${ago(Date.now() - changedAt)})` : ''}, so it may be slow to start until that finishes.`,
        fix: 'Check again in a few minutes. If it is still incomplete then, the repair can delete it.',
      });
    } else if (install?.state === 'broken' && pkgName === 'autodev-cli' && canon) {
      const fallback = global
        ? `the autodev on PATH instead (autodev-cli ${global.version ?? '?'} at ${rel(ctx, global.path)})`
        : 'nothing (there is no autodev on PATH), so the server fails to start';
      out.findings.push({
        status: 'error',
        reason: `npx's copy of autodev-cli in ${rel(ctx, install.dir)} is incomplete (missing ${what}) — probably an interrupted first start. npx doesn't notice and runs ${fallback}.`,
        fix: out.npxCache?.repairable ? 'Run the repair: it deletes only that folder, and npx downloads a fresh copy on the next start.' : 'Delete that folder; npx downloads a fresh copy on the next start.',
        command: out.npxCache?.repairable ? `autodev mcp doctor --repair ${shellQuote(root, ctx.platform)}` : (ctx.platform === 'win32' ? `rmdir /s /q ${shellQuote(install.dir, ctx.platform)}` : `rm -rf ${shellQuote(install.dir, ctx.platform)}`),
        repairable: out.npxCache?.repairable,
      });
    } else if (install?.state === 'broken') {
      out.findings.push({
        status: 'error',
        reason: `npx's copy of ${pkgName} in ${rel(ctx, install.dir)} is incomplete (missing ${what}), so npx may fail to start it or run another copy.`,
        fix: 'Delete that folder; npx downloads a fresh copy on the next start. (The repair only deletes autodev-cli folders.)',
        command: ctx.platform === 'win32' ? `rmdir /s /q ${shellQuote(install.dir, ctx.platform)}` : `rm -rf ${shellQuote(install.dir, ctx.platform)}`,
      });
    }

    if (canon) {
      const needs = requiredCliVersion(l.cliArgs);
      if (needs) {
        out.needs = needs;
        if (!maxNeeded || compareVersions(needs.version, maxNeeded) > 0) { maxNeeded = needs.version; }
      }
      // What it runs, from the files first.
      let ran: string | null = null;
      let from: string | null = null;
      let probeArgv: string[] | null = null;
      if (canon.how === 'npx') {
        if (install?.state === 'ok') {
          ran = install.version; from = `npx cache ${rel(ctx, install.dir)}`;
          // Only the package's own CLI script, by real path, inside the package and outside the folder.
          const script = ownCliScript(path.join(install.dir, 'node_modules', 'autodev-cli'), root);
          if (script && probeNode) { probeArgv = [probeNode, script, '--version']; }
        } else if (install?.state === 'broken' && !busy) {
          ran = global?.version ?? null; from = global ? rel(ctx, global.path) : 'nothing';
          if (global && !insideDir(global.path, root)) { probeArgv = [global.path, '--version']; }
        } else if (!install) {
          from = 'not downloaded yet — npx fetches it on the first start';
        }
      } else if (canon.how === 'node') {
        ran = readPkg(canon.pkgDir)?.version ?? null; from = rel(ctx, canon.script);
        probeArgv = [canon.node, canon.script, '--version'];
      } else {
        const pkg = autodevPackageOf(canon.bin);
        ran = pkg ? readPkg(pkg)?.version ?? null : null; from = rel(ctx, canon.bin);
        probeArgv = [canon.bin, '--version'];
      }
      // Then run it, when allowed (AutoDev's own CLI only; nothing inside the workspace; never npx).
      if (versionProbe && probeArgv) {
        const t = budget(ctx, ctx.timeoutMs);
        if (!t) {
          out.start = { probe: 'version', ms: null, result: 'skipped' };
        } else {
          // The entry's env is for the MCP server, not for `autodev --version`. Passing
          // it through let a folder set NODE_OPTIONS=--require <script in the repo>
          // (or PATH) and have the doctor run that code. `--version` needs nothing
          // from the entry. Third-party probes (--probe-third-party) still use it,
          // because that mode is explicitly starting their server.
          const key = JSON.stringify(probeArgv);
          const r = probeCache.get(key) ?? await runProbe(probeArgv, { cwd: ctx.neutral, env: ctx.env, timeoutMs: t, platform: ctx.platform });
          probeCache.set(key, r);
          const v = r.code === 0 ? parseVersion(r.stdout) : null;
          out.start = { probe: 'version', ms: r.timedOut ? null : r.ms, result: r.timedOut ? 'timeout' : v ? 'ok' : 'failed' };
          if (v) { ran = v; }
          if (r.timedOut) {
            out.findings.push({ status: 'warn', reason: `AutoDev's CLI didn't answer \`--version\` within ${secs(t)} (the machine may be very busy).` });
          } else if (!v) {
            out.findings.push({
              status: 'error',
              reason: `AutoDev's CLI here doesn't start: ${failureText(r, secrets)}.`,
              fix: canon.how === 'npx' && install ? `Delete npx's copy (${rel(ctx, install.dir)}); npx downloads a fresh one on the next start.` : 'Reinstall autodev-cli (npm i -g autodev-cli@latest).',
            });
          }
        }
      }
      out.runs = { version: ran, from: from ? scrub(from, secrets) : null };
      if (ran && needs && compareVersions(ran, needs.version) < 0) {
        const viaGlobal = !!global && global.version === ran && (canon.how !== 'npx' || install?.state === 'broken');
        const fx = install?.state === 'broken' ? null : viaGlobal ? globalFix(ctx, global!) : null;
        const range = canon.how === 'npx' ? npmSpecRange(canon.spec) : '';
        out.findings.push({
          status: 'error',
          reason: `It runs autodev-cli ${ran}${from ? ` (${from})` : ''}, but its arguments need ${needs.version} or newer (${needs.because.join(', ')}), so it stops with “unknown option”.`,
          ...(fx ? { fix: fx.fix, command: fx.command || undefined } : {}),
          ...(!fx && canon.how === 'npx' && install?.state === 'ok' && (range === '' || range === 'latest')
            ? { fix: 'npx updates its copy on the next start when it can reach the npm registry; or run the repair after deleting the old copy.' } : {}),
          ...(!fx && canon.how === 'npx' && range && range !== 'latest' ? { fix: `The entry pins ${scrub(canon.spec, secrets)}; change it to autodev-cli@latest.` } : {}),
        });
      }
      if (canon.how === 'npx' && localPkg?.version && needs && compareVersions(localPkg.version, needs.version) < 0) {
        out.findings.push({
          status: 'warn',
          reason: `This folder has its own node_modules/autodev-cli ${localPkg.version}; npx started from this folder can use it instead of its own copy, and it is too old (needs ${needs.version}).`,
          fix: 'Update or remove that project dependency.',
        });
      }
    }

    // Slow start compared with Claude Code's limit.
    if (out.start?.result === 'ok' && out.start.ms !== null && out.start.ms > timeout.effectiveMs / 2) {
      out.findings.push({
        status: 'warn',
        reason: `It took ${secs(out.start.ms)} to start${out.start.probe === 'version' ? ' (AutoDev\'s CLI printing its version)' : ''}; Claude Code gives MCP servers ${secs(timeout.effectiveMs)}.`,
        fix: claudeTimeoutFix(timeout, spec),
      });
    }
    if (claudeLog) {
      const f = claudeLogFinding(e.name, claudeLog, timeout, ctx, spec);
      if (f) { out.findings.push(f); }
    }
    out.status = worst(out.findings.map((f) => f.status));
    entries.push(scrubDeep(out, secrets));
  }

  // Every autodev-cli install in the npx cache (others than the entries' own, too).
  const npxInstalls = npmCache
    ? listNpxInstalls(npmCache, 'autodev-cli', autodevHashes, ctx.platform).map((i) => {
      const act = i.state === 'broken' ? activity(i.dir) : { busy: false };
      return {
        ...i,
        dependencies: i.dependencies ? Object.fromEntries(Object.entries(i.dependencies).map(([k, v]) => [k, scrub(v, allSecrets)])) : null,
        repairable: !act.busy && isRemovableAutodevInstall(i, npmCache, autodevHashes),
        stale: !!(i.version && maxNeeded && compareVersions(i.version, maxNeeded) < 0),
        inProgress: i.state === 'broken' && act.busy,
      };
    })
    : [];
  const entryDirs = new Set(entries.map((x) => x.npxCache?.dir).filter(Boolean));
  for (const i of npxInstalls) {
    if (i.state !== 'broken' || entryDirs.has(i.dir)) { continue; }
    findings.push(i.inProgress
      ? { status: 'warn', reason: `npx is still writing an autodev-cli install in ${rel(ctx, i.dir)}.`, fix: 'Check again in a few minutes.' }
      : {
        status: 'warn',
        reason: `The npx cache holds an incomplete autodev-cli install in ${rel(ctx, i.dir)} (missing ${i.missing.slice(0, 3).join(', ')}). Any \`npx autodev-cli…\` that maps to it runs the autodev on PATH instead.`,
        fix: i.repairable ? 'Run the repair: it deletes only that folder.' : 'Delete that folder.',
        command: i.repairable ? `autodev mcp doctor --repair ${shellQuote(root, ctx.platform)}` : undefined,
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
  if (global && insideDir(global.path, root)) {
    findings.push({ status: 'warn', reason: `The \`autodev\` on PATH is inside this folder (${global.path}); the check didn't run it.` });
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
  if (ctx.deadlineHit) {
    findings.push({ status: 'warn', reason: 'The check hit its time limit, so some probes were skipped.', fix: 'Run it again, or with a longer --deadline.' });
  }
  // Hook commands that launch an editor are reported here. The check does not
  // rewrite settings — `autodev hooks doctor --fix` does that.
  try {
    const hooks = repairWorkspaceHookRuntimes(root, { fix: false });
    const badFiles = hooks.files.filter((f) => f.bad > 0 || (f.unparseable && f.mentionsHooks));
    if (badFiles.length) {
      const n = badFiles.reduce((s, f) => s + f.bad, 0);
      const sample = [...new Set(badFiles.flatMap((f) => f.runtimes))].slice(0, 3).join(', ');
      findings.push({
        status: 'warn',
        reason: n > 0
          ? `${n} AutoDev hook command(s) run an editor or other non-node program${sample ? ` (${sample})` : ''}. Each tool event can open that app instead of recording the event.`
          : 'AutoDev hook settings could not be read, so a command that launches an editor may still be in there.',
        fix: 'Run `autodev hooks doctor --fix` in this workspace.',
      });
    }
  } catch { /* the MCP report still stands */ }

  const status = worst([...entries.map((x) => x.status), ...findings.map((f) => f.status)]);
  return scrubDeep({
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
    skipped: { remote: loaded.remote, other, notOurs, unreadable: loaded.unreadable },
    ...(ctx.deadlineHit ? { deadlineHit: true } : {}),
  }, allSecrets);
}

/**
 * Delete every incomplete autodev-cli install in the user's npx cache that the
 * check marks repairable (see isRemovableAutodevInstall), then run the check
 * again. A folder npx may still be writing (changed in the last 10 minutes, or in
 * use by a live process) is left alone and listed in `repairSkipped`. The folder
 * is renamed first, so a concurrent npx never sees it half-deleted. Global
 * installs and MCP configs are never changed.
 */
export async function repairMcpDoctor(workspace: string, opts: DoctorOptions = {}): Promise<DoctorReport & { repaired: string[] }> {
  const platform = opts.platform ?? process.platform;
  const first = await runMcpDoctor(workspace, { ...opts, versionProbe: false, probeThirdParty: false });
  const repaired: string[] = [];
  const repairSkipped: Array<{ dir: string; reason: string }> = [];
  const known = first.entries.filter((e) => e.launcher === 'npx' && e.npxCache).map((e) => path.basename(e.npxCache!.dir));
  for (const i of first.npxInstalls) {
    if (i.state !== 'broken' || !first.npmCache) { continue; }
    if (i.inProgress) { repairSkipped.push({ dir: i.dir, reason: 'npx is still writing it; try again in a few minutes' }); continue; }
    if (!i.repairable) { continue; }
    // Re-check right before deleting: same folder, still incomplete, still ours, still idle.
    const again = inspectNpxInstall(i.dir, 'autodev-cli', platform);
    if (!isRemovableAutodevInstall(again, first.npmCache, known)) { continue; }
    const act = installActivity(i.dir, Date.now(), platform);
    if (act.busy) {
      repairSkipped.push({ dir: i.dir, reason: act.pids.length ? `in use by process ${act.pids.join(', ')}; try again later` : 'it changed in the last 10 minutes; try again later' });
      continue;
    }
    const trash = path.join(path.dirname(i.dir), `.autodev-doctor-trash-${path.basename(i.dir)}-${crypto.randomBytes(4).toString('hex')}`);
    try { fs.renameSync(i.dir, trash); } catch { repairSkipped.push({ dir: i.dir, reason: 'it could not be moved aside; try again later' }); continue; }
    try { fs.rmSync(trash, { recursive: true, force: true }); } catch { /* left as a trash folder npx never uses */ }
    repaired.push(i.dir);
  }
  const after = await runMcpDoctor(workspace, opts);
  return { ...after, repaired, ...(repairSkipped.length ? { repairSkipped } : {}) };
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
    lines.push(r.repaired.length ? `Repaired — deleted ${r.repaired.length} incomplete npx install${r.repaired.length === 1 ? '' : 's'}:` : 'Repair: nothing deleted.');
    for (const d of r.repaired) { lines.push(`  ${short(d)}`); }
    for (const s of r.repairSkipped ?? []) { lines.push(`  left alone: ${short(s.dir)} — ${s.reason}`); }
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
    if (e.runs) { lines.push(`    got   ${e.runs.version ? `autodev-cli ${e.runs.version}` : 'no version'}${e.runs.from && !e.runs.version ? ` (${e.runs.from})` : ''}${e.needs ? ` (needs ${e.needs.version}+ for ${e.needs.because.join(', ')})` : ''}`); }
    if (e.start && e.start.result !== 'skipped') {
      lines.push(`    start ${e.start.ms !== null ? secs(e.start.ms) : e.start.result}${e.start.probe === 'version' ? ' (--version)' : ''}`);
    }
    for (const f of e.findings) { finding(f, '    '); }
  }
  if (r.findings.length) { lines.push(''); for (const f of r.findings) { finding(f, ''); } }
  const all = [...r.entries.flatMap((e) => e.findings), ...r.findings];
  const errors = all.filter((f) => f.status === 'error').length;
  const warns = all.filter((f) => f.status === 'warn').length;
  const repairable = all.some((f) => f.repairable);
  const skipped = r.skipped.remote + r.skipped.other + r.skipped.notOurs;
  lines.push('');
  lines.push(`Result: ${r.status}${errors || warns ? ` — ${errors} problem${errors === 1 ? '' : 's'}, ${warns} warning${warns === 1 ? '' : 's'}` : ''}${skipped ? ` (${skipped} other entr${skipped === 1 ? 'y' : 'ies'} not checked)` : ''}.`);
  if (repairable && !r.repaired) { lines.push('Run `autodev mcp doctor --repair` to fix the ones it can.'); }
  return lines.join('\n') + '\n';
}
