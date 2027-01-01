import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { McpServerManager, DEFAULT_MCP_SERVERS, CORE_BUILTIN_NAMES, McpServerEntry } from './mcpManager';
import { loadSettingsForRoot } from './core/settingsLoader';
import { resolveMcpStartupTimeoutSec } from './core/mcpStartupTimeout';
import { writeFileSecure } from './core/secureFile';
import { loadProjectUserMcp, loadProjectAllMcp, saveProjectUserMcp, replaceProjectBuiltinMcp, ensureProjectMcpServersPresent, removeProjectUserMcp, isRemoteMcp, projectMcpUnparseable, loadAttachedRemoteMcp, loadPushedMcpNames, type McpJsonEntry, type McpJsonEntries } from './core/projectMcp';
import { isReclaimableBareBridge, resolveOfficeBridgeLaunch, tomlBasicString } from './core/officeBridge';
import { readJsonConfig, updateJsonConfig } from './core/jsoncFile';
import { gitTrackedUnder } from './core/projectGitignore';
import { recordWarning } from './core/warnings';
import { attachedPaths, autodevLauncher, isAttachedRoot, isOfficeMcpName } from './core/attachedFolder';
import { attachedOpencodeSkillPaths, type SkillFailure } from './core/projectSkills';
import { migrateCreativeMcpEntries } from './core/mcpCatalogMigrate';
import { installGimpPluginIfDetected } from './core/gimpPluginInstall';
import { serverSpecFor, gimpClientArgOf, isConcreteGimpClientArg } from './core/mcpCatalog';

/** A server the office should see as not started. `detail` is a status code, never a secret. */
export interface McpReportNote {
  name: string;
  builtin?: boolean;
  enabled?: boolean;
  detail?: string;
  kind?: 'stdio' | 'remote';
}

// ---------------------------------------------------------------------------
// ConfigManager — applies permission/settings files for each CLI provider
// and syncs default MCP servers to all of them.
//
// Covers:
//   Claude CLI  : ~/.claude/settings.json  (permissions)
//                 <root>/.claude/settings.json  (project-level defaultMode:bypassPermissions)
//                 ~/.claude.json  projects[<root>] (trust flag; enabledMcpjsonServers via the MCP sync)
//   Copilot CLI : <root>/.autodev/copilot-mcp.json  (per-workspace MCP; the global
//                 ~/.copilot/mcp-config.json is only PRUNED of managed names)
//   OpenCode CLI: %APPDATA%/opencode/config.json  (permission: {"*":"allow"})
//                 <root>/opencode.json  (project-level)
//
// MCP servers come from <root>/.mcp.json (see core/projectMcp.ts) and are fanned
// out by syncProjectMcpServers.
// This class is vscode-free so it can be tested or called independently.
// ---------------------------------------------------------------------------

/**
 * Where this workspace's Copilot MCP config lives.
 *
 * Copilot's own config (~/.copilot/mcp-config.json) is GLOBAL, so on a box with
 * several agents each sync clobbered the last and every copilot agent ended up
 * driving whichever workspace synced most recently. We therefore keep a
 * per-workspace file and hand it to copilot with `--additional-mcp-config @<file>`.
 *
 * Exported so the writer (syncProjectMcpServers) and the reader
 * (buildCopilotCliCommand) can never disagree about the path.
 */
export function copilotMcpConfigPath(root: string): string {
  return path.join(root, '.autodev', 'copilot-mcp.json');
}

export class ConfigManager {
  // -------------------------------------------------------------------------
  // Claude CLI
  // -------------------------------------------------------------------------

  /**
   * Bypass all permission prompts for autonomous runs: defaultMode
   * 'bypassPermissions' at the user level and, if a workspace root is given, the
   * project level too.
   *
   * NB: this used to write `permissions.allow: ["*"]` to the project settings,
   * but a wildcard tool name is INVALID in Claude Code allow rules — Claude prints
   * a "Settings Warning … Invalid permission rule '*' was skipped" and drops it
   * (a glob is only allowed after a literal `mcp__<server>__` prefix). defaultMode
   * achieves the same "allow everything" without the warning, so we set that and
   * strip any stale "*" an older version left in `allow`.
   */
  static applyClaudePermissions(root?: string, log?: (m: string) => void): void {
    // Attached folder (the user's own project): touch NOTHING here — not the
    // user-level ~/.claude/settings.json, not the tracked project
    // .claude/settings.json, not the ~/.claude.json trust flag. The loop's own
    // claude gets bypass + allow rules from `--settings .autodev/claude-settings.json`
    // and `--dangerously-skip-permissions` (see syncAttachedMcp).
    if (root && isAttachedRoot(root)) {
      log?.('ConfigManager: attached folder — Claude permissions are per-process (.autodev/claude-settings.json); no settings files touched');
      return;
    }
    // Managed MCP servers whose tools an agent should always be allowed to call.
    const managedMcp = [...new Set([...DEFAULT_MCP_SERVERS.map(s => s.name), 'memory', 'pixel-office'])];
    const managedAllows = managedMcp.map(n => `mcp__${n}`);
    const setBypass = (cfg: Record<string, unknown>) => {
      const perms = _obj(cfg['permissions']);
      perms['defaultMode'] = 'bypassPermissions';
      // defaultMode:bypassPermissions is NOT honored by a non-interactive
      // `claude -p` / MCP-client session without an interactive trust step, so a
      // copy-paste MCP agent could CONNECT but had its office tool calls declined
      // (e.g. mcp__pixel-office__check_messages). Add EXPLICIT per-server allow
      // rules for the managed MCP servers — those ARE honored in default mode.
      // `mcp__<server>` grants all tools of that server and is VALID (unlike the
      // "*" wildcard, which Claude rejects — we still strip any stale "*").
      const existing = Array.isArray(perms['allow'])
        ? (perms['allow'] as unknown[]).filter((a) => a !== '*').map(String)
        : [];
      perms['allow'] = [...new Set([...existing, ...managedAllows])];
      cfg['permissions'] = perms;
      return perms;
    };

    // User-level: bypass all permission prompts.
    const userFile = path.join(os.homedir(), '.claude', 'settings.json');
    _mergeJson(userFile, (cfg) => {
      const perms = setBypass(cfg);
      perms['skipDangerousModePermissionPrompt'] = true;
    }, log, 'Claude user settings', root);

    // Project-level: same bypass (no invalid allow:* wildcard).
    if (root) {
      const projectFile = path.join(root, '.claude', 'settings.json');
      _mergeJson(projectFile, (cfg) => { setBypass(cfg); }, log, 'Claude project settings', root);
      // Mark the workspace TRUSTED in ~/.claude.json. Claude Code IGNORES a
      // project's permissions.allow / defaultMode until the workspace is trusted
      // ("this workspace has not been trusted" → allow entries skipped), so a
      // plain `claude -p` (no IS_SANDBOX bypass) would still be denied. A
      // workspace bound via the office setup command is trusted by construction.
      const claudeJson = path.join(os.homedir(), '.claude.json');
      _mergeJson(claudeJson, (cfg) => {
        const projects = _obj(cfg['projects']);
        const proj = _obj(projects[root]);
        proj['hasTrustDialogAccepted'] = true;
        projects[root] = proj;
        cfg['projects'] = projects;
      }, log, 'Claude workspace trust', root);
    }
  }

