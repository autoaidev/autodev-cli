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

/**
 * Collect every transitive descendant pid of `pid` by walking /proc (Linux
 * only). Best-effort: returns [] if /proc is unavailable or unreadable.
 */
function collectDescendantsProc(pid: number): number[] {
  const out: number[] = [];
  try {
    // parent pid -> [child pids], built from a single /proc snapshot.
    const childrenByParent = new Map<number, number[]>();
    for (const name of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) { continue; }
      const p = Number(name);
      try {
        const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
        // The comm (field 2) is wrapped in parens and may itself contain spaces
        // or ')'. Everything after the LAST ')' is space-delimited and stable:
        //   <state> <ppid> <pgrp> ...
        const rparen = stat.lastIndexOf(')');
        if (rparen < 0) { continue; }
        const rest = stat.slice(rparen + 2).split(' ');
        const ppid = Number(rest[1]);
        if (!Number.isFinite(ppid)) { continue; }
        const arr = childrenByParent.get(ppid);
        if (arr) { arr.push(p); } else { childrenByParent.set(ppid, [p]); }
      } catch { /* process vanished mid-scan */ }
    }
    const stack = [pid];
    const seen = new Set<number>();
    while (stack.length) {
      const cur = stack.pop() as number;
      for (const c of childrenByParent.get(cur) ?? []) {
        if (seen.has(c)) { continue; }
        seen.add(c);
        out.push(c);
        stack.push(c);
      }
    }
  } catch { /* /proc unavailable (e.g. darwin) */ }
  return out;
}

/**
 * Collect every transitive descendant of `pid` from ONE `ps` snapshot (darwin /
 * other POSIX without /proc). Best-effort: [] when `ps` is unavailable.
 */
function collectDescendantsPs(pid: number): number[] {
  const out: number[] = [];
  try {
    const r = child_process.spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    if (r.status !== 0 || typeof r.stdout !== 'string') { return out; }
    const childrenByParent = new Map<number, number[]>();
    for (const line of r.stdout.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (!m) { continue; }
      const c = Number(m[1]);
      const pp = Number(m[2]);
      const arr = childrenByParent.get(pp);
      if (arr) { arr.push(c); } else { childrenByParent.set(pp, [c]); }
    }
    const stack = [pid];
    const seen = new Set<number>();
    while (stack.length) {
      const cur = stack.pop() as number;
      for (const c of childrenByParent.get(cur) ?? []) {
        if (seen.has(c)) { continue; }
        seen.add(c);
        out.push(c);
        stack.push(c);
      }
    }
  } catch { /* best effort */ }
  return out;
}

/** Every transitive descendant pid of `pid` on this platform ([] on win32). */
export function collectDescendants(pid: number): number[] {
  if (!Number.isInteger(pid) || pid <= 1 || process.platform === 'win32') { return []; }
  return process.platform === 'linux' ? collectDescendantsProc(pid) : collectDescendantsPs(pid);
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
    const r = child_process.spawnSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    const pgrp = Number(String(r.stdout ?? '').trim());
    return Number.isInteger(pgrp) && pgrp > 0 ? pgrp : 0;
  } catch { return 0; }
}

/**
 * This process and its ancestor chain (parent, grandparent, … up to init), so a
 * tree kill can never take out ourselves or whoever spawned us (B6). Linux walks
 * /proc; darwin/other uses one `ps` snapshot; win32 knows only self + parent.
 * Always contains process.pid (and process.ppid when > 0). Never throws.
 */
export function selfAndAncestors(): Set<number> {
  const out = new Set<number>([process.pid]);
  if (process.ppid > 0) { out.add(process.ppid); }
  if (process.platform === 'win32') { return out; }
  try {
    let parentOf: (p: number) => number;
    if (process.platform === 'linux') {
      parentOf = (p) => {
        try {
          const stat = fs.readFileSync(`/proc/${p}/stat`, 'utf8');
          return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
        } catch { return 0; }
      };
    } else {
      const map = new Map<number, number>();
      const r = child_process.spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
      for (const line of String(r.stdout ?? '').split('\n')) {
        const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
        if (m) { map.set(Number(m[1]), Number(m[2])); }
      }
      parentOf = (p) => map.get(p) ?? 0;
    }
    let cur = process.ppid;
    for (let i = 0; i < 256 && Number.isInteger(cur) && cur > 1; i++) {
      out.add(cur);
      cur = parentOf(cur);
    }
  } catch { /* best effort: self + parent */ }
  return out;
}

/**
 * Force-kill an entire process tree rooted at `pid`, cross-platform.
 * Best-effort and never throws. Default signal is SIGKILL.
 *
 * Refuses (no-op) when `pid` is THIS process or one of its ANCESTORS: the
 * descendant walk would otherwise signal us and our siblings, and `kill(-pid)`
 * on an ancestor's group would take out whoever spawned us. Self + ancestors are
 * also never signalled as "descendants". Returns false when refused.
 */
export function killProcessTree(pid: number, opts?: { signal?: NodeJS.Signals }): boolean {
  const signal = opts?.signal ?? 'SIGKILL';
  if (!Number.isInteger(pid) || pid <= 1) { return false; }
  let protectedPids: Set<number>;
  try { protectedPids = selfAndAncestors(); } catch { protectedPids = new Set([process.pid, process.ppid]); }
  if (protectedPids.has(pid)) { return false; }

  if (process.platform === 'win32') {
    try {
      child_process.spawnSync('taskkill', taskkillArgs(pid), { stdio: 'ignore', windowsHide: true });
    } catch { /* best effort */ }
    return true;
  }

  // POSIX. Kill descendants FIRST so a killed parent can't re-parent live
  // children to init before we reach them (that is the orphan bug).
  for (const d of collectDescendants(pid)) {
    if (protectedPids.has(d)) { continue; }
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
    const protectedPids = selfAndAncestors();
    if (protectedPids.has(pid)) { return false; } // refused: never kill ourselves / our ancestors
    const tree = [pid, ...collectDescendants(pid)].filter((p) => !protectedPids.has(p));
    killProcessTree(pid, { signal: opts?.signal });
    const deadline = Date.now() + Math.max(0, opts?.timeoutMs ?? 5000);
    for (;;) {
      if (!tree.some(isPidAlive)) { return true; }
      if (Date.now() >= deadline) { return false; }
      await new Promise<void>((r) => setTimeout(r, 25));
    }
  } catch { return false; }
}
