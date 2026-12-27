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
//                   the agent detached into their own session are not counted and
//                   not killed by a recycle.
//   age   6 h
//   turns 150
//   hard  max(2 × memory, 3500) MB — checked DURING a turn (1.10.9, tui.ts
//         interruptGrokTurn): cancel the turn, recycle, continue the task.
// Config: ~/.autodev/config.json `grokRecycle: { enabled, maxRssMb, maxAgeHours,
// maxTurns, hardMaxMb }` (`autodev config set grokRecycle.maxRssMb 2000 --user`).
// Env wins: AUTODEV_GROK_RECYCLE=off|0 disables; AUTODEV_GROK_RECYCLE_RSS_MB,
// AUTODEV_GROK_RECYCLE_AGE_H, AUTODEV_GROK_RECYCLE_TURNS,
// AUTODEV_GROK_RECYCLE_HARD_MB override one limit.
//
// Everything decision-shaped here is PURE (unit-tested in
// test/grokRecycle.smoke.mjs); the /proc readers are thin and best-effort.
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as child_process from 'child_process';
import { snapshotProcessTable, descendantsIn, detachedDescendants } from '../../core/killProcessTree';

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
}

/** Default mid-turn hard cap for a given soft limit. PURE. */
export function defaultHardMaxMb(maxRssMb: number): number {
  return Math.max(2 * (maxRssMb > 0 ? maxRssMb : 0), 3500);
}

export const RECYCLE_DEFAULTS: Readonly<RecycleLimits> = Object.freeze({
  enabled: true, maxRssMb: 1500, maxAgeHours: 6, maxTurns: 150, hardMaxMb: defaultHardMaxMb(1500),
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
  }
  const master = String(env['AUTODEV_GROK_RECYCLE'] ?? '').trim();
  if (master) { out.enabled = !OFF.test(master); }
  out.maxRssMb = num(env['AUTODEV_GROK_RECYCLE_RSS_MB']) ?? out.maxRssMb;
  out.maxAgeHours = num(env['AUTODEV_GROK_RECYCLE_AGE_H']) ?? out.maxAgeHours;
  out.maxTurns = num(env['AUTODEV_GROK_RECYCLE_TURNS']) ?? out.maxTurns;
  hard = num(env['AUTODEV_GROK_RECYCLE_HARD_MB']) ?? hard;
  // Unset → derived from the (resolved) soft limit, so raising maxRssMb raises it.
  out.hardMaxMb = hard ?? defaultHardMaxMb(out.maxRssMb);
  return out;
}

let _limitsCache: { at: number; key: string; limits: RecycleLimits } | null = null;

/** Limits from the real ~/.autodev/config.json + process.env (cached 60 s). */
export function currentRecycleLimits(now = Date.now()): RecycleLimits {
  const env = process.env;
  const key = ['AUTODEV_GROK_RECYCLE', 'AUTODEV_GROK_RECYCLE_RSS_MB', 'AUTODEV_GROK_RECYCLE_AGE_H', 'AUTODEV_GROK_RECYCLE_TURNS', 'AUTODEV_GROK_RECYCLE_HARD_MB'].map((k) => env[k] ?? '').join('|');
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
 * what the recycle limits compare. `detachedPids`: descendants that moved to
 * their own session (setsid daemons the agent started) — not counted, and not
 * killed by a recycle.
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
 * RSS + swap in MB of the given pids AND all their descendants (each pid once),
 * split into grok's own processes and the rest. Much of a bloated grok sits in
 * swap, so RSS alone under-counts it. Linux: /proc (VmRSS + VmSwap; descendants
 * in a different session than their root are left out — see TreeMem); macOS /
 * other POSIX: one `ps` call (RSS only, no split: grokMb = total); Windows:
 * null. Never throws.
 */
export function processTreeMem(rootPids: Array<number | undefined>): TreeMem | null {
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
        const off = new Set(detachedDescendants(p, d, table));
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
 * agent may kill? Same uid only; never a pid in `keep`; never a child of a pid
 * in `keepParents` (the live keepalive's own client).
 */
export function selectStrayLeaderClients(
  procs: ProcInfo[], socket: string, opts: { uid: number; keep?: Set<number>; keepParents?: Set<number> },
): number[] {
  const out: number[] = [];
  for (const p of procs) {
    if (p.uid !== opts.uid) { continue; }
    if (opts.keep?.has(p.pid)) { continue; }
    if (opts.keepParents?.has(p.ppid)) { continue; }
    if (isLeaderClientArgv(p.argv, socket)) { out.push(p.pid); }
  }
  return out;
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
