// ---------------------------------------------------------------------------
// grok LEADER daemon — "always open, reconnect-never-reload" (Layer B, 1.4.193).
//
// GOAL: the grok backend OUTLIVES loop/app restarts so a restarted loop
// RECONNECTS to the live in-memory session with NO `session/load` replay (the
// office-feed spam Layer A only quieted). GATED behind env AUTODEV_GROK_LEADER,
// DEFAULT OFF — when off, the existing non-leader ACP path (1.4.188/1.4.191) is
// used UNCHANGED.
//
// ARCHITECTURE (verified live on grok 1.0.41; see memory `grok-leader-always-open`
// + the 1.4.193 re-spike):
//   • A per-agent grok LEADER daemon (`grok agent --always-approve leader
//     --no-exit-on-disconnect --relay-on-demand --no-auto-update --leader-socket
//     <per-agent .sock>`) is a shared backend that survives client disconnects.
//   • CRITICAL grok-1.0.41 fact: the leader EVICTS a session's in-memory context
//     when its LAST client disconnects (the session persists on disk, but a fresh
//     client then gets "unknown session id" and must `session/load` = the replay).
//     So a bare leader is NOT enough for attach-without-load across a loop restart.
//   • Fix: a detached KEEPALIVE client holds the session warm in the leader's
//     memory forever. Loop clients then attach as a SECOND concurrent client and
//     `session/prompt {sessionId}` DIRECTLY — context intact, NO session/load —
//     across any number of loop-process restarts (proven: codeword recalled,
//     zero session/load).
//   • The ONE `session/load` (cold recovery from disk) happens inside the
//     keepalive at cold start when it is seeded with the persisted id; every
//     subsequent loop restart is a warm attach. No live keepalive ⇒ degrade to
//     Layer A (session/load), never data-loss.
//
// REAP BY PID (critical): `grok leader list/kill` CANNOT see a per-socket
// `--relay-on-demand` leader (verified: list→[], "No leader candidates found").
// So we track the leader + keepalive PIDs in `.autodev/leader.json` and reap the
// pid-trees ourselves. `autodev leader-stop <root>` (hidden) is what the app calls
// on office stop/remove/quit. The loop's own SIGINT/exit reaper kills ONLY the
// thin client (leader/keepalive are DETACHED, so they survive a loop restart).
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import * as child_process from 'child_process';
import { killProcessTree, terminateProcessTree, grokKillGraceMs } from '../../core/killProcessTree';
import { listProcsLinux, selectStrayLeaderClients, mcpServerChildMatcher } from './recycle';
import { grokSpawnEnv, currentGrokTracePolicy, processHasTraceUploadOff, purgeGrokUploadQueue, applyGrokTracePolicyToProcess } from './tracePolicy';
import { getSessionId, saveSessionId, autodevDir } from '../../sessionState';
import { rememberGrokSession } from './sessionRetention';
import type { ProviderId } from '../../providers';

// Re-export the keepalive runner + its options so existing importers keep working.
export { runKeepalive } from './keepalive';
export type { RunKeepaliveOpts } from './keepalive';

/** Shape persisted to `.autodev/leader.json` (the app contract). `pid` is the
 *  LEADER daemon pid; `keepalivePid` the detached session-holder. Both are reaped
 *  by `autodev leader-stop <root>`. `sessionId` is the warm grok session. */
export interface LeaderInfo {
  pid: number;
  socket: string;
  startedAt: string;
  keepalivePid?: number;
  sessionId?: string;
  root?: string;
}

/** Env gate — leader mode is OPT-IN and DEFAULT OFF. Pure (env injectable). */
export function leaderModeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env['AUTODEV_GROK_LEADER'] ?? '').toLowerCase().trim();
  return raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes';
}

/** Per-agent AF_UNIX socket. Prefer `.autodev/grok-leader.sock`; fall back to a
 *  hashed path under tmp when the workspace path would blow the ~108-byte sun_path
 *  limit (a deterministic function of the root either way). */
