// ---------------------------------------------------------------------------
// `autodev-cli/harness` — the harness client SDK (docs/HARNESS-API-PLAN.md §7.2,
// user reference: docs/HARNESS-API.md).
//
// Standalone on purpose: no npm dependencies, no engine imports (only ./types),
// no side effects on import. Node ≥ 18 (global fetch). A unix-socket harness
// (`serve --socket`, no port) is reached through node:http with `socketPath`.
//
//   const c = await HarnessClient.fromWorkspace('/path/to/ws');
//   const r = await c.run('Add a /healthz endpoint', { onEvent: (e) => console.log(e.type) });
//
// The bearer token is never put into an error message.
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import type {
  AgentSnapshot, EventType, HarnessDiscovery, HarnessErrorCode, HarnessEvent, Prompt, SteerAccepted, Task,
  TaskPriority, TaskState, TaskUsage,
} from './types';

export * from './types';

/** Agent view returned by `/v1/agent` (the §4.3 snapshot plus server extras). */
export type AgentView = AgentSnapshot & {
  pause_requested?: boolean;
  stopping?: boolean;
  turn_id?: string | null;
  heartbeat_at?: string;
  heartbeat_age_ms?: number;
  cursor?: string;
};

export interface Page<T> { tasks: T[]; next_cursor: string | null }

/** `/v1/tasks/:id/result` (409 invalid_state until the task is terminal). */
export interface TaskResult {
  task: Task;
  final_message: string | null;
  usage: TaskUsage | null;
  error?: string | null;
  output_file?: string;
  files_changed?: string[];
}

export interface Health { ok: boolean; version: string; epoch: string | null; seq: number }

/** Client-side codes on top of the server's: `unavailable` (no connection), `not_running` (discovery), `bad_response`. */
export type HarnessClientErrorCode = HarnessErrorCode | 'unavailable' | 'not_running' | 'bad_response' | 'aborted';

export class HarnessClientError extends Error {
  /** HTTP status; 0 when no response was received. */
  readonly status: number;
  readonly code: HarnessClientErrorCode;
  constructor(status: number, code: HarnessClientErrorCode, message: string) {
    super(message);
    this.name = 'HarnessClientError';
    this.status = status;
    this.code = code;
  }
}

export interface HarnessClientOptions {
  /** `http://127.0.0.1:<port>`. One of baseUrl / socketPath is required. */
  baseUrl?: string;
  /** Unix socket (`.autodev/harness.sock`), used when there is no TCP port. */
  socketPath?: string;
  token: string;
  /** Workspace root: lets watch() re-read harness.json after a server restart. */
  root?: string;
  /** Timeout for non-streaming requests (default 30 s). */
  timeoutMs?: number;
}

export interface WatchOptions {
  /** Cursor `<epoch>:<seq>` (or a bare seq) of the last event you already have. */
  since?: string;
  /** Only this task's events (uses `/v1/tasks/:id/events`). */
  taskId?: string;
  /** Types or families (`tool`, `task`, `message` …). */
  types?: (EventType | string)[];
  include?: ('thinking' | 'raw')[];
  signal?: AbortSignal;
  /** Consecutive failed reconnects before watch() throws (default 10). */
  maxRetries?: number;
  /** No bytes (not even a heartbeat) for this long → reconnect (default 45 s). */
  idleTimeoutMs?: number;
}

export interface RunOptions {
  onEvent?: (e: HarnessEvent) => void;
  signal?: AbortSignal;
  id?: string;
  idempotencyKey?: string;
  priority?: TaskPriority;
  metadata?: Record<string, unknown>;
}

const TERMINAL: readonly string[] = ['succeeded', 'failed', 'cancelled'];
/** A single SSE line / frame larger than this is a broken stream (largest real event ≈ 64 KB). */
export const SSE_MAX_BUFFER = 4 * 1024 * 1024;

interface Resp {
  status: number;
  chunks: AsyncIterable<Uint8Array>;
  text(): Promise<string>;
}

