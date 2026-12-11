// ---------------------------------------------------------------------------
// `autodev harness serve` — the SAME task loop as `autodev start`, in this
// process, with the HTTP/SSE harness server attached
// (docs/HARNESS-API-PLAN.md §3.1, §3.2).
//
//   1. root lock: refuse (exit 1) when checkRootLock says another live owner
//      holds the root, then claim .autodev/harness.lock ATOMICALLY (core/rootLock);
//   2. token: fresh randomBytes(32) base64url, or `--token-file` (read / create 0600);
//   3. listen: 127.0.0.1:<port> (default 0 = random) and/or `--socket`
//      (.autodev/harness.sock, 0600; a private 0700 runtime/tmp dir when the
//      root is too deep for sun_path). `--socket` alone = socket only;
//   4. claim the root: .autodev/harness.json (0600, atomic) + the per-user
//      registry; re-written with the bus epoch once the engine is live (and on
//      every in-process loop restart);
//   5. run the loop exactly like `start` (commands/start.ts runLoopProcess);
//      `--no-office` drops any office binding in memory;
//   6. every exit path removes harness.json, the registry entry and the socket:
//      a core/shutdown.ts step (graceful) plus a synchronous process 'exit'
//      backstop (budget overrun / fatal error).
//
// The token is never printed — only the port / socket and the discovery path.
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as path from 'path';
import { log } from '../logger';
import { AutoDev } from '../sdk';
import { onShutdown, isShuttingDown, requestShutdown } from '../core/shutdown';
import {
  acquireRootLock, checkRootLock, harnessDiscoveryPath, processIdentity, registerHarness, removeHarnessDiscovery,
  rootLockPath, unregisterHarness, writeHarnessDiscovery, type AcquireRootLockResult,
} from '../core/rootLock';
import { NO_OFFICE_ENV } from '../core/settingsLoader';
import { runLoopProcess } from '../commands/start';
import { HarnessApi, resolveSocketPath } from './api';
import { HarnessHttpServer } from './server';
import { generateToken, loadOrCreateTokenFile } from './auth';
import type { HarnessDiscovery } from './types';

export interface HarnessServeOptions {
  provider?: string;
  model?: string;
  /** TCP port (0 = random). Omitted with `socket` = socket only. */
  port?: string | number;
  socket?: boolean;
  /** Commander `--no-office` → false. */
  office?: boolean;
  tokenFile?: string;
  allowOrigin?: string[];
}

/** Test hook: SSE heartbeat interval override (ms, ≥ 50). Default 15 s. */
export const HEARTBEAT_ENV = 'AUTODEV_HARNESS_HEARTBEAT_MS';

function heartbeatFromEnv(): number | undefined {
  const n = Number(process.env[HEARTBEAT_ENV]);
  return Number.isFinite(n) && n >= 50 ? Math.floor(n) : undefined;
}

function fail(msg: string): void {
  log.error(`✖ ${msg}`);
  process.exitCode = 1;
}

/** Validate `--allow-origin` values (`http(s)://host[:port]`). Returns null on a bad one. */
function parseOrigins(list: string[] | undefined): string[] | null {
  const out: string[] = [];
  for (const o of list ?? []) {
    let u: URL;
    try { u = new URL(o); } catch { return null; }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.pathname.replace(/\/$/, '') !== '' || u.search || u.hash) { return null; }
    out.push(u.origin);
  }
  return out;
}

