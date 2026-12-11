// ---------------------------------------------------------------------------
// HarnessEngine — the glue that makes the HookBus + TaskRegistry live inside a
// loop process (docs/HARNESS-API-PLAN.md §3.4, §3.5, §4, §4.5, §6).
//
// One engine per running loop (TaskLoopRunner.start creates it before the
// provider starts and closes it when the loop ends; the shutdown path closes it
// too). Transports (`harness serve`, stdio, the SDK) only ATTACH to it:
//
//   runner.harness → { engine, bus, registry, control }
//
// Wiring (all in-process, no polling except the TODO watcher's fallback):
//   LoopControl.onLifecycle ─► bus.lifecycle ─► bus.onLifecycle ─► registry.applyLifecycle
//   registry onTransition   ─► bus.publish('task.state') → seq stamped back into the task
//   bus envelopes (tap)     ─► registry.applyEvent (usage / final message / prompts)
//   onDelivered             ─► registry.markDelivered + `task.delivered`
//   onSteerAccepted/Delivered ─► `steer.accepted` / `steer.delivered`
//   loop _setState          ─► refreshAgentState → bus.setAgentState (`agent.state`, idle re-emit by the bus)
//   loop _beginTurn/_endTurn ─► beginTurn/endTurn → bus.setCurrentTurn (turn.started / turn.ended
//                               + the ONE writer of .autodev/current-turn.json)
//   TODO.md watcher         ─► `todo.updated` (debounced 500 ms, diff only, bounded)
//                               + A14: a `queued` task whose line stays gone for
//                               MISSING_LINE_GRACE_MS is closed (cancelled)
//
// The engine never writes TODO.md: id-less lines are adopted in memory under the
// workspace-salted stable id (todo.ts stableIdSalt / stableIdsForLines) and the
// loop writes that same id into the line when it dispatches it (B1, A2).
//
// Nothing here sends anything to the office: with nobody attached, the loop
// behaves exactly as before (plus `.autodev/harness/tasks.json`).
// Kill switch: AUTODEV_HARNESS_ENGINE=0 (the loop then runs without an engine,
// and with the pre-1.5 TODO.md behaviour: no id write-back, no `## Failed` move,
// random A2A task ids — see taskLoop.ts `_harnessOn`, webhook.ts).
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as path from 'path';
import { HookBus, type HookBusOptions, type TurnContext } from '../core/hookBus';
import { onShutdown } from '../core/shutdown';
import type { CancelResult, LoopControl, TaskDeliveredEvent } from '../core/loopControl';
import { isCancelledLine, isFailedLine, parseTodo, stableIdSalt, stableIdsForLines, type Task as TodoTask } from '../todo';
import { CLI_VERSION } from '../version';
import {
  HarnessError, TaskRegistry,
  type AdoptResult, type TaskInternal, type TaskRegistryOptions,
} from './registry';
import type {
  AgentSnapshot, HarnessEvent, Liveness, LoopState, Task, TaskPriority, TaskReason,
  TaskSource, TaskUsage, TurnOutcome,
} from './types';

export const HARNESS_ENGINE_ENV = 'AUTODEV_HARNESS_ENGINE';
export const ENGINE_HEARTBEAT_MS = 5_000;
export const TODO_WATCH_DEBOUNCE_MS = 500;
export const TODO_WATCH_POLL_MS = 2_000;
/** `todo.updated` caps (§6): items / removed ids per event, text per item. */
export const TODO_EVENT_MAX_ITEMS = 200;
export const TODO_EVENT_TEXT_MAX = 500;
/** Lines tracked by the TODO diff (a huge TODO.md is diffed on its first N lines). */
export const TODO_TRACK_MAX = 5_000;
/**
 * A14: a `queued` registry task whose TODO.md line stayed missing this long is
 * closed (`cancelled{cancelled_by_client}`). Longer than the enqueue verifier's
 * clobber-repair cycle (10 s) so a line a provider briefly clobbered is not lost.
 */
export const MISSING_LINE_GRACE_MS = 60_000;
/** How often the poll timer re-checks missing lines while any are pending. */
export const MISSING_LINE_CHECK_MS = 10_000;