/** Linux: field 22 (starttime) of /proc/<pid>/stat; null elsewhere. */
function pidStartOf(pid: number): string | null {
  if (process.platform !== 'linux') { return null; }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch { return null; }
}

/**
 * True when the process named by a discovery record is the live harness — the
 * same rule as core/rootLock isLiveHarness: the pid must be alive; pid 1 (a
 * harness running as PID 1 in a container) counts only with a MATCHING start
 * identity; on linux a record without `pidStart` is stale, and a recorded one
 * must match /proc/<pid>/stat (unreadable /proc → liveness only).
 */
export function discoveryAlive(d: Pick<HarnessDiscovery, 'pid' | 'pidStart'>): boolean {
  if (!Number.isInteger(d.pid) || d.pid <= 0) { return false; }
  try { process.kill(d.pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EPERM') { return false; } }
  if (d.pid === 1 && (!d.pidStart || pidStartOf(1) !== d.pidStart)) { return false; }
  if (process.platform !== 'linux') { return true; }
  if (!d.pidStart) { return false; }
  const now = pidStartOf(d.pid);
  return now === null || now === d.pidStart;
}

/** Read `<root>/.autodev/harness.json`; throws `not_running` when absent, invalid or stale. */
export function readDiscovery(root: string): HarnessDiscovery {
  const file = path.join(path.resolve(root), '.autodev', 'harness.json');
  let d: HarnessDiscovery;
  try { d = JSON.parse(fs.readFileSync(file, 'utf8')) as HarnessDiscovery; }
  catch { throw new HarnessClientError(0, 'not_running', `no harness is serving ${path.resolve(root)} (${file} missing or unreadable)`); }
  if (!d || typeof d.token !== 'string' || (d.port == null && !d.socket)) {
    throw new HarnessClientError(0, 'not_running', `${file} is invalid`);
  }
  if (!discoveryAlive(d)) { throw new HarnessClientError(0, 'not_running', `stale ${file}: pid ${d.pid} is not running`); }
  return d;
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal?.aborted) { resolve(); return; }
  const t = setTimeout(done, ms);
  function done(): void { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done, { once: true });
});

/** A controller aborted by `parent`, by `timeoutMs`, or by hand. */
function linked(parent?: AbortSignal, timeoutMs?: number): { ac: AbortController; dispose: () => void } {
  const ac = new AbortController();
  const onAbort = (): void => ac.abort();
  if (parent?.aborted) { ac.abort(); } else { parent?.addEventListener('abort', onAbort, { once: true }); }
  const t = timeoutMs ? setTimeout(() => ac.abort(), timeoutMs) : null;
  return { ac, dispose: () => { if (t) { clearTimeout(t); } parent?.removeEventListener('abort', onAbort); } };
}

function qs(params: Record<string, string | number | undefined | null>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) { if (v !== undefined && v !== null && v !== '') { u.set(k, String(v)); } }
  const s = u.toString();
  return s ? `?${s}` : '';
}

/** SSE frames (`id`/`event`/`data`) from a byte stream. Comments (`: hb …`) are dropped. Bounded. */
export async function* parseSse(chunks: AsyncIterable<Uint8Array>, onBytes?: () => void): AsyncGenerator<{ id?: string; event?: string; data: string }> {
  const dec = new TextDecoder();
  let buf = '';
  let id: string | undefined;
  let event: string | undefined;
  let data: string[] = [];
  let dataLen = 0;
  for await (const chunk of chunks) {
    onBytes?.();
    buf += dec.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.search(/\r\n|\r|\n/)) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + (buf[nl] === '\r' && buf[nl + 1] === '\n' ? 2 : 1));
      if (line === '') {
        if (data.length) { yield { id, event, data: data.join('\n') }; }
        id = undefined; event = undefined; data = []; dataLen = 0;
        continue;
      }
      if (line.startsWith(':')) { continue; }
      const c = line.indexOf(':');
      const field = c < 0 ? line : line.slice(0, c);
      const value = c < 0 ? '' : line.slice(c + 1).replace(/^ /, '');
      if (field === 'data') { data.push(value); dataLen += value.length; }
      else if (field === 'id') { id = value; }
      else if (field === 'event') { event = value; }
      if (dataLen > SSE_MAX_BUFFER) { throw new HarnessClientError(0, 'bad_response', 'SSE event exceeds the client buffer cap'); }
    }
    if (buf.length > SSE_MAX_BUFFER) { throw new HarnessClientError(0, 'bad_response', 'SSE line exceeds the client buffer cap'); }
  }
}

