import * as fs from 'fs';
import * as path from 'path';
import { Command } from 'commander';
import { log } from '../logger';
import { AutodevSettings, SETTINGS_DEFAULTS, loadSettingsForRoot } from '../core/settingsLoader';
import { writeFileSecure } from '../core/secureFile';
import { maskSettingValue, maskSettings, formatSettingValue } from '../core/redactSecrets';
import { coerceSettingValue } from '../core/settingsCoerce';
import { loadUserConfig, userConfigPath } from '../core/userConfig';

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

function saveSettings(cwd: string, settings: AutodevSettings): void {
  const file = configWritePath(cwd);
  const dir  = path.dirname(file);
  if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); }
  // settings.json holds serverApiKey + the wsUrl token — write owner-only.
  writeFileSecure(file, JSON.stringify(settings, null, 2) + '\n');
}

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
    });

  // autodev config set <key> <value> [path]
  cmd
    .command('set <key> <value> [path]')
    .description('Set a config value')
    .action((key: string, value: string, workspacePath: string | undefined) => {
      const cwd = workspacePath ? path.resolve(workspacePath) : process.cwd();
      const settings = loadSettingsForRoot(cwd);

      if (!(key in SETTINGS_DEFAULTS)) {
        log.error(`Unknown key "${key}". Valid keys: ${Object.keys(SETTINGS_DEFAULTS).join(', ')}`);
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

      (settings as unknown as Record<string, unknown>)[key] = res.value;
      saveSettings(cwd, settings);
      // Never echo a secret back (serverApiKey, wsUrl ?token=, passwords, …).
      log.success(`Set ${key} = ${maskSettingValue(key, res.value)}`);
    });

  // autodev config get <key> [path]
  cmd
    .command('get <key> [path]')
    .description('Get a config value (secrets masked unless --reveal)')
    .option('--reveal', 'Print secret values (tokens, keys, passwords, wsUrl token) unmasked')
    .action((key: string, workspacePath: string | undefined, opts: { reveal?: boolean }) => {
      const cwd      = workspacePath ? path.resolve(workspacePath) : process.cwd();
      const settings = loadSettingsForRoot(cwd);
      if (!(key in settings)) {
        log.error(`Unknown key "${key}"`);
        process.exit(1);
      }
      const v = (settings as unknown as Record<string, unknown>)[key];
      console.log(opts.reveal ? formatSettingValue(v) : maskSettingValue(key, v));
    });
}
