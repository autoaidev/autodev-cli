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
