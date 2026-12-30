import * as fs from 'fs';
import * as path from 'path';
import { Command } from 'commander';
import { log } from '../logger';
import { AutoDev, LoopStartOptions } from '../sdk';
import { CLI_VERSION } from '../version';
import { acquireRootLockWaiting, checkRootLock } from '../core/rootLock';
import { TODO_TEMPLATE } from './init';
import { installHooks, areHooksInstalled, repairWorkspaceHooks } from '../hooksManager';
import { clearUserStopped } from '../core/stopMarker';
import { attachedPaths, ensureAttachedIgnoreConfirmed, isAttachedRoot, liveSessionBridge, LOOP_ROOT_ENV, resolveTodoPath } from '../core/attachedFolder';
import { attachedOpencodeConfigContent } from '../core/projectSkills';
import { fewFiles, gitIgnoreModeOf, teamTrackedAutodevFiles } from '../core/projectGitignore';
import { hasExplicitSetting, loadSettingsForRoot, mergeSettingsForRoot } from '../core/settingsLoader';
import { loadUserConfig } from '../core/userConfig';
import { modelKeyForProvider, registerRuntimeModel, resolveRunnerModel, resolveRunnerProvider, runnerDefaultsFromConfig } from '../core/runnerDefaults';
import type { HarnessHandle } from '../harness/engine';
import { installShutdownSignals, onShutdown, requestShutdown, shutdownTimeoutMs } from '../core/shutdown';
import { addRemoteRunOptions } from './remote';
import { RemoteRunOptions, runRemoteCommand } from '../remote/run';
import { ExitWhenDoneWatcher, exitWhenDoneFromEnv, firstTaskTimeoutMs, writeRemoteResult, buildRemoteResult } from '../core/exitWhenDone';
import { pruneAllHookEvents } from '../core/hookEventsPrune';

/**
 * Exit code when another loop / harness owns the workspace root (EX_TEMPFAIL):
 * "already running, try again later" — distinct from 1 (crash / error), so a
 * supervisor (the desktop app) does not treat it as a crash and retry.
 * The office-presence duplicate path keeps its historical exit 0.
 */
export const EXIT_ROOT_BUSY = 75;

/** Kill switch for the root lock (`start` only): AUTODEV_ROOT_LOCK=0|false|off|no. */
export const ROOT_LOCK_ENV = 'AUTODEV_ROOT_LOCK';

export function rootLockDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['0', 'false', 'off', 'no'].includes(String(env[ROOT_LOCK_ENV] ?? '').trim().toLowerCase());
}

/**
 * How long `start` waits for a live root-lock holder to go away before
 * refusing: the previous loop's whole shutdown budget (AUTODEV_SHUTDOWN_TIMEOUT_MS,
 * plus core/shutdown's 500 ms hard backstop) and 1 s of slack — an app restart
 * spawns the new loop while the old one is still tearing down.
 */
export function rootLockWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  return shutdownTimeoutMs(env) + 1_500;
}

const PROVIDERS = ['claude-cli', 'claude-tui', 'copilot-cli', 'copilot-sdk', 'opencode-cli', 'opencode-sdk', 'grok-cli', 'grok-tui', 'grok-acp', 'dummy'] as const;

const fmtMb = (b: number): string => `${(b / 1048576).toFixed(1)} MB`;

