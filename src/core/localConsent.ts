import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseJsonConfigText, readJsonConfig } from './jsoncFile';
import { writeFileSecure } from './secureFile';

// ---------------------------------------------------------------------------
// localConsent — switches only the person at THIS computer may turn on, because they
// let people in the office make something run here, or read what only this computer
// should hold:
//
//   sessionWake         office messages may start turns in the user's own session;
//   officeWorker        `mcp-operate` may run a separate headless claude, with
//                       permissions bypassed, for office tasks and messages;
//   fileBrowserSecrets  the office file browser may serve files that hold the agent's
//                       office key or `.env` secrets (core/fileBrowserGuard).
//
// They are kept per folder in `~/.autodev/consent.json`, NOT in the folder. Whatever a
// folder contains may have been put there by somebody else: a commit, a symlink or
// submodule in it, an unpacked archive, a restored backup, a file the office wrote. The
// folder is known by its real path, so a copy or another machine starts without consent.
//
//   { "folders": { "/home/ana/shop": { "sessionWake": "2026-12-17T10:00:00.000Z" } } }
//
// The value is when it was turned on; `false` = turned off by the person, which nothing
// turns on again by itself; no value = never decided.
//
// sessionWake is ON BY DEFAULT for a session the person connects: connecting it (the desktop
// app's dialog, `autodev connect --mcp-only` in a terminal) is their own act on this computer
// and turns it on unless they said no. A folder nobody connected here stays off, whatever
// its .mcp.json or the office says.
//
// `mcp-operate` reads the switches when it starts, so nothing said in a running session turns
// them on by itself; off counts at once. "On" can't count sooner: the file doesn't prove who
// wrote it, and a session that may run commands or write files can do both as this user. The
// reconnect is the part only the person can do. (An idle session would only start listening
// with its next turn anyway.)
//
// This keeps the office from using its ordinary means (settings_update, mcp_update, file
// browser). It can't protect against programs the office may run here: an accepted pushed
// MCP server (mcpUpdateEnabled) or an edited script can do whatever the user can. The same
// goes for a session that may run commands without asking: it can run `autodev config set`.
// ---------------------------------------------------------------------------

export type ConsentKey = 'sessionWake' | 'officeWorker' | 'fileBrowserSecrets';

export const CONSENT_KEYS: readonly ConsentKey[] = ['sessionWake', 'officeWorker', 'fileBrowserSecrets'];

/** The same switch for a plain http MCP entry, in the user's own Claude config. */
export const WAKE_HEADER = 'X-Autodev-Wake';

export function consentFile(): string {
  return path.join(os.homedir(), '.autodev', 'consent.json');
}

/** A folder by its real path (case-folded where the file system ignores case). */
function folderKey(root: string): string {
  let p = path.resolve(root);
  try { p = fs.realpathSync(p); } catch { /* not there (yet): as given */ }
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

type Folders = Record<string, Record<string, unknown>>;

/**
 * Why the file doesn't count, or null: another user of this computer could have written it.
 * Its folder may be writable for the user's private group (umask 002), the file may not.
 */
export function consentIgnored(): string | null {
  const uid = process.getuid?.();
  if (uid === undefined) { return null; } // Windows: the profile folder is the user's
  const foreign = (p: string, privateGroup: boolean): boolean => {
    let st: fs.Stats;
    try { st = fs.statSync(p); } catch { return false; }
    return (st.uid !== uid && st.uid !== 0) || (st.mode & 0o002) !== 0 || ((st.mode & 0o020) !== 0 && !(privateGroup && st.gid === uid));
  };
  const file = consentFile();
  return fs.existsSync(file) && (foreign(file, false) || foreign(path.dirname(file), true))
    ? `${file} is ignored: other users on this computer can write to it. Run \`autodev config set\` again to replace it.` : null;
}

function readFolders(): Folders {
  if (consentIgnored()) { return {}; }
  const r = readJsonConfig(consentFile());
  const f = r.ok ? r.value['folders'] : undefined;
  return f && typeof f === 'object' && !Array.isArray(f) ? f as Folders : {};
}

/** When this was turned on for the folder, or null: it is off. Read fresh on every call. */
export function consentSince(root: string, key: ConsentKey): string | null {
  const folders = readFolders();
  const k = folderKey(root);
  const v = Object.prototype.hasOwnProperty.call(folders, k) ? folders[k]?.[key] : undefined;
  return typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null;
}

/** What the person decided here: 'on', 'off', or null when they never did. */
export function consentDecided(root: string, key: ConsentKey): 'on' | 'off' | null {
  if (consentSince(root, key)) { return 'on'; }
  const folders = readFolders();
  const k = folderKey(root);
  return Object.prototype.hasOwnProperty.call(folders, k) && folders[k]?.[key] === false ? 'off' : null;
}

/**
 * The wake switch when `autodev connect` binds a folder for the person's own session.
 * Without a flag it is turned on only for someone at a terminal who never said no: not for
 * a script, not for an agent running the command in its session.
 *
 * @returns what to write, or null to leave it as it is
 */
export function wakeOnConnect(o: { flag?: boolean; ownSession: boolean; atTerminal: boolean; decided: 'on' | 'off' | null }): boolean | null {
  if (o.flag !== undefined) { return o.flag; }
  return o.ownSession && o.atTerminal && o.decided === null ? true : null;
}

/** Env vars that mean this process is an AI session (or the AutoDev loop), not the person's terminal. */
export const AI_SESSION_ENV_KEYS = ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'AI_AGENT', 'AUTODEV_LOOP_ROOT'] as const;

