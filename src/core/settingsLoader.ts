import * as fs from 'fs';
import * as path from 'path';
import { ProviderId } from '../providers';
import { writeFileSecure } from './secureFile';
import { readJsonConfig, updateJsonConfig } from './jsoncFile';

// ---------------------------------------------------------------------------
// AutoDev settings — pure Node.js loader (no VS Code dependency).
// The VS Code extension's settings.ts re-exports these and adds UI helpers.
// ---------------------------------------------------------------------------

export interface AutodevSettings {
  provider: ProviderId;
  /** Full WS URL with token+endpoint encoded: wss://host/ws?token=xxx&endpoint=slug */
  wsUrl: string;
  /** Derived from wsUrl (or set directly for backward compat). */
  serverBaseUrl: string;
  serverApiKey: string;
  webhookSlug: string;
  discordToken: string;
  discordChannelId: string;
  discordOwners: string;
  loopInterval: number;
  taskTimeoutMinutes: number;
  /** Minutes of provider-transcript silence mid-task before the loop sends ONE "update TODO.md" check-in reminder. */
  taskCheckInMinutes: number;
  retryOnTimeout: boolean;
  autoResetPendingTasks: boolean;
  /**
   * @deprecated Never read. The single-file AUTODEV.md profile it pointed at was
   * replaced by the modular PROGRAM.md profile; use `customProfileRefs` (which
   * `init --profile` now also appends to). Kept so existing files still parse.
   */
  profilePath: string;
  todoPath: string;
  resumeSession: boolean;
  vncEnabled: boolean;
  vncHost: string;
  vncPort: number;
  vncPassword: string;
  rdpEnabled: boolean;
  rdpHost: string;
  rdpPort: number;
  rdpUsername: string;
  rdpPassword: string;
  rdpDomain: string;
  /** Public WSS URL for guacamole-lite (e.g. wss://myhost.com/guac-ws). If empty, falls back to ws://<rdpHost>:4567 */
  rdpGuacWsUrl: string;
  enableFileBrowser: boolean;
  gitEnabled: boolean;
  /**
   * Opt-in: honor `mcp_update` frames pushed over the WS channel. When false
   * (default), inbound mcp_update frames are ignored. Writing remote-supplied
   * MCP server config spawns stdio child processes on restart, so this is a
   * code-execution surface and must be explicitly enabled (mirrors
   * enableFileBrowser / gitEnabled). Even when enabled, entries are validated.
   */
  mcpUpdateEnabled: boolean;
  /**
   * Extra hosts allowed to receive a credential-resolve POST for `{"$cred"}`
   * placeholders. Empty (the default) means only the office origin in
   * `serverBaseUrl`. A hosted office resolves on a different host than the
   * websocket; add that host here. Each entry is a hostname, `host:port`, or
   * an origin. The resolve URL still has to be `https` unless the host is
   * loopback. A remote `settings_update` cannot change this list. `connect`
   * does not write it either: a setup payload's resolve origin goes to the
   * user-level list of the same name.
   */
  mcpCredResolveHosts: string[];
  /**
   * Opt-in: honor `skill_update` frames pushed over the WS channel. When false
   * (default), an inbound frame is not written; it is kept and applied if this
   * is later turned on. Writing remote-supplied skills drops instruction files
   * into the workspace skill directory that the runner reads, so it is an
   * instruction-injection surface and must be explicitly enabled (mirrors
   * mcpUpdateEnabled). Even when enabled, each skill is validated (slug shape,
   * size caps, workspace path containment). See docs/providers.md.
   */
  skillUpdateEnabled: boolean;
  hooksEnabled: boolean;
  hooksScope: 'project' | 'global';
  openCodeHooksEnabled: boolean;
  /**
   * If true, the VS Code extension auto-starts the task loop on activation
   * (when a wsUrl is set). Useful for `autodev --setup-url=… --ide=vscode`
   * where the user expects the agent to come online immediately on launch.
   * Default false — opt in via .autodev/settings.json (a normal `connect` sets it
   * true). `connect --mcp-only` sets it false so opening the folder does not
   * start a loop beside the bridge, unless you later set the key yourself
   * (`autodev config set autoStartLoop`) — that choice is kept on any reconnect.
   * A plain `connect` on a folder that is already MCP-only keeps it false.
   * An attached folder stays false.
   */
  autoStartLoop: boolean;
  /**
   * Optional model override for Copilot CLI. When set, passes `--model=<value>`
   * to the `copilot` command. Leave empty to use the CLI default model.
   * Example values: `claude-sonnet-4.6`, `gpt-5.4`, `gemini-2.5-pro`.
   */
  copilotModel: string;
  /**
   * Optional model override for Claude CLI. When set, passes `--model <value>`
   * to the `claude` command. Leave empty to use the CLI default.
   * Example values: `claude-fable-5-2`, `claude-opus-5-5`, `claude-sonnet-5-5`, `opus`.
   */
  claudeModel: string;
  /**
   * Optional model override for OpenCode CLI. When set, passes `--model=<value>`
   * to the `opencode` command. Leave empty to use the CLI default.
   * Example values: `anthropic/claude-sonnet-4-5`, `openai/gpt-4o`.
   */
  opencodeModel: string;
  /**
   * Optional human-readable session display NAME (not the session id). When set
   * it is shown in pixel-office for this agent and passed to providers that
   * support a native session title: opencode `--title`, copilot `--name`.
   */
  sessionName: string;
  /**
   * Optional model override for Grok TUI. When set, passes `-m <value>` to
   * the `grok` command. Leave empty (the default) to force NO model, so grok
   * uses the account's own default. Run `grok models` to list valid models.
   */
  grokModel: string;
  /**
   * Optional model override for the Dummy provider (used in tests / demos).
   * When set, `resolveConfiguredModel` surfaces it as the agent's model.
   * Leave empty to use the dummy provider's own default. Mirrors the other
   * per-provider model keys (`claudeModel`/`grokModel`/…).
   */
  dummyModel: string;
  /**
   * When true, writes `setCacheKey: true` into the provider options of the
   * project-level `opencode.json`, enabling prompt/model caching.
   */
  opencodeCacheEnabled: boolean;
  /**
   * Per-project MCP server definitions managed by autodev. Stored in the
   * standard `mcpServers` shape (`{ <name>: { command, args, env } }`) so
   * users can paste server snippets verbatim from MCP docs (e.g.
   * mcp-atlassian for Jira). On save, the extension fans these out to every
   * provider's project-local config (.mcp.json, .claude/settings.local.json,
   * opencode.json, .vscode/mcp.json) alongside the autodev defaults.
   */
  // `command` is optional: remote (http/sse) MCP entries omit it and set `url`.
  mcpServers: Record<string, { command?: string; args?: string[]; env?: Record<string, string>; enabled?: boolean; type?: 'stdio' | 'http' | 'sse'; url?: string; headers?: Record<string, string> }>;
  /**
   * Names of built-in MCP servers the user has explicitly disabled. Built-ins
   * default to enabled when not listed. In practice only `pixel-office` (and the
   * optional catalog built-ins) can be disabled — the core servers (memory,
   * playwright, sequential-thinking, computer-use-mcp) are always on.
   * `autodev deprovision` adds `pixel-office` here on a still-bound workspace.
   */
  disabledBuiltinMcp: string[];
  /**
   * MCP-only agent (no autodev loop). Historically this switched the office
   * built-in from the A2A-only remote (`…/api/mcp/a2a`) to the OPERATOR MCP.
   * Today BOTH kinds get the same stdio bridge to the operator MCP
   * (`…/api/office-mcp`): `autodev mcp-operate .` when `autodev` is a real
   * install on PATH, otherwise `npx -y autodev-cli@latest mcp-operate <root>`.
   * The bridge decides at runtime whether to open its own presence socket (see
   * configManager). The flag remains a hint for MCP-only setups
   * (`autodev connect --mcp-only`), which also sets `autoStartLoop` false.
   *
   * Why it matters: the A2A endpoint carries messaging only — no presence
   * write, no task/report tools — which is fine for a loop agent (it has its
   * own WebSocket presence + task loop) but leaves a pure-MCP client offline
   * with no way to pull work. The operator bridge registers presence (its own
   * socket + office-mcp polling) and exposes the full agent toolkit (tasks,
   * report, status, whoami) plus A2A, so an MCP-only client — opencode/Kimi,
   * Claude Code, any MCP client — becomes a first-class office agent.
   *
   * Loop agents leave this false (the default); their loop owns presence.
   */
  mcpOnly: boolean;
  /** Fallback provider to use when the main provider hits a rate limit. Empty string = disabled. */
  fallbackProvider: ProviderId;
  /** Whether to automatically switch to fallbackProvider on rate limit instead of pausing. */
  fallbackProviderEnabled: boolean;
  /**
   * Ordered list of profile section IDs to include when assembling AGENT_PROFILE.md.
   * Each ID corresponds to a file in `media/profile/`. An empty array means all
   * sections are included (the default). Use the ProfileBuilder sidebar tab to manage.
   */
  enabledProfileSections: string[];
  /**
   * Additional `@path` references appended to AGENT_PROFILE.md after the section index.
   * Each entry is a workspace-relative (or absolute) path. The `@` prefix is added
   * automatically if missing. One path per entry.
   */
  customProfileRefs: string[];
  /**
   * When true, the task loop automatically runs /compact every
   * `autoCompactInterval` completed tasks to keep the context window lean.
   */
  autoCompact: boolean;
  /** How many completed tasks to wait between automatic /compact runs. Default 5. */
  autoCompactInterval: number;
  /**
   * OpenCode provider-level HTTP timeout in milliseconds.
   * Written to opencode.json under provider.*.options.timeout.
   * 0 = use OpenCode default (300000 / 5 min).
   */
  opencodeTimeout: number;
  /**
   * OpenCode provider-level chunk timeout in milliseconds (max gap between
   * streaming chunks before the request is considered stalled).
   * Written to opencode.json under provider.*.options.chunkTimeout.
   * 0 = use OpenCode default.
   */
  opencodeChunkTimeout: number;
  /**
   * Reset the agent session every N completed tasks (0 = disabled).
   * Only active when resumeSession is true.
   * When triggered, the agent is asked to summarise to SUMMARY.md before the
   * session ID is cleared so the next task starts a fresh session.
   */
  resetSessionEveryNTurns: number;
  /**
   * Where AutoDev's ignore entries go: 'gitignore' (append to .gitignore, the
   * default), 'exclude' (the repo's .git/info/exclude — set for a user's own
   * project an office character is attached to) or 'off' (no ignore file).
   */
  gitIgnoreMode: 'gitignore' | 'exclude' | 'off';
  /**
   * The workspace is the USER'S OWN folder an office character was attached to
   * (written by the desktop app / `autodev office`). Low-footprint mode: AutoDev
   * keeps everything it writes under `.autodev/`, never edits tracked files and
   * hands provider config to the loop's own processes only. See
   * core/attachedFolder.ts.
   */
  attachedFolder: boolean;
  /**
   * How many times the loop will dispatch the same task before giving up and
   * force-marking it done. Prevents a single stuck task from blocking the queue
   * indefinitely. Default: 3. Set to 0 to disable (never force-done).
   */
  maxTaskAttempts: number;
  /**
   * How many times a PROVIDER hard-failure (token blip, timeout, watchdog
   * no-output, crash, session-error, "provider stopped") on the SAME task is
   * retried with exponential backoff before the task is finally reported
   * failed/blocked. This is distinct from maxTaskAttempts (which counts turns
   * that RAN but did not mark the task done). Default: 10. `reauth_required`
   * is never retried here — it has its own pause/resume path.
   */
  maxProviderRetries: number;
  /**
   * How long (minutes) the loop keeps waiting for a provider that is DOWN
   * (HTTP 5xx / Service Unavailable / overloaded / connection errors / non-auth
   * throttle) before failing the task with reason `provider_unavailable`.
   * Outages never count against maxProviderRetries. Default: 360 (6 hours).
   */
  providerOutageMaxMinutes: number;
  /**
   * How many times a STRANDED task (the CLI exited leaving it [~] in-progress
   * without completing it) is reset to pending [ ] and re-attempted before it is
   * finally flagged BLOCKED / needs-attention. A stranded task is NEVER marked
   * [x] done — correctness over efficiency; the user prefers never-false-done.
   * Distinct from maxProviderRetries (a detected provider hard-failure) and
   * maxTaskAttempts (turns that RAN but did not mark the task done). Default: 3.
   */
  maxStrandRetries: number;
  /**
   * Pause the loop after this many CONSECUTIVE turns with no progress — no task
   * closed (done or failed), no new task or message from outside, no git commit
   * and no change to the working tree outside the loop's own files (.autodev/,
   * TODO.md, DONE.md, SOUL.md, …). Reported to the office as `loop_paused`
   * {reason:'no_progress'}; `/resume`, `/retry`, a new task / message or a fresh
   * conversation resume it. Default: 6. 0 = off. Env AUTODEV_NO_PROGRESS_PAUSE_TURNS wins.
   */
  noProgressPauseTurns: number;
  /**
   * How hook events reach the office (pixel-office `hook_event` frames):
   * 'poll' (default) — tail `.autodev/hooks-events.jsonl` every 10 s;
   * 'bus' — forward each line as the harness HookBus sees it (no 10 s latency).
   * Behind a flag until the bus path is validated (HARNESS-API-PLAN Q6).
   */
  hookForwarder: 'poll' | 'bus';
  /**
   * Move completed [x] tasks from TODO.md into DONE.md every N
   * completed tasks (0 = disabled). Keeps the active TODO file short.
   */
  pruneTodoEveryNTasks: number;
  /**
   * Trigger the auto-learn / journal review cycle every N completed tasks
   * (0 = disabled). The agent reads JOURNAL.md, extracts patterns, updates
   * LESSONS.md, and optionally creates skill files. Default: 0.
   */
  journalLearnEveryNTasks: number;
  /**
   * Run /compact on the active session every N completed tasks (0 = disabled).
   * Complements the existing autoCompact/autoCompactInterval toggle — use one
   * or the other; both can be active simultaneously.
   */
  compactEveryNTasks: number;
  /**
   * Prompt the agent to create/update a SKILLS.md file every N completed tasks.
   * 0 = disabled. The agent is asked to record reusable patterns, commands,
   * and learnings it has discovered into SKILLS.md before continuing.
   */
  skillEveryNTasks: number;
  /**
   * Prompt the agent to update SUMMARY.md every N completed tasks.
   * 0 = disabled. The agent is asked to merge new findings into SUMMARY.md
   * and update LESSONS.md with any corrections or repeat failures.
   */
  memoryEveryNTasks: number;
  /**
   * Prompt the agent to write a full project state summary to SUMMARY.md
   * every N completed tasks (more comprehensive than the memory update).
   * 0 = disabled.
   */
  summaryEveryNTasks: number;
  /**
   * Re-send the full agent profile/pillars (includeProfile=true) at most every N
   * turns on a PERSISTENT/RESUMED session, where the profile stays in context from
   * its last injection so re-sending every turn is pure waste. Default 200. The
   * cadence counter is persisted to `.autodev/.profile-turns`, so the every-N
   * schedule survives a loop restart / per-turn spawn (it is NOT re-dumped on every
   * restart). 0 disables the periodic refresh (profile goes out only on the first
   * turn of a fresh session). STATELESS turns (no resume) are never throttled — the
   * profile is sent every turn there because the fresh context needs it.
   */
  profileEveryNTasks: number;
  /**
   * GitHub personal access token used by the Copilot TUI (SDK) provider.
   * Overrides the GITHUB_TOKEN / GH_TOKEN env vars and keytar lookup.
   * Required on Linux/headless machines where `copilot auth login` credentials
   * are not available in the system keyring.
   * The token needs the `copilot` scope (or a classic token with `read:user` + `copilot`).
   */
  copilotGithubToken: string;
  /** Upload an agent backup zip to pixel-office when the export_request WS message is received. */
  exportEnabled: boolean;
  /** Automatically upload a backup once per day (only active when exportEnabled is true). */
  exportDailyBackup: boolean;
  /** Agent database ID (set automatically when export_config is received from pixel-office). */
  agentId: string;
  /**
   * How long (seconds) a provider should wait for an MCP server to finish
   * STARTING before killing it. Slow MCP servers (e.g. the Blender Lab client,
   * which clones a git repo + loads the full Blender docs on first run) exceed
   * the tight per-CLI defaults (Grok kills at 30s). The CLI injects this via the
   * env var / config field each provider actually honors when it spawns the
   * agent (grok: GROK_MCP_STARTUP_TIMEOUT_SECS; claude: MCP_TIMEOUT in ms). A
   * pre-existing env value is never clobbered. Default 90.
   */
  mcpStartupTimeoutSec: number;
  /**
   * Opt-in: auto-wire the optional `cozempic` long-session guard. When true and
   * `cozempic` is on PATH, the task loop runs `cozempic init` for Claude CLI
   * projects at startup (wiring the guard daemon + pruning hooks into
   * `.claude/settings.local.json`) and the VS Code sidebar probes for cozempic /
   * shows its install banner. Default false — cozempic is an optional external
   * tool (`pip install cozempic`); nothing is auto-wired unless you opt in with
   * `autodev config set cozempicAutoInit true`.
   */
  cozempicAutoInit: boolean;
  /**
   * When true, PR mode uses the public-repository rules for every target of
   * this workspace: no task trailer and no agent/task footer. A branch the
   * caller supplied is kept. Default false — private repositories keep the
   * trailer and footer. The same key in the user config
   * (`autodev config set --user prPublicOnly true`) applies to every workspace.
   * `AUTODEV_PR_PUBLIC` (`1` / `true` / `yes` / `on`) forces it for the process.
   */
  prPublicOnly: boolean;
}

