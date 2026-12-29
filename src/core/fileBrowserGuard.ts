import * as fs from 'fs';
import * as path from 'path';
import { loadSettingsForRoot } from './settingsLoader';
import { consentSince } from './localConsent';

// ---------------------------------------------------------------------------
// fileBrowserGuard — files the office file browser does not serve.
//
// The office file browser can read and download any file in the workspace. Some
// files there hold this agent's office key (`serverApiKey`, also inside the wsUrl
// token) or the project's environment secrets. With the agent key, anyone can act
// as this agent in the office, including reading the office vault. So, for EVERY
// request, whoever sent it:
//
// `read` / `download` refuse
//   - `.autodev/settings*.json` and the legacy `.vscode/autodev.json`, at any depth;
//   - `.env` and `.env.*` (any path segment starting with `.env`);
//   - any file whose bytes contain this agent's serverApiKey (raw or base64, either
//     alphabet) or an office agent key (`agt_` + 40 characters);
//   - the same file under another name: a symlink is judged by its target, and a
//     hardlink by its identity (device + inode) against the protected files here.
//
// `rename` refuses
//   - any source or target with a guarded segment at any depth (`.autodev`,
//     `.vscode`, `.env*`): nothing moves into, out of or within those, and the
//     folders themselves can't be renamed (`.autodev` → `cfg` would expose
//     `cfg/settings.json` to `read`);
//   - a folder that contains a protected file or a guarded folder anywhere below it;
//   - a hardlink of a protected file.
//
// Names are compared after Unicode NFKC, lower-cased, with Windows' dropped trailing
// dots and spaces removed. On Windows an 8.3 short name (`AUTODE~1`) can't be
// matched by name, so a segment containing `~<digit>` counts as guarded there, and
// symlinks are resolved with the native realpath, which expands short names.
// `list` and `search` are unchanged: this guard is about READING. Writes that
// retarget the agent (`.autodev/settings.json`, `.git`, a stdio `.mcp.json`
// command) are refused separately by core/officeFileGuard.
//
// Only the person at this computer can lift it, per folder:
//   autodev config set fileBrowserSecrets true
// It is kept in ~/.autodev/consent.json (core/localConsent), which the office cannot
// write, and read again on every request, so turning it off counts at once.
// ---------------------------------------------------------------------------

export const SECRETS_REFUSED =
  'The file browser does not serve this file: it holds this agent\'s office key or environment secrets. ' +
  'The person at that computer can allow it for this folder with: autodev config set fileBrowserSecrets true';

export const RENAME_REFUSED =
  'The file browser does not move this: it is, or contains, a file that holds this agent\'s office key or environment secrets. ' +
  'The person at that computer can allow it for this folder with: autodev config set fileBrowserSecrets true';

export const RENAME_TOO_LARGE =
  'The file browser does not move this folder: it holds more than 20,000 entries, too many to check for files with this agent\'s office key or environment secrets. Move it on that computer instead.';

/** An office agent key as the office mints it: `agt_` + 40 letters and digits. */
const AGENT_KEY = /agt_[A-Za-z0-9]{40}(?![A-Za-z0-9])/;

/** Settings files that carry the key, by their last two segments (folded). */
const KEY_FILES: ReadonlyArray<[string, RegExp]> = [
  ['.autodev', /^settings.*\.json$/],
  ['.vscode', /^autodev\.json$/],
];

/** Folders nothing may be renamed into, out of or within. */
const GUARDED_DIRS = ['.autodev', '.vscode'];

/** Walk limits. Past them a rename is refused and a hardlink counts as doubtful. */
export const WALK_LIMIT = 20_000;

/** Folders the identity walk skips: large, and never where these files live. */
const SKIP_DIRS = new Set(['node_modules', '.git']);

/** How long a workspace's protected-file identities are reused. */
const IDENTITY_TTL_MS = 3_000;

/** One folded segment: NFKC, lower case, no Windows trailing dots/spaces. */
function foldSegment(s: string): string {
  return s.normalize('NFKC').replace(/[. ]+$/, '').toLowerCase();
}

/** A path's segments, folded. */
function foldedSegments(rel: string): string[] {
  return rel.normalize('NFKC').split(/[\\/]+/)
    .filter((s) => s !== '' && s !== '.')
    .map(foldSegment);
}

/** True for a Windows 8.3 short-name segment (`AUTODE~1`), which no name rule can match. */
function shortName(seg: string, platform: string): boolean {
  return platform === 'win32' && /~\d/.test(seg);
}

/** True when a workspace-relative path names a protected file (`read` / `download`). */
export function isProtectedPath(rel: string, platform: string = process.platform): boolean {
  const segs = foldedSegments(rel);
  if (segs.some((s) => s.startsWith('.env') || shortName(s, platform))) { return true; }
  const last = segs[segs.length - 1] ?? '';
  const parent = segs[segs.length - 2] ?? '';
  return KEY_FILES.some(([dir, name]) => parent === dir && name.test(last));
}

/** True when a workspace-relative path has a guarded segment anywhere (`rename`). */
export function touchesGuardedPath(rel: string, platform: string = process.platform): boolean {
  return foldedSegments(rel).some((s) => s.startsWith('.env') || GUARDED_DIRS.includes(s) || shortName(s, platform));
}