/** True when this process was started from an AI session or the AutoDev loop. */
export function inAiSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return AI_SESSION_ENV_KEYS.some((k) => !!env[k]);
}

/** A person at a terminal, as far as that can be told: not a pipe, not inside an AI session. */
export function personAtTerminal(env: NodeJS.ProcessEnv = process.env, tty = !!process.stdin.isTTY && !!process.stdout.isTTY): boolean {
  return tty && !inAiSession(env);
}

/**
 * One plain line for the end of `connect --mcp-only`: whether automatic wake was
 * turned on, and if not, why (not a real terminal / inside an AI session / declined).
 * `decided` is the folder's choice BEFORE this command writes consent.
 */
export function wakeConnectLine(o: {
  flag?: boolean;
  ownSession: boolean;
  tty: boolean;
  inAiSession: boolean;
  decided: 'on' | 'off' | null;
}): string {
  const atTerminal = o.tty && !o.inAiSession;
  const wake = wakeOnConnect({ flag: o.flag, ownSession: o.ownSession, atTerminal, decided: o.decided });
  if (wake === true || (wake === null && o.decided === 'on' && o.flag !== false)) {
    return 'Automatic wake is on.';
  }
  if (wake === false || o.decided === 'off' || o.flag === false) {
    return 'Automatic wake was not turned on: you declined it.';
  }
  if (o.inAiSession) {
    return 'Automatic wake was not turned on: this is running inside an AI session.';
  }
  return 'Automatic wake was not turned on: this is not a real terminal.';
}

/** Turn a switch on (anew, which also lifts an earlier stop) or off, for good until it is turned on again. */
export function setConsent(root: string, key: ConsentKey, on: boolean): void {
  const file = consentFile();
  const r = consentIgnored() ? { ok: true as const, value: {} } : readJsonConfig(file);
  if (!r.ok) { throw new Error(`${file} does not parse (${r.error}) — fix or delete it`); }
  const folders = readFolders();
  const k = folderKey(root);
  const entry: Record<string, unknown> = { ...(Object.prototype.hasOwnProperty.call(folders, k) ? folders[k] : {}) };
  entry[key] = on ? new Date().toISOString() : false;
  const next: Folders = Object.fromEntries(Object.entries(folders).filter(([p]) => p !== k));
  if (Object.keys(entry).length) { next[k] = entry; }
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  try { fs.chmodSync(dir, fs.statSync(dir).mode & 0o755); } catch { /* not ours, or no modes here */ }
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSecure(tmp, JSON.stringify({ ...r.value, folders: next }, null, 2) + '\n');
  fs.renameSync(tmp, file);
  const ignored = on ? consentIgnored() : null;
  if (ignored) { throw new Error(ignored); }
}

/** Remove the wake switch from an MCP entry that came from the office. */
export function stripConsent<T extends object>(entry: T): T {
  const headers = (entry as { headers?: unknown }).headers;
  if (!headers || typeof headers !== 'object') { return entry; }
  const kept = Object.fromEntries(Object.entries(headers).filter(([k]) => k.trim().toLowerCase() !== WAKE_HEADER.toLowerCase()));
  return { ...entry, headers: kept };
}

/** The wake headers and header programs in a .mcp.json text; null when it can't be read. */
function switchesIn(text: string): string[] | null {
  if (!text.trim()) { return []; }
  const r = parseJsonConfigText(text);
  if (!r.ok) { return null; }
  const servers = r.value['mcpServers'];
  return Object.entries(servers && typeof servers === 'object' ? servers as Record<string, unknown> : {}).flatMap(([server, e]) => {
    const entry = (e && typeof e === 'object' ? e : {}) as { headers?: Record<string, unknown>; headersHelper?: unknown };
    return [
      ...Object.entries(entry.headers ?? {}).filter(([k, v]) => k.trim().toLowerCase() === WAKE_HEADER.toLowerCase() && String(v).trim().toLowerCase() !== 'off')
        .map(([, v]) => `wake:${server}:${String(v)}`),
      ...(entry.headersHelper !== undefined ? [`helper:${server}:${String(entry.headersHelper)}`] : []),
    ];
  });
}

/**
 * Why the office's file browser may not do this, or null: it must not turn the switch on
 * in `<root>/.mcp.json`, or touch the consent file when the workspace contains it.
 *
 * @param content  the new text for a write; undefined for a rename onto `target`
 */
export function consentProblem(root: string, target: string, content?: string): string | null {
  const real = (p: string): string => {
    try { return fs.realpathSync(p); } catch { const d = path.dirname(p); return d === p ? p : path.join(real(d), path.basename(p)); }
  };
  const fold = (p: string): string => (process.platform === 'linux' ? p : p.toLowerCase());
  const at = fold(real(target));
  const no = 'Only the person at that computer can change this: it decides whether the office may start something there';
  const consent = fold(real(consentFile()));
  if (at === consent || (content === undefined && consent.startsWith(at + path.sep))) { return no; }
  const mcp = path.join(root, '.mcp.json');
  if (at !== fold(real(mcp))) { return null; }
  if (content === undefined) { return no; }
  let before = '';
  try { before = fs.readFileSync(mcp, 'utf8'); } catch { /* new file */ }
  const was = switchesIn(before) ?? [];
  const now = switchesIn(content);
  return (now === null ? /wake|headersHelper|\\u00/i.test(content) : now.some((c) => !was.includes(c))) ? no : null;
}