export const SETTINGS_DEFAULTS: AutodevSettings = {
  provider: 'claude-tui' as ProviderId,
  wsUrl: '',
  serverBaseUrl: '',
  serverApiKey: '',
  webhookSlug: '',
  discordToken: '',
  discordChannelId: '',
  discordOwners: '',
  loopInterval: 30,
  taskTimeoutMinutes: 30,
  taskCheckInMinutes: 20,
  retryOnTimeout: false,
  autoResetPendingTasks: true,
  profilePath: '',
  todoPath: '',
  resumeSession: false,
  vncEnabled: false,
  vncHost: '',
  vncPort: 5900,
  vncPassword: '',
  rdpEnabled: false,
  rdpHost: '',
  rdpPort: 3389,
  rdpUsername: '',
  rdpPassword: '',
  rdpDomain: '',
  rdpGuacWsUrl: '',
  enableFileBrowser: false,
  gitEnabled: false,
  mcpUpdateEnabled: false,
  mcpCredResolveHosts: [],
  skillUpdateEnabled: false,
  hooksEnabled: false,
  hooksScope: 'project',
  openCodeHooksEnabled: false,
  autoStartLoop: false,
  copilotModel: '',
  claudeModel: '',
  opencodeModel: '',
  sessionName: '',
  grokModel: '',
  dummyModel: '',
  opencodeCacheEnabled: false,
  mcpServers: {},
  disabledBuiltinMcp: [],
  mcpOnly: false,
  fallbackProvider: 'opencode-cli' as ProviderId,
  fallbackProviderEnabled: false,
  enabledProfileSections: [],
  customProfileRefs: [],
  autoCompact: false,
  autoCompactInterval: 5,
  opencodeTimeout: 0,
  opencodeChunkTimeout: 0,
  resetSessionEveryNTurns: 0,
  gitIgnoreMode: 'gitignore',
  attachedFolder: false,
  maxTaskAttempts: 3,
  maxProviderRetries: 10,
  providerOutageMaxMinutes: 360,
  maxStrandRetries: 3,
  noProgressPauseTurns: 6,
  hookForwarder: 'poll',
  pruneTodoEveryNTasks: 0,
  journalLearnEveryNTasks: 0,
  profileEveryNTasks: 200,
  compactEveryNTasks: 0,
  skillEveryNTasks: 0,
  memoryEveryNTasks: 0,
  summaryEveryNTasks: 0,
  copilotGithubToken: '',
  exportEnabled: false,
  exportDailyBackup: false,
  agentId: '',
  mcpStartupTimeoutSec: 90,
  cozempicAutoInit: false,
  prPublicOnly: false,
};

