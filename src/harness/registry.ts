// ---------------------------------------------------------------------------
// TaskRegistry — the harness's per-root task store (docs/HARNESS-API-PLAN.md
// §4.1, §4.2, §3.3, §6).
//
// One instance per agent root. It is STANDALONE: it never touches TODO.md or
// the provider. The engine feeds it (applyLifecycle / applyEvent / adoptFromTodo)
// and the transports read it (get / list / result). Every state change goes
// through the pure `transition()` in ./stateMachine.
//
// Seq contract: the registry does not own a seq counter. Each applied step is
// reported synchronously to `onTransition(task, step)`; when that callback
// publishes a `task.state` envelope on the HookBus it should RETURN the seq the
// bus assigned. The registry stamps that seq into the matching
// `task.transitions[]` entry and into `first_seq/last_seq`. Returning
// nothing leaves `seq: null`.
//
// Errors: methods throw `HarnessError` with a `HarnessErrorCode`
// (`task_not_found`, `invalid_state`, `queue_full`, `bad_request`) so the HTTP /
// stdio layers can map `err.code` straight to a response.
//
// Persistence: `<root>/.autodev/harness/tasks.json`, atomic tmp→rename. Writes
// are coalesced: the first change arms a 500 ms timer that is NOT re-armed by
// later changes, so a busy stream still persists at least every 500 ms.
// `flush()` writes synchronously (shutdown path). A corrupt file is moved
// aside to `tasks.json.bad` and the registry starts empty. Usage-only events
// mark the registry dirty without arming a write; persisted messages are capped
// at 8 KB (B2).
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as path from 'path';
import { shortId, stableTaskId, stableIdsForLines, isCancelledLine, isFailedLine } from '../todo';
import type { Task as TodoTask } from '../todo';
import type {
  HarnessErrorCode,
  HarnessEvent,
  Task,
  TaskPriority,
  TaskReason,
  TaskSource,
  TaskState,
  TaskUsage,
  TransitionCause,
  TransitionTarget,
} from './types';
import {
  AppliedTransition,
  isFinal,
  isTerminal,
  isValidState,
  pushTransitions,
  transition,
} from './stateMachine';

// ── caps (§6) ───────────────────────────────────────────────────────────────
export const MAX_NON_TERMINAL = 1000;
export const MAX_TERMINAL = 500;
export const IDEMPOTENCY_MAX = 2000;
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
export const FINAL_MESSAGE_MAX_BYTES = 32 * 1024;
/** `final_message` / `lastMessage` as written to tasks.json (the full ≤32 KB stays in memory). */
export const PERSISTED_MESSAGE_MAX_BYTES = 8 * 1024;
/** Terminal tasks (most recent first) that keep their full ≤32 KB final_message in memory; older ones keep 8 KB. */
export const FULL_MESSAGE_RECENT = 50;
export const PERSIST_DEBOUNCE_MS = 500;
export const LIST_DEFAULT_LIMIT = 50;
export const LIST_MAX_LIMIT = 500;

export class HarnessError extends Error {
  constructor(public readonly code: HarnessErrorCode, message: string) {
    super(message);
    this.name = 'HarnessError';
  }
}

/**
 * Engine-side per-task counters (G2). These replace taskLoop's in-memory maps
 * (`_hardFailAttempts`, `_strandCount`, `_noProgressCount`, `_blockedTasks`,
 * `_pendingRetry`) in a later wave. Persisted, but NEVER part of the public Task
 * JSON. Ownership: the registry derives `blocked`, `pendingRetry`,
 * `hardFailAttempts` and `lastError` from lifecycle frames; `strandCount` and
 * `noProgressCount` are only written by the engine via `updateInternal`.
 */
export interface TaskInternal {
  hardFailAttempts: number;
  strandCount: number;
  noProgressCount: number;
  blocked: boolean;
  pendingRetry: boolean;
  /** Set by `cancel()` on a running/retrying/waiting task until the engine finalizes. */
  cancelRequested: TaskReason | null;
  /** Last `error` text from task_fail (exposed by `result()`). */
  lastError: string | null;
  /** Last FINAL assistant message (≤ 32 KB tail); copied to `final_message` on terminal. */
  lastMessage: string | null;
  /** The loop's dispatch-attempt counter (`_taskAttempts`), mirrored write-through. */
  loopAttempts: number;
}

export function emptyInternal(): TaskInternal {
  return {
    hardFailAttempts: 0, strandCount: 0, noProgressCount: 0, blocked: false,
    pendingRetry: false, cancelRequested: null, lastError: null, lastMessage: null, loopAttempts: 0,
  };
}

export interface SubmitInput {
  text: string;
  id?: string;
  idempotency_key?: string;
  priority?: TaskPriority;
  metadata?: Record<string, unknown>;
  source: TaskSource;
}

export interface ListQuery {
  state?: TaskState[];
  limit?: number;
  cursor?: string | null;
  /** Creation order. Default 'asc' (queue order). */
  order?: 'asc' | 'desc';
}

export interface ListPage {
  tasks: Task[];
  next_cursor: string | null;
}

export interface TaskResult {
  task: Task;
  final_message: string | null;
  usage: TaskUsage | null;
  /** Last task_fail error text, when there was one. */
  error: string | null;
}

export interface ApplyResult {
  /** The task after the frame (clone), or null when the frame named no task. */
  task: Task | null;
  /** Steps applied (empty for no-ops). */
  steps: AppliedTransition[];
  /** Why the frame changed nothing, for logs. */
  ignored?: string;
  /** True when the task was not known and was adopted from this frame. */
  adopted?: boolean;
}

export interface AdoptResult {
  /** Tasks created by this call. */
  adopted: Task[];
  /** Known tasks whose state changed (stranded / reconciled). */
  reconciled: Task[];
  /** Lines without `[id]`: the integration writes `id` back to the TODO line (G15). */
  needsIdWriteBack: Array<{ line: number; id: string; text: string }>;
  /** Skipped because the non-terminal cap was reached. */
  skipped: number;
}