function parseCursor(c: string | undefined | null): { epoch: string | null; seq: number } | null {
  if (!c) { return null; }
  const i = c.lastIndexOf(':');
  const seq = Number(i < 0 ? c : c.slice(i + 1));
  return Number.isFinite(seq) ? { epoch: i < 0 ? null : c.slice(0, i), seq } : null;
}

export class HarnessClient {
  private _baseUrl: string | null;
  private _socket: string | null;
  private _token: string;
  private readonly _root: string | null;
  private readonly _timeoutMs: number;

  constructor(opts: HarnessClientOptions) {
    if (!opts || !opts.token) { throw new HarnessClientError(0, 'bad_request', 'token is required'); }
    if (!opts.baseUrl && !opts.socketPath) { throw new HarnessClientError(0, 'bad_request', 'baseUrl or socketPath is required'); }
    this._baseUrl = opts.baseUrl ? opts.baseUrl.replace(/\/+$/, '') : null;
    this._socket = opts.socketPath ?? null;
    this._token = opts.token;
    this._root = opts.root ? path.resolve(opts.root) : null;
    this._timeoutMs = opts.timeoutMs ?? 30_000;
  }

  /** Connect to the harness serving `root` (reads `.autodev/harness.json`, checks the pid is alive). */
  static async fromWorkspace(root: string, opts: { timeoutMs?: number } = {}): Promise<HarnessClient> {
    const d = readDiscovery(root);
    return new HarnessClient({
      ...(d.port != null ? { baseUrl: `http://127.0.0.1:${d.port}` } : { socketPath: d.socket as string }),
      token: d.token, root, timeoutMs: opts.timeoutMs,
    });
  }

  /** Where this client points (never includes the token). */
  get endpoint(): string { return this._baseUrl ?? `unix:${this._socket}`; }

  // ── transport ─────────────────────────────────────────────────────────────

  private async _open(method: string, p: string, body: unknown, headers: Record<string, string>, signal: AbortSignal): Promise<Resp> {
    const h: Record<string, string> = { Authorization: `Bearer ${this._token}`, ...headers };
    const payload = body === undefined ? undefined : JSON.stringify(body);
    if (payload !== undefined) { h['Content-Type'] = 'application/json'; }
    try {
      if (this._baseUrl) {
        const res = await fetch(this._baseUrl + p, { method, headers: h, body: payload, signal });
        const stream = res.body as unknown as AsyncIterable<Uint8Array> | null;
        return { status: res.status, chunks: stream ?? (async function* () { /* empty */ })(), text: () => res.text() };
      }
      return await new Promise<Resp>((resolve, reject) => {
        const req = http.request({ socketPath: this._socket as string, method, path: p, headers: { Host: 'localhost', ...h } }, (res) => {
          resolve({
            status: res.statusCode ?? 0,
            chunks: res,
            text: async () => { let s = ''; for await (const c of res) { s += c; } return s; },
          });
        });
        const onAbort = (): void => { req.destroy(Object.assign(new Error('aborted'), { name: 'AbortError' })); };
        if (signal.aborted) { onAbort(); } else { signal.addEventListener('abort', onAbort, { once: true }); }
        req.on('close', () => signal.removeEventListener('abort', onAbort));
        req.on('error', reject);
        req.end(payload);
      });
    } catch (e) {
      if (signal.aborted) { throw new HarnessClientError(0, 'aborted', 'request aborted'); }
      throw new HarnessClientError(0, 'unavailable', `harness unreachable at ${this.endpoint}: ${(e as Error).message}`);
    }
  }