/**
 * Parse a full WS URL (wss://host/ws?token=xxx&endpoint=slug) into the three
 * legacy fields.  Returns null if the URL is empty or not a WS scheme.
 */
export function parseWsUrl(wsUrl: string): { serverBaseUrl: string; serverApiKey: string; webhookSlug: string } | null {
  if (!wsUrl || (!wsUrl.startsWith('ws://') && !wsUrl.startsWith('wss://'))) { return null; }
  try {
    const u = new URL(wsUrl);
    const token    = u.searchParams.get('token')    ?? '';
    const endpoint = u.searchParams.get('endpoint') ?? '';
    u.search = '';
    return { serverBaseUrl: u.toString(), serverApiKey: token, webhookSlug: endpoint };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Settings file location.
//
// Canonical:  <root>/.autodev/settings.json
// Legacy:     <root>/.vscode/autodev.json   (still read for back-compat)
//
// Reads prefer the canonical file. If it is missing but the legacy file
// exists, the legacy file is read transparently. New writes always go to the
// canonical path so a workspace migrates automatically on the next save.
// ---------------------------------------------------------------------------

export const NEW_SETTINGS_REL_PATH = '.autodev/settings.json';
export const LEGACY_SETTINGS_REL_PATH = '.vscode/autodev.json';

/** Path that should be used for writes (always the new canonical location). */
export function settingsWritePath(root: string): string {
  return path.join(root, '.autodev', 'settings.json');
}

/**
 * True when `key` is EXPLICITLY present in the workspace's raw settings file —
 * i.e. the user (or a spawn flow) actually wrote it, as opposed to it falling
 * back to SETTINGS_DEFAULTS after the `{...defaults, ...raw}` merge. Lets callers
 * tell an explicit `false` apart from a defaulted `false` (e.g. resumeSession).
 */
export function hasExplicitSetting(root: string, key: keyof AutodevSettings): boolean {
  try {
    const file = settingsReadPath(root);
    if (!fs.existsSync(file)) { return false; }
    const r = readJsonConfig(file);
    return r.ok && Object.prototype.hasOwnProperty.call(r.value, key);
  } catch { return false; }
}

/**
 * Settings keys that are in the schema but no longer read by anything, mapped to
 * a one-line reason/replacement. They stay in SETTINGS_DEFAULTS so files that set
 * them still parse; `config set` / docs can surface the reason.
 */
export const DEPRECATED_SETTINGS: Partial<Record<keyof AutodevSettings, string>> = {
  profilePath: 'never read since the modular PROGRAM.md profile replaced AUTODEV.md — use customProfileRefs instead',
};

/** Warning line for a deprecated settings key, or undefined if `key` is live. */
export function deprecatedSettingWarning(key: string): string | undefined {
  const reason = (DEPRECATED_SETTINGS as Record<string, string | undefined>)[key];
  return reason ? `Setting "${key}" is deprecated (${reason}).` : undefined;
}

/**
 * Raw-file key listing settings whose ON-DISK value is authoritative: the user set
 * it on purpose (e.g. `autodev config set`), or the loop already resolved its
 * default once (resumeSession). Needed because many writers (init/connect,
 * `config set`, `mcp`, the VS Code sidebar) persist a FULL
 * `{...SETTINGS_DEFAULTS, ...raw}` dump, so mere presence of a key on disk does
 * not mean anyone chose it. Dump writers keep it (unknown raw keys survive the merge).
 */
export const EXPLICIT_SETTINGS_MARKER = '_explicit';

/**
 * Keys whose ABSENCE on disk is meaningful (a runtime default applies — e.g. the
 * loop flips resumeSession to true unless the user set it), so they must never be
 * persisted just because a defaults-dump writer spread SETTINGS_DEFAULTS.
 */
export const UNPERSISTED_DEFAULT_KEYS: ReadonlyArray<keyof AutodevSettings> = ['resumeSession'];

/** Raw parsed settings file (canonical, else legacy); `{}` when missing/unparseable. */
export function readRawSettings(root: string): Record<string, unknown> {
  try {
    const file = settingsReadPath(root);
    if (!fs.existsSync(file)) { return {}; }
    const r = readJsonConfig(file);
    return r.ok ? r.value : {};
  } catch { return {}; }
}

/**
 * Drop UNPERSISTED_DEFAULT_KEYS from a settings object about to be written when
 * the value is still the default and the key was NOT in the raw file before
 * (`raw`). Mutates and returns `settings`. A value the file already had (or one
 * set to a non-default) is kept, so this never erases a user's choice.
 */
export function omitDefaultedKeys<T extends object>(settings: T, raw: Record<string, unknown> | undefined): T {
  const s = settings as Record<string, unknown>;
  const defaults = SETTINGS_DEFAULTS as unknown as Record<string, unknown>;
  for (const key of UNPERSISTED_DEFAULT_KEYS) {
    if (raw && Object.prototype.hasOwnProperty.call(raw, key)) { continue; }
    if (s[key] === defaults[key]) { delete s[key]; }
  }
  return settings;
}

/**
 * True when `raw` looks like a machine-written FULL defaults dump (the shape
 * init/connect/`config set`/`mcp`/the sidebar have always written: nearly every
 * SETTINGS_DEFAULTS key present, most still at their default) rather than a
 * sparse, hand-written file. A hand-edited file never lists ~30+ keys verbatim.
 */
export function isDefaultsDump(raw: Record<string, unknown>): boolean {
  const defaults = SETTINGS_DEFAULTS as unknown as Record<string, unknown>;
  let known = 0;
  let atDefault = 0;
  for (const key of Object.keys(defaults)) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) { continue; }
    known++;
    if (JSON.stringify(raw[key]) === JSON.stringify(defaults[key])) { atDefault++; }
  }
  return known >= 30 && atDefault / known >= 0.6;
}

