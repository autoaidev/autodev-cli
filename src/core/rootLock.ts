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
  /** `loop` = a plain `autodev start` holding .autodev/harness.lock (no harness server). */
  | { locked: true; by: 'harness' | 'ws-presence' | 'loop'; pid: number };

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

/** The atomic root lock (`harness serve` AND `start` claim it; see acquireRootLock). */
export function rootLockPath(root: string): string {
  return path.join(root, '.autodev', 'harness.lock');
}

export function harnessRegistryPath(): string {
  return path.join(os.homedir(), '.autodev', 'harness', 'registry.json');
}

// ── process identity ─────────────────────────────────────────────────────────

/**
 * True if `pid` is a live process (EPERM = exists under another user = alive).
 * Linux: a zombie (state `Z` in /proc/<pid>/stat — exited, not yet reaped by
 * its parent) is dead: it will never release anything it held.
 */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) { return false; }
  try { process.kill(pid, 0); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EPERM') { return false; } }
  return processState(pid) !== 'Z';
}

/** Linux: the state letter (field 3) of /proc/<pid>/stat; null elsewhere / unreadable. */
export function processState(pid: number): string | null {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) { return null; }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0] || null;
  } catch { return null; }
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

// ── atomic root lock (.autodev/harness.lock) ────────────────────────────────
//
// One file, claimed atomically BEFORE a loop or harness server starts doing
// anything: the content (pid + start identity + kind) is written to a private
// temp file which is then hard-linked to the lock name — link() fails with
// EEXIST when another process holds it, and the lock file never exists
// half-written. Filesystems without hard links (exFAT/FAT, vboxsf, CIFS/SMB,
// some FUSE mounts) fall back to open(O_CREAT|O_EXCL) + write: still exclusive,
// but a reader can briefly see an empty / partial file, so a YOUNG unparsable
// lock (< ROOT_LOCK_PARTIAL_GRACE_MS) counts as held.
//
// Liveness of a holder:
//   - pid alive and not a zombie, start identity matches (linux), and
//   - the holder refreshes the file's mtime every ROOT_LOCK_REFRESH_MS. A lock
//     not refreshed for ROOT_LOCK_STALE_MS is stale wherever the start identity
//     cannot be checked (Windows / macOS, /proc unreadable) — that is what makes
//     a TerminateProcess'd holder (app Stop, taskkill) or a recycled pid after a
//     reboot recoverable without --force. On linux the identity check stays the
//     primary rule and ROOT_LOCK_STALE_LINUX_MS is a backstop (a holder in
//     another pid namespace or on another host sharing the folder).
// An unreadable lock (EACCES, transient I/O error) is treated as HELD, never
// removed. A stale lock is removed under a short-lived takeover mutex
// (`harness.lock.takeover`, also O_EXCL) and the claim is retried once, so two
// contenders can never both "remove the stale lock" and then each take it.

export type RootLockKind = 'harness' | 'loop';

export interface RootLockRecord {
  v: 1;
  pid: number;
  pidStart: string | null;
  kind: RootLockKind;
  at: string;
}

export type AcquireRootLockResult =
  | { ok: true; release: () => void }
  /** `holder:null` = held by something we could not identify (unreadable / being written). */
  | { ok: false; holder: RootLockRecord | null };

/** Takeover mutexes older than this are considered abandoned. */
export const TAKEOVER_STALE_MS = 10_000;
const TAKEOVER_WAIT_MS = 3_000;
/** The holder touches the lock's mtime this often. */
export const ROOT_LOCK_REFRESH_MS = 10_000;
/** No refresh for this long = stale where the start identity is unavailable (non-linux). */
export const ROOT_LOCK_STALE_MS = 30_000;
/** Linux backstop (identity verified, but e.g. another pid namespace / host). */
export const ROOT_LOCK_STALE_LINUX_MS = 120_000;
/** An unparsable lock younger than this is being written (O_EXCL fallback) → held. */
export const ROOT_LOCK_PARTIAL_GRACE_MS = 2_000;
/** Leftover `harness.lock.<pid>.<rand>.tmp` / `harness.json.….tmp` older than this are swept. */
export const ROOT_LOCK_TMP_STALE_MS = 60_000;

