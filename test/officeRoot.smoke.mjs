// office workspace-root smoke — `autodev office <slug>` must agree with the
// desktop app's configurable workspace root.
//
// Locks the resolution order: --base-dir > env AUTODEV_WORKSPACE_ROOT/<slug> >
// config workspaceRoot/<slug> > ~/.autodev/offices/<slug>; empty values are
// skipped, relative ones skipped with a ONE-TIME warning; Windows roots
// (D:\AutoDev) resolve correctly; `autodev login` keeps the app's workspaceRoot /
// workspaceLegacyRoots; offices are STICKY to whichever known root already holds
// them; slugs for app-shared roots match the app's officeSanitize.safeSeg.
// Run: node test/officeRoot.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveOfficeRoot, safeSeg, appSafeSeg } from '../out/core/officeRoot.js';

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

// Parity vectors: expected values produced by the REAL
// autodev-app/src/main/officeSanitize.ts safeSeg (verified when written).
ok('appSafeSeg matches the app sanitizer (parity vectors)', () => {
  const vectors = [
    ['my-office', 'my-office'],
    ['My Office', 'MyOffice'],
    ['Café Ünïcode', 'Cafncode'],
    ['办公室', 'x'],
    ['emoji🚀office', 'emojioffice'],
    ['..', 'x'],
    ['...', 'x'],
    ['../etc/passwd', 'etcpasswd'],
    ['.hidden', 'hidden'],
    ['a..b', 'a..b'],
    ['office.', 'office.'],
    ['trailing-', 'trailing-'],
    ['-leading', '-leading'],
    ['  spaces  ', 'spaces'],
    ['UPPER_case.v2', 'UPPER_case.v2'],
    ['a/b\\c', 'abc'],
    ['', 'x'],
    ['x'.repeat(70), 'x'.repeat(64)],
  ];
  for (const [input, want] of vectors) {
    assert.equal(appSafeSeg(input), want, `appSafeSeg(${JSON.stringify(input)})`);
  }
  assert.equal(appSafeSeg(undefined), 'x');
  assert.equal(appSafeSeg(null), 'x');
});

ok('app-shared roots use the app slug; default root keeps the legacy CLI slug', () => {
  assert.equal(
    resolveOfficeRoot('My Office', { env: {}, config: { workspaceRoot: '/cfg' }, homedir: HOME }),
    path.join('/cfg', 'MyOffice'));
  assert.equal(
    resolveOfficeRoot('My Office', { env: {}, config: {}, homedir: HOME }),
    path.join(HOME, '.autodev', 'offices', 'My-Office'));
});