/** False when AUTODEV_HARNESS_ENGINE is `0`/`false`/`off`. */
export function harnessEngineEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = String(env[HARNESS_ENGINE_ENV] ?? '').trim().toLowerCase();
  return !(v === '0' || v === 'false' || v === 'off' || v === 'no');
}

/** The loop's own state, as the engine needs it (supplied by TaskLoopRunner). */
export interface EngineLoopView {
  /** TaskLoopRunner state: idle (stopped) | running | paused | stopping. */
  state: LoopState;
  current_task_id: string | null;
}

export interface HarnessEngineOptions {
  root: string;
  control: LoopControl;
  /** Current TODO.md path ('' = unknown). */
  todoPath: () => string;
  /** Runner state + current task (default: control.snapshot()). */
  loopView?: () => EngineLoopView;
  provider?: () => string | null;
  model?: () => string | null;
  officeBound?: () => boolean;
  /** settings.maxTaskAttempts (registry `max_attempts`). */
  maxAttempts?: number;
  log?: (msg: string) => void;
  /** Bus options (used only when this engine creates the root's bus). */
  bus?: HookBusOptions;
  /** Registry overrides (tests). `root`/`onTransition` are owned by the engine. */
  registry?: Omit<TaskRegistryOptions, 'root' | 'onTransition'>;
  /** TODO.md watcher. `false` disables it. */
  todoWatch?: false | { debounceMs?: number; pollMs?: number };
  heartbeatMs?: number;
  /** Register a step with core/shutdown.ts that closes the engine. Default true. */
  registerShutdown?: boolean;
  clock?: () => number;
}

/** What a transport attaches to. */
export interface HarnessHandle {
  engine: HarnessEngine;
  bus: HookBus;
  registry: TaskRegistry;
  control: LoopControl;
}

export interface EngineSubmitInput {
  text: string;
  id?: string;
  idempotency_key?: string;
  priority?: TaskPriority;
  metadata?: Record<string, unknown>;
  /** Default 'harness'. */
  source?: TaskSource;
}

export interface EngineCancelResult {
  task: Task;
  /** True while a running turn is being stopped (`done` resolves when it is final). */
  pending: boolean;
  /** The loop's answer (cancelling | cancelled | terminal | not_found). */
  loop: CancelResult['state'];
  /** Resolves with the task once the cancel is final in the loop (and the registry). */
  done: Promise<Task | null>;
}

/** §4.3 plus engine extras. */
export type EngineSnapshot = AgentSnapshot & {
  turn_id: string | null;
  heartbeat_at: string;
  heartbeat_age_ms: number;
  cursor: string;
};

type MirrorField = 'hardFailAttempts' | 'strandCount' | 'noProgressCount' | 'loopAttempts' | 'blocked' | 'pendingRetry';

/**
 * A Map whose set/delete are reported to `hook` (G2 write-through mirror of the
 * loop's per-task counters into the registry). `clear()` is NOT mirrored: the
 * loop clears its in-memory maps at start, the registry keeps the persisted values.
 */
export class MirroredMap extends Map<string, number> {
  constructor(private readonly _hook: (key: string, value: number | undefined) => void) { super(); }
  override set(key: string, value: number): this {
    super.set(key, value);
    if (this._hook) { try { this._hook(key, value); } catch { /* mirror must never break the loop */ } }
    return this;
  }
  override delete(key: string): boolean {
    const had = super.delete(key);
    if (had && this._hook) { try { this._hook(key, undefined); } catch { /* ignore */ } }
    return had;
  }
}

/** Set counterpart of MirroredMap (add → true, delete → false). */
export class MirroredSet extends Set<string> {
  constructor(private readonly _hook: (key: string, present: boolean) => void) { super(); }
  override add(key: string): this {
    const had = super.has(key);
    super.add(key);
    if (!had && this._hook) { try { this._hook(key, true); } catch { /* ignore */ } }
    return this;
  }
  override delete(key: string): boolean {
    const had = super.delete(key);
    if (had && this._hook) { try { this._hook(key, false); } catch { /* ignore */ } }
    return had;
  }
}