  private static async _toError(r: Resp): Promise<HarnessClientError> {
    const raw = await r.text().catch(() => '');
    try {
      const e = (JSON.parse(raw) as { error?: { code?: string; message?: string } }).error;
      if (e && e.code) { return new HarnessClientError(r.status, e.code as HarnessClientErrorCode, e.message ?? e.code); }
    } catch { /* not JSON */ }
    return new HarnessClientError(r.status, 'bad_response', `HTTP ${r.status}`);
  }

  private async _json<T>(method: string, p: string, body?: unknown): Promise<T> {
    const { ac, dispose } = linked(undefined, this._timeoutMs);
    try {
      const r = await this._open(method, p, body, { Accept: 'application/json' }, ac.signal);
      if (r.status < 200 || r.status >= 300) { throw await HarnessClient._toError(r); }
      const raw = await r.text();
      try { return JSON.parse(raw) as T; } catch { throw new HarnessClientError(r.status, 'bad_response', 'response is not JSON'); }
    } catch (e) {
      if (e instanceof HarnessClientError && e.code === 'aborted') { throw new HarnessClientError(0, 'unavailable', `request timed out after ${this._timeoutMs} ms`); }
      throw e;
    } finally { dispose(); }
  }

  // ── control ───────────────────────────────────────────────────────────────

  /**
   * Unauthenticated liveness probe. A non-2xx answer throws its typed error;
   * a timeout, a connection failure or a non-JSON body (something else on the
   * port) throws `unavailable`.
   */
  async health(): Promise<Health> {
    try {
      const h = await this._json<Health>('GET', '/v1/health');
      if (!h || typeof h !== 'object') { throw new HarnessClientError(0, 'unavailable', 'health: unexpected response'); }
      return h;
    } catch (e) {
      if (e instanceof HarnessClientError && e.code === 'bad_response') {
        throw new HarnessClientError(e.status, 'unavailable', `no harness answered at ${this.endpoint} (${e.message})`);
      }
      throw e;
    }
  }

  async agent(): Promise<AgentView> { return (await this._json<{ agent: AgentView }>('GET', '/v1/agent')).agent; }

  async submit(text: string, o: { id?: string; idempotencyKey?: string; priority?: TaskPriority; metadata?: Record<string, unknown> } = {}): Promise<Task> {
    const body: Record<string, unknown> = { text };
    if (o.id !== undefined) { body.id = o.id; }
    if (o.idempotencyKey !== undefined) { body.idempotency_key = o.idempotencyKey; }
    if (o.priority !== undefined) { body.priority = o.priority; }
    if (o.metadata !== undefined) { body.metadata = o.metadata; }
    return (await this._json<{ task: Task }>('POST', '/v1/tasks', body)).task;
  }

  async get(id: string): Promise<Task> {
    return (await this._json<{ task: Task }>('GET', `/v1/tasks/${encodeURIComponent(id)}`)).task;
  }

  async list(q: { state?: TaskState[] | TaskState; limit?: number; cursor?: string } = {}): Promise<Page<Task>> {
    const state = Array.isArray(q.state) ? q.state.join(',') : q.state;
    return this._json<Page<Task>>('GET', `/v1/tasks${qs({ state, limit: q.limit, cursor: q.cursor })}`);
  }

  async cancel(id: string, reason?: string): Promise<Task> {
    return (await this._json<{ task: Task }>('POST', `/v1/tasks/${encodeURIComponent(id)}/cancel`, reason ? { reason } : {})).task;
  }

  async steer(id: string, text: string, o: { mode?: 'queue' | 'interrupt'; idempotencyKey?: string } = {}): Promise<SteerAccepted> {
    const body: Record<string, unknown> = { text };
    if (o.mode) { body.mode = o.mode; }
    if (o.idempotencyKey) { body.idempotency_key = o.idempotencyKey; }
    return (await this._json<{ steer: SteerAccepted }>('POST', `/v1/tasks/${encodeURIComponent(id)}/steer`, body)).steer;
  }

