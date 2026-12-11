// ---------------------------------------------------------------------------
// Harness task state machine (docs/HARNESS-API-PLAN.md §4.1).
//
// PURE and table-driven: `transition()` never mutates its input and never does
// I/O. The TaskRegistry is the only caller that stores the result; the engine
// never calls this directly.
//
//   queued        → running | cancelled
//   running       → waiting_input | retrying | succeeded | failed | cancelled
//                   | queued        (reason reauth_required: the engine resets the line to [ ])
//                   | interrupted   (transient → queued; the loop's stranded reconcile)
//   waiting_input → running | cancelled           (+ interrupted on restart)
//   retrying      → running | failed | cancelled  (+ interrupted on restart)
//   failed        → queued   only with reason `requeued` (engine re-claims a blocked [~], G17)
//   succeeded, cancelled → FINAL
//
// `interrupted` is never stored as `state`: `transition(task, 'interrupted')`
// records TWO entries in transitions[] (… → interrupted, interrupted → queued)
// and returns the task in `queued`.
// ---------------------------------------------------------------------------

import type {
  Task,
  TaskReason,
  TaskState,
  TaskTransition,
  TransitionCause,
  TransitionTarget,
} from './types';

/** transitions[] cap per task (§6). Oldest entries are dropped. */
export const MAX_TRANSITIONS = 32;

/** Allowed targets per stored state. `interrupted` is the transient target. */
export const ALLOWED_TRANSITIONS: Readonly<Record<TaskState, readonly TransitionTarget[]>> = {
  queued:        ['running', 'cancelled'],
  running:       ['waiting_input', 'retrying', 'succeeded', 'failed', 'cancelled', 'queued', 'interrupted'],
  waiting_input: ['running', 'cancelled', 'interrupted'],
  retrying:      ['running', 'failed', 'cancelled', 'interrupted'],
  failed:        ['queued'],
  succeeded:     [],
  cancelled:     [],
};

/** Edges that additionally constrain the reason (from→to → allowed reasons). */
const REQUIRED_REASONS: Readonly<Record<string, readonly TaskReason[]>> = {
  'running->queued': ['reauth_required'],
  'failed->queued': ['requeued'],
};

const CANCEL_REASONS: readonly TaskReason[] = ['cancelled_by_client', 'cancelled_by_office', 'loop_stopped'];

export const ALL_STATES: readonly TaskState[] =
  ['queued', 'running', 'waiting_input', 'retrying', 'succeeded', 'failed', 'cancelled'];

export function isTerminal(state: TaskState): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'cancelled';
}

/** `succeeded` / `cancelled`: nothing may follow. */
export function isFinal(state: TaskState): boolean {
  return state === 'succeeded' || state === 'cancelled';
}

export function isValidState(s: unknown): s is TaskState {
  return typeof s === 'string' && (ALL_STATES as readonly string[]).includes(s);
}

export interface TransitionOptions {
  /** Defaults: succeeded→agent_done (forced_done when verified:false),
   *  cancelled→cancelled_by_client, interrupted→stranded, failed→provider_error. */
  reason?: TaskReason | null;
  cause: TransitionCause;
  /** ISO timestamp of the change. */
  at: string;
  /** Event seq if already known; the registry normally stamps it afterwards. */
  seq?: number | null;
  /** succeeded only. false ⇒ forced done (reason forced_done). */
  verified?: boolean;
}

/** One applied step, the payload of a `task.state` event (`{from,to,reason,attempt,verified?}`). */
export interface AppliedTransition {
  /** null for the creating entry (submit / adopt). */
  from: TransitionTarget | null;
  to: TransitionTarget;
  reason: TaskReason | null;
  cause: TransitionCause;
  at: string;
  attempt: number;
  /** Present only when `to === 'succeeded'`. */
  verified?: boolean;
  /** Index of the matching entry in `task.transitions` at return time (for seq stamping). */
  index: number;
}

export type TransitionResult =
  | { ok: true; task: Task; steps: AppliedTransition[] }
  | { ok: false; code: 'invalid_state'; message: string };

export function canTransition(from: TaskState, to: TransitionTarget, reason?: TaskReason | null): boolean {
  const allowed = ALLOWED_TRANSITIONS[from];
  if (!allowed || !allowed.includes(to)) { return false; }
  const req = REQUIRED_REASONS[`${from}->${to}`];
  if (req && !(reason && req.includes(reason))) { return false; }
  if (to === 'cancelled' && reason != null && !CANCEL_REASONS.includes(reason)) { return false; }
  return true;
}