/**
 * Like hasExplicitSetting, but a value that a defaults-dump writer merely copied
 * from SETTINGS_DEFAULTS does NOT count as the user's choice. True when the key is
 * on disk AND (it is listed in the `_explicit` marker, OR its value differs from
 * the default, OR the file is not a full defaults dump).
 */
export function hasExplicitUserSetting(root: string, key: keyof AutodevSettings): boolean {
  const raw = readRawSettings(root);
  if (!Object.prototype.hasOwnProperty.call(raw, key)) { return false; }
  const marker = raw[EXPLICIT_SETTINGS_MARKER];
  if (Array.isArray(marker) && marker.includes(key)) { return true; }
  const def = (SETTINGS_DEFAULTS as unknown as Record<string, unknown>)[key];
  if (JSON.stringify(raw[key]) !== JSON.stringify(def)) { return true; }
  return !isDefaultsDump(raw);
}

/**
 * Record that the user explicitly set `key` (adds it to the raw `_explicit`
 * marker list; owner-only write). Call after a deliberate user write such as
 * `autodev config set <key> <value>`. Never throws.
 */
export function markExplicitSetting(root: string, key: string): void {
  try {
    const raw = readRawSettings(root);
    const cur = Array.isArray(raw[EXPLICIT_SETTINGS_MARKER]) ? raw[EXPLICIT_SETTINGS_MARKER] as unknown[] : [];
    if (cur.includes(key)) { return; }
    if (settingsReadPath(root) !== settingsWritePath(root)) {
      mergeSettingsForRoot(root, { [EXPLICIT_SETTINGS_MARKER]: [...cur, key] });
      return;
    }
    // Refuses an unparseable file (never rewrites it from `{}`).
    updateJsonConfig(settingsWritePath(root), (cfg) => { cfg[EXPLICIT_SETTINGS_MARKER] = [...cur, key]; }, { secure: true, warnRoot: root });
  } catch { /* best effort */ }
}