  /** Answer an ask_user prompt: an array of chosen options, or free text. */
  async answer(promptId: string, answers: string[] | string): Promise<Prompt> {
    const body = Array.isArray(answers) ? { answers } : { text: answers };
    return (await this._json<{ prompt: Prompt }>('POST', `/v1/prompts/${encodeURIComponent(promptId)}/answer`, body)).prompt;
  }

  /** 409 `invalid_state` until the task is terminal. */
  async result(id: string): Promise<TaskResult> {
    return this._json<TaskResult>('GET', `/v1/tasks/${encodeURIComponent(id)}/result`);
  }

  async prompts(q: { state?: 'pending' | 'answered' | 'expired' } = {}): Promise<Prompt[]> {
    return (await this._json<{ prompts: Prompt[] }>('GET', `/v1/prompts${qs({ state: q.state })}`)).prompts;
  }

  async pause(reason?: string): Promise<AgentView> {
    return (await this._json<{ agent: AgentView }>('POST', '/v1/agent/pause', reason ? { reason } : {})).agent;
  }

  async resume(): Promise<AgentView> { return (await this._json<{ agent: AgentView }>('POST', '/v1/agent/resume', {})).agent; }

  /** Drain the running turn (or cancel it with `cancel:true`), then the server process exits. */
  async stop(o: { cancel?: boolean; reason?: string } = {}): Promise<AgentView> {
    const body: Record<string, unknown> = {};
    if (o.cancel !== undefined) { body.cancel = o.cancel; }
    if (o.reason) { body.reason = o.reason; }
    return (await this._json<{ agent: AgentView }>('POST', '/v1/agent/stop', body)).agent;
  }

  // ── events ────────────────────────────────────────────────────────────────

  /** After a connection failure, a workspace client re-reads harness.json (the server may have restarted on a new port). */
  private _rediscover(): void {
    if (!this._root) { return; }
    try {
      const d = readDiscovery(this._root);
      this._baseUrl = d.port != null ? `http://127.0.0.1:${d.port}` : null;
      this._socket = d.port != null ? null : d.socket;
      this._token = d.token;
    } catch { /* not back yet */ }
  }

