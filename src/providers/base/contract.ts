// ---------------------------------------------------------------------------
// Provider contract — DTOs + interfaces (SOLID: interface segregation +
// dependency inversion). The dispatcher depends on IProvider, never on a
// concrete provider, so adding a provider means adding a class + a registry
// entry (open/closed) with zero changes to the dispatch orchestration.
// ---------------------------------------------------------------------------

import { ProviderId } from '../../providers';
import { AutodevSettings } from '../../core/settingsLoader';
import { IProcessLauncher } from '../../core/adapters';

export type ProviderKind = 'cli' | 'sdk' | 'tui';
export type Logger = (msg: string) => void;

/**
 * DTO — everything a provider needs to dispatch ONE task. Immutable; built by
 * the dispatcher's shared setup phase and handed to the resolved provider.
 */
export interface DispatchRequest {
  /** Absolute workspace root. */
  readonly root: string;
  /** Absolute path to `.autodev/AGENT_PROFILE.md`. */
  readonly agentProfileFile: string;
  /** Absolute path to the task MESSAGE file. */
  readonly messageFile: string;
  /** Absolute path to a profile+message combined file (built on demand). */
  readonly combinedFile: string;
  /** Session id to resume, or undefined for a fresh session. */
  readonly resolvedSessionId?: string;
  /** Whether to inject the agent profile into the prompt. */
  readonly includeProfile: boolean;
  /** Loaded workspace settings. */
  readonly settings: AutodevSettings;
  /** Per-message stdout sink. */
  readonly stdoutFile: string;
  /** Per-message exit-code sink. */
  readonly exitFile: string;
}

/**
 * DTO — the result of a dispatch. CLI providers return a shell `command` for
 * the orchestrator to launch via the injected IProcessLauncher; in-process
 * (sdk/tui) providers spawn directly and return `command: undefined`.
 */
export interface DispatchOutcome {
  readonly command?: string;
}

/** Collaborators passed to a provider at dispatch time (dependency injection). */
export interface DispatchContext {
  readonly log: Logger;
  readonly launcher: IProcessLauncher;
  /** Reveal output UI (VS Code shell only); no-op headless. */
  readonly showOutput?: () => void;
}

/**
 * A pluggable AI backend. One instance per provider id, registered in the
 * ProviderRegistry. Methods are intentionally minimal (interface segregation):
 * CLI providers leave isBusy/close as the BaseProvider defaults.
 */
export interface IProvider {
  readonly id: ProviderId;
  readonly label: string;
  readonly kind: ProviderKind;

  /** Resolve a session id to resume (probe/list), or undefined for fresh. */
  resolveSession(root: string, log: Logger): Promise<string | undefined>;

  /** Build a shell command (cli) or send in-process (sdk/tui) and return the outcome. */
  dispatch(req: DispatchRequest, ctx: DispatchContext): Promise<DispatchOutcome>;

  /** True while a persistent in-process turn is still running (sdk/tui only). */
  isBusy(root: string): boolean;

  /** Tear down any persistent server/session for this root (sdk/tui only). */
  close(root: string, log: Logger): void;

  /**
   * Cancel the in-flight turn for this root WITHOUT tearing the session down
   * (harness cancel / interrupt steer, docs/HARNESS-API-PLAN.md §5.1).
   * Resolves true once the turn has ended (or there was none), false when the
   * provider could not confirm it. Never throws. Implementations own their own
   * escalation (e.g. ACP: session/cancel, then SIGKILL + session restart after 30 s).
   * Optional: providers without it fall back to the launcher's process-tree kill.
   *
   * Caller protocol: `await provider.cancel?.(root, log)`; when the method is
   * absent or resolves false, `await ctx.launcher.killActive?.()` (kills the tree
   * of every process the launcher started for per-turn CLI providers).
   * A turn ended by a cancel writes CANCELLED_EXIT_CODE (130, providers/base/cancel)
   * to its exit file and emits `Stop {stop_reason:'cancelled'}` (not StopFailure).
   * Per provider: ACP (grok-*, opencode acp) session/cancel → SIGKILL + restart;
   * grok-tui (tmux) Escape; claude-tui / persistent claude-cli stream-json
   * `interrupt`; copilot-sdk LocalSession.abort(); opencode-sdk session.abort;
   * headless grok-cli process-tree kill; per-turn claude/copilot/opencode-cli
   * resolve false (→ launcher.killActive); dummy honours it (test-observable).
   */
  cancel?(root: string, log: Logger): Promise<boolean>;
}
