import { CONSENT_KEYS, consentDecided, consentFile, consentIgnored, consentSince, setConsent, type ConsentKey } from '../core/localConsent';
import * as fs from 'fs';
import * as path from 'path';
import { Command } from 'commander';
import { log } from '../logger';
import { AutodevSettings, SETTINGS_DEFAULTS, loadSettingsForRoot, markExplicitSetting, deprecatedSettingWarning, omitDefaultedKeys, readRawSettings, assertSettingsWritable } from '../core/settingsLoader';
import { writeFileSecure } from '../core/secureFile';
import { maskSettingValue, maskSettings, formatSettingValue } from '../core/redactSecrets';
import { coerceSettingValue } from '../core/settingsCoerce';
import { PROVIDERS } from '../providers';
import { loadUserConfig, readUserMcpCredResolveHosts, updateUserConfig, userConfigPath } from '../core/userConfig';
import { HOOK_EVENTS_DEFAULT_MAX_MB } from '../core/hookEventsPrune';
import { CLAUDE_TRANSCRIPT_DAYS } from '../core/providerDiskPrune';
import { RECYCLE_DEFAULTS } from '../providers/grok/recycle';
import { GROK_SESSION_KEEP_DEFAULT, GROK_SESSION_MAX_AGE_DAYS_DEFAULT } from '../providers/grok/sessionRetention';

function configPath(cwd: string): string {
  // Read path: prefer the canonical .autodev/settings.json, fall back to the
  // legacy .vscode/autodev.json if the new file is absent.
  const canonical = path.join(cwd, '.autodev', 'settings.json');
  if (fs.existsSync(canonical)) { return canonical; }
  const legacy = path.join(cwd, '.vscode', 'autodev.json');
  if (fs.existsSync(legacy)) { return legacy; }
  return canonical;
}

function configWritePath(cwd: string): string {
  return path.join(cwd, '.autodev', 'settings.json');
}

function saveSettings(cwd: string, settings: AutodevSettings, setKey?: string): void {
  assertSettingsWritable(cwd);
  const file = configWritePath(cwd);
  const dir  = path.dirname(file);
  if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); }
  // `settings` is a full {...SETTINGS_DEFAULTS, ...raw} dump: don't plant a
  // defaulted resumeSession:false the loop would mistake for explicit — but the
  // key the user is setting right now always counts as present.
  const raw = readRawSettings(cwd);
  if (setKey) { raw[setKey] = (settings as unknown as Record<string, unknown>)[setKey]; }
  omitDefaultedKeys(settings, raw);
  // settings.json holds serverApiKey + the wsUrl token — write owner-only.
  writeFileSecure(file, JSON.stringify(settings, null, 2) + '\n');
}

/** `config set --user` keys: dotted path → schema default (drives coercion). */
const USER_SET_KEYS: Record<string, unknown> = {
  'hookEvents.maxSizeMb': HOOK_EVENTS_DEFAULT_MAX_MB,
  'hookEvents.autoPrune': true,
  // grok process recycle (providers/grok/recycle.ts): 0 disables one limit,
  // enabled=false disables recycling.
  'grokRecycle.enabled': RECYCLE_DEFAULTS.enabled,
  'grokRecycle.maxRssMb': RECYCLE_DEFAULTS.maxRssMb,
  'grokRecycle.maxAgeHours': RECYCLE_DEFAULTS.maxAgeHours,
  'grokRecycle.maxTurns': RECYCLE_DEFAULTS.maxTurns,
  // Mid-turn hard cap on RSS+swap (0 = off; unset = max(2 × maxRssMb, 3500)).
  'grokRecycle.hardMaxMb': RECYCLE_DEFAULTS.hardMaxMb,
  // Stop an idle agent's grok after this many minutes with no turn (0 = off, default).
  'grokRecycle.idleStopMinutes': RECYCLE_DEFAULTS.idleStopMinutes,
  // Let grok upload session traces (full conversations, code included) to xAI.
  // Default false: AutoDev sets GROK_TELEMETRY_TRACE_UPLOAD=false (tracePolicy.ts).
  grokTraceUpload: false,
  // Let claude send error reports / feedback, and opencode share sessions
  // (core/providerTelemetry.ts). Default false.
  claudeTelemetry: false,
  opencodeTelemetry: false,
  // Days an agent's own claude transcripts are kept (core/providerDiskPrune.ts); 0 = never removed.
  claudeTranscriptDays: CLAUDE_TRANSCRIPT_DAYS,
  // Grok session directories this CLI created (providers/grok/sessionRetention.ts).
  // keep 0 = only the session in use. maxAgeDays 0 = no age limit.
  'grokSessions.keep': GROK_SESSION_KEEP_DEFAULT,
  'grokSessions.maxAgeDays': GROK_SESSION_MAX_AGE_DAYS_DEFAULT,
  // PR mode: treat every repository as public (no task trailer, no agent footer).
  prPublicOnly: false,
};

