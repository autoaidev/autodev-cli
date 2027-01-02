import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';
import { log } from './logger';
import { AutodevSettings, SETTINGS_DEFAULTS, parseWsUrl, loadSettingsForRoot, omitDefaultedKeys, readRawSettings, settingsReadPath } from './core/settingsLoader';
import { readJsonConfig } from './core/jsoncFile';
import { clearWarning, recordWarning } from './core/warnings';
import { isAttachedRoot, isListedCharacterFolder, soulFilePath } from './core/attachedFolder';
import { skillsRelDir } from './core/projectSkills';
import { writeFileSecure } from './core/secureFile';
import { installHooks, areHooksInstalled, repairWorkspaceHooks } from './hooksManager';
import { ConfigManager } from './configManager';
import { redactSecrets, redactThenTruncate, redactUrl } from './core/redactSecrets';
import { addUserMcpCredResolveOrigin, payloadResolveOrigin } from './core/mcpCredResolveHosts';

// ---------------------------------------------------------------------------
// CLI ⇄ pixel-office wire protocol
//
// 1. `--connect=<wsurl>` — the user already has a wsUrl with token+endpoint
//    embedded (e.g. wss://host?token=xxx&endpoint=slug). Save it and we're
//    done.
//
// 2. `--setup-url=<url>` — the pixel-office UI generated a short-lived signed
//    URL that returns the credentials JSON. Fetch, parse, save.
// ---------------------------------------------------------------------------

/**
 * Resolved persona chosen in the pixel-office create-agent dialog. The office
 * returns it under `data.persona` in the credentials / setup / store payloads.
 * `id === 'general'` (or an empty `prompt`) means "neutral" — no persona text to
 * apply.
 */
export interface AgentPersona {
  id: string;
  label: string;
  prompt: string;
}

interface SetupResponse {
  success: boolean;
  data?: {
    agentId?: string;
    agentName?: string;
    slug?: string;
    apiKey?: string;
    wsUrl?: string;
    serverBaseUrl?: string;
    officeId?: number;
    persona?: AgentPersona;
  };
  error?: string;
}

// Idempotent markers for the persona block inside SOUL.md. The persona section
// is rewritten between these on every connect; everything outside them (the
// agent's own name, communication history, …) is preserved untouched.
const PERSONA_BEGIN = '<!-- autodev:persona:begin -->';
const PERSONA_END   = '<!-- autodev:persona:end -->';

/** Build the marked persona block (markers included) for a non-empty persona. */
function renderPersonaBlock(persona: AgentPersona): string {
  const label = (persona.label || persona.id || 'Persona').trim();
  const prompt = persona.prompt.trim();
  return [
    PERSONA_BEGIN,
    '## Persona',
    '',
    `**${label}**`,
    '',
    prompt,
    PERSONA_END,
  ].join('\n');
}

/** Minimal valid SOUL.md skeleton (identity anchor) used when none exists yet. */
function minimalSoulHeader(): string {
  return [
    '# SOUL.md',
    '',
    'Your persistent identity anchor. Read this first, before everything.',
    'Identity lives here (never in PROGRAM.md) and persists across rebuilds.',
    '',
    '## My Identity',
    '',
    '- Name: _(unset — fill this in)_',
    '',
  ].join('\n');
}

/**
 * Ensure a SOUL.md identity anchor exists at the workspace root.
 *
 * PROGRAM.md and the first-turn system reminder both instruct the agent to
 * "read SOUL.md first", but SOUL.md was previously created ONLY as a side effect
 * of an office persona connect (`applyPersonaToSoul`). An agent launched straight
 * from the VS Code extension's task loop never connects, so SOUL.md never existed
 * and its identity anchor 404'd — exactly the reported "SOUL.md is not coming".
 *
 * Writing the neutral skeleton here (idempotent — ONLY when SOUL.md is absent)
 * guarantees the referenced file resolves regardless of launch path, and never
 * clobbers a persona/identity the agent or office already wrote. Best-effort;
 * never throws.
 *
 * @returns true if the skeleton was created, false if it already existed / on error.
 */
export function ensureSoulSkeleton(root: string): boolean {
  try {
    if (!root) { return false; }
    // `<root>/SOUL.md`, or `.autodev/SOUL.md` in an attached folder (the user's
    // own project — AutoDev's notes never land in the repo root there).
    const soulPath = soulFilePath(root);
    if (fs.existsSync(soulPath)) { return false; }
    const dir = path.dirname(soulPath);
    if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); }
    fs.writeFileSync(soulPath, `${minimalSoulHeader()}\n`, 'utf8');
    return true;
  } catch {
    // A SOUL.md write failure must never break a profile rebuild / dispatch.
    return false;
  }
}

