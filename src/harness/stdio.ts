// ---------------------------------------------------------------------------
// `autodev harness stdio` — newline-delimited JSON-RPC 2.0 over stdin/stdout
// (docs/HARNESS-API-PLAN.md §3.1, §7.3). For embedding: an IDE or a parent
// agent spawns the CLI as a child and talks to it over its pipes.
//
// The same host as `harness serve` (serve.ts runHarnessHost: root lock,
// HarnessApi, the `autodev start` loop, core/shutdown.ts) with this transport
// in place of the HTTP server. Every method maps 1:1 onto HarnessApi — there
// is no second implementation.
//
//   * Requests: one JSON object per line, ≤ 256 KB (a longer line is answered
//     with -32600 and discarded up to its newline; the process keeps going).
//     Batches (JSON arrays) are rejected with -32600. A request without `id`
//     is a notification: it runs, nothing is answered.
//   * Notifications sent: `event` {subscription_id, event}, `heartbeat`
//     {cursor} every 15 s (AUTODEV_HARNESS_HEARTBEAT_MS), `ready` {epoch,
//     cursor, version} each time the engine (re)starts, and
//     `subscription.closed` {subscription_id, reason} when the server ends a
//     subscription (overflow / loop restart / shutdown).
//   * Errors: -32700 / -32600 / -32601 / -32602 / -32603 plus the harness codes
//     (types.ts JSONRPC_ERROR_CODES); the string code is in error.data.code.
//   * Backpressure: a subscription whose write hits stdout backpressure pauses
//     (bus semantics); past the bus per-subscriber cap (2,000 events / 4 MB) it
//     gets stream.overflow and closes — the process does not die. While stdout
//     holds more than 1 MB unflushed, stdin is not read and heartbeats are
//     skipped; at most 64 requests run at once.
//   * Stdout hygiene: installStdioGuard() keeps the real stdout writer for
//     JSON-RPC only and diverts EVERY other process.stdout.write (console.log,
//     the logger, any module) to stderr; launched children get
//     ['ignore','pipe','pipe'] piped to stderr (core/adapters.ts).
//   * Lifecycle: stdin EOF (or a closed stdout) → graceful shutdown through
//     core/shutdown.ts, exit 0. SIGTERM / SIGINT take the same path (143 / 130).
//     No .autodev/harness.json / registry entry is written (there is nothing a
//     second client could connect to); the root lock is held as usual.
// ---------------------------------------------------------------------------

import * as path from 'path';
import { log } from '../logger';
import { setLaunchOutputMode } from '../core/adapters';
import { requestShutdown } from '../core/shutdown';
import { rootLockPath } from '../core/rootLock';
import type { Subscription, SubscriptionCloseReason } from '../core/hookBus';
import { HarnessError } from './registry';
import { HarnessApi, HarnessNotReadyError, type EventQuery } from './api';
import { runHarnessHost, heartbeatFromEnv } from './serve';
import { CLI_VERSION } from '../version';
import { JSONRPC_ERROR_CODES, type HarnessErrorCode } from './types';

// ── limits ──────────────────────────────────────────────────────────────────

export const STDIO_MAX_LINE_BYTES = 256 * 1024;
export const STDIO_HEARTBEAT_MS = 15_000;
/** Requests running at once; stdin is not read while this many are in flight. */
export const STDIO_MAX_INFLIGHT = 64;
/** Unflushed stdout bytes above which stdin is not read and heartbeats are skipped. */
export const STDIO_STDOUT_HIGH_BYTES = 1024 * 1024;
/** How long close() waits for stdout to flush. */
export const STDIO_CLOSE_FLUSH_MS = 1_500;

/** JSON-RPC 2.0 standard error codes. */
export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL_ERROR = -32603;

export interface RpcError { code: number; message: string; data: { code: string; not_ready?: boolean } }

type RpcId = string | number | null;
type Params = Record<string, unknown>;
type Handler = (p: Params) => unknown;

