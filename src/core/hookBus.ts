// ---------------------------------------------------------------------------
// HookBus — the single in-process event sink of a workspace
// (docs/HARNESS-API-PLAN.md §4.4, §4.5, §6).
//
//   in-process writers ── record(raw) ──┐
//   (ACP, grok, opencode, copilot-sdk,  │   redact → stamp task/turn → normalize
//    liveNarration, ProviderEvents)     ├─► → EventRing (seq) → subscribers
//   out-of-process writers ── tail ─────┘   + ONE line to hooks-events.jsonl
//   (Claude/Copilot hook scripts,             (record() only; tailed lines are
//    opencode plugin, other processes)         already in the file)
//   loop / registry ── lifecycle() / publish() / setCurrentTurn() / setAgentState()
//
// * One bus per workspace root per process: `HookBus.forRoot(root, opts)`.
// * Seq: the ring is the ONE seq authority (`EventRing.append`). Epoch = short
//   random id per bus start; injectable (`epoch`, `startSeq`) for --journal.
// * hooks-events.jsonl stays in its existing format; record() only ADDS
//   `seq`, `_task_id`, `_turn_id` and the self-dedupe marker `_hb` (a random
//   per-PROCESS nonce — not the epoch, which --journal keeps across restarts).
//
//   Why `_task_id`/`_turn_id` and not `task_id`/`turn_id`: native Claude Code
//   `TaskCreated`/`TaskCompleted` payloads already carry `task_id` (Claude's own
//   todo id), and pixel-office reads payload `task_id` as `hook_task_id` on EVERY
//   event. Stamping the harness id under `task_id` would clobber Claude's id and
//   re-key office task sync, so the bus uses underscore keys (like `_hb`,
//   `_session_name`). See HOOK_LINE_KEYS.
//
// * Tail: byte-offset tail of hooks-events.jsonl with fs.watch + a 1 s poll,
//   starting at EOF; truncation / rotation reset the offset; a partial last
//   line is buffered until its newline; reads are chunk-bounded. Lines with THIS
//   process's `_hb` are skipped (already published by record()); lines from
//   other processes' buses (other nonce) and unmarked lines are ingested. A line
//   that has the `_task_id` key keeps it (stamped at write time, even null); a
//   line without it gets the bus's current turn + `task_id_inferred: true`.
// * Subscribers pull from the ring (no per-subscriber copies): registering a
//   subscriber and fixing its cursor is one synchronous step, so replay → live
//   has no gap and no duplicate by construction. Backpressure: a sink returning
//   `false` pauses; `resume()` drains. Live events that pile up while paused
//   beyond 2,000 events / 4 MB → `stream.overflow` and that subscriber closes.
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { redactDeep, redactSecrets } from './redactSecrets';
import { EventRing, RING_MAX_BYTES, RING_MAX_EVENTS, formatCursor, parseCursor, type EventDraft, type RingEntry } from '../harness/ring';
import { EnvelopeNormalizer, preTruncateStrings, type NormalizerOptions, type NormalizerTimers } from '../harness/normalize';
import { removeCurrentTurn, writeCurrentTurn } from '../harness/currentTurn';
import { maybePruneHookEvents, rebasePrunedOffset } from './hookEventsPrune';
import type { EventType, HarnessErrorCode, HarnessEvent, Liveness, LoopState, TurnOutcome } from '../harness/types';

// ── constants ──────────────────────────────────────────────────────────────

/** Random per-process marker written as `_hb` on every line this process's buses write. */
export const PROCESS_HB_NONCE: string = randomBytes(6).toString('hex');

/** Keys the bus adds to a hooks-events.jsonl line (additive; existing fields untouched). */
export const HOOK_LINE_KEYS = {
  /** Bus watermark: the highest seq published when the line was written. */
  seq: 'seq',
  /** Harness task id at write time (null between turns). Present ⇒ authoritative. */
  task: '_task_id',
  /** Harness turn id at write time (null between turns). */
  turn: '_turn_id',
  /** Self-dedupe marker: the writing process's nonce. */
  marker: '_hb',
  /** Who wrote the line: `loop` (the CLI, via hookSink) or `hook` (a generated hook script). */
  src: '_src',
} as const;

export const HOOKS_EVENTS_FILE = 'hooks-events.jsonl';
export const SUBSCRIBER_MAX = 32;
export const SUBSCRIBER_QUEUE_MAX_EVENTS = 2_000;
export const SUBSCRIBER_QUEUE_MAX_BYTES = 4 * 1024 * 1024;
export const TAIL_POLL_MS = 1_000;
export const TAIL_CHUNK_BYTES = 256 * 1024;
export const TAIL_MAX_LINE_BYTES = 8 * 1024 * 1024;
export const AGENT_IDLE_REEMIT_MS = 60_000;
/** lifecycle() and the hook-line path can both report reauth/rate-limit: collapse within this window. */
export const ERROR_DEDUPE_MS = 10_000;
/**
 * Ring caps while nothing serves the stream (B5): every loop process has a bus,
 * but only a harness transport (HTTP/SSE/stdio) replays it. Until one attaches
 * (`enableFullRetention()`, also implied by the first `subscribe()`), the ring
 * keeps 1,000 events / 2 MB; afterwards the §6 caps (10,000 / 16 MB).
 */
export const RING_LEAN_MAX_EVENTS = 1_000;
export const RING_LEAN_MAX_BYTES = 2 * 1024 * 1024;
const TURN_HINTS_MAX = 32;
const ERROR_DEDUPE_MAX = 64;

/** Short random epoch id (8 hex chars). */
export function newEpoch(): string {
  return randomBytes(4).toString('hex');
}

// ── types ──────────────────────────────────────────────────────────────────