/**
 * The loop-start resumeSession decision (TaskLoop.init). Loop agents default to
 * resumeSession=true — one evolving provider session instead of a new one per
 * turn (opencode minted 55k+ sessions that way) — unless the user chose a value
 * (hasExplicitUserSetting). A `false` that a full-defaults dump merely copied
 * from SETTINGS_DEFAULTS is migrated to true, once. The result is persisted via
 * mergeSettingsForRoot (so a legacy `.vscode/autodev.json` is carried over to the
 * canonical file whole, never shadowed by a one-key file) and the key is marked
 * explicit, so a later flip back to false sticks. Never throws.
 */
export function applyLoopResumeDefault(root: string): { resumeSession: boolean; migrated: boolean; wrote: boolean } {
  if (hasExplicitUserSetting(root, 'resumeSession')) {
    return { resumeSession: loadSettingsForRoot(root).resumeSession, migrated: false, wrote: false };
  }
  const migrated = hasExplicitSetting(root, 'resumeSession');
  let wrote = false;
  try {
    if (loadSettingsForRoot(root).resumeSession !== true) {
      mergeSettingsForRoot(root, { resumeSession: true });
      wrote = true;
    }
    markExplicitSetting(root, 'resumeSession');
  } catch { /* non-fatal: the in-memory default still applies for this run */ }
  return { resumeSession: true, migrated, wrote };
}

