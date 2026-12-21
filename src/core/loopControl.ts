// ---------------------------------------------------------------------------
// LoopControl — the programmatic seam over TaskLoopRunner (docs/HARNESS-API-PLAN.md
// §3.4, §5 items 2-3). The harness HTTP/stdio servers, the office WS poller and
// tests drive the loop ONLY through this surface:
//
//   enqueue  → TODO.md append (idempotent by id) → TodoTaskVerifier.track → wake
//   steer    → TaskLoopRunner._handleSteer (queue) or the cancel invariant
//              with {resume:true} (interrupt)
//   cancel   → tombstone + line rewrite (queued) or the cancel invariant (running)
//   command  → TaskLoopRunner._handleCommand (/restart /clear /retry /resume /cancel)
//   snapshot → loop state for GET /v1/agent
//   onLifecycle / onDelivered / onSteerAccepted / onSteerDelivered → local listeners that fire with
//              or without an office binding (G5, G14)
//
// `TaskEnqueuer` is the ONE enqueue body: it used to live inline in
// WebSocketPoller (user_message → appendIfAbsent → verifier.track → ack → wake).
// It now owns the TodoTaskVerifier, so the durability check runs without an
// office too. The office task_ack is sent from the verifier's sendAck at exactly
// the same moment as before (the ack sink is the poller's _sendTaskAck).
// ---------------------------------------------------------------------------

import { parseTodo, shortId, isValidTaskId } from '../todo';
import { todoWriter } from '../todoWriteManager';
import { TodoTaskVerifier, TodoState } from '../todoTaskVerifier';
import type { SteerReceipt } from '../harness/types';
import { saveTaskGitSpec, type StoredGitSpec } from '../git/prFlow';

export type EnqueuePriority = 'normal' | 'high';
export type EnqueueSource = 'harness' | 'office' | 'todo' | 'discord' | 'email';

export interface EnqueueOptions {
  /** Task id to use (must be a TODO.md-recognised id); minted when absent. */
  id?: string;
  /** `high` inserts before the first `[ ]` line (picked next). Default `normal`. */
  priority?: EnqueuePriority;
  /** Who submitted it (informational; carried on the delivered event). */
  source?: EnqueueSource;
  /** Office DB task id to ack (task_ack) once the line is durable. Office path only. */
  dbTaskId?: string;
  /**
   * Validated office git spec (PR mode, `metadata.git`). Persisted to
   * `.autodev/pr/specs.json` keyed by the task id BEFORE the line is written, so
   * the loop never picks the task without it (and it survives a restart).
   * `{invalid}` = the office sent a spec that failed validation: the loop fails
   * the task with `prError` rather than running it outside PR mode.
   */
  git?: StoredGitSpec;
}

export interface EnqueueResult {
  id: string;
  /** False when a line with this id already existed (idempotent re-submit). */
  appended: boolean;
}

/** Fired when TodoTaskVerifier confirms a tracked line (the future `task.delivered`). */
export interface TaskDeliveredEvent {
  id: string;
  how: 'present' | 'done';
  source: EnqueueSource;
  delivered_at: string;
}

export type LifecycleListener = (type: string, payload: Record<string, unknown>) => void;
export type DeliveredListener = (ev: TaskDeliveredEvent) => void;
/**
 * `delivery:'dropped'` (+ `reason`) = a steer held / buffered for a task that was
 * cancelled, failed or finished before the steer could reach it.
 */
export type SteerDeliveredListener = (ev: { id: string; mode: 'queue' | 'interrupt'; delivery: SteerReceipt['delivery'] | 'dropped'; task_id: string | null; reason?: string }) => void;
/** Fired when the loop accepted a steer (before it is delivered) — the `steer.accepted` event. */
export type SteerAcceptedListener = (ev: { id: string; mode: 'queue' | 'interrupt'; delivery: SteerReceipt['delivery']; task_id: string | null }) => void;

export interface SteerOptions {
  mode?: 'queue' | 'interrupt';
  /** Task the steer targets. `interrupt` only interrupts when this is the running task. */
  taskId?: string;
  /** Steer id (dedup key); minted when absent. */
  id?: string;
  /** Called once the steer is delivered (same moment as the steer-delivered event). */
  onDelivered?: () => void;
}

export type CancelState = 'cancelling' | 'cancelled' | 'not_found' | 'terminal';