export interface TimerApi {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface TaskRegistryOptions {
  /** Agent workspace root. Required unless `persist:false`. */
  root?: string;
  /** Override the file path (default `<root>/.autodev/harness/tasks.json`). */
  file?: string;
  /** Default true. false = purely in-memory. */
  persist?: boolean;
  /** ms clock (default Date.now). Drives timestamps + idempotency TTL. */
  clock?: () => number;
  timers?: TimerApi;
  debounceMs?: number;
  /** Called synchronously for every applied step. Return the bus seq to stamp it. */
  onTransition?: (task: Task, step: AppliedTransition) => number | null | void;
  log?: (msg: string) => void;
  /** Default 3 (settings.maxTaskAttempts default). */
  maxAttempts?: number;
  /** Test/tuning overrides for the §6 caps. */
  limits?: Partial<{ maxNonTerminal: number; maxTerminal: number; idempotencyMax: number; idempotencyTtlMs: number }>;
  /**
   * Workspace stable-id salt (todo.ts `stableIdSalt(root)`) — the SAME salt the
   * loop's dispatch backfill uses, so an id-less line gets one id on both sides.
   * Default '' (unsalted; pure in-memory tests).
   */
  idSalt?: string;
  /**
   * Ids an id-less line must not be given (the loop's cancelled/tombstoned ids —
   * LoopControl.isCancelled), bumped past exactly like the loop's dispatch
   * backfill does, so both sides map a line to the same id. Default none.
   */
  reservedId?: (id: string) => boolean;
}

interface Rec {
  task: Task;
  internal: TaskInternal;
  /** Monotonic creation order — the list cursor key. */
  ord: number;
  /** Monotonic order of reaching a terminal state (eviction key). */
  endOrd: number;
}

interface PersistedFile {
  v: 1;
  savedAt: string;
  nextOrd: number;
  tasks: Array<{ task: Task; internal?: Partial<TaskInternal>; ord: number; endOrd?: number }>;
  idempotency?: Array<[string, string, number]>;
}

// Same id grammar as todo.ts TASK_ID_RE (not exported there): the id must be
// writable back into a `- [ ] [id] text` line and re-parsed.
const TASK_ID_RE = /^(task-(?:\d{4}-\d{2}-\d{2}|\d{8})-[a-f0-9]{6}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-f0-9]{16})$/i;

export function isValidTaskId(id: unknown): id is string {
  return typeof id === 'string' && TASK_ID_RE.test(id);
}

/**
 * Stable id for a TODO line without `[id]` (16 hex — accepted by todo.ts's
 * parser): todo.ts `stableTaskId(text, 0, salt)`, the id the loop's own backfill
 * gives the first line with this text (same workspace salt — todo.ts
 * `stableIdSalt`). Line-aware adoption uses `stableIdsForLines`.
 */
export function stableTaskIdForText(text: string, salt = ''): string {
  return stableTaskId(text.trim(), 0, salt);
}

/** Keep the last `max` bytes of `s` (UTF-8 safe). */
export function tailBytes(s: string, max = FINAL_MESSAGE_MAX_BYTES): string {
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= max) { return s; }
  let start = buf.length - max;
  // Skip UTF-8 continuation bytes so we never start mid-character.
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) { start++; }
  return buf.subarray(start).toString('utf8');
}

const SOURCES: readonly TaskSource[] = ['harness', 'office', 'todo', 'discord', 'email'];
const KNOWN_REASONS: readonly TaskReason[] = [
  'agent_done', 'forced_done', 'retries_exhausted', 'stranded', 'no_progress', 'provider_error',
  'reauth_required', 'rate_limited', 'cancelled_by_client', 'cancelled_by_office', 'loop_stopped', 'requeued',
];

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
}
function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}
function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function cloneTask(t: Task): Task {
  return {
    ...t,
    usage: t.usage ? { ...t.usage } : null,
    transitions: t.transitions.map((x) => ({ ...x })),
    ...(t.metadata !== undefined ? { metadata: JSON.parse(JSON.stringify(t.metadata)) } : {}),
  };
}

export class TaskRegistry {
  private readonly _recs = new Map<string, Rec>();
  /** idempotency key → {id, at}; Map insertion order = LRU order. */
  private readonly _idem = new Map<string, { id: string; at: number }>();
  /** Streaming assistant text per task until the `final` chunk (not persisted). */
  private readonly _msgBuf = new Map<string, string>();
  private _nextOrd = 1;
  private _nextEndOrd = 1;
  private _currentTaskId: string | null = null;
  private _timer: unknown = null;
  private _dirty = false;
  private _provider: string | null = null;
  private _model: string | null = null;

  private readonly _file: string | null;
  private readonly _clock: () => number;
  private readonly _timers: TimerApi;
  private readonly _debounceMs: number;
  private readonly _onTransition?: TaskRegistryOptions['onTransition'];
  private readonly _log: (m: string) => void;
  private readonly _maxAttempts: number;
  private readonly _maxNonTerminal: number;
  private readonly _maxTerminal: number;
  private readonly _idemMax: number;
  private readonly _idemTtl: number;
  private readonly _salt: string;
  private readonly _reserved?: (id: string) => boolean;

  constructor(opts: TaskRegistryOptions = {}) {
    const persist = opts.persist !== false;
    if (persist && !opts.file && !opts.root) { throw new Error('TaskRegistry: root (or file) required when persist is on'); }
    this._file = persist ? (opts.file ?? path.join(opts.root as string, '.autodev', 'harness', 'tasks.json')) : null;
    this._clock = opts.clock ?? Date.now;
    this._timers = opts.timers ?? {
      setTimeout: (fn, ms) => { const h = setTimeout(fn, ms); (h as { unref?: () => void }).unref?.(); return h; },
      clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    };
    this._debounceMs = opts.debounceMs ?? PERSIST_DEBOUNCE_MS;
    this._onTransition = opts.onTransition;
    this._log = opts.log ?? (() => {});
    this._maxAttempts = opts.maxAttempts ?? 3;
    this._maxNonTerminal = opts.limits?.maxNonTerminal ?? MAX_NON_TERMINAL;
    this._maxTerminal = opts.limits?.maxTerminal ?? MAX_TERMINAL;
    this._idemMax = opts.limits?.idempotencyMax ?? IDEMPOTENCY_MAX;
    this._idemTtl = opts.limits?.idempotencyTtlMs ?? IDEMPOTENCY_TTL_MS;
    this._salt = opts.idSalt ?? '';
    this._reserved = opts.reservedId;
    this._load();
  }

  // ── read side ─────────────────────────────────────────────────────────────

  get(id: string): Task | null {
    const r = this._recs.get(id);
    return r ? cloneTask(r.task) : null;
  }

  /** Like get() but throws task_not_found. */
  require(id: string): Task {
    const t = this.get(id);
    if (!t) { throw new HarnessError('task_not_found', `task ${id} not found`); }
    return t;
  }

  has(id: string): boolean { return this._recs.has(id); }

  /** The task the engine is currently working (last task_start), if any. */
  get currentTaskId(): string | null { return this._currentTaskId; }

  /** Number of `queued` tasks (AgentSnapshot.queue_depth). */
  queueDepth(): number {
    let n = 0;
    for (const r of this._recs.values()) { if (r.task.state === 'queued') { n++; } }
    return n;
  }

  counts(): { nonTerminal: number; terminal: number } {
    let nt = 0; let t = 0;
    for (const r of this._recs.values()) { if (isTerminal(r.task.state)) { t++; } else { nt++; } }
    return { nonTerminal: nt, terminal: t };
  }

  /** Non-terminal task with exactly this text (newest first, current task preferred). */
  findByText(text: string): Task | null {
    const r = this._findRecByText(text);
    return r ? cloneTask(r.task) : null;
  }

