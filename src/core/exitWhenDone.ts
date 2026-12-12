// ---------------------------------------------------------------------------
// `autodev start --exit-when-done` (pixel-office docs/REMOTE-PR-WORKFLOW.md
// D5 / 5.3 / 5.4): the loop of an ephemeral remote-run VM.
//
// Unlike `--once`, the initial empty drain does NOT end the process (the office
// task has usually not arrived yet). The loop exits when
//   - ≥1 task reached a terminal state (task_done / task_fail / task_cancelled)
//     and nothing is pending (no open / in-progress line other than terminal
//     ones, no running turn) for `settleMs`  → exit 0 (all done) or 2 (a failure);
//   - or no task arrived within the first-task timeout              → exit 3.
// Before exiting it writes `.autodev/remote-result.json` (0600) — the deployer
// reads it after the loop is gone.
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as path from 'path';
import { parseTodo } from '../todo';
import { writeFileSecure } from './secureFile';
import type { LoopControl } from './loopControl';
import type { PrRecord } from '../git/prFlow';

export const REMOTE_RESULT_FILE = path.join('.autodev', 'remote-result.json');
export const EXIT_DONE = 0;
export const EXIT_FAILED = 2;
export const EXIT_NO_TASK = 3;
export const DEFAULT_FIRST_TASK_TIMEOUT_MIN = 20;

export type RemoteStatus = 'done' | 'failed' | 'no_task' | 'error';

export interface RemoteTaskResult {
  taskId: string | null;
  status: 'done' | 'failed' | 'cancelled';
  pr: PrRecord | null;
  prError: string | null;
}

/** `.autodev/remote-result.json` (contract 5.3, plus the additive `tasks` list). */
export interface RemoteResult {
  status: RemoteStatus;
  taskId: string | null;
  pr: PrRecord | null;
  prError: string | null;
  exitCode: number;
  finishedAt: string;
  error?: string;
  tasks: RemoteTaskResult[];
}

/** True when `--exit-when-done` is on via env (AUTODEV_EXIT_WHEN_DONE=1|true|yes|on). */
export function exitWhenDoneFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['1', 'true', 'yes', 'on'].includes(String(env['AUTODEV_EXIT_WHEN_DONE'] ?? '').trim().toLowerCase());
}

/**
 * First-task timeout in ms: flag (minutes, fractional ok) > AUTODEV_FIRST_TASK_TIMEOUT_MS
 * > AUTODEV_FIRST_TASK_TIMEOUT_MIN > 20 min. Non-positive / junk values fall through.
 */
export function firstTaskTimeoutMs(flagMin?: string | number, env: NodeJS.ProcessEnv = process.env): number {
  const min = (v: unknown): number | null => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) && n > 0 ? n : null; };
  const f = min(flagMin);
  if (f !== null) { return Math.round(f * 60_000); }
  const ms = min(env['AUTODEV_FIRST_TASK_TIMEOUT_MS']);
  if (ms !== null) { return Math.round(ms); }
  const m = min(env['AUTODEV_FIRST_TASK_TIMEOUT_MIN']);
  return Math.round((m ?? DEFAULT_FIRST_TASK_TIMEOUT_MIN) * 60_000);
}

