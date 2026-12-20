import { LoopCallbacks, TaskLoopRunner } from '../taskLoop';
import { sendPromptToAi } from '../dispatcher';
import { NodeFileWatcher, NodeProcessLauncher } from '../core/adapters';
import { ProviderId, PROVIDERS } from '../providers';
import { loadSettingsForRoot } from '../core/settingsLoader';
import { closeAllOpencodeSdkClients } from '../providers/opencodeSdkProvider';
import { closeAllClaudeTuiClients } from '../providers/claudeTuiProvider';
import { closeAllCopilotSdkSessions } from '../providers/copilotSdkProvider';
import { closeAllGrokTuiSessions } from '../providers/grokTuiProvider';
import { closeAllDummySessions } from '../providers/dummy/ProviderState';
import type { HarnessHandle } from '../harness/engine';
import type { LoopControl } from '../core/loopControl';

export { HarnessEngine, harnessEngineEnabled } from '../harness/engine';
export type { HarnessHandle, HarnessEngineOptions, EngineSubmitInput, EngineCancelResult, EngineSnapshot } from '../harness/engine';

// ---------------------------------------------------------------------------
// AutoDev standalone SDK — use without VS Code.
// ---------------------------------------------------------------------------

export interface LoopStartOptions {
  /** AI provider to use (default: 'claude-cli') */
  provider?: ProviderId;
  /** Absolute path to the workspace / project root (default: process.cwd()) */
  cwd?: string;
  /** Logger (default: console.log) */
  log?: (msg: string) => void;
  /** Run until the TODO drains, then stop and resolve (default: false = poll forever). */
  once?: boolean;
  /** The run must end by itself: fail a task when the provider is signed out instead of waiting for a sign-in. Implied by `once`. */
  failWhenSignedOut?: boolean;
  /**
   * Absolute path of the TODO file this loop works from (`autodev start --todo`).
   * Default: `.autodev/settings.json` `todoPath`, else `<cwd>/TODO.md`. Forwarded
   * to the runner as `LoopCallbacks.todoPath`, which overrides settings.todoPath
   * for this run only (never written to settings.json).
   */
  todoPath?: string;
  /**
   * The office removed (deleted) this character — an `agent_removed` frame. The
   * loop has already written `.autodev/stopped` and stopped reconnecting. When
   * provided, the host owns the shutdown (`autodev start` self-SIGINTs, exactly
   * like Ctrl+C); when omitted, the loop stops itself and closes persistent
   * provider sessions.
   */
  onRemovedFromOffice?: (reason: string) => void;
  /**
   * Called once the loop's harness engine (HookBus + TaskRegistry) is live —
   * before the provider starts. `harness serve` attaches its transports here.
   * Not called when the engine is disabled (AUTODEV_HARNESS_ENGINE=0).
   */
  onHarness?: (h: HarnessHandle) => void;
  /** Run without any office binding (in memory; settings.json untouched). `harness serve --no-office`. */
  noOffice?: boolean;
}

class LoopApi {
  private _runner = new TaskLoopRunner();