// ── stdout guard ────────────────────────────────────────────────────────────

let _rawStdoutWrite: ((chunk: string) => boolean) | null = null;

/**
 * Stdout hygiene for stdio mode. Captures the real stdout writer (returned —
 * the ONLY writer of JSON-RPC lines) and replaces `process.stdout.write` with a
 * diversion to stderr, so console.log / the logger / any stray module write can
 * never corrupt the protocol stream. Also switches launched children to
 * stderr output. Idempotent.
 */
export function installStdioGuard(): (chunk: string) => boolean {
  if (_rawStdoutWrite) { return _rawStdoutWrite; }
  const out = process.stdout;
  const raw = out.write.bind(out) as (chunk: string) => boolean;
  const diverted = ((chunk: unknown, encoding?: unknown, cb?: unknown): boolean =>
    (process.stderr.write as (...a: unknown[]) => boolean)(chunk, encoding, cb)) as typeof out.write;
  out.write = diverted;
  setLaunchOutputMode('stderr');
  _rawStdoutWrite = raw;
  return raw;
}

// ── error mapping ───────────────────────────────────────────────────────────

function rpcErr(code: number, message: string, dataCode: string, extra: Record<string, unknown> = {}): RpcError {
  return { code, message, data: { code: dataCode, ...extra } };
}

/** HarnessError / not-ready / anything else → a JSON-RPC error object. */
export function toRpcError(e: unknown): RpcError {
  if (e instanceof HarnessNotReadyError) {
    return rpcErr(RPC_INTERNAL_ERROR, e.message, 'internal', { not_ready: true });
  }
  if (e instanceof HarnessError) {
    const code = e.code as HarnessErrorCode;
    const mapped = JSONRPC_ERROR_CODES[code];
    if (mapped !== undefined) { return rpcErr(mapped, e.message, code); }
    if (code === 'bad_request' || code === 'not_found') { return rpcErr(RPC_INVALID_PARAMS, e.message, code); }
    if (code === 'payload_too_large') { return rpcErr(RPC_INVALID_REQUEST, e.message, code); }
    return rpcErr(RPC_INTERNAL_ERROR, e.message, code);
  }
  return rpcErr(RPC_INTERNAL_ERROR, 'internal error', 'internal');
}

function badParams(msg: string): HarnessError { return new HarnessError('bad_request', msg); }

function isObj(v: unknown): v is Params {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function validId(v: unknown): v is RpcId {
  return v === null || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));
}

/** Required non-empty string param (task / prompt ids). */
function reqStr(p: Params, key: string): string {
  const v = p[key];
  if (typeof v !== 'string' || !v.trim()) { throw badParams(`${key} is required (string)`); }
  return v;
}

/** Optional string-or-string[] param (state / types / include filters). */
function strList(p: Params, key: string): string | string[] | undefined {
  const v = p[key];
  if (v === undefined || v === null) { return undefined; }
  if (typeof v === 'string') { return v; }
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) { return v as string[]; }
  throw badParams(`${key} must be a string or an array of strings`);
}

function optScalar(p: Params, key: string): string | number | undefined {
  const v = p[key];
  if (v === undefined || v === null) { return undefined; }
  if (typeof v === 'string' || typeof v === 'number') { return v; }
  throw badParams(`${key} must be a string or a number`);
}

// ── transport ───────────────────────────────────────────────────────────────

export interface StdioTransportOptions {
  api: HarnessApi;
  input: NodeJS.ReadableStream;
  /** The stream the JSON-RPC lines go to (for drain / writableLength). */
  output: NodeJS.WritableStream & { writableLength?: number };
  /** Writer for JSON-RPC lines (default output.write). In stdio mode: installStdioGuard()'s raw writer. */
  write?: (chunk: string) => boolean;
  heartbeatMs?: number;
  maxLineBytes?: number;
  /** stdin ended / stdout closed: the host should shut down. */
  onEnd?: (reason: string) => void;
  log?: (msg: string) => void;
}

