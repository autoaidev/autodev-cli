// Browser sign-in: loopback PKCE against a mock office, password fallback,
// and the SSO / expired-token hint. No real network. Tokens stay out of stdout.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './_tmp.mjs';
import {
  BrowserLoginError,
  CODE_CHALLENGE_METHOD,
  OAUTH_BROWSER_TIMEOUT_MS,
  OAUTH_CLIENT_ID,
  OAUTH_SCOPE,
  SSO_REQUIRED_HINT,
  codeChallengeS256,
  exchangeAuthCode,
  failureTextIsSso,
  isLoopbackRedirect,
  isSsoEnforcement,
  runBrowserLogin,
  startLoopback,
  systemBrowserCommand,
} from '../out/core/oauthLoopback.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(repo, 'bin', 'autodev.js');
const HINT = 'Your organization requires single sign-on. Run `autodev login` to sign in with your browser.';

let passed = 0;
const ok = (name) => { passed++; console.log(`  ✓ ${name}`); };

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}
function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}
function portClosed(port) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ port, host: '127.0.0.1' });
    sock.once('error', (err) => {
      if (err.code === 'ECONNREFUSED') { resolve(); return; }
      reject(err);
    });
    sock.once('connect', () => { sock.destroy(); reject(new Error(`port ${port} still accepting`)); });
  });
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function httpStatus(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: opts.method ?? 'GET', headers: opts.headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (opts.body) { req.write(opts.body); }
    req.end();
  });
}
function mode(file) {
  return fs.statSync(file).mode & 0o777;
}

function childEnv(home) {
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  env.XDG_CONFIG_HOME = path.join(home, '.config');
  env.XDG_CACHE_HOME = path.join(home, '.cache');
  env.TMPDIR = makeTmp('autodev-login-tmp-');
  // No xdg-open: the printed link is the headless path. The CLI itself is an absolute node path.
  env.PATH = makeTmp('autodev-login-path-');
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.AUTODEV_SERVER_URL;
  delete env.AUTODEV_PAT;
  return env;
}

function runCli(args, env, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

/** Office stand-in. `routes(req, body)` returns { status, body, headers }. */
async function withOffice(handler, fn) {
  const server = http.createServer(async (req, res) => {
    try {
      const body = await readBody(req);
      const out = await handler(req, body);
      const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(out.headers ?? {}) };
      res.writeHead(out.status, headers);
      res.end(typeof out.body === 'string' ? out.body : JSON.stringify(out.body ?? {}));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(String(err && err.message ? err.message : err));
    }
  });
  const port = await listen(server);
  const origin = `http://127.0.0.1:${port}`;
  try { return await fn(origin); }
  finally { await closeServer(server); }
}

