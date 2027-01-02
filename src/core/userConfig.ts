import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import { writeFileSecure } from './secureFile';

// ---------------------------------------------------------------------------
// User-level login config — ~/.autodev/config.json (mode 0600).
//
// `autodev login` mints/stores a pixel-office `pat_` personal-access token here
// so `autodev office <slug>` works with no --url/--token afterwards. This file
// carries a live secret, so it is ALWAYS written owner-only via writeFileSecure.
// ---------------------------------------------------------------------------

/** Default pixel-office server used when the user passes no --url. */
export const DEFAULT_BASE_URL = 'https://app.pixeloffice.org';

export interface UserConfig {
  /** Pixel-office base URL (no trailing slash), e.g. https://app.pixeloffice.org */
  baseUrl?: string;
  /** Personal-access token (pat_…) minted by `autodev login`. */
  token?: string;
  /**
   * Absolute folder under which office workspaces live (<root>/<office-slug>).
   * Written by the desktop app's "workspace root" setting; read-only here.
   */
  workspaceRoot?: string;
  /**
   * Older absolute roots that still hold offices (app "only use the new folder
   * for new agents"). Existing offices stay there; read-only here.
   */
  workspaceLegacyRoots?: string[];
  /**
   * Global default runner (provider id, e.g. `grok-acp`) for agents that have no
   * provider of their own. Written by the desktop app's "Default runner & model"
   * setting or `autodev defaults --provider`. Precedence: explicit `-p` flag >
   * the agent's own provider > this > built-in. See core/runnerDefaults.ts.
   */
  defaultProvider?: string;
  /**
   * Default model for `defaultProvider`'s family (shorthand). '' / absent = the
   * runner's own default. A non-empty `defaultModels[family]` wins over this.
   */
  defaultModel?: string;
  /** Per-family default model ids (`{ grok: 'grok-4', claude: 'opus' }`). */
  defaultModels?: Record<string, string>;
  /**
   * hooks-events*.jsonl size cap (core/hookEventsPrune): `maxSizeMb` (default
   * 50; 0 disables) and `autoPrune` (default true). Read there, not here.
   */
  hookEvents?: { maxSizeMb?: number; autoPrune?: boolean };
  /**
   * grok backend recycle limits (providers/grok/recycle): `enabled` (default
   * true), `maxRssMb` (1500), `maxAgeHours` (6), `maxTurns` (150); 0 disables a
   * single limit. Read there, not here.
   */
  grokRecycle?: { enabled?: boolean; maxRssMb?: number; maxAgeHours?: number; maxTurns?: number; hardMaxMb?: number; idleStopMinutes?: number };
  /**
   * Grok session directories this CLI created (providers/grok/sessionRetention).
   * `keep` (default 5) is the newest sessions kept per workspace besides the one
   * in use; `maxAgeDays` (default 14) drops older ones. `0` keep = in-use only;
   * `0` days = no age limit. Read there, not here.
   */
  grokSessions?: { keep?: number; maxAgeDays?: number };
  /**
   * When true, PR mode uses the public-repository rules for every workspace.
   * `autodev config set --user prPublicOnly true`. `AUTODEV_PR_PUBLIC` still wins.
   */
  prPublicOnly?: boolean;
  /**
   * Hosts that may resolve `{"$cred"}` placeholders, for every workspace on
   * this machine. `connect` appends a valid `credentials.resolve_origin` from
   * a signed setup payload. A remote push cannot write this list. Entries are
   * origins (`https://host:443`) or hostnames you added by hand.
   */
  mcpCredResolveHosts?: string[];
}

/** String entries of a user-level resolve-host list. Drops anything else. */
export function mcpCredResolveHostsFrom(value: unknown): string[] {
  if (!Array.isArray(value)) { return []; }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') { continue; }
    const t = item.trim();
    if (!t || t.length > 2048 || t.includes('\0')) { continue; }
    out.push(t);
  }
  return out;
}

