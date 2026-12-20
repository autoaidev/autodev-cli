/**
 * Sign in to an AI provider when the OFFICE asks for it (CLI 1.10.15).
 *
 * The office owner clicks "Sign in" in the browser; this computer runs the provider's
 * OWN login command and reports the page to open (+ the code to type there, or a request
 * for the code the page shows). The credentials are written by that command and are never
 * read here beyond "is there a login, and when was it written".
 *
 *   office → CLI  {type:'provider_login', action:'start'|'code'|'cancel'|'check'|'signed_in', requestId, provider, code?, since?}
 *   CLI → office  {type:'provider_login_status', requestId, state, mode, url, userCode, expiresAt, message}
 *
 * Rules: a fixed argv and no shell; no TTY needed; only https links on the provider's own
 * hosts are passed on; one login per provider and OS user at a time (a second request
 * joins it, also across processes through a 0600 lock file); the child tree is killed on
 * cancel, timeout and stop. Links, codes and the command's output are never logged.
 *
 * Verified output (no TTY):
 *   grok 1.0.116   `grok login --device-auth` → stderr: link with ?user_code=, the code on
 *                  its own line, then waits; exit 0 once approved.
 *   claude 2.1.351 `claude auth login` → stdout: link, "Paste code here if prompted >",
 *                  reads one line from stdin; a wrong code → stderr "Couldn't log in: …", exit 1.
 * opencode asks for a provider in a full-screen menu and copilot may ask where to store
 * the token, so neither can run unattended: the office shows their command instead.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { detectBinOnPath, grokHomeDir, resolveGrokBin } from './binDetect';
import { killProcessTree, isPidAlive } from './killProcessTree';
import { redactSecrets } from './redactSecrets';
import { providerFamily } from './providerOutage';

export type LoginFamily = 'grok' | 'claude';
export type LoginMode = 'device' | 'paste';
export type LoginState = 'starting' | 'waiting' | 'verifying' | 'done' | 'failed' | 'cancelled';

export interface LoginStatus {
  state: LoginState;
  mode?: LoginMode;
  url?: string;
  userCode?: string;
  expiresAt?: string;
  message?: string;
}

const SPECS: Record<LoginFamily, { label: string; mode: LoginMode; args: string[]; hosts: string[]; command: string }> = {
  grok: { label: 'Grok', mode: 'device', args: ['login', '--device-auth'], hosts: ['x.ai', 'grok.com'], command: 'grok login' },
  claude: { label: 'Claude', mode: 'paste', args: ['auth', 'login'], hosts: ['claude.ai', 'claude.com', 'anthropic.com'], command: 'claude auth login' },
};

/** A sign-in nobody finishes is stopped after this long. */
export const LOGIN_TIMEOUT_MS = 15 * 60_000;

export function isLoginFamily(v: unknown): v is LoginFamily { return v === 'grok' || v === 'claude'; }

// ── Reading the command's output ────────────────────────────────────────────

/** Remove terminal codes: OSC (titles, hyperlinks), CSI (colours, cursor), other escapes. */
export function stripTerminalCodes(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-_]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

/** An https link on the provider's own site, or undefined. */
export function providerUrl(family: LoginFamily, raw: string): string | undefined {
  let u: URL;
  try { u = new URL(raw); } catch { return undefined; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) { return undefined; }
  const host = u.hostname.toLowerCase();
  return SPECS[family].hosts.some((h) => host === h || host.endsWith(`.${h}`)) ? u.href : undefined;
}

/** The link (and device code) in the output so far. A link counts once it is complete, i.e. followed by whitespace. */
export function parseLoginOutput(family: LoginFamily, output: string): { url?: string; userCode?: string } {
  const text = stripTerminalCodes(output);
  let url: string | undefined;
  for (const m of text.matchAll(/(https:\/\/\S+)\s/g)) {
    url = providerUrl(family, m[1]);
    if (url) { break; }
  }
  if (SPECS[family].mode !== 'device') { return { url }; }
  const code = /^[ \t]*([A-Z0-9]{3,8}(?:-[A-Z0-9]{3,8}){1,2})[ \t]*\r?$/m.exec(text)?.[1]
    ?? (url ? new URL(url).searchParams.get('user_code') ?? undefined : undefined);
  return { url, userCode: code && /^[A-Za-z0-9-]{4,16}$/.test(code) ? code : undefined };
}