export function leaderSocketPath(root: string): string {
  const inAutodev = path.join(root, '.autodev', 'grok-leader.sock');
  if (Buffer.byteLength(inAutodev) <= 100) { return inAutodev; }
  const h = crypto.createHash('sha1').update(path.resolve(root)).digest('hex').slice(0, 16);
  return path.join(os.tmpdir(), `autodev-grok-${h}.sock`);
}

export function leaderJsonPath(root: string): string { return path.join(root, '.autodev', 'leader.json'); }
export function leaderSidPath(root: string): string { return path.join(root, '.autodev', 'grok-leader.sid'); }

export function readLeaderInfo(root: string): LeaderInfo | null {
  try {
    const raw = fs.readFileSync(leaderJsonPath(root), 'utf8');
    const info = JSON.parse(raw) as LeaderInfo;
    if (info && typeof info.pid === 'number' && typeof info.socket === 'string') { return info; }
  } catch { /* absent / malformed */ }
  return null;
}

export function writeLeaderInfo(root: string, info: LeaderInfo): void {
  try { autodevDir(root); fs.writeFileSync(leaderJsonPath(root), JSON.stringify(info, null, 2), 'utf8'); } catch { /* best effort */ }
}

export function removeLeaderInfo(root: string): void {
  try { fs.unlinkSync(leaderJsonPath(root)); } catch { /* already gone */ }
}

/** `process.kill(pid, 0)` liveness probe — true iff the pid exists (and is ours
 *  or EPERM, which still means alive). */
export function isPidAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 1) { return false; }
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException)?.code === 'EPERM'; }
}

/**
 * PURE orphan-sweep decision. Given the persisted info and the observed liveness
 * of its pieces, decide whether to reuse a still-live leader ('adopt'), reap a
 * stale/dead one ('reap-stale'), or spawn fresh ('spawn'). Unit-tested.
 */
export function decideLeaderAction(
  info: LeaderInfo | null,
  alive: { leader: boolean; keepalive: boolean; socket: boolean },
): 'spawn' | 'adopt' | 'reap-stale' {
  if (!info) { return 'spawn'; }
  const keepaliveOk = info.keepalivePid ? alive.keepalive : true;
  if (alive.leader && keepaliveOk && alive.socket) { return 'adopt'; }
  return 'reap-stale';
}

/** Is the persisted leader fully healthy right now (adoptable)? */
export function leaderHealthy(info: LeaderInfo | null): boolean {
  if (!info) { return false; }
  const alive = { leader: isPidAlive(info.pid), keepalive: isPidAlive(info.keepalivePid), socket: (() => { try { return fs.existsSync(info.socket); } catch { return false; } })() };
  return decideLeaderAction(info, alive) === 'adopt';
}

function readSidFile(sidFile: string): string | null {
  try { const s = fs.readFileSync(sidFile, 'utf8').trim(); return s || null; } catch { return null; }
}

async function waitUntil(pred: () => boolean, ms: number, stepMs = 100): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pred()) { return true; } await new Promise((r) => setTimeout(r, stepMs)); }
  return pred();
}

function openLogFd(file: string): number | 'ignore' {
  try { return fs.openSync(file, 'a'); } catch { return 'ignore'; }
}

/** Env-tunable wait (ms) for the leader's AF_UNIX socket to appear after spawn.
 *  Default raised to 30s (was a hard 15s) — a cold, Electron-bundled grok on a
 *  slow / Windows box can take longer to bind. Env: AUTODEV_GROK_LEADER_SOCKET_MS. */