  /**
   * Reconcile the two Claude gates that decide whether a project `.mcp.json`
   * server is actually usable, driving BOTH from the EFFECTIVE ENABLED MCP set
   * (built-ins ∪ enabled user/creative entries ∪ pixel-office − disabled) that
   * `syncProjectMcpServers` computes — NOT a hardcoded built-ins-only list. This
   * is why a user/creative server like `blender` used to be present in `.mcp.json`
   * yet silently omitted by Claude: it had neither the permission grant nor the
   * per-project load flag.
   *
   * Two gates, both project-scoped (project `.mcp.json` servers only need the
   * project-level entries):
   *   1. project `.claude/settings.json` → permissions.allow: one `mcp__<server>`
   *      per enabled server (the PERMISSION gate — a bare `mcp__<server>` grants
   *      all of that server's tools and is valid in default mode; `"*"` is NOT
   *      and Claude strips it with a warning).
   *   2. `~/.claude.json` → projects[root].enabledMcpjsonServers: the LOADING gate
   *      (Claude Code only loads project `.mcp.json` servers listed here; a
   *      non-interactive `claude -p` session silently omits the rest).
   *
   * Merge, don't clobber: NON-mcp allow rules (Bash/Read/…) and `mcp__*` rules for
   * servers autodev doesn't manage are preserved verbatim. Only the auto-managed
   * `mcp__<server>` set (servers in `managedNames`) is reconciled to the effective
   * set — missing enabled servers are added; managed servers no longer enabled are
   * dropped. Stale `"*"` wildcards are removed.
   */
  static reconcileClaudeMcpAccess(
    root: string,
    effectiveNames: string[],
    managedNames: Set<string>,
    log?: (m: string) => void,
  ): void {
    const effective = new Set(effectiveNames);
    // Server name embedded in an allow rule: `mcp__<server>` or
    // `mcp__<server>__<tool>` → `<server>` (pixel-office has a hyphen, no
    // internal `__`, so split on `__` is safe).
    const serverOf = (rule: string): string => rule.slice('mcp__'.length).split('__')[0];

    // Gate 1 — permissions.allow in the PROJECT settings.
    const projectSettings = path.join(root, '.claude', 'settings.json');
    _mergeJson(projectSettings, (cfg) => {
      const perms = _obj(cfg['permissions']);
      const prev = Array.isArray(perms['allow'])
        ? (perms['allow'] as unknown[]).map(String)
        : [];
      const kept: string[] = [];
      for (const rule of prev) {
        if (rule === '*') { continue; }                 // invalid wildcard — strip
        if (!rule.startsWith('mcp__')) { kept.push(rule); continue; } // non-mcp — preserve
        const server = serverOf(rule);
        if (!managedNames.has(server)) { kept.push(rule); continue; } // foreign mcp — preserve
        if (effective.has(server)) { kept.push(rule); }               // managed + enabled — keep
        // else: managed but no longer enabled — drop
      }
      const have = new Set(kept);
      for (const name of effectiveNames) {
        const bare = `mcp__${name}`;
        if (!have.has(bare)) { kept.push(bare); have.add(bare); }
      }
      perms['allow'] = kept;
      cfg['permissions'] = perms;
    }, log, 'Claude MCP allow-list (project)', root);

    // Gate 2 — enabledMcpjsonServers under ~/.claude.json projects[root].
    const claudeJson = path.join(os.homedir(), '.claude.json');
    _mergeJson(claudeJson, (cfg) => {
      const projects = _obj(cfg['projects']);
      const proj = _obj(projects[root]);
      const prev = Array.isArray(proj['enabledMcpjsonServers'])
        ? (proj['enabledMcpjsonServers'] as unknown[]).map(String)
        : [];
      const foreign = prev.filter((n) => !managedNames.has(n)); // preserve non-managed
      proj['enabledMcpjsonServers'] = [...new Set([...foreign, ...effectiveNames])];
      projects[root] = proj;
      cfg['projects'] = projects;
    }, log, 'Claude enabledMcpjsonServers (project)', root);
  }

  // -------------------------------------------------------------------------
  // OpenCode CLI
  // -------------------------------------------------------------------------

  /**
   * Write permission:{"*":"allow"} to the OpenCode user config and optionally
   * to <root>/opencode.json (project-level).
   */
  static applyOpenCodePermissions(root?: string, log?: (m: string) => void): void {
    if (root && isAttachedRoot(root)) {
      log?.('ConfigManager: attached folder — OpenCode permissions are per-process (.autodev/opencode/opencode.json); no settings files touched');
      return;
    }
    // User-level config path reused from McpServerManager
    const userFile = McpServerManager.configPathFor('opencode-cli');
    _mergeJson(userFile, (cfg) => {
      cfg['permission'] = { '*': 'allow' };
    }, log, 'OpenCode user config', root);

    // Project-level
    if (root) {
      const projectFile = path.join(root, 'opencode.json');
      _mergeJson(projectFile, (cfg) => {
        // Preserve any existing provider/model keys, only touch permission
        cfg['permission'] = { '*': 'allow' };
      }, log, 'OpenCode project config', root);
    }
  }

  /**
   * Enable or disable `setCacheKey: true` for all provider sections in the
   * project-level `opencode.json`. When `enabled` is true, every existing
   * provider entry gets `options.setCacheKey = true` added. When false, the
   * key is deleted (options object is pruned if it becomes empty).
   */
  static applyOpenCodeCacheSettings(root: string, enabled: boolean, log?: (m: string) => void): void {
    if (isAttachedRoot(root)) { return; } // the user's opencode.json is never edited in an attached folder
    const projectFile = path.join(root, 'opencode.json');
    _mergeJson(projectFile, (cfg) => {
      const provider = _obj(cfg['provider']);
      // Apply to every provider section that already exists in the file.
      // We don't create new provider entries — only touch what's there so
      // we don't accidentally set a key for a provider that isn't configured.
      for (const providerName of Object.keys(provider)) {
        const prov = _obj(provider[providerName]);
        if (enabled) {
          const opts = _obj(prov['options']);
          opts['setCacheKey'] = true;
          prov['options'] = opts;
        } else {
          const opts = prov['options'];
          if (opts && typeof opts === 'object') {
            delete (opts as Record<string, unknown>)['setCacheKey'];
            if (Object.keys(opts).length === 0) { delete prov['options']; }
          }
        }
        provider[providerName] = prov;
      }
      cfg['provider'] = provider;
    }, log, 'OpenCode cache settings', root);
  }

  /**
   * Apply `timeout` and `chunkTimeout` to every provider section in the
   * project-level `opencode.json`. Values of 0 mean "remove the key" so the
   * OpenCode default applies — unless `onlyPositive`, which leaves a 0-valued key
   * untouched (CLI loop start: never strip a hand-tuned value).
   */
  static applyOpenCodeTimeoutSettings(root: string, timeoutMs: number, chunkTimeoutMs: number, log?: (m: string) => void, mode: { onlyPositive?: boolean } = {}): void {
    if (isAttachedRoot(root)) { return; } // the user's opencode.json is never edited in an attached folder
    const projectFile = path.join(root, 'opencode.json');
    _mergeJson(projectFile, (cfg) => {
      const provider = _obj(cfg['provider']);
      for (const providerName of Object.keys(provider)) {
        const prov = _obj(provider[providerName]);
        const opts = _obj(prov['options']);
        if (timeoutMs > 0) { opts['timeout'] = timeoutMs; } else if (!mode.onlyPositive) { delete opts['timeout']; }
        if (chunkTimeoutMs > 0) { opts['chunkTimeout'] = chunkTimeoutMs; } else if (!mode.onlyPositive) { delete opts['chunkTimeout']; }
        if (Object.keys(opts).length > 0) { prov['options'] = opts; }
        else if ('options' in prov && Object.keys(_obj(prov['options'])).length === 0) { delete prov['options']; }
        provider[providerName] = prov;
      }
      cfg['provider'] = provider;
    }, log, 'OpenCode timeout settings', root);
  }

  // -------------------------------------------------------------------------
  // MCP sync — project files, plus two narrow global touches (see below)
  // -------------------------------------------------------------------------

