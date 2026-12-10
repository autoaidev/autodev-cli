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
//      → first `<root>/<slug>` that is an office (see marker rule) wins
//   4. otherwise     → `<current>/<slug>`, or the default when nothing is set
//
// Default = ~/.autodev/offices/<slug>. Env/config values must be absolute; empty
// values are ignored silently and relative ones with a one-time warning.
//
// Office marker (app contract): in any env/config/legacy root, `<r>/<slug>` only
// counts as an existing office if it contains the empty file `.autodev-office`
// — or, for the app's own default root ~/.autodev-app/offices, if it is a
// non-empty dir. A NEW office dir there gets the marker; an unmarked non-empty
// dir is refused, never adopted. A missing current root (unplugged drive) is an
// error, never recreated. The CLI default root needs no marker (unchanged).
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

/** Empty marker file identifying an office dir in a non-default root. */
export const OFFICE_MARKER = '.autodev-office';

export interface ResolveOfficeRootOptions {
  /** `--base-dir` flag value: the office folder itself (may be relative to cwd). */
  baseDir?: string;
  /** Environment to read AUTODEV_WORKSPACE_ROOT from (default: process.env). */
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  /** User config (~/.autodev/config.json); only the workspace keys are read. */
  config?: { workspaceRoot?: string; workspaceLegacyRoots?: string[] };
  /** Home directory for the default roots (default: os.homedir()). */
  homedir?: string;
  /** Path implementation (default: platform `path`; tests pass path.win32). */
  pathImpl?: path.PlatformPath;
  /** Sink for the relative-path warning (default: console.warn). */
  warn?: (msg: string) => void;
}

/**
 * Where an office lives and how it was chosen.
 *  - 'base-dir' : --base-dir; mkdir -p, no marker.
 *  - 'default'  : ~/.autodev/offices/<slug> (CLI default root); mkdir -p, no marker.
 *  - 'existing' : an office already present in an env/config/legacy root.
 *  - 'new'      : a new office in the current (env/config) root; the root must
 *                 exist, the dir gets the marker.
 */
export interface OfficeLocation {
  dir: string;
  kind: 'base-dir' | 'default' | 'existing' | 'new';
  /** The workspace root `dir` sits in (absent for base-dir). */
  root?: string;
}

const warnedRelative = new Set<string>();

function isDirSync(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}
function isNonEmptyDir(p: string): boolean {
  try { return fs.readdirSync(p).length > 0; } catch { return false; }
}
function hasMarker(dir: string, p: path.PlatformPath): boolean {
  try { return fs.statSync(p.join(dir, OFFICE_MARKER)).isFile(); } catch { return false; }
}

/** Resolve where office `slug` lives (see header for the rules). Read-only. */
export function resolveOfficeLocation(slug: string, opts: ResolveOfficeRootOptions = {}): OfficeLocation {
  const p = opts.pathImpl ?? path;
  const env = opts.env ?? process.env;
  const warn = opts.warn ?? ((m: string) => console.warn(m));
  const home = opts.homedir ?? os.homedir();

  if (opts.baseDir && opts.baseDir.trim()) {
    return { dir: p.resolve(opts.baseDir.trim()), kind: 'base-dir' };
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
  const keyOf = (d: string): string => {
    const r = p.resolve(d);
    return p.sep === '\\' ? r.toLowerCase() : r;
  };

  const envRoot = absRoot('AUTODEV_WORKSPACE_ROOT', env.AUTODEV_WORKSPACE_ROOT);
  const cfgRoot = absRoot('workspaceRoot (~/.autodev/config.json)', opts.config?.workspaceRoot);
  const current = envRoot ?? cfgRoot;
  const legacy = (Array.isArray(opts.config?.workspaceLegacyRoots) ? opts.config!.workspaceLegacyRoots : [])
    .map((r) => absRoot('workspaceLegacyRoots (~/.autodev/config.json)', r))
    .filter((r): r is string => !!r);

  const appSlug = appSafeSeg(slug);
  const defaultRoot = p.join(home, '.autodev', 'offices');
  const defaultDir = p.join(defaultRoot, safeSeg(slug));
  const appDefaultKey = keyOf(p.join(home, '.autodev-app', 'offices'));

  // Sticky: an office that already exists in any known root stays there.
  const roots = [
    ...(current ? [current] : []),
    // When env overrides it, the app's own current root still holds offices.
    ...(envRoot && cfgRoot ? [cfgRoot] : []),
    ...legacy,
  ];
  const seen = new Set<string>();
  for (const root of roots) {
    const dir = p.join(root, appSlug);
    const k = keyOf(dir);
    if (seen.has(k)) { continue; }
    seen.add(k);
    if (!isDirSync(dir)) { continue; }
    if (hasMarker(dir, p) || (keyOf(root) === appDefaultKey && isNonEmptyDir(dir))) {
      return { dir, kind: 'existing', root };
    }
  }
  if (isDirSync(defaultDir)) { return { dir: defaultDir, kind: 'default', root: defaultRoot }; }

  return current
    ? { dir: p.join(current, appSlug), kind: 'new', root: current }
    : { dir: defaultDir, kind: 'default', root: defaultRoot };
}

/** Back-compat: just the office dir from resolveOfficeLocation. */
export function resolveOfficeRoot(slug: string, opts: ResolveOfficeRootOptions = {}): string {
  return resolveOfficeLocation(slug, opts).dir;
}

/**
 * Create the office dir for a resolved location, enforcing the app contract.
 * Returns an error message (caller logs + exits 1) instead of throwing.
 */
export function prepareOfficeDir(loc: OfficeLocation, pathImpl: path.PlatformPath = path): { ok: true } | { ok: false; error: string } {
  const p = pathImpl;
  if (loc.kind === 'base-dir' || loc.kind === 'default') {
    fs.mkdirSync(loc.dir, { recursive: true, mode: 0o700 });
    return { ok: true };
  }
  if (loc.kind === 'existing') { return { ok: true }; }

  // kind === 'new': never recreate a missing custom root (unplugged drive).
  const root = loc.root!;
  if (!isDirSync(root)) {
    return {
      ok: false,
      error: `Your workspace folder ${root} isn't available — is the drive connected? `
        + 'Change it in the AutoDev app Settings → Workspace folder, or pass --base-dir.',
    };
  }
  if (isDirSync(loc.dir)) {
    if (!hasMarker(loc.dir, p) && isNonEmptyDir(loc.dir)) {
      return {
        ok: false,
        error: `${loc.dir} already exists and isn't an AutoDev office folder (no ${OFFICE_MARKER} marker). `
          + 'Move or rename it, or pass --base-dir to use it explicitly.',
      };
    }
  } else {
    fs.mkdirSync(loc.dir, { mode: 0o700 });
  }
  const marker = p.join(loc.dir, OFFICE_MARKER);
  if (!fs.existsSync(marker)) { fs.writeFileSync(marker, ''); }
  return { ok: true };
}
