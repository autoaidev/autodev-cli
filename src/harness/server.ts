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
//   * Browsers: `EventSource` cannot send an Authorization header, so consume
//     the SSE routes with fetch() + a streaming body reader (as the SDK and the
//     tests do). There is no query-string / cookie token scheme on purpose.
//   * HEAD works on every GET route (streams answer headers only); 405 carries
//     an Allow header; a request with more than one Host header is refused.
//   * A stream ended while its client is not reading (stream.overflow,
//     shutdown) is destroyed if the end has not flushed within 5 s.
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import type { Socket } from 'net';
import { HarnessError } from './registry';
import { HarnessApi, HarnessNotReadyError, HTTP_STATUS, maxSocketPathBytes, type EventQuery } from './api';
import { bearerMatches, hostAllowed, normalizeOrigin, originAllowed } from './auth';
import type { Subscription } from '../core/hookBus';
import type { HarnessErrorCode } from './types';

export const MAX_BODY_BYTES = 256 * 1024;
export const SSE_HEARTBEAT_MS = 15_000;
export const HEADERS_TIMEOUT_MS = 10_000;
export const REQUEST_TIMEOUT_MS = 30_000;
export const KEEP_ALIVE_TIMEOUT_MS = 5_000;
export const MAX_CONNECTIONS = 256;
/** How often Node checks headers/request timeouts (default 30 s is too coarse for a 10 s budget). */
export const CONNECTIONS_CHECK_MS = 1_000;
/** A stream that was ended but never flushed (client not reading) is destroyed after this. */
export const STREAM_END_FLUSH_MS = 5_000;

export interface HarnessServerOptions {
  api: HarnessApi;
  token: string;
  /** Browser origins allowed (`--allow-origin`), exact `scheme://host[:port]`. */
  allowOrigins?: readonly string[];
  heartbeatMs?: number;
  maxBodyBytes?: number;
  /** Tests: shorter headers / request timeouts (defaults 10 s / 30 s). */
  headersTimeoutMs?: number;
  requestTimeoutMs?: number;
  log?: (msg: string) => void;
}

interface Route {
  method: string;
  re: RegExp;
  /** Streaming route (SSE / long-poll): HEAD answers headers only. */
  stream?: 'sse' | 'json';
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
  /** Inode of the socket file THIS server created (only that file is ever unlinked). */
  private _socketIno: number | null = null;
  private _closed = false;
  private readonly _headersTimeout: number;
  private readonly _requestTimeout: number;

  constructor(o: HarnessServerOptions) {
    this._api = o.api;
    this._token = o.token;
    this._origins = new Set((o.allowOrigins ?? []).map(normalizeOrigin).filter(Boolean));
    this._hbMs = o.heartbeatMs ?? SSE_HEARTBEAT_MS;
    this._maxBody = o.maxBodyBytes ?? MAX_BODY_BYTES;
    this._log = o.log ?? (() => {});
    this._headersTimeout = o.headersTimeoutMs ?? HEADERS_TIMEOUT_MS;
    this._requestTimeout = Math.max(o.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, this._headersTimeout);
    this._routes = this._buildRoutes();
  }

  get port(): number | null { return this._port; }
  get socket(): string | null { return this._socket; }
  /** Open SSE streams + long-polls. */
  get openStreams(): number { return this._streams.size; }

