// office workspace-root smoke — `autodev office <slug>` must agree with the
// desktop app's configurable workspace root.
//
// Locks the resolution order: --base-dir > env AUTODEV_WORKSPACE_ROOT/<slug> >
// config workspaceRoot/<slug> > ~/.autodev/offices/<slug>; empty values are
// skipped, relative ones skipped with a ONE-TIME warning; Windows roots
// (D:\AutoDev) resolve correctly; `autodev login` keeps the app's workspaceRoot.
// Run: node test/officeRoot.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveOfficeRoot, safeSeg } from '../out/core/officeRoot.js';

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  \u2713', name); pass++; };
const HOME = path.join(path.sep, 'home', 'u');
const quiet = { warn: () => {} };

console.log('officeRoot smoke');

ok('default is ~/.autodev/offices/<slug> when nothing is set', () => {
  assert.equal(
    resolveOfficeRoot('my-office', { env: {}, config: {}, homedir: HOME }),
    path.join(HOME, '.autodev', 'offices', 'my-office'));
});

ok('slug is sanitised (no traversal)', () => {
  assert.equal(safeSeg('../evil/../x'), 'evil-..-x');
  assert.equal(
    resolveOfficeRoot('../../etc', { env: {}, homedir: HOME }),
    path.join(HOME, '.autodev', 'offices', 'etc'));
});

ok('config workspaceRoot → <root>/<slug>', () => {
  assert.equal(
    resolveOfficeRoot('o1', { env: {}, config: { workspaceRoot: '/data/AutoDev' }, homedir: HOME }),
    path.join('/data/AutoDev', 'o1'));
});

ok('env beats config', () => {
  assert.equal(
    resolveOfficeRoot('o1', {
      env: { AUTODEV_WORKSPACE_ROOT: '/env/root' },
      config: { workspaceRoot: '/data/AutoDev' }, homedir: HOME,
    }),
    path.join('/env/root', 'o1'));
});

ok('--base-dir beats env + config and is the office folder itself', () => {
  assert.equal(
    resolveOfficeRoot('o1', {
      baseDir: '/explicit/office',
      env: { AUTODEV_WORKSPACE_ROOT: '/env/root' },
      config: { workspaceRoot: '/data/AutoDev' }, homedir: HOME,
    }),
    path.resolve('/explicit/office'));
});

ok('relative --base-dir resolves against cwd (unchanged behaviour)', () => {
  assert.equal(resolveOfficeRoot('o1', { baseDir: 'rel/dir', env: {} }), path.resolve('rel/dir'));
});

ok('empty / whitespace env and config are ignored', () => {
  assert.equal(
    resolveOfficeRoot('o1', { env: { AUTODEV_WORKSPACE_ROOT: '  ' }, config: { workspaceRoot: '' }, homedir: HOME }),
    path.join(HOME, '.autodev', 'offices', 'o1'));
  assert.equal(
    resolveOfficeRoot('o1', { env: { AUTODEV_WORKSPACE_ROOT: '' }, config: { workspaceRoot: '/cfg' }, homedir: HOME }),
    path.join('/cfg', 'o1'));
});

ok('relative env is ignored (falls through to config) with ONE warning', () => {
  const warnings = [];
  const opts = {
    env: { AUTODEV_WORKSPACE_ROOT: 'relative/root' },
    config: { workspaceRoot: '/cfg' }, homedir: HOME, warn: (m) => warnings.push(m),
  };
  assert.equal(resolveOfficeRoot('o1', opts), path.join('/cfg', 'o1'));
  assert.equal(resolveOfficeRoot('o2', opts), path.join('/cfg', 'o2'));
  assert.equal(warnings.length, 1, 'warned exactly once');
  assert.match(warnings[0], /AUTODEV_WORKSPACE_ROOT/);
});

ok('relative config is ignored (falls to default)', () => {
  assert.equal(
    resolveOfficeRoot('o1', { env: {}, config: { workspaceRoot: 'AutoDev' }, homedir: HOME, ...quiet }),
    path.join(HOME, '.autodev', 'offices', 'o1'));
});

ok('Windows: D:\\AutoDev from config / env', () => {
  const w = path.win32;
  assert.equal(
    resolveOfficeRoot('o1', { env: {}, config: { workspaceRoot: 'D:\\AutoDev' }, homedir: 'C:\\Users\\me', pathImpl: w }),
    'D:\\AutoDev\\o1');
  assert.equal(
    resolveOfficeRoot('o1', { env: { AUTODEV_WORKSPACE_ROOT: 'D:/AutoDev/' }, homedir: 'C:\\Users\\me', pathImpl: w }),
    'D:\\AutoDev\\o1');
  assert.equal(
    resolveOfficeRoot('o1', { env: {}, homedir: 'C:\\Users\\me', pathImpl: w }),
    'C:\\Users\\me\\.autodev\\offices\\o1');
  // Drive-relative 'D:AutoDev' is not absolute → ignored.
  assert.equal(
    resolveOfficeRoot('o1', { env: {}, config: { workspaceRoot: 'D:AutoDev' }, homedir: 'C:\\Users\\me', pathImpl: w, ...quiet }),
    'C:\\Users\\me\\.autodev\\offices\\o1');
});

// userConfig: workspaceRoot is read, and `autodev login` (saveUserConfig) does not
// wipe the app-written key. os.homedir() honours $HOME on POSIX.
if (process.platform !== 'win32') {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-officeroot-'));
  const prevHome = process.env.HOME;
  process.env.HOME = tmpHome;
  try {
    const { loadUserConfig, saveUserConfig, userConfigPath } = await import('../out/core/userConfig.js');
    ok('loadUserConfig reads workspaceRoot; saveUserConfig preserves it', () => {
      fs.mkdirSync(path.dirname(userConfigPath()), { recursive: true });
      fs.writeFileSync(userConfigPath(), JSON.stringify({ workspaceRoot: '/mnt/big/AutoDev', other: 1 }));
      assert.equal(loadUserConfig().workspaceRoot, '/mnt/big/AutoDev');
      saveUserConfig({ baseUrl: 'https://x.test/', token: 'pat_test' });
      const raw = JSON.parse(fs.readFileSync(userConfigPath(), 'utf8'));
      assert.equal(raw.workspaceRoot, '/mnt/big/AutoDev');
      assert.equal(raw.other, 1);
      assert.equal(raw.baseUrl, 'https://x.test');
      assert.equal(raw.token, 'pat_test');
      const cfg = loadUserConfig();
      assert.equal(cfg.workspaceRoot, '/mnt/big/AutoDev');
      assert.equal(cfg.token, 'pat_test');
    });
  } finally {
    process.env.HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

console.log(`officeRoot smoke: ${pass} passed`);
