import { ConfigManager, type McpReportNote } from '../configManager';
import { isAttachedRoot, isOfficeMcpName } from './attachedFolder';
import { credPlaceholderScan, parseCredOffer, prepareCredEntries, type CredOffer } from './mcpCredRefs';
import { gitTrackedUnder } from './projectGitignore';
import { entryIsOff, isRemoteMcp, loadAttachedRemoteMcp, loadProjectAllMcp, loadProjectUserMcp, loadPushedMcpNames, mergePushedMcp, saveAttachedRemoteMcp, saveProjectUserMcp, savePushedMcpNames, sanitizeRemoteMcpEntries, type McpJsonEntries, type McpJsonEntry } from './projectMcp';
import { redactSecrets } from './redactSecrets';
import { readRawSettings } from './settingsLoader';

// ---------------------------------------------------------------------------
// pushedMcp — an office `mcp_update`: the MCP servers the office gives a character.
//
// A plain http server starts nothing on this computer, so it is accepted as it is.
// An entry that runs a program needs `mcpUpdateEnabled`, which only the person at
// this computer can turn on.
//
// `enabled: false` (also `"false"` or `0`) is not written, and its key is not stored.
// Names this CLI wrote are kept in `.autodev/pushed-mcp.json` (names only) so a later
// push can remove them from every provider config.
//
// A current sender adds `removed`: office server names to unload. The servers in
// `mcpServers` are added or updated; anything else stays. An empty `mcpServers`
// with a non-empty `removed` unloads those names — it is not "no change".
// A frame with no `removed` list is an older sender: an empty push changes nothing,
// and a non-empty push still replaces the previous remote office set.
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

/** A server name safe to use as a key. Rejects paths and prototype keys. */
function cleanServerName(n: unknown): n is string {
  return typeof n === 'string' && n.length >= 1 && n.length <= 128
    && !/[\0\\/\p{Cc}]/u.test(n)
    && n !== '__proto__' && n !== 'constructor' && n !== 'prototype';
}

/**
 * The `removed` array on an `mcp_update` frame: office server names to unload.
 * Absent on an older sender — an empty `mcpServers` then means "no change".
 * This is the only such field. A `names` array is not read.
 */
export function explicitRemovedNames(msg: Record<string, unknown>): string[] | undefined {
  const raw = msg['removed'];
  if (!Array.isArray(raw)) { return undefined; }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const n of raw) {
    if (!cleanServerName(n) || seen.has(n)) { continue; }
    seen.add(n);
    out.push(n);
  }
  return out;
}

/**
 * Parse an `mcp_update` frame. Null when it carries neither a server map nor a
 * `removed` list (nothing to apply). An empty map with `removed: ["mem"]` is a
 * real update: unload those servers. An empty map with no `removed` is an older
 * sender and changes nothing once applied.
 */
