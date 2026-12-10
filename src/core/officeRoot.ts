import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// ---------------------------------------------------------------------------
// Where `autodev office <slug>` keeps its per-character workspaces.
//
// The desktop app has a configurable "workspace root" (e.g. `D:\AutoDev` when
// the system drive is full) and writes it to ~/.autodev/config.json as
// `workspaceRoot`, plus `workspaceLegacyRoots` — older roots that still hold
// offices after the user chose "only use the new folder for new agents". The
// standalone CLI must agree with the app, including its STICKY rule: an office
// that already exists in any known root stays there; only a NEW office goes to
// the current root.
//
//   1. --base-dir <dir>  → that folder IS the office root (no lookup)
//   2. current root = env AUTODEV_WORKSPACE_ROOT, else config `workspaceRoot`
//   3. known roots  = [current, config workspaceRoot (if env overrode it),
//                      ...config workspaceLegacyRoots, default]
//      → first `<root>/<slug>` that exists as a directory wins
//   4. otherwise     → `<current>/<slug>`, or the default when nothing is set
//
// Default = ~/.autodev/offices/<slug>. Env/config values must be absolute; empty
// values are ignored silently and relative ones with a one-time warning.
//
// Slug sanitising: roots shared with the app use `appSafeSeg` (byte-identical to
// autodev-app/src/main/officeSanitize.ts safeSeg) so both resolve the same
// folder. The CLI-only default root keeps the original CLI `safeSeg`, so an
// office a user already has under ~/.autodev/offices/<slug> never moves.
// ---------------------------------------------------------------------------

/**
 * Original CLI path-segment sanitiser (runs of other chars → '-', strip leading/
 * trailing '-'/'.'). Used for the default ~/.autodev/offices root and for
 * per-character dirs; unchanged so existing workspaces keep their paths.
 */
export function safeSeg(s: string): string {
  return String(s).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '') || 'agent';
}

/**
 * Exact mirror of the desktop app's officeSanitize.safeSeg: drop every char
 * outside [A-Za-z0-9._-], strip leading dots, cap at 64, never empty ('x').
 * Keep in sync with autodev-app — parity vectors live in test/officeRoot.smoke.mjs.
 */
export function appSafeSeg(s: unknown): string {
  return String(s ?? '')
    .replace(/[^A-Za-z0-9._-]/g, '')
    .replace(/^\.+/, '')
    .slice(0, 64) || 'x';
}

export interface ResolveOfficeRootOptions {
  /** `--base-dir` flag value: the office folder itself (may be relative to cwd). */
  baseDir?: string;
  /** Environment to read AUTODEV_WORKSPACE_ROOT from (default: process.env). */
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  /** User config (~/.autodev/config.json); only the workspace keys are read. */
  config?: { workspaceRoot?: string; workspaceLegacyRoots?: string[] };
  /** Home directory for the default root (default: os.homedir()). */
  homedir?: string;
  /** Path implementation (default: platform `path`; tests pass path.win32). */
  pathImpl?: path.PlatformPath;
  /** Sink for the relative-path warning (default: console.warn). */
  warn?: (msg: string) => void;
  /** Directory probe (default: fs.statSync(p).isDirectory()). */
  isDir?: (p: string) => boolean;
}

const warnedRelative = new Set<string>();

function defaultIsDir(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/** Resolve the absolute per-office workspace root (see header for the rules). */
export function resolveOfficeRoot(slug: string, opts: ResolveOfficeRootOptions = {}): string {
  const p = opts.pathImpl ?? path;
  const env = opts.env ?? process.env;
  const warn = opts.warn ?? ((m: string) => console.warn(m));
  const isDir = opts.isDir ?? defaultIsDir;

  if (opts.baseDir && opts.baseDir.trim()) {
    return p.resolve(opts.baseDir.trim());
  }

  // Absolute-or-nothing normaliser for env/config roots.
  const absRoot = (label: string, raw: unknown): string | null => {
    if (typeof raw !== 'string') { return null; }
    const v = raw.trim();
    if (!v) { return null; }
    if (!p.isAbsolute(v)) {
      const key = `${label}\0${v}`;
      if (!warnedRelative.has(key)) {
        warnedRelative.add(key);
        warn(`Ignoring ${label}='${v}': workspace root must be an absolute path.`);
      }
      return null;
    }
    return p.resolve(v);
  };

  const envRoot = absRoot('AUTODEV_WORKSPACE_ROOT', env.AUTODEV_WORKSPACE_ROOT);
  const cfgRoot = absRoot('workspaceRoot (~/.autodev/config.json)', opts.config?.workspaceRoot);
  const current = envRoot ?? cfgRoot;
  const legacy = (Array.isArray(opts.config?.workspaceLegacyRoots) ? opts.config!.workspaceLegacyRoots : [])
    .map((r) => absRoot('workspaceLegacyRoots (~/.autodev/config.json)', r))
    .filter((r): r is string => !!r);

  const appSlug = appSafeSeg(slug);
  const defaultDir = p.join(opts.homedir ?? os.homedir(), '.autodev', 'offices', safeSeg(slug));

  // Sticky: an office that already exists in any known root stays there.
  const candidates = [
    ...(current ? [current] : []),
    // When env overrides it, the app's own current root still holds offices.
    ...(envRoot && cfgRoot ? [cfgRoot] : []),
    ...legacy,
  ].map((r) => p.join(r, appSlug));
  candidates.push(defaultDir);
  const seen = new Set<string>();
  for (const dir of candidates) {
    const key = p.sep === '\\' ? dir.toLowerCase() : dir;
    if (seen.has(key)) { continue; }
    seen.add(key);
    if (isDir(dir)) { return dir; }
  }

  return current ? p.join(current, appSlug) : defaultDir;
}