interface SubEntry { sub: Subscription }

export class StdioJsonRpcTransport {
  private readonly _api: HarnessApi;
  private readonly _in: NodeJS.ReadableStream;
  private readonly _out: NodeJS.WritableStream & { writableLength?: number };
  private readonly _write: (chunk: string) => boolean;
  private readonly _hbMs: number;
  private readonly _maxLine: number;
  private readonly _log: (m: string) => void;
  private readonly _onEnd: (reason: string) => void;
  private readonly _methods: Record<string, Handler>;
  private readonly _subs = new Map<string, SubEntry>();
  private _subSeq = 0;
  private _buf: Buffer[] = [];
  private _bufLen = 0;
  private _discarding = false;
  private _inflight = 0;
  private _inPaused = false;
  private _hb: ReturnType<typeof setInterval> | null = null;
  private _closed = false;
  private _ended = false;
  private readonly _onData = (c: Buffer | string): void => { this._data(typeof c === 'string' ? Buffer.from(c) : c); };
  private readonly _onInEnd = (): void => { this._inputEnded(); };
  private readonly _onDrain = (): void => { this._drained(); };
  private readonly _onOutError = (e: Error): void => {
    this._log(`harness stdio: stdout error (${e.message}) — the parent went away`);
    this._end('stdout closed');
  };

  constructor(o: StdioTransportOptions) {
    this._api = o.api;
    this._in = o.input;
    this._out = o.output;
    this._write = o.write ?? ((s: string) => o.output.write(s));
    this._hbMs = o.heartbeatMs ?? STDIO_HEARTBEAT_MS;
    this._maxLine = o.maxLineBytes ?? STDIO_MAX_LINE_BYTES;
    this._log = o.log ?? (() => {});
    this._onEnd = o.onEnd ?? (() => {});
    this._methods = this._buildMethods();
  }

  /** Open subscriptions (diagnostics / tests). */
  get subscriptions(): number { return this._subs.size; }

  /** Start reading requests and sending heartbeats. */
  open(): void {
    this._in.on('data', this._onData);
    this._in.on('end', this._onInEnd);
    this._in.on('close', this._onInEnd);
    this._out.on('drain', this._onDrain);
    this._out.on('error', this._onOutError);
    this._in.resume?.();
    this._hb = setInterval(() => this._heartbeat(), this._hbMs);
    this._hb.unref?.();
  }

  /** The engine (re)started: tell the client it can drive it. */
  ready(epoch: string, cursor: string): void {
    this._notify('ready', { epoch, cursor, version: CLI_VERSION });
  }

  /**
   * Stop reading, end every subscription, wait (bounded) for stdout to flush.
   * Responses to requests still in flight are written if they finish first.
   */
  async close(): Promise<void> {
    if (this._closed) { return; }
    this._closed = true;
    if (this._hb) { clearInterval(this._hb); this._hb = null; }
    this._in.removeListener('data', this._onData);
    this._in.removeListener('end', this._onInEnd);
    this._in.removeListener('close', this._onInEnd);
    try { this._in.pause?.(); } catch { /* ignore */ }
    for (const [id, e] of [...this._subs]) {
      this._subs.delete(id);
      try { e.sub.close(); } catch { /* ignore */ }
    }
    await this.flush(STDIO_CLOSE_FLUSH_MS);
  }

