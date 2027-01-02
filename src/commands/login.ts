import * as http from 'http';
import * as https from 'https';
import * as os from 'os';
import * as readline from 'readline';
import { URL } from 'url';
import { Command } from 'commander';
import { log } from '../logger';
import { DEFAULT_BASE_URL, loadUserConfig, saveUserConfig } from '../core/userConfig';
import { preflight } from '../core/officeAuth';
import { redactSecrets, redactThenTruncate, redactUrl } from '../core/redactSecrets';
import { loadRemoteConfig, resolveRemoteAuth, saveRemoteConfig, workspaceServerUrl } from '../remote/remoteConfig';
import {
  failureTextIsSso,
  isSsoEnforcement,
  OAUTH_BROWSER_TIMEOUT_MS,
  openSystemBrowser,
  runBrowserLogin,
  SsoRequiredError,
  SSO_REQUIRED_HINT,
} from '../core/oauthLoopback';

// ---------------------------------------------------------------------------
// `autodev login` — authenticate to a pixel-office server ONCE and store a
// `pat_` personal-access token in ~/.autodev/config.json (so `autodev office`
// needs no --url/--token afterwards) and ~/.autodev/remote.json (what
// `autodev remote run` / `start --remote` use). Both files are 0600.
// `autodev logout` removes them again.
//
// Three ways in:
//   (a) default: browser OAuth (PKCE, loopback on 127.0.0.1) → pat_.
//   (b) --email / --password / --password-stdin → cookie dance
//       (GET /api/csrf-token → POST /api/auth/login) → POST /api/auth/tokens.
//       If the office requires SSO (403 sso_required) or the token is expired
//       (401 token_expired), this path stops and points at the browser flow.
//   (c) --token pat_… → store a pasted one.
//
// The token is NEVER printed. On success we run the same green/red preflight
// `autodev office` uses.
// ---------------------------------------------------------------------------

interface HttpResult { status: number; headers: http.IncomingHttpHeaders; body: string; }

/** Raw request with a cookie jar + JSON body (built-in http/https, no deps). */
function request(
  urlStr: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number },
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try { parsed = new URL(urlStr); }
    catch { reject(new Error(`Invalid URL: ${urlStr}`)); return; }
    const lib = parsed.protocol === 'http:' ? http : https;
    const req = lib.request(urlStr, {
      method: opts.method ?? 'GET',
      headers: { 'Accept': 'application/json', 'User-Agent': 'autodev-cli', ...opts.headers },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.setTimeout(opts.timeoutMs ?? 15_000, () => { req.destroy(new Error(`Timed out fetching ${urlStr}`)); });
    req.on('error', reject);
    if (opts.body) { req.write(opts.body); }
    req.end();
  });
}

/** Fold set-cookie headers into a name→value jar. */
function absorbCookies(jar: Map<string, string>, res: HttpResult): void {
  const raw = res.headers['set-cookie'];
  if (!raw) { return; }
  for (const line of Array.isArray(raw) ? raw : [raw]) {
    const pair = line.split(';', 1)[0];
    const eq = pair.indexOf('=');
    if (eq > 0) { jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim()); }
  }
}

const cookieHeader = (jar: Map<string, string>): string =>
  [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

/** Laravel expects the X-XSRF-TOKEN header to be the URL-DECODED cookie value. */
function xsrf(jar: Map<string, string>): string {
  const c = jar.get('XSRF-TOKEN');
  if (!c) { return ''; }
  try { return decodeURIComponent(c); } catch { return c; }
}

/** Prompt for a line on the TTY (visible). */
function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (a) => { rl.close(); resolve(a.trim()); }));
}

/**
 * Headless browser sign-in: the browser may be on another computer, where
 * 127.0.0.1 is not this machine. Read pasted lines until one is our redirect
 * (checked by `accept`), or the loopback wins and `signal` aborts.
 */
function readPastedRedirect(redirectUri: string, accept: (text: string) => boolean, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const rl = readline.createInterface({ input: process.stdin, terminal: false });
    const stop = (): void => { rl.close(); };
    signal.addEventListener('abort', stop, { once: true });
    rl.on('close', () => { signal.removeEventListener('abort', stop); resolve(); });
    log.gray(`  Browser on another computer? After signing in, copy the address it ends on (${redirectUri}?…) and paste it here.`);
    rl.on('line', (line) => {
      if (!line.trim()) { return; }
      if (accept(line)) { rl.close(); return; }
      log.warn('That is not the sign-in address for this login. Paste the full address from the browser, or wait for the browser.');
    });
  });
}

/** Prompt for a secret without echoing it to the terminal. */
function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    // Mute echo: swallow everything except the prompt itself.
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
      if (s.includes(question)) { process.stdout.write(question); }
    };
    rl.question(question, (a) => { rl.close(); process.stdout.write('\n'); resolve(a); });
  });
}

