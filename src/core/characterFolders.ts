import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// ---------------------------------------------------------------------------
// Character folders — "this office character works in /abs/path".
//
// By default a character's loop runs in `<office dir>/<character>` (see
// officeRoot.ts). The desktop app lets a user point a character at an EXISTING
// folder instead (their own project, often one another agent such as VS Code's
// Claude Code is already working in). That choice lives in ONE per-machine file
// that both the app and the CLI read:
//
//   ~/.autodev/character-folders.json
//   {
//     "version": 1,
//     "offices": {
//       "<office slug, lower-cased>": {
//         "<agent id>": { "path": "/abs/dir", "slug": "<agent slug>",
//                         "name": "...", "gitExclude": true, "attachedAt": "ISO" }
//       }
//     }
//   }
//
// Why a user-level file (not a file inside the office dir): the app's default
// office root (~/.autodev-app/offices) and the CLI's (~/.autodev/offices) differ,
// a workspace-root move relocates office dirs, and "Remove office" deletes them —
// a map stored in the office dir would be invisible to one side, need remapping
// on a move, or be deleted along with the office. Paths are machine-specific, so
// a per-machine file next to ~/.autodev/config.json is the natural home.
//
// Lookup: by agent id; by agent slug ONLY when the caller has no id (a slug-hit
// whose stored id differs from a given id is a different character that reused
// the slug). Office slugs compare case-insensitively.
//
// An attached folder is the USER's folder: AutoDev never creates, moves or
// deletes it — a missing one is an error, not something to recreate. The app
// writes this file; the CLI only reads it. Parity vectors with
// autodev-app/src/main/characterFolders.ts live in test/characterFolders.smoke.mjs.
// ---------------------------------------------------------------------------

export const CHARACTER_FOLDERS_FILE = 'character-folders.json';

export interface CharacterFolderEntry {
  path: string;
  slug?: string;
  name?: string;
  /** Keep AutoDev's files out of git via .git/info/exclude (default true). */
  gitExclude?: boolean;
  attachedAt?: string;
  /**
   * 'session': the user's OWN session in that folder (e.g. VS Code Claude via
   * the key-less `pixel-office-<slug>` .mcp.json entry) IS the character — no
   * AutoDev loop is started for it. 'loop' (or absent, back-compat): run a loop.
   */
  mode?: 'session' | 'loop';
  /** Whether the user's own sessions there are connected as the character (absent = true). */
  connectSessions?: boolean;
}

/** The character's mode: 'session' only when explicitly recorded, else 'loop'. */
export function characterFolderMode(e: CharacterFolderEntry | null | undefined): 'session' | 'loop' {
  return e?.mode === 'session' ? 'session' : 'loop';
}

export interface CharacterFoldersFile {
  version: 1;
  offices: Record<string, Record<string, CharacterFolderEntry>>;
}

/** Default location: ~/.autodev/character-folders.json. */
export function characterFoldersPath(home: string = os.homedir()): string {
  return path.join(home, '.autodev', CHARACTER_FOLDERS_FILE);
}

/** Parse + sanitise the file; anything malformed is dropped, never thrown. */
export function readCharacterFolders(file: string = characterFoldersPath()): CharacterFoldersFile {
  const out: CharacterFoldersFile = { version: 1, offices: {} };
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return out; }
  const offices = (raw && typeof raw === 'object') ? (raw as { offices?: unknown }).offices : null;
  if (!offices || typeof offices !== 'object') { return out; }
  for (const [office, agents] of Object.entries(offices as Record<string, unknown>)) {
    if (!agents || typeof agents !== 'object') { continue; }
    const key = office.trim().toLowerCase();
    if (!key) { continue; }
    for (const [id, e] of Object.entries(agents as Record<string, unknown>)) {
      if (!e || typeof e !== 'object') { continue; }
      const p = (e as { path?: unknown }).path;
      if (typeof p !== 'string' || !p.trim()) { continue; }
      const entry: CharacterFolderEntry = { path: p };
      const x = e as Record<string, unknown>;
      if (typeof x.slug === 'string') { entry.slug = x.slug; }
      if (typeof x.name === 'string') { entry.name = x.name; }
      if (typeof x.gitExclude === 'boolean') { entry.gitExclude = x.gitExclude; }
      if (typeof x.attachedAt === 'string') { entry.attachedAt = x.attachedAt; }
      if (x.mode === 'session' || x.mode === 'loop') { entry.mode = x.mode; }
      if (typeof x.connectSessions === 'boolean') { entry.connectSessions = x.connectSessions; }
      (out.offices[key] ??= {})[id] = entry;
    }
  }
  return out;
}