/** Why the command gave up, in its own words, safe to show: one line, no links, nothing the user pasted. */
export function failureMessage(family: LoginFamily, output: string, pasted: string[] = []): string {
  const label = SPECS[family].label;
  const lines = stripTerminalCodes(output).split(/\r?\n/).map((l) => l.trim())
    .filter((l) => l && !/https?:\/\//.test(l) && !/^(?:Opening browser|Waiting for|Only continue|Paste code|If the browser|To sign in|Confirm this code)/i.test(l)
      && !/^[A-Z0-9]{3,8}(?:-[A-Z0-9]{3,8}){1,2}$/.test(l));
  let line = lines.pop() ?? '';
  for (const c of pasted) { if (c) { line = line.split(c).join('…'); } }
  line = redactSecrets(line).replace(/^error:\s*/i, '').slice(0, 240);
  return line || `The ${label} sign-in did not finish. Try again.`;
}

// ── The login on disk ───────────────────────────────────────────────────────

/**
 * Is there a login for this provider, and when was it written? Only these two facts
 * leave this function. null = it can't be told from here (macOS keeps Claude's login in
 * the Keychain).
 */
export function loginOnDisk(family: LoginFamily, env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): { present: boolean; writtenAt: number } | null {
  const file = family === 'grok'
    ? path.join(grokHomeDir(env, () => home), 'auth.json')
    : path.join((env['CLAUDE_CONFIG_DIR'] ?? '').trim() || path.join(home, '.claude'), '.credentials.json');
  try {
    const st = fs.statSync(file);
    const j: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    const entries = j && typeof j === 'object' ? Object.values(j as Record<string, unknown>) : [];
    const present = entries.some((e) => {
      const o = e && typeof e === 'object' ? (e as Record<string, unknown>) : {};
      const token = family === 'grok' ? o['key'] : o['accessToken'];
      return typeof token === 'string' && token.trim() !== '';
    });
    return { present, writtenAt: st.mtimeMs };
  } catch {
    return family === 'claude' && process.platform === 'darwin' ? null : { present: false, writtenAt: 0 };
  }
}

// ── Starting the command ────────────────────────────────────────────────────

export interface LoginCommand { command: string; args: string[]; env: NodeJS.ProcessEnv }

/** What to spawn, never through a shell. null = the program is not installed. */
export function loginCommand(family: LoginFamily, deps: {
  env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; detect?: (bin: string) => string | null; exists?: (p: string) => boolean;
} = {}): LoginCommand | null {
  const platform = deps.platform ?? process.platform;
  const exists = deps.exists ?? ((p: string) => { try { return fs.existsSync(p); } catch { return false; } });
  const env: NodeJS.ProcessEnv = { ...(deps.env ?? process.env), NO_COLOR: '1' };
  delete env['FORCE_COLOR'];
  delete env['ELECTRON_RUN_AS_NODE'];
  // The link opens in the owner's browser; no tab should pop up on this computer too.
  if (platform !== 'win32') { env['BROWSER'] = 'true'; }

  const bin = family === 'grok'
    ? resolveGrokBin({ env, platform, ...(deps.detect ? { detectOnPath: deps.detect } : {}), ...(deps.exists ? { fileExists: exists } : {}) }, { searchPath: true }).path
    : (deps.detect ?? ((b: string) => detectBinOnPath(b)))('claude');
  if (!bin) { return null; }
  const args = [...SPECS[family].args];
  if (platform !== 'win32' || /\.exe$/i.test(bin)) { return { command: bin, args, env }; }
  if (family === 'grok') { return /\.(?:cmd|bat|ps1)$/i.test(bin) ? null : { command: bin, args, env }; }
  // npm's claude.cmd is a shim that needs a shell; run what it points at instead.
  const pkg = path.win32.join(path.win32.dirname(bin), 'node_modules', '@anthropic-ai', 'claude-code');
  for (const exe of [path.win32.join(pkg, 'bin', 'claude.exe'), path.win32.join(pkg, 'claude.exe')]) {
    if (exists(exe)) { return { command: exe, args, env }; }
  }
  const js = path.win32.join(pkg, 'cli.js');
  return exists(js) ? { command: process.execPath, args: [js, ...args], env: { ...env, ELECTRON_RUN_AS_NODE: '1' } } : null;
}

// ── One running login per provider ──────────────────────────────────────────

type Listener = (s: LoginStatus) => void;

/** 0600 marker that a sign-in runs on this OS account; a device login's link and code are in it so another process can show them too. */
const lockFile = (family: LoginFamily): string => path.join(os.homedir(), '.autodev', `sign-in-${family}.json`);

interface LockInfo { pid: number; at: number; status?: LoginStatus }

function readLock(family: LoginFamily): LockInfo | null {
  try {
    const l = JSON.parse(fs.readFileSync(lockFile(family), 'utf8')) as LockInfo;
    return Number.isInteger(l?.pid) && Number.isFinite(l?.at) ? l : null;
  } catch { return null; }
}