interface TodoItem { id: string; text: string; state: 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled' }

function todoState(t: TodoTask): TodoItem['state'] {
  if (t.status === 'done') {
    // `## Failed` / `(cancelled)` lines are terminal but not completed work.
    if (isFailedLine(t)) { return 'failed'; }
    if (isCancelledLine(t)) { return 'cancelled'; }
    return 'completed';
  }
  return t.status === 'in-progress' ? 'in_progress' : 'pending';
}

function errMsg(e: unknown): string { return e instanceof Error ? e.message : String(e); }

export class HarnessEngine {
  private static readonly _byRoot = new Map<string, HarnessEngine>();

  /** The open engine of `root` in this process, if any. */
  static get(root: string): HarnessEngine | undefined {
    return HarnessEngine._byRoot.get(path.resolve(root));
  }

  readonly root: string;
  readonly bus: HookBus;
  readonly registry: TaskRegistry;
  readonly control: LoopControl;
  readonly startedAt: string;

  private readonly _o: HarnessEngineOptions;
  private readonly _clock: () => number;
  private readonly _log: (m: string) => void;
  private readonly _ownsBus: boolean;
  private readonly _unsubs: Array<() => void> = [];
  private readonly _inflight = new Map<string, Promise<{ task: Task; created: boolean }>>();
  private _closed = false;
  private _beatAt: number;
  private _beatTimer: ReturnType<typeof setInterval> | null = null;
  private _lastUsage: TaskUsage | null = null;
  private _unregisterShutdown: (() => void) | null = null;
  // TODO watcher
  private _todoSnap = new Map<string, TodoItem>();
  private _todoWatcher: fs.FSWatcher | null = null;
  private _todoPoll: ReturnType<typeof setInterval> | null = null;
  private _todoTimer: ReturnType<typeof setTimeout> | null = null;
  private _todoStat = '';
  /** Workspace stable-id salt (todo.ts stableIdSalt) — shared with the loop's backfill. */
  private readonly _salt: string;
  /** A14: queued task id → first time its TODO.md line was seen missing. Bounded by the registry. */
  private readonly _missingSince = new Map<string, number>();
  private _lastMissingCheck = 0;
  /** A14 grace (ms) before a queued task whose line is gone is closed (tunable for tests). */
  missingLineGraceMs = MISSING_LINE_GRACE_MS;