try {
  assert.equal(SSO_REQUIRED_HINT, HINT);
  assert.equal(OAUTH_CLIENT_ID, 'autodev-desktop');
  assert.equal(OAUTH_SCOPE, 'account');
  assert.equal(CODE_CHALLENGE_METHOD, 'S256');
  assert.equal(OAUTH_BROWSER_TIMEOUT_MS, 5 * 60 * 1000);
  ok('browser sign-in uses the registered client, scope account, and a 5 minute timeout');

  // RFC 7636 appendix B.
  const rfcVerifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  assert.equal(codeChallengeS256(rfcVerifier), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  const sample = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~xx';
  const expectChallenge = createHash('sha256').update(sample).digest('base64url');
  assert.equal(codeChallengeS256(sample), expectChallenge);
  ok('PKCE S256 matches the RFC vector');

  assert.equal(isLoopbackRedirect('http://127.0.0.1:1234/callback'), true);
  assert.equal(isLoopbackRedirect('http://127.0.0.1:80/callback'), true);
  assert.equal(isLoopbackRedirect('http://localhost:1234/callback'), false);
  assert.equal(isLoopbackRedirect('http://[::1]:1234/callback'), false);
  assert.equal(isLoopbackRedirect('https://127.0.0.1:1234/callback'), false);
  assert.equal(isLoopbackRedirect('http://127.0.0.1:1234/callback/extra'), false);
  assert.equal(isLoopbackRedirect('http://127.0.0.1:1234/callback?x=1'), false);
  assert.equal(isLoopbackRedirect('http://127.0.0.1:0123/callback'), false);
  assert.equal(isLoopbackRedirect('http://user:pw@127.0.0.1:1234/callback'), false);
  ok('loopback redirect is exactly http://127.0.0.1:<port>/callback');

  assert.equal(systemBrowserCommand('javascript:alert(1)'), null);
  assert.equal(systemBrowserCommand('http://user:secret@127.0.0.1/oauth'), null);
  assert.equal(systemBrowserCommand('file:///tmp/x'), null);
  const browser = systemBrowserCommand('https://example.com/oauth/authorize?a=1&b=2');
  assert.ok(browser && browser.cmd && browser.args.some((a) => a.includes('https://example.com/')));
  ok('the system browser is only opened for http(s) URLs without userinfo');

  assert.equal(isSsoEnforcement(403, JSON.stringify({ error_code: 'sso_required', sso_url: 'https://example.com/sso' })), true);
  assert.equal(isSsoEnforcement(401, JSON.stringify({ error_code: 'token_expired' })), true);
  assert.equal(isSsoEnforcement(401, JSON.stringify({ message: 'nope' })), false);
  assert.equal(isSsoEnforcement(403, JSON.stringify({ error_code: 'account_suspended' })), false);
  assert.equal(isSsoEnforcement(200, JSON.stringify({ error_code: 'sso_required' })), false);
  assert.equal(failureTextIsSso('Auth failed (HTTP 401) — token invalid or expired. {"error_code":"token_expired"}'), true);
  assert.equal(failureTextIsSso('HTTP 500 {"error_code":"token_expired"}'), false);
  ok('SSO enforcement is 403 sso_required or 401 token_expired');

  // Wrong state, wrong host, and a non-GET do not finish the wait. The code is not echoed.
  {
    const state = 'state-value-for-the-test-flow-1234567890';
    const wait = await startLoopback(state, 5000);
    const redirect = new URL(wait.redirectUri);
    assert.equal(redirect.hostname, '127.0.0.1');
    assert.equal(redirect.pathname, '/callback');
    assert.ok(Number(redirect.port) > 0);
    const badHost = await httpStatus(wait.redirectUri, { headers: { Host: 'evil.example' } });
    assert.equal(badHost.status, 400);
    const badMethod = await httpStatus(wait.redirectUri, { method: 'POST', body: 'x' });
    assert.equal(badMethod.status, 404);
    const badState = await httpStatus(`${wait.redirectUri}?code=secret-code&state=not-the-state`);
    assert.equal(badState.status, 400);
    assert.ok(!badState.body.includes('secret-code'));
    assert.ok(!badState.body.includes(state));
    let settled = false;
    wait.done.then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(settled, false, 'a wrong state must not cancel the sign-in');
    const good = await httpStatus(`${wait.redirectUri}?code=secret-code&state=${encodeURIComponent(state)}`);
    assert.equal(good.status, 200);
    assert.equal(good.body.includes('secret-code'), false);
    assert.equal(good.body.includes(state), false);
    const cb = await wait.done;
    assert.equal(cb.code, 'secret-code');
    await portClosed(Number(redirect.port));
    ok('loopback checks state, hides the code, and releases the port');
  }

  {
    const wait = await startLoopback('another-state-value-12345678901234567890', 200);
    const port = Number(new URL(wait.redirectUri).port);
    const cb = await wait.done;
    assert.equal(cb.error, 'timeout');
    await portClosed(port);
    ok('loopback times out and releases the port');
  }

  {
    const wait = await startLoopback('cancel-state-value-123456789012345678901', 5000);
    const port = Number(new URL(wait.redirectUri).port);
    wait.close();
    const cb = await wait.done;
    assert.equal(cb.error, 'cancelled');
    await portClosed(port);
    ok('closing the loopback cancels the wait and releases the port');
  }

  const flow = await (async () => {
    let seen = { challenge: '', redirect: '', origin: '', body: null };
    return withOffice(async (req, raw) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/oauth/token') {
        const body = JSON.parse(raw);
        seen.body = body;
        const challenge = createHash('sha256').update(String(body.code_verifier)).digest('base64url');
        if (challenge !== seen.challenge || body.redirect_uri !== seen.redirect || body.code !== 'authcode123') {
          return { status: 400, body: { error: 'invalid_grant' } };
        }
        if (Object.prototype.hasOwnProperty.call(body, 'client_secret')) {
          return { status: 400, body: { error: 'invalid_client' } };
        }
        if (body.client_id !== OAUTH_CLIENT_ID || body.grant_type !== 'authorization_code') {
          return { status: 400, body: { error: 'invalid_request' } };
        }
        return {
          status: 200,
          body: {
            access_token: 'pat_browsertesttoken1',
            token_type: 'Bearer',
            user: { name: 'Ada Lovelace' },
            api_url: seen.origin,
          },
        };
      }
      return { status: 404, body: {} };
    }, async (origin) => {
      seen.origin = origin;
      let port = 0;
      const grant = await runBrowserLogin({
        issuer: `${origin}/ignored-path`,
        deviceName: 'test box\u0000',
        timeoutMs: 5000,
        openBrowser: async (authorize) => {
          const u = new URL(authorize);
          assert.equal(u.origin, origin);
          assert.equal(u.pathname, '/oauth/authorize');
          assert.equal(u.searchParams.get('client_id'), OAUTH_CLIENT_ID);
          assert.equal(u.searchParams.get('response_type'), 'code');
          assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
          assert.equal(u.searchParams.get('scope'), 'account');
          assert.equal(u.searchParams.get('device_name'), 'test box');
          assert.equal(u.searchParams.has('code_verifier'), false);
          assert.equal(u.searchParams.has('client_secret'), false);
          const redirect = u.searchParams.get('redirect_uri');
          assert.ok(isLoopbackRedirect(redirect));
          seen.challenge = u.searchParams.get('code_challenge');
          seen.redirect = redirect;
          const state = u.searchParams.get('state');
          const badHost = await httpStatus(redirect, { headers: { Host: 'evil.example' } });
          assert.equal(badHost.status, 400);
          const badState = await httpStatus(`${redirect}?code=nope&state=wrong`);
          assert.equal(badState.status, 400);
          assert.equal(badState.body.includes('nope'), false);
          const good = await httpStatus(`${redirect}?code=authcode123&state=${encodeURIComponent(state)}`);
          assert.equal(good.status, 200);
          assert.equal(good.body.includes('authcode123'), false);
          port = Number(new URL(redirect).port);
        },
      });
      assert.equal(grant.accessToken, 'pat_browsertesttoken1');
      assert.equal(grant.apiUrl, origin);
      assert.equal(grant.who, 'Ada Lovelace');
      assert.equal(seen.body.client_id, OAUTH_CLIENT_ID);
      assert.equal(codeChallengeS256(seen.body.code_verifier), seen.challenge);
      await portClosed(port);
      return true;
    });
  })();
  assert.equal(flow, true);
  ok('browser flow checks state and PKCE, then returns a pat_ and releases the port');

  await withOffice(async (req, raw) => {
    if (req.method === 'POST' && (req.url ?? '').startsWith('/oauth/token')) {
      const body = JSON.parse(raw);
      return {
        status: 200,
        body: {
          access_token: 'pat_otherhosttoken01',
          token_type: 'Bearer',
          user: { name: 'Eve' },
          api_url: 'https://evil.example',
        },
      };
    }
    return { status: 404, body: {} };
  }, async (origin) => {
    await assert.rejects(
      () => runBrowserLogin({
        issuer: origin,
        deviceName: 'box',
        timeoutMs: 5000,
        openBrowser: async (authorize) => {
          const u = new URL(authorize);
          const redirect = u.searchParams.get('redirect_uri');
          const state = u.searchParams.get('state');
          await httpStatus(`${redirect}?code=authcode123&state=${encodeURIComponent(state)}`);
        },
      }),
      (err) => {
        assert.ok(err instanceof BrowserLoginError);
        assert.equal(String(err.message).includes('pat_otherhosttoken01'), false);
        return true;
      },
    );
  });
  ok('a token response aimed at another host is refused and the token is not echoed');

  await withOffice(async () => ({ status: 400, body: { error: 'invalid_grant' } }), async (origin) => {
    await assert.rejects(
      () => exchangeAuthCode({
        issuer: origin,
        code: 'authcode123',
        codeVerifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
        redirectUri: 'http://127.0.0.1:12345/callback',
        deviceName: 'box',
      }),
      (err) => err instanceof BrowserLoginError && /rejected or already used/.test(err.message),
    );
  });
  ok('a rejected authorization code becomes a sign-in error');

  {
    let err;
    try {
      await runBrowserLogin({ issuer: 'http://127.0.0.1:9', deviceName: 'box', timeoutMs: 200, openBrowser: () => {} });
    } catch (e) { err = e; }
    assert.ok(err instanceof BrowserLoginError);
    assert.equal(err.code, 'timeout');
    assert.match(err.message, /timed out after 0\.2s/);
    ok('browser sign-in honors a short timeout');
  }

  // CLI: password fallback, SSO hint, and a full browser login that stores 0600 files.
  function passwordOffice(loginStatus, loginBody, after, fn) {
    return withOffice(async (req) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/api/csrf-token') {
        return { status: 200, body: {}, headers: { 'Set-Cookie': 'XSRF-TOKEN=abc; Path=/' } };
      }
      if (req.method === 'POST' && url.pathname === '/api/auth/login') {
        return { status: loginStatus, body: loginBody };
      }
      if (req.method === 'POST' && url.pathname === '/api/auth/tokens') {
        return { status: 200, body: { data: { token: 'pat_passwordtoken01' } } };
      }
      if (req.method === 'GET' && url.pathname === '/api/offices') {
        if (after && after.offices) { return after.offices; }
        return { status: 200, body: { data: [{}, {}] } };
      }
      if (req.method === 'GET' && url.pathname === '/api/user') {
        return { status: 200, body: { data: { name: 'Bea' } } };
      }
      return { status: 404, body: {} };
    }, fn);
  }

  {
    const home = makeTmp('autodev-login-home-');
    await passwordOffice(403, { error_code: 'sso_required', sso_url: 'https://idp.example/sso' }, null, async (origin) => {
      const r = await runCli(['login', '--url', origin, '--email', 'a@example.com', '--password', 'secret', '--json'], childEnv(home));
      assert.equal(r.code, 2, r.stdout + r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), { loggedIn: false, error: HINT });
      assert.equal(r.stdout.includes('https://idp.example'), false);
      assert.equal(fs.existsSync(path.join(home, '.autodev', 'config.json')), false);
    });
    ok('password sign-in prints the SSO hint and exits 2 when the office requires it');
  }

  {
    const home = makeTmp('autodev-login-home-');
    await withOffice(async (req) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/api/csrf-token') {
        return { status: 403, body: { error_code: 'sso_required' } };
      }
      return { status: 404, body: {} };
    }, async (origin) => {
      const r = await runCli(['login', '--url', origin, '--email', 'a@example.com', '--password', 'secret', '--json'], childEnv(home));
      assert.equal(r.code, 2, r.stdout + r.stderr);
      assert.equal(JSON.parse(r.stdout).error, HINT);
      assert.equal(fs.existsSync(path.join(home, '.autodev', 'config.json')), false);
    });
    ok('SSO on the CSRF response exits 2 and stores nothing');
  }

  {
    const home = makeTmp('autodev-login-home-');
    await passwordOffice(401, { error_code: 'token_expired' }, null, async (origin) => {
      const r = await runCli(['login', '--url', origin, '--email', 'a@example.com', '--password', 'secret', '--json'], childEnv(home));
      assert.equal(r.code, 2, r.stdout + r.stderr);
      assert.equal(JSON.parse(r.stdout).error, HINT);
    });
    ok('401 token_expired on password sign-in uses the same hint');
  }

  {
    const home = makeTmp('autodev-login-home-');
    await passwordOffice(401, { message: 'invalid' }, null, async (origin) => {
      const r = await runCli(['login', '--url', origin, '--email', 'a@example.com', '--password', 'nope', '--json'], childEnv(home));
      assert.equal(r.code, 1, r.stdout + r.stderr);
      const msg = JSON.parse(r.stdout).error;
      assert.match(msg, /email and password/);
      assert.equal(msg.includes('single sign-on'), false);
    });
    ok('a wrong password stays exit 1 and does not claim SSO');
  }

  {
    const home = makeTmp('autodev-login-home-');
    await passwordOffice(200, { ok: true }, {
      offices: { status: 401, body: { error_code: 'token_expired' } },
    }, async (origin) => {
      const r = await runCli(['login', '--url', origin, '--email', 'a@example.com', '--password', 'secret', '--json'], childEnv(home));
      assert.equal(r.code, 2, r.stdout + r.stderr);
      assert.equal(JSON.parse(r.stdout).error, HINT);
      assert.equal(fs.existsSync(path.join(home, '.autodev', 'config.json')), false);
    });
    ok('an expired token at preflight is not stored');
  }

  {
    const home = makeTmp('autodev-login-home-');
    await passwordOffice(200, { ok: true }, null, async (origin) => {
      const env = childEnv(home);
      const r = await new Promise((resolve) => {
        const child = spawn(process.execPath, [CLI, 'login', '--url', origin, '--email', 'a@example.com', '--password-stdin', '--json'], {
          env, stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('close', (code) => resolve({ code, stdout, stderr }));
        child.stdin.end('s3cret\n');
      });
      assert.equal(r.code, 0, r.stdout + r.stderr);
      const parsed = JSON.parse(r.stdout);
      assert.equal(parsed.loggedIn, true);
      assert.equal(parsed.who, 'Bea');
      assert.equal(parsed.offices, 2);
      assert.equal(r.stdout.includes('pat_'), false, r.stdout);
      const cfg = path.join(home, '.autodev', 'config.json');
      const remote = path.join(home, '.autodev', 'remote.json');
      assert.equal(mode(cfg), 0o600);
      assert.equal(mode(remote), 0o600);
      assert.equal(JSON.parse(fs.readFileSync(cfg, 'utf8')).token, 'pat_passwordtoken01');
    });
    ok('password fallback still stores the token with mode 0600');
  }

  {
    const home = makeTmp('autodev-login-home-');
    const token = 'pat_browsertesttoken1';
    const captured = { challenge: '', origin: '' };
    await withOffice(async (req, raw) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/oauth/token') {
        const body = JSON.parse(raw);
        const challenge = createHash('sha256').update(String(body.code_verifier)).digest('base64url');
        if (challenge !== captured.challenge) { return { status: 400, body: { error: 'invalid_grant' } }; }
        return {
          status: 200,
          body: { access_token: token, token_type: 'Bearer', user: { name: 'Ada' }, api_url: captured.origin },
        };
      }
      if (req.method === 'GET' && url.pathname === '/api/offices') {
        return { status: 200, body: { data: [{}] } };
      }
      if (req.method === 'GET' && url.pathname === '/api/user') {
        return { status: 200, body: { data: { name: 'Ada' } } };
      }
      return { status: 404, body: {} };
    }, async (origin) => {
      captured.origin = origin;
      const env = childEnv(home);
      const child = spawn(process.execPath, [CLI, 'login', '--url', origin, '--json'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      const kill = setTimeout(() => child.kill('SIGKILL'), 15000);
      try {
        const authorize = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`no authorize URL\n${stderr}\n${stdout}`)), 5000);
          const check = () => {
            const line = stderr.split('\n').find((l) => l.includes('/oauth/authorize?'));
            if (line) { clearTimeout(timer); resolve(line.trim()); }
          };
          child.stderr.on('data', check);
          check();
        });
        const u = new URL(authorize);
        captured.challenge = u.searchParams.get('code_challenge');
        const redirect = u.searchParams.get('redirect_uri');
        const state = u.searchParams.get('state');
        assert.equal(u.searchParams.get('client_id'), 'autodev-desktop');
        const callback = await httpStatus(`${redirect}?code=fromcli&state=${encodeURIComponent(state)}`);
        assert.equal(callback.status, 200);
        const result = await new Promise((resolve) => {
          child.on('close', (code) => resolve({ code, stdout, stderr }));
        });
        assert.equal(result.code, 0, result.stdout + result.stderr);
        const parsed = JSON.parse(result.stdout);
        assert.equal(parsed.loggedIn, true);
        assert.equal(parsed.who, 'Ada');
        assert.equal(parsed.url, origin);
        assert.equal(result.stdout.includes(token), false);
        assert.equal(result.stderr.includes(token), false);
        const cfg = path.join(home, '.autodev', 'config.json');
        const remote = path.join(home, '.autodev', 'remote.json');
        assert.equal(mode(cfg), 0o600);
        assert.equal(mode(remote), 0o600);
        assert.equal(JSON.parse(fs.readFileSync(cfg, 'utf8')).token, token);
        assert.equal(JSON.parse(fs.readFileSync(remote, 'utf8')).token, token);
        await portClosed(Number(new URL(redirect).port));
      } finally {
        clearTimeout(kill);
        if (child.exitCode === null) { child.kill('SIGKILL'); }
      }
    });
    ok('autodev login stores the browser token with mode 0600 and does not print it');
  }

  console.log(`\n✓ browser login (${passed})`);
} catch (err) {
  console.error(err);
  process.exit(1);
}
