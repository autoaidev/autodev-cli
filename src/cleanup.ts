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
// cap rather than recursing without a bound. On Linux, delete uses the
// directory file descriptor from that walk, so a parent path swapped for a
// symlink is not what unlink or rmdir resolves.
// ---------------------------------------------------------------------------

/** Default age: directories newer than this are kept. */
export const DEFAULT_OLDER_THAN_MS = 24 * 60 * 60 * 1000;

/** How deep a single temp directory may be walked before it is left alone. */
export const DEFAULT_MAX_DEPTH = 32;

/** How many entries a single temp directory may contain before it is left alone. */
export const DEFAULT_MAX_ENTRIES = 20_000;

/**
 * Exact directory names AutoDev creates under the temp directory.
 * `mkdtemp` appends 6 `[A-Za-z0-9]` characters. The harness fallback directory
 * ends in a 16-hex sha256 prefix. A name that only starts with `autodev-`
 * (a clone, a backup, `autodev-cli/`) does not match.
 *
 *   autodev-pr-              src/git/prFlow.ts            mkdtemp, 6 chars
 *   autodev-mcp-doctor-      src/mcpDoctor.ts             mkdtemp, 6 chars
 *   autodev-remote-          src/remote/run.ts            mkdtemp, 6 chars
 *   autodev-remote-task-     desktop app per-task dir     mkdtemp, 6 chars
 *   autodev-harness-         src/harness/api.ts           16 lowercase hex
 *
 * `autodev-grok-<hash>.sock` (src/providers/grok/leader.ts) is a socket file,
 * never a directory, so it is not listed here.
 */
const NAME_SHAPES: readonly (readonly [string, RegExp])[] = [
  ['autodev-mcp-doctor-', /^autodev-mcp-doctor-[A-Za-z0-9]{6}$/],
  ['autodev-remote-task-', /^autodev-remote-task-[A-Za-z0-9]{6}$/],
  ['autodev-remote-', /^autodev-remote-[A-Za-z0-9]{6}$/],
  ['autodev-pr-', /^autodev-pr-[A-Za-z0-9]{6}$/],
  ['autodev-harness-', /^autodev-harness-[0-9a-f]{16}$/],
];
export const KNOWN_TEMP_PREFIXES: readonly string[] = NAME_SHAPES.map(([p]) => p);

export function prefixFor(name: string): string | null {
  for (const [prefix, re] of NAME_SHAPES) {
    if (re.test(name)) { return prefix; }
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
  /**
   * Test hook. Called with the parent directory immediately before each child
   * is removed, so a test can swap that parent for a symlink and prove the
   * delete stops. Production callers leave it unset.
   */
  beforeChild?: (parent: string) => void;
  /**
   * Test hook. Called with the child path after the parent check and
   * immediately before the unlink or rmdir syscall. Production callers leave
   * it unset.
   */
  beforeUnlink?: (child: string) => void;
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
  /** Non-fatal notes (for example `/proc` could not be read). */
  warnings: string[];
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
 * (`/proc/self/fd` or `/dev/fd`). This covers the listing only. Deletes
 * re-check the parent before each child, because Node has no unlinkat.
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

/**
 * Names of the direct children of any of `roots` that contain an in-use path.
 * Built once. Looking a candidate up is a Set hit, not a walk of every open path.
 */
export function busyChildNames(roots: readonly string[], inUse: readonly string[]): Set<string> {
  const out = new Set<string>();
  const normalized = roots.map((r) => path.resolve(r));
  for (const raw of inUse) {
    if (!raw) { continue; }
    const abs = path.resolve(raw);
    for (const root of normalized) {
      const rel = path.relative(root, abs);
      // `..foo` is a real name. Only `..` and `../…` escape the root.
      if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) { continue; }
      out.add(rel.split(path.sep)[0]);
    }
  }
  return out;
}

interface Budget { n: number; bad: boolean }

/**
 * Byte size of a tree. Symlinks contribute their own length and are not
 * followed. A different device, a depth past the cap, an entry past the
 * cap, a directory owned by someone else, or a directory other users can
 * write (`mode & 0o002`, POSIX only) marks the tree unsafe to delete.
 */
function measure(
  p: string, depth: number, maxDepth: number, maxEntries: number,
  budget: Budget, rootDev: number, uid: number | null, posix: boolean,
): number {
  if (budget.n >= maxEntries) { budget.bad = true; return 0; }
  budget.n++;
  let st: fs.Stats;
  try { st = fs.lstatSync(p); } catch { return 0; }
  if (st.isSymbolicLink()) { return st.size; }
  if (!st.isDirectory()) { return st.size; }
  if (st.dev !== rootDev) { budget.bad = true; return st.size; }
  // Someone else can rename an entry here while we delete. Leave the tree.
  if ((uid !== null && st.uid !== uid) || (posix && (st.mode & 0o002) !== 0)) {
    budget.bad = true;
    return st.size;
  }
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
    total += measure(path.join(p, name), depth + 1, maxDepth, maxEntries, budget, rootDev, uid, posix);
    if (budget.bad) { break; }
  }
  return total;
}