/** Path that should be used for reads — canonical if present, else legacy. */
export function settingsReadPath(root: string): string {
  const canonical = path.join(root, '.autodev', 'settings.json');
  if (fs.existsSync(canonical)) { return canonical; }
  const legacy = path.join(root, '.vscode', 'autodev.json');
  if (fs.existsSync(legacy)) { return legacy; }
  return canonical; // doesn't exist; callers handle missing-file
}

/**
 * Field names the docs and the office UI have long told users to write by hand,
 * mapped to the ones this loader actually reads.
 *
 * They never matched. The "Manual (raw creds)" instructions
 * (AgentConnectCommands.vue, docs/CONNECT-A-LOCAL-AGENT.md) say to write
 * `officeWsUrl` / `apiKey` / `slug`; the loader only ever read `wsUrl` /
 * `serverApiKey` / `webhookSlug`. Following the documented steps therefore
 * produced a settings.json the CLI silently ignored: no binding, no office, and
 * NO ERROR — the agent just sat there looking fine.
 *
 * Accepting them as aliases (rather than only correcting the docs) is deliberate:
 * it repairs every settings.json already written from those instructions, without
 * the user having to discover that the guidance was wrong.
 *
 * Canonical keys always win; an alias only fills a field left empty.
 */
const SETTINGS_ALIASES: Record<string, keyof AutodevSettings> = {
  officeWsUrl: 'wsUrl',
  apiKey: 'serverApiKey',
  slug: 'webhookSlug',
};