export class HarnessBusError extends Error {
  readonly code: HarnessErrorCode;
  constructor(code: HarnessErrorCode, message: string) {
    super(message);
    this.name = 'HarnessBusError';
    this.code = code;
  }
}

export interface BusTimers extends NormalizerTimers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(h: unknown): void;
}

const defaultTimers: BusTimers = {
  setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => { const t = setInterval(fn, ms); t.unref?.(); return t; },
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
};

export interface HookBusOptions {
  /** Default `provider` for envelopes when a raw line names none. */
  provider?: string | null;
  /** Inject the epoch (e.g. from a --journal tail). Default: newEpoch(). */
  epoch?: string;
  /** Last seq already used in `epoch`; the next event gets startSeq + 1. */
  startSeq?: number;
  /** Self-dedupe nonce. Default PROCESS_HB_NONCE (tests may simulate another process). */
  nonce?: string;
  /** Tail hooks-events.jsonl for out-of-process writers. Default true. */
  tail?: boolean;
  /** record() appends a line to hooks-events.jsonl. Default true. */
  persist?: boolean;
  /** Write `.autodev/current-turn.json` on turn boundaries. Default true. */
  persistCurrentTurn?: boolean;
  pollMs?: number;
  tailChunkBytes?: number;
  maxLineBytes?: number;
  /** Full-retention ring caps (default 10,000 events / 16 MB). */
  ringMaxEvents?: number;
  ringMaxBytes?: number;
  /** Start with the full caps instead of the lean ones (default false; see enableFullRetention). */
  fullRetention?: boolean;
  maxSubscribers?: number;
  subscriberMaxEvents?: number;
  subscriberMaxBytes?: number;
  /** Re-emit agent.state after this long without any event while idle. Default 60 s. */
  agentIdleMs?: number;
  clock?: () => number;
  timers?: BusTimers;
  /** Normalizer tuning (coalescing window, caps). `emit`/`clock`/`timers` come from the bus. */
  normalizer?: Omit<NormalizerOptions, 'emit' | 'clock' | 'timers'>;
  /** Redaction applied to every raw line / payload. Default redactDeep. */
  redact?: <T>(v: T) => T;
}

export interface TurnContext {
  /** null for a turn on a task that has no id yet (an id-less watched `[~]` line). */
  task_id: string | null;
  turn_id: string;
  attempt?: number;
}

export interface AgentStateData {
  loop_state: LoopState;
  liveness: Liveness;
  model: string | null;
  [k: string]: unknown;
}

export interface SubscribeOptions {
  /** `"<epoch>:<seq>"`, bare seq, or number: the last event the client HAS. Omit → live only. */
  since?: string | number | null;
  /** Only events of this task. */
  task_id?: string | null;
  /** Type filter; a prefix matches a family (`'tool'` → tool.started + tool.ended). */
  types?: ReadonlyArray<EventType | string> | null;
  /** Opt-in families: `thinking` (Q4) and `provider.raw`. Listing them in `types` also opts in. */
  include?: { thinking?: boolean; raw?: boolean };
}

/**
 * Receives each event with its pre-serialized JSON. Return `false` to signal
 * backpressure (like `stream.write()`); call `Subscription.resume()` on drain.
 */
export type EventSink = (ev: HarnessEvent, json: string) => boolean | void;

export type SubscriptionCloseReason = 'closed' | 'overflow' | 'bus_closed' | 'sink_error';

export interface LifecycleListener {
  (frame: string, payload: Record<string, unknown>): void;
}

/**
 * Sees every hooks-events.jsonl line the bus handles, in file order per source:
 * `record` lines (in-process writers; already redacted + stamped, `json` is the
 * exact line written) and `tail` lines (out-of-process writers; the parsed line
 * as written, NOT redacted — a listener that ships it must redact). The office
 * forwarder (taskLoop, `hookForwarder: 'bus'`) is the consumer. Lifecycle frames
 * never reach it.
 */
export type RawLineListener = (line: Record<string, unknown>, json: string, origin: 'record' | 'tail') => void;

/** Synchronous tap on every published envelope (the engine feeds the registry from it). */
export type EventTap = (ev: HarnessEvent) => void;

/** Published by the bus: lets the caller collect what one call produced. */
export type Published = HarnessEvent[];

// ── subscription ───────────────────────────────────────────────────────────

export class Subscription {
  private static _ids = 0;
  readonly id = ++Subscription._ids;
  /** @internal last seq examined (delivered or filtered out). */
  _cursor = 0;
  /** @internal ring.lastSeq when subscribed: seqs above are "live". */
  _liveFrom = 0;
  /** @internal undelivered live matching events / bytes. */
  _liveCount = 0;
  _liveBytes = 0;
  /** @internal synthetic events (stream.reset) delivered before the ring. */
  _synthetic: Array<{ ev: HarnessEvent; json: string }> = [];
  _draining = false;
  private _paused = false;
  private _closed = false;
  private _closeReason: SubscriptionCloseReason | null = null;
  private readonly _closeCbs: Array<(reason: SubscriptionCloseReason) => void> = [];
  private readonly _types: string[] | null;
  private readonly _thinking: boolean;
  private readonly _raw: boolean;
  readonly taskId: string | null;

  /** @internal use HookBus.subscribe */
  constructor(private readonly _bus: HookBus, opts: SubscribeOptions, readonly sink: EventSink) {
    this.taskId = opts.task_id ?? null;
    this._types = opts.types && opts.types.length ? opts.types.map(String) : null;
    this._thinking = !!opts.include?.thinking || !!this._types?.includes('thinking');
    this._raw = !!opts.include?.raw || !!this._types?.some((t) => t === 'provider.raw' || t === 'provider');
  }