export function startCommand(program: Command): void {
  const cmd = program
    .command('start [path]')
    .description('Start the autonomous task loop in a workspace directory')
    .option(
      '-p, --provider <provider>',
      `AI provider: ${PROVIDERS.join(' | ')} (default: .autodev/settings.json, else your \`autodev defaults\` runner, else claude-tui)`,
    )
    .option('-m, --model <model>', 'Model for this run (default: the workspace\'s <runner>Model, else your `autodev defaults` model, else the runner\'s own default)')
    .option('--todo <file>', 'Path to the TODO file (relative to workspace; default: .autodev/settings.json todoPath, else TODO.md)')
    .option('--once', 'Run until the TODO drains, then exit (default: poll forever)')
    .option('--exit-when-done', 'Exit after the first task(s) reach a terminal state and nothing is pending; write .autodev/remote-result.json (exit 0 done, 2 failed, 3 no task). Env AUTODEV_EXIT_WHEN_DONE=1')
    .option('--first-task-timeout <min>', 'With --exit-when-done: exit 3 when no task arrived within this many minutes (default 20; env AUTODEV_FIRST_TASK_TIMEOUT_MIN)')
    .option('--session-name <name>', 'Display name for this session (opencode --title, copilot --name, shown in pixel-office)')
    .option('--force', 'Start even if another loop already owns this workspace (bypass the duplicate-loop guard)')
    .option('--remote', 'Run ONE task on a fresh cloud VM instead (same as `autodev remote run`; needs --task / --task-file)');
  addRemoteRunOptions(cmd, { withProviderModel: false });
  cmd
    .action(async (workspacePath: string | undefined, opts: { provider?: string; model?: string; todo?: string; once?: boolean; exitWhenDone?: boolean; firstTaskTimeout?: string; sessionName?: string; force?: boolean; remote?: boolean } & RemoteRunOptions) => {
      if (opts.remote) { await runRemoteCommand(workspacePath, opts); return; }
      const cwd = workspacePath ? path.resolve(workspacePath) : process.cwd();

      // Cap hooks-events*.jsonl (workspace + ~/.autodev), including files only
      // external hook scripts write (core/hookEventsPrune; default 50 MB).
      for (const r of pruneAllHookEvents([cwd])) {
        if (r.result === 'pruned') { log.gray(`  Pruned ${r.file}: ${fmtMb(r.before)} → ${fmtMb(r.after)}`); }
      }

      // ── Root lock / duplicate-loop guard (core/rootLock.ts) ────────────────
      // One loop per workspace root among CLI processes. Owners:
      //   - an office-bound loop: .autodev/ws-presence.lock ({pid, slug, ts}),
      //     dropped once its WS connects and refreshed every heartbeat. A second
      //     loop would open a competing WS that (last-wins on the server's slug
      //     index) evicts the first every ~5s — a WebSocket flap. → exit 0
      //     (historical behaviour, unchanged);
      //   - a harness server / stdio host or another `start`: the atomic
      //     .autodev/harness.lock (harness.json only counts alongside it).
      //     → exit EXIT_ROOT_BUSY (75).
      // --force bypasses (intentional takeover/restart). At boot we haven't
      // written a lock of our own, so the guard only ever sees ANOTHER
      // process's lock — never our own.
      //
      // The lock FAILS OPEN: it ships to every user, so any unexpected error
      // (odd filesystem, permissions, a bug) only warns and the loop runs
      // unlocked. We refuse only when a live holder was positively identified.
      // Not covered: the VS Code extension's in-process loop does not take the
      // lock (docs/commands.md), so it can still run beside a CLI loop.
      const lockOff = rootLockDisabled();
      if (!opts.force) {
        let lock: ReturnType<typeof checkRootLock> = { locked: false };
        try { lock = checkRootLock(cwd); }
        catch (e) { log.warn(`⚠ Could not check the workspace lock (${(e as Error).message}) — continuing.`); }
        if (lock.locked && lock.by === 'ws-presence') {
          log.warn(`⚠ Another autodev loop (pid ${lock.pid}) already owns this workspace — exiting to avoid a duplicate connection.`);
          log.gray('  Run `autodev start --force` to take over anyway.');
          process.exit(0);
        }
        if (lock.locked && lock.by === 'harness' && !lockOff) {
          // A harness server owns the root: refuse (nothing has started yet, so
          // no shutdown path is needed — just end the action).
          log.error(`✖ A harness server (pid ${lock.pid}) already owns this workspace (.autodev/harness.lock) — refusing to start a second loop.`);
          log.gray('  Drive it through its API, stop it first, or run `autodev start --force` to start anyway.');
          process.exitCode = EXIT_ROOT_BUSY;
          return;
        }
      }

      // The atomic root lock (.autodev/harness.lock, shared with `harness
      // serve` / `harness stdio`). A live holder gets rootLockWaitMs() to go
      // away (an app restart's previous loop still tearing down); a crashed
      // holder is stale (dead / zombie pid, identity, or no mtime refresh for
      // 30 s off linux) and taken over. Released on every exit path (shutdown
      // step + 'exit' backstop).
      let releaseLock: () => void = () => {};
      if (lockOff) {
        log.gray(`  ${ROOT_LOCK_ENV}=0 — running without the workspace root lock.`);
      } else {
        try {
          const claim = await acquireRootLockWaiting(cwd, 'loop', opts.force ? 0 : rootLockWaitMs());
          if (claim.ok) {
            releaseLock = claim.release;
          } else if (claim.holder && !opts.force) {
            const who = `${claim.holder.kind === 'harness' ? 'A harness server' : 'Another autodev loop'} (pid ${claim.holder.pid})`;
            log.error(`✖ ${who} already owns this workspace (.autodev/harness.lock) — refusing to start a second loop.`);
            log.gray('  Stop it first, or run `autodev start --force` to start anyway (if it is gone, delete .autodev/harness.lock).');
            process.exitCode = EXIT_ROOT_BUSY;
            return;
          } else {
            const who = claim.holder ? `pid ${claim.holder.pid}` : 'an unidentified holder (unreadable or being written)';
            log.warn(`⚠ ${opts.force ? '--force: ' : ''}.autodev/harness.lock is held by ${who} — starting without the root lock.`);
          }
        } catch (e) {
          log.warn(`⚠ Could not take the workspace root lock (${(e as Error).message}) — starting without it.`);
        }
      }
      process.on('exit', () => { try { releaseLock(); } catch { /* never block exit */ } });

      // AUTODEV_EXIT_WHEN_DONE=1 applies to `start` only (never to `harness serve`).
      if (!opts.exitWhenDone && exitWhenDoneFromEnv()) { opts.exitWhenDone = true; }
      await runLoopProcess(cwd, opts, {
        afterShutdownSetup: () => { onShutdown('root lock', () => { try { releaseLock(); } catch { /* ignore */ } }); },
      });
    });
}

