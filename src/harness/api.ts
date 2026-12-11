// ---------------------------------------------------------------------------
// HarnessApi — the transport-agnostic operation layer of the harness
// (docs/HARNESS-API-PLAN.md §3.3, §3.4, §6, §7.3).
//
// One method per §3.3 operation. Every method validates its input and throws
// HarnessError(code) — the HTTP server (server.ts) maps codes to statuses, the
// stdio JSON-RPC transport (P3) maps them to JSON-RPC errors. Nothing here
// knows about HTTP.
//
// The API attaches to the loop's CURRENT harness handle through a getter
// (`hooks.handle()`), so an in-process loop restart (new engine, new bus, new
// epoch) is picked up without re-wiring; while no engine is live every task /
// event method throws `not_ready` (HarnessError 'internal', `notReady:true`).
//
// `from` / `by` / `source` are always set HERE (the transport's origin), never
// taken from a client body.
// ---------------------------------------------------------------------------

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HarnessBusError, type EventSink, type SubscribeOptions, type Subscription } from '../core/hookBus';
import { parseCursor, formatCursor } from './ring';
import { HarnessError, type TaskResult } from './registry';
import { PromptStore, isPromptId, type PromptCreateInput } from './prompts';
import type { EngineSnapshot, HarnessHandle } from './engine';
import { CLI_VERSION } from '../version';
import type {
  ActorOrigin, EventType, HarnessErrorCode, HarnessEvent, Prompt, PromptState, SteerAccepted, Task, TaskPriority, TaskState,
} from './types';

// ── caps (§6) ───────────────────────────────────────────────────────────────

export const STEER_IDEMPOTENCY_MAX = 2_000;
export const STEER_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
/** Steers accepted but not yet delivered (global, like the loop's buffer). */
export const STEER_PENDING_MAX = 100;
/** A pending steer whose delivery was never reported stops counting after this. */
export const STEER_PENDING_TTL_MS = 60 * 60 * 1000;
export const STEER_TEXT_MAX = 32 * 1024;
export const TASK_TEXT_MAX = 64 * 1024;
export const METADATA_MAX_BYTES = 16 * 1024;
export const EVENTS_WAIT_MAX_S = 30;
export const EVENTS_WAIT_DEFAULT_S = 25;
export const EVENTS_BATCH_DEFAULT = 500;
export const EVENTS_BATCH_MAX = 1_000;
export const PROMPT_WAIT_MAX_S = 50;
export const PROMPT_WAIT_DEFAULT_S = 25;
/** stop (drain) polls the loop this often until the running turn is gone. */
export const STOP_DRAIN_POLL_MS = 200;
/** stop{cancel:true}: wait at most this long for the cancel to finalize. */
export const STOP_CANCEL_WAIT_MS = 35_000;

const TASK_STATES: readonly TaskState[] = ['queued', 'running', 'waiting_input', 'retrying', 'succeeded', 'failed', 'cancelled'];
const EVENT_TYPES: readonly EventType[] = [
  'agent.state', 'task.state', 'task.delivered', 'turn.started', 'turn.ended', 'message', 'thinking',
  'tool.started', 'tool.ended', 'todo.updated', 'usage', 'prompt.requested', 'prompt.answered',
  'steer.accepted', 'steer.delivered', 'error', 'artifact', 'stream.reset', 'stream.overflow', 'provider.raw',
];
/** Family prefixes accepted in `types=` (`tool` → tool.started + tool.ended). */
const EVENT_FAMILIES = ['agent', 'task', 'turn', 'tool', 'todo', 'prompt', 'steer', 'stream', 'provider'];

// ── errors ──────────────────────────────────────────────────────────────────

/** "No live engine right now" (loop starting / restarting / stopped). Transports → 503. */
export class HarnessNotReadyError extends HarnessError {
  readonly notReady = true;
  constructor(message = 'harness is not ready (loop starting or restarting)') { super('internal', message); }
}

function bad(msg: string): HarnessError { return new HarnessError('bad_request', msg); }

/** HarnessBusError (bus) → HarnessError (API) with the same code. */
function fromBus(e: unknown): never {
  if (e instanceof HarnessError) { throw e; }
  if (e instanceof HarnessBusError) { throw new HarnessError(e.code, e.message); }
  throw new HarnessError('internal', e instanceof Error ? e.message : String(e));
}

