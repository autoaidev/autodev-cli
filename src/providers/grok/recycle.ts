// ---------------------------------------------------------------------------
// grok process RECYCLE + stray leader-client sweep (CLI 1.10.7).
//
// The long-lived grok backend (the persistent `grok agent … stdio` process, or —
// in leader mode — the `grok agent leader` daemon + its keepalive) grows without
// bound inside the grok binary: a busy team leader reached 3.7 GB after ~28 h.
// Between turns (never mid-turn) the host checks the backend against limits and,
// when one is crossed, stops it cleanly; the NEXT turn starts a fresh process and
// restores the session through the existing resume path (session/load, or the
// keepalive's seeded session/load in leader mode).
//
// Limits (0 disables a single criterion; enabled=false disables recycling):
//   memory 1500 MB (RSS + swap of grok's OWN processes — 1.10.9: a bloated grok
//                   sits largely in swap; Linux /proc VmRSS+VmSwap, macOS one `ps`
//                   call (RSS only, whole tree), Windows: not measured → only
//                   age/turns apply). Children grok started (MCP servers, tool
//                   commands) are reported separately and not compared; processes
//                   the agent detached into their own session from a tool shell
//                   are not counted and not killed by a recycle. A session split
//                   below an MCP server (a browser that server launched) is
//                   counted in childrenMb and killed with the server.
//   age   6 h
//   turns 150
//   hard  max(2 × memory, 3500) MB — checked DURING a turn (1.10.9, tui.ts
//         interruptGrokTurn): cancel the turn, recycle, continue the task.
//   idle  0 (off) — `idleStopMinutes`: stop an idle backend after this many
//         minutes with no turn or steer; the next task starts it again and
//         restores the session. Not gated by `enabled` (it is its own switch).
// Config: ~/.autodev/config.json `grokRecycle: { enabled, maxRssMb, maxAgeHours,
// maxTurns, hardMaxMb, idleStopMinutes }` (`autodev config set grokRecycle.maxRssMb 2000 --user`).
// Env wins: AUTODEV_GROK_RECYCLE=off|0 disables; AUTODEV_GROK_RECYCLE_RSS_MB,
// AUTODEV_GROK_RECYCLE_AGE_H, AUTODEV_GROK_RECYCLE_TURNS,
// AUTODEV_GROK_RECYCLE_HARD_MB, AUTODEV_GROK_IDLE_STOP_MIN override one limit.
//
// Everything decision-shaped here is PURE (unit-tested in
// test/grokRecycle.smoke.mjs); the /proc readers are thin and best-effort.
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as child_process from 'child_process';
import { snapshotProcessTable, descendantsIn, detachedDescendants, processSessionId } from '../../core/killProcessTree';
import { readJsonConfig } from '../../core/jsoncFile';
import { parseGrokMcpToml } from '../../core/mcpConfigFiles';
import { grokAttachedAcpMcpServers } from '../../core/attachedFolder';

export interface RecycleLimits {
  enabled: boolean;
  /** Max RSS of the backend process tree, MB (0 = no RSS limit). */
  maxRssMb: number;
  /** Max backend age, hours (0 = no age limit). */
  maxAgeHours: number;
  /** Max turns served by one backend (0 = no turn limit). */
  maxTurns: number;
  /** MID-TURN hard cap on tree RSS+swap, MB (0 = off): crossing it interrupts
   *  the running turn, recycles, and continues the task (1.10.9). Default
   *  max(2 × maxRssMb, 3500). */
  hardMaxMb: number;
  /** Stop an idle backend after this many minutes with no turn or steer
   *  (0 = off, the default). The next task restarts it and restores the session. */
  idleStopMinutes: number;
}

/** Default mid-turn hard cap for a given soft limit. PURE. */
export function defaultHardMaxMb(maxRssMb: number): number {
  return Math.max(2 * (maxRssMb > 0 ? maxRssMb : 0), 3500);
}

export const RECYCLE_DEFAULTS: Readonly<RecycleLimits> = Object.freeze({
  enabled: true, maxRssMb: 1500, maxAgeHours: 6, maxTurns: 150, hardMaxMb: defaultHardMaxMb(1500),
  idleStopMinutes: 0,
});

function num(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') { return undefined; }
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, n) : undefined;
}