  get paused(): boolean { return this._paused; }
  get closed(): boolean { return this._closed; }
  get closeReason(): SubscriptionCloseReason | null { return this._closeReason; }
  /** Resume cursor `"<epoch>:<seq>"` (what a client would send as Last-Event-ID). */
  get cursor(): string { return formatCursor(this._bus.epoch, this._cursor); }
  /** Live events waiting for this subscriber (the per-subscriber "queue"). */
  get backlog(): { events: number; bytes: number } { return { events: this._liveCount, bytes: this._liveBytes }; }

  /** Writer cannot take more (e.g. `res.write()` returned false). */
  pause(): void { this._paused = true; }

  /** Writer drained: deliver everything pending (synchronously). */
  resume(): void {
    if (this._closed) { return; }
    this._paused = false;
    this._bus._drain(this);
  }

  close(): void { this._close('closed'); }

  onClose(cb: (reason: SubscriptionCloseReason) => void): void {
    if (this._closed) { try { cb(this._closeReason ?? 'closed'); } catch { /* ignore */ } return; }
    this._closeCbs.push(cb);
  }

  /** @internal */
  _setPaused(p: boolean): void { this._paused = p; }

  /** @internal */
  _close(reason: SubscriptionCloseReason): void {
    if (this._closed) { return; }
    this._closed = true;
    this._closeReason = reason;
    this._synthetic = [];
    this._bus._forget(this);
    for (const cb of this._closeCbs.splice(0)) { try { cb(reason); } catch { /* ignore */ } }
  }

  /** Does `ev` pass this subscriber's filters? */
  matches(ev: HarnessEvent): boolean {
    if (ev.type === 'thinking' && !this._thinking) { return false; }
    if (ev.type === 'provider.raw' && !this._raw) { return false; }
    if (this.taskId !== null && ev.task_id !== this.taskId) { return false; }
    if (this._types) {
      const t = ev.type;
      if (!this._types.some((f) => t === f || t.startsWith(f + '.'))) { return false; }
    }
    return true;
  }
}

// ── the bus ────────────────────────────────────────────────────────────────

interface OpenTurn { task_id: string | null; turn_id: string; startedAt: number }

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null;
}

/** The smallest safe line for a payload that cannot be redacted / serialized. */
function minimalLine(raw: Record<string, unknown>, stamped: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of ['hook_event_name', 'hook', 'event', 'event_type', 'provider', 'session_id', 'timestamp']) {
    const v = raw[k];
    if (typeof v === 'string' || typeof v === 'number') { out[k] = v; }
  }
  for (const k of Object.values(HOOK_LINE_KEYS)) {
    if (k in stamped) { out[k] = stamped[k]; }
  }
  return out;
}

export class HookBus {
  private static readonly _byRoot = new Map<string, HookBus>();

  /** The bus of `root` in this process, created on first use (later `opts` are ignored). */
  static forRoot(root: string, opts: HookBusOptions = {}): HookBus {
    const key = path.resolve(root);
    let bus = HookBus._byRoot.get(key);
    if (!bus) {
      bus = new HookBus(key, opts);
      HookBus._byRoot.set(key, bus);
    }
    return bus;
  }

  /** The existing bus of `root`, if any (never creates one). */
  static get(root: string): HookBus | undefined {
    return HookBus._byRoot.get(path.resolve(root));
  }

  /** Close every bus in this process (tests / shutdown). */
  static closeAll(): void {
    for (const b of [...HookBus._byRoot.values()]) { b.close(); }
  }

  readonly root: string;
  readonly epoch: string;
  readonly nonce: string;
  readonly file: string;
  readonly provider: string | null;

  private readonly _o: HookBusOptions;
  private readonly _clock: () => number;
  private readonly _timers: BusTimers;
  private readonly _redact: <T>(v: T) => T;
  private readonly _ring: EventRing;
  private readonly _norm: EnvelopeNormalizer;
  private readonly _subs = new Set<Subscription>();
  private readonly _lifecycle = new Set<LifecycleListener>();
  private readonly _rawLine = new Set<RawLineListener>();
  private readonly _taps = new Set<EventTap>();
  private readonly _turnHints = new Map<string, TurnOutcome>();
  private readonly _recentErrors = new Map<string, number>();
  private _turn: OpenTurn | null = null;
  private _agentState: AgentStateData | null = null;
  private _lastPublishAt: number;
  private _collect: HarnessEvent[] | null = null;
  private _drainScheduled = false;
  private _closed = false;
  private _idleTimer: unknown = null;
  private _wroteTurnFile = false;
  private _fullRetention = false;

  // tail state
  private _tailOffset = 0;
  private _tailIno: number | null = null;
  private _partial: Buffer | null = null;
  private _skipToNewline = false;
  private _reading = false;
  private _readScheduled = false;
  private _watcher: fs.FSWatcher | null = null;
  private _pollTimer: unknown = null;