function setUserKey(key: string, value: string): void {
  if (!(key in USER_SET_KEYS)) {
    log.error(`Unknown user key "${key}". Valid: ${Object.keys(USER_SET_KEYS).join(', ')}`);
    process.exit(1);
    return;
  }
  const res = coerceSettingValue(value, USER_SET_KEYS[key]);
  if (!res.ok) { log.error(`Invalid value for "${key}": ${res.error}`); process.exit(1); return; }
  if (key === 'hookEvents.maxSizeMb' && (res.value as number) < 0) { log.error('hookEvents.maxSizeMb must be >= 0 (0 disables pruning)'); process.exit(1); return; }
  if ((key.startsWith('grokRecycle.max') || key === 'grokRecycle.hardMaxMb' || key === 'grokRecycle.idleStopMinutes') && (res.value as number) < 0) { log.error(`${key} must be >= 0 (0 disables that limit)`); process.exit(1); return; }
  if (key === 'claudeTranscriptDays' && (res.value as number) < 0) { log.error('claudeTranscriptDays must be >= 0 (0 keeps them all)'); process.exit(1); return; }
  if ((key === 'grokSessions.keep' || key === 'grokSessions.maxAgeDays') && (!Number.isInteger(res.value) || (res.value as number) < 0)) {
    log.error(`${key} must be an integer >= 0`); process.exit(1); return;
  }
  const [top, sub] = key.split('.');
  if (sub === undefined) {
    if (!updateUserConfig({ [top]: res.value })) { log.error(`Could not update ${userConfigPath()} (unparseable?) — edit it by hand.`); process.exit(1); return; }
    log.success(`Set ${key} = ${String(res.value)} in ${userConfigPath()}`);
    return;
  }
  const cur = loadUserConfigRaw()[top];
  const obj = { ...(cur && typeof cur === 'object' && !Array.isArray(cur) ? cur as Record<string, unknown> : {}), [sub]: res.value };
  if (!updateUserConfig({ [top]: obj })) { log.error(`Could not update ${userConfigPath()} (unparseable?) — edit it by hand.`); process.exit(1); return; }
  log.success(`Set ${key} = ${String(res.value)} in ${userConfigPath()}`);
}

function loadUserConfigRaw(): Record<string, unknown> {
  try {
    const o = JSON.parse(fs.readFileSync(userConfigPath(), 'utf8'));
    return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  } catch { return {}; }
}

const isConsentKey = (k: string): k is ConsentKey => (CONSENT_KEYS as readonly string[]).includes(k);

const CONSENT_SAYS: Record<ConsentKey, { on: string; off: string }> = {
  sessionWake: {
    on: 'On: messages from the office may start turns in your session, with its permissions. Reconnect the office server in it (/mcp) or start a new session.',
    off: 'Off: office messages wait until your session checks for them.',
  },
  officeWorker: {
    on: 'On: a separate claude with permissions bypassed does office tasks here while mcp-operate runs. Takes effect when mcp-operate next starts.',
    off: 'Off: office tasks wait for your session.',
  },
  fileBrowserSecrets: {
    on: 'On: the office file browser may open and download this folder\'s key files (.autodev/settings.json, .env, files holding the agent key). Anyone the office lets browse files can then read the agent key.',
    off: 'Off: the office file browser does not serve files that hold the agent key or .env secrets.',
  },
};