const OFF = /^(0|off|false|no|disabled?)$/i;

/**
 * Resolve the recycle limits. Precedence per key: env > config.json
 * `grokRecycle.*` > RECYCLE_DEFAULTS. PURE given its inputs (`configObj` is the
 * parsed ~/.autodev/config.json, or null).
 */
export function resolveRecycleLimits(configObj: unknown, env: NodeJS.ProcessEnv = {}): RecycleLimits {
  const out: RecycleLimits = { ...RECYCLE_DEFAULTS };
  let hard: number | undefined;
  const c = configObj && typeof configObj === 'object' ? (configObj as Record<string, unknown>)['grokRecycle'] : undefined;
  if (c && typeof c === 'object' && !Array.isArray(c)) {
    const g = c as Record<string, unknown>;
    if (g['enabled'] === false) { out.enabled = false; }
    out.maxRssMb = num(g['maxRssMb']) ?? out.maxRssMb;
    out.maxAgeHours = num(g['maxAgeHours']) ?? out.maxAgeHours;
    out.maxTurns = num(g['maxTurns']) ?? out.maxTurns;
    hard = num(g['hardMaxMb']);
    out.idleStopMinutes = num(g['idleStopMinutes']) ?? out.idleStopMinutes;
  }
  const master = String(env['AUTODEV_GROK_RECYCLE'] ?? '').trim();
  if (master) { out.enabled = !OFF.test(master); }
  out.maxRssMb = num(env['AUTODEV_GROK_RECYCLE_RSS_MB']) ?? out.maxRssMb;
  out.maxAgeHours = num(env['AUTODEV_GROK_RECYCLE_AGE_H']) ?? out.maxAgeHours;
  out.maxTurns = num(env['AUTODEV_GROK_RECYCLE_TURNS']) ?? out.maxTurns;
  hard = num(env['AUTODEV_GROK_RECYCLE_HARD_MB']) ?? hard;
  out.idleStopMinutes = num(env['AUTODEV_GROK_IDLE_STOP_MIN']) ?? out.idleStopMinutes;
  // Unset → derived from the (resolved) soft limit, so raising maxRssMb raises it.
  out.hardMaxMb = hard ?? defaultHardMaxMb(out.maxRssMb);
  return out;
}

let _limitsCache: { at: number; key: string; limits: RecycleLimits } | null = null;