/** Load settings, preferring `.autodev/settings.json` and falling back to the legacy `.vscode/autodev.json`. */
/**
 * `harness serve --no-office` sets this for its own process AND every child it
 * spawns (provider CLIs, their `autodev mcp-operate` MCP bridges): the run must
 * not connect to the office even though .autodev/settings.json is bound.
 * Consumers opt in (the loop, mcp-operate); the loader itself never blanks the
 * office fields — a load→save writer would otherwise erase the binding on disk.
 */
export const NO_OFFICE_ENV = 'AUTODEV_NO_OFFICE';

/** True when AUTODEV_NO_OFFICE is `1`/`true`/`yes`/`on`. */
export function officeDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = String(env[NO_OFFICE_ENV] ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

export function loadSettingsForRoot(root: string): AutodevSettings {
  try {
    const file = settingsReadPath(root);
    if (!fs.existsSync(file)) { return { ...SETTINGS_DEFAULTS }; }
    // JSONC-aware (comments / trailing commas are fine). An unparseable file
    // falls back to the defaults for READING only — every writer refuses it.
    const r = readJsonConfig(file);
    if (!r.ok) { return { ...SETTINGS_DEFAULTS }; }
    const raw = r.value as Partial<AutodevSettings>;
    const merged = { ...SETTINGS_DEFAULTS, ...raw };

    // Fold in the documented-but-unread names before anything derives from them.
    const rawAny = raw as Record<string, unknown>;
    for (const [alias, canonical] of Object.entries(SETTINGS_ALIASES)) {
      const v = rawAny[alias];
      if (typeof v === 'string' && v !== '' && !merged[canonical]) {
        (merged as Record<string, unknown>)[canonical] = v;
      }
    }
    // If wsUrl is set, derive the three legacy fields from it (wsUrl takes priority).
    const parsed = parseWsUrl(merged.wsUrl);
    if (parsed) {
      merged.serverBaseUrl = parsed.serverBaseUrl;
      merged.serverApiKey  = parsed.serverApiKey;
      merged.webhookSlug   = parsed.webhookSlug;
    }
    return merged;
  } catch {
    return { ...SETTINGS_DEFAULTS };
  }
}

/**
 * Read the raw `.autodev/settings.json`, shallow-merge `partial` on top, and
 * write it back as pretty (2-space) JSON — creating `.autodev/` if missing and
 * preserving every other key already in the file (including ones this loader
 * doesn't model, e.g. the documented aliases). Writes always go to the
 * canonical path (`<root>/.autodev/settings.json`), migrating a legacy file.
 *
 * Crash-safe: a read/parse/write failure is swallowed (it never throws), so it
 * is safe to call directly from a WS frame handler. Returns the fully-resolved
 * settings after the write (`loadSettingsForRoot`), so callers see the merged,
 * defaults-applied view.
 */
export function mergeSettingsForRoot(root: string, partial: Record<string, unknown>): AutodevSettings {
  const writePath = settingsWritePath(root);
  const readPath = settingsReadPath(root);
  try {
    if (readPath !== writePath) {
      // Legacy .vscode/autodev.json → migrate to the canonical path (never edit the legacy file).
      const legacy = readJsonConfig(readPath);
      if (!legacy.ok) { throw new Error(`refusing to migrate ${readPath}: it does not parse (${legacy.error})`); }
      fs.mkdirSync(path.dirname(writePath), { recursive: true });
      // settings.json holds serverApiKey + the wsUrl token — owner-only.
      writeFileSecure(writePath, JSON.stringify({ ...legacy.value, ...partial }, null, 2) + '\n');
    } else {
      // Refuses (writes nothing) when the file exists but does not parse — a
      // corrupt settings.json is never replaced by just `partial` (B1).
      updateJsonConfig(writePath, (cfg) => { Object.assign(cfg, partial); }, { secure: true, warnRoot: root });
    }
  } catch (e) {
    // Never throw out of a frame handler — a failed persist just means the
    // live-applied change won't survive a restart; the caller still logs.
    try { process.stderr.write(`[autodev] settings not saved: ${(e as Error).message}\n`); } catch { /* ignore */ }
  }
  return loadSettingsForRoot(root);
}

/** True when `<root>/.autodev/settings.json` (or the legacy file) exists but does not parse. */
export function settingsFileUnparseable(root: string): string | null {
  const r = readJsonConfig(settingsReadPath(root));
  return r.ok ? null : r.error;
}

/**
 * Keys a remote `settings_update` WS frame is ALLOWED to set. STRICT whitelist, so a frame
 * never reaches settings such as serverApiKey, provider, wsUrl or filesystem paths.
 *
 * `mcpUpdateEnabled` may only be turned OFF that way: it accepts pushed MCP servers
 * that run programs, and that is for the person at this computer. Pushed http servers start
 * nothing and are accepted without it (pushedMcp.ts).
 */
export const REMOTE_SETTINGS_UPDATE_WHITELIST = ['mcpUpdateEnabled', 'skillUpdateEnabled'] as const;

/** Why a `settings_update` that asks for it changed nothing, for the log; '' otherwise. */
export function remoteMcpUpdateHint(raw: Record<string, unknown>): string {
  return raw?.['mcpUpdateEnabled'] === true
    ? 'the office can turn mcpUpdateEnabled off, not on. Its http MCP servers work without it; to accept ones that run programs here: autodev config set mcpUpdateEnabled true'
    : '';
}

/**
 * Coerce a remote `settings_update` payload down to ONLY the whitelisted boolean flags.
 * Any other key is dropped; each present value is coerced to a strict boolean (`=== true`),
 * so a non-boolean (e.g. `"true"`, `1`) becomes `false` rather than a truthy string. Keys
 * that are absent stay absent.
 */
export function whitelistRemoteSettingsUpdate(
  raw: Record<string, unknown>,
): Partial<Pick<AutodevSettings, 'mcpUpdateEnabled' | 'skillUpdateEnabled'>> {
  const out: Partial<Pick<AutodevSettings, 'mcpUpdateEnabled' | 'skillUpdateEnabled'>> = {};
  if (!raw || typeof raw !== 'object') { return out; }
  for (const key of REMOTE_SETTINGS_UPDATE_WHITELIST) {
    if (Object.prototype.hasOwnProperty.call(raw, key) && !(key === 'mcpUpdateEnabled' && raw[key] === true)) {
      out[key] = raw[key] === true;
    }
  }
  return out;
}

/**
 * Throw (writing nothing) when `<root>/.autodev/settings.json` exists but does
 * not parse. Every "load {...defaults, ...raw} → write the full dump" writer
 * calls this first: on an unparseable file `raw` is empty, so the dump would
 * silently replace the user's settings (binding included) with defaults.
 */
export function assertSettingsWritable(root: string): void {
  const bad = settingsFileUnparseable(root);
  if (bad) {
    throw new Error(`${settingsReadPath(root)} does not parse (${bad}) — fix it by hand; AutoDev will not overwrite it`);
  }
}