  /** Prefer HookBus.forRoot(); the constructor does not register the bus. */
  constructor(root: string, opts: HookBusOptions = {}) {
    this.root = path.resolve(root);
    this._o = opts;
    this.epoch = opts.epoch ?? newEpoch();
    this.nonce = opts.nonce ?? PROCESS_HB_NONCE;
    this.provider = opts.provider ?? null;
    this.file = path.join(this.root, '.autodev', HOOKS_EVENTS_FILE);
    this._clock = opts.clock ?? Date.now;
    this._timers = opts.timers ?? defaultTimers;
    this._redact = opts.redact ?? redactDeep;
    this._lastPublishAt = this._clock();
    const full = this._fullCaps();
    this._fullRetention = opts.fullRetention === true;
    this._ring = new EventRing({
      epoch: this.epoch,
      startSeq: opts.startSeq,
      maxEvents: this._fullRetention ? full.events : Math.min(full.events, RING_LEAN_MAX_EVENTS),
      maxBytes: this._fullRetention ? full.bytes : Math.min(full.bytes, RING_LEAN_MAX_BYTES),
      clock: this._clock,
    });
    // A new bus = a new loop owns this root: whatever current-turn.json says is
    // from a previous process (possibly SIGKILLed mid-turn) → reset it to nulls.
    if (opts.persistCurrentTurn !== false) { writeCurrentTurn(this.root, null); this._wroteTurnFile = true; }
    this._norm = new EnvelopeNormalizer({
      ...(opts.normalizer ?? {}),
      emit: (d) => this._publishDraft(d),
      clock: this._clock,
      timers: this._timers,
    });
    if (opts.tail !== false) { this._startTail(); }
    const idleMs = opts.agentIdleMs ?? AGENT_IDLE_REEMIT_MS;
    if (idleMs > 0) {
      this._idleTimer = this._timers.setInterval(() => this.tickIdle(), Math.max(250, Math.floor(idleMs / 4)));
    }
  }

  // ── retention ────────────────────────────────────────────────────────────

  private _fullCaps(): { events: number; bytes: number } {
    return { events: this._o.ringMaxEvents ?? RING_MAX_EVENTS, bytes: this._o.ringMaxBytes ?? RING_MAX_BYTES };
  }

  /** True once the ring runs with the full §6 caps. */
  get fullRetention(): boolean { return this._fullRetention; }

  /**
   * Raise the replay ring from the lean caps (1,000 events / 2 MB) to the full
   * §6 caps (`ringMaxEvents`/`ringMaxBytes`, default 10,000 / 16 MB). A harness
   * transport (HTTP/SSE/stdio server) calls this when it starts serving, so
   * replay covers what happened before its first client; the first
   * `subscribe()` also implies it. Idempotent; never shrinks. Retained events
   * and seqs are kept.
   */
  enableFullRetention(): void {
    if (this._fullRetention || this._closed) { return; }
    this._fullRetention = true;
    const full = this._fullCaps();
    this._ring.resize(Math.max(full.events, this._ring.maxEvents), Math.max(full.bytes, this._ring.maxBytes));
  }

  // ── read-only state ──────────────────────────────────────────────────────

  get lastSeq(): number { return this._ring.lastSeq; }
  get oldestSeq(): number { return this._ring.oldestSeq; }
  get ring(): EventRing { return this._ring; }
  get subscriberCount(): number { return this._subs.size; }
  get closed(): boolean { return this._closed; }
  get currentTurn(): { task_id: string | null; turn_id: string } | null {
    return this._turn ? { task_id: this._turn.task_id, turn_id: this._turn.turn_id } : null;
  }
  get agentState(): AgentStateData | null { return this._agentState; }

  /** `"<epoch>:<seq>"` — for heartbeats (`: hb <cursor>`) and snapshots. */
  cursor(): string { return formatCursor(this.epoch, this._ring.lastSeq); }

  heartbeat(): { epoch: string; seq: number; cursor: string; ts: string } {
    return { epoch: this.epoch, seq: this._ring.lastSeq, cursor: this.cursor(), ts: new Date(this._clock()).toISOString() };
  }

  // ── ingest ───────────────────────────────────────────────────────────────

  /**
   * Record one hook event from an IN-PROCESS writer: redact, stamp the current
   * task/turn, normalize + publish, and append ONE line to hooks-events.jsonl.
   * Returns the envelopes published synchronously (coalesced text comes later).
   * Never throws.
   */
  record(raw: Record<string, unknown>, opts: { provider?: string } = {}): Published {
    if (this._closed || !isObj(raw)) { return []; }
    const out: HarnessEvent[] = [];
    const prev = this._collect;
    this._collect = out;
    const preStamped = Object.prototype.hasOwnProperty.call(raw, HOOK_LINE_KEYS.task);
    const task: string | null = preStamped ? strOrNull(raw[HOOK_LINE_KEYS.task]) : this._turn?.task_id ?? null;
    const turn: string | null = preStamped ? strOrNull(raw[HOOK_LINE_KEYS.turn]) : this._turn?.turn_id ?? null;
    // Redaction, normalize and the file append are independent (A17/B11): a
    // throwing redactor / normalizer must never cost the line in
    // hooks-events.jsonl (the app tailer + office forwarder read it).
    const red = this._redactLine(raw);
    try {
      this._norm.ingest(red, { task_id: task, turn_id: turn, provider: opts.provider ?? this.provider });
    } catch { /* a normalizer bug never drops the file line */ }
    finally {
      this._collect = prev;
    }
    const persist = this._o.persist !== false;
    if (persist || this._rawLine.size) {
      const line: Record<string, unknown> = { ...red };
      if (line['timestamp'] === undefined) { line['timestamp'] = new Date(this._clock()).toISOString(); }
      if (!Object.prototype.hasOwnProperty.call(line, HOOK_LINE_KEYS.task)) {
        line[HOOK_LINE_KEYS.task] = task;
        line[HOOK_LINE_KEYS.turn] = turn;
      }
      line[HOOK_LINE_KEYS.seq] = this._ring.lastSeq;
      line[HOOK_LINE_KEYS.marker] = this.nonce;
      let json: string;
      try { json = JSON.stringify(line); } catch { json = JSON.stringify(minimalLine(raw, line)); }
      if (persist) {
        try {
          fs.mkdirSync(path.dirname(this.file), { recursive: true });
          fs.appendFileSync(this.file, json + '\n', 'utf8');
          maybePruneHookEvents(this.file);
        } catch { /* telemetry write must never break a task */ }
      }
      this._emitRawLine(line, json, 'record');
    }
    return out;
  }