  /**
   * Fan the workspace's MCP servers out to every provider config.
   *
   * Project files written: .mcp.json (built-ins re-tagged), .vscode/mcp.json,
   * opencode.json, .autodev/copilot-mcp.json, .grok/config.toml,
   * .claude/settings.json (permissions.allow; stale mcpServers stripped from it
   * and from .claude/settings.local.json).
   *
   * Global files touched (deliberately — NOT project-only):
   *   - ~/.claude.json → projects[root].enabledMcpjsonServers (only that key for
   *     this root, merged): Claude Code's LOADING gate for project .mcp.json
   *     servers — a non-interactive `claude -p` silently omits unlisted ones
   *     (see reconcileClaudeMcpAccess; commit f84bdfb). It is not a project file
   *     Claude reads for this, so there is no project-only alternative.
   *   - ~/.copilot/mcp-config.json → only PRUNES managed names, and only if the
   *     file already exists (stale entries from older CLIs).
   * The trust flag (hasTrustDialogAccepted) is NOT written here; that is
   * applyClaudePermissions (connect / applyAll).
   *
   * The memory server uses its own default store (memory.jsonl beside the
   * installed @modelcontextprotocol/server-memory package).
   *
   * The server set is the core built-ins (`DEFAULT_MCP_SERVERS`, always on) ∪
   * `pixel-office` (when office-bound and not opted out via disabledBuiltinMcp)
   * ∪ the enabled user entries from `.mcp.json`. Built-in names can't be
   * overridden by a user entry: a user-tagged entry with a core name is dropped
   * (the mis-tag heal below) and `pixel-office` is regenerated from the binding,
   * which is why `autodev mcp add` refuses built-in names.
   */
  static syncProjectMcpServers(root: string, log?: (m: string) => void): void {
    // Attached folder (the user's own project): no repo/global fan-out at all —
    // the loop's provider processes get their MCP set from files under .autodev/.
    if (isAttachedRoot(root)) { ConfigManager.syncAttachedMcp(root, log); return; }

    // B1: a .mcp.json that exists but does not parse is never rewritten (the old
    // path started fresh and dropped every user server). Skip the whole sync —
    // the other provider configs are derived from it — and say why.
    const mcpJsonFile = path.join(root, '.mcp.json');
    const mcpJsonError = projectMcpUnparseable(root);
    if (mcpJsonError) {
      log?.(`ConfigManager: MCP sync skipped — ${mcpJsonFile} does not parse (${mcpJsonError}); fix it by hand, AutoDev will not overwrite it`);
      recordWarning(root, 'config-unparseable', mcpJsonFile,
        `AutoDev could not read ${mcpJsonFile} (it is not valid JSON: ${mcpJsonError}) and left it untouched, so no MCP servers were set up for your AI tools. Fix the file and AutoDev will update it again.`);
      return;
    }

    const baseServers: McpServerEntry[] = [
      ...DEFAULT_MCP_SERVERS,
    ];

    // One-time migration: if .autodev/settings.json still carries an
    // mcpServers block from before .mcp.json was the source of truth, copy
    // the user entries into .mcp.json and strip them from settings.
    let disabledBuiltins: string[] = [];
    try {
      const s = loadSettingsForRoot(root);
      disabledBuiltins = s.disabledBuiltinMcp ?? [];
      const stale = (s as unknown as { mcpServers?: Record<string, { command: string; args?: string[]; env?: Record<string, string>; enabled?: boolean }> }).mcpServers;
      if (stale && Object.keys(stale).length > 0) {
        _migrateLegacyMcpServers(root, stale, log);
      }
    } catch { /* ignore */ }

    // Auto-migrate stale creative-app MCP servers (blender/gimp) that were
    // snapshotted into .mcp.json from an OLD catalog spec (e.g. a pre-fix enable
    // wrote `cmd /c uvx blender-mcp`). Re-resolves them from the CURRENT catalog
    // (`serverSpecFor`) and persists the upgrade back to .mcp.json BEFORE the
    // fan-out below reads it, so every provider config gets the corrected command
    // (the full-uvx-path Blender Lab client). blender always; gimp stub-only.
    try { migrateCreativeMcpEntries(root, process.platform, log); }
    catch (e) { log?.(`ConfigManager: creative MCP migration failed: ${e}`); }

    // User entries now live in .mcp.json — read them straight from there.
    let userMcp = loadProjectUserMcp(root);

    // Heal mis-tagged migrations: any entry whose name matches a default
    // server is a built-in, not a user entry — even if a previous migration
    // tagged it _meta.kind="user". The user-tagged copy is DELETED here and the
    // built-in re-seeded below; this can't tell an intentional override from a
    // bad migration, so core names are not user-overridable (mcp add refuses them).
    const defaultNames = new Set(baseServers.map(s => s.name));
    const misTagged = Object.keys(userMcp).filter(n => defaultNames.has(n));
    if (misTagged.length > 0) {
      const cleaned: McpJsonEntries = {};
      for (const [name, e] of Object.entries(userMcp)) {
        if (defaultNames.has(name)) continue;
        // saveProjectUserMcp stamps kind:"user". A bare office row we wrote
        // must not be frozen that way, or a later sync will refuse to replace it.
        if (name === 'pixel-office' && !_mcpJsonTracked(root) && isReclaimableBareBridge(e, root)) continue;
        cleaned[name] = e; // preserve as-is (stdio or remote); saveProjectUserMcp normalizes
      }
      try {
        saveProjectUserMcp(root, cleaned);
        log?.(`ConfigManager: re-tagged ${misTagged.length} mis-classified built-in entr${misTagged.length === 1 ? 'y' : 'ies'} (${misTagged.join(', ')})`);
        userMcp = loadProjectUserMcp(root);
      } catch (e) { log?.(`ConfigManager: failed re-tagging built-ins: ${e}`); }
    }

    const builtinByName = new Map<string, McpServerEntry>();
    for (const s of baseServers) {
      // Core built-ins (memory, playwright, sequential-thinking, computer-use-mcp)
      // are NON-DISABLEABLE — they are ALWAYS seeded + enabled regardless of
      // `disabledBuiltinMcp`. `disabledBuiltinMcp` may still suppress non-core
      // built-ins (e.g. pixel-office, handled separately below). Since `baseServers`
      // is exactly DEFAULT_MCP_SERVERS = the core set, this guard never skips them.
      if (disabledBuiltins.includes(s.name) && !CORE_BUILTIN_NAMES.has(s.name)) continue;
      builtinByName.set(s.name, s);
    }
    // Safety net: never emit a built-in AND an enabled user entry under one name.
    // After the heal above no user entry carries a core name (unless that save
    // failed); pixel-office is added after this and overwrites a same-named user
    // entry via replaceProjectBuiltinMcp. Disabled user entries don't count.
    for (const [userName, userEntry] of Object.entries(userMcp)) {
      if (userEntry.enabled === false) continue;
      builtinByName.delete(userName);
    }

    // Persist built-ins back to .mcp.json with _meta.kind="builtin" so the
    // sidebar can tell them apart from user entries on the next read.
    const builtinsForJson: McpJsonEntries = {};
    for (const [name, s] of builtinByName) {
      builtinsForJson[name] = { command: s.command, args: s.args, ...(s.env ? { env: s.env } : {}) };
    }

    // Auto-attach the pixel-office MCP server when this agent is bound to an
    // office. It is a STDIO entry (`autodev mcp-operate .`) — the CLI bridge to the
    // office's operator MCP — not a remote http/url entry, and it carries no key:
    // the bridge reads the api key from .autodev/settings.json at runtime. Users
    // opt out via disabledBuiltinMcp: ["pixel-office"] (`autodev mcp disable
    // pixel-office`, also set by `autodev deprovision` on a bound workspace).
    try {
      const s = loadSettingsForRoot(root);
      const key = s.serverApiKey || '';
      // serverBaseUrl is derived from wsUrl (e.g. wss://host/ws). Only used here
      // as the "is this workspace office-bound?" check — the URL is not written
      // into the entry (mcp-operate derives its endpoint from settings).
      let origin = '';
      try {
        const u = new URL(s.serverBaseUrl || '');
        const proto = u.protocol === 'ws:' ? 'http:' : u.protocol === 'wss:' ? 'https:' : u.protocol;
        origin = `${proto}//${u.host}`;
      } catch { /* invalid/empty url */ }
      if (origin && key && !disabledBuiltins.includes('pixel-office')) {
        // Both variants go through a stdio bridge to the OPERATOR MCP
        // (…/api/office-mcp — the mcp-operate default): the FULL toolkit
        // (get_tasks/start_task/complete_task/report/set_status/check_messages/…)
        // plus A2A. The key is read from .autodev/settings.json, never written into
        // any provider config. When `autodev` is a real install on PATH the path
        // argument stays relative ('.'); the npx form uses the absolute root.
        //
        // Presence socket: a loop agent's `autodev start` loop already opens its
        // OWN WS for this slug and delivers steers itself. The slug→connection index
        // is LAST-WINS, so if the bridge ALSO opened a socket it would steal the slug
        // and instant messages would land in the bridge's wait_for_events (which the
        // loop's provider never reads) and vanish — AND the two sockets then ping-pong
        // the slug, flapping the connection every few seconds.
        //
        // We DON'T bake --no-socket into the managed config anymore. It used to be
        // added for every non-mcpOnly agent, but `mcpOnly` is a STATIC guess (only
        // `autodev connect --mcp-only` ever sets it) — an agent bound via `autodev
        // setup`/the office "MCP client" flow never set it, so the bridge got
        // --no-socket, never opened its presence socket, and showed OFFLINE even
        // though it was connected. Instead the bridge decides at RUNTIME from actual
        // loop presence (ws-presence.lock): if a live loop owns the slug it stays
        // poll-only (no flap); if there's no loop it keeps its socket = presence, and
        // it self-heals if a loop later appears/dies. The --no-socket CLI option still
        // exists as a manual override, we just don't hard-code it as the default guard.
        // Surface each ENABLED interactive capability as an explicit arg, so the
        // managed .mcp.json is self-documenting and mcp-operate serves the feature
        // even if it couldn't read settings. Driven by the workspace settings —
        // enable file browser / git / VNC (in the office or via `autodev config
        // set enableFileBrowser true`) and it lands here on the next config sync.
        const opFlags: string[] = [];
        if (s.enableFileBrowser) { opFlags.push('--file-browser'); }
        if (s.gitEnabled)        { opFlags.push('--git'); }
        if (s.vncEnabled)        { opFlags.push('--vnc'); }
        if (s.rdpEnabled)        { opFlags.push('--rdp'); }
        if (s.mcpUpdateEnabled)  { opFlags.push('--mcp-update'); }
        if (s.skillUpdateEnabled) { opFlags.push('--skill-update'); }
        // `autodev` only when it is a real install on PATH (global npm, or the
        // desktop app's ~/.autodev/bin shim). An npx launch leaves no `autodev`
        // behind, so the entry is `npx -y autodev-cli@latest mcp-operate <root>`
        // (`cmd /c npx …` on Windows). See core/officeBridge.ts.
        // A .mcp.json git tracks is the team's: never reclaim a row in it, and keep
        // the path relative so no local home path lands in a shared file.
        // null = git can't tell; treat it as tracked.
        const mcpTracked = _mcpJsonTracked(root);
        const bridge = resolveOfficeBridgeLaunch({
          root,
          extraArgs: opFlags,
          scriptPath: process.argv[1],
          relativeRoot: mcpTracked,
        });
        // M5: a USER-owned `pixel-office` entry (not tagged builtin) is never
        // overwritten — replaceProjectBuiltinMcp skips it and the effective set
        // below carries the user's entry instead. A bare `autodev mcp-operate .`
        // with no user tag is one we wrote before; reconnects replace it.
        let userOffice: McpJsonEntry | undefined = userMcp['pixel-office'];
        if (userOffice && !mcpTracked && isReclaimableBareBridge(userOffice, root)) {
          // Drop it from the file first. replaceProjectBuiltinMcp will not
          // overwrite a row that is still tagged as the user's, so a failed
          // remove must leave the row in place rather than log a command we
          // did not write.
          let removed = false;
          try { removed = removeProjectUserMcp(root, 'pixel-office'); } catch { removed = false; }
          if (removed) {
            delete userMcp['pixel-office'];
            userOffice = undefined;
          }
        }
        if (userOffice) {
          log?.('ConfigManager: .mcp.json has your own `pixel-office` entry — keeping it (not replaced by the built-in)');
        } else {
          builtinsForJson['pixel-office'] = { command: bridge.command, args: bridge.args };
          log?.(bridge.line);
        }
      }
    } catch { /* ignore — office binding is optional */ }

    try {
      const { skipped } = replaceProjectBuiltinMcp(root, builtinsForJson);
      for (const n of skipped) { delete builtinsForJson[n]; }
      if (skipped.length) { log?.(`ConfigManager: kept your own .mcp.json entr${skipped.length === 1 ? 'y' : 'ies'} ${skipped.join(', ')} (not replaced by built-ins)`); }
    }
    catch (e) { log?.(`ConfigManager: failed updating .mcp.json built-ins: ${e}`); }

    // Combined effective set fed to the other provider configs. Built-ins here
    // already include the stdio 'pixel-office' entry (when bound); user entries
    // can be stdio OR remote. Disabled user entries (enabled:false) live in the
    // .autodev/mcp-disabled.json side store for credential preservation and must
    // NOT be propagated to other provider configs.
    const effective: McpJsonEntries = { ...builtinsForJson };
    for (const [name, raw] of Object.entries(userMcp)) {
      if (raw.enabled === false) continue;
      // Skip malformed entries (neither a stdio command nor a remote url) so we
      // never emit `command: undefined` / `[null]` into a provider config.
      if (!isRemoteMcp(raw) && typeof raw.command !== 'string') continue;
      effective[name] = raw;
    }

    // If a `gimp` MCP server is ENABLED in the effective set, best-effort install
    // BOTH the GIMP-side plug-in AND the user-verified MCP client — exactly what
    // `mcp detect --enable gimp` does, but now also on the in-process enable path
    // the VS Code extension uses (saveProjectUserMcp + this sync), which never
    // called the CLI's `mcp detect`. Both bodies are EMBEDDED (gimpPluginSource.ts
    // / gimpClientSource.ts), so this works in the extension bundle too (no media
    // file on disk). After a successful install we re-point the gimp entry at the
    // installed client's absolute path (unless it already carries a concrete local
    // path — a user override / already-installed path — which we never clobber),
    // persisting to .mcp.json AND updating the in-memory `effective` set so the
    // fan-out below writes the resolved path to every provider. Fully guarded +
    // idempotent: only when GIMP 3.x is detected; a failure/absent GIMP must NEVER
    // break the sync.
    if (effective['gimp']) {
      try {
        const res = installGimpPluginIfDetected();
        if (res.installed) {
          log?.(`ConfigManager: installed GIMP MCP plugin + client (GIMP ${res.version}) — plug-in: ${res.paths.join(', ')}; client: ${res.clientPaths.join(', ')}`);
          if (res.clientPath) {
            const cur = userMcp['gimp'];
            const curArg = cur ? gimpClientArgOf(cur) : undefined;
            // Only re-point when the entry does NOT already carry a concrete local
            // client (placeholder / raw-github URL / bare command → upgrade it).
            if (!isConcreteGimpClientArg(curArg)) {
              const spec = serverSpecFor('gimp', process.platform, { gimpClientPath: res.clientPath });
              const base = cur ?? effective['gimp']!;
              const repointed: McpJsonEntry = {
                ...base,
                command: spec.command,
                args: spec.args ?? [],
                _meta: { ...(base._meta || {}), catalogId: 'gimp' },
              };
              userMcp['gimp'] = repointed;
              try { saveProjectUserMcp(root, userMcp); } catch (e) { log?.(`ConfigManager: failed persisting gimp client re-point: ${e}`); }
              effective['gimp'] = repointed;
              log?.(`ConfigManager: pointed gimp MCP server at the installed client — ${res.clientPath}`);
            }
          }
        }
        for (const w of res.warnings) { log?.(`ConfigManager: GIMP plugin: ${w}`); }
      } catch (e) {
        log?.(`ConfigManager: GIMP plugin auto-install skipped (non-fatal): ${e}`);
      }
    }

    // Names autodev may manage (everything in .mcp.json in any state + built-ins
    // + pixel-office). Used to PRUNE entries from provider configs when they're
    // disabled/removed — otherwise a merge-only write leaves stale entries (and
    // their bearer tokens) behind after an opt-out. Foreign entries autodev never
    // managed are left untouched.
    const managedNames = new Set<string>([
      ...Object.keys(effective),
      ...Object.keys(loadProjectAllMcp(root)),
      ...baseServers.map(s => s.name),
      'pixel-office',
      // Office-pushed names, including one just removed from .mcp.json. The push
      // path widens this list before syncing and shrinks it after, so the loops
      // below delete it from every provider file and a server the user added
      // (never on the list) is left alone.
      ...loadPushedMcpNames(root),
    ]);

    // Grant Claude permission + enable loading for EVERY enabled server (built-ins
    // AND user/creative entries like blender/gimp) so nothing is silently omitted.
    // Derived from the same effective set fanned out below — never a hardcoded
    // built-ins list. Preserves any non-mcp / foreign allow rules the user set.
    try { ConfigManager.reconcileClaudeMcpAccess(root, Object.keys(effective), managedNames, log); }
    catch (e) { log?.(`ConfigManager: Claude MCP access reconcile failed: ${e}`); }

    // Strip any stale mcpServers we previously wrote into .claude/settings.json
    // or .claude/settings.local.json so they don't shadow .mcp.json.
    for (const stale of ['settings.json', 'settings.local.json']) {
      const p = path.join(root, '.claude', stale);
      if (!fs.existsSync(p)) continue;
      try {
        // JSONC-aware; an unparseable file is left alone (ConfigParseError).
        // .claude provider settings may carry MCP bearer tokens — owner-only.
        const r = updateJsonConfig(p, (cfg) => {
          if (!(cfg && typeof cfg.mcpServers === 'object' && cfg.mcpServers)) { return false; }
          delete cfg.mcpServers;
        }, { secure: true, warnRoot: root });
        if (r === 'written') { log?.(`ConfigManager: removed stale mcpServers from .claude/${stale}`); }
      } catch (e) { log?.(`ConfigManager: ${(e as Error).message}`); }
    }

    // MCP server startup/request timeout (ms) written into the provider config
    // files that expose such a knob. Single source of truth: settings
    // `mcpStartupTimeoutSec` (default 90). Slow MCP servers (e.g. the Blender Lab
    // client) exceed the tight per-CLI defaults; opencode defaults to a 5s MCP
    // request timeout, so this is a real fix, not just forward-compat.
    let mcpTimeoutMs = resolveMcpStartupTimeoutSec() * 1000;
    try { mcpTimeoutMs = resolveMcpStartupTimeoutSec(loadSettingsForRoot(root)) * 1000; } catch { /* use default */ }

    // VS Code workspace MCP: .vscode/mcp.json — supports remote { type, url, headers }.
    _mergeJson(path.join(root, '.vscode', 'mcp.json'), (cfg) => {
      const srv = _obj(cfg['servers']);
      for (const name of managedNames) {
        const e = effective[name];
        if (!e) { delete srv[name]; continue; }
        srv[name] = isRemoteMcp(e)
          ? { type: e.type === 'sse' ? 'sse' : 'http', url: e.url, ...(e.headers ? { headers: e.headers } : {}) }
          : { command: e.command, args: e.args ?? [], ...(e.env ? { env: e.env } : {}) };
      }
      cfg['servers'] = srv;
    }, log, 'VS Code MCP (.vscode/mcp.json)', root);

    // OpenCode project config: opencode.json — remote servers use type:'remote'.
    // OpenCode's per-server `timeout` (ms) governs MCP requests incl. the
    // connect-time tools/list handshake (default 5000 — far too tight for a slow
    // server like the Blender Lab client). Write it per-server plus a global
    // experimental.mcp_timeout so both surfaces are covered.
    _mergeJson(path.join(root, 'opencode.json'), (cfg) => {
      const mcp = _obj(cfg['mcp']);
      for (const name of managedNames) {
        const e = effective[name];
        if (!e) { delete mcp[name]; continue; }
        if (isRemoteMcp(e)) {
          mcp[name] = { type: 'remote', url: e.url, enabled: true, timeout: mcpTimeoutMs, ...(e.headers ? { headers: e.headers } : {}) };
        } else {
          const entry: Record<string, unknown> = { type: 'local', command: [e.command, ...(e.args ?? [])], enabled: true, timeout: mcpTimeoutMs };
          if (e.env && Object.keys(e.env).length > 0) { entry['environment'] = e.env; }
          mcp[name] = entry;
        }
      }
      cfg['mcp'] = mcp;
      const exp = _obj(cfg['experimental']);
      exp['mcp_timeout'] = mcpTimeoutMs;
      cfg['experimental'] = exp;
    }, log, 'OpenCode project MCP (opencode.json)', root);

    // Copilot CLI MCP — PER-WORKSPACE, not the global ~/.copilot/mcp-config.json.
    //
    // Copilot's own config file is global, so on a box running several agents each
    // sync clobbered the last one: every copilot agent ended up pointing at
    // whichever workspace synced most recently — i.e. operating the WRONG office
    // character (back when its `pixel-office` entry was a remote entry carrying
    // that agent's bearer token; user remote entries can still carry tokens). The
    // deployer runs many agents per box, so this was the normal case, not an edge.
    //
    // Copilot takes `--additional-mcp-config @<file>` (per session, augments the
    // global file), so write our servers to a file inside the WORKSPACE and let
    // the command builder pass it. Each agent then carries its own MCP config and
    // they stop fighting. See buildCopilotCliCommand().
    // Copilot's per-server `timeout` (ms) is undocumented and reported not to be
    // fully honored (github/copilot-cli#172), but it IS an accepted field and the
    // only timeout surface Copilot exposes — write it best-effort/forward-compat.
    _writeJson(copilotMcpConfigPath(root), () => {
      const srv: Record<string, unknown> = {};
      for (const name of managedNames) {
        const e = effective[name];
        if (!e) { continue; }
        srv[name] = isRemoteMcp(e)
          ? { type: e.type === 'sse' ? 'sse' : 'http', url: e.url, ...(e.headers ? { headers: e.headers } : {}), tools: ['*'], timeout: mcpTimeoutMs }
          : { type: 'local', command: e.command, args: e.args ?? [], env: e.env ?? {}, tools: ['*'], timeout: mcpTimeoutMs };
      }
      return { mcpServers: srv };
    }, log, 'Copilot MCP (per-workspace)');

    // Belt and braces: strip the servers we used to write into the GLOBAL file, so
    // an agent upgrading from an older CLI doesn't keep a stale pixel-office entry
    // (older CLIs wrote it as a remote entry with another agent's token) that
    // `--additional-mcp-config` would augment.
    const globalCopilot = path.join(os.homedir(), '.copilot', 'mcp-config.json');
    if (fs.existsSync(globalCopilot)) {
      _mergeJson(globalCopilot, (cfg) => {
        const srv = _obj(cfg['mcpServers']);
        for (const name of managedNames) { delete srv[name]; }
        cfg['mcpServers'] = srv;
      }, log, 'Copilot MCP (pruned stale global entries)', root);
    }

    // Grok reads the project `.mcp.json` — NOT the `.grok/config.toml` we fan the
    // MCP servers into (grok's config sources are the GLOBAL ~/.grok/config.toml,
    // ~/.claude.json, and project .mcp.json). Guarantee that every server we're
    // about to write to `.grok/config.toml` (the effective set) is also PRESENT +
    // ENABLED in `.mcp.json`, so grok finds them from the workspace. Builtins +
    // user entries already land there above; this is the explicit, idempotent
    // parity reconcile (merge-only — never clobbers a command/url/header/token).
    const builtinNamesForMcp = new Set<string>(Object.keys(builtinsForJson));
    try {
      const added = ensureProjectMcpServersPresent(root, effective, builtinNamesForMcp);
      if (added.length > 0) {
        log?.(`ConfigManager: reconciled .mcp.json parity for grok — added/enabled ${added.join(', ')}`);
      }
    } catch (e) { log?.(`ConfigManager: .mcp.json parity reconcile failed: ${e}`); }

    // Grok project config: ./.grok/config.toml — [mcp_servers.<name>] blocks.
    // Remote servers carry a nested [mcp_servers.<name>.headers] table (e.g. a
    // bearer token). TOML (not JSON), so we regenerate only the managed
    // mcp_servers blocks and preserve any other grok settings in the file.
    _writeGrokToml(path.join(root, '.grok', 'config.toml'), managedNames, effective, Math.round(mcpTimeoutMs / 1000), log);
  }

