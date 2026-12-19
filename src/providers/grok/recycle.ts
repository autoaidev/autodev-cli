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
//   RSS   1500 MB  (process + descendants; Linux /proc, macOS one `ps` call,
//                   Windows: not measured → only age/turns apply)
//   age   6 h
//   turns 150
// Config: ~/.autodev/config.json `grokRecycle: { enabled, maxRssMb, maxAgeHours,
// maxTurns }` (`autodev config set grokRecycle.maxRssMb 2000 --user`).
// Env wins: AUTODEV_GROK_RECYCLE=off|0 disables; AUTODEV_GROK_RECYCLE_RSS_MB,
// AUTODEV_GROK_RECYCLE_AGE_H, AUTODEV_GROK_RECYCLE_TURNS override one limit.
//
// Everything decision-shaped here is PURE (unit-tested in
// test/grokRecycle.smoke.mjs); the /proc readers are thin and best-effort.
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as child_process from 'child_process';
import { snapshotProcessTable, descendantsIn } from '../../core/killProcessTree';

export interface RecycleLimits {
  enabled: boolean;
  /** Max RSS of the backend process tree, MB (0 = no RSS limit). */
  maxRssMb: number;
  /** Max backend age, hours (0 = no age limit). */
  maxAgeHours: number;
  /** Max turns served by one backend (0 = no turn limit). */
  maxTurns: number;
}

export const RECYCLE_DEFAULTS: Readonly<RecycleLimits> = Object.freeze({
  enabled: true, maxRssMb: 1500, maxAgeHours: 6, maxTurns: 150,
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
  const c = configObj && typeof configObj === 'object' ? (configObj as Record<string, unknown>)['grokRecycle'] : undefined;
  if (c && typeof c === 'object' && !Array.isArray(c)) {
    const g = c as Record<string, unknown>;
    if (g['enabled'] === false) { out.enabled = false; }
    out.maxRssMb = num(g['maxRssMb']) ?? out.maxRssMb;
    out.maxAgeHours = num(g['maxAgeHours']) ?? out.maxAgeHours;
    out.maxTurns = num(g['maxTurns']) ?? out.maxTurns;
  }
  const master = String(env['AUTODEV_GROK_RECYCLE'] ?? '').trim();
  if (master) { out.enabled = !OFF.test(master); }
  out.maxRssMb = num(env['AUTODEV_GROK_RECYCLE_RSS_MB']) ?? out.maxRssMb;
  out.maxAgeHours = num(env['AUTODEV_GROK_RECYCLE_AGE_H']) ?? out.maxAgeHours;
  out.maxTurns = num(env['AUTODEV_GROK_RECYCLE_TURNS']) ?? out.maxTurns;
  return out;
}

let _limitsCache: { at: number; key: string; limits: RecycleLimits } | null = null;

/** Limits from the real ~/.autodev/config.json + process.env (cached 60 s). */
export function currentRecycleLimits(now = Date.now()): RecycleLimits {
  const env = process.env;
  const key = ['AUTODEV_GROK_RECYCLE', 'AUTODEV_GROK_RECYCLE_RSS_MB', 'AUTODEV_GROK_RECYCLE_AGE_H', 'AUTODEV_GROK_RECYCLE_TURNS'].map((k) => env[k] ?? '').join('|');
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
  /** Backend tree RSS in MB, or null when it could not be measured. */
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
    return { recycle: true, reason: `RSS ${Math.round(i.rssMb)} MB > ${l.maxRssMb} MB` };
  }
  if (l.maxAgeHours > 0 && i.ageMs > l.maxAgeHours * 3_600_000) {
    return { recycle: true, reason: `age ${(i.ageMs / 3_600_000).toFixed(1)} h > ${l.maxAgeHours} h` };
  }
  if (l.maxTurns > 0 && i.turns >= l.maxTurns) {
    return { recycle: true, reason: `${i.turns} turns >= ${l.maxTurns}` };
  }
  return { recycle: false };
}

// ── RSS ─────────────────────────────────────────────────────────────────────

/** VmRSS (kB) from a /proc/<pid>/status body, or null. PURE. */
export function parseVmRssKb(status: string): number | null {
  const m = /^VmRSS:\s+(\d+)\s*kB/m.exec(status);
  return m ? Number(m[1]) : null;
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
    if (process.platform === 'linux') {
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
