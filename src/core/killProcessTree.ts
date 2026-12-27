// ---------------------------------------------------------------------------
// killProcessTree — cross-platform, best-effort process-tree termination.
//
// The problem: `child.kill('SIGKILL')` (and `process.kill(pid)`) only ever
// targets the PARENT process. When that parent has spawned its own children —
// e.g. grok headless spawns node / tool subprocesses — those descendants are
// re-parented to init/PID 1 and keep running (burning tokens, holding ports,
// looking "stuck"). On Windows this is worse: nothing reaps grok's tree at all,
// so "Stop all" leaves grok.exe + children orphaned.
//
// This util reaps the WHOLE tree on every platform:
//   • win32:        `taskkill /PID <pid> /T /F` — /T kills the tree, /F forces,
//                   no admin needed for your own processes.
//   • linux:        walk /proc to collect every transitive descendant, SIGKILL
//                   each descendant first (before the parent, so nothing gets
//                   re-parented and saved), then kill the process GROUP (for
//                   detached children) and finally the pid itself.
//   • darwin/other: collect descendants from one `ps -A -o pid=,ppid=` snapshot
//                   (same order: descendants first), then the GROUP + the pid.
//
// Every syscall is wrapped in try/catch: this function is best-effort and MUST
// NEVER throw — callers invoke it from teardown/signal paths.
// ---------------------------------------------------------------------------

import * as child_process from 'child_process';
import * as fs from 'fs';

/**
 * Build the `taskkill` argv used on win32. Pulled out as a pure function so it
 * can be unit-tested without actually being on Windows.
 */
export function taskkillArgs(pid: number): string[] {
  return ['/PID', String(pid), '/T', '/F'];
}

/** One process-table snapshot: pid → ppid (POSIX). */
export type ProcessTable = Map<number, number>;

/** Snapshot via /proc (linux). null when /proc is unavailable. */
function processTableProc(): ProcessTable | null {
  try {
    const table: ProcessTable = new Map();
    for (const name of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) { continue; }
      try {
        const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
        // The comm (field 2) is wrapped in parens and may itself contain spaces
        // or ')'. Everything after the LAST ')' is space-delimited and stable:
        //   <state> <ppid> <pgrp> ...
        const rparen = stat.lastIndexOf(')');
        if (rparen < 0) { continue; }
        const ppid = Number(stat.slice(rparen + 2).split(' ')[1]);
        if (Number.isFinite(ppid)) { table.set(Number(name), ppid); }
      } catch { /* process vanished mid-scan */ }
    }
    return table;
  } catch { return null; }
}

/** Snapshot via ONE `ps -A` call (darwin / other POSIX). null when unavailable. */
function processTablePs(): ProcessTable | null {
  try {
    const r = child_process.spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    if (r.status !== 0 || typeof r.stdout !== 'string') { return null; }
    const table: ProcessTable = new Map();
    for (const line of r.stdout.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (m) { table.set(Number(m[1]), Number(m[2])); }
    }
    return table;
  } catch { return null; }
}

/** Counter of process-table snapshots taken (test/diagnostic seam: one per kill at most). */
let _snapshots = 0;
export function processTableSnapshotCount(): number { return _snapshots; }

/** One snapshot of the process table on this platform (null on win32 / failure). */
export function snapshotProcessTable(): ProcessTable | null {
  if (process.platform === 'win32') { return null; }
  _snapshots++;
  return process.platform === 'linux' ? (processTableProc() ?? processTablePs()) : processTablePs();
}

/** Transitive descendants of `pid` in a snapshot, parents before children. */
export function descendantsIn(table: ProcessTable, pid: number): number[] {
  const childrenByParent = new Map<number, number[]>();
  for (const [c, pp] of table) {
    const arr = childrenByParent.get(pp);
    if (arr) { arr.push(c); } else { childrenByParent.set(pp, [c]); }
  }
  const out: number[] = [];
  const stack = [pid];
  const seen = new Set<number>([pid]);
  while (stack.length) {
    const cur = stack.pop() as number;
    for (const c of childrenByParent.get(cur) ?? []) {
      if (seen.has(c)) { continue; }
      seen.add(c);
      out.push(c);
      stack.push(c);
    }
  }
  return out;
}