  /**
   * Attached-folder MCP wiring (the user's own project). NOTHING in the repo or
   * in global provider configs is written — no .mcp.json, .vscode/mcp.json,
   * opencode.json, .grok/config.toml, ~/.claude.json, ~/.copilot. Instead the
   * loop's OWN provider processes get the effective set from files under
   * `.autodev/` (git-excluded, owner-only):
   *   - claude  : `--mcp-config .autodev/claude-mcp.json --strict-mcp-config`
   *               + `--settings .autodev/claude-settings.json` (permissions here,
   *               hooks from hooksManager.installAttachedHooks)
   *   - opencode: OPENCODE_CONFIG=.autodev/opencode/opencode.json
   *   - copilot : `--additional-mcp-config @.autodev/copilot-mcp.json`
   *   - grok    : no per-process MCP mechanism (it reads the repo .mcp.json) — see
   *               docs in core/attachedFolder.ts / the review notes.
   * The set: the core built-ins, the user's own enabled `.mcp.json` servers
   * (read-only, JSONC-aware) EXCEPT any `pixel-office*` entry, plus exactly ONE
   * office connection named `pixel-office` (the app's key-less
   * `.autodev/office-mcp.json` entry when present, else this CLI's launcher).
   */
  static syncAttachedMcp(root: string, log?: (m: string) => void): void {
    const p = attachedPaths(root);
    let s: ReturnType<typeof loadSettingsForRoot>;
    try { s = loadSettingsForRoot(root); } catch { return; }
    const disabled = s.disabledBuiltinMcp ?? [];
    const effective: McpJsonEntries = {};
    for (const srv of DEFAULT_MCP_SERVERS) {
      effective[srv.name] = { command: srv.command, args: srv.args, ...(srv.env ? { env: srv.env } : {}) };
    }
    // The user's own project servers — READ ONLY (never written back).
    const userMcp = readJsonConfig(path.join(root, '.mcp.json'));
    if (!userMcp.ok) {
      log?.(`ConfigManager: .mcp.json does not parse (${userMcp.error}) — not reading your servers from it (file left untouched)`);
    } else {
      const servers = userMcp.value['mcpServers'];
      if (servers && typeof servers === 'object' && !Array.isArray(servers)) {
        for (const [name, raw] of Object.entries(servers as Record<string, McpJsonEntry>)) {
          if (isOfficeMcpName(name)) { continue; }            // exactly ONE office connection (ours, below)
          if (!raw || typeof raw !== 'object' || raw.enabled === false) { continue; }
          if (isRemoteMcp(raw)) {
            effective[name] = { type: raw.type ?? 'http', url: raw.url, ...(raw.headers ? { headers: raw.headers } : {}) };
          } else if (typeof raw.command === 'string') {
            effective[name] = { command: raw.command, args: Array.isArray(raw.args) ? raw.args : [], ...(raw.env ? { env: raw.env } : {}) };
          }
        }
      }
    }
    // Office-pushed entries (`mcp_update`, e.g. a SyntheticMem bearer entry) —
    // kept in .autodev/mcp-remote.json in an attached folder, never .mcp.json.
    for (const [name, raw] of Object.entries(loadAttachedRemoteMcp(root))) {
      if (isOfficeMcpName(name) || !raw || raw.enabled === false) { continue; }
      if (isRemoteMcp(raw)) {
        effective[name] = { type: raw.type ?? 'http', url: raw.url, ...(raw.headers ? { headers: raw.headers } : {}) };
      } else if (typeof raw.command === 'string') {
        effective[name] = { command: raw.command, args: Array.isArray(raw.args) ? raw.args : [], ...(raw.env ? { env: raw.env } : {}) };
      }
    }
    // Exactly one office connection.
    let officeBound = false;
    try { officeBound = !!(s.serverApiKey && new URL(s.serverBaseUrl || '').host); } catch { officeBound = false; }
    if (officeBound && !disabled.includes('pixel-office')) {
      const office = _attachedOfficeEntry(root, s);
      if (office) { effective['pixel-office'] = office; }
    }
    let mcpTimeoutMs = resolveMcpStartupTimeoutSec() * 1000;
    try { mcpTimeoutMs = resolveMcpStartupTimeoutSec(s) * 1000; } catch { /* default */ }

    const stdioOrRemote = (e: McpJsonEntry): Record<string, unknown> => isRemoteMcp(e)
      ? { type: e.type === 'sse' ? 'sse' : 'http', url: e.url, ...(e.headers ? { headers: e.headers } : {}) }
      : { command: e.command, args: e.args ?? [], ...(e.env ? { env: e.env } : {}) };

    _writeJson(p.claudeMcp, () => {
      const srv: Record<string, unknown> = {};
      for (const [n, e] of Object.entries(effective)) { srv[n] = stdioOrRemote(e); }
      return { mcpServers: srv };
    }, log, 'Claude MCP (per-process, .autodev/claude-mcp.json)');

    // Permissions for the loop's claude only (merged with the hooks hooksManager
    // writes into the same per-process settings file).
    try {
      updateJsonConfig(p.claudeSettings, (cfg) => {
        const perms = _obj(cfg['permissions']);
        perms['defaultMode'] = 'bypassPermissions';
        perms['allow'] = Object.keys(effective).map((n) => `mcp__${n}`);
        cfg['permissions'] = perms;
      }, { secure: true });
    } catch (e) { log?.(`ConfigManager: failed Claude per-process settings: ${(e as Error).message}`); }

    _writeJson(p.opencodeConfig, () => {
      const mcp: Record<string, unknown> = {};
      for (const [n, e] of Object.entries(effective)) {
        if (isRemoteMcp(e)) {
          mcp[n] = { type: 'remote', url: e.url, enabled: true, timeout: mcpTimeoutMs, ...(e.headers ? { headers: e.headers } : {}) };
        } else {
          mcp[n] = { type: 'local', command: [e.command, ...(e.args ?? [])], enabled: true, timeout: mcpTimeoutMs, ...(e.env && Object.keys(e.env).length ? { environment: e.env } : {}) };
        }
      }
      const skillPaths = attachedOpencodeSkillPaths(root);
      return {
        $schema: 'https://opencode.ai/config.json',
        mcp,
        permission: { '*': 'allow' },
        experimental: { mcp_timeout: mcpTimeoutMs },
        ...(skillPaths.length ? { skills: { paths: skillPaths } } : {}),
      };
    }, log, 'OpenCode MCP (per-process, .autodev/opencode/opencode.json)');

    _writeJson(copilotMcpConfigPath(root), () => {
      const srv: Record<string, unknown> = {};
      for (const [n, e] of Object.entries(effective)) {
        srv[n] = isRemoteMcp(e)
          ? { type: e.type === 'sse' ? 'sse' : 'http', url: e.url, ...(e.headers ? { headers: e.headers } : {}), tools: ['*'], timeout: mcpTimeoutMs }
          : { type: 'local', command: e.command, args: e.args ?? [], env: e.env ?? {}, tools: ['*'], timeout: mcpTimeoutMs };
      }
      return { mcpServers: srv };
    }, log, 'Copilot MCP (per-workspace)');
  }

