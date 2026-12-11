// Offline smoke — init/connect must not plant a defaulted resumeSession:false,
// and a legacy full-defaults dump carrying one is migrated by the loop default.
//
// The bug: loop agents default resumeSession=true UNLESS the user set it
// explicitly (hasExplicitSetting). But `init`, `connect` (and `office`, which
// binds through connect's applyWsUrl) persisted the full {...SETTINGS_DEFAULTS}
// spread, so `resumeSession: false` landed on disk, looked explicit, and the loop
// default never applied — opencode loops kept minting a new session every turn.
//
// Covers:
//   a. `autodev init` into a temp dir writes no resumeSession key
//   b. connect's save path (applyWsUrl) writes no resumeSession key
//   c. a legacy full-defaults dump with resumeSession:false → loop flips to true
//   d. a sparse explicit {resumeSession:false} is honored
//   e. a full dump whose false is marked explicit (`_explicit`) is honored
//      (the loop marks it once it resolves the default, so migration runs once)
//   f. deprecated settings are listed (profilePath) and `init --profile` still
//      takes effect via customProfileRefs
// Fully offline (FAKE placeholder token only). Run after `npm run build`:
//   node test/resumeSessionNotPersisted.smoke.mjs
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SETTINGS_DEFAULTS, hasExplicitSetting, hasExplicitUserSetting, isDefaultsDump,
  loadSettingsForRoot, markExplicitSetting, settingsWritePath, applyLoopResumeDefault,
  DEPRECATED_SETTINGS, deprecatedSettingWarning,
} from '../out/core/settingsLoader.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const cliJs = path.join(here, '..', 'bin', 'autodev.js');
// Isolate user-level config writes (applyWsUrl also touches ~/.claude etc.).
const fakeHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-home-')));
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
const { applyWsUrl } = await import('../out/connect.js');

let passed = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); console.log('  ok:', msg); passed++; };
const tmp = (tag) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `autodev-${tag}-`)));
const readRaw = (root) => JSON.parse(fs.readFileSync(settingsWritePath(root), 'utf8'));
function writeRaw(root, raw) {
  fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
  fs.writeFileSync(settingsWritePath(root), JSON.stringify(raw, null, 2), 'utf8');
}

/** The exact decision TaskLoop.init makes at loop start (the real exported helper). */
function applyLoopDefault(root) {
  const r = applyLoopResumeDefault(root);
  return { effective: r.resumeSession, wrote: r.wrote, migrated: r.migrated };
}

// Child CLI env: no inherited TTY/app quirks; never leak anything.
const childEnv = { ...process.env };
delete childEnv.ELECTRON_RUN_AS_NODE;

// a. `autodev init` writes no resumeSession.
{
  const root = tmp('init-noresume');
  execFileSync(process.execPath, [cliJs, 'init', root, '--no-hooks', '-p', 'opencode-cli'], { env: childEnv, stdio: 'pipe' });
  const raw = readRaw(root);
  ok(!('resumeSession' in raw), 'init: settings.json has no resumeSession key');
  ok(raw.provider === 'opencode-cli' && raw.hooksEnabled === true, 'init: other keys still written (provider, hooksEnabled)');
  ok(hasExplicitSetting(root, 'resumeSession') === false, 'init: resumeSession not explicit → loop default applies');
  ok(applyLoopDefault(root).effective === true, 'init: loop start resolves resumeSession=true');
  fs.rmSync(root, { recursive: true, force: true });
}

// b. connect's save path (applyWsUrl; also what `office` uses) writes none.
{
  const root = tmp('connect-noresume');
  applyWsUrl(root, 'ws://127.0.0.1:9/ws?token=FAKE_TOKEN_PLACEHOLDER&endpoint=fake-agent');
  const raw = readRaw(root);
  ok(!('resumeSession' in raw), 'connect: settings.json has no resumeSession key');
  ok(raw.autoStartLoop === true && raw.hooksEnabled === true && typeof raw.wsUrl === 'string' && raw.wsUrl.startsWith('ws://'),
    'connect: wsUrl/autoStartLoop/hooksEnabled still persisted');
  // A re-connect over a file that already has resumeSession keeps it (never erased).
  const withTrue = { ...raw, resumeSession: true };
  writeRaw(root, withTrue);
  applyWsUrl(root, 'ws://127.0.0.1:9/ws?token=FAKE_TOKEN_PLACEHOLDER&endpoint=fake-agent');
  ok(readRaw(root).resumeSession === true, 'connect: an existing resumeSession value is preserved on re-bind');
  fs.rmSync(root, { recursive: true, force: true });
}

// c. Legacy full-defaults dump with resumeSession:false → migrated to true.
{
  const root = tmp('legacy-dump');
  writeRaw(root, {
    ...SETTINGS_DEFAULTS, provider: 'opencode-cli', hooksEnabled: true, autoStartLoop: true,
    wsUrl: 'ws://127.0.0.1:9/ws?token=FAKE_TOKEN_PLACEHOLDER&endpoint=fake-agent',
  });
  ok(isDefaultsDump(readRaw(root)) === true, 'legacy dump: detected as a full defaults dump');
  ok(hasExplicitSetting(root, 'resumeSession') === true, 'legacy dump: key IS present on disk');
  ok(hasExplicitUserSetting(root, 'resumeSession') === false, 'legacy dump: but not a user choice');
  const r = applyLoopDefault(root);
  ok(r.effective === true && r.wrote === true, 'legacy dump: loop flips to true and persists');
  ok(readRaw(root).resumeSession === true && readRaw(root).provider === 'opencode-cli', 'legacy dump: true on disk, other keys kept');
  ok(hasExplicitUserSetting(root, 'resumeSession') === true, 'legacy dump: once true it is stable (non-default)');
  // Migration happens ONCE: a later deliberate flip back to false — even through a
  // full-dump writer like the sidebar / pre-hook `config set` — is honored.
  const dumped = { ...SETTINGS_DEFAULTS, ...loadSettingsForRoot(root), resumeSession: false };
  writeRaw(root, dumped);
  ok(isDefaultsDump(readRaw(root)) === true, 'post-migration: rewritten as a full dump with false');
  const r2 = applyLoopDefault(root);
  ok(r2.effective === false && r2.wrote === false, 'post-migration: flip back to false is honored (not migrated again)');
  fs.rmSync(root, { recursive: true, force: true });
}