/** Newest mtime of `dir` and its direct children (the top two levels). Symlinks are not followed. */
function newestTwoLevels(dir: string, selfMtimeMs: number): number {
  let newest = selfMtimeMs;
  let names: string[];
  try { names = listDirNoFollow(dir); } catch { return newest; }
  for (const name of names) {
    try {
      const st = fs.lstatSync(path.join(dir, name));
      if (st.mtimeMs > newest) { newest = st.mtimeMs; }
    } catch { /* raced away */ }
  }
  return newest;
}

/** Reject a directory another user owns or that other users can write. */
function assertOwned(st: fs.Stats, p: string, uid: number | null, posix: boolean): void {
  if (uid !== null && st.uid !== uid) {
    throw new Error(`unsafe during delete: ${p}`);
  }
  // POSIX only. On Windows Node's mode is a synthetic 0666/0777, so this bit
  // would mark every directory unsafe and the command would never delete.
  if (posix && (st.mode & 0o002) !== 0) {
    throw new Error(`unsafe during delete: ${p}`);
  }
}

function assertEntryName(name: string): void {
  if (
    name === '' || name === '.' || name === '..'
    || name.includes('/') || name.includes('\\') || name.includes('\0')
  ) {
    throw new Error(`refusing to delete unsafe name: ${name}`);
  }
}

/**
 * Remove a directory without following symlinks. Throws when the cap is hit
 * so a tree that grew past the cap mid-delete is reported instead of walked
 * without a bound. ENOENT (already gone) is ignored.
 *
 * On Linux the walk uses `/proc/self/fd/<fd>` so unlink and rmdir hit the
 * directory that was opened, not a symlink later swapped into its path.
 * Elsewhere Node has no unlinkat; the parent is re-stated before each syscall
 * and a detected swap stops the delete. A swap that lands after that check
 * and before the syscall can still be followed on those platforms.
 */
function safeRemove(
  root: string, maxDepth: number, maxEntries: number, realTmp: string,
  rootDev: number, uid: number | null, posix: boolean,
  beforeChild?: (parent: string) => void,
  beforeUnlink?: (child: string) => void,
): void {
  if (process.platform === 'linux' && linuxDirFdWorks(realTmp)) {
    safeRemoveLinux(root, maxDepth, maxEntries, realTmp, rootDev, uid, posix, beforeChild, beforeUnlink);
    return;
  }
  safeRemoveByPath(root, maxDepth, maxEntries, realTmp, rootDev, uid, posix, beforeChild, beforeUnlink);
}