// Sticky lookup across known roots, on real temp dirs.
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-sticky-'));
  const cur = path.join(tmp, 'new-root');
  const old1 = path.join(tmp, 'old-root-1');
  const old2 = path.join(tmp, 'old-root-2');
  const home = path.join(tmp, 'home');
  for (const d of [cur, old1, old2, home]) fs.mkdirSync(d, { recursive: true });
  const cfg = { workspaceRoot: cur, workspaceLegacyRoots: [old1, 'relative/legacy', '', old2] };
  try {
    ok('sticky: NEW office goes to the current root', () => {
      assert.equal(resolveOfficeRoot('fresh', { env: {}, config: cfg, homedir: home, ...quiet }), path.join(cur, 'fresh'));
    });
    ok('sticky: office in a legacy root stays there', () => {
      fs.mkdirSync(path.join(old2, 'existing'), { recursive: true });
      assert.equal(resolveOfficeRoot('existing', { env: {}, config: cfg, homedir: home, ...quiet }), path.join(old2, 'existing'));
    });
    ok('sticky: earlier legacy root wins over later one', () => {
      fs.mkdirSync(path.join(old1, 'both'), { recursive: true });
      fs.mkdirSync(path.join(old2, 'both'), { recursive: true });
      assert.equal(resolveOfficeRoot('both', { env: {}, config: cfg, homedir: home, ...quiet }), path.join(old1, 'both'));
    });
    ok('sticky: current root checked first', () => {
      fs.mkdirSync(path.join(cur, 'both'), { recursive: true });
      assert.equal(resolveOfficeRoot('both', { env: {}, config: cfg, homedir: home, ...quiet }), path.join(cur, 'both'));
    });
    ok('sticky: office already in the default ~/.autodev/offices stays there', () => {
      fs.mkdirSync(path.join(home, '.autodev', 'offices', 'old-office'), { recursive: true });
      assert.equal(
        resolveOfficeRoot('old-office', { env: {}, config: cfg, homedir: home, ...quiet }),
        path.join(home, '.autodev', 'offices', 'old-office'));
    });
    ok('sticky: env root is the current root; config root then counts as known', () => {
      const envRoot = path.join(tmp, 'env-root');
      fs.mkdirSync(path.join(cur, 'in-cfg'), { recursive: true });
      // the app's config workspaceRoot still holds offices when env overrides it
      assert.equal(
        resolveOfficeRoot('in-cfg', { env: { AUTODEV_WORKSPACE_ROOT: envRoot }, config: cfg, homedir: home, ...quiet }),
        path.join(cur, 'in-cfg'));
      assert.equal(
        resolveOfficeRoot('new-one', { env: { AUTODEV_WORKSPACE_ROOT: envRoot }, config: cfg, homedir: home, ...quiet }),
        path.join(envRoot, 'new-one'));
      fs.mkdirSync(path.join(old1, 'in-old'), { recursive: true });
      assert.equal(
        resolveOfficeRoot('in-old', { env: { AUTODEV_WORKSPACE_ROOT: envRoot }, config: cfg, homedir: home, ...quiet }),
        path.join(old1, 'in-old'));
    });
    ok('sticky: a FILE named like the office is not treated as an office', () => {
      fs.writeFileSync(path.join(old1, 'afile'), 'x');
      assert.equal(resolveOfficeRoot('afile', { env: {}, config: cfg, homedir: home, ...quiet }), path.join(cur, 'afile'));
    });
    ok('sticky: legacy roots only, no current → existing legacy office, else default', () => {
      const legOnly = { workspaceLegacyRoots: [old2] };
      assert.equal(resolveOfficeRoot('existing', { env: {}, config: legOnly, homedir: home }), path.join(old2, 'existing'));
      assert.equal(resolveOfficeRoot('brand-new', { env: {}, config: legOnly, homedir: home }),
        path.join(home, '.autodev', 'offices', 'brand-new'));
    });
    ok('--base-dir bypasses the sticky lookup', () => {
      assert.equal(resolveOfficeRoot('existing', { baseDir: path.join(tmp, 'explicit'), env: {}, config: cfg, homedir: home }),
        path.join(tmp, 'explicit'));
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// userConfig: workspaceRoot is read, and `autodev login` (saveUserConfig) does not
// wipe the app-written key. os.homedir() honours $HOME on POSIX.
if (process.platform !== 'win32') {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-officeroot-'));
  const prevHome = process.env.HOME;
  process.env.HOME = tmpHome;
  try {
    const { loadUserConfig, saveUserConfig, userConfigPath } = await import('../out/core/userConfig.js');
    ok('loadUserConfig reads workspaceRoot + legacy roots; saveUserConfig preserves them', () => {
      fs.mkdirSync(path.dirname(userConfigPath()), { recursive: true });
      fs.writeFileSync(userConfigPath(), JSON.stringify({
        workspaceRoot: '/mnt/big/AutoDev', workspaceLegacyRoots: ['/old/a', 7, '/old/b'], other: 1,
      }));
      assert.equal(loadUserConfig().workspaceRoot, '/mnt/big/AutoDev');
      saveUserConfig({ baseUrl: 'https://x.test/', token: 'pat_test' });
      const raw = JSON.parse(fs.readFileSync(userConfigPath(), 'utf8'));
      assert.equal(raw.workspaceRoot, '/mnt/big/AutoDev');
      assert.deepEqual(raw.workspaceLegacyRoots, ['/old/a', 7, '/old/b'], 'saveUserConfig keeps legacy roots verbatim');
      assert.equal(raw.other, 1);
      assert.equal(raw.baseUrl, 'https://x.test');
      assert.equal(raw.token, 'pat_test');
      const cfg = loadUserConfig();
      assert.equal(cfg.workspaceRoot, '/mnt/big/AutoDev');
      assert.equal(cfg.token, 'pat_test');
      assert.deepEqual(cfg.workspaceLegacyRoots, ['/old/a', '/old/b'], 'non-strings dropped on load');
    });
  } finally {
    process.env.HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

console.log(`officeRoot smoke: ${pass} passed`);
