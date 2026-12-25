// runner defaults smoke — the global default runner (provider) + model.
//
// Locks the precedence the CLI and the desktop app share:
//   provider: -p flag > agent's own provider > config defaultProvider > built-in
//   model:    --model (same family only) > agent's <family>Model > config default > runner's own
// plus: the runtime overlay only touches roots `autodev start` registered and
// never writes settings.json; updateUserConfig keeps the login token +
// workspaceRoot and refuses a corrupt file; `autodev defaults` / `providers
// --json` round-trip through ~/.autodev/config.json; provider status is
// existence-only and lists the real PROVIDERS map.
// Run: node test/runnerDefaults.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './_tmp.mjs';


const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = makeTmp('autodev-runner-defaults-');
const HOME = path.join(TMP, 'home');
fs.mkdirSync(HOME, { recursive: true });
process.env.HOME = HOME;            // os.homedir() → scratch HOME (config.json lives here)
process.env.USERPROFILE = HOME;

const rd = await import('../out/core/runnerDefaults.js');
const uc = await import('../out/core/userConfig.js');
const ps = await import('../out/core/providerStatus.js');
const { PROVIDERS } = await import('../out/providers.js');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };
console.log('runnerDefaults smoke');

// ── helpers ────────────────────────────────────────────────────────────────
ok('providerFamily / modelKeyForProvider', () => {
  assert.equal(rd.providerFamily('grok-acp'), 'grok');
  assert.equal(rd.providerFamily('Claude-TUI'), 'claude');
  assert.equal(rd.providerFamily(undefined), '');
  assert.equal(rd.modelKeyForProvider('grok-acp'), 'grokModel');
  assert.equal(rd.modelKeyForProvider('opencode-sdk'), 'opencodeModel');
  assert.equal(rd.modelKeyForProvider('copilot-cli'), 'copilotModel');
  assert.equal(rd.modelKeyForProvider('claude'), 'claudeModel');
  assert.equal(rd.modelKeyForProvider('nope-x'), undefined);
  assert.equal(rd.isProviderId('grok-acp'), true);
  assert.equal(rd.isProviderId('grok'), false);
});

ok('runnerDefaultsFromConfig: invalid provider ignored, shorthand model, per-family wins', () => {
  assert.deepEqual(rd.runnerDefaultsFromConfig({}), { provider: undefined, models: {} });
  assert.deepEqual(rd.runnerDefaultsFromConfig(null), { provider: undefined, models: {} });
  assert.deepEqual(rd.runnerDefaultsFromConfig({ defaultProvider: 'bogus', defaultModel: 'x' }),
    { provider: undefined, models: {} });
  assert.deepEqual(rd.runnerDefaultsFromConfig({ defaultProvider: 'grok-acp', defaultModel: 'grok-4' }),
    { provider: 'grok-acp', models: { grok: 'grok-4' } });
  assert.deepEqual(rd.runnerDefaultsFromConfig({
    defaultProvider: 'grok-acp', defaultModel: 'grok-4', defaultModels: { grok: 'grok-code', Claude: ' opus ', copilot: '' },
  }), { provider: 'grok-acp', models: { grok: 'grok-code', claude: 'opus' } });
});

// ── provider precedence ────────────────────────────────────────────────────
ok('provider: flag > agent > user default > built-in', () => {
  const r = (i) => rd.resolveRunnerProvider({ builtIn: 'claude-tui', ...i });
  assert.deepEqual(r({ flag: 'opencode-cli', agent: 'claude-cli', user: 'grok-acp' }), { provider: 'opencode-cli', source: 'flag' });
  assert.deepEqual(r({ agent: 'claude-cli', user: 'grok-acp' }), { provider: 'claude-cli', source: 'agent' });
  assert.deepEqual(r({ user: 'grok-acp' }), { provider: 'grok-acp', source: 'user-default' });
  assert.deepEqual(r({}), { provider: 'claude-tui', source: 'built-in' });
});

ok('provider: nothing set → exactly the old built-ins (start=claude-tui, office=claude-cli)', () => {
  assert.equal(rd.resolveRunnerProvider({ builtIn: 'claude-tui' }).provider, 'claude-tui');
  assert.equal(rd.resolveRunnerProvider({ agent: '', user: undefined, builtIn: 'claude-cli' }).provider, 'claude-cli');
});

ok('provider: invalid candidates (bare family, junk, empty) are skipped', () => {
  assert.deepEqual(rd.resolveRunnerProvider({ flag: '', agent: 'grok', user: 'grok-acp', builtIn: 'claude-tui' }),
    { provider: 'grok-acp', source: 'user-default' });
  assert.deepEqual(rd.resolveRunnerProvider({ agent: 'junk', user: 'nope', builtIn: 'claude-tui' }),
    { provider: 'claude-tui', source: 'built-in' });
});

