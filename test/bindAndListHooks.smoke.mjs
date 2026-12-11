// Offline smoke — the cross-cutting hooks from the docs-mismatch pass:
//
//  1. An explicit re-bind (`autodev connect` → applyWsUrl(..., {reenableOfficeMcp:true}))
//     clears a deprovision / `mcp disable pixel-office` opt-out, but a plain
//     applyWsUrl (what `autodev office` runs on EVERY launch) keeps it, so a
//     deprovision is not silently undone by the next office start.
//  2. `autodev mcp list` (text + --json) never prints a secret carried in a
//     remote URL param, an env value, a header, or a --token arg.
//  3. `autodev config set resumeSession false` on a fresh (sparse) settings file
//     is recorded as the USER's choice, so the loop-start default never flips it;
//     `config set` of some other key does not plant a defaulted resumeSession.
//  4. Bind errors never echo the token.
//
// FAKE placeholder tokens + an isolated HOME only — the real ~/.claude.json is
// never touched. Run: node test/bindAndListHooks.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, '..', 'bin', 'autodev.js');

const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-bindhooks-home-')));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const { applyWsUrl } = await import('../out/connect.js');
const { hasExplicitUserSetting } = await import('../out/core/settingsLoader.js');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };
const r = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

const FAKE_TOKEN = 'agt_FAKE_PLACEHOLDER_TOKEN_123';
const FAKE_WS_URL = `wss://office.example.invalid/ws?token=${FAKE_TOKEN}&endpoint=fake-agent`;

function workspace(raw) {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-bindhooks-ws-')));
  fs.mkdirSync(path.join(ws, '.autodev'), { recursive: true });
  if (raw) { fs.writeFileSync(path.join(ws, '.autodev', 'settings.json'), JSON.stringify(raw, null, 2)); }
  return ws;
}
const settings = (ws) => r(path.join(ws, '.autodev', 'settings.json'));
const hasOfficeMcp = (ws) => !!r(path.join(ws, '.mcp.json')).mcpServers?.['pixel-office'];
const cli = (cwd, ...args) => spawnSync(process.execPath, [BIN, ...args], {
  cwd, encoding: 'utf8', env: { ...process.env, HOME, USERPROFILE: HOME, NO_COLOR: '1' },
});

// Silence the bind's own log output (it is not under test here).
const quiet = (fn) => {
  const o = console.log, e = console.error, w = process.stdout.write.bind(process.stdout);
  console.log = () => {}; console.error = () => {}; process.stdout.write = () => true;
  try { return fn(); } finally { console.log = o; console.error = e; process.stdout.write = w; }
};

console.log('bind opt-out handling');
ok('office-style re-bind (no opts) keeps a deprovision opt-out', () => {
  const ws = workspace({ wsUrl: FAKE_WS_URL, disabledBuiltinMcp: ['pixel-office'] });
  quiet(() => applyWsUrl(ws, FAKE_WS_URL));
  assert.deepStrictEqual(settings(ws).disabledBuiltinMcp, ['pixel-office']);
  assert.ok(!hasOfficeMcp(ws), 'pixel-office must not be re-created');
});
ok('connect with the SAME wsUrl (container entrypoint) keeps the opt-out', () => {
  const ws = workspace({ wsUrl: FAKE_WS_URL, disabledBuiltinMcp: ['pixel-office'] });
  quiet(() => applyWsUrl(ws, FAKE_WS_URL, { reenableOfficeMcp: true }));
  assert.deepStrictEqual(settings(ws).disabledBuiltinMcp, ['pixel-office']);
  assert.ok(!hasOfficeMcp(ws), 'pixel-office must not be re-created');
});
ok('explicit connect re-bind to a NEW wsUrl clears the opt-out and re-creates pixel-office', () => {
  const ws = workspace({ wsUrl: FAKE_WS_URL, disabledBuiltinMcp: ['pixel-office', 'gimp'] });
  quiet(() => applyWsUrl(ws, FAKE_WS_URL.replace('fake-agent', 'fake-agent-2'), { reenableOfficeMcp: true }));
  assert.deepStrictEqual(settings(ws).disabledBuiltinMcp, ['gimp']);
  assert.ok(hasOfficeMcp(ws), 'pixel-office should be back');
});
ok('bind does not persist a defaulted resumeSession', () => {
  const ws = workspace(null);
  quiet(() => applyWsUrl(ws, FAKE_WS_URL, { reenableOfficeMcp: true }));
  assert.ok(!('resumeSession' in settings(ws)));
});
ok('invalid bind URL error never echoes the token', () => {
  const ws = workspace(null);
  let msg = '';
  try { applyWsUrl(ws, `https://office.example.invalid/x?token=${FAKE_TOKEN}`); } catch (e) { msg = e.message; }
  assert.ok(msg.length > 0, 'expected an error');
  assert.ok(!msg.includes(FAKE_TOKEN), 'token leaked in error');
});