// c2. LEGACY .vscode/autodev.json (no canonical file) full dump → migrated, and
// the canonical file written by the migration carries EVERY key (a one-key
// canonical file would shadow the legacy one and lose wsUrl/provider).
{
  const root = tmp('legacy-vscode');
  fs.mkdirSync(path.join(root, '.vscode'), { recursive: true });
  fs.writeFileSync(path.join(root, '.vscode', 'autodev.json'), JSON.stringify({
    ...SETTINGS_DEFAULTS, provider: 'opencode-cli',
    wsUrl: 'ws://127.0.0.1:9/ws?token=FAKE_TOKEN_PLACEHOLDER&endpoint=fake-agent',
  }, null, 2));
  const r = applyLoopDefault(root);
  ok(r.effective === true && r.wrote === true && r.migrated === true, 'legacy .vscode file: migrated to true');
  const after = loadSettingsForRoot(root);
  ok(after.resumeSession === true && after.provider === 'opencode-cli' && after.wsUrl.includes('endpoint=fake-agent'),
    'legacy .vscode file: canonical file keeps provider + wsUrl (not shadowed)');
  fs.rmSync(root, { recursive: true, force: true });
}

// d. Sparse explicit false → honored.
{
  const root = tmp('sparse-false');
  writeRaw(root, { provider: 'opencode-cli', resumeSession: false });
  ok(isDefaultsDump(readRaw(root)) === false, 'sparse: not a defaults dump');
  ok(hasExplicitUserSetting(root, 'resumeSession') === true, 'sparse: explicit false counts as a user choice');
  const r = applyLoopDefault(root);
  ok(r.effective === false && r.wrote === false, 'sparse: loop honors false, nothing rewritten');
  fs.rmSync(root, { recursive: true, force: true });
}

// e. Full dump + `_explicit` marker (what `config set resumeSession false` records).
{
  const root = tmp('marked-false');
  writeRaw(root, { ...SETTINGS_DEFAULTS, provider: 'opencode-cli' });
  markExplicitSetting(root, 'resumeSession');
  markExplicitSetting(root, 'resumeSession'); // idempotent
  const raw = readRaw(root);
  ok(Array.isArray(raw._explicit) && raw._explicit.filter((k) => k === 'resumeSession').length === 1, 'marker: recorded once');
  ok(raw.provider === 'opencode-cli' && raw.resumeSession === false, 'marker: other keys untouched');
  ok(hasExplicitUserSetting(root, 'resumeSession') === true, 'marker: dumped false is now explicit');
  ok(applyLoopDefault(root).effective === false, 'marker: loop honors the explicit false');
  // The marker survives a full-dump rewrite (loadSettingsForRoot keeps unknown raw keys).
  const reloaded = loadSettingsForRoot(root);
  ok(Array.isArray(reloaded._explicit), 'marker: survives the {...defaults, ...raw} merge used by dump writers');
  fs.rmSync(root, { recursive: true, force: true });
}

// f. Deprecated settings.
{
  ok(typeof DEPRECATED_SETTINGS.profilePath === 'string', 'deprecated: profilePath listed with a reason');
  ok('profilePath' in SETTINGS_DEFAULTS, 'deprecated: profilePath kept in SETTINGS_DEFAULTS (existing files still parse)');
  for (const k of Object.keys(DEPRECATED_SETTINGS)) {
    ok(k in SETTINGS_DEFAULTS, `deprecated: ${k} is a real schema key`);
  }
  ok(/deprecated/.test(deprecatedSettingWarning('profilePath') ?? ''), 'deprecated: warning text for profilePath');
  ok(deprecatedSettingWarning('loopInterval') === undefined, 'deprecated: live key has no warning');
  for (const live of ['taskCheckInMinutes', 'opencodeTimeout', 'opencodeChunkTimeout', 'opencodeCacheEnabled']) {
    ok(!(live in DEPRECATED_SETTINGS), `deprecated: ${live} is wired, not deprecated`);
  }
  const root = tmp('init-profile');
  // A relative --profile is resolved against the caller's cwd (not the workspace).
  const callerCwd = tmp('init-caller');
  execFileSync(process.execPath, [cliJs, 'init', root, '--no-hooks', '--profile', 'docs/MY_PROFILE.md'], { env: childEnv, stdio: 'pipe', cwd: callerCwd });
  const raw = readRaw(root);
  ok(Array.isArray(raw.customProfileRefs) && raw.customProfileRefs.includes(path.join(callerCwd, 'docs', 'MY_PROFILE.md')),
    'init --profile: path (resolved against the caller cwd) added to customProfileRefs');
  fs.rmSync(callerCwd, { recursive: true, force: true });
  fs.rmSync(root, { recursive: true, force: true });
}

fs.rmSync(fakeHome, { recursive: true, force: true });
console.log(`\nresumeSessionNotPersisted.smoke: ${passed} assertions passed`);