/** Every transitive descendant pid of `pid` on this platform ([] on win32). */
export function collectDescendants(pid: number): number[] {
  if (!Number.isInteger(pid) || pid <= 1 || process.platform === 'win32') { return []; }
  const t = snapshotProcessTable();
  return t ? descendantsIn(t, pid) : [];
}

/**
 * Session id (/proc/<pid>/stat field 6) of `pid`, or null (not Linux / gone).
 * A process that called setsid() (a daemon the agent detached on purpose) has a
 * different session from the tree it was started in. Never throws.
 */
export function processSessionId(pid: number): number | null {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) { return null; }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // After the last ')': <state> <ppid> <pgrp> <session> ...
    const sid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[3]);
    return Number.isInteger(sid) && sid >= 0 ? sid : null;
  } catch { return null; }
}

/**
 * PURE: which of `descendants` (parents before children, as descendantsIn
 * returns them) were detached into their own session BELOW the root's direct
 * children: a process whose session differs from its PARENT's, plus everything
 * under it. Direct children of `root` are never detached, whatever their
 * session: grok itself starts its MCP servers and tool commands with setsid(),
 * so those are grok's own children, not daemons the agent left behind.
 * Unknown sessions (null) are never treated as detached.
 */
export function detachedDescendants(
  root: number, descendants: number[], table: ProcessTable | null,
  sessionOf: (pid: number) => number | null = processSessionId,
): number[] {
  if (!table) { return []; }
  const off = new Set<number>();
  for (const d of descendants) {
    const parent = table.get(d);
    if (parent === undefined || parent === root) { continue; }
    if (off.has(parent)) { off.add(d); continue; }
    const s = sessionOf(d);
    const ps = sessionOf(parent);
    if (s !== null && ps !== null && s !== ps) { off.add(d); }
  }
  return descendants.filter((d) => off.has(d));
}

/**
 * Is `pid` still a live process? A ZOMBIE (exited, not yet reaped by its parent)
 * counts as dead — it holds no resources and can do no more work. Never throws.
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) { return false; }
  try { process.kill(pid, 0); }
  catch (err) { return (err as NodeJS.ErrnoException)?.code === 'EPERM'; } // EPERM ⇒ exists, not ours
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0];
      if (state === 'Z' || state === 'X') { return false; }
    } catch { return false; } // vanished between the two checks
  }
  return true;
}

/**
 * This process's group id (POSIX), or 0 when it cannot be determined. Linux
 * reads /proc/self/stat; elsewhere one `ps` call. Never throws.
 */
export function ownProcessGroup(): number {
  if (process.platform === 'win32') { return 0; }
  try {
    if (process.platform === 'linux') {
      const stat = fs.readFileSync('/proc/self/stat', 'utf8');
      const pgrp = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
      return Number.isInteger(pgrp) && pgrp > 0 ? pgrp : 0;
    }
    // darwin/BSD: a `ps` spawn — cache a positive answer (node never setsid()s itself).
    if (_ownPgrp > 0) { return _ownPgrp; }
    const r = child_process.spawnSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    const pgrp = Number(String(r.stdout ?? '').trim());
    if (Number.isInteger(pgrp) && pgrp > 0) { _ownPgrp = pgrp; return pgrp; }
    return 0;
  } catch { return 0; }
}
let _ownPgrp = 0;

/** Cached ancestor chain, valid while our ppid is unchanged (a re-parent — our
 *  parent died — changes process.ppid and invalidates it). */
let _ancestorCache: { ppid: number; set: Set<number> } | null = null;

function ancestorsFrom(parentOf: (p: number) => number): Set<number> {
  const out = new Set<number>([process.pid]);
  if (process.ppid > 0) { out.add(process.ppid); }
  let cur = process.ppid;
  for (let i = 0; i < 256 && Number.isInteger(cur) && cur > 1; i++) {
    out.add(cur);
    cur = parentOf(cur);
  }
  return out;
}

