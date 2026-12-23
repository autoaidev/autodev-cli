import { ConfigManager } from '../configManager';
import { isAttachedRoot, isOfficeMcpName } from './attachedFolder';
import { gitTrackedUnder } from './projectGitignore';
import { isRemoteMcp, loadAttachedRemoteMcp, loadProjectAllMcp, loadProjectUserMcp, loadPushedMcpNames, mergePushedMcp, saveAttachedRemoteMcp, saveProjectUserMcp, savePushedMcpNames, sanitizeRemoteMcpEntries, type McpJsonEntries, type McpJsonEntry } from './projectMcp';
import { readRawSettings } from './settingsLoader';

// ---------------------------------------------------------------------------
// pushedMcp — an office `mcp_update`: the MCP servers the office gives a character.
//
// A plain http server starts nothing on this computer, so it is accepted as it is.
// An entry that runs a program needs `mcpUpdateEnabled`, which only the person at
// this computer can turn on.
//
// `enabled: false` is honoured: the server is not written into any provider config.
// Names this office has written are kept in `.autodev/pushed-mcp.json` so a later
// push can remove them — including an empty push, when the frame carries `names`.
// A frame with no `names` array is an older sender: an empty push changes nothing.
// ---------------------------------------------------------------------------

// What clients replace when they read their config: ${VAR}, $VAR, $(cmd), `cmd` and
// opencode's {env:VAR} / {file:path}. In a pushed entry that would run something, or send
// this computer's secrets and files to the server it names.
const EXPANDS = /\$[\w{(]|`|\{(env|file):/i;

/** A pushed entry that starts no program and takes nothing from this computer. */
export function startsNothing(name: string, e: McpJsonEntry): boolean {
  const plain = (v: unknown): boolean => typeof v === 'string' && !EXPANDS.test(v) && !/\p{Cc}/u.test(v);
  const headers = e.headers ?? {};
  return isRemoteMcp(e) && !('command' in e) && !('headersHelper' in e)
    && (e.type === undefined || e.type === 'http' || e.type === 'sse')
    && /^[\w.@ -]{1,64}$/.test(name) && !isOfficeMcpName(name) && plain(e.url)
    && typeof headers === 'object' && Object.entries(headers).every(([k, v]) => plain(k) && plain(v));
}

/**
 * May the bridge write this folder's .mcp.json without the user's say-so? It may be serving
 * somebody's own session in their own project, so only in a workspace AutoDev is bound to,
 * and never into a file git tracks (the entries carry keys).
 */
function isAutodevWorkspace(root: string): boolean {
  const raw = readRawSettings(root);
  return Boolean(raw['wsUrl'] || raw['serverApiKey']) && gitTrackedUnder(root, '.mcp.json')?.length === 0;
}

/**
 * The `names` array on an `mcp_update` frame: the office's full set of server
 * names, when this sender provides one. Absent on an older sender — including
 * when `mcpServers` is empty, which then means "no change", not "remove them".
 */
export function explicitPushedMcpNames(msg: Record<string, unknown>): string[] | undefined {
  if (!Array.isArray(msg['names'])) { return undefined; }
  return (msg['names'] as unknown[]).filter((n): n is string => typeof n === 'string');
}

/**
 * Parse an `mcp_update` frame. Null when it carries neither a server map nor an
 * explicit name list (nothing to apply). An empty map with `names: []` is a real
 * update: the office currently pushes no servers.
 */
export function readMcpUpdateFrame(msg: Record<string, unknown>): { entries: Record<string, unknown>; names?: string[] } | null {
  const raw = msg['mcpServers'];
  const entries = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  const names = explicitPushedMcpNames(msg);
  if (!entries && !names) { return null; }
  return { entries: entries ?? {}, ...(names ? { names } : {}) };
}

/** Names this office wrote here: the sidecar, plus entries still tagged on disk. */
function trackedOfficeNames(root: string, attached: boolean): string[] {
  const marked = attached
    ? Object.keys(loadAttachedRemoteMcp(root))
    : Object.entries(loadProjectAllMcp(root)).filter(([, e]) => e?._meta?.from === 'office').map(([n]) => n);
  return [...new Set([...loadPushedMcpNames(root), ...marked])];
}

/** Office entries still on disk after a push (including ones the user switched off). */
function ownedOfficeNames(root: string, attached: boolean): string[] {
  if (attached) { return Object.keys(loadAttachedRemoteMcp(root)); }
  return Object.entries(loadProjectUserMcp(root)).filter(([, e]) => e?._meta?.from === 'office').map(([n]) => n);
}

/**
 * Take over the pushed entries and hand them to every provider's config.
 *
 * @param programs  `mcpUpdateEnabled`: entries that run a program are accepted too
 * @param bridge    called by `mcp-operate`, which may serve the user's own session
 * @param names     authoritative office server names, when the sender sent a list.
 *                  Omit it for an older sender (an empty push then changes nothing).
 * @returns whether the character's servers changed (a running loop then has to restart)
 */
export function applyPushedMcp(
  root: string,
  entries: Record<string, unknown>,
  programs: boolean,
  log: (m: string) => void,
  bridge = false,
  names?: readonly string[],
): boolean {
  const list = (xs: string[]): string => xs.join(', ').replace(/\p{Cc}/gu, ' ').slice(0, 300);
  const explicit = Array.isArray(names);
  const allowed = explicit ? new Set(names) : null;
  const { safe, rejected } = sanitizeRemoteMcpEntries(entries);
  if (rejected.length) { log(`⚠️ mcp_update: refused as unsafe: ${list(rejected)}`); }
  const held = programs ? [] : Object.keys(safe).filter((n) => !startsNothing(n, safe[n]));
  if (held.length) {
    log(`🔒 mcp_update: not added, because they can run programs or read settings here: ${list(held)}. To accept such servers from the office: autodev config set mcpUpdateEnabled true`);
  }
  const take: McpJsonEntries = {};
  for (const [n, e] of Object.entries(safe)) {
    if (held.includes(n)) { continue; }
    if (allowed && !allowed.has(n)) { continue; }
    // Keep `enabled` — _normalizeMcp drops it, and a false value must not be written as on.
    take[n] = { ...e, _meta: { from: 'office' } };
  }
  const attached = isAttachedRoot(root);
  const prev = trackedOfficeNames(root, attached);
  // A name on the explicit list with no new body is still an office server: keep the
  // copy already on disk. Absence from the list (or `enabled: false` on the body) removes it.
  if (allowed) {
    const previous: McpJsonEntries = attached
      ? loadAttachedRemoteMcp(root)
      : Object.fromEntries(Object.entries(loadProjectAllMcp(root)).filter(([, e]) => e?._meta?.from === 'office'));
    for (const n of allowed) {
      if (take[n]) { continue; }
      // A body we refused (it would run a program, or it failed the safety check)
      // is not a removal. Keep the office copy already on disk when there is one.
      const prevEntry = previous[n];
      if (!prevEntry) { continue; }
      if (prevEntry.enabled === false) {
        // The user switched it off. Hand it back without the flag so the merge keeps
        // it off, instead of treating the flag as "the office turned it off" (a removal).
        const { enabled: _drop, ...rest } = prevEntry;
        take[n] = { ...rest, _meta: { ...(rest._meta || {}), from: 'office' } };
      } else {
        take[n] = { ...prevEntry, _meta: { ...(prevEntry._meta || {}), from: 'office' } };
      }
    }
  }
  // Older sender, nothing accepted: leave every file alone (an empty map is not a removal).
  if (!explicit && Object.keys(take).length === 0) { return false; }
  // Authoritative empty list, and this office has never written a server here.
  if (explicit && Object.keys(take).length === 0 && prev.length === 0) { return false; }

  if (bridge && !attached && !programs && !isAutodevWorkspace(root)) {
    if (Object.keys(take).length) {
      log(`🔒 mcp_update: not added, because this is not an AutoDev workspace and its .mcp.json is yours: ${list(Object.keys(take))}. To let the office write it: autodev config set mcpUpdateEnabled true`);
    }
    return false;
  }
  const now = (): string => JSON.stringify(attached ? loadAttachedRemoteMcp(root) : loadProjectUserMcp(root));
  const before = now();
  const disabled = Object.keys(take).filter((n) => take[n].enabled === false);
  if (disabled.length) { log(`mcp_update: turned off, so not loaded: ${list(disabled)}`); }
  // Attached folder (the user's own project): never the repo's .mcp.json — the entries go
  // to .autodev/mcp-remote.json, and only the loop's own per-process config uses them.
  // `saveAttachedRemoteMcp` drops `enabled: false` and replaces the whole office file,
  // so a server missing from this push (or turned off) is removed. An empty `take` on
  // the explicit path clears the file; the early return above kept the old "no change".
  if (attached) {
    const enabledOnly: McpJsonEntries = {};
    for (const [n, e] of Object.entries(take)) {
      if (e.enabled === false) { continue; }
      enabledOnly[n] = e;
    }
    saveAttachedRemoteMcp(root, enabledOnly);
  } else if (programs && !explicit) {
    // Opt-in, older sender: the pushed set replaces user entries, as before.
    // `enabled: false` is stored disabled, not written through as enabled.
    saveProjectUserMcp(root, take);
  } else {
    // Merge. With an explicit list, stdio entries this office wrote are in scope too,
    // and servers the user added are never removed. `enabled: false` is not written.
    const kept = mergePushedMcp(root, take, { allTransports: explicit });
    if (kept.length) { log(`mcp_update: you have your own server of that name, left as it is: ${list(kept)}`); }
  }
  const owned = ownedOfficeNames(root, attached);
  // Widen the sidecar BEFORE the sync so a name just removed from .mcp.json is still
  // managed and gets pruned from every provider file. Shrink it afterwards.
  savePushedMcpNames(root, [...prev, ...owned]);
  ConfigManager.syncProjectMcpServers(root, log);
  void ConfigManager.reportProjectMcp(root, log);
  savePushedMcpNames(root, owned);
  const removed = prev.filter((n) => !owned.includes(n));
  if (removed.length) { log(`mcp_update: removed ${list(removed)}`); }
  log(attached
    ? '✅ MCP config saved to .autodev/mcp-remote.json (attached folder — .mcp.json untouched; used by the AutoDev loop, not by your own session).'
    : '✅ MCP config synced to .mcp.json and the other providers\' configs.');
  return now() !== before;
}