/** Limits from the real ~/.autodev/config.json + process.env (cached 60 s). */
export function currentRecycleLimits(now = Date.now()): RecycleLimits {
  const env = process.env;
  const key = ['AUTODEV_GROK_RECYCLE', 'AUTODEV_GROK_RECYCLE_RSS_MB', 'AUTODEV_GROK_RECYCLE_AGE_H', 'AUTODEV_GROK_RECYCLE_TURNS', 'AUTODEV_GROK_RECYCLE_HARD_MB', 'AUTODEV_GROK_IDLE_STOP_MIN'].map((k) => env[k] ?? '').join('|');
  if (_limitsCache && _limitsCache.key === key && now - _limitsCache.at < 60_000) { return _limitsCache.limits; }
  let cfg: unknown = null;
  try { cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.autodev', 'config.json'), 'utf8')); } catch { cfg = null; }
  const limits = resolveRecycleLimits(cfg, env);
  _limitsCache = { at: now, key, limits };
  return limits;
}

/** Drop the cached limits (tests). */
export function resetRecycleLimitsCache(): void { _limitsCache = null; }

export interface RecycleInput {
  /** Backend tree memory (RSS + swap) in MB, or null when it could not be measured. */
  rssMb: number | null;
  ageMs: number;
  turns: number;
  /** A turn (or a queued steer) is still running — never recycle then. */
  busy: boolean;
  /** An explicit restart was asked for (office restart_agent / `/restart`). */
  requested?: boolean;
}

/**
 * PURE recycle decision. Never recycles a busy backend. An explicit request wins
 * over `enabled=false` (the user asked for it); otherwise the first crossed
 * limit is the reason.
 */
export function decideRecycle(i: RecycleInput, l: RecycleLimits): { recycle: boolean; reason?: string } {
  if (i.busy) { return { recycle: false }; }
  if (i.requested) { return { recycle: true, reason: 'restart requested' }; }
  if (!l.enabled) { return { recycle: false }; }
  if (l.maxRssMb > 0 && i.rssMb !== null && i.rssMb > l.maxRssMb) {
    return { recycle: true, reason: `memory (RSS+swap) ${Math.round(i.rssMb)} MB > ${l.maxRssMb} MB` };
  }
  if (l.maxAgeHours > 0 && i.ageMs > l.maxAgeHours * 3_600_000) {
    return { recycle: true, reason: `age ${(i.ageMs / 3_600_000).toFixed(1)} h > ${l.maxAgeHours} h` };
  }
  if (l.maxTurns > 0 && i.turns >= l.maxTurns) {
    return { recycle: true, reason: `${i.turns} turns >= ${l.maxTurns}` };
  }
  return { recycle: false };
}

/**
 * PURE mid-turn hard-cap check: should a RUNNING turn be interrupted because the
 * backend tree (RSS+swap) crossed `hardMaxMb`? Off when recycling is disabled,
 * the cap is 0, or memory could not be measured.
 */
export function decideHardCap(memMb: number | null, l: RecycleLimits): { interrupt: boolean; reason?: string } {
  if (!l.enabled || !(l.hardMaxMb > 0) || memMb === null) { return { interrupt: false }; }
  if (memMb > l.hardMaxMb) { return { interrupt: true, reason: `memory (RSS+swap) ${Math.round(memMb)} MB > hard cap ${l.hardMaxMb} MB` }; }
  return { interrupt: false };
}

export interface IdleStopInput {
  /** ms since the last turn or steer ended (or last activity). */
  idleMs: number;
  /** A grok backend is running for this agent. */
  backendUp: boolean;
  /** A turn, a queued steer inside grok, or a session ensure is in flight. */
  busy: boolean;
  /** Steers are queued on disk, waiting for a boundary. */
  queuedSteers: number;
}

/**
 * PURE idle-stop decision: stop the backend once it has been idle for
 * `idleStopMinutes` (0 = never). Never while busy or while steers wait.
 */
export function decideIdleStop(i: IdleStopInput, l: Pick<RecycleLimits, 'idleStopMinutes'>): { stop: boolean; reason?: string } {
  if (!(l.idleStopMinutes > 0) || !i.backendUp || i.busy || i.queuedSteers > 0) { return { stop: false }; }
  if (i.idleMs < l.idleStopMinutes * 60_000) { return { stop: false }; }
  return { stop: true, reason: `idle for ${Math.round(i.idleMs / 60_000)} min (grokRecycle.idleStopMinutes ${l.idleStopMinutes})` };
}

// ── RSS + swap ──────────────────────────────────────────────────────────────

/** VmRSS (kB) from a /proc/<pid>/status body, or null. PURE. */
export function parseVmRssKb(status: string): number | null {
  const m = /^VmRSS:\s+(\d+)\s*kB/m.exec(status);
  return m ? Number(m[1]) : null;
}

/** VmSwap (kB) from a /proc/<pid>/status body, or null (kernel threads / old kernels). PURE. */
export function parseVmSwapKb(status: string): number | null {
  const m = /^VmSwap:\s+(\d+)\s*kB/m.exec(status);
  return m ? Number(m[1]) : null;
}

/**
 * Memory of a process tree, MB: resident, swapped out, and their sum
 * (`totalMb` = `grokMb` + `childrenMb`). `grokMb` is the grok processes
 * themselves (the root pids — leader / keepalive / client — and any grok
 * binary below them); `childrenMb` is everything else they started (MCP
 * servers, tool commands). Only `grokMb` is what grok itself grew to, so that is
 * what the recycle limits compare. `detachedPids`: agent-owned setsid daemons
 * (a session split below a tool shell, not below an MCP server) — not counted,
 * and not killed by a recycle. A browser an MCP server detached is counted in
 * `childrenMb`.
 */
export interface TreeMem { rssMb: number; swapMb: number; totalMb: number; grokMb: number; childrenMb: number; detachedPids: number[] }

/** One process's memory and identity, as read from /proc. */
export interface ProcMemSample { kb: number; swapKb: number; comm: string }

/** Is this process a grok binary (by its comm / argv[0] name)? PURE. */
export function isGrokProcessName(name: string): boolean {
  return /grok/i.test(path.basename(String(name || '')));
}

/**
 * PURE accounting over one snapshot: `roots` (always grok), `descendants`
 * (detached ones already removed) and a sample per pid. null when nothing was
 * measurable.
 */
export function sumTreeMem(roots: number[], descendants: number[], sample: (pid: number) => ProcMemSample | null, detachedPids: number[] = []): TreeMem | null {
  const rootSet = new Set(roots);
  const seenPids = new Set<number>();
  let rss = 0; let swap = 0; let grokKb = 0; let seen = 0;
  for (const p of [...roots, ...descendants]) {
    if (seenPids.has(p)) { continue; }
    seenPids.add(p);
    const m = sample(p);
    if (!m) { continue; }
    seen++;
    rss += m.kb; swap += m.swapKb;
    if (rootSet.has(p) || isGrokProcessName(m.comm)) { grokKb += m.kb + m.swapKb; }
  }
  if (!seen) { return null; }
  const total = (rss + swap) / 1024;
  const grokMb = grokKb / 1024;
  return { rssMb: rss / 1024, swapMb: swap / 1024, totalMb: total, grokMb, childrenMb: Math.max(0, total - grokMb), detachedPids };
}

function sampleProcLinux(pid: number): ProcMemSample | null {
  try {
    const st = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const kb = parseVmRssKb(st);
    if (kb === null) { return null; }
    const name = /^Name:\s*(.*)$/m.exec(st)?.[1] ?? '';
    let argv0 = '';
    try { argv0 = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0] || ''; } catch { /* ignore */ }
    return { kb, swapKb: parseVmSwapKb(st) ?? 0, comm: isGrokProcessName(argv0) ? argv0 : name };
  } catch { return null; }
}