/**
 * Apply a resolved persona to the workspace's persistent identity file
 * (`<root>/SOUL.md`), per the project rule that identity/persona lives in
 * SOUL.md and NOT in the regenerated PROGRAM.md.
 *
 * Behaviour:
 *  - Non-empty persona → insert/replace an IDEMPOTENT block delimited by the
 *    persona markers, containing a `## Persona` heading with the label + prompt.
 *    Re-connecting with the same persona leaves exactly one, unchanged block;
 *    connecting with a different persona replaces the block in place.
 *  - `general` / empty-prompt persona → inject nothing, and REMOVE any prior
 *    persona block (so switching back to neutral clears the identity).
 *  - Missing SOUL.md → create it with a minimal identity header + the block.
 *  - Best-effort: any failure is swallowed (returns false) so it never breaks
 *    connect.
 *
 * @returns true if SOUL.md was written/changed, false otherwise.
 */
export function applyPersonaToSoul(root: string, persona?: AgentPersona | null): boolean {
  try {
    if (!persona || typeof persona !== 'object') { return false; }
    const hasPrompt = typeof persona.prompt === 'string' && persona.prompt.trim().length > 0;
    const isGeneral = !hasPrompt || persona.id === 'general';

    const soulPath = soulFilePath(root);
    const exists = fs.existsSync(soulPath);
    const blockRe = new RegExp(
      `\\n*${escapeRegExp(PERSONA_BEGIN)}[\\s\\S]*?${escapeRegExp(PERSONA_END)}\\n*`,
    );

    // Neutral / general persona: strip any existing block, otherwise no-op.
    if (isGeneral) {
      if (!exists) { return false; }
      const cur = fs.readFileSync(soulPath, 'utf8');
      if (!blockRe.test(cur)) { return false; }
      const next = cur.replace(blockRe, '\n').replace(/\n{3,}/g, '\n\n');
      fs.writeFileSync(soulPath, next.endsWith('\n') ? next : next + '\n', 'utf8');
      return true;
    }

    const block = renderPersonaBlock(persona);

    if (!exists) {
      const content = `${minimalSoulHeader()}\n${block}\n`;
      const dir = path.dirname(soulPath);
      if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); }
      fs.writeFileSync(soulPath, content, 'utf8');
      return true;
    }

    const cur = fs.readFileSync(soulPath, 'utf8');
    let next: string;
    if (blockRe.test(cur)) {
      // Replace the existing block in place (idempotent for same persona).
      next = cur.replace(blockRe, `\n\n${block}\n`);
    } else {
      // Append the block, preserving everything the agent already wrote.
      next = `${cur.replace(/\n+$/, '')}\n\n${block}\n`;
    }
    next = next.replace(/\n{3,}/g, '\n\n');
    if (!next.endsWith('\n')) { next += '\n'; }
    if (next === cur) { return false; }
    fs.writeFileSync(soulPath, next, 'utf8');
    return true;
  } catch {
    // Best-effort: a SOUL.md write failure must never break connect.
    return false;
  }
}

// Idempotent markers for the ATTACHED-SKILLS block inside SOUL.md. Distinct from
// the persona markers (above) so the two managed blocks never collide and each is
// upserted/removed independently. These are the SAME marker strings the non-Claude
// AGENTS.md prose fold uses (projectSkills.foldSkillsIntoProfile), but in a DIFFERENT
// file (SOUL.md) — consistent naming, zero overlap.
const SKILLS_BEGIN = '<!-- autodev:skills:begin -->';
const SKILLS_END   = '<!-- autodev:skills:end -->';

/**
 * Generic upsert of a single marker-delimited block inside `<root>/SOUL.md`,
 * shared by the skills block (and mirrors applyPersonaToSoul's exact semantics):
 *  - `block` non-empty → insert/replace the block in place (idempotent for the
 *    same content); create SOUL.md with a minimal identity header if it's missing.
 *  - `block` null/empty → REMOVE any existing block (no-op if absent / no file).
 * Everything outside the markers is preserved untouched. Best-effort: any failure
 * is swallowed (returns false) so it never breaks the caller.
 *
 * @returns true if SOUL.md was written/changed, false otherwise.
 */
