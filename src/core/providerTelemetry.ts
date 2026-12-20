// ---------------------------------------------------------------------------
// Telemetry / upload policy for Claude Code and opencode (CLI 1.10.12). The grok
// equivalent is providers/grok/tracePolicy.ts. AutoDev turns these OFF for the
// processes IT starts; it never edits the tools' own config files.
//
//   claude   (docs: code.claude.com/docs/en/env-vars for the
//             variable names)
//     DISABLE_ERROR_REPORTING, DISABLE_FEEDBACK_COMMAND,
//     CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY. Deliberately NOT DISABLE_TELEMETRY (1.10.13):
//     it stops feature-flag fetching, which Remote Control relies on — no auto-connect,
//     and not available at all on Claude Code < 2.1.283 or with Trusted Devices. Its
//     events carry no code, paths or commands. NOR
//     CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: that blocks Remote Control and updates.
//   opencode (checked on 1.14.22: an auto-share run creates no share)
//     OPENCODE_DISABLE_SHARE. opencode has no usage analytics; its OpenTelemetry
//     export is off unless the user configures it.
//
// Opt in: ~/.autodev/config.json `claudeTelemetry` / `opencodeTelemetry: true`, or
// env AUTODEV_CLAUDE_TELEMETRY / AUTODEV_OPENCODE_TELEMETRY=on. A variable the user
// exported, even as an empty string, is left alone: Claude only looks at whether
// DISABLE_TELEMETRY is non-empty, so empty is how a user says "telemetry on".
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export type TelemetryFamily = 'claude' | 'opencode';

export const TELEMETRY_OFF_ENV: Record<TelemetryFamily, Record<string, string>> = {
  claude: {
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_FEEDBACK_COMMAND: '1',
    CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1',
  },
  opencode: { OPENCODE_DISABLE_SHARE: '1' },
};

const ON = /^(1|on|true|yes|enabled?)$/i;
const OFF = /^(0|off|false|no|disabled?)$/i;

/** Names of the variables WE set (comma list), so they are not taken for the user's. */
export const telemetryMark = (f: TelemetryFamily): string => `AUTODEV_${f.toUpperCase()}_TELEMETRY_INJECTED`;
const overrideVar = (f: TelemetryFamily): string => `AUTODEV_${f.toUpperCase()}_TELEMETRY`;

/** ~/.autodev/config.json, or {} when missing / unparseable. */
export function readUserConfig(): Record<string, unknown> {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.autodev', 'config.json'), 'utf8'));
    return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  } catch { return {}; }
}

/** May `family` send telemetry? PURE. env override > config > default OFF. */
export function telemetryAllowed(family: TelemetryFamily, config: Record<string, unknown>, env: NodeJS.ProcessEnv): boolean {
  const o = String(env[overrideVar(family)] ?? '').trim();
  if (ON.test(o)) { return true; }
  if (OFF.test(o)) { return false; }
  const c = config[`${family}Telemetry`];
  return c === true || (typeof c === 'string' && ON.test(c));
}

/**
 * Apply the policy to `env` IN PLACE: off → set each variable the user has not
 * exported; opted in → drop only the values we set earlier.
 */
export function applyTelemetryEnv(
  family: TelemetryFamily,
  env: NodeJS.ProcessEnv = process.env,
  config: Record<string, unknown> = readUserConfig(),
): { allowed: boolean } {
  const mark = telemetryMark(family);
  const ours = new Set(String(env[mark] ?? '').split(',').filter(Boolean));
  const allowed = telemetryAllowed(family, config, env);
  // Set by an older version (e.g. inherited DISABLE_TELEMETRY), no longer wanted.
  for (const k of ours) { if (!(k in TELEMETRY_OFF_ENV[family])) { delete env[k]; ours.delete(k); } }
  for (const [k, v] of Object.entries(TELEMETRY_OFF_ENV[family])) {
    if (allowed) {
      if (ours.has(k)) { delete env[k]; }
    } else if (env[k] === undefined || ours.has(k)) {
      env[k] = v;
      ours.add(k);
    }
  }
  if (allowed || !ours.size) { delete env[mark]; } else { env[mark] = [...ours].join(','); }
  return { allowed };
}

const _announced = new Set<TelemetryFamily>();

/** applyTelemetryEnv on process.env at every dispatch; logs one line per process. */
export function announceTelemetry(family: TelemetryFamily, log: (m: string) => void): void {
  const { allowed } = applyTelemetryEnv(family);
  if (_announced.has(family)) { return; }
  _announced.add(family);
  const what = family === 'claude' ? 'claude: error reports and feedback uploads' : 'opencode: session sharing';
  log(allowed
    ? `${what} allowed (${family}Telemetry is on)`
    : `${what} off. To allow, run \`autodev config set ${family}Telemetry true --user\``);
}