/** The stored entry for a character (see the lookup rule above), or null. */
export function characterFolderEntry(
  data: CharacterFoldersFile,
  officeSlug: string,
  agentId: string | undefined,
  agentSlug: string | undefined,
  pathImpl: path.PlatformPath = path,
): CharacterFolderEntry | null {
  const office = data.offices[String(officeSlug ?? '').trim().toLowerCase()];
  if (!office) { return null; }
  const id = String(agentId ?? '').trim();
  let e: CharacterFolderEntry | undefined;
  if (id) {
    e = office[id];
  } else {
    const slug = String(agentSlug ?? '').trim().toLowerCase();
    if (slug) { e = Object.values(office).find((x) => (x.slug ?? '').toLowerCase() === slug); }
  }
  if (!e || !pathImpl.isAbsolute(e.path)) { return null; }
  return { ...e, path: pathImpl.resolve(e.path) };
}

/** Convenience: read the file and return the attached folder path, or null. */
export function characterFolderFor(
  officeSlug: string,
  agentId: string | undefined,
  agentSlug: string | undefined,
  file: string = characterFoldersPath(),
): CharacterFolderEntry | null {
  return characterFolderEntry(readCharacterFolders(file), officeSlug, agentId, agentSlug);
}

/**
 * Strict read for callers that PLACE characters (`autodev office`): a file that
 * exists but does not parse (or whose `offices` is not an object) is `corrupt`
 * — the caller must refuse to place anyone rather than fall back to the default
 * folder (an attached character would silently run in a scratch dir, or worse,
 * the mapping would be lost). Missing file → ok with no offices.
 */
export function readCharacterFoldersStrict(file: string = characterFoldersPath()):
  { ok: true; data: CharacterFoldersFile } | { ok: false; error: string } {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') { return { ok: true, data: { version: 1, offices: {} } }; }
    return { ok: false, error: (e as Error).message };
  }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (e) { return { ok: false, error: (e as Error).message }; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return { ok: false, error: 'top-level value is not an object' }; }
  const offices = (raw as { offices?: unknown }).offices;
  if (offices !== undefined && (!offices || typeof offices !== 'object' || Array.isArray(offices))) {
    return { ok: false, error: '"offices" is not an object' };
  }
  return { ok: true, data: readCharacterFolders(file) };
}

/**
 * Every folder path the file mentions — current entries AND released ones (a
 * `released` list, top-level or per office: strings or `{ path }` objects) —
 * resolved. Tolerant: unreadable → []. Used to fail CLOSED (treat as attached)
 * when a folder's own .autodev/settings.json is missing or unparseable.
 */
export function listedCharacterFolderPaths(file: string = characterFoldersPath()): string[] {
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; }
  const out: string[] = [];
  const addPath = (v: unknown): void => {
    const p = typeof v === 'string' ? v : (v && typeof v === 'object' ? (v as { path?: unknown }).path : undefined);
    if (typeof p === 'string' && p.trim() && path.isAbsolute(p)) { out.push(path.resolve(p)); }
  };
  const addReleased = (v: unknown): void => {
    if (Array.isArray(v)) { v.forEach(addPath); }
    else if (v && typeof v === 'object') { Object.values(v as Record<string, unknown>).forEach(addPath); }
  };
  if (!raw || typeof raw !== 'object') { return out; }
  const r = raw as { offices?: unknown; released?: unknown };
  addReleased(r.released);
  if (r.offices && typeof r.offices === 'object') {
    for (const agents of Object.values(r.offices as Record<string, unknown>)) {
      if (!agents || typeof agents !== 'object') { continue; }
      for (const [k, e] of Object.entries(agents as Record<string, unknown>)) {
        if (k === 'released') { addReleased(e); continue; }
        addPath(e);
      }
    }
  }
  return out;
}