/** The base64 spellings (standard and url-safe, all three alignments) of a key inside longer data. */
export function base64Forms(key: string): string[] {
  const out: string[] = [];
  for (let shift = 0; shift < 3; shift++) {
    const enc = Buffer.from('\0'.repeat(shift) + key, 'latin1').toString('base64');
    const start = [0, 2, 3][shift];
    const end = Math.floor((shift + key.length) / 3) * 4;
    const core = enc.slice(start, end);
    if (core.length >= 16) {
      out.push(core, core.replace(/\+/g, '-').replace(/\//g, '_'));
    }
  }
  return [...new Set(out)];
}

/** True when the bytes hold this agent's key (raw or base64) or any office agent key. */
export function holdsAgentKey(buf: Buffer, serverApiKey?: string): boolean {
  const text = buf.toString('latin1');
  if (serverApiKey && serverApiKey.length >= 16) {
    if (text.includes(serverApiKey)) { return true; }
    if (base64Forms(serverApiKey).some((f) => text.includes(f))) { return true; }
  }
  return AGENT_KEY.test(text);
}

/** The person at this computer allowed the file browser to serve this folder's secrets. */
export function secretsAllowed(root: string): boolean {
  try { return consentSince(root, 'fileBrowserSecrets') !== null; } catch { return false; }
}

/** The native realpath where there is one (it expands Windows 8.3 names). */
function realpath(p: string): string {
  return (fs.realpathSync.native ?? fs.realpathSync)(p);
}

/** The workspace-relative paths a request names: as asked, and where a symlink really points. */
function relPaths(root: string, absPath: string): string[] {
  const out = [path.relative(root, absPath)];
  try { out.push(path.relative(realpath(root), realpath(absPath))); } catch { /* missing: the lexical path is all there is */ }
  return out;
}

const idOf = (st: fs.Stats): string => `${st.dev}:${st.ino}`;

/**
 * Walk `dir` (bounded) and call `visit(rel, stats)` for every entry, rel to `root`.
 * Symlinks are not followed. Returns false when the walk hit WALK_LIMIT or `visit`
 * returned true (stop).
 */
function walk(root: string, dir: string, skip: Set<string>, visit: (rel: string, st: fs.Stats) => boolean): boolean {
  let seen = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop() as string;
    let names: string[];
    try { names = fs.readdirSync(d); } catch { continue; }
    for (const name of names) {
      if (++seen > WALK_LIMIT) { return false; }
      const abs = path.join(d, name);
      let st: fs.Stats;
      try { st = fs.lstatSync(abs); } catch { continue; }
      if (visit(path.relative(root, abs), st)) { return false; }
      if (st.isDirectory() && !skip.has(name)) { stack.push(abs); }
    }
  }
  return true;
}

const identityCache = new Map<string, { at: number; ids: Set<string> | null }>();

/**
 * Device+inode of every protected file in the workspace (node_modules and .git are
 * skipped), or null when the workspace is too large to be sure. Reused briefly.
 */
function protectedIdentities(root: string): Set<string> | null {
  const hit = identityCache.get(root);
  if (hit && Date.now() - hit.at < IDENTITY_TTL_MS) { return hit.ids; }
  const ids = new Set<string>();
  const complete = walk(root, root, SKIP_DIRS, (rel, st) => {
    if (st.isFile() && isProtectedPath(rel)) { ids.add(idOf(st)); }
    return false;
  });
  const value = complete ? ids : null;
  identityCache.set(root, { at: Date.now(), ids: value });
  return value;
}

/**
 * True when this file is a hardlink of a protected file (or might be: a
 * hardlinked file in a workspace too large to check).
 */
function hardlinkOfProtected(root: string, absPath: string): boolean {
  let st: fs.Stats;
  try { st = fs.statSync(absPath); } catch { return false; }
  if (!st.isFile() || st.nlink < 2) { return false; }
  const ids = protectedIdentities(root);
  return ids === null || ids.has(idOf(st));
}

/** Why `rename` may not touch these paths, or null. */
export function renameRefusal(root: string, fromAbs: string, toAbs: string): string | null {
  if (secretsAllowed(root)) { return null; }
  const names = [...relPaths(root, fromAbs), path.relative(root, toAbs)];
  if (names.some((n) => touchesGuardedPath(n) || isProtectedPath(n))) { return RENAME_REFUSED; }

  let st: fs.Stats;
  try { st = fs.lstatSync(fromAbs); } catch { return null; } // nothing there: the rename fails by itself
  if (st.isDirectory()) {
    let inside = false;
    const complete = walk(root, fromAbs, new Set(), (rel, entry) => {
      inside = touchesGuardedPath(rel) || isProtectedPath(rel) || (entry.isFile() && entry.nlink > 1 && hardlinkOfProtected(root, path.join(root, rel)));
      return inside;
    });
    if (inside) { return RENAME_REFUSED; }
    return complete ? null : RENAME_TOO_LARGE;
  }
  return hardlinkOfProtected(root, fromAbs) ? RENAME_REFUSED : null;
}

/**
 * Why `read` / `download` may not serve this file, or null. `buf` is the file's bytes
 * (already read by the caller); the key is looked up only when a check needs it.
 */
export function serveRefusal(root: string, absPath: string, buf: Buffer): string | null {
  const refused = relPaths(root, absPath).some((p) => isProtectedPath(p))
    || hardlinkOfProtected(root, absPath)
    || holdsAgentKey(buf, (() => {
      try { return loadSettingsForRoot(root).serverApiKey; } catch { return undefined; }
    })());
  return refused && !secretsAllowed(root) ? SECRETS_REFUSED : null;
}

/** Test hook: forget cached identities. */
export function resetGuardCache(): void {
  identityCache.clear();
}