  /**
   * Redact a raw line, best effort: the configured redactor; if it throws, a
   * string-level pass over the JSON; if even that fails, a minimal line (hook
   * name + timestamp) — never the unredacted payload.
   */
  private _redactLine(raw: Record<string, unknown>): Record<string, unknown> {
    try {
      const r = this._redact(raw);
      if (isObj(r)) { return r; }
    } catch { /* fall through */ }
    try {
      const r = JSON.parse(redactSecrets(JSON.stringify(raw))) as unknown;
      if (isObj(r)) { return { ...r, _redaction: 'fallback' }; }
    } catch { /* fall through */ }
    return { ...minimalLine(raw, {}), _redaction: 'failed' };
  }

  /**
   * A loop lifecycle frame (the `_notifyWebhook` choke point: task_start/
   * progress/checkin/done/fail, rate_limit, reauth_required, agent_*, …).
   * Never written to hooks-events.jsonl. Lifecycle listeners (the registry)
   * see every frame; the bus itself only maps frames that have a direct
   * envelope: reauth_required / rate_limit → `error`, output frames with a
   * file path → `artifact`. `task.state` is the registry's job (publish()).
   */
  lifecycle(frame: string, payload: Record<string, unknown> = {}): Published {
    if (this._closed) { return []; }
    const p = isObj(payload) ? this._redact(payload) : {};
    for (const l of [...this._lifecycle]) { try { l(frame, p); } catch { /* listener bug ≠ bus bug */ } }
    const out: HarnessEvent[] = [];
    const prev = this._collect;
    this._collect = out;
    try {
      const taskObj = isObj(p['task']) ? p['task'] : null;
      const task_id = strOrNull(taskObj?.['id']) ?? strOrNull(p['taskId']) ?? this._turn?.task_id ?? null;
      const cur = this._turn;
      const base = {
        task_id,
        turn_id: cur && task_id !== null && task_id === cur.task_id ? cur.turn_id : null,
        provider: strOrNull(p['provider']) ?? this.provider,
      };
      const message = typeof p['message'] === 'string' ? p['message'] : '';
      if (frame === 'reauth_required' || frame === 'rate_limit') {
        this._norm.flush({ final: false });
        const data: Record<string, unknown> = { code: frame, message, retryable: frame === 'rate_limit' };
        if (typeof p['resumeAt'] === 'string') { data['retry_at'] = p['resumeAt']; }
        this._publishDraft({ ...base, type: 'error', data });
      } else if (frame === 'task_output' || frame === 'claude_output') {
        const file = strOrNull(p['path']) ?? strOrNull(p['outputFile']) ?? strOrNull(p['file']);
        if (file) {
          this._norm.flush({ final: false });
          this._publishDraft({ ...base, type: 'artifact', data: { path: file, kind: strOrNull(p['kind']) ?? 'output' } });
        }
      }
    } finally {
      this._collect = prev;
    }
    return out;
  }

  /** Every hook line the bus records or tails (see RawLineListener). Returns an unsubscribe fn. */
  onRawLine(l: RawLineListener): () => void {
    this._rawLine.add(l);
    return () => { this._rawLine.delete(l); };
  }

  /**
   * Synchronous tap on every envelope as it is published (before subscribers are
   * scheduled). Not a subscriber: no cap, no backpressure, no filtering. A tap
   * may publish (re-entrant appends keep seq order). Returns an unsubscribe fn.
   */
  onEvent(l: EventTap): () => void {
    this._taps.add(l);
    return () => { this._taps.delete(l); };
  }

  private _emitRawLine(line: Record<string, unknown>, json: string, origin: 'record' | 'tail'): void {
    for (const l of [...this._rawLine]) { try { l(line, json, origin); } catch { /* listener bug ≠ bus bug */ } }
  }

  /** Listen to every lifecycle frame (the TaskRegistry hooks in here). Returns an unsubscribe fn. */
  onLifecycle(l: LifecycleListener): () => void {
    this._lifecycle.add(l);
    return () => { this._lifecycle.delete(l); };
  }

  /**
   * Publish a typed event directly (registry: task.state / task.delivered /
   * usage; loop: steer.*, prompt.*, artifact, …). Buffered text is flushed
   * first so ordering is preserved. `data` is redacted.
   */
  publish(
    type: EventType,
    task_id: string | null,
    data: Record<string, unknown>,
    opts: { turn_id?: string | null; provider?: string | null } = {},
  ): HarnessEvent {
    if (this._closed) { throw new HarnessBusError('internal', 'hook bus is closed'); }
    if (type !== 'message' && type !== 'thinking') { this._norm.flush({ final: false }); }
    const cur = this._turn;
    const turn_id = opts.turn_id !== undefined
      ? opts.turn_id
      : (cur && task_id !== null && task_id === cur.task_id ? cur.turn_id : null);
    return this._append({
      type,
      task_id,
      turn_id,
      provider: opts.provider !== undefined ? opts.provider : this.provider,
      data: this._redact(isObj(data) ? data : {}),
    });
  }