/** link() errors that mean "this filesystem has no (usable) hard links" → O_EXCL fallback. */
const NO_LINK_CODES = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK', 'EACCES']);

function sleepSync(ms: number): void {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* best effort */ }
}

function parseLockRecord(text: string): RootLockRecord | null {
  try {
    const raw = JSON.parse(text) as RootLockRecord;
    if (!raw || typeof raw !== 'object' || raw.v !== 1 || !Number.isInteger(raw.pid) || raw.pid <= 0) { return null; }
    return raw;
  } catch { return null; }
}

/** What is at `.autodev/harness.lock` right now. */
export type RootLockInspection =
  | { state: 'absent' }
  /** Exists but could not be read (EACCES, I/O error): treat as held. */
  | { state: 'unreadable' }
  /** Read but not a lock record (empty / partial / garbage). */
  | { state: 'malformed'; mtimeMs: number; ino: number }
  | { state: 'ok'; rec: RootLockRecord; mtimeMs: number; ino: number };

export function inspectRootLock(root: string): RootLockInspection {
  const file = rootLockPath(root);
  let st: fs.Stats;
  try { st = fs.statSync(file); }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { state: 'absent' } : { state: 'unreadable' }; }
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { state: 'absent' } : { state: 'unreadable' }; }
  const rec = parseLockRecord(text);
  return rec ? { state: 'ok', rec, mtimeMs: st.mtimeMs, ino: st.ino } : { state: 'malformed', mtimeMs: st.mtimeMs, ino: st.ino };
}

/** Read `.autodev/harness.lock`; null when absent / unreadable / malformed. */
export function readRootLock(root: string): RootLockRecord | null {
  const i = inspectRootLock(root);
  return i.state === 'ok' ? i.rec : null;
}

export interface RootLockLivenessOptions {
  /** Clock (ms). Default Date.now(). */
  now?: number;
  /** Platform whose staleness rule applies. Default process.platform. */
  platform?: NodeJS.Platform;
}

/**
 * Is the lock holder `rec` (file last touched at `mtimeMs`) still holding it?
 * isLiveHarness (pid alive, not a zombie, identity) AND refreshed recently:
 * within ROOT_LOCK_STALE_MS where the start identity cannot be verified
 * (non-linux, no pidStart, /proc unreadable), ROOT_LOCK_STALE_LINUX_MS otherwise.
 */
export function isRootLockLive(rec: RootLockRecord | null | undefined, mtimeMs: number, opts: RootLockLivenessOptions = {}): boolean {
  if (!rec || !isLiveHarness(rec)) { return false; }
  const age = (opts.now ?? Date.now()) - mtimeMs;
  const platform = opts.platform ?? process.platform;
  const verified = platform === 'linux' && !!rec.pidStart && processIdentity(rec.pid) === rec.pidStart;
  return age <= (verified ? ROOT_LOCK_STALE_LINUX_MS : ROOT_LOCK_STALE_MS);
}

/** Remove `harness.lock.<pid>.<rand>.tmp` (and harness.json tmp) files left by a crash. Never throws. */
export function sweepRootLockTmp(root: string, now: number = Date.now()): number {
  const dir = path.join(root, '.autodev');
  let n = 0;
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    if (!/^harness\.(lock|json)\.\d+\.[0-9a-f]+\.tmp$/.test(name)) { continue; }
    const f = path.join(dir, name);
    try {
      if (now - fs.statSync(f).mtimeMs > ROOT_LOCK_TMP_STALE_MS) { fs.unlinkSync(f); n++; }
    } catch { /* raced / gone */ }
  }
  return n;
}

/**
 * Create `file` with `content` exclusively (false when it already exists):
 * tmp + link() so the file is never seen half-written; on a filesystem without
 * usable hard links, O_CREAT|O_EXCL + write. The tmp file is always unlinked.
 */
function exclusiveCreate(file: string, content: string): boolean {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSecure(tmp, content);
    fs.linkSync(tmp, file);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') { return false; }
    if (!code || !NO_LINK_CODES.has(code)) { throw e; }
    // no usable hard links here → O_EXCL fallback below
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* already gone / never written */ }
  }
  return openExclCreate(file, content);
}

