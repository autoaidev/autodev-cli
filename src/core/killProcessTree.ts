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
 * Direct children of `root` that `isMcpChild` accepts, plus every descendant
 * under them (any session). Parents-before-children order is not required.
 * Empty when there is no table or no predicate. Never throws.
 *
 * A browser grok's Playwright (or any other) MCP server launched in its own
 * session sits here: the session split is below the MCP server, so the browser
 * belongs to that server. It is not an agent-owned detached daemon.
 */
export function mcpOwnedDescendants(
  root: number, descendants: number[], table: ProcessTable | null,
  isMcpChild?: (pid: number) => boolean,
): number[] {
  if (!table || !isMcpChild) { return []; }
  const owned = new Set<number>();
  for (const d of descendants) {
    if (table.get(d) !== root) { continue; }
    try { if (isMcpChild(d)) { owned.add(d); } } catch { /* not an MCP server */ }
  }
  if (!owned.size) { return []; }
  for (const d of descendants) {
    let cur = table.get(d);
    for (let i = 0; i < 256 && cur !== undefined && cur !== root && cur > 0; i++) {
      if (owned.has(cur)) { owned.add(d); break; }
      cur = table.get(cur);
    }
  }
  return descendants.filter((d) => owned.has(d));
}

/**
 * PURE: which of `descendants` (parents before children, as descendantsIn
 * returns them) were detached into their own session BELOW the root's direct
 * children AND are agent-owned: a process whose session differs from its
 * PARENT's, plus everything under it.
 *
 * Direct children of `root` are never detached, whatever their session: grok
 * itself starts its MCP servers and tool commands with setsid(), so those are
 * grok's own children, not daemons the agent left behind.
 *
 * A session split is agent-owned only when its ancestor chain under `root`
 * does not pass through a direct MCP-server child (`opts.isMcpChild`). A split
 * below an MCP server (Playwright's Chromium in its own session, and anything
 * that server detached) belongs to that server: it is omitted here, so callers
 * count it and kill it with the server. Splits below a tool shell — a direct
 * child that is not an MCP server — stay agent-owned and are left running.
 * A process whose own session can't be read is never treated as detached.
 * A process that HAS a session, whose parent session can't be read (the
 * parent was just killed and reaped), is detached: otherwise a setsid daemon
 * is killed a moment later, when the tree walk races the parent's exit.
 * No predicate keeps the previous behaviour for real session mismatches
 * (every below-child session split is agent-owned).
 */