export function readMcpUpdateFrame(msg: Record<string, unknown>): { entries: Record<string, unknown>; removed?: string[]; cred?: CredOffer } | null {
  const raw = msg['mcpServers'];
  const entries = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  const hasRemoved = Array.isArray(msg['removed']);
  const removed = explicitRemovedNames(msg);
  if (!entries && !hasRemoved) { return null; }
  const cred = parseCredOffer(msg);
  return { entries: entries ?? {}, ...(hasRemoved ? { removed: removed ?? [] } : {}), ...(cred ? { cred } : {}) };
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

/** Office entries currently stored here (attached: the loop file; else `_meta.from`). */
function officeEntries(root: string, attached: boolean): McpJsonEntries {
  if (attached) { return loadAttachedRemoteMcp(root); }
  return Object.fromEntries(Object.entries(loadProjectAllMcp(root)).filter(([, e]) => e?._meta?.from === 'office'));
}

/**
 * Take over the pushed entries and hand them to every provider's config.
 *
 * @param programs  `mcpUpdateEnabled`: entries that run a program are accepted too
 * @param bridge    called by `mcp-operate`, which may serve the user's own session
 * @param removed   office server names to unload, when the sender sent `removed`.
 *                  Omit it for an older sender (an empty push then changes nothing).
 *                  A frame that carries it is a merge: add or update `entries`, unload
 *                  the listed names this CLI wrote, and never replace user servers.
 * @param offer    grant, resolve URL and expiry sent with the frame. Ignored when
 *                  the map has no `$cred` placeholder (that path stays synchronous).
 * @returns whether the character's servers changed (a running loop then has to restart).
 *          A map with a `$cred` placeholder returns a Promise; any other map returns
 *          a boolean, so existing callers can keep comparing the result to `true`.
 */
export function applyPushedMcp(
  root: string,
  entries: Record<string, unknown>,
  programs: boolean,
  log: (m: string) => void,
  bridge = false,
  removed?: readonly string[],
  offer?: CredOffer,
): boolean | Promise<boolean> {
  const scan = credPlaceholderScan(entries);
  if (!scan.present) {
    return applyPushedMcpNow(root, entries, programs, log, bridge, removed);
  }
  return applyResolvedCreds(root, entries, programs, log, bridge, removed, offer, scan);
}

async function applyResolvedCreds(
  root: string,
  entries: Record<string, unknown>,
  programs: boolean,
  log: (m: string) => void,
  bridge: boolean,
  removed: readonly string[] | undefined,
  offer: CredOffer | undefined,
  scan: ReturnType<typeof credPlaceholderScan>,
): Promise<boolean> {
  // Redact after resolution has registered values. The code-only line below
  // has no secret in it; this still covers anything the writer logs later.
  const safeLog = (m: string): void => { log(redactSecrets(m)); };
  try {
    const prepared = await prepareCredEntries(root, entries, offer, scan);
    if (prepared.action === 'abort') {
      safeLog(`mcp_update: not started (${prepared.code})`);
      const notes: McpReportNote[] = prepared.servers.map((name) => {
        const kind = reportKind(entries[name]);
        return {
          name,
          builtin: false,
          enabled: false,
          detail: prepared.code,
          ...(kind ? { kind } : {}),
        };
      });
      await ConfigManager.reportProjectMcp(root, safeLog, notes);
      return false;
    }
    return applyPushedMcpNow(root, prepared.entries, programs, safeLog, bridge, removed);
  } catch {
    safeLog('mcp_update: not started (grant_unavailable)');
    await ConfigManager.reportProjectMcp(root, safeLog, scan.servers.map((name) => ({
      name, builtin: false, enabled: false, detail: 'grant_unavailable',
    })));
    return false;
  }
}

function reportKind(raw: unknown): 'stdio' | 'remote' | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return undefined; }
  const e = raw as Record<string, unknown>;
  if (typeof e['url'] === 'string') { return 'remote'; }
  if (typeof e['command'] === 'string') { return 'stdio'; }
  return undefined;
}