/**
 * One stdio MCP command the CLI configured for this workspace. `command` is the
 * executable grok is told to spawn; `args` are its arguments, in order.
 */
export interface McpCommandSpec { command: string; args: string[] }

function commandBasename(p: string): string {
  const s = p.replace(/\\/g, '/');
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(i + 1) : s;
}

function isCommandToken(token: string, command: string): boolean {
  if (!token || !command) { return false; }
  if (token === command) { return true; }
  const base = commandBasename(command);
  return !!base && (token === base || commandBasename(token) === base);
}

function listEq(a: string[], b: string[]): boolean {
  if (a.length !== b.length) { return false; }
  for (let i = 0; i < a.length; i++) { if (a[i] !== b[i]) { return false; } }
  return true;
}

/** `node <script.js> <args>` inserts one script path before the configured args. */
function looksLikeScript(token: string): boolean {
  return token.includes('/') || /\.(?:js|mjs|cjs)$/.test(token);
}

/**
 * `rest` is exactly the configured args, or those args after a single script
 * path. A later mention of the same args (`npx -y eslint @playwright/mcp@latest`)
 * is a tool shell, not the configured command.
 */
function argsAreInvocation(rest: string[], args: string[]): boolean {
  const cleaned = rest.filter((t) => t);
  if (listEq(cleaned, args)) { return true; }
  return cleaned.length === args.length + 1
    && looksLikeScript(cleaned[0] ?? '')
    && listEq(cleaned.slice(1), args);
}

/**
 * `sh -c "…"`, `bash -lc "…"`: the script string is the command line.
 * Only an argv of exactly three elements (shell, flag, script). A longer
 * argv, or a script whose first token is not the configured command, is a
 * tool shell that merely mentions the MCP command.
 */
function shellScriptArgv(argv: string[]): string[] | null {
  if (argv.length !== 3) { return null; }
  const sh = commandBasename(argv[0] ?? '');
  if (sh !== 'sh' && sh !== 'bash' && sh !== 'dash') { return null; }
  const flag = argv[1] ?? '';
  if (flag !== '-c' && flag !== '-lc' && flag !== '-cl') { return null; }
  const parts = (argv[2] ?? '').split(/\s+/).filter(Boolean);
  return parts.length ? parts : null;
}