// ── inputs / outputs ────────────────────────────────────────────────────────

export interface SubmitTaskInput {
  text: string;
  id?: string;
  idempotency_key?: string;
  priority?: TaskPriority;
  metadata?: Record<string, unknown>;
}

export interface ListTasksQuery {
  /** Comma string or array of TaskState. */
  state?: string | string[];
  limit?: number | string;
  cursor?: string;
}

export interface SteerInput {
  text: string;
  mode?: 'queue' | 'interrupt';
  idempotency_key?: string;
}

export interface AnswerInput {
  answers?: unknown;
  text?: unknown;
}

/** Raw event query (strings as they come from a URL / JSON-RPC params). */
export interface EventQuery {
  since?: string | number | null;
  task?: string | null;
  types?: string | string[] | null;
  include?: string | string[] | null;
}

export interface EventsPage {
  events: HarnessEvent[];
  /** Cursor to pass as `since` next time. */
  next: string;
}

export type AgentView = EngineSnapshot & { pause_requested: boolean; stopping: boolean };

export interface HarnessApiHooks {
  /** The loop's live harness handle (null while starting / restarting / stopped). */
  handle: () => HarnessHandle | null;
  /** Stop picking new tasks at the next turn boundary. */
  pause?: (reason: string) => void;
  /** Undo pause (also resumes a rate-limit/reauth pause, like `/resume`). */
  resume?: () => void;
  /** True while a pause is requested / in effect. */
  pauseRequested?: () => boolean;
  /** Exit the process through core/shutdown.ts (never process.exit). */
  requestShutdown: (reason: string) => void;
  /** Origin stamped on steers / answers / submits made through this API. Default 'harness'. */
  origin?: ActorOrigin;
  clock?: () => number;
  log?: (msg: string) => void;
}

interface SteerIdem { at: number; steer: SteerAccepted }

// ── helpers ─────────────────────────────────────────────────────────────────

function list(v: string | string[] | null | undefined): string[] {
  if (v === undefined || v === null) { return []; }
  const parts = Array.isArray(v) ? v : [v];
  return parts.flatMap((p) => String(p).split(',')).map((s) => s.trim()).filter(Boolean);
}

function intParam(v: number | string | undefined, name: string, min: number, max: number, dflt: number): number {
  if (v === undefined || v === null || v === '') { return dflt; }
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n < min) { throw bad(`${name} must be a number ≥ ${min}`); }
  return Math.min(max, Math.floor(n));
}

/** Validate a raw event query into bus SubscribeOptions (shared by every transport). */
export function parseEventQuery(q: EventQuery): SubscribeOptions {
  const opts: SubscribeOptions = {};
  if (q.since !== undefined && q.since !== null && q.since !== '') {
    const c = parseCursor(q.since);
    if (!c) { throw bad('invalid cursor (expected "<epoch>:<seq>" or a seq number)'); }
    opts.since = typeof q.since === 'number' ? q.since : String(q.since).trim();
  }
  if (q.task !== undefined && q.task !== null && q.task !== '') {
    const t = String(q.task);
    if (t.length > 128 || /[\s]/.test(t)) { throw bad('invalid task id'); }
    opts.task_id = t;
  }
  const types = list(q.types);
  if (types.length) {
    if (types.length > 32) { throw bad('too many types'); }
    for (const t of types) {
      if (!(EVENT_TYPES as readonly string[]).includes(t) && !EVENT_FAMILIES.includes(t) && t !== 'message' && t !== 'thinking') {
        throw bad(`unknown event type "${t.slice(0, 64)}"`);
      }
    }
    opts.types = types;
  }
  const inc = list(q.include);
  if (inc.length) {
    const include: { thinking?: boolean; raw?: boolean } = {};
    for (const i of inc) {
      if (i === 'thinking') { include.thinking = true; }
      else if (i === 'raw') { include.raw = true; }
      else { throw bad(`unknown include "${i.slice(0, 64)}" (thinking|raw)`); }
    }
    opts.include = include;
  }
  return opts;
}

