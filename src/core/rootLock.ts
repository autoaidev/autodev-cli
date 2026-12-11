import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { HarnessDiscovery } from '../harness/types';
import { foreignLoopOwner, readPresenceLock } from '../presenceGuard';
import { writeFileSecure } from './secureFile';

// ---------------------------------------------------------------------------
// rootLock — one loop per workspace root, with or without an office (G13).
//
// Two files can name the owner of a root:
//   - `.autodev/harness.json` (HarnessDiscovery, plan §3.2) — written by a
//     harness server on start, deleted on clean exit. A stale file is detected
//     by pid + process start identity (linux: /proc/<pid>/stat starttime), so a
//     recycled pid never looks like the old owner.
//   - `.autodev/ws-presence.lock` — written by WebSocketPoller once an office WS
//     connects and refreshed every heartbeat. Its liveness rule (fresh ts + live
//     pid other than us) lives in presenceGuard.foreignLoopOwner and is reused
//     here as-is.
//
// Plus a bounded, per-user registry of live harnesses at
// `~/.autodev/harness/registry.json` (os.homedir(), so tests isolate it with
// HOME/USERPROFILE like every other ~/.autodev file). Dead entries are pruned on
// every read and write. Every file here is written atomically (tmp → rename) and
// owner-only (0600): the discovery file carries the bearer token.
// ---------------------------------------------------------------------------

/** Registry cap (plan §6: everything bounded). Oldest entries are dropped first. */
export const HARNESS_REGISTRY_CAP = 200;

export interface HarnessRegistryEntry {
  root: string;
  pid: number;
  pidStart: string | null;
  port: number | null;
  socket: string | null;
  /** ISO time the entry was (re)registered. */
  registeredAt?: string;
}

export type RootLockStatus =
  | { locked: false }
  | { locked: true; by: 'harness' | 'ws-presence'; pid: number };

export interface RootLockOptions {
  /** Our own pid (never a foreign owner). Default: process.pid. */
  selfPid?: number;
  /** Clock for the ws-presence freshness check. Default: Date.now(). */
  now?: number;
}

// ── paths ────────────────────────────────────────────────────────────────────

export function harnessDiscoveryPath(root: string): string {
  return path.join(root, '.autodev', 'harness.json');
}

export function harnessRegistryPath(): string {
  return path.join(os.homedir(), '.autodev', 'harness', 'registry.json');
}

// ── process identity ─────────────────────────────────────────────────────────

/** True if `pid` is a live process (EPERM = exists under another user = alive). */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) { return false; }
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * Stable start identity of a process: on linux the `starttime` field (22) of
 * /proc/<pid>/stat (clock ticks since boot). null on other OSes or when the
 * process does not exist — callers then fall back to plain liveness.
 */
export function processIdentity(pid: number): string | null {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) { return null; }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // Field 2 (comm) is parenthesised and may itself contain spaces or ')':
    // everything after the LAST ')' starts at field 3 (state).
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const starttime = rest[22 - 3];
    return starttime && /^\d+$/.test(starttime) ? starttime : null;
  } catch { return null; }
}

/**
 * Is the harness/loop named by `info` still running?
 *   - pid must be alive; pid 1 (always "alive" via init / EPERM) only with a
 *     matching recorded start identity (Docker PID-1 loop), never without;
 *   - linux: the recorded `pidStart` must match /proc/<pid>/stat starttime — a
 *     record WITHOUT pidStart is stale (every writer on linux records it; a
 *     hand-written / truncated file must not lock the root forever);
 *   - other OSes (no cheap start identity): liveness only.
 */
export function isLiveHarness(info: { pid: number; pidStart?: string | null } | null | undefined): boolean {
  if (!info || !Number.isInteger(info.pid) || info.pid <= 0 || !pidAlive(info.pid)) { return false; }
  // pid 1 is always "alive" (init / EPERM) — it counts only with a MATCHING start
  // identity (a harness running as PID 1 in a Docker container without --init).
  if (info.pid === 1 && (!info.pidStart || processIdentity(1) !== info.pidStart)) { return false; }
  if (process.platform !== 'linux') { return true; } // no cheap identity: liveness only
  if (!info.pidStart) { return false; }              // linux writers always record it → stale record
  const now = processIdentity(info.pid);
  if (now === null) { return true; }                 // /proc unreadable (hidepid / other user) → liveness only
  return now === info.pidStart;
}

// ── atomic 0600 write ────────────────────────────────────────────────────────

function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSecure(tmp, JSON.stringify(value, null, 2) + '\n');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
  try { fs.chmodSync(file, 0o600); } catch { /* best effort — non-POSIX fs */ }
}

// ── discovery file (.autodev/harness.json) ───────────────────────────────────

/** Write `.autodev/harness.json` atomically with mode 0600. */
export function writeHarnessDiscovery(root: string, info: HarnessDiscovery): void {
  writeJsonAtomic(harnessDiscoveryPath(root), info);
}