/** True when this process can address an opened directory through /proc. */
function linuxDirFdWorks(realTmp: string): boolean {
  let fd: number;
  try { fd = fs.openSync(realTmp, OPEN_DIR_NOFOLLOW); } catch { return false; }
  try {
    fs.lstatSync(`/proc/self/fd/${fd}`);
    return true;
  } catch {
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

function safeRemoveLinux(
  root: string, maxDepth: number, maxEntries: number, realTmp: string,
  rootDev: number, uid: number | null, posix: boolean,
  beforeChild?: (parent: string) => void,
  beforeUnlink?: (child: string) => void,
): void {
  const seen = { n: 0 };
  const count = (p: string): void => {
    if (seen.n >= maxEntries) { throw new Error(`entry cap at ${p}`); }
    seen.n++;
  };
  const at = (parentFd: number, name: string): string => {
    assertEntryName(name);
    return `/proc/self/fd/${parentFd}/${name}`;
  };
  let realRoot: string;
  try { realRoot = fs.realpathSync(root); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') { return; }
    throw err;
  }
  if (!pathInside(realTmp, realRoot) || realRoot === realTmp || path.dirname(realRoot) !== realTmp) {
    throw new Error(`refusing to delete ${root}: real path escapes the temp directory`);
  }
  const parentFd = fs.openSync(realTmp, OPEN_DIR_NOFOLLOW);
  try {
    removeChild(path.basename(realRoot), parentFd, realTmp, realRoot, 0, true);
  } finally {
    fs.closeSync(parentFd);
  }

  function checkParent(parentPath: string, parentFd: number, isTmp: boolean): void {
    const ps = fs.lstatSync(parentPath);
    const opened = fs.fstatSync(parentFd);
    if (ps.isSymbolicLink() || ps.dev !== opened.dev || ps.ino !== opened.ino) {
      throw new Error(`changed during delete: ${parentPath}`);
    }
    // The temp directory itself is commonly 1777 and owned by root. The
    // directories we delete are not. Skip that check only for the temp root.
    if (!isTmp) { assertOwned(ps, parentPath, uid, posix); }
    const real = fs.realpathSync(`/proc/self/fd/${parentFd}`);
    if (isTmp) {
      if (real !== realTmp) { throw new Error(`changed during delete: ${parentPath}`); }
      return;
    }
    if (!pathInside(realTmp, real) || real === realTmp) {
      throw new Error(`changed during delete: ${parentPath}`);
    }
  }

  function removeChild(
    name: string, parentFd: number, parentPath: string, logical: string,
    depth: number, parentIsTmp: boolean,
  ): void {
    if (beforeChild && !parentIsTmp) { beforeChild(parentPath); }
    checkParent(parentPath, parentFd, parentIsTmp);
    const childAt = at(parentFd, name);
    let st: fs.Stats;
    try { st = fs.lstatSync(childAt); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') { return; }
      throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      count(logical);
      if (beforeUnlink) { beforeUnlink(logical); }
      try { fs.unlinkSync(childAt); } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') { throw err; }
      }
      return;
    }
    if (st.dev !== rootDev) { throw new Error(`unsafe during delete: ${logical}`); }
    assertOwned(st, logical, uid, posix);
    if (depth >= maxDepth) { throw new Error(`depth cap at ${logical}`); }
    count(logical);
    let childFd: number;
    try {
      childFd = fs.openSync(childAt, OPEN_DIR_NOFOLLOW);
    } catch (err) {
      if (!isNotADirectory(err)) { throw err; }
      // Replaced by a symlink or file. Unlink that replacement only.
      if (beforeUnlink) { beforeUnlink(logical); }
      try {
        const now = fs.lstatSync(childAt);
        if (now.isSymbolicLink() || !now.isDirectory()) { fs.unlinkSync(childAt); }
      } catch (gone) {
        if ((gone as NodeJS.ErrnoException).code !== 'ENOENT') { throw gone; }
      }
      return;
    }
    try {
      const opened = fs.fstatSync(childFd);
      if (opened.dev !== st.dev || opened.ino !== st.ino) {
        throw new Error(`changed during delete: ${logical}`);
      }
      const real = fs.realpathSync(`/proc/self/fd/${childFd}`);
      if (!pathInside(realTmp, real) || real === realTmp) {
        throw new Error(`changed during delete: ${logical}`);
      }
      let names: string[];
      try { names = fs.readdirSync(`/proc/self/fd/${childFd}`); } catch (err) {
        if (!isNotADirectory(err)) { throw err; }
        throw new Error(`changed during delete: ${logical}`);
      }
      for (const child of names) {
        removeChild(child, childFd, logical, path.join(logical, child), depth + 1, false);
      }
      checkParent(parentPath, parentFd, parentIsTmp);
      if (beforeUnlink) { beforeUnlink(logical); }
      try { fs.rmdirSync(childAt); } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') { return; }
        if (code === 'ENOTDIR') { throw new Error(`changed during delete: ${logical}`); }
        throw err;
      }
    } finally {
      fs.closeSync(childFd);
    }
  }
}

