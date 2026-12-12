// Smoke test: what `autodev remote run` forwards from the user's machine.
// Pure logic + a throwaway HOME; no network, no real logins, no gh on PATH.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { accessOnlyLogin, gatherLocalCredentials } from '../out/remote/credentials.js';

let passed = 0;
const ok = (name) => { passed++; console.log(`  ✓ ${name}`); };
console.log('remote credentials smoke');

const NOW = Date.parse('2026-12-12T12:00:00Z');
const inMin = (m) => NOW + m * 60_000;

// ── Claude: refresh token never travels; access token must outlive the run ──
{
  const raw = JSON.stringify({ claudeAiOauth: { accessToken: 'fake-access', refreshToken: 'fake-refresh', refreshTokenExpiresAt: inMin(9999), expiresAt: inMin(300), scopes: ['user:inference'] } });
  const r = accessOnlyLogin('claude', raw, 70, NOW);
  assert.ok('content' in r);
  const out = JSON.parse(r.content.toString());
  assert.equal(out.claudeAiOauth.accessToken, 'fake-access');
  assert.equal(out.claudeAiOauth.refreshToken, undefined);
  assert.equal(out.claudeAiOauth.refreshTokenExpiresAt, undefined);
  assert.ok(!r.content.toString().includes('fake-refresh'));
  ok('claude: access token kept, refresh token stripped');

  const short = accessOnlyLogin('claude', JSON.stringify({ claudeAiOauth: { accessToken: 'fake-access', refreshToken: 'fake-refresh', expiresAt: inMin(30) } }), 70, NOW);
  assert.ok('reason' in short && /expires in 30 min/.test(short.reason));
  const dead = accessOnlyLogin('claude', JSON.stringify({ claudeAiOauth: { accessToken: 'fake-access', expiresAt: inMin(-5) } }), 70, NOW);
  assert.ok('reason' in dead && /expired/.test(dead.reason));
  assert.ok('reason' in accessOnlyLogin('claude', 'not json', 70, NOW));
  ok('claude: refused when the access token expires before the run limit');
}

// ── Grok: per-issuer entries, refresh_token stripped, expired entries dropped ──
{
  const raw = JSON.stringify({
    'https://issuer.example::a': { key: 'fake-key-a', refresh_token: 'fake-refresh-a', expires_at: new Date(inMin(200)).toISOString(), email: 'x@example.org' },
    'https://issuer.example::b': { key: 'fake-key-b', refresh_token: 'fake-refresh-b', expires_at: new Date(inMin(10)).toISOString() },
  });
  const r = accessOnlyLogin('grok', raw, 70, NOW);
  assert.ok('content' in r);
  const out = JSON.parse(r.content.toString());
  assert.deepEqual(Object.keys(out), ['https://issuer.example::a']);
  assert.equal(out['https://issuer.example::a'].key, 'fake-key-a');
  assert.ok(!r.content.toString().includes('fake-refresh'));
  ok('grok: refresh_token stripped, short-lived entry dropped');

  const none = accessOnlyLogin('grok', JSON.stringify({ i: { key: 'fake', refresh_token: 'r', expires_at: new Date(inMin(5)).toISOString() } }), 70, NOW);
  assert.ok('reason' in none && /expires in 5 min/.test(none.reason));
  ok('grok: refused when no entry outlives the run');
}

// ── gatherLocalCredentials against a fake HOME (no gh on PATH) ─────────────────
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-remote-home-'));
  const savedPath = process.env.PATH;
  process.env.PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-empty-path-'));
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fake-access', refreshToken: 'fake-refresh', expiresAt: Date.now() + 5 * 3600_000 } }));
    fs.mkdirSync(path.join(home, '.autodev'), { recursive: true });
    fs.writeFileSync(path.join(home, '.autodev', 'config.json'), JSON.stringify({ defaultProvider: 'claude-tui', defaultModels: { claude: 'claude-sonnet-x' }, serverApiKey: 'must-not-travel' }));

    const c = await gatherLocalCredentials('claude', { home, minValidMinutes: 70 });
    assert.equal(c.github, null);
    assert.ok(c.notes.some((n) => /GitHub/.test(n)));
    assert.equal(c.providerFiles.length, 1);
    assert.ok(c.providerFiles[0].content && !c.providerFiles[0].content.toString().includes('fake-refresh'));
    assert.deepEqual(c.defaults, { defaultProvider: 'claude-tui', defaultModels: { claude: 'claude-sonnet-x' } });
    ok('claude login forwarded access-only; only whitelisted defaults travel');

    const long = await gatherLocalCredentials('claude', { home, minValidMinutes: 600 });
    assert.equal(long.providerFiles.length, 0);
    assert.ok(long.notes.some((n) => /not forwarded/.test(n)));
    ok('claude login falls back to the saved connection when too short-lived');

    fs.mkdirSync(path.join(home, '.local', 'share', 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(home, '.local', 'share', 'opencode', 'auth.json'), '{"gateway":{"type":"api","key":"fake"}}');
    const oc = await gatherLocalCredentials('opencode', { home });
    assert.deepEqual(oc.providerFiles.map((f) => f.remote), ['.local/share/opencode/auth.json']);
    assert.equal(oc.providerFiles[0].content, undefined);
    ok('opencode static-key login forwarded as-is');

    const cp = await gatherLocalCredentials('copilot', { home });
    assert.equal(cp.providerFiles.length, 0);
    const mg = await gatherLocalCredentials('claude', { home, managed: true });
    assert.equal(mg.providerFiles.length, 0);
    assert.equal(mg.github, null);
    ok('copilot and --managed-creds forward nothing');
  } finally {
    process.env.PATH = savedPath;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

console.log(`\n${passed} passed`);
