// ---------------------------------------------------------------------------
// One process-wide shutdown path.
//
// Every way a long-running CLI process ends on purpose goes through here:
// Ctrl+C (SIGINT), a supervisor's SIGTERM, the office removing this character,
// the parent-death watchdog, and `--once` completion. The registered teardown
// steps run IN ORDER under ONE overall deadline, then the process exits with the
// requested code. A second SIGINT/SIGTERM while teardown is running force-exits
// immediately (a duplicate arriving within 500ms of the first is ignored).
//
// Why this exists: provider modules used to install their own SIGINT/SIGTERM
// handlers at import time and call process.exit() synchronously. Because they
// were registered first, they pre-empted the loop's handler, so Ctrl+C (and a
// leader `remove_agent`) exited without the office offline notice and without
// closing the claude/opencode/copilot/ACP persistent sessions. Nothing else may
// call process.exit() from a signal handler in a process that installs these.
//
// Signal exit codes stay 130 (SIGINT) / 143 (SIGTERM): the desktop app keys its
// "user stop vs crash" handling on them.
// ---------------------------------------------------------------------------

export type ShutdownStep = (reason: string, remainingMs: number) => void | Promise<void>;

interface StepEntry { name: string; run: ShutdownStep }

/** Minimal process surface, injectable for tests. */
export interface ShutdownProcess {
  on(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
  exit(code: number): never | void;
}

export interface ShutdownOptions {
  /** Overall teardown budget. Default: AUTODEV_SHUTDOWN_TIMEOUT_MS or 3000ms. */
  timeoutMs?: number;
  log?: (msg: string) => void;
}

/** A repeat signal within this window of the first is treated as a duplicate. */
export const FORCE_EXIT_DEBOUNCE_MS = 500;

/** Default budget is below the desktop app's 4s SIGKILL grace (leader-mode stop). */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 3000;

export function shutdownTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env['AUTODEV_SHUTDOWN_TIMEOUT_MS']);
  if (!Number.isFinite(n) || n <= 0) { return DEFAULT_SHUTDOWN_TIMEOUT_MS; }
  return Math.min(Math.max(Math.round(n), 100), 120_000);
}

const _steps: StepEntry[] = [];
let _inProgress: Promise<void> | null = null;
let _installed = false;
let _proc: ShutdownProcess = process as unknown as ShutdownProcess;
let _log: (msg: string) => void = (m) => { try { process.stderr.write(m + '\n'); } catch { /* ignore */ } };
let _timeoutMs: number | undefined;

/** Register a teardown step. Steps run in registration order. Returns an unregister fn. */
export function onShutdown(name: string, run: ShutdownStep): () => void {
  const entry: StepEntry = { name, run };
  _steps.push(entry);
  return () => { const i = _steps.indexOf(entry); if (i >= 0) { _steps.splice(i, 1); } };
}

/** True once a shutdown has been requested. */
export function isShuttingDown(): boolean { return _inProgress !== null; }

function _bounded<T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve('timeout'), Math.max(0, ms));
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/**
 * Run every registered step (bounded) and then exit with `exitCode`. Idempotent:
 * a second call while one is running returns the same promise (the first reason
 * and exit code win).
 */
export function requestShutdown(reason: string, exitCode = 0, opts: ShutdownOptions = {}): Promise<void> {
  if (_inProgress) { return _inProgress; }
  const timeoutMs = opts.timeoutMs ?? _timeoutMs ?? shutdownTimeoutMs();
  const log = opts.log ?? _log;
  // Bind the process surface NOW. Reading the module-level `_proc` when the
  // backstop timer / final exit fires would let a later install/reset swap the
  // target under an in-flight teardown — e.g. a test resets `_proc` back to the
  // real process and a stale teardown then calls process.exit(130) on the
  // runner (the gracefulShutdown smoke "exit 130" flake).
  const proc = _proc;
  _inProgress = (async () => {
    const deadline = Date.now() + timeoutMs;
    // Hard backstop: even if a step never settles (or the loop is wedged on a
    // timer), the process exits shortly after the budget.
    const hard = setTimeout(() => {
      log(`[autodev] shutdown exceeded ${timeoutMs}ms — exiting now.`);
      proc.exit(exitCode);
    }, timeoutMs + 500);
    for (const s of [..._steps]) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) { log(`[autodev] shutdown budget spent — skipping "${s.name}".`); continue; }
      try {
        const r = await _bounded(Promise.resolve().then(() => s.run(reason, remaining)), remaining);
        if (r === 'timeout') { log(`[autodev] shutdown step "${s.name}" timed out after ${remaining}ms.`); }
      } catch (err) {
        log(`[autodev] shutdown step "${s.name}" failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    clearTimeout(hard);
    proc.exit(exitCode);
  })();
  return _inProgress;
}

/**
 * Install the SIGINT/SIGTERM handlers (idempotent). First signal → graceful
 * shutdown with exit code 130/143. Any further signal → immediate exit.
 */
export function installShutdownSignals(opts: ShutdownOptions & { proc?: ShutdownProcess } = {}): void {
  if (opts.proc) { _proc = opts.proc; }
  if (opts.log) { _log = opts.log; }
  if (opts.timeoutMs !== undefined) { _timeoutMs = opts.timeoutMs; }
  if (_installed) { return; }
  _installed = true;
  const sigProc = _proc; // the process whose signals these handlers listen to
  let firstAt = 0;
  const handle = (sig: 'SIGINT' | 'SIGTERM'): void => {
    const code = sig === 'SIGINT' ? 130 : 143;
    if (_inProgress) {
      // A repeat that lands right after the first is the SAME stop request
      // delivered twice (terminal Ctrl+C hits the whole process group AND
      // `autodev office` forwards SIGINT to its loops) — not a user asking to
      // force. Only a deliberate second signal skips the graceful teardown.
      if (Date.now() - firstAt < FORCE_EXIT_DEBOUNCE_MS) { return; }
      _log(`[autodev] ${sig} again — forcing exit.`);
      sigProc.exit(code);
      return;
    }
    firstAt = Date.now();
    void requestShutdown(sig, code);
  };
  try {
    sigProc.on('SIGINT', () => handle('SIGINT'));
    sigProc.on('SIGTERM', () => handle('SIGTERM'));
  } catch { /* signal handlers unavailable in this environment */ }
}

/** Test-only: reset module state. */
export function __resetShutdownForTest(): void {
  _steps.length = 0;
  _inProgress = null;
  _installed = false;
  _proc = process as unknown as ShutdownProcess;
  _timeoutMs = undefined;
  _log = (m) => { try { process.stderr.write(m + '\n'); } catch { /* ignore */ } };
}