export interface CancelResult {
  id: string;
  /**
   * `cancelling` — the running turn is being stopped; `done` resolves after the
   * finalizer rewrote the line and emitted the lifecycle event.
   * `cancelled` — a queued line was rewritten (done already resolved).
   * `terminal` — the task already finished; nothing changed.
   * `not_found` — no such task line.
   */
  state: CancelState;
  done: Promise<void>;
}

export interface LoopSnapshot {
  loop_state: 'idle' | 'running' | 'paused' | 'stopping';
  current_task_id: string | null;
  current_task_text: string | null;
  turn_id: string | null;
  /** Open (`[ ]`) lines in TODO.md. */
  queue_depth: number;
  provider: string | null;
  model: string | null;
  office_bound: boolean;
}

/** The public control surface TaskLoopRunner implements. */
export interface LoopControl {
  enqueue(text: string, opts?: EnqueueOptions): Promise<EnqueueResult>;
  steer(text: string, opts?: SteerOptions): Promise<SteerReceipt>;
  cancel(taskId: string, opts?: { reason?: string }): Promise<CancelResult>;
  cancelCurrent(reason?: string): Promise<CancelResult | null>;
  command(name: string): boolean;
  snapshot(): LoopSnapshot;
  isCancelled(taskId: string | undefined): boolean;
  /**
   * Ids an id-less TODO line must never be given (cancelled, archived, finished
   * tasks) — the reservation of THE line → id mapping, shared by the loop's
   * dispatch backfill and the harness registry / engine. Optional: absent →
   * isCancelled.
   */
  isReservedId?(id: string): boolean;
  /**
   * A task reached a terminal state outside the loop's own lifecycle frames
   * (e.g. the harness registry closed a queued task whose TODO.md line was
   * removed): drop the steers held for it (steer.delivered{delivery:'dropped',
   * reason}). `reason` is `task_succeeded` | `task_cancelled` | `task_failed`;
   * for anything but `task_succeeded` turn-boundary steers aimed at the task
   * are dropped too. Idempotent. Optional for test doubles.
   */
  dropSteersFor?(taskId: string, reason: string): void;
  onLifecycle(listener: LifecycleListener): () => void;
  onDelivered(listener: DeliveredListener): () => void;
  onSteerDelivered(listener: SteerDeliveredListener): () => void;
  onSteerAccepted(listener: SteerAcceptedListener): () => void;
}

export interface TaskEnqueuerOptions {
  /** Current TODO.md path ('' when unknown — enqueue then rejects). */
  getTodoPath: () => string;
  /** Wake the loop's idle sleep (new / re-appended work). */
  onWake?: () => void;
  /** After a successful enqueue (`appended` false = the id was already in TODO.md). */
  onEnqueued?: (id: string, appended: boolean, source: string) => void;
  /** Verifier poll interval (default 10s) and confirmation ticks (default 2). */
  intervalMs?: number;
  confirmTicks?: number;
  log?: (msg: string) => void;
  /** Workspace root — where a task's git spec is persisted (`.autodev/pr/specs.json`). */
  getWorkspaceRoot?: () => string | undefined;
}

/** Cap on the per-id bookkeeping kept alongside the verifier (plan §6). */
const MAX_TRACKED_META = 2000;

/**
 * The single enqueue body + its durability verifier. One per TaskLoopRunner;
 * WebSocketPoller gets it injected (and builds a private one only when used
 * standalone).
 */
export class TaskEnqueuer {
  private readonly _verifier: TodoTaskVerifier;
  private _ackSink: ((dbTaskId: string) => void) | null = null;
  /** Per-id metadata for tracked lines (priority for re-insert, source for the event). */
  private readonly _meta = new Map<string, { high: boolean; source: EnqueueSource }>();
  private readonly _delivered = new Set<DeliveredListener>();