  constructor(opts: HarnessEngineOptions) {
    this._o = opts;
    this.root = path.resolve(opts.root);
    this.control = opts.control;
    this._clock = opts.clock ?? Date.now;
    this._log = opts.log ?? (() => {});
    this.startedAt = new Date(this._clock()).toISOString();
    this._beatAt = this._clock();

    // A previous engine of this root (a restart inside one process) is retired.
    HarnessEngine._byRoot.get(this.root)?.close();

    let salt = '';
    try { salt = stableIdSalt(this.root); } catch { salt = ''; }
    this._salt = salt;

    this._ownsBus = !HookBus.get(this.root);
    this.bus = HookBus.forRoot(this.root, { provider: opts.provider?.() ?? null, ...(opts.bus ?? {}) });
    this.registry = new TaskRegistry({
      maxAttempts: opts.maxAttempts,
      idSalt: this._salt,
      // Same reserved ids as the loop's dispatch backfill (round 2 #7).
      reservedId: (id) => this._isReserved(id),
      log: (m) => this._log(m),
      ...(opts.registry ?? {}),
      root: this.root,
      onTransition: (task, step) => {
        const data: Record<string, unknown> = {
          from: step.from, to: step.to, reason: step.reason, attempt: step.attempt, cause: step.cause,
        };
        if (step.verified !== undefined) { data['verified'] = step.verified; }
        // EVERY terminal transition drops the steers held for the task — also
        // ones the loop never reports (closeMissing: a queued line removed
        // outside the loop). Deferred: we are inside the registry's emit.
        if (step.to === 'succeeded' || step.to === 'failed' || step.to === 'cancelled') {
          const reason = step.to === 'succeeded' ? 'task_succeeded' : step.to === 'cancelled' ? 'task_cancelled' : 'task_failed';
          const id = task.id;
          queueMicrotask(() => {
            try { this.control.dropSteersFor?.(id, reason); } catch (e) { this._log(`harness: dropSteersFor ${id} failed: ${errMsg(e)}`); }
          });
        }
        if (this.bus.closed) { return null; }
        try { return this.bus.publish('task.state', task.id, data).seq; } catch { return null; }
      },
    });
    this.registry.setProviderInfo({ provider: opts.provider?.() ?? null, model: opts.model?.() ?? null });

    // lifecycle: loop → bus → registry
    this._unsubs.push(this.control.onLifecycle((type, payload) => { this.bus.lifecycle(type, payload); }));
    this._unsubs.push(this.bus.onLifecycle((type, payload) => {
      try { this.registry.applyLifecycle(type, payload); } catch (e) { this._log(`harness: registry lifecycle ${type} failed: ${errMsg(e)}`); }
    }));
    // envelopes → registry (usage / final message / prompts) + latest usage
    this._unsubs.push(this.bus.onEvent((ev) => this._onEvent(ev)));
    // delivery + steers
    this._unsubs.push(this.control.onDelivered((ev) => this._onDelivered(ev)));
    this._unsubs.push(this.control.onSteerAccepted((ev) => {
      this._publish('steer.accepted', ev.task_id, { steer_id: ev.id, mode: ev.mode, delivery: ev.delivery });
    }));
    this._unsubs.push(this.control.onSteerDelivered((ev) => {
      this._publish('steer.delivered', ev.task_id, { steer_id: ev.id, mode: ev.mode, delivery: ev.delivery, ...(ev.reason ? { reason: ev.reason } : {}) });
    }));

    const hb = opts.heartbeatMs ?? ENGINE_HEARTBEAT_MS;
    this._beatTimer = setInterval(() => { this._beatAt = this._clock(); }, hb);
    this._beatTimer.unref?.();

    if (opts.todoWatch !== false) { this._startTodoWatch(); }
    if (opts.registerShutdown !== false) {
      this._unregisterShutdown = onShutdown('harness engine', () => { this.close(); });
    }
    HarnessEngine._byRoot.set(this.root, this);
  }

  get closed(): boolean { return this._closed; }

  /** What a transport attaches to. */
  get handle(): HarnessHandle {
    return { engine: this, bus: this.bus, registry: this.registry, control: this.control };
  }

  // ── startup adoption ─────────────────────────────────────────────────────

  /**
   * Adopt / reconcile TODO.md into the registry (`startup:true` at loop start:
   * a `[~]` line is stranded → interrupted → queued). Id-less lines are adopted
   * IN MEMORY with the SAME stable id the loop's dispatch backfill will give them
   * (todo.ts `stableIdsForLines`, same workspace salt). Nothing is written to
   * TODO.md here (B1): the loop writes a line's id back when it dispatches it.
   */
  async adoptTodo(opts: { startup?: boolean } = {}): Promise<AdoptResult | null> {
    const p = this._o.todoPath();
    if (!p || this._closed) { return null; }
    let res: AdoptResult;
    try { res = this.registry.adoptFromTodo(parseTodo(p), { startup: !!opts.startup }); }
    catch (e) { this._log(`harness: TODO adoption failed: ${errMsg(e)}`); return null; }
    if (res.adopted.length || res.reconciled.length) {
      this._log(`harness: adopted ${res.adopted.length} task(s) from TODO.md${res.reconciled.length ? `, reconciled ${res.reconciled.length}` : ''}`);
    }
    const snap = this._todoItems(p);
    this._todoSnap = snap.items;
    this._reconcileMissing(snap.present);
    return res;
  }

  // ── submit / cancel ──────────────────────────────────────────────────────