function safeRemoveByPath(
  root: string, maxDepth: number, maxEntries: number, realTmp: string,
  rootDev: number, uid: number | null, posix: boolean,
  beforeChild?: (parent: string) => void,
  beforeUnlink?: (child: string) => void,
): void {
  type Parent = { p: string; dev: number; ino: number };
  const stack: { p: string; depth: number; expanded: boolean; parent: Parent | null; self?: Parent }[] = [
    { p: root, depth: 0, expanded: false, parent: null },
  ];
  let seen = 0;
  // Node has no unlinkat here. A parent replaced by a symlink after it was
  // listed would make a path-based unlink follow the new target. Re-stat the
  // parent and require its real path to stay inside the temp directory.
  const sameParent = (par: Parent | null): void => {
    if (!par) { return; }
    const ps = fs.lstatSync(par.p);
    if (ps.isSymbolicLink() || ps.dev !== par.dev || ps.ino !== par.ino) {
      throw new Error(`changed during delete: ${par.p}`);
    }
    assertOwned(ps, par.p, uid, posix);
    const real = fs.realpathSync(par.p);
    if (!pathInside(realTmp, real) || real === realTmp) {
      throw new Error(`changed during delete: ${par.p}`);
    }
  };
  const staysInside = (p: string, follow: boolean): void => {
    if (!follow) {
      const resolved = path.resolve(p);
      if (!pathInside(realTmp, resolved)) {
        throw new Error(`refusing to delete ${p}: escapes the temp directory`);
      }
      return;
    }
    let real: string;
    try { real = fs.realpathSync(p); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') { return; }
      throw err;
    }
    if (!pathInside(realTmp, real) || real === realTmp) {
      throw new Error(`refusing to delete ${p}: real path escapes the temp directory`);
    }
  };
  while (stack.length > 0) {
    const cur = stack[stack.length - 1];
    if (beforeChild && cur.parent) { beforeChild(cur.parent.p); }
    sameParent(cur.parent);
    let st: fs.Stats;
    try { st = fs.lstatSync(cur.p); } catch { stack.pop(); continue; }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      if (seen >= maxEntries) { throw new Error(`entry cap at ${cur.p}`); }
      seen++;
      staysInside(cur.p, !st.isSymbolicLink());
      sameParent(cur.parent);
      if (beforeUnlink) { beforeUnlink(cur.p); }
      try { fs.unlinkSync(cur.p); } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') { throw err; }
      }
      stack.pop();
      continue;
    }
    if (st.dev !== rootDev) { throw new Error(`unsafe during delete: ${cur.p}`); }
    if (!cur.expanded) {
      assertOwned(st, cur.p, uid, posix);
      if (cur.depth >= maxDepth) { throw new Error(`depth cap at ${cur.p}`); }
      if (seen >= maxEntries) { throw new Error(`entry cap at ${cur.p}`); }
      seen++;
      cur.expanded = true;
      cur.self = { p: cur.p, dev: st.dev, ino: st.ino };
      staysInside(cur.p, true);
      let names: string[];
      try { names = listDirNoFollow(cur.p); } catch (err) {
        if (!isNotADirectory(err)) { throw err; }
        // The directory was replaced by a symlink or file. Unlink that
        // replacement only — never the thing a link points at.
        try {
          const now = fs.lstatSync(cur.p);
          if (now.isSymbolicLink() || !now.isDirectory()) {
            staysInside(cur.p, false);
            fs.unlinkSync(cur.p);
          }
        } catch (gone) {
          if ((gone as NodeJS.ErrnoException).code !== 'ENOENT') { throw gone; }
        }
        stack.pop();
        continue;
      }
      for (let i = names.length - 1; i >= 0; i--) {
        stack.push({ p: path.join(cur.p, names[i]), depth: cur.depth + 1, expanded: false, parent: cur.self });
      }
      continue;
    }
    sameParent(cur.self ?? null);
    staysInside(cur.p, true);
    if (beforeUnlink) { beforeUnlink(cur.p); }
    sameParent(cur.self ?? null);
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
    errors: [], warnings: [],
  };
}

/**
 * Refuse a temp directory that is not a temp directory: a relative path, the
 * filesystem root, the home directory, or any directory that contains home.
 * Returns the error text, or null when the path is acceptable.
 */
