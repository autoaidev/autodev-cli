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
export interface ForwardFile {
  local: string;
  remote: string;
  /** Sanitised bytes to send instead of the raw file (refresh tokens stripped). */
  content?: Buffer;
}

/**
 * OAuth logins whose refresh token ROTATES on use (Claude, Grok): if the VM ever
 * refreshed with a forwarded refresh token, the user's LOCAL login would be
 * invalidated. So only the short-lived access token travels — never the refresh
 * token — and only when it outlives the run's time limit. Returns the
 * sanitised JSON, or a human reason it can't be forwarded.
 */
export function accessOnlyLogin(provider: RemoteProvider, raw: string, minValidMinutes: number, now = Date.now()): { content: Buffer } | { reason: string } {
  let o: Record<string, unknown>;
  try { o = JSON.parse(raw) as Record<string, unknown>; } catch { return { reason: 'the login file is not valid JSON' }; }
  const minMs = now + Math.max(0, minValidMinutes) * 60_000;
  const tooShort = (expMs: number) => {
    const left = Math.floor((expMs - now) / 60_000);
    return { reason: left > 0 ? `its access token expires in ${left} min, before the run's ${minValidMinutes} min limit (use it locally once to refresh it)` : 'its access token has expired (use it locally once to refresh it)' };
  };
  if (provider === 'claude') {
    const oauth = o['claudeAiOauth'] as Record<string, unknown> | undefined;
    if (!oauth || typeof oauth['accessToken'] !== 'string') { return { reason: 'no claudeAiOauth access token in it' }; }
    const exp = Number(oauth['expiresAt']);
    if (!Number.isFinite(exp) || exp < minMs) { return tooShort(Number.isFinite(exp) ? exp : 0); }
    const { refreshToken: _r, refreshTokenExpiresAt: _re, ...rest } = oauth;
    return { content: Buffer.from(JSON.stringify({ ...o, claudeAiOauth: rest })) };
  }
  if (provider === 'grok') {
    const out: Record<string, unknown> = {};
    let usable = 0;
    let latest = 0;
    for (const [k, v] of Object.entries(o)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) { continue; }
      const e = v as Record<string, unknown>;
      const exp = Date.parse(String(e['expires_at'] ?? ''));
      latest = Math.max(latest, Number.isFinite(exp) ? exp : 0);
      if (typeof e['key'] !== 'string' || !Number.isFinite(exp) || exp < minMs) { continue; }
      const { refresh_token: _r, ...rest } = e;
      out[k] = rest;
      usable++;
    }
    if (!usable) { return latest ? tooShort(latest) : { reason: 'no usable access token in it' }; }
    return { content: Buffer.from(JSON.stringify(out)) };
  }
  return { content: Buffer.from(raw) };
}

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

export async function gatherLocalCredentials(provider: RemoteProvider, opts: { managed?: boolean; home?: string; minValidMinutes?: number } = {}): Promise<LocalCredentials> {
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
    if (isFile(primary) && (provider === 'claude' || provider === 'grok')) {
      // Rotating-refresh OAuth logins: access token only (see accessOnlyLogin).
      const res = accessOnlyLogin(provider, fs.readFileSync(primary, 'utf8'), opts.minValidMinutes ?? 0);
      if ('reason' in res) {
        notes.push(`local ${providerLabel(provider)} login not forwarded: ${res.reason} — using your Pixel Office saved connection`);
      } else {
        providerFiles.push({ local: primary, remote: files[0], content: res.content });
      }
    } else if (isFile(primary)) {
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

// ── git author on the VM ──────────────────────────────────────────────────────

export const DEFAULT_AUTHOR_NAME = 'AutoDev Agent';
export const DEFAULT_AUTHOR_EMAIL = 'autodev-agent@users.noreply.github.com';

export interface GitAuthor { name: string; email: string; source: 'local' | 'default' }

/**
 * The identity a remote run's commits carry: the user's local git identity when
 * both parts are set and sane, else the AutoDev default (never the VM image's
 * baked-in global identity). Pure.
 */
export function pickGitAuthor(localName: string | null | undefined, localEmail: string | null | undefined): GitAuthor {
  // eslint-disable-next-line no-control-regex
  const name = String(localName ?? '').replace(/[\x00-\x1f\x7f<>]/g, '').trim().slice(0, 100);
  const email = String(localEmail ?? '').trim();
  const emailOk = email.length <= 200 && /^[^\s<>@"]+@[^\s<>@"]+$/.test(email);
  if (name && emailOk) { return { name, email, source: 'local' }; }
  return { name: DEFAULT_AUTHOR_NAME, email: DEFAULT_AUTHOR_EMAIL, source: 'default' };
}

/** `git config user.name` / `user.email` as resolved in `cwd` (repo, global, system). */
export async function localGitAuthor(cwd: string): Promise<GitAuthor> {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const n = await runProc('git', ['config', '--get', 'user.name'], { cwd, env, timeoutMs: 10_000 });
  const e = await runProc('git', ['config', '--get', 'user.email'], { cwd, env, timeoutMs: 10_000 });
  return pickGitAuthor(n.code === 0 ? n.stdout : '', e.code === 0 ? e.stdout : '');
}

/** Credential kinds that need the user's OK before they leave this machine. */
export function consentKinds(c: LocalCredentials): string[] {
  return [...(c.github ? ['github'] : []), ...(c.providerFiles.length ? [c.provider] : [])];
}
