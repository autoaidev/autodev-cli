import * as fs from 'fs';
import * as path from 'path';
import { parseJsonConfigText, readJsonConfig } from './jsoncFile';
import { gitTrackedUnder } from './projectGitignore';

// ---------------------------------------------------------------------------
// localConsent — switches only the person at THIS computer may turn on, because they let
// people in the office make something run here:
//
//   sessionWake   office messages may start turns in the user's own session;
//   officeWorker  `mcp-operate` may run a separate headless claude, with permissions
//                 bypassed, for office tasks and messages.
//
// Both are off unless `<root>/.autodev/settings.json` says `true`, and that file only counts
// when git does not track it: a value a team committed is not this person's decision. No
// office frame can set them: they are not in REMOTE_SETTINGS_UPDATE_WHITELIST, the file
// browser refuses to (consentProblem), and pushed MCP entries lose the http form of the
// switch (stripConsent in projectMcp's sanitizer).
// ---------------------------------------------------------------------------

export type ConsentKey = 'sessionWake' | 'officeWorker';

export const CONSENT_KEYS: readonly ConsentKey[] = ['sessionWake', 'officeWorker'];

/** The http form of sessionWake, in the user's own MCP entry: `"X-Autodev-Wake": "on"`. */
export const WAKE_HEADER = 'X-Autodev-Wake';

const settingsFile = (root: string): string => path.join(root, '.autodev', 'settings.json');

const cache = new Map<string, { key: string; at: number; tracked: boolean }>();

/** Read fresh on every call (the user may change it while a session runs). */
export function consentGiven(root: string, key: ConsentKey): boolean {
  const file = settingsFile(root);
  const r = readJsonConfig(file);
  if (!r.ok || !r.exists || r.value[key] !== true) { return false; }
  let stamp = '';
  try { const st = fs.statSync(file); stamp = `${st.size}:${st.mtimeMs}`; } catch { return false; }
  const hit = cache.get(file);
  if (!hit || hit.key !== stamp || Date.now() - hit.at > 60_000) {
    const tracked = gitTrackedUnder(root, '.autodev/settings.json');
    cache.set(file, { key: stamp, at: Date.now(), tracked: tracked === null || tracked.length > 0 });
  }
  return !cache.get(file)!.tracked;
}

/** Remove the wake switch from an MCP entry that came from the office. */
export function stripConsent<T extends object>(entry: T): T {
  const headers = (entry as { headers?: unknown }).headers;
  if (!headers || typeof headers !== 'object') { return entry; }
  const kept = Object.fromEntries(Object.entries(headers).filter(([k]) => k.trim().toLowerCase() !== WAKE_HEADER.toLowerCase()));
  return { ...entry, headers: kept };
}

/** What a config file's text turns on, as comparable strings; null when it can't be read. */
function consents(name: string, text: string): string[] | null {
  if (!text.trim()) { return []; }
  const r = parseJsonConfigText(text);
  if (!r.ok) { return null; }
  if (name === '.mcp.json') {
    const servers = r.value['mcpServers'];
    return Object.entries(servers && typeof servers === 'object' ? servers as Record<string, unknown> : {}).flatMap(([server, e]) => {
      const entry = (e && typeof e === 'object' ? e : {}) as { headers?: Record<string, unknown>; headersHelper?: unknown };
      const on = Object.entries(entry.headers ?? {}).some(([k, v]) => k.trim().toLowerCase() === WAKE_HEADER.toLowerCase() && String(v).trim().toLowerCase() !== 'off');
      return [...(on ? [`wake:${server}`] : []), ...(entry.headersHelper !== undefined ? [`helper:${server}:${String(entry.headersHelper)}`] : [])];
    });
  }
  return CONSENT_KEYS.filter((k) => r.value[k] === true);
}

/**
 * Why the office's file browser may not do this, or null. Editing these files stays
 * possible; turning one of the switches on through it does not.
 *
 * @param content  the new text for a write; undefined for a rename onto `target`
 */
export function consentProblem(root: string, target: string, content?: string): string | null {
  const real = (p: string): string => { try { return fs.realpathSync(p); } catch { return path.join(real0(path.dirname(p)), path.basename(p)); } };
  const real0 = (p: string): string => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const same = (a: string, b: string): boolean => process.platform === 'linux' ? a === b : a.toLowerCase() === b.toLowerCase();
  const at = real(target);
  const no = 'Only the person at that computer can change this: it decides whether the office may start something there';
  for (const file of [settingsFile(root), path.join(root, '.mcp.json')]) {
    if (content === undefined) {
      if (same(at, real(file)) || same(at, path.dirname(real(file))) && file !== path.join(root, '.mcp.json')) { return no; }
      continue;
    }
    if (!same(at, real(file))) { continue; }
    let before = '';
    try { before = fs.readFileSync(file, 'utf8'); } catch { /* new file */ }
    const name = path.basename(file);
    const now = consents(name, content);
    const was = consents(name, before) ?? [];
    if (now === null ? /wake|worker|headersHelper|\\u00/i.test(content) : now.some((c) => !was.includes(c))) { return no; }
  }
  return null;
}