/** Take the lock. 'busy' = another live process holds it. Anything that fails on disk must not block a sign-in. */
function takeLock(family: LoginFamily): 'mine' | 'busy' {
  const file = lockFile(family);
  for (let i = 0; i < 2; i++) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx', mode: 0o600 });
      return 'mine';
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') { return 'mine'; }
      const l = readLock(family);
      if (l && l.pid !== process.pid && Date.now() - l.at < LOGIN_TIMEOUT_MS + 60_000 && isPidAlive(l.pid)) { return 'busy'; }
      try { fs.rmSync(file, { force: true }); } catch { /* next try decides */ }
    }
  }
  return 'mine';
}

class RunningLogin {
  readonly listeners = new Map<string, Listener>();
  status: LoginStatus = { state: 'starting' };
  private child: ChildProcess | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  private output = '';
  private pasted: string[] = [];
  private ended = false;
  private readonly startedAt = Date.now();
  private ownsLock = false;

  constructor(readonly family: LoginFamily, private readonly onEnd: () => void) {}

  start(): void {
    this.timer = setTimeout(() => this.end({ state: 'failed', message: 'The sign-in took too long and expired. Start again.' }), loginTimeoutMs());
    this.timer.unref?.();
    if (takeLock(this.family) === 'busy') { this.follow(); return; }
    this.ownsLock = true;
    const cmd = loginCommand(this.family);
    if (!cmd) { this.end({ state: 'failed', message: `${SPECS[this.family].label} was not found on this computer.` }); return; }
    const paste = SPECS[this.family].mode === 'paste';
    let child: ChildProcess;
    try {
      child = spawn(cmd.command, cmd.args, { cwd: os.homedir(), env: cmd.env, shell: false, windowsHide: true, stdio: [paste ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    } catch { this.end({ state: 'failed', message: `${SPECS[this.family].label} could not be started on this computer.` }); return; }
    this.child = child;
    const read = (b: Buffer): void => { this.read(b.toString('utf8')); };
    child.stdout?.on('data', read);
    child.stderr?.on('data', read);
    child.stdin?.on('error', () => { /* it exited; 'close' tells */ });
    child.on('error', () => this.end({ state: 'failed', message: `${SPECS[this.family].label} could not be started on this computer.` }));
    child.on('close', (code) => {
      this.child = null;
      const login = loginOnDisk(this.family);
      if (code === 0 && login?.present !== false) { this.end({ state: 'done' }); return; }
      this.end({ state: 'failed', message: failureMessage(this.family, this.output, this.pasted) });
    });
  }

  /** Another process of this OS user is already signing in: show its device code here, too. */
  private follow(): void {
    const tick = (): void => {
      const l = readLock(this.family);
      if (l && isPidAlive(l.pid)) {
        const s = l.status;
        if (s?.mode === 'paste') {
          this.end({ state: 'failed', message: `A ${SPECS[this.family].label} sign-in is already running on this computer, started from another office. Finish it there first.` });
        } else if (s && s.state === 'waiting' && this.status.state !== 'waiting') { this.set(s); }
        return;
      }
      const login = loginOnDisk(this.family);
      this.end(login?.present && login.writtenAt >= this.startedAt - LOGIN_TIMEOUT_MS && this.status.state === 'waiting'
        ? { state: 'done' } : { state: 'failed', message: 'The sign-in did not finish. Try again.' });
    };
    this.poll = setInterval(tick, 1000);
    this.poll.unref?.();
    tick();
  }

  private read(chunk: string): void {
    this.output = (this.output + chunk).slice(-32_768);
    if (this.status.state !== 'starting') { return; }
    const spec = SPECS[this.family];
    const { url, userCode } = parseLoginOutput(this.family, this.output);
    if (!url || (spec.mode === 'device' && !userCode)) { return; }
    this.set({ state: 'waiting', mode: spec.mode, url, userCode, expiresAt: new Date(this.startedAt + loginTimeoutMs()).toISOString() });
  }

  /** The code the user copied from the provider's page. One line, printable, straight to the command's input. */
  submit(code: string): void {
    if (this.status.state !== 'waiting' || this.status.mode !== 'paste' || !this.child?.stdin?.writable) { return; }
    if (!/^[\x21-\x7e]{6,2048}$/.test(code)) { return; }
    this.pasted.push(code, ...code.split('#').filter((p) => p.length >= 6));
    this.output = '';
    this.set({ state: 'verifying', mode: 'paste' });
    this.child.stdin.write(`${code}\n`);
  }

  private set(s: LoginStatus): void {
    this.status = s;
    if (this.ownsLock) {
      // A paste login can't be joined from elsewhere: only say that it runs.
      const shared: LoginStatus = s.mode === 'device' ? s : { state: s.state, mode: s.mode };
      try { fs.writeFileSync(lockFile(this.family), JSON.stringify({ pid: process.pid, at: this.startedAt, status: shared }), { mode: 0o600 }); } catch { /* only for joining */ }
    }
    for (const l of [...this.listeners.values()]) { l(s); }
  }

  end(s: LoginStatus): void {
    if (this.ended) { return; }
    this.ended = true;
    if (this.timer) { clearTimeout(this.timer); }
    if (this.poll) { clearInterval(this.poll); }
    const child = this.child;
    this.child = null;
    if (child?.pid && child.exitCode === null && child.signalCode === null) { killProcessTree(child.pid); }
    this.output = '';
    this.pasted = [];
    this.status = s;
    if (this.ownsLock) { try { fs.rmSync(lockFile(this.family), { force: true }); } catch { /* stale locks are taken over */ } }
    this.onEnd();
    for (const l of [...this.listeners.values()]) { l(s); }
  }
}

function loginTimeoutMs(): number {
  const n = Number(process.env['AUTODEV_LOGIN_TIMEOUT_MS']); // tests
  return Number.isFinite(n) && n > 0 ? Math.min(n, LOGIN_TIMEOUT_MS) : LOGIN_TIMEOUT_MS;
}

const _running = new Map<LoginFamily, RunningLogin>();
let _exitHook = false;

// ── The loop's / bridge's side ──────────────────────────────────────────────

export interface ProviderLoginHost {
  send(frame: Record<string, unknown>): void;
  log(msg: string): void;
  /** The login works again: signed in here, or by another agent of this OS user. */
  onSignedIn?(family: LoginFamily): void;
}

/** Handles `provider_login` frames for one office connection. */
export class ProviderLoginClient {
  /** requestId → provider, for the sign-ins this connection asked for. */
  private readonly mine = new Map<string, LoginFamily>();

  constructor(private readonly host: ProviderLoginHost) {}

  handle(msg: Record<string, unknown>): void {
    const action = msg['action'];
    const id = typeof msg['requestId'] === 'string' ? msg['requestId'] : '';
    const family = providerFamily(typeof msg['provider'] === 'string' ? msg['provider'] : '').family;

    if (action === 'signed_in') { if (isLoginFamily(family)) { this.host.onSignedIn?.(family); } return; }
    if (!id || id.length > 64) { return; }
    const reply = (s: LoginStatus | { state: string }): void => { this.host.send({ type: 'provider_login_status', requestId: id, provider: family, ...s }); };

    if (action === 'check') {
      const since = typeof msg['since'] === 'string' ? Date.parse(msg['since']) : NaN;
      const login = isLoginFamily(family) ? loginOnDisk(family) : null;
      if (login) { reply({ state: login.present && Number.isFinite(since) && login.writtenAt > since ? 'signed_in' : 'signed_out' }); }
      return;
    }
    if (action === 'start') {
      if (!isLoginFamily(family)) { reply({ state: 'failed', message: "This provider can't be signed in from the office. Sign in on this computer." } as LoginStatus); return; }
      this.start(id, family, reply);
      return;
    }
    const run = this.mine.has(id) ? _running.get(this.mine.get(id)!) : undefined;
    if (!run?.listeners.has(id)) { return; }
    if (action === 'code' && typeof msg['code'] === 'string') { run.submit(msg['code'].trim()); }
    if (action === 'cancel') { this.leave(id, run); }
  }

  private start(id: string, family: LoginFamily, reply: (s: LoginStatus) => void): void {
    const label = SPECS[family].label;
    let run = _running.get(family);
    const fresh = !run;
    if (!run) {
      run = new RunningLogin(family, () => { if (_running.get(family) === run) { _running.delete(family); } });
      _running.set(family, run);
      if (!_exitHook) { _exitHook = true; process.once('exit', () => { for (const r of [..._running.values()]) { r.end({ state: 'cancelled' }); } }); }
    }
    this.mine.set(id, family);
    run.listeners.set(id, (s) => {
      reply(s);
      if (s.state === 'waiting') { this.host.log(`🔑 ${label} sign-in: waiting for the office owner to approve it in the browser`); }
      if (s.state === 'done') { this.host.log(`✓ ${label} is signed in again`); this.mine.delete(id); this.host.onSignedIn?.(family); }
      if (s.state === 'failed') { this.host.log(`⚠️ ${label} sign-in did not finish`); this.mine.delete(id); }
    });
    this.host.log(`🔑 ${label} sign-in started from the office`);
    if (fresh) { reply(run.status); run.start(); } else { reply(run.status); }
  }

  private leave(id: string, run: RunningLogin): void {
    this.mine.delete(id);
    if (run.listeners.size > 1) { run.listeners.get(id)?.({ state: 'cancelled' }); run.listeners.delete(id); return; }
    run.end({ state: 'cancelled' });
  }

  /** The loop / bridge stops: end what it started. */
  stop(): void {
    for (const [id, family] of [...this.mine]) {
      const run = _running.get(family);
      if (run?.listeners.has(id)) { this.leave(id, run); }
    }
    this.mine.clear();
  }
}
