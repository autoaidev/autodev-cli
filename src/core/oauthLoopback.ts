/**
 * Browser sign-in for `autodev login`.
 *
 * Public OAuth client (no secret), authorization code + PKCE S256:
 *   client_id `autodev-desktop` — already registered for scope `account`
 *   and the loopback redirect `http://127.0.0.1:<port>/callback`
 *   GET  {origin}/oauth/authorize?response_type=code&client_id&redirect_uri
 *        &state&code_challenge&code_challenge_method=S256&scope=account
 *   POST {origin}/oauth/token
 *        grant_type=authorization_code, code, code_verifier, redirect_uri, client_id
 *
 * Scope `account` returns a personal access token (`pat_…`). The loopback
 * server binds 127.0.0.1 only, checks `state` before accepting a code, and
 * closes after one response. The success page never echoes the code or the state.
 */
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { spawn } from 'child_process';
import { childProcessEnv } from './childEnv';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';

/** Registered public client that accepts a loopback redirect and scope account. */
export const OAUTH_CLIENT_ID = 'autodev-desktop';

export const OAUTH_SCOPE = 'account';

/** How long the loopback waits for the browser before giving up. */
export const OAUTH_BROWSER_TIMEOUT_MS = 5 * 60 * 1000;

export const CODE_CHALLENGE_METHOD = 'S256';

/** Shown when password sign-in is refused because the office requires SSO (or the token expired). */
export const SSO_REQUIRED_HINT =
  'Your organization requires single sign-on. Run `autodev login` to sign in with your browser.';

/** RFC 7636 unreserved set. A 32-byte base64url verifier is 43 characters. */
const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

const PAT_RE = /^pat_[A-Za-z0-9._-]{8,}$/;

const PAGE_OK = '<!doctype html><meta charset="utf-8"><title>AutoDev</title><p>Return to the terminal to finish signing in.</p>';
const PAGE_NO = '<!doctype html><meta charset="utf-8"><title>AutoDev</title><p>AutoDev did not sign in. You can close this window and try again.</p>';

export class BrowserLoginError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = 'BrowserLoginError';
  }
}

export class SsoRequiredError extends Error {
  readonly exitCode = 2;
  constructor() {
    super(SSO_REQUIRED_HINT);
    this.name = 'SsoRequiredError';
  }
}

export function generateCodeVerifier(random: Buffer = randomBytes(32)): string {
  const verifier = random.toString('base64url');
  if (!VERIFIER_RE.test(verifier)) { throw new BrowserLoginError('PKCE verifier was not a url-safe string.', 'invalid_request'); }
  return verifier;
}

/** BASE64URL(SHA256(verifier)), no padding. RFC 7636 §4.2 S256. */
export function codeChallengeS256(verifier: string): string {
  if (!VERIFIER_RE.test(verifier)) { throw new BrowserLoginError('PKCE verifier must be 43–128 url-safe characters.', 'invalid_request'); }
  return createHash('sha256').update(verifier).digest('base64url');
}

export function generateState(random: Buffer = randomBytes(32)): string {
  const state = random.toString('base64url');
  if (state.length < 22) { throw new BrowserLoginError('OAuth state was too short.', 'invalid_request'); }
  return state;
}

/** Constant-time compare. Different lengths are not equal. */
export function safeEqualString(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) {
    timingSafeEqual(ba, ba);
    return false;
  }
  return timingSafeEqual(ba, bb);
}

/**
 * Exact loopback redirect: `http://127.0.0.1:<port>/callback`.
 * No userinfo, query, or hash. `localhost` and `::1` are not accepted.
 */
export function isLoopbackRedirect(uri: string): boolean {
  if (uri === 'http://127.0.0.1:80/callback') { return true; }
  let u: URL;
  try { u = new URL(uri); }
  catch { return false; }
  if (u.protocol !== 'http:') { return false; }
  if (u.hostname !== '127.0.0.1') { return false; }
  if (!u.port || !/^[1-9]\d{0,4}$/.test(u.port)) { return false; }
  const port = Number(u.port);
  if (port < 1 || port > 65535) { return false; }
  if (u.pathname !== '/callback') { return false; }
  if (u.username || u.password || u.search || u.hash) { return false; }
  return uri === `http://127.0.0.1:${port}/callback`;
}