  /**
   * registry.submit (queued, idempotent by id / idempotency_key) then
   * LoopControl.enqueue (the TODO.md line, verifier, wake). If the enqueue fails
   * the registry record is discarded, an `error{internal}` event is published and
   * the call throws HarnessError. Concurrent submits with one key share a result.
   */
  submit(input: EngineSubmitInput): Promise<{ task: Task; created: boolean }> {
    if (this._closed) { return Promise.reject(new HarnessError('internal', 'harness engine is closed')); }
    const key = typeof input.idempotency_key === 'string' && input.idempotency_key ? input.idempotency_key : null;
    const pending = key ? this._inflight.get(key) : undefined;
    if (pending) { return pending; }
    const work = (async (): Promise<{ task: Task; created: boolean }> => {
      const text = typeof input.text === 'string' ? input.text.replace(/\r\n|\r|\n/g, ' ').trim() : '';
      const res = this.registry.submit({
        text, id: input.id, idempotency_key: input.idempotency_key, priority: input.priority,
        metadata: input.metadata, source: input.source ?? 'harness',
      });
      if (!res.created) { return res; }
      const t = res.task;
      try {
        await this.control.enqueue(t.text, { id: t.id, priority: t.priority, source: t.source });
      } catch (e) {
        this.registry.discard(t.id);
        const message = `enqueue failed: ${errMsg(e)}`;
        this._publish('error', t.id, { code: 'internal', message, retryable: true });
        throw new HarnessError('internal', message);
      }
      return { task: this.registry.get(t.id) ?? t, created: true };
    })();
    if (key) {
      this._inflight.set(key, work);
      const clear = (): void => { if (this._inflight.get(key) === work) { this._inflight.delete(key); } };
      work.then(clear, clear);
    }
    return work;
  }

  /**
   * registry.cancel + LoopControl.cancel. A queued task is `cancelled` at once
   * (task.state published); a running one is `pending` until the loop's
   * finalizer reports it (task_fail{reason:'cancelled'} → registry → cancelled).
   * A task the registry has not seen yet is adopted from its TODO.md line first.
   * Throws HarnessError task_not_found / invalid_state.
   */
  async cancel(id: string, reason: TaskReason = 'cancelled_by_client'): Promise<EngineCancelResult> {
    if (this._closed) { throw new HarnessError('internal', 'harness engine is closed'); }
    if (!this.registry.has(id)) { this._adoptLine(id); }
    const { task, pending } = this.registry.cancel(id, reason);
    let loop: CancelResult;
    try { loop = await this.control.cancel(id, { reason }); }
    catch (e) { this._log(`harness: loop cancel of ${id} failed: ${errMsg(e)}`); loop = { id, state: 'not_found', done: Promise.resolve() }; }
    if (pending && loop.state === 'not_found') {
      // Nothing left in the loop to stop: settle the registry now.
      try { this.registry.finalizeCancel(id, reason); } catch { /* already final */ }
    }
    const done = loop.done.then(() => this.registry.get(id), () => this.registry.get(id));
    return { task: this.registry.get(id) ?? task, pending: loop.state === 'cancelling', loop: loop.state, done };
  }

  // ── turns / agent state ──────────────────────────────────────────────────

  /** A provider turn starts (turn.started + current-turn.json). */
  beginTurn(ctx: TurnContext): void {
    if (this._closed) { return; }
    try { this.bus.setCurrentTurn(ctx); } catch (e) { this._log(`harness: turn.started failed: ${errMsg(e)}`); }
  }

  /** The open turn ended (turn.ended{outcome,duration_ms} + current-turn.json nulls). */
  endTurn(outcome?: TurnOutcome): void {
    if (this._closed) { return; }
    try { this.bus.setCurrentTurn(null, { outcome }); } catch (e) { this._log(`harness: turn.ended failed: ${errMsg(e)}`); }
  }

  /** An id an id-less line must not be mapped to — the loop's LoopControl.isReservedId (one predicate). */
  private _isReserved(id: string): boolean {
    try {
      const c = this.control;
      return c.isReservedId ? c.isReservedId(id) : c.isCancelled(id);
    } catch { return false; }
  }

  /** A14: re-check missing TODO.md lines now (tests / transports). */
  reconcileMissingLines(): void {
    const p = this._o.todoPath();
    if (!p || this._closed) { return; }
    try { this._reconcileMissing(this._todoItems(p).present); } catch { /* unreadable */ }
  }

