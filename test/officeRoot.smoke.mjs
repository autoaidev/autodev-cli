// office workspace-root smoke — `autodev office <slug>` must agree with the
// desktop app's configurable workspace root.
//
// Locks the resolution order: --base-dir > env AUTODEV_WORKSPACE_ROOT/<slug> >
// config workspaceRoot/<slug> > ~/.autodev/offices/<slug>; empty values are
// skipped, relative ones skipped with a ONE-TIME warning; Windows roots
// (D:\AutoDev) resolve correctly; `autodev login` keeps the app's workspaceRoot /
// workspaceLegacyRoots; offices are STICKY to whichever known root already holds
// them (custom roots need the .autodev-office marker); a missing custom root is
// an error, never recreated; slugs for app-shared roots match the app's safeSeg.
// Run: node test/officeRoot.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  resolveOfficeRoot, resolveOfficeLocation, prepareOfficeDir, OFFICE_MARKER, safeSeg, appSafeSeg,
} from '../out/core/officeRoot.js';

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

// Sticky lookup across known roots + the app's .autodev-office marker contract,
// on real temp dirs.
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-sticky-'));
  const cur = path.join(tmp, 'new-root');
  const old1 = path.join(tmp, 'old-root-1');
  const old2 = path.join(tmp, 'old-root-2');
  const home = path.join(tmp, 'home');
  const appDefault = path.join(home, '.autodev-app', 'offices');
  for (const d of [cur, old1, old2, home, appDefault]) fs.mkdirSync(d, { recursive: true });
  const cfg = { workspaceRoot: cur, workspaceLegacyRoots: [old1, 'relative/legacy', '', old2, appDefault] };
  const office = (root, slug, { marker = true, file = false } = {}) => {
    const d = path.join(root, slug);
    fs.mkdirSync(d, { recursive: true });
    if (marker) fs.writeFileSync(path.join(d, OFFICE_MARKER), '');
    if (file) fs.writeFileSync(path.join(d, 'README'), 'x');
    return d;
  };
  const R = (slug, extra = {}) => resolveOfficeRoot(slug, { env: {}, config: cfg, homedir: home, ...quiet, ...extra });
  const L = (slug, extra = {}) => resolveOfficeLocation(slug, { env: {}, config: cfg, homedir: home, ...quiet, ...extra });
  try {
    ok('sticky: NEW office goes to the current root', () => {
      assert.deepEqual(L('fresh'), { dir: path.join(cur, 'fresh'), kind: 'new', root: cur });
    });
    ok('sticky: marked office in a legacy root stays there', () => {
      office(old2, 'existing');
      assert.deepEqual(L('existing'), { dir: path.join(old2, 'existing'), kind: 'existing', root: old2 });
    });
    ok('sticky: earlier legacy root wins over later one', () => {
      office(old1, 'both'); office(old2, 'both');
      assert.equal(R('both'), path.join(old1, 'both'));
    });
    ok('sticky: current root checked first', () => {
      office(cur, 'both');
      assert.equal(R('both'), path.join(cur, 'both'));
    });
    ok('marker: UNMARKED dir in a custom/legacy root is not an office', () => {
      office(old1, 'unmarked', { marker: false, file: true });
      assert.equal(R('unmarked'), path.join(cur, 'unmarked'));
    });
    ok('marker: app default root counts a NON-EMPTY unmarked dir, not an empty one', () => {
      office(appDefault, 'app-office', { marker: false, file: true });
      assert.equal(R('app-office'), path.join(appDefault, 'app-office'));
      office(appDefault, 'app-empty', { marker: false });
      assert.equal(R('app-empty'), path.join(cur, 'app-empty'));
      office(appDefault, 'app-marked');
      assert.equal(R('app-marked'), path.join(appDefault, 'app-marked'));
    });
    ok('sticky: office already in the default ~/.autodev/offices stays there (no marker needed)', () => {
      fs.mkdirSync(path.join(home, '.autodev', 'offices', 'old-office'), { recursive: true });
      assert.equal(L('old-office').dir, path.join(home, '.autodev', 'offices', 'old-office'));
      assert.equal(L('old-office').kind, 'default');
    });
    ok('sticky: env root is current; the app config root still holds its offices', () => {
      const envRoot = path.join(tmp, 'env-root');
      office(cur, 'in-cfg');
      const env = { AUTODEV_WORKSPACE_ROOT: envRoot };
      assert.equal(R('in-cfg', { env }), path.join(cur, 'in-cfg'));
      assert.equal(R('new-one', { env }), path.join(envRoot, 'new-one'));
      office(old1, 'in-old');
      assert.equal(R('in-old', { env }), path.join(old1, 'in-old'));
    });
    ok('sticky: a FILE named like the office is not treated as an office', () => {
      fs.writeFileSync(path.join(old1, 'afile'), 'x');
      assert.equal(R('afile'), path.join(cur, 'afile'));
    });
    ok('sticky: legacy roots only, no current → existing legacy office, else default', () => {
      const legOnly = { workspaceLegacyRoots: [old2] };
      assert.equal(R('existing', { config: legOnly }), path.join(old2, 'existing'));
      assert.deepEqual(L('brand-new', { config: legOnly }),
        { dir: path.join(home, '.autodev', 'offices', 'brand-new'), kind: 'default', root: path.join(home, '.autodev', 'offices') });
    });
    ok('--base-dir bypasses the sticky lookup', () => {
      assert.deepEqual(L('existing', { baseDir: path.join(tmp, 'explicit') }), { dir: path.join(tmp, 'explicit'), kind: 'base-dir' });
    });

    // prepareOfficeDir: create/marker/missing-root rules.
    ok('prepare: NEW office in an existing root is created WITH the marker', () => {
      const loc = L('created');
      assert.deepEqual(prepareOfficeDir(loc), { ok: true });
      assert.ok(fs.statSync(path.join(cur, 'created')).isDirectory());
      assert.equal(fs.readFileSync(path.join(cur, 'created', OFFICE_MARKER), 'utf8'), '');
      // …and is then found as an existing office.
      assert.equal(L('created').kind, 'existing');
    });
    ok('prepare: missing current root (unplugged drive) → error, root NOT created', () => {
      const gone = path.join(tmp, 'unplugged', 'AutoDev');
      const loc = L('x1', { config: { workspaceRoot: gone } });
      assert.equal(loc.kind, 'new');
      const r = prepareOfficeDir(loc);
      assert.equal(r.ok, false);
      assert.equal(r.error, `Your workspace folder ${gone} isn't available — is the drive connected? `
        + 'Change it in the AutoDev app Settings → Workspace folder, or pass --base-dir.');
      assert.equal(fs.existsSync(gone), false);
      assert.equal(fs.existsSync(path.join(tmp, 'unplugged')), false);
    });
    ok('prepare: missing env root errors the same way', () => {
      const gone = path.join(tmp, 'no-such-env-root');
      const r = prepareOfficeDir(L('x2', { env: { AUTODEV_WORKSPACE_ROOT: gone } }));
      assert.equal(r.ok, false);
      assert.match(r.error, /isn't available/);
      assert.equal(fs.existsSync(gone), false);
    });
    ok('prepare: unmarked NON-EMPTY dir in the current root is refused, not adopted', () => {
      office(cur, 'squatter', { marker: false, file: true });
      const r = prepareOfficeDir(L('squatter'));
      assert.equal(r.ok, false);
      assert.match(r.error, /isn't an AutoDev office folder/);
      assert.equal(fs.existsSync(path.join(cur, 'squatter', OFFICE_MARKER)), false);
    });
    ok('prepare: unmarked EMPTY dir in the current root is adopted (marker written)', () => {
      office(cur, 'empty-one', { marker: false });
      assert.deepEqual(prepareOfficeDir(L('empty-one')), { ok: true });
      assert.ok(fs.existsSync(path.join(cur, 'empty-one', OFFICE_MARKER)));
    });
    ok('prepare: --base-dir keeps mkdir -p (no marker)', () => {
      const deep = path.join(tmp, 'a', 'b', 'c');
      assert.deepEqual(prepareOfficeDir(L('whatever', { baseDir: deep })), { ok: true });
      assert.ok(fs.statSync(deep).isDirectory());
      assert.equal(fs.existsSync(path.join(deep, OFFICE_MARKER)), false);
    });
    ok('prepare: CLI default root keeps mkdir -p (no marker)', () => {
      const h2 = path.join(tmp, 'fresh-home');
      const loc = resolveOfficeLocation('dflt', { env: {}, config: {}, homedir: h2 });
      assert.equal(loc.kind, 'default');
      assert.deepEqual(prepareOfficeDir(loc), { ok: true });
      assert.ok(fs.statSync(path.join(h2, '.autodev', 'offices', 'dflt')).isDirectory());
      assert.equal(fs.existsSync(path.join(h2, '.autodev', 'offices', 'dflt', OFFICE_MARKER)), false);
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