function upsertMarkedSoulBlock(root: string, begin: string, end: string, block: string | null): boolean {
  try {
    if (!root) { return false; }
    const soulPath = soulFilePath(root);
    const exists = fs.existsSync(soulPath);
    const blockRe = new RegExp(`\\n*${escapeRegExp(begin)}[\\s\\S]*?${escapeRegExp(end)}\\n*`);

    // Remove / empty: strip any existing block, otherwise no-op.
    if (!block) {
      if (!exists) { return false; }
      const cur = fs.readFileSync(soulPath, 'utf8');
      if (!blockRe.test(cur)) { return false; }
      const next = cur.replace(blockRe, '\n').replace(/\n{3,}/g, '\n\n');
      fs.writeFileSync(soulPath, next.endsWith('\n') ? next : next + '\n', 'utf8');
      return true;
    }

    if (!exists) {
      // Single '\n' between header and block (minimalSoulHeader already ends with
      // a newline) so a fresh create matches the normalized replace form below —
      // otherwise the next same-set re-sync would "change" \n\n\n → \n\n and break
      // idempotency. Mirrors applyPersonaToSoul's create branch exactly.
      const content = `${minimalSoulHeader()}\n${block}\n`;
      const dir = path.dirname(soulPath);
      if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); }
      fs.writeFileSync(soulPath, content, 'utf8');
      return true;
    }

    const cur = fs.readFileSync(soulPath, 'utf8');
    let next: string;
    if (blockRe.test(cur)) {
      next = cur.replace(blockRe, `\n\n${block}\n`);
    } else {
      next = `${cur.replace(/\n+$/, '')}\n\n${block}\n`;
    }
    next = next.replace(/\n{3,}/g, '\n\n');
    if (!next.endsWith('\n')) { next += '\n'; }
    if (next === cur) { return false; }
    fs.writeFileSync(soulPath, next, 'utf8');
    return true;
  } catch {
    // Best-effort: a SOUL.md write failure must never break skill sync.
    return false;
  }
}

/**
 * Keep SOUL.md's attached-skills block in sync with the agent's CURRENT on-disk
 * skill set. Each attached skill becomes ONE relative-path reference line
 * `file://./.claude/skills/<slug>/SKILL.md` (matching the AGENTS.md `file://./…`
 * style), inside a managed `<!-- autodev:skills:begin -->`…`end` block.
 *
 * Idempotent and mirroring the persona block: re-syncing the same set changes
 * nothing, an attached slug adds its line, a detached slug drops it, and ZERO
 * skills removes the whole block. Slugs are de-duped and sorted so the rendered
 * block is deterministic (order-independent → genuinely idempotent). Best-effort;
 * never throws (returns false on any failure).
 *
 * Callers pass the slug list the skill reconcile ALREADY computed (the written /
 * on-disk set) — this never re-fetches or re-reads `.claude/skills`.
 *
 * @returns true if SOUL.md was written/changed, false otherwise.
 */
export function applySkillsToSoul(root: string, slugs?: string[] | null): boolean {
  try {
    if (!root) { return false; }
    const list = Array.from(new Set(
      (Array.isArray(slugs) ? slugs : [])
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .map(s => s.trim()),
    )).sort();
    const block = list.length > 0
      ? [
          SKILLS_BEGIN,
          '## Skills',
          '',
          ...list.map(slug => `file://./${skillsRelDir(root)}/${slug}/SKILL.md`),
          SKILLS_END,
        ].join('\n')
      : null;
    return upsertMarkedSoulBlock(root, SKILLS_BEGIN, SKILLS_END, block);
  } catch {
    return false;
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function configWritePath(cwd: string): string {
  return path.join(cwd, '.autodev', 'settings.json');
}

function saveSettings(cwd: string, settings: AutodevSettings): void {
  const file = configWritePath(cwd);
  const dir  = path.dirname(file);
  if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); }
  // `settings` is a full {...SETTINGS_DEFAULTS, ...raw} dump: don't let it plant a
  // defaulted resumeSession:false that the loop would mistake for explicit.
  omitDefaultedKeys(settings, readRawSettings(cwd));
  // settings.json holds serverApiKey + the wsUrl token — write owner-only.
  writeFileSecure(file, JSON.stringify(settings, null, 2) + '\n');
}

/**
 * `autoStartLoop` for a bind. An attached folder never auto-starts. A value the
 * user set with `autodev config set autoStartLoop` (`_explicit`) is theirs and is
 * kept. Otherwise a loop folder turns it on and an MCP-only folder keeps it off,
 * so a plain re-`connect` (a new token, a new office URL) cannot start a loop
 * beside the bridge.
 */