function refuseTmpdir(tmpdir: string, realTmp: string, realHome: string): string | null {
  if (!path.isAbsolute(tmpdir)) {
    return `refusing to scan ${tmpdir}: TMPDIR must be an absolute path, not a relative one`;
  }
  if (realTmp === path.parse(realTmp).root) {
    return `refusing to scan ${tmpdir}: TMPDIR must not be the filesystem root`;
  }
  if (realHome && pathInside(realTmp, realHome)) {
    return `refusing to scan ${tmpdir}: TMPDIR must not be your home directory or a directory that contains it`;
  }
  return null;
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
  // Mode bits are a property of this operating system, not of the platform
  // option (that option only selects how in-use paths are read).
  const posix = process.platform !== 'win32';
  const result = emptyResult(tmpdir, olderThanMs, !yes);

  let realTmp: string;
  try { realTmp = fs.realpathSync(tmpdir); } catch { realTmp = path.resolve(tmpdir); }
  let home = '';
  try { home = os.homedir(); } catch { home = ''; }
  let realHome = '';
  if (home) {
    try { realHome = fs.realpathSync(home); } catch { realHome = path.resolve(home); }
  }
  const refusal = refuseTmpdir(tmpdir, realTmp, realHome);
  if (refusal) {
    result.errors.push(refusal);
    return result;
  }

  let names: string[];
  try { names = fs.readdirSync(tmpdir); } catch (err) {
    result.errors.push(`cannot read ${tmpdir}: ${(err as Error).message}`);
    return result;
  }

  let tmpDev: number | null = null;
  try { tmpDev = fs.lstatSync(tmpdir).dev; } catch { tmpDev = null; }

  const procRoot = opts.procRoot ?? '/proc';
  const loadInUse = (): string[] => {
    if (!checkInUse) { return []; }
    if (opts.inUsePaths) { return [...opts.inUsePaths]; }
    return collectInUsePaths(procRoot);
  };
  if (checkInUse && !opts.inUsePaths) {
    try { fs.readdirSync(procRoot); } catch {
      result.warnings.push(`cannot read ${procRoot}; in-use check skipped, using age only`);
    }
  }
  let inUse = loadInUse();
  const roots = [path.resolve(tmpdir), realTmp];
  let busy = busyChildNames(roots, inUse);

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
    // Age is the newest mtime of this directory and its direct children.
    if (now - newestTwoLevels(full, st.mtimeMs) < olderThanMs) { result.skippedFresh++; continue; }
    if (tmpDev !== null && st.dev !== tmpDev) { result.skippedUnsafe++; continue; }
    // realpath only the candidate itself (it is a real directory, not a link)
    // to refuse a path that does not stay inside the temp directory. /proc
    // reports the canonical path, so the in-use check uses both spellings.
    let realChild: string;
    try {
      realChild = fs.realpathSync(full);
      if (!pathInside(realTmp, realChild) || realChild === realTmp) { result.skippedUnsafe++; continue; }
    } catch { result.skippedUnsafe++; continue; }
    if (checkInUse && busy.has(name)) { result.skippedInUse++; continue; }
    pending.push({ full, prefix, dev: st.dev, real: realChild });
  }

  if (yes && checkInUse && !opts.inUsePaths) {
    inUse = loadInUse();
    busy = busyChildNames(roots, inUse);
  }

  const groups = new Map<string, PrefixTotal>();
  const ready: Candidate[] = [];
  for (const item of pending) {
    let realNow = item.real;
    try { realNow = fs.realpathSync(item.full); } catch { result.skippedUnsafe++; continue; }
    if (!pathInside(realTmp, realNow) || realNow === realTmp) { result.skippedUnsafe++; continue; }
    if (yes && checkInUse && busy.has(path.basename(item.full))) {
      result.skippedInUse++;
      continue;
    }
    const budget: Budget = { n: 0, bad: false };
    const bytes = measure(item.full, 0, maxDepth, maxEntries, budget, item.dev, uid, posix);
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

  const removedBy = new Map<string, PrefixTotal>();
  for (const c of ready) {
    try {
      // One more lstat: a symlink swapped in after the scan must be unlinked
      // only as a link, never as a tree walk of its target. Skip that case.
      const again = fs.lstatSync(c.full);
      if (again.isSymbolicLink() || !again.isDirectory()) { result.skippedSymlink++; continue; }
      const realAgain = fs.realpathSync(c.full);
      if (!pathInside(realTmp, realAgain) || realAgain === realTmp) {
        result.skippedUnsafe++;
        continue;
      }
      if ((uid !== null && again.uid !== uid) || (posix && (again.mode & 0o002) !== 0)) {
        result.skippedUnsafe++;
        continue;
      }
      safeRemove(
        c.full, maxDepth, maxEntries, realTmp, again.dev, uid, posix,
        opts.beforeChild, opts.beforeUnlink,
      );
      result.removed++;
      result.removedBytes += c.bytes;
      const g = removedBy.get(c.prefix) ?? { prefix: c.prefix, count: 0, bytes: 0 };
      g.count++;
      g.bytes += c.bytes;
      removedBy.set(c.prefix, g);
    } catch (err) {
      result.errors.push(`${c.full}: ${(err as Error).message}`);
    }
  }
  // The table lists only what was actually removed, not what was attempted.
  result.prefixes = [...removedBy.values()].sort((a, b) => a.prefix.localeCompare(b.prefix));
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
  if (r.skippedUnsafe) {
    skips.push(`${r.skippedUnsafe} unsafe (too large/deep, other device, other owner, writable by others, or outside the temp directory)`);
  }
  if (skips.length > 0) { lines.push(`skipped: ${skips.join(', ')}`); }
  if (r.dryRun) {
    lines.push(`${r.eligible} ${dirWord(r.eligible)}, ${formatBytes(r.bytes)}. Re-run with --yes to delete.`);
  }
  for (const w of r.warnings) { lines.push(`warning: ${w}`); }
  if (r.errors.length > 0) {
    lines.push(`errors: ${r.errors.length}`);
    for (const e of r.errors) { lines.push(`  ${e}`); }
  }
  return lines.join('\n') + '\n';
}
