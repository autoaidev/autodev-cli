import { ConfigManager } from '../configManager';
import { isAttachedRoot, isOfficeMcpName } from './attachedFolder';
import { gitTrackedUnder } from './projectGitignore';
import { isRemoteMcp, loadAttachedRemoteMcp, loadProjectUserMcp, mergePushedMcp, saveAttachedRemoteMcp, saveProjectUserMcp, sanitizeRemoteMcpEntries, type McpJsonEntries, type McpJsonEntry } from './projectMcp';
import { readRawSettings } from './settingsLoader';

// ---------------------------------------------------------------------------
// pushedMcp — an office `mcp_update`: the MCP servers the office gives a character.
//
// A plain http server starts nothing on this computer, so it is accepted as it is: that is
// how a new character gets its memory (SyntheticMem). An entry that runs a program needs
// `mcpUpdateEnabled`, which only the person at this computer can turn on.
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
 * Take over the pushed entries and hand them to every provider's config.
 *
 * @param programs  `mcpUpdateEnabled`: entries that run a program are accepted too
 * @param bridge    called by `mcp-operate`, which may serve the user's own session
 * @returns whether the character's servers changed (a running loop then has to restart)
 */
export function applyPushedMcp(root: string, entries: Record<string, unknown>, programs: boolean, log: (m: string) => void, bridge = false): boolean {
  const list = (names: string[]): string => names.join(', ').replace(/\p{Cc}/gu, ' ').slice(0, 300);
  const { safe, rejected } = sanitizeRemoteMcpEntries(entries);
  if (rejected.length) { log(`⚠️ mcp_update: refused as unsafe: ${list(rejected)}`); }
  const held = programs ? [] : Object.keys(safe).filter((n) => !startsNothing(n, safe[n]));
  if (held.length) {
    log(`🔒 mcp_update: not added, because they can run programs or read settings here: ${list(held)}. To accept such servers from the office: autodev config set mcpUpdateEnabled true`);
  }
  const take: McpJsonEntries = Object.fromEntries(Object.entries(safe).filter(([n]) => !held.includes(n))
    .map(([n, e]) => [n, { ...e, _meta: { from: 'office' } }]));
  if (Object.keys(take).length === 0) { return false; }

  const attached = isAttachedRoot(root);
  if (bridge && !attached && !programs && !isAutodevWorkspace(root)) {
    log(`🔒 mcp_update: not added, because this is not an AutoDev workspace and its .mcp.json is yours: ${list(Object.keys(take))}. To let the office write it: autodev config set mcpUpdateEnabled true`);
    return false;
  }
  const now = (): string => JSON.stringify(attached ? loadAttachedRemoteMcp(root) : loadProjectUserMcp(root));
  const before = now();
  // Attached folder (the user's own project): never the repo's .mcp.json — the entries go
  // to .autodev/mcp-remote.json, and only the loop's own per-process config uses them.
  if (attached) { saveAttachedRemoteMcp(root, take); }
  else if (programs) { saveProjectUserMcp(root, take); }
  else {
    const kept = mergePushedMcp(root, take);
    if (kept.length) { log(`mcp_update: you have your own server of that name, left as it is: ${list(kept)}`); }
  }
  ConfigManager.syncProjectMcpServers(root, log);
  void ConfigManager.reportProjectMcp(root, log);
  log(attached
    ? '✅ MCP config saved to .autodev/mcp-remote.json (attached folder — .mcp.json untouched; used by the AutoDev loop, not by your own session).'
    : '✅ MCP config synced to .mcp.json and the other providers\' configs.');
  return now() !== before;
}