  async start(options: LoopStartOptions = {}): Promise<void> {
    const root = options.cwd ?? process.cwd();
    const launcher = new NodeProcessLauncher();
    const log = options.log ?? console.log;
    // Provider resolution order: explicit option → `.autodev/settings.json`
    // provider (parity with the VS Code shell, which reads the same field) →
    // 'claude-tui' fallback. Guard against an unknown settings value.
    const settingsProvider = loadSettingsForRoot(root).provider as ProviderId | undefined;
    const provider: ProviderId =
      options.provider
      ?? (settingsProvider && settingsProvider in PROVIDERS ? settingsProvider : undefined)
      ?? 'claude-tui';
    // `todoPath` rides on the callbacks object: the runner reads it in start()
    // (in-memory override of settings.todoPath).
    const callbacks: LoopCallbacks = {
      ...(options.todoPath ? { todoPath: options.todoPath } : {}),
      ...(options.onHarness ? { onHarness: options.onHarness } : {}),
      ...(options.noOffice ? { noOffice: true } : {}),
      workspaceRoot: root,
      fileWatcher: new NodeFileWatcher(),
      // The per-turn CLI launcher: the cancel fallback (`killActive()`) when the
      // provider has no cancel() or its cancel could not confirm the turn ended.
      launcher,
      sendToAi: (prompt: string, _label: string, includeProfile?: boolean, messageFile?: string) =>
        sendPromptToAi(provider, prompt, log, launcher, root, includeProfile, messageFile),
      log,
      getActiveProvider: () => provider,
      onStatusChange: () => {},
      onRemovedFromOffice: (reason: string) => {
        if (options.onRemovedFromOffice) { options.onRemovedFromOffice(reason); }
        else { this.stop(); }
      },
    };

    this._runner.failWhenSignedOut = !!(options.once || options.failWhenSignedOut);
    if (options.once) {
      // Resolve as soon as the queue drains and stop the loop — the runner's
      // start() promise does NOT resolve on stop(), so we gate on onAllTasksDone
      // ourselves. stop() also tears down persistent SDK servers so the process
      // can exit cleanly.
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => { if (done) { return; } done = true; this.stop(); resolve(); };
        void this._runner.start({
          ...callbacks,
          onAllTasksDone: finish,
          onRemovedFromOffice: (reason: string) => { callbacks.onRemovedFromOffice?.(reason); finish(); },
        }).catch(finish);
      });
      return;
    }

    await this._runner.start(callbacks);
  }

  /** The running loop's harness handle ({engine, bus, registry, control}); null when not running. */
  get harness(): HarnessHandle | null { return this._runner.harness; }

  /** The loop's control seam (enqueue / steer / cancel / snapshot). */
  get control(): LoopControl { return this._runner.control; }

  /** Notified each time a start() creates the harness engine. Returns an unsubscribe fn. */
  onHarness(listener: (h: HarnessHandle) => void): () => void { return this._runner.onHarness(listener); }

  /** Stop picking new tasks at the next turn boundary (harness pause). */
  pause(reason?: string): void { this._runner.pause(reason); }

  /** Undo pause() (also resumes a rate-limit / reauth pause). */
  resume(): void { this._runner.resume(); }

  /** True while a pause is requested or in effect. */
  get pauseRequested(): boolean { return this._runner.pauseRequested; }

  stop(): void {
    this._runner.stop();
    // Close persistent in-process SDK/TUI servers (opencode-sdk, claude-tui,
    // copilot-sdk). They hold the Node event loop open, so without this a
    // standalone `autodev start` never exits after the loop stops — the VS Code
    // shell does this in deactivate(), the headless path must do it here.
    this.closePersistent();
  }

  /**
   * Graceful, bounded shutdown — what `autodev start` runs on SIGINT/SIGTERM,
   * office removal and parent death (via core/shutdown.ts). Stops the loop,
   * closes every persistent provider session BEFORE the office connection goes
   * away, flushes buffered steers, sends the offline notice and waits for it to
   * flush. Only sessions this process holds are closed: a grok always-open
   * leader/keepalive is detached and survives (the app reaps it with
   * `autodev leader-stop` on a full teardown, never on a restart).
   */
  async shutdown(opts: { timeoutMs: number }): Promise<void> {
    await this._runner.stopGracefully({
      timeoutMs: opts.timeoutMs,
      beforeDisconnect: () => this.closePersistent(),
    });
    this.closePersistent(); // idempotent — covers a loop that was never running
  }

  /** Tear down every persistent provider server/session across all roots. */
  closePersistent(): void {
    try { closeAllOpencodeSdkClients(); } catch { /* ignore */ }
    try { closeAllClaudeTuiClients(); } catch { /* ignore */ }
    try { closeAllCopilotSdkSessions(); } catch { /* ignore */ }
    try { closeAllGrokTuiSessions(); } catch { /* ignore */ }
    try { closeAllDummySessions(); } catch { /* ignore */ }
  }
}

export const AutoDev = {
  loop: new LoopApi(),
};