/**
 * PURE: does `argv` look like grok spawned this configured MCP command?
 *
 * Signal choice (documented): the CLI knows the stdio command lines it
 * configured for the agent, not which of grok's direct children are MCP
 * servers versus tool shells. A direct child is an MCP server when its
 * argv matches one of those command lines:
 *   1. argv[0] is the configured command (path or basename) and the rest of
 *      argv IS the configured args, or those args after one script path
 *      (`node <file> <args>`). A command with no args matches only an argv
 *      that is just that command, so a tool shell that merely starts with
 *      `node` or `npx` is not an MCP server. The command token has to be
 *      argv[0]: `docker run … npx -y @playwright/mcp@latest` is a tool shell.
 *   2. The same rule on a `sh`/`bash -c`/`-lc` script, so
 *      `sh -c "npx -y pkg"` matches and `sh -c "echo npx -y pkg"` does not.
 *   3. Otherwise, when argv[0] is `node`/`nodejs` and its script (the first
 *      non-flag argument, skipping `-r`/`--require` and the path that
 *      follows) lies under `node_modules` and every non-flag configured arg
 *      of 3+ characters is a directory segment of that script. A trailing
 *      `@latest` / `@next` / `@canary` / `@<version>` is stripped. That
 *      catches grok resolving `npx -y @playwright/mcp@latest` to
 *      `node /…/node_modules/@playwright/mcp/cli.js`. `ls`, `cat`, `rg` or
 *      `find` of that directory do not match, nor does a bare package token.
 *      A `node_modules/.bin/<name>` shim with no package segment does not
 *      match either; the `npx` process grok still has as the direct child
 *      matches rule 1. `.` / `..` and flags are ignored.
 */
export function argvMatchesMcpCommand(argv: string[], specs: readonly McpCommandSpec[]): boolean {
  if (!argv.length || !specs.length) { return false; }
  const shelled = shellScriptArgv(argv);
  for (const spec of specs) {
    if (!spec.command) { continue; }
    const args = spec.args ?? [];
    if (argvHasCommand(argv, spec.command, args)) { return true; }
    if (shelled && argvHasCommand(shelled, spec.command, args)) { return true; }
    if (npmRetitledInvocation(argv, spec.command, args)) { return true; }
    if (packageArgsInCmdline(argv, args)) { return true; }
  }
  return false;
}

/**
 * npm (7+) overwrites its argv with process.title, so the direct child grok
 * starts for `npx -y <pkg> <args>` (or `npm exec ...`) reads back from
 * /proc/<pid>/cmdline as ONE element, `npm exec <pkg> <args>`, with npm's own
 * flags (`-y`, `--yes`) dropped. Match the positional configured args exactly.
 */
function npmRetitledInvocation(argv: string[], command: string, args: string[]): boolean {
  if (argv.length !== 1) { return false; }
  const parts = (argv[0] ?? '').split(/\s+/).filter(Boolean);
  if (parts.length < 3 || parts[0] !== 'npm' || parts[1] !== 'exec') { return false; }
  const base = commandBasename(command);
  let cfg = args;
  if (base === 'npm') {
    if (cfg[0] !== 'exec' && cfg[0] !== 'x') { return false; }
    cfg = cfg.slice(1);
  } else if (base !== 'npx') { return false; }
  const positional = cfg.filter((a) => a && !a.startsWith('-'));
  return positional.length > 0 && listEq(parts.slice(2), positional);
}

function argvHasCommand(argv: string[], command: string, args: string[]): boolean {
  if (!argv.length || !isCommandToken(argv[0] ?? '', command)) { return false; }
  if (args.length === 0) { return argv.slice(1).every((t) => !t); }
  return argsAreInvocation(argv.slice(1), args);
}

/**
 * True when `element` is a real install path containing `needle` as one
 * directory segment (`/needle/`, a trailing `/needle`, or `/needle@`).
 * Bare tokens and shell snippets (anything with whitespace, or a relative
 * path that is not under `node_modules`) do not match.
 */
function pathArgHasSegment(element: string, needle: string): boolean {
  if (!element || !needle || /\s/.test(element)) { return false; }
  if (!element.startsWith('/') && !element.includes('node_modules/')) { return false; }
  const mark = `/${needle}`;
  const at = element.indexOf(mark);
  if (at < 0) { return false; }
  const after = at + mark.length;
  if (after === element.length) { return true; }
  const c = element.charAt(after);
  return c === '/' || c === '@';
}

const NODE_FLAG_WITH_ARG = new Set(['-r', '--require', '-e', '--eval', '--import', '--loader', '--experimental-loader', '-p', '--print']);

