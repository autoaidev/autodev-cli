// Offline smoke — `autodev config` / `config get` / `config set` / `config --user`
// never print a secret. Covers the display helpers in src/core/redactSecrets.ts
// (redactUrl, maskSettingValue, maskSettings) and the real CLI end to end.
//
// Only FAKE placeholder values are used (FAKE_TOKEN_123 etc.) — never real ones.
// Run: node test/configMasking.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './_tmp.mjs';


const {
  redactUrl, maskSettingValue, maskSettings, isSecretKey, redactSecrets, SECRET_MASK,
} = await import('../out/core/redactSecrets.js');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, '..', 'bin', 'autodev.js');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };

const FAKE = 'FAKE_TOKEN_123';
const FAKE_KEY = 'FAKE_APIKEY_456';
const FAKE_PW = 'FAKE_PASSWORD_789';
const FAKE_DISCORD = 'FAKE_DISCORD_000';
const FAKE_GH = 'FAKE_GHTOKEN_111';
const FAKE_ENV = 'FAKE_ENVSECRET_222';
const FAKE_PAT = 'FAKE_PAT_333';
const ALL_FAKES = [FAKE, FAKE_KEY, FAKE_PW, FAKE_DISCORD, FAKE_GH, FAKE_ENV, FAKE_PAT];
const noFakes = (text, label) => {
  for (const f of ALL_FAKES) { assert.ok(!text.includes(f), `${label}: leaked ${f}`); }
};

const WS = `wss://office.example.test/ws?token=${FAKE}&endpoint=my-agent`;

// ── pure helpers ──────────────────────────────────────────────────────────────
ok('redactUrl masks ?token= but keeps host + endpoint', () => {
  const r = redactUrl(WS);
  assert.strictEqual(r, `wss://office.example.test/ws?token=${SECRET_MASK}&endpoint=my-agent`);
});
ok('redactUrl masks userinfo password and secret params, keeps plain params', () => {
  const r = redactUrl(`https://user:${FAKE_PW}@h.example.test/p?api_key=${FAKE_KEY}&page=2#access_token=${FAKE}`);
  noFakes(r, 'userinfo');
  assert.ok(r.includes(`${SECRET_MASK}@h.example.test/p`));
  assert.ok(!r.includes('user:'), 'user name is not kept');
  assert.ok(r.includes('page=2'));
});
ok('redactUrl leaves URLs without credentials untouched', () => {
  const u = 'https://app.pixeloffice.org/api/offices?page=1&endpoint=x';
  assert.strictEqual(redactUrl(u), u);
});
ok('isSecretKey recognises secret-bearing names only', () => {
  for (const k of ['serverApiKey', 'discordToken', 'vncPassword', 'rdpPassword', 'copilotGithubToken', 'token', 'clientSecret', 'Authorization', 'GITHUB_PERSONAL_ACCESS_TOKEN']) {
    assert.ok(isSecretKey(k), k);
  }
  for (const k of ['wsUrl', 'serverBaseUrl', 'webhookSlug', 'provider', 'vncPort', 'rdpUsername', 'disabledBuiltinMcp', 'baseUrl']) {
    assert.ok(!isSecretKey(k), k);
  }
});
ok('maskSettingValue: secret keys → ***, empty stays empty, scalars pass', () => {
  assert.strictEqual(maskSettingValue('serverApiKey', FAKE_KEY), SECRET_MASK);
  assert.strictEqual(maskSettingValue('vncPassword', ''), '');
  assert.strictEqual(maskSettingValue('vncPort', 5900), '5900');
  assert.strictEqual(maskSettingValue('gitEnabled', true), 'true');
  assert.strictEqual(maskSettingValue('webhookSlug', 'my-agent'), 'my-agent');
  assert.strictEqual(maskSettingValue('wsUrl', WS), redactUrl(WS));
});
ok('maskSettingValue walks nested mcpServers (env, headers, args, url)', () => {
  const out = maskSettingValue('mcpServers', {
    a: { command: 'x', args: ['--api-key', FAKE_KEY, `--token=${FAKE}`, 'plain'], env: { GITHUB_TOKEN: FAKE_GH, PORT: '1' } },
    b: { type: 'http', url: `https://mcp.example.test/mcp?key=${FAKE_ENV}`, headers: { Authorization: `Bearer ${FAKE_PAT}` } },
  });
  noFakes(out, 'mcpServers');
  assert.ok(out.includes('"PORT":"1"') && out.includes('"plain"'));
});
ok('maskSettings masks a whole settings object and does not mutate it', () => {
  const s = { wsUrl: WS, serverApiKey: FAKE, discordToken: FAKE_DISCORD, rdpPassword: FAKE_PW, provider: 'grok-acp' };
  const m = maskSettings(s);
  noFakes(JSON.stringify(m), 'maskSettings');
  assert.strictEqual(m.provider, 'grok-acp');
  assert.strictEqual(s.serverApiKey, FAKE, 'input not mutated');
});
ok('redactSecrets (outbound) behaviour unchanged for plain prose', () => {
  assert.strictEqual(redactSecrets('hello world'), 'hello world');
});