export function loopbackRedirect(port: number): string {
  const uri = `http://127.0.0.1:${port}/callback`;
  if (!isLoopbackRedirect(uri)) { throw new BrowserLoginError('Refusing a redirect URI that is not a loopback callback.', 'invalid_request'); }
  return uri;
}

/** Origin of a server the user named. http or https, no userinfo. */
export function issuerOrigin(input: string): string | null {
  const raw = String(input ?? '').trim();
  if (!raw) { return null; }
  let u: URL;
  try { u = new URL(raw); }
  catch { return null; }
  if (u.username || u.password) { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') { return null; }
  return u.origin;
}

/** Device label sent to the office. Printable, bounded. */
export function sanitizeDeviceName(raw: string): string {
  const s = String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 64);
  return s || 'this computer';
}

export function buildAuthorizeUrl(opts: {
  issuer: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  deviceName: string;
}): string {
  const origin = issuerOrigin(opts.issuer);
  if (!origin) { throw new BrowserLoginError('Server URL must be an http or https address without a username or password.', 'invalid_request'); }
  if (!isLoopbackRedirect(opts.redirectUri)) { throw new BrowserLoginError('Redirect URI is not a loopback callback.', 'invalid_request'); }
  if (!opts.state || opts.state.length > 512) { throw new BrowserLoginError('OAuth state is missing.', 'invalid_request'); }
  if (!/^[A-Za-z0-9\-_]{43}$/.test(opts.codeChallenge)) { throw new BrowserLoginError('PKCE challenge is malformed.', 'invalid_request'); }
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: OAUTH_CLIENT_ID,
    redirect_uri: opts.redirectUri,
    state: opts.state,
    code_challenge: opts.codeChallenge,
    code_challenge_method: CODE_CHALLENGE_METHOD,
    scope: OAUTH_SCOPE,
    device_name: sanitizeDeviceName(opts.deviceName),
  });
  return `${origin}/oauth/authorize?${q.toString()}`;
}

export interface AccountToken {
  accessToken: string;
  /** Origin the token was issued for. */
  apiUrl: string;
  who?: string;
}

function oauthErrorMessage(error: unknown, description?: unknown): string {
  const code = typeof error === 'string' ? error : '';
  const known: Record<string, string> = {
    access_denied: 'You cancelled sign-in.',
    invalid_grant: 'That sign-in code was rejected or already used. Try again.',
    invalid_client: 'This app is not registered for browser sign-in.',
    invalid_request: 'The server rejected the sign-in request.',
    unauthorized_client: 'This app is not allowed to sign in.',
    unsupported_grant_type: 'This server does not accept the authorization-code grant.',
    invalid_scope: 'This server does not offer that sign-in.',
    server_error: 'The server could not finish sign-in. Try again.',
    temporarily_unavailable: 'The server is busy. Try again.',
    timeout: 'Browser sign-in timed out.',
    cancelled: 'Browser sign-in was cancelled.',
  };
  if (known[code]) { return known[code]; }
  const desc = typeof description === 'string' ? description.replace(/\s+/g, ' ').trim().slice(0, 180) : '';
  if (desc && !/pat_|agt_|bearer|code_verifier/i.test(desc)) { return desc; }
  return 'Sign-in failed. Try again.';
}

function errorCodeOf(body: string): string | undefined {
  try {
    const j = JSON.parse(body) as { error_code?: unknown };
    if (typeof j.error_code === 'string' && j.error_code) { return j.error_code; }
  } catch { /* not JSON */ }
  const m = /"error_code"\s*:\s*"([A-Za-z0-9_]+)"/.exec(body);
  return m?.[1];
}

/**
 * Password sign-in (or a follow-up check) was refused because the office
 * requires single sign-on, or the token is expired and has to be renewed
 * in the browser.
 */
