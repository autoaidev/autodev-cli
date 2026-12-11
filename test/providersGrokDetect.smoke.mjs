// Offline smoke — `autodev providers` finds grok exactly where the runner does.
//
// THE BUG: providerStatus only looked for `grok` on PATH, while the grok runner
// (providers/grok/tui.ts) also runs ~/.grok/bin/grok (grok's default install dir,
// usually NOT on PATH). So `autodev providers` said "NOT INSTALLED" for a grok the
// loop ran fine — and it ignored GROK_HOME for both the binary and auth.json.
//
// THE FIX: one resolver (core/binDetect resolveGrokBin: GROK_BIN > $GROK_HOME/bin
// > ~/.grok/bin > PATH) used by BOTH the runner and providerStatus, and the
// resolved path is reported (binPath). This locks it with fake, never-executed
// `grok` scripts in temp dirs and a PATH that has no grok.
//
// Run: node test/providersGrokDetect.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { listProviderStatus } = await import('../out/core/providerStatus.js');
const { resolveGrokBin } = await import('../out/core/binDetect.js');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
/** A fake executable `grok` — a placeholder script, never run by this test. */
function fakeGrok(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, 'grok');
  fs.writeFileSync(p, '#!/bin/sh\necho fake-grok\n', { mode: 0o755 });
  return p;
}

const EMPTY_PATH = tmp('autodev-nopath-');           // a PATH dir with no grok in it
const noGrokOnPath = () => null;                      // injected PATH probe: grok absent
const grokRows = (rows) => rows.filter((r) => r.family === 'grok');

console.log('providers grok detection: GROK_HOME + ~/.grok/bin (same resolver as the runner)');

// ---------------------------------------------------------------------------
// 1. GROK_HOME/bin/grok, nothing on PATH, empty HOME.
// ---------------------------------------------------------------------------
{
  const home = tmp('autodev-home-');
  const grokHome = tmp('autodev-grokhome-');
  const bin = fakeGrok(path.join(grokHome, 'bin'));
  const env = { PATH: EMPTY_PATH, GROK_HOME: grokHome };

  ok('status: every grok runner is installed at $GROK_HOME/bin/grok', () => {
    const rows = grokRows(listProviderStatus({ env, homedir: () => home, detectBin: noGrokOnPath }));
    assert.equal(rows.length, 3, 'grok-cli, grok-tui, grok-acp');
    for (const r of rows) {
      assert.equal(r.installed, true, `${r.id} installed`);
      assert.equal(r.binPath, bin, `${r.id} reports the resolved path`);
    }
  });

  ok('runner resolution spawns the very same path', () => {
    const r = resolveGrokBin({ env, homedir: () => home, platform: 'linux' });
    assert.equal(r.command, bin);
    assert.equal(r.source, 'grok-home');
  });

  ok('auth.json under GROK_HOME counts as signed in', () => {
    const before = grokRows(listProviderStatus({ env, homedir: () => home, detectBin: noGrokOnPath }))[0];
    assert.equal(before.auth, 'signed-out');
    fs.writeFileSync(path.join(grokHome, 'auth.json'), '{}');   // existence only; never read
    const after = grokRows(listProviderStatus({ env, homedir: () => home, detectBin: noGrokOnPath }))[0];
    assert.equal(after.auth, 'signed-in');
  });
}

// ---------------------------------------------------------------------------
// 2. ~/.grok/bin/grok (grok's default install), no GROK_HOME, nothing on PATH.
// ---------------------------------------------------------------------------
{
  const home = tmp('autodev-home-');
  const bin = fakeGrok(path.join(home, '.grok', 'bin'));
  const env = { PATH: EMPTY_PATH };

  ok('status: installed at ~/.grok/bin/grok', () => {
    for (const r of grokRows(listProviderStatus({ env, homedir: () => home, detectBin: noGrokOnPath }))) {
      assert.equal(r.installed, true, `${r.id} installed`);
      assert.equal(r.binPath, bin);
    }
  });
  ok('runner resolution agrees', () => {
    const r = resolveGrokBin({ env, homedir: () => home, platform: 'linux' });
    assert.deepEqual([r.command, r.source], [bin, 'home']);
  });
}

// ---------------------------------------------------------------------------
// 3. Nothing anywhere → not installed, empty path; GROK_BIN wins over the dirs.
// ---------------------------------------------------------------------------
{
  const home = tmp('autodev-home-');
  ok('no grok anywhere → NOT installed, binPath ""', () => {
    for (const r of grokRows(listProviderStatus({ env: { PATH: EMPTY_PATH }, homedir: () => home, detectBin: noGrokOnPath }))) {
      assert.equal(r.installed, false);
      assert.equal(r.binPath, '');
      assert.ok(r.hint, 'has an install hint');
    }
    const r = resolveGrokBin({ env: { PATH: EMPTY_PATH }, homedir: () => home, platform: 'linux' });
    assert.deepEqual([r.path, r.command, r.source], [null, 'grok', null], 'runner falls back to the bare name');
  });

  const elsewhere = fakeGrok(tmp('autodev-grokbin-'));
  fakeGrok(path.join(home, '.grok', 'bin'));
  ok('GROK_BIN overrides the install dirs (status + runner)', () => {
    const env = { PATH: EMPTY_PATH, GROK_BIN: elsewhere };
    const row = grokRows(listProviderStatus({ env, homedir: () => home }))[0];
    assert.equal(row.installed, true);
    assert.equal(row.binPath, elsewhere);
    assert.equal(resolveGrokBin({ env, homedir: () => home, platform: 'linux' }).command, elsewhere);
  });
}

// ---------------------------------------------------------------------------
// 4. End to end through the real command: `autodev providers --json` in a child
//    with a temp HOME + GROK_HOME and a PATH holding no grok. (Runs the AutoDev
//    CLI only — the fake grok is never executed.)
// ---------------------------------------------------------------------------
{
  const home = tmp('autodev-home-');
  const grokHome = tmp('autodev-grokhome-');
  const bin = fakeGrok(path.join(grokHome, 'bin'));
  ok('`autodev providers --json` reports grok installed at $GROK_HOME/bin/grok', () => {
    const env = { HOME: home, USERPROFILE: home, PATH: EMPTY_PATH, GROK_HOME: grokHome };
    const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'bin', 'autodev.js'), 'providers', '--json'],
      { env, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });
    const json = JSON.parse(out.slice(out.indexOf('{')));
    const rows = json.providers.filter((p) => p.family === 'grok');
    assert.equal(rows.length, 3);
    for (const r of rows) {
      assert.equal(r.installed, true, `${r.id} installed`);
      assert.equal(r.binPath, bin);
    }
  });
}

console.log(`\n${pass} passed`);
