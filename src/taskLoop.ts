import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { execFileSync, execSync } from 'child_process';
import { parseTodo, pickNextTask, countRemaining, Task, pruneTodoToArchive, shortId, stableIdForLine, stableIdSalt, isFailedLine, isCancelledLine, stableIdsForLines, RequeueCandidate, archivedTaskIds, listFailedTasks } from './todo';
import { todoWriter } from './todoWriteManager';
import { buildPrompt } from './prompt';
import { rebuildProfile } from './messageBuilder';
import { writeMessageFile } from './messageBuilder';
import { WebhookClient, WebhookEvent, sendDiscordBotMessage } from './webhook';
import { loadSettingsForRoot, officeDisabledByEnv, AutodevSettings, applyLoopResumeDefault, settingsWritePath, mergeSettingsForRoot, whitelistRemoteSettingsUpdate, remoteMcpUpdateHint } from './core/settingsLoader';
import { loadControlSpec, isGateActive, runVerify, isMechanicalFailure, matchesAnyGlob, ControlSpec } from './core/controlSpec';
import { appendJournalRow } from './journal';
import { IFileWatcher, IDisposable, IProcessLauncher } from './core/adapters';
import {
  TaskEnqueuer, LoopControl, EnqueueOptions, EnqueueResult, SteerOptions, CancelResult, LoopSnapshot,
  LifecycleListener, DeliveredListener, SteerDeliveredListener, SteerAcceptedListener,
} from './core/loopControl';
import { HarnessEngine, HarnessHandle, MirroredMap, MirroredSet, harnessEngineEnabled } from './harness/engine';
import { writeCurrentTurn } from './harness/currentTurn';
import type { TurnOutcome } from './harness/types';
import { TaskTombstones } from './core/taskTombstones';
import { isKnownSlashCommand } from './core/commands';
import { providerRegistry } from './providers/base/ProviderRegistry';
import type { SteerReceipt } from './harness/types';
import { getClaudeSessionCursor, parseClaudeStateSince, findLatestClaudeSession, setClaudeSessionName } from './dispatcher';
import { getLatestOpenCodeSessionId, runOpenCodeCompact } from './providers/opencodeCliProvider';
import { getOpenCodeSessionIdFromHooks, isOpenCodeCliActive, openCodeExitedCleanly } from './openCodeHooksManager';
import { runClaudeCompact, runClaudeClear } from './providers/claudeCliProvider';
import { runClaudeTuiCompact, runClaudeTuiClear, getClaudeTuiLatestSessionId, isClaudeTuiBusy, getClaudeTuiLastActivity, forceIdleClaudeTui, steerClaudeTui, closeClaudeTuiClient, claudeCliPersistentEnabled } from './providers/claudeTuiProvider';
import { sendCopilotSdkPrompt, isCopilotSdkBusy, getLatestCopilotSdkSessionId, readCopilotSdkOutputSince, closeCopilotSdkSession, closeAllCopilotSdkSessions, steerCopilotSdk, copilotCliPersistentEnabled } from './providers/copilotSdkProvider';
import { runOpencodeSdkCompact, getOpencodeSdkLatestSessionId, isOpencodeSdkBusy, getOpencodeSdkActivity, closeOpencodeSdkClient, forceIdleOpencodeSdk, steerOpencodeSdk, opencodeCliPersistentEnabled, opencodeAcpEnabled, hasOpencodeAcpSession, steerOpencodeAcpTracked, ensureOpencodeAcpSteer, withdrawOpencodeAcpSteer, resetOpencodeAcpConversation } from './providers/opencodeSdkProvider';
import { isGrokTuiBusy, getGrokTuiLastActivity, steerGrokTui, closeGrokTuiSession, forceIdleGrokTui, steerGrokAcp, isGrokAcpBusy, grokAcpEnabled, hasGrokAcpSession, steerGrokAcpTracked, ensureGrokAcpSteer, withdrawGrokAcpSteer, requestGrokRecycle, resetGrokConversation } from './providers/grokTuiProvider';
import {
  enqueuePendingSteer, readPendingSteers, removePendingSteer, removePendingSteers, updatePendingSteers, prunePendingSteers,
  steerOutcome, steerTtlMs, formatSteerBatch, capOfficeText, STEER_MAX_ATTEMPTS, STEER_QUEUE_MAX,
  type PendingSteer, type SteerDropReason,
} from './pendingSteers';
import type { AcpTurnResult } from './providers/acp/AcpSession';
import { getLatestUsage } from './providers/base/usageRegistry';
import { sumTranscriptUsage } from './core/claudeUsage';
import type { UsagePayload } from './providers/base/types';
import { captureAndSaveSessionId, saveSessionId, getSessionId, clearSessionId, stdoutFilePath, exitFilePath } from './sessionState';
import { readClaudeOutputSince } from './dispatcher';
import { PROVIDERS, ProviderId } from './providers';
import { DiscordPoller } from './discordPoller';
import { PeriodicActionManager, PERIODIC_ACTIONS } from './periodicActions';
import { DiscordGateway } from './discordGateway';
import { WebhookPoller } from './webhookPoller';
import { EmailTaskPoller } from './emailPoller';
import { resolveConfiguredModel } from './core/modelInfo';
import { applyRuntimeModel } from './core/runnerDefaults';
import { loadProjectUserMcp } from './core/projectMcp';
import { applyPushedMcp } from './core/pushedMcp';
import { mcpCredRefsMeta, type CredOffer } from './core/mcpCredRefs';
import { applyRemoteSkillFrame, dispatchSkillUpdateLogs, quietSkillReportLog, skillSyncHelloVersion, unchangedSkillUpdateDebug, waitForInitialSkillFrame, describeProviderSkillLoad } from './core/projectSkills';
import { applySkillsToSoul } from './connect';
import { isAttachedRoot, resolveTodoPath, autodevNotesDir } from './core/attachedFolder';
import { updateJsonConfig } from './core/jsoncFile';
import { attachedFolderReminder } from './messageBuilder';
import { areAttachedHooksInstalled, installAttachedHooks, repairWorkspaceHooks } from './hooksManager';
import { decideProfileInclusion, loadProfileTurns, saveProfileTurns, resetProfileTurns, DEFAULT_PROFILE_EVERY_N } from './core/profileCadence';
import { ConfigManager } from './configManager';
import { createAgentBackup, uploadAgentBackup, downloadAgentBackup, restoreAgentBackup, isTrustedDownloadUrl } from './agentBackup';
import { CLI_VERSION } from './version';
import { machineIdentity } from './machineIdentity';
import { loadTaskGitEntry, loadPrState, preparePrBranch, resumePrBranch, publishPr, prModePromptBlock, publicCommitMessage, removeTaskGitSpec, type PrState, type PublishResult } from './git/prFlow';

// ---------------------------------------------------------------------------
// Persistent-CLI predicates (Phase 2). A CLI provider that runs through its
// persistent sibling's in-process client this turn must be treated by the loop
// exactly like that sibling (busy flag, mid-turn steer, session capture, close,
// compact/clear) instead of the exit-file/command path. These mirror the gate
// the dispatcher uses, so both agree per turn. When the gate is off (or the
// transport is unavailable) they return false and the legacy command handling
// applies — nothing regresses.
// ---------------------------------------------------------------------------
/** claude-cli is reusing the claude-tui StructuredClient this turn. */
function claudeCliIsPersistent(p?: string): boolean { return p === 'claude-cli' && claudeCliPersistentEnabled(); }
/** copilot-cli is reusing the copilot-sdk LocalSession this turn. */
function copilotCliIsPersistent(p?: string): boolean { return p === 'copilot-cli' && copilotCliPersistentEnabled(); }
/** opencode-cli is reusing the opencode-sdk server+session this turn. */
function opencodeCliIsPersistent(p?: string): boolean { return p === 'opencode-cli' && opencodeCliPersistentEnabled(); }
/** Provider runs on the persistent claude-tui client (native or claude-cli routed). */
function usesClaudeTuiClient(p?: string): boolean { return p === 'claude-tui' || claudeCliIsPersistent(p); }
/** Provider runs on the persistent copilot-sdk session (native or copilot-cli routed). */
function usesCopilotSdkSession(p?: string): boolean { return p === 'copilot-sdk' || copilotCliIsPersistent(p); }
/** Provider runs on the persistent opencode-sdk server (native or opencode-cli routed). */
function usesOpencodeSdkServer(p?: string): boolean { return p === 'opencode-sdk' || opencodeCliIsPersistent(p); }
/** Provider runs THIS turn on the persistent grok ACP session (`grok agent stdio`,
 *  kind 'sdk'): grok-acp always, AND grok-cli/grok-tui when the persistent ACP path
 *  is active (`grokAcpEnabled()`). All three route dispatch through the SAME
 *  `sendGrokAcpPrompt` → ONE long-lived process per ROOT serves every turn with no
 *  per-turn child CLI, so the turn completes when AcpSession.runTurn() RESOLVES (its
 *  busy flag clears; `sendGrokAcpPrompt` writes the real 0/1 exit code at that
 *  instant, which `onCliExit` still reads to classify clean/error) rather than when
 *  a per-message exit file appears. The exit-file poll/sentinel fallback below is a
 *  per-turn-spawn concept the ACP session never satisfies, so these turns are carved
 *  out of it. `isGrokAcpBusy`/`hasGrokAcpSession` are keyed on the per-ROOT session,
 *  not the provider label, so the carve-out behaves identically for grok-cli/grok-tui
 *  as for grok-acp.
 *
 *  When `root` is supplied the carve-out additionally requires a LIVE ACP session for
 *  grok-cli/grok-tui (`hasGrokAcpSession(root)`): if ACP startup FELL BACK to the
 *  one-shot headless child (which writes its OWN exit file on its own schedule) there
 *  is no live session, `isGrokAcpBusy` would read stale-false, and the exit-file path
 *  MUST still apply — else `cliIsRunning` could report "not running" mid-turn and
 *  double-dispatch. grok-acp ignores `root` (it is ACP by definition). When
 *  `grokAcpEnabled()` is false, grok-cli/grok-tui run the legacy one-shot/tmux path
 *  and this returns false for them — nothing regresses. Called without a `root`
 *  (e.g. the predicate test) it answers the label question: grokAcpEnabled() for
 *  grok-cli/grok-tui. */
export function usesGrokAcpSession(p?: string, root?: string): boolean {
  if (p === 'grok-acp') { return true; }
  if ((p === 'grok-cli' || p === 'grok-tui') && grokAcpEnabled()) {
    return root === undefined ? true : hasGrokAcpSession(root);
  }
  return false;
}

// ---------------------------------------------------------------------------
// TaskLoopRunner — mirrors PHP Loop.php
// ---------------------------------------------------------------------------

export type LoopState = 'idle' | 'running' | 'stopping' | 'paused';

/**
 * After `_waitForTaskCompletion` resolves, decide whether the SUCCESS/completion
 * path (`task_done` → COMPLETED, `task_progress` → WORKING, completedCount++)
 * should run. It must NOT run for a task that PROVIDER-HARD-FAILED during the
 * wait: the hard_fail branch resolves() (so cleanup runs) but the task did not
 * complete — it was flagged `[~]` blocked and already reported `task_fail`
 * (TASK_STATE_FAILED). Falling through would emit COMPLETED + WORKING and leave
 * the office badge stuck 'working' after a failure. A fresh `[ ]` dispatch clears
 * the blocked flag BEFORE the wait, so a genuine completion has
 * blockedBeforeWait === false && blockedAfterWait === false and runs normally;
 * only a task that TRANSITIONED to blocked during this wait is skipped.
 */
export function taskHardFailedDuringWait(blockedBeforeWait: boolean, blockedAfterWait: boolean): boolean {
  return blockedAfterWait && !blockedBeforeWait;
}

/**
 * Default number of times a stranded `[~]` in-progress task (the CLI exited
 * without completing it) is reset to pending `[ ]` and re-attempted before it
 * is finally flagged BLOCKED / needs-attention. Overridable per-agent via
 * `settings.maxStrandRetries`. A crashed / StopFailure'd task is NEVER marked
 * done — correctness over efficiency: re-doing a task the agent actually
 * finished (safe, wasteful) beats reporting a half-done task as complete
 * (unsafe). The user explicitly prefers never-false-done.
 */
export const MAX_STRAND_RETRIES = 3;

/** Completed [x] lines kept in TODO.md at a turn boundary (env AUTODEV_TODO_KEEP_DONE; 0 = off). */
export function todoKeepDone(env: NodeJS.ProcessEnv = process.env): number {
  const v = Number(env['AUTODEV_TODO_KEEP_DONE']);
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 50;
}
/** A task left [~] (deferred) is continued at most this many times before it is force-closed. */
export const MAX_DEFERRED_TURNS = 10;
/** Archive only once this many MORE than the kept count pile up (no rewrite every turn). */
export const TODO_ARCHIVE_SLACK = 10;

/** Action decided for a single stranded `[~]` task by {@link reconcileStrandedTask}. */
export type StrandAction = 'reset' | 'block';

/**
 * PURE, side-effect-contained reconciliation for ONE stranded `[~]` task on a
 * non-clean CLI exit. Advances the in-memory strand counter and decides whether
 * to reset the task to pending (`reset`, retry) or promote it to blocked /
 * needs-attention (`block`).
 *
 * CRITICAL flood-safety contract: this mutates ONLY the in-memory `strandCount`
 * map and (on `block`) the `blocked` set — it does NOT touch TODO.md. The caller
 * MUST invoke this and let the bookkeeping settle BEFORE any TODO.md write, so a
 * locked / unwritable TODO.md can never cause a flood: the per-task counter
 * still climbs and the task still lands in `blocked` after MAX regardless of
 * whether the reset/blocked-marker write throws or silently fails. Because the
 * caller's stranded filter excludes `blocked` tasks, a given task is reconciled
 * at most `max + 1` times total (max resets, then one block) — never per-second.
 *
 * @param key   Task identity — `t.id ?? t.text` (mirrors _blockedTasks/_pendingRetry keying).
 * @param strandCount  Per-task strand-attempt counter map (mutated).
 * @param blocked      Blocked / needs-attention task-key set (mutated on `block`).
 * @param max   Retry ceiling (default {@link MAX_STRAND_RETRIES}).
 */
export function reconcileStrandedTask(
  key: string,
  strandCount: Map<string, number>,
  blocked: Set<string>,
  max: number = MAX_STRAND_RETRIES,
): { action: StrandAction; count: number } {
  const count = (strandCount.get(key) ?? 0) + 1;
  strandCount.set(key, count);
  if (count > max) {
    blocked.add(key);
    strandCount.delete(key); // done escalating — it is blocked now; free the counter
    return { action: 'block', count };
  }
  return { action: 'reset', count };
}

// ---------------------------------------------------------------------------
// NO-PROGRESS detection (grok / opencode "ACK-without-doing")
//
// Some providers (notably grok auto-mode, and opencode) sometimes ACK a turn
// WITHOUT producing the deliverable: they reply that they will do X, the TODO
// item stays [ ]/[~], no file lands, and the office keeps sending "go on" so the
// run churns while nothing advances. `pickNextTask` never re-picks a `[~]`, so a
// stuck-open item cannot self-advance. This mechanism gives the loop a truthful,
// bounded way out: snapshot a cheap "progress signature" before and after each
// grok/opencode turn; a turn that ends with NO checkbox transition AND no
// workspace file change is a NO-PROGRESS turn. After N consecutive no-progress
// turns on the SAME task, stop re-nudging it and flag it needs-attention (never
// falsely done — preserves the 1.4.183 no-false-done invariant).
// ---------------------------------------------------------------------------

/**
 * Default number of CONSECUTIVE no-progress turns on the same task before it is
 * escalated to blocked / needs-attention. Overridable via
 * `AUTODEV_MAX_NOPROGRESS_TURNS`.
 */
export const MAX_NOPROGRESS_TURNS = 3;

/** Resolve the no-progress ceiling from the env (default {@link MAX_NOPROGRESS_TURNS}). */
export function maxNoProgressTurns(): number {
  const raw = Number(process.env.AUTODEV_MAX_NOPROGRESS_TURNS);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : MAX_NOPROGRESS_TURNS;
}

/**
 * Stable signature of the TODO.md checkbox state — a sorted map of task identity
 * → status marker. Any checkbox transition ([ ]→[~], [~]→[x], …) changes this
 * string. Pure + cheap; the file-mtime half of the full progress signature is
 * added by the loop's `_computeProgressSignature` (which needs fs).
 */
export function todoCheckboxSignature(tasks: Task[]): string {
  return tasks
    .map(t => `${t.id ?? t.text}=${t.status}`)
    .sort()
    .join('\n');
}

// ---------------------------------------------------------------------------
// LOOP-level no-progress guard (1.10.16) — extends the per-task guard below.
//
// The per-task guard escalates ONE task that keeps being re-sent. It cannot see a
// loop that runs turn after turn on nothing it can close: a grok team leader re-
// answered day-old teammate messages 18 times an hour (TODO.md edits counted as
// "progress", and its steered turns were not tasks at all). This guard counts the
// loop's turns since the last REAL progress — a task closed (done or failed), a
// new task or message from outside, a git commit, or a working-tree change outside
// the loop's own files — and after N such turns pauses the loop (`loop_paused`
// {reason:'no_progress'}) until `/resume`, `/retry`, new input or a fresh conversation.
// ---------------------------------------------------------------------------

/** Default number of consecutive no-progress turns before the loop pauses. */
export const NO_PROGRESS_PAUSE_TURNS = 6;

/** The pause threshold: env AUTODEV_NO_PROGRESS_PAUSE_TURNS, else settings, else 6. 0 = off. */
export function noProgressPauseTurns(setting?: number, env: NodeJS.ProcessEnv = process.env): number {
  const pick = (v: unknown): number | null => {
    if (v === undefined || v === null || String(v).trim() === '') { return null; }
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
  };
  return pick(env['AUTODEV_NO_PROGRESS_PAUSE_TURNS']) ?? pick(setting) ?? NO_PROGRESS_PAUSE_TURNS;
}

/** What the loop counts as progress, snapshotted at a turn boundary. */
export interface LoopProgressMark {
  /** Tasks closed so far (task_done + task_fail). */
  closed: number;
  /** New tasks / messages from outside so far. */
  input: number;
  /** git HEAD ('' outside a repo). */
  head: string;
  /** Working-tree signature, loop-owned files excluded. */
  tree: string;
}

/** Which progress signals differ between two marks. PURE. */
export function loopProgressSignals(a: LoopProgressMark, b: LoopProgressMark): string[] {
  const out: string[] = [];
  if (a.closed !== b.closed) { out.push('task_closed'); }
  if (a.input !== b.input) { out.push('new_input'); }
  if (a.head !== b.head) { out.push('commit'); }
  if (a.tree !== b.tree) { out.push('files'); }
  return out;
}

/**
 * One turn ended: compare against the mark of the last progress. PURE.
 * Progress → the mark moves, the count resets. None → count+1; `pause` once the
 * count reaches `max` (never when `max` is 0).
 */
export function reconcileLoopProgress(
  base: LoopProgressMark | null, cur: LoopProgressMark, count: number, max: number,
): { base: LoopProgressMark; count: number; pause: boolean; signals: string[] } {
  if (!base) { return { base: cur, count: 0, pause: false, signals: [] }; }
  const signals = loopProgressSignals(base, cur);
  if (signals.length) { return { base: cur, count: 0, pause: false, signals }; }
  const next = count + 1;
  return { base, count: next, pause: max > 0 && next >= max, signals };
}

/**
 * Files and folders the LOOP and its agent write every turn — never "progress".
 * Root-level names (case-insensitive) and folder names skipped at any depth.
 */
export const LOOP_OWNED_ROOT_FILES: ReadonlySet<string> = new Set([
  'todo.md', 'done.md', 'tasks.md', 'notes.md', 'scratchpad.md', 'journal.md', 'contracts.md',
  'soul.md', 'lessons.md', 'summary.md', 'program.md', 'memory.md', 'agents.md', 'claude.md', 'grok.md',
  '.mcp.json', 'opencode.json', '.opencode.json',
]);
export const LOOP_OWNED_DIRS: ReadonlySet<string> = new Set(['.autodev', '.autodev-journal', '.claude', '.grok', '.opencode']);

/** Action decided for one task's no-progress state by {@link reconcileNoProgress}. */
export type NoProgressAction = 'progress' | 'noprogress' | 'block';

/**
 * PURE, side-effect-contained reconciliation for ONE task's no-progress state at
 * the end of a turn. Mirrors {@link reconcileStrandedTask}'s flood-safety
 * contract: mutates ONLY the in-memory `counts` map and (on `block`) the
 * `blocked` set — never TODO.md. The caller applies the honest needs-attention
 * reporting AFTER this settles the bookkeeping, so a locked/unwritable TODO.md
 * can never prevent escalation.
 *
 * @param key           Task identity — `t.id ?? t.text`.
 * @param changed       Did the progress signature change this turn? (a checkbox
 *                      transition OR a workspace file mtime/size/count change)
 * @param taskStillOpen Is the task still un-done ([ ]/[~], not [x])?
 * @param counts        Per-task consecutive-no-progress counter (mutated).
 * @param blocked       Blocked / needs-attention task-key set (mutated on block).
 * @param max           Escalation ceiling (default {@link MAX_NOPROGRESS_TURNS}).
 */
export function reconcileNoProgress(
  key: string,
  changed: boolean,
  taskStillOpen: boolean,
  counts: Map<string, number>,
  blocked: Set<string>,
  max: number = MAX_NOPROGRESS_TURNS,
): { action: NoProgressAction; count: number } {
  // Real progress (a checkbox moved or a file changed) OR the task is now done →
  // reset the counter. A task that advanced is NEVER escalated.
  if (changed || !taskStillOpen) {
    counts.delete(key);
    return { action: 'progress', count: 0 };
  }
  const count = (counts.get(key) ?? 0) + 1;
  counts.set(key, count);
  if (count >= max) {
    blocked.add(key);
    counts.delete(key); // done escalating — it is blocked now; free the counter
    return { action: 'block', count };
  }
  return { action: 'noprogress', count };
}

// ---------------------------------------------------------------------------
// Rate-limit + context-length errors
// ---------------------------------------------------------------------------

import { RateLimitError, RateLimitDetector, AuthError, AuthDetector } from './rateLimit';
import { CliExitHandler, recentFailureText, hooksShowToolWorkSince } from './cliExit';
import { LiveNarrationStreamer, appendHookEventLine, stripAnsi } from './core/liveNarration';
import { redactDeep, redactSecrets, redactThenTruncate } from './core/redactSecrets';
import { providerRetryBackoffMs, shouldRetryHardFail, turnFailureExcerpt, failureSignature, nextRepeatCount, REPEATED_FAILURE_LIMIT } from './core/retryBackoff';
import {
  isProviderOutageText, outageExcerpt, outageBackoffMs, outageCeilingMs, providerFamily, outageTimeScale,
  OUTAGE_FAIL_REASON, OUTAGE_REPORT_INTERVAL_MS, OUTAGE_REQUEUE_WINDOW_MS,
  readOutageRequeueState, writeOutageRequeueState, workspaceSawOutageSince, shouldRequeueOutageFailure,
} from './core/providerOutage';
import type { AgentRemovedInfo } from './core/agentRemoved';
import { ProviderLoginClient, isLoginFamily, loginOnDisk, type LoginFamily } from './core/providerLogin';
import { markUserStopped } from './core/stopMarker';
import { rebasePrunedOffset } from './core/hookEventsPrune';

class ContextLengthError extends Error {
  constructor(readonly rawMessage: string) {
    super(rawMessage);
    this.name = 'ContextLengthError';
  }
}

/** Thrown when Claude's autocompact is thrashing — /clear is needed. */
class ThrashingError extends ContextLengthError {
  constructor(rawMessage: string) {
    super(rawMessage);
    this.name = 'ThrashingError';
  }
}

// ---------------------------------------------------------------------------
// RetryScheduler — single clearable timer for rate-limit resume
// ---------------------------------------------------------------------------

class RetryScheduler {
  private _timer: NodeJS.Timeout | null = null;

  schedule(ms: number, cb: () => void): void {
    this.clear();
    this._timer = setTimeout(cb, ms);
  }

  clear(): void {
    if (this._timer !== null) { clearTimeout(this._timer); this._timer = null; }
  }
}

export interface LoopCallbacks {
  /** Send a prompt to the active AI provider. messageFile is the absolute path of the written .md file for CLI providers. */
  sendToAi: (prompt: string, taskLabel: string, includeProfile?: boolean, messageFile?: string) => Promise<void>;
  /** Append a message to the extension's output channel */
  log: (msg: string) => void;
  /** Called whenever the loop state changes so the sidebar can refresh */
  onStatusChange: (state: LoopState, currentTask?: string) => void;
  /** Called when Claude's current tool activity changes (undefined = idle/done) */
  onActivityChange?: (activity: string | undefined) => void;
  /** Called once when the queue drains (all tasks done). Used by `--once` to stop. */
  onAllTasksDone?: () => void;
  /** Returns the currently selected provider ID (live, not from settings file) */
  getActiveProvider: () => ProviderId;
  /** Transiently override the active provider (e.g. fallback on rate limit). */
  setActiveProvider?: (id: ProviderId) => void;
  /**
   * Called once when the office removed (deleted) this character — an
   * `agent_removed` frame arrived. The loop has already logged it, written the
   * `.autodev/stopped` marker and stopped the WebSocket reconnecting; the host
   * should now shut down the way a normal stop does. When omitted the runner
   * calls its own stop().
   */
  onRemovedFromOffice?: (reason: string) => void;
  /** Absolute path to the workspace root directory */
  workspaceRoot: string;
  /** File watcher used to monitor TODO.md and output files */
  fileWatcher: IFileWatcher;
  /**
   * The launcher the host dispatches per-turn CLI commands with. Used only as the
   * cancel fallback (`killActive?()`) when the provider has no `cancel()`.
   */
  launcher?: IProcessLauncher;
  /**
   * Host override for stopping the in-flight provider turn on a cancel /
   * interrupt steer (resolves true once the turn ended). Default:
   * `providerRegistry.get(active).cancel?.(root, log)`, then `launcher.killActive?.()`.
   */
  cancelProviderTurn?: (root: string, log: (msg: string) => void) => Promise<boolean>;
  /**
   * `autodev start --todo <file>`: the TODO file for THIS run. Overrides
   * settings.todoPath in memory only (never written to settings.json).
   */
  todoPath?: string;
  /** Called each time start() created the harness engine for this run (P2 attaches here). */
  onHarness?: (h: HarnessHandle) => void;
  /**
   * `harness serve --no-office`: run without any office binding even when
   * .autodev/settings.json has one (in-memory only; settings.json untouched).
   */
  noOffice?: boolean;
}

/** One running-task cancel in flight (§3.5). Exactly one at a time. */
/** Global cap on harness steers held for not-yet-running tasks (plan §6: 100 pending steers). */
export const HELD_STEERS_MAX = 100;

/** A harness steer held for a task that is not running yet. */
interface HeldSteer { id: string; text: string; mode: 'queue' | 'interrupt'; onDelivered?: () => void }

/** Target info on a turn-boundary-buffered harness steer (so it can be dropped with its task). */
interface PendingSteerMeta { taskId: string; steerId: string; mode: 'queue' | 'interrupt'; userAck?: () => void }

interface CancelRecord {
  taskId: string;
  text: string;
  reason: string;
  /**
   * Resolves when the provider cancel settled (or the cancel timeout): true when
   * the provider / launcher CONFIRMED the turn ended, false when it could not.
   */
  done: Promise<boolean>;
  /** A4: the provider was asked again once sendToAi returned (at most once). */
  recancelled?: boolean;
  /** Resolves after _finalizeCancelled rewrote the line + emitted the lifecycle event. */
  finalized: Promise<void>;
  resolveFinalized: () => void;
  /** Interrupt steer: re-dispatch the same task with this steer prepended. */
  resume?: { text: string; steerId: string; onDelivered?: () => void };
}

/** Relative path of the per-turn correlation file hook scripts stamp lines from. */
export const CURRENT_TURN_FILE = path.join('.autodev', 'current-turn.json');

/** B12: hook lines the bus-mode office forwarder may hold for the next tick. */
const BUS_FWD_QUEUE_MAX = 2_000;

/** B8: an `AgentThought` (reasoning) hook line — local only, never sent to the office. */
export function isThoughtLine(ev: unknown): boolean {
  if (!ev || typeof ev !== 'object') { return false; }
  const o = ev as Record<string, unknown>;
  return o['hook_event_name'] === 'AgentThought' || o['event_type'] === 'agent_thought' || o['event_type'] === 'thinking';
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Read a CLI stdout file and return its content as a UTF-8 string.
 * Handles all BOM variants that PowerShell may write:
 *   \xFF\xFE → UTF-16 LE (Tee-Object default on PS5)
 *   \xEF\xBB\xBF → UTF-8 with BOM (Out-File -Encoding UTF8 on PS5)
 *   no BOM → plain UTF-8 (PS7)
 */
function readOutputFile(filePath: string): string {
  const raw = fs.readFileSync(filePath);
  if (raw.length === 0) { return ''; }
  if (raw[0] === 0xFF && raw[1] === 0xFE) {
    // UTF-16 LE
    return raw.subarray(2).toString('utf16le').trim();
  }
  if (raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF) {
    // UTF-8 BOM
    return raw.subarray(3).toString('utf8').trim();
  }
  return raw.toString('utf8').trim();
}

/** First line of task text, capped at 200 chars — safe to post to Discord. */
function discordLabel(taskText: string): string {
  const first = taskText.split('\n')[0].trim();
  // Redact the whole first line, then cut. A token that starts near character
  // 200 used to lose its prefix and survive in the Discord title.
  const redacted = redactSecrets(first);
  return redacted.length > 200 ? redacted.slice(0, 197) + '\u2026' : redacted;
}

function resolveGitInfo(workDir: string): { gitRepo: string; gitBranch: string } {
  const run = (cmd: string) => {
    try { return execSync(cmd, { cwd: workDir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); }
    catch { return ''; }
  };
  return {
    gitRepo:   run('git remote get-url origin'),
    gitBranch: run('git rev-parse --abbrev-ref HEAD'),
  };
}

export class TaskLoopRunner implements LoopControl {
  private _state: LoopState = 'idle';
  private _currentTask: string | undefined;
  private _taskWatcher: IDisposable | undefined;
  private _iterations = 0;
  private _cb: LoopCallbacks | undefined;
  private _webhook: WebhookClient | null = null;
  private _settings: AutodevSettings | undefined;
  private _workspaceRoot: string | undefined;
  private _discordPoller: DiscordPoller | null = null;
  private _discordGateway: DiscordGateway | null = null;
  private _webhookPoller: WebhookPoller | null = null;
  /** Set when an agent_removed frame arrived for this character (reset per start()). */
  private _removedFromOffice = false;
  private _emailPoller: EmailTaskPoller | null = null;
  /**
   * Resolves once the connect-time skill set has been written. The first
   * provider turn waits on it (bounded) so the runner discovers skills that
   * arrive with the connection. A reconnect does not arm it again: files
   * already on disk stay, and a later frame still full-replaces them.
   */
  private _skillsReady: Promise<void> | null = null;
  private _markSkillsReady: (() => void) | null = null;
  /** Latest skill frame not yet applied because the opt-in was off. */
  private _bufferedSkills: unknown[] | null = null;
  /** Office `version` that arrived with `_bufferedSkills`, when the frame had one. */
  private _bufferedSkillVersion: string | undefined;
  /** True after we last told the server "all_tasks_done" — cleared on task_start.
   *  Used to re-assert idle state on WS reconnect, otherwise agent_online flips
   *  the server-side status back to 'active' even though we have no work. */
  private _idleNotified = false;
  private _pollerIntervals: NodeJS.Timeout[] = [];
  private _hooksFileOffset = 0;
  /** Recently-forwarded hook-line hashes → first-seen timestamp (ms).
   *  Used to suppress byte-identical hook events that get appended multiple
   *  times to the shared JSONL (Copilot CLI fires the same hook from every
   *  parallel session in the same workspace, all writing to one homedir
   *  file). Entries older than HOOKS_DEDUPE_WINDOW_MS are pruned each tick. */
  private _hookLineSeen = new Map<string, number>();
  /** Per-transcript byte offsets for the start-path Claude usage tailer (keyed
   *  by transcript_path), so each tick reads only newly-appended lines and a
   *  50k-line transcript stays cheap. First sight of a large transcript starts
   *  at its end — prior-session turns must NOT be billed to the current task. */
  private _claudeUsageOffsets = new Map<string, number>();
  /** Latest token/context snapshot parsed from a Claude session transcript.
   *  The claude-cli `autodev start` path fires no token-bearing hook — usage
   *  lives only in ~/.claude/projects/…/<id>.jsonl, whose path each hook carries
   *  as transcript_path. Attached to forwarded frames that lack their own usage
   *  so the office gets per-task tokens for Claude, matching mcpOperate. */
  private _claudeLastUsage: UsagePayload | null = null;
  private _claudeLastModel: string | null = null;
  private _taskCompletionAbort: (() => void) | null = null;
  private _retryScheduler = new RetryScheduler();
  private _resumeResolve: (() => void) | null = null;
  /** Referenced interval for a pause that has no resume timer. A pending promise
   *  does not keep the process alive, and the login watcher is absent for providers
   *  whose sign-in is not a file. Cleared when the pause ends. */
  private _pauseHold: ReturnType<typeof setInterval> | null = null;
  /** Resolves the idle no-task sleep early when a poller appends a new task. */
  private _idleSleepWake: (() => void) | null = null;
  private _resumeAt: Date | undefined;
  /** When the loop is paused for reauth/rate-limit, the event+payload to re-emit
   *  on a WS reconnect INSTEAD of agent_online/task_start. Reconnects are routine
   *  (heartbeat, NAT blips, server restart); without this a reconnect during a
   *  pause flips the server status back to active/working and erases the
   *  operator's 'needs reauth' / 'rate limited' badge, stranding the agent.
   *  Cleared on retry()/resume. */
  private _pauseReason: { event: WebhookEvent; payload: Record<string, unknown> } | null = null;
  /** A run that must end (`--once`, `--exit-when-done`): nobody will sign in, so fail the task instead of waiting. */
  failWhenSignedOut = false;
  /** Sign-ins the office owner starts from the browser. */
  private _providerLogin: ProviderLoginClient | null = null;
  /** When the loop last went on after a sign-in: a login that still fails must not spin. */
  private _loginRetryAt = 0;
  private _loginRetryWaitMs = 0;
  /** When fallback is active: the saved main provider and when to switch back. */
  private _mainProviderBeforeFallback: ProviderId | null = null;
  private _mainProviderResumeAt: Date | undefined;
  private _gitRepo: string = '';
  private _gitBranch: string = '';
  private _hostname: string = '';
  private _completedCount = 0;
  private _failedCount = 0;
  private _loopStartTime = 0;
  /** Task lines that have already had /compact run — prevents infinite compact loops. */
  private _compactedTaskLines = new Set<number>();
  /** True while a compact operation is in progress — prevents nested/recursive compacts. */
  private _compacting = false;
  /** Timestamp (ms) when compact was last run — used to throttle auto-compact (minimum 2min between compacts). */
  private _lastCompactTime = 0;
  /** Dispatch attempt counter per task key (id or text). After 3 failed attempts the
   *  loop force-marks the task done so it doesn't block the queue indefinitely. */
  private _taskAttempts: Map<string, number> = new MirroredMap((k, v) => this._mirror('loopAttempts', k, v));
  /** Task keys (id or text) flagged as provider hard-failures this session.
   *  These must NOT be auto-completed by the give_up / stranded-[~] heuristics —
   *  a blocked task stays [~] + reported failed until it is retried. Cleared when
   *  a fresh [ ] dispatch of the same task begins (provider presumably recovered). */
  private _blockedTasks: Set<string> = new MirroredSet((k, v) => this._mirror('blocked', k, v));
  /** Per-task PROVIDER hard-failure retry counter (id or text). Distinct from
   *  _taskAttempts (which counts turns that RAN but did not mark the task done).
   *  A transient hard-failure (token blip / timeout / watchdog no-output / crash
   *  / session-error) is retried with exponential backoff up to
   *  settings.maxProviderRetries (default 10) before the task is finally
   *  reported failed/blocked. Reset when the task completes or gets a fresh
   *  [ ] dispatch. `reauth_required` is never counted here (it has its own
   *  pause/resume path). */
  private _hardFailAttempts: Map<string, number> = new MirroredMap((k, v) => this._mirror('hardFailAttempts', k, v));
  /** Per task: the last hard-failure signature (reason + provider error excerpt)
   *  and how many times in a row it repeated. The same failure
   *  REPEATED_FAILURE_LIMIT times ends the retries early. */
  private _failSigs = new Map<string, { sig: string; n: number }>();
  /** Task keys queued for a provider-hard-failure RETRY: left [~] in-progress
   *  and NON-blocked so the loop re-dispatches them (rather than the
   *  stranded-[~] cleanup auto-marking them done). Consumed when the loop
   *  re-picks the task for re-dispatch. */
  private _pendingRetry: Set<string> = new MirroredSet((k, v) => this._mirror('pendingRetry', k, v));
  /** Tasks whose last turn ended DEFERRED ([~] left on purpose) — not a completion. */
  private _deferredTurn: Set<string> = new Set();
  /** Consecutive deferred turns per task (capped by MAX_DEFERRED_TURNS). */
  private _deferredCount: Map<string, number> = new Map();
  /** 1.10.3: the provider is DOWN (5xx / unavailable / overloaded / connection
   *  errors) while running `taskKey`. Outages never use the _hardFailAttempts
   *  budget: the task stays [~] and is probed with outageBackoffMs until the
   *  provider answers or providerOutageMaxMinutes passes. `nominalWaitedMs` is
   *  the sum of the scheduled waits (== wall time in production; lets tests
   *  compress time with AUTODEV_OUTAGE_TIME_SCALE). */
  private _outage: {
    taskKey: string; task: { text: string; id?: string }; provider: string; family: string; label: string;
    since: number; attempts: number; nominalWaitedMs: number; lastReportAt: number; nextTryAt: number; message: string;
  } | null = null;
  /** Per-task STRAND counter (id or text). Incremented each time the CLI exits
   *  leaving this task `[~]` in-progress without completing it. While ≤
   *  maxStrandRetries the task is reset to pending `[ ]` and re-attempted; past
   *  the ceiling it is promoted to _blockedTasks (needs-attention) and NEVER
   *  marked done. Advances purely in-memory BEFORE any TODO.md write so a
   *  locked/unwritable TODO.md can never flood the stranded sweep. */
  private _strandCount: Map<string, number> = new MirroredMap((k, v) => this._mirror('strandCount', k, v));
  /** Per-task CONSECUTIVE no-progress-turn counter (id or text). A grok/opencode
   *  turn that ends with no TODO checkbox transition AND no workspace file change
   *  ("ACK-without-doing") increments this; after maxNoProgressTurns() the task
   *  is promoted to _blockedTasks (needs-attention, NEVER done) and the loop
   *  stops re-nudging it. Reset to 0 on any real progress (a moved checkbox or a
   *  changed file). */
  private _noProgressCount: Map<string, number> = new MirroredMap((k, v) => this._mirror('noProgressCount', k, v));
  /** Tasks already retried once in a fresh conversation after a stall (per run). */
  private readonly _freshRetried = new Set<string>();
  /** AUTODEV_NO_PROGRESS_FRESH_RETRY=0 turns the fresh-conversation retry off. */
  private _freshRetryOn(): boolean { return process.env['AUTODEV_NO_PROGRESS_FRESH_RETRY'] !== '0'; }
  /** Counts completed tasks since the last auto-compact run. */
  private _autoCompactCounter = 0;
  /** Counts completed tasks since the last session reset. */
  private _resetSessionCounter = 0;
  /** Counts tasks dispatched since the last profile-included send (diagnostics;
   *  the authoritative cadence counter is persisted in .autodev/.profile-turns). */
  private _profileSentCounter = 0;
  /** Set when a fresh session was just established (session reset): the next
   *  dispatch must re-inject the profile because the carried context is gone. */
  private _forceProfileNextTurn = false;
  /** Set when the NEXT turn's context was just refreshed/lost (session reset OR a
   *  /compact): that turn's cadence reminder should point the agent AT its anchors
   *  (read SOUL/PROGRAM) rather than the "already loaded, continue" TODO nudge. */
  private _contextRefreshedNextTurn = false;
  /** Manages all "every N tasks" periodic action counters. */
  private readonly _periodicMgr = new PeriodicActionManager();
  // ── autoresearch verify_and_keep gate (opt-in via .autodev/CONTROL.md) ──
  // ALL of these are inert unless a CONTROL.md ships a `verify` command. With no
  // spec (_controlSpec null / gate inactive) every path below is skipped and the
  // loop behaves byte-for-byte as it does today.
  /** Parsed .autodev/CONTROL.md, or null when absent (=> today's behavior). */
  private _controlSpec: ControlSpec | null = null;
  /** taskKey → git HEAD sha captured before the task's FIRST dispatch (revert target). */
  private _preTaskCommit = new Map<string, string>();
  /** taskKey → mechanical auto-fix passes already spent on this task. */
  private _verifyMech = new Map<string, number>();
  /** A verify failure hint to fold into the NEXT dispatch of the matching task. */
  private _pendingFixHint: { key: string; text: string } | null = null;

  // ── LoopControl / harness seams (core/loopControl.ts, plan §3.4-§3.5) ──────
  /** Id of the task whose turn is in flight (G15) — cleared at the commit point. */
  private _currentTaskId: string | undefined;
  /** Per-task provider turn counter → turn_id `t-<n>` (current-turn.json). */
  private _turnTask: string | null = null;
  private _turnSeq = 0;
  private _currentTurnId: string | null = null;
  /** The one running-task cancel / interrupt in flight (cancel invariant). */
  private _cancel: CancelRecord | null = null;
  /** Durable cancelled ids (queued cancels + running cancels). */
  private readonly _tombstones = new TaskTombstones();
  /** The ONE enqueue body (+ TodoTaskVerifier), shared with the office WS path. */
  private readonly _enqueuer = new TaskEnqueuer({
    getTodoPath: () => this._todoFile(),
    onWake: () => this._wakeIdleSleep(),
    // A NEW task from outside (office / harness) is progress and lifts a no-progress pause.
    onEnqueued: (_id, appended) => { if (appended) { this._noteExternalInput('new_task'); } },
    log: (m) => this._cb?.log(m),
    getWorkspaceRoot: () => this._workspaceRoot ?? this._cb?.workspaceRoot,
  });
  private readonly _lifecycleListeners = new Set<LifecycleListener>();
  private readonly _steerDeliveredListeners = new Set<SteerDeliveredListener>();
  /** Task keys the engine force-marked [x] (give_up) — their task_done says verified:false. */
  private readonly _forcedDone = new Set<string>();
  /** An interrupted task to re-dispatch next with the steer prepended. */
  private _resumeDispatch: { taskId: string; text: string; steerId: string; onDelivered?: () => void } | null = null;
  /** Upper bound on waiting for the provider to confirm a cancelled turn ended. */
  cancelTimeoutMs = 35_000;
  private readonly _steerAcceptedListeners = new Set<SteerAcceptedListener>();
  // ── harness engine (src/harness/engine.ts) — one per start(), null when disabled ──
  private _engine: HarnessEngine | null = null;
  /**
   * AUTODEV_HARNESS_ENGINE kill switch, read once per start() (A7). Off restores
   * the pre-1.5 TODO.md behaviour: no stable-id write-back, a blocked task stays
   * `[~]` (no `## Failed` move), random A2A task ids (webhook.ts).
   */
  private _harnessOn = true;
  /** Round 2 #4: the reminder sendToAi in flight (null when none). */
  private _reminderSend: Promise<unknown> | null = null;
  /** Round 3 #4: a late cancel of a turn started after its task's cancel was finalized (awaited before the next pick / send). */
  private _lateCancel: Promise<void> | null = null;
  /** Round 2 #4: the last running task whose cancel was finalized. */
  private _lastCancelledId: string | null = null;
  /** B12: hook lines the bus forwarder will send on the next tick (bounded). */
  private _busFwdQueue: Array<{ line: Record<string, unknown>; sessionName: string | undefined }> = [];
  private _busFwdScheduled = false;
  private readonly _harnessListeners = new Set<(h: HarnessHandle) => void>();
  /** Outcome the next turn.ended reports (hard-fail classification); reset per turn. */
  private _turnOutcome: TurnOutcome | undefined;
  /** Bus-mode office forwarder unsubscribe (hookForwarder: 'bus'). */
  private _busForwarderUnsub: (() => void) | null = null;

  get state(): LoopState { return this._state; }
  /** Id of the task whose turn is currently in flight, if any. */
  get currentTaskId(): string | undefined { return this._currentTaskId; }
  /** This runner as its LoopControl seam (harness server / stdio / tests). */
  get control(): LoopControl { return this; }
  get currentTask(): string | undefined { return this._currentTask; }
  get resumeAt(): Date | undefined { return this._resumeAt; }
  /**
   * The live harness engine of the running loop ({engine, bus, registry,
   * control}), or null when the loop is not running / the engine is disabled
   * (AUTODEV_HARNESS_ENGINE=0). Transports attach here.
   */
  get harness(): HarnessHandle | null {
    const e = this._engine;
    return e && !e.closed ? e.handle : null;
  }
  /** Called with the handle each time a start() creates its engine. Returns an unsubscribe fn. */
  onHarness(listener: (h: HarnessHandle) => void): () => void {
    this._harnessListeners.add(listener);
    return () => { this._harnessListeners.delete(listener); };
  }
  private _liveEngine(): HarnessEngine | null {
    const e = this._engine;
    return e && !e.closed ? e : null;
  }
  /** G2: mirror a per-task counter into the registry (write-through; never read back yet). */
  private _mirror(field: 'loopAttempts' | 'blocked' | 'hardFailAttempts' | 'pendingRetry' | 'strandCount' | 'noProgressCount', key: string, value: number | boolean | undefined): void {
    this._engine?.mirror(field, key, value);
  }

  // ── git primitives for the verify_and_keep gate ───────────────────────────
  // Only ever called on gate-active paths (CONTROL.md present). All swallow
  // errors so a non-git or dirty-index workspace never crashes the loop.
  /** git with an argv array. Never a shell: the commit message is office task text. */
  private _git(root: string, args: readonly string[]): string {
    try {
      return execFileSync('git', args as string[], {
        cwd: root,
        stdio: ['ignore', 'pipe', 'ignore'],
        encoding: 'utf8',
        windowsHide: true,
      }).trim();
    } catch { return ''; }
  }
  /** Current HEAD sha, or '' if not a git repo / no commits. */
  private _gitHead(root: string): string { return this._git(root, ['rev-parse', 'HEAD']); }
  /** Hard-reset the working tree back to a previous commit (discard the task's work). */
  private _gitResetHard(root: string, sha: string): void {
    if (/^[0-9a-f]{4,64}$/.test(sha)) { this._git(root, ['reset', '--hard', sha]); /* sha is hex: not an option. `reset --hard --end-of-options` fails on git 2.34 */ }
  }
  /** Stage everything and commit; a no-op commit (nothing changed) is swallowed. */
  private _gitCommitAll(root: string, message: string, taskId?: string): void {
    this._git(root, ['add', '-A']);
    // On a public PR branch the message must not carry an internal link. No-op otherwise.
    // Passed as one argv element, so quotes and `$(...)` in the task text are data.
    const safe = publicCommitMessage(root, taskId, message).split('\n')[0].slice(0, 200);
    this._git(root, ['commit', '-m', safe]);
  }
  /** Files changed since `sha` (tracked diff + untracked), repo-relative. */
  private _gitChangedFiles(root: string, sha: string): string[] {
    if (!/^[0-9a-f]{4,64}$/.test(sha)) { return []; }
    const diff = this._git(root, ['diff', '--name-only', '--end-of-options', sha]);
    const untracked = this._git(root, ['ls-files', '--others', '--exclude-standard']);
    const set = new Set<string>();
    for (const f of (diff + '\n' + untracked).split(/\r?\n/)) { if (f.trim()) { set.add(f.trim()); } }
    return [...set];
  }
  /** Compact "+A/-D" line-delta since `sha` for the journal ΔC column. */
  private _gitDeltaComplexity(root: string, sha: string): string {
    if (!/^[0-9a-f]{4,64}$/.test(sha)) { return '-'; }
    const stat = this._git(root, ['diff', '--shortstat', '--end-of-options', sha]);
    const ins = stat.match(/(\d+) insertion/);
    const del = stat.match(/(\d+) deletion/);
    if (!ins && !del) { return '-'; }
    return `+${ins ? ins[1] : 0}/-${del ? del[1] : 0}`;
  }

  /** Manually trigger a /compact on the current session for the given provider/root. */
  async compact(root: string, provider: ProviderId): Promise<void> {
    const log = (m: string) => this._cb?.log(m);

    // Guard: prevent infinite compact loops
    if (this._compacting) {
      log('⚠️  Compact skipped: already compacting (infinite loop prevention)');
      return;
    }

    this._compacting = true;
    log(`🗜 Manual compact triggered (provider: ${provider})`);
    try {
      if (provider === 'claude-cli' && !claudeCliIsPersistent(provider)) {
        let sid = getSessionId(root, 'claude-cli');
        if (!sid) { sid = findLatestClaudeSession(root); }
        if (sid) { await runClaudeCompact(sid, root, log); log('🗜 Compact complete'); }
        else { log('⚠️ Compact: no Claude session ID found'); }
      } else if (usesClaudeTuiClient(provider)) {
        // claude-tui OR a persistent claude-cli — compact the LIVE StructuredClient
        // (spawning a separate `claude … /compact` would fight the held session).
        let sid = getSessionId(root, provider!);
        if (!sid) { sid = getClaudeTuiLatestSessionId(root); }
        if (sid) { await runClaudeTuiCompact(root, sid, log); log('🗜 Compact complete'); }
        else { log('⚠️ Compact: no Claude TUI session ID found'); }
      } else if (provider === 'opencode-cli' && !opencodeCliIsPersistent(provider)) {
        let sid = getSessionId(root, 'opencode-cli');
        if (!sid) { sid = await getLatestOpenCodeSessionId(root, log); }
        if (sid) { await runOpenCodeCompact(sid, root, log); log('🗜 Compact complete'); }
        else { log('⚠️ Compact: no OpenCode session ID found'); }
      } else if (usesOpencodeSdkServer(provider)) {
        await runOpencodeSdkCompact(root, log);
        log('🗜 Compact complete (opencode-sdk)');
      } else {
        log(`⚠️ Compact not supported for provider: ${provider}`);
      }
    } catch (e) {
      log(`⚠️ Compact failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this._compacting = false;
      this._lastCompactTime = Date.now();
      // After a compact the window was summarized — the identity/protocol pillars
      // may have been dropped. Force the NEXT turn to re-inject the profile and
      // point the agent back AT its anchors (read SOUL/PROGRAM), one of the three
      // moments the intention reminders are allowed to fire (start / compact / 200).
      this._forceProfileNextTurn = true;
      this._contextRefreshedNextTurn = true;
      if (this._workspaceRoot) { resetProfileTurns(this._workspaceRoot); }
    }
  }

  /** Manually trigger a /clear on the current Claude session for the given provider/root. */
  async clearSession(root: string, provider: ProviderId): Promise<void> {
    const log = (m: string) => this._cb?.log(m);
    log(`🗑 Manual /clear triggered (provider: ${provider})`);
    try {
      if (provider === 'claude-cli' && !claudeCliIsPersistent(provider)) {
        let sid = getSessionId(root, 'claude-cli');
        if (!sid) { sid = findLatestClaudeSession(root); }
        if (sid) {
          await runClaudeClear(sid, root, log);
          clearSessionId(root, 'claude-cli');
          log('🗑 /clear complete — session reset');
        } else { log('⚠️ /clear: no Claude session ID found'); }
      } else if (usesClaudeTuiClient(provider)) {
        // claude-tui OR a persistent claude-cli — /clear the LIVE StructuredClient.
        let sid = getSessionId(root, provider!);
        if (!sid) { sid = getClaudeTuiLatestSessionId(root); }
        if (sid) {
          await runClaudeTuiClear(root, sid, log);
          clearSessionId(root, provider!);
          log('🗑 /clear (TUI) complete — session reset');
        } else { log('⚠️ /clear: no Claude TUI session ID found'); }
      } else {
        log(`⚠️ /clear not supported for provider: ${provider}`);
      }
    } catch (e) {
      log(`⚠️ /clear failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Harness pause (P2): reason while a client asked the loop to stop picking
   * tasks. ONLY resume() clears it — a rate-limit auto-resume (retry()), an
   * office `/resume` and an in-process restart all leave the loop parked.
   */
  private _userPause: string | null = null;

  /**
   * Harness `POST /v1/agent/pause`: stop picking new tasks. Takes effect at the
   * next turn boundary (a running turn finishes first); the loop then parks in
   * `paused` until resume().
   */
  pause(reason = 'paused by client'): void {
    if (this._state !== 'running' && this._state !== 'paused') { return; }
    this._userPause = reason;
    this._wakeIdleSleep();
  }

  /** Undo pause() — the only way to clear it; also resumes a rate-limit / reauth pause. */
  resume(): void {
    this._userPause = null;
    if (this._state === 'paused') { this.retry(); }
  }

  /** True while a harness pause is requested or in effect. */
  get pauseRequested(): boolean { return this._userPause !== null; }

  /** Resume the loop after a rate-limit pause. Clears the scheduled timer. */
  retry(): void {
    if (this._state !== 'paused') { return; }
    this._retryScheduler.clear();
    this._resumeAt = undefined;
    this._pauseReason = null;
    this._mainProviderBeforeFallback = null;
    this._mainProviderResumeAt = undefined;
    this._setState('running');
    const r = this._resumeResolve;
    this._resumeResolve = null;
    r?.();
  }

  async start(callbacks: LoopCallbacks): Promise<void> {
    if (this._state === 'running') {
      callbacks.log('Task loop already running');
      return;
    }

    this._cb = callbacks;
    this._iterations = 0;
    this._removedFromOffice = false;
    this._compactedTaskLines.clear();
    this._taskAttempts.clear();
    this._blockedTasks.clear();
    this._hardFailAttempts.clear();
    this._failSigs.clear();
    this._pendingRetry.clear();
    this._deferredTurn.clear();
    this._deferredCount.clear();
    this._outage = null;
    this._strandCount.clear();
    this._noProgressCount.clear();
    this._autoCompactCounter = 0;
    this._resetSessionCounter = 0;
    this._profileSentCounter = 0;
    this._forceProfileNextTurn = false;
    this._contextRefreshedNextTurn = false;
    this._periodicMgr.resetAndPersist(callbacks.workspaceRoot);
    this._hookLineSeen.clear();
    this._claudeUsageOffsets.clear();
    // Load the opt-in control spec. Absent file ⇒ null ⇒ verify_and_keep gate,
    // pre-task snapshots, and revert logic all stay dormant (today's behavior).
    this._controlSpec = callbacks.workspaceRoot ? loadControlSpec(callbacks.workspaceRoot) : null;
    this._preTaskCommit.clear();
    this._verifyMech.clear();
    this._pendingFixHint = null;
    this._forcedDone.clear();
    this._resumeDispatch = null;
    this._cancel = null;
    this._currentTaskId = undefined;
    if (isGateActive(this._controlSpec)) {
      callbacks.log(`🧪 verify_and_keep gate ENABLED — verify: ${this._controlSpec!.verify.join(' && ')} (max_fix_rounds=${this._controlSpec!.max_fix_rounds})`);
    }
    this._setState('running');

    const settings = loadSettingsForRoot(callbacks.workspaceRoot);
    if (callbacks.todoPath) settings.todoPath = callbacks.todoPath;
    if (callbacks.noOffice || officeDisabledByEnv()) { settings.wsUrl = ''; settings.serverBaseUrl = ''; settings.serverApiKey = ''; settings.webhookSlug = ''; }
    // Honor the runtime `-p <provider>` flag when reporting presence. The SDK
    // resolves the EFFECTIVE provider (explicit `-p` option → settings.json →
    // 'claude-tui' default) and exposes it via getActiveProvider(), but
    // loadSettingsForRoot reads DISK only — so settings.provider can be stale or
    // absent relative to the provider actually used to spawn the agent. Merge the
    // effective provider back in so the agent_online meta (both `provider` and
    // resolveConfiguredModel(settings)'s per-provider model lookup) reflects what
    // is really running. Without this, `start -p opencode-cli` on a workspace
    // whose settings.json says (or defaults to) claude reports provider 'claude'
    // with the wrong/empty model.
    const effectiveProvider = callbacks.getActiveProvider?.();
    if (effectiveProvider) settings.provider = effectiveProvider;
    // Same in-memory default/--model fill the dispatcher applies per turn, so the
    // agent_online `model` badge reports the model actually launched.
    applyRuntimeModel(settings, settings.provider, callbacks.workspaceRoot);
    const root = callbacks.workspaceRoot;
    if (!root) {
      callbacks.log('No workspace folder open');
      this._setState('idle');
      return;
    }

    // Loop agents default to resumeSession=true. A continuous loop wants ONE
    // evolving session; running with resume off makes every turn start a fresh
    // provider session. For opencode especially that means a brand-new row in the
    // shared opencode.db each turn — an autonomous loop silently accumulated
    // 55k+ throwaway sessions (660 MB) this way. resumeSession defaults to false
    // (fine for one-shot `send`), so here — at loop start only — we flip it to
    // true UNLESS the user set it explicitly (an explicit `false` is honored, so
    // a deliberately-stateless loop still works). Persisted so the per-turn
    // dispatcher reload (loadSettingsForRoot reads disk) sees it. grok-cli/grok-tui
    // keep their own forced statelessness/resume in the dispatcher regardless.
    // hasExplicitUserSetting also discounts a `false` that init/connect/`config set`
    // merely copied from SETTINGS_DEFAULTS into a full-defaults dump (see
    // settingsLoader.isDefaultsDump) — that is migrated to true here, once.
    {
      const r = applyLoopResumeDefault(root);
      settings.resumeSession = r.resumeSession;
      if (r.migrated) {
        callbacks.log('🔁 Migrating resumeSession=false → true: it was written by a settings dump (init/connect), not set by you. To keep a stateless loop run `autodev config set resumeSession false`.');
      }
      if (r.wrote) {
        callbacks.log('🔁 Loop mode: defaulting resumeSession=true (one evolving session; set it false in settings to run stateless).');
      }
    }

    // opencode tuning keys (opencodeTimeout/opencodeChunkTimeout/opencodeCacheEnabled)
    // were only applied by the VS Code sidebar on change; apply them for CLI loops
    // too. Non-default values only, and `onlyPositive` so a 0 here never strips a
    // hand-tuned timeout/chunkTimeout already in opencode.json.
    if (String(settings.provider).startsWith('opencode')) {
      try {
        if ((settings.opencodeTimeout ?? 0) > 0 || (settings.opencodeChunkTimeout ?? 0) > 0) {
          ConfigManager.applyOpenCodeTimeoutSettings(root, settings.opencodeTimeout ?? 0, settings.opencodeChunkTimeout ?? 0, callbacks.log, { onlyPositive: true });
        }
        if (settings.opencodeCacheEnabled) { ConfigManager.applyOpenCodeCacheSettings(root, true, callbacks.log); }
      } catch { /* non-fatal */ }
    }

    this._settings = settings;
    this._workspaceRoot = root;
    this._tombstones.load(root);
    this._harnessOn = harnessEngineEnabled();
    this._completedCount = 0;
    this._failedCount = 0;
    this._loopStartTime = Date.now();
    this._hostname = os.hostname();
    const git = resolveGitInfo(root);
    this._gitRepo   = git.gitRepo;
    this._gitBranch = git.gitBranch;

    // Build the agent profile ONCE at loop start (moved off the per-message
    // path): regenerate `.autodev/PROGRAM.md`, deploy all bundled `.claude/skills/`
    // (incl. the master `autodev` skill) + per-MCP skills, and re-inject the
    // AGENTS/CLAUDE/Copilot refs. buildMessage no longer does this every turn —
    // it only rebuilds as a fallback if PROGRAM.md is missing at dispatch.
    // rebuildProfile also runs on explicit profile/settings change (Save & Rebuild).
    try {
      rebuildProfile(root);
    } catch (err) {
      callbacks.log(`⚠️ profile rebuild at loop start failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Wire per-provider MCP configs at startup so the A2A tools are always
    // available for whatever provider this agent runs — not just after an
    // `mcp_update` push. Without this, a per-project config (e.g. opencode.json)
    // never gets written and opencode/copilot agents start with no send_message
    // tool. Office-bound only (sync auto-attaches the pixel-office server from
    // serverApiKey); harmless no-op otherwise.
    // Attached folder (the user's own project): always (re)write the loop's
    // per-process provider config under .autodev/ — the provider args point at
    // it — and install hooks for the loop only (copilot ones only when this loop
    // runs copilot). That install does not add AutoDev hooks to tracked settings.
    const attached = isAttachedRoot(root);
    // Every loop start repairs AutoDev hook commands that do not run node,
    // including tracked Claude and Copilot settings. An older build may have
    // pointed those at an editor binary, and a workspace that already has
    // hooks never reinstalls them.
    try {
      const repaired = repairWorkspaceHooks(root);
      if (repaired.warning) { callbacks.log(`⚠️ ${repaired.warning}`); }
    } catch (err) {
      callbacks.log(`⚠️ hook repair failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (attached) {
      try {
        const copilot = String(settings.provider).startsWith('copilot');
        if (settings.hooksEnabled && !areAttachedHooksInstalled(root, { copilot })) {
          const installed = installAttachedHooks(root, { copilot });
          if (!installed.installed && installed.warning) { callbacks.log(`⚠️ ${installed.warning}`); }
        }
      } catch (err) {
        callbacks.log(`⚠️ attached-folder hooks not installed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if ((settings.serverApiKey && settings.serverBaseUrl) || attached) {
      try {
        ConfigManager.syncProjectMcpServers(root, (m) => callbacks.log(m));
        void ConfigManager.reportProjectMcp(root, (m) => callbacks.log(m));
      } catch (err) {
        callbacks.log(`⚠️ startup MCP sync failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    this._webhook = (settings.serverBaseUrl && settings.webhookSlug)
      ? new WebhookClient(
          settings.serverBaseUrl.replace(/\/$/, '') + '/webhook/' + settings.webhookSlug,
          settings.serverApiKey,
          settings.webhookSlug,  // use slug as contextId so server can find the agent
        )
      : null;
    // `cliVersion` rides in the meta merged into every webhook frame — notably
    // the agent_online (hello) frame — so pixel-office can record which CLI
    // version each agent runs (surfacing stale, steer-incapable agents).
    // `model` — the effective friendly model name (Opus 4.8 / kimi-k2.7-code /
    // grok-code). Resolved from the provider's configured override; undefined
    // when the provider runs its account default (office gates the field). Rides
    // in setMeta so it merges into every frame, notably agent_online, where the
    // office records it against the agent for the per-agent model badge.
    const effectiveModel = resolveConfiguredModel(settings);
    this._webhook?.setMeta({ provider: settings.provider, steerMode: this._steerMode(settings.provider), cliVersion: CLI_VERSION, model: effectiveModel, workDir: root, hostname: this._hostname, gitRepo: this._gitRepo, gitBranch: this._gitBranch });

    this._discordPoller = (settings.discordToken && settings.discordChannelId && settings.discordOwners)
      ? new DiscordPoller(settings.discordToken, settings.discordChannelId, settings.discordOwners)
      : null;

    this._discordGateway = settings.discordToken
      ? new DiscordGateway(settings.discordToken)
      : null;

    this._webhookPoller = (settings.serverBaseUrl && settings.serverApiKey && settings.webhookSlug)
      ? new WebhookPoller(settings.serverBaseUrl, settings.serverApiKey, settings.webhookSlug)
      : null;

    // Email task ingestion — pulls IMAP creds from the Email MCP entry's env
    // block. Disabled unless AUTODEV_EMAIL_RECEIVE_TASKS is "true".
    this._emailPoller = this._buildEmailPoller(settings);

    // When the poller is WebSocket-backed, route outbound events through the
    // same WS connection instead of HTTP POST (which fails for ws:// URLs).
    if (this._webhook && this._webhookPoller?.isWebSocket) {
      this._webhook.setWsSender((frame) => this._webhookPoller!.sendFrame(frame));
      // Re-send agent_online once the WS connection is actually established so
      // the server can record the VNC host/port from the live connection context.
      this._webhookPoller.setOnConnect(() => {
        // If the loop is no longer running (stopped or stopping), re-assert
        // offline status on reconnect instead of claiming agent_online.
        if (this._state === 'idle' || this._state === 'stopping') {
          this._notifyWebhook('agent_offline', {
            workDir:   this._workspaceRoot ?? '',
            gitRepo:   this._gitRepo,
            gitBranch: this._gitBranch,
          });
          return;
        }
        // If the loop is paused (reauth / rate-limit), a routine reconnect must
        // NOT re-emit agent_online + task_start — that flips the server status
        // back to active/working and erases the reauth/rate-limit alert, so a
        // stranded agent looks like it is busy working. Re-assert the pause
        // reason instead and never send task_start while paused.
        if (this._state === 'paused') {
          this._reassertPause();
          return;
        }
        this._notifyWebhook('agent_online', {
          // provider + cliVersion so the office labels the agent correctly. Without
          // provider here, a grok/opencode loop (whose hooks are Claude-style) is
          // mis-detected as 'claude' by the office's hook-based fallback.
          provider:           this._settings?.provider,
          steerMode:          this._steerMode(this._settings?.provider),
          cliVersion:         CLI_VERSION,
          model:              this._settings ? resolveConfiguredModel(this._settings) : undefined,
          hostname:           this._hostname,
          // Where this loop runs (salted machine hash, OS user, platform) — agent_online only.
          ...machineIdentity(),
          workDir:            this._workspaceRoot ?? '',
          gitRepo:            this._gitRepo,
          gitBranch:          this._gitBranch,
          // The office version of the skill set on disk ('' when none), so a
          // reconnect with the same set is answered without a full replace.
          skillVersion:       skillSyncHelloVersion(this._workspaceRoot, this._settings?.provider),
          vncEnabled:         this._settings?.vncEnabled ?? false,
          vncHost:            this._settings?.vncEnabled ? (this._settings?.vncHost || undefined) : undefined,
          vncPort:            this._settings?.vncEnabled ? (this._settings?.vncPort ?? 5900) : undefined,
          rdpEnabled:         this._settings?.rdpEnabled ?? false,
          rdpHost:            this._settings?.rdpEnabled ? (this._settings?.rdpHost || undefined) : undefined,
          rdpPort:            this._settings?.rdpEnabled ? (this._settings?.rdpPort ?? 3389) : undefined,
          fileBrowserEnabled: this._settings?.enableFileBrowser ?? false,
          gitEnabled:         this._settings?.gitEnabled ?? false,
          ...mcpCredRefsMeta(),
        });
        // Re-sync working state if the WS dropped mid-task — but while waiting
        // out a provider outage, re-assert THAT (task_start would read WORKING).
        if (this._outage) {
          this._reportOutage(true);
        } else if (this._currentTask) {
          this._notifyWebhook('task_start', {
            iteration: this._iterations,
            task:      { text: this._currentTask, id: this._currentTaskId },
            workDir:   this._workspaceRoot,
            gitRepo:   this._gitRepo,
            gitBranch: this._gitBranch,
          });
        }
        // Re-sync idle state if we previously drained the queue — otherwise the
        // server-side `agent_online` handler flips status back to 'active' and
        // the agent looks busy when it isn't.
        if (!this._currentTask && this._idleNotified) {
          this._notifyWebhook('agent_idle', {
            workDir:   this._workspaceRoot,
            gitRepo:   this._gitRepo,
            gitBranch: this._gitBranch,
          });
        }
      });
    }

    // Pass VNC password so the poller can authenticate incoming vnc_session requests.
    if (this._webhookPoller && settings.vncEnabled && settings.vncPassword) {
      this._webhookPoller.setVncPassword(settings.vncPassword);
    }
    if (this._webhookPoller) {
      this._webhookPoller.setGitEnabled(settings.gitEnabled ?? false);
      this._webhookPoller.setFileBrowserEnabled(settings.enableFileBrowser ?? false);
      // VNC / RDP session bridges are honored only when explicitly enabled —
      // an ungated frame would let a remote party open outbound bridges.
      this._webhookPoller.setVncEnabled(settings.vncEnabled ?? false);
      this._webhookPoller.setRdpEnabled(settings.rdpEnabled ?? false);
      // Wake the idle no-task sleep instantly when a WS-pushed task arrives.
      this._webhookPoller.setOnTaskAppend(() => { this._wakeIdleSleep(); this._retryLoginOnMessage(); });
      // Office user_message tasks go through the SAME enqueue body as the harness
      // (LoopControl.enqueue → TodoTaskVerifier); its deferred task_ack is routed
      // back through the poller at the same moment as before.
      this._webhookPoller.setEnqueuer(this._enqueuer);
      this._webhookPoller.setOnSteer((text, onDelivered, id, messageId) => void this._onOfficeSteer(text, onDelivered, id, messageId));
      this._webhookPoller.setOnSteerWithdrawn((messageId) => { this._withdrawSteer(messageId); });
      this._webhookPoller.setOnCommand((cmd) => this._handleCommand(cmd));
      this._webhookPoller.setOnMcpUpdate((entries, removed, cred) => this._handleMcpUpdate(entries, removed, cred));
      this._webhookPoller.setOnSkillUpdate((skills, version) => this._handleSkillUpdate(skills, version));
      this._webhookPoller.setOnSkillUnchanged(() => this._handleSkillUnchanged());
      this._webhookPoller.setOnSettingsUpdate((s) => this._handleSettingsUpdate(s));
      const loginPoller = this._webhookPoller;
      this._providerLogin?.stop();
      this._providerLogin = new ProviderLoginClient({
        send: (f) => { loginPoller.sendFrame(f); },
        log: (m) => this._cb?.log(m),
        onSignedIn: (family) => this._loginRestored(family, 'signed in from the office'),
      });
      this._webhookPoller.setOnProviderLogin((msg) => this._providerLogin?.handle(msg));
      this._webhookPoller.setOnExportRequest((agentId) => void this._handleExportRequest(agentId));
      this._webhookPoller.setOnRestoreRequest((agentId, downloadUrl) => void this._handleRestoreRequest(agentId, downloadUrl));
      this._webhookPoller.setOnExportConfig((exportEnabled, exportDailyBackup, agentId) => this._handleExportConfig(exportEnabled, exportDailyBackup, agentId));
      this._webhookPoller.setOnAgentRemoved((info) => this._handleAgentRemoved(info), settings.agentId);
    }
    if (this._discordPoller) {
      this._discordPoller.setOnCommand((cmd) => this._handleCommand(cmd));
    }
    if (this._webhookPoller && settings.rdpEnabled) {
      this._webhookPoller.setRdpSettings({
        host:       settings.rdpHost       || undefined,
        port:       settings.rdpPort       ?? 3389,
        username:   settings.rdpUsername   || undefined,
        password:   settings.rdpPassword   || undefined,
        domain:     settings.rdpDomain     || undefined,
        guacWsUrl:  settings.rdpGuacWsUrl  || undefined,
      });
    }

    const todoPath = resolveTodoPath(root, settings.todoPath);
    // A6: a tombstone only guards an id that is still in TODO.md.
    this._pruneTombstones(todoPath);

    // Harness engine (HookBus + TaskRegistry) — live for the whole run, BEFORE the
    // WS forwarder and the provider start, so every hook line / lifecycle frame of
    // this run is seen. Adopts TODO.md in memory (a stranded [~] → interrupted →
    // queued); id-less lines get their stable id written back at dispatch (B1).
    await this._startEngine(root, todoPath, settings, callbacks);

    // Seed Discord cursor to ignore history before the loop started
    if (this._discordPoller) {
      await this._discordPoller.initialize();
    }

    if (this._emailPoller) {
      try {
        await this._emailPoller.initialize();
        callbacks.log('🔧 Email task poller started — checking inbox every 10s');
      }
      catch (e) { callbacks.log(`Email poller init failed: ${e instanceof Error ? e.message : String(e)}`); }
    } else {
      const root = this._workspaceRoot;
      const userMcp = root ? loadProjectUserMcp(root) : {};
      const entry = userMcp['zerolib-email'];
      const env = entry?.env ?? {};
      const reasons: string[] = [];
      if (!entry) reasons.push('no zerolib-email entry in .mcp.json');
      else {
        if (String(env.AUTODEV_EMAIL_RECEIVE_TASKS).toLowerCase() !== 'true') reasons.push('AUTODEV_EMAIL_RECEIVE_TASKS != "true"');
        if (!env.MCP_EMAIL_SERVER_IMAP_HOST) reasons.push('IMAP host missing');
        if (!(env.MCP_EMAIL_SERVER_USER_NAME || env.MCP_EMAIL_SERVER_EMAIL_ADDRESS)) reasons.push('IMAP user/email missing');
        if (!env.MCP_EMAIL_SERVER_PASSWORD) reasons.push('IMAP password missing');
      }
      if (reasons.length) callbacks.log(`🔧 Email task poller NOT started: ${reasons.join('; ')}`);
    }

    // Connect to Discord Gateway so the bot appears online
    this._discordGateway?.connect();

    // Start WebSocket connection (no-op for HTTP pollers). Arm the first-turn
    // skill wait BEFORE start(), so a frame that arrives as the socket opens is
    // observed and written before the provider process is launched.
    if (this._webhookPoller) {
      this._skillsReady = new Promise<void>((resolve) => { this._markSkillsReady = resolve; });
      this._bufferedSkills = null;
      this._webhookPoller.start(todoPath, (msg) => callbacks.log(msg), root);
    }

    // Start independent background polling loops — run even while AI is processing a task
    this._startPollers(todoPath);

    callbacks.log(`autodev-cli v${CLI_VERSION}`);
    callbacks.log(`Task loop starting — TODO: ${todoPath}`);
    this._notifyWebhook('loop_start', {
      provider:  settings.provider,
      workDir:   root,
      gitRepo:   this._gitRepo,
      gitBranch: this._gitBranch,
    });
    this._notifyWebhook('agent_online', {
      provider:           settings.provider,
      steerMode:          this._steerMode(settings.provider),
      cliVersion:         CLI_VERSION,
      model:              effectiveModel,
      hostname:           this._hostname,
      ...machineIdentity(), // where this loop runs — salted hash, never the raw id
      workDir:            root,
      gitRepo:            this._gitRepo,
      gitBranch:          this._gitBranch,
      skillVersion:       skillSyncHelloVersion(root, settings.provider),
      vncEnabled:         settings.vncEnabled ?? false,
      vncHost:            settings.vncEnabled ? (settings.vncHost || undefined) : undefined,
      vncPort:            settings.vncEnabled ? (settings.vncPort ?? 5900) : undefined,
      rdpEnabled:         settings.rdpEnabled ?? false,
      rdpHost:            settings.rdpEnabled ? (settings.rdpHost || undefined) : undefined,
      rdpPort:            settings.rdpEnabled ? (settings.rdpPort ?? 3389) : undefined,
      fileBrowserEnabled: settings.enableFileBrowser ?? false,
      gitEnabled:         settings.gitEnabled ?? false,
      ...mcpCredRefsMeta(),
    });
    this._notifyDiscord('🚀 AutoDev task loop started');

    // Auto-run `cozempic init` for Claude CLI projects so the guard daemon and
    // pruning hooks are wired automatically. OPT-IN ONLY: cozempic is an optional
    // external tool, so this stays OFF unless the workspace explicitly enables
    // `cozempicAutoInit` (default false). When enabled, the user still only needs
    // cozempic on their PATH; no per-project manual step required. Existing wired
    // hooks are never touched — this only governs auto-wiring going forward.
    if (settings.cozempicAutoInit === true && settings.provider === 'claude-cli') {
      this._runCozempicInit(root, callbacks.log.bind(callbacks));
    }

    this._checkDailyBackup(settings.agentId || settings.webhookSlug || undefined);

    try {
      await this._runLoop(todoPath, settings);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      callbacks.log(`Task loop error: ${msg}`);
    }

    // A graceful shutdown (stopGracefully) is still closing providers and flushing
    // buffered steers over the live WS — hold the network teardown below until it
    // is done (it always releases the gate, bounded by its own deadline).
    if (this._shutdownGate) { await this._shutdownGate; }

    // A cancel the loop stopped before finalizing: settle it now (no provider
    // wait — the host is closing the sessions) so the line and the office agree.
    await this._abandonCancel(todoPath);

    const elapsed = Math.round((Date.now() - this._loopStartTime) / 1000);
    this._notifyWebhook('loop_complete', {
      total:     this._completedCount + this._failedCount,
      success:   this._completedCount,
      failed:    this._failedCount,
      elapsed,
      workDir:   root,
      gitRepo:   this._gitRepo,
      gitBranch: this._gitBranch,
    });
    this._notifyWebhook('agent_offline', {
      total:     this._completedCount + this._failedCount,
      success:   this._completedCount,
      failed:    this._failedCount,
      elapsed,
      workDir:   root,
      gitRepo:   this._gitRepo,
      gitBranch: this._gitBranch,
    });
    this._notifyDiscord('👋 AutoDev loop ended');
    this._stopPollers();
    this._enqueuer.stop();
    this._clearCurrentTask();
    this._closeEngine();
    this._webhook = null;
    this._discordPoller = null;
    this._discordGateway?.destroy();
    this._discordGateway = null;
    this._webhookPoller = null;
    if (this._emailPoller) { void this._emailPoller.dispose(); this._emailPoller = null; }
    this._setState('idle');
    callbacks.log('Task loop stopped');
  }

  /** Create this run's harness engine (no-op when disabled). Never throws. */
  private async _startEngine(root: string, todoPath: string, settings: AutodevSettings, callbacks: LoopCallbacks): Promise<void> {
    this._closeEngine();
    if (!harnessEngineEnabled()) { return; }
    let engine: HarnessEngine;
    try {
      engine = new HarnessEngine({
        root,
        control: this,
        todoPath: () => this._todoFile() || todoPath,
        loopView: () => ({ state: this._state, current_task_id: this._currentTaskId ?? null }),
        provider: () => { try { return this._cb?.getActiveProvider?.() ?? this._settings?.provider ?? null; } catch { return this._settings?.provider ?? null; } },
        model: () => { try { return this._settings ? (resolveConfiguredModel(this._settings) ?? null) : null; } catch { return null; } },
        officeBound: () => !!this._webhook,
        maxAttempts: settings.maxTaskAttempts ?? 3,
        log: (m) => callbacks.log(m),
      });
    } catch (err) {
      callbacks.log(`⚠️ harness engine failed to start (continuing without it): ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    this._engine = engine;
    // B1: adoption is in memory only — no startup write-back to TODO.md. The loop
    // writes a line's (salted, stable) id back when it dispatches it.
    await engine.adoptTodo({ startup: true });
    engine.refreshAgentState();
    const h = engine.handle;
    for (const l of [...this._harnessListeners]) { try { l(h); } catch (e) { callbacks.log(`harness listener threw: ${e}`); } }
    try { callbacks.onHarness?.(h); } catch (e) { callbacks.log(`onHarness threw: ${e}`); }
  }

  /** Close this run's engine (flushes tasks.json, closes the bus it created). Idempotent. */
  private _closeEngine(): void {
    const e = this._engine;
    this._engine = null;
    if (e) { try { e.close(); } catch { /* ignore */ } }
  }

  /**
   * The office deleted this character (`agent_removed` frame). The WS poller has
   * already stopped reconnecting. Mark the workspace user-stopped so neither the
   * desktop app nor an `autodev office` supervisor resurrects it, then shut down
   * through the host's normal stop path (start.ts → SIGINT, same as Ctrl+C) or,
   * with no host hook, our own stop(). The workspace itself is left untouched.
   */
  private _handleAgentRemoved(info: AgentRemovedInfo): void {
    if (this._removedFromOffice) { return; }
    this._removedFromOffice = true;
    const where = info.officeSlug ? ` '${info.officeSlug}'` : '';
    this._cb?.log(`⏹ This character was removed from the office${where} (${info.reason}) — stopping the loop. The workspace is kept.`);
    const root = this._workspaceRoot;
    if (root) { markUserStopped(root, `removed from office: ${info.reason}`); }
    const hook = this._cb?.onRemovedFromOffice;
    if (hook) {
      try { hook(info.reason); return; }
      catch (e) { this._cb?.log(`onRemovedFromOffice hook failed: ${e instanceof Error ? e.message : String(e)} — stopping directly`); }
    }
    this.stop();
  }

  /** True once the office removed this character (agent_removed) during this run. */
  get removedFromOffice(): boolean { return this._removedFromOffice; }

  stop(): void {
    if (!this._beginStop()) { return; }
    this._disconnectOnStop();
  }

  /** Released by stopGracefully once providers are closed and steers flushed. */
  private _shutdownGate: Promise<void> | null = null;
  /** Close-flush of the most recently torn-down office socket. */
  private _pollerClosed: Promise<void> = Promise.resolve();

  /**
   * The ONE graceful shutdown (Ctrl+C, SIGTERM, office removal, parent death):
   *   1. stop the loop (no new turns; abort the in-progress wait),
   *   2. `beforeDisconnect` — the host closes persistent provider sessions, so
   *      nothing is still rewriting TODO.md,
   *   3. flush steers buffered for the next turn boundary into TODO.md and ack
   *      them over the still-open socket,
   *   4. let the run loop finish its own cleanup (loop_complete + agent_offline,
   *      then a graceful WS close that flushes those frames),
   *   5. wait — bounded by `timeoutMs` — for the socket and any HTTP webhook POSTs.
   * Durable ACP steers need nothing here: they are on disk before they are acked
   * and a torn-down turn leaves them queued (.autodev/pending-steers.jsonl).
   */
  async stopGracefully(opts: { timeoutMs: number; beforeDisconnect?: () => void | Promise<void> }): Promise<void> {
    const deadline = Date.now() + Math.max(0, opts.timeoutMs);
    const left = (): number => Math.max(0, deadline - Date.now());
    const bounded = async (p: Promise<unknown>, ms: number): Promise<void> => {
      let t: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([p.catch(() => {}), new Promise<void>((r) => { t = setTimeout(r, ms); t.unref?.(); })]);
      if (t) { clearTimeout(t); }
    };
    let release: () => void = () => {};
    const active = this._state === 'running' || this._state === 'paused';
    if (active) { this._shutdownGate = new Promise<void>((r) => { release = r; }); }
    try {
      if (active) { this._beginStop(); }
      try { await bounded(Promise.resolve().then(() => opts.beforeDisconnect?.()), left()); }
      catch (e) { this._cb?.log(`Shutdown: closing provider sessions failed: ${e instanceof Error ? e.message : String(e)}`); }
      if (active) {
        const todoPath = this._workspaceRoot ? resolveTodoPath(this._workspaceRoot, this._settings?.todoPath) : (this._settings?.todoPath || '');
        if (todoPath && this._pendingSteers.length) {
          const n = this._pendingSteers.length;
          await bounded(this._drainPendingSteers(todoPath), left());
          this._cb?.log(`Shutdown: flushed ${n} buffered steer(s) into TODO.md`);
        }
      }
    } finally {
      this._shutdownGate = null;
      release();
    }
    if (!active) {
      await bounded(this._pollerClosed, left());
      return;
    }
    // Let the run loop's tail send loop_complete + agent_offline and close the
    // socket itself; if it is wedged, do the network part here so the office
    // still hears we went offline. Keep a slice of the budget for the flush.
    const reserve = Math.min(1000, Math.floor(opts.timeoutMs / 3));
    const webhook = this._webhook;
    while (this._state !== 'idle' && left() > reserve) { await new Promise((r) => setTimeout(r, 25)); }
    if (this._state !== 'idle') { this._disconnectOnStop(); }
    await bounded(Promise.all([this._pollerClosed, webhook?.flush(left()) ?? Promise.resolve()]), left());
  }

  /** Phase 1 of a stop: no more turns, unblock every wait. False when not running. */
  private _beginStop(): boolean {
    if (this._state !== 'running' && this._state !== 'paused') { return false; }
    this._setState('stopping');
    this._providerLogin?.stop();
    this._retryScheduler.clear();
    this._resumeAt = undefined;
    this._pauseReason = null;
    this._mainProviderBeforeFallback = null;
    this._mainProviderResumeAt = undefined;
    // Unblock _pause() if we're currently suspended
    const r = this._resumeResolve;
    this._resumeResolve = null;
    r?.();
    // Unblock the idle no-task sleep immediately
    const w = this._idleSleepWake;
    this._idleSleepWake = null;
    w?.();
    this._disposeWatcher();
    // Abort any in-progress task wait immediately
    this._taskCompletionAbort?.();
    this._taskCompletionAbort = null;
    this._cb?.log('Task loop stop requested…');
    return true;
  }

  /** Phase 2 of a stop: tell the office we're offline, THEN drop the connection. */
  private _disconnectOnStop(): void {
    // Notify Pixel Office / webhook immediately — don't wait for the _runLoop
    // finally block which may never fire if the WS disconnects before cleanup.
    // This MUST precede _stopPollers(): once the socket is torn down, frames are
    // only queued for a reconnect that never comes (the notice used to be lost).
    this._notifyWebhook('agent_offline', {
      workDir:   this._workspaceRoot,
      gitRepo:   this._gitRepo,
      gitBranch: this._gitBranch,
    });
    // Send discord goodbye right now (don't wait for cleanup path)
    this._notifyDiscord('⛔ AutoDev loop stopped');
    this._stopPollers();
  }

  /**
   * Stop the loop and, once it reaches idle, start it again with the same
   * callbacks. Useful for picking up new MCP server configs etc.
   */
  async restart(): Promise<void> {
    const savedCb = this._cb;
    if (!savedCb) { return; }
    if (this._state !== 'idle') {
      this.stop();
      const deadline = Date.now() + 15_000;
      while ((this._state as LoopState) !== 'idle' && Date.now() < deadline) {
        await new Promise<void>(r => setTimeout(r, 100));
      }
    }
    await this.start(savedCb);
  }

  /** Handle mcp_update: write config, sync providers, restart the loop when it changed. */
  private _handleMcpUpdate(entries: Record<string, unknown>, removed?: string[], cred?: CredOffer): void {
    const root = this._workspaceRoot;
    if (!root) return;
    const log = (m: string): void => { this._cb?.log(m); };
    const finish = (changed: boolean): void => {
      if (!changed) { return; }
      this._cb?.log('🔧 mcp_update: the MCP servers changed — restarting loop…');
      void this.restart();
    };
    let result: boolean | Promise<boolean>;
    try {
      // Nothing new (the same servers are sent on every connect): keep running.
      // `removed`, when present, unloads those office servers. An empty map with
      // no `removed` list is an older sender and changes nothing. A map with no
      // `$cred` placeholder stays synchronous when nothing else is applying.
      // A placeholder resolves first; failure leaves the files alone and does
      // not restart. Applies for one workspace run one at a time, and a result
      // superseded by a newer push is not written.
      result = applyPushedMcp(root, entries, this._settings?.mcpUpdateEnabled === true, log, false, removed, cred);
    } catch (err) {
      log(`⚠️ MCP update failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (result && typeof (result as Promise<boolean>).then === 'function') {
      void (result as Promise<boolean>).then(finish, (err: unknown) => {
        log(`⚠️ MCP update failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      return;
    }
    finish(result as boolean);
  }

  /**
   * Handle a skill_update frame: the sender's FULL effective skill set.
   * Applied immediately when the opt-in is on. When it is off, the frame is
   * kept and applied if a later settings frame turns the opt-in on — a frame
   * that arrives before the opt-in must not be dropped. Does not restart the
   * loop. Reconnects send the set again; the on-disk files and the manifest
   * survive the gap, and the new frame full-replaces only slugs we pushed.
   * A frame whose names and content already match disk does not rewrite files
   * or reload the provider.
   */
  private _handleSkillUpdate(skills: unknown[], version?: string): void {
    this._bufferedSkills = skills;
    this._bufferedSkillVersion = version;
    if (!this._settings?.skillUpdateEnabled) {
      this._cb?.log('🔒 skill_update buffered — skill updates are off; it will apply if they are turned on');
      return;
    }
    this._applyBufferedSkills();
  }

  /** Write the buffered skill frame when the opt-in is on. No-op otherwise. */
  private _applyBufferedSkills(): void {
    const root = this._workspaceRoot;
    const skills = this._bufferedSkills;
    if (!root || !skills || !this._settings?.skillUpdateEnabled) { return; }
    const version = this._bufferedSkillVersion;
    this._bufferedSkills = null;
    this._bufferedSkillVersion = undefined;
    this._commitSkillFrame(root, skills, version);
  }

  /**
   * The office confirmed that the set this hello reported is current: no files
   * to write. Release the first-turn wait.
   */
  private _handleSkillUnchanged(): void {
    const root = this._workspaceRoot;
    if (root) { this._cb?.log(unchangedSkillUpdateDebug(describeProviderSkillLoad(this._settings?.provider, root).via)); }
    const mark = this._markSkillsReady;
    this._markSkillsReady = null;
    mark?.();
  }

  private _commitSkillFrame(root: string, skills: unknown[], version?: string): void {
    const log = (m: string): void => { this._cb?.log(m); };
    try {
      const outcome = applyRemoteSkillFrame(root, this._settings?.provider, skills, version);
      dispatchSkillUpdateLogs(outcome, log, 'loop');
      // Identical reconnect: skill files were not rewritten and the provider
      // is not reloaded. SOUL's skill list is content-idempotent, so this
      // restores a block the user deleted and does not touch the file when
      // it already matches. Do not emit "skills synced" / "Skills: reported".
      // Still tell the office what is loaded, quietly, so a missed report
      // can land on reconnect.
      if (outcome.unchanged) {
        try { applySkillsToSoul(root, outcome.loaded); } catch { /* non-fatal */ }
        void ConfigManager.reportProjectSkills(root, { skills: outcome.loaded, failed: outcome.failures, via: outcome.via, version: outcome.failed.length === 0 ? version : undefined }, quietSkillReportLog(log));
        return;
      }
      // SOUL.md lists the slugs that actually landed. A write failure here must
      // not undo the skill files. The per-turn content-hash reminder picks the
      // change up on the next turn.
      try { applySkillsToSoul(root, outcome.loaded); } catch { /* non-fatal */ }
      void ConfigManager.reportProjectSkills(root, { skills: outcome.loaded, failed: outcome.failures, via: outcome.via, version: outcome.failed.length === 0 ? version : undefined }, log);
    } catch (err) {
      log(`⚠️ skill update failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      // Release the first-turn wait even when the write throws. Holding it
      // would stall the provider, then log that no frame arrived.
      const mark = this._markSkillsReady;
      this._markSkillsReady = null;
      mark?.();
    }
  }

  /**
   * First turn only. When skill updates are on, wait until the connect-time
   * set is on disk or the long timeout. When they are off, wait only a short
   * burst so a settings frame that enables them (and the skill frame beside
   * it) still lands before the provider starts — then give up, so a connection
   * that never pushes skills is not held for the long timeout.
   */
  private async _waitForInitialSkills(): Promise<void> {
    const ready = this._skillsReady;
    this._skillsReady = null;
    if (!ready) { return; }
    const budget = this._settings?.skillUpdateEnabled ? undefined : 2_000;
    const how = await waitForInitialSkillFrame(ready, budget);
    this._applyBufferedSkills();
    if (how === 'timeout' && this._settings?.skillUpdateEnabled && this._markSkillsReady) {
      this._cb?.log('🧩 no skill_update before the first turn — continuing with skills already on disk. A later frame still applies.');
    }
  }

  /**
   * Handle settings_update pushed from pixel-office: live-flip the opt-in gates
   * that control mcp_update / skill_update, so the office can enable them
   * WITHOUT the user hand-editing .autodev/settings.json or restarting the loop.
   *
   * SECURITY — this frame is intentionally NOT gated by any opt-in setting: it
   * IS the mechanism that flips those opt-ins (mcpUpdateEnabled only off: pushed
   * MCP servers are programs, and accepting them is up to the person here). Its trust boundary is the
   * authenticated office WS channel — the very same channel that already
   * delivers mcp_update, tasks and steering to this agent. A STRICT whitelist
   * (whitelistRemoteSettingsUpdate) means a frame can only ever set the two
   * booleans { mcpUpdateEnabled, skillUpdateEnabled } — never arbitrary
   * settings such as serverApiKey, provider, wsUrl or filesystem paths.
   */
  private _handleSettingsUpdate(settings: Record<string, unknown>): void {
    const root = this._workspaceRoot;
    if (!root) return;
    try {
      const whitelisted = whitelistRemoteSettingsUpdate(settings);
      if (Object.keys(whitelisted).length === 0) {
        const hint = remoteMcpUpdateHint(settings);
        if (!hint) { this._cb?.log('⚙ settings_update ignored — no recognized keys (only mcpUpdateEnabled/skillUpdateEnabled are accepted)'); }
        else if (!this._settings?.mcpUpdateEnabled) { this._cb?.log(`⚙ settings_update: ${hint}`); }
        return;
      }
      // Persist so the flip survives a restart…
      mergeSettingsForRoot(root, whitelisted as Record<string, unknown>);
      // …and apply live so a subsequent mcp_update/skill_update frame is honored
      // immediately, with no restart. Only the whitelisted keys are copied.
      if (this._settings) { Object.assign(this._settings, whitelisted); }
      // A skill frame that arrived before the opt-in flipped on is applied now,
      // still before the first provider turn when that turn has not started.
      this._applyBufferedSkills();
      const parts = Object.entries(whitelisted).map(([k, v]) => `${k}=${v}`).join(', ');
      this._cb?.log(`⚙ settings_update applied: ${parts}`);
    } catch (err) {
      this._cb?.log(`⚠️ settings_update failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Handle export_request from pixel-office: create backup zip and upload. */
  private async _handleExportRequest(agentId: string): Promise<void> {
    const root = this._workspaceRoot;
    const settings = this._settings;
    // Opt-in gate: export reads session traces from outside the workspace
    // (~/.claude, ~/.copilot, opencode.db). Ignore unless explicitly enabled,
    // mirroring mcpUpdateEnabled / enableFileBrowser / gitEnabled.
    if (!settings?.exportEnabled) {
      this._cb?.log('🔒 export_request ignored — exportEnabled is off (set it in .autodev/settings.json to allow)');
      return;
    }
    if (root && isAttachedRoot(root)) {
      this._cb?.log('🔒 export_request refused — this is an attached folder (your own project); its files are never uploaded');
      return;
    }
    if (!root || !settings?.serverBaseUrl || !settings?.serverApiKey) {
      this._cb?.log('⚠️ export_request ignored — serverBaseUrl/serverApiKey not configured');
      return;
    }
    this._cb?.log('📦 export_request received — building backup zip…');
    const tmpPath = path.join(os.tmpdir(), `agent-backup-${agentId}-${Date.now()}.zip`);
    try {
      await createAgentBackup(root, tmpPath);
      this._cb?.log('📤 Uploading backup to pixel-office…');
      const result = await uploadAgentBackup(tmpPath, agentId, settings.serverBaseUrl, settings.serverApiKey);
      this._saveLastBackupTime(root);
      this._cb?.log(`✅ Backup uploaded: ${result.filename}`);
    } catch (err) {
      this._cb?.log(`⚠️ Export failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  }

  /** Handle restore_request from pixel-office: download zip and restore workspace. */
  private async _handleRestoreRequest(agentId: string, downloadUrl: string): Promise<void> {
    const root = this._workspaceRoot;
    const settings = this._settings;
    // Opt-in gate: restore writes files OUTSIDE the workspace (~/.claude/projects,
    // ~/.copilot/session-state, opencode.db) — a host-mutating primitive. Ignore
    // unless explicitly enabled, mirroring mcpUpdateEnabled / enableFileBrowser.
    if (!settings?.exportEnabled) {
      this._cb?.log('🔒 restore_request ignored — exportEnabled is off (set it in .autodev/settings.json to allow)');
      return;
    }
    if (root && isAttachedRoot(root)) {
      this._cb?.log('🔒 restore_request refused — this is an attached folder (your own project); a restore would overwrite your files');
      return;
    }
    if (!root || !settings?.serverApiKey) {
      this._cb?.log('⚠️ restore_request ignored — serverApiKey not configured');
      return;
    }
    // The download carries the agent's Bearer credential and overwrites the
    // workspace, so the URL must point at the configured server origin — never
    // an attacker-chosen host from the WS frame.
    if (!isTrustedDownloadUrl(downloadUrl, settings.serverBaseUrl)) {
      this._cb?.log(`🔒 restore_request refused — downloadUrl origin does not match the configured server: ${downloadUrl}`);
      return;
    }
    this._cb?.log(`🔄 restore_request received — downloading backup from ${downloadUrl}…`);
    const tmpPath = path.join(os.tmpdir(), `agent-restore-${agentId}-${Date.now()}.zip`);
    try {
      await downloadAgentBackup(downloadUrl, tmpPath, settings.serverApiKey);
      this._cb?.log('📂 Restoring workspace from backup…');
      const result = await restoreAgentBackup(tmpPath, root);
      this._cb?.log(`✅ Restored ${result.workspaceFiles} workspace file(s) — restarting loop…`);
      void this.restart();
    } catch (err) {
      this._cb?.log(`⚠️ Restore failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  }

  /** Handle export_config from pixel-office: persist exportEnabled + exportDailyBackup to settings. */
  private _handleExportConfig(exportEnabled: boolean, exportDailyBackup: boolean, agentId: string): void {
    const root = this._workspaceRoot;
    if (!root) return;
    // The office may turn these OFF, never ON. Only the person at this computer
    // opts in (`autodev config set exportEnabled true`). A backup restore keeps
    // the same rule: the destination's current values win.
    try {
      const { loadSettingsForRoot: load, settingsWritePath } = require('./core/settingsLoader') as typeof import('./core/settingsLoader');
      const current = load(root);
      let nextEnabled = exportEnabled === true;
      let nextDaily = exportDailyBackup === true;
      if (nextEnabled && !current.exportEnabled) {
        this._cb?.log('🔒 export_config ignored enable — exportEnabled stays off until it is set on this computer');
        nextEnabled = false;
      }
      if (nextDaily && !current.exportDailyBackup) {
        this._cb?.log('🔒 export_config ignored enable — exportDailyBackup stays off until it is set on this computer');
        nextDaily = false;
      }
      // Attached folder (the user's own project): export/restore are refused, so
      // the office can never switch them on remotely here.
      if (isAttachedRoot(root) && (exportEnabled || exportDailyBackup)) {
        this._cb?.log('🔒 export_config ignored — backups are disabled in an attached folder (your own project)');
        nextEnabled = false;
        nextDaily = false;
      }
      if (current.exportEnabled === nextEnabled && current.exportDailyBackup === nextDaily && (!agentId || current.agentId === agentId)) return;
      exportEnabled = nextEnabled;
      exportDailyBackup = nextDaily;
      // Merge ONLY these keys (never a full-defaults dump), and refuse — write
      // nothing — when settings.json does not parse (updateJsonConfig throws).
      // settings.json holds serverApiKey + the wsUrl token — write owner-only.
      updateJsonConfig(settingsWritePath(root), (cfg) => {
        cfg['exportEnabled'] = exportEnabled;
        cfg['exportDailyBackup'] = exportDailyBackup;
        if (agentId) { cfg['agentId'] = agentId; }
      }, { secure: true, warnRoot: root });
      this._cb?.log(`⚙️ Export config updated: enabled=${exportEnabled}, dailyBackup=${exportDailyBackup}`);
    } catch (err) {
      this._cb?.log(`⚠️ export_config write failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Check if a daily backup is due and trigger it automatically. */
  private _checkDailyBackup(agentId: string | undefined): void {
    if (!agentId) return;
    const settings = this._settings;
    if (!settings?.exportEnabled || !settings?.exportDailyBackup) return;
    const root = this._workspaceRoot;
    if (!root) return;
    const MS_PER_DAY = 86_400_000;
    const statePath = path.join(root, '.autodev', 'last_backup.json');
    try {
      if (fs.existsSync(statePath)) {
        const { ts } = JSON.parse(fs.readFileSync(statePath, 'utf8')) as { ts: number };
        if (Date.now() - ts < MS_PER_DAY) return;
      }
    } catch { /* proceed */ }
    this._cb?.log('⏰ Daily backup due — triggering automatic export…');
    void this._handleExportRequest(agentId);
  }

  private _saveLastBackupTime(root: string): void {
    try {
      fs.writeFileSync(path.join(root, '.autodev', 'last_backup.json'), JSON.stringify({ ts: Date.now() }), 'utf8');
    } catch { /* ignore */ }
  }

  /**
   * Archive old completed [x] lines: when TODO.md holds more than
   * keep + TODO_ARCHIVE_SLACK of them, move all but the newest `keep` to DONE.md.
   * `keep` = env AUTODEV_TODO_KEEP_DONE (default 50; 0 = off). `(failed: …)`
   * lines are never moved. Returns true when TODO.md changed. Never throws.
   */
  private _autoArchiveDone(todoPath: string, root: string): boolean {
    try {
      const keep = todoKeepDone();
      if (keep <= 0) { return false; }
      let st: fs.Stats;
      try { st = fs.statSync(todoPath); } catch { return false; }
      // Cheap gate: re-scan only when the file changed.
      const sig = `${st.size}:${st.mtimeMs}`;
      if (this._archiveSig === sig) { return false; }
      this._archiveSig = sig;
      const done = parseTodo(todoPath).filter((t) => t.status === 'done' && !isFailedLine(t)).length;
      if (done <= keep + TODO_ARCHIVE_SLACK) { return false; }
      const moved = pruneTodoToArchive(todoPath, root, { keepNewest: keep });
      if (moved <= 0) { return false; }
      this._pruneTombstones(todoPath);
      this._cb?.log(`🧹 Archived ${moved} old completed task(s) from TODO.md → DONE.md (keeping the newest ${keep})`);
      return true;
    } catch (err) {
      this._cb?.log(`⚠️ TODO archive failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }
  private _archiveSig = '';

  /**
   * FRESH CONVERSATION (office `agent_reset_conversation`, `/new`; `/clear` for a
   * provider that is not Claude). In order:
   *   1. a running turn is cancelled (cancel invariant — its line reads cancelled);
   *   2. the durable steer queue of the old conversation is dropped (each marked
   *      seen; acked only when the model already got it);
   *   3. the provider conversation ends: the persistent process is closed (grok:
   *      ACP client, leader + keepalive, tmux; opencode ACP / SDK; claude-tui;
   *      copilot-sdk) and every saved provider session id is cleared — so the next
   *      turn starts a brand-new conversation (no resume, no session/load);
   *   4. the no-progress streak is reset and a no-progress pause lifted;
   *   5. finished `[x]` lines are archived to DONE.md;
   *   6. `conversation_reset` goes to the office (webhook) and the hooks file.
   * Claude's `/clear` keeps its own in-session clear (the `/clear` branch below).
   */
  async resetConversation(source = '/new'): Promise<void> {
    if (this._resetting) { this._cb?.log('🆕 Fresh conversation already in progress — ignoring the repeat'); return; }
    this._resetting = true;
    const log = (m: string): void => { this._cb?.log(m); };
    try {
      const root = this._workspaceRoot;
      const provider = this._cb?.getActiveProvider() ?? this._settings?.provider ?? '';
      log(`🆕 ${source}: starting a fresh conversation (provider: ${provider || 'unknown'})…`);
      // 1. Stop a running turn first.
      let cancelledTask: { text: string; id: string } | null = null;
      const running = this._currentTaskId;
      if (running && this._state === 'running' && (this._currentTurnId !== null || this._cancel?.taskId === running)) {
        cancelledTask = { text: this._currentTask ?? '', id: running };
        try {
          const r = await this.cancel(running, { reason: 'conversation_reset' });
          await Promise.race([r.done, new Promise<void>((res) => { const t = setTimeout(res, this.cancelTimeoutMs + 5000); t.unref?.(); })]);
        } catch (err) { log(`⚠️ ${source}: cancelling the running turn failed: ${err instanceof Error ? err.message : String(err)}`); }
      }
      // 2. The old conversation's queued steers go with it.
      let steersDropped = 0;
      this._steerGen++;
      this._steerDrainBusy = false;
      if (root) {
        const queued = readPendingSteers(root);
        if (queued.length) {
          removePendingSteers(root, queued.map((q) => q.id));
          this._dropDurableSteers(queued, `fresh conversation (${source})`);
          steersDropped = queued.length;
        }
      }
      this._acpSteerInflight.clear();
      this._acpSteerAcks.clear();
      // 3. End the provider conversation: close the process, forget the session ids.
      if (root) {
        try {
          if (provider.startsWith('grok')) { resetGrokConversation(root, log); }
          if (provider.startsWith('opencode')) { resetOpencodeAcpConversation(root, log); closeOpencodeSdkClient(root, log); }
          if (usesClaudeTuiClient(provider)) { closeClaudeTuiClient(root, log); }
          if (usesCopilotSdkSession(provider)) { closeCopilotSdkSession(root, log); }
        } catch (err) { log(`⚠️ ${source}: closing the provider process failed: ${err instanceof Error ? err.message : String(err)}`); }
        const ids = new Set<string>(Object.keys(PROVIDERS));
        if (provider) { ids.add(provider); }
        for (const id of ids) {
          if (id === provider || getSessionId(root, id as ProviderId)) {
            try { clearSessionId(root, id as ProviderId); } catch { /* ignore */ }
          }
        }
      }
      // The new conversation has no context: re-inject the profile on the next turn.
      this._forceProfileNextTurn = true;
      this._contextRefreshedNextTurn = true;
      if (root) { try { resetProfileTurns(root); } catch { /* ignore */ } }
      // 5. Archive finished [x] lines (no turn runs now: it was cancelled + closed).
      let archived = 0;
      const todoPath = this._todoFile();
      if (root && todoPath) {
        try { archived = pruneTodoToArchive(todoPath, root); this._pruneTombstones(todoPath); }
        catch (err) { log(`⚠️ ${source}: TODO archive failed: ${err instanceof Error ? err.message : String(err)}`); }
      }
      const message = `Fresh conversation (${source}): the next turn starts a new ${provider || 'provider'} session`
        + `${cancelledTask ? '; the running task was cancelled' : ''}`
        + `${steersDropped ? `; ${steersDropped} queued message(s) dropped` : ''}`
        + `${archived ? `; ${archived} finished task(s) archived to DONE.md` : ''}.`;
      const payload = {
        source,
        provider,
        cancelledTask,
        steersDropped,
        archived,
        message,
        workDir:   root,
        gitRepo:   this._gitRepo,
        gitBranch: this._gitBranch,
      };
      log(`🆕 ${message}`);
      this._notifyWebhook('conversation_reset', payload);
      if (root) {
        appendHookEventLine(root, {
          hook_event_name: 'conversation_reset', event_type: 'conversation_reset', source, provider,
          steersDropped, archived, cwd: root, message, title: 'Fresh conversation', tool_name: '',
          timestamp: new Date().toISOString(),
        });
      }
      this._notifyDiscord(`🆕 ${message}`);
      // 4. A fresh start: no streak, and a no-progress pause is lifted.
      this._npReset();
      if (this._pausedForNoProgress()) { this._npResumedBy = 'conversation_reset'; this.retry(); }
      this._wakeIdleSleep();
    } finally {
      this._resetting = false;
    }
  }

  /** Dispatch a slash command received from any inbound channel. */
  private _handleCommand(cmd: string): void {
    const c = cmd.trim().toLowerCase();
    if (c === '/cancel') {
      const id = this._currentTaskId;
      if (id) {
        this._cb?.log(`⏹ /cancel received — cancelling the current task ${id}…`);
        void this.cancel(id, { reason: 'cancelled_by_office' });
      } else {
        this._cb?.log('⏹ /cancel received but no task is running — ignoring.');
      }
      return;
    }
    if (c === '/restart') {
      this._cb?.log('🔄 /restart received — restarting loop…');
      this._notifyDiscord('🔄 Restarting loop (/restart received)');
      // A loop restart alone keeps grok's always-open leader (and the memory it
      // grew) alive. Also recycle the grok backend — now if idle; during a
      // persistent-ACP turn the turn is interrupted first, grok restarted and the
      // task continued on the restored session (1.10.9); otherwise at turn end.
      const root = this._workspaceRoot;
      const provider = this._cb?.getActiveProvider() ?? '';
      if (root && provider.startsWith('grok')) {
        try { requestGrokRecycle(root, m => this._cb?.log(m)); } catch { /* best effort */ }
      }
      void this.restart();
      return;
    }
    if (c === '/new') {
      void this.resetConversation('/new');
      return;
    }
    if (c === '/retry' || c === '/resume') {
      // A no-progress pause is reported as resumed by this command.
      if (this._state === 'paused' && this._pausedForNoProgress()) { this._npResumedBy = c.slice(1); }
      if (this._state === 'paused') {
        this._cb?.log(`▶️ ${c} received — resuming paused loop…`);
        this._notifyDiscord(`▶️ Resuming loop (\`${c}\` received)`);
        this.retry();
      } else {
        this._cb?.log(`▶️ ${c} received but loop is not paused (state=${this._state}) — ignoring.`);
      }
      return;
    }
    if (c === '/clear') {
      // Claude keeps its own /clear below. Every other provider gets the fresh
      // conversation reset (1.10.16): /clear used to try a CLAUDE clear for them.
      const clearProvider = this._cb?.getActiveProvider() ?? '';
      if (!clearProvider.startsWith('claude')) {
        void this.resetConversation('/clear');
        return;
      }
      this._cb?.log('🗑 /clear received — clearing Claude session…');
      this._notifyDiscord('🗑 `/clear` received — clearing Claude session');
      const root = this._workspaceRoot;
      const provider = this._cb?.getActiveProvider() ?? '';
      if (root) {
        if (usesClaudeTuiClient(provider)) {
          // claude-tui OR a persistent claude-cli — clear the LIVE StructuredClient.
          const claudeProvider = provider as ProviderId;
          let sessionId = getSessionId(root, claudeProvider);
          if (!sessionId) { sessionId = getClaudeTuiLatestSessionId(root); }
          if (sessionId) {
            runClaudeTuiClear(root, sessionId, msg => this._cb?.log(msg))
              .then(() => { clearSessionId(root, claudeProvider); this._cb?.log('🗑 /clear (TUI) complete'); })
              .catch(e => this._cb?.log(`⚠️ /clear (TUI) failed: ${e instanceof Error ? e.message : String(e)}`));
          } else {
            this._cb?.log('⚠️ /clear: no active Claude TUI session found');
          }
        } else {
          // Default to claude-cli (legacy per-turn command path)
          let sessionId = getSessionId(root, 'claude-cli');
          if (!sessionId) { sessionId = findLatestClaudeSession(root); }
          if (sessionId) {
            runClaudeClear(sessionId, root, msg => this._cb?.log(msg))
              .then(() => { clearSessionId(root, 'claude-cli'); this._cb?.log('🗑 /clear complete'); })
              .catch(e => this._cb?.log(`⚠️ /clear failed: ${e instanceof Error ? e.message : String(e)}`));
          } else {
            this._cb?.log('⚠️ /clear: no active Claude session found');
          }
        }
      }
    }
  }

  /**
   * Handle an instant/steer message pushed over the WS. Unlike a normal task
   * (which is queued to TODO and picked up on the next poll), a steer is meant
   * to reach the agent *now*:
   *
   *   • claude-tui, mid-turn  → inject the text straight into the running turn
   *     (true mid-turn steering via the live stdin session).
   *   • otherwise (idle, or a provider without a live session) → append to TODO
   *     and wake the idle sleep so it runs at the very next turn boundary rather
   *     than waiting for a poll interval. This is the documented fallback.
   */
  private async _handleSteer(text: string, onDelivered?: () => void, steerId?: string, meta?: PendingSteerMeta): Promise<SteerReceipt['delivery'] | 'dropped'> {
    const clean = text.trim();
    // Malformed/empty steer: nothing to deliver — treat as terminally handled so
    // the server doesn't keep replaying it.
    if (!clean) { onDelivered?.(); return 'dropped'; }
    const root = this._workspaceRoot;
    const provider = this._cb?.getActiveProvider() ?? '';

    // DURABLE-STEER path (persistent ACP: grok-cli/grok-tui + opencode via the
    // shared AcpSession). A steer here is PERSISTED to .autodev/pending-steers.jsonl
    // BEFORE it is acked, delivered to the live process as a loop-tracked turn, and
    // acked (+ de-queued) only when that steered turn COMPLETES CLEANLY — so a
    // restart / watchdog teardown mid-steer re-delivers it (at-least-once) instead of
    // silently losing it. NOT TODO.md — grok rewrites TODO.md mid-turn.
    //
    // 1.4.193: route ALL grok/opencode ACP steers here REGARDLESS of steerId. Office/
    // browser INSTANT steers whose A2A frame carries no id previously fell through to
    // the LOSSY `steerGrokAcp`/`AcpSession.steer()` branch below (fire-and-forget:
    // onDelivered() immediately, so a teardown before the queued turn drained lost it
    // forever). When there is no A2A id we synthesize a stable local one (text+ts) so
    // the durable queue owns it — the id is only used for OUR restart-safe dedup /
    // tracking, never sent to the server.
    if (root && this._acpSteerKind(provider)) {
      const id = steerId || this._synthSteerId(clean);
      this._deliverAcpSteerDurable(root, provider, id, clean, onDelivered);
      return 'durable';
    }

    // True mid-turn injection — only claude-tui keeps a live steerable session,
    // and only while a turn is actually running. Await the injection: mark the
    // delivery seen ONLY after the stdin write resolves, so a write that rejects
    // (dead child / closed pipe) falls through to the durable TODO append below
    // instead of dropping the steer — preserving at-least-once delivery.
    // `_currentTask` is the authoritative "a turn is genuinely in flight" signal
    // — it is set for the whole duration of a dispatched turn and cleared while
    // idle-polling. A provider's own busy flag can go STALE (e.g. grok's turn-end
    // detector never fires and the loop force-unblocks via the exit-file sentinel,
    // leaving `_busyRoots` set). Without this guard a steer arriving while the loop
    // is IDLE would be injected into a pane with no running turn and marked
    // delivered, yet nothing would run until some *unrelated* later task happened
    // to start a turn (observed ~1.5 min stall, potentially indefinite). Gating on
    // `_currentTask` routes an idle steer to the buffer path below, which wakes the
    // idle sleep and drains it into a real turn immediately.
    const turnInFlight = !!this._currentTask;
    if (root && turnInFlight && usesClaudeTuiClient(provider) && isClaudeTuiBusy(root)) {
      if (await steerClaudeTui(root, clean, msg => this._cb?.log(msg))) {
        this._cb?.log(`⚡ Steered mid-turn: "${clean.slice(0, 80)}"`);
        onDelivered?.(); // durably injected into the live turn
        return 'live';
      }
    }

    // copilot-sdk keeps a persistent LocalSession whose send(mode:'immediate')
    // injects into the running turn — true mid-turn steering, same as claude-tui.
    // (copilot-CLI is a one-shot subprocess with no live turn to inject into, so
    // it always falls through to the next-turn TODO queue below.)
    if (root && turnInFlight && usesCopilotSdkSession(provider) && isCopilotSdkBusy(root)) {
      if (await steerCopilotSdk(root, clean, msg => this._cb?.log(msg))) {
        this._cb?.log(`⚡ Steered mid-turn (copilot-sdk): "${clean.slice(0, 80)}"`);
        onDelivered?.();
        return 'live';
      }
    }

    // opencode-sdk keeps a persistent in-process server + session; a prompt sent to
    // the live session mid-turn is picked up by the running turn (interrupt + continue).
    if (root && turnInFlight && usesOpencodeSdkServer(provider) && isOpencodeSdkBusy(root)) {
      if (await steerOpencodeSdk(root, clean, msg => this._cb?.log(msg))) {
        this._cb?.log(`⚡ Steered mid-turn (opencode-sdk): "${clean.slice(0, 80)}"`);
        onDelivered?.();
        return 'live';
      }
    }

    // grok-tui runs inside a persistent tmux PTY; keys sent to the live pane
    // mid-turn are folded into the running grok turn (true steering). Only when
    // a turn is actually in flight — steerGrokTui returns false otherwise so we
    // fall through to the durable TODO queue below (at-least-once).
    if (root && turnInFlight && provider === 'grok-tui' && isGrokTuiBusy(root)) {
      if (await steerGrokTui(root, clean, msg => this._cb?.log(msg))) {
        this._cb?.log(`⚡ Steered mid-turn (grok-tui): "${clean.slice(0, 80)}"`);
        onDelivered?.();
        return 'live';
      }
    }

    // Persistent-process grok (ACP `grok agent stdio`): grok-acp directly, plus
    // grok-cli/grok-tui when routed over the persistent ACP session. A mid-run
    // steer is a QUEUED session/prompt delivered to the LIVE process — it never
    // exits, so the steer reaches the same long-lived agent IMMEDIATELY instead
    // of being buffered to the turn boundary below. (grok-acp — the explicit
    // provider added after this branch was first written — was omitted from the
    // literal grok-cli/grok-tui check, so its steers wrongly fell through to the
    // boundary buffer; usesGrokAcpSession() covers all three uniformly.)
    if (root && turnInFlight && usesGrokAcpSession(provider, root) && isGrokAcpBusy(root)) {
      if (steerGrokAcp(root, clean, msg => this._cb?.log(msg))) {
        this._cb?.log(`⚡ Steered mid-turn (grok ACP): "${clean.slice(0, 80)}"`);
        onDelivered?.();
        return 'live';
      }
    }

    // Fallback: the provider can't be steered mid-turn (grok-*/copilot-cli are
    // one-shot subprocesses). Do NOT append to TODO here — a provider that edits
    // TODO.md itself as it runs (grok manages its own checklist) would clobber a
    // task appended during its turn, silently losing the steer. Instead BUFFER it
    // and flush at the next turn boundary (see _drainPendingSteers), where no run
    // is active. onDelivered is fired only after the durable append there, so the
    // server keeps the steer for reconnect-replay until it's really in TODO.
    const todoPath = root ? resolveTodoPath(root, this._settings?.todoPath) : (this._settings?.todoPath || '');
    if (!todoPath) {
      this._cb?.log(`⚡ Steer dropped — no TODO path (text: "${clean.slice(0, 80)}")`);
      onDelivered?.();
      return 'dropped';
    }
    // Dedup a reconnect-replay of the SAME frame while it is still buffered.
    // The key is the office message id (metadata.messageId), not the words: two
    // instant messages that happen to say the same thing are both real and both
    // have to be queued and acked. A second frame of that same id (or the same
    // delivery id, for an office that did not send a message id) is the replay.
    const bufferedMessageId = steerId ? this._steerMessageIds.get(steerId) : undefined;
    const duplicateFrame = this._pendingSteers.some(s =>
      (bufferedMessageId !== undefined && s.messageId === bufferedMessageId) ||
      (steerId !== undefined && steerId !== '' && s.deliveryId === steerId));
    if (duplicateFrame) { onDelivered?.(); return 'buffered'; }
    this._pendingSteers.push({
      text: clean, onDelivered, ...(meta ? { meta } : {}),
      ...(bufferedMessageId ? { messageId: bufferedMessageId } : {}),
      ...(steerId ? { deliveryId: steerId } : {}),
    });
    this._cb?.log(`⚡ Steer queued for next turn boundary: "${clean.slice(0, 80)}"`);
    this._wakeIdleSleep();
    return 'buffered';
  }

  /** Flush steers buffered during a run into TODO at a turn boundary (no active
   *  provider run), so a provider's own TODO rewrite can't clobber them. */
  private _pendingSteers: Array<{ text: string; onDelivered?: () => void; meta?: PendingSteerMeta; messageId?: string; deliveryId?: string }> = [];
  /**
   * Message ids just removed from the buffer (or recalled before the model had
   * them). An edit sends steer_withdrawn and then a new steer; until that
   * replacement arrives — or this window passes — the withdrawal might be the
   * model reading the message through the office instead. See _withdrawSteer.
   */
  private _bufferedReplaceIds: Array<{ id: string; from: string | null }> = [];
  private _bufferedReplaceTimer: ReturnType<typeof setTimeout> | null = null;
  /** How long a buffered withdrawal waits for the edit's replacement steer. */
  private static readonly BUFFERED_REPLACE_MS = 1000;
  /** Sender of an office instant message ("📨 Message from Ada: …"). */
  private static readonly STEER_FROM_RE = /^📨 Message from (.*?): /;
  /** Office edit_message text for a steer the recipient may already have seen. */
  private static readonly EDITED_STEER_RE = /^📨 Message from (.*?) \(edited, replaces the earlier version if you already saw it\): ([\s\S]*)$/;

  /** Harness steers held for a task that is not running (prepended at its dispatch). Bounded: HELD_STEERS_MAX. */
  private readonly _heldSteers = new Map<string, HeldSteer[]>();

  /**
   * A task reached a terminal frame: its held steers can never be delivered —
   * drop them (steer.delivered{delivery:'dropped', reason}); with `buffered`
   * (cancelled / failed), also the turn-boundary steers aimed at it, which would
   * otherwise be flushed into TODO.md as a NEW task. The caller's ack fires so
   * every transport stops counting the steer as pending.
   */
  /**
   * LoopControl.dropSteersFor — the harness engine calls this on EVERY terminal
   * registry transition (including ones the loop never reports itself, e.g. a
   * queued task closed because its TODO.md line was removed). Idempotent.
   */
  dropSteersFor(taskId: string, reason: string): void {
    if (!taskId) { return; }
    this._dropSteersFor(taskId, reason, reason !== 'task_succeeded');
  }

  /** Held steers whose task is already terminal (per the harness registry) can never be delivered. */
  private _pruneHeldSteers(): void {
    const reg = this._liveEngine()?.registry;
    if (!reg || !this._heldSteers.size) { return; }
    for (const id of [...this._heldSteers.keys()]) {
      let state: string | undefined;
      try { state = reg.get(id)?.state; } catch { state = undefined; }
      if (state === 'succeeded' || state === 'failed' || state === 'cancelled') {
        this._dropSteersFor(id, state === 'succeeded' ? 'task_succeeded' : state === 'cancelled' ? 'task_cancelled' : 'task_failed', false);
      }
    }
  }

  private _dropSteersFor(taskId: string, reason: string, buffered: boolean): void {
    const held = this._heldSteers.get(taskId);
    if (held) {
      this._heldSteers.delete(taskId);
      for (const h of held) {
        try { h.onDelivered?.(); } catch { /* ignore */ }
        this._emitSteerDelivered(h.id, h.mode, 'dropped', taskId, reason);
      }
      this._cb?.log(`⚡ Dropped ${held.length} held steer(s) for ${taskId} (${reason})`);
    }
    if (buffered && this._pendingSteers.some((s) => s.meta?.taskId === taskId)) {
      const keep: typeof this._pendingSteers = [];
      for (const s of this._pendingSteers) {
        if (s.meta?.taskId !== taskId) { keep.push(s); continue; }
        try { s.meta.userAck?.(); } catch { /* ignore */ }
        this._emitSteerDelivered(s.meta.steerId, s.meta.mode, 'dropped', taskId, reason);
      }
      this._pendingSteers = keep;
    }
  }
  private async _drainPendingSteers(todoPath: string): Promise<void> {
    if (!this._pendingSteers.length) { return; }
    const batch = this._pendingSteers.splice(0, this._pendingSteers.length);
    for (const s of batch) {
      try {
        // One capped line (1.10.16): the office keeps the whole message.
        await todoWriter.append(todoPath, capOfficeText(s.text), shortId());
        s.onDelivered?.(); // durably in TODO now — at-least-once satisfied
      } catch (err) {
        this._pendingSteers.push(s); // retry next boundary; do NOT ack
        this._cb?.log(`⚡ Steer append failed (will retry): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // --- Durable-across-restart STEER (persistent ACP: grok + opencode) --------
  // Ids currently being delivered/awaited — prevents a concurrent restart-drain
  // AND a server reconnect-replay from delivering the SAME steer twice.
  private readonly _acpSteerInflight = new Set<string>();
  // id → onDelivered (the server outbox ack). The latest replay's callback wins;
  // fired ONLY when the steered turn completes.
  private readonly _acpSteerAcks = new Map<string, () => void>();
  // A2A delivery id → office feed row id (metadata.messageId), persisted with the
  // durable steer so a restart-drain can still ack it (Sent → Delivered).
  private readonly _steerMessageIds = new Map<string, string>();
  /** Bumped by a conversation reset: an outcome from the old conversation's queue is ignored. */
  private _steerGen = 0;
  /** A combined drain prompt is in flight (at most one at a time). */
  private _steerDrainBusy = false;

  // ── loop-level no-progress guard (1.10.16) ────────────────────────────────
  /** Tasks closed (task_done / task_fail) since start — a progress signal. */
  private _closedSeq = 0;
  /** New tasks / messages from outside since start — a progress signal. */
  private _inputSeq = 0;
  /** Progress mark at the last progress (null until the first turn's baseline). */
  private _npBase: LoopProgressMark | null = null;
  /** Consecutive turns without progress. */
  private _npCount = 0;
  /** When the current no-progress streak started (ms; 0 = none). */
  private _npSince = 0;
  /** The last task the streak ran on (for the loop_paused payload). */
  private _npTask: { text: string; id?: string } | null = null;
  /** The streak reached the threshold: pause at the next turn boundary. */
  private _npPauseWanted = false;
  /** What resumed a no-progress pause (loop_resumed.resumedBy). */
  private _npResumedBy = '';
  /** A conversation reset is running. */
  private _resetting = false;

  /**
   * Synthesize a stable local steer id for an INSTANT steer that arrived with no
   * A2A delivery id (office/browser ⚡). Hash of text+ts so the durable queue can
   * track / dedup it across a restart-drain; NEVER sent to the server (an id-less
   * frame has no server delivery to ack). Distinct arrivals get distinct ids
   * (at-least-once favours delivery over rare double-run).
   */
  private _synthSteerId(text: string): string {
    return 'local-' + crypto.createHash('sha1').update(`${text} ${Date.now()}`).digest('hex').slice(0, 16);
  }

  /** Which persistent-ACP steer path applies to this provider (null = none). */
  /**
   * How this loop's provider takes an instant message (steer), reported on
   * agent_online so the office tells the sender the truth:
   *  - 'live': injected into the running turn (claude-tui / persistent claude-cli,
   *    copilot-sdk / persistent copilot-cli, opencode-sdk, grok-tui pane);
   *  - 'step': a queued prompt to the persistent ACP process, run when the current
   *    step ends (grok ACP, opencode ACP) — acked when that steered turn completes;
   *  - 'turn': buffered to the next turn boundary — acked when it is queued there.
   */
  _steerMode(provider: string | undefined): 'live' | 'step' | 'turn' {
    const p = provider ?? '';
    if (this._acpSteerKind(p)) { return 'step'; }
    if (usesClaudeTuiClient(p) || usesCopilotSdkSession(p) || usesOpencodeSdkServer(p) || p === 'grok-tui') { return 'live'; }
    return 'turn';
  }

  private _acpSteerKind(provider: string): 'grok' | 'opencode' | null {
    // grok-acp is ACP by definition (G8): its steers must be persisted before the
    // ack and redelivered at turn boundaries like every other ACP provider — it
    // used to fall through to the lossy fire-and-forget steerGrokAcp branch.
    if (provider === 'grok-acp') { return 'grok'; }
    if ((provider === 'grok-cli' || provider === 'grok-tui') && grokAcpEnabled()) { return 'grok'; }
    if (usesOpencodeSdkServer(provider) && opencodeAcpEnabled()) { return 'opencode'; }
    return null;
  }

  /** Effective model string for a (re)spawned ACP session on the restart-drain. */
  private _effectiveModel(): string | undefined {
    try { return this._settings ? resolveConfiguredModel(this._settings) : undefined; }
    catch { return undefined; }
  }

  /**
   * Persist a steer to the durable queue and deliver it to the LIVE ACP session; it
   * is acked (+ de-queued) once the agent ANSWERED the prompt carrying it. If no live
   * session exists right now, it stays queued and the next-boundary drain delivers it.
   */
  private _deliverAcpSteerDurable(root: string, provider: string, id: string, text: string, onDelivered?: () => void): void {
    // Dedup: already in-flight (a reconnect-replay of a steer we're still running)
    // → just refresh the ack callback; do NOT deliver a second copy.
    if (this._acpSteerInflight.has(id)) {
      if (onDelivered) { this._acpSteerAcks.set(id, onDelivered); }
      return;
    }
    // Persist BEFORE ack. enqueue is a no-op (returns false) if already queued.
    const messageId = this._steerMessageIds.get(id);
    enqueuePendingSteer(root, { id, text, ts: Date.now(), ...(messageId ? { messageId } : {}) });
    if (onDelivered) { this._acpSteerAcks.set(id, onDelivered); }
    // Keep the queue bounded (newest STEER_QUEUE_MAX, age, attempts) before sending.
    this._pruneDurableSteers(root, 'new message');
    if (!readPendingSteers(root).some((s) => s.id === id)) { return; } // dropped by the prune
    const kind = this._acpSteerKind(provider);
    const gen = this._steerGen;
    const p = kind === 'opencode'
      ? steerOpencodeAcpTracked(root, text, m => this._cb?.log(m), id)
      : steerGrokAcpTracked(root, text, m => this._cb?.log(m), id);
    if (!p) {
      // No live session this instant — leave it queued; the boundary drain (which
      // can spawn + session/load the process) will deliver it. Not acked.
      this._cb?.log(`⚡ Durable steer queued (no live ${kind} session yet): "${text.slice(0, 80)}"`);
      return;
    }
    this._acpSteerInflight.add(id);
    // An attempt counts from the hand-off (persisted, so a crash mid-attempt counts
    // too); one that never left the client ('not-sent') is given back.
    updatePendingSteers(root, [id], (s) => ({ ...s, attempts: (s.attempts ?? 0) + 1 }));
    this._cb?.log(`⚡ Steered live (durable, ${kind}): "${text.slice(0, 80)}"`);
    void p.then(
      (res) => this._onSteerOutcome(root, [id], res, gen, 'live'),
      (err) => this._onSteerOutcome(root, [id], { clean: false, stopReason: 'error', error: String((err as Error)?.message ?? err) }, gen, 'live'),
    );
  }

  /**
   * Drain the durable steer queue into the ACP session — called at each turn
   * boundary, so it also covers restart: whatever is still on disk goes out
   * (spawning + session/load-ing the process when needed). Everything queued goes
   * out as ONE prompt ("Messages that arrived while you were busy, oldest first"),
   * at most one drain in flight — it used to be one concurrent session/prompt per
   * steer, every boundary, with no limit. In-flight ids are skipped.
   */
  private _drainDurableAcpSteers(root: string, provider: string): void {
    const kind = this._acpSteerKind(provider);
    if (!kind || this._steerDrainBusy) { return; }
    this._pruneDurableSteers(root, 'turn boundary');
    const batch = readPendingSteers(root).filter((s) => !this._acpSteerInflight.has(s.id));
    if (!batch.length) { return; }
    const ids = batch.map((s) => s.id);
    const items = batch.map((s) => capOfficeText(s.text));
    const text = formatSteerBatch(batch.map((s) => s.text));
    const model = this._effectiveModel();
    const gen = this._steerGen;
    for (const id of ids) { this._acpSteerInflight.add(id); }
    updatePendingSteers(root, ids, (s) => ({ ...s, attempts: (s.attempts ?? 0) + 1 }));
    this._steerDrainBusy = true;
    this._cb?.log(`⚡ Delivering ${ids.length} queued message(s) as one prompt`);
    const key = `drain-${ids[0]}`;
    const log = (m: string): void => { this._cb?.log(m); };
    void (async () => {
      let res: AcpTurnResult | null = null;
      try {
        res = kind === 'opencode'
          ? await ensureOpencodeAcpSteer(root, model, text, log, key, items)
          : await ensureGrokAcpSteer(root, provider as 'grok-cli' | 'grok-tui' | 'grok-acp', model, text, log, key, items);
      } catch (err) {
        // The session could not be brought up: nothing was sent.
        this._cb?.log(`⚡ Queued messages not delivered — the session did not start (${err instanceof Error ? err.message : String(err)})`);
        res = null;
      } finally {
        if (gen === this._steerGen) { this._steerDrainBusy = false; }
      }
      this._onSteerOutcome(root, ids, res, gen, 'drain');
    })();
  }

  /**
   * The prompt carrying these steers ended (or never left). See steerOutcome():
   * answered → settle (de-queue, seen, ack); never sent → keep, the attempt is given
   * back; no answer → keep for another attempt, dropped after STEER_MAX_ATTEMPTS;
   * withdrawn → already de-queued by _withdrawSteer. An outcome from before a
   * conversation reset (`gen`) is ignored — that queue is gone.
   */
  private _onSteerOutcome(root: string, ids: string[], res: AcpTurnResult | null, gen: number, how: 'live' | 'drain'): void {
    if (gen !== this._steerGen) { return; }
    const outcome = steerOutcome(res);
    if (outcome === 'delivered') { this._settleAcpSteers(root, ids); return; }
    for (const id of ids) { this._acpSteerInflight.delete(id); }
    if (outcome === 'withdrawn') { return; }
    if (outcome === 'unsent') {
      updatePendingSteers(root, ids, (s) => ({ ...s, attempts: Math.max(0, (s.attempts ?? 0) - 1) }));
      this._cb?.log(`⚡ ${ids.length === 1 ? `Durable steer (id=${ids[0]})` : `${ids.length} queued messages`} not sent (${res?.stopReason ?? 'no live session'}) — kept queued`);
      return;
    }
    // failed: the prompt went out but got no answer (an error, the process went away).
    const reached = !/stdin write failed/i.test(res?.error ?? '');
    if (reached) { updatePendingSteers(root, ids, (s) => (s.sent ? s : { ...s, sent: true })); }
    const want = new Set(ids);
    const recs = readPendingSteers(root).filter((s) => want.has(s.id));
    const spent = recs.filter((s) => (s.attempts ?? 0) >= STEER_MAX_ATTEMPTS);
    if (spent.length) {
      removePendingSteers(root, spent.map((s) => s.id));
      this._dropDurableSteers(spent, `no answer after ${STEER_MAX_ATTEMPTS} attempts`);
    }
    const left = recs.length - spent.length;
    if (left) {
      const why = `${res?.stopReason ?? 'error'}${res?.error ? `: ${res.error.slice(0, 160)}` : ''}`;
      this._cb?.log(`⚡ ${how === 'drain' ? 'Queued messages' : 'Durable steer'} got no answer (${why}) — ${left} kept for another attempt (max ${STEER_MAX_ATTEMPTS})`);
    }
  }

  /** A steered prompt was answered: de-queue, stop the server replay, fire the ack. */
  private _settleAcpSteer(root: string, id: string): void { this._settleAcpSteers(root, [id]); }

  private _settleAcpSteers(root: string, ids: string[]): void {
    const want = new Set(ids);
    const recs = new Map(readPendingSteers(root).filter((s) => want.has(s.id)).map((s) => [s.id, s] as const));
    removePendingSteers(root, ids);
    for (const id of ids) {
      const messageId = recs.get(id)?.messageId ?? this._steerMessageIds.get(id);
      this._steerMessageIds.delete(id);
      // Mark the delivery seen so the server stops re-delivering it even if the ack
      // callback for this instance is gone (a restart-drain has no server callback).
      try { this._webhookPoller?.markDeliverySeen(id); } catch { /* ignore */ }
      this._acpSteerInflight.delete(id);
      const cb = this._acpSteerAcks.get(id);
      this._acpSteerAcks.delete(id);
      try { cb?.(); } catch { /* ignore */ }
      // The live ack callback (poller) acks the office feed row itself. A steer finished
      // by the restart-drain has none, so ack the row persisted with it: the model has it.
      if (!cb && messageId) {
        try { this._webhookPoller?.sendSteerAck(messageId); } catch { /* ignore */ }
      }
    }
    this._cb?.log(ids.length === 1
      ? `⚡ Durable steer completed + de-queued (id=${ids[0]})`
      : `⚡ ${ids.length} queued messages delivered + de-queued`);
  }

  /**
   * Forget steers that will not be delivered (already removed from the file by the
   * caller): mark each seen so the office does not replay it, and send the
   * Delivered ack only for one that reached the model at least once.
   */
  private _dropDurableSteers(recs: readonly PendingSteer[], why: string): void {
    if (!recs.length) { return; }
    for (const s of recs) {
      try { this._webhookPoller?.markDeliverySeen(s.id); } catch { /* ignore */ }
      this._acpSteerInflight.delete(s.id);
      const cb = this._acpSteerAcks.get(s.id);
      this._acpSteerAcks.delete(s.id);
      const messageId = s.messageId ?? this._steerMessageIds.get(s.id);
      this._steerMessageIds.delete(s.id);
      if (s.sent) {
        if (cb) { try { cb(); } catch { /* ignore */ } }
        else if (messageId) { try { this._webhookPoller?.sendSteerAck(messageId); } catch { /* ignore */ } }
      }
    }
    this._cb?.log(`⚡ Dropped ${recs.length} queued steer(s): ${why}`);
  }

  /**
   * Bound the durable queue: drop steers past the age limit (AUTODEV_STEER_TTL_MIN,
   * default 2 h), with STEER_MAX_ATTEMPTS spent, or beyond the newest
   * STEER_QUEUE_MAX. In-flight ids are left to their outcome. Runs at loop start
   * (so an old queue is cleaned on upgrade), on each new steer and at each drain.
   * Returns how many were dropped.
   */
  private _pruneDurableSteers(root: string, why: string): number {
    let dropped: Array<{ steer: PendingSteer; reason: SteerDropReason }> = [];
    try {
      dropped = prunePendingSteers(root, { ttlMs: steerTtlMs(), maxEntries: STEER_QUEUE_MAX, maxAttempts: STEER_MAX_ATTEMPTS, keep: this._acpSteerInflight }).dropped;
    } catch { return 0; }
    if (!dropped.length) { return 0; }
    const n = (r: SteerDropReason): number => dropped.filter((d) => d.reason === r).length;
    const ttlMin = Math.round(steerTtlMs() / 60_000);
    const parts = [
      n('expired') ? `${n('expired')} older than ${ttlMin} min` : '',
      n('overflow') ? `${n('overflow')} beyond the newest ${STEER_QUEUE_MAX}` : '',
      n('attempts') ? `${n('attempts')} after ${STEER_MAX_ATTEMPTS} attempts` : '',
    ].filter(Boolean).join(', ');
    this._dropDurableSteers(dropped.map((d) => d.steer), `${parts} (${why})`);
    return dropped.length;
  }

  // =========================================================================
  // LoopControl — the public seam (core/loopControl.ts; plan §3.4, §3.5, §5)
  // =========================================================================

  /**
   * Submit a task: append (or, `priority:'high'`, insert before the first `[ ]`
   * line) idempotently by id, track it with TodoTaskVerifier (→ onDelivered once
   * durable) and wake the idle sleep so pickup is immediate. The office WS path
   * uses the very same body. Works with or without an office binding.
   */
  async enqueue(text: string, opts: EnqueueOptions = {}): Promise<EnqueueResult> {
    // A tombstone only guards a line that is still in TODO.md; an explicit
    // re-submit of a pruned cancelled id starts fresh.
    if (opts.id && this._tombstones.has(opts.id)) {
      const p = this._todoFile();
      if (p && !this._findLine(p, opts.id)) { this._tombstones.remove(opts.id); }
    }
    return this._enqueuer.enqueue(text, opts);
  }

  /**
   * Steer the agent. `queue` (default) = the existing steer machinery
   * (durable ACP queue / live injection / turn-boundary buffer). `interrupt`
   * with the running task = the cancel invariant with {resume:true}: the turn is
   * stopped and the SAME task is re-dispatched with the steer prepended (no
   * attempt counted, no remind/give_up). `interrupt` with no matching running
   * task degrades to `queue`.
   */
  async steer(text: string, opts: SteerOptions = {}): Promise<SteerReceipt> {
    const clean = String(text ?? '').trim();
    if (!clean) { throw new Error('steer text is empty'); }
    this._noteExternalInput('new_message');
    const id = opts.id || `steer-${crypto.randomBytes(6).toString('hex')}`;
    const running = this._currentTaskId;
    const mode: 'queue' | 'interrupt' = opts.mode === 'interrupt' ? 'interrupt' : 'queue';
    // A steer aimed at a task that is NOT running is held for that task and
    // prepended when it is dispatched (never flushed as a new TODO task).
    if (opts.taskId && opts.taskId !== running) {
      this._pruneHeldSteers();
      let held = 0;
      for (const list of this._heldSteers.values()) { held += list.length; }
      if (held >= HELD_STEERS_MAX) {
        throw Object.assign(new Error(`too many held steers (${HELD_STEERS_MAX})`), { code: 'steer_queue_full' });
      }
      const list = this._heldSteers.get(opts.taskId) ?? [];
      list.push({ id, text: clean, mode, onDelivered: opts.onDelivered });
      this._heldSteers.set(opts.taskId, list);
      this._emitSteerAccepted(id, mode, 'buffered', opts.taskId);
      this._cb?.log(`⚡ Steer held for ${opts.taskId} until it is dispatched: "${clean.slice(0, 80)}"`);
      return { id, delivery: 'buffered' };
    }
    if (mode === 'interrupt' && running && !this._cancel) {
      this._emitSteerAccepted(id, 'interrupt', 'live', running);
      this._beginCancel(running, 'interrupted', { text: clean, steerId: id, onDelivered: opts.onDelivered });
      return { id, delivery: 'live' };
    }
    const delivery = await this._steerWithEvents(clean, id, mode, opts.onDelivered, true, opts.taskId);
    if (delivery === 'dropped') { throw new Error('steer dropped: no TODO path for this loop'); }
    return { id, delivery };
  }

  /**
   * Cancel a task by id. Running → the cancel invariant (provider turn stopped,
   * nothing downstream acts on the task, ONE finalizer rewrites the line and
   * emits). Queued / blocked-but-not-running → tombstone + line rewrite now.
   * The loop keeps running either way. `done` resolves once the line is final.
   */
  async cancel(taskId: string, opts: { reason?: string } = {}): Promise<CancelResult> {
    const reason = opts.reason || 'cancelled_by_client';
    const resolved = Promise.resolve();
    if (!taskId) { return { id: taskId, state: 'not_found', done: resolved }; }
    const cur = this._cancel;
    if (cur && cur.taskId === taskId) {
      // Already stopping this turn. An interrupt in flight is upgraded to a cancel.
      if (cur.resume) { cur.resume = undefined; cur.reason = reason; this._tombstones.add(taskId, reason); }
      return { id: taskId, state: 'cancelling', done: cur.finalized };
    }
    if (this._currentTaskId === taskId && this._state !== 'idle') {
      const rec = this._beginCancel(taskId, reason);
      return { id: taskId, state: 'cancelling', done: rec.finalized };
    }
    return this._cancelQueued(taskId, reason);
  }

  /** Cancel whatever task is running now (null when none). */
  async cancelCurrent(reason?: string): Promise<CancelResult | null> {
    const id = this._currentTaskId;
    return id ? this.cancel(id, { reason }) : null;
  }

  /** Run a known control command (/restart /clear /retry /resume /cancel). False when unknown. */
  command(name: string): boolean {
    if (!isKnownSlashCommand(name)) { return false; }
    this._handleCommand(name);
    return true;
  }

  /** Loop state for GET /v1/agent (§4.3 subset the engine owns). */
  snapshot(): LoopSnapshot {
    let queue = 0;
    const p = this._todoFile();
    // Open `[ ]` lines, excluding the one the running turn is working on.
    if (p) { try { queue = parseTodo(p).filter(t => t.status === 'todo' && (!t.id || t.id !== this._currentTaskId)).length; } catch { /* unreadable */ } }
    let model: string | null = null;
    try { model = this._settings ? (resolveConfiguredModel(this._settings) ?? null) : null; } catch { model = null; }
    let provider: string | null = null;
    try { provider = this._cb?.getActiveProvider?.() ?? this._settings?.provider ?? null; } catch { provider = this._settings?.provider ?? null; }
    return {
      loop_state: this._state,
      current_task_id: this._currentTaskId ?? null,
      current_task_text: this._currentTask ?? null,
      turn_id: this._currentTurnId,
      queue_depth: queue,
      provider,
      model,
      office_bound: !!this._webhook,
    };
  }

  /** True while `taskId` is being cancelled (running) or is tombstoned (cancelled). */
  isCancelled(taskId: string | undefined): boolean {
    if (!taskId) { return false; }
    return this._cancel?.taskId === taskId || this._tombstones.has(taskId);
  }

  /** Local lifecycle listener: fired from _notifyWebhook for EVERY event, office or not (G5). */
  onLifecycle(listener: LifecycleListener): () => void {
    this._lifecycleListeners.add(listener);
    return () => { this._lifecycleListeners.delete(listener); };
  }

  /** Fired when TodoTaskVerifier confirms an enqueued line (future `task.delivered`). */
  onDelivered(listener: DeliveredListener): () => void {
    return this._enqueuer.onDelivered(listener);
  }

  /** Fired when the loop accepted a steer (any path), before steer-delivered. */
  onSteerAccepted(listener: SteerAcceptedListener): () => void {
    this._steerAcceptedListeners.add(listener);
    return () => { this._steerAcceptedListeners.delete(listener); };
  }

  /** Fired when a steer is delivered (any path, office steers included). */
  onSteerDelivered(listener: SteerDeliveredListener): () => void {
    this._steerDeliveredListeners.add(listener);
    return () => { this._steerDeliveredListeners.delete(listener); };
  }

  /**
   * Drop a steer copy the office no longer wants submitted. Two senders share
   * this frame: check_messages (the model already read it) and edit_message
   * (the sender replaced the text while it was still buffered). A copy already
   * handed to the model can't be recalled and is left alone. A copy that was
   * still buffered is NOT logged as "already read" until the edit window
   * passes with no replacement — the replacement steer carries the new text
   * and is the one that gets acked. Returns whether one was dropped.
   */
  _withdrawSteer(messageId: string): boolean {
    if (!messageId) { return false; }
    let dropped = false;
    let notYetRead = false;
    let from: string | null = null;
    const senderOf = (text: string): string | null => TaskLoopRunner.STEER_FROM_RE.exec(String(text ?? '').trim())?.[1] ?? null;
    const root = this._workspaceRoot;
    if (root) {
      for (const s of readPendingSteers(root)) {
        if (s.messageId !== messageId) { continue; }
        const inflight = this._acpSteerInflight.has(s.id);
        const recalled = inflight && (withdrawGrokAcpSteer(root, s.id) || withdrawOpencodeAcpSteer(root, s.id));
        if (inflight && !recalled) { continue; } // already with the model
        removePendingSteer(root, s.id);
        this._acpSteerInflight.delete(s.id);
        this._acpSteerAcks.delete(s.id);
        try { this._webhookPoller?.markDeliverySeen(s.id); } catch { /* ignore */ }
        dropped = true;
        notYetRead = true;
        from = from ?? senderOf(s.text);
      }
    }
    const before = this._pendingSteers.length;
    this._pendingSteers = this._pendingSteers.filter((s) => {
      if (s.messageId !== messageId) { return true; }
      from = from ?? senderOf(s.text);
      return false;
    });
    if (this._pendingSteers.length !== before) { dropped = true; notYetRead = true; }
    if (notYetRead) { this._armBufferedReplace(messageId, from); }
    else if (dropped) { this._cb?.log(`⚡ Steer withdrawn — the model already read it via the office (message ${messageId})`); }
    return dropped;
  }

  /** Remember a not-yet-read withdrawal so a following edit can replace it. */
  private _armBufferedReplace(messageId: string, from: string | null): void {
    this._bufferedReplaceIds.push({ id: messageId, from });
    if (this._bufferedReplaceTimer) { clearTimeout(this._bufferedReplaceTimer); }
    this._bufferedReplaceTimer = setTimeout(() => {
      this._bufferedReplaceTimer = null;
      const ids = this._bufferedReplaceIds.splice(0);
      for (const { id } of ids) {
        this._cb?.log(`⚡ Steer withdrawn — the model already read it via the office (message ${id})`);
      }
    }, TaskLoopRunner.BUFFERED_REPLACE_MS);
    this._bufferedReplaceTimer.unref?.();
  }

  /**
   * An edit of a steer that was still buffered. The office withdraws the old
   * id and sends the new text wrapped as "if you already saw it". The model
   * did not see it, so hand it the edited text in the normal message shape
   * and ack the new id (the caller still uses the new frame's onDelivered).
   * Returns null when this steer is not that replacement.
   */
  private _claimBufferedEdit(text: string): { text: string; oldId: string } | null {
    const m = TaskLoopRunner.EDITED_STEER_RE.exec(String(text ?? '').trim());
    if (!m || this._bufferedReplaceIds.length === 0) { return null; }
    // The frame does not name the id it replaces. The office sends the
    // withdrawal and the edit back to back for one sender, so pair it with the
    // newest withdrawn copy from that sender. A copy withdrawn because the model
    // read it (check_messages) for someone else is not claimed by this edit.
    let at = -1;
    for (let i = this._bufferedReplaceIds.length - 1; i >= 0; i--) {
      const f = this._bufferedReplaceIds[i]!.from;
      if (f === null || f === m[1]) { at = i; break; }
    }
    if (at < 0) { return null; }
    const oldId = this._bufferedReplaceIds.splice(at, 1)[0]!.id;
    if (this._bufferedReplaceIds.length === 0 && this._bufferedReplaceTimer) {
      clearTimeout(this._bufferedReplaceTimer);
      this._bufferedReplaceTimer = null;
    }
    return { text: `📨 Message from ${m[1]}: ${m[2]}`, oldId };
  }

  /**
   * An office steer frame. `onDelivered` (the poller's) marks it seen and acks the feed
   * row `messageId` as delivered; the id is also kept for the durable ACP path, which
   * persists it (synchronously inside _handleSteer) so a restart-drain can ack it.
   */
  private _onOfficeSteer(text: string, onDelivered: () => void, id?: string, messageId?: string): Promise<SteerReceipt['delivery'] | 'dropped'> {
    if (id && messageId) { this._steerMessageIds.set(id, messageId); }
    let deliver = text;
    const edited = this._claimBufferedEdit(text);
    if (edited) {
      deliver = edited.text;
      this._cb?.log(`⚡ Steer replaced while buffered — the model had not read it yet (message ${edited.oldId}${messageId ? ` → ${messageId}` : ''})`);
    }
    if (String(deliver ?? '').trim()) { this._noteExternalInput('new_message'); }
    return this._steerWithEvents(deliver, id, 'queue', onDelivered)
      .finally(() => { if (id) { this._steerMessageIds.delete(id); } });
  }

  /** _handleSteer + the steer-delivered event. The caller's ack fires unchanged. */
  private async _steerWithEvents(
    text: string, id: string | undefined, mode: 'queue' | 'interrupt', onDelivered?: () => void,
    /** false for an interrupt's fallback delivery: steer() already emitted steer.accepted. */
    emitAccepted = true,
    /** Harness target task (steer.* events carry it; a buffered steer is dropped with it). */
    taskId?: string,
  ): Promise<SteerReceipt['delivery'] | 'dropped'> {
    let delivery: SteerReceipt['delivery'] | 'dropped' | null = null;
    let pending = false;
    const emit = (): void => {
      if (delivery === 'dropped' || delivery === null) { return; }
      this._emitSteerDelivered(id ?? '', mode, delivery, taskId);
    };
    const ack = (): void => {
      try { onDelivered?.(); } finally { if (delivery === null) { pending = true; } else { emit(); } }
    };
    const meta = taskId ? { taskId, steerId: id ?? '', mode, userAck: onDelivered } : undefined;
    delivery = await this._handleSteer(text, ack, id, meta);
    // steer.accepted strictly before steer.delivered (an ack that fired inside
    // _handleSteer is held in `pending` until here).
    if (delivery !== 'dropped' && emitAccepted) { this._emitSteerAccepted(id ?? '', mode, delivery, taskId); }
    if (pending) { emit(); }
    return delivery;
  }

  private _emitSteerAccepted(id: string, mode: 'queue' | 'interrupt', delivery: SteerReceipt['delivery'], taskId?: string): void {
    if (!this._steerAcceptedListeners.size) { return; }
    const ev = { id, mode, delivery, task_id: taskId ?? this._currentTaskId ?? null };
    for (const l of [...this._steerAcceptedListeners]) {
      try { l(ev); } catch (err) { this._cb?.log(`steer accepted listener threw: ${err}`); }
    }
  }

  private _emitSteerDelivered(id: string, mode: 'queue' | 'interrupt', delivery: SteerReceipt['delivery'] | 'dropped', taskId?: string, reason?: string): void {
    if (!this._steerDeliveredListeners.size) { return; }
    const ev = { id, mode, delivery, task_id: taskId ?? this._currentTaskId ?? null, ...(reason ? { reason } : {}) };
    for (const l of [...this._steerDeliveredListeners]) {
      try { l(ev); } catch (err) { this._cb?.log(`steer delivered listener threw: ${err}`); }
    }
  }

  // ── cancel invariant internals (§3.5) ─────────────────────────────────────

  /** TODO.md path for this loop ('' before start()). */
  private _todoFile(): string {
    return this._workspaceRoot ? resolveTodoPath(this._workspaceRoot, this._settings?.todoPath) : (this._settings?.todoPath || '');
  }

  /** The parsed TODO line carrying `id`, if any. */
  private _findLine(todoPath: string, id: string): Task | undefined {
    let parsed: Task[];
    try { parsed = parseTodo(todoPath); } catch { return undefined; }
    // An open line wins over an older `[x]` line that carries the same id.
    const open = parsed.find(t => t.id === id && t.status !== 'done');
    if (open) { return open; }
    const any = parsed.find(t => t.id === id);
    if (any) { return any; }
    // An id-less line whose stable id is `id` — the id the harness registry
    // adopted it under (and the one dispatch will write). Returned WITH that id
    // so a cancel writes `[id]` + the label into the line.
    // The id being looked up is not reserved against itself: the registry may
    // have just moved it to `cancelled` (engine.cancel settles the registry first).
    const ids = this._lineIds(parsed, id);
    const i = ids.findIndex((x, k) => x === id && !parsed[k].id);
    return i >= 0 ? { ...parsed[i], id } : undefined;
  }

  /**
   * THE line → id mapping (round 2 #7): todo.ts stableIdsForLines over the FULL
   * parsed file, the workspace salt, and tombstoned ids reserved — exactly what
   * the harness engine / registry use (they reserve LoopControl.isCancelled ids),
   * so an id-less line has one id everywhere.
   */
  private _lineIds(parsed: ReadonlyArray<Task>, unreserve?: string): string[] {
    let salt = '';
    try { salt = this._workspaceRoot ? stableIdSalt(this._workspaceRoot) : ''; } catch { salt = ''; }
    return stableIdsForLines(parsed, { salt, reserved: (x) => x !== unreserve && this.isReservedId(x) });
  }

  /**
   * A6: drop tombstones whose id is in no TODO.md line any more (the cancelled
   * line was archived to DONE.md or deleted). Run at start and after a prune —
   * NOT every iteration: a provider that clobbers TODO.md may drop the line for a
   * moment and then restore its stale `[ ]` copy, which the tombstone must catch.
   */
  private _pruneTombstones(todoPath: string): void {
    if (!this._tombstones.size || !todoPath) { return; }
    let ids: Set<string>;
    try {
      if (!fs.existsSync(todoPath)) { return; }
      ids = new Set(parseTodo(todoPath).map(t => t.id).filter((x): x is string => !!x));
    } catch { return; }
    // Round 2 #5: an id archived to DONE.md is still "present" — a provider's
    // stale copy of TODO.md can restore its `[ ] [id]` line after the archive —
    // and so is a line the enqueuer is still delivering / repairing. Those
    // tombstones age out through the FIFO cap instead.
    const archived = this._archivedIds();
    const n = this._tombstones.prune((id) => ids.has(id) || archived.has(id) || this._enqueuer.isTracking(id));
    if (n) { this._cb?.log(`🧹 Dropped ${n} cancel tombstone(s) whose line is gone`); }
  }

  /** Task ids mentioned in the workspace DONE.md archive (todo.ts archivedTaskIds, cached by size+mtime). */
  private _archivedIds(): Set<string> {
    const root = this._workspaceRoot;
    if (!root) { return new Set(); }
    try { return archivedTaskIds(root); } catch { return new Set(); }
  }

  /**
   * THE reservation predicate of the line → id mapping (round 3 #2), shared with
   * the harness engine / registry through LoopControl.isReservedId: an id-less
   * line is never given an id that already belonged to another task —
   *   • a cancelled (tombstoned) id,
   *   • an id archived in DONE.md (the old line was pruned there),
   *   • an id the harness registry knows as a FINISHED task (the old line was
   *     deleted).
   * The A2A taskId IS the TODO id (G12), so a reused id would reopen / merge the
   * office's old row. (A queued/running registry record is NOT reserved: that is
   * the line's own in-memory adoption.)
   */
  isReservedId(id: string): boolean {
    if (!id) { return false; }
    if (this._tombstones.has(id)) { return true; }
    if (this._archivedIds().has(id)) { return true; }
    try {
      const t = this._liveEngine()?.registry.get(id);
      return !!t && (t.state === 'succeeded' || t.state === 'failed' || t.state === 'cancelled');
    } catch { return false; }
  }

  /**
   * Start stopping the running task: ONE `_cancel` record (+ tombstone unless it
   * is an interrupt), abort every wait on the task, and start the provider
   * cancel. `done` resolves when the provider reports the turn ended (or after
   * `cancelTimeoutMs`). The loop's post-dispatch path sees isCancelled() at its
   * next check and hands the task to _finalizeCancelled.
   */
  private _beginCancel(taskId: string, reason: string, resume?: CancelRecord['resume']): CancelRecord {
    let resolveFinalized: () => void = () => {};
    const finalized = new Promise<void>((r) => { resolveFinalized = r; });
    const rec: CancelRecord = {
      taskId, text: this._currentTask ?? '', reason, resume, finalized, resolveFinalized, done: Promise.resolve(true),
    };
    this._cancel = rec;
    if (!resume) { this._tombstones.add(taskId, reason); }
    this._cb?.log(resume
      ? `⚡ Interrupt steer — stopping the current turn of ${taskId} to re-dispatch it with the steer`
      : `⏹ Cancelling running task ${taskId} (${reason})`);
    // Wake every wait on this task: the completion wait, a post-wait busy-loop
    // sleep, and (via `this._cancel`) a hard-fail backoff.
    const abort = this._taskCompletionAbort;
    this._taskCompletionAbort = null;
    try { abort?.(); } catch { /* ignore */ }
    rec.done = this._cancelProviderTurn();
    return rec;
  }

  /**
   * Ask the provider to stop its in-flight turn; bounded by cancelTimeoutMs. Never
   * rejects. Resolves true only when the turn is CONFIRMED over: the host override
   * / provider.cancel() said so, or — when the provider has no cancel() or could
   * not confirm — the launcher's killActive() reaped every per-turn child (A4).
   */
  private async _cancelProviderTurn(): Promise<boolean> {
    const root = this._workspaceRoot;
    if (!root) { return true; }
    const log = (m: string): void => { this._cb?.log(m); };
    const killFallback = async (): Promise<boolean> => {
      const launcher = this._cb?.launcher as (IProcessLauncher & { killActive?: () => Promise<boolean> }) | undefined;
      if (!launcher?.killActive) { return false; }
      try { return await launcher.killActive(); } catch { return false; }
    };
    const work = (async (): Promise<boolean> => {
      try {
        if (this._cb?.cancelProviderTurn) { return await this._cb.cancelProviderTurn(root, log); }
        const pid = this._cb?.getActiveProvider?.();
        const provider = pid && providerRegistry.has(pid) ? providerRegistry.get(pid) : undefined;
        if (provider?.cancel) {
          if (await provider.cancel(root, log)) { return true; }
          log('⚠️ cancel: the provider could not confirm the turn ended — falling back to killing the launched turn process');
          return await killFallback();
        }
        if (this._cb?.launcher?.killActive) { return await killFallback(); }
        log('⚠️ cancel: provider has no cancel() and the host gave no launcher kill — the turn may run until it ends');
        return false;
      } catch (err) {
        log(`⚠️ cancel: provider cancel failed: ${err instanceof Error ? err.message : String(err)}`);
        return await killFallback();
      }
    })();
    let t: ReturnType<typeof setTimeout> | undefined;
    const TIMEOUT = Symbol('timeout');
    const res = await Promise.race<boolean | typeof TIMEOUT>([
      work,
      new Promise<typeof TIMEOUT>((r) => { t = setTimeout(() => r(TIMEOUT), Math.max(0, this.cancelTimeoutMs)); t.unref?.(); }),
    ]);
    if (t) { clearTimeout(t); }
    let ok = res === true;
    if (res === TIMEOUT) {
      // The provider cancel hung past the bound: try the launcher kill as a last resort.
      log('⚠️ cancel: the provider cancel timed out — trying to kill the launched turn process');
      ok = await killFallback();
    }
    if (!ok) { log('⚠️ cancel: the provider did not confirm the turn ended — moving on'); }
    return ok;
  }

  /**
   * A4: a cancel that landed before sendToAi returned (prompt building, ACP
   * startup / ensureReady) may have found no turn to stop — the provider answered
   * "nothing in flight" and THEN the turn started. Stop it again now that it
   * exists (a no-op for a provider whose turn is already over: cancel() resolves
   * true when nothing is in flight). The finalizer awaits this second cancel and
   * its result decides the exit-file unblock.
   */
  private _recancelAfterSend(taskId: string | undefined): void {
    const rc = this._cancel;
    if (!rc || rc.taskId !== taskId) {
      // Round 2 #4: the cancel was already finalized while this (reminder) send
      // was still starting a turn for the cancelled task. Stop that turn — but
      // only when no other task's turn is running (a root-scoped cancel would
      // otherwise hit the NEXT task).
      if (taskId && this._lastCancelledId === taskId && !this._currentTaskId && !this._lateCancel) {
        this._cb?.log(`⏹ a turn for cancelled task ${taskId} started after its cancel — stopping it`);
        // Round 3 #4: the loop awaits this before it may pick / send the next task
        // (a root-scoped cancel must never land on the next task's turn).
        const p: Promise<void> = this._cancelProviderTurn().then(() => undefined, () => undefined)
          .finally(() => { if (this._lateCancel === p) { this._lateCancel = null; } });
        this._lateCancel = p;
      }
      return;
    }
    if (rc.recancelled) { return; }
    rc.recancelled = true;
    this._cb?.log('⏹ cancel landed while the turn was starting — stopping the started turn too');
    rc.done = rc.done.then(() => this._cancelProviderTurn());
  }

  /** Round 2 #4: remember the reminder send in flight so the finalizer can wait for it (bounded). */
  private _trackReminderSend<T>(p: Promise<T>): Promise<T> {
    this._reminderSend = p;
    const clear = (): void => { if (this._reminderSend === p) { this._reminderSend = null; } };
    p.then(clear, clear);
    return p;
  }

  /**
   * THE finalizer for a running cancel / interrupt. Awaits `_cancel.done` BEFORE
   * the loop may pick the next task (so the next task never lands on a still-busy
   * session), clears every per-task retry/blocked map, then either rewrites the
   * line `[x] … (cancelled)` + emits task_fail{reason:'cancelled'} (cancel), or
   * schedules the same task for re-dispatch with the steer prepended (interrupt).
   * Idempotent: a no-op when no cancel is pending.
   */
  private async _finalizeCancelled(todoPath: string): Promise<void> {
    const rec = this._cancel;
    if (!rec) { return; }
    try {
      // Round 2 #4: a reminder send still starting a turn for this task may start
      // it AFTER the provider cancel saw nothing in flight. Wait for that send
      // (bounded), then make sure the started turn is cancelled too — before
      // reading rec.done (which the re-cancel replaces).
      const pendingSend = this._reminderSend;
      if (pendingSend) {
        let tm: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          pendingSend.then(() => undefined, () => undefined),
          new Promise<void>((r) => { tm = setTimeout(r, Math.max(0, this.cancelTimeoutMs)); tm.unref?.(); }),
        ]);
        if (tm) { clearTimeout(tm); }
        this._recancelAfterSend(rec.taskId);
      }
      // Only a CONFIRMED-over turn may have its exit file unblocked: an empty exit
      // file is what keeps the next dispatch from landing on a per-turn CLI that
      // is still editing the repo ("CLI still running — skipping send").
      const confirmed = await rec.done;
      if (confirmed) { this._unblockExitFile(); }
      if (rec.resume) {
        // Interrupt: keep the attempt / hard-fail budget (NOT a new attempt), only
        // drop the paths that would re-dispatch or force-complete it on their own.
        this._pendingRetry.delete(rec.taskId);
        this._forcedDone.delete(rec.taskId);
      } else {
        this._forgetTask(rec.taskId);
      }
      this._clearCurrentTask();
      const line = this._findLine(todoPath, rec.taskId);
      if (rec.resume) {
        if (line && line.status !== 'done') {
          this._resumeDispatch = { taskId: rec.taskId, ...rec.resume };
          this._cb?.log(`⚡ Interrupted turn ended — re-dispatching ${rec.taskId} with the steer`);
        } else {
          // The task finished before the interrupt landed — deliver it as a plain steer.
          void this._steerWithEvents(rec.resume.text, rec.resume.steerId, 'interrupt', rec.resume.onDelivered, false);
        }
      } else {
        if (line) { await todoWriter.markCancelled(todoPath, line).catch(() => false); }
        this._emitCancelled(rec.taskId, line?.text ?? rec.text, rec.reason);
      }
    } finally {
      if (!rec.resume) { this._lastCancelledId = rec.taskId; }
      if (this._cancel === rec) { this._cancel = null; }
      rec.resolveFinalized();
    }
  }

  /** Loop stopping with a cancel still pending: rewrite + emit without waiting on the provider. */
  private async _abandonCancel(todoPath: string): Promise<void> {
    const rec = this._cancel;
    if (!rec) { return; }
    this._cancel = null;
    try {
      if (!rec.resume) {
        const line = this._findLine(todoPath, rec.taskId);
        if (line) { await todoWriter.markCancelled(todoPath, line).catch(() => false); }
        this._forgetTask(rec.taskId);
        this._emitCancelled(rec.taskId, line?.text ?? rec.text, rec.reason);
      } else if (todoPath) {
        // An interrupt steer never re-dispatched (the loop is stopping): keep it
        // as a TODO line (the turn-boundary buffer is already flushed) and ack it
        // as buffered — never silently dropped.
        const rs = rec.resume;
        const ok = await todoWriter.append(todoPath, rs.text, shortId()).then(() => true, () => false);
        if (ok) {
          try { rs.onDelivered?.(); } catch { /* ignore */ }
          this._emitSteerDelivered(rs.steerId, 'interrupt', 'buffered');
        }
      }
    } finally { rec.resolveFinalized(); }
  }

  /** Queued (not running) cancel: tombstone synchronously, rewrite the line, emit. */
  private async _cancelQueued(taskId: string, reason: string): Promise<CancelResult> {
    const resolved = Promise.resolve();
    const todoPath = this._todoFile();
    const line = todoPath ? this._findLine(todoPath, taskId) : undefined;
    if (!line) {
      // A line the verifier is still repairing (clobbered) would be re-appended:
      // tombstone it so the loop re-cancels it on sight.
      if (this._enqueuer.isTracking(taskId)) {
        this._tombstones.add(taskId, reason);
        // Stop the verifier re-appending it (and ack the office delivery: the
        // office learns the outcome from the cancel frame, never a redelivery).
        this._enqueuer.forget(taskId, { ack: true });
        this._emitCancelled(taskId, '', reason);
        return { id: taskId, state: 'cancelled', done: resolved };
      }
      return { id: taskId, state: 'not_found', done: resolved };
    }
    if (line.status === 'done') { return { id: taskId, state: 'terminal', done: resolved }; }
    this._tombstones.add(taskId, reason); // sync: the loop can no longer dispatch it
    this._enqueuer.forget(taskId, { ack: true }); // round 2 #5: no verifier re-append of a cancelled line
    if (this._resumeDispatch?.taskId === taskId) { this._resumeDispatch = null; }
    this._forgetTask(taskId);
    await todoWriter.markCancelled(todoPath, line).catch(() => false);
    this._emitCancelled(taskId, line.text, reason);
    return { id: taskId, state: 'cancelled', done: resolved };
  }

  /**
   * Re-queue evidence for an un-checked terminal line (todo.ts
   * requeueUncheckedTerminalLines): never an id the enqueuer is still
   * delivering; then the leftover `<date>` of a flipped `[x] <date> …` line, a
   * tombstoned id (cancelled), or an id the loop / registry knows failed.
   */
  private _acceptRequeue(c: RequeueCandidate): boolean {
    if (c.id && this._enqueuer.isTracking(c.id)) { return false; }
    if (c.dated) { return true; }
    if (!c.id) { return false; }
    if (c.kind === 'cancelled') { return this._tombstones.has(c.id); }
    if (this._blockedTasks.has(c.id)) { return true; }
    try { return this._liveEngine()?.registry.get(c.id)?.state === 'failed'; } catch { return false; }
  }

  /** Drop every per-task retry / blocked / attempt record for `key`. */
  private _forgetTask(key: string): void {
    this._pendingRetry.delete(key);
    this._hardFailAttempts.delete(key);
    this._failSigs.delete(key);
    this._blockedTasks.delete(key);
    this._taskAttempts.delete(key);
    this._strandCount.delete(key);
    this._noProgressCount.delete(key);
    this._forcedDone.delete(key);
    this._preTaskCommit.delete(key);
    this._verifyMech.delete(key);
    if (this._pendingFixHint?.key === key) { this._pendingFixHint = null; }
  }

  /**
   * The lifecycle frame for a cancelled task. Additive on the existing task_fail
   * (the office maps it to FAILED; new fields tell it apart): reason 'cancelled',
   * cancelled: true, cancel_reason (cancelled_by_client | cancelled_by_office | …).
   */
  private _emitCancelled(id: string, text: string, cancelReason: string): void {
    this._cb?.log(`⏹ Task cancelled (${cancelReason}): ${discordLabel(text || id)}`);
    this._notifyWebhook('task_fail', {
      iteration:     this._iterations,
      task:          { text, id },
      duration:      0,
      error:         `task cancelled (${cancelReason})`,
      reason:        'cancelled',
      cancelled:     true,
      cancel_reason: cancelReason,
      workDir:       this._workspaceRoot,
      gitRepo:       this._gitRepo,
      gitBranch:     this._gitBranch,
    });
    this._notifyDiscord(`⏹ **Task cancelled** (${cancelReason}):\n${discordLabel(text || id)}`);
  }

  /**
   * A killed per-turn CLI child may never run its trailing `echo $? > exitFile`.
   * An empty/absent exit file reads as "CLI still running" to the next
   * iteration's probe, which would then SKIP sending the next task. Write a
   * sentinel once the cancelled turn is known to be over.
   */
  private _unblockExitFile(): void {
    const root = this._workspaceRoot;
    const pid = this._cb?.getActiveProvider?.();
    if (!root || !pid || !PROVIDERS[pid]?.isCli) { return; }
    try {
      const xf = exitFilePath(root, pid);
      let content = '';
      try { content = fs.readFileSync(xf, 'utf8').trim(); } catch { content = ''; }
      if (content === '') { fs.writeFileSync(xf, 'cancelled\n', 'utf8'); }
    } catch { /* best-effort */ }
  }

  /** Clear the in-flight task (text + id) and the current-turn file. */
  private _clearCurrentTask(): void {
    this._currentTask = undefined;
    this._currentTaskId = undefined;
    this._endTurn();
  }

  /**
   * A provider turn for `taskId` starts: bump the per-task turn counter and write
   * `.autodev/current-turn.json` `{task_id, turn_id}` so out-of-process hook
   * writers can stamp their lines at write time (§4.5).
   */
  private _beginTurn(taskId: string | undefined): void {
    const id = taskId ?? null;
    if (id !== this._turnTask) { this._turnTask = id; this._turnSeq = 0; }
    this._turnSeq++;
    // An id-less (watched) task still gets a turn so the file is never stale.
    this._currentTurnId = `t-${this._turnSeq}`;
    this._turnOutcome = undefined;
    // ONE writer of current-turn.json: the engine's HookBus (turn.started +
    // the file); without an engine, the same currentTurn.ts writer directly.
    // The harness must never crash the loop (A18).
    try {
      const engine = this._liveEngine();
      if (engine) {
        engine.beginTurn({ task_id: id, turn_id: this._currentTurnId, attempt: id ? this._taskAttempts.get(id) : undefined });
      } else if (this._workspaceRoot) {
        writeCurrentTurn(this._workspaceRoot, { task_id: id, turn_id: this._currentTurnId });
      }
    } catch (err) { this._cb?.log(`⚠️ harness: turn start bookkeeping failed: ${err instanceof Error ? err.message : String(err)}`); }
  }

  /**
   * The turn ended: turn.ended{outcome} + current-turn.json → `{task_id:null,
   * turn_id:null}`. Outcome: the explicit one, else the hint a hard-fail left,
   * else `cancelled` while a cancel/interrupt is in flight, else the provider's
   * own Stop hint / `end_turn` (decided by the bus).
   */
  private _endTurn(outcome?: TurnOutcome): void {
    if (this._currentTurnId === null) { return; }
    this._currentTurnId = null;
    const o = outcome ?? this._turnOutcome ?? (this._cancel ? 'cancelled' : undefined);
    this._turnOutcome = undefined;
    try {
      const engine = this._liveEngine();
      if (engine) { engine.endTurn(o); }
      else if (this._workspaceRoot) { writeCurrentTurn(this._workspaceRoot, null); }
    } catch (err) { this._cb?.log(`⚠️ harness: turn end bookkeeping failed: ${err instanceof Error ? err.message : String(err)}`); }
  }

  /**
   * G15: every dispatched task gets an id. A line adopted from TODO.md without
   * `[id]` gets a stable hash id written back to it (workspace salt + text +
   * occurrence index — A2). When the write-back fails (unwritable / CRLF edge /
   * the line moved) the task is dispatched WITHOUT an id, exactly as before 1.5
   * (A5): an id that exists only in memory would split the loop's id-keyed and
   * text-keyed retry / blocked bookkeeping.
   */
  private async _ensureTaskId(todoPath: string, task: Task, tasks: Task[]): Promise<Task | null> {
    if (task.id) { return task; }
    // Occurrence = identical lines above it, so duplicate texts get distinct ids;
    // bump past any id already in the file (an earlier duplicate adopted it) and
    // past cancelled (tombstoned) ids — a re-added cancelled text starts fresh.
    // ONE mapping shared with the harness registry's adoption (_lineIds); `tasks`
    // is the FULL parsed file (never the tombstone-filtered pick list, whose
    // occurrence counts would differ).
    const idx = tasks.indexOf(task);
    let id = idx >= 0 ? this._lineIds(tasks)[idx] : undefined;
    if (!id) {
      let salt = '';
      try { salt = this._workspaceRoot ? stableIdSalt(this._workspaceRoot) : ''; } catch { salt = ''; }
      id = stableIdForLine(tasks, task, { salt, reserved: (x) => this.isReservedId(x) });
    }
    const ok = await todoWriter.assignId(todoPath, task, id).catch(() => false);
    if (!ok) {
      // The line may have changed under us (a queued cancel rewrote it to
      // `[x] … [S] … (cancelled)` first — the writes are serialized): dispatch
      // only a line that is still open; null = skip it this iteration.
      let cur: Task | undefined;
      try { cur = parseTodo(todoPath).find(t => t.line === task.line && t.text === task.text); } catch { cur = undefined; }
      if (!cur || cur.status === 'done') { return null; }
      if (cur.id) { return cur; }
      this._cb?.log(`⚠️ Could not write task id ${id} back to TODO.md — dispatching the task without an id`);
      return task;
    }
    return { ...task, id };
  }

  // -------------------------------------------------------------------------

  /**
   * Build an EmailTaskPoller from the Email MCP entry's env block, or return
   * null if the feature is disabled or required IMAP creds are missing.
   */
  private _buildEmailPoller(settings: AutodevSettings): EmailTaskPoller | null {
    const root = this._workspaceRoot;
    const userMcp = root ? loadProjectUserMcp(root) : {};
    const entry = userMcp['zerolib-email'];
    const env = entry?.env ?? {};
    if (!entry) return null;
    if (String(env.AUTODEV_EMAIL_RECEIVE_TASKS).toLowerCase() !== 'true') return null;
    const host = env.MCP_EMAIL_SERVER_IMAP_HOST;
    const user = env.MCP_EMAIL_SERVER_USER_NAME || env.MCP_EMAIL_SERVER_EMAIL_ADDRESS;
    const pass = env.MCP_EMAIL_SERVER_PASSWORD;
    if (!host || !user || !pass) return null;
    const port = parseInt(env.MCP_EMAIL_SERVER_IMAP_PORT || '993', 10) || 993;
    const secure = String(env.MCP_EMAIL_SERVER_IMAP_SSL ?? 'true').toLowerCase() !== 'false';
    const verify = String(env.MCP_EMAIL_SERVER_IMAP_VERIFY_SSL ?? 'true').toLowerCase() !== 'false';
    const allowed = (env.AUTODEV_EMAIL_ALLOWED_SENDERS || '')
      .split(',').map(s => s.trim()).filter(Boolean);
    // Fail closed: an empty allowlist would otherwise ingest autonomous,
    // full-tool-access instructions from ANY sender who guesses the mailbox.
    // Require an explicit allowlist before enabling inbound email tasks.
    if (allowed.length === 0) {
      this._cb?.log('🔒 Inbound email tasks disabled — set AUTODEV_EMAIL_ALLOWED_SENDERS to an explicit sender allowlist to enable them.');
      return null;
    }
    // The allowlist matches the (spoofable) From header, so additionally require
    // the receiving MTA's DKIM/SPF verdict by default. An operator on a trusted
    // internal relay can opt out with AUTODEV_EMAIL_REQUIRE_AUTH=false, and pin
    // the trusted receiver with AUTODEV_EMAIL_AUTHSERV_ID.
    const requireAuth = String(env.AUTODEV_EMAIL_REQUIRE_AUTH ?? 'true').toLowerCase() !== 'false';
    const authServId = env.AUTODEV_EMAIL_AUTHSERV_ID || undefined;
    if (!requireAuth) {
      this._cb?.log('⚠️ Inbound email DKIM/SPF verification is OFF (AUTODEV_EMAIL_REQUIRE_AUTH=false) — From-header spoofing can trigger tasks. Only safe on a trusted relay.');
    }
    return new EmailTaskPoller({ host, port, secure, user, pass, allowedSenders: allowed, rejectUnauthorized: verify, requireAuth, authServId });
  }

  /**
   * Start Discord and webhook server pollers as independent setInterval loops.
   * They run continuously in the background — even while the AI is processing a task.
   */
  private _startPollers(todoPath: string): void {
    const POLL_MS = 3_000;

    if (this._discordPoller) {
      const discordInterval = setInterval(async () => {
        if (this._state !== 'running') { return; }
        try {
          const appended = await this._discordPoller!.pollAndAppend(todoPath, this._workspaceRoot ?? undefined);
          if (appended) { this._wakeIdleSleep(); }
        } catch { }
      }, POLL_MS);
      this._pollerIntervals.push(discordInterval);
    }

    if (this._webhookPoller) {
      const webhookInterval = setInterval(async () => {
        if (this._state !== 'running') { return; }
        try {
          const appended = await this._webhookPoller!.pollAndAppend(todoPath, this._workspaceRoot ?? undefined);
          if (appended) { this._wakeIdleSleep(); }
        } catch { }
      }, POLL_MS);
      this._pollerIntervals.push(webhookInterval);
    }

    if (this._emailPoller) {
      // IMAP servers throttle aggressive polling — every 10s is plenty.
      const emailInterval = setInterval(async () => {
        if (this._state !== 'running') { return; }
        try {
          const appended = await this._emailPoller!.pollAndAppend(todoPath, this._workspaceRoot ?? undefined);
          if (appended) { this._wakeIdleSleep(); }
        } catch { }
      }, 10_000);
      this._pollerIntervals.push(emailInterval);
    }

    // Poll <workspace>/.autodev/hooks-events.jsonl every 10s and forward new
    // lines via WS. Per-workspace, NOT homedir: two VS Code instances on the
    // same machine would otherwise both poll one shared file and each ship
    // every line under their own slug — making hooks from `tester-1` show
    // up as `A1` (and vice-versa) in pixel-office.
    if (this._webhookPoller?.isWebSocket && this._workspaceRoot) {
      const hooksJsonl = path.join(this._workspaceRoot, '.autodev', 'hooks-events.jsonl');

      // Start at current file size so we don't replay old events on loop restart
      try {
        this._hooksFileOffset = fs.existsSync(hooksJsonl)
          ? fs.statSync(hooksJsonl).size
          : 0;
      } catch { this._hooksFileOffset = 0; }

      // Dedupe window: any hook line byte-identical to one forwarded within
      // this many ms is dropped. Even with per-workspace sinks, parallel
      // copilot/claude processes inside the same workspace can write the
      // same payload several times in one second.
      const HOOKS_DEDUPE_WINDOW_MS = 30_000;

      // Single-forwarder election. An `autodev mcp-operate` bridge may run in the
      // SAME workspace (spawn-office starts a loop AND a persistent operate bridge
      // per agent) and it also tails this jsonl — so without coordination every
      // hook reaches the office twice. The loop is the authoritative forwarder: it
      // stamps a heartbeat lock each tick and the bridge skips its own forwarding
      // while this lock is fresh + owned by a live pid. Written every tick so that
      // if the loop dies the bridge takes over within ~a tick.
      const forwarderLock = path.join(this._workspaceRoot, '.autodev', 'hook-forwarder.lock');
      const stampForwarderLock = (): void => {
        try {
          fs.mkdirSync(path.dirname(forwarderLock), { recursive: true });
          fs.writeFileSync(forwarderLock, JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8');
        } catch { /* best-effort */ }
      };
      stampForwarderLock();

      // Flag (settings.hookForwarder, default 'poll' — decision Q6): forward from
      // the HookBus instead of the 10 s poll. Falls back to the poll when the loop
      // runs without a harness engine.
      const busEngine = this._settings?.hookForwarder === 'bus' ? this._liveEngine() : null;
      if (busEngine) {
        this._startBusForwarder(busEngine, stampForwarderLock, HOOKS_DEDUPE_WINDOW_MS);
        return;
      }

      const hooksInterval = setInterval(() => {
        if (this._state !== 'running') { return; }
        stampForwarderLock();
        try {
          if (!fs.existsSync(hooksJsonl)) { return; }
          const hst = fs.statSync(hooksJsonl);
          const size = hst.size;
          if (size < this._hooksFileOffset) {
            // Shrunk: pruned by hookEventsPrune (map the offset) or truncated
            // by hand (skip to EOF — never replay the kept backlog).
            this._hooksFileOffset = rebasePrunedOffset(hooksJsonl, this._hooksFileOffset, null, hst) ?? size;
          }
          if (size <= this._hooksFileOffset) { return; }
          const fd = fs.openSync(hooksJsonl, 'r');
          const buf = Buffer.alloc(size - this._hooksFileOffset);
          fs.readSync(fd, buf, 0, buf.length, this._hooksFileOffset);
          fs.closeSync(fd);
          this._hooksFileOffset = size;
          const sessionName = (this._settings?.sessionName && this._settings.sessionName.trim())
            || (this._workspaceRoot ? path.basename(this._workspaceRoot) : undefined);
          const lines = buf.toString('utf8').split('\n').filter(l => l.trim());
          // Prune dedupe map of stale entries before this tick's run
          const now = Date.now();
          for (const [hash, ts] of this._hookLineSeen) {
            if (now - ts > HOOKS_DEDUPE_WINDOW_MS) { this._hookLineSeen.delete(hash); }
          }
          for (const line of lines) {
            const hash = crypto.createHash('sha1').update(line).digest('hex');
            const seenAt = this._hookLineSeen.get(hash);
            if (seenAt !== undefined && now - seenAt <= HOOKS_DEDUPE_WINDOW_MS) {
              // Byte-identical hook within the window — drop silently. Distinct
              // tool invocations have at least one differing byte (timestamp,
              // tool input args, runId) and survive this check.
              continue;
            }
            this._hookLineSeen.set(hash, now);
            try {
              const ev = JSON.parse(line);
              // B8: reasoning (AUTODEV_ACP_THOUGHTS=1) stays local — never forwarded.
              if (isThoughtLine(ev)) { continue; }
              this._forwardHookObject(ev, sessionName);
            } catch { /* skip malformed lines */ }
          }
        } catch { /* ignore read errors */ }
      }, 10_000);
      this._pollerIntervals.push(hooksInterval);
    }
  }

  /**
   * Ship ONE hook line object to the office as a `hook_event` frame (shared by
   * the 10 s poll forwarder and the bus forwarder): session name, Claude
   * transcript usage tail, redaction, usage/model attach. Mutates `ev`.
   */
  private _forwardHookObject(ev: Record<string, unknown>, sessionName: string | undefined): void {
    // Inject session name (workspace folder) so pixel office can display it
    if (sessionName) { ev._session_name = sessionName; }
    // claude-cli start path fires no token-bearing hook — usage lives
    // only in the session transcript this hook references. Tail it for
    // the latest message.usage so we can attach per-task tokens below
    // (cheap: offset-guarded, reads only newly-appended bytes).
    const tp = (ev && typeof ev === 'object') ? (ev as Record<string, unknown>)['transcript_path'] : undefined;
    if (typeof tp === 'string' && tp) { this._tailClaudeUsageFromTranscript(tp); }
    // Redact secrets from the whole hook object (tool_input/tool_response/
    // assistant narration/file contents) before it leaves the machine —
    // this stream is stored + rendered in the office feed/chat.
    const data = redactDeep(ev) as Record<string, unknown>;
    // Additive usage + model signal (mirrors mcpOperate.ts:965-966 — the
    // server's HookEventNormalizer reads data.usage → Agent.usage, data.model
    // → Agent.model). Attach the latest usage a provider surfaced for this
    // root (opencode ACP/SDK, copilot SDK) ONLY when present and the frame
    // doesn't already carry its own; else fall back to the Claude usage we
    // tailed from the transcript. Grok yields neither → the field is simply
    // omitted (never a zero-filled frame). Usage values only; nothing logged.
    if (data && typeof data === 'object' && data['usage'] === undefined) {
      const lu = this._workspaceRoot ? getLatestUsage(this._workspaceRoot) : undefined;
      if (lu) {
        data['usage'] = lu.usage;
        if (lu.model && data['model'] === undefined) { data['model'] = lu.model; }
      } else if (this._claudeLastUsage) {
        data['usage'] = this._claudeLastUsage;
        if (this._claudeLastModel && data['model'] === undefined) { data['model'] = this._claudeLastModel; }
      }
    }
    this._webhookPoller!.sendFrame({ type: 'hook_event', data });
  }

  /**
   * `hookForwarder: 'bus'` — the office forwarder as a HookBus subscriber
   * (docs/HARNESS-API-PLAN.md §4.5, Q6; default stays the 10 s poll). Every line
   * the bus records or tails is forwarded at once (no 10 s latency), with the
   * same per-line treatment as the poll path. Keeps the two jobs of the poll tick:
   * heartbeating hook-forwarder.lock (so an mcp-operate bridge in this workspace
   * does not forward too) and the Claude transcript usage tail (per line). The
   * harness-only line keys (seq, _hb, _task_id, _turn_id) stay on the frame
   * exactly as they do on the poll path (additive; the office ignores them).
   * Lifecycle frames are never forwarded as hook_event (they ride the A2A frames).
   * Lines are forwarded while the loop runs or is paused (the poll path stalls
   * while paused and catches up on resume).
   */
  /** B12: send the queued bus-forwarder lines (in order, each isolated). */
  private _drainBusForwardQueue(): void {
    this._busFwdScheduled = false;
    const batch = this._busFwdQueue;
    this._busFwdQueue = [];
    for (const item of batch) {
      if (!this._webhookPoller) { break; }
      try { this._forwardHookObject(item.line, item.sessionName); } catch { /* never break the bus */ }
    }
  }

  private _startBusForwarder(engine: HarnessEngine, stampForwarderLock: () => void, dedupeWindowMs: number): void {
    const MAX_SEEN = 5_000;
    stampForwarderLock();
    const live = (): boolean => this._state === 'running' || this._state === 'paused';
    this._busForwarderUnsub = engine.bus.onRawLine((line, json) => {
      if (!this._webhookPoller || !live()) { return; }
      const now = Date.now();
      const hash = crypto.createHash('sha1').update(json).digest('hex');
      const seenAt = this._hookLineSeen.get(hash);
      if (seenAt !== undefined && now - seenAt <= dedupeWindowMs) { return; }
      this._hookLineSeen.set(hash, now);
      while (this._hookLineSeen.size > MAX_SEEN) {
        const k = this._hookLineSeen.keys().next().value as string | undefined;
        if (k === undefined) { break; }
        this._hookLineSeen.delete(k);
      }
      // B8: reasoning (AUTODEV_ACP_THOUGHTS=1) stays local — never forwarded.
      if (isThoughtLine(line)) { return; }
      const sessionName = (this._settings?.sessionName && this._settings.sessionName.trim())
        || (this._workspaceRoot ? path.basename(this._workspaceRoot) : undefined);
      // B12: never do the forwarding work (transcript tail, redaction, socket
      // write) inside the provider's own hook-write call — queue it (bounded)
      // and send on the next tick.
      if (this._busFwdQueue.length >= BUS_FWD_QUEUE_MAX) { this._busFwdQueue.shift(); }
      this._busFwdQueue.push({ line: { ...line }, sessionName });
      if (!this._busFwdScheduled) {
        this._busFwdScheduled = true;
        setImmediate(() => this._drainBusForwardQueue());
      }
    });
    const iv = setInterval(() => {
      if (!live()) { return; }
      stampForwarderLock();
      const now = Date.now();
      for (const [hash, ts] of this._hookLineSeen) {
        if (now - ts > dedupeWindowMs) { this._hookLineSeen.delete(hash); }
      }
    }, 10_000);
    this._pollerIntervals.push(iv);
  }

  /**
   * Tail a Claude session transcript for its latest `message.usage` block and
   * cache it in `_claudeLastUsage`/`_claudeLastModel`. The claude-cli `autodev
   * start` path fires no token-bearing hook — usage lives only in the transcript
   * (~/.claude/projects/…/<id>.jsonl), whose path every hook payload carries as
   * transcript_path. Reads only newly-appended bytes per path, so it is cheap
   * even on a very long transcript.
   *
   * First sight of a LARGE transcript starts at its current end: a long-lived or
   * resumed session must NOT have its whole prior history billed to the current
   * task. A small/fresh transcript (≤512 KB — e.g. a short autonomy worker that
   * finished before the first 10s tick) is read from the start so its single
   * turn's usage is not missed. Usage values only; nothing is logged.
   */
  private _tailClaudeUsageFromTranscript(transcriptPath: string): void {
    const FRESH_TRANSCRIPT_MAX = 512 * 1024;
    try {
      if (!fs.existsSync(transcriptPath)) { return; }
      const size = fs.statSync(transcriptPath).size;
      let prev = this._claudeUsageOffsets.get(transcriptPath);
      if (prev === undefined) {
        prev = size <= FRESH_TRANSCRIPT_MAX ? 0 : size;
        this._claudeUsageOffsets.set(transcriptPath, prev);
        // Bound the map so a loop that touches many subagent transcripts over a
        // long run doesn't grow it without limit.
        if (this._claudeUsageOffsets.size > 64) {
          const firstKey = this._claudeUsageOffsets.keys().next().value as string | undefined;
          if (firstKey && firstKey !== transcriptPath) { this._claudeUsageOffsets.delete(firstKey); }
        }
      }
      if (size <= prev) {
        // Truncation/rotation → restart from the new (smaller) end next time.
        if (size < prev) { this._claudeUsageOffsets.set(transcriptPath, size); }
        return;
      }
      const fd = fs.openSync(transcriptPath, 'r');
      const buf = Buffer.alloc(size - prev);
      fs.readSync(fd, buf, 0, buf.length, prev);
      fs.closeSync(fd);
      this._claudeUsageOffsets.set(transcriptPath, size);
      // Sum EVERY new assistant message in this drain (see sumTranscriptUsage).
      // A null result (drain carried no assistant usage — e.g. tool_result-only
      // lines) leaves the cached snapshot intact so the office sees no change and
      // records no spurious zero-token increment.
      const drained = sumTranscriptUsage(buf.toString('utf8').split('\n'));
      if (drained) {
        this._claudeLastUsage = drained.usage;
        if (drained.model) { this._claudeLastModel = drained.model; }
      }
    } catch { /* ignore transient read errors */ }
  }

  /**
   * Run `cozempic init` in the given project directory if:
   *  1. `cozempic` is on the PATH (or login-shell PATH on Unix)
   *  2. The project hasn't been initialised yet
   *     (`.claude/settings.local.json` does not contain a cozempic hook entry)
   *
   * Runs synchronously in a background thread-pool task (spawnSync) so it
   * doesn't block the VS Code event loop but still logs completion.
   */
  private _runCozempicInit(workspaceRoot: string, log: (msg: string) => void): void {
    try {
      // Detect whether cozempic hooks are already wired for this project.
      // `cozempic init` writes its hooks into .claude/settings.local.json.
      const localSettingsPath = path.join(workspaceRoot, '.claude', 'settings.local.json');
      if (fs.existsSync(localSettingsPath)) {
        const content = fs.readFileSync(localSettingsPath, 'utf8');
        if (content.includes('cozempic')) {
          // Already initialised — skip silently.
          return;
        }
      }

      // Resolve cozempic binary (VS Code's process.env.PATH may not include
      // ~/.local/bin where pipx/pip installs it, so try a login shell on Unix).
      const isWin = process.platform === 'win32';
      // Disable telemetry and auto-update pings for all cozempic invocations.
      const cozempicEnv = { ...process.env, COZEMPIC_NO_TELEMETRY: '1', COZEMPIC_NO_AUTO_UPDATE: '1' };
      let cozempicAvailable = false;
      try {
        if (isWin) {
          execSync('cozempic --version', { stdio: 'pipe', cwd: workspaceRoot, env: cozempicEnv });
        } else {
          const shell = process.env.SHELL || 'bash';
          execSync(`${shell} -lc "cozempic --version"`, { stdio: 'pipe', cwd: workspaceRoot, env: cozempicEnv });
        }
        cozempicAvailable = true;
      } catch { /* not installed — skip */ }

      if (!cozempicAvailable) { return; }

      log('🧹 Running cozempic init for this project…');
      if (isWin) {
        execSync('cozempic init', { stdio: 'pipe', cwd: workspaceRoot, env: cozempicEnv });
      } else {
        const shell = process.env.SHELL || 'bash';
        execSync(`${shell} -lc "cozempic init"`, { stdio: 'pipe', cwd: workspaceRoot, env: cozempicEnv });
      }
      log('🧹 cozempic init complete — guard daemon and pruning hooks wired');
    } catch (err) {
      // Non-fatal — cozempic is optional.
      const msg = err instanceof Error ? err.message : String(err);
      log(`⚠️ cozempic init failed (non-fatal): ${msg}`);
    }
  }

  private _stopPollers(): void {
    for (const id of this._pollerIntervals) { clearInterval(id); }
    this._pollerIntervals = [];
    if (this._busForwarderUnsub) { this._busForwarderUnsub(); this._busForwarderUnsub = null; }
    // Tear down any persistent WebSocket connection (graceful: queued frames flush)
    if (this._webhookPoller) {
      this._webhookPoller.destroy();
      this._pollerClosed = this._webhookPoller.whenClosed();
    }
  }

  private async _runLoop(todoPath: string, settings: AutodevSettings): Promise<void> {
    let allTasksDoneNotified = false;

    // Reset any [~] in-progress tasks left over from a previous run
    if (settings.autoResetPendingTasks) {
      await todoWriter.resetAllInProgress(todoPath);
      this._cb?.log('Auto-reset in-progress tasks to [ ]');
    }
    // Tasks an earlier provider OUTAGE failed come back once (≤24 h old).
    await this._requeueOutageFailures(todoPath, 'loop start');
    // The durable steer queue is bounded (age, attempts, newest 50) — clean what an
    // earlier version left behind before anything is redelivered (1.10.16).
    if (this._workspaceRoot) { this._pruneDurableSteers(this._workspaceRoot, 'loop start'); }
    this._npReset();

    while (this._state === 'running') {
      // Cancel invariant safety net: a cancel whose task already left the
      // post-dispatch path (or arrived between turns) is finalized here, BEFORE
      // the loop may pick the next task.
      if (this._cancel) {
        await this._finalizeCancelled(todoPath);
        continue;
      }
      // A late provider cancel (round 3 #4) settles before the next task is picked.
      if (this._lateCancel) { await this._lateCancel; continue; }
      // Harness pause (P2): park at the turn boundary until resume().
      if (this._userPause !== null) {
        this._cb?.log(`⏸ Loop paused (${this._userPause}) — waiting for resume`);
        await this._pauseLoop();
        if (this._state !== 'running') { break; }
        continue;
      }
      // Loop-level no-progress guard (1.10.16): N turns in a row moved nothing —
      // park here (turn boundary) until /resume, /retry, new input or /new.
      if (this._npPauseWanted) {
        this._npPauseWanted = false;
        await this._pauseForNoProgress();
        if (this._state !== 'running') { break; }
        continue;
      }

      // --- Restore main provider after fallback period ends ---
      if (this._mainProviderBeforeFallback && this._mainProviderResumeAt &&
          Date.now() >= this._mainProviderResumeAt.getTime()) {
        const main = this._mainProviderBeforeFallback;
        this._mainProviderBeforeFallback = null;
        this._mainProviderResumeAt = undefined;
        this._resumeAt = undefined;
        this._cb?.log(`↩ Rate limit period ended — switching back to ${main}`);
        this._notifyDiscord(`↩ Rate limit period ended — switching back to **${main}**`);
        this._cb?.setActiveProvider?.(main);
      }

      // Turn boundary: flush any steers buffered mid-run into TODO now, while no
      // provider run is active. Appending here (not during the run) is what makes
      // it survive — a provider like grok rewrites TODO.md itself as it works, and
      // a task appended during its turn gets clobbered by that rewrite.
      await this._drainPendingSteers(todoPath);

      // Durable-across-restart steers (persistent ACP): (re)deliver any steer left
      // on disk by a prior run — the restart-survival drain. Fire-and-forget; each
      // completes + de-queues on its own turn boundary.
      if (this._workspaceRoot) {
        const prov = this._cb?.getActiveProvider() ?? '';
        this._drainDurableAcpSteers(this._workspaceRoot, prov);
      }

      let tasks = parseTodo(todoPath);
      // A6 re-queue rule (todo.ts requeueUncheckedTerminalLines): a cancelled /
      // failed line the user un-checked (it still carries its label) is re-queued
      // as a clean `[ ]` line — a cancelled one under a FRESH id.
      // Only with EVIDENCE the line really was terminal (round 2): a plain task
      // whose text ends in "(cancelled)" is never rewritten, and an id the
      // enqueuer is still delivering is never touched (its verifier would
      // re-append the old id forever).
      if (tasks.some(t => t.status !== 'done' && /\((?:cancelled|failed:[^)]*)\)\s*$/u.test(t.text))) {
        const requeued = await todoWriter.requeueUnchecked(todoPath, {
          accept: (c) => this._acceptRequeue(c),
        }).catch(() => []);
        for (const r of requeued) {
          this._cb?.log(`↻ Re-queued un-checked ${r.kind} task${r.id !== r.oldId && r.id ? ` as ${r.id}` : ''}: ${discordLabel(r.text)}`);
          if (r.oldId) {
            if (r.kind === 'cancelled') { this._tombstones.remove(r.oldId); }
            this._forgetTask(r.oldId);
          }
        }
        if (requeued.length) { tasks = parseTodo(todoPath); }
      }
      // Tombstoned (cancelled) lines a provider restored from its own copy of
      // TODO.md (grok rewrites it) are re-cancelled and never dispatched.
      const restored = tasks.filter(t => t.id && t.status !== 'done' && this._tombstones.has(t.id));
      if (restored.length) {
        for (const t of restored) {
          this._cb?.log(`⏹ Re-applying cancellation to restored line: ${discordLabel(t.text)}`);
          await todoWriter.markCancelled(todoPath, t).catch(() => false);
        }
        tasks = parseTodo(todoPath);
      }
      // The full parsed file — the id mapping (_ensureTaskId) needs it unfiltered.
      const allTasks = tasks;
      // A3: a tombstoned line is never a candidate — filtered BEFORE any pick /
      // attempt bookkeeping, so a line the re-cancel above could not rewrite (or a
      // second copy) can never spin the loop or be force-completed.
      if (this._tombstones.size) {
        tasks = tasks.filter(t => !(t.id && t.status !== 'done' && this._tombstones.has(t.id)));
      }
      let task = pickNextTask(tasks); // first [ ] task

      // Helper: is the CLI process still running? (exit file absent or empty)
      // On the very first dispatch (_iterations === 0) no process has been launched yet,
      // so always return false regardless of file state.
      const provider = this._cb?.getActiveProvider();
      const cliIsRunning = (() => {
        if (this._iterations === 0) { return false; } // nothing launched yet
        if (!this._workspaceRoot || !provider || !PROVIDERS[provider]?.isCli) { return false; }
        // claude-tui: the exit file is per-message and gets a sentinel when the
        // turn takes >30 s to finish.  Instead, use the in-flight turn flag which
        // stays true for the entire duration of the async, including after
        // _waitForTaskCompletion resolves but before the turn emits 'result'.
        // claude-tui OR a persistent claude-cli — both track the turn via the
        // shared in-memory busy flag on the StructuredClient (honest signal even
        // for turns >30s, unlike the exit-file sentinel).
        if (usesClaudeTuiClient(provider)) {
          return isClaudeTuiBusy(this._workspaceRoot);
        }
        if (usesCopilotSdkSession(provider)) {
          return isCopilotSdkBusy(this._workspaceRoot);
        }
        if (usesOpencodeSdkServer(provider)) {
          return isOpencodeSdkBusy(this._workspaceRoot);
        }
        // Persistent grok ACP session (`grok agent stdio`): grok-acp always, and
        // grok-cli/grok-tui when they run over ACP WITH a live session for this root
        // (see usesGrokAcpSession). Its turn is tracked by the per-root ACP session's
        // in-memory busy flag (set for the whole runTurn, cleared when it resolves) —
        // the honest signal, exactly like the sdk siblings above. The exit-file
        // heuristic below would read STALE-TRUE between turns (the per-message exit
        // file is only written when runTurn resolves), so these must use the busy
        // flag here too. (When ACP fell back to the one-shot headless child there is
        // no live session, so this predicate is false and grok-cli/grok-tui drop to
        // the exit-file path / isGrokTuiBusy below — unchanged.)
        if (usesGrokAcpSession(provider, this._workspaceRoot)) {
          return isGrokAcpBusy(this._workspaceRoot);
        }
        // grok-tui: like claude-tui, it runs a PERSISTENT session (tmux PTY, or a
        // headless `grok --resume` spawn when tmux is unavailable) whose turn is
        // tracked by an in-memory busy flag cleared at the turn's finish() on EVERY
        // exit — clean, code!=0, AND the loop's sentinel-unblock (forceIdleGrokTui).
        // Previously grok-tui fell through to the exit-file heuristic below, whose
        // `catch { return true }` (file absent) or an empty/rotated per-message exit
        // file could read STALE-TRUE after a grok exit — so the next task logged
        // "▶ Task […]" but hit `if (cliIsRunning) skip send` (line ~1701) and grok
        // was NEVER relaunched: the agent sat dead. The busy flag is the honest
        // signal (false after any exit → the next dispatch sends → grok relaunches
        // with --resume, context intact), so use it here exactly like claude-tui.
        if (provider === 'grok-tui') {
          return isGrokTuiBusy(this._workspaceRoot);
        }
        // opencode-cli may run on a remote machine (not launched by this extension).
        // The JSONL hooks file is the authoritative source of truth: if the last
        // event is a terminal Stop/StopFailure/SessionEnd (or the file is stale),
        // treat the process as NOT running — regardless of the exit file.
        // This prevents the exit-file `catch { return true }` fallback from
        // incorrectly reporting "still running" when the file simply doesn't exist
        // (remote session never wrote one), causing [~] tasks to be stuck forever.
        if (provider === 'opencode-cli') {
          // If the exit file from the last dispatch is non-empty, the process has
          // definitely exited — don't block waiting for the hooks-file staleness
          // window. The hooks Stop event may lag behind the bash echo due to async
          // I/O ordering inside the opencode process, causing a race where
          // isOpenCodeCliActive() returns true even after the process has exited.
          // Checking the exit file first avoids a ~90 s stall between tasks.
          try {
            const xfContent = fs.readFileSync(exitFilePath(this._workspaceRoot, provider), 'utf8').trim();
            if (xfContent !== '') { return false; } // process wrote exit code → done
          } catch { /* no exit file yet — fall through to hooks check */ }
          const ocSid = getSessionId(this._workspaceRoot, 'opencode-cli');
          // 5-minute staleness window (was 90 s). The exit-file check above is the
          // authoritative "done" signal for locally-launched runs, so this only
          // bridges gaps DURING an active run — e.g. a long LLM generation phase
          // between tool.execute events. A 90 s window flipped the agent to IDLE
          // mid-run (and tripped the premature-completion watchdog) whenever a
          // single turn ran longer than that without emitting an intermediate hook.
          return isOpenCodeCliActive(this._workspaceRoot, 300_000, ocSid);
        }
        try {
          const content = fs.readFileSync(exitFilePath(this._workspaceRoot, provider), 'utf8').trim();
          return content === ''; // empty = process still running (exit code not yet written)
        } catch { return true; } // file absent = still running
      })();

      // TODO.md bloat (1.10.9): at an idle turn boundary, move completed [x] lines
      // beyond the newest TODO_KEEP_DONE into DONE.md (a busy agent had 601 done
      // items / 594 KB in TODO.md). Only while no provider run is active — grok
      // rewrites TODO.md itself during its turn (see _drainPendingSteers).
      if (!cliIsRunning && this._workspaceRoot && this._autoArchiveDone(todoPath, this._workspaceRoot)) {
        tasks = parseTodo(todoPath);
      }

      // If no [ ] task but CLI is still running and there's a [~] task in flight,
      // treat that [~] task as the current one and wait — don't interrupt the process.
      let watchingInProgress = false;
      // True when this dispatch is a provider-hard-failure RETRY re-dispatch of a
      // [~] task (picked by the retry hook below), NOT a genuine fresh [ ] pick.
      // Used to keep the hard-fail counter alive across retries (a genuine fresh
      // [ ] dispatch resets it; a retry re-dispatch must not).
      let isRetryRedispatch = false;
      // Interrupt-steer RESUME: the interrupted task is re-dispatched next with
      // the steer prepended — no attempt counted, no remind/give_up escalation.
      let resumeSteer: { taskId: string; text: string; steerId: string; onDelivered?: () => void } | null = null;
      if (this._resumeDispatch) {
        const rd = this._resumeDispatch;
        this._resumeDispatch = null;
        const t = tasks.find(x => x.id === rd.taskId && x.status !== 'done');
        if (t && !cliIsRunning) { task = t; resumeSteer = rd; }
        else {
          // The task finished meanwhile, OR the interrupted turn could not be
          // confirmed stopped (the CLI still runs, so a re-dispatch would be
          // skipped): deliver the steer through the normal queue path instead, so
          // it is delivered — and acked — deterministically (A12).
          if (t) { this._cb?.log(`⚡ Interrupted turn still running — delivering the steer as a queued steer instead`); }
          void this._steerWithEvents(rd.text, rd.steerId, 'interrupt', rd.onDelivered, false);
        }
      }
      if (!task && cliIsRunning) {
        const inProgress = tasks.find(t => t.status === 'in-progress');
        if (inProgress) {
          task = inProgress;
          watchingInProgress = true;
          this._cb?.log(`⏳ CLI running, watching in-progress: ${discordLabel(task.text)}`);
        }
      }

      // Provider hard-failure RETRY re-dispatch. A retried task was left [~]
      // in-progress and NON-blocked (see the hard_fail branch); pickNextTask
      // only returns [ ] tasks and the stranded-[~] cleanup would auto-mark it
      // done — so surface it here, after its backoff elapsed, as real work to
      // RE-SEND (watchingInProgress stays false → the dispatch path calls
      // sendToAi). The backoff already ran inside the hard_fail branch, so this
      // fires on the next iteration with no further wait.
      if (!task && !cliIsRunning && this._pendingRetry.size > 0) {
        const retryTask = tasks.find(t =>
          t.status === 'in-progress' && this._pendingRetry.has(t.id ?? t.text));
        if (retryTask) {
          task = retryTask;
          isRetryRedispatch = true;
          this._pendingRetry.delete(retryTask.id ?? retryTask.text);
          this._cb?.log(this._deferredCount.has(retryTask.id ?? retryTask.text)
            ? `⟳ Continuing deferred [~] task: ${discordLabel(task.text)}`
            : `⟳ Re-dispatching provider-retry task: ${discordLabel(task.text)}`);
        }
      }

      if (!task) {
        // All-done is decided from ACTIONABLE work only ([ ] / [~] lines). A
        // `## Failed` line (`[x] … (failed: …)`) is terminal — nothing the loop
        // can do until the user re-queues it — so it never keeps the agent from
        // going idle (or `start --once` from exiting). It is NOT completed work
        // either: it is reported as the additive `needs_attention` count on the
        // all-done / idle frames (absent when 0, so those frames are unchanged)
        // and is never archived to DONE.md.
        const remaining = countRemaining(tasks);
        const needsAttention = tasks.filter(isFailedLine).length;
        const attention = needsAttention > 0 ? { needs_attention: needsAttention } : {};
        if (remaining === 0) {
          if (!allTasksDoneNotified) {
            allTasksDoneNotified = true;
            this._idleNotified = true;
            this._cb?.log(needsAttention
              ? `All actionable tasks completed ✓ — ${needsAttention} failed task(s) in ## Failed need attention — polling for new tasks…`
              : 'All tasks completed ✓ — polling for new tasks…');
            this._notifyWebhook('all_tasks_done', {
              workDir:   this._workspaceRoot,
              gitRepo:   this._gitRepo,
              gitBranch: this._gitBranch,
              ...attention,
            });
            // Explicit idle state — server flips badge to 'idle' on this signal.
            this._notifyWebhook('agent_idle', {
              workDir:   this._workspaceRoot,
              gitRepo:   this._gitRepo,
              gitBranch: this._gitBranch,
              ...attention,
            });
            this._notifyDiscord('✅ All tasks done — waiting for more…');
            // Notify once-mode callers (e.g. `autodev start --once`) so they can
            // stop instead of idle-polling forever.
            this._cb?.onAllTasksDone?.();
          }
        } else {
          // There are uncompleted tasks but none are pending (e.g. all [~] in-progress).
          // If the CLI isn't running, those [~] tasks are stranded — the AI
          // marked them in-progress but never came back to finish them. Reset
          // them to [ ] so the next iteration picks them up instead of idling
          // forever.
          //
          // Exception: if opencode-cli exited cleanly (Stop event present), the
          // [~] task was intentionally left in-progress while waiting for an
          // external response (e.g. waiting for an email from another agent).
          // In that case we must NOT reset — just wait; the email/webhook
          // pollers will add new [ ] tasks when the response arrives, which
          // will trigger a fresh opencode dispatch that also resolves the [~].
          if (!cliIsRunning) {
            const cleanExit = provider === 'opencode-cli' &&
              openCodeExitedCleanly(this._workspaceRoot ?? '', getSessionId(this._workspaceRoot ?? '', 'opencode-cli'));
            if (cleanExit) {
              this._cb?.log(`⏳ opencode-cli exited cleanly with [~] task — waiting for external response…`);
            } else {
              // TRUTHFUL stranded-[~] reconciliation. The CLI exited leaving a
              // task [~] in-progress without completing it (crash, StopFailure,
              // resume stale-read, any provider hard-exit). We must NEVER mark it
              // [x] done — that reports a half-done task as SUCCESS (false-green,
              // the exact data-integrity bug the user hit). Instead: bounded
              // reset+retry, then BLOCKED / needs-attention.
              //
              // Exclusions preserved: tasks already flagged blocked (_blockedTasks
              // — left [~] on purpose) and tasks queued for a provider-retry
              // re-dispatch (_pendingRetry, re-sent by the retry hook above).
              //
              // FLOOD SAFETY: reconcileStrandedTask advances the in-memory strand
              // counter (and promotes to _blockedTasks past MAX) BEFORE and
              // INDEPENDENTLY of the TODO.md write below. So even if every
              // resetToTodo write silently fails on a locked/unwritable TODO.md
              // (the Windows file-lock case that produced the ~40×/second flood),
              // the counter still climbs and the task still lands blocked after
              // MAX — and once blocked it is excluded from this sweep, so a given
              // task is reconciled at most MAX+1 times TOTAL, never per-second.
              // We also do NOT tight-`continue`: we fall through to the
              // _sleepOrWake(loopInterval) below, so nothing can spin faster than
              // the loop interval regardless of write success. ≤1 pass/iteration.
              const maxStrand = settings.maxStrandRetries ?? MAX_STRAND_RETRIES;
              const stranded = tasks.filter(t =>
                t.status === 'in-progress'
                && !this._blockedTasks.has(t.id ?? t.text)
                && !this._pendingRetry.has(t.id ?? t.text));
              for (const t of stranded) {
                const key = t.id ?? t.text;
                // In-memory bookkeeping FIRST (write-independent, flood-proof).
                const { action, count } = reconcileStrandedTask(key, this._strandCount, this._blockedTasks, maxStrand);
                if (action === 'reset') {
                  this._cb?.log(`↺ Reset stranded [~] task to pending — retry ${count}/${maxStrand}: ${discordLabel(t.text)}`);
                  // Best-effort reset; a failure here cannot flood (counter already
                  // advanced above, and we fall through to the loopInterval wait).
                  await todoWriter.resetToTodo(todoPath, t).catch(() => {});
                  // Local-only frame (never sent to the office): the harness registry
                  // moves the task running → interrupted → queued{stranded}.
                  this._notifyLocal('task_stranded', {
                    task: { text: t.text, id: t.id }, reason: 'stranded', count, max: maxStrand,
                  });
                } else {
                  // count > MAX → BLOCKED / needs-attention. NEVER done, NEVER
                  // reset again. Surface it the SAME way a provider hard-failure
                  // does (task_fail → FAILED + StopFailure hook), then keep polling
                  // for OTHER work (it's now excluded from the stranded sweep).
                  this._failedCount++;
                  this._cb?.log(`⚠ Task stranded after ${maxStrand} attempts — marking blocked (needs attention), NOT done: ${discordLabel(t.text)}`);
                  const errText = `task stranded (CLI exited without completing it) after ${maxStrand} reset attempts — needs attention`;
                  this._notifyWebhook('task_fail', {
                    iteration: this._iterations,
                    task:      { text: t.text, id: t.id },
                    duration:  0,
                    error:     errText,
                    reason:    'stranded',
                    workDir:   this._workspaceRoot,
                    gitRepo:   this._gitRepo,
                    gitBranch: this._gitBranch,
                  });
                  this._notifyDiscord(`⚠ **Task stranded — blocked (not done):**\n${discordLabel(t.text)}`);
                  // G17: failed is terminal — move the line to `## Failed` as [x] so
                  // neither this sweep, pickNextTask nor autoResetPendingTasks
                  // re-claims it (the user re-queues it by un-checking the line).
                  // Kill switch (A7): pre-1.5 — the line stays [~], blocked in memory.
                  if (this._harnessOn) { await todoWriter.moveToFailed(todoPath, t, 'stranded').catch(() => false); }
                  if (this._workspaceRoot) {
                    appendHookEventLine(this._workspaceRoot, {
                      hook_event_name: 'StopFailure', event_type: 'stop_failure',
                      provider: provider ?? '', cwd: this._workspaceRoot, error: 'stranded',
                      title: 'Task stranded', message: errText, tool_name: '',
                      timestamp: new Date().toISOString(),
                    });
                  }
                }
              }
              // NOTE: NO tight-`continue` — fall through to the loopInterval sleep
              // below (do NOT re-pick instantly). This is the flood guard.
            }
          }
          this._cb?.log(`No pending tasks — waiting ${settings.loopInterval}s…`);
        }
        // Clear any stale current-task label and refresh the sidebar so the
        // counter reflects the just-finalised TODO.md (otherwise it can sit on
        // the pre-final-cycle "N left" until something else triggers a push).
        this._clearCurrentTask();
        this._setState('running');
        // Keep polling forever — never stop automatically.
        // _sleepOrWake() resolves early if a poller appends a task mid-sleep.
        await this._sleepOrWake(settings.loopInterval * 1000);
        continue;
      }

      // A task is available — reset the all-done flag
      allTasksDoneNotified = false;

      // G15: a dispatched task always has an id — adopt id-less lines with a
      // stable hash id written back to TODO.md. Not while a turn is still running
      // (watching an in-progress task, or a persistent provider's previous turn):
      // that would race the agent's own TODO writes (A16). Not with the harness
      // kill switch on (A7: pre-1.5 behaviour, no write-back).
      if (!task.id && !watchingInProgress && !cliIsRunning && this._harnessOn) {
        const withId = await this._ensureTaskId(todoPath, task, allTasks);
        if (!withId) { this._clearCurrentTask(); continue; } // the line closed meanwhile
        task = withId;
      }
      // Cancelled (queued cancel) while it was being picked — the cancel already
      // rewrote the line and reported it; never dispatch it. Checked BEFORE the
      // attempt bookkeeping (A3): no iteration / attempt is counted for it, and the
      // next iteration's tombstone filter keeps it out (no spin).
      if (task.id && this._tombstones.has(task.id) && !this._cancel) {
        this._clearCurrentTask();
        continue;
      }

      // ── PR mode: a task carrying an office git spec runs on its own branch ──
      // Prepared once, before its FIRST turn (state persisted in
      // .autodev/pr/state-<id>.json, so a retry / restart reuses it). A prepare
      // failure fails the task (task_fail + prError) — it never runs outside PR mode.
      let prState: PrState | null = null;
      if (task.id && this._workspaceRoot && !watchingInProgress) {
        const prep = await this._preparePrTask(todoPath, task);
        if (prep === 'failed') { this._clearCurrentTask(); continue; }
        prState = prep;
        // Cancelled (queued) while the branch was being prepared — never dispatch it.
        if (prState && this._tombstones.has(task.id) && !this._cancel) { this._clearCurrentTask(); continue; }
      }

      if (!watchingInProgress) {
        if (this._iterations === 0) { await this._waitForInitialSkills(); }
        this._iterations++;
        // Track how many times we've dispatched this specific task.
        // If the agent hasn't marked it done after 3 attempts, force-mark it
        // ourselves and move on so the queue doesn't get stuck.
        const taskKey = task.id ?? task.text;
        // A fresh [ ] dispatch means this task is being retried — the provider
        // has presumably recovered, so clear any prior hard-failure flag and let
        // it complete (or fail) honestly on its own merits this time. A retry
        // re-dispatch of a [~] task (isRetryRedispatch) must KEEP its hard-fail
        // counter so the backoff/give-up budget keeps advancing.
        this._blockedTasks.delete(taskKey);
        if (!isRetryRedispatch && !resumeSteer) { this._hardFailAttempts.delete(taskKey); this._failSigs.delete(taskKey); }
        // An interrupt-steer resume is NOT a new attempt (§3.5), and neither is
        // continuing a task the agent deferred ([~], work remains — bounded by
        // MAX_DEFERRED_TURNS and the no-progress escalation instead).
        const deferredContinue = isRetryRedispatch && this._deferredCount.has(taskKey);
        const attempts = (this._taskAttempts.get(taskKey) ?? 0) + (resumeSteer || deferredContinue ? 0 : 1);
        this._taskAttempts.set(taskKey, Math.max(1, attempts));
        // With the verify gate active, the attempt ceiling becomes the fix-round
        // budget (initial dispatch + max_fix_rounds + mechanical headroom). Without
        // a CONTROL.md this is EXACTLY settings.maxTaskAttempts ?? 3 as before.
        const maxAttempts = isGateActive(this._controlSpec)
          ? 1 + this._controlSpec.max_fix_rounds + this._controlSpec.max_mechanical_fixes
          : (settings.maxTaskAttempts ?? 3);
        if (attempts > maxAttempts) {
          this._taskAttempts.delete(taskKey);
          // Verify gate exhaustion: revert the task's work to its pre-task commit
          // and journal a discard BEFORE moving on, so no red change is kept.
          if (isGateActive(this._controlSpec) && this._workspaceRoot) {
            const pre = this._preTaskCommit.get(taskKey);
            if (pre) {
              this._gitResetHard(this._workspaceRoot, pre);
              this._cb?.log(`↩️ verify gate: fix rounds exhausted — reverted to ${pre.slice(0, 7)} and discarded: ${task.text}`);
            }
            appendJournalRow(this._workspaceRoot, {
              task: discordLabel(task.text), status: 'discard',
              outcome: 'verify never green', notes: `exhausted ${maxAttempts} attempt(s)`,
            });
            this._preTaskCommit.delete(taskKey);
            this._verifyMech.delete(taskKey);
            this._pendingFixHint = null;
          }
          this._cb?.log(`⚠️ Task not marked done after ${maxAttempts} attempt(s) — force-marking complete: ${task.text}`);
          this._notifyDiscord(`⚠️ Task force-marked done after ${maxAttempts} failed attempt(s):\n${task.text}`);
          await todoWriter.markDone(todoPath, task).catch(() => {});
          this._completedCount++;
          // G3: the forced [x] is now visible — task_done labelled unverified.
          this._forcedDone.delete(taskKey);
          // PR mode: publish whatever was done BEFORE task_done (a PR failure never fails the task).
          const forcedPr = await this._publishPrTask(task, '');
          this._notifyWebhook('task_done', {
            iteration: this._iterations,
            task:      { text: task.text, id: task.id },
            duration:  0,
            verified:  false,
            reason:    'forced_done',
            workDir:   this._workspaceRoot,
            gitRepo:   this._gitRepo,
            gitBranch: this._gitBranch,
            ...forcedPr,
          });
          this._applyBranchAfterTaskDone();
          continue;
        }
        if (attempts > 1) {
          this._cb?.log(`🔍 Retrying task (attempt ${attempts}/${maxAttempts}): ${task.text}`);
        }
      }
      // Detect first pickup of a watchingInProgress task (OpenCode was already
      // running when this iteration started). We need to send task_start so
      // Pixel Office flips from idle → active — but only once per task, not on
      // every polling iteration while the process is still running.
      const isNewWatchedTask = watchingInProgress && this._currentTask !== task.text;
      this._currentTask = task.text;
      this._currentTaskId = task.id;
      this._setState('running', task.text);

      // Resumed-turn signal for the message builder. Mirror the dispatcher's
      // `wantResume`: grok-cli/grok-tui always resume their workspace session;
      // every other provider resumes only when resumeSession is on. Past the first
      // turn (this._iterations > 1) a prior turn already established the session, so
      // identity+protocol are in the live context — buildMessage then injects a
      // per-turn override telling the agent NOT to redundantly re-read them. On a
      // stateless provider/setting this stays false, so nothing changes there.
      const isResumingProvider = settings.provider === 'grok-tui' || settings.provider === 'grok-cli';
      const wantResume = isResumingProvider ? true : settings.resumeSession;
      const resumedTurn = wantResume && this._iterations > 1;

      // Decide whether to inline the full profile/pillars in this dispatch.
      // The profile is heavy; on a PERSISTENT/RESUMED session (wantResume) it stays
      // in context from its last injection, so re-sending it every turn is pure
      // waste — throttle it to every `profileEveryNTasks` turns (default 200). On a
      // STATELESS turn (fresh context each turn, no resume) the agent genuinely
      // needs the protocol every turn, so there it is sent every turn.
      //
      // The counter is PERSISTED to .autodev/.profile-turns so the cadence survives
      // the agent's real execution model: a loop restart that resumes the same
      // persistent session will NOT re-dump the profile (the user's "it sends the
      // whole profile every message" report), and a per-turn-SPAWN provider still
      // honors every-N instead of re-sending on every spawn. The very FIRST turn of
      // a fresh workspace (counter absent → NEVER sentinel) still includes it.
      const profileInterval = settings.profileEveryNTasks ?? DEFAULT_PROFILE_EVERY_N;
      const prevProfileTurns = this._workspaceRoot ? loadProfileTurns(this._workspaceRoot) : -1;
      const profileDecision = decideProfileInclusion({
        turnsSinceProfile: prevProfileTurns,
        profileInterval,
        contextPersists: !!wantResume,
        // A session the loop just reset/cleared has no carried context — force a
        // re-inject for it. `_forceProfileNextTurn` is set by the session-reset path.
        forceInclude: this._forceProfileNextTurn,
      });
      const includeProfile = profileDecision.includeProfile;
      this._forceProfileNextTurn = false;
      // Consume the context-refreshed flag (set by a session reset or a /compact)
      // for THIS turn: on a refreshed turn the cadence reminder points the agent at
      // its anchors (read SOUL/PROGRAM) instead of the "continue, already loaded"
      // TODO nudge. Reset after reading so it only applies to the immediate turn.
      const contextRefreshed = this._contextRefreshedNextTurn;
      this._contextRefreshedNextTurn = false;
      if (this._workspaceRoot) { saveProfileTurns(this._workspaceRoot, profileDecision.turnsSinceProfile); }
      // Keep the legacy in-memory counter roughly in step (diagnostics only).
      this._profileSentCounter = profileDecision.turnsSinceProfile;

      // Build prompt (needed even when not sending, for messageFile path)
      let { prompt, messageFile } = buildPrompt(task, this._workspaceRoot!, path.dirname(todoPath), includeProfile, resumedTurn, contextRefreshed);
      const remaining = countRemaining(parseTodo(todoPath));

      // ── verify_and_keep: pre-task snapshot + fold in any fix hint ──────────
      // Both are no-ops unless a CONTROL.md ships a verify command.
      if (isGateActive(this._controlSpec) && this._workspaceRoot && !watchingInProgress) {
        const gateKey = task.id ?? task.text;
        // Snapshot the commit to revert to — only on the FIRST dispatch of a task.
        if (!this._preTaskCommit.has(gateKey)) {
          const head = this._gitHead(this._workspaceRoot);
          if (head) { this._preTaskCommit.set(gateKey, head); }
        }
        // A prior red verify left a fix hint for this task — fold it into the prompt
        // so the retried dispatch sees the failure and what to fix.
        if (this._pendingFixHint && this._pendingFixHint.key === gateKey) {
          const combined = `${prompt}\n\n---\n${this._pendingFixHint.text}`;
          try { messageFile = writeMessageFile(this._workspaceRoot, combined); } catch { /* keep original */ }
          prompt = combined;
          this._pendingFixHint = null;
        }
      }

      // Interrupt-steer resume: prepend the steer so the re-dispatched turn
      // starts from it (the interrupted turn was stopped by the cancel invariant).
      if (resumeSteer && this._workspaceRoot) {
        const combined = `⚡ STEER (interrupt) — the operator interrupted your previous turn on this task:\n${resumeSteer.text}\n\nApply it, then continue the task below.\n\n---\n${prompt}`;
        try { messageFile = writeMessageFile(this._workspaceRoot, combined); } catch { /* keep original */ }
        prompt = combined;
      }
      // Harness steers held for THIS task while it was queued: prepend them to
      // its dispatch (acked once the prompt is sent).
      const heldTaken: HeldSteer[] = (task.id && !cliIsRunning && !watchingInProgress) ? [...(this._heldSteers.get(task.id) ?? [])] : [];
      if (heldTaken.length && this._workspaceRoot) {
        const notes = heldTaken.map((h) => `- ${h.text}`).join('\n');
        const combined = `⚡ STEER — the operator left ${heldTaken.length > 1 ? 'these notes' : 'this note'} for this task before it started:\n${notes}\n\nApply ${heldTaken.length > 1 ? 'them' : 'it'} while doing the task below.\n\n---\n${prompt}`;
        try { messageFile = writeMessageFile(this._workspaceRoot, combined); } catch { /* keep original */ }
        prompt = combined;
      }
      // PR mode: every turn of a git-spec task carries the branch rules.
      if (prState && this._workspaceRoot) {
        const combined = `${prompt}\n\n---\n${prModePromptBlock(prState)}`;
        try { messageFile = writeMessageFile(this._workspaceRoot, combined); } catch { /* keep original */ }
        prompt = combined;
      }

      // A probe of a task waiting out a provider outage is not a new start: no
      // task_start (it would flip the office to WORKING on every probe).
      const outageProbe = isRetryRedispatch && this._outage?.taskKey === (task.id ?? task.text);
      if (this._outage && this._outage.taskKey !== (task.id ?? task.text)) { this._outage = null; }
      if (!watchingInProgress && outageProbe) {
        this._cb?.log(`⟳ Probing ${this._outage!.label} (outage wait): ${discordLabel(task.text)}`);
        this._idleNotified = false;
      } else if (!watchingInProgress) {
        this._cb?.log(`▶ Task [${this._iterations}]: ${task.text}`);
        this._idleNotified = false;
        this._notifyWebhook('task_start', {
          iteration: this._iterations,
          task:      { text: task.text, id: task.id },
          remaining,
          workDir:   this._workspaceRoot,
          gitRepo:   this._gitRepo,
          gitBranch: this._gitBranch,
        });
        this._notifyDiscord(`▶️ **Task started** (${remaining} remaining):\n${discordLabel(task.text)}`);
      } else if (isNewWatchedTask) {
        // CLI was already running when this task was first detected — send task_start
        // so Pixel Office flips from idle → active (it never saw the original start).
        this._cb?.log(`⏳ Watching in-progress task: ${task.text}`);
        this._idleNotified = false;
        this._notifyWebhook('task_start', {
          iteration: this._iterations,
          task:      { text: task.text, id: task.id },
          remaining,
          workDir:   this._workspaceRoot,
          gitRepo:   this._gitRepo,
          gitBranch: this._gitBranch,
        });
      }

      const taskStartTime = Date.now();
      // Snapshot the JSONL cursor before sending — we only read bytes written after this
      const claudeCursor = getClaudeSessionCursor(this._workspaceRoot!);

      // No-progress detection (grok/opencode "ACK-without-doing"): snapshot a
      // cheap progress signature BEFORE the turn so that after it we can tell
      // whether the turn produced ANY deliverable (a checkbox transition or a
      // workspace file change). Only for grok/opencode — the providers that
      // exhibit auto-mode ACK-without-doing; other providers keep prior behavior.
      const progressProvider = this._cb?.getActiveProvider();
      const trackNoProgress = !!progressProvider
        && (progressProvider.startsWith('grok') || progressProvider.startsWith('opencode'));
      const progressSigBefore = trackNoProgress ? this._computeProgressSignature(todoPath) : '';
      // Loop-level guard: the first turn after start / resume / progress takes the baseline.
      this._npBeforeTurn(todoPath);

      // …and before its turn is sent (a late cancel started after the pick).
      if (this._lateCancel) { await this._lateCancel; }
      // @cancel-invariant:begin — every `await` below must be followed by an
      // isCancelled()/gone() check (test/cancelInvariant.smoke.mjs lints this).
      try {
        if (cliIsRunning || watchingInProgress) {
          this._cb?.log(`⏳ CLI still running — skipping send, waiting for task completion…`);
        } else {
          this._beginTurn(task.id);
          // Send to AI — resolves as soon as the prompt is pasted, not when Claude finishes
          await this._cb!.sendToAi(prompt, task.text, includeProfile, messageFile);
          if (this.isCancelled(task.id)) { this._recancelAfterSend(task.id); }
          if (resumeSteer && !this.isCancelled(task.id)) {
            const rs = resumeSteer;
            resumeSteer = null; // delivered (A12: never re-queued by the error path)
            try { rs.onDelivered?.(); } catch { /* ignore */ }
            this._emitSteerDelivered(rs.steerId, 'interrupt', 'live');
          }
          if (heldTaken.length && task.id && !this.isCancelled(task.id)) {
            const rest = (this._heldSteers.get(task.id) ?? []).filter((h) => !heldTaken.includes(h));
            if (rest.length) { this._heldSteers.set(task.id, rest); } else { this._heldSteers.delete(task.id); }
            for (const h of heldTaken) {
              try { h.onDelivered?.(); } catch { /* ignore */ }
              this._emitSteerDelivered(h.id, h.mode, 'buffered', task.id);
            }
          }
        }
        if (this.isCancelled(task.id)) { await this._finalizeCancelled(todoPath); this._clearCurrentTask(); continue; } // cancel-ok: finalizer

        // Snapshot the blocked flag BEFORE the wait — a fresh [ ] dispatch cleared
        // it at :1529, so this is false on the normal path; the hard_fail branch
        // sets it DURING the wait. Compared after the wait to detect a provider
        // hard-failure that resolved (rather than threw).
        const blockedBeforeWait = this._blockedTasks.has(task.id ?? task.text);

        // Wait for the AI to mark the task [x] done in TODO.md
        await this._waitForTaskCompletion(todoPath, task, claudeCursor);

        // Cancel invariant — the FIRST post-wait guard, ahead of the hard-fail and
        // _pendingRetry guards: a cancelled task goes to the ONE finalizer.
        if (this.isCancelled(task.id)) { await this._finalizeCancelled(todoPath); this._clearCurrentTask(); continue; } // cancel-ok: finalizer

        // Provider HARD-FAILURE guard (status-truth). `_waitForTaskCompletion`
        // resolves (not rejects) on a hard_fail so its cleanup runs, but the task
        // did NOT complete: it was flagged [~] blocked and already reported
        // task_fail (TASK_STATE_FAILED). Do NOT fall through into the completion
        // path below — that would count it completed and emit task_done
        // (COMPLETED) + task_progress (WORKING), clobbering the honest FAILED and
        // leaving the office badge stuck 'working' after a failure. Skip to the
        // next iteration; the FAILED frame stands until the task is retried.
        if (taskHardFailedDuringWait(blockedBeforeWait, this._blockedTasks.has(task.id ?? task.text))) {
          this._cb?.log(`⛔ Hard-failed task stays blocked — skipping completion path (reported failed, not done): ${discordLabel(task.text)}`);
          this._clearCurrentTask();
          continue;
        }

        // Provider hard-failure RETRY guard (status-truth). The hard_fail branch
        // resolves (not rejects) after scheduling a retry: the task was left [~]
        // in-progress + NON-blocked and queued in _pendingRetry, and its backoff
        // already elapsed inside the branch. It did NOT complete — so skip the
        // completion path (which would emit a false task_done) and let the retry
        // re-dispatch hook re-send it on the next iteration.
        if (this._pendingRetry.has(task.id ?? task.text)) {
          this._cb?.log(`⟳ Provider-retry task queued — skipping completion path (will re-dispatch): ${discordLabel(task.text)}`);
          this._clearCurrentTask();
          continue;
        }

        // Wait for the CLI process to fully exit before reading its stdout.
        // The exit-code file is written only after the shell command completes,
        // so a non-empty file guarantees the stdout file is fully flushed.
        const activeProvider = this._cb?.getActiveProvider();
        if (this._workspaceRoot && usesClaudeTuiClient(activeProvider)) {
          // claude-tui: _waitForTaskCompletion resolves as soon as the task is
          // marked [x] in TODO.md, but the persistent async turn may still be
          // running (Claude executing further tool calls, marking other tasks [~],
          // etc.).  Wait for the busy flag to clear — written at the very end of
          // the fire-and-forget async after 'result' fires — so we don't
          // prematurely proceed while the client is still mid-turn.
          //
          // Use activity-based deadline: reset the 10-minute window whenever a
          // new streaming event arrives so we never cut off an active turn early.
          // Only time out after 10 consecutive minutes of no streaming activity.
          const INACTIVITY_MS = 10 * 60_000;
          let lastSeenActivity = getClaudeTuiLastActivity(this._workspaceRoot);
          let tuiDeadline = Date.now() + INACTIVITY_MS;
          while (isClaudeTuiBusy(this._workspaceRoot) && Date.now() < tuiDeadline) {
            if (this._state !== 'running') { break; }
            await this._sleepAbortable(500);
            if (this.isCancelled(task.id)) { break; }
            // Reset deadline if new activity arrived since last check.
            const nowActivity = getClaudeTuiLastActivity(this._workspaceRoot);
            if (nowActivity > lastSeenActivity) {
              lastSeenActivity = nowActivity;
              tuiDeadline = Date.now() + INACTIVITY_MS;
            }
          }
          if (isClaudeTuiBusy(this._workspaceRoot) && !this.isCancelled(task.id)) {
            this._cb?.log('⚠️ Claude TUI turn: no streaming activity for 10 minutes — force-clearing busy state and moving on');
            forceIdleClaudeTui(this._workspaceRoot);
          }
        } else if (this._workspaceRoot && usesCopilotSdkSession(activeProvider)) {
          const tuiDeadline = Date.now() + 10 * 60_000;
          while (isCopilotSdkBusy(this._workspaceRoot) && Date.now() < tuiDeadline) {
            if (this._state !== 'running') { break; }
            await this._sleepAbortable(500);
            if (this.isCancelled(task.id)) { break; }
          }
          if (isCopilotSdkBusy(this._workspaceRoot)) {
            this._cb?.log('⚠️ Copilot TUI turn did not complete within 10 minutes — moving on');
          }
        } else if (this._workspaceRoot && usesOpencodeSdkServer(activeProvider)) {
          // opencode-sdk: same pattern as claude-tui — wait for the in-flight
          // fire-and-forget async to fully complete (session.idle received).
          // Use activity-based deadline: reset the 30-minute window on each tool
          // activity change so long-running tasks are never prematurely cut off.
          const INACTIVITY_MS_SDK = 30 * 60_000;
          let sdkDeadline = Date.now() + INACTIVITY_MS_SDK;
          let lastActivity: string | undefined;
          while (isOpencodeSdkBusy(this._workspaceRoot) && Date.now() < sdkDeadline) {
            if (this._state !== 'running') { break; }
            // Escape hatch: if hooks-events.jsonl shows server was disposed but
            // the SDK async never got the event (e.g. stream closed before we
            // could read it), force-clear the busy flag so we don’t wait forever.
            const sdkSid = getOpencodeSdkLatestSessionId(this._workspaceRoot);
            if (openCodeExitedCleanly(this._workspaceRoot, sdkSid)) {
              this._cb?.log('⚠️ OpenCode SDK: server disposed detected via hooks — force-clearing busy state');
              forceIdleOpencodeSdk(this._workspaceRoot);
              break;
            }
            // Forward tool activity changes to the sidebar; reset inactivity deadline.
            const act = getOpencodeSdkActivity(this._workspaceRoot);
            if (act !== lastActivity) {
              lastActivity = act;
              this._cb?.onActivityChange?.(act);
              sdkDeadline = Date.now() + INACTIVITY_MS_SDK;
            }
            await this._sleepAbortable(500);
            if (this.isCancelled(task.id)) { break; }
          }
          if (lastActivity !== undefined) { this._cb?.onActivityChange?.(undefined); }
          if (isOpencodeSdkBusy(this._workspaceRoot) && !this.isCancelled(task.id)) {
            this._cb?.log('⚠️ OpenCode SDK turn: no activity for 30 minutes — force-clearing busy state and moving on');
            forceIdleOpencodeSdk(this._workspaceRoot);
          }
        } else if (this._workspaceRoot && usesGrokAcpSession(activeProvider, this._workspaceRoot)) {
          // Persistent grok ACP session (grok-acp always; grok-cli/grok-tui when they
          // run over ACP with a live session for this root). No per-turn child CLI is
          // spawned, so the exit-file/sentinel branch below is meaningless here — the
          // turn is complete when AcpSession.runTurn()
          // RESOLVES (its busy flag clears; sendGrokAcpPrompt also writes the
          // exit file 0/1 at that point, which onCliExit still reads to classify
          // clean/error). We therefore wait on the busy flag — the same signal the
          // sdk siblings use — instead of polling for an exit file and then warning
          // "CLI exit file never written" (spurious for ACP) and adding the 30s
          // exit-file latency. runTurn has its own activity-based watchdog (it
          // always resolves), so this is a backstop; reset the inactivity deadline
          // on streamed activity so a long-but-active turn is never cut short
          // (mirrors the claude-tui / opencode-sdk branches above).
          const INACTIVITY_MS_ACP = 30 * 60_000;
          let lastSeenActivity = getGrokTuiLastActivity(this._workspaceRoot);
          let acpDeadline = Date.now() + INACTIVITY_MS_ACP;
          while (isGrokAcpBusy(this._workspaceRoot) && Date.now() < acpDeadline) {
            if (this._state !== 'running') { break; }
            await this._sleepAbortable(500);
            if (this.isCancelled(task.id)) { break; }
            const nowActivity = getGrokTuiLastActivity(this._workspaceRoot);
            if (nowActivity > lastSeenActivity) {
              lastSeenActivity = nowActivity;
              acpDeadline = Date.now() + INACTIVITY_MS_ACP;
            }
          }
          if (isGrokAcpBusy(this._workspaceRoot)) {
            this._cb?.log('⚠️ Grok ACP turn: no activity for 30 minutes — moving on');
          }
          // NO sentinel write: runTurn wrote the real exit code when it resolved,
          // and a persistent session has no trailing `echo $? > exitFile` to miss.
        } else if (this._workspaceRoot && activeProvider && PROVIDERS[activeProvider]?.isCli) {
          const exitFile = exitFilePath(this._workspaceRoot, activeProvider);
          // Do NOT clear the file here. Each dispatch allocates a fresh
          // per-message exit file via newMessageOutput(), so the value we see
          // is the one the CLI just wrote. Clearing it would leave it empty
          // forever (no CLI is running to re-write it) and the NEXT iteration's
          // cliIsRunning probe would then incorrectly conclude "CLI still
          // running" — pinning the loop on a task that was never dispatched.
          const isReady = (): boolean => {
            try { return fs.readFileSync(exitFile, 'utf8').trim().length > 0; }
            catch { return false; }
          };
          if (!isReady()) {
            // Poll up to 30 s for the exit file to become non-empty
            const deadline = Date.now() + 30_000;
            while (Date.now() < deadline) {
              await this._sleepAbortable(500);
              if (this._state !== 'running' || this.isCancelled(task.id)) { break; }
              if (isReady()) { break; }
            }
            // If still empty after the wait, write a sentinel so the next
            // iteration's cliIsRunning probe doesn't read an empty file and
            // wrongly conclude "CLI still running". The shell may have failed
            // to run the trailing `echo $? > exitFile` (terminal killed,
            // bundle aborted, etc.) — but the task is done and we're moving on.
            if (!isReady() && !this.isCancelled(task.id)) {
              try { fs.writeFileSync(exitFile, 'unknown\n', 'utf8'); } catch { /* ignore */ }
              this._cb?.log('⚠️ CLI exit file never written — wrote sentinel to unblock next cycle');
              // grok-tui tracks turn-in-flight via an in-memory busy flag that is
              // cleared in the turn's finish(). If finish() never ran (the exit
              // file was never written), that flag stays STALE-TRUE and would make
              // a later idle steer be pane-injected instead of buffered. Force it
              // idle here so isGrokTuiBusy() stays honest.
              if (activeProvider === 'grok-tui') { forceIdleGrokTui(this._workspaceRoot); }
            }
          }
        } else {
          // Non-CLI providers: just wait for OS flush
          await this._sleepAbortable(2_000);
        }

        // Cancel invariant — after the provider busy-loops: the turn is over; a
        // cancel that arrived during them goes to the finalizer, never further.
        if (this.isCancelled(task.id)) { await this._finalizeCancelled(todoPath); this._clearCurrentTask(); continue; } // cancel-ok: finalizer
        this._endTurn();
        // Loop-level no-progress guard: did this turn move anything at all?
        this._npAfterTurn(todoPath, task);

        // ── No-progress escalation (grok/opencode ACK-without-doing) ──────────
        // The turn has fully settled (busy flag cleared, files flushed). If it
        // produced NO deliverable — no TODO checkbox transition AND no workspace
        // file changed — and the task is still open, count it as a no-progress
        // turn. After N CONSECUTIVE no-progress turns on the SAME task, STOP
        // re-nudging it (the "go on" churn): flag it blocked / needs-attention
        // (honest), report task_fail + a stop_failure hook, and move on to other
        // work. We NEVER falsely mark it done (preserves 1.4.183). Any real
        // progress resets the counter (handled inside reconcileNoProgress).
        // Skipped for the hard-fail / retry paths above (they `continue` first)
        // and for non-grok/opencode providers (trackNoProgress === false).
        if (trackNoProgress) {
          const npKey = task.id ?? task.text;
          const progressSigAfter = this._computeProgressSignature(todoPath);
          const changed = progressSigAfter !== progressSigBefore;
          let taskStillOpen = true;
          try {
            const afterTasks = parseTodo(todoPath);
            const cur = afterTasks.find(t => (task.id && t.id === task.id) || t.text === task.text);
            taskStillOpen = !cur || cur.status !== 'done';
          } catch { /* treat as open on read failure */ }
          const maxNP = maxNoProgressTurns();
          const { action, count } = reconcileNoProgress(
            npKey, changed, taskStillOpen, this._noProgressCount, this._blockedTasks, maxNP,
          );
          if (action === 'block' && !this._freshRetried.has(npKey) && this._freshRetryOn()) {
            // First stall of this task: the conversation may be stuck on stale context
            // (old ids, hashes, claims it keeps re-checking). Start a FRESH conversation
            // and let the task run again there once; only a second stall sets it aside.
            this._freshRetried.add(npKey);
            this._blockedTasks.delete(npKey);
            this._noProgressCount.delete(npKey);
            this._cb?.log(`🆕 Task made no progress in ${maxNP} turns — retrying it once in a fresh conversation: ${discordLabel(task.text)}`);
            await this.resetConversation('no progress');
            if (this.isCancelled(task.id)) { await this._finalizeCancelled(todoPath); this._clearCurrentTask(); continue; } // cancel-ok: finalizer
          } else if (action === 'block') {
            // Honest needs-attention path — mirrors the provider hard_fail block.
            // Task stays [~] (NEVER [x]) so pickNextTask skips it and the loop
            // works on other tasks instead of churning "go on" on this one.
            this._failedCount++;
            this._taskAttempts.delete(npKey);
            this._pendingRetry.delete(npKey);
            this._cb?.log(`⚠ Task made no progress after ${maxNP} turns — marking needs-attention (not silently re-running): ${discordLabel(task.text)}`);
            // G17: failed is terminal — the line moves to `## Failed` as [x]
            // (kill switch AUTODEV_HARNESS_ENGINE=0: pre-1.5 `[~]` blocked, A7).
            if (this._harnessOn) { await todoWriter.moveToFailed(todoPath, task, 'no_progress').catch(() => false); }
            else { await todoWriter.markInProgress(todoPath, task).catch(() => {}); }
            if (this.isCancelled(task.id)) { await this._finalizeCancelled(todoPath); this._clearCurrentTask(); continue; } // cancel-ok: finalizer
            const duration = Math.round((Date.now() - taskStartTime) / 1000);
            const errText = `no progress after ${maxNP} consecutive turns (no deliverable produced — needs attention)`;
            this._notifyWebhook('task_fail', {
              iteration: this._iterations,
              task:      { text: task.text, id: task.id },
              duration,
              error:     errText,
              reason:    'no_progress',
              workDir:   this._workspaceRoot,
              gitRepo:   this._gitRepo,
              gitBranch: this._gitBranch,
            });
            this._notifyDiscord(`⚠️ **No progress after ${maxNP} turns — task blocked (needs attention, not done):**\n${discordLabel(task.text)}`);
            if (this._workspaceRoot) {
              appendHookEventLine(this._workspaceRoot, {
                hook_event_name: 'StopFailure', event_type: 'stop_failure',
                provider: progressProvider ?? 'unknown', cwd: this._workspaceRoot, error: 'no_progress',
                title: 'No progress', message: errText, tool_name: '',
                timestamp: new Date().toISOString(),
              });
            }
            this._clearCurrentTask();
            continue;
          } else if (action === 'noprogress') {
            this._cb?.log(`… no-progress turn ${count}/${maxNP} on: ${discordLabel(task.text)}`);
          }
        }

        // Capture and persist CLI session ID so the next task can resume it
        if (this._workspaceRoot && activeProvider && PROVIDERS[activeProvider]?.isCli) {
          if (activeProvider === 'opencode-cli' && !opencodeCliIsPersistent(activeProvider)) {
            // Prefer the session ID from hooks events (fast, no subprocess);
            // fall back to `opencode session list` if hooks haven't fired yet.
            // Pass taskStartTime so we ignore stale/foreign hooks events from
            // before this dispatch (prevents cross-folder contamination).
            const hooksSid = getOpenCodeSessionIdFromHooks(this._workspaceRoot, taskStartTime);
            if (hooksSid) {
              saveSessionId(this._workspaceRoot, 'opencode-cli', hooksSid);
              this._cb?.log(`OpenCode session ID from hooks: ${hooksSid}`);
            } else {
              getLatestOpenCodeSessionId(this._workspaceRoot, msg => this._cb?.log(msg))
                .then(id => { if (id && this._workspaceRoot) { saveSessionId(this._workspaceRoot, 'opencode-cli', id); } })
                .catch(() => {});
            }
          } else if (usesClaudeTuiClient(activeProvider)) {
            // claude-tui OR a persistent claude-cli — the StructuredClient owns the
            // real ~/.claude session uuid; persist it under the ACTIVE provider key
            // so a (re)start resumes the same session (works for command fallback too).
            const sid = getClaudeTuiLatestSessionId(this._workspaceRoot);
            if (sid) { saveSessionId(this._workspaceRoot, activeProvider, sid); }
          } else if (activeProvider === 'copilot-sdk') {
            const sid = getLatestCopilotSdkSessionId(this._workspaceRoot);
            if (sid) { saveSessionId(this._workspaceRoot, 'copilot-sdk', sid); }
          } else if (usesOpencodeSdkServer(activeProvider)) {
            // opencode-sdk OR a persistent opencode-cli — persist the real SDK
            // session id under the ACTIVE provider key so the next turn RESUMES it
            // (never mints a fresh session — see memory opencode-session-explosion).
            const sid = getOpencodeSdkLatestSessionId(this._workspaceRoot);
            if (sid) { saveSessionId(this._workspaceRoot, activeProvider, sid); }
          } else {
            const jsonlFallback = activeProvider === 'claude-cli'
              ? findLatestClaudeSession(this._workspaceRoot)
              : undefined;
            captureAndSaveSessionId(this._workspaceRoot, activeProvider, jsonlFallback);
            // Apply the configured display name to the now-known claude session
            // (the --resume picker label lives in ~/.claude/history.jsonl).
            if (activeProvider === 'claude-cli' && jsonlFallback && this._settings?.sessionName) {
              setClaudeSessionName(jsonlFallback, this._settings.sessionName, this._workspaceRoot);
            }
          }
          this._cb?.log(`Session ID captured for ${activeProvider}`);
        }

        // DEFERRED guard (1.10.9): the turn ended with the task still [~] — the
        // agent says work remains. Before, this fell through to the completion
        // path and the office got task_done(verified) for an unfinished task, which
        // was never resumed. Now it stays open and is re-dispatched after the other
        // pending tasks (the _pendingRetry hook), up to MAX_DEFERRED_TURNS times;
        // the no-progress escalation above still bounds a stalled one.
        {
          const dKey = task.id ?? task.text;
          // With a CONTROL.md verify gate active the gate owns a [~] turn (verify →
          // reset/re-dispatch, attempt budget) exactly as before.
          if (this._deferredTurn.delete(dKey) && !isGateActive(this._controlSpec)) {
            let stillOpen = true;
            try {
              const cur = parseTodo(todoPath).find(t => (task.id && t.id === task.id) || t.text === task.text);
              stillOpen = !!cur && cur.status === 'in-progress';
            } catch { /* treat as open */ }
            const n = (this._deferredCount.get(dKey) ?? 0) + 1;
            if (stillOpen && n <= MAX_DEFERRED_TURNS) {
              this._deferredCount.set(dKey, n);
              this._pendingRetry.add(dKey);
              this._cb?.log(`↩️ Task left [~] (the agent says work remains) — not reporting it done; continuing it after other pending tasks (${n}/${MAX_DEFERRED_TURNS}): ${discordLabel(task.text)}`);
              this._clearCurrentTask();
              continue;
            }
            if (stillOpen) {
              // Past the cap: the old behaviour, but honest — forced [x], unverified.
              this._cb?.log(`↩️ Task deferred ${MAX_DEFERRED_TURNS} times — auto-marking [x] (reported unverified): ${discordLabel(task.text)}`);
              this._forcedDone.add(dKey);
              await todoWriter.markDone(todoPath, task).catch(() => {}); // cancel-ok: guarded by the cancel invariant below
            }
            this._deferredCount.delete(dKey);
          } else if (this._deferredCount.has(dKey)) {
            // Finished after being deferred: reset its count.
            this._deferredCount.delete(dKey);
          }
        }

        // Cancel invariant — before the verify gate (git reset / commit / markDone).
        if (this.isCancelled(task.id)) { await this._finalizeCancelled(todoPath); this._clearCurrentTask(); continue; } // cancel-ok: finalizer

        // ── verify_and_keep gate (autoresearch) ────────────────────────────
        // OPT-IN + NON-BREAKING: this entire block is skipped unless a
        // .autodev/CONTROL.md ships a `verify` command (isGateActive === false
        // otherwise). When skipped, control drops straight into the UNCHANGED
        // completion path below — byte-for-byte today's behavior.
        {
          const spec = this._controlSpec;
          if (isGateActive(spec) && this._workspaceRoot) {
            const root = this._workspaceRoot;
            const gateKey = task.id ?? task.text;
            const preCommit = this._preTaskCommit.get(gateKey);
            const elapsedSec = Math.round((Date.now() - taskStartTime) / 1000);

            const discardAndMoveOn = (reason: string, outcome: string): void => {
              if (preCommit) { this._gitResetHard(root, preCommit); }
              appendJournalRow(root, { task: discordLabel(task.text), status: 'discard', outcome, notes: reason });
              this._preTaskCommit.delete(gateKey);
              this._verifyMech.delete(gateKey);
              this._pendingFixHint = null;
              this._taskAttempts.delete(gateKey);
            };

            // (a) budget kill — only when budget_seconds is set.
            if (spec.budget_seconds != null && elapsedSec > spec.budget_seconds) {
              this._cb?.log(`⏱️ verify gate: task over budget (${elapsedSec}s > ${spec.budget_seconds}s) — discard+revert`);
              this._notifyDiscord(`⏱️ Task over budget (${elapsedSec}s) — reverted & discarded:\n${discordLabel(task.text)}`);
              discardAndMoveOn(`budget ${spec.budget_seconds}s exceeded`, 'over budget');
              await todoWriter.markDone(todoPath, task).catch(() => {}); // move on; code already reverted // cancel-ok: loop-top finalizer
              this._completedCount++;
              continue;
            }

            // (b) protected_files guard — only when protected_files is set.
            if (preCommit && spec.protected_files.length) {
              const changed = this._gitChangedFiles(root, preCommit);
              const hit = changed.find(f => matchesAnyGlob(f, spec.protected_files));
              if (hit) {
                this._cb?.log(`🛡️ verify gate: task touched protected file '${hit}' — discard+revert`);
                this._notifyDiscord(`🛡️ Reverted: task edited protected file \`${hit}\`:\n${discordLabel(task.text)}`);
                discardAndMoveOn(`touched protected file ${hit}`, 'protected file edited');
                await todoWriter.markDone(todoPath, task).catch(() => {}); // cancel-ok: loop-top finalizer
                this._completedCount++;
                continue;
              }
            }

            // (c) run verify. GREEN → advance branch + keep. RED → re-dispatch a fix.
            const timeoutMs = spec.budget_seconds != null ? spec.budget_seconds * 1000 : 15 * 60_000;
            this._cb?.log(`🧪 verify: ${spec.verify.join(' && ')}`);
            const vr = runVerify(spec.verify, root, timeoutMs);
            if (vr.ok) {
              const deltaC = preCommit ? this._gitDeltaComplexity(root, preCommit) : '-';
              this._gitCommitAll(root, `autodev: ${discordLabel(task.text)}`, task.id);
              appendJournalRow(root, { task: discordLabel(task.text), status: 'keep', outcome: 'verify green', deltaComplexity: deltaC });
              this._preTaskCommit.delete(gateKey);
              this._verifyMech.delete(gateKey);
              this._cb?.log('✅ verify GREEN — kept');
              // fall through to the unchanged completion path.
            } else {
              // RED — leave a fix hint and re-dispatch the SAME task. The top-of-loop
              // attempt ceiling (raised to the fix budget while the gate is active)
              // bounds retries and performs the final revert+discard on exhaustion.
              const mechUsed = this._verifyMech.get(gateKey) ?? 0;
              const mechanical = isMechanicalFailure(vr.output);
              let tier = 'fix';
              if (mechanical && mechUsed < spec.max_mechanical_fixes) {
                this._verifyMech.set(gateKey, mechUsed + 1);
                tier = 'mechanical-fix';
              }
              const errTail = vr.output.length > 2000 ? '…' + vr.output.slice(-2000) : vr.output;
              this._pendingFixHint = {
                key: gateKey,
                text: `⚠️ AUTOMATED VERIFY FAILED (exit ${vr.code}${vr.timedOut ? ', TIMED OUT' : ''}). Your change is NOT accepted until \`${spec.verify.join(' && ')}\` passes. Fix the failure shown below${tier === 'mechanical-fix' ? ' (this looks mechanical — a type/import/syntax error)' : ''}, then re-complete the SAME task.\n\n\`\`\`\n${errTail}\n\`\`\``,
              };
              await todoWriter.resetToTodo(todoPath, task).catch(() => {}); // cancel-ok: loop-top finalizer
              this._cb?.log(`❌ verify RED (exit ${vr.code}) — re-dispatching ${tier}: ${task.text}`);
              this._notifyDiscord(`❌ Verify failed — retrying (${tier}):\n${discordLabel(task.text)}`);
              continue;
            }
          }
        }

        // Cancel invariant — last check before the completion side effects. Past
        // this point the task is COMMITTED as done: a later cancel is a no-op.
        if (this.isCancelled(task.id)) { await this._finalizeCancelled(todoPath); this._clearCurrentTask(); continue; } // cancel-ok: finalizer
        this._currentTaskId = undefined;
        // G3: give_up force-marked it [x] — report it, but as unverified.
        const forcedDone = this._forcedDone.delete(task.id ?? task.text);
        const duration = Math.round((Date.now() - taskStartTime) / 1000);
        this._completedCount++;
        this._autoCompactCounter++;
        this._resetSessionCounter++;
        this._periodicMgr.increment(this._iterations, this._workspaceRoot);
        this._compactedTaskLines.delete(task.line); // allow compact again if task re-appears
        this._taskAttempts.delete(task.id ?? task.text); // task done — reset attempt counter
        this._hardFailAttempts.delete(task.id ?? task.text); // task done — reset provider-retry counter
        this._failSigs.delete(task.id ?? task.text);
        this._pendingRetry.delete(task.id ?? task.text);
        this._outageRecovered('task completed', todoPath);
        this._preTaskCommit.delete(task.id ?? task.text); // gate bookkeeping (no-op without CONTROL.md)
        this._verifyMech.delete(task.id ?? task.text);
        const afterTasks = parseTodo(todoPath);
        const afterRemaining = countRemaining(afterTasks);
        const totalKnown = this._iterations + afterRemaining;

        // Read the AI's output — prefer clean JSONL assistant text (no tool noise),
        // fall back to the tail of the raw stdout file.
        let taskOutput = '';
        if (this._workspaceRoot && (activeProvider === 'claude-cli' || activeProvider === 'claude-tui')) {
          // Primary: clean assistant-only text extracted from the JSONL session file.
          // Works for both claude-cli and claude-tui — both write the same JSONL format.
          // For claude-tui this replaces the noisy partial-chunk Discord stream with
          // one clean summary sent at task completion.
          taskOutput = readClaudeOutputSince(this._workspaceRoot, claudeCursor);
        } else if (this._workspaceRoot && activeProvider === 'copilot-sdk') {
          // copilot-sdk: read from the per-message stdoutFile (absolute path stored
          // at pointer file location in the .autodev directory).
          const outFile = stdoutFilePath(this._workspaceRoot, 'copilot-sdk');
          taskOutput = readCopilotSdkOutputSince(outFile, 0);
        }
        if (!taskOutput && this._workspaceRoot && activeProvider && PROVIDERS[activeProvider]?.isCli) {
          // Fallback: raw stdout file — take only the last 4 KB to avoid huge payloads.
          const outFile = stdoutFilePath(this._workspaceRoot, activeProvider);
          try {
            if (fs.existsSync(outFile)) {
              const raw = readOutputFile(outFile);
              // Strip ANSI escape codes and take the tail (the meaningful summary is at the end)
              const clean = raw.replace(/\x1B\[[0-9;]*[mGKHF]/g, '').replace(/\r/g, '');
              // Redact the FULL tail, then cut. A token or PEM block sliced first
              // loses the prefix the patterns match on and leaks the rest.
              taskOutput = redactThenTruncate(clean, 4000, 'tail');
            }
          } catch { /* ignore */ }
        }

        this._cb?.log(`\u2705 Task done: ${task.text}`);
        // PR mode: commit + push + open/update the PR BEFORE task_done, so the
        // office gets the `pr` record (or `prError`) on the same frame. The task is
        // already committed as done here; a PR failure never flips it to failed.
        const prResult = await this._publishPrTask(task, taskOutput); // cancel-ok: past the last cancel check, the task is committed done
        this._notifyWebhook('task_done', {
          iteration: this._iterations,
          task:      { text: task.text, id: task.id },
          output:    taskOutput || undefined,
          duration,
          verified:  !forcedDone,
          reason:    forcedDone ? 'forced_done' : 'agent_done',
          workDir:   this._workspaceRoot,
          gitRepo:   this._gitRepo,
          gitBranch: this._gitBranch,
          ...prResult,
        });
        this._applyBranchAfterTaskDone();
        const discordBody = redactThenTruncate(taskOutput, 1800);
        const discordOutput = discordBody
          ? `\n\`\`\`\n${discordBody}\n\`\`\``
          : '';
        // @cancel-invariant:end
        this._notifyDiscord(`\u2705 **Task done** (${afterRemaining} remaining):\n${discordLabel(task.text)}${discordOutput}`);
        if (afterRemaining > 0) {
          this._notifyDiscord(`\ud83d\udcca Progress: ${this._iterations}/${totalKnown}`);
          this._notifyWebhook('task_progress', {
            iteration: this._iterations,
            total:     totalKnown,
            remaining: afterRemaining,
            workDir:   this._workspaceRoot,
            gitRepo:   this._gitRepo,
            gitBranch: this._gitBranch,
          });
        }

        // --- Auto-compact: run /compact every N completed tasks -----------
        // Skip the legacy autoCompact mechanism when compactEveryNTasks is set —
        // the new periodic-action system handles it and they must not both fire.
        const compactInterval = settings.autoCompactInterval ?? 5;
        if (settings.autoCompact && !(settings.compactEveryNTasks > 0) && this._autoCompactCounter >= compactInterval) {
          this._autoCompactCounter = 0;
          const acProvider = this._cb?.getActiveProvider() ?? '';
          this._cb?.log(`🗜 Auto-compact triggered after ${compactInterval} tasks (provider: ${acProvider})`);
          this._notifyDiscord(`🗜 Auto-compact triggered after ${compactInterval} tasks`);
          try {
            if (acProvider === 'claude-cli' && !claudeCliIsPersistent(acProvider)) {
              let sid = getSessionId(this._workspaceRoot!, 'claude-cli');
              if (!sid) { sid = findLatestClaudeSession(this._workspaceRoot!); }
              if (sid) {
                await runClaudeCompact(sid, this._workspaceRoot!, msg => this._cb?.log(msg));
                this._cb?.log('🗜 Auto-compact complete');
              } else {
                this._cb?.log('⚠️ Auto-compact: no Claude session ID found — skipping');
              }
            } else if (usesClaudeTuiClient(acProvider)) {
              // claude-tui OR a persistent claude-cli — compact the LIVE client.
              let sid = getSessionId(this._workspaceRoot!, acProvider as ProviderId);
              if (!sid) { sid = getClaudeTuiLatestSessionId(this._workspaceRoot!); }
              if (sid) {
                await runClaudeTuiCompact(this._workspaceRoot!, sid, msg => this._cb?.log(msg));
                this._cb?.log('🗜 Auto-compact complete');
              } else {
                this._cb?.log('⚠️ Auto-compact: no Claude TUI session ID found — skipping');
              }
            } else if (usesCopilotSdkSession(acProvider)) {
              this._cb?.log('ℹ️ Auto-compact not supported for copilot-sdk — skipping');
            } else if (acProvider === 'opencode-cli' && !opencodeCliIsPersistent(acProvider)) {
              let sid = getSessionId(this._workspaceRoot!, 'opencode-cli');
              if (!sid) { sid = await getLatestOpenCodeSessionId(this._workspaceRoot!, msg => this._cb?.log(msg)); }
              if (sid) {
                await runOpenCodeCompact(sid, this._workspaceRoot!, msg => this._cb?.log(msg));
                this._cb?.log('🗜 Auto-compact complete');
              } else {
                this._cb?.log('⚠️ Auto-compact: no OpenCode session ID found — skipping');
              }
            } else if (usesOpencodeSdkServer(acProvider)) {
              await runOpencodeSdkCompact(this._workspaceRoot!, msg => this._cb?.log(msg));
              this._cb?.log('🗜 Auto-compact complete (opencode-sdk)');
            }
          } catch (compactErr) {
            const cm = compactErr instanceof Error ? compactErr.message : String(compactErr);
            this._cb?.log(`⚠️ Auto-compact failed (non-fatal): ${cm}`);
          }
        }

        // --- Session reset: clear session every N completed tasks ---------
        const resetInterval = settings.resetSessionEveryNTurns ?? 0;
        if (settings.resumeSession && resetInterval > 0 && this._resetSessionCounter >= resetInterval) {
          this._resetSessionCounter = 0;
          const rsProvider = this._cb?.getActiveProvider() ?? '';
          this._cb?.log(`🔄 Session reset triggered after ${resetInterval} tasks (provider: ${rsProvider})`);
          this._notifyDiscord(`🔄 Session reset after ${resetInterval} tasks — summarising and starting fresh`);
          // Ask the agent to write a summary before the session is cleared
          try {
            const summaryMsg = `Before this session ends, please summarise everything accomplished so far into a file called ${this._workspaceRoot && isAttachedRoot(this._workspaceRoot) ? '.autodev/SUMMARY.md (NOT the project root — this is the user\'s own repo)' : 'SUMMARY.md in the project root'}. Include: tasks completed, key decisions made, any issues found, and current project state. Write comprehensively so the next session can continue without context loss. Then stop — do not pick up any new tasks.`;
            const summaryFile = writeMessageFile(this._workspaceRoot!, summaryMsg);
            await this._cb!.sendToAi(summaryMsg, 'session-summary', false, summaryFile);
          } catch (rsErr) {
            const rm = rsErr instanceof Error ? rsErr.message : String(rsErr);
            this._cb?.log(`⚠️ Session reset summary failed (non-fatal): ${rm}`);
          }
          // Clear the session ID so the next dispatch starts a fresh session
          if (this._workspaceRoot && rsProvider) {
            clearSessionId(this._workspaceRoot, rsProvider as import('./providers').ProviderId);
            this._cb?.log(`🔄 Session ID cleared — next task will start a new session`);
          }
          // The fresh session has NO carried context, so the next dispatch must
          // re-inject the profile/pillars (otherwise the every-N throttle would
          // leave the new session protocol-less until the counter rolls over).
          this._forceProfileNextTurn = true;
          this._contextRefreshedNextTurn = true;
          if (this._workspaceRoot) { resetProfileTurns(this._workspaceRoot); }
        }

        // --- Periodic actions: compact / pruneTodo / skill / memory / summary / etc. --
        for (const action of this._periodicMgr.getDue(settings)) {
          this._periodicMgr.markHandled(action.id, this._iterations, this._workspaceRoot);
          this._cb?.log(`${action.icon} Periodic action '${action.id}' triggered`);
          this._notifyDiscord(`${action.icon} Periodic action: ${action.label}`);
          try {
            if (action.type === 'compact') {
              // Guard: time-based throttle — minimum 2 minutes between compacts
              const MIN_COMPACT_INTERVAL_MS = 2 * 60 * 1000; // 2 minutes
              const timeSinceLastCompact = Date.now() - this._lastCompactTime;
              if (timeSinceLastCompact < MIN_COMPACT_INTERVAL_MS) {
                const waitSec = Math.ceil((MIN_COMPACT_INTERVAL_MS - timeSinceLastCompact) / 1000);
                this._cb?.log(`⚠️ Auto-compact throttled: wait ${waitSec}s (minimum 2min between compacts)`);
              } else {
                const acProvider = this._cb?.getActiveProvider() ?? '';
                if (acProvider && this._workspaceRoot) {
                  await this.compact(this._workspaceRoot, acProvider as ProviderId);
                } else {
                  this._cb?.log(`⚠️ Periodic compact: no active provider`);
                }
              }
            } else if (action.type === 'pruneTodo') {
              if (this._workspaceRoot) {
                const pruned = pruneTodoToArchive(todoPath, this._workspaceRoot);
                // A6: archived `(cancelled)` lines take their tombstones with them.
                this._pruneTombstones(todoPath);
                if (pruned > 0) {
                  this._cb?.log(`🧹 Pruned ${pruned} completed task(s) from TODO.md → DONE.md`);
                  this._notifyDiscord(`🧹 Pruned ${pruned} completed task(s) from TODO.md → DONE.md`);
                } else {
                  this._cb?.log(`🧹 Prune TODO: no completed tasks to move`);
                }
              }
            } else {
              // Deterministic pre-pass (if any): the extension does the mechanical
              // file-scan/index-maintenance and returns a compact digest that is
              // PREPENDED to the model prompt. Empty digest ⇒ prompt unchanged
              // (byte-identical to before for low-activity agents).
              let digest = '';
              if (action.preprocess && this._workspaceRoot) {
                try { digest = action.preprocess(this._workspaceRoot) || ''; }
                catch (ppErr) { this._cb?.log(`⚠️ Periodic pre-pass '${action.id}' failed (non-fatal): ${ppErr instanceof Error ? ppErr.message : String(ppErr)}`); }
              }
              let finalPrompt = digest ? `${digest}\n\n${action.prompt}` : action.prompt;
              // Attached folder (the user's own project): AutoDev notes live under
              // .autodev/, never the repo root — restate the folder rules too.
              if (this._workspaceRoot && isAttachedRoot(this._workspaceRoot)) {
                finalPrompt = `${attachedFolderReminder(this._workspaceRoot)}\n\n${finalPrompt.replace(/ in the project root/g, ' under .autodev/ (NOT the project root — this is the user\'s own repo)')}`;
              }
              const msgFile = writeMessageFile(this._workspaceRoot!, finalPrompt);
              await this._cb!.sendToAi(finalPrompt, action.id, false, msgFile);
            }
          } catch (paErr) {
            const pm = paErr instanceof Error ? paErr.message : String(paErr);
            this._cb?.log(`⚠️ Periodic action '${action.id}' failed (non-fatal): ${pm}`);
          }
        }
      } catch (err) {
        // Cancel invariant: a cancelled task never reaches the pause / reset /
        // task_fail handling below — the finalizer owns it.
        if (this.isCancelled(task.id)) { await this._finalizeCancelled(todoPath); this._clearCurrentTask(); continue; }
        // A12: the re-dispatch that was to carry an interrupt steer failed before
        // the steer reached the agent — deliver it through the queue path instead
        // (never silently lost, its ack still fires once delivered).
        if (resumeSteer) {
          const rs = resumeSteer;
          resumeSteer = null;
          void this._steerWithEvents(rs.text, rs.steerId, 'interrupt', rs.onDelivered, false);
        }
        // The turn is over; the task is no longer "running" (a cancel while the
        // loop pauses below takes the queued path and completes at once).
        this._currentTaskId = undefined;
        this._endTurn(err instanceof AuthError ? 'reauth' : err instanceof RateLimitError ? 'rate_limit' : 'error');
        // --- Auth required: pause INDEFINITELY, never mark the task done ----
        // A logged-out / out-of-credit CLI is not a task failure. Put the task
        // back to [ ], flip the office to a distinct 'needs reauth' state, and
        // block until the operator re-authenticates and clicks Retry.
        if (err instanceof AuthError) {
          const rawMsg = redactThenTruncate(err.rawMessage, 300);
          const currentProvider = this._cb?.getActiveProvider() ?? 'unknown';
          this._cb?.log(`🔑 Authentication required (${currentProvider}) — pausing loop until re-auth. ${rawMsg}`);
          this._notifyDiscord(`🔑 **Authentication required** (${currentProvider}) — loop paused until you re-authenticate.\n\`\`\`\n${rawMsg}\n\`\`\``);
          this._notifyWebhook('reauth_required', {
            iteration: this._iterations,
            task:      { text: task.text, id: task.id },
            message:   rawMsg,
            provider:  currentProvider,
            workDir:   this._workspaceRoot,
            gitRepo:   this._gitRepo,
            gitBranch: this._gitBranch,
          });
          // Also record it in the LOCAL hooks-events.jsonl. The webhook reaches the
          // office, but an EXTERNAL monitor (the desktop app watching a loop it did
          // not spawn, so it has no stdout) can only learn the loop paused for auth
          // from this file — without it the app shows a stale 'working'. Cleared by
          // the next task_start hook on resume.
          if (this._workspaceRoot) {
            appendHookEventLine(this._workspaceRoot, {
              hook_event_name: 'reauth_required', event_type: 'reauth_required',
              provider: currentProvider, cwd: this._workspaceRoot, message: rawMsg,
              title: 'Authentication required', tool_name: '', timestamp: new Date().toISOString(),
            });
          }
          // Never markDone — restore the task so it is retried after re-auth.
          await todoWriter.resetToTodo(todoPath, task).catch(() => {});
          // Evict the cached persistent provider process. claude-tui / opencode-sdk
          // / copilot-sdk cache one live process per root that is still holding the
          // dead token, so re-login on disk would otherwise never be picked up and
          // Retry would spawn straight back into the same auth failure. Closing it
          // forces a fresh process (reading the new credentials) on resume.
          const evictRoot = this._workspaceRoot;
          if (evictRoot) {
            try {
              const evictLog = (m: string) => this._cb?.log(m);
              // Also evict the persistent CLI variants (Phase 2) — they hold the
              // same live sibling process, which is likewise clutching the dead token.
              if (usesClaudeTuiClient(currentProvider)) { closeClaudeTuiClient(evictRoot, evictLog); }
              else if (usesOpencodeSdkServer(currentProvider)) { closeOpencodeSdkClient(evictRoot, evictLog); }
              else if (usesCopilotSdkSession(currentProvider)) { closeCopilotSdkSession(evictRoot, evictLog); }
              else if (currentProvider === 'grok-tui') { closeGrokTuiSession(evictRoot, evictLog); }
              // Persistent grok (process, or leader + keepalive) keeps the dead login in
              // memory: stop it now, the next turn starts one that reads the new login.
              if (currentProvider.startsWith('grok')) { requestGrokRecycle(evictRoot, evictLog); }
            } catch (evictErr) {
              this._cb?.log(`⚠️ Failed to evict ${currentProvider} client before reauth pause: ${evictErr instanceof Error ? evictErr.message : String(evictErr)}`);
            }
          }
          // Remember the pause reason so a WS reconnect during the pause re-emits
          // reauth_required instead of clobbering it with agent_online/task_start.
          this._pauseReason = {
            event: 'reauth_required',
            payload: {
              iteration: this._iterations,
              task:      { text: task.text, id: task.id },
              message:   rawMsg,
              provider:  currentProvider,
              workDir:   this._workspaceRoot,
              gitRepo:   this._gitRepo,
              gitBranch: this._gitBranch,
            },
          };
          // Wait for a sign-in: from the office, or by hand (the login on disk changes).
          const stopWatching = this._watchLogin(currentProvider);
          try { await this._pauseLoop(); } finally { stopWatching(); }
          if (this._state !== 'running') { break; }
          continue;
        }
        // --- Rate limit: pause loop, schedule auto-resume -----------------
        if (err instanceof RateLimitError) {
          // Two flavours:
          //   1. Daily usage limit — message includes "resets 9pm (Europe/Sofia)"
          //      → resume 15 min after the parsed reset time.
          //   2. Transient server throttle — "API Error: Server is temporarily
          //      limiting requests (not your usage limit) · Rate limited"
          //      → no reset time given, retry in 5 minutes by default.
          const DEFAULT_RETRY_MS = 5 * 60_000;
          const resetAt   = err.resetAt;
          const resumeMs  = resetAt ? (resetAt.getTime() - Date.now() + 15 * 60_000) : DEFAULT_RETRY_MS;
          const resumeAt  = resetAt ?? new Date(Date.now() + DEFAULT_RETRY_MS);
          const resumeStr = resumeAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
          const suffix    = resetAt ? '+15 min' : 'retry in 5m (no reset time given)';
          const rawMsg    = err.rawMessage;
          const currentProvider = this._cb?.getActiveProvider() ?? 'unknown';

          // Fresh settings — check fallback config (user may have changed it after loop start)
          const freshSettings = this._workspaceRoot ? loadSettingsForRoot(this._workspaceRoot) : this._settings;
          const fallbackEnabled  = freshSettings?.fallbackProviderEnabled ?? false;
          const fallbackId       = (freshSettings?.fallbackProvider ?? '') as ProviderId;

          // Use fallback if: enabled, different from current provider, and not already on fallback
          if (fallbackEnabled && fallbackId && fallbackId !== currentProvider && !this._mainProviderBeforeFallback) {
            this._mainProviderBeforeFallback = currentProvider as ProviderId;
            this._mainProviderResumeAt = resumeAt;
            this._resumeAt = resumeAt;
            this._cb?.log(`⏩ Rate limit on ${currentProvider} — switching to ${fallbackId} until ${resumeStr} (${suffix})`);
            this._notifyDiscord(`⏩ **Rate limit on ${currentProvider}** — switching to **${fallbackId}** until ${resumeStr} (${suffix})\n\`\`\`\n${rawMsg}\n\`\`\``);
            this._notifyWebhook('rate_limit', {
              iteration:       this._iterations,
              task:            { text: task.text, id: task.id },
              message:         rawMsg,
              resumeAt:        resumeAt.toISOString(),
              provider:        currentProvider,
              fallbackProvider: fallbackId,
              workDir:         this._workspaceRoot,
              gitRepo:         this._gitRepo,
              gitBranch:       this._gitBranch,
            });
            // Reset task so the fallback picks it up from scratch
            await todoWriter.resetToTodo(todoPath, task).catch(() => {});
            this._cb?.setActiveProvider?.(fallbackId);
            continue; // continue loop immediately with fallback provider
          }

          // No usable fallback — standard pause
          this._cb?.log(`⏸ Rate limit hit — ${rawMsg}. Auto-resume at ${resumeStr} (${suffix})`);
          this._notifyDiscord(`⏸ **Rate limit hit** — resuming at ${resumeStr} (${suffix})\n\`\`\`\n${rawMsg}\n\`\`\``);
          this._notifyWebhook('rate_limit', {
            iteration:   this._iterations,
            task:        { text: task.text, id: task.id },
            message:     rawMsg,
            resumeAt:    resumeAt.toISOString(),
            provider:    currentProvider,
            workDir:     this._workspaceRoot,
            gitRepo:     this._gitRepo,
            gitBranch:   this._gitBranch,
          });
          // Reset task so it gets picked up again after resume
          await todoWriter.resetToTodo(todoPath, task).catch(() => {});
          // Local hooks record for external monitors (see reauth note above).
          if (this._workspaceRoot) {
            appendHookEventLine(this._workspaceRoot, {
              hook_event_name: 'rate_limit', event_type: 'rate_limit',
              provider: currentProvider, cwd: this._workspaceRoot, message: rawMsg,
              title: `Rate-limited — resumes ${resumeStr}`, tool_name: '', timestamp: new Date().toISOString(),
            });
          }
          // Remember the pause reason so a WS reconnect during the pause re-emits
          // rate_limit instead of clobbering it with agent_online/task_start.
          this._pauseReason = {
            event: 'rate_limit',
            payload: {
              iteration:   this._iterations,
              task:        { text: task.text, id: task.id },
              message:     rawMsg,
              resumeAt:    resumeAt.toISOString(),
              provider:    currentProvider,
              workDir:     this._workspaceRoot,
              gitRepo:     this._gitRepo,
              gitBranch:   this._gitBranch,
            },
          };
          // Block here until resumed (timer or user clicks Retry Now)
          this._resumeAt = resumeAt;
          await this._pauseLoop(resumeMs);
          // After resume, if user stopped while paused, exit the while loop
          if (this._state !== 'running') { break; }
          continue; // pick up the same task at the top of the loop
        }
        // --- Thrashing: /compact is failing, Claude recommends /clear -----
        if (err instanceof ThrashingError) {
          const rawMsg = redactThenTruncate(err.rawMessage, 300);
          const provider = this._cb?.getActiveProvider() ?? '';
          this._cb?.log(`🗑 Autocompact thrashing (${provider}) — running /clear to reset session…\n${rawMsg}`);
          this._notifyDiscord(`🗑 **Autocompact thrashing** (${provider}) — running \`/clear\` to reset session…\n\`\`\`\n${rawMsg}\n\`\`\``);

          if (provider === 'claude-cli' && !claudeCliIsPersistent(provider)) {
            let sessionId = getSessionId(this._workspaceRoot!, 'claude-cli');
            if (!sessionId) { sessionId = findLatestClaudeSession(this._workspaceRoot!); }
            if (sessionId) {
              try {
                await runClaudeClear(sessionId, this._workspaceRoot!, msg => this._cb?.log(msg));
                clearSessionId(this._workspaceRoot!, 'claude-cli');
                this._cb?.log('🗑 /clear complete — session reset, retrying task');
                this._notifyDiscord('🗑 `/clear` complete — session reset, retrying task');
              } catch (e) {
                this._cb?.log(`⚠️ /clear failed: ${e instanceof Error ? e.message : String(e)} — retrying anyway`);
              }
            } else {
              this._cb?.log('⚠️ No Claude session ID found for /clear — retrying anyway');
            }
          } else if (usesClaudeTuiClient(provider)) {
            const claudeProvider = provider as ProviderId;
            let sessionId = getSessionId(this._workspaceRoot!, claudeProvider);
            if (!sessionId) { sessionId = getClaudeTuiLatestSessionId(this._workspaceRoot!); }
            if (sessionId) {
              try {
                await runClaudeTuiClear(this._workspaceRoot!, sessionId, msg => this._cb?.log(msg));
                clearSessionId(this._workspaceRoot!, claudeProvider);
                this._cb?.log('🗑 /clear (TUI) complete — session reset, retrying task');
                this._notifyDiscord('🗑 `/clear` (TUI) complete — session reset, retrying task');
              } catch (e) {
                this._cb?.log(`⚠️ /clear (TUI) failed: ${e instanceof Error ? e.message : String(e)} — retrying anyway`);
              }
            } else {
              this._cb?.log('⚠️ No Claude TUI session ID found for /clear — retrying anyway');
            }
          }
          this._compactedTaskLines.delete(task.line); // allow compact to run again next time
          await todoWriter.resetToTodo(todoPath, task).catch(() => {});
          continue;
        }
        // --- Context length (OpenCode + Claude): run /compact once then retry
        if (err instanceof ContextLengthError && !this._compactedTaskLines.has(task.line)) {
          this._compactedTaskLines.add(task.line);
          const rawMsg = redactThenTruncate(err.rawMessage, 300);
          const provider = this._cb?.getActiveProvider() ?? '';
          this._cb?.log(`🗜 Context length exceeded (${provider}) — running /compact: ${rawMsg}`);
          this._notifyDiscord(`🗜 **Context length exceeded** (${provider}) — running \`/compact\`…\n\`\`\`\n${rawMsg}\n\`\`\``);

          if (provider === 'claude-cli' && !claudeCliIsPersistent(provider)) {
            // Resolve a Claude session ID — prefer the saved one, else scan
            // the .claude/projects jsonl folder for the most recent.
            let sessionId = getSessionId(this._workspaceRoot!, 'claude-cli');
            if (!sessionId) { sessionId = findLatestClaudeSession(this._workspaceRoot!); }
            if (sessionId) {
              try {
                await runClaudeCompact(sessionId, this._workspaceRoot!, msg => this._cb?.log(msg));
                this._cb?.log('🗜 Claude compact complete — retrying task');
                this._notifyDiscord('🗜 Claude compact complete — retrying task');
              } catch (compactErr) {
                const compactMsg = compactErr instanceof Error ? compactErr.message : String(compactErr);
                this._cb?.log(`⚠️ Claude compact failed: ${compactMsg} — retrying anyway`);
              }
            } else {
              this._cb?.log('⚠️ No Claude session ID found for compact — retrying task without compact');
            }
          } else if (usesClaudeTuiClient(provider)) {
            const claudeProvider = provider as ProviderId;
            let sessionId = getSessionId(this._workspaceRoot!, claudeProvider);
            if (!sessionId) { sessionId = getClaudeTuiLatestSessionId(this._workspaceRoot!); }
            if (sessionId) {
              try {
                await runClaudeTuiCompact(this._workspaceRoot!, sessionId, msg => this._cb?.log(msg));
                this._cb?.log('🗜 Claude TUI compact complete — retrying task');
                this._notifyDiscord('🗜 Claude TUI compact complete — retrying task');
              } catch (compactErr) {
                const compactMsg = compactErr instanceof Error ? compactErr.message : String(compactErr);
                this._cb?.log(`⚠️ Claude TUI compact failed: ${compactMsg} — retrying anyway`);
              }
            } else {
              this._cb?.log('⚠️ No Claude TUI session ID found for compact — retrying task without compact');
            }
          } else {
            // OpenCode (existing behaviour)
            let sessionId = getSessionId(this._workspaceRoot!, 'opencode-cli');
            if (!sessionId) {
              sessionId = await getLatestOpenCodeSessionId(this._workspaceRoot!, msg => this._cb?.log(msg));
            }
            if (sessionId) {
              try {
                await runOpenCodeCompact(sessionId, this._workspaceRoot!, msg => this._cb?.log(msg));
                this._cb?.log('🗜 Compact complete — retrying task');
                this._notifyDiscord('🗜 Compact complete — retrying task');
              } catch (compactErr) {
                const compactMsg = compactErr instanceof Error ? compactErr.message : String(compactErr);
                this._cb?.log(`⚠️ Compact failed: ${compactMsg} — retrying anyway`);
              }
            } else {
              this._cb?.log('⚠️ No OpenCode session ID found for compact — retrying task without compact');
            }
          }
          await todoWriter.resetToTodo(todoPath, task).catch(() => {});
          continue;
        }
        // --- Context length already compacted or plan limit: pause + retry button
        if (err instanceof ContextLengthError) {
          const rawMsg = redactThenTruncate(err.rawMessage, 300);
          const provider = this._cb?.getActiveProvider() ?? '';
          this._cb?.log(`⏸ Context length exceeded (${provider}) and already compacted — pausing. Click Retry to resume.\n${rawMsg}`);
          this._notifyDiscord(`⏸ **Context length exceeded** (${provider}) — already compacted or plan limit hit. Pausing…\n\`\`\`\n${rawMsg}\n\`\`\``);
          this._notifyWebhook('rate_limit', {
            iteration:   this._iterations,
            task:        { text: task.text, id: task.id },
            message:     rawMsg,
            resumeAt:    new Date(Date.now() + 60 * 60_000).toISOString(),
            provider,
            workDir:     this._workspaceRoot,
            gitRepo:     this._gitRepo,
            gitBranch:   this._gitBranch,
          });
          await todoWriter.resetToTodo(todoPath, task).catch(() => {});
          // Remember the pause reason so a WS reconnect during the pause re-emits
          // it instead of clobbering it with agent_online/task_start.
          this._pauseReason = {
            event: 'rate_limit',
            payload: {
              iteration:   this._iterations,
              task:        { text: task.text, id: task.id },
              message:     rawMsg,
              resumeAt:    new Date(Date.now() + 60 * 60_000).toISOString(),
              provider,
              workDir:     this._workspaceRoot,
              gitRepo:     this._gitRepo,
              gitBranch:   this._gitBranch,
            },
          };
          // No auto-resume time — user must click Retry manually
          this._resumeAt = undefined;
          await this._pauseLoop(); // pause indefinitely
          if (this._state !== 'running') { break; }
          continue;
        }
        // --- Normal task failure ------------------------------------------
        const duration = Math.round((Date.now() - taskStartTime) / 1000);
        this._failedCount++;
        const msg = err instanceof Error ? err.message : String(err);
        this._cb?.log(`❌ Task failed: ${task.text} — ${msg}`);
        this._notifyWebhook('task_fail', {
          iteration: this._iterations,
          task:      { text: task.text, id: task.id },
          duration,
          error:     msg,
          workDir:   this._workspaceRoot,
          gitRepo:   this._gitRepo,
          gitBranch: this._gitBranch,
        });
        this._notifyDiscord(`❌ **Task failed:**\n${discordLabel(task.text)}\n\`${msg}\``);        const afterRemainingFail = countRemaining(parseTodo(todoPath));
        if (afterRemainingFail > 0) {
          const totalKnownFail = this._iterations + afterRemainingFail;
          this._notifyDiscord(`\ud83d\udcca Progress: ${this._iterations}/${totalKnownFail}`);
          this._notifyWebhook('task_progress', {
            iteration: this._iterations,
            total:     totalKnownFail,
            remaining: afterRemainingFail,
            workDir:   this._workspaceRoot,
            gitRepo:   this._gitRepo,
            gitBranch: this._gitBranch,
          });
        }        // Continue to next task rather than stopping the loop
      }

      this._clearCurrentTask();
    }
  }

  /** Paused because the provider is signed out? */
  private _waitsForLogin(): boolean { return this._state === 'paused' && this._pauseReason?.event === 'reauth_required'; }

  /** The provider is signed in again: the paused loop goes on with the task it kept. */
  private _loginRestored(family: LoginFamily, why: string): void {
    const root = this._workspaceRoot;
    const provider = this._cb?.getActiveProvider() ?? '';
    if (!root || providerFamily(provider).family !== family) { return; }
    if (!this._waitsForLogin()) {
      // Idle: drop a grok process that may still hold the old login. Never during a turn.
      if (family === 'grok' && !this._currentTask) { try { requestGrokRecycle(root, m => this._cb?.log(m)); } catch { /* best effort */ } }
      return;
    }
    const now = Date.now();
    this._loginRetryWaitMs = now - this._loginRetryAt > 15 * 60_000 ? 0 : Math.min(Math.max(15_000, this._loginRetryWaitMs * 2), 10 * 60_000);
    this._loginRetryAt = now;
    // "resuming loop automatically" is what the desktop app reads to drop its needs-auth state.
    this._cb?.log(`✓ ${providerFamily(provider).label}: ${why} — resuming loop automatically`);
    this._notifyDiscord(`✓ **${providerFamily(provider).label} is signed in again** — continuing.`);
    appendHookEventLine(root, {
      hook_event_name: 'login_restored', event_type: 'login_restored', provider, cwd: root,
      message: `${providerFamily(provider).label} is signed in again`, title: 'Signed in', tool_name: '', timestamp: new Date(now).toISOString(),
    });
    this.retry();
  }

  /** While paused: notice a sign-in done by hand, or by another agent of this OS user. Returns how to stop. */
  private _watchLogin(provider: string): () => void {
    const family = providerFamily(provider).family;
    const before = isLoginFamily(family) ? loginOnDisk(family) : null;
    if (!isLoginFamily(family) || !before) { return () => { /* can't be seen from here */ }; }
    const timer = setInterval(() => {
      if (!this._waitsForLogin() || Date.now() - this._loginRetryAt < this._loginRetryWaitMs) { return; }
      const now = loginOnDisk(family);
      // Written a moment ago: the login command may not be finished yet.
      if (now?.present && now.writtenAt !== before.writtenAt && Date.now() - now.writtenAt > 1500) { this._loginRestored(family, 'signed in on this computer'); }
    }, 2000);
    // Stay referenced. unref() dropped the only handle on a reauth pause, so the
    // process exited 0 while the log still said it was waiting to sign in.
    return () => clearInterval(timer);
  }

  /** A login this process can't see (macOS Keychain): a new message is the user saying "try again". */
  private _retryLoginOnMessage(): void {
    if (!this._waitsForLogin() || Date.now() - this._loginRetryAt < 60_000) { return; }
    const family = providerFamily(this._cb?.getActiveProvider() ?? '').family;
    if (isLoginFamily(family) && loginOnDisk(family)) { return; }
    this._loginRetryAt = Date.now();
    this._cb?.log('▶️ New message while signed out — resuming loop automatically to try again');
    this.retry();
  }

  private _clearPauseHold(): void {
    if (this._pauseHold) { clearInterval(this._pauseHold); this._pauseHold = null; }
  }

  /**
   * Suspend the loop in 'paused' state.
   * Resolves when retry() is called or (optionally) the timer fires.
   * MUST be called only from _runLoop.
   */
  private _pauseLoop(resumeAfterMs?: number): Promise<void> {
    this._setState('paused');
    this._clearPauseHold();
    return new Promise<void>(resolve => {
      this._resumeResolve = () => {
        this._clearPauseHold();
        resolve();
      };
      if (resumeAfterMs !== undefined && resumeAfterMs > 0) {
        this._retryScheduler.schedule(resumeAfterMs, () => {
          this._cb?.log('Rate limit timer expired — resuming loop automatically');
          this.retry();
        });
      } else {
        // No resume timer. The login watcher does not run for every provider
        // (and used to be unref'd), so this interval is what keeps Node up.
        this._pauseHold = setInterval(() => { /* hold the event loop while paused */ }, 60_000);
      }
    });
  }

  /** Interrupt the idle no-task sleep — called by pollers when they append a task. */
  private _wakeIdleSleep(): void {
    const w = this._idleSleepWake;
    this._idleSleepWake = null;
    w?.();
  }

  /** sleep() that resolves early when _wakeIdleSleep() is called. */
  private _sleepOrWake(ms: number): Promise<void> {
    return new Promise<void>(resolve => {
      const id = setTimeout(resolve, ms);
      this._idleSleepWake = () => { clearTimeout(id); resolve(); };
    });
  }

  /** sleep() that resolves immediately when the task-completion abort fires. */
  private _sleepAbortable(ms: number): Promise<void> {
    return new Promise<void>(resolve => {
      const prev = this._taskCompletionAbort;
      const hook = (): void => { clearTimeout(id); resolve(); prev?.(); };
      // On a normal wake, unlink this sleep from the abort chain (only if it still
      // owns the hook) so a long busy-loop does not grow an ever-longer chain.
      const id = setTimeout(() => { if (this._taskCompletionAbort === hook) { this._taskCompletionAbort = prev; } resolve(); }, ms);
      this._taskCompletionAbort = hook;
    });
  }

  /**
   * Report the current provider outage to the office + local hooks file:
   * "waiting for <provider> to recover, next try in Ns". Throttled to one frame
   * per OUTAGE_REPORT_INTERVAL_MS (the first one goes at once); `force` (WS
   * reconnect) always sends.
   */
  private _reportOutage(force: boolean): void {
    const o = this._outage;
    if (!o) { return; }
    const now = Date.now();
    if (!force && o.lastReportAt && now - o.lastReportAt < OUTAGE_REPORT_INTERVAL_MS) { return; }
    const first = !o.lastReportAt;
    o.lastReportAt = now;
    const nextTryInSec = Math.max(0, Math.round((o.nextTryAt - now) / 1000));
    const payload = {
      outage:         true,
      provider:       o.provider,
      providerFamily: o.family,
      providerLabel:  o.label,
      since:          new Date(o.since).toISOString(),
      nextTryAt:      new Date(o.nextTryAt).toISOString(),
      nextTryInSec,
      attempt:        o.attempts,
      message:        o.message,
      task:           o.task,
      workDir:        this._workspaceRoot,
      gitRepo:        this._gitRepo,
      gitBranch:      this._gitBranch,
    };
    this._notifyWebhook('provider_unavailable', payload);
    if (this._workspaceRoot) {
      appendHookEventLine(this._workspaceRoot, {
        hook_event_name: 'provider_unavailable', event_type: 'provider_unavailable',
        provider: o.provider, providerFamily: o.family, providerLabel: o.label,
        since: payload.since, nextTryAt: payload.nextTryAt, nextTryInSec, attempt: o.attempts,
        cwd: this._workspaceRoot, message: o.message,
        title: `Waiting for ${o.label} to recover`, tool_name: '', timestamp: new Date(now).toISOString(),
      });
    }
    if (first) {
      this._notifyDiscord(`⏳ **${o.label} is unavailable** — task kept, waiting for it to recover (next try in ${nextTryInSec}s):\n${discordLabel(o.task.text)}\n\`${o.message}\``);
    }
  }

  /** The provider answers again: report recovery once and re-queue outage failures. */
  private _outageRecovered(why: string, todoPath: string): void {
    const o = this._outage;
    if (!o) { return; }
    this._outage = null;
    const now = Date.now();
    const downForSec = Math.round((now - o.since) / 1000);
    this._cb?.log(`✓ ${o.label} is back (${why}) after ${Math.round(downForSec / 60)}m — continuing`);
    // Only tell the office if it was told about the outage.
    if (o.lastReportAt) {
      const payload = {
        provider: o.provider, providerFamily: o.family, providerLabel: o.label,
        since: new Date(o.since).toISOString(), recoveredAt: new Date(now).toISOString(), downForSec,
        workDir: this._workspaceRoot, gitRepo: this._gitRepo, gitBranch: this._gitBranch,
      };
      this._notifyWebhook('provider_recovered', payload);
      if (this._workspaceRoot) {
        appendHookEventLine(this._workspaceRoot, {
          hook_event_name: 'provider_recovered', event_type: 'provider_recovered',
          provider: o.provider, providerFamily: o.family, providerLabel: o.label,
          since: payload.since, recoveredAt: payload.recoveredAt, downForSec,
          cwd: this._workspaceRoot, message: `${o.label} is back`, title: `${o.label} recovered`,
          tool_name: '', timestamp: payload.recoveredAt,
        });
      }
      this._notifyDiscord(`✓ **${o.label} is back** after ${Math.round(downForSec / 60)} min — continuing.`);
    }
    void this._requeueOutageFailures(todoPath, `${o.label} recovered`);
  }

  /**
   * Put tasks that an OUTAGE failed back in the queue: reason
   * `provider_unavailable` (or a pre-1.10.3 generic provider hard-fail when this
   * workspace saw outage text in the last 24 h), failed within 24 h, once per
   * task. Each re-queue is logged. Runs at loop start and on recovery.
   */
  private async _requeueOutageFailures(todoPath: string, why: string): Promise<void> {
    const root = this._workspaceRoot;
    if (!root) { return; }
    try {
      const failed = listFailedTasks(todoPath);
      if (!failed.length) { return; }
      const now = Date.now();
      const st = readOutageRequeueState(root);
      let evidence: boolean | undefined;
      const legacyEvidence = (): boolean => (evidence ??= workspaceSawOutageSince(root, now - OUTAGE_REQUEUE_WINDOW_MS));
      let changed = false;
      for (const f of failed) {
        const generic = f.reason !== OUTAGE_FAIL_REASON && !isProviderOutageText(f.reason);
        if (!shouldRequeueOutageFailure(f, st, now, generic ? legacyEvidence() : false)) { continue; }
        const key = f.id ?? f.text;
        st.requeued[key] = new Date(now).toISOString();
        changed = true;
        const ok = await todoWriter.requeueFailed(todoPath, f).catch(() => false);
        if (ok) {
          this._blockedTasks.delete(key);
          this._cb?.log(`↻ Re-queued a task that failed during a provider outage (${why}; was: failed: ${f.reason}): ${discordLabel(f.text)}`);
        }
      }
      if (changed) { writeOutageRequeueState(root, st); }
    } catch (err) {
      this._cb?.log(`⚠️ Outage re-queue skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Sleep up to `totalMs` for a provider-hard-failure retry backoff, polling
   * `_state` every 250 ms so a stop()/pause aborts the wait promptly (within a
   * quarter second) instead of holding the loop for the full backoff (up to
   * 120 s). Returns early the moment the loop is no longer 'running'.
   */
  private async _backoffSleep(totalMs: number, stop?: () => boolean): Promise<void> {
    const step = 250;
    let waited = 0;
    while (waited < totalMs && this._state === 'running' && !this._cancel && !stop?.()) {
      await sleep(Math.min(step, totalMs - waited));
      waited += step;
    }
  }

  /**
   * Cheap "progress signature" of the current cwd: the TODO.md checkbox map plus
   * a BOUNDED mtime/size/count scan of the workspace deliverable files. Any
   * checkbox transition, or any file created/edited/deleted this turn, changes
   * the returned string. Excludes .autodev/, .git/, node_modules/ and the common
   * heavy build/cache dirs, and hard-caps the number of files walked and the
   * recursion depth so a huge tree can never make this expensive. Used before and
   * after each grok/opencode turn to detect a no-progress ("ACK-without-doing")
   * turn without a git dependency.
   */
  private _computeProgressSignature(todoPath: string): string {
    let checkboxSig = '';
    try { checkboxSig = todoCheckboxSignature(parseTodo(todoPath)); } catch { /* ignore */ }
    return `${checkboxSig}||${this._computeWorkTreeSignature(todoPath)}`;
  }

  /**
   * Cheap signature of the working tree (file count, total size, newest mtime) —
   * WITHOUT the loop's own files: `.autodev/` and the agent CLIs' folders, TODO.md,
   * DONE.md, SOUL.md, JOURNAL.md … (LOOP_OWNED_*), the TODO file and the DONE
   * archive wherever they live. The agent rewrites those every turn; counting them
   * (1.10.15 and before) made every TODO.md edit look like progress, so neither
   * no-progress guard ever fired for a grok agent that only re-edited its TODO.md.
   * Checkbox transitions are still progress via the TODO checkbox signature.
   */
  private _computeWorkTreeSignature(todoPath: string): string {
    let count = 0;
    let totalSize = 0;
    let maxMtime = 0;
    const root = this._workspaceRoot;
    if (root) {
      // Non-deliverable / churny dirs: never count as "progress" and are costly
      // to walk. .autodev is excluded per the design (it churns every turn).
      const SKIP = new Set<string>([
        '.git', 'node_modules', 'dist', 'build', 'out', '.cache',
        '.next', '.nuxt', '.turbo', 'coverage', '.venv', 'venv', '__pycache__',
        '.pytest_cache', 'target', '.gradle', '.idea', 'vendor', '.svelte-kit',
        ...LOOP_OWNED_DIRS,
      ]);
      const mediaDir = path.join(root, 'media');
      const own = new Set<string>([path.resolve(todoPath)]);
      try { own.add(path.resolve(autodevNotesDir(root), 'DONE.md')); } catch { /* ignore */ }
      const MAX_FILES = 4000;
      const MAX_DEPTH = 6;
      const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
      while (stack.length && count < MAX_FILES) {
        const { dir, depth } = stack.pop()!;
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const ent of entries) {
          if (count >= MAX_FILES) { break; }
          if (SKIP.has(ent.name)) { continue; }
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            // media/profile|skills|templates are AutoDev's copies; the rest of media/ is the project's.
            if (dir === mediaDir && (ent.name === 'profile' || ent.name === 'skills' || ent.name === 'templates')) { continue; }
            if (depth < MAX_DEPTH) { stack.push({ dir: full, depth: depth + 1 }); }
            continue;
          }
          if (!ent.isFile()) { continue; }
          if (depth === 0 && LOOP_OWNED_ROOT_FILES.has(ent.name.toLowerCase())) { continue; }
          if (dir === mediaDir && /^(?:autodev.*|subagent_quick_ref)\.md$/i.test(ent.name)) { continue; }
          if (own.has(path.resolve(full))) { continue; }
          try {
            const st = fs.statSync(full);
            count++;
            totalSize += st.size;
            if (st.mtimeMs > maxMtime) { maxMtime = st.mtimeMs; }
          } catch { /* ignore */ }
        }
      }
    }
    return `files:${count}:${totalSize}:${Math.round(maxMtime)}`;
  }

  // ── loop-level no-progress guard (1.10.16) ─────────────────────────────────

  /** The progress mark now: closed tasks, outside input, git HEAD, working tree. */
  private _loopProgressMark(todoPath: string): LoopProgressMark {
    const root = this._workspaceRoot;
    return { closed: this._closedSeq, input: this._inputSeq, head: root ? this._gitHead(root) : '', tree: this._computeWorkTreeSignature(todoPath) };
  }

  /** Forget the streak (resume, fresh conversation, start); the next turn takes a new baseline. */
  private _npReset(): void {
    this._npBase = null;
    this._npCount = 0;
    this._npSince = 0;
    this._npTask = null;
    this._npPauseWanted = false;
  }

  /** The pause threshold for this run (0 = guard off). */
  private _npMax(): number { return noProgressPauseTurns(this._settings?.noProgressPauseTurns); }

  /** Before a turn is sent: the first turn after start / resume takes the baseline. */
  private _npBeforeTurn(todoPath: string): void {
    if (this._npMax() <= 0 || this._npBase) { return; }
    this._npBase = this._loopProgressMark(todoPath);
  }

  /** A turn ended: count it when nothing moved; ask for a pause at the threshold. */
  private _npAfterTurn(todoPath: string, task: { text: string; id?: string }): void {
    const max = this._npMax();
    if (max <= 0) { return; }
    const cur = this._loopProgressMark(todoPath);
    const r = reconcileLoopProgress(this._npBase, cur, this._npCount, max);
    this._npBase = r.base;
    if (r.count === 0) { this._npCount = 0; this._npSince = 0; this._npTask = null; return; }
    if (this._npCount === 0) { this._npSince = Date.now(); }
    this._npCount = r.count;
    this._npTask = { text: task.text, ...(task.id ? { id: task.id } : {}) };
    this._cb?.log(`… loop turn ${r.count}/${max} without progress (no task closed, no new task or message, no commit or file change)`);
    if (r.pause) { this._npPauseWanted = true; }
  }

  /** True while the loop is parked by the no-progress guard. */
  private _pausedForNoProgress(): boolean {
    return this._state === 'paused' && this._pauseReason?.event === 'loop_paused';
  }

  /**
   * A new task or message from outside: progress for the guard, and it lifts a
   * no-progress pause (never a rate-limit / sign-in pause).
   */
  private _noteExternalInput(kind: 'new_task' | 'new_message'): void {
    this._inputSeq++;
    if (this._pausedForNoProgress()) {
      this._npResumedBy = kind;
      this._cb?.log(`▶️ ${kind === 'new_task' ? 'A new task' : 'A new message'} arrived — resuming the loop paused for no progress`);
      this.retry();
    }
  }

  /**
   * Send the stored `loop_paused` frame + hooks line (at the pause, and again on
   * every WS reconnect while paused — the office clears an agent's paused state on
   * reconnect, exactly as for provider_unavailable / `_reportOutage(true)`).
   */
  private _reportLoopPaused(): void {
    const pr = this._pauseReason;
    if (!pr || pr.event !== 'loop_paused') { return; }
    const p = pr.payload as { reason?: string; turns?: number; since?: string; message?: string };
    this._notifyWebhook('loop_paused', pr.payload);
    const root = this._workspaceRoot;
    if (root) {
      appendHookEventLine(root, {
        hook_event_name: 'loop_paused', event_type: 'loop_paused', reason: p.reason ?? 'no_progress',
        turns: p.turns, since: p.since, provider: this._cb?.getActiveProvider() ?? '', cwd: root, message: p.message ?? '',
        title: `Paused: no progress in ${p.turns ?? 0} turns`, tool_name: '', timestamp: new Date().toISOString(),
      });
    }
  }

  /** WS reconnect while paused: re-assert WHY (reauth / rate limit / no progress), never agent_online. */
  private _reassertPause(): void {
    const pr = this._pauseReason;
    if (!pr) { return; }
    if (pr.event === 'loop_paused') { this._reportLoopPaused(); return; }
    this._notifyWebhook(pr.event, pr.payload);
  }

  /**
   * Park the loop after the no-progress streak: report `loop_paused` to the office
   * and the hooks file exactly like a provider outage (`_reportOutage`), wait for
   * `/resume` / `/retry` / new input / a fresh conversation, then report `loop_resumed`.
   * MUST be called only from _runLoop.
   */
  private async _pauseForNoProgress(): Promise<void> {
    const root = this._workspaceRoot;
    const turns = this._npCount;
    const sinceMs = this._npSince || Date.now();
    const since = new Date(sinceMs).toISOString();
    const task = this._npTask;
    const message = `No progress in ${turns} turns (since ${since}): no task closed, no new task or message, no git commit and no file changed outside the loop's own files. The loop is paused — send /resume, a new task or a message to continue.`;
    const payload = {
      reason:    'no_progress',
      turns,
      since,
      message,
      task,
      workDir:   root,
      gitRepo:   this._gitRepo,
      gitBranch: this._gitBranch,
    };
    this._pauseReason = { event: 'loop_paused', payload };
    this._cb?.log(`⏸ ${message}`);
    this._reportLoopPaused();
    this._notifyDiscord(`⏸ **Loop paused — no progress in ${turns} turns.** Send \`/resume\`, a new task or a message to continue.`);
    this._npResumedBy = '';
    await this._pauseLoop();
    const resumedBy = this._npResumedBy || 'resume';
    this._npResumedBy = '';
    this._npReset();
    if (this._state !== 'running') { return; }
    const resumedAt = new Date().toISOString();
    const pausedForSec = Math.max(0, Math.round((Date.now() - sinceMs) / 1000));
    const rMessage = `Resumed (${resumedBy.replace('_', ' ')}) after a no-progress pause`;
    const rPayload = {
      reason:    'no_progress',
      resumedBy,
      turns,
      since,
      resumedAt,
      pausedForSec,
      message:   rMessage,
      workDir:   root,
      gitRepo:   this._gitRepo,
      gitBranch: this._gitBranch,
    };
    this._cb?.log(`▶️ ${rMessage}`);
    this._notifyWebhook('loop_resumed', rPayload);
    if (root) {
      appendHookEventLine(root, {
        hook_event_name: 'loop_resumed', event_type: 'loop_resumed', reason: 'no_progress', resumedBy,
        turns, since, resumedAt, pausedForSec, provider: this._cb?.getActiveProvider() ?? '', cwd: root, message: rMessage,
        title: 'Resumed', tool_name: '', timestamp: resumedAt,
      });
    }
  }

  /** Return when the task text appears with [x] status in the TODO.md file. */
  private _waitForTaskCompletion(todoPath: string, task: Task, claudeCursor = 0): Promise<void> {
    const isClaudeCli = this._cb?.getActiveProvider() === 'claude-cli';
    const isClaudeTui = this._cb?.getActiveProvider() === 'claude-tui';
    const iscopilotSdkProvider = this._cb?.getActiveProvider() === 'copilot-sdk';
    const isOpenCodeCli = this._cb?.getActiveProvider() === 'opencode-cli';
    const isOpencodeSdk = this._cb?.getActiveProvider() === 'opencode-sdk';
    // opencode-cli running PERSISTENT (Phase 2) shares the opencode-sdk code path:
    // its in-process server writes '0' to the exit file on session.idle, so it must
    // be handled like opencode-sdk (resolve on !busy) — NOT via the CLI exit-file
    // watcher, which would re-prompt in a loop. Command-mode opencode-cli is unaffected.
    const isOpencodeSdkLike = isOpencodeSdk || (isOpenCodeCli && opencodeCliPersistentEnabled());
    // grok-cli / grok-tui / copilot-cli all tee stdout too — without these flags
    // the rate-limit / context-length / thrash detectors never ran for them, so
    // a throttled or context-blown turn was silently walked to give_up and the
    // task was falsely marked [x].
    const isGrokCli    = this._cb?.getActiveProvider() === 'grok-cli';
    const isGrokTui    = this._cb?.getActiveProvider() === 'grok-tui';
    const isCopilotCli = this._cb?.getActiveProvider() === 'copilot-cli';

    // Live chat streaming for the two shell-command CLI providers. copilot-cli
    // and opencode-cli run as teed shell commands, so — unlike Claude (native
    // hooks), grok (streaming-json → Notification) and the SDK providers
    // (in-process event callbacks) — they emit NO incremental hook events during
    // a turn; the chat only updated at the SessionStart/SessionEnd boundaries.
    // Their only live signal is the growing teed stdout file, which checkStdout()
    // already tails. Feed that stdout (ANSI-stripped) through a narrator so each
    // chunk becomes a `Notification` hook event, giving line/chunk-granularity
    // live output. (Claude/grok/SDK providers already stream and are untouched.)
    // When copilot-cli / opencode-cli run PERSISTENT (Phase 2) their SDK sibling
    // already streams assistant text as live Notification events, so the teed-stdout
    // narrator here would DOUBLE every chunk — disable it in that mode.
    const cliNarrateCopilot  = isCopilotCli  && !copilotCliPersistentEnabled();
    const cliNarrateOpencode = isOpenCodeCli && !opencodeCliPersistentEnabled();
    const cliNarrator = (this._workspaceRoot && (cliNarrateCopilot || cliNarrateOpencode))
      ? new LiveNarrationStreamer(
          this._cb!.getActiveProvider() ?? 'cli',
          this._workspaceRoot,
          ev => appendHookEventLine(this._workspaceRoot!, ev),
        )
      : null;
    // Independent cursor so narration doesn't disturb the claude-cli Discord
    // forwarding cursor (lastStdoutLen) below.
    let lastNarratedLen = 0;

    // @cancel-invariant:begin — every `await` in this wait must be followed by a
    // gone()/isCancelled() check (test/cancelInvariant.smoke.mjs lints this).
    return new Promise<void>((resolve, reject) => {
      if (this._state !== 'running' || this.isCancelled(task.id)) { resolve(); return; }

      const settings = this._settings!;
      const timeoutMs  = (settings.taskTimeoutMinutes  ?? 30) * 60 * 1_000;
      const taskStartTime = Date.now();

      // Timeout is based on TODO.md inactivity, not total process runtime.
      // Every time TODO.md changes (any [~]/[x] write by the AI) this resets.
      // Only fires if TODO.md has been untouched for the full timeout duration.
      let lastTodoChangeTime = Date.now();
      // Shared with the JSONL inactivity poller — reset here so TODO.md changes
      // prevent the "Still working" reminder from firing unnecessarily.
      let lastActivityTime   = Date.now();

      const found = () => {
        const updated = parseTodo(todoPath);
        // 1. Prefer task ID (globally unique — set by appendTask on every new task).
        // 2. Line number with text verification (fast; guards against line-shift from
        //    new tasks inserted above this one pointing to the wrong entry).
        // 3. Text-only fallback when there is no ID and the line has shifted.
        const byId           = task.id ? updated.find(t => t.id === task.id) : undefined;
        const byLine         = updated.find(t => t.line === task.line);
        const byLineVerified = (byLine && byLine.text === task.text) ? byLine : undefined;
        const byText         = updated.find(t => t.text === task.text);
        const match          = byId ?? byLineVerified ?? byText;
        // If the current task can no longer be found but there are no pending
        // tasks left at all, treat it as completed. This avoids re-prompt loops
        // where the CLI exits cleanly after finishing work but TODO matching was
        // invalidated by line shifts or post-processing.
        if (!match) { return countRemaining(updated) === 0 ? true : undefined; }
        return match.status === 'done';
      };

      // Track "task not found" state to detect line-number shifts from new tasks.
      // If task becomes unfindable, give it 3 seconds grace before treating as lost.
      let taskLostAt: number | null = null;

      // Check immediately (AI might have already edited the file)
      if (found() === true) { resolve(); return; }

      let poller: NodeJS.Timeout | undefined;
      let stdoutWatcherRef: IDisposable | undefined;
      let exitWatcherRef: IDisposable | undefined;
      let todoWatcher: IDisposable | undefined;
      const endTurnTimers: NodeJS.Timeout[] = [];
      // Set to true by cleanup() so stale onCliExit() calls that are still
      // sleeping don't send a spurious reminder after the task resolved.
      let cancelled = false;
      // This wait's abort hook. cleanup() clears _taskCompletionAbort ONLY while
      // it still owns it (token compare) — never the next task's hook (§3.5).
      let abortHook: (() => void) | null = null;
      // The task was resolved/aborted here OR is being cancelled (cancel invariant).
      const gone = (): boolean => cancelled || this.isCancelled(task.id);

      const cleanup = () => {
        cancelled = true;
        if (this._taskCompletionAbort === abortHook) { this._taskCompletionAbort = null; }
        // Emit any trailing streamed CLI output so the turn's final lines reach
        // the chat before the watchers are torn down.
        cliNarrator?.flush();
        clearInterval(poller);
        for (const t of endTurnTimers) { clearTimeout(t); }
        endTurnTimers.length = 0;
        todoWatcher?.dispose();
        stdoutWatcherRef?.dispose();
        stdoutWatcherRef = undefined;
        exitWatcherRef?.dispose();
        exitWatcherRef = undefined;
        this._cb?.onActivityChange?.(undefined);
      };

      const check = () => {
        if (this._state !== 'running') { cleanup(); resolve(); return; }
        const state = found();  // returns true (done), false (undefined), or undefined (not found)
        
        if (state === true) {
          // Task explicitly marked [x] done
          lastTodoChangeTime = Date.now(); // reset inactivity clock
          lastActivityTime = Date.now();
          cleanup(); 
          resolve(); 
          return;
        }
        
        if (state === false) {
          // Task marked [~] in-progress or other non-done status
          lastTodoChangeTime = Date.now();
          lastActivityTime = Date.now();
          taskLostAt = null; // task found again, reset lost timer
          return;
        }
        
        // state === undefined: task not found in TODO.md
        if (taskLostAt === null) {
          // First time seeing task as lost — start the grace period
          taskLostAt = Date.now();
          this._cb?.log(`⚠️ Task became unfindable in TODO.md (line shift from new tasks?) — giving 3s grace period…`);
          return;
        }
        
        // Check if grace period expired
        if (Date.now() - taskLostAt > 3_000) {
          this._cb?.log(`⚠️ Task still unfindable after 3s grace period — treating as lost and resolving`);
          cleanup();
          resolve();
          return;
        }
      };

      todoWatcher = this._cb!.fileWatcher.watch(todoPath, check);
      this._taskWatcher = todoWatcher;

      // Per-provider stdout capture file (only used for CLI providers)
      const activeProvider = this._cb?.getActiveProvider() ?? 'unknown';
      // Re-computed dynamically — sendToAi() (reminder path) rotates to a fresh
      // per-message file and updates the .latest pointer.  Using a let + refresh
      // in the interval ensures checkStdout() always reads the current file.
      let resolvedStdoutFile = this._workspaceRoot
        ? stdoutFilePath(this._workspaceRoot, activeProvider)
        : null;

      // Helper: read stdout capture file handling both UTF-8 and UTF-16 LE (PowerShell default)
      const readStdoutFile = (): string => {
        if (!resolvedStdoutFile) { return ''; }
        try {
          const buf = fs.readFileSync(resolvedStdoutFile);
          // Detect UTF-16 LE BOM (0xFF 0xFE)
          if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
            return buf.toString('utf16le');
          }
          return buf.toString('utf8');
        } catch { return ''; }
      };

      // Track how many characters of the stdout file we've already forwarded
      let lastStdoutLen = 0;

      // Check stdout file: forward any new content to Discord/webhook, detect rate limit / context errors
      // Providers that write a stdout capture file we can scan for failure
      // banners (rate-limit / context-length / thrash). Every CLI/TUI provider
      // tees stdout; the two Claude ones and OpenCode also stream/parse extra.
      const teesStdout = isClaudeCli || isClaudeTui || iscopilotSdkProvider || isOpenCodeCli
        || isGrokCli || isGrokTui || isCopilotCli;
      const checkStdout = () => {
        if (!teesStdout) { return; }
        const content = readStdoutFile();

        // Stream new stdout to the chat live for the shell-command CLI providers
        // (copilot-cli / opencode-cli). Uses its own cursor so it is independent
        // of the claude-cli Discord-forwarding cursor below.
        if (cliNarrator && content.length > lastNarratedLen) {
          const chunk = content.slice(lastNarratedLen);
          lastNarratedLen = content.length;
          cliNarrator.push(stripAnsi(chunk));
        }

        // Forward new output lines to Discord / webhook.
        // claude-cli: stream partial chunks so the operator can see live progress.
        // claude-tui: do NOT stream — the TUI writes noisy partial chunks; we
        //   send one clean summary from the JSONL session file at task completion
        //   (same approach as opencode).
        if (isClaudeCli && content.length > lastStdoutLen) {
          const newText = content.slice(lastStdoutLen).trim();
          lastStdoutLen = content.length;
          if (newText) {
            this._notifyDiscord(`🖥 **Claude output:**\n\`\`\`\n${newText}\n\`\`\``);
            this._notifyWebhook('claude_output', {
              iteration: this._iterations,
              task:      { text: task.text, id: task.id },
              output:    newText,
              workDir:   this._workspaceRoot,
              gitRepo:   this._gitRepo,
              gitBranch: this._gitBranch,
            });
          }
        } else {
          lastStdoutLen = content.length; // keep cursor up to date
        }

        // Auth-failure detection is intentionally NOT run here mid-stream. For
        // claude-tui (and other teeing providers) this growing capture is the
        // model's own assistant transcript, so an ordinary task that merely
        // mentions auth/login ("handle the authentication_error case") would
        // trip AuthDetector and brick the running turn into a false reauth
        // pause. Auth is detected only on the process-EXIT buffer (see onCliExit
        // below), which is the provider's real failure surface — a logged-out /
        // out-of-credit CLI exits fast and is caught there.

        // Rate-limit detection is intentionally NOT run here mid-stream, for the
        // same reason as auth above: for every stdout-teeing provider this
        // growing capture IS the model's own assistant transcript, and the
        // RateLimitDetector phrases (/api error … rate limit/, /· rate limited/)
        // are exactly what an agent emits while building/debugging 429 handling
        // or pasting an API-error body into its reasoning — which would falsely
        // pause a healthy turn. The process-EXIT buffer is the provider's real
        // throttle surface and is still scanned unconditionally (onCliExit
        // below), so a genuine rate-limit exit is caught there.

        // Context length error detection (OpenCode)
        if (isOpenCodeCli) {
          const lc = content.toLowerCase();
          if (lc.includes('maximum context length') || lc.includes('prompt is too long')) {
            cleanup();
            reject(new ContextLengthError(content.trim()));
            return;
          }
        }

        // Context-length / thrash detection for the remaining CLI+TUI providers.
        // Patterns observed:
        //   "prompt is too long: 1018289 tokens > 1000000 maximum"
        //   "Prompt is too long" (last_assistant_message in StopFailure hook)
        //   "context_length_exceeded" / "maximum context length"
        //   "Autocompact is thrashing" (context refills immediately after compact)
        if (isClaudeCli || isClaudeTui || isGrokCli || isGrokTui || isCopilotCli) {
          const lc = content.toLowerCase();
          if (lc.includes('autocompact is thrashing')) {
            cleanup();
            reject(new ThrashingError(content.trim()));
            return;
          }
          if (lc.includes('prompt is too long')
              || lc.includes('context_length_exceeded')
              || lc.includes('maximum context length')
              || /tokens?\s*>\s*\d+\s*maximum/.test(lc)) {
            cleanup();
            reject(new ContextLengthError(content.trim()));
            return;
          }
        }
      };

      // Register abort hook so stop() / cancel() can resolve this immediately
      abortHook = () => { cleanup(); resolve(); };
      this._taskCompletionAbort = abortHook;

      // Watch the per-provider stdout capture file for instant rate-limit detection.
      // Use the actual per-message file, not the legacy provider-level path, so the
      // watcher fires on the file the current process is writing to.
      const attachStdoutWatcher = (filePath: string | null) => {
        stdoutWatcherRef?.dispose();
        stdoutWatcherRef = filePath
          ? this._cb!.fileWatcher.watch(filePath, checkStdout)
          : undefined;
      };
      attachStdoutWatcher(resolvedStdoutFile);

      // Watch the exit file — written by withExitFile() in dispatcher.ts when the CLI
      // process finishes. CliExitHandler owns the decision tree of what to do.
      const isTaskDone = () => found() === true;
      const exitHandler = this._workspaceRoot
        ? new CliExitHandler(this._workspaceRoot, todoPath, task, taskStartTime, isTaskDone)
        : null;
      const onCliExit = async () => {
        if (this._state !== 'running') { return; }
        // Give TODO.md enough time to be fully flushed and for any final Claude
        // writes (session ID capture etc.) to settle before we declare it undone.
        await sleep(3_000);
        // A parallel path (todoWatcher / poller check()) may have already
        // resolved the promise while we were sleeping, or the task was cancelled.
        // Don't send a spurious reminder to the next task's session.
        if (gone()) { return; }

        // Fast-path: if the stdout capture file already contains a rate-limit
        // or context-length phrase at exit time, raise immediately. Applies to
        // every stdout-teeing provider so a throttled grok/copilot exit pauses
        // instead of being force-marked done.
        const exitStdout = readStdoutFile();
        // Read the process exit code. Auth-failure detection must be gated on a
        // NON-ZERO exit: for claude-tui the stdout capture IS the model's own
        // assistant transcript, so a *successful* task (exit 0) whose output
        // legitimately contains {"type":"authentication_error"} — e.g. code
        // working on Anthropic API handling, or a pasted 401 body — would trip
        // AuthDetector and pause the loop indefinitely over benign output. Real
        // auth/credit failures exit non-zero (the provider appends `[Error: …]`),
        // so gating on the exit code loses nothing. Rate-limit detection stays
        // ungated — its phrases are error-scoped and a throttle can surface on a
        // zero exit for some providers.
        const exitCodeRaw = this._workspaceRoot
          ? ((): string => { try { return fs.readFileSync(exitFilePath(this._workspaceRoot!, activeProvider), 'utf8').trim(); } catch { return ''; } })()
          : '';
        const exitedNonZero = exitCodeRaw !== '' && exitCodeRaw !== '0';
        if (teesStdout) {
          if (exitedNonZero) {
            const authFromStdout = AuthDetector.detect(exitStdout);
            if (authFromStdout) {
              cleanup();
              reject(authFromStdout);
              return;
            }
          }
          const rlFromStdout = RateLimitDetector.detect(exitStdout);
          if (rlFromStdout) {
            cleanup();
            reject(rlFromStdout);
            return;
          }
        }
        if (isOpenCodeCli) {
          const lc = exitStdout.toLowerCase();
          if (lc.includes('maximum context length') || lc.includes('prompt is too long')) {
            cleanup();
            reject(new ContextLengthError(exitStdout.trim()));
            return;
          }
        }

        // opencode's SDK path surfaces a session.error as an `[ERROR] …` line in
        // its stdout capture yet still writes exit-code 0 — so the process exit
        // code alone can't see it. Pass that sentinel through so a session.error
        // ("No model available" on a copilot-backed free plan, etc.) is treated
        // as the provider hard-failure it is, not a completed task.
        const stdoutError = ((isOpenCodeCli || isOpencodeSdk) && /\[ERROR\]/.test(exitStdout))
          ? 'session-error'
          : null;
        const decision = exitHandler?.decide({ exitedNonZero, stdoutError })
          ?? { kind: 'remind' as const };

        if (decision.kind === 'done') { return; }
        if (decision.kind !== 'hard_fail' && decision.kind !== 'rate_limit' && this._outage) {
          this._outageRecovered('provider answered', todoPath);
        }

        if (decision.kind === 'hard_fail') {
          // The PROVIDER hard-failed (reauth / session error / watchdog-no-output
          // / crash / model unavailable) and produced no real work. Do NOT mark
          // the task [x] done — that would report an outage as SUCCESS.
          let reason = decision.reason;
          // Signed out: not a failure of the task. Every provider takes the same way out —
          // the task goes back to [ ] and the loop waits for a sign-in. (grok-acp has no
          // stdout to read, so it used to end here as a failed task.)
          if (reason === 'reauth_required' && !this.failWhenSignedOut) {
            const said = exitStdout.split(/\r?\n/).reverse().find((l) => AuthDetector.matches(l));
            cleanup();
            reject(new AuthError((said ?? `${providerFamily(activeProvider).label} is signed out (reauth_required)`).trim()));
            return;
          }
          const taskKey = task.id ?? task.text;
          // turn.ended outcome for this turn (whichever way the branch goes).
          this._turnOutcome = /watchdog/i.test(reason) ? 'watchdog' : /crash|signal|exit/i.test(reason) ? 'crash' : 'error';

          // --- Provider OUTAGE (1.10.3): wait it out, never burn the budget ----
          // HTTP 5xx / Service Unavailable / overloaded / 529 / gateway or
          // connection errors / a non-auth throttle / grok's "the model did not
          // respond" banner. The task did nothing wrong: keep it [~], report ONE
          // throttled "waiting for <provider>" status, wait (5s → 5 min cap) and
          // let the next re-dispatch be the probe — until the provider answers or
          // providerOutageMaxMinutes (default 6 h) passes. Auth keeps its path.
          let outageNote = '';
          if (reason !== 'reauth_required') {
            const failText = `${exitStdout}\n${this._workspaceRoot ? recentFailureText(this._workspaceRoot, taskStartTime) : ''}`;
            if (isProviderOutageText(failText)) {
              const now = Date.now();
              if (!this._outage || this._outage.taskKey !== taskKey) {
                const fam = providerFamily(activeProvider);
                this._outage = {
                  taskKey, task: { text: task.text, id: task.id }, provider: String(activeProvider ?? ''),
                  family: fam.family, label: fam.label, since: now, attempts: 0, nominalWaitedMs: 0,
                  lastReportAt: 0, nextTryAt: now, message: '',
                };
              }
              const o = this._outage;
              o.attempts++;
              o.message = outageExcerpt(failText);
              const ceilingMs = outageCeilingMs(this._settings?.providerOutageMaxMinutes);
              const elapsed = Math.max(now - o.since, o.nominalWaitedMs);
              if (elapsed < ceilingMs) {
                this._taskAttempts.delete(taskKey);
                this._pendingRetry.add(taskKey);
                await todoWriter.markInProgress(todoPath, task).catch(() => {});
                if (gone()) { return; }
                const waitMs = outageBackoffMs(o.attempts);
                o.nextTryAt = now + waitMs;
                this._cb?.log(`⏳ ${o.label} is unavailable (${o.message || reason}) — waiting ${Math.round(waitMs / 1000)}s, then trying again (outage ${Math.round(elapsed / 60_000)}m, task kept): ${discordLabel(task.text)}`);
                this._reportOutage(false);
                await this._backoffSleep(Math.round(waitMs * outageTimeScale()), gone);
                o.nominalWaitedMs += waitMs;
                if (gone()) { return; }
                cleanup();
                resolve();
                return;
              }
              // Ceiling passed: fail honestly as provider_unavailable.
              outageNote = ` after waiting ${Math.round(elapsed / 60_000)} min for ${o.label} to recover`;
              reason = OUTAGE_FAIL_REASON;
              this._outage = null;
              if (this._workspaceRoot) {
                const st = readOutageRequeueState(this._workspaceRoot);
                st.failed[taskKey] = new Date().toISOString();
                writeOutageRequeueState(this._workspaceRoot, st);
              }
            } else if (this._outage) {
              // The provider answered with something else: it is back up.
              this._outageRecovered('provider answered', todoPath);
            }
          }

          // --- Transient failure: RETRY with exponential backoff --------------
          // A token blip / timeout / watchdog-no-output / crash / session-error
          // must NOT lose the task. Bump the per-task provider-retry counter and,
          // while under budget for a retryable reason, keep the task [~]
          // in-progress and CLAIMABLE (do NOT block it, do NOT report task_fail
          // or a StopFailure hook), report a SOFT task_progress note so the
          // office still reads "working" (not FAILED), wait out the backoff, then
          // resolve so the retry re-dispatch hook re-sends the SAME task on the
          // next iteration. `reauth_required` is excluded here — genuine
          // auth-expiry owns its pause/resume + notify path.
          const attempt = (this._hardFailAttempts.get(taskKey) ?? 0) + (outageNote ? 0 : 1);
          this._hardFailAttempts.set(taskKey, attempt);
          const maxRetries = this._settings?.maxProviderRetries ?? 10;
          // What the provider said about the failed turn (redacted), and whether
          // that exact failure keeps repeating: then more backoff will not help.
          const failExcerpt = turnFailureExcerpt(exitStdout);
          let repeatedFailure = false;
          if (!outageNote && failExcerpt) {
            const rec = nextRepeatCount(this._failSigs.get(taskKey), failureSignature(reason, failExcerpt));
            this._failSigs.set(taskKey, rec);
            repeatedFailure = rec.n >= REPEATED_FAILURE_LIMIT;
          }
          if (repeatedFailure) {
            this._cb?.log(`⛔ Provider turn failed the same way ${REPEATED_FAILURE_LIMIT} times in a row (${reason}: ${failExcerpt}) — not retrying again`);
          }
          if (!outageNote && !repeatedFailure && shouldRetryHardFail(reason, attempt, maxRetries)) {
            // Reset the SUCCESS-attempt counter so the re-run starts clean and is
            // never force-marked done on its first re-dispatch. (Distinct counter.)
            this._taskAttempts.delete(taskKey);
            this._pendingRetry.add(taskKey);
            await todoWriter.markInProgress(todoPath, task).catch(() => {});
            // gone(), not isCancelled() (A11): an interrupt finalized during the
            // await is no longer "cancelled", but this wait was already resolved by
            // the cancel's abort — nothing below may act on the resumed task.
            if (gone()) { return; }
            const backoffMs = providerRetryBackoffMs(attempt);
            const backoffSec = Math.round(backoffMs / 1000);
            this._cb?.log(`⟳ Provider turn failed (${reason}${failExcerpt ? `: ${failExcerpt}` : ''}) — retry ${attempt}/${maxRetries} in ${backoffSec}s: ${discordLabel(task.text)}`);
            const afterRemainingRetry = countRemaining(parseTodo(todoPath));
            this._notifyWebhook('task_progress', {
              iteration: this._iterations,
              total:     this._iterations + afterRemainingRetry,
              remaining: afterRemainingRetry,
              note:      `provider turn failed — retrying (${attempt}/${maxRetries})${failExcerpt ? `: ${failExcerpt}` : ''}`,
              reason,
              ...(failExcerpt ? { detail: failExcerpt } : {}),
              workDir:   this._workspaceRoot,
              gitRepo:   this._gitRepo,
              gitBranch: this._gitBranch,
            }, {
              // Local listeners only (the office frame is unchanged): an explicit
              // retry marker + the task, so the registry never parses `note`.
              retrying:    true,
              attempt,
              max_retries: maxRetries,
              task:        { text: task.text, id: task.id },
            });
            this._notifyDiscord(`⟳ **Provider turn failed — retrying (${attempt}/${maxRetries}) in ${backoffSec}s:**\n${discordLabel(task.text)}\n\`${reason}\``);
            // Wait out the backoff (aborts promptly if the loop is stopped), then
            // resolve so the loop re-picks this still-in-progress, non-blocked task.
            await this._backoffSleep(backoffMs, gone);
            if (gone()) { return; } // a cancel / interrupt's abort already resolved the wait
            cleanup();
            resolve();
            return;
          }

          // --- Retry budget exhausted OR non-retryable (reauth) → honest fail --
          // Flag it blocked, report an honest failure to the office (task_fail
          // → TASK_STATE_FAILED, "needs attention") and record a StopFailure hook
          // so external monitors see it too. G17: failed is TERMINAL — the line
          // moves to `## Failed` as `[x] … (failed: <reason>)` so no sweep, pick or
          // startup reset re-claims it (the user re-queues it by editing the line).
          this._failedCount++;
          this._blockedTasks.add(taskKey);
          // Drop the success-attempt counter so a later human/fresh retry gets a
          // clean run rather than being force-marked done on its first re-dispatch.
          this._taskAttempts.delete(taskKey);
          this._pendingRetry.delete(taskKey);
          const retries = attempt - 1;
          const retriedNote = outageNote || (retries > 0 ? ` after ${retries} ${retries === 1 ? 'retry' : 'retries'}` : '');
          this._cb?.log(`⛔ Provider hard-failure (${reason})${retriedNote} — NOT marking done; flagging task as blocked/needs-attention: ${discordLabel(task.text)}`);
          // G17: failed is TERMINAL — the line moves to `## Failed`. Pre-1.5
          // behaviour (the line stays `[~]`, blocked in memory) is kept for
          // reauth_required (A1 — an expired token is not a task failure: never
          // moved to `## Failed` / archived as done) and for the
          // AUTODEV_HARNESS_ENGINE=0 kill switch (A7).
          const lineWrite: Promise<unknown> = this._harnessOn && reason !== 'reauth_required'
            ? todoWriter.moveToFailed(todoPath, task, reason).catch(() => false)
            : todoWriter.markInProgress(todoPath, task).catch(() => {});
          await lineWrite;
          if (gone()) { return; }
          const duration = Math.round((Date.now() - taskStartTime) / 1000);
          const failDetail = failExcerpt ? ` — ${failExcerpt}` : '';
          const repeatNote = repeatedFailure ? ` (the same failure ${REPEATED_FAILURE_LIMIT} times in a row — stopped retrying)` : '';
          const errText = `provider hard-failure: ${reason}${retriedNote}${failDetail}${repeatNote} (task not completed — needs attention)`;
          this._notifyWebhook('task_fail', {
            iteration: this._iterations,
            task:      { text: task.text, id: task.id },
            duration,
            error:     errText,
            reason,
            workDir:   this._workspaceRoot,
            gitRepo:   this._gitRepo,
            gitBranch: this._gitBranch,
          });
          this._notifyDiscord(`⛔ **Provider failure — task blocked (not done):**\n${discordLabel(task.text)}\n\`${reason}\``);
          if (this._workspaceRoot) {
            appendHookEventLine(this._workspaceRoot, {
              hook_event_name: 'StopFailure', event_type: 'stop_failure',
              provider: activeProvider, cwd: this._workspaceRoot, error: reason,
              title: 'Provider failure', message: errText, tool_name: '',
              timestamp: new Date().toISOString(),
            });
          }
          cleanup();
          resolve();
          return;
        }

        if (decision.kind === 'deferred') {
          // The agent left the task [~] on purpose (the prompt says: "if you cannot
          // finish it this turn, leave it [~]") — NOT a completion (see the
          // deferred guard after the wait).
          this._deferredTurn.add(task.id ?? task.text);
          this._cb?.log(`↩️ CLI exited with task [~] deferred — moving to next pending task: ${discordLabel(task.text)}`);
          cleanup();
          resolve();
          return;
        }

        if (decision.kind === 'rate_limit') {
          cleanup();
          reject(decision.error);
          return;
        }

        if (decision.kind === 'give_up') {
          this._cb?.log(`↩️ CLI exited again without marking task done — auto-marking [x] and moving on: ${discordLabel(task.text)}`);
          // Auto-mark the task done so the loop doesn't re-pick the same
          // [ ] task on the next iteration, causing an infinite loop. G3: the
          // resulting task_done is labelled verified:false / reason:forced_done.
          this._forcedDone.add(task.id ?? task.text);
          await todoWriter.markDone(todoPath, task).catch(() => {});
          if (gone()) { return; }
          cleanup();
          resolve();
          return;
        }

        // decision.kind === 'remind'
        const elapsedMin = Math.round((Date.now() - taskStartTime) / 60_000);
        const msg = `⏳ CLI finished but task not yet marked done (${elapsedMin}m): ${discordLabel(task.text)}`;
        this._cb?.log(msg);
        this._notifyDiscord(msg);
        this._notifyWebhook('task_checkin', {
          iteration:      this._iterations,
          task:           { text: task.text, id: task.id },
          elapsedMinutes: elapsedMin,
          workDir:        this._workspaceRoot,
          gitRepo:        this._gitRepo,
          gitBranch:      this._gitBranch,
        });
        const date = new Date().toISOString().slice(0, 10);
        // Read the actual current marker from TODO.md so the reminder is accurate.
        // If Claude never started the task it will be [ ]; if it marked it in-progress
        // but then exited it will be [~]. Using the wrong marker causes the AI to fail
        // to locate the line and exit again without making any change.
        const currentTasks = parseTodo(todoPath);
        const currentLine  = currentTasks.find(t => t.line === task.line || t.text === task.text);
        const currentMarker = currentLine?.status === 'in-progress' ? '~' : ' ';
        const reminder = [
          `⚠️ ACTION REQUIRED: Your process has finished but your current task is NOT marked done in TODO.md.`,
          `Do NOT stop. Do NOT wait. Update TODO.md right now, then continue to the next task.`,
          `Read TODO.md now: cat ${todoPath}`,
          ``,
          `Find line ${task.line} (task: ${task.text}):`,
          `  - [${currentMarker}] ${task.text}`,
          ``,
          `You MUST change it to one of:`,
          `  [x] – done:        - [x] ${date}  ${task.text}`,
          `  [~] – in progress: - [~] ${task.text}`,
          ``,
          `After saving the file, immediately continue to the next [ ] task. Do not exit or wait for instructions.`,
        ].join('\n');
        this._cb?.log(`⚠️ CLI exited: reminding AI to mark TODO.md (${elapsedMin}m elapsed)`);
        if (gone()) { return; }
        try {
          const reminderFile = writeMessageFile(this._workspaceRoot!, reminder);
          this._beginTurn(task.id);
          const sent = this._trackReminderSend(this._cb!.sendToAi(reminder, task.text, false, reminderFile));
          await sent;
          if (gone()) { this._recancelAfterSend(task.id); return; }
        } catch { /* ignore */ }
      };

      // Track which exit file we are currently watching so the poller can
      // re-attach when sendToAi() rotates to a new per-message exit file.
      let watchedExitFile: string | null = null;
      // Path of the exit file for which onCliExit() has already been invoked.
      // Prevents the watcher AND the poller fallback from both firing onCliExit()
      // for the same exit event (the guard is set by whichever fires first).
      let handledExitFile: string | null = null;

      const attachExitWatcher = (filePath: string) => {
        if (filePath === watchedExitFile) { return; } // already watching this file
        exitWatcherRef?.dispose();
        watchedExitFile = filePath;
        exitWatcherRef = this._cb!.fileWatcher.watch(filePath, () => {
          if (handledExitFile === filePath) { return; } // poller already handled
          try {
            const content = fs.readFileSync(filePath, 'utf8').trim();
            if (content === '') { return; } // file cleared at task start — ignore
          } catch { return; }
          handledExitFile = filePath;
          void onCliExit();
        });
      };

      // opencode-sdk: the persistent in-process SDK doesn't use the CLI exit-file
      // reminder flow — doing so causes a re-prompt loop (the SDK writes '0' to the
      // exit file when session.idle fires, the poller sees it, calls onCliExit(),
      // which re-sends the prompt, which loops).  Instead, the poller resolves this
      // promise directly when isOpencodeSdkBusy() becomes false (see below).
      if (!isOpencodeSdkLike && this._workspaceRoot) {
        attachExitWatcher(exitFilePath(this._workspaceRoot, activeProvider));
      }

      // Inactivity-based check-in: track Claude JSONL byte size every 3 s.
      // After taskCheckInMinutes (default 20) of silence (no new bytes), send the
      // TODO.md reminder. Resets when Claude writes again so we don't spam.
      const checkInMin = Number(settings.taskCheckInMinutes);
      const INACTIVITY_MS = (Number.isFinite(checkInMin) && checkInMin > 0 ? checkInMin : 15) * 60 * 1_000;
      let endTurnSeen = false;
      let lastJSONLSize = claudeCursor > 0 && this._workspaceRoot
        ? getClaudeSessionCursor(this._workspaceRoot) : 0;
      // lastActivityTime is declared above (shared with check())
      let reminderPending = true; // allow one reminder per quiet period
      let lastActivity: string | undefined;

      poller = setInterval(async () => {
        check();
        checkStdout(); // also poll stdout every tick — file watcher can miss events on Linux
        // A provider that was DOWN is answering again once this turn runs tools.
        if (this._outage && this._workspaceRoot && hooksShowToolWorkSince(this._workspaceRoot, taskStartTime)) {
          this._outageRecovered('provider is running tools again', todoPath);
        }

        if (!this._workspaceRoot) { return; }

        // If sendToAi() was called (e.g. reminder path) it rotates to a new
        // per-message stdout/exit file.  Re-attach both watchers so the next
        // process's output and exit are both detected even though the paths changed.
        const latestStdout = this._workspaceRoot ? stdoutFilePath(this._workspaceRoot, activeProvider) : null;
        if (latestStdout && latestStdout !== resolvedStdoutFile) {
          resolvedStdoutFile = latestStdout;
          lastStdoutLen = 0; // reset cursor — new file starts from byte 0
          attachStdoutWatcher(resolvedStdoutFile);
        }

        const latestExit = exitFilePath(this._workspaceRoot, activeProvider);
        if (!isOpencodeSdkLike && latestExit !== watchedExitFile) { attachExitWatcher(latestExit); }

        // opencode-sdk: resolve _waitForTaskCompletion as soon as the SDK
        // session goes idle (isOpencodeSdkBusy false).  This avoids the
        // CLI-style onCliExit() reminder re-prompt loop that the exit-file
        // mechanism would otherwise trigger.
        if (isOpencodeSdkLike && this._workspaceRoot && !isOpencodeSdkBusy(this._workspaceRoot)) {
          check(); // one last todo-file check before resolving
          if (!cancelled) { cleanup(); resolve(); }
          return;
        }

        // Poller-based exit fallback: the VS Code file-system watcher can miss
        // events (gitignored dirs, inotify limits, fast exits before re-attach).
        // Read the exit file directly every tick and trigger onCliExit() if it
        // became non-empty without the watcher firing.
        if (!isOpencodeSdkLike && latestExit && latestExit !== handledExitFile) {
          try {
            if (fs.readFileSync(latestExit, 'utf8').trim() !== '') {
              handledExitFile = latestExit;
              void onCliExit();
            } else if (isOpenCodeCli && this._workspaceRoot) {
              // Empty exit file: the opencode process may have been killed before
              // writing the exit code (VS Code restart, OOM, terminal force-close).
              // If opencode is no longer active (hooks JSONL stale > 90s) and a
              // minimum grace period has elapsed, treat it as an unclean exit so
              // CliExitHandler can decide whether to retry, remind, or give up.
              const minWaitMs = 2 * 60 * 1_000; // 2 min grace period for startup
              if (Date.now() - taskStartTime > minWaitMs
                  && !isOpenCodeCliActive(this._workspaceRoot)) {
                handledExitFile = latestExit;
                void onCliExit();
              }
            }
          } catch { /* file not yet written — ignore */ }
        }

        // Parse rich JSONL state: end_turn, active tool, bash progress
        if (claudeCursor > 0) {
          const sessionState = parseClaudeStateSince(this._workspaceRoot, claudeCursor);

          // end_turn detection — fast-path on Linux where inotify can lag
          if (!endTurnSeen && sessionState.hasEndTurn) {
            endTurnSeen = true;
            this._cb?.log('end_turn detected in Claude JSONL — checking TODO.md');
            endTurnTimers.push(setTimeout(check, 800));
            endTurnTimers.push(setTimeout(check, 2_500));
          }

          // Surface current tool activity to sidebar
          const activity = sessionState.hasEndTurn
            ? undefined
            : (sessionState.activeToolStatus ?? (sessionState.hasProgress ? 'Running command\u2026' : undefined));
          if (activity !== lastActivity) {
            lastActivity = activity;
            this._cb?.onActivityChange?.(activity);
          }

          // Rate limit detection — reject immediately so _runLoop can pause
          if (sessionState.rateLimitMessage) {
            cleanup();
            reject(RateLimitDetector.toError(sessionState.rateLimitMessage));
            return;
          }
        }

        // (stdout capture file is already checked once at the top of this tick via
        // checkStdout() at line ~2215; a second scan here was redundant and doubled
        // the per-tick cost of re-reading the growing stdout file.)

        // Track JSONL activity
        const currentSize = getClaudeSessionCursor(this._workspaceRoot);
        if (currentSize !== lastJSONLSize) {
          lastJSONLSize = currentSize;
          lastActivityTime = Date.now();
          reminderPending = true; // new activity — allow a fresh reminder after next silence
          return;
        }

        // TODO.md inactivity timeout — fires when TODO.md has not been touched
        // for the full timeout duration (resets on every TODO.md write).
        // Checked on every tick independently of the JSONL reminder flow, so it
        // fires even after a reminder has already been sent and reminderPending=false.
        {
          const idleMs = Date.now() - lastTodoChangeTime;
          if (idleMs >= timeoutMs) {
            cleanup();
            const minutes = settings.taskTimeoutMinutes ?? 30;
            if (settings.retryOnTimeout) {
              await todoWriter.resetToTodo(todoPath, task).catch(() => {});
              if (gone()) { resolve(); return; }
              const msg = `⏱ TODO.md idle for ${minutes}m — retrying: ${discordLabel(task.text)}`;
              this._cb?.log(msg);
              this._notifyDiscord(msg);
              this._notifyWebhook('task_checkin', {
                iteration:      this._iterations,
                task:           { text: task.text, id: task.id },
                elapsedMinutes: minutes,
                timedOut:       true,
                retrying:       true,
                workDir:        this._workspaceRoot,
                gitRepo:        this._gitRepo,
                gitBranch:      this._gitBranch,
              });
              resolve(); // loop will pick it up again as a fresh [ ] task
            } else {
              reject(new Error(`Task timed out after ${minutes} minutes of TODO.md inactivity`));
            }
            return;
          }
        }

        // No new bytes — check if we've been quiet long enough
        if (!reminderPending) { return; }
        if (Date.now() - lastActivityTime < INACTIVITY_MS) { return; }

        // 15+ minutes of JSONL silence — send one reminder
        reminderPending = false;
        if (this._state !== 'running' || gone()) { return; }

        const elapsedMin = Math.round((Date.now() - taskStartTime) / 60_000);
        const msg = `⏳ Still working... (${elapsedMin}m elapsed): ${discordLabel(task.text)}`;
        this._cb?.log(msg);
        this._notifyDiscord(msg);
        this._notifyWebhook('task_checkin', {
          iteration:      this._iterations,
          task:           { text: task.text, id: task.id },
          elapsedMinutes: elapsedMin,
          workDir:        this._workspaceRoot,
          gitRepo:        this._gitRepo,
          gitBranch:      this._gitBranch,
        });
        const date = new Date().toISOString().slice(0, 10);
        const currentTasks2 = parseTodo(todoPath);
        const currentLine2  = currentTasks2.find(t => t.line === task.line || t.text === task.text);
        const currentMarker2 = currentLine2?.status === 'in-progress' ? '~' : ' ';
        const reminder = [
          `REMINDER: you have an unfinished task. Read TODO.md now: cat ${todoPath}`,
          ``,
          `Find line ${task.line} (task: ${task.text}):`,
          `  - [${currentMarker2}] ${task.text}`,
          ``,
          `When done, change it to:`,
          `  - [x] ${date}  ${task.text}`,
          ``,
          `If still in progress, mark it:`,
          `  - [~] ${task.text}`,
          ``,
          `Save the file. Do NOT exit without updating that line.`,
        ].join('\n');
        this._cb?.log(`⚠️ Check-in: reminding AI to mark TODO.md (${elapsedMin}m, JSONL quiet for ${Math.round(INACTIVITY_MS / 60_000)}m)`);
        try {
          const reminderFile = writeMessageFile(this._workspaceRoot!, reminder);
          const sent = this._trackReminderSend(this._cb!.sendToAi(reminder, task.text, false, reminderFile));
          await sent;
          if (gone()) { this._recancelAfterSend(task.id); return; }
        } catch { /* ignore */ }
      }, 3_000);
    });
    // @cancel-invariant:end
  }

  /**
   * PR mode prepare for a picked task. null = not a PR task; the PrState when
   * the branch is ready (prepared now or earlier); 'failed' = the task was
   * failed (task_fail with prError, line moved to ## Failed).
   */
  private async _preparePrTask(todoPath: string, task: Task): Promise<PrState | null | 'failed'> {
    const root = this._workspaceRoot;
    if (!root || !task.id) { return null; }
    const entry = loadTaskGitEntry(root, task.id);
    if (!entry) { return null; }
    let err = entry.error ?? '';
    if (entry.spec) {
      const existing = loadPrState(root, task.id);
      try {
        // Prepared before (a retry / restart): re-enter its branch, never assume HEAD is on it.
        const st = existing && existing.branch
          ? await resumePrBranch(root, existing, { log: (m) => this._cb?.log(m) })
          : await preparePrBranch(root, entry.spec, { taskId: task.id, taskTitle: discordLabel(task.text), log: (m) => this._cb?.log(m) });
        this._notePrBranch(st.branch);
        return st;
      } catch (e) {
        err = e instanceof Error ? e.message : String(e);
      }
    }
    this._failedCount++;
    this._cb?.log(`⛔ PR mode: could not prepare the branch — failing the task: ${err}`);
    this._notifyWebhook('task_fail', {
      iteration: this._iterations,
      task:      { text: task.text, id: task.id },
      duration:  0,
      error:     `PR prepare failed: ${err}`,
      reason:    'pr_prepare_failed',
      prError:   err,
      workDir:   this._workspaceRoot,
      gitRepo:   this._gitRepo,
      gitBranch: this._gitBranch,
    });
    this._notifyDiscord(`⛔ **PR prepare failed:** ${err}\n${discordLabel(task.text)}`);
    const moved = await todoWriter.moveToFailed(todoPath, task, 'pr prepare failed').catch(() => false);
    if (!moved) { await todoWriter.markDone(todoPath, task).catch(() => {}); }
    return 'failed';
  }

  /**
   * PR mode publish after a task reached done: `{}` for a non-PR task, else
   * `{pr}` or `{prError}` for the task_done payload. Never throws.
   */
  private async _publishPrTask(task: Task, finalOutput: string): Promise<PublishResult> {
    const root = this._workspaceRoot;
    if (!root || !task.id) { return {}; }
    const entry = loadTaskGitEntry(root, task.id);
    if (!entry) { return {}; }
    if (!entry.spec) { return { prError: entry.error ?? 'invalid git spec' }; }
    if (!loadPrState(root, task.id)) { return { prError: 'the PR branch was never prepared' }; }
    const agentName = String(this._settings?.sessionName || this._settings?.webhookSlug || this._hostname || '').trim() || undefined;
    const res = await publishPr(root, entry.spec, { taskId: task.id, taskTitle: discordLabel(task.text), finalOutput, agentName }, { log: (m) => this._cb?.log(m) });
    if (res.prError) { this._cb?.log(`⚠ PR mode: ${res.prError === 'no changes' ? 'no changes — no PR opened' : `publish failed: ${res.prError}`}`); }
    removeTaskGitSpec(root, task.id);
    // A local checkout went back to its previous branch: later frames report it
    // (task_done itself still carries the PR branch — applied after it is sent).
    const restored = loadPrState(root, task.id)?.restoredTo;
    if (restored) { this._branchAfterTaskDone = restored; }
    return res;
  }

  /** Branch to report once the current task_done went out (PR-mode restore). */
  private _branchAfterTaskDone: string | null = null;

  private _applyBranchAfterTaskDone(): void {
    const b = this._branchAfterTaskDone;
    this._branchAfterTaskDone = null;
    if (b) { this._notePrBranch(b); }
  }

  /** The checkout moved to a PR branch: every later frame reports it. */
  private _notePrBranch(branch: string): void {
    this._gitBranch = branch;
    this._webhook?.mergeMeta({ gitBranch: branch });
  }

  private _disposeWatcher(): void {
    this._taskWatcher?.dispose();
    this._taskWatcher = undefined;
  }

  private _setState(state: LoopState, taskText?: string): void {
    this._state = state;
    this._cb?.onStatusChange(state, taskText);
    this._liveEngine()?.refreshAgentState();
  }

  /**
   * `localExtra` is merged into the LOCAL listeners' copy only (harness fields
   * such as `retrying:true`); the office frame is built from `payload` alone and
   * stays byte-for-byte what it was.
   */
  private _notifyWebhook(event: WebhookEvent, payload?: Record<string, unknown>, localExtra?: Record<string, unknown>): void {
    this._webhook?.send(event, payload);
    // G5: lifecycle reaches local listeners (harness HookBus/registry) EVEN WHEN
    // no office is bound. Each listener gets its own shallow copy.
    this._notifyLocal(event, localExtra ? { ...(payload ?? {}), ...localExtra } : payload);
  }

  /** Local-only lifecycle frame (never sent to the office): e.g. `task_stranded`. */
  private _notifyLocal(event: string, payload?: Record<string, unknown>): void {
    // A closed task (done or failed) is progress for the loop-level no-progress guard.
    if (event === 'task_done' || event === 'task_fail') { this._closedSeq++; }
    if ((event === 'task_done' || event === 'task_fail' || event === 'task_cancelled') && payload) {
      const t = payload['task'] as { id?: unknown } | undefined;
      const tid = typeof t?.id === 'string' ? t.id : typeof payload['task_id'] === 'string' ? payload['task_id'] as string : '';
      if (tid) {
        const cancelled = event === 'task_cancelled' || payload['cancelled'] === true;
        this._dropSteersFor(tid, event === 'task_done' ? 'task_succeeded' : cancelled ? 'task_cancelled' : 'task_failed', event !== 'task_done');
      }
    }
    if (this._lifecycleListeners.size) {
      for (const l of [...this._lifecycleListeners]) {
        try { l(event, { ...(payload ?? {}) }); } catch (err) { this._cb?.log(`lifecycle listener threw: ${err}`); }
      }
    }
  }

  private _notifyDiscord(message: string): void {
    const s = this._settings;
    if (!s) { return; }
    if (s.discordToken && s.discordChannelId) {
      sendDiscordBotMessage(s.discordToken, s.discordChannelId, message);
    }
  }
}

/** Singleton runner — one loop per workspace session. */
export const taskLoopRunner = new TaskLoopRunner();