// ── the API ─────────────────────────────────────────────────────────────────

export class HarnessApi {
  readonly prompts: PromptStore;
  readonly origin: ActorOrigin;
  private readonly _clock: () => number;
  private readonly _steerIdem = new Map<string, SteerIdem>();
  private readonly _steerInflight = new Map<string, Promise<SteerAccepted>>();
  /** steer id → accepted-at + target task (until its delivery is reported or the task is terminal). */
  private readonly _steerPending = new Map<string, { at: number; taskId: string }>();
  private _stopping: Promise<void> | null = null;
  private _stopCancel = false;
  /** When the stop was upgraded to cancel (the cancel wait cap counts from here). */
  private _stopCancelAt = 0;
  /** Process shutdown began (core/shutdown.ts): no new work is accepted. */
  private _shuttingDown = false;

  constructor(private readonly _h: HarnessApiHooks) {
    this.origin = _h.origin ?? 'harness';
    this._clock = _h.clock ?? Date.now;
    this.prompts = new PromptStore({
      clock: this._clock,
      onRequested: (p) => this._publish('prompt.requested', p.task_id, {
        prompt_id: p.id, question: p.question, options: p.options, allow_other: p.allow_other,
        multi_select: p.multi_select, ...(p.steps ? { steps: p.steps } : {}),
      }),
      onAnswered: (p) => this._publish('prompt.answered', p.task_id, { prompt_id: p.id, answers: p.answers, by: p.by }),
    });
  }

  // ── plumbing ──────────────────────────────────────────────────────────────

  private _handle(): HarnessHandle {
    const h = this._h.handle();
    if (!h || h.engine.closed || h.bus.closed) { throw new HarnessNotReadyError(); }
    return h;
  }

  private _publish(type: EventType, taskId: string | null, data: Record<string, unknown>): void {
    const h = this._h.handle();
    if (!h || h.bus.closed) { return; }
    try { h.bus.publish(type, taskId, data); } catch (e) { this._h.log?.(`harness api: publish ${type} failed: ${e instanceof Error ? e.message : String(e)}`); }
  }

  /** True when a live engine is attached. */
  get ready(): boolean {
    const h = this._h.handle();
    return !!h && !h.engine.closed && !h.bus.closed;
  }

  // ── health ────────────────────────────────────────────────────────────────

  /** Unauthenticated, minimal: no root, pid, provider or token. */
  health(): { ok: boolean; version: string; epoch: string | null; seq: number } {
    const h = this._h.handle();
    if (!h || h.bus.closed) { return { ok: false, version: CLI_VERSION, epoch: null, seq: 0 }; }
    return { ok: true, version: CLI_VERSION, epoch: h.bus.epoch, seq: h.bus.lastSeq };
  }

  // ── agent ─────────────────────────────────────────────────────────────────

  getAgent(): AgentView {
    const h = this._handle();
    return { ...h.engine.snapshot(), pause_requested: !!this._h.pauseRequested?.(), stopping: this.stopping };
  }

  /**
   * Pause: the loop stops picking new tasks at the next turn boundary (an idle
   * loop parks at once). 409 invalid_state when the loop is not running
   * (stopped / stopping) or the agent is stopping.
   */
  pauseAgent(input: { reason?: unknown } = {}): AgentView {
    const h = this._handle();
    if (!this._h.pause) { throw new HarnessError('invalid_state', 'pause is not supported by this loop'); }
    if (this.stopping) { throw new HarnessError('invalid_state', 'the agent is stopping'); }
    let raw: string;
    try { raw = h.control.snapshot().loop_state; } catch { raw = 'idle'; }
    if (raw !== 'running' && raw !== 'paused') { throw new HarnessError('invalid_state', `the loop is ${raw === 'idle' ? 'not running' : raw}`); }
    const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim().slice(0, 200) : 'paused by client';
    this._h.pause(reason);
    return this.getAgent();
  }

  resumeAgent(): AgentView {
    this._handle();
    if (this.stopping) { throw new HarnessError('invalid_state', 'the agent is stopping'); }
    if (!this._h.resume) { throw new HarnessError('invalid_state', 'resume is not supported by this loop'); }
    this._h.resume();
    return this.getAgent();
  }