export function writeRemoteResult(root: string, result: RemoteResult): void {
  const file = path.join(root, REMOTE_RESULT_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileSecure(file, JSON.stringify(result, null, 2) + '\n');
}

export interface ExitWhenDoneOptions {
  root: string;
  control: Pick<LoopControl, 'onLifecycle' | 'snapshot'>;
  /** The TODO file the loop works from. */
  todoPath: () => string;
  firstTaskTimeoutMs: number;
  /** Quiet time after the last terminal event before exiting (default 1500ms). */
  settleMs?: number;
  pollMs?: number;
  /** Called once with the written result and the process exit code. */
  onExit: (result: RemoteResult, exitCode: number) => void;
  log?: (msg: string) => void;
}

export class ExitWhenDoneWatcher {
  private readonly _terminal = new Map<string, RemoteTaskResult>();
  private _order: RemoteTaskResult[] = [];
  private _sawTask = false;
  private _lastTerminalAt = 0;
  private _startedAt = 0;
  private _timer: ReturnType<typeof setInterval> | null = null;
  private _unsub: (() => void) | null = null;
  private _fired = false;

  constructor(private readonly _o: ExitWhenDoneOptions) {}

  start(): void {
    this._startedAt = Date.now();
    this._unsub = this._o.control.onLifecycle((type, p) => this._onEvent(type, p));
    this._timer = setInterval(() => this.check(), this._o.pollMs ?? 500);
    this._timer.unref?.();
  }

  stop(): void {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
    this._unsub?.(); this._unsub = null;
  }

  private _onEvent(type: string, p: Record<string, unknown>): void {
    if (type === 'task_start') { this._sawTask = true; return; }
    if (type !== 'task_done' && type !== 'task_fail' && type !== 'task_cancelled') { return; }
    if (p['retrying'] === true) { return; } // a retried turn is not terminal
    this._sawTask = true;
    const t = p['task'] as { id?: unknown } | undefined;
    const id = typeof t?.id === 'string' ? t.id : typeof p['task_id'] === 'string' ? p['task_id'] as string : null;
    const cancelled = type === 'task_cancelled' || p['cancelled'] === true;
    const r: RemoteTaskResult = {
      taskId: id,
      status: type === 'task_done' ? 'done' : cancelled ? 'cancelled' : 'failed',
      pr: (p['pr'] && typeof p['pr'] === 'object') ? p['pr'] as PrRecord : null,
      prError: typeof p['prError'] === 'string' ? p['prError'] as string : null,
    };
    if (id) { this._terminal.set(id, r); }
    this._order = [...this._order.filter((x) => !id || x.taskId !== id), r];
    this._lastTerminalAt = Date.now();
  }

  /** Lines still waiting for work: open / in-progress, not already terminal. */
  private _pending(): number {
    const p = this._o.todoPath();
    if (!p) { return 0; }
    try {
      return parseTodo(p).filter((t) => t.status !== 'done' && !(t.id && this._terminal.has(t.id))).length;
    } catch { return 0; }
  }

  /** One evaluation (also driven by the interval). Public for tests. */
  check(now = Date.now()): void {
    if (this._fired) { return; }
    let snap: ReturnType<LoopControl['snapshot']> | null = null;
    try { snap = this._o.control.snapshot(); } catch { snap = null; }
    const pending = this._pending();
    if (pending > 0 || snap?.current_task_id) { this._sawTask = true; }
    if (this._order.length > 0) {
      if (pending === 0 && !snap?.current_task_id && now - this._lastTerminalAt >= (this._o.settleMs ?? 1500)) {
        this._finish();
      }
      return;
    }
    if (!this._sawTask && now - this._startedAt >= this._o.firstTaskTimeoutMs) {
      this._finish();
    }
  }

  private _finish(): void {
    if (this._fired) { return; }
    this._fired = true;
    this.stop();
    const result = buildRemoteResult(this._order);
    try { writeRemoteResult(this._o.root, result); }
    catch (e) { this._o.log?.(`⚠ could not write ${REMOTE_RESULT_FILE}: ${(e as Error).message}`); }
    this._o.log?.(result.status === 'no_task'
      ? `⏹ --exit-when-done: no task arrived within ${Math.round(this._o.firstTaskTimeoutMs / 1000)}s — exiting (code ${result.exitCode})`
      : `⏹ --exit-when-done: ${result.status} — exiting (code ${result.exitCode})`);
    this._o.onExit(result, result.exitCode);
  }
}

/** Fold the terminal tasks into the contract-5.3 result. */
export function buildRemoteResult(tasks: RemoteTaskResult[], now = new Date()): RemoteResult {
  if (!tasks.length) {
    return { status: 'no_task', taskId: null, pr: null, prError: null, exitCode: EXIT_NO_TASK, finishedAt: now.toISOString(), tasks: [] };
  }
  const failed = tasks.some((t) => t.status !== 'done');
  // The headline task: the last one that went through PR mode, else the last terminal one.
  const primary = [...tasks].reverse().find((t) => t.pr || t.prError) ?? tasks[tasks.length - 1];
  return {
    status: failed ? 'failed' : 'done',
    taskId: primary.taskId,
    pr: primary.pr,
    prError: primary.prError,
    exitCode: failed ? EXIT_FAILED : EXIT_DONE,
    finishedAt: now.toISOString(),
    tasks,
  };
}