console.log('mcp list masking');
const listWs = workspace({});
fs.writeFileSync(path.join(listWs, '.mcp.json'), JSON.stringify({ mcpServers: {
  remote: { type: 'http', url: `https://mcp.example.invalid/sse?api_key=${FAKE_TOKEN}`, headers: { Authorization: `Bearer ${FAKE_TOKEN}` } },
  local: { command: 'npx', args: ['-y', 'some-mcp', '--token', FAKE_TOKEN], env: { SOME_API_KEY: FAKE_TOKEN } },
} }, null, 2));
ok('mcp list (text) masks url params and --token args', () => {
  const res = cli(listWs, 'mcp', 'list', '.');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.ok(res.stdout.includes('remote') && res.stdout.includes('local'));
  assert.ok(!(res.stdout + res.stderr).includes(FAKE_TOKEN), 'token leaked in mcp list');
});
ok('mcp list --json masks env/headers/url/args', () => {
  const res = cli(listWs, 'mcp', 'list', '.', '--json');
  assert.strictEqual(res.status, 0, res.stderr);
  const arr = JSON.parse(res.stdout);
  assert.strictEqual(arr.length, 2);
  assert.ok(!res.stdout.includes(FAKE_TOKEN), 'token leaked in mcp list --json');
});
ok('mcp list --json --reveal is the explicit opt-in', () => {
  const res = cli(listWs, 'mcp', 'list', '.', '--json', '--reveal');
  assert.strictEqual(res.status, 0, res.stderr);
  // Assert on the parsed structure instead of printing anything.
  const local = JSON.parse(res.stdout).find((e) => e.name === 'local');
  assert.strictEqual(local.env.SOME_API_KEY, FAKE_TOKEN);
});

console.log('config set explicit marker');
ok('config set resumeSession false on a sparse file is honored as explicit', () => {
  const ws = workspace({ provider: 'claude-cli' });
  const res = cli(ws, 'config', 'set', 'resumeSession', 'false', ws);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(settings(ws).resumeSession, false);
  assert.ok(hasExplicitUserSetting(ws, 'resumeSession'), 'should count as the user\'s choice');
});
ok('config set of another key does not plant resumeSession', () => {
  const ws = workspace({ provider: 'claude-cli' });
  const res = cli(ws, 'config', 'set', 'loopInterval', '45', ws);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(settings(ws).loopInterval, 45);
  assert.ok(!('resumeSession' in settings(ws)), 'defaulted resumeSession must not be written');
});

ok('config set provider rejects an unknown provider id', () => {
  const ws = workspace({ provider: 'claude-cli' });
  const res = cli(ws, 'config', 'set', 'provider', 'not-a-provider', ws);
  assert.notStrictEqual(res.status, 0);
  assert.strictEqual(settings(ws).provider, 'claude-cli');
});

console.log(`\n${pass} checks passed`);