function bindAutoStartLoop(settings: AutodevSettings): void {
  const raw = settings as unknown as Record<string, unknown>;
  if (raw['attachedFolder'] === true) { settings.autoStartLoop = false; return; }
  const marker = raw['_explicit'];
  if (Array.isArray(marker) && marker.includes('autoStartLoop') && typeof raw['autoStartLoop'] === 'boolean') { return; }
  settings.autoStartLoop = raw['mcpOnly'] !== true;
}

/**
 * B1: a bind rewrites .autodev/settings.json from `{...defaults, ...loaded}`.
 * When the file exists but does not parse, `loaded` is just the defaults — the
 * rewrite would silently drop every key in it. Refuse loudly instead.
 */
function assertSettingsParseable(cwd: string): void {
  // The bind rewrites ONE file as a full JSON dump: the canonical
  // .autodev/settings.json. Refuse (and tell the user, via
  // .autodev/warnings.json) only when THAT file is unparseable or JSONC — the
  // dump would drop its content/comments, and an attached folder whose JSONC
  // file the attach-merge already refused would otherwise come out
  // attachedFolder:false. A commented legacy .vscode/autodev.json is only READ
  // (JSONC-aware) and never rewritten, so it does not block a bind.
  const file = configWritePath(cwd);
  const r = readJsonConfig(file);
  if (!r.ok || !r.plainJson) {
    const message = !r.ok
      ? `Fix ${file} (it is not valid JSON: ${r.error}), then connect again.`
      : `Remove the comments from ${file}, then connect again.`;
    recordWarning(cwd, 'config-unparseable', file, message);
    throw new Error(message);
  }
  clearWarning(cwd, 'config-unparseable', file);
}

function loadOrDefault(cwd: string, opts: BindOpts = {}): AutodevSettings {
  const s = { ...SETTINGS_DEFAULTS, ...loadSettingsForRoot(cwd) };
  // Never lose attached mode on a bind — but only PERSIST it from evidence
  // about this folder: its own settings flag, an explicit `attached` option, or
  // a positive match (current or released) in a READABLE
  // ~/.autodev/character-folders.json. Never from the AUTODEV_ATTACHED env: an
  // inherited env var must not turn an unrelated folder into an attached one
  // on disk (the env is runtime-only, for the `autodev start` loop).
  if (s.attachedFolder === true || opts.attached === true || isListedCharacterFolder(cwd)) { s.attachedFolder = true; }
  return s;
}

/** Fetch JSON from a URL using the built-in http/https module (no deps). */
function fetchJson<T>(url: string, timeoutMs = 15_000): Promise<T> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try { parsed = new URL(url); }
    catch { reject(new Error(`Invalid URL: ${redactUrl(url)}`)); return; }

    const lib = parsed.protocol === 'http:' ? http : https;
    const req = lib.request(
      url,
      {
        method: 'GET',
        headers: { 'Accept': 'application/json', 'User-Agent': 'autodev-cli' },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            try { resolve(JSON.parse(body) as T); }
            catch (e) { reject(new Error(`Invalid JSON from ${redactUrl(url)}: ${(e as Error).message}`)); }
          } else {
            reject(new Error(`HTTP ${res.statusCode} from ${redactUrl(url)}: ${redactThenTruncate(body, 300)}`));
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () => { req.destroy(new Error(`Timed out after ${timeoutMs}ms fetching ${redactUrl(url)}`)); });
    req.on('error', reject);
    req.end();
  });
}

export interface BindOpts {
  /**
   * Clear a `disabledBuiltinMcp: ["pixel-office"]` opt-out (set by `autodev
   * deprovision` or `mcp disable pixel-office`) before the sync — but only when
   * the bind actually changes the wsUrl. Only an explicit bind (`autodev
   * connect`, `--connect`, `--setup-url`) passes it; `autodev office` re-binds on
   * every launch and must NOT undo a deprovision.
   */
  reenableOfficeMcp?: boolean;
  /** Explicitly bind as an attached folder (persisted as `attachedFolder: true`). */
  attached?: boolean;
  /**
   * Record `credentials.resolve_origin` from a signed setup payload onto the
   * user-level allowlist. Default (unset) records it. `false` skips it
   * (`connect --no-resolve-host`). A direct WebSocket URL has no such field.
   */
  resolveHost?: boolean;
  /**
   * The caller syncs again after it saves capability flags, and prints the
   * office-bridge line itself. Skip the line here so it appears once.
   * An attached folder does not write this project bridge, so it emits no line.
   */
  quietBridgeLine?: boolean;
}