export function isSsoEnforcement(status: number, body: string): boolean {
  const code = errorCodeOf(body);
  if (status === 403 && code === 'sso_required') { return true; }
  if (status === 401 && code === 'token_expired') { return true; }
  return false;
}

/** Same check when the status and body are already folded into one error string. */
export function failureTextIsSso(text: string): boolean {
  const sso = /"error_code"\s*:\s*"sso_required"/.test(text) && /\b403\b/.test(text);
  const expired = /"error_code"\s*:\s*"token_expired"/.test(text) && /\b401\b/.test(text);
  return sso || expired;
}

export interface LoopbackCallback {
  code?: string;
  error?: string;
  errorDescription?: string;
}

export interface LoopbackWait {
  redirectUri: string;
  done: Promise<LoopbackCallback>;
  close: () => void;
}

function sendPage(res: ServerResponse, status: number, ok: boolean): void {
  const body = ok ? PAGE_OK : PAGE_NO;
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Connection': 'close',
  });
  res.end(body);
}

function isLoopbackPeer(addr: string | undefined): boolean {
  return addr === '127.0.0.1' || addr === '::ffff:127.0.0.1';
}

/**
 * Listen on 127.0.0.1 with an ephemeral port. `expectedState` is compared in
 * constant time. A wrong state does not cancel the wait (another local
 * process that can hit the port must not be able to knock the flow down).
 * `timeoutMs` resolves the wait with `error: timeout` and closes the port.
 */
export function startLoopback(expectedState: string, timeoutMs: number): Promise<LoopbackWait> {
  if (!expectedState) { return Promise.reject(new BrowserLoginError('OAuth state is missing.', 'invalid_request')); }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.reject(new BrowserLoginError('Browser sign-in timeout is invalid.', 'invalid_request'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let listening = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let finish: (cb: LoopbackCallback) => void = () => { /* set once listening */ };

    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (!isLoopbackPeer(req.socket.remoteAddress)) {
        req.socket.destroy();
        return;
      }
      const host = String(req.headers.host ?? '');
      if (host !== `127.0.0.1:${port()}`) {
        sendPage(res, 400, false);
        return;
      }
      let url: URL;
      try { url = new URL(req.url ?? '/', `http://127.0.0.1:${port()}`); }
      catch {
        sendPage(res, 400, false);
        return;
      }
      if (req.method !== 'GET' || url.pathname !== '/callback') {
        sendPage(res, 404, false);
        return;
      }
      const state = url.searchParams.get('state') ?? '';
      const reply = (status: number, ok: boolean, cb: LoopbackCallback): void => {
        sendPage(res, status, ok);
        res.on('finish', () => {
          req.socket.destroy();
          finish(cb);
        });
      };
      // Cap the compare. Our state is 43 characters; a huge query must not allocate.
      if (state.length > 256 || !safeEqualString(state, expectedState)) {
        sendPage(res, 400, false);
        return;
      }
      const error = url.searchParams.get('error');
      if (error) {
        reply(200, false, { error, errorDescription: url.searchParams.get('error_description') ?? undefined });
        return;
      }
      const code = url.searchParams.get('code') ?? '';
      if (!code || code.length > 512 || /[\s\u0000]/.test(code)) {
        reply(400, false, { error: 'invalid_request' });
        return;
      }
      reply(200, true, { code });
    });

    const port = (): number => {
      const a = server.address();
      return a && typeof a === 'object' ? a.port : 0;
    };

    // Every socket, so finish() can drop them. server.close() alone waits for a
    // socket that connected and never sent a request (a browser preconnect, or
    // any local process), which would hang the sign-in past its own timeout.
    const sockets = new Set<import('net').Socket>();
    server.on('connection', (sock) => {
      if (!isLoopbackPeer(sock.remoteAddress)) { sock.destroy(); return; }
      sockets.add(sock);
      sock.on('close', () => { sockets.delete(sock); });
    });

    const close = (): void => { finish({ error: 'cancelled' }); };

    server.once('error', (err) => {
      if (!listening) {
        settled = true;
        reject(err);
        return;
      }
      finish({ error: err.message || 'network' });
    });

    server.listen(0, '127.0.0.1', () => {
      listening = true;
      const p = port();
      let redirectUri: string;
      try { redirectUri = loopbackRedirect(p); }
      catch (e) {
        server.close();
        reject(e);
        return;
      }
      const done = new Promise<LoopbackCallback>((res) => {
        finish = (cb) => {
          if (settled) { return; }
          settled = true;
          if (timer) { clearTimeout(timer); timer = null; }
          server.close(() => res(cb));
          // Let a reply that is still being written go out first, then drop the rest.
          setImmediate(() => { for (const s of sockets) { s.destroy(); } sockets.clear(); });
        };
      });
      timer = setTimeout(() => finish({ error: 'timeout' }), timeoutMs);
      if (typeof timer.unref === 'function') { timer.unref(); }
      resolve({ redirectUri, done, close });
    });
  });
}

