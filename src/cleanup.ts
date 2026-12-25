import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// ---------------------------------------------------------------------------
// Stale AutoDev temp directories.
//
// Product code already removes the dirs it creates (mcp doctor, pr body files,
// remote runs). This is the broom for the ones a crash left behind: only
// direct children of the temp directory, only names AutoDev itself uses, only
// the current user's, only old enough, and (on Linux) not the cwd or an open
// file of a live process.
//
// Symlinks are never followed. A matching symlink is left in place so a link
// that points outside the temp directory cannot be used to delete something
// else. Size and delete walks lstat every entry and stop at a depth / entry
// cap rather than recursing without a bound.
// ---------------------------------------------------------------------------

/** Default age: directories newer than this are kept. */
export const DEFAULT_OLDER_THAN_MS = 24 * 60 * 60 * 1000;

/** How deep a single temp directory may be walked before it is left alone. */
export const DEFAULT_MAX_DEPTH = 32;

/** How many entries a single temp directory may contain before it is left alone. */
export const DEFAULT_MAX_ENTRIES = 20_000;

/**
 * Directory-name prefixes AutoDev creates under the temp directory.
 * Longest match wins. `autodev-` is the family prefix: every mkdtemp / tmpdir
 * path in src today starts with it, so a new sibling in the same family is
 * covered without a code change here.
 *
 *   autodev-pr-           src/git/prFlow.ts
 *   autodev-mcp-doctor-   src/mcpDoctor.ts
 *   autodev-remote-       src/remote/run.ts
 *   autodev-harness-      src/harness/api.ts fallback socket directory
 *   autodev-grok-         src/providers/grok/leader.ts (socket file; only dirs are removed)
 */
export const KNOWN_TEMP_PREFIXES: readonly string[] = [
  'autodev-mcp-doctor-',
  'autodev-remote-',
  'autodev-harness-',
  'autodev-pr-',
  'autodev-grok-',
  'autodev-',
];

const PREFIXES_BY_LENGTH = [...KNOWN_TEMP_PREFIXES].sort((a, b) => b.length - a.length);

export function prefixFor(name: string): string | null {
  for (const prefix of PREFIXES_BY_LENGTH) {
    if (name.startsWith(prefix)) { return prefix; }
  }
  return null;
}

const DURATION_UNITS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** Parse `24h`, `30m`, `2d`, `0s`, `1.5h`. Returns null when the text is not a duration. */
export function parseOlderThan(raw: string): number | null {
  const m = /^(\d+(?:\.\d+)?)(s|m|h|d)$/.exec(raw.trim());
  if (!m) { return null; }
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 0) { return null; }
  return Math.round(n * DURATION_UNITS[m[2]]);
}