  /**
   * Stop the agent process. Default: drain — no new task is picked, the running
   * turn finishes, then the process exits through core/shutdown.ts.
   * `{cancel:true}` cancels the running task first. Returns at once (the exit
   * follows); repeating with `cancel:true` upgrades a draining stop.
   */
  stopAgent(input: { cancel?: unknown; reason?: unknown } = {}): AgentView {
    if (input.cancel !== undefined && typeof input.cancel !== 'boolean') { throw bad('cancel must be boolean'); }
    const h = this._h.handle();
    const cancel = input.cancel === true;
    const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim().slice(0, 200) : 'harness stop';
    if (cancel && !this._stopCancel) {
      this._stopCancel = true;
      this._stopCancelAt = this._clock();
      if (h && !h.engine.closed) {
        void h.control.cancelCurrent('cancelled_by_client').catch(() => null);
      }
    }
    if (!this._stopping) {
      try { this._h.pause?.('stopping'); } catch { /* best effort */ }
      this._stopping = this._drainThenExit(reason);
    }
    if (h && !h.engine.closed) {
      return { ...h.engine.snapshot(), pause_requested: true, stopping: true };
    }
    // No engine (starting / already gone): a minimal view.
    return {
      root: '', provider: '', model: null, loop_state: 'stopping', liveness: 'ok', current_task_id: null,
      queue_depth: 0, usage: null, office_bound: false, epoch: '', seq: 0, started_at: '', version: CLI_VERSION,
      turn_id: null, heartbeat_at: new Date(this._clock()).toISOString(), heartbeat_age_ms: 0, cursor: '',
      pause_requested: true, stopping: true,
    };
  }

  /** True once stopAgent was called. */
  get stopping(): boolean { return this._stopping !== null || this._shuttingDown; }

  /**
   * Process shutdown started (an EARLY core/shutdown.ts step, before the loop
   * teardown): from now on submit / steer / resume / pause answer 409
   * invalid_state ("the agent is stopping"); reads and streams keep working
   * until the server closes.
   */
  markShuttingDown(): void { this._shuttingDown = true; }

  private async _drainThenExit(reason: string): Promise<void> {
    // Let the HTTP response flush before anything tears the process down.
    await new Promise((r) => setTimeout(r, 50));
    for (;;) {
      const h = this._h.handle();
      if (!h || h.engine.closed) { break; }
      let snap: ReturnType<HarnessHandle['control']['snapshot']>;
      try { snap = h.control.snapshot(); } catch { break; }
      // Drained: no turn in flight, or the loop is parked (paused / idle / stopping).
      if (!snap.current_task_id || snap.loop_state !== 'running') { break; }
      if (this._stopCancel && this._clock() - this._stopCancelAt > STOP_CANCEL_WAIT_MS) { break; }
      await new Promise((r) => setTimeout(r, STOP_DRAIN_POLL_MS));
    }
    this._h.log?.(`harness: stop requested (${reason}) — exiting`);
    this._h.requestShutdown(reason);
  }

  // ── tasks ─────────────────────────────────────────────────────────────────

  /** §3.3 submit. `created:false` = an idempotent repeat (HTTP 200 instead of 202). */
  async submitTask(input: SubmitTaskInput): Promise<{ task: Task; created: boolean }> {
    if (!input || typeof input !== 'object') { throw bad('body must be an object'); }
    if (typeof input.text !== 'string' || !input.text.trim()) { throw bad('text is required'); }
    if (input.text.length > TASK_TEXT_MAX) { throw bad(`text exceeds ${TASK_TEXT_MAX} chars`); }
    if (input.id !== undefined && typeof input.id !== 'string') { throw bad('id must be a string'); }
    if (input.idempotency_key !== undefined && typeof input.idempotency_key !== 'string') { throw bad('idempotency_key must be a string'); }
    if (input.priority !== undefined && input.priority !== 'normal' && input.priority !== 'high') { throw bad('priority must be normal|high'); }
    if (input.metadata !== undefined) {
      if (!input.metadata || typeof input.metadata !== 'object' || Array.isArray(input.metadata)) { throw bad('metadata must be an object'); }
      let json = '';
      try { json = JSON.stringify(input.metadata); } catch { throw bad('metadata must be JSON'); }
      if (json.length > METADATA_MAX_BYTES) { throw bad(`metadata exceeds ${METADATA_MAX_BYTES} bytes`); }
    }
    if (this.stopping) { throw new HarnessError('invalid_state', 'the agent is stopping'); }
    const h = this._handle();
    return h.engine.submit({
      text: input.text,
      ...(input.id !== undefined ? { id: input.id } : {}),
      ...(input.idempotency_key !== undefined ? { idempotency_key: input.idempotency_key } : {}),
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      source: this.origin === 'office' ? 'office' : this.origin === 'todo' ? 'todo' : 'harness',
    });
  }