/** The `start` options runLoopProcess honours. */
export interface LoopProcessOptions {
  provider?: string;
  model?: string;
  todo?: string;
  once?: boolean;
  /** `--exit-when-done` (also env AUTODEV_EXIT_WHEN_DONE=1). */
  exitWhenDone?: boolean;
  /** `--first-task-timeout <min>` (fractional minutes allowed). */
  firstTaskTimeout?: string;
  sessionName?: string;
}

/** Extra wiring for hosts that run the loop in-process (`harness serve`). */
export interface LoopProcessHooks {
  /** Called with the loop's harness handle each time the engine starts. */
  onHarness?: (h: HarnessHandle) => void;
  /** Run without any office binding (`harness serve --no-office`). */
  noOffice?: boolean;
  /** Called right after the 'task loop' shutdown step is registered (later steps run after it). */
  afterShutdownSetup?: () => void;
  /** Extra banner lines printed after the Workspace/Provider/Model/TODO block. */
  bannerLines?: () => string[];
}

/**
 * Everything `autodev start` does once the root lock passed: clear the stopped
 * marker, install the ONE shutdown path, scaffold TODO.md, resolve runner +
 * model, print the banner and run the loop (resolves when the loop finishes).
 * `harness serve` runs exactly this, plus its server (hooks).
 */