  /**
   * The event stream (SSE) as an async iterable. Reconnects with Last-Event-ID
   * and backoff; events are never repeated (de-dupe key = epoch + seq) and,
   * while the ring still holds them, never skipped. `stream.reset` (epoch
   * changed / cursor too old) and `stream.overflow` are yielded so you can
   * re-fetch snapshots; after a reset the stream reconnects from the oldest
   * event the server still retains (`<epoch>:<oldest_seq - 1>`), so the new
   * epoch's early events (e.g. a task finishing right after a restart) are
   * replayed rather than skipped. Heartbeats are swallowed. Ends when
   * `signal` aborts or the loop breaks.
   */
  async *watch(q: WatchOptions = {}): AsyncGenerator<HarnessEvent> {
    const maxRetries = q.maxRetries ?? 10;
    const idleMs = q.idleTimeoutMs ?? 45_000;
    let cursor: string | null = q.since ?? null;
    let last = parseCursor(cursor);
    let failures = 0;
    /** A reset was answered with a replay-from-oldest reconnect; a second reset in a row is accepted as-is. */
    let replayingAfterReset = false;
    const route = q.taskId ? `/v1/tasks/${encodeURIComponent(q.taskId)}/events` : '/v1/events';
    const query = qs({ types: q.types?.join(','), include: q.include?.join(',') });
    while (!q.signal?.aborted) {
      const { ac, dispose } = linked(q.signal);
      let idle: ReturnType<typeof setTimeout> | null = null;
      const touch = (): void => { if (idle) { clearTimeout(idle); } idle = setTimeout(() => ac.abort(), idleMs); };
      let connected = false;
      let resetReconnect = false;
      try {
        const headers: Record<string, string> = { Accept: 'text/event-stream' };
        if (cursor) { headers['Last-Event-ID'] = cursor; }
        touch();
        const r = await this._open('GET', route + query, undefined, headers, ac.signal);
        if (r.status !== 200) {
          const err = await HarnessClient._toError(r);
          // Retry only what can heal: no engine yet (503 internal), too many subscribers.
          if (r.status !== 503) { throw err; }
          if (++failures > maxRetries) { throw err; }
        } else {
          connected = true;
          failures = 0;
          for await (const f of parseSse(r.chunks, touch)) {
            let ev: HarnessEvent;
            try { ev = JSON.parse(f.data) as HarnessEvent; } catch { continue; }
            if (ev.type === 'stream.reset') {
              yield ev;
              const oldest = Number((ev.data as { oldest_seq?: unknown } | null)?.oldest_seq);
              if (!replayingAfterReset && Number.isInteger(oldest) && oldest >= 1 && oldest - 1 < ev.seq) {
                // The server continues live from its head; reconnect instead
                // from just before the oldest retained event of this epoch.
                replayingAfterReset = true;
                last = { epoch: ev.epoch, seq: oldest - 1 };
                cursor = `${ev.epoch}:${oldest - 1}`;
                resetReconnect = true;
                break;
              }
              last = { epoch: ev.epoch, seq: ev.seq };
              cursor = `${ev.epoch}:${ev.seq}`;
              continue;
            }
            replayingAfterReset = false;
            if (ev.type === 'stream.overflow') { yield ev; break; } // server closes; resume from our cursor
            if (last && (last.epoch === null || last.epoch === ev.epoch) && ev.seq <= last.seq) { continue; }
            last = { epoch: ev.epoch, seq: ev.seq };
            cursor = f.id || `${ev.epoch}:${ev.seq}`;
            yield ev;
          }
        }
      } catch (e) {
        if (q.signal?.aborted) { return; }
        const he = e instanceof HarnessClientError ? e : null;
        if (he && he.status >= 400) { throw he; }
        if (!connected && ++failures > maxRetries) {
          throw he ?? new HarnessClientError(0, 'unavailable', (e as Error).message);
        }
        if (!connected) { this._rediscover(); }
      } finally {
        if (idle) { clearTimeout(idle); }
        ac.abort();
        dispose();
      }
      if (q.signal?.aborted) { return; }
      const delay = resetReconnect ? 0 : connected ? 100 : Math.min(10_000, 250 * 2 ** Math.min(failures, 6)) * (0.75 + Math.random() * 0.5);
      await sleep(delay, q.signal);
    }
  }

  /**
   * Submit and follow the task until it is terminal (succeeded / failed /
   * cancelled), then return its result. `signal` stops following (the task
   * keeps running; cancel it yourself if you want it stopped).
   */
  async run(text: string, o: RunOptions = {}): Promise<TaskResult> {
    const h = await this.health();
    const since = h.epoch ? `${h.epoch}:${h.seq}` : undefined;
    const task = await this.submit(text, { id: o.id, idempotencyKey: o.idempotencyKey, priority: o.priority, metadata: o.metadata });
    if (TERMINAL.includes(task.state)) { return this.result(task.id); }
    const { ac, dispose } = linked(o.signal);
    try {
      for await (const ev of this.watch({ taskId: task.id, since, signal: ac.signal })) {
        o.onEvent?.(ev);
        const to = (ev.data as { to?: string }).to;
        const terminal = ev.type === 'task.state' && !!to && TERMINAL.includes(to);
        if (terminal || (ev.type === 'stream.reset' && TERMINAL.includes((await this.get(task.id)).state))) {
          return await this.result(task.id);
        }
      }
    } finally { ac.abort(); dispose(); }
    throw new HarnessClientError(0, 'aborted', `stopped following task ${task.id}`);
  }
}