function isNodeBin(token: string): boolean {
  const b = commandBasename(token);
  return b === 'node' || b === 'nodejs';
}

/** The script `node` will execute: first real argument, not a flag or a `-r` preload. */
function nodeScriptArg(argv: string[]): string | null {
  if (!argv.length || !isNodeBin(argv[0] ?? '')) { return null; }
  let i = 1;
  while (i < argv.length) {
    const t = argv[i] ?? '';
    if (!t || t === '--') { i++; break; }
    if (t.startsWith('-')) {
      i += NODE_FLAG_WITH_ARG.has(t) ? 2 : 1;
      continue;
    }
    return t;
  }
  while (i < argv.length) {
    const t = argv[i] ?? '';
    if (t && !t.startsWith('-')) { return t; }
    i++;
  }
  return null;
}

/**
 * Resolved `npx` launch: `node` whose script path is the package under
 * `node_modules`. Other commands that merely name that directory are not it.
 */
function packageArgsInCmdline(argv: string[], args: string[]): boolean {
  const script = nodeScriptArg(argv);
  if (!script || !script.includes('node_modules/')) { return false; }
  const sig: string[] = [];
  for (const a of args) {
    if (!a || a.startsWith('-') || a === '.' || a === '..') { continue; }
    const stripped = a.replace(/@(?:latest|next|canary|\d[\w.-]*)$/, '');
    if (stripped.length >= 3) { sig.push(stripped); }
  }
  if (!sig.length) { return false; }
  return sig.every((s) => pathArgHasSegment(script, s));
}

/** `/proc/<pid>/cmdline` as argv. [] on non-Linux, or when the process is gone. */
export function readProcArgv(pid: number): string[] {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) { return []; }
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    if (!raw) { return []; }
    const parts = raw.split('\0');
    if (parts.length && parts[parts.length - 1] === '') { parts.pop(); }
    return parts.filter((s) => s !== '');
  } catch { return []; }
}

function pushMcpSpec(specs: McpCommandSpec[], seen: Set<string>, command: unknown, args: unknown): void {
  if (typeof command !== 'string' || !command.trim()) { return; }
  const a = Array.isArray(args) ? args.map((x) => String(x)) : [];
  const key = `${command}\0${a.join('\0')}`;
  if (seen.has(key)) { return; }
  seen.add(key);
  specs.push({ command, args: a });
}

/**
 * Stdio MCP command lines the CLI configured for the agent in `root`.
 * Grok starts these as direct children (its own session). Sources, in order:
 *   • `<root>/.mcp.json` `mcpServers` — the file grok itself reads
 *   • `<root>/.grok/config.toml` `[mcp_servers.*]` — the same set this CLI fans out
 *   • ACP `mcpServers` passed on session/new for an attached folder
 *     (`grokAttachedAcpMcpServers`; not written into a file the user shares)
 * Remote (url) entries and disabled entries are skipped: they start no process.
 * Never throws.
 */
export function configuredGrokMcpCommands(root: string): McpCommandSpec[] {
  const specs: McpCommandSpec[] = [];
  const seen = new Set<string>();
  try {
    const mcp = readJsonConfig(path.join(root, '.mcp.json'));
    const servers = mcp.ok ? mcp.value['mcpServers'] : undefined;
    if (servers && typeof servers === 'object' && !Array.isArray(servers)) {
      for (const raw of Object.values(servers as Record<string, unknown>)) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { continue; }
        const e = raw as Record<string, unknown>;
        if (e['enabled'] === false || e['disabled'] === true) { continue; }
        if (typeof e['url'] === 'string' && e['url']) { continue; }
        pushMcpSpec(specs, seen, e['command'], e['args']);
      }
    }
    try {
      const text = fs.readFileSync(path.join(root, '.grok', 'config.toml'), 'utf8');
      for (const t of parseGrokMcpToml(text)) {
        if (!t.enabled || t.url || !t.command) { continue; }
        pushMcpSpec(specs, seen, t.command, t.args ?? []);
      }
    } catch { /* no project grok toml */ }
    for (const s of grokAttachedAcpMcpServers(root)) { pushMcpSpec(specs, seen, s.command, s.args); }
  } catch { /* unreadable workspace — treat as no MCP servers */ }
  return specs;
}