  /**
   * Turn boundary. A context opens a turn (publishes `turn.started`, writes
   * current-turn.json); `null` closes the open one (flushes its text as final,
   * publishes `turn.ended{outcome, duration_ms}`). Opening a new turn while one
   * is open closes the old one first. Provider Stop/SessionEnd hooks inside a
   * bus-managed turn never publish their own turn.ended — their outcome is kept
   * as a hint used when `end.outcome` is not given.
   */
  setCurrentTurn(ctx: TurnContext | null, end: { outcome?: TurnOutcome } = {}): HarnessEvent | null {
    if (this._closed) { return null; }
    let ev: HarnessEvent | null = null;
    if (ctx) {
      if (this._turn && this._turn.task_id === ctx.task_id && this._turn.turn_id === ctx.turn_id) { return null; }
      if (this._turn) { this._endTurn(end.outcome); }
      this._norm.flush({ final: false });
      this._turn = { task_id: ctx.task_id, turn_id: ctx.turn_id, startedAt: this._clock() };
      const data: Record<string, unknown> = {};
      if (typeof ctx.attempt === 'number') { data['attempt'] = ctx.attempt; }
      ev = this._append({ type: 'turn.started', task_id: ctx.task_id, turn_id: ctx.turn_id, provider: this.provider, data });
    } else if (this._turn) {
      ev = this._endTurn(end.outcome);
    }
    if (this._o.persistCurrentTurn !== false) { writeCurrentTurn(this.root, this.currentTurn); this._wroteTurnFile = true; }
    return ev;
  }

  private _endTurn(outcome?: TurnOutcome): HarnessEvent {
    const t = this._turn!;
    this._norm.flush({ final: true, task_id: t.task_id, turn_id: t.turn_id });
    const o = outcome ?? this._turnHints.get(t.turn_id) ?? 'end_turn';
    this._turnHints.delete(t.turn_id);
    this._turn = null;
    return this._append({
      type: 'turn.ended',
      task_id: t.task_id,
      turn_id: t.turn_id,
      provider: this.provider,
      data: { outcome: o, duration_ms: Math.max(0, this._clock() - t.startedAt), source: 'loop' },
    });
  }

  /** Loop state change → `agent.state` (only when something changed unless `force`). */
  setAgentState(s: AgentStateData, force = false): HarnessEvent | null {
    if (this._closed) { return null; }
    const prev = this._agentState;
    this._agentState = { ...s };
    if (!force && prev && prev.loop_state === s.loop_state && prev.liveness === s.liveness && prev.model === s.model) {
      return null;
    }
    return this.publish('agent.state', null, { ...s });
  }

  /**
   * Idle heartbeat: while the loop is idle and nothing was published for
   * `agentIdleMs`, re-emit `agent.state` so clients can tell quiet from dead.
   * Called by the bus's own interval; tests may call it directly.
   */
  tickIdle(): HarnessEvent | null {
    if (this._closed || !this._agentState || this._agentState.loop_state !== 'idle') { return null; }
    const idleMs = this._o.agentIdleMs ?? AGENT_IDLE_REEMIT_MS;
    if (this._clock() - this._lastPublishAt < idleMs) { return null; }
    return this.publish('agent.state', null, { ...this._agentState, reemit: true });
  }

  /** Flush buffered message/thinking text now (non-final). */
  flush(): void { if (!this._closed) { this._norm.flush({ final: false }); } }

  // ── publish internals ────────────────────────────────────────────────────

  private _publishDraft(d: EventDraft): void {
    if (this._closed) { return; }
    // A provider-reported turn end inside a loop-managed turn is a hint only:
    // the loop owns turn.ended (it knows cancel / watchdog / crash outcomes).
    if (d.type === 'turn.ended' && d.turn_id) {
      const outcome = d.data['outcome'] as TurnOutcome | undefined;
      if (outcome && (outcome !== 'end_turn' || !this._turnHints.has(d.turn_id))) {
        this._turnHints.set(d.turn_id, outcome);
        while (this._turnHints.size > TURN_HINTS_MAX) { this._turnHints.delete(this._turnHints.keys().next().value as string); }
      }
      return;
    }
    if (d.type === 'error') {
      const code = String(d.data['code'] ?? '');
      if (code === 'reauth_required' || code === 'rate_limit') {
        const k = `${code}|${d.task_id}`;
        const now = this._clock();
        const last = this._recentErrors.get(k);
        if (last !== undefined && now - last < ERROR_DEDUPE_MS) { return; }
        this._recentErrors.delete(k);
        this._recentErrors.set(k, now);
        while (this._recentErrors.size > ERROR_DEDUPE_MAX) { this._recentErrors.delete(this._recentErrors.keys().next().value as string); }
      }
    }
    this._append(d);
  }

  private _append(d: EventDraft): HarnessEvent {
    const entry = this._ring.append(d);
    this._lastPublishAt = this._clock();
    if (this._collect) { this._collect.push(entry.ev); }
    if (this._taps.size) {
      for (const t of [...this._taps]) { try { t(entry.ev); } catch { /* tap bug ≠ bus bug */ } }
    }
    this._onPublish(entry);
    return entry.ev;
  }

  private _onPublish(entry: RingEntry): void {
    const maxEvents = this._o.subscriberMaxEvents ?? SUBSCRIBER_QUEUE_MAX_EVENTS;
    const maxBytes = this._o.subscriberMaxBytes ?? SUBSCRIBER_QUEUE_MAX_BYTES;
    for (const sub of [...this._subs]) {
      if (!sub.matches(entry.ev)) { continue; }
      sub._liveCount++;
      sub._liveBytes += entry.bytes;
      if (sub.paused && (sub._liveCount > maxEvents || sub._liveBytes > maxBytes)) {
        this._overflow(sub);
      }
    }
    this._scheduleDrain();
  }

  private _scheduleDrain(): void {
    if (this._drainScheduled || this._subs.size === 0) { return; }
    this._drainScheduled = true;
    setImmediate(() => {
      this._drainScheduled = false;
      for (const sub of [...this._subs]) { this._drain(sub); }
    });
  }

