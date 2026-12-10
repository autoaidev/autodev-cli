import * as path from 'path';
import { ProviderId, PROVIDERS } from '../providers';
import { loadUserConfig, UserConfig } from './userConfig';

// ---------------------------------------------------------------------------
// Global default runner (provider) + model — ONE place that decides which
// runner/model an agent launches with when it has none of its own.
//
// Precedence (highest first), identical for `autodev start`, `autodev office`
// and the desktop app (which mirrors its Settings into ~/.autodev/config.json):
//
//   provider:  explicit `-p` flag
//            > the agent's own provider (workspace .autodev/settings.json
//              `provider` for `start`; the office character's provider for
//              `office`)
//            > user default  (config.json `defaultProvider`)
//            > built-in      ('claude-tui' for start, 'claude-cli' for office —
//                             unchanged from before this setting existed)
//
//   model:     explicit `--model` flag (only for the flag's runner family)
//            > the agent's own model (workspace `<family>Model`, e.g. grokModel)
//            > user default  (config.json `defaultModels[family]`, or
//                             `defaultModel` when family == defaultProvider's)
//            > ''            (the runner's own default — today's behaviour)
//
// With nothing set in config.json every resolution returns exactly what the CLI
// did before (the built-in provider, the workspace model or none).
// ---------------------------------------------------------------------------

/** Per-family model settings key (mirrors the app's MODEL_KEY map). */
export const MODEL_KEY_BY_FAMILY = {
  claude: 'claudeModel',
  grok: 'grokModel',
  opencode: 'opencodeModel',
  copilot: 'copilotModel',
  dummy: 'dummyModel',
} as const;
export type ModelKey = typeof MODEL_KEY_BY_FAMILY[keyof typeof MODEL_KEY_BY_FAMILY];

/** `grok-acp` → `grok`, `claude` → `claude`. Lower-cased; '' for empty input. */
export function providerFamily(id?: string | null): string {
  return String(id ?? '').trim().toLowerCase().split('-')[0];
}

/** The `.autodev/settings.json` model key for a provider id / family, or undefined. */
export function modelKeyForProvider(id?: string | null): ModelKey | undefined {
  const fam = providerFamily(id) as keyof typeof MODEL_KEY_BY_FAMILY;
  return Object.prototype.hasOwnProperty.call(MODEL_KEY_BY_FAMILY, fam) ? MODEL_KEY_BY_FAMILY[fam] : undefined;
}

/** True for a concrete provider id the CLI accepts (`-p grok-acp`), false for a bare family. */
export function isProviderId(id: unknown): id is ProviderId {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(PROVIDERS, id);
}

/** The user's normalized defaults from ~/.autodev/config.json. */
export interface RunnerDefaults {
  /** Valid provider id, or undefined (unset / unknown value — ignored, never fatal). */
  provider?: ProviderId;
  /** Per-family default model ids (non-empty values only). */
  models: Record<string, string>;
}

/** Normalize config.json's defaultProvider / defaultModel / defaultModels. */
export function runnerDefaultsFromConfig(cfg: UserConfig | undefined | null): RunnerDefaults {
  const c = cfg ?? {};
  const rawProvider = typeof c.defaultProvider === 'string' ? c.defaultProvider.trim() : '';
  const provider = isProviderId(rawProvider) ? rawProvider : undefined;
  const models: Record<string, string> = {};
  if (c.defaultModels && typeof c.defaultModels === 'object') {
    for (const [fam, v] of Object.entries(c.defaultModels)) {
      if (typeof v === 'string' && v.trim()) { models[fam.trim().toLowerCase()] = v.trim(); }
    }
  }
  // `defaultModel` is shorthand for the default runner's family; an explicit
  // per-family entry for that family wins.
  const shorthand = typeof c.defaultModel === 'string' ? c.defaultModel.trim() : '';
  if (provider && shorthand && !models[providerFamily(provider)]) {
    models[providerFamily(provider)] = shorthand;
  }
  return { provider, models };
}

export type ProviderSource = 'flag' | 'agent' | 'user-default' | 'built-in';
export type ModelSource = 'flag' | 'agent' | 'user-default' | 'runner-default';

/**
 * Pick the provider. Each candidate is used only when it is a VALID provider id;
 * callers normalize family names (`grok` → `grok-tui`) before passing `agent`.
 */