// ── model precedence ───────────────────────────────────────────────────────
ok('model: flag > agent > user default > runner default', () => {
  const m = (i) => rd.resolveRunnerModel({ provider: 'grok-acp', ...i });
  assert.deepEqual(m({ flag: 'f', agent: 'a', userModels: { grok: 'u' } }), { model: 'f', source: 'flag' });
  assert.deepEqual(m({ agent: 'a', userModels: { grok: 'u' } }), { model: 'a', source: 'agent' });
  assert.deepEqual(m({ agent: '  ', userModels: { grok: 'u' } }), { model: 'u', source: 'user-default' });
  assert.deepEqual(m({}), { model: '', source: 'runner-default' });
});

ok('model: user default only applies to its own family', () => {
  assert.deepEqual(rd.resolveRunnerModel({ provider: 'claude-cli', userModels: { grok: 'grok-4' } }),
    { model: '', source: 'runner-default' });
  assert.deepEqual(rd.resolveRunnerModel({ provider: 'grok-tui', userModels: { grok: 'grok-4' } }),
    { model: 'grok-4', source: 'user-default' });
});

ok('model: a --model flag is scoped to its runner family', () => {
  assert.equal(rd.resolveRunnerModel({ provider: 'opencode-cli', flag: 'grok-4', flagFamily: 'grok-acp' }).source, 'runner-default');
  assert.equal(rd.resolveRunnerModel({ provider: 'grok-cli', flag: 'grok-4', flagFamily: 'grok-acp' }).model, 'grok-4');
});

// ── runtime overlay ────────────────────────────────────────────────────────
ok('applyRuntimeModel: unregistered root is a no-op (extension / send untouched)', () => {
  rd.clearRuntimeModel();
  rd.__setUserConfigLoaderForTest(() => ({ defaultProvider: 'grok-acp', defaultModels: { grok: 'grok-4' } }));
  const s = { grokModel: '' };
  assert.equal(rd.applyRuntimeModel(s, 'grok-acp', path.join(TMP, 'ws-unreg')), null);
  assert.equal(s.grokModel, '');
});

ok('applyRuntimeModel: registered root gets user default; agent model wins; flag wins over both', () => {
  const ws = path.join(TMP, 'ws1');
  rd.registerRuntimeModel(ws, {});
  const a = { grokModel: '' };
  assert.deepEqual(rd.applyRuntimeModel(a, 'grok-acp', ws), { model: 'grok-4', source: 'user-default' });
  assert.equal(a.grokModel, 'grok-4');
  const b = { grokModel: 'grok-code' };
  assert.deepEqual(rd.applyRuntimeModel(b, 'grok-acp', ws), { model: 'grok-code', source: 'agent' });
  rd.registerRuntimeModel(ws + path.sep, { flagModel: 'grok-flag', flagProvider: 'grok-acp' }); // path-normalized key
  const c = { grokModel: 'grok-code' };
  assert.equal(rd.applyRuntimeModel(c, 'grok-acp', ws).model, 'grok-flag');
  // rate-limit fallback to another family keeps that family's own model
  const d = { opencodeModel: 'oc-own' };
  assert.deepEqual(rd.applyRuntimeModel(d, 'opencode-cli', ws), { model: 'oc-own', source: 'agent' });
});

ok('applyRuntimeModel: never writes .autodev/settings.json', () => {
  const ws = path.join(TMP, 'ws2');
  fs.mkdirSync(path.join(ws, '.autodev'), { recursive: true });
  const file = path.join(ws, '.autodev', 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ provider: 'grok-acp' }));
  rd.registerRuntimeModel(ws, {});
  rd.applyRuntimeModel({ grokModel: '' }, 'grok-acp', ws);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { provider: 'grok-acp' });
  rd.clearRuntimeModel();
  rd.__setUserConfigLoaderForTest();
});

// ── config file ────────────────────────────────────────────────────────────
const CFG = path.join(HOME, '.autodev', 'config.json');
ok('updateUserConfig: merges, keeps token + workspaceRoot, removes cleared keys', () => {
  fs.mkdirSync(path.dirname(CFG), { recursive: true });
  fs.writeFileSync(CFG, JSON.stringify({ baseUrl: 'https://x.test', token: 'pat_TEST', workspaceRoot: '/w' }));
  assert.equal(uc.updateUserConfig({ defaultProvider: 'grok-acp', defaultModels: { grok: 'grok-4' } }), true);
  let j = JSON.parse(fs.readFileSync(CFG, 'utf8'));
  assert.equal(j.token, 'pat_TEST'); assert.equal(j.workspaceRoot, '/w');
  assert.equal(j.defaultProvider, 'grok-acp'); assert.deepEqual(j.defaultModels, { grok: 'grok-4' });
  assert.equal(uc.updateUserConfig({ defaultProvider: '', defaultModels: {} }), true);
  j = JSON.parse(fs.readFileSync(CFG, 'utf8'));
  assert.equal('defaultProvider' in j, false); assert.equal('defaultModels' in j, false);
  assert.equal(j.token, 'pat_TEST');
  if (process.platform !== 'win32') { assert.equal(fs.statSync(CFG).mode & 0o777, 0o600); }
});