  /** Resolve once stdout has nothing buffered (or after `ms`). */
  flush(ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (!(this._out.writableLength ?? 0)) { resolve(); return; }
      const t = setTimeout(done, ms);
      function done(): void { clearTimeout(t); resolve(); }
      const check = (): void => { if (!(this._out.writableLength ?? 0)) { this._out.removeListener('drain', check); done(); } };
      this._out.on('drain', check);
    });
  }

  // ── output ────────────────────────────────────────────────────────────────

  private _send(obj: unknown): boolean {
    let s: string;
    try { s = JSON.stringify(obj); } catch (e) {
      this._log(`harness stdio: unserializable response: ${(e as Error).message}`);
      return true;
    }
    return this._writeLine(s);
  }

  private _writeLine(s: string): boolean {
    try {
      const ok = this._write(s + '\n');
      // `ok:false` pauses only the writing subscription (bus backpressure);
      // stdin stops being read once a full megabyte is waiting.
      if ((this._out.writableLength ?? 0) > STDIO_STDOUT_HIGH_BYTES) { this._pauseInputForOutput(); }
      return ok;
    } catch (e) {
      this._onOutError(e as Error);
      return false;
    }
  }

  private _respond(id: RpcId, result: unknown): void {
    this._send({ jsonrpc: '2.0', id, result: result === undefined ? null : result });
  }

  private _error(id: RpcId, err: RpcError): void {
    this._send({ jsonrpc: '2.0', id, error: err });
  }

  private _notify(method: string, params: unknown): boolean {
    return this._send({ jsonrpc: '2.0', method, params });
  }

  private _heartbeat(): void {
    if (this._closed || (this._out.writableLength ?? 0) > STDIO_STDOUT_HIGH_BYTES) { return; }
    const h = this._api.health();
    this._notify('heartbeat', { cursor: h.epoch ? `${h.epoch}:${h.seq}` : null });
  }

  private _drained(): void {
    // Paused subscriptions pick up where they stopped (bus resume = sync drain).
    for (const e of [...this._subs.values()]) {
      if ((this._out.writableLength ?? 0) > 0) { break; }
      if (!e.sub.closed && e.sub.paused) { e.sub.resume(); }
    }
    this._maybeResumeInput();
  }

  // ── input ─────────────────────────────────────────────────────────────────

  private _pauseInputForOutput(): void {
    if (this._inPaused || this._closed) { return; }
    this._inPaused = true;
    try { this._in.pause?.(); } catch { /* ignore */ }
  }

  private _maybeResumeInput(): void {
    if (!this._inPaused || this._closed) { return; }
    if (this._inflight >= STDIO_MAX_INFLIGHT / 2) { return; }
    if ((this._out.writableLength ?? 0) > STDIO_STDOUT_HIGH_BYTES) { return; }
    this._inPaused = false;
    try { this._in.resume?.(); } catch { /* ignore */ }
  }

  private _data(chunk: Buffer): void {
    let start = 0;
    while (start <= chunk.length) {
      const nl = chunk.indexOf(10, start);
      if (nl === -1) {
        const rest = chunk.subarray(start);
        if (rest.length && !this._discarding) {
          if (this._bufLen + rest.length > this._maxLine) { this._tooLarge(); }
          else { this._buf.push(rest); this._bufLen += rest.length; }
        }
        return;
      }
      const piece = chunk.subarray(start, nl);
      start = nl + 1;
      if (this._discarding) { this._discarding = false; continue; }
      if (this._bufLen + piece.length > this._maxLine) { this._tooLarge(); this._discarding = false; continue; }
      const line = this._bufLen ? Buffer.concat([...this._buf, piece]) : piece;
      this._buf = [];
      this._bufLen = 0;
      this._line(line.toString('utf8'));
    }
  }

  /** The current line passed the cap: answer once, drop it up to its newline. */
  private _tooLarge(): void {
    this._buf = [];
    this._bufLen = 0;
    this._discarding = true;
    this._error(null, rpcErr(RPC_INVALID_REQUEST, `request line exceeds ${this._maxLine} bytes`, 'payload_too_large'));
  }

  private _inputEnded(): void {
    if (this._ended) { return; }
    // A final line without a trailing newline still counts.
    if (this._bufLen && !this._discarding) {
      const line = Buffer.concat(this._buf).toString('utf8');
      this._buf = [];
      this._bufLen = 0;
      this._line(line);
    }
    this._end('stdin closed');
  }

  private _end(reason: string): void {
    if (this._ended) { return; }
    this._ended = true;
    this._onEnd(reason);
  }

  // ── dispatch ──────────────────────────────────────────────────────────────

  private _line(raw: string): void {
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!text.trim()) { return; }
    let msg: unknown;
    try { msg = JSON.parse(text); } catch {
      this._error(null, rpcErr(RPC_PARSE_ERROR, 'parse error: the line is not valid JSON', 'bad_request'));
      return;
    }
    if (Array.isArray(msg)) {
      this._error(null, rpcErr(RPC_INVALID_REQUEST, 'batch requests are not supported (send one request per line)', 'bad_request'));
      return;
    }
    if (!isObj(msg)) {
      this._error(null, rpcErr(RPC_INVALID_REQUEST, 'a request must be a JSON object', 'bad_request'));
      return;
    }
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
    const id: RpcId = hasId && validId(msg.id) ? msg.id : null;
    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || (hasId && !validId(msg.id))) {
      this._error(id, rpcErr(RPC_INVALID_REQUEST, 'invalid request (need jsonrpc:"2.0", a string method and a string/number id)', 'bad_request'));
      return;
    }
    const notification = !hasId;
    const method = msg.method;
    const handler = Object.prototype.hasOwnProperty.call(this._methods, method) ? this._methods[method] : undefined;
    if (!handler) {
      if (!notification) { this._error(id, rpcErr(RPC_METHOD_NOT_FOUND, `method not found: ${method.slice(0, 64)}`, 'not_found')); }
      return;
    }
    if (msg.params !== undefined && msg.params !== null && !isObj(msg.params)) {
      if (!notification) { this._error(id, rpcErr(RPC_INVALID_PARAMS, 'params must be an object (by-name)', 'bad_request')); }
      return;
    }
    const params: Params = isObj(msg.params) ? msg.params : {};
    this._run(handler, params, id, notification, method);
  }

  private _run(handler: Handler, params: Params, id: RpcId, notification: boolean, method: string): void {
    const fail = (e: unknown): void => {
      const err = toRpcError(e);
      if (err.data.code === 'internal' && !err.data.not_ready) {
        this._log(`harness stdio: ${method} failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
      }
      if (!notification) { this._error(id, err); }
    };
    let r: unknown;
    try { r = handler(params); } catch (e) { fail(e); return; }
    if (!(r instanceof Promise)) {
      // Synchronous result: answered in this tick, so e.g. the subscribe
      // response always precedes the subscription's first `event`.
      if (!notification) { this._respond(id, r); }
      return;
    }
    this._inflight++;
    if (this._inflight >= STDIO_MAX_INFLIGHT && !this._inPaused) {
      this._inPaused = true;
      try { this._in.pause?.(); } catch { /* ignore */ }
    }
    r.then(
      (v) => { if (!notification) { this._respond(id, v); } },
      fail,
    ).finally(() => {
      this._inflight--;
      this._maybeResumeInput();
    });
  }

  // ── methods (1:1 onto HarnessApi; params mirror the REST bodies) ──────────

  private _buildMethods(): Record<string, Handler> {
    const api = this._api;
    return {
      'agent.get': () => ({ agent: api.getAgent() }),
      'agent.pause': (p) => ({ agent: api.pauseAgent({ reason: p.reason }) }),
      'agent.resume': () => ({ agent: api.resumeAgent() }),
      'agent.stop': (p) => ({ agent: api.stopAgent({ cancel: p.cancel, reason: p.reason }) }),

      'task.submit': async (p) => {
        const r = await api.submitTask({
          text: p.text, id: p.id, idempotency_key: p.idempotency_key, priority: p.priority, metadata: p.metadata,
        } as never);
        return { task: r.task, created: r.created };
      },
      'task.get': (p) => api.getTask(reqStr(p, 'id')),
      'task.list': (p) => api.listTasks({
        state: strList(p, 'state'), limit: optScalar(p, 'limit'), cursor: p.cursor === null ? undefined : p.cursor as string | undefined,
      }),
      'task.cancel': async (p) => {
        const r = await api.cancelTask(reqStr(p, 'id'), { reason: p.reason });
        return { task: r.task };
      },
      'task.steer': async (p) => ({
        steer: await api.steerTask(reqStr(p, 'id'), { text: p.text, mode: p.mode, idempotency_key: p.idempotency_key } as never),
      }),
      'task.result': (p) => api.taskResult(reqStr(p, 'id')),

      'prompt.list': (p) => api.listPrompts({ state: strList(p, 'state') }),
      'prompt.answer': (p) => api.answerPrompt(reqStr(p, 'id'), { answers: p.answers, text: p.text }),

      'events.subscribe': (p) => this._subscribe(p),
      'events.unsubscribe': (p) => {
        const sid = reqStr(p, 'subscription_id');
        const e = this._subs.get(sid);
        if (!e) { return { unsubscribed: false }; }
        this._subs.delete(sid);
        e.sub.close();
        return { unsubscribed: true };
      },
    };
  }

  private _subscribe(p: Params): { subscription_id: string; cursor: string } {
    if (this._closed) { throw new HarnessError('invalid_state', 'the agent is stopping'); }
    const task = p.task_id ?? p.task;
    if (task !== undefined && task !== null && typeof task !== 'string') { throw badParams('task_id must be a string'); }
    const q: EventQuery = {
      since: optScalar(p, 'since') ?? null,
      task: (task as string | null | undefined) ?? null,
      types: strList(p, 'types') ?? null,
      include: strList(p, 'include') ?? null,
    };
    const sid = `sub-${++this._subSeq}`;
    const prefix = `{"jsonrpc":"2.0","method":"event","params":{"subscription_id":${JSON.stringify(sid)},"event":`;
    const sub = this._api.subscribe(q, (_ev, json) => {
      if (this._closed || !this._subs.has(sid)) { return false; }
      return this._writeLine(`${prefix}${json}}}`);
    });
    this._subs.set(sid, { sub });
    sub.onClose((reason: SubscriptionCloseReason) => {
      const had = this._subs.delete(sid);
      // Closed by the server (overflow / loop restart / sink error): say so.
      // A client unsubscribe or our own close() is not announced.
      if (had && reason !== 'closed' && !this._closed) {
        this._notify('subscription.closed', { subscription_id: sid, reason });
      }
    });
    return { subscription_id: sid, cursor: sub.cursor };
  }
}

// ── `autodev harness stdio` ─────────────────────────────────────────────────

export interface HarnessStdioOptions {
  provider?: string;
  model?: string;
  /** Commander `--no-office` → false. */
  office?: boolean;
}

export async function runHarnessStdio(workspacePath: string | undefined, opts: HarnessStdioOptions): Promise<void> {
  // FIRST: from here on stdout carries JSON-RPC only.
  const write = installStdioGuard();
  const cwd = workspacePath ? path.resolve(workspacePath) : process.cwd();
  let transport: StdioJsonRpcTransport | null = null;
  await runHarnessHost(cwd, opts, {
    name: 'harness stdio',
    verb: 'run',
    open: async (api) => {
      transport = new StdioJsonRpcTransport({
        api,
        input: process.stdin,
        output: process.stdout,
        write,
        heartbeatMs: heartbeatFromEnv(),
        log: (m) => log.gray(m),
        onEnd: (reason) => { void requestShutdown(reason, 0); },
      });
      transport.open();
    },
    close: async () => { await transport?.close(); },
    discovery: () => null,
    onHarness: (h) => { transport?.ready(h.bus.epoch, h.bus.cursor()); },
    bannerLines: () => [
      'Transport : stdio JSON-RPC 2.0 (stdout = protocol only; logs on stderr)',
      `Root lock : ${rootLockPath(cwd)} (no harness.json — nothing else can connect)`,
    ],
  });
}
