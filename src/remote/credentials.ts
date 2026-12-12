import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runProc } from './proc';

// ---------------------------------------------------------------------------
// The user's LOCAL logins a remote run can carry to its VM (pixel-office
// REMOTE-PR-WORKFLOW §10 step 4): the `gh` token (push + PR as the user), the
// provider's login file, and the non-secret default runner/model from
// ~/.autodev/config.json. Values stay in memory / on disk here and only ever
// leave over SSH stdin — never argv, logs or the office API.
// ---------------------------------------------------------------------------

export type RemoteProvider = 'claude' | 'grok' | 'opencode' | 'copilot';
export const REMOTE_PROVIDERS: readonly RemoteProvider[] = ['claude', 'grok', 'opencode', 'copilot'];

/** `claude-tui` / `grok-acp` / `opencode-cli` / `copilot-sdk` / `claude` … → family, or null. */
export function providerFamily(p: string | undefined | null): RemoteProvider | null {
  const s = String(p || '').trim().toLowerCase();
  if (!s) { return null; }
  for (const f of REMOTE_PROVIDERS) { if (s === f || s.startsWith(`${f}-`)) { return f; } }
  return null;
}

/** A local file forwarded to the VM; `remote` is relative to the VM user's $HOME. */
export interface ForwardFile { local: string; remote: string }

/** Login files per provider family, relative to $HOME (same place on the VM). */
export const PROVIDER_FILES: Record<RemoteProvider, string[]> = {
  claude: ['.claude/.credentials.json'],
  grok: ['.grok/auth.json'],
  opencode: ['.local/share/opencode/auth.json', '.config/opencode/opencode.json'],
  copilot: [],
};

/** ~/.autodev/config.json keys that may travel (the user's default runner / model — no secrets). */
export const CONFIG_WHITELIST = ['defaultProvider', 'defaultModel', 'defaultModels'] as const;

export interface LocalCredentials {
  github: { token: string; login: string | null } | null;
  provider: RemoteProvider;
  providerFiles: ForwardFile[];
  /** Whitelisted ~/.autodev/config.json keys, or null when none are set. */
  defaults: Record<string, unknown> | null;
  /** Human notes for what falls back to the Pixel Office saved connection. */
  notes: string[];
}

const PROVIDER_LABEL: Record<RemoteProvider, string> = { claude: 'Claude', grok: 'Grok', opencode: 'opencode', copilot: 'Copilot' };
export function providerLabel(p: RemoteProvider): string { return PROVIDER_LABEL[p]; }

function readDefaults(home: string): Record<string, unknown> | null {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(home, '.autodev', 'config.json'), 'utf8')) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of CONFIG_WHITELIST) {
      const v = o?.[k];
      if (typeof v === 'string' && v.trim()) { out[k] = v.trim(); }
      else if (k === 'defaultModels' && v && typeof v === 'object' && !Array.isArray(v)) {
        const m: Record<string, string> = {};
        for (const [fk, fv] of Object.entries(v as Record<string, unknown>)) { if (typeof fv === 'string' && fv.trim()) { m[fk] = fv.trim(); } }
        if (Object.keys(m).length) { out[k] = m; }
      }
    }
    return Object.keys(out).length ? out : null;
  } catch { return null; }
}

/** `gh auth token` + login. Token captured from stdout only, never logged. */
export async function localGithubLogin(): Promise<{ token: string; login: string | null } | null> {
  const env = { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' };
  const t = await runProc('gh', ['auth', 'token'], { env, timeoutMs: 15_000 });
  const token = t.code === 0 ? t.stdout.trim() : '';
  if (!token || /\s/.test(token)) { return null; }
  const u = await runProc('gh', ['api', 'user', '--jq', '.login'], { env, timeoutMs: 15_000 });
  const login = u.code === 0 && /^[A-Za-z0-9-]{1,39}$/.test(u.stdout.trim()) ? u.stdout.trim() : null;
  return { token, login };
}

export async function gatherLocalCredentials(provider: RemoteProvider, opts: { managed?: boolean; home?: string } = {}): Promise<LocalCredentials> {
  const home = opts.home ?? os.homedir();
  const notes: string[] = [];
  const defaults = readDefaults(home);
  if (opts.managed) {
    notes.push('--managed-creds: using your Pixel Office saved GitHub and provider connections');
    return { github: null, provider, providerFiles: [], defaults, notes };
  }
  const github = await localGithubLogin();
  if (!github) { notes.push('no local GitHub login (gh auth token) — using your Pixel Office saved GitHub connection'); }
  const providerFiles: ForwardFile[] = [];
  const files = PROVIDER_FILES[provider];
  if (!files.length) {
    notes.push(`${providerLabel(provider)} logins are not forwarded — using your Pixel Office saved connection`);
  } else {
    // The first file is the login itself; the rest only travel with it.
    const primary = path.join(home, files[0]);
    if (isFile(primary)) {
      for (const rel of files) {
        const local = path.join(home, rel);
        if (isFile(local)) { providerFiles.push({ local, remote: rel }); }
      }
    } else {
      notes.push(`no local ${providerLabel(provider)} login (~/${files[0]}) — using your Pixel Office saved connection`);
    }
  }
  return { github, provider, providerFiles, defaults, notes };
}

function isFile(p: string): boolean {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}