/** Sync log: the office-bridge form is one plain line; everything else stays gray. */
function logMcpSync(m: string, opts: BindOpts): void {
  if (m.startsWith('Office bridge command:')) {
    if (!opts.quietBridgeLine) { log.plain(m); }
    return;
  }
  log.gray(`  ${m}`);
}

/**
 * User-initiated setup only. A missing field is quiet. A present field that
 * is not a usable origin is refused without failing the bind. The log line
 * is a code and does not include the origin.
 */
function recordSetupResolveOrigin(payload: unknown, enabled: boolean): void {
  if (!enabled) { return; }
  try {
    const raw = payloadResolveOrigin(payload);
    if (raw === undefined) { return; }
    const noted = addUserMcpCredResolveOrigin(raw);
    if (noted === 'added') { log.gray('mcp_cred_resolve_host_added'); }
    else if (noted === 'capped') { log.gray('mcp_cred_resolve_host_capped'); }
    else if (noted === 'refused' || noted === 'unwritable') { log.gray('mcp_cred_resolve_host_refused'); }
  } catch {
    // The workspace bind already succeeded. A user-config write error must
    // not fail it, and the log stays a code (no path, no origin).
    log.gray('mcp_cred_resolve_host_refused');
  }
}

function reenableOfficeMcp(settings: AutodevSettings, previousWsUrl: string): void {
  // Only a REAL re-bind (a different wsUrl) undoes the opt-out. Re-running
  // `connect` with the same URL — e.g. a container entrypoint that connects on
  // every start — must not silently bring back a deprovisioned server; use
  // `autodev mcp enable pixel-office` for that.
  if ((previousWsUrl || '') === (settings.wsUrl || '')) { return; }
  const cur = Array.isArray(settings.disabledBuiltinMcp) ? settings.disabledBuiltinMcp : [];
  if (cur.includes('pixel-office')) {
    settings.disabledBuiltinMcp = cur.filter((n) => n !== 'pixel-office');
    log.gray('  re-enabled the pixel-office MCP server (was disabled/deprovisioned)');
  }
}

/** Save a full WS URL (with token+endpoint query params) into the workspace settings. */
export function applyWsUrl(cwd: string, wsUrl: string, opts: BindOpts = {}): void {
  const parsed = parseWsUrl(wsUrl);
  if (!parsed) {
    throw new Error(`--connect URL must be a ws:// or wss:// URL with token & endpoint params, got: ${redactUrl(wsUrl)}`);
  }
  assertSettingsParseable(cwd);
  const settings = loadOrDefault(cwd, opts);
  const previousWsUrl    = settings.wsUrl;
  settings.wsUrl         = wsUrl;
  settings.serverBaseUrl = parsed.serverBaseUrl;
  settings.serverApiKey  = parsed.serverApiKey;
  settings.webhookSlug   = parsed.webhookSlug;
  // Connecting to pixel-office implies we want hook events flowing back AND
  // the agent to auto-start when the IDE opens this workspace — EXCEPT in an
  // attached folder (the user's own project, where their own VS Code may run):
  // the extension must never auto-start a loop there (M6).
  settings.hooksEnabled  = true;
  bindAutoStartLoop(settings); // never in an attached folder (M6); MCP-only stays off
  if (opts.reenableOfficeMcp) { reenableOfficeMcp(settings, previousWsUrl); }
  saveSettings(cwd, settings);
  ensureHooksInstalled(cwd);
  // Same as applySetupUrl: write the office MCP server as part of binding.
  try {
    ConfigManager.syncProjectMcpServers(cwd, (m) => logMcpSync(m, opts));
    // Grant the managed MCP tools (permissions.allow) so a copy-paste
    // `claude -p` / MCP-client agent can OPERATE, not just connect — the bind is
    // often the only setup step before the agent runs (no `autodev start`/IDE
    // activation to apply permissions later).
    ConfigManager.applyClaudePermissions(cwd, (m) => log.gray(`  ${m}`));
  } catch (e) {
    log.warn(`MCP config sync skipped: ${(e as Error).message}`);
  }
  log.success(`Connected → ${parsed.serverBaseUrl}`);
  log.gray(`  endpoint: ${parsed.webhookSlug}`);
  log.gray(`  saved to: ${configWritePath(cwd)}`);
}