  listTasks(q: ListTasksQuery = {}): { tasks: Task[]; next_cursor: string | null } {
    const states = list(q.state);
    for (const s of states) { if (!(TASK_STATES as readonly string[]).includes(s)) { throw bad(`unknown state "${s.slice(0, 32)}"`); } }
    const limit = intParam(q.limit, 'limit', 1, 500, 50);
    if (q.cursor !== undefined && typeof q.cursor !== 'string') { throw bad('cursor must be a string'); }
    const h = this._handle();
    return h.registry.list({ ...(states.length ? { state: states as TaskState[] } : {}), limit, ...(q.cursor ? { cursor: q.cursor } : {}) });
  }

  getTask(id: string): { task: Task } {
    return { task: this._handle().registry.require(String(id)) };
  }

  /** §3.3 cancel → `{task}` (HTTP 202). The terminal `task.state→cancelled` follows. */
  async cancelTask(id: string, input: { reason?: unknown } = {}): Promise<{ task: Task; pending: boolean }> {
    if (input.reason !== undefined && typeof input.reason !== 'string') { throw bad('reason must be a string'); }
    const h = this._handle();
    const r = await h.engine.cancel(String(id), this.origin === 'office' ? 'cancelled_by_office' : 'cancelled_by_client');
    return { task: r.task, pending: r.pending };
  }