// ── end to end: the real CLI against a temp workspace + temp HOME ────────────
const ws = fs.realpathSync(makeTmp('autodev-cfgmask-'));
const home = fs.realpathSync(makeTmp('autodev-cfgmask-home-'));
fs.mkdirSync(path.join(ws, '.autodev'), { recursive: true });
fs.writeFileSync(path.join(ws, '.autodev', 'settings.json'), JSON.stringify({
  wsUrl: WS,
  discordToken: FAKE_DISCORD,
  vncPassword: FAKE_PW,
  rdpPassword: FAKE_PW,
  copilotGithubToken: FAKE_GH,
  rdpGuacWsUrl: `wss://guac.example.test/guac-ws?token=${FAKE_ENV}`,
  mcpServers: { s: { command: 'x', env: { API_TOKEN: FAKE_ENV } } },
}, null, 2));
fs.mkdirSync(path.join(home, '.autodev'), { recursive: true });
fs.writeFileSync(path.join(home, '.autodev', 'config.json'), JSON.stringify({
  baseUrl: 'https://office.example.test', token: FAKE_PAT, defaultProvider: 'grok-acp',
}, null, 2));

const env = { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1' };
const run = (...args) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: ws, env, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
};

ok('`autodev config` prints no secret, keeps wsUrl host + endpoint', () => {
  const { code, out } = run('config');
  assert.strictEqual(code, 0, 'exit 0');
  noFakes(out, 'config');
  assert.ok(out.includes('office.example.test'), 'host visible');
  assert.ok(out.includes('endpoint=my-agent'), 'endpoint visible');
  assert.ok(out.includes('my-agent'), 'webhookSlug visible');
});
ok('`autodev config get wsUrl|serverApiKey` masked by default', () => {
  const a = run('config', 'get', 'wsUrl');
  assert.strictEqual(a.code, 0);
  noFakes(a.out, 'get wsUrl');
  assert.ok(a.out.includes('endpoint=my-agent'));
  const b = run('config', 'get', 'serverApiKey');
  assert.strictEqual(b.code, 0);
  noFakes(b.out, 'get serverApiKey');
  assert.ok(b.out.includes(SECRET_MASK));
});
ok('`autodev config get serverApiKey --reveal` is the explicit opt-in', () => {
  const r = run('config', 'get', 'serverApiKey', '--reveal');
  assert.strictEqual(r.code, 0);
  assert.ok(r.out.includes(FAKE), 'revealed on opt-in');
});
ok('`autodev config set vncPassword …` does not echo the value', () => {
  const r = run('config', 'set', 'vncPassword', FAKE_PW);
  assert.strictEqual(r.code, 0);
  noFakes(r.out, 'set vncPassword');
  const saved = JSON.parse(fs.readFileSync(path.join(ws, '.autodev', 'settings.json'), 'utf8'));
  assert.strictEqual(saved.vncPassword, FAKE_PW, 'still stored');
});
ok('`autodev config set wsUrl` stores a credential URL raw and does not print it', () => {
  const storedUrl = `https://user:${FAKE_PW}@office.example.test/ws?token=${FAKE}&endpoint=kept`;
  const r = run('config', 'set', 'wsUrl', storedUrl);
  assert.strictEqual(r.code, 0);
  noFakes(r.out, 'set wsUrl');
  assert.ok(r.out.includes(`${SECRET_MASK}@office.example.test`), 'display marker');
  const saved = JSON.parse(fs.readFileSync(path.join(ws, '.autodev', 'settings.json'), 'utf8'));
  assert.strictEqual(saved.wsUrl, storedUrl, 'credential URL written to disk unchanged');
});
ok('`autodev config --user` masks the login token', () => {
  const r = run('config', '--user');
  assert.strictEqual(r.code, 0);
  noFakes(r.out, 'config --user');
  assert.ok(r.out.includes('grok-acp') && r.out.includes('office.example.test'));
});

fs.rmSync(ws, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\nconfigMasking: ${pass} checks passed`);