/** User-level resolve-host list (`~/.autodev/config.json`). Empty when unset. */
export function readUserMcpCredResolveHosts(): string[] {
  try {
    const raw = JSON.parse(fs.readFileSync(userConfigPath(), 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return []; }
    return mcpCredResolveHostsFrom((raw as Record<string, unknown>).mcpCredResolveHosts);
  } catch {
    return [];
  }
}

/** Absolute path to the user login config (~/.autodev/config.json). */
export function userConfigPath(): string {
  return path.join(os.homedir(), '.autodev', 'config.json');
}

/** Load the stored login config; returns {} if none/invalid. */
export function loadUserConfig(): UserConfig {
  try {
    const raw = fs.readFileSync(userConfigPath(), 'utf8');
    const obj = JSON.parse(raw) as UserConfig;
    if (obj && typeof obj === 'object') {
      return {
        baseUrl: typeof obj.baseUrl === 'string' ? obj.baseUrl.replace(/\/+$/, '') : undefined,
        token: typeof obj.token === 'string' ? obj.token : undefined,
        workspaceRoot: typeof obj.workspaceRoot === 'string' ? obj.workspaceRoot : undefined,
        workspaceLegacyRoots: Array.isArray(obj.workspaceLegacyRoots)
          ? obj.workspaceLegacyRoots.filter((r): r is string => typeof r === 'string')
          : undefined,
        defaultProvider: typeof obj.defaultProvider === 'string' && obj.defaultProvider.trim()
          ? obj.defaultProvider.trim() : undefined,
        defaultModel: typeof obj.defaultModel === 'string' && obj.defaultModel.trim()
          ? obj.defaultModel.trim() : undefined,
        defaultModels: cleanModelMap(obj.defaultModels),
        hookEvents: obj.hookEvents && typeof obj.hookEvents === 'object' && !Array.isArray(obj.hookEvents)
          ? obj.hookEvents : undefined,
        grokRecycle: obj.grokRecycle && typeof obj.grokRecycle === 'object' && !Array.isArray(obj.grokRecycle)
          ? obj.grokRecycle : undefined,
        grokSessions: cleanGrokSessions(obj.grokSessions),
        prPublicOnly: typeof obj.prPublicOnly === 'boolean' ? obj.prPublicOnly : undefined,
        mcpCredResolveHosts: (() => {
          const hosts = mcpCredResolveHostsFrom(obj.mcpCredResolveHosts);
          return hosts.length ? hosts : undefined;
        })(),
      };
    }
  } catch { /* missing / unreadable / bad JSON → treat as unconfigured */ }
  return {};
}

/** Integer >= 0 fields of `grokSessions`. Undefined when neither is set. */
function cleanGrokSessions(v: unknown): { keep?: number; maxAgeDays?: number } | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) { return undefined; }
  const g = v as Record<string, unknown>;
  const out: { keep?: number; maxAgeDays?: number } = {};
  for (const k of ['keep', 'maxAgeDays'] as const) {
    const n = g[k];
    if (typeof n === 'number' && Number.isInteger(n) && n >= 0) { out[k] = n; }
  }
  return out.keep !== undefined || out.maxAgeDays !== undefined ? out : undefined;
}

/** Keep only non-empty string entries of a `{ family: modelId }` map; undefined when empty. */
function cleanModelMap(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) { return undefined; }
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === 'string' && val.trim()) { out[k.trim().toLowerCase()] = val.trim(); }
  }
  return Object.keys(out).length ? out : undefined;
}

/** Persist the login config owner-only (0600). Never logged. */
export function saveUserConfig(cfg: UserConfig): void {
  const file = userConfigPath();
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); }
  // Keep keys other writers own (e.g. the desktop app's `workspaceRoot`) so an
  // `autodev login` doesn't silently wipe them.
  let existing: Record<string, unknown> = {};
  try {
    const prev = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (prev && typeof prev === 'object' && !Array.isArray(prev)) { existing = prev; }
  } catch { /* none / unreadable */ }
  const clean: Record<string, unknown> = {
    ...existing,
    baseUrl: cfg.baseUrl ? cfg.baseUrl.replace(/\/+$/, '') : undefined,
    token: cfg.token,
  };
  if (cfg.workspaceRoot !== undefined) { clean.workspaceRoot = cfg.workspaceRoot; }
  if (cfg.workspaceLegacyRoots !== undefined) { clean.workspaceLegacyRoots = cfg.workspaceLegacyRoots; }
  writeFileSecure(file, JSON.stringify(clean, null, 2) + '\n');
}

/**
 * Merge-write ONLY the given keys into ~/.autodev/config.json, preserving every
 * other key (login token, the app's workspaceRoot, …) — the saveUserConfig
 * key-preserving pattern, but without touching baseUrl/token. A value of
 * `undefined`, `''` or an empty object REMOVES that key. Refuses (returns false)
 * to rewrite a file it cannot parse, so a corrupt config never loses the login.
 * Owner-only (0600) via writeFileSecure.
 */
export function updateUserConfig(patch: Record<string, unknown>, file: string = userConfigPath()): boolean {
  let obj: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    try {
      const prev = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!prev || typeof prev !== 'object' || Array.isArray(prev)) { return false; }
      obj = prev as Record<string, unknown>;
    } catch { return false; }
  }
  for (const [k, v] of Object.entries(patch)) {
    const empty = v === undefined || v === null || v === ''
      || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0);
    if (empty) { delete obj[k]; } else { obj[k] = v; }
  }
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); }
  writeFileSecure(file, JSON.stringify(obj, null, 2) + '\n');
  return true;
}