/**
 * `pid` → whether that process's argv is one of the MCP commands configured
 * for `root`. Cached per pid for the lifetime of the closure (one recycle
 * check / one stop). Linux reads `/proc/<pid>/cmdline`; elsewhere it is
 * always false (non-Linux kill behaviour does not consult it).
 */
export function mcpServerChildMatcher(root: string): (pid: number) => boolean {
  const specs = configuredGrokMcpCommands(root);
  const cache = new Map<number, boolean>();
  return (pid: number): boolean => {
    const hit = cache.get(pid);
    if (hit !== undefined) { return hit; }
    const match = argvMatchesMcpCommand(readProcArgv(pid), specs);
    cache.set(pid, match);
    return match;
  };
}

/**
 * RSS + swap in MB of the given pids AND all their descendants (each pid once),
 * split into grok's own processes and the rest. Much of a bloated grok sits in
 * swap, so RSS alone under-counts it. Linux: /proc (VmRSS + VmSwap; agent-owned
 * detached daemons are left out — see TreeMem — but a session split below an
 * MCP server is counted when `opts.isMcpChild` identifies that server). macOS /
 * other POSIX: one `ps` call (RSS only, no split: grokMb = total); Windows:
 * null. Never throws.
 */
export function processTreeMem(rootPids: Array<number | undefined>, opts?: { isMcpChild?: (pid: number) => boolean }): TreeMem | null {
  const pids = rootPids.filter((p): p is number => typeof p === 'number' && p > 1);
  if (!pids.length || process.platform === 'win32') { return null; }
  try {
    if (process.platform === 'linux') {
      const table = snapshotProcessTable();
      if (!table) { return null; }
      const roots = new Set(pids);
      const desc = new Set<number>();
      const detached = new Set<number>();
      for (const p of pids) {
        const d = descendantsIn(table, p).filter((x) => !roots.has(x));
        const off = new Set(detachedDescendants(p, d, table, processSessionId, { isMcpChild: opts?.isMcpChild }));
        for (const x of d) { if (off.has(x)) { detached.add(x); } else { desc.add(x); } }
      }
      for (const x of detached) { desc.delete(x); }
      return sumTreeMem(pids, [...desc], sampleProcLinux, [...detached].sort((a, b) => a - b));
    }
    const mb = processTreeRssMbPs(pids);
    return mb === null ? null : { rssMb: mb, swapMb: 0, totalMb: mb, grokMb: mb, childrenMb: 0, detachedPids: [] };
  } catch { return null; }
}

/**
 * Total RSS in MB of the given pids AND all their descendants (each pid counted
 * once). Linux: /proc; macOS/other POSIX: one `ps -A -o pid=,ppid=,rss=` call;
 * Windows: null (not measured — age/turn limits still apply). Never throws.
 */
export function processTreeRssMb(rootPids: Array<number | undefined>): number | null {
  const pids = rootPids.filter((p): p is number => typeof p === 'number' && p > 1);
  if (!pids.length || process.platform === 'win32') { return null; }
  try {
    if (process.platform !== 'linux') { return processTreeRssMbPs(pids); }
    {
      const table = snapshotProcessTable();
      if (!table) { return null; }
      const all = new Set<number>();
      for (const p of pids) { all.add(p); for (const d of descendantsIn(table, p)) { all.add(d); } }
      let kb = 0; let seen = 0;
      for (const p of all) {
        try { const v = parseVmRssKb(fs.readFileSync(`/proc/${p}/status`, 'utf8')); if (v !== null) { kb += v; seen++; } } catch { /* exited */ }
      }
      return seen ? kb / 1024 : null;
    }
  } catch { return null; }
}