/** O_CREAT|O_EXCL create + write (no hard links needed). false on EEXIST. */
function openExclCreate(file: string, content: string): boolean {
  let fd: number;
  try { fd = fs.openSync(file, 'wx', 0o600); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') { return false; } throw e; }
  try {
    fs.writeSync(fd, content);
    try { fs.fsyncSync(fd); } catch { /* not supported everywhere */ }
  } catch (e) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(file); } catch { /* ignore */ }
    throw e;
  }
  try { fs.closeSync(fd); } catch { /* ignore */ }
  try { fs.chmodSync(file, 0o600); } catch { /* non-POSIX fs */ }
  return true;
}

/** Run `fn` holding the takeover mutex (bounded wait). Returns false when it could not be taken. */
function withTakeover(root: string, fn: () => void): boolean {
  const m = `${rootLockPath(root)}.takeover`;
  const until = Date.now() + TAKEOVER_WAIT_MS;
  for (;;) {
    let fd: number | null = null;
    try { fd = fs.openSync(m, 'wx', 0o600); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') { throw e; }
      try { if (Date.now() - fs.statSync(m).mtimeMs > TAKEOVER_STALE_MS) { fs.unlinkSync(m); continue; } } catch { continue; }
      if (Date.now() > until) { return false; }
      sleepSync(25);
      continue;
    }
    try { fs.closeSync(fd); fn(); return true; }
    finally { try { fs.unlinkSync(m); } catch { /* ignore */ } }
  }
}

export interface AcquireRootLockOptions {
  selfPid?: number;
  /** Clock for the staleness rules (tests). Default Date.now. */
  clock?: () => number;
  /** Staleness platform rule (tests). Default process.platform. */
  platform?: NodeJS.Platform;
  /** mtime refresh interval (tests). Default ROOT_LOCK_REFRESH_MS; 0 disables. */
  refreshMs?: number;
}

/** Is what `inspectRootLock` saw held by someone else (or unknown)? */
function heldByOther(i: RootLockInspection, opts: AcquireRootLockOptions): { held: boolean; holder: RootLockRecord | null } {
  const now = (opts.clock ?? Date.now)();
  switch (i.state) {
    case 'absent': return { held: false, holder: null };
    case 'unreadable': return { held: true, holder: null };
    case 'malformed': return { held: now - i.mtimeMs < ROOT_LOCK_PARTIAL_GRACE_MS, holder: null };
    case 'ok': {
      const live = isRootLockLive(i.rec, i.mtimeMs, { now, ...(opts.platform ? { platform: opts.platform } : {}) });
      return { held: live, holder: live ? i.rec : null };
    }
  }
}

/**
 * Claim the root for this process. `ok:false` + the live holder when another
 * live process holds it (a lock naming us is re-entrant); `holder:null` when
 * the lock exists but cannot be read, or is being written. A stale lock (dead
 * or zombie pid, mismatched start identity, not refreshed in time, or an old
 * malformed file) is taken over once. While held, the lock's mtime is
 * refreshed every ROOT_LOCK_REFRESH_MS (unref'd timer). `release()` stops the
 * refresh and removes the lock only while it still names this process; it is
 * idempotent and synchronous (safe in a process 'exit' handler).
 *
 * Throws only on an unexpected filesystem error (callers that must never fail
 * — `autodev start` — catch it and run unlocked).
 */