ok('updateUserConfig: refuses to rewrite a corrupt config (login never lost)', () => {
  const bad = path.join(TMP, 'bad.json');
  fs.writeFileSync(bad, '{not json');
  assert.equal(uc.updateUserConfig({ defaultProvider: 'grok-acp' }, bad), false);
  assert.equal(fs.readFileSync(bad, 'utf8'), '{not json');
});

ok('loadUserConfig parses the new keys; saveUserConfig (login) preserves them', () => {
  fs.writeFileSync(CFG, JSON.stringify({ token: 'pat_TEST', defaultProvider: ' grok-acp ', defaultModel: 'g', defaultModels: { grok: 'grok-4', x: '' } }));
  const c = uc.loadUserConfig();
  assert.equal(c.defaultProvider, 'grok-acp'); assert.equal(c.defaultModel, 'g');
  assert.deepEqual(c.defaultModels, { grok: 'grok-4' });
  uc.saveUserConfig({ baseUrl: 'https://y.test', token: 'pat_NEW' });
  const j = JSON.parse(fs.readFileSync(CFG, 'utf8'));
  assert.equal(j.defaultProvider, ' grok-acp '); assert.deepEqual(j.defaultModels, { grok: 'grok-4', x: '' });
});

// ── provider status ────────────────────────────────────────────────────────
ok('listProviderStatus: real PROVIDERS map, install + sign-in from existence only', () => {
  const seen = [];
  const rows = ps.listProviderStatus({
    platform: 'linux', env: {}, homedir: () => '/h',
    fileExists: (p) => { seen.push(p); return p === path.join('/h', '.grok', 'auth.json'); },
    detectBin: (b) => (b === 'grok' ? '/usr/bin/grok' : null),
  });
  assert.deepEqual(rows.map((r) => r.id), Object.keys(PROVIDERS));
  const g = rows.find((r) => r.id === 'grok-acp');
  assert.equal(g.installed, true); assert.equal(g.auth, 'signed-in'); assert.equal(g.runMode, 'ACP loop'); assert.equal(g.hint, '');
  const c = rows.find((r) => r.id === 'claude-tui');
  assert.equal(c.installed, false); assert.match(c.hint, /Install Claude Code/);
  assert.equal(c.auth, 'signed-out');
  assert.equal(rows.find((r) => r.id === 'opencode-cli').auth, 'unknown');
  assert.equal(rows.find((r) => r.id === 'copilot-sdk').auth, 'unknown');
  assert.equal(rows.find((r) => r.id === 'dummy').internal, true);
});

ok('detectAuth: env keys count as signed in; mac claude is unknown, not signed-out', () => {
  const base = { homedir: () => '/h', fileExists: () => false };
  assert.equal(ps.detectAuth('grok', { ...base, platform: 'linux', env: { XAI_API_KEY: 'k' } }), 'signed-in');
  assert.equal(ps.detectAuth('claude', { ...base, platform: 'darwin', env: {} }), 'unknown');
  assert.equal(ps.detectAuth('claude', { ...base, platform: 'linux', env: {} }), 'signed-out');
  assert.equal(ps.detectAuth('copilot', { ...base, platform: 'linux', env: { GH_TOKEN: 't' } }), 'signed-in');
});

// ── CLI surface (scratch HOME) ─────────────────────────────────────────────
const BIN = path.join(HERE, '..', 'bin', 'autodev.js');
const cli = (...args) => {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    env: { ...process.env, HOME, USERPROFILE: HOME, NO_COLOR: '1' }, encoding: 'utf8', timeout: 60000,
  });
  return r;
};

ok('`autodev defaults --provider grok-acp --model grok-4 --json` writes config.json', () => {
  fs.writeFileSync(CFG, JSON.stringify({ token: 'pat_TEST' }));
  const r = cli('defaults', '--provider', 'grok-acp', '--model', 'grok-4', '--json');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { provider: 'grok-acp', models: { grok: 'grok-4' } });
  const j = JSON.parse(fs.readFileSync(CFG, 'utf8'));
  assert.equal(j.token, 'pat_TEST');
  assert.equal(j.defaultProvider, 'grok-acp'); assert.deepEqual(j.defaultModels, { grok: 'grok-4' });
});

ok('`autodev defaults` rejects an unknown runner and leaves config alone', () => {
  const before = fs.readFileSync(CFG, 'utf8');
  const r = cli('defaults', '--provider', 'grok', '--json');
  assert.notEqual(r.status, 0);
  assert.equal(fs.readFileSync(CFG, 'utf8'), before);
});

ok('`autodev providers --json` lists every runner + the defaults', () => {
  const r = cli('providers', '--json');
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(j.providers.map((p) => p.id), Object.keys(PROVIDERS));
  assert.deepEqual(j.defaults, { provider: 'grok-acp', models: { grok: 'grok-4' } });
  for (const p of j.providers) { assert.ok(['signed-in', 'signed-out', 'unknown'].includes(p.auth)); }
});

ok('`autodev defaults --clear` removes only the default keys', () => {
  const r = cli('defaults', '--clear', '--json');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { provider: null, models: {} });
  assert.deepEqual(JSON.parse(fs.readFileSync(CFG, 'utf8')), { token: 'pat_TEST' });
});

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${pass} passed`);