/** Append transitions, keeping the newest MAX_TRANSITIONS. Returns the new array. */
export function pushTransitions(list: readonly TaskTransition[], add: TaskTransition[]): TaskTransition[] {
  const out = [...list, ...add];
  return out.length > MAX_TRANSITIONS ? out.slice(out.length - MAX_TRANSITIONS) : out;
}

function cloneTask(t: Task): Task {
  return {
    ...t,
    usage: t.usage ? { ...t.usage } : null,
    transitions: t.transitions.map((x) => ({ ...x })),
    ...(t.metadata !== undefined ? { metadata: { ...t.metadata } } : {}),
  };
}

function defaultReason(to: TransitionTarget, opts: TransitionOptions): TaskReason | null {
  if (opts.reason !== undefined && opts.reason !== null) { return opts.reason; }
  switch (to) {
    case 'succeeded': return opts.verified === false ? 'forced_done' : 'agent_done';
    case 'cancelled': return 'cancelled_by_client';
    case 'interrupted': return 'stranded';
    case 'failed': return 'provider_error';
    default: return null;
  }
}

/**
 * Pure transition. Returns a NEW task (input untouched) plus the applied steps,
 * or `{ok:false, code:'invalid_state'}` for any edge not in §4.1.
 *
 * Side fields it maintains:
 * - `attempt` +1 when entering `running` from `queued` / `retrying` (a dispatch).
 * - `started_at` set on the first `running`.
 * - `finished_at` on terminal; cleared again on `failed → queued{requeued}`.
 * - `verified`: succeeded → true unless forced (`verified:false` or reason forced_done);
 *   null for every other state.
 * - `pending_prompt_id` cleared when leaving `waiting_input`.
 */
export function transition(task: Task, to: TransitionTarget, opts: TransitionOptions): TransitionResult {
  const from = task.state;
  const reason = defaultReason(to, opts);
  if (!canTransition(from, to, reason)) {
    return { ok: false, code: 'invalid_state', message: `cannot transition task ${task.id} from ${from} to ${to}${reason ? ` (${reason})` : ''}` };
  }
  const next = cloneTask(task);
  const seq = opts.seq ?? null;
  const entries: TaskTransition[] = [];
  const steps: Omit<AppliedTransition, 'index'>[] = [];

  if (to === 'interrupted') {
    // Transient: record running→interrupted→queued, store `queued`.
    entries.push({ to: 'interrupted', at: opts.at, cause: opts.cause, seq, reason });
    entries.push({ to: 'queued', at: opts.at, cause: 'requeued', seq: null, reason });
    steps.push({ from, to: 'interrupted', reason, cause: opts.cause, at: opts.at, attempt: next.attempt });
    steps.push({ from: 'interrupted', to: 'queued', reason, cause: 'requeued', at: opts.at, attempt: next.attempt });
    next.state = 'queued';
    next.reason = reason;
    next.verified = null;
    next.pending_prompt_id = null;
  } else {
    const target = to as TaskState;
    if (target === 'running' && (from === 'queued' || from === 'retrying')) {
      next.attempt = (next.attempt ?? 0) + 1;
    }
    if (target === 'running' && !next.started_at) { next.started_at = opts.at; }
    if (from === 'waiting_input' && target !== 'waiting_input') { next.pending_prompt_id = null; }

    let verified: boolean | undefined;
    if (target === 'succeeded') {
      verified = !(opts.verified === false || reason === 'forced_done');
      next.verified = verified;
    } else {
      next.verified = null;
    }
    // A forced done is always labeled, whichever of the two inputs said so.
    const finalReason: TaskReason | null = target === 'succeeded' && verified === false ? 'forced_done' : reason;

    if (isTerminal(target)) { next.finished_at = opts.at; }
    if (from === 'failed' && target === 'queued') { next.finished_at = null; }

    next.state = target;
    next.reason = finalReason;
    entries.push({ to: target, at: opts.at, cause: opts.cause, seq, reason: finalReason });
    steps.push({
      from, to: target, reason: finalReason, cause: opts.cause, at: opts.at, attempt: next.attempt,
      ...(target === 'succeeded' ? { verified } : {}),
    });
  }

  next.updated_at = opts.at;
  next.transitions = pushTransitions(next.transitions, entries);
  const base = next.transitions.length - steps.length;
  return { ok: true, task: next, steps: steps.map((s, i) => ({ ...s, index: base + i })) };
}