export function detachedDescendants(
  root: number, descendants: number[], table: ProcessTable | null,
  sessionOf: (pid: number) => number | null = processSessionId,
  opts?: { isMcpChild?: (pid: number) => boolean },
): number[] {
  if (!table) { return []; }
  const underMcp = new Set(mcpOwnedDescendants(root, descendants, table, opts?.isMcpChild));
  const off = new Set<number>();
  for (const d of descendants) {
    const parent = table.get(d);
    if (parent === undefined || parent === root) { continue; }
    if (off.has(parent)) { off.add(d); continue; }
    if (underMcp.has(d)) { continue; }
    const s = sessionOf(d);
    const ps = sessionOf(parent);
    // Parent already gone: don't assume the child shared its session.
    if (s !== null && (ps === null || s !== ps)) { off.add(d); }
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

export interface KillTreeOptions {
  signal?: NodeJS.Signals;
  /** Reuse a snapshot. `undefined` takes one; `null` means "no table". */
  table?: ProcessTable | null;
  /**
   * Leave agent-owned detached daemons (see detachedDescendants) running.
   * Session splits under an MCP server are still signalled when `isMcpChild`
   * says the direct child is that server.
   */
  keepDetached?: boolean;
  /**
   * Linux: direct child of the killed root that is an MCP server grok started.
   * Ignored on other platforms (their kill behaviour is unchanged).
   */
  isMcpChild?: (pid: number) => boolean;
}

/** SIGKILL `pids`, children before parents, skipping `protectedPids` and `root`. Never throws. */
function sigkillDeepestFirst(pids: Iterable<number>, table: ProcessTable | null, protectedPids: Set<number>, root: number): void {
  const kill = new Set<number>();
  for (const p of pids) {
    if (Number.isInteger(p) && p > 1 && p !== root && !protectedPids.has(p)) { kill.add(p); }
  }
  const depth = new Map<number, number>();
  const depthOf = (p: number): number => {
    const cached = depth.get(p);
    if (cached !== undefined) { return cached; }
    depth.set(p, 0);
    const parent = table?.get(p);
    const d = parent && kill.has(parent) ? depthOf(parent) + 1 : 0;
    depth.set(p, d);
    return d;
  };
  const ordered = [...kill].sort((a, b) => depthOf(b) - depthOf(a));
  for (const p of ordered) {
    try { process.kill(p, 'SIGKILL'); } catch { /* already gone */ }
  }
}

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
export function killProcessTree(pid: number, opts?: KillTreeOptions): boolean {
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
  // keepDetached: leave agent-owned setsid daemons alone. Session splits under an
  // MCP-server child are not in that set (they are killed with the server).
  const mcpPred = process.platform === 'linux' ? opts?.isMcpChild : undefined;
  const keep = opts?.keepDetached ? new Set(detachedDescendants(pid, desc, table, processSessionId, { isMcpChild: mcpPred })) : null;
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
 * Pids currently listed as children of `pid` (`/proc/<pid>/task/<pid>/children`).
 * This includes a child that already called setsid(); the link disappears once
 * the parent exits and the child is reparented. [] on non-Linux, or when the
 * file is missing (kernel without CONFIG_PROC_CHILDREN, or the pid is gone).
 */
function readProcChildren(pid: number): number[] {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 1) { return []; }
  try {
    const raw = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8');
    if (!raw || !raw.trim()) { return []; }
    const out: number[] = [];
    for (const tok of raw.trim().split(/\s+/)) {
      const n = Number(tok);
      if (Number.isInteger(n) && n > 1) { out.push(n); }
    }
    return out;
  } catch { return []; }
}

/**
 * Record live children of `seeds` (and of every pid newly recorded) into `into`.
 * A setsid browser an MCP server forks in its SIGTERM handler is visible here
 * only while that server is still alive — after it exits, the browser's ppid
 * is 1 and no process-table walk can tie it back. Never records `root`,
 * pid <= 1, or a protected pid. Never throws.
 */
function collectProcChildren(seeds: Iterable<number>, into: Set<number>, protectedPids: Set<number>, root: number): void {
  const queue: number[] = [];
  const seen = new Set<number>();
  const push = (s: number): void => {
    if (!Number.isInteger(s) || s <= 1 || s === root || protectedPids.has(s) || seen.has(s)) { return; }
    seen.add(s);
    into.add(s);
    queue.push(s);
  };
  for (const s of seeds) { push(s); }
  let guard = 0;
  while (queue.length > 0 && guard < 4096) {
    const p = queue.pop() as number;
    guard++;
    for (const c of readProcChildren(p)) { push(c); }
  }
}

/**
 * GRACEFUL tree stop: SIGTERM the whole tree rooted at `pid` (descendants
 * first, then the group + the pid), wait up to `graceMs` (default 8 s) for every
 * process of it to exit, then SIGKILL whatever is left and wait up to
 * `killWaitMs` (default 3 s) more. The tree is snapshotted ONCE before the
 * SIGTERM, so re-parented children are still escalated. Same self/ancestor
 * protection as killProcessTree. Resolves true when the whole tree is gone.
 * `graceMs <= 0` → straight SIGKILL. Never throws. The pre-SIGTERM snapshot is
 * the one the grace waits on.
 *
 * Linux + `isMcpChild` (whether or not `keepDetached` is set): processes under
 * a direct MCP-server child are part of that server. A browser it forks into
 * its own session during SIGTERM is not in the pre-SIGTERM snapshot, and once
 * the server exits the browser is reparented to init, so a later ppid walk
 * cannot find it. While the server is alive its `/proc/<pid>/task/<pid>/children`
 * entry still lists that child. After SIGTERM we read that file in a tight
 * loop until the server itself exits or the grace ends — a handler can wait
 * past any fixed window, fork, and exit inside one timer tick — and again on
 * each grace poll, then SIGKILL everything recorded.
 * That runs both when the original tree exits inside the grace and when the
 * grace expires. One fresh process-table snapshot is unioned in at the same
 * point, for a child whose parent is still alive. Other platforms do not
 * watch and do not take that snapshot. Tool-shell daemons are not in the
 * watched set; `keepDetached` still leaves them running.
 */
export async function terminateProcessTree(
  pid: number,
  opts?: { graceMs?: number; killWaitMs?: number; onEscalate?: (survivors: number[]) => void; keepDetached?: boolean; isMcpChild?: (pid: number) => boolean },
): Promise<boolean> {
  try {
    if (!Number.isInteger(pid) || pid <= 1) { return true; }
    const graceMs = Math.max(0, opts?.graceMs ?? 8000);
    const killWaitMs = Math.max(0, opts?.killWaitMs ?? 3000);
    const table = snapshotProcessTable();
    const protectedPids = selfAndAncestors(table);
    if (protectedPids.has(pid)) { return false; }
    const desc = table ? descendantsIn(table, pid) : [];
    const mcpPred = process.platform === 'linux' ? opts?.isMcpChild : undefined;
    const keep = opts?.keepDetached ? new Set(detachedDescendants(pid, desc, table, processSessionId, { isMcpChild: mcpPred })) : null;
    // Watch MCP subtrees whenever we can tell which direct children are MCP
    // servers — a leader restart does not pass keepDetached, and the browser
    // still has to die with the server.
    const owned = mcpPred ? mcpOwnedDescendants(pid, desc, table, mcpPred) : [];
    const tree = [pid, ...desc].filter((p) => !protectedPids.has(p) && !keep?.has(p));
    const keepDetached = !!opts?.keepDetached;
    const watchMcp = owned.length > 0;
    const caught = new Set<number>(owned);
    const harvest = (): void => {
      if (!watchMcp) { return; }
      collectProcChildren(caught, caught, protectedPids, pid);
      if (keep) { for (const p of keep) { caught.delete(p); } }
    };
    // SIGKILL recorded MCP-subtree pids, plus anything a fresh ppid walk still
    // attributes to those servers (parent not exited yet). Children first.
    const reapCaught = (): void => {
      if (!watchMcp) { return; }
      harvest();
      const fresh = snapshotProcessTable();
      if (fresh && mcpPred) {
        for (const p of mcpOwnedDescendants(pid, descendantsIn(fresh, pid), fresh, mcpPred)) { caught.add(p); }
        for (const p of owned) {
          if (p !== pid && fresh.has(p)) {
            for (const d of descendantsIn(fresh, p)) { caught.add(d); }
          }
        }
      }
      if (keep) { for (const p of keep) { caught.delete(p); } }
      sigkillDeepestFirst(caught, fresh, protectedPids, pid);
    };
    const waitGone = async (ms: number): Promise<boolean> => {
      const deadline = Date.now() + ms;
      for (;;) {
        harvest();
        if (!tree.some(isPidAlive)) { return true; }
        if (Date.now() >= deadline) { return false; }
        await new Promise<void>((r) => setTimeout(r, watchMcp ? 20 : 50));
      }
    };
    if (graceMs > 0) {
      const t0 = Date.now();
      killProcessTree(pid, { signal: 'SIGTERM', table, keepDetached, isMcpChild: mcpPred });
      // Tight loop, not a timer: the server can fork a setsid child and exit
      // inside one setTimeout gap, after which the child is no longer listed
      // under it. Keep reading until those direct MCP servers are gone (a
      // handler may sit for >80ms before the fork) or the grace runs out.
      // Descendants that ignore SIGTERM do not extend the spin — they are
      // already in `owned` and are SIGKILL'd below. Each pass yields with
      // setImmediate (no timer clamp) so a slow server shutdown does not block
      // the CLI's event loop (office socket, other agents) for the whole grace.
      if (watchMcp) {
        const mcpServers = owned.filter((p) => table?.get(p) === pid);
        const spinUntil = t0 + graceMs;
        while (Date.now() < spinUntil) {
          harvest();
          if (mcpServers.every((p) => !isPidAlive(p))) { harvest(); break; }
          await new Promise<void>((r) => setImmediate(r));
        }
      }
      const remain = graceMs - (Date.now() - t0);
      if (!tree.some(isPidAlive) || (remain > 0 && await waitGone(remain))) {
        reapCaught();
        return true;
      }
    }
    const survivors = tree.filter(isPidAlive);
    try { opts?.onEscalate?.(survivors); } catch { /* ignore */ }
    if (process.platform === 'win32') {
      killProcessTree(pid);
    } else {
      // Original-snapshot survivors next (a re-parented child is no longer in
      // pid's tree), then a tree walk. reapCaught covers the MCP subtree,
      // including pids recorded from the children file before a parent exited.
      reapCaught();
      for (const p of survivors) { if (p !== pid) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } } }
      killProcessTree(pid, { keepDetached, isMcpChild: mcpPred });
    }
    const gone = await waitGone(killWaitMs);
    // A child recorded while the survivors were dying was not in the reap above.
    reapCaught();
    return gone;
  } catch { return false; }
}

/** Grace for stopping a grok process tree: env AUTODEV_GROK_KILL_GRACE_MS (default 8000; 0 = SIGKILL at once). */
export function grokKillGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  const v = Number(env['AUTODEV_GROK_KILL_GRACE_MS']);
  return Number.isFinite(v) && v >= 0 ? v : 8000;
}