  /** Re-derive `agent.state` from the loop (published only when it changed). */
  refreshAgentState(): void {
    if (this._closed) { return; }
    try {
      this.bus.setAgentState({ loop_state: this._loopState(), liveness: this._liveness(), model: this._model() });
    } catch { /* bus closed */ }
  }

  /** G2 write-through: a loop counter for `key` (task id) changed. */
  mirror(field: MirrorField, key: string, value: number | boolean | undefined): void {
    if (this._closed || !key || !this.registry.has(key)) { return; }
    const patch: Partial<TaskInternal> = {};
    if (field === 'blocked' || field === 'pendingRetry') { patch[field] = !!value; }
    else { patch[field] = typeof value === 'number' ? value : 0; }
    try { this.registry.updateInternal(key, patch); } catch { /* evicted */ }
  }

  // ── snapshot (§4.3) ──────────────────────────────────────────────────────

  snapshot(): EngineSnapshot {
    let ls: ReturnType<LoopControl['snapshot']> | null = null;
    try { ls = this.control.snapshot(); } catch { ls = null; }
    const now = this._clock();
    return {
      root: this.root,
      provider: this._o.provider?.() ?? ls?.provider ?? this.bus.provider ?? '',
      model: this._model() ?? ls?.model ?? null,
      loop_state: this._loopState(),
      liveness: this._liveness(),
      current_task_id: this._loopView().current_task_id,
      queue_depth: ls?.queue_depth ?? this.registry.queueDepth(),
      usage: this._lastUsage ? { ...this._lastUsage } : null,
      office_bound: this._o.officeBound?.() ?? ls?.office_bound ?? false,
      epoch: this.bus.epoch,
      seq: this.bus.lastSeq,
      started_at: this.startedAt,
      version: CLI_VERSION,
      turn_id: this.bus.currentTurn?.turn_id ?? null,
      heartbeat_at: new Date(this._beatAt).toISOString(),
      heartbeat_age_ms: Math.max(0, now - this._beatAt),
      cursor: this.bus.cursor(),
    };
  }

  // ── teardown ─────────────────────────────────────────────────────────────

  /** Unhook from the loop, stop the watcher, flush the registry, close the bus it owns. Idempotent. */
  close(): void {
    if (this._closed) { return; }
    this._closed = true;
    for (const u of this._unsubs.splice(0)) { try { u(); } catch { /* ignore */ } }
    if (this._beatTimer) { clearInterval(this._beatTimer); this._beatTimer = null; }
    this._stopTodoWatch();
    try { this.registry.close(); } catch (e) { this._log(`harness: registry flush failed: ${errMsg(e)}`); }
    if (this._ownsBus) { try { this.bus.close(); } catch { /* ignore */ } }
    if (this._unregisterShutdown) { this._unregisterShutdown(); this._unregisterShutdown = null; }
    if (HarnessEngine._byRoot.get(this.root) === this) { HarnessEngine._byRoot.delete(this.root); }
  }

  // ── internals ────────────────────────────────────────────────────────────

  private _publish(type: Parameters<HookBus['publish']>[0], taskId: string | null, data: Record<string, unknown>): HarnessEvent | null {
    if (this._closed || this.bus.closed) { return null; }
    try { return this.bus.publish(type, taskId, data); } catch { return null; }
  }

  private _loopView(): EngineLoopView {
    if (this._o.loopView) { return this._o.loopView(); }
    try {
      const s = this.control.snapshot();
      return { state: s.loop_state, current_task_id: s.current_task_id };
    } catch { return { state: 'idle', current_task_id: null }; }
  }

  /** Harness loop_state: a running loop with no task in flight is `idle` (waiting for work). */
  private _loopState(): LoopState {
    const v = this._loopView();
    if (v.state === 'running' && !v.current_task_id) { return 'idle'; }
    return v.state;
  }

  private _liveness(): Liveness {
    if (this._closed) { return 'dead'; }
    const hb = this._o.heartbeatMs ?? ENGINE_HEARTBEAT_MS;
    return this._clock() - this._beatAt > hb * 3 ? 'stale' : 'ok';
  }

  private _model(): string | null {
    try { return this._o.model?.() ?? null; } catch { return null; }
  }