export async function runLoopProcess(cwd: string, opts: LoopProcessOptions, hooks: LoopProcessHooks = {}): Promise<void> {
  // --todo > workspace settings `todoPath` > <workspace>/TODO.md. Only an
  // explicit flag is forwarded to the loop (todoPath option); the settings
  // value is already honoured by the loop itself.
  // In an attached folder (the user's own project) the default queue is
  // `.autodev/TODO.md`, so a pre-existing user TODO.md is never consumed.
  // Stale hook commands that run an editor binary are rewritten here, not only
  // when hooks are (re)installed. A workspace that already has TODO.md never
  // used to reach installHooks.
  try { repairWorkspaceHooks(cwd); } catch (e) { log.warn(`Hooks repair skipped: ${(e as Error).message}`); }

  const settingsTodo = String(loadSettingsForRoot(cwd).todoPath ?? '');
  const attached = isAttachedRoot(cwd);
  const todoFile = opts.todo ? path.resolve(cwd, opts.todo) : resolveTodoPath(cwd, settingsTodo);

  // Mark every process this loop spawns (provider CLIs inherit our env) as the
  // AutoDev loop's: in an attached folder the hook scripts drop events from any
  // process without it, so the user's own sessions there never report.
  process.env[LOOP_ROOT_ENV] = cwd;
  if (attached) {
    // opencode: the loop's MCP set + permission + hooks plugin + profile ref
    // come from .autodev/opencode/ (OPENCODE_CONFIG / OPENCODE_CONFIG_DIR are
    // merged with the user's own opencode config; their opencode.json is never
    // written).
    // `.autodev/` (it holds the agent key) out of git before anything else —
    // and FAIL CLOSED when git can't be shown to ignore it (e.g. files under
    // .autodev/ are tracked, or the exclude could not be written).
    const ex = ensureAttachedIgnoreConfirmed(cwd, gitIgnoreModeOf(loadSettingsForRoot(cwd).gitIgnoreMode));
    if (!ex.ok) {
      log.error(`✖ Not starting: ${ex.reason}. This is an attached folder (your own project) and its .autodev/ holds the agent key — make git ignore it first.`);
      process.exit(1);
    }
    // A team may commit some of AutoDev's files under .autodev/ (SOUL.md,
    // skills/…) on purpose — fine, but this loop updates them: say so.
    const teamFiles = teamTrackedAutodevFiles(cwd);
    if (teamFiles.length) { log.gray(`  This repo commits some of AutoDev's files (${fewFiles(teamFiles)}); the loop will update them.`); }
    const ap = attachedPaths(cwd);
    process.env['OPENCODE_CONFIG'] = ap.opencodeConfig;
    process.env['OPENCODE_CONFIG_DIR'] = ap.opencodeDir;
    // Project skills.paths replaces the same key from OPENCODE_CONFIG. This
    // overlay is merged last, keeps the project's paths, and adds ours.
    const opencodeContent = attachedOpencodeConfigContent(cwd, process.env['OPENCODE_CONFIG_CONTENT']);
    if (opencodeContent) { process.env['OPENCODE_CONFIG_CONTENT'] = opencodeContent; }
    // The user's own session may ALSO be connected as this character (its
    // .mcp.json bridge). The loop owns the office connection then — say so
    // (once per session bridge) rather than splitting silently.
    let noticedBridge = 0;
    const checkSessionBridge = (): void => {
      const pid = liveSessionBridge(cwd);
      if (pid && pid !== noticedBridge) {
        noticedBridge = pid;
        log.warn(`⚠ Your own session in this folder is also connected as this character (bridge pid ${pid}). This loop owns the office connection: tasks and messages come here; your session's office tools still work.`);
      }
    };
    checkSessionBridge();
    const sbTimer = setInterval(checkSessionBridge, 15_000);
    sbTimer.unref?.();
  }

  // An explicit start is the user asking this workspace to RUN — clear any
  // "stay stopped" marker so this loop isn't treated as user-stopped and a
  // supervisor is free to keep it online again. (The office watcher never
  // spawns `start` while the marker exists, so this only fires on a genuine
  // manual/app start.)
  clearUserStopped(cwd);

  // ONE shutdown path for this process (core/shutdown.ts): Ctrl+C, SIGTERM,
  // office removal, parent death and --once completion all run the same
  // bounded teardown — stop the loop, close persistent provider sessions,
  // flush buffered steers, send the office offline notice and let it flush —
  // then exit. Signals exit 130/143; a second Ctrl+C force-exits at once.
  // Budget: AUTODEV_SHUTDOWN_TIMEOUT_MS (default 3s, under the app's 4s kill).
  const shutdownBudget = shutdownTimeoutMs();
  installShutdownSignals({
    timeoutMs: shutdownBudget,
    log: (m) => log.gray(m),
  });
  onShutdown('task loop', async (reason, remainingMs) => {
    log.warn(`\n⏹  Stopping task loop (${reason})…`);
    await AutoDev.loop.shutdown({ timeoutMs: remainingMs });
  });
  // Backstop for any other exit path (e.g. a fatal error): close the
  // persistent provider sessions synchronously. Idempotent.
  process.on('exit', () => { try { AutoDev.loop.closePersistent(); } catch { /* best effort */ } });
  hooks.afterShutdownSetup?.();

  // Parent-death watchdog: when a manager spawns this loop and sets
  // AUTODEV_EXIT_WITH_PARENT=1 (the desktop app does), exit if that parent
  // process disappears — so closing, crashing, or force-quitting the app never
  // leaves an orphaned loop (and its provider subprocess) running as a stale
  // session. Uses the shared graceful shutdown (bounded, then exit). Not armed
  // for a plain terminal `autodev start`.
  if (process.env.AUTODEV_EXIT_WITH_PARENT) {
    const parentPid = process.ppid;
    const wd = setInterval(() => {
      let gone = process.ppid !== parentPid; // reparented ⇒ parent died
      if (!gone && parentPid > 1) { try { process.kill(parentPid, 0); } catch { gone = true; } }
      if (gone) {
        clearInterval(wd);
        process.stderr.write('\n[autodev] parent (app) exited — shutting the loop down to avoid a stale session.\n');
        void requestShutdown('parent exited', 0);
      }
    }, 4000);
    wd.unref?.();
  }

  // Persist the session display name to .autodev/settings.json so the
  // dispatcher + providers pick it up (opencode --title / copilot --name)
  // and the loop injects it as _session_name for pixel-office.
  if (opts.sessionName) {
    try {
      // JSONC-aware merge; refuses (writes nothing) an unparseable settings.json.
      mergeSettingsForRoot(cwd, { sessionName: opts.sessionName });
      log.info(`Session name: ${opts.sessionName}`);
    } catch (e) { log.warn(`Could not persist session name: ${(e as Error).message}`); }
  }

  // Only validate when explicitly provided; otherwise the SDK resolves the
  // provider from .autodev/settings.json (parity with the VS Code shell).
  if (opts.provider && !PROVIDERS.includes(opts.provider as typeof PROVIDERS[number])) {
    log.error(`Unknown provider "${opts.provider}". Valid: ${PROVIDERS.join(', ')}`);
    process.exit(1);
  }

  // Auto-scaffold instead of bailing: a workspace bound to an office (e.g. a
  // freshly-created agent) often has the .autodev/ binding but no TODO.md, and
  // exiting here left it dead. Create a starter TODO.md (+ ensure hooks) so the
  // loop starts, connects, and idles/polls for office tasks. Only the missing
  // pieces are created; an existing TODO.md is never touched.
  if (!fs.existsSync(todoFile)) {
    try {
      fs.mkdirSync(path.dirname(todoFile), { recursive: true });
      fs.writeFileSync(todoFile, TODO_TEMPLATE, 'utf8');
      try {
        if (!areHooksInstalled('project', cwd)) {
          // installHooks already logs the one-line warning when no node runtime exists.
          installHooks('project', cwd);
        }
      } catch (e) {
        // e.g. a .claude/settings.json that does not parse / has comments — it is
        // never overwritten; the loop still runs (without AutoDev's hooks).
        log.warn(`Hooks not installed: ${(e as Error).message}`);
      }
      log.info(`No TODO.md found — created a starter scaffold at ${todoFile}`);
    } catch (e) {
      log.error(`No TODO.md at ${todoFile} and could not create one: ${(e as Error).message}`);
      log.info('Run `autodev init` to create a starter TODO.md');
      process.exit(1);
    }
  }

  // ── Runner + model resolution (core/runnerDefaults.ts) ─────────────────
  // provider: -p > workspace settings.json `provider` (only when actually
  // written there — the loader defaults it) > user default > claude-tui.
  // model:    --model > workspace <family>Model > user default > runner's own.
  // The model is applied in-memory per turn (registerRuntimeModel), never
  // written into settings.json, so a default never hardens per agent.
  const userDefaults = runnerDefaultsFromConfig(loadUserConfig());
  const wsSettings = loadSettingsForRoot(cwd);
  const wsProvider = hasExplicitSetting(cwd, 'provider') ? String(wsSettings.provider ?? '') : '';
  const resolvedProvider = resolveRunnerProvider({
    flag: opts.provider, agent: wsProvider, user: userDefaults.provider, builtIn: 'claude-tui',
  });
  const mKey = modelKeyForProvider(resolvedProvider.provider);
  const resolvedModel = resolveRunnerModel({
    provider: resolvedProvider.provider,
    flag: opts.model,
    agent: mKey ? String((wsSettings as unknown as Record<string, unknown>)[mKey] ?? '') : '',
    userModels: userDefaults.models,
  });
  registerRuntimeModel(cwd, { flagModel: opts.model, flagProvider: resolvedProvider.provider });

  const PROVIDER_SRC: Record<string, string> = {
    flag: '-p flag', agent: '.autodev/settings.json', 'user-default': 'your default runner', 'built-in': 'built-in default',
  };
  const MODEL_SRC: Record<string, string> = {
    flag: '--model flag', agent: '.autodev/settings.json', 'user-default': 'your default model', 'runner-default': 'runner default',
  };

  log.section('🤖 AutoAIDev — Autonomous Task Loop');
  log.info(`autodev-cli v${CLI_VERSION}`);
  log.info(`Workspace : ${cwd}`);
  log.info(`Provider  : ${resolvedProvider.provider} (${PROVIDER_SRC[resolvedProvider.source]})`);
  log.info(`Model     : ${resolvedModel.model ? `${resolvedModel.model} (${MODEL_SRC[resolvedModel.source]})` : 'runner default'}`);
  log.info(`TODO.md   : ${todoFile}`);
  for (const line of hooks.bannerLines?.() ?? []) { log.info(line); }
  log.plain('');
  log.gray('Press Ctrl+C to stop the loop gracefully.\n');

  // Backstop: an unexpected throw or rejection anywhere in the loop (a
  // hostile WS frame, an I/O error) must not take the whole agent offline
  // requiring a manual respawn. Log and keep the process alive so it stays
  // online and serving. The per-frame try/catch in webSocketPoller is the
  // primary guard; these are the last line of defence.
  process.on('uncaughtException', (err) => {
    log.error(`Uncaught exception (kept alive): ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  });
  process.on('unhandledRejection', (reason) => {
    log.error(`Unhandled rejection (kept alive): ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`);
  });

  // ── --exit-when-done (remote-run VMs): NOT --once — the initial empty drain
  // does not end the process; it exits once ≥1 task reached a terminal state and
  // nothing is pending (or no task arrived in time), through the ONE shutdown
  // path so task_done (with its `pr`) and the offline notice are flushed first.
  const exitWhenDone = !!opts.exitWhenDone;
  let once = !!opts.once;
  if (exitWhenDone && once) { log.warn('⚠ --exit-when-done overrides --once.'); once = false; }
  let exitWatcher: ExitWhenDoneWatcher | null = null;
  if (exitWhenDone) {
    const ftMs = firstTaskTimeoutMs(opts.firstTaskTimeout);
    log.info(`Exit mode : --exit-when-done (first task within ${ftMs % 60_000 === 0 ? `${ftMs / 60_000} min` : `${Math.round(ftMs / 1000)}s`})`);
    exitWatcher = new ExitWhenDoneWatcher({
      root: cwd,
      control: AutoDev.loop.control,
      todoPath: () => todoFile,
      firstTaskTimeoutMs: ftMs,
      log: (m) => log.info(m),
      onExit: (result, code) => { void requestShutdown(`--exit-when-done: ${result.status}`, code); },
    });
    exitWatcher.start();
  }

  try {
    const options: LoopStartOptions = {
      cwd,
      provider: resolvedProvider.provider as LoopStartOptions['provider'],
      ...(once ? { once: true } : {}),
      ...(exitWhenDone ? { failWhenSignedOut: true } : {}),
      ...(opts.todo || attached ? { todoPath: todoFile } : {}),
      ...(hooks.onHarness ? { onHarness: hooks.onHarness } : {}),
      ...(hooks.noOffice ? { noOffice: true } : {}),
      log: log.auto,
      // The office deleted this character (agent_removed frame). The loop has
      // already written .autodev/stopped (so no supervisor/app resurrects it)
      // and stopped reconnecting — now run the SAME graceful shutdown as
      // Ctrl+C (loop stop + persistent provider close + flush), exit 0.
      onRemovedFromOffice: (reason: string) => {
        log.warn(`\n⏹  This character was removed from the office (${reason}) — shutting the loop down (workspace kept).`);
        void requestShutdown('removed from office', 0);
      },
    };
    await AutoDev.loop.start(options);
    log.success('\n✅ Task loop finished.');
    if (once) { await requestShutdown('--once complete', 0); }
  } catch (err: unknown) {
    log.error(`Loop error: ${(err as Error).message}`);
    if (exitWatcher) {
      exitWatcher.stop();
      try { writeRemoteResult(cwd, { ...buildRemoteResult([]), status: 'error', exitCode: 1, error: (err as Error).message }); } catch { /* best effort */ }
    }
    process.exit(1);
  }
}