export async function runHarnessServe(workspacePath: string | undefined, opts: HarnessServeOptions): Promise<void> {
  const cwd = workspacePath ? path.resolve(workspacePath) : process.cwd();

  // ── flags ──────────────────────────────────────────────────────────────────
  const portGiven = opts.port !== undefined && opts.port !== null && String(opts.port) !== '';
  const port = portGiven ? Number(opts.port) : 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) { fail(`--port must be 0-65535 (got "${String(opts.port)}")`); return; }
  const origins = parseOrigins(opts.allowOrigin);
  if (!origins) { fail('--allow-origin must be an origin like http://localhost:3000'); return; }

  // ── 2. token ───────────────────────────────────────────────────────────────
  let token: string;
  if (opts.tokenFile) {
    try {
      const r = loadOrCreateTokenFile(opts.tokenFile);
      token = r.token;
      if (r.created) { log.info(`Token file created: ${path.resolve(opts.tokenFile)} (0600)`); }
      if (r.tightened) { log.warn(`Token file was group/other-accessible — tightened to 0600: ${path.resolve(opts.tokenFile)}`); }
    } catch (e) { fail((e as Error).message); return; }
  } else {
    token = generateToken();
  }

  // ── 1. root lock ───────────────────────────────────────────────────────────
  // checkRootLock for the readable message (harness.json / office presence /
  // lock file), then the ATOMIC claim of .autodev/harness.lock — before any
  // listen() or file write, so of N concurrent serves exactly one proceeds.
  const lock = checkRootLock(cwd);
  if (lock.locked) {
    fail(lock.by === 'ws-presence'
      ? `Another autodev loop (pid ${lock.pid}) already owns this workspace (office presence lock) — refusing to serve.`
      : lock.by === 'loop'
        ? `Another autodev loop (pid ${lock.pid}) already owns this workspace (.autodev/harness.lock) — refusing to serve.`
        : `A harness server (pid ${lock.pid}) already owns this workspace (.autodev/harness.json) — refusing to serve a second loop.`);
    return;
  }
  let claim: AcquireRootLockResult;
  try { claim = acquireRootLock(cwd, 'harness'); }
  catch (e) { fail(`could not claim ${rootLockPath(cwd)}: ${(e as Error).message}`); return; }
  if (!claim.ok) {
    const h = claim.holder;
    fail(h && h.kind === 'loop'
      ? `Another autodev loop (pid ${h.pid}) already owns this workspace (.autodev/harness.lock) — refusing to serve.`
      : `A harness server (pid ${h?.pid ?? '?'}) already owns this workspace (.autodev/harness.lock) — refusing to serve a second loop.`);
    return;
  }
  const releaseLock = claim.release;
  process.on('exit', releaseLock);

  // `--no-office` reaches every child too (provider CLIs and their
  // `autodev mcp-operate` bridges honour AUTODEV_NO_OFFICE).
  if (opts.office === false) { process.env[NO_OFFICE_ENV] = '1'; }

  // ── 3. API + server ────────────────────────────────────────────────────────
  const api = new HarnessApi({
    handle: () => AutoDev.loop.harness,
    pause: (reason) => AutoDev.loop.pause(reason),
    resume: () => AutoDev.loop.resume(),
    pauseRequested: () => AutoDev.loop.pauseRequested,
    requestShutdown: (reason) => { void requestShutdown(reason, 0); },
    origin: 'harness',
    log: (m) => log.gray(m),
  });
  const server = new HarnessHttpServer({
    api, token, allowOrigins: origins, heartbeatMs: heartbeatFromEnv(), log: (m) => log.gray(m),
  });
  const useSocket = !!opts.socket;
  const useTcp = !useSocket || portGiven;
  try {
    fs.mkdirSync(path.join(cwd, '.autodev'), { recursive: true });
    if (useSocket) {
      // A deep root would overflow sun_path: fall back to a private 0700 dir.
      const sp = resolveSocketPath(cwd);
      await server.listenSocket(sp.path);
    }
    if (useTcp) { await server.listenTcp(port); }
  } catch (e) {
    await server.close().catch(() => undefined);
    releaseLock();
    fail(`harness server could not listen: ${(e as Error).message}`);
    return;
  }

  // ── 4. discovery + registry ────────────────────────────────────────────────
  const pid = process.pid;
  const pidStart = processIdentity(pid);
  const startedAt = new Date().toISOString();
  let epoch = '';
  let provider = opts.provider ?? '';
  const discovery = (): HarnessDiscovery => ({
    v: 1, pid, pidStart, port: server.port, socket: server.socket, token, epoch, startedAt, provider, root: cwd,
  });
  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) { return; }
    cleaned = true;
    try { removeHarnessDiscovery(cwd, pid); } catch { /* ignore */ }
    try { unregisterHarness(cwd, pid); } catch { /* ignore */ }
    server.removeOwnSocket();
    releaseLock();
  };
  process.on('exit', cleanup); // synchronous backstop for every exit path
  try { writeHarnessDiscovery(cwd, discovery()); }
  catch (e) { await server.close().catch(() => undefined); cleanup(); fail(`could not write ${harnessDiscoveryPath(cwd)}: ${(e as Error).message}`); return; }
  registerHarness({ root: cwd, pid, pidStart, port: server.port, socket: server.socket });

  // ── 5. the loop (same path as `autodev start`) ─────────────────────────────
  // FIRST shutdown step (registered before runLoopProcess adds 'task loop'):
  // the API stops accepting work (submit / steer / pause / resume → 409) while
  // the loop tears down; reads and streams keep working until the server closes.
  onShutdown('harness api stopping', () => { api.markShuttingDown(); });
  await runLoopProcess(cwd, { provider: opts.provider, model: opts.model }, {
    noOffice: opts.office === false,
    onHarness: (h) => {
      h.bus.enableFullRetention(); // replay covers what happened before the first client
      epoch = h.bus.epoch;
      try { provider = h.engine.snapshot().provider || provider; } catch { /* keep */ }
      if (!cleaned) {
        try { writeHarnessDiscovery(cwd, discovery()); } catch (e) { log.warn(`harness: could not update harness.json: ${(e as Error).message}`); }
      }
    },
    afterShutdownSetup: () => {
      onShutdown('harness server', async () => {
        api.close();
        await server.close();
        cleanup();
      });
    },
    bannerLines: () => [
      ...(server.port !== null ? [`Harness   : http://127.0.0.1:${server.port}`] : []),
      ...(server.socket ? [`Socket    : ${server.socket}`] : []),
      `Discovery : ${harnessDiscoveryPath(cwd)} (0600 — holds the bearer token)`,
      ...(opts.office === false ? ['Office    : disabled (--no-office)'] : []),
    ],
  });

  // The loop ended without a shutdown request (e.g. a fatal start error was
  // already logged): the server would keep the process alive — exit cleanly.
  if (!isShuttingDown()) { await requestShutdown('loop ended', 0); }
}