/** Cookie-dance login → mint and return a pat_ personal-access token. */
async function mintToken(base: string, email: string, password: string, name: string): Promise<string> {
  const jar = new Map<string, string>();

  // 1. Prime the CSRF cookie.
  const csrfRes = await request(`${base}/api/csrf-token`, { headers: {} });
  absorbCookies(jar, csrfRes);
  if (isSsoEnforcement(csrfRes.status, csrfRes.body)) { throw new SsoRequiredError(); }
  if (!jar.get('XSRF-TOKEN')) {
    throw new Error(`Could not obtain a CSRF token from ${base} (HTTP ${csrfRes.status}). Is --url correct?`);
  }

  // 2. Log in (session lives in the cookie jar; no token returned here).
  const loginRes = await request(`${base}/api/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-XSRF-TOKEN': xsrf(jar),
      'Cookie': cookieHeader(jar),
    },
    body: JSON.stringify({ email, password }),
  });
  absorbCookies(jar, loginRes);
  if (isSsoEnforcement(loginRes.status, loginRes.body)) { throw new SsoRequiredError(); }
  if (loginRes.status === 401 || loginRes.status === 422) {
    throw new Error('Login failed — check your email and password.');
  }
  if (loginRes.status < 200 || loginRes.status >= 300) {
    throw new Error(`Login failed (HTTP ${loginRes.status}): ${redactThenTruncate(loginRes.body, 200)}`);
  }

  // 3. Mint a personal-access token (Bearer pat_…), shown once.
  const tokRes = await request(`${base}/api/auth/tokens`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-XSRF-TOKEN': xsrf(jar),
      'Cookie': cookieHeader(jar),
    },
    body: JSON.stringify({ name }),
  });
  if (isSsoEnforcement(tokRes.status, tokRes.body)) { throw new SsoRequiredError(); }
  if (tokRes.status < 200 || tokRes.status >= 300) {
    throw new Error(`Could not mint a token (HTTP ${tokRes.status}): ${redactThenTruncate(tokRes.body, 200)}`);
  }
  let token: string | undefined;
  try {
    const j = JSON.parse(tokRes.body) as { data?: { token?: string }; token?: string };
    token = j?.data?.token ?? j?.token;
  } catch { /* fall through to the missing-token error */ }
  if (!token) { throw new Error('Token endpoint returned no token.'); }
  return token;
}

/** Read all of stdin (for --token-stdin / --password-stdin). */
function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) { resolve(''); return; }
    const chunks: Buffer[] = [];
    process.stdin.on('data', (c: Buffer) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => resolve(''));
  });
}

/** Print a redacted login failure (plain or JSON) and exit. SSO enforcement exits 2. */
function failLogin(json: boolean | undefined, message: string, code = 1): void {
  const msg = redactSecrets(redactUrl(message));
  if (json) { process.stdout.write(JSON.stringify({ loggedIn: false, error: msg }) + '\n'); }
  else { log.error(`✗ ${msg}`); }
  process.exit(code);
}

export function loginCommand(program: Command): void {
  program
    .command('login')
    .description('Sign in with the browser and store a token so `autodev office` needs no --url/--token. Password flags remain a fallback unless the office requires single sign-on.')
    .option('--url <baseUrl>', 'Pixel-office base URL', process.env.AUTODEV_SERVER_URL)
    .option('--email <email>', 'Password fallback: account email (else prompted)')
    .option('--password <password>', 'Password fallback: account password (else prompted, hidden)')
    .option('--token <pat_…>', 'Store a pasted personal-access token instead of signing in')
    .option('--token-stdin', 'Read the personal-access token from stdin (keeps it out of argv)')
    .option('--password-stdin', 'Password fallback: read the password from stdin (with --email; keeps it out of argv)')
    .option('--name <name>', 'Name for the minted token', `autodev-cli ${os.hostname()}`.slice(0, 100))
    .option('--status', 'Show whether you are logged in (never prints the token)')
    .option('--json', 'Machine-readable output (with --status, and for the login result)')
    .action(async (opts: { url?: string; email?: string; password?: string; token?: string; tokenStdin?: boolean; passwordStdin?: boolean; name: string; status?: boolean; json?: boolean }) => {
      if (opts.status) {
        const auth = resolveRemoteAuth();
        const st = { loggedIn: !!auth, url: auth?.url ?? null, defaultOffice: loadRemoteConfig().defaultOffice ?? null };
        if (opts.json) { process.stdout.write(JSON.stringify(st) + '\n'); return; }
        if (st.loggedIn) { log.success(`✓ logged in to ${redactUrl(st.url ?? '')}${st.defaultOffice ? ` · default office ${st.defaultOffice}` : ''}`); }
        else { log.warn('not logged in — run `autodev login`'); }
        return;
      }
      if (opts.tokenStdin && opts.passwordStdin) { failLogin(opts.json, 'Use either --token-stdin or --password-stdin, not both.'); return; }
      if (opts.passwordStdin && !opts.email) { failLogin(opts.json, '--password-stdin needs --email.'); return; }
      if (opts.tokenStdin) { opts.token = (await readStdin()).trim(); if (!opts.token) { failLogin(opts.json, 'No token on stdin.'); return; } }
      if (opts.passwordStdin) { opts.password = (await readStdin()).replace(/\r?\n$/, ''); if (!opts.password) { failLogin(opts.json, 'No password on stdin.'); return; } }
      const stored = loadUserConfig();
      // --url → $AUTODEV_SERVER_URL → this workspace's office binding → the last login → the default.
      const known = opts.url || workspaceServerUrl(process.cwd()) || stored.baseUrl || loadRemoteConfig().url;
      let base = String(known || DEFAULT_BASE_URL).replace(/\/+$/, '');
      if (!known && process.stdin.isTTY && !opts.tokenStdin && !opts.passwordStdin) {
        const typed = (await ask(`Pixel-office URL [${DEFAULT_BASE_URL}]: `)).replace(/\/+$/, '');
        if (typed) { base = typed; }
      }

      if (!opts.json) {
        log.section('🔐 AutoAIDev — Login');
        log.info(`Server: ${redactUrl(base)}`);
      }

      const passwordMode = !!(opts.email || opts.password || opts.passwordStdin);
      let token: string;
      let browserWho: string | undefined;
      try {
        if (opts.token) {
          token = String(opts.token).trim();
          if (!token) { throw new Error('Empty --token.'); }
        } else if (passwordMode) {
          let email = opts.email;
          let password = opts.password;
          if (!email) {
            if (!process.stdin.isTTY) { throw new Error('No --email given and no TTY to prompt. Pass --email/--password or --token.'); }
            email = await ask('Email: ');
          }
          if (!password) {
            if (!process.stdin.isTTY) { throw new Error('No --password given and no TTY to prompt. Pass --password or --token.'); }
            password = await askHidden('Password: ');
          }
          if (!email || !password) { throw new Error('Email and password are required.'); }
          token = await mintToken(base, email, password, opts.name);
        } else {
          const grant = await runBrowserLogin({
            issuer: base,
            deviceName: os.hostname(),
            timeoutMs: OAUTH_BROWSER_TIMEOUT_MS,
            onAuthorizeUrl: (url) => {
              if (opts.json) { process.stderr.write(url + '\n'); return; }
              log.info('Sign in with your browser. If it does not open, paste this link:');
              process.stdout.write(url + '\n');
            },
            openBrowser: (url) => { openSystemBrowser(url); },
            onBrowserError: (message) => { log.warn(`Could not open a browser (${message}). Use the link above.`); },
            readPasted: process.stdin.isTTY && !opts.json ? readPastedRedirect : undefined,
          });
          token = grant.accessToken;
          browserWho = grant.who;
          if (grant.apiUrl) { base = grant.apiUrl; }
        }
      } catch (err) {
        // Error text can quote the URL or a server response — mask credentials.
        if (err instanceof SsoRequiredError) { failLogin(opts.json, err.message, err.exitCode); return; }
        failLogin(opts.json, (err as Error).message);
        return;
      }

      // Preflight BEFORE persisting: don't store a token we can't use.
      const pf = await preflight(base, token);
      if (!pf.ok) {
        if (pf.reason && failureTextIsSso(pf.reason)) { failLogin(opts.json, SSO_REQUIRED_HINT, 2); return; }
        failLogin(opts.json, `${pf.reason} — check --url and credentials.`);
        return;
      }

      // Never print the token.
      saveUserConfig({ baseUrl: base, token });
      saveRemoteConfig({ url: base, token });
      const whoName = pf.who ?? browserWho;
      if (opts.json) {
        process.stdout.write(JSON.stringify({ loggedIn: true, url: base, who: whoName ?? null, offices: pf.offices ?? null }) + '\n');
        return;
      }
      const who = whoName ? `as ${whoName} ` : '';
      const nOffices = typeof pf.offices === 'number' ? `· ${pf.offices} office${pf.offices === 1 ? '' : 's'}` : '';
      log.success(`✓ connected ${who}${nOffices}`.trim());
      log.gray('  saved to: ~/.autodev/config.json, ~/.autodev/remote.json (0600)');
      log.gray('  next: autodev office <slug>  ·  autodev remote run --task "…"');
    });
}