  /** Stable cursor paging over creation order. */
  list(q: ListQuery = {}): ListPage {
    const limit = Math.max(1, Math.min(LIST_MAX_LIMIT, Math.floor(q.limit ?? LIST_DEFAULT_LIMIT)));
    const order = q.order === 'desc' ? 'desc' : 'asc';
    let after: number | null = null;
    if (q.cursor) {
      const m = /^o([0-9]+)$/.exec(q.cursor);
      if (!m) { throw new HarnessError('bad_request', 'invalid cursor'); }
      after = Number(m[1]);
    }
    const states = q.state && q.state.length ? new Set(q.state) : null;
    if (states) {
      for (const s of states) { if (!isValidState(s)) { throw new HarnessError('bad_request', `unknown state ${String(s)}`); } }
    }
    const recs = [...this._recs.values()]
      .filter((r) => (!states || states.has(r.task.state)))
      .filter((r) => after === null || (order === 'asc' ? r.ord > after : r.ord < after))
      .sort((a, b) => (order === 'asc' ? a.ord - b.ord : b.ord - a.ord));
    const page = recs.slice(0, limit);
    const more = recs.length > limit;
    return {
      tasks: page.map((r) => cloneTask(r.task)),
      next_cursor: more && page.length ? `o${page[page.length - 1].ord}` : null,
    };
  }

  /** §3.3 result — throws task_not_found / invalid_state (not terminal). */
  result(id: string): TaskResult {
    const r = this._recs.get(id);
    if (!r) { throw new HarnessError('task_not_found', `task ${id} not found`); }
    if (!isTerminal(r.task.state)) {
      throw new HarnessError('invalid_state', `task ${id} is ${r.task.state}, not terminal`);
    }
    const task = cloneTask(r.task);
    return { task, final_message: task.final_message, usage: task.usage, error: r.internal.lastError };
  }

  /** Engine counters (copy). null when unknown. */
  internal(id: string): TaskInternal | null {
    const r = this._recs.get(id);
    return r ? { ...r.internal } : null;
  }

  /** Engine writes its counters here (G2). Returns the updated copy. */
  updateInternal(id: string, patch: Partial<TaskInternal>): TaskInternal {
    const r = this._recs.get(id);
    if (!r) { throw new HarnessError('task_not_found', `task ${id} not found`); }
    r.internal = { ...r.internal, ...patch };
    if (r.internal.lastMessage) { r.internal.lastMessage = tailBytes(r.internal.lastMessage); }
    this._schedule();
    return { ...r.internal };
  }

  /** True when the task is cancelled or a cancel is pending (tombstone check for pickNextTask). */
  isCancelled(id: string): boolean {
    const r = this._recs.get(id);
    return !!r && (r.task.state === 'cancelled' || r.internal.cancelRequested !== null);
  }

  /** Provider/model stamped onto tasks at task_start when the frame lacks them. */
  setProviderInfo(info: { provider?: string | null; model?: string | null }): void {
    if (info.provider !== undefined) { this._provider = info.provider; }
    if (info.model !== undefined) { this._model = info.model; }
  }

  // ── submit / deliver / cancel ────────────────────────────────────────────

  /**
   * Create a queued task. Idempotent by `idempotency_key` (LRU 2,000, 24 h) and
   * by explicit `id` (an existing id returns that task, created:false).
   * Throws bad_request / queue_full.
   */
  submit(input: SubmitInput): { task: Task; created: boolean } {
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!text) { throw new HarnessError('bad_request', 'text is required'); }
    if (!SOURCES.includes(input.source)) { throw new HarnessError('bad_request', `unknown source ${String(input.source)}`); }
    const priority: TaskPriority = input.priority ?? 'normal';
    if (priority !== 'normal' && priority !== 'high') { throw new HarnessError('bad_request', 'priority must be normal|high'); }
    if (input.metadata !== undefined) {
      if (!asObj(input.metadata)) { throw new HarnessError('bad_request', 'metadata must be an object'); }
      try { JSON.stringify(input.metadata); } catch { throw new HarnessError('bad_request', 'metadata must be JSON-serializable'); }
    }
    if (input.id !== undefined && !isValidTaskId(input.id)) {
      throw new HarnessError('bad_request', 'id must look like task-YYYY-MM-DD-hex6, a UUID or 16 hex');
    }
    const key = input.idempotency_key;
    if (key !== undefined && (typeof key !== 'string' || !key || key.length > 256)) {
      throw new HarnessError('bad_request', 'idempotency_key must be a 1-256 char string');
    }

