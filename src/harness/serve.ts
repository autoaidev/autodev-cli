// ---------------------------------------------------------------------------
// `autodev harness serve` — the SAME task loop as `autodev start`, in this
// process, with the HTTP/SSE harness server attached
// (docs/HARNESS-API-PLAN.md §3.1, §3.2).
//
//   1. root lock: refuse (exit 1) when checkRootLock says another live harness
//      or office-bound loop owns the root;
//   2. token: fresh randomBytes(32) base64url, or `--token-file` (read / create 0600);
//   3. listen: 127.0.0.1:<port> (default 0 = random) and/or `--socket`
//      (.autodev/harness.sock, 0600). `--socket` alone = socket only;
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
  checkRootLock, harnessDiscoveryPath, processIdentity, readHarnessDiscovery, registerHarness,
  removeHarnessDiscovery, unregisterHarness, writeHarnessDiscovery,
} from '../core/rootLock';
import { runLoopProcess } from '../commands/start';
import { HarnessApi, harnessSocketPath } from './api';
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

  // ── 1. root lock ───────────────────────────────────────────────────────────
  const lock = checkRootLock(cwd);
  if (lock.locked) {
    fail(lock.by === 'harness'
      ? `A harness server (pid ${lock.pid}) already owns this workspace (.autodev/harness.json) — refusing to serve a second loop.`
      : `Another autodev loop (pid ${lock.pid}) already owns this workspace (office presence lock) — refusing to serve.`);
    return;
  }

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
    if (useSocket) { await server.listenSocket(harnessSocketPath(cwd)); }
    if (useTcp) { await server.listenTcp(port); }
  } catch (e) {
    await server.close().catch(() => undefined);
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
    if (server.socket) { try { fs.unlinkSync(server.socket); } catch { /* gone */ } }
  };
  try { writeHarnessDiscovery(cwd, discovery()); }
  catch (e) { await server.close().catch(() => undefined); fail(`could not write ${harnessDiscoveryPath(cwd)}: ${(e as Error).message}`); return; }
  // Lost a race with another serve that claimed the root at the same moment?
  const claimed = readHarnessDiscovery(cwd);
  if (!claimed || claimed.pid !== pid) {
    await server.close().catch(() => undefined);
    fail(`another harness (pid ${claimed?.pid ?? '?'}) claimed this workspace first — refusing to serve.`);
    return;
  }
  process.on('exit', cleanup); // synchronous backstop for every exit path
  registerHarness({ root: cwd, pid, pidStart, port: server.port, socket: server.socket });

  // ── 5. the loop (same path as `autodev start`) ─────────────────────────────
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