export function configCommand(program: Command): void {
  const cmd = program
    .command('config')
    .description('Read or write workspace configuration (.autodev/settings.json)')
    .argument('[path]', 'Workspace directory (default: cwd)');

  // autodev config [path]  — print all settings. Every token/key/secret-bearing
  // value is masked (wsUrl keeps host + endpoint, its ?token= becomes ***).
  cmd
    .option('--user', 'Print the user config (~/.autodev/config.json) instead, secrets masked')
    .action((workspacePath: string | undefined, opts: { user?: boolean }) => {
      if (opts.user) {
        log.section('⚙  AutoDev User Config');
        log.info(`File: ${userConfigPath()}`);
        log.plain('');
        const masked = maskSettings(loadUserConfig() as Record<string, unknown>);
        for (const [k, v] of Object.entries(masked)) {
          if (v === undefined) { continue; }
          log.plain(`  ${k.padEnd(28)} ${formatSettingValue(v)}`);
        }
        return;
      }
      const cwd      = workspacePath ? path.resolve(workspacePath) : process.cwd();
      const settings = loadSettingsForRoot(cwd);
      log.section('⚙  AutoDev Config');
      log.info(`File: ${configPath(cwd)}`);
      log.plain('');
      for (const [k, v] of Object.entries(settings)) {
        log.plain(`  ${k.padEnd(28)} ${maskSettingValue(k, v)}`);
      }
      log.plain('');
      log.info(`File: ${consentFile()} (your own decisions about this folder)`);
      const ignored = consentIgnored();
      if (ignored) { log.warn(ignored); }
      for (const k of CONSENT_KEYS) { log.plain(`  ${k.padEnd(28)} ${consentSince(cwd, k) ? `true (since ${consentSince(cwd, k)})` : `false${consentDecided(cwd, k) === 'off' ? ' (you turned it off)' : ''}`}`); }
    });

  // autodev config set <key> <value> [path]
  cmd
    .command('set <key> <value> [path]')
    .description('Set a config value (--user: a key in ~/.autodev/config.json, e.g. hookEvents.maxSizeMb)')
    .option('--user', `Write the user config instead. Keys: ${Object.keys(USER_SET_KEYS).join(', ')}`)
    .action((key: string, value: string, workspacePath: string | undefined, sopts: { user?: boolean }) => {
      if (sopts.user) { setUserKey(key, value); return; }
      const cwd = workspacePath ? path.resolve(workspacePath) : process.cwd();
      if (isConsentKey(key)) {
        const on = coerceSettingValue(value, false);
        if (!on.ok) { log.error(`Invalid value for "${key}": ${on.error}`); process.exit(1); return; }
        setConsent(cwd, key, on.value === true);
        log.success(`${CONSENT_SAYS[key][on.value === true ? 'on' : 'off']} Folder: ${cwd}`);
        return;
      }
      const settings = loadSettingsForRoot(cwd);

      if (!(key in SETTINGS_DEFAULTS)) {
        log.error(`Unknown key "${key}". Valid keys: ${[...Object.keys(SETTINGS_DEFAULTS), ...CONSENT_KEYS].join(', ')}`);
        process.exit(1);
      }

      // Coerce by the schema default's type: numbers (NaN rejected), booleans
      // (true/false/1/0/yes/no/on/off), arrays (JSON or comma list), objects (JSON).
      const defaultVal = (SETTINGS_DEFAULTS as unknown as Record<string, unknown>)[key];
      const res = coerceSettingValue(value, defaultVal);
      if (!res.ok) {
        log.error(`Invalid value for "${key}": ${res.error}`);
        process.exit(1);
        return;
      }

      // Provider ids are an enum: reject typos up front (start/resume validate too,
      // but only at run time). fallbackProvider may be '' (disabled).
      if (key === 'provider' || key === 'fallbackProvider') {
        const v = String(res.value).trim();
        res.value = v;
        if (!(v === '' && key === 'fallbackProvider') && !(v in PROVIDERS)) {
          log.error(`Invalid value for "${key}": unknown provider "${v}". Valid: ${Object.keys(PROVIDERS).join(', ')}`);
          process.exit(1);
          return;
        }
      }

      (settings as unknown as Record<string, unknown>)[key] = res.value;
      saveSettings(cwd, settings, key);
      // Record that the USER chose this value, so the loop-start resumeSession
      // migration (and any future defaulted-key heuristics) never overrides it.
      markExplicitSetting(cwd, key);
      const dep = deprecatedSettingWarning(key);
      if (dep) { log.warn(dep); }
      // Never echo a secret back (serverApiKey, wsUrl ?token=, passwords, …).
      log.success(`Set ${key} = ${maskSettingValue(key, res.value)}`);
    });

  // autodev config get <key> [path]
  cmd
    .command('get <key> [path]')
    .description('Get a config value (secrets masked unless --reveal)')
    .option('--reveal', 'Print secret values (tokens, keys, passwords, wsUrl token) unmasked')
    .option('--user', 'Read the key from the user config (~/.autodev/config.json). mcpCredResolveHosts prints [] when unset')
    .action((key: string, workspacePath: string | undefined, opts: { reveal?: boolean; user?: boolean }) => {
      if (opts.user) {
        const raw = loadUserConfigRaw();
        const known = key === 'mcpCredResolveHosts' || Object.prototype.hasOwnProperty.call(raw, key);
        if (!known) { log.error(`Unknown key "${key}"`); process.exit(1); return; }
        const v = key === 'mcpCredResolveHosts' ? readUserMcpCredResolveHosts() : raw[key];
        console.log(opts.reveal ? formatSettingValue(v) : maskSettingValue(key, v));
        return;
      }
      const cwd      = workspacePath ? path.resolve(workspacePath) : process.cwd();
      if (isConsentKey(key)) { const no = consentIgnored(); if (no) { process.stderr.write(`${no}\n`); } console.log(String(consentSince(cwd, key) !== null)); return; }
      const settings = loadSettingsForRoot(cwd);
      if (!(key in settings)) {
        log.error(`Unknown key "${key}"`);
        process.exit(1);
      }
      const v = (settings as unknown as Record<string, unknown>)[key];
      console.log(opts.reveal ? formatSettingValue(v) : maskSettingValue(key, v));
    });
}