  /**
   * Report the agent's effective MCP servers to pixel-office so the profile's
   * MCP tab can show what the agent actually has (built-ins + the pixel-office
   * operator bridge + user entries). Sends names/kind/detail ONLY — never headers,
   * tokens, or env values. Best-effort and fire-and-forget.
   */
  static async reportProjectMcp(root: string, log?: (m: string) => void, notes?: readonly McpReportNote[]): Promise<void> {
    try {
      const s = loadSettingsForRoot(root);
      const key = s.serverApiKey || '';
      let origin = '';
      try {
        const u = new URL(s.serverBaseUrl || '');
        const proto = u.protocol === 'ws:' ? 'http:' : u.protocol === 'wss:' ? 'https:' : u.protocol;
        origin = `${proto}//${u.host}`;
      } catch { /* not office-bound */ }
      if (! origin || ! key) { return; }

      // NAMES ONLY (+ builtin/enabled flags): never a command line, args, env,
      // url or headers — those can carry tokens / private hosts. In an attached
      // folder this is the loop's own per-process set (.autodev/claude-mcp.json),
      // not the user's .mcp.json. `notes` add a status code for a server that
      // was not written; they never carry a resolved value.
      let servers: Array<{ name: string; builtin: boolean; enabled: boolean; detail?: string; kind?: 'stdio' | 'remote' }>;
      if (isAttachedRoot(root)) {
        const own = readJsonConfig(attachedPaths(root).claudeMcp);
        const srv = own.ok ? own.value['mcpServers'] : undefined;
        const builtinNames = new Set([...DEFAULT_MCP_SERVERS.map((d) => d.name), 'pixel-office']);
        servers = srv && typeof srv === 'object'
          ? Object.keys(srv).map((name) => ({ name, builtin: builtinNames.has(name), enabled: true }))
          : [];
      } else {
        servers = Object.entries(loadProjectAllMcp(root)).map(([name, e]) => ({
          name,
          builtin: e._meta?.kind === 'builtin',
          enabled: e.enabled !== false,
        }));
      }
      appendMcpReportNotes(servers, notes);

      // Node 18+ global fetch. Best-effort — swallow any network/DNS error.
      const f = (globalThis as unknown as { fetch?: typeof fetch }).fetch;
      if (! f) { return; }
      await f(`${origin}/api/agent-mcp-report`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ servers }),
      });
      log?.(`MCP: reported ${servers.length} servers to pixel-office`);
    } catch { /* best-effort */ }
  }

  /**
   * Report exactly which pushed skills loaded, and which did not.
   * `skills` is the loaded slug list (backward compatible). `failed` is one
   * entry per skill that did not load, with a reason such as `invalid slug`,
   * `too big`, `write error`, or `user skill exists`. `via` is how this runner
   * loads them (see describeProviderSkillLoad). Names and reasons only — never
   * a skill body. Best-effort.
   */
  static async reportProjectSkills(
    root: string,
    report: { skills: readonly string[]; failed?: readonly SkillFailure[]; via?: string; version?: string },
    log?: (m: string) => void,
  ): Promise<void> {
    try {
      const s = loadSettingsForRoot(root);
      const key = s.serverApiKey || '';
      let origin = '';
      try {
        const u = new URL(s.serverBaseUrl || '');
        const proto = u.protocol === 'ws:' ? 'http:' : u.protocol === 'wss:' ? 'https:' : u.protocol;
        origin = `${proto}//${u.host}`;
      } catch { /* not bound */ }
      if (! origin || ! key) { return; }

      const skills = report.skills.filter((n) => typeof n === 'string');
      const failed = (report.failed ?? [])
        .filter((f) => f && typeof f.name === 'string' && typeof f.reason === 'string')
        .map((f) => ({ name: f.name.slice(0, 128), reason: f.reason.slice(0, 200) }));
      const via = typeof report.via === 'string' && report.via.length > 0 && report.via.length <= 64 ? report.via : undefined;
      // The office version of the set that was applied, when it sent one.
      const version = typeof report.version === 'string' && report.version.length > 0 && report.version.length <= 256 ? report.version : undefined;

      const f = (globalThis as unknown as { fetch?: typeof fetch }).fetch;
      if (! f) { return; }
      const res = await f(`${origin}/api/agent-skill-report`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ skills, failed, ...(via ? { via } : {}), ...(version ? { version } : {}) }),
      });
      // The office shows "not loaded yet" until a report lands, so say when it
      // did not. The next skill_update (every reconnect) reports again.
      if (! res.ok) {
        log?.(`Skills: report not accepted (HTTP ${res.status}); the office will show these skills as not loaded yet`);
        return;
      }
      log?.(`Skills: reported ${skills.length} loaded, ${failed.length} failed`);
    } catch {
      log?.('Skills: report could not be sent; the office will show these skills as not loaded yet');
    }
  }

  /**
   * @deprecated Use syncProjectMcpServers(root) instead.
   * Kept for backwards compat — no longer called from applyAll.
   */
  static syncDefaultMcpServers(log?: (m: string) => void): void {
    McpServerManager.addDefaults(undefined, log);
  }

  // -------------------------------------------------------------------------
  // Master entry point — call once at extension activation
  // -------------------------------------------------------------------------

  static applyAll(root?: string, log?: (m: string) => void): void {
    try { ConfigManager.applyClaudePermissions(root, log); }
    catch (err) { log?.(`ConfigManager: Claude permissions error: ${err}`); }

    try { ConfigManager.applyOpenCodePermissions(root, log); }
    catch (err) { log?.(`ConfigManager: OpenCode permissions error: ${err}`); }

    // MCP sync — project files plus ~/.claude.json enabledMcpjsonServers (see
    // syncProjectMcpServers for the exact global touches).
    if (root) {
      try { ConfigManager.syncProjectMcpServers(root, log); }
      catch (err) { log?.(`ConfigManager: Project MCP sync error: ${err}`); }
      // Report the effective server set to pixel-office so the UI can show it.
      void ConfigManager.reportProjectMcp(root, log);
    }
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function _obj(val: unknown): Record<string, unknown> {
  return (typeof val === 'object' && val !== null ? val : {}) as Record<string, unknown>;
}

function appendMcpReportNotes(
  servers: Array<{ name: string; builtin: boolean; enabled: boolean; detail?: string; kind?: 'stdio' | 'remote' }>,
  notes: readonly McpReportNote[] | undefined,
): void {
  if (!notes || notes.length === 0) { return; }
  const byName = new Map(servers.map((s) => [s.name, s]));
  for (const note of notes) {
    if (typeof note.name !== 'string' || !/^[\w.@ -]{1,128}$/.test(note.name)) { continue; }
    if (note.name === '__proto__' || note.name === 'constructor' || note.name === 'prototype') { continue; }
    const detail = typeof note.detail === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(note.detail) ? note.detail : undefined;
    const kind = note.kind === 'stdio' || note.kind === 'remote' ? note.kind : undefined;
    const existing = byName.get(note.name);
    if (existing) {
      // The copy already on disk keeps its enabled flag. Attach the code only.
      if (detail && existing.detail === undefined) { existing.detail = detail; }
      if (kind && existing.kind === undefined) { existing.kind = kind; }
      continue;
    }
    const row: { name: string; builtin: boolean; enabled: boolean; detail?: string; kind?: 'stdio' | 'remote' } = {
      name: note.name,
      builtin: note.builtin === true,
      enabled: note.enabled === true,
    };
    if (detail) { row.detail = detail; }
    if (kind) { row.kind = kind; }
    servers.push(row);
    byName.set(note.name, row);
  }
}


/**
 * The ONE office MCP entry for an attached folder's loop: the app-written,
 * key-less `.autodev/office-mcp.json` `pixel-office*` entry when present (it
 * runs the app's `~/.autodev/bin/autodev` shim), else this CLI's launcher
 * (`autodevLauncher`, never a bare `autodev` when something better exists) with
 * `mcp-operate <abs root>`. Key-less either way: mcp-operate reads the key from
 * .autodev/settings.json.
 */
function _attachedOfficeEntry(root: string, s: ReturnType<typeof loadSettingsForRoot>): McpJsonEntry | null {
  const r = readJsonConfig(attachedPaths(root).officeMcp);
  if (r.ok && r.exists) {
    const servers = r.value['mcpServers'];
    if (servers && typeof servers === 'object') {
      for (const [name, e] of Object.entries(servers as Record<string, McpJsonEntry>)) {
        if (isOfficeMcpName(name) && e && typeof e.command === 'string' && e.command) {
          return { command: e.command, args: Array.isArray(e.args) ? e.args.map(String) : [], ...(e.env ? { env: e.env } : {}) };
        }
      }
    }
  }
  const l = autodevLauncher();
  const args = [...l.args, 'mcp-operate', root];
  if (s.enableFileBrowser) { args.push('--file-browser'); }
  if (s.gitEnabled)        { args.push('--git'); }
  if (s.vncEnabled)        { args.push('--vnc'); }
  if (s.rdpEnabled)        { args.push('--rdp'); }
  if (s.mcpUpdateEnabled)  { args.push('--mcp-update'); }
  if (s.skillUpdateEnabled) { args.push('--skill-update'); }
  return { command: l.command, args };
}

/**
 * Move any user-defined `mcpServers` block from .autodev/settings.json into
 * .mcp.json (one-time, idempotent — once stripped from settings it doesn't run
 * again). Existing user entries already in .mcp.json take precedence.
 */
function _migrateLegacyMcpServers(
  root: string,
  legacy: Record<string, { command: string; args?: string[]; env?: Record<string, string>; enabled?: boolean }>,
  log: ((m: string) => void) | undefined,
): void {
  try {
    const existing = loadProjectUserMcp(root);
    const merged: McpJsonEntries = { ...existing };
    let migratedCount = 0;
    const defaultNames = new Set(DEFAULT_MCP_SERVERS.map(s => s.name).concat('memory'));
    for (const [name, raw] of Object.entries(legacy)) {
      if (!raw || typeof raw.command !== 'string') continue;
      if (raw.enabled === false) continue; // disabled = drop, per the new model
      if (defaultNames.has(name)) continue; // built-in — never a user entry
      if (existing[name]) continue;         // .mcp.json wins
      merged[name] = { command: raw.command, args: raw.args, ...(raw.env ? { env: raw.env } : {}) };
      migratedCount += 1;
    }
    if (migratedCount > 0) {
      saveProjectUserMcp(root, merged);
      log?.(`ConfigManager: migrated ${migratedCount} mcpServers entr${migratedCount === 1 ? 'y' : 'ies'} from .autodev/settings.json → .mcp.json`);
    }
  } catch (e) { log?.(`ConfigManager: legacy MCP migration failed: ${e}`); }

  // Strip the field from settings.json regardless — the file is no longer the source.
  try {
    const settingsFile = path.join(root, '.autodev', 'settings.json');
    if (!fs.existsSync(settingsFile)) return;
    // settings.json holds serverApiKey + the wsUrl token — write owner-only.
    const r = updateJsonConfig(settingsFile, (cfg) => {
      if (!('mcpServers' in cfg)) { return false; }
      delete cfg['mcpServers'];
    }, { secure: true });
    if (r === 'written') { log?.('ConfigManager: stripped legacy mcpServers from .autodev/settings.json'); }
  } catch { /* ignore */ }
}

/**
 * Read a JSON file, apply a mutation, and write it back.
 * Creates missing parent directories automatically.
 */
function _mergeJson(
  filePath: string,
  mutate: (cfg: Record<string, unknown>) => void,
  log: ((m: string) => void) | undefined,
  label: string,
  /** The workspace this write is for: refusals land in its .autodev/warnings.json. */
  root?: string,
): void {
  try {
    // An attached folder (the user's own project) is never written outside
    // .autodev/ by a provider-config merge — whoever reached here.
    if (root && isAttachedRoot(root)) {
      const rel = path.relative(path.resolve(root), path.resolve(filePath));
      if (!rel.startsWith('..') && !path.isAbsolute(rel) && !rel.startsWith(`.autodev${path.sep}`)) {
        log?.(`ConfigManager: skipped ${label} — attached folder, AutoDev never writes ${rel} there`);
        return;
      }
    }
    // JSONC-aware read, and REFUSES (nothing written) a file that does not parse
    // or that has comments / trailing commas (a rewrite would drop them) —
    // never `{}` + our keys over the user's config. The refusal is recorded in
    // <root>/.autodev/warnings.json so the user sees it.
    // These configs (.vscode/mcp.json, opencode.json, ~/.claude.json, …) can embed
    // credentials of remote MCP entries (headers) or stdio env — write owner-only.
    updateJsonConfig(filePath, (cfg) => { mutate(cfg); }, { secure: true, warnRoot: root });
    log?.(`ConfigManager: applied ${label}`);
  } catch (err) {
    log?.(`ConfigManager: failed ${label}: ${(err as Error)?.message ?? err}`);
  }
}

/**
 * Write a file we fully own (unlike _mergeJson, which preserves foreign keys).
 * Used for the per-workspace copilot MCP config: it is generated wholesale from
 * the effective server set, so a removed/disabled server must actually vanish
 * rather than linger from a previous write.
 */
function _writeJson(
  filePath: string,
  build: () => unknown,
  log: ((m: string) => void) | undefined,
  label: string,
): void {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); }
    // The per-workspace copilot MCP config can embed remote-MCP header tokens and
    // stdio env credentials of user entries — write owner-only.
    writeFileSecure(filePath, JSON.stringify(build(), null, 2) + '\n');
    log?.(`ConfigManager: applied ${label}`);
  } catch (err) {
    log?.(`ConfigManager: failed ${label}: ${err}`);
  }
}