  /**
   * §3.3 steer → SteerAccepted (HTTP 202). Idempotent by `idempotency_key`
   * (LRU 2,000 / 24 h); at most STEER_PENDING_MAX undelivered steers
   * (steer_queue_full). The task must exist and not be terminal.
   *
   * Targeting (loop side, TaskLoopRunner.steer): a steer for the RUNNING task
   * takes the engine's steer path (live / durable / turn-boundary buffer); a
   * steer for a task that is not running is HELD for that task and prepended
   * when it is dispatched. A held steer — or a buffered one for a task that is
   * then cancelled / fails — is dropped, reported as
   * `steer.delivered{delivery:'dropped', reason}`. steer.* events carry the
   * target task id.
   */
  async steerTask(id: string, input: SteerInput): Promise<SteerAccepted> {
    if (!input || typeof input !== 'object') { throw bad('body must be an object'); }
    if (typeof input.text !== 'string' || !input.text.trim()) { throw bad('text is required'); }
    if (input.text.length > STEER_TEXT_MAX) { throw bad(`text exceeds ${STEER_TEXT_MAX} chars`); }
    const mode = input.mode ?? 'queue';
    if (mode !== 'queue' && mode !== 'interrupt') { throw bad('mode must be queue|interrupt'); }
    const rawKey = input.idempotency_key;
    if (rawKey !== undefined && (typeof rawKey !== 'string' || !rawKey || rawKey.length > 256)) { throw bad('idempotency_key must be a 1-256 char string'); }
    const h = this._handle();
    const task = h.registry.require(String(id));
    // Idempotency keys are scoped per task: the same key on another task is a new steer.
    const key = rawKey ? `${task.id}\u0000${rawKey}` : undefined;
    if (key) {
      this._pruneSteerIdem();
      const hit = this._steerIdem.get(key);
      if (hit) {
        this._steerIdem.delete(key); this._steerIdem.set(key, hit);
        return { ...hit.steer, duplicate: true };
      }
      const inflight = this._steerInflight.get(key);
      if (inflight) { return inflight.then((s) => ({ ...s, duplicate: true })); }
    }
    if (task.state === 'succeeded' || task.state === 'cancelled' || task.state === 'failed') {
      throw new HarnessError('invalid_state', `task ${task.id} is ${task.state}`);
    }
    if (this.stopping) { throw new HarnessError('invalid_state', 'the agent is stopping'); }
    this._prunePendingSteers();
    if (this._steerPending.size >= STEER_PENDING_MAX) {
      throw new HarnessError('steer_queue_full', `too many undelivered steers (${STEER_PENDING_MAX})`);
    }
    const work = (async (): Promise<SteerAccepted> => {
      let steerId = '';
      let delivered = false;
      const onDelivered = (): void => { delivered = true; if (steerId) { this._steerPending.delete(steerId); } };
      let receipt;
      try {
        receipt = await h.control.steer(input.text, { mode, taskId: task.id, onDelivered });
      } catch (e) {
        if ((e as { code?: unknown } | null)?.code === 'steer_queue_full') {
          throw new HarnessError('steer_queue_full', e instanceof Error ? e.message : String(e));
        }
        throw new HarnessError('internal', `steer failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      steerId = receipt.id;
      if (!delivered) { this._steerPending.set(steerId, { at: this._clock(), taskId: task.id }); }
      const out: SteerAccepted = { id: receipt.id, delivery: receipt.delivery, mode, task_id: task.id, from: this.origin, duplicate: false };
      if (key) {
        this._steerIdem.set(key, { at: this._clock(), steer: out });
        while (this._steerIdem.size > STEER_IDEMPOTENCY_MAX) { this._steerIdem.delete(this._steerIdem.keys().next().value as string); }
      }
      return out;
    })();
    if (key) {
      this._steerInflight.set(key, work);
      const clear = (): void => { if (this._steerInflight.get(key) === work) { this._steerInflight.delete(key); } };
      work.then(clear, clear);
    }
    return work;
  }

  /** Undelivered steers currently counted against the cap. */
  get pendingSteers(): number { this._prunePendingSteers(); return this._steerPending.size; }

  private _pruneSteerIdem(): void {
    const now = this._clock();
    for (const [k, v] of this._steerIdem) {
      if (now - v.at <= STEER_IDEMPOTENCY_TTL_MS) { break; } // insertion (≈ time) order
      this._steerIdem.delete(k);
    }
  }

  /**
   * Forget pending steers that can no longer be delivered: older than the TTL,
   * or aimed at a task that is now terminal (its held steers were dropped —
   * also when the loop never reported it, e.g. a queued line removed by hand).
   */
  private _prunePendingSteers(): void {
    const now = this._clock();
    const h = this._h.handle();
    const reg = h && !h.engine.closed ? h.registry : null;
    for (const [k, p] of this._steerPending) {
      if (now - p.at > STEER_PENDING_TTL_MS) { this._steerPending.delete(k); continue; }
      if (!reg) { continue; }
      let state: string | undefined;
      try { state = reg.get(p.taskId)?.state; } catch { state = undefined; }
      if (state === 'succeeded' || state === 'failed' || state === 'cancelled') { this._steerPending.delete(k); }
    }
  }

  /** §3.3 result — invalid_state (409) when the task is not terminal. */
  taskResult(id: string): TaskResult {
    return this._handle().registry.result(String(id));
  }

  // ── prompts ───────────────────────────────────────────────────────────────

  listPrompts(q: { state?: string | string[] } = {}): { prompts: Prompt[] } {
    const states = list(q.state);
    return { prompts: this.prompts.list(states.length ? { state: states as PromptState[] } : {}) };
  }

  /** Answer a pending prompt. `by` is this API's origin (never the client's). */
  answerPrompt(id: string, input: AnswerInput): { prompt: Prompt } {
    if (!input || typeof input !== 'object') { throw bad('body must be an object'); }
    const answers = input.answers !== undefined ? input.answers : input.text;
    if (answers === undefined) { throw bad('answers (array) or text is required'); }
    if (!isPromptId(id)) { throw new HarnessError('prompt_not_found', `prompt ${String(id).slice(0, 64)} not found`); }
    return { prompt: this.prompts.answer(id, answers, this.origin) };
  }

  /**
   * Internal (ask_user producer): create a prompt. `task_id` defaults to the
   * running task; an explicit unknown task_id → task_not_found.
   */
  createPrompt(input: PromptCreateInput & { task_id?: unknown }): { prompt: Prompt; created: boolean } {
    if (!input || typeof input !== 'object') { throw bad('body must be an object'); }
    const h = this._handle();
    let taskId: string | null = null;
    if (input.task_id !== undefined && input.task_id !== null) {
      if (typeof input.task_id !== 'string') { throw bad('task_id must be a string'); }
      taskId = h.registry.require(input.task_id).id;
    } else {
      try { taskId = h.control.snapshot().current_task_id; } catch { taskId = null; }
      if (taskId && !h.registry.has(taskId)) { taskId = null; }
    }
    const rest: PromptCreateInput & { task_id?: unknown } = { ...input };
    delete rest.task_id;
    return this.prompts.create(rest, taskId);
  }

  /** Internal: long-poll for the answer (≤ 50 s). */
  async waitPromptAnswer(id: string, waitS?: number | string, signal?: AbortSignal): Promise<{ prompt: Prompt; answered: boolean }> {
    const s = intParam(waitS, 'wait', 0, PROMPT_WAIT_MAX_S, PROMPT_WAIT_DEFAULT_S);
    if (!isPromptId(id)) { throw new HarnessError('prompt_not_found', `prompt ${String(id).slice(0, 64)} not found`); }
    const p = await this.prompts.wait(id, s * 1000, signal);
    return { prompt: p, answered: p.state === 'answered' };
  }

  // ── events ────────────────────────────────────────────────────────────────

  /**
   * Live subscription (SSE / stdio). `taskScoped` = the per-task stream: the
   * task must be known. Throws bad_request (cursor / filters),
   * too_many_subscribers (cap 32), task_not_found.
   */
  subscribe(q: EventQuery, sink: EventSink, opts: { taskScoped?: string } = {}): Subscription {
    const so = parseEventQuery(q);
    const h = this._handle();
    if (opts.taskScoped !== undefined) {
      h.registry.require(opts.taskScoped);
      so.task_id = opts.taskScoped;
    }
    try { return h.bus.subscribe(so, sink); } catch (e) { return fromBus(e); }
  }

  /**
   * Long-poll batch (`/v1/events.ndjson`): events after `since` (or live from
   * now), returned as soon as any arrive or after `wait` seconds (≤ 30). The
   * poll holds a bus subscription while waiting, so it counts toward the
   * 32-subscriber cap.
   */
  pollEvents(q: EventQuery & { wait?: number | string; limit?: number | string }, signal?: AbortSignal, opts: { taskScoped?: string } = {}): Promise<EventsPage> {
    const waitS = intParam(q.wait, 'wait', 0, EVENTS_WAIT_MAX_S, EVENTS_WAIT_DEFAULT_S);
    const limit = intParam(q.limit, 'limit', 1, EVENTS_BATCH_MAX, EVENTS_BATCH_DEFAULT);
    const h = this._handle();
    const events: HarnessEvent[] = [];
    let sub: Subscription | null = null;
    return new Promise<EventsPage>((resolve, reject) => {
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let tick: ReturnType<typeof setImmediate> | null = null;
      const finish = (): void => {
        if (finished) { return; }
        finished = true;
        if (timer) { clearTimeout(timer); }
        if (tick) { clearImmediate(tick); }
        signal?.removeEventListener('abort', finish);
        const last = events.length ? events[events.length - 1] : null;
        const next = sub ? sub.cursor : (last ? formatCursor(last.epoch, last.seq) : h.bus.cursor());
        try { sub?.close(); } catch { /* ignore */ }
        resolve({ events, next });
      };
      try {
        sub = this.subscribe(q, (ev) => {
          if (finished) { return false; }
          events.push(ev);
          if (!tick) { tick = setImmediate(finish); } // batch the rest of this drain
          if (events.length >= limit) { setImmediate(finish); return false; }
          return true;
        }, opts);
      } catch (e) { reject(e); return; }
      sub.onClose(() => { if (!finished) { setImmediate(finish); } });
      signal?.addEventListener('abort', finish, { once: true });
      // wait=0: one drain pass (replay) then return.
      timer = setTimeout(finish, waitS === 0 ? 5 : waitS * 1000);
      timer.unref?.();
    });
  }

  /** Teardown (shutdown): release prompt waiters. */
  close(): void {
    this.prompts.close();
  }
}

/** Default HTTP status of each error code (transports may refine). */
export const HTTP_STATUS: Record<HarnessErrorCode, number> = {
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  bad_request: 400,
  payload_too_large: 413,
  task_not_found: 404,
  invalid_state: 409,
  queue_full: 429,
  stream_reset: 409,
  too_many_subscribers: 503,
  steer_queue_full: 429,
  prompt_queue_full: 429,
  prompt_not_found: 404,
  internal: 500,
};

/** `.autodev/harness.sock` for a root (the preferred socket path; see resolveSocketPath). */
export function harnessSocketPath(root: string): string {
  return path.join(root, '.autodev', 'harness.sock');
}

/** Longest unix socket path (bytes, without the NUL): sun_path is 108 on linux, 104 on macOS/BSD. */
export function maxSocketPathBytes(platform: NodeJS.Platform = process.platform): number {
  return platform === 'linux' ? 107 : 103;
}

/**
 * Where `--socket` listens. `.autodev/harness.sock` when it fits sun_path;
 * otherwise `<$XDG_RUNTIME_DIR | os.tmpdir()>/autodev-harness-<sha256(root)[:16]>/harness.sock`
 * in a directory this user owns with mode 0700 (created if missing; a symlink,
 * a foreign owner or a group/other-accessible mode is refused). Throws an Error
 * when no usable path exists. libuv would otherwise silently truncate the path.
 */
/** The private fallback socket dirs a root can use (`<runtime|tmp>/autodev-harness-<hash>`). */
export function fallbackSocketDirs(root: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const hash = crypto.createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 16);
  const bases = [env['XDG_RUNTIME_DIR'], os.tmpdir()].filter((b): b is string => typeof b === 'string' && path.isAbsolute(b));
  return [...new Set(bases.map((b) => path.join(b, `autodev-harness-${hash}`)))];
}

/**
 * Remove what a previous (SIGKILLed) harness of `root` left behind: a stale
 * `.autodev/harness.sock` and the private fallback socket dir(s) with their
 * stale socket. Only sockets are unlinked, only an own plain dir is removed,
 * and only when empty afterwards. Call ONLY while holding the root lock (any
 * socket there then belongs to a dead owner). Never throws.
 */
export function cleanupStaleSockets(root: string, env: NodeJS.ProcessEnv = process.env): void {
  const unlinkSocket = (f: string): void => {
    try { if (fs.lstatSync(f).isSocket()) { fs.unlinkSync(f); } } catch { /* absent */ }
  };
  unlinkSocket(harnessSocketPath(root));
  for (const dir of fallbackSocketDirs(root, env)) {
    try {
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) { continue; }
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) { continue; }
      unlinkSocket(path.join(dir, 'harness.sock'));
      fs.rmdirSync(dir); // ENOTEMPTY → kept
    } catch { /* absent / not empty */ }
  }
}

export function resolveSocketPath(root: string, env: NodeJS.ProcessEnv = process.env): { path: string; fallback: boolean } {
  const max = maxSocketPathBytes();
  const preferred = harnessSocketPath(root);
  if (Buffer.byteLength(preferred) <= max) { return { path: preferred, fallback: false }; }
  const errors: string[] = [];
  for (const dir of fallbackSocketDirs(root, env)) {
    const file = path.join(dir, 'harness.sock');
    if (Buffer.byteLength(file) > max) { errors.push(`${file} is too long`); continue; }
    try {
      try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') { throw e; } }
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) { throw new Error(`${dir} is not a plain directory`); }
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) { throw new Error(`${dir} is owned by another user`); }
      if ((st.mode & 0o077) !== 0) { throw new Error(`${dir} must be mode 0700 (is ${(st.mode & 0o777).toString(8)})`); }
      return { path: file, fallback: true };
    } catch (e) { errors.push((e as Error).message); }
  }
  throw new Error(`no usable unix socket path for ${root}: ${errors.join('; ') || 'no runtime/tmp dir'}`);
}