/** RSS-only tree total via one `ps` call (non-Linux POSIX). */
function processTreeRssMbPs(pids: number[]): number | null {
  try {
    const r = child_process.spawnSync('ps', ['-A', '-o', 'pid=,ppid=,rss='], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    if (r.status !== 0 || typeof r.stdout !== 'string') { return null; }
    const table = new Map<number, number>(); const rss = new Map<number, number>();
    for (const line of r.stdout.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
      if (m) { table.set(Number(m[1]), Number(m[2])); rss.set(Number(m[1]), Number(m[3])); }
    }
    const all = new Set<number>();
    for (const p of pids) { all.add(p); for (const d of descendantsIn(table, p)) { all.add(d); } }
    let kb = 0; let seen = 0;
    for (const p of all) { const v = rss.get(p); if (v !== undefined) { kb += v; seen++; } }
    return seen ? kb / 1024 : null;
  } catch { return null; }
}

// ── stray leader-client sweep ────────────────────────────────────────────────

/**
 * PURE matcher: is this argv a grok LEADER CLIENT bound to `socket`
 * (`grok agent [opts] --leader --leader-socket <socket> [opts] stdio`)? The leader
 * DAEMON itself (`grok agent … leader … --leader-socket <socket>`, no `stdio`)
 * and clients of any other socket never match.
 */
export function isLeaderClientArgv(argv: string[], socket: string): boolean {
  if (!argv.length || !socket) { return false; }
  if (!/grok/i.test(path.basename(argv[0] || ''))) { return false; }
  if (!argv.includes('agent')) { return false; }
  if (argv[argv.length - 1] !== 'stdio') { return false; }
  if (argv.includes('leader')) { return false; }        // the daemon subcommand
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--leader-socket' && argv[i + 1] === socket) { return true; }
    if (argv[i] === `--leader-socket=${socket}`) { return true; }
  }
  return false;
}

export interface ProcInfo { pid: number; ppid: number; uid: number; argv: string[] }

/**
 * PURE selection: which processes are STRAY leader clients of `socket` that this
 * agent may kill? Same uid only; never a pid in `keep` (the sessions this loop
 * holds) or a descendant of one (grok forks a per-turn worker with the same
 * argv); never a descendant of a pid in `keepParents` (the live keepalive — its
 * client may sit below a wrapper/shim). Ancestry comes from `table` (pid →
 * ppid, a full snapshot) when given, else from `procs` alone. A client below
 * another selected client is not listed: killing the parent's tree covers it.
 */
export function selectStrayLeaderClients(
  procs: ProcInfo[], socket: string, opts: { uid: number; keep?: Set<number>; keepParents?: Set<number>; table?: Map<number, number> },
): number[] {
  const parentOf = new Map<number, number>();
  for (const p of procs) { parentOf.set(p.pid, p.ppid); }
  if (opts.table) { for (const [pid, ppid] of opts.table) { parentOf.set(pid, ppid); } }
  const protectedBy = (pid: number): boolean => {
    let cur = parentOf.get(pid);
    for (let depth = 0; cur !== undefined && cur > 1 && depth < 64; depth++) {
      if (opts.keep?.has(cur) || opts.keepParents?.has(cur)) { return true; }
      cur = parentOf.get(cur);
    }
    return false;
  };
  const picked: number[] = [];
  for (const p of procs) {
    if (p.uid !== opts.uid) { continue; }
    if (opts.keep?.has(p.pid)) { continue; }
    if (!isLeaderClientArgv(p.argv, socket)) { continue; }
    if (protectedBy(p.pid)) { continue; }
    picked.push(p.pid);
  }
  const set = new Set(picked);
  return picked.filter((pid) => {
    let cur = parentOf.get(pid);
    for (let depth = 0; cur !== undefined && cur > 1 && depth < 64; depth++) {
      if (set.has(cur)) { return false; }
      cur = parentOf.get(cur);
    }
    return true;
  });
}

/** Linux process list (pid, ppid, uid, argv) from /proc. [] elsewhere. */
export function listProcsLinux(): ProcInfo[] {
  if (process.platform !== 'linux') { return []; }
  const out: ProcInfo[] = [];
  let names: string[] = [];
  try { names = fs.readdirSync('/proc'); } catch { return []; }
  for (const name of names) {
    if (!/^\d+$/.test(name)) { continue; }
    try {
      const raw = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8');
      if (!raw || !raw.includes('stdio')) { continue; }   // cheap pre-filter
      const argv = raw.split('\0').filter((s, i, a) => !(s === '' && i === a.length - 1));
      const uid = fs.statSync(`/proc/${name}`).uid;
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
      const rp = stat.lastIndexOf(')');
      const ppid = Number(stat.slice(rp + 2).split(' ')[1]);
      out.push({ pid: Number(name), ppid, uid, argv });
    } catch { /* vanished / not ours to read */ }
  }
  return out;
}