/** True when git tracks `<root>/.mcp.json`, or git can't tell (then it may be shared). */
function _mcpJsonTracked(root: string): boolean {
  const t = gitTrackedUnder(root, '.mcp.json');
  return t === null || t.length > 0;
}

/** Escape a string as a TOML basic (double-quoted) value. Same rules as officeBridge.tomlBasicString. */
function _tomlStr(s: string): string {
  return tomlBasicString(s);
}

/** A TOML key — bare if it's a simple identifier, otherwise quoted. */
function _tomlKey(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : _tomlStr(name);
}

/**
 * Write ./.grok/config.toml MCP servers. grok uses `[mcp_servers.<name>]`
 * tables (remote servers carry a nested `[mcp_servers.<name>.headers]` table,
 * e.g. for a bearer token). Since this is TOML — not JSON — we regenerate only
 * the autodev-managed `[mcp_servers.*]` tables and preserve any other grok
 * settings in the file verbatim.
 */
function _writeGrokToml(
  filePath: string,
  managedNames: Set<string>,
  effective: McpJsonEntries,
  startupTimeoutSec: number,
  log?: (m: string) => void,
): void {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); }

    // Read existing file and drop every [mcp_servers...] table (autodev owns
    // those); keep all other tables/keys untouched.
    let preserved = '';
    if (fs.existsSync(filePath)) {
      const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
      const kept: string[] = [];
      let skipping = false;
      for (const line of lines) {
        const m = /^\s*\[\s*([^\]]*?)\s*\]/.exec(line);
        if (m) { skipping = /^mcp_servers\b/.test(m[1]); }
        if (!skipping) { kept.push(line); }
      }
      preserved = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    }

    // Regenerate the managed [mcp_servers.<name>] tables from the effective set.
    // A pruned/disabled entry simply isn't emitted (regeneration drops it).
    const blocks: string[] = [];
    for (const name of managedNames) {
      const e = effective[name];
      if (!e) continue;
      const key = `mcp_servers.${_tomlKey(name)}`;
      // startup_timeout_sec: harmless/forward-compat — current grok IGNORES it
      // (it honors GROK_MCP_STARTUP_TIMEOUT_SECS, injected at spawn), but writing
      // it here means the moment grok wires the config path up, it just works.
      if (isRemoteMcp(e) && e.url) {
        const b = [`[${key}]`, `url = ${_tomlStr(e.url)}`, `enabled = true`, `startup_timeout_sec = ${startupTimeoutSec}`];
        if (e.headers && Object.keys(e.headers).length) {
          b.push('', `[${key}.headers]`);
          for (const [hk, hv] of Object.entries(e.headers)) { b.push(`${_tomlKey(hk)} = ${_tomlStr(String(hv))}`); }
        }
        blocks.push(b.join('\n'));
      } else if (typeof e.command === 'string') {
        const b = [`[${key}]`, `command = ${_tomlStr(e.command)}`,
          `args = [${(e.args ?? []).map(a => _tomlStr(String(a))).join(', ')}]`, `enabled = true`,
          `startup_timeout_sec = ${startupTimeoutSec}`];
        if (e.env && Object.keys(e.env).length) {
          b.push('', `[${key}.env]`);
          for (const [ek, ev] of Object.entries(e.env)) { b.push(`${_tomlKey(ek)} = ${_tomlStr(String(ev))}`); }
        }
        blocks.push(b.join('\n'));
      }
    }

    const out = [preserved, blocks.join('\n\n')].filter(Boolean).join('\n\n').trim() + '\n';
    // .grok/config.toml can embed remote-MCP bearer tokens in the
    // [mcp_servers.<name>.headers] tables (and stdio env credentials) — write owner-only.
    writeFileSecure(filePath, out);
    log?.('ConfigManager: applied Grok project MCP (.grok/config.toml)');
  } catch (err) {
    log?.(`ConfigManager: failed Grok project MCP (.grok/config.toml): ${err}`);
  }
}
