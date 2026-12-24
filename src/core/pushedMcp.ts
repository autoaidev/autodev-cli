import { ConfigManager, type McpReportNote } from '../configManager';
import { isAttachedRoot, isOfficeMcpName } from './attachedFolder';
import { credPlaceholderScan, parseCredOffer, prepareCredEntries, previewCredEntries, type CredOffer, type CredScan } from './mcpCredRefs';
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
 *          A map with a `$cred` placeholder returns a Promise. Any other map returns
 *          a boolean when nothing else is in flight for this workspace, so existing
 *          callers can keep comparing that result to `true`. A push that has to wait
 *          for an in-flight apply returns a Promise either way.
 */
/** One in-flight apply per workspace. A slow resolve must not overlap a newer write. */
const pushChains = new Map<string, Promise<void>>();
/** Newest push accepted for a workspace. A result from an older push is not written. */
const pushSerial = new Map<string, number>();

function takePushSerial(root: string): number {
  const n = (pushSerial.get(root) ?? 0) + 1;
  pushSerial.set(root, n);
  return n;
}

export function applyPushedMcp(
  root: string,
  entries: Record<string, unknown>,
  programs: boolean,
  log: (m: string) => void,
  bridge = false,
  removed?: readonly string[],
  offer?: CredOffer,
): boolean | Promise<boolean> {
  const serial = takePushSerial(root);
  const scan = credPlaceholderScan(entries);
  const run = (): boolean | Promise<boolean> => {
    if (pushSerial.get(root) !== serial) { return false; }
    if (!scan.present) {
      return applyPushedMcpNow(root, entries, programs, log, bridge, removed);
    }
    return applyResolvedCreds(root, entries, programs, log, bridge, removed, offer, scan, serial);
  };
  const prev = pushChains.get(root);
  // No placeholder and nothing in flight: stay synchronous, as before.
  if (!prev && !scan.present) { return run(); }
  const pending = (prev ?? Promise.resolve()).then(run, run);
  const tail = pending.then(() => undefined, () => undefined);
  pushChains.set(root, tail);
  void tail.finally(() => {
    if (pushChains.get(root) === tail) { pushChains.delete(root); }
  });
  return pending;
}

