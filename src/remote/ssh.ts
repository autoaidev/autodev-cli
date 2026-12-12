import * as fs from 'fs';
import * as path from 'path';
import { runProc, ProcResult } from './proc';
import { writeFileSecure } from '../core/secureFile';

// ---------------------------------------------------------------------------
// SSH to the run's VM with an ephemeral per-run ed25519 key and a pinned host
// key (StrictHostKeyChecking=yes against a known_hosts built from the office's
// `client.hostKeys`). Every secret goes over the SSH channel's STDIN; the
// remote command strings below are fixed text (no user/secret data in argv).
// ---------------------------------------------------------------------------

export interface SshTarget { ip: string; user: string; key: string; knownHosts: string }

const HOST_RE = /^(?:[0-9]{1,3}(?:\.[0-9]{1,3}){3}|[0-9A-Fa-f:]{2,39}|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const HOST_KEY_RE = /^(ssh-ed25519|ssh-rsa|rsa-sha2-256|rsa-sha2-512|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) ([A-Za-z0-9+/]+={0,3})(?: .*)?$/;

export function isSafeHost(h: string): boolean { return typeof h === 'string' && HOST_RE.test(h); }
export function isSafeUser(u: string): boolean { return typeof u === 'string' && USER_RE.test(u); }

/** `known_hosts` lines (`<ip> <type> <key>`) from the office's hostKeys; invalid entries dropped. */
export function knownHostsLines(ip: string, hostKeys: unknown): string[] {
  if (!isSafeHost(ip) || !Array.isArray(hostKeys)) { return []; }
  const host = ip.includes(':') ? `[${ip}]` : ip;
  const out: string[] = [];
  for (const k of hostKeys) {
    if (typeof k !== 'string') { continue; }
    let s = k.trim();
    // Tolerate an entry that already starts with the host.
    const parts = s.split(/\s+/);
    if (parts.length >= 3 && !HOST_KEY_RE.test(s) && HOST_KEY_RE.test(parts.slice(1).join(' '))) { s = parts.slice(1).join(' '); }
    const m = s.match(HOST_KEY_RE);
    if (m) { out.push(`${host} ${m[1]} ${m[2]}`); }
  }
  return [...new Set(out)];
}

export function writeKnownHosts(dir: string, ip: string, hostKeys: unknown): string {
  const lines = knownHostsLines(ip, hostKeys);
  if (!lines.length) { throw new Error('the office reported no usable SSH host key for the VM — refusing to connect unverified'); }
  const file = path.join(dir, 'known_hosts');
  writeFileSecure(file, lines.join('\n') + '\n');
  return file;
}

/** Ephemeral ed25519 keypair in `dir` (no passphrase). Returns the private key path + public key line. */
export async function generateKey(dir: string): Promise<{ key: string; pub: string }> {
  const key = path.join(dir, 'id');
  const r = await runProc('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', 'autodev-remote', '-f', key, '-q'], { timeoutMs: 30_000 });
  if (r.code !== 0) { throw new Error(`ssh-keygen failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`); }
  try { fs.chmodSync(key, 0o600); } catch { /* ignore */ }
  const pub = fs.readFileSync(`${key}.pub`, 'utf8').trim();
  if (!/^ssh-ed25519 [A-Za-z0-9+/]+={0,3}( .*)?$/.test(pub)) { throw new Error('ssh-keygen produced an unexpected public key'); }
  return { key, pub };
}

export function sshArgs(t: SshTarget, remoteCmd: string): string[] {
  return [
    '-i', t.key,
    '-o', 'IdentitiesOnly=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `UserKnownHostsFile=${t.knownHosts}`,
    '-o', `GlobalKnownHostsFile=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`,
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=15',
    '-o', 'LogLevel=ERROR',
    '-T',
    `${t.user}@${t.ip}`,
    remoteCmd,
  ];
}

export function sshExec(t: SshTarget, remoteCmd: string, opts: { input?: string | Buffer; inputFile?: string; timeoutMs?: number } = {}): Promise<ProcResult> {
  return runProc('ssh', sshArgs(t, remoteCmd), { input: opts.input, inputFile: opts.inputFile, timeoutMs: opts.timeoutMs ?? 120_000 });
}

/** Wait until sshd accepts the key (cloud-init / key propagation), ~1 min by default. */
export async function waitForSsh(t: SshTarget, opts: { attempts?: number; delayMs?: number; isCancelled?: () => boolean } = {}): Promise<ProcResult> {
  const attempts = opts.attempts ?? 12;
  const delay = opts.delayMs ?? 5_000;
  let last: ProcResult = { code: 255, stdout: '', stderr: 'not attempted' };
  for (let i = 0; i < attempts; i++) {
    if (opts.isCancelled?.()) { break; }
    last = await sshExec(t, 'true', { timeoutMs: 30_000 });
    if (last.code === 0) { return last; }
    if (i < attempts - 1) { await new Promise((r) => setTimeout(r, delay)); }
  }
  return last;
}

// ── fixed remote commands (stdin carries the data) ───────────────────────────

/** Rel path under $HOME → a shell-quoted "$HOME/<rel>" (rel is a constant from PROVIDER_FILES). */
function homePath(rel: string): string {
  if (!/^[A-Za-z0-9._/-]+$/.test(rel) || rel.includes('..') || rel.startsWith('/')) { throw new Error(`unsafe remote path ${rel}`); }
  return `"$HOME/${rel}"`;
}

/** Write stdin to ~/<rel> with mode 0600 (dir created 0700). */
export function remoteWriteFileCmd(rel: string): string {
  const dir = path.posix.dirname(rel);
  const target = homePath(rel);
  const mk = dir && dir !== '.' ? `mkdir -p ${homePath(dir)} && ` : '';
  return `umask 077; ${mk}cat > ${target}.autodev-tmp && chmod 600 ${target}.autodev-tmp && mv -f ${target}.autodev-tmp ${target}`;
}

/** gh login on the VM with the token read from stdin. */
export const REMOTE_GH_LOGIN_CMD = 'umask 077; gh auth login --hostname github.com --with-token && gh auth setup-git --hostname github.com';

/** Set the VM's GLOBAL git identity; stdin = "<name>\n<email>\n" (values never in argv). */
export const REMOTE_GIT_IDENTITY_CMD = 'IFS= read -r n && IFS= read -r e && [ -n "$n" ] && [ -n "$e" ] && git config --global user.name "$n" && git config --global user.email "$e"';

/** Merge the whitelisted default runner/model keys (JSON on stdin) into ~/.autodev/config.json. */
const MERGE_SCRIPT = [
  'const fs=require("fs"),os=require("os"),path=require("path");',
  'const p=path.join(os.homedir(),".autodev","config.json");',
  'let c={};try{c=JSON.parse(fs.readFileSync(p,"utf8"))}catch(e){}',
  'if(!c||typeof c!=="object"||Array.isArray(c))c={};',
  'const i=JSON.parse(fs.readFileSync(0,"utf8"));',
  'for(const k of ["defaultProvider","defaultModel","defaultModels"]){if(Object.prototype.hasOwnProperty.call(i,k))c[k]=i[k]}',
  'fs.writeFileSync(p,JSON.stringify(c,null,2)+"\\n",{mode:0o600});fs.chmodSync(p,0o600);',
].join('');
export const REMOTE_CONFIG_MERGE_CMD = `umask 077; mkdir -p "$HOME/.autodev" && node -e '${MERGE_SCRIPT}'`;

/** Where the VM spawn looks for the bundle (deployer contract). */
export const REMOTE_BUNDLE_REL = '.autodev-remote/repo.bundle';