export function formatDuration(ms: number): string {
  if (ms === 0) { return '0s'; }
  // A single day is shown as 24h so the default flag and the summary match.
  if (ms % 86_400_000 === 0 && ms >= 2 * 86_400_000) { return `${ms / 86_400_000}d`; }
  if (ms % 3_600_000 === 0) { return `${ms / 3_600_000}h`; }
  if (ms % 60_000 === 0) { return `${ms / 60_000}m`; }
  if (ms % 1000 === 0) { return `${ms / 1000}s`; }
  return `${ms}ms`;
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) { return '0 B'; }
  if (n < 1024) { return `${Math.round(n)} B`; }
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(1)} ${units[i]}`;
}

export interface CleanupOptions {
  /** Directory to scan. Default `os.tmpdir()`. Tests pass a fake directory. */
  tmpdir?: string;
  /** Keep anything newer than this. Default 24h. `0` removes every match that is not in use. */
  olderThanMs?: number;
  /** Clock for the age check. Default `Date.now()`. */
  now?: number;
  /** Delete matches. Default false: report only. */
  yes?: boolean;
  /**
   * Only this uid's directories. `null` skips the check (Windows).
   * Default is `process.getuid()` when the platform has it.
   */
  uid?: number | null;
  /** Linux reads /proc. Default true on linux, false elsewhere (age only). */
  checkInUse?: boolean;
  /** In-use paths, for tests. When set, /proc is not read. */
  inUsePaths?: readonly string[];
  /** Replacement for `/proc`, for tests. */
  procRoot?: string;
  platform?: NodeJS.Platform;
  maxDepth?: number;
  maxEntries?: number;
}

export interface PrefixTotal {
  prefix: string;
  count: number;
  bytes: number;
}

export interface CleanupResult {
  tmpdir: string;
  dryRun: boolean;
  olderThanMs: number;
  prefixes: PrefixTotal[];
  eligible: number;
  bytes: number;
  removed: number;
  removedBytes: number;
  skippedInUse: number;
  skippedFresh: number;
  skippedOtherOwner: number;
  skippedSymlink: number;
  skippedUnsafe: number;
  errors: string[];
}

interface Candidate {
  full: string;
  prefix: string;
  bytes: number;
}

/**
 * Paths a live process is using: its cwd, every absolute open file, and the
 * filesystem path of an open Unix socket (`socket:[inode]` in an fd symlink,
 * resolved through `<proc>/net/unix`). Unreadable processes are skipped.
 * Non-absolute targets (`pipe:`, `anon_inode:`) are ignored. ` (deleted)`
 * suffixes are stripped.
 *
 * `/proc/<pid>/cwd` and fd targets are canonical. Callers must compare them
 * with `realpath` of a candidate, not only the path it was opened through.
 */
export function collectInUsePaths(procRoot: string): string[] {
  const out: string[] = [];
  const socketInodes = new Set<string>();
  let entries: string[];
  try { entries = fs.readdirSync(procRoot); } catch { return out; }
  for (const pid of entries) {
    if (!/^[0-9]+$/.test(pid)) { continue; }
    const base = path.join(procRoot, pid);
    considerLink(out, socketInodes, path.join(base, 'cwd'));
    let fds: string[] = [];
    try { fds = fs.readdirSync(path.join(base, 'fd')); } catch { /* another user's process */ }
    for (const fd of fds) { considerLink(out, socketInodes, path.join(base, 'fd', fd)); }
  }
  absorbUnixSockets(procRoot, socketInodes, out);
  return out;
}

function considerLink(out: string[], socketInodes: Set<string>, linkPath: string): void {
  let target: string;
  try { target = fs.readlinkSync(linkPath); } catch { return; }
  if (target.endsWith(' (deleted)')) { target = target.slice(0, -' (deleted)'.length); }
  const sock = /^socket:\[(\d+)\]$/.exec(target);
  if (sock) { socketInodes.add(sock[1]); return; }
  if (!path.isAbsolute(target)) { return; }
  out.push(target);
}

/** Map socket inodes a live process holds to absolute paths from `<proc>/net/unix`. */
function absorbUnixSockets(procRoot: string, inodes: Set<string>, out: string[]): void {
  if (inodes.size === 0) { return; }
  let text: string;
  try { text = fs.readFileSync(path.join(procRoot, 'net', 'unix'), 'utf8'); } catch { return; }
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('Num')) { continue; }
    const parts = trimmed.split(/\s+/);
    // Num RefCount Protocol Flags Type St Inode Path — the path may contain spaces.
    if (parts.length < 8 || !inodes.has(parts[6])) { continue; }
    const sockPath = parts.slice(7).join(' ');
    if (!path.isAbsolute(sockPath)) { continue; }
    out.push(sockPath);
    try {
      const real = fs.realpathSync(sockPath);
      if (real !== sockPath) { out.push(real); }
    } catch { /* the socket path is already gone */ }
  }
}

const OPEN_DIR_NOFOLLOW = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | (fs.constants.O_NOFOLLOW ?? 0);

/**
 * List a directory without following a symlink swapped into its path.
 * The directory is opened with `O_NOFOLLOW`, then read through the fd
 * (`/proc/self/fd` or `/dev/fd`) so a later rename cannot redirect the walk.
 */
export function listDirNoFollow(dir: string): string[] {
  const fd = fs.openSync(dir, OPEN_DIR_NOFOLLOW);
  try {
    const via = process.platform === 'linux' ? `/proc/self/fd/${fd}`
      : process.platform === 'darwin' ? `/dev/fd/${fd}`
      : null;
    if (via) { return fs.readdirSync(via); }
    return fs.readdirSync(dir);
  } finally {
    fs.closeSync(fd);
  }
}

function isNotADirectory(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ELOOP' || code === 'ENOTDIR' || code === 'ENOENT';
}

function pathInside(dir: string, candidate: string): boolean {
  const root = path.resolve(dir);
  const child = path.resolve(candidate);
  return child === root || child.startsWith(root + path.sep);
}

function isInUse(dir: string, inUse: readonly string[]): boolean {
  for (const raw of inUse) {
    if (raw && pathInside(dir, raw)) { return true; }
  }
  return false;
}

interface Budget { n: number; bad: boolean }

/**
 * Byte size of a tree. Symlinks contribute their own length and are not
 * followed. A different device, a depth past the cap, or an entry past the
 * cap marks the tree unsafe to delete (the caller leaves it in place).
 */
function measure(p: string, depth: number, maxDepth: number, maxEntries: number, budget: Budget, rootDev: number): number {
  if (budget.n >= maxEntries) { budget.bad = true; return 0; }
  budget.n++;
  let st: fs.Stats;
  try { st = fs.lstatSync(p); } catch { return 0; }
  if (st.isSymbolicLink()) { return st.size; }
  if (!st.isDirectory()) { return st.size; }
  if (st.dev !== rootDev) { budget.bad = true; return st.size; }
  if (depth >= maxDepth) { budget.bad = true; return st.size; }
  let total = st.size;
  let names: string[];
  try { names = listDirNoFollow(p); } catch (err) {
    // A symlink swapped in after lstat must not be walked for its size.
    if (isNotADirectory(err)) { return total; }
    budget.bad = true;
    return total;
  }
  for (const name of names) {
    total += measure(path.join(p, name), depth + 1, maxDepth, maxEntries, budget, rootDev);
    if (budget.bad) { break; }
  }
  return total;
}

/**
 * Remove a directory without following symlinks. Throws when the cap is hit
 * so a tree that grew past the cap mid-delete is reported instead of walked
 * without a bound. ENOENT (already gone) is ignored.
 */
function safeRemove(root: string, maxDepth: number, maxEntries: number): void {
  const stack: { p: string; depth: number; expanded: boolean }[] = [{ p: root, depth: 0, expanded: false }];
  let seen = 0;
  while (stack.length > 0) {
    const cur = stack[stack.length - 1];
    let st: fs.Stats;
    try { st = fs.lstatSync(cur.p); } catch { stack.pop(); continue; }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      if (seen >= maxEntries) { throw new Error(`entry cap at ${cur.p}`); }
      seen++;
      try { fs.unlinkSync(cur.p); } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') { throw err; }
      }
      stack.pop();
      continue;
    }
    if (!cur.expanded) {
      if (cur.depth >= maxDepth) { throw new Error(`depth cap at ${cur.p}`); }
      if (seen >= maxEntries) { throw new Error(`entry cap at ${cur.p}`); }
      seen++;
      cur.expanded = true;
      let names: string[];
      try { names = listDirNoFollow(cur.p); } catch (err) {
        if (!isNotADirectory(err)) { throw err; }
        // The directory was replaced by a symlink or file. Unlink that
        // replacement only — never the thing a link points at.
        try {
          const now = fs.lstatSync(cur.p);
          if (now.isSymbolicLink() || !now.isDirectory()) { fs.unlinkSync(cur.p); }
        } catch (gone) {
          if ((gone as NodeJS.ErrnoException).code !== 'ENOENT') { throw gone; }
        }
        stack.pop();
        continue;
      }
      for (let i = names.length - 1; i >= 0; i--) {
        stack.push({ p: path.join(cur.p, names[i]), depth: cur.depth + 1, expanded: false });
      }
      continue;
    }
    try { fs.rmdirSync(cur.p); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') { throw err; }
    }
    stack.pop();
  }
}

function isDirectChild(tmpdir: string, name: string, full: string): boolean {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes(path.sep)) {
    return false;
  }
  const parent = path.resolve(tmpdir);
  const child = path.resolve(full);
  return path.dirname(child) === parent && path.basename(child) === name;
}

function emptyResult(tmpdir: string, olderThanMs: number, dryRun: boolean): CleanupResult {
  return {
    tmpdir, dryRun, olderThanMs, prefixes: [],
    eligible: 0, bytes: 0, removed: 0, removedBytes: 0,
    skippedInUse: 0, skippedFresh: 0, skippedOtherOwner: 0, skippedSymlink: 0, skippedUnsafe: 0,
    errors: [],
  };
}

export function runCleanup(opts: CleanupOptions = {}): CleanupResult {
  const tmpdir = opts.tmpdir ?? os.tmpdir();
  const olderThanMs = opts.olderThanMs ?? DEFAULT_OLDER_THAN_MS;
  const now = opts.now ?? Date.now();
  const yes = opts.yes === true;
  const platform = opts.platform ?? process.platform;
  const checkInUse = opts.checkInUse ?? platform === 'linux';
  const uid = opts.uid === undefined
    ? (typeof process.getuid === 'function' ? process.getuid() : null)
    : opts.uid;
  const maxDepth = opts.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const result = emptyResult(tmpdir, olderThanMs, !yes);

  let names: string[];
  try { names = fs.readdirSync(tmpdir); } catch (err) {
    result.errors.push(`cannot read ${tmpdir}: ${(err as Error).message}`);
    return result;
  }

  let tmpDev: number | null = null;
  try { tmpDev = fs.lstatSync(tmpdir).dev; } catch { tmpDev = null; }

  const loadInUse = (): string[] => {
    if (!checkInUse) { return []; }
    if (opts.inUsePaths) { return [...opts.inUsePaths]; }
    return collectInUsePaths(opts.procRoot ?? '/proc');
  };
  let inUse = loadInUse();

  let realTmp: string;
  try { realTmp = fs.realpathSync(tmpdir); } catch { realTmp = path.resolve(tmpdir); }

  const pending: { full: string; prefix: string; dev: number; real: string }[] = [];
  for (const name of names) {
    const prefix = prefixFor(name);
    if (!prefix || !isDirectChild(tmpdir, name, path.join(tmpdir, name))) { continue; }
    const full = path.join(tmpdir, name);
    let st: fs.Stats;
    try { st = fs.lstatSync(full); } catch { continue; }
    if (st.isSymbolicLink()) { result.skippedSymlink++; continue; }
    if (!st.isDirectory()) { continue; }
    if (uid !== null && typeof st.uid === 'number' && st.uid !== uid) { result.skippedOtherOwner++; continue; }
    if (now - st.mtimeMs < olderThanMs) { result.skippedFresh++; continue; }
    if (tmpDev !== null && st.dev !== tmpDev) { result.skippedUnsafe++; continue; }
    // realpath only the candidate itself (it is a real directory, not a link)
    // to refuse a path that does not stay inside the temp directory. /proc
    // reports the canonical path, so the in-use check uses both spellings.
    let realChild: string;
    try {
      realChild = fs.realpathSync(full);
      if (!pathInside(realTmp, realChild) || realChild === realTmp) { result.skippedUnsafe++; continue; }
    } catch { result.skippedUnsafe++; continue; }
    if (checkInUse && (isInUse(full, inUse) || isInUse(realChild, inUse))) { result.skippedInUse++; continue; }
    pending.push({ full, prefix, dev: st.dev, real: realChild });
  }

  if (yes && checkInUse && !opts.inUsePaths) {
    inUse = loadInUse();
  }

  const groups = new Map<string, PrefixTotal>();
  const ready: Candidate[] = [];
  for (const item of pending) {
    let realNow = item.real;
    try { realNow = fs.realpathSync(item.full); } catch { result.skippedUnsafe++; continue; }
    if (!pathInside(realTmp, realNow) || realNow === realTmp) { result.skippedUnsafe++; continue; }
    if (yes && checkInUse && (isInUse(item.full, inUse) || isInUse(realNow, inUse))) {
      result.skippedInUse++;
      continue;
    }
    const budget: Budget = { n: 0, bad: false };
    const bytes = measure(item.full, 0, maxDepth, maxEntries, budget, item.dev);
    if (budget.bad) { result.skippedUnsafe++; continue; }
    const g = groups.get(item.prefix) ?? { prefix: item.prefix, count: 0, bytes: 0 };
    g.count++;
    g.bytes += bytes;
    groups.set(item.prefix, g);
    ready.push({ full: item.full, prefix: item.prefix, bytes });
  }

  result.prefixes = [...groups.values()].sort((a, b) => a.prefix.localeCompare(b.prefix));
  result.eligible = ready.length;
  result.bytes = ready.reduce((sum, c) => sum + c.bytes, 0);

  if (!yes) { return result; }

  for (const c of ready) {
    try {
      // One more lstat: a symlink swapped in after the scan must be unlinked
      // only as a link, never as a tree walk of its target. Skip that case.
      const again = fs.lstatSync(c.full);
      if (again.isSymbolicLink() || !again.isDirectory()) { result.skippedSymlink++; continue; }
      safeRemove(c.full, maxDepth, maxEntries);
      result.removed++;
      result.removedBytes += c.bytes;
    } catch (err) {
      result.errors.push(`${c.full}: ${(err as Error).message}`);
    }
  }
  return result;
}

function dirWord(n: number): string { return n === 1 ? 'dir' : 'dirs'; }

export function formatCleanupReport(r: CleanupResult): string {
  const age = formatDuration(r.olderThanMs);
  const lines: string[] = [];
  if (r.dryRun) {
    lines.push(`AutoDev cleanup: dry run in ${r.tmpdir} (older than ${age})`);
  } else {
    lines.push(`AutoDev cleanup: removed ${r.removed} ${dirWord(r.removed)}, ${formatBytes(r.removedBytes)} from ${r.tmpdir} (older than ${age})`);
  }
  if (r.prefixes.length === 0) {
    lines.push('  no matching directories');
  } else {
    for (const p of r.prefixes) {
      const label = p.prefix.padEnd(22);
      const count = String(p.count).padStart(5);
      const word = dirWord(p.count).padEnd(4);
      const size = formatBytes(p.bytes).padStart(10);
      lines.push(`  ${label} ${count} ${word} ${size}`);
    }
  }
  const skips: string[] = [];
  if (r.skippedInUse) { skips.push(`${r.skippedInUse} in use`); }
  if (r.skippedFresh) { skips.push(`${r.skippedFresh} newer`); }
  if (r.skippedOtherOwner) { skips.push(`${r.skippedOtherOwner} other owner`); }
  if (r.skippedSymlink) { skips.push(`${r.skippedSymlink} symlink`); }
  if (r.skippedUnsafe) { skips.push(`${r.skippedUnsafe} unsafe`); }
  if (skips.length > 0) { lines.push(`skipped: ${skips.join(', ')}`); }
  if (r.dryRun) {
    lines.push(`${r.eligible} ${dirWord(r.eligible)}, ${formatBytes(r.bytes)}. Re-run with --yes to delete.`);
  }
  if (r.errors.length > 0) {
    lines.push(`errors: ${r.errors.length}`);
    for (const e of r.errors) { lines.push(`  ${e}`); }
  }
  return lines.join('\n') + '\n';
}
