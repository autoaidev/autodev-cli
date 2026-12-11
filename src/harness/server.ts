// ---------------------------------------------------------------------------
// HarnessHttpServer — HTTP/1.1 JSON control + SSE watch over HarnessApi
// (docs/HARNESS-API-PLAN.md §3.1-3.3, §4.4, §6). node:http only.
//
//   * Binds 127.0.0.1 (TCP, `--port 0` = random) and/or a unix socket (0600).
//   * Every request: Host allow-list (403) → browser Origin rule (403) →
//     /v1/health (unauthenticated, minimal) → Bearer token (401) → route.
//   * Bodies ≤ 256 KB (413), one error shape `{"error":{"code","message"}}`.
//   * Timeouts: headersTimeout 10 s, requestTimeout 30 s (receiving the request —
//     SSE / long-poll responses are not cut), keep-alive 5 s.
//   * SSE: `id: <epoch>:<seq>` / `event:` / `data:`; resume via `since=` or
//     Last-Event-ID; `: hb <epoch>:<seq>` comment every 15 s; write() false →
//     pause the bus subscription, 'drain' → resume; stream.reset / overflow come
//     from the bus; the bus caps subscribers at 32 (→ 503).
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as http from 'http';
import type { Socket } from 'net';
import { HarnessError } from './registry';
import { HarnessApi, HarnessNotReadyError, HTTP_STATUS, type EventQuery } from './api';
import { bearerMatches, hostAllowed, normalizeOrigin, originAllowed } from './auth';
import type { Subscription } from '../core/hookBus';
import type { HarnessErrorCode } from './types';

export const MAX_BODY_BYTES = 256 * 1024;
export const SSE_HEARTBEAT_MS = 15_000;
export const HEADERS_TIMEOUT_MS = 10_000;
export const REQUEST_TIMEOUT_MS = 30_000;
export const KEEP_ALIVE_TIMEOUT_MS = 5_000;
export const MAX_CONNECTIONS = 256;

export interface HarnessServerOptions {
  api: HarnessApi;
  token: string;
  /** Browser origins allowed (`--allow-origin`), exact `scheme://host[:port]`. */
  allowOrigins?: readonly string[];
  heartbeatMs?: number;
  maxBodyBytes?: number;
  log?: (msg: string) => void;
}

interface Route {
  method: string;
  re: RegExp;
  run: (ctx: Ctx, m: RegExpExecArray) => Promise<void> | void;
}

interface Ctx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  body: () => Promise<Record<string, unknown>>;
}

class HttpError extends Error {
  constructor(readonly status: number, readonly code: HarnessErrorCode, message: string, readonly close = false) { super(message); }
}

function seg(s: string): string {
  try { return decodeURIComponent(s); } catch { throw new HttpError(400, 'bad_request', 'malformed path'); }
}

export class HarnessHttpServer {
  private readonly _api: HarnessApi;
  private readonly _token: string;
  private readonly _origins: Set<string>;
  private readonly _hbMs: number;
  private readonly _maxBody: number;
  private readonly _log: (m: string) => void;
  private readonly _servers: http.Server[] = [];
  private readonly _streams = new Set<{ end: () => void }>();
  private readonly _routes: Route[];
  private _port: number | null = null;
  private _socket: string | null = null;
  private _closed = false;

  constructor(o: HarnessServerOptions) {
    this._api = o.api;
    this._token = o.token;
    this._origins = new Set((o.allowOrigins ?? []).map(normalizeOrigin).filter(Boolean));
    this._hbMs = o.heartbeatMs ?? SSE_HEARTBEAT_MS;
    this._maxBody = o.maxBodyBytes ?? MAX_BODY_BYTES;
    this._log = o.log ?? (() => {});
    this._routes = this._buildRoutes();
  }

  get port(): number | null { return this._port; }
  get socket(): string | null { return this._socket; }
  /** Open SSE streams + long-polls. */
  get openStreams(): number { return this._streams.size; }

  private _newServer(): http.Server {
    const s = http.createServer((req, res) => { void this._handle(req, res); });
    s.headersTimeout = HEADERS_TIMEOUT_MS;
    s.requestTimeout = REQUEST_TIMEOUT_MS;
    s.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
    s.maxConnections = MAX_CONNECTIONS;
    s.on('clientError', (_err, socket: Socket) => {
      if (socket.writable) { try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch { /* ignore */ } }
      else { socket.destroy(); }
    });
    this._servers.push(s);
    return s;
  }

