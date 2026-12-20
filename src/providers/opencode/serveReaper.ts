// ---------------------------------------------------------------------------
// opencode `serve` reaper (Linux /proc based — never `pkill -f`).
//
// The SDK fallback path spawns `opencode serve --hostname=127.0.0.1 --port=<p>`
// (p in our BASE_PORT..MAX_PORT range). `server.close()` only sends ONE SIGTERM
// to the direct child; a serve that ignores it, or one whose parent (the CLI /
// extension host) died, is left orphaned under init holding ~400 MB forever.
//
//  - reapOpencodeServePort(port): after server.close(), SIGTERM → SIGKILL (after
//    a grace) any same-uid serve on THAT port whose parent is us or init.
//  - sweepOrphanOpencodeServes(): before starting a new server, kill same-uid
//    serves in our port range whose parent is pid 1 (true orphans). A serve with
//    a live non-init parent is someone else's (another VS Code / CLI) — untouched.
//
// Kills are by PID only, and the identity (cmdline still the same serve on the
// same port) is re-checked right before every signal, so PID reuse can't make us
// kill an unrelated process.
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as path from 'path';

export const OPENCODE_PORT_MIN = 4096;
export const OPENCODE_PORT_MAX = 4200;

export interface OpencodeServeProc { pid: number; ppid: number; uid: number; port: number; }

/** Parse an argv (NUL-split /proc cmdline) → serve port, or null when not our serve. */
export function parseOpencodeServeArgv(argv: string[]): number | null {
  if (!argv.length) { return null; }
  // argv[0] is the binary (or node + script for a JS shim) — must be opencode.
  if (!argv.slice(0, 2).some(a => /opencode/i.test(path.basename(a)))) { return null; }
  if (!argv.includes('serve')) { return null; }
  if (!argv.includes('--hostname=127.0.0.1')) { return null; }
  const portArg = argv.find(a => a.startsWith('--port='));
  if (!portArg) { return null; }
  const port = Number(portArg.slice('--port='.length));
  if (!Number.isInteger(port) || port < OPENCODE_PORT_MIN || port > OPENCODE_PORT_MAX) { return null; }
  return port;
}

function readProc(procRoot: string, pid: number): OpencodeServeProc | null {
  try {
    const raw = fs.readFileSync(path.join(procRoot, String(pid), 'cmdline'), 'utf8');
    const argv = raw.split('\0').filter(Boolean);
    const port = parseOpencodeServeArgv(argv);
    if (port === null) { return null; }
    const status = fs.readFileSync(path.join(procRoot, String(pid), 'status'), 'utf8');
    const ppid = Number(/^PPid:\s*(\d+)/m.exec(status)?.[1]);
    const uid = Number(/^Uid:\s*(\d+)/m.exec(status)?.[1]);
    if (!Number.isFinite(ppid) || !Number.isFinite(uid)) { return null; }
    return { pid, ppid, uid, port };
  } catch { return null; }
}

/** All `opencode serve --hostname=127.0.0.1 --port=<our range>` processes visible in procRoot. */
export function listOpencodeServes(procRoot = '/proc'): OpencodeServeProc[] {
  let entries: string[] = [];
  try { entries = fs.readdirSync(procRoot); } catch { return []; }
  const out: OpencodeServeProc[] = [];
  for (const e of entries) {
    if (!/^\d+$/.test(e)) { continue; }
    const p = readProc(procRoot, Number(e));
    if (p) { out.push(p); }
  }
  return out;
}

export interface ReapOpts {
  procRoot?: string;
  uid?: number;
  selfPid?: number;
  graceMs?: number;
  kill?: (pid: number, sig: NodeJS.Signals) => void;
  log?: (msg: string) => void;
}

function _myUid(): number { return typeof process.getuid === 'function' ? process.getuid() : -1; }

/** SIGTERM now, SIGKILL after grace if the SAME serve (pid+port) is still there. */
function _terminate(p: OpencodeServeProc, o: Required<Pick<ReapOpts, 'procRoot' | 'graceMs' | 'kill'>>): void {
  const same = (): boolean => { const q = readProc(o.procRoot, p.pid); return !!q && q.port === p.port && q.uid === p.uid; };
  if (!same()) { return; }
  try { o.kill(p.pid, 'SIGTERM'); } catch { return; }
  const t = setTimeout(() => {
    if (same()) { try { o.kill(p.pid, 'SIGKILL'); } catch { /* gone */ } }
  }, o.graceMs);
  t.unref?.();
}

function _resolve(opts: ReapOpts) {
  return {
    procRoot: opts.procRoot ?? '/proc',
    uid: opts.uid ?? _myUid(),
    selfPid: opts.selfPid ?? process.pid,
    graceMs: opts.graceMs ?? 3000,
    kill: opts.kill ?? ((pid: number, sig: NodeJS.Signals) => { process.kill(pid, sig); }),
    log: opts.log ?? (() => { /* silent */ }),
  };
}

/** Linux-only: is the /proc reaper usable here? */
export function procReaperAvailable(procRoot = '/proc'): boolean {
  return process.platform === 'linux' && fs.existsSync(path.join(procRoot, 'self', 'status'));
}

/**
 * Reap the serve on `port` that WE own (parent = this process, or already
 * orphaned to init). Returns the PIDs signalled.
 */
export function reapOpencodeServePort(port: number | null, opts: ReapOpts = {}): number[] {
  if (!port) { return []; }
  const o = _resolve(opts);
  const onPort = listOpencodeServes(o.procRoot).filter(p => p.port === port && p.uid === o.uid && p.pid !== o.selfPid);
  // Roots: serves we spawned (parent = us) or already orphaned to init. Then add
  // their serve descendants — the npm `opencode` node shim spawnSync()s the native
  // binary with the same argv, and SIGTERM to the shim alone orphans that child.
  const hits = onPort.filter(p => p.ppid === o.selfPid || p.ppid === 1);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of onPort) {
      if (!hits.includes(p) && hits.some(h => h.pid === p.ppid)) { hits.push(p); grew = true; }
    }
  }
  // Children first so the native server dies even if the shim exits instantly.
  for (const p of [...hits].reverse()) { _terminate(p, o); }
  if (hits.length) { o.log(`OpenCode SDK: reaping serve process(es) on port ${port}: ${hits.map(h => h.pid).join(', ')}`); }
  return hits.map(h => h.pid);
}

/**
 * Kill same-uid serves in our port range whose parent is init (pid 1) — orphans
 * left by a crashed/killed host. Never touches a serve with a live parent.
 */
export function sweepOrphanOpencodeServes(opts: ReapOpts = {}): number[] {
  const o = _resolve(opts);
  const mine = listOpencodeServes(o.procRoot).filter(p => p.uid === o.uid && p.pid !== o.selfPid);
  const hits = mine.filter(p => p.ppid === 1);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of mine) {
      if (!hits.includes(p) && hits.some(h => h.pid === p.ppid && h.port === p.port)) { hits.push(p); grew = true; }
    }
  }
  for (const p of [...hits].reverse()) { _terminate(p, o); }
  if (hits.length) { o.log(`OpenCode SDK: reaped ${hits.length} orphaned opencode serve process(es): ${hits.map(h => `${h.pid}(:${h.port})`).join(', ')}`); }
  return hits.map(h => h.pid);
}