  private _newServer(): http.Server {
    const s = http.createServer({ connectionsCheckingInterval: CONNECTIONS_CHECK_MS }, (req, res) => { void this._handle(req, res); });
    s.headersTimeout = this._headersTimeout;
    s.requestTimeout = this._requestTimeout;
    s.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
    s.maxConnections = MAX_CONNECTIONS;
    s.on('clientError', (err: NodeJS.ErrnoException, socket: Socket) => {
      if (!socket.writable) { socket.destroy(); return; }
      const timeout = err.code === 'ERR_HTTP_REQUEST_TIMEOUT';
      const body = JSON.stringify({ error: timeout
        ? { code: 'bad_request', message: 'request timeout' }
        : { code: 'bad_request', message: 'malformed request' } });
      const status = timeout ? '408 Request Timeout' : '400 Bad Request';
      try {
        socket.end(`HTTP/1.1 ${status}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
      } catch { /* ignore */ }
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
        s.on('error', (e) => this._log(`harness server error: ${e.message}`));
        const a = s.address();
        this._port = a && typeof a === 'object' ? a.port : null;
        resolve(this._port ?? 0);
      });
    });
  }

  /**
   * Listen on a unix socket (created owner-only, 0600). The caller must hold the
   * root lock: a leftover socket file at `file` then belongs to a dead previous
   * owner and is replaced. Refuses a path longer than sun_path (libuv would
   * truncate it).
   */
  listenSocket(file: string): Promise<string> {
    if (Buffer.byteLength(file) > maxSocketPathBytes()) {
      return Promise.reject(new Error(`socket path too long (${Buffer.byteLength(file)} > ${maxSocketPathBytes()} bytes): ${file}`));
    }
    const s = this._newServer();
    try { if (fs.lstatSync(file).isSocket()) { fs.unlinkSync(file); } } catch { /* absent */ }
    return new Promise((resolve, reject) => {
      s.once('error', reject);
      // The bind happens synchronously inside listen(): the umask is changed for
      // exactly that call, so no other file this process creates is affected.
      const prev = process.umask(0o177);
      try { s.listen(file, () => {
        s.off('error', reject);
        s.on('error', (e) => this._log(`harness server error: ${e.message}`));
        try { fs.chmodSync(file, 0o600); } catch { /* non-POSIX */ }
        try { this._socketIno = fs.lstatSync(file).ino; } catch { this._socketIno = null; }
        this._socket = file;
        resolve(file);
      }); } finally { process.umask(prev); }
    });
  }

  /**
   * Unlink the socket file only if it is still the one this server created
   * (same inode); a private fallback dir (`autodev-harness-<hash>`) is removed
   * too once empty.
   */
  removeOwnSocket(): void {
    if (!this._socket || this._socketIno === null) { return; }
    try {
      const st = fs.lstatSync(this._socket);
      if (st.isSocket() && st.ino === this._socketIno) { fs.unlinkSync(this._socket); }
    } catch { /* gone */ }
    const dir = path.dirname(this._socket);
    if (/^autodev-harness-[0-9a-f]{16}$/.test(path.basename(dir))) {
      try { fs.rmdirSync(dir); } catch { /* not empty / gone */ }
    }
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
    this.removeOwnSocket();
  }

  // ── request pipeline ───────────────────────────────────────────────────────

  private async _handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      if (this._closed) { throw new HttpError(503, 'internal', 'server is shutting down', true); }
      let hosts = 0;
      for (let i = 0; i < req.rawHeaders.length; i += 2) { if (req.rawHeaders[i].toLowerCase() === 'host') { hosts++; } }
      if (hosts !== 1 || !hostAllowed(req.headers.host)) { throw new HttpError(403, 'forbidden', 'host not allowed'); }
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
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.setHeader('Allow', 'GET, HEAD');
          throw new HttpError(405, 'bad_request', 'method not allowed');
        }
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
      const allowed = new Set<string>();
      const head = req.method === 'HEAD';
      for (const r of this._routes) {
        const m = r.re.exec(url.pathname);
        if (!m) { continue; }
        allowed.add(r.method);
        if (r.method === 'GET') { allowed.add('HEAD'); }
        if (r.method !== req.method && !(head && r.method === 'GET')) { continue; }
        if (head && r.stream) {
          // HEAD on a stream: the headers a GET would get, no subscription.
          res.writeHead(200, { 'Content-Type': r.stream === 'json' ? 'application/json; charset=utf-8' : 'text/event-stream; charset=utf-8' });
          res.end();
          return;
        }
        await r.run(ctx, m);
        return;
      }
      if (allowed.size) {
        res.setHeader('Allow', [...allowed].join(', '));
        throw new HttpError(405, 'bad_request', 'method not allowed');
      }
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
      { method: 'GET', stream: 'sse', re: new RegExp(`^/v1/tasks/${ID}/events$`), run: (c, m) => this._sse(c, eventQuery(c), seg(m[1])) },

      { method: 'GET', re: /^\/v1\/prompts$/, run: (c) => this._json(c.res, 200, api.listPrompts({ state: c.url.searchParams.getAll('state') })) },
      {
        method: 'POST', re: new RegExp(`^/v1/prompts/${ID}/answer$`), run: async (c, m) => {
          this._json(c.res, 200, api.answerPrompt(seg(m[1]), await c.body()));
        },
      },

      { method: 'GET', stream: 'sse', re: /^\/v1\/events$/, run: (c) => this._sse(c, eventQuery(c)) },
      { method: 'GET', stream: 'json', re: /^\/v1\/events\.ndjson$/, run: (c) => this._longPoll(c, eventQuery(c)) },

      {
        method: 'POST', re: /^\/v1\/internal\/prompts$/, run: async (c) => {
          const r = api.createPrompt((await c.body()) as never);
          this._json(c.res, r.created ? 201 : 200, { prompt: r.prompt });
        },
      },
      {
        method: 'GET', stream: 'json', re: new RegExp(`^/v1/internal/prompts/${ID}/answer$`), run: async (c, m) => {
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
      // A client that stopped reading (stream.overflow, shutdown) never lets the
      // end flush: destroy the socket instead of holding its buffers forever.
      if (!res.writableFinished) {
        const t = setTimeout(() => { if (!res.writableFinished) { try { res.destroy(); } catch { /* ignore */ } } }, STREAM_END_FLUSH_MS);
        t.unref?.();
        res.once('finish', () => clearTimeout(t));
        res.once('close', () => clearTimeout(t));
      }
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