export function resolveRunnerProvider(i: {
  flag?: string | null;
  agent?: string | null;
  user?: string | null;
  builtIn: ProviderId;
}): { provider: ProviderId; source: ProviderSource } {
  if (isProviderId(i.flag)) { return { provider: i.flag, source: 'flag' }; }
  if (isProviderId(i.agent)) { return { provider: i.agent, source: 'agent' }; }
  if (isProviderId(i.user)) { return { provider: i.user, source: 'user-default' }; }
  return { provider: i.builtIn, source: 'built-in' };
}

/**
 * Pick the model for `provider`. `flagFamily` scopes the flag: a `--model` given
 * for one runner family never leaks onto another (e.g. a rate-limit fallback
 * from grok to opencode keeps opencode's own model).
 */
export function resolveRunnerModel(i: {
  provider: string;
  flag?: string | null;
  flagFamily?: string | null;
  agent?: string | null;
  userModels?: Record<string, string> | null;
}): { model: string; source: ModelSource } {
  const fam = providerFamily(i.provider);
  const flag = String(i.flag ?? '').trim();
  const flagApplies = flag && (!i.flagFamily || providerFamily(i.flagFamily) === fam);
  if (flagApplies) { return { model: flag, source: 'flag' }; }
  const agent = String(i.agent ?? '').trim();
  if (agent) { return { model: agent, source: 'agent' }; }
  const user = String(i.userModels?.[fam] ?? '').trim();
  if (user) { return { model: user, source: 'user-default' }; }
  return { model: '', source: 'runner-default' };
}

// ---------------------------------------------------------------------------
// Runtime overlay — how the resolved model reaches the provider.
//
// Providers read the model from the settings object the dispatcher loads from
// disk every turn (`req.settings.grokModel`, …). `autodev start` REGISTERS its
// workspace root here; the dispatcher/taskLoop then call applyRuntimeModel() on
// their freshly-loaded copy. Nothing is written to .autodev/settings.json, so a
// default never hardens into a per-agent setting, and a later change of the
// default applies on the next turn. Roots that were never registered (the VS
// Code extension, `autodev send`, tests) are untouched — byte-for-byte the old
// behaviour.
// ---------------------------------------------------------------------------

interface RuntimeEntry {
  flagModel?: string;
  flagFamily?: string;
  useUserDefaults: boolean;
}
const _runtime = new Map<string, RuntimeEntry>();
let _loadCfg: () => UserConfig = loadUserConfig;

const keyOf = (root: string): string => path.resolve(root);

/** Register a workspace root for runtime model resolution (called by `autodev start`). */
export function registerRuntimeModel(root: string, opts: { flagModel?: string; flagProvider?: string; useUserDefaults?: boolean } = {}): void {
  const flag = String(opts.flagModel ?? '').trim();
  _runtime.set(keyOf(root), {
    flagModel: flag || undefined,
    flagFamily: flag ? providerFamily(opts.flagProvider) || undefined : undefined,
    useUserDefaults: opts.useUserDefaults !== false,
  });
}

/** Forget a registered root (tests / loop teardown). */
export function clearRuntimeModel(root?: string): void {
  if (root === undefined) { _runtime.clear(); } else { _runtime.delete(keyOf(root)); }
}

/** Test seam: swap the config loader (restore with no argument). */
export function __setUserConfigLoaderForTest(fn?: () => UserConfig): void {
  _loadCfg = fn ?? loadUserConfig;
}

/**
 * Fill the effective model for `providerId` into an in-memory settings object
 * loaded for `root`. Returns the resolution, or null when the root isn't
 * registered / the provider has no model key. Mutates ONLY the passed copy.
 */
export function applyRuntimeModel(settings: object, providerId: string | undefined, root: string | undefined): { model: string; source: ModelSource } | null {
  if (!root) { return null; }
  const entry = _runtime.get(keyOf(root));
  if (!entry) { return null; }
  const key = modelKeyForProvider(providerId);
  if (!key) { return null; }
  const s = settings as Record<string, unknown>;
  let userModels: Record<string, string> = {};
  if (entry.useUserDefaults) {
    try { userModels = runnerDefaultsFromConfig(_loadCfg()).models; } catch { /* unreadable → none */ }
  }
  const r = resolveRunnerModel({
    provider: String(providerId),
    flag: entry.flagModel,
    flagFamily: entry.flagFamily,
    agent: typeof s[key] === 'string' ? (s[key] as string) : '',
    userModels,
  });
  s[key] = r.model;
  return r;
}