export function acquireRootLock(root: string, kind: RootLockKind, opts: AcquireRootLockOptions = {}): AcquireRootLockResult {
  const selfPid = opts.selfPid ?? process.pid;
  const file = rootLockPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  sweepRootLockTmp(root);
  const rec: RootLockRecord = { v: 1, pid: selfPid, pidStart: processIdentity(selfPid), kind, at: new Date().toISOString() };
  const mine = (r: RootLockRecord | null): boolean => !!r && r.pid === selfPid && r.pidStart === rec.pidStart;
  let timer: ReturnType<typeof setInterval> | null = null;
  let released = false;
  const release = (): void => {
    released = true;
    if (timer) { clearInterval(timer); timer = null; }
    if (mine(readRootLock(root))) { try { fs.unlinkSync(file); } catch { /* gone */ } }
  };
  const granted = (): AcquireRootLockResult => {
    const every = opts.refreshMs ?? ROOT_LOCK_REFRESH_MS;
    if (every > 0 && !timer && !released) {
      timer = setInterval(() => {
        try {
          if (!mine(readRootLock(root))) { return; } // taken over / removed — never touch a foreign lock
          const t = new Date((opts.clock ?? Date.now)());
          fs.utimesSync(file, t, t);
        } catch { /* best effort; staleness is judged by readers */ }
      }, every);
      timer.unref?.();
    }
    return { ok: true, release };
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    if (exclusiveCreate(file, JSON.stringify(rec) + '\n')) { return granted(); }
    const i = inspectRootLock(root);
    if (i.state === 'absent') { continue; } // released between our create and read: retry
    if (i.state === 'ok' && mine(i.rec)) { return granted(); }
    const h = heldByOther(i, opts);
    if (h.held) { return { ok: false, holder: h.holder }; }
    if (attempt === 1) { break; }
    // Stale: remove it under the takeover mutex, re-checking that it is STILL
    // the same stale file (inode) before unlinking.
    const ino = i.state === 'ok' || i.state === 'malformed' ? i.ino : null;
    const took = withTakeover(root, () => {
      const again = inspectRootLock(root);
      if ((again.state === 'ok' || again.state === 'malformed') && again.ino === ino && !heldByOther(again, opts).held) {
        try { fs.unlinkSync(file); } catch { /* gone already */ }
      }
    });
    if (!took) { break; }
  }
  const last = inspectRootLock(root);
  const h = heldByOther(last, opts);
  return { ok: false, holder: h.holder };
}

/**
 * acquireRootLock, retried every 100 ms for up to `waitMs` while a holder has
 * it (e.g. the previous loop of an app restart still tearing down).
 */
export async function acquireRootLockWaiting(root: string, kind: RootLockKind, waitMs: number, opts: AcquireRootLockOptions = {}): Promise<AcquireRootLockResult> {
  const until = Date.now() + Math.max(0, waitMs);
  for (;;) {
    const r = acquireRootLock(root, kind, opts);
    if (r.ok || Date.now() >= until) { return r; }
    await new Promise((res) => setTimeout(res, 100));
  }
}

// ── root lock ────────────────────────────────────────────────────────────────

/**
 * Is this root owned by another live harness or loop?
 *   - `harness.json` naming a live process (pid + identity) other than us that
 *     also holds the live root lock (by:'harness', message names harness.json), or
 *   - `ws-presence.lock` naming a live, fresh owner other than us
 *     (presenceGuard.foreignLoopOwner — the existing office guard rule), or
 *   - `.autodev/harness.lock` naming a live, recently refreshed process other
 *     than us (isRootLockLive; harness serve/stdio → by:'harness', plain start
 *     → by:'loop').
 * Informational: acquireRootLock is the authority (it also treats an
 * unreadable / half-written lock as held). Never throws on a missing root.
 */
export function checkRootLock(root: string, opts: RootLockOptions = {}): RootLockStatus {
  const selfPid = opts.selfPid ?? process.pid;
  const li = inspectRootLock(root);
  const lk = li.state === 'ok' && li.rec.pid !== selfPid && isRootLockLive(li.rec, li.mtimeMs, { ...(opts.now !== undefined ? { now: opts.now } : {}) })
    ? li.rec : null;
  // harness.json alone never locks a root: a live harness server always holds
  // the (refreshed) root lock too, so a discovery file whose pid does not hold
  // it is a leftover (a TerminateProcess'd server, a recycled pid on Windows).
  const h = readHarnessDiscovery(root);
  if (h && h.pid !== selfPid && lk && lk.pid === h.pid && isLiveHarness(h)) {
    return { locked: true, by: 'harness', pid: h.pid };
  }
  // The office presence guard keeps precedence over the lock file (an
  // office-bound loop holds both; its duplicate keeps the existing message).
  const wsPid = foreignLoopOwner(readPresenceLock(root), { selfPid, ...(opts.now !== undefined ? { now: opts.now } : {}) });
  if (wsPid !== null) { return { locked: true, by: 'ws-presence', pid: wsPid }; }
  if (lk) {
    return { locked: true, by: lk.kind === 'loop' ? 'loop' : 'harness', pid: lk.pid };
  }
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