function applyPushedMcpNow(
  root: string,
  entries: Record<string, unknown>,
  programs: boolean,
  log: (m: string) => void,
  bridge = false,
  removed?: readonly string[],
): boolean {
  const list = (xs: string[]): string => xs.join(', ').replace(/\p{Cc}/gu, ' ').slice(0, 300);
  const explicit = Array.isArray(removed);
  const unload = new Set<string>();
  if (explicit) {
    for (const n of removed) { if (cleanServerName(n)) { unload.add(n); } }
  }
  const { safe, rejected } = sanitizeRemoteMcpEntries(entries);
  if (rejected.length) { log(`⚠️ mcp_update: refused as unsafe: ${list(rejected)}`); }
  const held = programs ? [] : Object.keys(safe).filter((n) => !startsNothing(n, safe[n]));
  if (held.length) {
    log(`🔒 mcp_update: not added, because they can run programs or read settings here: ${list(held)}. To accept such servers from the office: autodev config set mcpUpdateEnabled true`);
  }
  const heldSet = new Set(held);
  const take: McpJsonEntries = {};
  // Bodies the sender marked off. Drop them: do not write the entry and do not
  // keep its key. On a merge they also unload a copy this CLI wrote earlier.
  const turnedOff: string[] = [];
  for (const [n, e] of Object.entries(safe)) {
    if (heldSet.has(n)) { continue; }
    if (explicit && unload.has(n)) { continue; }
    if (entryIsOff(e)) {
      turnedOff.push(n);
      if (explicit) { unload.add(n); }
      else { take[n] = { ...e, enabled: false, _meta: { from: 'office' } }; }
      continue;
    }
    take[n] = { ...e, _meta: { from: 'office' } };
  }
  const attached = isAttachedRoot(root);
  const previous = officeEntries(root, attached);
  const prev = trackedOfficeNames(root, attached);
  const onDisk = attached ? {} : loadProjectAllMcp(root);
  // A user entry of this name is not ours, even when the sidecar still lists it.
  const userHolds = (n: string): boolean => {
    const e = onDisk[n];
    return !!e && e._meta?.from !== 'office';
  };
  const wrote = (n: string): boolean => {
    if (userHolds(n)) { return false; }
    if (previous[n]) { return true; }
    return prev.includes(n);
  };
  if (explicit) {
    // Merge: keep office servers this push did not mention and did not refuse
    // into a removal. A body we would not accept is not a removal either — the
    // copy already on disk stays, unless the name is in `removed`.
    for (const [n, prevEntry] of Object.entries(previous)) {
      if (take[n] || unload.has(n)) { continue; }
      if (entryIsOff(prevEntry)) {
        if (attached) { continue; }
        // The user switched it off. Hand it back without the flag so the merge
        // keeps it off, instead of treating the flag as "the office turned it off".
        const { enabled: _drop, ...rest } = prevEntry;
        take[n] = { ...rest, _meta: { ...(rest._meta || {}), from: 'office' } };
      } else {
        take[n] = { ...prevEntry, _meta: { ...(prevEntry._meta || {}), from: 'office' } };
      }
    }
  }
  // Older sender, nothing accepted: leave every file alone (an empty map is not a removal).
  if (!explicit && Object.keys(take).length === 0) { return false; }
  // `removed` listed nothing we wrote, and there is nothing new to add.
  // A name the user now holds is not ours: forget it in the sidecar and refresh
  // provider files from their entry, so a key this CLI wrote earlier does not stay
  // behind under their server. Do not delete their entry.
  if (explicit && Object.keys(take).length === 0 && ![...unload].some(wrote)) {
    const claimed = [...unload].filter((n) => userHolds(n) && prev.includes(n));
    if (claimed.length === 0) { return false; }
    savePushedMcpNames(root, prev.filter((n) => !claimed.includes(n)));
    ConfigManager.syncProjectMcpServers(root, log);
    void ConfigManager.reportProjectMcp(root, log);
    return false;
  }

  if (bridge && !attached && !programs && !isAutodevWorkspace(root)) {
    // Do not add servers to someone else's .mcp.json. Still unload a server this
    // CLI already wrote: leaving its key in a file git tracks is worse.
    const fresh = Object.keys(take).filter((n) => !entryIsOff(take[n]) && !wrote(n));
    if (fresh.length) {
      log(`🔒 mcp_update: not added, because this is not an AutoDev workspace and its .mcp.json is yours: ${list(fresh)}. To let the office write it: autodev config set mcpUpdateEnabled true`);
      for (const n of fresh) { delete take[n]; }
    }
    const removing = [...unload].some(wrote)
      || Object.keys(take).some((n) => entryIsOff(take[n]) && wrote(n));
    if (!removing) { return false; }
  }
  const now = (): string => JSON.stringify(attached ? loadAttachedRemoteMcp(root) : loadProjectUserMcp(root));
  const before = now();
  if (turnedOff.length) { log(`mcp_update: turned off, so not loaded: ${list(turnedOff)}`); }
  // Attached folder (the user's own project): never the repo's .mcp.json — the entries go
  // to .autodev/mcp-remote.json, and only the loop's own per-process config uses them.
  // An older sender replaces that file. A sender that carries `removed` merges: the
  // listed names are dropped and the others stay. `enabled: false` is never stored.
  if (attached) {
    const enabledOnly: McpJsonEntries = {};
    const base: McpJsonEntries = explicit ? { ...previous } : {};
    for (const n of unload) { delete base[n]; }
    for (const [n, e] of Object.entries(explicit ? { ...base, ...take } : take)) {
      if (entryIsOff(e) || unload.has(n)) { continue; }
      enabledOnly[n] = e;
    }
    saveAttachedRemoteMcp(root, enabledOnly);
  } else if (programs && !explicit) {
    // Opt-in, older sender: the pushed set replaces user entries, as before.
    // A switched-off office entry is dropped, not stored with its key.
    const live: McpJsonEntries = {};
    for (const [n, e] of Object.entries(take)) {
      if (entryIsOff(e)) { continue; }
      live[n] = e;
    }
    saveProjectUserMcp(root, live);
  } else {
    // Merge. With `removed`, stdio entries this office wrote are in scope too,
    // and servers the user added are never removed. A switched-off entry is not written.
    const kept = mergePushedMcp(root, take, { allTransports: explicit });
    if (kept.length) { log(`mcp_update: you have your own server of that name, left as it is: ${list(kept)}`); }
  }
  const owned = ownedOfficeNames(root, attached).filter((n) => !userHolds(n));
  // Widen the sidecar BEFORE the sync so a name just removed from .mcp.json is still
  // managed and gets pruned from every provider file. Never list a name the user
  // holds: that would delete their server from the other configs. Shrink afterwards.
  const prune = [...prev, ...owned].filter((n) => !userHolds(n));
  savePushedMcpNames(root, prune);
  ConfigManager.syncProjectMcpServers(root, log);
  void ConfigManager.reportProjectMcp(root, log);
  savePushedMcpNames(root, owned);
  const gone = prev.filter((n) => !owned.includes(n) && !userHolds(n));
  if (gone.length) { log(`mcp_update: removed ${list(gone)}`); }
  log(attached
    ? '✅ MCP config saved to .autodev/mcp-remote.json (attached folder — .mcp.json untouched; used by the AutoDev loop, not by your own session).'
    : '✅ MCP config synced to .mcp.json and the other providers\' configs.');
  return now() !== before;
}