  /** @internal deliver everything the subscriber can take right now. */
  _drain(sub: Subscription): void {
    if (sub.closed || sub._draining) { return; }
    sub._draining = true;
    try {
      while (!sub.paused && !sub.closed && sub._synthetic.length) {
        const s = sub._synthetic.shift()!;
        this._deliver(sub, s.ev, s.json);
      }
      while (!sub.paused && !sub.closed && sub._cursor < this._ring.lastSeq) {
        const next = sub._cursor + 1;
        if (next < this._ring.oldestSeq) { this._overflow(sub); return; }
        const e = this._ring.at(next)!;
        sub._cursor = next;
        if (!sub.matches(e.ev)) { continue; }
        if (next > sub._liveFrom) { sub._liveCount--; sub._liveBytes -= e.bytes; }
        this._deliver(sub, e.ev, e.json);
      }
      if (!sub.closed && sub._cursor >= this._ring.lastSeq) { sub._liveCount = 0; sub._liveBytes = 0; }
    } finally {
      sub._draining = false;
    }
  }

  private _deliver(sub: Subscription, ev: HarnessEvent, json: string): void {
    let r: boolean | void;
    try { r = sub.sink(ev, json); } catch { sub._close('sink_error'); return; }
    if (r === false) { sub._setPaused(true); }
  }

  private _synthetic(type: 'stream.reset' | 'stream.overflow', seq: number, task_id: string | null, data: Record<string, unknown>): { ev: HarnessEvent; json: string } {
    const ev: HarnessEvent = {
      v: 1, epoch: this.epoch, seq, ts: new Date(this._clock()).toISOString(),
      type, task_id, turn_id: null, provider: null, data,
    };
    return { ev, json: JSON.stringify(ev) };
  }

  private _overflow(sub: Subscription): void {
    if (sub.closed) { return; }
    // Bypasses backpressure on purpose: one last frame, then the stream closes.
    // The client resumes from `seq` (its last id); the ring still has the rest.
    const s = this._synthetic('stream.overflow', sub._cursor, sub.taskId, { dropped_from_seq: sub._cursor + 1 });
    try { sub.sink(s.ev, s.json); } catch { /* closing anyway */ }
    sub._close('overflow');
  }

  /** @internal */
  _forget(sub: Subscription): void { this._subs.delete(sub); }

  // ── subscribe ────────────────────────────────────────────────────────────

  /**
   * Subscribe to the stream. Replays from the ring after `since`, then goes
   * live, with no gap and no duplicate (the cursor is fixed in the same
   * synchronous step that registers the subscriber; delivery pulls from the
   * ring by seq). A cursor from another epoch or older than the ring delivers
   * `stream.reset{reason, oldest_seq}` first and continues live from now.
   * Delivery is asynchronous (setImmediate batches) and in seq order.
   * Throws HarnessBusError('too_many_subscribers') past the cap (32).
   */
  subscribe(opts: SubscribeOptions, sink: EventSink): Subscription {
    if (this._closed) { throw new HarnessBusError('internal', 'hook bus is closed'); }
    if (this._subs.size >= (this._o.maxSubscribers ?? SUBSCRIBER_MAX)) {
      throw new HarnessBusError('too_many_subscribers', 'too many event subscribers');
    }
    this.enableFullRetention(); // a consumer exists: §6 replay caps from now on
    const sub = new Subscription(this, opts, sink);
    this._subs.add(sub);
    const c = parseCursor(opts.since ?? null);
    const reset = c ? this._ring.checkCursor(c) : null;
    if (c && !reset) {
      sub._cursor = c.seq;
    } else {
      sub._cursor = this._ring.lastSeq;
      if (reset) {
        sub._synthetic.push(this._synthetic('stream.reset', this._ring.lastSeq, sub.taskId, { reason: reset.reason, oldest_seq: reset.oldest_seq }));
      }
    }
    sub._liveFrom = this._ring.lastSeq;
    this._scheduleDrain();
    return sub;
  }

  /**
   * Pull-style view of subscribe() (stdio / SDK): an async iterator that
   * pauses the subscription while the consumer is not awaiting. Ends when the
   * subscription closes (after yielding a final stream.overflow, if any).
   */
  stream(opts: SubscribeOptions = {}): AsyncIterableIterator<HarnessEvent> & { subscription: Subscription } {
    const held: HarnessEvent[] = [];
    let waiter: ((r: IteratorResult<HarnessEvent>) => void) | null = null;
    let done = false;
    const sub = this.subscribe(opts, (ev) => {
      if (waiter) { const w = waiter; waiter = null; w({ value: ev, done: false }); return true; }
      held.push(ev);
      return false;
    });
    sub.onClose(() => {
      done = true;
      if (waiter && held.length === 0) { const w = waiter; waiter = null; w({ value: undefined, done: true }); }
    });
    const it = {
      subscription: sub,
      next: (): Promise<IteratorResult<HarnessEvent>> => {
        if (held.length) {
          const v = held.shift()!;
          return Promise.resolve({ value: v, done: false });
        }
        if (done) { return Promise.resolve({ value: undefined, done: true }); }
        return new Promise<IteratorResult<HarnessEvent>>((res) => {
          waiter = res;
          if (sub.paused) { sub.resume(); }
        });
      },
      return: (): Promise<IteratorResult<HarnessEvent>> => {
        sub.close();
        held.length = 0;
        return Promise.resolve({ value: undefined, done: true });
      },
      [Symbol.asyncIterator]() { return it; },
    };
    return it as AsyncIterableIterator<HarnessEvent> & { subscription: Subscription };
  }

  // ── tail (out-of-process writers) ────────────────────────────────────────

