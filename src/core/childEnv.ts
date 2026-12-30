/**
 * Environment for processes this CLI starts.
 *
 * The desktop app launches the CLI with ELECTRON_RUN_AS_NODE=1 so Electron
 * runs this process as plain Node. Children must not inherit that variable:
 * a later `code` or `electron` command would then act as Node instead of
 * opening the editor. The exception is a spawn of this CLI's own script
 * through the Electron binary (the office re-exec, the grok keepalive).
 */

export const ELECTRON_RUN_AS_NODE = 'ELECTRON_RUN_AS_NODE';

let captured = false;
/** Set when this process was started with ELECTRON_RUN_AS_NODE. */
let capturedValue: string | undefined;

/**
 * Drop ELECTRON_RUN_AS_NODE from this process so later children do not
 * inherit it. Remembers the value for {@link ownScriptEnv}. Idempotent.
 * Call once at CLI startup, before any child is spawned.
 */
export function captureHostElectronRunAsNode(): void {
  if (captured) { return; }
  captured = true;
  const v = process.env[ELECTRON_RUN_AS_NODE];
  capturedValue = v && v !== '0' ? v : undefined;
  delete process.env[ELECTRON_RUN_AS_NODE];
}

/** True when this process is an Electron binary that must stay in node mode to run a script. */
export function hostNeedsElectronRunAsNode(): boolean {
  return capturedValue !== undefined || !!process.versions?.electron;
}

/**
 * Copy `base` for a child and drop ELECTRON_RUN_AS_NODE.
 * `extra` is applied after the copy. The variable is removed again unless
 * `keepElectronRunAsNode` is set (the caller is starting our own script).
 */
export function childProcessEnv(
  base: NodeJS.ProcessEnv = process.env,
  extra?: Record<string, string | undefined> | null,
  opts?: { keepElectronRunAsNode?: boolean },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) { delete env[k]; }
      else { env[k] = v; }
    }
  }
  if (!opts?.keepElectronRunAsNode) { delete env[ELECTRON_RUN_AS_NODE]; }
  return env;
}

/**
 * Env for `spawn(process.execPath, [ourScript, …])`. Puts ELECTRON_RUN_AS_NODE
 * back when this process is itself running under Electron, so the child stays
 * a Node process instead of opening the app window.
 */
export function ownScriptEnv(
  base: NodeJS.ProcessEnv = process.env,
  extra?: Record<string, string | undefined> | null,
): NodeJS.ProcessEnv {
  const env = childProcessEnv(base, extra);
  if (hostNeedsElectronRunAsNode()) { env[ELECTRON_RUN_AS_NODE] = '1'; }
  return env;
}