/** Read + minimally validate `.autodev/harness.json`; null when absent/invalid. */
export function readHarnessDiscovery(root: string): HarnessDiscovery | null {
  try {
    const raw = JSON.parse(fs.readFileSync(harnessDiscoveryPath(root), 'utf8')) as HarnessDiscovery;
    if (!raw || typeof raw !== 'object' || raw.v !== 1 || !Number.isInteger(raw.pid) || raw.pid <= 0) { return null; }
    return raw;
  } catch { return null; }
}

/** Delete `.autodev/harness.json` only if it names `ownPid`. Returns true if removed. */
export function removeHarnessDiscovery(root: string, ownPid: number): boolean {
  const cur = readHarnessDiscovery(root);
  if (!cur || cur.pid !== ownPid) { return false; }
  try { fs.unlinkSync(harnessDiscoveryPath(root)); return true; } catch { return false; }
}

// ── root lock ────────────────────────────────────────────────────────────────

/**
 * Is this root owned by another live harness or loop?
 *   - `harness.json` naming a live process (pid + identity) other than us, or
 *   - `ws-presence.lock` naming a live, fresh owner other than us
 *     (presenceGuard.foreignLoopOwner — the existing office guard rule).
 */
export function checkRootLock(root: string, opts: RootLockOptions = {}): RootLockStatus {
  const selfPid = opts.selfPid ?? process.pid;
  const h = readHarnessDiscovery(root);
  if (h && h.pid !== selfPid && isLiveHarness(h)) {
    return { locked: true, by: 'harness', pid: h.pid };
  }
  const wsPid = foreignLoopOwner(readPresenceLock(root), { selfPid, ...(opts.now !== undefined ? { now: opts.now } : {}) });
  if (wsPid !== null) { return { locked: true, by: 'ws-presence', pid: wsPid }; }
  return { locked: false };
}

// ── global registry (~/.autodev/harness/registry.json) ───────────────────────

function readRegistryRaw(): HarnessRegistryEntry[] {
  try {
    const raw = JSON.parse(fs.readFileSync(harnessRegistryPath(), 'utf8')) as { entries?: unknown };
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.entries) ? raw.entries : [];
    return (list as HarnessRegistryEntry[]).filter((e) =>
      e && typeof e === 'object' && typeof e.root === 'string' && Number.isInteger(e.pid) && e.pid > 0);
  } catch { return []; }
}

function writeRegistry(entries: HarnessRegistryEntry[]): void {
  writeJsonAtomic(harnessRegistryPath(), { v: 1, entries: entries.slice(-HARNESS_REGISTRY_CAP) });
}

function sameRoot(a: string, b: string): boolean {
  return path.resolve(a) === path.resolve(b);
}

/** Matching check for read-modify-write races: is `pred` true in the stored file? */
function persisted(pred: (e: HarnessRegistryEntry) => boolean): boolean {
  return readRegistryRaw().some(pred);
}

/**
 * Add (or replace) the entry for `entry.root`. Dead entries are pruned and the
 * list is capped at HARNESS_REGISTRY_CAP (oldest dropped). A concurrent writer
 * can clobber the read-modify-write; the write is verified and retried a few
 * times. Never throws.
 */
export function registerHarness(entry: Omit<HarnessRegistryEntry, 'registeredAt'>): void {
  const rec: HarnessRegistryEntry = {
    root: path.resolve(entry.root), pid: entry.pid, pidStart: entry.pidStart ?? processIdentity(entry.pid),
    port: entry.port ?? null, socket: entry.socket ?? null, registeredAt: new Date().toISOString(),
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const next = readRegistryRaw().filter((e) => !sameRoot(e.root, rec.root) && e.pid !== rec.pid && isLiveHarness(e));
      next.push(rec);
      writeRegistry(next);
      if (persisted((e) => e.pid === rec.pid && sameRoot(e.root, rec.root))) { return; }
    } catch { /* retry */ }
  }
}

/** Remove the entry for `root` owned by `pid` (and prune dead ones). Never throws. */
export function unregisterHarness(root: string, pid: number): void {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const cur = readRegistryRaw();
      const next = cur.filter((e) => !(e.pid === pid && sameRoot(e.root, root)) && isLiveHarness(e));
      if (next.length !== cur.length) { writeRegistry(next); }
      if (!persisted((e) => e.pid === pid && sameRoot(e.root, root))) { return; }
    } catch { /* retry */ }
  }
}

/** Live harnesses (dead pids pruned; the file is rewritten when any were pruned). */
export function listLiveHarnesses(): HarnessRegistryEntry[] {
  const cur = readRegistryRaw();
  const live = cur.filter((e) => isLiveHarness(e)).slice(-HARNESS_REGISTRY_CAP);
  if (live.length !== cur.length) { try { writeRegistry(live); } catch { /* read-only home */ } }
  return live;
}