function ensureHooksInstalled(cwd: string): void {
  try {
    // Repair editor/app runtimes even when the hooks already count as installed.
    // The yes/no check does not write; this is the write.
    try { repairWorkspaceHooks(cwd); } catch (e) { log.warn(`  hooks repair skipped: ${(e as Error).message}`); }
    if (!areHooksInstalled('project', cwd)) {
      const installed = installHooks('project', cwd);
      if (!installed.installed) { return; }
      log.gray(isAttachedRoot(cwd)
        ? '  hooks installed for the AutoDev loop only (.autodev/claude-settings.json)'
        : '  hooks installed (Claude + Copilot)');
    }
  } catch (err) {
    log.warn(`  hooks install skipped: ${(err as Error).message}`);
  }
}

/** Fetch credentials from a signed setup URL and apply them to the workspace. */
export async function applySetupUrl(cwd: string, setupUrl: string, opts: BindOpts = {}): Promise<void> {
  log.info(`Fetching credentials from ${redactUrl(setupUrl)}…`);
  const json = await fetchJson<SetupResponse>(setupUrl);
  if (!json.success || !json.data) {
    throw new Error(json.error ?? 'Setup endpoint returned an error');
  }
  const d = json.data;
  if (!d.wsUrl) {
    throw new Error('Setup response did not include a wsUrl');
  }
  assertSettingsParseable(cwd);
  const settings = loadOrDefault(cwd, opts);
  const previousWsUrl = settings.wsUrl;
  settings.wsUrl = d.wsUrl;
  if (d.apiKey)        { settings.serverApiKey  = d.apiKey; }
  if (d.slug)          { settings.webhookSlug   = d.slug; }
  if (d.serverBaseUrl) { settings.serverBaseUrl = d.serverBaseUrl; }
  // Override the parsed values from the wsUrl (in case the server reports a
  // different externally-visible base URL than the WS URL host).
  const parsed = parseWsUrl(d.wsUrl);
  if (parsed && !d.serverBaseUrl) { settings.serverBaseUrl = parsed.serverBaseUrl; }
  // Binding to pixel-office implies we want hook events flowing back AND
  // the agent to auto-start when the IDE opens this workspace.
  settings.hooksEnabled = true;
  bindAutoStartLoop(settings); // never in an attached folder (M6); MCP-only stays off
  if (opts.reenableOfficeMcp) { reenableOfficeMcp(settings, previousWsUrl); }

  saveSettings(cwd, settings);
  // Only this user-initiated fetch may extend the resolve-host allowlist.
  // Office pushes never reach here. A bad origin does not undo the bind.
  recordSetupResolveOrigin(json, opts.resolveHost !== false);
  ensureHooksInstalled(cwd);
  // Apply the resolved persona (chosen in the pixel-office create-agent dialog)
  // to the agent's persistent identity file (SOUL.md) — identity/persona lives
  // there, never in the regenerated PROGRAM.md. Best-effort: never fatal.
  try {
    if (applyPersonaToSoul(cwd, d.persona) && d.persona?.prompt?.trim()) {
      log.gray(`  persona:  ${d.persona.label ?? d.persona.id} → SOUL.md`);
    }
  } catch { /* non-fatal */ }
  // Write the office (pixel-office) MCP server into the provider configs NOW, as
  // part of binding — not lazily on the first loop start. Settings were just
  // saved, so serverApiKey + serverBaseUrl are present and the pixel-office entry
  // passes its (origin && key) guard. Without this, `--setup-url` set up the
  // credential-free built-ins (memory/playwright/…) but left the office MCP
  // unconfigured until something happened to start the loop. Matches what the
  // `autodev connect` command already does.
  try {
    ConfigManager.syncProjectMcpServers(cwd, (m) => logMcpSync(m, opts));
    // Grant the managed MCP tools (permissions.allow) so a copy-paste
    // `claude -p` / MCP-client agent can OPERATE, not just connect — the bind is
    // often the only setup step before the agent runs (no `autodev start`/IDE
    // activation to apply permissions later).
    ConfigManager.applyClaudePermissions(cwd, (m) => log.gray(`  ${m}`));
  } catch (e) {
    log.warn(`MCP config sync skipped: ${(e as Error).message}`);
  }
  log.success(`Connected → ${settings.serverBaseUrl}`);
  log.gray(`  agent:    ${d.agentName ?? d.agentId ?? d.slug}`);
  log.gray(`  endpoint: ${d.slug ?? settings.webhookSlug}`);
  log.gray(`  saved to: ${configWritePath(cwd)}`);
}
