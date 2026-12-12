import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { writeFileSecure } from '../core/secureFile';
import { loadUserConfig } from '../core/userConfig';
import { loadSettingsForRoot } from '../core/settingsLoader';

// ---------------------------------------------------------------------------
// ~/.autodev/remote.json (0600) — what `autodev remote run` / `start --remote`
// needs to talk to pixel-office: {url, token, defaultOffice?, consent?}.
// `autodev login` writes url + token; `autodev logout` deletes the file.
// `consent` records the credential kinds (github, claude, grok, opencode) the
// user already agreed to forward to a remote VM, so the y/N prompt appears
// once per kind. The token is never printed.
// ---------------------------------------------------------------------------

export interface RemoteConfig {
  url?: string;
  token?: string;
  defaultOffice?: string;
  consent?: Record<string, boolean>;
}

export function remoteConfigPath(): string {
  return path.join(os.homedir(), '.autodev', 'remote.json');
}

export function loadRemoteConfig(): RemoteConfig {
  try {
    const o = JSON.parse(fs.readFileSync(remoteConfigPath(), 'utf8')) as Record<string, unknown>;
    if (!o || typeof o !== 'object' || Array.isArray(o)) { return {}; }
    const consent: Record<string, boolean> = {};
    if (o['consent'] && typeof o['consent'] === 'object' && !Array.isArray(o['consent'])) {
      for (const [k, v] of Object.entries(o['consent'] as Record<string, unknown>)) { if (v === true) { consent[k] = true; } }
    }
    const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    return {
      url: str(o['url'])?.replace(/\/+$/, ''),
      token: str(o['token']),
      defaultOffice: str(o['defaultOffice']),
      consent,
    };
  } catch { return {}; }
}

/** Merge `patch` into remote.json (0600). `undefined` values remove a key. */
export function saveRemoteConfig(patch: Partial<RemoteConfig>): void {
  const file = remoteConfigPath();
  const cur = loadRemoteConfig() as Record<string, unknown>;
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) { delete cur[k]; } else { cur[k] = v; }
  }
  if (cur['consent'] && Object.keys(cur['consent'] as object).length === 0) { delete cur['consent']; }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSecure(file, JSON.stringify(cur, null, 2) + '\n');
}

export function deleteRemoteConfig(): boolean {
  try { fs.rmSync(remoteConfigPath()); return true; } catch { return false; }
}

/** `wss://host/ws` / `https://host/x` → `https://host` (http(s) origin), or ''. */
export function httpOrigin(u: string | undefined): string {
  try {
    const p = new URL(String(u || ''));
    const proto = p.protocol === 'ws:' ? 'http:' : p.protocol === 'wss:' ? 'https:' : p.protocol;
    if (proto !== 'http:' && proto !== 'https:') { return ''; }
    return `${proto}//${p.host}`;
  } catch { return ''; }
}

/** The workspace binding's pixel-office origin (`.autodev/settings.json` serverBaseUrl), or ''. */
export function workspaceServerUrl(root: string): string {
  try {
    if (!fs.existsSync(path.join(root, '.autodev', 'settings.json'))) { return ''; }
    return httpOrigin(loadSettingsForRoot(root).serverBaseUrl);
  } catch { return ''; }
}

/** Server + token for remote calls: remote.json, else the `autodev login` copy in ~/.autodev/config.json. */
export function resolveRemoteAuth(): { url: string; token: string } | null {
  const r = loadRemoteConfig();
  if (r.url && r.token) { return { url: r.url, token: r.token }; }
  const u = loadUserConfig();
  if (u.baseUrl && u.token) { return { url: u.baseUrl, token: u.token }; }
  return null;
}