    const now = this._clock();
    if (key) {
      this._pruneIdem(now);
      const hit = this._idem.get(key);
      if (hit) {
        const r = this._recs.get(hit.id);
        if (r) {
          this._idem.delete(key); this._idem.set(key, hit); // LRU touch (TTL from first use)
          return { task: cloneTask(r.task), created: false };
        }
        this._idem.delete(key);
      }
    }
    if (input.id && this._recs.has(input.id)) {
      const r = this._recs.get(input.id)!;
      if (key) { this._rememberKey(key, r.task.id, now); }
      return { task: cloneTask(r.task), created: false };
    }
    if (this.counts().nonTerminal >= this._maxNonTerminal) {
      throw new HarnessError('queue_full', `queue full (${this._maxNonTerminal} non-terminal tasks)`);
    }
    let id = input.id ?? shortId();
    while (this._recs.has(id)) { id = shortId(); }
    const rec = this._create({ id, text, source: input.source, priority, metadata: input.metadata, state: 'queued', cause: 'submitted' });
    if (key) { this._rememberKey(key, id, now); }
    return { task: cloneTask(rec.task), created: true };
  }

  /**
   * A task adopted from TODO.md (`source:'todo'`) whose real origin became known
   * later (the enqueuer reports office / discord / email / harness at delivery).
   * Only ever refines `todo`; returns whether it changed.
   */
  refineSource(id: string, source: TaskSource): boolean {
    const r = this._recs.get(id);
    if (!r || r.task.source !== 'todo' || source === 'todo' || !SOURCES.includes(source)) { return false; }
    r.task.source = source;
    r.task.updated_at = this._iso();
    this._schedule();
    return true;
  }

  /** Set `delivered_at` once (TodoTaskVerifier confirmed the line). Idempotent. */
  markDelivered(id: string, at?: string): Task {
    const r = this._recs.get(id);
    if (!r) { throw new HarnessError('task_not_found', `task ${id} not found`); }
    if (!r.task.delivered_at) {
      r.task.delivered_at = at ?? this._iso();
      r.task.updated_at = this._iso();
      this._schedule();
    }
    return cloneTask(r.task);
  }

  /**
   * Cancel. `queued` → cancelled immediately (pending:false). running /
   * waiting_input / retrying → records `cancelRequested` and returns
   * pending:true; the terminal `cancelled` transition happens when the engine's
   * finalizer reports it (applyLifecycle task_fail{reason:'cancelled'} /
   * task_cancelled, or `finalizeCancel`). Terminal → invalid_state.
   */
  cancel(id: string, reason: TaskReason = 'cancelled_by_client'): { task: Task; pending: boolean } {
    const r = this._recs.get(id);
    if (!r) { throw new HarnessError('task_not_found', `task ${id} not found`); }
    if (!(['cancelled_by_client', 'cancelled_by_office', 'loop_stopped'] as TaskReason[]).includes(reason)) {
      throw new HarnessError('bad_request', `invalid cancel reason ${reason}`);
    }
    if (isTerminal(r.task.state)) {
      throw new HarnessError('invalid_state', `task ${id} is already ${r.task.state}`);
    }
    if (r.task.state === 'queued') {
      this._apply(r, 'cancelled', { reason, cause: 'outcome' });
      return { task: cloneTask(r.task), pending: false };
    }
    if (r.internal.cancelRequested === null) {
      r.internal.cancelRequested = reason;
      this._schedule();
    }
    return { task: cloneTask(r.task), pending: true };
  }

  /**
   * Roll back a task the engine could not hand to the loop (submit → enqueue
   * failed). Removes the record and its idempotency key(s) without a transition;
   * the engine reports the failure itself. Only for a task still `queued` with no
   * history beyond its creation. Returns false when it was not discarded.
   */
  discard(id: string): boolean {
    const r = this._recs.get(id);
    if (!r || r.task.state !== 'queued' || r.task.transitions.length > 1) { return false; }
    this._recs.delete(id);
    this._msgBuf.delete(id);
    for (const [k, v] of [...this._idem]) { if (v.id === id) { this._idem.delete(k); } }
    this._schedule();
    return true;
  }

  /**
   * A14: a `queued` task whose TODO.md line is gone (the user deleted it, a
   * provider rewrote the file without it) can never be picked — close it as
   * `cancelled{cancelled_by_client}` (the line's owner removed it) so it does not
   * count against the non-terminal cap forever. The engine calls this only after
   * the line stayed missing for a grace period. Only `queued` is closed (a
   * running / retrying task is owned by the loop). Returns the task or null.
   */
  closeMissing(id: string): Task | null {
    const r = this._recs.get(id);
    if (!r || r.task.state !== 'queued') { return null; }
    const steps = this._apply(r, 'cancelled', { reason: 'cancelled_by_client', cause: 'outcome' });
    return steps ? cloneTask(r.task) : null;
  }

  /** Ids of every `queued` task (A14 reconciliation input). */
  queuedIds(): string[] {
    const out: string[] = [];
    for (const r of this._recs.values()) { if (r.task.state === 'queued') { out.push(r.task.id); } }
    return out;
  }

  /** Engine finalizer (§3.5 step 3): move a cancel-requested task to `cancelled`. */
  finalizeCancel(id: string, reason?: TaskReason): Task {
    const r = this._recs.get(id);
    if (!r) { throw new HarnessError('task_not_found', `task ${id} not found`); }
    if (r.task.state === 'cancelled') { return cloneTask(r.task); }
    const res = this._apply(r, 'cancelled', { reason: reason ?? r.internal.cancelRequested ?? 'cancelled_by_client', cause: 'outcome' });
    if (!res) { throw new HarnessError('invalid_state', `task ${id} is ${r.task.state}`); }
    return cloneTask(r.task);
  }

  // ── lifecycle frames (webhook.ts WebhookEvent + payload from _notifyWebhook) ──

  /**
   * Consume one engine lifecycle frame. Handles the current (text + optional
   * `task.id`) payloads and the additive ones (`task_done{verified,reason}`,
   * `task_fail{reason:'cancelled', cancel_reason?}`, `task_cancelled`,
   * top-level `task_id`/`taskId`). Unknown tasks are adopted with source 'todo'
   * (or `payload.source` when valid). Frames that do not concern a task
   * (agent_*, loop_*, task_output, …) return `{task:null, steps:[]}`.
   */
  applyLifecycle(type: string, payload: Record<string, unknown> = {}): ApplyResult {
    switch (type) {
      case 'task_start': return this._onTaskStart(payload);
      case 'task_done': return this._onTaskDone(payload);
      case 'task_fail': return this._onTaskFail(payload);
      case 'task_cancelled': return this._onCancelled(payload);
      case 'task_progress': return this._onProgress(payload);
      case 'task_checkin': return this._onCheckin(payload);
      case 'task_stranded': return this._onStranded(payload);
      case 'rate_limit': return this._onPause(payload, 'retrying', 'rate_limited');
      case 'reauth_required': return this._onPause(payload, 'queued', 'reauth_required');
      default: return { task: null, steps: [], ignored: `not a task frame: ${type}` };
    }
  }

  // ── normalized events (HookBus envelopes) ────────────────────────────────

  /**
   * Fold one envelope into its task: first/last seq, `usage`, the final
   * assistant `message`, and `prompt.requested/answered` (waiting_input).
   * `prompt.requested` with no task_id binds to the current running task.
   */
  applyEvent(ev: HarnessEvent): ApplyResult {
    let id = ev.task_id;
    if (!id && ev.type === 'prompt.requested') { id = this._currentTaskId; }
    if (!id) { return { task: null, steps: [], ignored: 'no task_id' }; }
    const r = this._recs.get(id);
    if (!r) { return { task: null, steps: [], ignored: `unknown task ${id}` }; }
    this._bumpSeq(r, ev.seq);
    const data = asObj(ev.data) ?? {};
    let steps: AppliedTransition[] = [];

    switch (ev.type) {
      case 'usage': {
        const input = num(data['input_tokens']) ?? 0;
        const output = num(data['output_tokens']) ?? 0;
        r.task.usage = {
          input_tokens: input,
          output_tokens: output,
          tokens: num(data['tokens']) ?? input + output,
          context_pct: num(data['context_pct']) ?? r.task.usage?.context_pct ?? 0,
        };
        r.task.updated_at = this._iso();
        // Usage streams with every provider event: mark dirty only — persisted
        // with the next state change or flush, never one tasks.json write each.
        this._dirty = true;
        return { task: cloneTask(r.task), steps };
      }
      case 'message': {
        const role = data['role'];
        if (role !== undefined && role !== 'assistant') { break; }
        const text = typeof data['text'] === 'string' ? data['text'] : '';
        const buf = tailBytes((this._msgBuf.get(id) ?? '') + text);
        if (data['final'] === true) {
          this._msgBuf.delete(id);
          if (buf) {
            // A final message tailed after the terminal frame still lands (and
            // a terminal task never keeps a second copy in lastMessage).
            if (isTerminal(r.task.state)) { r.task.final_message = buf; r.internal.lastMessage = null; this._trimOldMessages(); }
            else { r.internal.lastMessage = buf; }
            r.task.updated_at = this._iso();
          }
        } else {
          this._msgBuf.set(id, buf);
          this._dirty = true;
          return { task: cloneTask(r.task), steps };
        }
        break;
      }
      case 'prompt.requested': {
        const pid = str(data['prompt_id']);
        if (r.task.state === 'waiting_input') {
          if (pid) { r.task.pending_prompt_id = pid; r.task.updated_at = this._iso(); }
        } else {
          steps = this._drive(r, 'waiting_input', { cause: 'prompt' }) ?? [];
          if (steps.length && pid) { r.task.pending_prompt_id = pid; }
        }
        break;
      }
      case 'prompt.answered': {
        const pid = str(data['prompt_id']);
        if (r.task.state === 'waiting_input' && (!pid || !r.task.pending_prompt_id || pid === r.task.pending_prompt_id)) {
          steps = this._apply(r, 'running', { cause: 'answered' }) ?? [];
        }
        break;
      }
      default:
        // A pure seq bump (tool/turn/… events): mark dirty, persist with the next
        // real change or flush — never one tasks.json write per streamed event.
        this._dirty = true;
        return { task: cloneTask(r.task), steps };
    }
    this._schedule();
    return { task: cloneTask(r.task), steps };
  }

  // ── TODO.md adoption ─────────────────────────────────────────────────────

  /**
   * Adopt / reconcile `parseTodo()` output. Unknown `[ ]` → queued and `[~]` →
   * running (with `startup:true`: running → interrupted → queued{stranded}),
   * source 'todo'. Unknown `[x]` lines are history and are not adopted.
   * Known tasks: on startup a `[~]`/`[ ]` line whose task is still
   * running/waiting_input/retrying is interrupted → queued{stranded}; a `[x]`
   * line for a non-terminal task → succeeded{agent_done} (or cancelled when a
   * cancel was pending / the line says "(cancelled)").
   */
  adoptFromTodo(parsed: readonly TodoTask[], opts: { startup?: boolean; source?: TaskSource } = {}): AdoptResult {
    const out: AdoptResult = { adopted: [], reconciled: [], needsIdWriteBack: [] , skipped: 0 };
    const source = opts.source ?? 'todo';
    // Ids already spoken for in this file: explicit `[id]`s, and records matched by
    // an earlier line of this call (two identical id-less lines are two tasks).
    const claimed = new Set<string>(parsed.map((x) => x?.id).filter((x): x is string => !!x));
    // The id the loop's dispatch backfill would write for each line (todo.ts —
    // same function family as the loop's stableIdForLine).
    const lineIds = stableIdsForLines(parsed.filter((x) => !!x), { salt: this._salt, reserved: this._safeReserved() });
    let li = -1;
    for (const t of parsed) {
      if (!t) { continue; }
      li++;
      if (typeof t.text !== 'string' || !t.text.trim()) { continue; }
      let r = t.id ? this._recs.get(t.id) : undefined;
      const lineId = t.id ?? lineIds[li];
      if (!r && !t.id) {
        // ONE line → id mapping with the loop (round 2 #7): an id-less line is the
        // record of its stable id, never a record matched by text (whose id the
        // loop would not write at dispatch).
        r = this._recs.get(lineId);
        if (r && claimed.has(r.task.id)) { r = undefined; }
        claimed.add(lineId);
      }
      if (!r) {
        if (t.status === 'done') { continue; }
        if (this.counts().nonTerminal >= this._maxNonTerminal) { out.skipped++; continue; }
        const id = lineId;
        if (!t.id) { out.needsIdWriteBack.push({ line: t.line, id, text: t.text }); }
        if (t.status === 'in-progress') {
          const rec = this._create({ id, text: t.text, source, priority: 'normal', state: 'running', cause: 'picked' });
          if (opts.startup) { this._apply(rec, 'interrupted', { reason: 'stranded', cause: 'interrupted' }); }
          else { this._currentTaskId = rec.task.id; }
          out.adopted.push(cloneTask(rec.task));
        } else {
          const rec = this._create({ id, text: t.text, source, priority: 'normal', state: 'queued', cause: 'submitted' });
          out.adopted.push(cloneTask(rec.task));
        }
        continue;
      }
      if (!t.id) {
        out.needsIdWriteBack.push({ line: t.line, id: r.task.id, text: t.text });
      }
      const st = r.task.state;
      let changed = false;
      if (t.status === 'done' && !isTerminal(st)) {
        // Only the DATED forms markCancelled / moveTaskToFailed write count: a
        // hand-written `[x] text (cancelled)` is an ordinary completed task.
        const cancelled = r.internal.cancelRequested !== null || isCancelledLine(t);
        // A `[x] <date> … (failed: <reason>)` line (G17 `## Failed`) is a FAILURE, never a success.
        const failedM = cancelled || !isFailedLine(t) ? null : /\s\(failed:\s*([^)]*)\)\s*$/.exec(t.text);
        let steps: AppliedTransition[] | null;
        if (cancelled) {
          steps = this._apply(r, 'cancelled', { reason: r.internal.cancelRequested ?? 'cancelled_by_client', cause: 'outcome' });
        } else if (failedM) {
          const raw = failedM[1].trim();
          const reason: TaskReason = (KNOWN_REASONS as readonly string[]).includes(raw) ? raw as TaskReason : 'provider_error';
          r.internal.blocked = true;
          r.internal.pendingRetry = false;
          steps = this._drive(r, 'failed', { reason, cause: 'outcome' });
        } else {
          steps = this._drive(r, 'succeeded', { reason: 'agent_done', cause: 'outcome', verified: true });
        }
        changed = !!steps?.length;
      } else if (opts.startup && t.status !== 'done' && (st === 'running' || st === 'waiting_input' || st === 'retrying')) {
        changed = !!this._apply(r, 'interrupted', { reason: 'stranded', cause: 'interrupted' })?.length;
      }
      if (changed) { out.reconciled.push(cloneTask(r.task)); }
    }
    return out;
  }

  // ── persistence ──────────────────────────────────────────────────────────

  /** Write now (synchronous). Safe to call at shutdown; no-op when clean. */
  flush(): void {
    if (this._timer !== null) { this._timers.clearTimeout(this._timer); this._timer = null; }
    if (!this._dirty || !this._file) { this._dirty = false; return; }
    this._dirty = false;
    const recs = [...this._recs.values()].sort((a, b) => a.ord - b.ord);
    const data: PersistedFile = {
      v: 1,
      savedAt: this._iso(),
      nextOrd: this._nextOrd,
      // B2: persisted messages are capped at 8 KB (the in-memory copy keeps ≤32 KB).
      tasks: recs.map((r) => ({
        task: r.task.final_message && Buffer.byteLength(r.task.final_message, 'utf8') > PERSISTED_MESSAGE_MAX_BYTES
          ? { ...r.task, final_message: tailBytes(r.task.final_message, PERSISTED_MESSAGE_MAX_BYTES) } : r.task,
        internal: r.internal.lastMessage && Buffer.byteLength(r.internal.lastMessage, 'utf8') > PERSISTED_MESSAGE_MAX_BYTES
          ? { ...r.internal, lastMessage: tailBytes(r.internal.lastMessage, PERSISTED_MESSAGE_MAX_BYTES) } : r.internal,
        ord: r.ord, endOrd: r.endOrd,
      })),
      idempotency: [...this._idem.entries()].map(([k, v]) => [k, v.id, v.at]),
    };
    try {
      fs.mkdirSync(path.dirname(this._file), { recursive: true });
      const tmp = `${this._file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(tmp, this._file);
    } catch (e) {
      this._dirty = true; // retry on the next change / flush
      this._log(`harness registry: persist failed: ${(e as Error).message}`);
    }
  }

  /** Flush and stop the timer. */
  close(): void { this.flush(); }

  // ── internals ────────────────────────────────────────────────────────────

  private _iso(): string { return new Date(this._clock()).toISOString(); }

  private _schedule(): void {
    this._dirty = true;
    if (!this._file || this._timer !== null) { return; }
    this._timer = this._timers.setTimeout(() => { this._timer = null; this.flush(); }, this._debounceMs);
  }

  private _create(p: {
    id: string; text: string; source: TaskSource; priority: TaskPriority;
    metadata?: Record<string, unknown>; state: 'queued' | 'running'; cause: TransitionCause;
  }): Rec {
    const at = this._iso();
    const task: Task = {
      id: p.id,
      text: p.text,
      state: p.state,
      reason: null,
      verified: null,
      source: p.source,
      priority: p.priority,
      attempt: p.state === 'running' ? 1 : 0,
      max_attempts: this._maxAttempts,
      provider: p.state === 'running' ? this._provider : null,
      model: p.state === 'running' ? this._model : null,
      session_id: null,
      usage: null,
      pending_prompt_id: null,
      delivered_at: null,
      final_message: null,
      created_at: at,
      started_at: p.state === 'running' ? at : null,
      updated_at: at,
      finished_at: null,
      first_seq: null,
      last_seq: null,
      transitions: [{ to: p.state, at, cause: p.cause, seq: null, reason: null }],
      ...(p.metadata !== undefined ? { metadata: JSON.parse(JSON.stringify(p.metadata)) } : {}),
    };
    const rec: Rec = { task, internal: emptyInternal(), ord: this._nextOrd++, endOrd: 0 };
    this._recs.set(p.id, rec);
    this._emit(rec, [{ from: null, to: p.state, reason: null, cause: p.cause, at, attempt: task.attempt, index: 0 }]);
    this._schedule();
    return rec;
  }

  /** One state-machine step on a record; emits + schedules. null when rejected. */
  private _apply(
    r: Rec,
    to: TransitionTarget,
    o: { reason?: TaskReason | null; cause: TransitionCause; verified?: boolean },
  ): AppliedTransition[] | null {
    const res = transition(r.task, to, { ...o, at: this._iso() });
    if (!res.ok) { this._log(`harness registry: ${res.message}`); return null; }
    const wasTerminal = isTerminal(r.task.state);
    r.task = res.task;
    if (isTerminal(r.task.state) && !wasTerminal) {
      r.endOrd = this._nextEndOrd++;
      if (r.internal.lastMessage && !r.task.final_message) { r.task.final_message = r.internal.lastMessage; }
      r.internal.lastMessage = null; // B2: one copy (final_message), not two
      r.internal.cancelRequested = null;
      if (this._currentTaskId === r.task.id) { this._currentTaskId = null; }
      this._msgBuf.delete(r.task.id);
    } else if (!isTerminal(r.task.state) && wasTerminal) {
      // failed → queued{requeued}: a fresh outcome will be recorded.
      r.task.final_message = null;
      r.internal.lastMessage = null;
      r.endOrd = 0;
    }
    if (r.task.state === 'queued' && this._currentTaskId === r.task.id) { this._currentTaskId = null; }
    this._emit(r, res.steps);
    if (isTerminal(r.task.state)) { this._evictTerminal(); this._trimOldMessages(); }
    this._schedule();
    return res.steps;
  }

  /**
   * Reach `to`, hopping once through `running` when the direct edge is not in
   * the table (e.g. a task_done for a task still `queued` because the engine's
   * task_start never reached us, or a done/fail while `waiting_input`).
   */
  private _drive(
    r: Rec,
    to: TransitionTarget,
    o: { reason?: TaskReason | null; cause: TransitionCause; verified?: boolean },
  ): AppliedTransition[] | null {
    const st = r.task.state;
    // Dry run of the pure function (same defaults) decides whether the edge is direct.
    if (transition(r.task, to, { ...o, at: r.task.updated_at }).ok) { return this._apply(r, to, o); }
    if (st === 'failed' && (to === 'running')) {
      const a = this._apply(r, 'queued', { reason: 'requeued', cause: 'requeued' });
      const b = a ? this._apply(r, 'running', { cause: 'picked' }) : null;
      return a && b ? [...a, ...b] : null;
    }
    if (st === 'queued' || st === 'retrying' || st === 'waiting_input') {
      if (to === 'running') { return null; }
      const hopCause: TransitionCause = st === 'queued' ? 'picked' : st === 'retrying' ? 'retry' : 'outcome';
      const a = this._apply(r, 'running', { cause: hopCause });
      if (!a) { return null; }
      const b = this._apply(r, to, o);
      return b ? [...a, ...b] : a;
    }
    this._log(`harness registry: ignoring ${st} → ${to} for ${r.task.id}`);
    return null;
  }

  private _emit(r: Rec, steps: AppliedTransition[]): void {
    if (!this._onTransition) { return; }
    for (const s of steps) {
      let seq: number | null | void = null;
      try { seq = this._onTransition(cloneTask(r.task), { ...s }); } catch (e) {
        this._log(`harness registry: onTransition threw: ${(e as Error).message}`);
      }
      if (typeof seq === 'number' && Number.isFinite(seq)) {
        const entry = r.task.transitions[s.index];
        if (entry && entry.to === s.to && entry.seq === null) { entry.seq = seq; }
        this._bumpSeq(r, seq);
      }
    }
  }

  private _bumpSeq(r: Rec, seq: number): void {
    if (typeof seq !== 'number' || !Number.isFinite(seq)) { return; }
    if (r.task.first_seq === null || seq < r.task.first_seq) { r.task.first_seq = seq; }
    if (r.task.last_seq === null || seq > r.task.last_seq) { r.task.last_seq = seq; }
  }

  private _evictTerminal(): void {
    const term = [...this._recs.values()].filter((r) => isTerminal(r.task.state));
    if (term.length <= this._maxTerminal) { return; }
    term.sort((a, b) => a.endOrd - b.endOrd);
    for (const r of term.slice(0, term.length - this._maxTerminal)) {
      this._recs.delete(r.task.id);
      this._msgBuf.delete(r.task.id);
    }
  }

  private _safeReserved(): ((id: string) => boolean) | undefined {
    const f = this._reserved;
    if (!f) { return undefined; }
    return (id: string) => { try { return !!f(id); } catch { return false; } };
  }

  /**
   * B2 memory bound: only the FULL_MESSAGE_RECENT most recently finished tasks
   * keep their full ≤32 KB final_message in memory; older ones keep the 8 KB tail
   * (what tasks.json holds anyway).
   */
  private _trimOldMessages(): void {
    const term = [...this._recs.values()].filter((r) => isTerminal(r.task.state) && r.task.final_message);
    if (term.length <= FULL_MESSAGE_RECENT) { return; }
    term.sort((a, b) => b.endOrd - a.endOrd);
    for (const r of term.slice(FULL_MESSAGE_RECENT)) {
      const fm = r.task.final_message!;
      if (fm.length > PERSISTED_MESSAGE_MAX_BYTES / 4 && Buffer.byteLength(fm, 'utf8') > PERSISTED_MESSAGE_MAX_BYTES) {
        r.task.final_message = tailBytes(fm, PERSISTED_MESSAGE_MAX_BYTES);
      }
    }
  }

  private _rememberKey(key: string, id: string, now: number): void {
    this._idem.delete(key);
    this._idem.set(key, { id, at: now });
    while (this._idem.size > this._idemMax) {
      const oldest = this._idem.keys().next().value as string;
      this._idem.delete(oldest);
    }
    this._schedule();
  }

  private _pruneIdem(now: number): void {
    for (const [k, v] of this._idem) {
      if (now - v.at >= this._idemTtl) { this._idem.delete(k); }
    }
  }

  private _findRecByText(text: string): Rec | undefined {
    const t = text.trim();
    if (this._currentTaskId) {
      const cur = this._recs.get(this._currentTaskId);
      if (cur && cur.task.text === t && !isTerminal(cur.task.state)) { return cur; }
    }
    let best: Rec | undefined;
    for (const r of this._recs.values()) {
      if (r.task.text === t && !isTerminal(r.task.state) && (!best || r.ord > best.ord)) { best = r; }
    }
    return best;
  }

  /** Resolve the task a frame refers to; adopt when `adopt` and unknown. */
  private _resolve(payload: Record<string, unknown>, adopt: boolean): { rec: Rec | null; adopted: boolean } {
    const taskField = payload['task'];
    const tObj = asObj(taskField);
    const text = typeof taskField === 'string' ? taskField : str(tObj?.['text']);
    const id = str(tObj?.['id']) ?? str(payload['task_id']) ?? str(payload['taskId']);
    if (id && this._recs.has(id)) { return { rec: this._recs.get(id)!, adopted: false }; }
    if (!id && text) {
      const byText = this._findRecByText(text) ?? this._recs.get(stableTaskIdForText(text, this._salt));
      if (byText) { return { rec: byText, adopted: false }; }
    }
    if (!id && !text) {
      const cur = this._currentTaskId ? this._recs.get(this._currentTaskId) : undefined;
      return { rec: cur ?? null, adopted: false };
    }
    if (!adopt || !text) { return { rec: null, adopted: false }; }
    const newId = id ?? stableTaskIdForText(text, this._salt);
    const srcRaw = payload['source'];
    const source: TaskSource = typeof srcRaw === 'string' && (SOURCES as readonly string[]).includes(srcRaw) ? srcRaw as TaskSource : 'todo';
    const rec = this._create({ id: newId, text: text.trim(), source, priority: 'normal', state: 'queued', cause: 'submitted' });
    return { rec, adopted: true };
  }

  private _stampRunInfo(r: Rec, payload: Record<string, unknown>): void {
    r.task.provider = str(payload['provider']) ?? r.task.provider ?? this._provider;
    r.task.model = str(payload['model']) ?? r.task.model ?? this._model;
    r.task.session_id = str(payload['session_id']) ?? str(payload['sessionId']) ?? r.task.session_id;
  }

  private _onTaskStart(payload: Record<string, unknown>): ApplyResult {
    const { rec: r, adopted } = this._resolve(payload, true);
    if (!r) { return { task: null, steps: [], ignored: 'task_start without a task' }; }
    if (isFinal(r.task.state)) {
      return { task: cloneTask(r.task), steps: [], ignored: `task_start for ${r.task.state} task (tombstone)` };
    }
    this._currentTaskId = r.task.id;
    this._stampRunInfo(r, payload);
    let steps: AppliedTransition[] = [];
    const st = r.task.state;
    if (st === 'running' || st === 'waiting_input') {
      // WS-reconnect re-sync / watching an in-progress task: not a new dispatch.
      this._schedule();
      return { task: cloneTask(r.task), steps, ignored: 'already running', adopted };
    }
    if (st === 'queued') {
      // A fresh [ ] dispatch clears the engine's blocked / hard-fail state.
      r.internal.blocked = false;
      r.internal.hardFailAttempts = 0;
      r.internal.pendingRetry = false;
      steps = this._apply(r, 'running', { cause: 'picked' }) ?? [];
    } else if (st === 'retrying') {
      r.internal.pendingRetry = false;
      steps = this._apply(r, 'running', { cause: 'retry' }) ?? [];
    } else if (st === 'failed') {
      r.internal.blocked = false;
      steps = this._drive(r, 'running', { cause: 'picked' }) ?? [];
    }
    this._stampRunInfo(r, payload);
    return { task: cloneTask(r.task), steps, adopted };
  }

  private _onTaskDone(payload: Record<string, unknown>): ApplyResult {
    const { rec: r, adopted } = this._resolve(payload, true);
    if (!r) { return { task: null, steps: [], ignored: 'task_done without a task' }; }
    if (isTerminal(r.task.state) && r.task.state !== 'failed') {
      return { task: cloneTask(r.task), steps: [], ignored: `task_done for ${r.task.state} task` };
    }
    const verified = payload['verified'] === false || payload['reason'] === 'forced_done' ? false : true;
    r.internal.hardFailAttempts = 0;
    r.internal.pendingRetry = false;
    r.internal.blocked = false;
    let steps: AppliedTransition[];
    if (r.task.state === 'failed') {
      // The engine forced [x] on a blocked task: requeued → running → succeeded.
      const a = this._drive(r, 'running', { cause: 'picked' }) ?? [];
      steps = [...a, ...(this._apply(r, 'succeeded', { reason: verified ? 'agent_done' : 'forced_done', cause: 'outcome', verified }) ?? [])];
    } else {
      steps = this._drive(r, 'succeeded', { reason: verified ? 'agent_done' : 'forced_done', cause: 'outcome', verified }) ?? [];
    }
    return { task: cloneTask(r.task), steps, adopted };
  }

  private _cancelReasonOf(payload: Record<string, unknown>, r: Rec): TaskReason {
    for (const k of ['cancel_reason', 'reason_detail', 'detail', 'reason']) {
      const v = payload[k];
      if (v === 'cancelled_by_client' || v === 'cancelled_by_office' || v === 'loop_stopped') { return v; }
    }
    return r.internal.cancelRequested ?? 'cancelled_by_client';
  }

  private _onCancelled(payload: Record<string, unknown>): ApplyResult {
    const { rec: r } = this._resolve(payload, false);
    if (!r) { return { task: null, steps: [], ignored: 'cancel for unknown task' }; }
    if (isTerminal(r.task.state)) { return { task: cloneTask(r.task), steps: [], ignored: `already ${r.task.state}` }; }
    const steps = this._apply(r, 'cancelled', { reason: this._cancelReasonOf(payload, r), cause: 'outcome' }) ?? [];
    return { task: cloneTask(r.task), steps };
  }

  private _onTaskFail(payload: Record<string, unknown>): ApplyResult {
    const reasonRaw = str(payload['reason']);
    if (reasonRaw === 'cancelled' || reasonRaw === 'cancelled_by_client' || reasonRaw === 'cancelled_by_office') {
      return this._onCancelled(payload);
    }
    const { rec: r, adopted } = this._resolve(payload, true);
    if (!r) { return { task: null, steps: [], ignored: 'task_fail without a task' }; }
    if (isTerminal(r.task.state)) { return { task: cloneTask(r.task), steps: [], ignored: `already ${r.task.state}` }; }
    if (r.internal.cancelRequested !== null) {
      // The cancel won the race against the failure: report the cancel.
      const steps = this._apply(r, 'cancelled', { reason: r.internal.cancelRequested, cause: 'outcome' }) ?? [];
      return { task: cloneTask(r.task), steps };
    }
    let reason: TaskReason;
    if (reasonRaw && (KNOWN_REASONS as readonly string[]).includes(reasonRaw)) {
      reason = reasonRaw as TaskReason;
    } else if (reasonRaw) {
      // Provider hard-failure reason (watchdog / crash / …): exhausted when it was retried.
      reason = r.task.state === 'retrying' || r.internal.hardFailAttempts > 0 ? 'retries_exhausted' : 'provider_error';
    } else {
      reason = 'provider_error';
    }
    const err = str(payload['error']);
    r.internal.lastError = err ? err.slice(0, 4096) : r.internal.lastError;
    r.internal.blocked = true;
    r.internal.pendingRetry = false;
    const steps = this._drive(r, 'failed', { reason, cause: 'outcome' }) ?? [];
    return { task: cloneTask(r.task), steps, adopted };
  }

  private _onProgress(payload: Record<string, unknown>): ApplyResult {
    const note = str(payload['note']) ?? '';
    const isRetry = payload['retrying'] === true || /retry/i.test(note) || (str(payload['reason']) !== null && !payload['task']);
    if (!isRetry) { return { task: null, steps: [], ignored: 'progress counter' }; }
    const { rec: r } = this._resolve(payload, false);
    if (!r) { return { task: null, steps: [], ignored: 'retry for unknown task' }; }
    const m = /\((\d+)\s*\/\s*(\d+)\)/.exec(note);
    r.internal.hardFailAttempts = m ? Number(m[1]) : r.internal.hardFailAttempts + 1;
    r.internal.pendingRetry = true;
    const err = str(payload['reason']);
    if (err) { r.internal.lastError = err.slice(0, 4096); }
    if (r.task.state === 'retrying') { this._schedule(); return { task: cloneTask(r.task), steps: [] }; }
    const steps = this._drive(r, 'retrying', { reason: 'provider_error', cause: 'retry' }) ?? [];
    return { task: cloneTask(r.task), steps };
  }

  private _onCheckin(payload: Record<string, unknown>): ApplyResult {
    if (!(payload['timedOut'] === true && payload['retrying'] === true)) {
      return { task: null, steps: [], ignored: 'check-in' };
    }
    // TODO.md idle timeout with retryOnTimeout: the engine resets the line to [ ]
    // and re-picks it — a retry with no deliverable so far.
    const { rec: r } = this._resolve(payload, false);
    if (!r) { return { task: null, steps: [], ignored: 'check-in for unknown task' }; }
    if (r.task.state !== 'running') { return { task: cloneTask(r.task), steps: [], ignored: `check-in while ${r.task.state}` }; }
    const steps = this._apply(r, 'retrying', { reason: 'no_progress', cause: 'retry' }) ?? [];
    return { task: cloneTask(r.task), steps };
  }

  /**
   * The engine's stranded sweep reset a `[~]` line to `[ ]` (local-only frame,
   * never sent to the office): running / waiting_input / retrying →
   * interrupted → queued{stranded}. A task already queued is a no-op.
   */
  private _onStranded(payload: Record<string, unknown>): ApplyResult {
    const { rec: r } = this._resolve(payload, false);
    if (!r) { return { task: null, steps: [], ignored: 'stranded for unknown task' }; }
    const c = num(payload['count']);
    if (c !== null) { r.internal.strandCount = c; }
    const st = r.task.state;
    if (st !== 'running' && st !== 'waiting_input' && st !== 'retrying') {
      this._schedule();
      return { task: cloneTask(r.task), steps: [], ignored: `stranded while ${st}` };
    }
    const steps = this._apply(r, 'interrupted', { reason: 'stranded', cause: 'interrupted' }) ?? [];
    return { task: cloneTask(r.task), steps };
  }

  private _onPause(payload: Record<string, unknown>, to: 'retrying' | 'queued', reason: TaskReason): ApplyResult {
    const { rec: r } = this._resolve(payload, false);
    if (!r) { return { task: null, steps: [], ignored: `${reason} for unknown task` }; }
    // A WS-reconnect re-emit of the pause frame finds the task already paused.
    if (r.task.state !== 'running' && r.task.state !== 'waiting_input') {
      return { task: cloneTask(r.task), steps: [], ignored: `${reason} while ${r.task.state}` };
    }
    const steps = this._drive(r, to, { reason, cause: to === 'retrying' ? 'retry' : 'requeued' }) ?? [];
    return { task: cloneTask(r.task), steps };
  }

  private _load(): void {
    if (!this._file || !fs.existsSync(this._file)) { return; }
    let parsed: PersistedFile;
    try {
      parsed = JSON.parse(fs.readFileSync(this._file, 'utf8')) as PersistedFile;
      if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.tasks)) { throw new Error('bad shape'); }
    } catch (e) {
      try { fs.copyFileSync(this._file, `${this._file}.bad`); } catch { /* best effort */ }
      try { fs.unlinkSync(this._file); } catch { /* best effort */ }
      this._log(`harness registry: ${this._file} unreadable (${(e as Error).message}) — starting empty, kept .bad copy`);
      return;
    }
    let maxOrd = 0; let maxEnd = 0;
    for (const e of parsed.tasks) {
      const t = e?.task;
      if (!t || typeof t.id !== 'string' || !t.id || !isValidState(t.state) || typeof t.text !== 'string') { continue; }
      if (!Array.isArray(t.transitions)) { t.transitions = []; }
      t.transitions = pushTransitions([], t.transitions);
      const ord = typeof e.ord === 'number' ? e.ord : ++maxOrd;
      const endOrd = typeof e.endOrd === 'number' ? e.endOrd : 0;
      maxOrd = Math.max(maxOrd, ord); maxEnd = Math.max(maxEnd, endOrd);
      const internal = { ...emptyInternal(), ...(e.internal ?? {}) };
      if (isTerminal(t.state)) { internal.lastMessage = null; } // B2: final_message is the one copy
      this._recs.set(t.id, { task: t, internal, ord, endOrd });
    }
    this._nextOrd = Math.max(maxOrd + 1, typeof parsed.nextOrd === 'number' ? parsed.nextOrd : 1);
    this._nextEndOrd = maxEnd + 1;
    if (Array.isArray(parsed.idempotency)) {
      for (const row of parsed.idempotency) {
        if (Array.isArray(row) && typeof row[0] === 'string' && typeof row[1] === 'string' && typeof row[2] === 'number') {
          this._idem.set(row[0], { id: row[1], at: row[2] });
        }
      }
      while (this._idem.size > this._idemMax) { this._idem.delete(this._idem.keys().next().value as string); }
    }
    this._evictTerminal();
    this._trimOldMessages();
  }
}