  private _onEvent(ev: HarnessEvent): void {
    if (ev.type === 'usage') {
      const d = ev.data as Record<string, unknown>;
      const n = (k: string): number => (typeof d[k] === 'number' && Number.isFinite(d[k] as number) ? d[k] as number : 0);
      this._lastUsage = {
        input_tokens: n('input_tokens'), output_tokens: n('output_tokens'),
        tokens: n('tokens') || n('input_tokens') + n('output_tokens'),
        context_pct: n('context_pct'),
      };
    }
    if (ev.type === 'task.state') { return; } // its seq is stamped by onTransition
    if (!ev.task_id && ev.type !== 'prompt.requested') { return; }
    try { this.registry.applyEvent(ev); } catch (e) { this._log(`harness: registry event ${ev.type} failed: ${errMsg(e)}`); }
  }

  private _onDelivered(ev: TaskDeliveredEvent): void {
    if (this._closed) { return; }
    if (!this.registry.has(ev.id)) {
      // Enqueued by another path (office user_message, …): learn it from its line.
      const line = this._findLine(ev.id);
      if (line && line.status !== 'done') {
        try { this.registry.submit({ text: line.text, id: ev.id, source: ev.source }); } catch { /* cap / bad */ }
      }
    }
    if (!this.registry.has(ev.id)) { return; }
    this.registry.refineSource(ev.id, ev.source);
    try { this.registry.markDelivered(ev.id, ev.delivered_at); } catch { return; }
    this._publish('task.delivered', ev.id, { delivered_at: ev.delivered_at, how: ev.how, source: ev.source });
  }

  private _findLine(id: string): TodoTask | undefined {
    const p = this._o.todoPath();
    if (!p) { return undefined; }
    try { return parseTodo(p).find((t) => t.id === id); } catch { return undefined; }
  }

  /** Adopt the TODO line carrying `id` (cancel of a task the registry never saw). */
  private _adoptLine(id: string): void {
    const line = this._findLine(id);
    if (!line || line.status === 'done') { return; }
    try { this.registry.adoptFromTodo([line]); } catch { /* ignore */ }
  }

  // ── TODO watcher → todo.updated ──────────────────────────────────────────

  private _todoItems(p: string): { items: Map<string, TodoItem>; total: number; parsed: TodoTask[]; present: Set<string> } {
    const items = new Map<string, TodoItem>();
    let parsed: TodoTask[] = [];
    try { parsed = parseTodo(p); } catch { parsed = []; }
    const ids = stableIdsForLines(parsed, { salt: this._salt, reserved: (id) => this._isReserved(id) });
    for (let i = 0; i < parsed.length; i++) {
      if (items.size >= TODO_TRACK_MAX) { break; }
      const t = parsed[i];
      const id = ids[i];
      const text = t.text.length > TODO_EVENT_TEXT_MAX ? t.text.slice(0, TODO_EVENT_TEXT_MAX) : t.text;
      items.set(id, { id, text, state: todoState(t) });
    }
    return { items, total: parsed.length, parsed, present: new Set(ids) };
  }

  /**
   * A14: close `queued` registry tasks whose TODO.md line has been missing for
   * MISSING_LINE_GRACE_MS (`present` = every line's id, stable ids for id-less
   * lines). Never touches running / retrying tasks.
   */
  private _reconcileMissing(present: Set<string>): void {
    if (this._closed) { return; }
    const now = this._clock();
    this._lastMissingCheck = now;
    let queued: string[];
    try { queued = this.registry.queuedIds(); } catch { return; }
    const q = new Set(queued);
    for (const id of [...this._missingSince.keys()]) {
      if (!q.has(id) || present.has(id)) { this._missingSince.delete(id); }
    }
    for (const id of queued) {
      if (present.has(id)) { continue; }
      const since = this._missingSince.get(id);
      if (since === undefined) { this._missingSince.set(id, now); continue; }
      if (now - since < this.missingLineGraceMs) { continue; }
      this._missingSince.delete(id);
      try {
        if (this.registry.closeMissing(id)) { this._log(`harness: task ${id} closed (cancelled) — its TODO.md line is gone`); }
      } catch { /* evicted / raced */ }
    }
  }

