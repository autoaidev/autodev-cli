import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PROVIDERS, ProviderId } from '../providers';
import { detectBinOnPath, grokHomeDir, resolveGrokBin } from './binDetect';
import { providerFamily } from './runnerDefaults';

// ---------------------------------------------------------------------------
// providerStatus — the CLI's real provider list (PROVIDERS) enriched with
// "is it usable on THIS machine": installed (launcher on PATH, via binDetect)
// and signed-in (a credential FILE/env var EXISTS). grok is resolved with the
// runner's own resolver (resolveGrokBin: GROK_BIN, $GROK_HOME/bin, ~/.grok/bin,
// PATH), so this never disagrees with what the loop actually spawns. This is what `autodev
// providers --json` emits and what the desktop app's runner picker shows.
//
// SECURITY: auth detection only checks that a credential file EXISTS or an env
// var is non-empty. It never opens, reads, or returns any credential content.
// ---------------------------------------------------------------------------

export type AuthStatus = 'signed-in' | 'signed-out' | 'unknown';

export interface ProviderStatus {
  id: ProviderId;
  label: string;
  family: string;
  /** How it drives: 'ACP loop' | 'TUI' | 'CLI' | 'SDK' | ''. */
  runMode: string;
  /** The launcher binary this runner needs ('' when none). */
  bin: string;
  /** Where that launcher resolved on this machine ('' when not found / none needed). */
  binPath: string;
  installed: boolean;
  auth: AuthStatus;
  /** One line telling the user how to fix a missing install / sign-in. */
  hint: string;
  /** Test/demo-only runners (dummy) — hidden from normal pickers. */
  internal?: boolean;
}

export interface ProviderStatusDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homedir: () => string;
  fileExists: (p: string) => boolean;
  detectBin: (bin: string) => string | null;
}

function defaultDeps(): ProviderStatusDeps {
  return {
    platform: process.platform,
    env: process.env,
    homedir: os.homedir,
    fileExists: (p) => { try { return fs.existsSync(p); } catch { return false; } },
    detectBin: (b) => { try { return detectBinOnPath(b); } catch { return null; } },
  };
}

const BIN_BY_FAMILY: Record<string, string> = {
  claude: 'claude', grok: 'grok', opencode: 'opencode', copilot: 'copilot',
};

const INSTALL_HINT: Record<string, string> = {
  claude: 'Install Claude Code: npm i -g @anthropic-ai/claude-code',
  grok: 'Install the grok CLI (~/.grok/bin/grok or on your PATH), or point GROK_BIN at it',
  opencode: 'Install opencode and make sure it is on your PATH',
  copilot: 'Install the Copilot CLI: npm i -g @github/copilot',
};
const LOGIN_HINT: Record<string, string> = {
  claude: 'Sign in: run `claude` and log in',
  grok: 'Sign in: run `grok login`',
  opencode: 'Sign in: run `opencode auth login`',
  copilot: 'Sign in: run `copilot` and log in',
};

export function runModeOf(id: string): string {
  const s = id.toLowerCase();
  if (s.endsWith('-acp')) { return 'ACP loop'; }
  if (s.endsWith('-tui')) { return 'TUI'; }
  if (s.endsWith('-cli')) { return 'CLI'; }
  if (s.endsWith('-sdk')) { return 'SDK'; }
  return '';
}

const hasEnv = (env: NodeJS.ProcessEnv, ...names: string[]): boolean =>
  names.some((n) => typeof env[n] === 'string' && env[n]!.trim() !== '');

/** Existence-only sign-in probe per family. */
export function detectAuth(family: string, deps: Partial<ProviderStatusDeps> = {}): AuthStatus {
  const d = { ...defaultDeps(), ...deps };
  const home = d.homedir();
  switch (family) {
    case 'claude':
      if (hasEnv(d.env, 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN')) { return 'signed-in'; }
      if (d.fileExists(path.join(home, '.claude', '.credentials.json'))) { return 'signed-in'; }
      // macOS keeps the Claude login in the Keychain — a missing file proves nothing.
      return d.platform === 'darwin' ? 'unknown' : 'signed-out';
    case 'grok':
      if (hasEnv(d.env, 'XAI_API_KEY', 'GROK_API_KEY')) { return 'signed-in'; }
      // Same dir the grok runner reads its token from ($GROK_HOME, else ~/.grok).
      return d.fileExists(path.join(grokHomeDir(d.env, () => home), 'auth.json')) ? 'signed-in' : 'signed-out';
    case 'opencode': {
      const data = d.env.XDG_DATA_HOME && d.env.XDG_DATA_HOME.trim()
        ? d.env.XDG_DATA_HOME : path.join(home, '.local', 'share');
      if (d.fileExists(path.join(data, 'opencode', 'auth.json'))) { return 'signed-in'; }
      // opencode also runs keyless against local/env-configured models (ollama, OPENAI_*).
      return 'unknown';
    }
    case 'copilot':
      if (hasEnv(d.env, 'COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN')) { return 'signed-in'; }
      // The Copilot login lives in the OS keychain — can't be checked without reading it.
      return 'unknown';
    case 'dummy':
      return 'signed-in';
    default:
      return 'unknown';
  }
}

/** Every provider the CLI knows, in PROVIDERS order, with machine status. */
export function listProviderStatus(deps: Partial<ProviderStatusDeps> = {}): ProviderStatus[] {
  const d = { ...defaultDeps(), ...deps };
  const binCache = new Map<string, string | null>();
  const resolveBin = (family: string, bin: string): string | null => {
    if (!binCache.has(family)) {
      const hit = family === 'grok'
        ? resolveGrokBin({
          platform: d.platform, env: d.env, homedir: d.homedir, fileExists: d.fileExists,
          detectOnPath: d.detectBin,
        }, { searchPath: true }).path
        : d.detectBin(bin);
      binCache.set(family, hit);
    }
    return binCache.get(family)!;
  };
  return (Object.keys(PROVIDERS) as ProviderId[]).map((id) => {
    const family = providerFamily(id);
    const bin = BIN_BY_FAMILY[family] ?? '';
    const binPath = bin ? resolveBin(family, bin) : null;
    const isInstalled = !bin || !!binPath;
    const auth = detectAuth(family, d);
    const hint = !isInstalled ? (INSTALL_HINT[family] ?? `Install ${bin}`)
      : auth === 'signed-out' ? (LOGIN_HINT[family] ?? '')
      : '';
    const row: ProviderStatus = {
      id, label: PROVIDERS[id].label, family, runMode: runModeOf(id), bin,
      binPath: binPath ?? '', installed: isInstalled, auth, hint,
    };
    if (id === 'dummy') { row.internal = true; }
    return row;
  });
}
