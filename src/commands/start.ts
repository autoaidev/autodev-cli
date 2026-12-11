import * as fs from 'fs';
import * as path from 'path';
import { Command } from 'commander';
import { log } from '../logger';
import { AutoDev, LoopStartOptions } from '../sdk';
import { CLI_VERSION } from '../version';
import { acquireRootLockWaiting, checkRootLock } from '../core/rootLock';
import { TODO_TEMPLATE } from './init';
import { installHooks, areHooksInstalled } from '../hooksManager';
import { clearUserStopped } from '../core/stopMarker';
import { hasExplicitSetting, loadSettingsForRoot } from '../core/settingsLoader';
import { loadUserConfig } from '../core/userConfig';
import { modelKeyForProvider, registerRuntimeModel, resolveRunnerModel, resolveRunnerProvider, runnerDefaultsFromConfig } from '../core/runnerDefaults';
import type { HarnessHandle } from '../harness/engine';
import { installShutdownSignals, onShutdown, requestShutdown, shutdownTimeoutMs } from '../core/shutdown';

/** How long `start` waits for a live root-lock holder to go away before refusing. */
export const ROOT_LOCK_WAIT_MS = 5_000;

const PROVIDERS = ['claude-cli', 'claude-tui', 'copilot-cli', 'copilot-sdk', 'opencode-cli', 'opencode-sdk', 'grok-cli', 'grok-tui', 'grok-acp', 'dummy'] as const;

export function startCommand(program: Command): void {
  program
    .command('start [path]')
    .description('Start the autonomous task loop in a workspace directory')
    .option(
      '-p, --provider <provider>',
      `AI provider: ${PROVIDERS.join(' | ')} (default: .autodev/settings.json, else your \`autodev defaults\` runner, else claude-tui)`,
    )
    .option('-m, --model <model>', 'Model for this run (default: the workspace\'s <runner>Model, else your `autodev defaults` model, else the runner\'s own default)')
    .option('--todo <file>', 'Path to the TODO file (relative to workspace; default: .autodev/settings.json todoPath, else TODO.md)')
    .option('--once', 'Run until the TODO drains, then exit (default: poll forever)')
    .option('--session-name <name>', 'Display name for this session (opencode --title, copilot --name, shown in pixel-office)')
    .option('--force', 'Start even if another loop already owns this workspace (bypass the duplicate-loop guard)')
    .action(async (workspacePath: string | undefined, opts: { provider?: string; model?: string; todo?: string; once?: boolean; sessionName?: string; force?: boolean }) => {
      const cwd = workspacePath ? path.resolve(workspacePath) : process.cwd();

      // ── Root lock / duplicate-loop guard (core/rootLock.ts) ────────────────
      // One loop per workspace root. Two owners can hold a root:
      //   - a harness server: .autodev/harness.json naming a live process (pid +
      //     start identity, so a recycled pid never counts);
      //   - an office-bound loop: .autodev/ws-presence.lock ({pid, slug, ts}),
      //     dropped once its WS connects and refreshed every heartbeat. A second
      //     loop would open a competing WS that (last-wins on the server's slug
      //     index) evicts the first every ~5s — a WebSocket flap.
      // Bail out instead. --force bypasses (intentional takeover/restart). At
      // boot we haven't written a lock of our own, so the guard only ever sees
      // ANOTHER process's lock — never our own — and never kills a lone
      // re-connecting loop.
      if (!opts.force) {
        const lock = checkRootLock(cwd);
        if (lock.locked && lock.by === 'ws-presence') {
          log.warn(`⚠ Another autodev loop (pid ${lock.pid}) already owns this workspace — exiting to avoid a duplicate connection.`);
          log.gray('  Run `autodev start --force` to take over anyway.');
          process.exit(0);
        }
        if (lock.locked && lock.by === 'harness') {
          // A harness server owns the root: refuse with a non-zero code (nothing
          // has started yet, so no shutdown path is needed — just end the action).
          log.error(`✖ A harness server (pid ${lock.pid}) already owns this workspace (.autodev/harness.json) — refusing to start a second loop.`);
          log.gray('  Drive it through its API, stop it first, or run `autodev start --force` to start anyway.');
          process.exitCode = 1;
          return;
        }
      }

      // The atomic root lock (.autodev/harness.lock, shared with `harness serve`):
      // a plain no-office loop holds it too, so two loops can never run on one
      // root. A live holder gets ~5 s to go away (an app restart's previous loop
      // still tearing down); a crashed holder is stale (dead pid / identity) and
      // taken over. Released on every exit path (shutdown step + 'exit' backstop).
      const claim = await acquireRootLockWaiting(cwd, 'loop', opts.force ? 0 : ROOT_LOCK_WAIT_MS);
      if (!claim.ok) {
        const who = claim.holder ? `${claim.holder.kind === 'harness' ? 'A harness server' : 'Another autodev loop'} (pid ${claim.holder.pid})` : 'Another process';
        if (!opts.force) {
          log.error(`✖ ${who} already owns this workspace (.autodev/harness.lock) — refusing to start a second loop.`);
          log.gray('  Stop it first, or run `autodev start --force` to start anyway.');
          process.exitCode = 1;
          return;
        }
        log.warn(`⚠ --force: ${who} holds .autodev/harness.lock — starting without the root lock.`);
      }
      const releaseLock = claim.ok ? claim.release : () => {};
      process.on('exit', releaseLock);

      await runLoopProcess(cwd, opts, {
        afterShutdownSetup: () => { onShutdown('root lock', () => releaseLock()); },
      });
    });
}

/** The `start` options runLoopProcess honours. */
export interface LoopProcessOptions {
  provider?: string;
  model?: string;
  todo?: string;
  once?: boolean;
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
  const settingsTodo = String(loadSettingsForRoot(cwd).todoPath ?? '');
  const todoFile = path.resolve(cwd, opts.todo || settingsTodo || 'TODO.md');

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
      const sp = path.join(cwd, '.autodev', 'settings.json');
      const cur = fs.existsSync(sp) ? JSON.parse(fs.readFileSync(sp, 'utf8')) : {};
      cur.sessionName = opts.sessionName;
      fs.mkdirSync(path.dirname(sp), { recursive: true });
      fs.writeFileSync(sp, JSON.stringify(cur, null, 2) + '\n', 'utf8');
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
      fs.writeFileSync(todoFile, TODO_TEMPLATE, 'utf8');
      if (!areHooksInstalled('project', cwd)) { installHooks('project', cwd); }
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

  try {
    const options: LoopStartOptions = {
      cwd,
      provider: resolvedProvider.provider as LoopStartOptions['provider'],
      ...(opts.once ? { once: true } : {}),
      ...(opts.todo ? { todoPath: todoFile } : {}),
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
    if (opts.once) { await requestShutdown('--once complete', 0); }
  } catch (err: unknown) {
    log.error(`Loop error: ${(err as Error).message}`);
    process.exit(1);
  }
}