  private _statKey(p: string): string {
    try { const st = fs.statSync(p); return `${st.ino}:${st.size}:${st.mtimeMs}`; } catch { return 'missing'; }
  }

  private _startTodoWatch(): void {
    const p = this._o.todoPath();
    if (!p) { return; }
    const cfg = this._o.todoWatch || {};
    this._todoSnap = this._todoItems(p).items;
    this._todoStat = this._statKey(p);
    const base = path.basename(p);
    try {
      const w = fs.watch(path.dirname(p), (_evt, name) => {
        if (!name || String(name) === base) { this._todoChanged(); }
      });
      w.on('error', () => { try { w.close(); } catch { /* ignore */ } if (this._todoWatcher === w) { this._todoWatcher = null; } });
      w.unref?.();
      this._todoWatcher = w;
    } catch { this._todoWatcher = null; /* poll only */ }
    this._todoPoll = setInterval(() => {
      const k = this._statKey(this._o.todoPath() || p);
      if (k !== this._todoStat) { this._todoChanged(); return; }
      // A14: lines seen missing are re-checked even when TODO.md does not change.
      if (this._missingSince.size && this._clock() - this._lastMissingCheck >= MISSING_LINE_CHECK_MS) {
        const cur = this._o.todoPath() || p;
        try { this._reconcileMissing(this._todoItems(cur).present); } catch { /* unreadable */ }
      }
    }, cfg.pollMs ?? TODO_WATCH_POLL_MS);
    this._todoPoll.unref?.();
  }

  private _stopTodoWatch(): void {
    if (this._todoWatcher) { try { this._todoWatcher.close(); } catch { /* ignore */ } this._todoWatcher = null; }
    if (this._todoPoll) { clearInterval(this._todoPoll); this._todoPoll = null; }
    if (this._todoTimer) { clearTimeout(this._todoTimer); this._todoTimer = null; }
  }

  /** Debounce: the first change arms the timer; later changes ride along (not re-armed). */
  private _todoChanged(): void {
    if (this._closed || this._todoTimer) { return; }
    const ms = (this._o.todoWatch || {}).debounceMs ?? TODO_WATCH_DEBOUNCE_MS;
    this._todoTimer = setTimeout(() => { this._todoTimer = null; this.scanTodo(); }, ms);
    this._todoTimer.unref?.();
  }

  /**
   * Diff TODO.md against the last scan and publish `todo.updated{items, removed}`
   * (changed/added items only; ≤200 each, `truncated:true` past that). New
   * `[ ]` lines that carry an id are adopted into the registry (queued). Public
   * so tests / transports can force a scan.
   */
  scanTodo(): HarnessEvent | null {
    if (this._closed) { return null; }
    const p = this._o.todoPath();
    if (!p) { return null; }
    this._todoStat = this._statKey(p);
    const { items, total, parsed, present } = this._todoItems(p);
    const changed: TodoItem[] = [];
    for (const [id, it] of items) {
      const prev = this._todoSnap.get(id);
      if (!prev || prev.text !== it.text || prev.state !== it.state) { changed.push(it); }
    }
    const removed: string[] = [];
    for (const id of this._todoSnap.keys()) { if (!items.has(id)) { removed.push(id); } }
    this._todoSnap = items;
    // Learn new queued lines that already carry an id (office / other enqueuers).
    const fresh = parsed.filter((t) => t.id && t.status === 'todo' && !this.registry.has(t.id));
    if (fresh.length) { try { this.registry.adoptFromTodo(fresh); } catch { /* cap */ } }
    this._reconcileMissing(present);
    if (!changed.length && !removed.length) { return null; }
    const data: Record<string, unknown> = {
      items: changed.slice(0, TODO_EVENT_MAX_ITEMS),
      removed: removed.slice(0, TODO_EVENT_MAX_ITEMS),
      total,
      source: 'todo_md',
    };
    if (changed.length > TODO_EVENT_MAX_ITEMS || removed.length > TODO_EVENT_MAX_ITEMS) { data['truncated'] = true; }
    return this._publish('todo.updated', null, data);
  }
}