interface TokenHttpResult { status: number; body: string; }

function postJson(urlStr: string, payload: string, timeoutMs: number): Promise<TokenHttpResult> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try { parsed = new URL(urlStr); }
    catch { reject(new BrowserLoginError('Invalid token URL.', 'invalid_request')); return; }
    const lib = parsed.protocol === 'http:' ? http : https;
    let done = false;
    const fail = (err: Error): void => {
      if (done) { return; }
      done = true;
      reject(err instanceof BrowserLoginError ? err : new BrowserLoginError('Could not reach the server to finish sign-in.', 'network'));
    };
    const ok = (result: TokenHttpResult): void => {
      if (done) { return; }
      done = true;
      resolve(result);
    };
    const req = lib.request(urlStr, {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'User-Agent': 'autodev-cli',
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > 65_536) {
          req.destroy(new BrowserLoginError('The token response was too large.', 'invalid_request'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => ok({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.setTimeout(timeoutMs, () => { req.destroy(new BrowserLoginError('The server did not finish sign-in.', 'timeout')); });
    req.on('error', fail);
    req.write(payload);
    req.end();
  });
}

export async function exchangeAuthCode(opts: {
  issuer: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  deviceName: string;
  timeoutMs?: number;
}): Promise<AccountToken> {
  const origin = issuerOrigin(opts.issuer);
  if (!origin) { throw new BrowserLoginError('Server URL must be an http or https address without a username or password.', 'invalid_request'); }
  if (!isLoopbackRedirect(opts.redirectUri)) { throw new BrowserLoginError('Redirect URI is not a loopback callback.', 'invalid_request'); }
  if (!VERIFIER_RE.test(opts.codeVerifier)) { throw new BrowserLoginError('PKCE verifier is malformed.', 'invalid_request'); }
  if (!opts.code || /[\s\u0000]/.test(opts.code) || opts.code.length > 512) {
    throw new BrowserLoginError('Authorization code is malformed.', 'invalid_request');
  }
  const fields = {
    grant_type: 'authorization_code',
    code: opts.code,
    code_verifier: opts.codeVerifier,
    redirect_uri: opts.redirectUri,
    client_id: OAUTH_CLIENT_ID,
    device_name: sanitizeDeviceName(opts.deviceName),
  };
  let response: TokenHttpResult;
  try {
    response = await postJson(`${origin}/oauth/token`, JSON.stringify(fields), opts.timeoutMs ?? 30_000);
  } catch (err) {
    if (err instanceof BrowserLoginError) { throw err; }
    throw new BrowserLoginError('Could not reach the server to finish sign-in.', 'network');
  }
  if (response.status === 404 || response.status === 405) {
    throw new BrowserLoginError('This server has no browser sign-in yet. Sign in with --email and --password, or update the server.', 'invalid_client');
  }
  let body: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(response.body) as unknown;
    if (parsed && typeof parsed === 'object') { body = parsed as Record<string, unknown>; }
  } catch { body = null; }
  if (!response.status || response.status < 200 || response.status >= 300) {
    const errName = body && typeof body.error === 'string' ? body.error : '';
    const desc = body ? body.error_description : undefined;
    throw new BrowserLoginError(oauthErrorMessage(errName, desc), errName || 'token_error');
  }
  if (!body) { throw new BrowserLoginError('The office returned an empty sign-in response.', 'invalid_request'); }
  if (typeof body.error === 'string' && body.error) {
    throw new BrowserLoginError(oauthErrorMessage(body.error, body.error_description), body.error);
  }
  const tokenType = typeof body.token_type === 'string' ? body.token_type : '';
  if (tokenType.toLowerCase() !== 'bearer') { throw new BrowserLoginError('The office did not return a Bearer token.', 'invalid_request'); }
  const access = typeof body.access_token === 'string' ? body.access_token : '';
  if (!PAT_RE.test(access)) { throw new BrowserLoginError('The office did not return a personal API token (pat_…).', 'invalid_request'); }
  let apiUrl = origin;
  if (typeof body.api_url === 'string' && body.api_url) {
    // The token came from `origin`, so it works there. A different api_url
    // (APP_URL behind a proxy, another host name for the same office) is not
    // followed: the token is never sent to a host the user did not name, and
    // the minted token is not thrown away.
    const apiOrigin = issuerOrigin(body.api_url);
    if (apiOrigin && apiOrigin === origin) { apiUrl = apiOrigin; }
  }
  let who: string | undefined;
  const user = body.user;
  if (user && typeof user === 'object') {
    const name = (user as { name?: unknown }).name;
    if (typeof name === 'string') {
      const cleaned = name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120);
      if (cleaned) { who = cleaned; }
    }
  }
  return { accessToken: access, apiUrl, who };
}

export interface BrowserCommand {
  cmd: string;
  args: string[];
  /** Windows cmd: pass args as written (Node would otherwise escape quotes as \" which cmd does not understand). */
  windowsVerbatimArguments?: boolean;
}

/** argv for the system browser, or null when the URL must not be opened. */
export function systemBrowserCommand(url: string): BrowserCommand | null {
  let u: URL;
  try { u = new URL(url); }
  catch { return null; }
  if (u.username || u.password) { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') { return null; }
  if (process.platform === 'darwin') { return { cmd: 'open', args: [url] }; }
  // One /c string so cmd does not split the query on `&`. Quotes keep the URL intact.
  // /s strips the outer pair, so the command is wrapped once more, and it must go
  // verbatim: Node's default quoting turns `"` into `\"`, which cmd reads literally.
  // `%` is percent-encoded by URL, so cmd sees no %VAR% to expand.
  if (process.platform === 'win32') {
    const safe = u.href.replace(/["^]/g, '');
    return { cmd: 'cmd', args: ['/d', '/s', '/c', `"start "" "${safe}""`], windowsVerbatimArguments: true };
  }
  return { cmd: 'xdg-open', args: [url] };
}

/** Best-effort. A missing opener does not throw; the caller has already printed the URL. */
export function openSystemBrowser(url: string): boolean {
  const spec = systemBrowserCommand(url);
  if (!spec) { return false; }
  try {
    const child = spawn(spec.cmd, spec.args, {
      detached: true,
      env: childProcessEnv(),
      stdio: 'ignore',
      windowsVerbatimArguments: spec.windowsVerbatimArguments === true,
    });
    child.on('error', () => { /* opener missing — the printed URL still works */ });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export interface BrowserLoginOptions {
  issuer: string;
  deviceName: string;
  timeoutMs?: number;
  /** Called with the authorize URL before the browser is opened (headless boxes copy this). */
  onAuthorizeUrl?: (url: string) => void;
  /** Defaults to {@link openSystemBrowser}. Tests pass their own. */
  openBrowser?: (url: string) => void | Promise<void>;
  onBrowserError?: (message: string) => void;
  /**
   * Headless fallback: offer each pasted line (the address the browser ended
   * on) to `accept`, which returns true once one is our redirect with our
   * state. Called after the link is shown. `signal` aborts when either path
   * wins, so the reader must stop and release stdin.
   */
  readPasted?: (redirectUri: string, accept: (text: string) => boolean, signal: AbortSignal) => Promise<void>;
}

/**
 * The address a browser on ANOTHER computer ends on after sign-in: it cannot
 * reach this machine's 127.0.0.1, so the user copies it from the address bar.
 * It must be our exact redirect URI with the same state, as on the loopback.
 * Returns null for input that is not that.
 */
export function parsePastedRedirect(input: string, expectedState: string, redirectUri: string): LoopbackCallback | null {
  const raw = String(input ?? '').trim();
  if (!raw || raw.length > 4096) { return null; }
  let u: URL;
  try { u = new URL(raw); }
  catch { return null; }
  if (`${u.protocol}//${u.host}${u.pathname}` !== redirectUri) { return null; }
  const state = u.searchParams.get('state') ?? '';
  if (state.length > 256 || !safeEqualString(state, expectedState)) { return null; }
  const error = u.searchParams.get('error');
  if (error) { return { error, errorDescription: u.searchParams.get('error_description') ?? undefined }; }
  const code = u.searchParams.get('code') ?? '';
  if (!code || code.length > 512 || /[\s\u0000]/.test(code)) { return null; }
  return { code };
}

/**
 * PKCE → loopback → system browser → POST /oauth/token.
 * Resolves with the personal access token. Does not write it to disk.
 */
export async function runBrowserLogin(opts: BrowserLoginOptions): Promise<AccountToken> {
  const origin = issuerOrigin(opts.issuer);
  if (!origin) { throw new BrowserLoginError('Server URL must be an http or https address without a username or password.', 'invalid_request'); }
  const deviceName = sanitizeDeviceName(opts.deviceName);
  const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : OAUTH_BROWSER_TIMEOUT_MS;
  const verifier = generateCodeVerifier();
  const challenge = codeChallengeS256(verifier);
  const state = generateState();
  let closeWait: (() => void) | null = null;
  try {
    const wait = await startLoopback(state, timeoutMs);
    closeWait = wait.close;
    const authorizeUrl = buildAuthorizeUrl({
      issuer: origin,
      redirectUri: wait.redirectUri,
      state,
      codeChallenge: challenge,
      deviceName,
    });
    opts.onAuthorizeUrl?.(authorizeUrl);
    const open = opts.openBrowser ?? openSystemBrowser;
    void Promise.resolve()
      .then(() => open(authorizeUrl))
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : 'Could not open a browser.';
        opts.onBrowserError?.(message);
      });
    let cb: LoopbackCallback;
    if (opts.readPasted) {
      const stop = new AbortController();
      let fromPaste!: (cb: LoopbackCallback) => void;
      const pasted = new Promise<LoopbackCallback>((res) => { fromPaste = res; });
      const accept = (text: string): boolean => {
        if (stop.signal.aborted) { return false; }
        const parsed = parsePastedRedirect(text, state, wait.redirectUri);
        if (!parsed) { return false; }
        fromPaste(parsed);
        return true;
      };
      // A reader that fails or ends only loses the paste path; the loopback keeps waiting.
      void Promise.resolve().then(() => opts.readPasted?.(wait.redirectUri, accept, stop.signal)).catch(() => { /* ignore */ });
      try { cb = await Promise.race([wait.done, pasted]); }
      finally { stop.abort(); }
      wait.close();
    } else {
      cb = await wait.done;
    }
    closeWait = null;
    if (cb.error === 'cancelled') { throw new BrowserLoginError('Browser sign-in was cancelled.', 'cancelled'); }
    if (cb.error === 'timeout') {
      const seconds = timeoutMs / 1000;
      const shown = seconds >= 10 ? String(Math.round(seconds)) : String(Math.round(seconds * 10) / 10);
      throw new BrowserLoginError(`Browser sign-in timed out after ${shown}s.`, 'timeout');
    }
    if (cb.error) { throw new BrowserLoginError(oauthErrorMessage(cb.error, cb.errorDescription), cb.error); }
    if (!cb.code) { throw new BrowserLoginError('The browser did not return a sign-in code.', 'invalid_request'); }
    return await exchangeAuthCode({
      issuer: origin,
      code: cb.code,
      codeVerifier: verifier,
      redirectUri: wait.redirectUri,
      deviceName,
    });
  } finally {
    try { closeWait?.(); } catch { /* already closed */ }
  }
}
