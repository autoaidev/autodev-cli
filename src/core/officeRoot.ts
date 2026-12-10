import * as os from 'os';
import * as path from 'path';

// ---------------------------------------------------------------------------
// Where `autodev office <slug>` keeps its per-character workspaces.
//
// The desktop app has a configurable "workspace root" (e.g. `D:\AutoDev` when
// the system drive is full) and writes it to ~/.autodev/config.json as
// `workspaceRoot`. The standalone CLI must agree with it. Resolution order:
//
//   1. --base-dir <dir>                → that folder IS the office root
//   2. env AUTODEV_WORKSPACE_ROOT      → <root>/<safeSlug>
//   3. config.json `workspaceRoot`     → <root>/<safeSlug>
//   4. default                         → ~/.autodev/offices/<safeSlug>
//
// Env/config values must be absolute; empty values are ignored silently and a
// relative value is ignored with a one-time warning.
// ---------------------------------------------------------------------------

/** Filesystem-safe path segment (no separators / traversal). */
export function safeSeg(s: string): string {
  return String(s).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '') || 'agent';
}

export interface ResolveOfficeRootOptions {
  /** `--base-dir` flag value: the office folder itself (may be relative to cwd). */
  baseDir?: string;
  /** Environment to read AUTODEV_WORKSPACE_ROOT from (default: process.env). */
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  /** User config (~/.autodev/config.json); only `workspaceRoot` is read. */
  config?: { workspaceRoot?: string };
  /** Home directory for the default root (default: os.homedir()). */
  homedir?: string;
  /** Path implementation (default: platform `path`; tests pass path.win32). */
  pathImpl?: path.PlatformPath;
  /** Sink for the relative-path warning (default: console.warn). */
  warn?: (msg: string) => void;
}

const warnedRelative = new Set<string>();

/** Resolve the absolute per-office workspace root. Pure apart from the one-time warning. */
export function resolveOfficeRoot(slug: string, opts: ResolveOfficeRootOptions = {}): string {
  const p = opts.pathImpl ?? path;
  const env = opts.env ?? process.env;
  const warn = opts.warn ?? ((m: string) => console.warn(m));
  const officeSlug = safeSeg(slug);

  if (opts.baseDir && opts.baseDir.trim()) {
    return p.resolve(opts.baseDir.trim());
  }

  const candidates: Array<[string, unknown]> = [
    ['AUTODEV_WORKSPACE_ROOT', env.AUTODEV_WORKSPACE_ROOT],
    ['workspaceRoot (~/.autodev/config.json)', opts.config?.workspaceRoot],
  ];
  for (const [label, raw] of candidates) {
    if (typeof raw !== 'string') { continue; }
    const v = raw.trim();
    if (!v) { continue; }
    if (!p.isAbsolute(v)) {
      const key = `${label}\0${v}`;
      if (!warnedRelative.has(key)) {
        warnedRelative.add(key);
        warn(`Ignoring ${label}='${v}': workspace root must be an absolute path.`);
      }
      continue;
    }
    return p.join(p.resolve(v), officeSlug);
  }

  return p.join(opts.homedir ?? os.homedir(), '.autodev', 'offices', officeSlug);
}
