import * as fs from 'fs';
import * as path from 'path';
import { spawn, ChildProcess } from 'child_process';
import { childProcessEnv } from './childEnv';
import { killProcessTreeAndWait } from './killProcessTree';

// ---------------------------------------------------------------------------
// Shared abstractions — injected into TaskLoopRunner and sendPromptToAi so that
// the core loop logic works both inside VS Code and as a standalone Node.js SDK.
// ---------------------------------------------------------------------------

export interface IDisposable {
  dispose(): void;
}

/**
 * Watches a file path for change/create events.
 * VS Code implementation uses `vscode.workspace.createFileSystemWatcher`.
 * Node.js implementation uses `fs.watch` on the parent directory.
 */
export interface IFileWatcher {
  watch(filePath: string, onChange: () => void): IDisposable;
}

/**
 * Launches a shell command in a named context.
 * VS Code implementation creates an integrated terminal.
 * Node.js implementation uses `child_process.spawn`.
 */
export interface IProcessLauncher {
  launch(cmd: string, name: string, cwd: string): void;
  /**
   * Kill every process this launcher started that is still running — the whole
   * process TREE of each (killProcessTree), not just the shell — and resolve once
   * they have exited. Resolves true when nothing launched is left running (also
   * when nothing was running), false when something survived the wait. Never
   * throws. This is the per-turn-CLI fallback of the harness cancel: the loop
   * calls `provider.cancel?.(root, log)` first and, if that is absent or resolves
   * false, `launcher.killActive?.()` (docs/HARNESS-API-PLAN.md §5.1).
   * Optional: a launcher that cannot track its children (a VS Code terminal) omits it.
   */
  killActive?(): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Node.js implementations
// ---------------------------------------------------------------------------

/**
 * Watches the parent directory of `filePath` and fires `onChange` whenever
 * the target file changes or is created.  Handles non-existent directories
 * gracefully (watcher is a no-op until the directory appears).
 */
export class NodeFileWatcher implements IFileWatcher {
  watch(filePath: string, onChange: () => void): IDisposable {
    const dir = path.dirname(filePath);
    const base = path.basename(filePath);
    let watcher: fs.FSWatcher | undefined;
    try {
      if (fs.existsSync(dir)) {
        watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
          if (filename === base) { onChange(); }
        });
      }
    } catch { /* directory may not exist yet — no-op watcher */ }
    return { dispose: () => { try { watcher?.close(); } catch { /* ignore */ } } };
  }
}

/**
 * Where launched children write. `'inherit'` (default): the child shares this
 * process's stdin/stdout/stderr. `'stderr'`: stdin is ignored and the child's
 * stdout AND stderr are piped to this process's stderr — used by
 * `autodev harness stdio`, whose stdout belongs to JSON-RPC and whose stdin
 * carries requests (docs/HARNESS-API-PLAN.md §7.3, stdout hygiene).
 */
export type LaunchOutputMode = 'inherit' | 'stderr';

let _launchOutput: LaunchOutputMode = 'inherit';

/** Process-wide launcher output mode (see LaunchOutputMode). */
export function setLaunchOutputMode(mode: LaunchOutputMode): void { _launchOutput = mode; }
export function launchOutputMode(): LaunchOutputMode { return _launchOutput; }

/**
 * Spawns a shell process (stdout/stderr inherited to the parent process, or
 * piped to its stderr in `'stderr'` launch-output mode).
 * On Windows uses `powershell -Command`; on Unix uses `/bin/sh -c`.
 */
export class NodeProcessLauncher implements IProcessLauncher {
  /** Live children by pid. An entry is removed on `exit`/`error`, so the map only
   *  ever holds processes that are still running (bounded by concurrent launches). */
  private readonly _active = new Map<number, ChildProcess>();

  launch(cmd: string, name: string, cwd: string): void {
    const [shell, flag] = process.platform === 'win32'
      ? ['powershell', '-Command']
      : ['/bin/sh', '-c'];
    const toStderr = _launchOutput === 'stderr';
    const proc = spawn(shell, [flag, cmd], {
      cwd,
      env: childProcessEnv(),
      stdio: toStderr ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      detached: false,
    });
    if (toStderr) {
      // Both streams → our stderr (never our stdout). end:false — stderr stays open.
      proc.stdout?.pipe(process.stderr, { end: false });
      proc.stderr?.pipe(process.stderr, { end: false });
    }
    const pid = proc.pid;
    if (typeof pid === 'number') {
      this._active.set(pid, proc);
      proc.once('exit', () => { this._active.delete(pid); });
    }
    proc.on('error', (err) => {
      if (typeof pid === 'number') { this._active.delete(pid); }
      console.error(`[${name}] spawn error:`, err.message);
    });
  }

  /** Pids of launched processes that are still running (test/diagnostic seam). */
  get activePids(): number[] { return [...this._active.keys()]; }

  async killActive(timeoutMs = 10_000): Promise<boolean> {
    try {
      const procs = [...this._active.values()];
      if (procs.length === 0) { return true; }
      const results = await Promise.all(procs.map(async (proc) => {
        const exited = (proc.exitCode !== null || proc.signalCode !== null)
          ? Promise.resolve(true)
          : new Promise<boolean>((resolve) => {
            const t = setTimeout(() => resolve(false), timeoutMs);
            proc.once('exit', () => { clearTimeout(t); resolve(true); });
          });
        const treeGone = typeof proc.pid === 'number'
          ? killProcessTreeAndWait(proc.pid, { timeoutMs })
          : Promise.resolve(true);
        const [a, b] = await Promise.all([exited, treeGone]);
        return a && b;
      }));
      return results.every(Boolean);
    } catch {
      return false;
    }
  }
}