function parentFromProc(p: number): number {
  try {
    const stat = fs.readFileSync(`/proc/${p}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
  } catch { return 0; }
}

/**
 * This process and its ancestor chain (parent, grandparent, … up to init), so a
 * tree kill can never take out ourselves or whoever spawned us (B6). Cached
 * until our ppid changes. Linux walks /proc (a few small reads); darwin/other
 * derive it from a process-table snapshot — `table` when the caller already has
 * one, else ONE `ps` call; win32 knows only self + parent. Always contains
 * process.pid (and process.ppid when > 0). Never throws.
 */
export function selfAndAncestors(table?: ProcessTable | null): Set<number> {
  const ppid = process.ppid;
  if (_ancestorCache && _ancestorCache.ppid === ppid) { return _ancestorCache.set; }
  let set: Set<number>;
  try {
    if (process.platform === 'win32') {
      set = new Set<number>([process.pid]);
      if (ppid > 0) { set.add(ppid); }
    } else if (process.platform === 'linux' && !table) {
      set = ancestorsFrom(parentFromProc);
    } else {
      const t = table ?? snapshotProcessTable();
      set = t ? ancestorsFrom((p) => t.get(p) ?? 0) : new Set<number>([process.pid, ppid].filter((x) => x > 0));
    }
  } catch { set = new Set<number>([process.pid, ppid].filter((x) => x > 0)); }
  _ancestorCache = { ppid, set };
  return set;
}

/** Test seam: drop the cached ancestor chain. */
export function __resetAncestorCacheForTest(): void { _ancestorCache = null; }

/**
 * Force-kill an entire process tree rooted at `pid`, cross-platform.
 * Best-effort and never throws. Default signal is SIGKILL.
 *
 * Refuses (no-op) when `pid` is THIS process or one of its ANCESTORS: the
 * descendant walk would otherwise signal us and our siblings, and `kill(-pid)`
 * on an ancestor's group would take out whoever spawned us. Self + ancestors are
 * also never signalled as "descendants". Returns false when refused. At most ONE
 * process-table snapshot per call (shared by the ancestor check on darwin/BSD
 * and the descendant walk); `opts.table` reuses the caller's.
 */
export function killProcessTree(pid: number, opts?: { signal?: NodeJS.Signals; table?: ProcessTable | null; keepDetached?: boolean }): boolean {
  const signal = opts?.signal ?? 'SIGKILL';
  if (!Number.isInteger(pid) || pid <= 1) { return false; }
  let table: ProcessTable | null | undefined = opts?.table;
  // darwin/BSD: one snapshot serves both the (uncached) ancestor check and the walk.
  if (table === undefined && process.platform !== 'linux' && process.platform !== 'win32'
    && !(_ancestorCache && _ancestorCache.ppid === process.ppid)) {
    table = snapshotProcessTable();
  }
  let protectedPids: Set<number>;
  try { protectedPids = selfAndAncestors(table); } catch { protectedPids = new Set([process.pid, process.ppid]); }
  if (protectedPids.has(pid)) { return false; }

  if (process.platform === 'win32') {
    try {
      child_process.spawnSync('taskkill', taskkillArgs(pid), { stdio: 'ignore', windowsHide: true });
    } catch { /* best effort */ }
    return true;
  }

  // POSIX. Kill descendants FIRST so a killed parent can't re-parent live
  // children to init before we reach them (that is the orphan bug).
  if (table === undefined) { table = snapshotProcessTable(); }
  const desc = table ? descendantsIn(table, pid) : [];
  // keepDetached: leave descendants that moved to their own session (setsid) alone.
  const keep = opts?.keepDetached ? new Set(detachedDescendants(pid, desc, table)) : null;
  for (const d of desc) {
    if (protectedPids.has(d) || keep?.has(d)) { continue; }
    try { process.kill(d, signal); } catch { /* already gone */ }
  }
  // Kill the process GROUP if the child was spawned detached (its own group
  // leader). Harmless no-op / ESRCH otherwise — EXCEPT when `pid` leads OUR OWN
  // group (we are that leader, or a parent like the desktop app / a harness
  // client / npm is): then -pid would signal ourselves and everyone who spawned
  // us. Never group-kill our own group.
  if (pid !== process.pid && pid !== ownProcessGroup()) {
    try { process.kill(-pid, signal); } catch { /* not a group leader or gone */ }
  }
  // Finally the pid itself.
  try { process.kill(pid, signal); } catch { /* already gone */ }
  return true;
}

/** Convenience: reap several process trees, best-effort. */
export function killProcessTreeByPids(pids: number[]): void {
  for (const pid of pids) {
    try { killProcessTree(pid); } catch { /* best effort */ }
  }
}

/**
 * Kill the whole tree rooted at `pid` and resolve once every process of it has
 * exited (the descendant set is snapshotted BEFORE the kill, so re-parented
 * grandchildren are still awaited). Resolves true when all are gone, false if
 * any survived `timeoutMs` (default 5 s). Never throws.
 */
export async function killProcessTreeAndWait(
  pid: number,
  opts?: { signal?: NodeJS.Signals; timeoutMs?: number },
): Promise<boolean> {
  try {
    if (!Number.isInteger(pid) || pid <= 1) { return true; }
    // ONE snapshot: the ancestor check, the awaited set and the kill walk share it.
    const table = snapshotProcessTable();
    const protectedPids = selfAndAncestors(table);
    if (protectedPids.has(pid)) { return false; } // refused: never kill ourselves / our ancestors
    const tree = [pid, ...(table ? descendantsIn(table, pid) : [])].filter((p) => !protectedPids.has(p));
    killProcessTree(pid, { signal: opts?.signal, table });
    const deadline = Date.now() + Math.max(0, opts?.timeoutMs ?? 5000);
    for (;;) {
      if (!tree.some(isPidAlive)) { return true; }
      if (Date.now() >= deadline) { return false; }
      await new Promise<void>((r) => setTimeout(r, 25));
    }
  } catch { return false; }
}

/**
 * GRACEFUL tree stop: SIGTERM the whole tree rooted at `pid` (descendants
 * first, then the group + the pid), wait up to `graceMs` (default 8 s) for every
 * process of it to exit, then SIGKILL whatever is left and wait up to
 * `killWaitMs` (default 3 s) more. The tree is snapshotted ONCE before the
 * SIGTERM, so re-parented children are still escalated. Same self/ancestor
 * protection as killProcessTree. Resolves true when the whole tree is gone.
 * `graceMs <= 0` → straight SIGKILL. Never throws.
 */
export async function terminateProcessTree(
  pid: number,
  opts?: { graceMs?: number; killWaitMs?: number; onEscalate?: (survivors: number[]) => void; keepDetached?: boolean },
): Promise<boolean> {
  try {
    if (!Number.isInteger(pid) || pid <= 1) { return true; }
    const graceMs = Math.max(0, opts?.graceMs ?? 8000);
    const killWaitMs = Math.max(0, opts?.killWaitMs ?? 3000);
    const table = snapshotProcessTable();
    const protectedPids = selfAndAncestors(table);
    if (protectedPids.has(pid)) { return false; }
    const desc = table ? descendantsIn(table, pid) : [];
    const keep = opts?.keepDetached ? new Set(detachedDescendants(pid, desc, table)) : null;
    const tree = [pid, ...desc].filter((p) => !protectedPids.has(p) && !keep?.has(p));
    const keepDetached = !!opts?.keepDetached;
    const waitGone = async (ms: number): Promise<boolean> => {
      const deadline = Date.now() + ms;
      for (;;) {
        if (!tree.some(isPidAlive)) { return true; }
        if (Date.now() >= deadline) { return false; }
        await new Promise<void>((r) => setTimeout(r, 50));
      }
    };
    if (graceMs > 0) {
      killProcessTree(pid, { signal: 'SIGTERM', table, keepDetached });
      if (await waitGone(graceMs)) { return true; }
    }
    const survivors = tree.filter(isPidAlive);
    try { opts?.onEscalate?.(survivors); } catch { /* ignore */ }
    if (process.platform === 'win32') {
      killProcessTree(pid);
    } else {
      // Survivors individually (a re-parented child is no longer in pid's tree),
      // then the tree walk for anything spawned since the snapshot.
      for (const p of survivors) { if (p !== pid) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } } }
      killProcessTree(pid, { keepDetached });
    }
    return waitGone(killWaitMs);
  } catch { return false; }
}

/** Grace for stopping a grok process tree: env AUTODEV_GROK_KILL_GRACE_MS (default 8000; 0 = SIGKILL at once). */
export function grokKillGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  const v = Number(env['AUTODEV_GROK_KILL_GRACE_MS']);
  return Number.isFinite(v) && v >= 0 ? v : 8000;
}