  /** Listen on 127.0.0.1:`port` (0 = random). Resolves with the bound port. */
  listenTcp(port = 0): Promise<number> {
    const s = this._newServer();
    return new Promise((resolve, reject) => {
      s.once('error', reject);
      s.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
        s.off('error', reject);
        const a = s.address();
        this._port = a && typeof a === 'object' ? a.port : null;
        resolve(this._port ?? 0);
      });
    });
  }

  /** Listen on a unix socket (created owner-only, 0600). A stale file is replaced. */
  listenSocket(file: string): Promise<string> {
    const s = this._newServer();
    try { if (fs.lstatSync(file).isSocket()) { fs.unlinkSync(file); } } catch { /* absent */ }
    return new Promise((resolve, reject) => {
      const prev = process.umask(0o177);
      s.once('error', (e) => { process.umask(prev); reject(e); });
      s.listen(file, () => {
        process.umask(prev);
        try { fs.chmodSync(file, 0o600); } catch { /* non-POSIX */ }
        this._socket = file;
        resolve(file);
      });
    });
  }

  /** End every stream, stop listening, drop idle keep-alive sockets. Idempotent. */
  async close(): Promise<void> {
    if (this._closed) { return; }
    this._closed = true;
    for (const st of [...this._streams]) { try { st.end(); } catch { /* ignore */ } }
    await Promise.all(this._servers.map((s) => new Promise<void>((r) => {
      s.close(() => r());
      try { s.closeIdleConnections?.(); } catch { /* ignore */ }
      setTimeout(() => { try { s.closeAllConnections?.(); } catch { /* ignore */ } r(); }, 300).unref?.();
    })));
    if (this._socket) { try { fs.unlinkSync(this._socket); } catch { /* gone */ } }
  }

  // ── request pipeline ───────────────────────────────────────────────────────

  private async _handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      if (this._closed) { throw new HttpError(503, 'internal', 'server is shutting down', true); }
      if (!hostAllowed(req.headers.host)) { throw new HttpError(403, 'forbidden', 'host not allowed'); }
      const origin = req.headers.origin;
      if (!originAllowed(origin, this._origins)) { throw new HttpError(403, 'forbidden', 'origin not allowed'); }
      if (typeof origin === 'string') {
        res.setHeader('Access-Control-Allow-Origin', normalizeOrigin(origin));
        res.setHeader('Vary', 'Origin');
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Authorization, Content-Type, Last-Event-ID',
            'Access-Control-Max-Age': '600',
          });
          res.end();
          return;
        }
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/v1/health') {
        if (req.method !== 'GET' && req.method !== 'HEAD') { throw new HttpError(405, 'bad_request', 'method not allowed'); }
        const h = this._api.health();
        this._json(res, h.ok ? 200 : 503, h);
        return;
      }
      if (!bearerMatches(this._token, req.headers.authorization)) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        throw new HttpError(401, 'unauthorized', 'missing or invalid bearer token');
      }
      let bodyP: Promise<Record<string, unknown>> | null = null;
      const ctx: Ctx = { req, res, url, body: () => (bodyP ??= this._readBody(req)) };
      // An oversized declared body is refused before routing.
      const len = Number(req.headers['content-length'] ?? 0);
      if (Number.isFinite(len) && len > this._maxBody) {
        throw new HttpError(413, 'payload_too_large', `body exceeds ${this._maxBody} bytes`, true);
      }
      let pathMatched = false;
      for (const r of this._routes) {
        const m = r.re.exec(url.pathname);
        if (!m) { continue; }
        pathMatched = true;
        if (r.method !== req.method) { continue; }
        await r.run(ctx, m);
        return;
      }
      if (pathMatched) { throw new HttpError(405, 'bad_request', 'method not allowed'); }
      throw new HttpError(404, 'not_found', 'no such endpoint');
    } catch (e) {
      // A refused body is drained (discarded, bounded by requestTimeout) so the
      // client can read the error before the connection closes.
      if (e instanceof HttpError && e.close) { req.resume(); }
      this._error(res, e);
    }
  }

  private _readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let failed = false;
      req.on('data', (c: Buffer) => {
        if (failed) { return; }
        size += c.length;
        if (size > this._maxBody) {
          failed = true;
          reject(new HttpError(413, 'payload_too_large', `body exceeds ${this._maxBody} bytes`, true));
          return;
        }
        chunks.push(c);
      });
      req.on('error', (e) => { if (!failed) { failed = true; reject(new HttpError(400, 'bad_request', `request error: ${e.message}`, true)); } });
      req.on('end', () => {
        if (failed) { return; }
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) { resolve({}); return; }
        let v: unknown;
        try { v = JSON.parse(raw); } catch { reject(new HttpError(400, 'bad_request', 'body is not valid JSON')); return; }
        if (!v || typeof v !== 'object' || Array.isArray(v)) { reject(new HttpError(400, 'bad_request', 'body must be a JSON object')); return; }
        resolve(v as Record<string, unknown>);
      });
    });
  }

  private _json(res: http.ServerResponse, status: number, body: unknown): void {
    if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
    const s = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(s) });
    res.end(s);
  }

  private _error(res: http.ServerResponse, e: unknown): void {
    let status = 500;
    let code: HarnessErrorCode = 'internal';
    let message = 'internal error';
    let close = false;
    if (e instanceof HttpError) { status = e.status; code = e.code; message = e.message; close = e.close; }
    else if (e instanceof HarnessNotReadyError) { status = 503; code = 'internal'; message = e.message; }
    else if (e instanceof HarnessError) { status = HTTP_STATUS[e.code] ?? 500; code = e.code; message = e.message; }
    else { this._log(`harness server: ${e instanceof Error ? e.stack ?? e.message : String(e)}`); }
    if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
    if (close) { res.setHeader('Connection', 'close'); }
    this._json(res, status, { error: { code, message } });
  }

  // ── routes ─────────────────────────────────────────────────────────────────

  private _buildRoutes(): Route[] {
    const api = this._api;
    const ID = '([^/]+)';
    const q = (u: URL, k: string): string | undefined => u.searchParams.get(k) ?? undefined;
    const eventQuery = (c: Ctx): EventQuery => {
      const lei = c.req.headers['last-event-id'];
      return {
        since: typeof lei === 'string' && lei.trim() ? lei.trim() : q(c.url, 'since') ?? null,
        task: q(c.url, 'task') ?? null,
        types: c.url.searchParams.getAll('types'),
        include: c.url.searchParams.getAll('include'),
      };
    };
    return [
      { method: 'GET', re: /^\/v1\/agent$/, run: (c) => this._json(c.res, 200, { agent: api.getAgent() }) },
      { method: 'POST', re: /^\/v1\/agent\/pause$/, run: async (c) => this._json(c.res, 200, { agent: api.pauseAgent(await c.body()) }) },
      { method: 'POST', re: /^\/v1\/agent\/resume$/, run: async (c) => { await c.body(); this._json(c.res, 200, { agent: api.resumeAgent() }); } },
      { method: 'POST', re: /^\/v1\/agent\/stop$/, run: async (c) => this._json(c.res, 202, { agent: api.stopAgent(await c.body()) }) },

      {
        method: 'POST', re: /^\/v1\/tasks$/, run: async (c) => {
          const b = await c.body();
          const r = await api.submitTask(b as never);
          this._json(c.res, r.created ? 202 : 200, { task: r.task });
        },
      },
      {
        method: 'GET', re: /^\/v1\/tasks$/, run: (c) => this._json(c.res, 200, api.listTasks({
          state: c.url.searchParams.getAll('state'), limit: q(c.url, 'limit'), cursor: q(c.url, 'cursor'),
        })),
      },
      { method: 'GET', re: new RegExp(`^/v1/tasks/${ID}$`), run: (c, m) => this._json(c.res, 200, api.getTask(seg(m[1]))) },
      {
        method: 'POST', re: new RegExp(`^/v1/tasks/${ID}/cancel$`), run: async (c, m) => {
          const r = await api.cancelTask(seg(m[1]), await c.body());
          this._json(c.res, 202, { task: r.task });
        },
      },
      {
        method: 'POST', re: new RegExp(`^/v1/tasks/${ID}/steer$`), run: async (c, m) => {
          const steer = await api.steerTask(seg(m[1]), (await c.body()) as never);
          this._json(c.res, 202, { steer });
        },
      },
      { method: 'GET', re: new RegExp(`^/v1/tasks/${ID}/result$`), run: (c, m) => this._json(c.res, 200, api.taskResult(seg(m[1]))) },
      { method: 'GET', re: new RegExp(`^/v1/tasks/${ID}/events$`), run: (c, m) => this._sse(c, eventQuery(c), seg(m[1])) },

      { method: 'GET', re: /^\/v1\/prompts$/, run: (c) => this._json(c.res, 200, api.listPrompts({ state: c.url.searchParams.getAll('state') })) },
      {
        method: 'POST', re: new RegExp(`^/v1/prompts/${ID}/answer$`), run: async (c, m) => {
          this._json(c.res, 200, api.answerPrompt(seg(m[1]), await c.body()));
        },
      },

      { method: 'GET', re: /^\/v1\/events$/, run: (c) => this._sse(c, eventQuery(c)) },
      { method: 'GET', re: /^\/v1\/events\.ndjson$/, run: (c) => this._longPoll(c, eventQuery(c)) },

      {
        method: 'POST', re: /^\/v1\/internal\/prompts$/, run: async (c) => {
          const r = api.createPrompt((await c.body()) as never);
          this._json(c.res, r.created ? 201 : 200, { prompt: r.prompt });
        },
      },
      {
        method: 'GET', re: new RegExp(`^/v1/internal/prompts/${ID}/answer$`), run: async (c, m) => {
          const ac = new AbortController();
          const st = { end: () => ac.abort() };
          this._streams.add(st);
          c.res.on('close', () => ac.abort());
          try {
            const r = await api.waitPromptAnswer(seg(m[1]), q(c.url, 'wait'), ac.signal);
            this._json(c.res, 200, { prompt: r.prompt, answered: r.answered, answers: r.prompt.answers, by: r.prompt.by });
          } finally { this._streams.delete(st); }
        },
      },
    ];
  }

  // ── SSE ────────────────────────────────────────────────────────────────────

  private _sse(c: Ctx, query: EventQuery, taskScoped?: string): void {
    const { req, res } = c;
    let sub: Subscription | null = null;
    let hb: ReturnType<typeof setInterval> | null = null;
    let ended = false;
    const end = (): void => {
      if (ended) { return; }
      ended = true;
      if (hb) { clearInterval(hb); hb = null; }
      this._streams.delete(st);
      try { sub?.close(); } catch { /* ignore */ }
      try { res.end(); } catch { /* ignore */ }
    };
    const st = { end };
    // Subscribe first: a bad cursor / filter / cap is still a JSON error. Delivery
    // is asynchronous (setImmediate), so the headers below always go out first.
    sub = this._api.subscribe(query, (ev, json) => {
      if (ended) { return false; }
      return res.write(`id: ${ev.epoch}:${ev.seq}\nevent: ${ev.type}\ndata: ${json}\n\n`);
    }, taskScoped !== undefined ? { taskScoped } : {});
    this._streams.add(st);
    req.socket.setTimeout(0);
    req.socket.setNoDelay(true);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`: ok ${sub.cursor}\n\n`);
    res.on('drain', () => { if (sub && !sub.closed && sub.paused) { sub.resume(); } });
    sub.onClose(() => { setImmediate(end); });
    res.on('close', end);
    hb = setInterval(() => {
      if (ended || !sub || sub.paused) { return; }
      const h = this._api.health();
      res.write(`: hb ${h.epoch ?? ''}:${h.seq}\n\n`);
    }, this._hbMs);
    hb.unref?.();
  }

  // ── long-poll ──────────────────────────────────────────────────────────────

  private async _longPoll(c: Ctx, query: EventQuery): Promise<void> {
    const ac = new AbortController();
    const st = { end: () => ac.abort() };
    this._streams.add(st);
    c.res.on('close', () => ac.abort());
    try {
      const page = await this._api.pollEvents({
        ...query, wait: q2(c.url, 'wait'), limit: q2(c.url, 'limit'),
      }, ac.signal);
      this._json(c.res, 200, page);
    } finally { this._streams.delete(st); }
  }
}

function q2(u: URL, k: string): string | undefined { return u.searchParams.get(k) ?? undefined; }