export function leaderSocketWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number.parseInt(String(env['AUTODEV_GROK_LEADER_SOCKET_MS'] ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : 30_000;
}

/** Env-tunable wait (ms) for the keepalive client to establish/session-load a warm
 *  session. Env: AUTODEV_GROK_LEADER_KEEPALIVE_MS. Default 120s (was 30s): the
 *  keepalive's session/load of a long session (hundreds of turns) on a loaded box
 *  — e.g. six agents cold-starting together after a reboot — took longer than
 *  30s, and that one timeout dropped the agent to `--no-leader` for the whole run. */
export function leaderKeepaliveWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number.parseInt(String(env['AUTODEV_GROK_LEADER_KEEPALIVE_MS'] ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : 120_000;
}

/** Why ensureLeader gave up: the socket never appeared (no usable AF_UNIX
 *  transport — the Windows case), or spawning / the keepalive session failed. */
export type LeaderFailureKind = 'socket' | 'spawn' | 'keepalive';

/**
 * How long to stay on the non-leader path after a failed leader start before
 * trying the leader again. PURE. A missing socket on Windows is structural (grok
 * has no other transport) → not again this run; everything else is usually
 * transient (slow cold start, auth not ready yet after a reboot) → retry after
 * 10 min instead of staying `--no-leader` until the loop restarts.
 */
export function leaderRetryDelayMs(kind: LeaderFailureKind, platform: NodeJS.Platform = process.platform): number {
  if (kind === 'socket' && platform === 'win32') { return Number.POSITIVE_INFINITY; }
  return 10 * 60_000;
}

/** Best-effort tail of the leader's stderr log — surfaced in the failure log so a
 *  "socket never appeared" is diagnosable (auth gate, crash, unsupported platform)
 *  instead of silent. Returns a trimmed one-liner (or '' if empty/absent). */
function tailErr(root: string, max = 240): string {
  try {
    const s = fs.readFileSync(path.join(root, '.autodev', 'grok-leader.err'), 'utf8').trim();
    if (!s) { return ''; }
    const last = s.slice(-max).replace(/\s+/g, ' ').trim();
    return last;
  } catch { return ''; }
}

/** Resolve the minimal keepalive entry (out/providers/grok/keepaliveMain.js) so a
 *  detached keepalive loads with NO commander/CLI graph. Overridable for odd
 *  packagings via AUTODEV_KEEPALIVE_ENTRY. */
export function keepaliveEntryPath(): string {
  const override = process.env['AUTODEV_KEEPALIVE_ENTRY'];
  if (override && fs.existsSync(override)) { return override; }
  return path.join(__dirname, 'keepaliveMain.js');
}

/** Reap the leader + keepalive pid-trees named in `info` (best-effort). */
function reapLeaderProcs(info: LeaderInfo): void {
  if (info.keepalivePid) { try { killProcessTree(info.keepalivePid); } catch { /* ignore */ } }
  if (info.pid) { try { killProcessTree(info.pid); } catch { /* ignore */ } }
}

export interface EnsureLeaderOpts {
  root: string;
  bin: string;
  providerId: ProviderId;
  model?: string;
  log: (msg: string) => void;
  /** Called once with the failure kind when null is returned. */
  onFailure?: (kind: LeaderFailureKind) => void;
}

/**
 * ORPHAN-SWEEP + ensure a live leader+keepalive for this root. Adopts a still-live
 * one (no second leader), reaps a stale/dead one, else spawns both DETACHED so they
 * survive the loop process exiting. Returns the LeaderInfo (with the warm session
 * id) or null when the backend could not be established (caller falls back to the
 * non-leader ACP path). Never throws.
 */
export async function ensureLeader(opts: EnsureLeaderOpts): Promise<LeaderInfo | null> {
  const { root, bin, providerId, model } = opts;
  const log = opts.log;
  const fail = (kind: LeaderFailureKind): null => { try { opts.onFailure?.(kind); } catch { /* ignore */ } return null; };
  const existing = readLeaderInfo(root);
  const tracePolicy = (() => { try { return applyGrokTracePolicyToProcess(); } catch { return currentGrokTracePolicy(); } })();
  // A live leader started before 1.10.9 (or while the user had opted in) still
  // uploads a full session trace after every step. Uploads are off now → restart
  // it once with the right env (Linux: read from /proc/<pid>/environ).
  if (existing && leaderHealthy(existing) && !tracePolicy.upload && tracePolicy.source !== 'grok-env'
    && processHasTraceUploadOff(existing.pid) === false) {
    log(`grok leader: the running backend (leader=${existing.pid}) still uploads session traces to xAI — restarting it with uploads off (the session is restored)`);
    await stopLeaderGraceful(root, log);
  } else if (existing && leaderHealthy(existing)) {
    log(`grok leader: adopting live backend (leader=${existing.pid} keepalive=${existing.keepalivePid ?? '?'} sid=${(existing.sessionId ?? '').slice(0, 8)}…)`);
    return existing;
  }
  if (existing) {
    log(`grok leader: reaping stale backend (leader=${existing.pid} keepalive=${existing.keepalivePid ?? '?'})`);
    reapLeaderProcs(existing);
    removeLeaderInfo(existing.root ?? root);
  }

  const socket = leaderSocketPath(root);
  try { fs.unlinkSync(socket); } catch { /* no stale socket */ }
  // Uploads off → drop the stale upload queue before the new leader starts.
  if (!tracePolicy.upload) {
    const r = purgeGrokUploadQueue();
    if (r.files) { log(`grok leader: removed ${r.files} queued trace upload(s) (${(r.bytes / 1048576).toFixed(1)} MB)`); }
  }
  autodevDir(root);

  // 1) Spawn the LEADER daemon, detached.
  const leaderArgs = ['agent', '--always-approve', 'leader', '--no-exit-on-disconnect', '--relay-on-demand', '--no-auto-update', '--leader-socket', socket];
  const leaderErrFd = openLogFd(path.join(root, '.autodev', 'grok-leader.err'));
  let leaderChild: child_process.ChildProcess;
  try {
    leaderChild = child_process.spawn(bin, leaderArgs, {
      cwd: root, detached: true,
      stdio: ['ignore', 'ignore', leaderErrFd],
      // The LEADER is the process that uploads traces: it must get the policy.
      env: grokSpawnEnv({ TERM: process.env['TERM'] || 'xterm-256color' }),
    });
  } catch (err) { log(`grok leader: spawn failed (${(err as Error)?.message ?? err})`); return fail('spawn'); }
  leaderChild.unref();
  const leaderPid = leaderChild.pid;
  if (!leaderPid) { log('grok leader: no pid after spawn'); return fail('spawn'); }
  const sockWaitMs = leaderSocketWaitMs();
  const sockOk = await waitUntil(() => { try { return fs.existsSync(socket); } catch { return false; } }, sockWaitMs);
  if (!sockOk) {
    // The leader never bound a filesystem-visible AF_UNIX socket within the window.
    // grok 1.0.41 exposes ONLY `--leader-socket <PATH>` (no TCP/port alternative),
    // so on a platform where grok can't create a visible UDS at this path (a known
    // risk on Windows) always-open can't engage. Log WHY (is the leader still alive?
    // what did it print?) so it's diagnosable, then reap + let the caller fall back
    // ONCE to the non-leader ACP path (no retry-churn — see tui `_leaderUnavailable`).
    const stillAlive = isPidAlive(leaderPid);
    const err = tailErr(root);
    log(`grok leader: socket never appeared after ${Math.round(sockWaitMs / 1000)}s at ${socket} (leader pid ${leaderPid} ${stillAlive ? 'still running' : 'already exited'}${err ? `; stderr: ${err}` : '; no stderr'}) — reaping`);
    try { killProcessTree(leaderPid); } catch { /* ignore */ }
    return fail('socket');
  }

  // 2) Spawn the KEEPALIVE client, detached — it holds the session warm. Seed it
  //    with the persisted id so a cold start does its ONE session/load here.
  const sidFile = leaderSidPath(root);
  try { fs.unlinkSync(sidFile); } catch { /* ignore */ }
  const seed = getSessionId(root, providerId) || undefined;
  const kaArgs = [keepaliveEntryPath(), '--socket', socket, '--cwd', root, '--sid-file', sidFile, '--bin', bin];
  if (seed) { kaArgs.push('--seed', seed); }
  let kaChild: child_process.ChildProcess;
  try {
    kaChild = child_process.spawn(process.execPath, kaArgs, {
      cwd: root, detached: true, stdio: 'ignore',
      // ELECTRON_RUN_AS_NODE so an Electron-bundled CLI runs the keepalive as pure
      // node (no window) — the inverse of the app's ELECTRON_RUN_AS_NODE trap.
      env: grokSpawnEnv({ ELECTRON_RUN_AS_NODE: '1', TERM: process.env['TERM'] || 'xterm-256color' }),
    });
  } catch (err) { log(`grok leader: keepalive spawn failed (${(err as Error)?.message ?? err})`); try { killProcessTree(leaderPid); } catch { /* ignore */ } return fail('spawn'); }
  kaChild.unref();
  const keepalivePid = kaChild.pid;
  const kaWaitMs = leaderKeepaliveWaitMs();
  // Stop waiting as soon as the keepalive (or the leader) has died — it exits on
  // an auth / session failure, and waiting out the full window helps nobody.
  const gotSid = await waitUntil(() => readSidFile(sidFile) !== null || !isPidAlive(keepalivePid) || !isPidAlive(leaderPid), kaWaitMs)
    && readSidFile(sidFile) !== null;
  const sessionId = readSidFile(sidFile) || undefined;
  if (!keepalivePid || !gotSid || !sessionId) {
    const err = tailErr(root);
    log(`grok leader: keepalive failed to establish a session within ${Math.round(kaWaitMs / 1000)}s (keepalive pid ${keepalivePid ?? 'none'}${err ? `; leader stderr: ${err}` : ''}) — reaping`);
    if (keepalivePid) { try { killProcessTree(keepalivePid); } catch { /* ignore */ } }
    try { killProcessTree(leaderPid); } catch { /* ignore */ }
    return fail('keepalive');
  }

  const info: LeaderInfo = { pid: leaderPid, socket, startedAt: new Date().toISOString(), keepalivePid, sessionId, root };
  writeLeaderInfo(root, info);
  try { saveSessionId(root, providerId, sessionId); } catch { /* ignore */ }
  // session/new (no seed, or the seed failed to load) is an id this CLI created.
  // A successful session/load of the seed is not — that id may be the user's.
  if (sessionId !== seed) { rememberGrokSession({ id: sessionId, root }); }
  log(`grok leader: backend up (leader=${leaderPid} keepalive=${keepalivePid} sid=${sessionId.slice(0, 8)}…)`);
  return info;
}

/**
 * `autodev leader-stop <root>` — kill the leader + keepalive pid-trees named in
 * `.autodev/leader.json` and clean up the socket / sid / json. This is what the
 * app calls on office stop / remove / quit. Best-effort; returns whether anything
 * was reaped.
 */
export function stopLeader(root: string, log: (msg: string) => void): boolean {
  const info = readLeaderInfo(root);
  let killed = false;
  if (info) {
    if (info.keepalivePid && isPidAlive(info.keepalivePid)) { try { killProcessTree(info.keepalivePid); killed = true; } catch { /* ignore */ } }
    if (info.pid && isPidAlive(info.pid)) { try { killProcessTree(info.pid); killed = true; } catch { /* ignore */ } }
    try { if (info.socket) { fs.unlinkSync(info.socket); } } catch { /* ignore */ }
  }
  try { fs.unlinkSync(leaderSocketPath(root)); } catch { /* ignore */ }
  try { fs.unlinkSync(leaderSidPath(root)); } catch { /* ignore */ }
  removeLeaderInfo(root);
  log(killed ? `leader-stop: reaped grok leader backend for ${root}` : `leader-stop: no live grok leader for ${root}`);
  return killed;
}

/**
 * Kill every leader CLIENT of `socket` owned by this uid (Linux /proc), except
 * pids in `keep`. Clients go BEFORE their leader: a client that sees its leader
 * die can start a replacement default leader. By pid, never `pkill -f`.
 */
export function killLeaderClients(socket: string, keep: Set<number> = new Set(), opts: { keepDetached?: boolean; isMcpChild?: (pid: number) => boolean } = {}): number[] {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function') { return []; }
  try {
    const pids = selectStrayLeaderClients(listProcsLinux(), socket, { uid: process.getuid(), keep });
    for (const pid of pids) { try { killProcessTree(pid, { keepDetached: !!opts.keepDetached, isMcpChild: opts.isMcpChild }); } catch { /* ignore */ } }
    return pids;
  } catch { return []; }
}

/**
 * GRACEFUL leader stop (recycle / restart / `autodev leader-stop`): close this
 * agent's leader clients, then SIGTERM the keepalive and the leader trees and
 * SIGKILL whatever is still alive after the grace (default 8 s,
 * AUTODEV_GROK_KILL_GRACE_MS). Cleans up the socket / sid / json like
 * stopLeader. `keepDetached` (recycle) leaves setsid daemons the agent started
 * from a tool shell running. Session splits under an MCP server (its browser)
 * are killed with that server — the server is recognised by argv against the
 * MCP command lines this CLI configured for `root` (see mcpServerChildMatcher).
 * The matcher is passed on Linux even when `keepDetached` is false (a plain
 * leader restart): a browser the server forks in its SIGTERM handler is still
 * reaped. Resolves whether anything was reaped. Never throws.
 */
export async function stopLeaderGraceful(root: string, log: (msg: string) => void, opts: { graceMs?: number; keepDetached?: boolean } = {}): Promise<boolean> {
  const info = readLeaderInfo(root);
  const graceMs = opts.graceMs ?? grokKillGraceMs();
  let killed = false;
  const socket = info?.socket || leaderSocketPath(root);
  const t0 = Date.now();
  try {
    const keepDetached = !!opts.keepDetached;
    const isMcpChild = process.platform === 'linux' ? mcpServerChildMatcher(root) : undefined;
    const clients = killLeaderClients(socket, new Set(), { keepDetached, isMcpChild });
    if (clients.length) { killed = true; }
    const escalated: number[] = [];
    const onEscalate = (s: number[]): void => { escalated.push(...s); };
    const jobs: Array<Promise<boolean>> = [];
    if (info?.keepalivePid && isPidAlive(info.keepalivePid)) { killed = true; jobs.push(terminateProcessTree(info.keepalivePid, { graceMs: Math.min(graceMs, 2000), onEscalate, keepDetached, isMcpChild })); }
    if (info?.pid && isPidAlive(info.pid)) { killed = true; jobs.push(terminateProcessTree(info.pid, { graceMs, onEscalate, keepDetached, isMcpChild })); }
    await Promise.all(jobs);
    if (escalated.length) { log(`grok leader: SIGKILLed ${escalated.length} process(es) still alive ${Math.round(graceMs / 1000)}s after SIGTERM (pids ${escalated.join(', ')})`); }
  } catch { /* best effort */ }
  try { if (info?.socket) { fs.unlinkSync(info.socket); } } catch { /* ignore */ }
  try { fs.unlinkSync(leaderSocketPath(root)); } catch { /* ignore */ }
  try { fs.unlinkSync(leaderSidPath(root)); } catch { /* ignore */ }
  removeLeaderInfo(root);
  log(killed ? `leader-stop: stopped grok leader backend for ${root} in ${((Date.now() - t0) / 1000).toFixed(1)}s` : `leader-stop: no live grok leader for ${root}`);
  return killed;
}
