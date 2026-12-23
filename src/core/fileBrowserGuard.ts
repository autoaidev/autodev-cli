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
// as this agent in the office, including reading the office vault. So `read` and
// `download` refuse, for EVERY request, whoever sent it:
//
//   - `.autodev/settings*.json` and the legacy `.vscode/autodev.json`, at any depth;
//   - `.env` and `.env.*` (any path segment starting with `.env`);
//   - any file whose bytes contain this agent's serverApiKey or an office agent key
//     (`agt_` + 40 characters): `.mcp.json`, `opencode.json`,
//     `.autodev/copilot-mcp.json`, a copy, a log.
//
// A symlink is judged by its target too. Names are compared case-folded, and with
// Windows' silently dropped trailing dots and spaces removed.
// `rename` refuses when either name is protected, so a protected file cannot be
// renamed into a readable one. `list`, `search` and `write` are unchanged.
//
// Only the person at this computer can lift it, per folder:
//   autodev config set fileBrowserSecrets true
// It is kept in ~/.autodev/consent.json (core/localConsent), which the office cannot
// write, and read again on every request, so turning it off counts at once.
// ---------------------------------------------------------------------------

export const SECRETS_REFUSED =
  'The file browser does not serve this file: it holds this agent\'s office key or environment secrets. ' +
  'The person at that computer can allow it for this folder with: autodev config set fileBrowserSecrets true';

/** An office agent key as the office mints it: `agt_` + 40 letters and digits. */
const AGENT_KEY = /agt_[A-Za-z0-9]{40}(?![A-Za-z0-9])/;

/** Settings files that carry the key, by their last two segments (folded). */
const KEY_FILES: ReadonlyArray<[string, RegExp]> = [
  ['.autodev', /^settings.*\.json$/],
  ['.vscode', /^autodev\.json$/],
];

/** A path's segments, folded: lower case, no Windows trailing dots/spaces. */
function foldedSegments(rel: string): string[] {
  return rel.split(/[\\/]+/)
    .filter((s) => s !== '' && s !== '.')
    .map((s) => s.replace(/[. ]+$/, '').toLowerCase());
}

/** True when a workspace-relative path names a protected file. */
export function isProtectedPath(rel: string): boolean {
  const segs = foldedSegments(rel);
  if (segs.some((s) => s.startsWith('.env'))) { return true; }
  const last = segs[segs.length - 1] ?? '';
  const parent = segs[segs.length - 2] ?? '';
  return KEY_FILES.some(([dir, name]) => parent === dir && name.test(last));
}

/** True when the bytes hold this agent's key or any office agent key. */
export function holdsAgentKey(buf: Buffer, serverApiKey?: string): boolean {
  if (serverApiKey && serverApiKey.length >= 16 && buf.includes(serverApiKey)) { return true; }
  return AGENT_KEY.test(buf.toString('latin1'));
}

/** The person at this computer allowed the file browser to serve this folder's secrets. */
export function secretsAllowed(root: string): boolean {
  try { return consentSince(root, 'fileBrowserSecrets') !== null; } catch { return false; }
}

/** The workspace-relative paths a request names: as asked, and where a symlink really points. */
function relPaths(root: string, absPath: string): string[] {
  const out = [path.relative(root, absPath)];
  try {
    const realRoot = fs.realpathSync(root);
    const real = fs.realpathSync(absPath);
    out.push(path.relative(realRoot, real));
  } catch { /* missing: the lexical path is all there is */ }
  return out;
}

/** Why `rename` may not touch these paths, or null. */
export function renameRefusal(root: string, fromAbs: string, toAbs: string): string | null {
  const touches = [...relPaths(root, fromAbs), path.relative(root, toAbs)].some(isProtectedPath);
  return touches && !secretsAllowed(root) ? SECRETS_REFUSED : null;
}

/**
 * Why `read` / `download` may not serve this file, or null. `buf` is the file's bytes
 * (already read by the caller); the key is looked up only when a check needs it.
 */
export function serveRefusal(root: string, absPath: string, buf: Buffer): string | null {
  const byPath = relPaths(root, absPath).some(isProtectedPath);
  const byContent = !byPath && holdsAgentKey(buf, (() => {
    try { return loadSettingsForRoot(root).serverApiKey; } catch { return undefined; }
  })());
  return (byPath || byContent) && !secretsAllowed(root) ? SECRETS_REFUSED : null;
}