  private _startTail(): void {
    try {
      const st = fs.statSync(this.file);
      this._tailOffset = st.size; // start at EOF: history is not replayed
      this._tailIno = st.ino;
    } catch {
      this._tailOffset = 0;
      this._tailIno = null;
    }
    this._pollTimer = this._timers.setInterval(() => this.pollTail(), this._o.pollMs ?? TAIL_POLL_MS);
    try {
      const dir = path.dirname(this.file);
      fs.mkdirSync(dir, { recursive: true });
      const w = fs.watch(dir, (_evt, name) => {
        if (!name || String(name) === HOOKS_EVENTS_FILE) { this._scheduleTailRead(); }
      });
      w.on('error', () => { try { w.close(); } catch { /* ignore */ } if (this._watcher === w) { this._watcher = null; } });
      w.unref?.();
      this._watcher = w;
    } catch { this._watcher = null; /* poll-only */ }
  }

  private _scheduleTailRead(): void {
    if (this._readScheduled || this._closed) { return; }
    this._readScheduled = true;
    setImmediate(() => { this._readScheduled = false; this.pollTail(); });
  }

  /**
   * Read newly appended bytes (one bounded chunk; schedules itself again when
   * more is pending). Exposed for tests and for a caller that knows the file
   * just changed.
   */
  pollTail(): void {
    if (this._closed || this._reading || this._o.tail === false) { return; }
    this._reading = true;
    let more = false;
    try {
      let st: fs.Stats;
      try { st = fs.statSync(this.file); } catch {
        // Gone (rotated away / deleted): the next file starts from byte 0.
        this._tailOffset = 0; this._tailIno = null; this._partial = null; this._skipToNewline = false;
        return;
      }
      if ((this._tailIno !== null && st.ino !== this._tailIno) || st.size < this._tailOffset) {
        // Pruned by hookEventsPrune: map the offset into the new file. Otherwise
        // rotated (new inode) or truncated (shrunk): restart from the top.
        const re = rebasePrunedOffset(this.file, this._tailOffset, this._tailIno, st);
        if (re !== null) { this._tailOffset = re; }
        else { this._tailOffset = 0; this._partial = null; this._skipToNewline = false; }
      }
      this._tailIno = st.ino;
      if (st.size <= this._tailOffset) { return; }
      const len = Math.min(st.size - this._tailOffset, this._o.tailChunkBytes ?? TAIL_CHUNK_BYTES);
      const buf = Buffer.allocUnsafe(len);
      let n = 0;
      const fd = fs.openSync(this.file, 'r');
      try { n = fs.readSync(fd, buf, 0, len, this._tailOffset); } finally { fs.closeSync(fd); }
      if (n <= 0) { return; }
      this._tailOffset += n;
      more = this._tailOffset < st.size;
      const data = this._partial ? Buffer.concat([this._partial, buf.subarray(0, n)]) : buf.subarray(0, n);
      this._partial = null;
      let start = 0;
      let nl: number;
      while ((nl = data.indexOf(0x0a, start)) !== -1) {
        const line = data.subarray(start, nl);
        start = nl + 1;
        if (this._skipToNewline) { this._skipToNewline = false; continue; }
        this._ingestTailLine(line);
      }
      const rest = data.subarray(start);
      if (rest.length > (this._o.maxLineBytes ?? TAIL_MAX_LINE_BYTES)) {
        this._skipToNewline = true; // oversized line: drop it, resync at the next newline
      } else if (rest.length > 0 && !this._skipToNewline) {
        this._partial = Buffer.from(rest); // copy: `buf` is reused memory
      }
    } catch { /* tail errors are retried on the next poll */ }
    finally {
      this._reading = false;
    }
    if (more) { this._scheduleTailRead(); }
  }

  private _ingestTailLine(buf: Buffer): void {
    if (buf.length === 0) { return; }
    const s = buf.toString('utf8').trim();
    if (!s) { return; }
    if (s.includes(`"${HOOK_LINE_KEYS.marker}":"${this.nonce}"`)) { return; } // ours: already published
    let obj: unknown;
    try { obj = JSON.parse(s); } catch { return; }
    if (!isObj(obj) || obj[HOOK_LINE_KEYS.marker] === this.nonce) { return; }
    if (this._rawLine.size) { this._emitRawLine(obj, s, 'tail'); }
    try {
      // Cut huge strings BEFORE redaction (B10): the normalizer caps every field
      // at ≤ 32 KB anyway, and the file line itself is never rewritten here.
      const red = this._redact(preTruncateStrings(obj));
      const stamped = Object.prototype.hasOwnProperty.call(obj, HOOK_LINE_KEYS.task);
      this._norm.ingest(red, stamped
        ? { task_id: strOrNull(obj[HOOK_LINE_KEYS.task]), turn_id: strOrNull(obj[HOOK_LINE_KEYS.turn]), provider: this.provider }
        : { task_id: this._turn?.task_id ?? null, turn_id: this._turn?.turn_id ?? null, provider: this.provider, inferred: true });
    } catch { /* a bad line never stops the tail */ }
  }

  // ── teardown ─────────────────────────────────────────────────────────────

  /** Stop tailing and timers, flush text, close all subscribers. Idempotent. */
  close(): void {
    if (this._closed) { return; }
    try { this._norm.dispose(); } catch { /* ignore */ }
    this._closed = true;
    if (this._pollTimer !== null) { this._timers.clearInterval(this._pollTimer); this._pollTimer = null; }
    if (this._idleTimer !== null) { this._timers.clearInterval(this._idleTimer); this._idleTimer = null; }
    if (this._watcher) { try { this._watcher.close(); } catch { /* ignore */ } this._watcher = null; }
    for (const sub of [...this._subs]) { sub._close('bus_closed'); }
    this._lifecycle.clear();
    this._rawLine.clear();
    this._taps.clear();
    // No bus-aware loop any more: writers fall back to "no key" (bus-time inference).
    if (this._wroteTurnFile) { removeCurrentTurn(this.root); }
    this._turn = null;
    if (HookBus._byRoot.get(this.root) === this) { HookBus._byRoot.delete(this.root); }
  }
}