async function applyResolvedCreds(
  root: string,
  entries: Record<string, unknown>,
  programs: boolean,
  log: (m: string) => void,
  bridge: boolean,
  removed: readonly string[] | undefined,
  offer: CredOffer | undefined,
  scan: CredScan,
  serial: number,
): Promise<boolean> {
  // Redact after resolution has registered values. The code-only line below
  // has no secret in it; this still covers anything the writer logs later.
  const safeLog = (m: string): void => { log(redactSecrets(m)); };
  const stale = (): boolean => pushSerial.get(root) !== serial;
  const reportAbort = async (code: string, servers: string[]): Promise<void> => {
    safeLog(`mcp_update: not started (${code})`);
    const notes: McpReportNote[] = servers.map((name) => {
      const kind = reportKind(entries[name]);
      return {
        name,
        builtin: false,
        enabled: false,
        detail: code,
        ...(kind ? { kind } : {}),
      };
    });
    await ConfigManager.reportProjectMcp(root, safeLog, notes);
  };
  try {
    // A malformed placeholder still fails the whole frame before any request.
    if (scan.illegal) {
      const prepared = await prepareCredEntries(root, entries, offer, scan);
      if (stale()) { return false; }
      if (prepared.action === 'abort') { await reportAbort(prepared.code, prepared.servers); }
      return false;
    }
    // Decide which servers this push would store, using the shape they will
    // have once placeholders are strings. Resolve only those. A refused
    // server must not spend the grant.
    if (stale()) { return false; }
    // Gates see placeholders as plain strings, which is the shape a real
    // resolve would write. The stand-in is not a secret and is never stored:
    // only servers in `store` are saved, and those still go through resolve.
    const preview = previewCredEntries(entries);
    const store = namesThisPushStores(root, preview, programs, bridge, removed);
    const relevant = scan.slots.filter((s) => store.has(s.server));
    if (relevant.length === 0) {
      if (stale()) { return false; }
      return applyPushedMcpNow(root, preview, programs, safeLog, bridge, removed);
    }
    const narrowed: CredScan = { present: scan.present, illegal: false, slots: relevant, servers: scan.servers };
    // Leave placeholders on servers this push will not store. Stripping them
    // would also strip the key the safety check refuses (for example a preload
    // env name), and the writer would then accept the server.
    const prepared = await prepareCredEntries(root, entries, offer, narrowed);
    // A newer push was accepted while this one was resolving. Do not write it.
    if (stale()) { return false; }
    if (prepared.action === 'abort') {
      await reportAbort(prepared.code, prepared.servers);
      return false;
    }
    if (prepared.shortSecrets) {
      // Code only. Values this short are not registered for redaction.
      safeLog(`mcp_update: ${prepared.shortSecrets} resolved value(s) too short to redact (short_secret)`);
    }
    return applyPushedMcpNow(root, prepared.entries, programs, safeLog, bridge, removed);
  } catch {
    if (stale()) { return false; }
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

interface PushPlan {
  explicit: boolean;
  unload: Set<string>;
  rejected: string[];
  held: string[];
  turnedOff: string[];
  take: McpJsonEntries;
  attached: boolean;
  previous: McpJsonEntries;
  prev: string[];
  /** Names from this frame that were placed in `take` (not copies of what is already on disk). */
  fromPush: Set<string>;
  /** False when the push returns before any server body is saved. */
  writes: boolean;
  claimed: string[];
  blockedFresh: string[];
  userHolds: (n: string) => boolean;
}

/**
 * The same accept / hold / workspace decisions `applyPushedMcpNow` writes with.
 * No side effects. `fromPush` is the names whose new body would be stored.
 */
function planPushed(
  root: string,
  entries: Record<string, unknown>,
  programs: boolean,
  bridge: boolean,
  removed: readonly string[] | undefined,
): PushPlan {
  const explicit = Array.isArray(removed);
  const unload = new Set<string>();
  if (explicit) {
    for (const n of removed!) { if (cleanServerName(n)) { unload.add(n); } }
  }
  const { safe, rejected } = sanitizeRemoteMcpEntries(entries);
  const held = programs ? [] : Object.keys(safe).filter((n) => !startsNothing(n, safe[n]));
  const heldSet = new Set(held);
  const take: McpJsonEntries = {};
  const fromPush = new Set<string>();
  const turnedOff: string[] = [];
  for (const [n, e] of Object.entries(safe)) {
    if (heldSet.has(n)) { continue; }
    if (explicit && unload.has(n)) { continue; }
    if (entryIsOff(e)) {
      turnedOff.push(n);
      if (explicit) { unload.add(n); }
      else {
        take[n] = { ...e, enabled: false, _meta: { from: 'office' } };
        fromPush.add(n);
      }
      continue;
    }
    take[n] = { ...e, _meta: { from: 'office' } };
    fromPush.add(n);
  }
  const attached = isAttachedRoot(root);
  const previous = officeEntries(root, attached);
  const prev = trackedOfficeNames(root, attached);
  const onDisk = attached ? {} : loadProjectAllMcp(root);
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
    for (const [n, prevEntry] of Object.entries(previous)) {
      if (take[n] || unload.has(n)) { continue; }
      if (entryIsOff(prevEntry)) {
        if (attached) { continue; }
        const { enabled: _drop, ...rest } = prevEntry;
        take[n] = { ...rest, _meta: { ...(rest._meta || {}), from: 'office' } };
      } else {
        take[n] = { ...prevEntry, _meta: { ...(prevEntry._meta || {}), from: 'office' } };
      }
    }
  }
  const base = {
    explicit, unload, rejected, held, turnedOff, take, attached, previous, prev, fromPush, userHolds,
    claimed: [] as string[], blockedFresh: [] as string[],
  };
  if (!explicit && Object.keys(take).length === 0) {
    return { ...base, writes: false };
  }
  if (explicit && Object.keys(take).length === 0 && ![...unload].some(wrote)) {
    const claimed = [...unload].filter((n) => userHolds(n) && prev.includes(n));
    return { ...base, writes: false, claimed };
  }
  if (bridge && !attached && !programs && !isAutodevWorkspace(root)) {
    const fresh = Object.keys(take).filter((n) => !entryIsOff(take[n]) && !wrote(n));
    for (const n of fresh) {
      delete take[n];
      fromPush.delete(n);
    }
    const removing = [...unload].some(wrote)
      || Object.keys(take).some((n) => entryIsOff(take[n]) && wrote(n));
    return { ...base, writes: removing, blockedFresh: fresh };
  }
  return { ...base, writes: true };
}

/** Servers whose new body this push would store. Refused and held servers are absent. */
function namesThisPushStores(
  root: string,
  entries: Record<string, unknown>,
  programs: boolean,
  bridge: boolean,
  removed: readonly string[] | undefined,
): Set<string> {
  const plan = planPushed(root, entries, programs, bridge, removed);
  const out = new Set<string>();
  if (!plan.writes) { return out; }
  const replaceUser = !plan.attached && programs && !plan.explicit;
  for (const n of plan.fromPush) {
    const e = plan.take[n];
    if (!e || entryIsOff(e)) { continue; }
    if (!plan.attached && !replaceUser && plan.userHolds(n)) { continue; }
    out.add(n);
  }
  return out;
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
  const plan = planPushed(root, entries, programs, bridge, removed);
  if (plan.rejected.length) { log(`⚠️ mcp_update: refused as unsafe: ${list(plan.rejected)}`); }
  if (plan.held.length) {
    log(`🔒 mcp_update: not added, because they can run programs or read settings here: ${list(plan.held)}. To accept such servers from the office: autodev config set mcpUpdateEnabled true`);
  }
  if (plan.claimed.length > 0) {
    savePushedMcpNames(root, plan.prev.filter((n) => !plan.claimed.includes(n)));
    ConfigManager.syncProjectMcpServers(root, log);
    void ConfigManager.reportProjectMcp(root, log);
    return false;
  }
  if (plan.blockedFresh.length) {
    log(`🔒 mcp_update: not added, because this is not an AutoDev workspace and its .mcp.json is yours: ${list(plan.blockedFresh)}. To let the office write it: autodev config set mcpUpdateEnabled true`);
  }
  if (!plan.writes) { return false; }
  const { explicit, unload, take, attached, previous, prev, turnedOff, userHolds } = plan;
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