  constructor(private readonly _opts: TaskEnqueuerOptions) {
    this._verifier = new TodoTaskVerifier({
      intervalMs: _opts.intervalMs,
      confirmTicks: _opts.confirmTicks,
      readState: (): TodoState => {
        const present = new Set<string>();
        const done = new Set<string>();
        const p = this._opts.getTodoPath();
        if (p) {
          for (const t of parseTodo(p)) {
            if (!t.id) { continue; }
            (t.status === 'done' ? done : present).add(t.id);
          }
        }
        return { present, done };
      },
      appendIfAbsent: (id, payload) => this._write(id, payload, !!this._meta.get(id)?.high).then(() => undefined),
      sendAck: (dbTaskId) => { try { this._ackSink?.(dbTaskId); } catch { /* sink owns its errors */ } },
      onReappended: () => this._opts.onWake?.(),
      onConfirmed: (id, how) => this._confirmed(id, how),
      log: (m) => this._opts.log?.(m),
    });
  }

  /** Route deferred office acks (WebSocketPoller._sendTaskAck); null to detach. */
  setAckSink(sink: ((dbTaskId: string) => void) | null): void { this._ackSink = sink; }

  /** Is a line with this id still awaiting durable confirmation? */
  isTracking(id: string): boolean { return this._verifier.has(id); }

  /**
   * Stop delivering `id` (it was cancelled while still being verified): the
   * verifier never re-appends it again. `ack:true` sends its deferred office ack
   * now (the office learns the outcome from the cancel frame, not a redelivery).
   */
  forget(id: string, opts: { ack?: boolean } = {}): void {
    if (!this._verifier.has(id)) { return; }
    this._verifier.forget(id, { ack: !!opts.ack });
    this._meta.delete(id);
  }

  /** Number of lines awaiting confirmation. */
  get trackedCount(): number { return this._verifier.size; }

  /** One verification pass now (tests / deterministic drivers). */
  tick(): void { this._verifier.tick(); }

  onDelivered(listener: DeliveredListener): () => void {
    this._delivered.add(listener);
    return () => { this._delivered.delete(listener); };
  }

  /**
   * Append (or, for `priority:'high'`, insert at the head) a task line —
   * idempotent by id — register it with the verifier and wake the loop. Resolves
   * once the line is written. Rejects on an empty text, an unknown TODO path, an
   * id the parser would not recognise, or a write failure.
   */
  async enqueue(text: string, opts: EnqueueOptions = {}): Promise<EnqueueResult> {
    const todoPath = this._opts.getTodoPath();
    if (!todoPath) { throw new Error('todoPath is empty'); }
    const clean = String(text ?? '').replace(/\r\n|\r|\n/g, ' ').trim();
    if (!clean) { throw new Error('task text is empty'); }
    const id = opts.id ?? shortId();
    if (!isValidTaskId(id)) { throw new Error(`invalid task id "${id}" (use task-YYYY-MM-DD-hex6, a UUID or 16 hex)`); }
    const high = opts.priority === 'high';
    let existed = false;
    try { existed = parseTodo(todoPath).some(t => t.id === id); } catch { /* treat as new */ }
    if (opts.git) {
      const root = this._opts.getWorkspaceRoot?.();
      if (!root) { throw new Error('cannot persist the task git spec: workspace root unknown'); }
      saveTaskGitSpec(root, id, opts.git);
    }
    await this._write(id, clean, high);
    this._meta.delete(id);
    this._meta.set(id, { high, source: opts.source ?? 'harness' });
    while (this._meta.size > MAX_TRACKED_META) {
      const oldest = this._meta.keys().next().value as string | undefined;
      if (oldest === undefined) { break; }
      this._meta.delete(oldest);
    }
    this._verifier.track(id, clean, opts.dbTaskId);
    try { this._opts.onEnqueued?.(id, !existed, opts.source ?? 'harness'); } catch { /* listener */ }
    this._opts.onWake?.();
    return { id, appended: !existed };
  }

  /** Stop polling and forget every tracked line (loop teardown). */
  stop(): void {
    this._verifier.stop();
    this._meta.clear();
  }

  private _write(id: string, text: string, high: boolean): Promise<string> {
    const p = this._opts.getTodoPath();
    return high ? todoWriter.insertAtHeadIfAbsent(p, text, id) : todoWriter.appendIfAbsent(p, text, id);
  }

  private _confirmed(id: string, how: 'present' | 'done'): void {
    const meta = this._meta.get(id);
    this._meta.delete(id);
    const ev: TaskDeliveredEvent = { id, how, source: meta?.source ?? 'harness', delivered_at: new Date().toISOString() };
    for (const l of [...this._delivered]) {
      try { l(ev); } catch (err) { this._opts.log?.(`task delivered listener threw: ${err}`); }
    }
  }
}
