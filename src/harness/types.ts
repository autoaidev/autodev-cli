// ---------------------------------------------------------------------------
// Harness API — shared public types (docs/HARNESS-API-PLAN.md §4).
//
// This file is the CONTRACT between the engine (HookBus, TaskRegistry), the
// transports (HTTP/SSE server, stdio JSON-RPC) and the client SDK. Keep it
// dependency-free (no imports from the engine) so the client can ship it as-is.
// Additive changes only once released: clients pin `v: 1`.
// ---------------------------------------------------------------------------

/** Stored task states (§4.1). `interrupted` is transient and never stored. */
export type TaskState =
  | 'queued'
  | 'running'
  | 'waiting_input'
  | 'retrying'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

/** `interrupted` appears only as a transition target in events (§4.1). */
export type TransitionTarget = TaskState | 'interrupted';

export const TERMINAL_STATES: readonly TaskState[] = ['succeeded', 'failed', 'cancelled'];
/** Truly final: nothing may follow. `failed` may still go to `queued{requeued}`. */
export const FINAL_STATES: readonly TaskState[] = ['succeeded', 'cancelled'];

export type TaskReason =
  | 'agent_done'
  | 'forced_done'
  | 'retries_exhausted'
  | 'stranded'
  | 'no_progress'
  | 'provider_error'
  | 'reauth_required'
  | 'rate_limited'
  | 'cancelled_by_client'
  | 'cancelled_by_office'
  | 'loop_stopped'
  | 'requeued';

export type TransitionCause =
  | 'submitted'
  | 'delivered'
  | 'picked'
  | 'retry'
  | 'prompt'
  | 'answered'
  | 'interrupted'
  | 'requeued'
  | 'outcome';

export type TaskSource = 'harness' | 'office' | 'todo' | 'discord' | 'email';
export type TaskPriority = 'normal' | 'high';

export interface TaskTransition {
  to: TransitionTarget;
  at: string;
  cause: TransitionCause;
  seq: number | null;
  reason?: TaskReason | null;
}

export interface TaskUsage {
  input_tokens: number;
  output_tokens: number;
  tokens: number;
  context_pct: number;
}

/** §4.2 — the per-task status object. */
export interface Task {
  id: string;
  text: string;
  state: TaskState;
  reason: TaskReason | null;
  /** succeeded only: false when the engine forced `[x]` (give_up / attempt cap). */
  verified: boolean | null;
  source: TaskSource;
  priority: TaskPriority;
  attempt: number;
  max_attempts: number;
  provider: string | null;
  model: string | null;
  session_id: string | null;
  /** null when the provider has no usage source (grok). */
  usage: TaskUsage | null;
  pending_prompt_id: string | null;
  delivered_at: string | null;
  /** terminal only, ≤ 32 KB. */
  final_message: string | null;
  created_at: string;
  started_at: string | null;
  updated_at: string;
  finished_at: string | null;
  first_seq: number | null;
  last_seq: number | null;
  /** capped at 32, oldest dropped. */
  transitions: TaskTransition[];
  metadata?: Record<string, unknown>;
}

export type LoopState = 'idle' | 'running' | 'paused' | 'stopping';
export type Liveness = 'ok' | 'stale' | 'dead';

/** §4.3 */
export interface AgentSnapshot {
  root: string;
  provider: string;
  model: string | null;
  loop_state: LoopState;
  liveness: Liveness;
  current_task_id: string | null;
  queue_depth: number;
  usage: TaskUsage | null;
  office_bound: boolean;
  epoch: string;
  seq: number;
  started_at: string;
  version: string;
}

/** §4.4 event types. */
export type EventType =
  | 'agent.state'
  | 'task.state'
  | 'task.delivered'
  | 'turn.started'
  | 'turn.ended'
  | 'message'
  | 'thinking'
  | 'tool.started'
  | 'tool.ended'
  | 'todo.updated'
  | 'usage'
  | 'prompt.requested'
  | 'prompt.answered'
  | 'steer.accepted'
  | 'steer.delivered'
  | 'error'
  | 'artifact'
  | 'stream.reset'
  | 'stream.overflow'
  | 'provider.raw';

export type TurnOutcome = 'end_turn' | 'cancelled' | 'watchdog' | 'crash' | 'rate_limit' | 'reauth' | 'error';

/** §4.4 — the one envelope every event uses (SSE data, stdio `event` notification). */
export interface HarnessEvent<D = Record<string, unknown>> {
  v: 1;
  epoch: string;
  /** Monotonic within the epoch, assigned at ONE point (HookBus publish). */
  seq: number;
  ts: string;
  type: EventType;
  task_id: string | null;
  turn_id: string | null;
  provider: string | null;
  data: D;
}

/** Error codes shared by HTTP (`{"error":{"code"}}`) and stdio JSON-RPC (§7.3). */
export type HarnessErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'bad_request'
  | 'payload_too_large'
  | 'task_not_found'
  | 'invalid_state'
  | 'queue_full'
  | 'stream_reset'
  | 'too_many_subscribers'
  | 'steer_queue_full'
  | 'prompt_queue_full'
  | 'prompt_not_found'
  | 'internal';

export const JSONRPC_ERROR_CODES: Partial<Record<HarnessErrorCode, number>> = {
  task_not_found: -32001,
  invalid_state: -32002,
  queue_full: -32003,
  stream_reset: -32004,
  too_many_subscribers: -32005,
  steer_queue_full: -32006,
  prompt_queue_full: -32007,
  prompt_not_found: -32008,
};

export interface SteerReceipt {
  id: string;
  delivery: 'durable' | 'live' | 'buffered';
}

/** Discovery file `.autodev/harness.json` (mode 0600, §3.2). */
export interface HarnessDiscovery {
  v: 1;
  pid: number;
  /** Process start identity (linux: /proc/<pid>/stat starttime); null where unavailable. */
  pidStart: string | null;
  port: number | null;
  socket: string | null;
  token: string;
  epoch: string;
  startedAt: string;
  provider: string;
  root: string;
}

/** ask_user prompt lifecycle (§3.3 `/v1/prompts`, §4.4 `prompt.*`). */
export type PromptState = 'pending' | 'answered' | 'expired';

/** Who answered a prompt / sent a steer. Always set by the server, never by a client. */
export type ActorOrigin = 'harness' | 'office' | 'todo';

/** §3.3 — an ask_user request awaiting (or holding) an answer. */
export interface Prompt {
  id: string;
  /** The task it was asked from (null when no task was running). */
  task_id: string | null;
  question: string;
  options: string[];
  allow_other: boolean;
  multi_select: boolean;
  /** Optional multi-step wizard payload (passed through, bounded). */
  steps?: unknown[];
  state: PromptState;
  answers: string[] | null;
  /** Who answered (server-set). */
  by: ActorOrigin | null;
  created_at: string;
  answered_at: string | null;
}

/** `/v1/tasks/:id/steer` response body (`steer`). */
export interface SteerAccepted extends SteerReceipt {
  mode: 'queue' | 'interrupt';
  task_id: string;
  /** Server-set origin of the steer. */
  from: ActorOrigin;
  /** True when an idempotency_key repeat returned the earlier receipt. */
  duplicate: boolean;
}
