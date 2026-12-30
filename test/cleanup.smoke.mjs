// autodev cleanup — stale AutoDev temp directories.
// The scan always gets a fake temp directory. It never reads the real one.
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp, withTmp } from './_tmp.mjs';
import {
  busyChildNames, collectInUsePaths, formatBytes, formatCleanupReport, formatDuration,
  listDirNoFollow, parseOlderThan, prefixFor, runCleanup,
} from '../out/cleanup.js';

// The grok section of `autodev cleanup` follows GROK_HOME. A developer shell
// that points it at a real tree must not have this test delete binaries there.
delete process.env.GROK_HOME;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CLI = path.join(REPO, 'out', 'cli.js');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
function touch(p, ageMs) {
  const t = new Date(NOW - ageMs);
  const stamp = (target) => {
    try {
      if (typeof fs.lutimesSync === 'function') fs.lutimesSync(target, t, t);
      else fs.utimesSync(target, t, t);
    } catch { /* already gone, or not a link we can stamp */ }
  };
  stamp(p);
  let st;
  try { st = fs.lstatSync(p); } catch { return; }
  if (!st.isDirectory()) { return; }
  let names = [];
  try { names = fs.readdirSync(p); } catch { return; }
  for (const name of names) { stamp(path.join(p, name)); }
}

function scratch() {
  const dir = makeTmp('autodev-cleanup-test-');
  return dir;
}

ok('parseOlderThan accepts durations and rejects anything else', () => {
  assert.equal(parseOlderThan('24h'), DAY);
  assert.equal(parseOlderThan('30m'), 30 * 60 * 1000);
  assert.equal(parseOlderThan('2d'), 2 * DAY);
  assert.equal(parseOlderThan('0s'), 0);
  assert.equal(parseOlderThan('1.5h'), Math.round(1.5 * 60 * 60 * 1000));
  assert.equal(parseOlderThan('  12h '), 12 * 60 * 60 * 1000);
  for (const bad of ['', '24', 'h', '-1h', '1w', '1e2h', 'yesterday']) {
    assert.equal(parseOlderThan(bad), null, bad);
  }
  assert.equal(formatDuration(DAY), '24h');
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatBytes(500), '500 B');
  assert.equal(formatBytes(1536), '1.5 KB');
});

ok('prefixFor matches only the exact names AutoDev creates', () => {
  assert.equal(prefixFor('autodev-pr-abc123'), 'autodev-pr-');
  assert.equal(prefixFor('autodev-mcp-doctor-abc123'), 'autodev-mcp-doctor-');
  assert.equal(prefixFor('autodev-remote-abc123'), 'autodev-remote-');
  assert.equal(prefixFor('autodev-remote-task-abc123'), 'autodev-remote-task-');
  assert.equal(prefixFor('autodev-harness-0123456789abcdef'), 'autodev-harness-');
  assert.equal(prefixFor('autodev-pr-abc'), null);
  assert.equal(prefixFor('autodev-pr-abcdefg'), null);
  assert.equal(prefixFor('autodev-pr-abc12_'), null);
  assert.equal(prefixFor('autodev-mcp-doctor-xyz'), null);
  assert.equal(prefixFor('autodev-remote-1'), null);
  assert.equal(prefixFor('autodev-remote-task-abc1234'), null);
  assert.equal(prefixFor('autodev-harness-abcd'), null);
  assert.equal(prefixFor('autodev-harness-0123456789ABCDEF'), null);
  assert.equal(prefixFor('autodev-grok-abc123'), null);
  assert.equal(prefixFor('autodev-cli'), null);
  assert.equal(prefixFor('autodev-backup'), null);
  assert.equal(prefixFor('autodeveloper'), null);
  assert.equal(prefixFor('graph-smoke-abc'), null);
  assert.equal(prefixFor('mcp-foo'), null);
  assert.equal(prefixFor('not-autodev-pr-abc123'), null);
});

ok('every mkdtemp prefix in src is one this command will recognise', () => {
  const files = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      if (fs.statSync(p).isDirectory()) { walk(p); }
      else if (name.endsWith('.ts')) { files.push(p); }
    }
  };
  walk(path.join(REPO, 'src'));
  const missing = [];
  const re = /mkdtempSync\(\s*path\.join\(\s*os\.tmpdir\(\)\s*,\s*(['"`])([^'"`]+)\1/g;
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      // mkdtemp appends 6 [A-Za-z0-9]. "sample" is exactly that.
      const sample = `${m[2]}sample`;
      if (!prefixFor(sample)) { missing.push(`${path.relative(REPO, f)}: ${m[2]}`); }
    }
  }
  assert.deepEqual(missing, []);
});

ok('dry run reports count and size per prefix and deletes nothing', () => {
  const tmp = scratch();
  const outside = scratch();
  fs.writeFileSync(path.join(outside, 'secret'), 'keep-me');

  const pr = path.join(tmp, 'autodev-pr-old123');
  fs.mkdirSync(pr);
  fs.writeFileSync(path.join(pr, 'body.md'), 'x'.repeat(100));
  const escape = path.join(pr, 'escape');
  fs.symlinkSync(outside, escape);
  touch(pr, 2 * DAY);

  const remote = path.join(tmp, 'autodev-remote-old123');
  fs.mkdirSync(remote);
  fs.writeFileSync(path.join(remote, 'k'), 'y'.repeat(50));
  touch(remote, 3 * DAY);

  const fresh = path.join(tmp, 'autodev-pr-fresh1');
  fs.mkdirSync(fresh);
  touch(fresh, 60 * 1000);

  const foreign = path.join(tmp, 'graph-smoke-old');
  fs.mkdirSync(foreign);
  touch(foreign, 5 * DAY);

  const link = path.join(tmp, 'autodev-pr-link01');
  fs.symlinkSync(outside, link);

  const report = runCleanup({
    tmpdir: tmp, olderThanMs: DAY, now: NOW, yes: false,
    checkInUse: false, uid: fs.statSync(pr).uid,
  });
  assert.equal(report.dryRun, true);
  assert.equal(report.eligible, 2);
  assert.ok(report.bytes >= 150, `size ${report.bytes} should include file bytes, not the symlink target`);
  assert.ok(report.bytes < 10_000, `size ${report.bytes} followed a symlink out of the temp dir`);
  const byPrefix = Object.fromEntries(report.prefixes.map((p) => [p.prefix, p]));
  assert.equal(byPrefix['autodev-pr-'].count, 1);
  assert.equal(byPrefix['autodev-remote-'].count, 1);
  assert.equal(report.skippedFresh, 1);
  assert.equal(report.skippedSymlink, 1);
  assert.ok(fs.existsSync(path.join(pr, 'body.md')));
  assert.ok(fs.existsSync(path.join(outside, 'secret')));
  assert.ok(fs.existsSync(foreign));
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  const text = formatCleanupReport(report);
  assert.match(text, /dry run/);
  assert.match(text, /autodev-pr-/);
  assert.match(text, /autodev-remote-/);
  assert.match(text, /Re-run with --yes to delete/);
  assert.match(text, /1 newer/);
  assert.match(text, /1 symlink/);
});

ok('--yes deletes eligible dirs, keeps fresh, foreign, symlinks, and other owners', () => {
  const tmp = scratch();
  const outside = scratch();
  fs.writeFileSync(path.join(outside, 'secret'), 'keep-me');

  const old = path.join(tmp, 'autodev-mcp-doctor-old123');
  fs.mkdirSync(path.join(old, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(old, 'nested', 'a.txt'), 'zzz');
  fs.symlinkSync(path.join(outside, 'secret'), path.join(old, 'nested', 'out'));
  touch(old, 2 * DAY);

  const fresh = path.join(tmp, 'autodev-remote-fresh1');
  fs.mkdirSync(fresh);

  const otherName = path.join(tmp, 'persona-smoke-old');
  fs.mkdirSync(otherName);
  touch(otherName, 2 * DAY);

  const uid = fs.statSync(old).uid;

  const link = path.join(tmp, 'autodev-harness-0123456789abcdef');
  fs.symlinkSync(outside, link);

  const report = runCleanup({
    tmpdir: tmp, olderThanMs: DAY, now: NOW, yes: true,
    checkInUse: false, uid: uid + 1,
  });
  // A uid that does not own the directories removes nothing.
  assert.equal(report.removed, 0);
  assert.ok(fs.existsSync(old));
  assert.ok(report.skippedOtherOwner >= 1);

  const gone = runCleanup({
    tmpdir: tmp, olderThanMs: DAY, now: NOW, yes: true,
    checkInUse: false, uid,
  });
  assert.equal(gone.removed, 1);
  assert.equal(gone.dryRun, false);
  assert.ok(!fs.existsSync(old));
  assert.ok(fs.existsSync(path.join(outside, 'secret')), 'symlink inside a removed dir must not delete its target');
  assert.ok(fs.existsSync(fresh));
  assert.ok(fs.existsSync(otherName));
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.ok(fs.existsSync(outside));
  assert.match(formatCleanupReport(gone), /removed 1 dir/);
});

ok('a directory in use is skipped; a sibling with a longer name is not', () => {
  const tmp = scratch();
  const busy = path.join(tmp, 'autodev-remote-busy01');
  const sibling = path.join(tmp, 'autodev-remote-other1');
  fs.mkdirSync(busy);
  fs.writeFileSync(path.join(busy, 'open'), 'x');
  fs.mkdirSync(sibling);
  touch(busy, 2 * DAY);
  touch(sibling, 2 * DAY);
  const uid = fs.statSync(busy).uid;

  const kept = runCleanup({
    tmpdir: tmp, olderThanMs: DAY, now: NOW, yes: true,
    checkInUse: true, inUsePaths: [path.join(busy, 'open')], uid,
  });
  assert.equal(kept.skippedInUse, 1);
  assert.equal(kept.removed, 1);
  assert.ok(fs.existsSync(busy));
  assert.ok(!fs.existsSync(sibling));

  const cwdHeld = runCleanup({
    tmpdir: tmp, olderThanMs: DAY, now: NOW, yes: true,
    checkInUse: true, inUsePaths: [busy], uid,
  });
  assert.equal(cwdHeld.removed, 0);
  assert.ok(fs.existsSync(busy));
});

ok('collectInUsePaths reads cwd and fd symlinks and ignores non-paths', () => {
  const root = scratch();
  const proc = path.join(root, 'proc');
  const fdDir = path.join(proc, '7', 'fd');
  fs.mkdirSync(fdDir, { recursive: true });
  const busy = path.join(root, 'work');
  fs.mkdirSync(busy);
  fs.writeFileSync(path.join(busy, 'f'), 'x');
  fs.symlinkSync(busy, path.join(proc, '7', 'cwd'));
  fs.symlinkSync(path.join(busy, 'f'), path.join(fdDir, '4'));
  fs.symlinkSync('socket:[99]', path.join(fdDir, '5'));
  fs.symlinkSync('pipe:[1]', path.join(fdDir, '6'));
  fs.mkdirSync(path.join(proc, 'not-a-pid'));
  fs.symlinkSync('/somewhere', path.join(proc, 'not-a-pid', 'cwd'));
  const paths = collectInUsePaths(proc);
  assert.ok(paths.includes(busy), paths.join(','));
  assert.ok(paths.includes(path.join(busy, 'f')));
  assert.ok(!paths.some((p) => p.includes('socket') || p.includes('pipe')));
  assert.ok(!paths.includes('/somewhere'));
});

ok('linux in-use check uses the proc root it is given, not the real /proc', () => {
  const tmp = scratch();
  const proc = path.join(scratch(), 'proc');
  const busy = path.join(tmp, 'autodev-pr-busy01');
  fs.mkdirSync(busy);
  touch(busy, 2 * DAY);
  fs.mkdirSync(path.join(proc, '3'), { recursive: true });
  fs.symlinkSync(busy, path.join(proc, '3', 'cwd'));
  const report = runCleanup({
    tmpdir: tmp, olderThanMs: DAY, now: NOW, yes: true,
    platform: 'linux', procRoot: proc, uid: fs.statSync(busy).uid,
  });
  assert.equal(report.removed, 0);
  assert.equal(report.skippedInUse, 1);
  assert.ok(fs.existsSync(busy));
});

ok('a symlinked temp directory still protects the canonical cwd', () => {
  const real = scratch();
  const via = path.join(scratch(), 'link');
  fs.symlinkSync(real, via);
  const busy = path.join(real, 'autodev-pr-live01');
  fs.mkdirSync(busy);
  touch(busy, 2 * DAY);
  const proc = path.join(scratch(), 'proc');
  fs.mkdirSync(path.join(proc, '4'), { recursive: true });
  fs.symlinkSync(busy, path.join(proc, '4', 'cwd'));
  const report = runCleanup({
    tmpdir: via, olderThanMs: DAY, now: NOW, yes: true,
    platform: 'linux', procRoot: proc, uid: fs.statSync(busy).uid,
  });
  assert.equal(report.removed, 0);
  assert.equal(report.skippedInUse, 1);
  assert.ok(fs.existsSync(busy));

  // The same directory is removed when nothing holds it. The sibling is not held.
  const sibling = path.join(real, 'autodev-pr-live02');
  fs.mkdirSync(sibling);
  touch(sibling, 2 * DAY);
  const freed = runCleanup({
    tmpdir: via, olderThanMs: DAY, now: NOW, yes: true,
    platform: 'linux', procRoot: path.join(scratch(), 'empty-proc'),
    uid: fs.statSync(busy).uid,
  });
  assert.equal(freed.removed, 2);
  assert.ok(!fs.existsSync(busy));
  assert.ok(!fs.existsSync(sibling));
});

ok('an open unix socket inside the directory counts as in use', () => {
  const tmp = scratch();
  const busy = path.join(tmp, 'autodev-harness-0123456789abcdef');
  const other = path.join(tmp, 'autodev-harness-fedcba9876543210');
  fs.mkdirSync(busy);
  fs.mkdirSync(other);
  touch(busy, 2 * DAY);
  touch(other, 2 * DAY);
  const sock = path.join(busy, 'my sock');
  const proc = path.join(scratch(), 'proc');
  fs.mkdirSync(path.join(proc, '9', 'fd'), { recursive: true });
  fs.symlinkSync('socket:[4242]', path.join(proc, '9', 'fd', '3'));
  fs.symlinkSync('pipe:[1]', path.join(proc, '9', 'fd', '4'));
  fs.mkdirSync(path.join(proc, 'net'), { recursive: true });
  fs.writeFileSync(path.join(proc, 'net', 'unix'), [
    'Num RefCount Protocol Flags Type St Inode Path',
    `00000000: 00000002 00000000 00010000 0001 01 4242 ${sock}`,
    '00000000: 00000002 00000000 00010000 0001 01 9999 /other/not-held.sock',
    '',
  ].join('\n'));
  const paths = collectInUsePaths(proc);
  assert.ok(paths.includes(sock), paths.join(','));
  assert.ok(!paths.some((p) => p.includes('not-held') || p.includes('pipe')));
  const report = runCleanup({
    tmpdir: tmp, olderThanMs: DAY, now: NOW, yes: true,
    platform: 'linux', procRoot: proc, uid: fs.statSync(busy).uid,
  });
  assert.equal(report.removed, 1);
  assert.equal(report.skippedInUse, 1);
  assert.ok(fs.existsSync(busy));
  assert.ok(!fs.existsSync(other));
});

ok('listing a directory does not follow a symlink swapped into its path', () => {
  const parent = scratch();
  const real = path.join(parent, 'real');
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, 'keep'), 'x');
  const outside = path.join(parent, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret'), 'no');
  assert.deepEqual(listDirNoFollow(real), ['keep']);
  const link = path.join(parent, 'link');
  fs.symlinkSync(outside, link);
  assert.throws(() => listDirNoFollow(link));
  assert.ok(fs.existsSync(path.join(outside, 'secret')));
});

ok('a tree past the depth or entry cap is left in place', () => {
  const tmp = scratch();
  const deep = path.join(tmp, 'autodev-pr-deep01');
  fs.mkdirSync(path.join(deep, 'n'), { recursive: true });
  fs.writeFileSync(path.join(deep, 'n', 'b.txt'), 'x');
  touch(deep, 2 * DAY);
  const flat = path.join(tmp, 'autodev-pr-flat01');
  fs.mkdirSync(flat);
  fs.writeFileSync(path.join(flat, 'a.txt'), 'hello');
  touch(flat, 2 * DAY);
  const uid = fs.statSync(deep).uid;
  const capped = runCleanup({
    tmpdir: tmp, olderThanMs: DAY, now: NOW, yes: true,
    checkInUse: false, uid, maxDepth: 1,
  });
  assert.ok(fs.existsSync(deep), 'nested dir past the depth cap must stay');
  assert.ok(!fs.existsSync(flat), 'a flat dir within the cap is removed');
  assert.equal(capped.skippedUnsafe, 1);

  const tmp2 = scratch();
  const wide = path.join(tmp2, 'autodev-pr-wide01');
  fs.mkdirSync(wide);
  fs.writeFileSync(path.join(wide, 'a.txt'), 'x');
  touch(wide, 2 * DAY);
  const tooWide = runCleanup({
    tmpdir: tmp2, olderThanMs: DAY, now: NOW, yes: true,
    checkInUse: false, uid, maxEntries: 1,
  });
  assert.ok(fs.existsSync(wide));
  assert.equal(tooWide.removed, 0);
  assert.equal(tooWide.skippedUnsafe, 1);
});

ok('macOS and Windows do not consult /proc', () => {
  const tmp = scratch();
  const old = path.join(tmp, 'autodev-pr-old123');
  fs.mkdirSync(old);
  touch(old, 2 * DAY);
  const uid = fs.statSync(old).uid;
  for (const platform of ['darwin', 'win32']) {
    const report = runCleanup({
      tmpdir: tmp, olderThanMs: DAY, now: NOW, yes: false,
      platform, uid,
      procRoot: path.join(tmp, 'missing-proc'),
      inUsePaths: [old],
    });
    // checkInUse defaults off, and an explicit inUsePaths list is ignored unless the check is on.
    assert.equal(report.eligible, 1, platform);
    assert.equal(report.skippedInUse, 0, platform);
  }
});

ok('an unreadable temp directory exits through the summary, not a throw', () => {
  const missing = path.join(scratch(), 'nope');
  const report = runCleanup({ tmpdir: missing, checkInUse: false, yes: true });
  assert.equal(report.removed, 0);
  assert.equal(report.errors.length, 1);
  assert.match(formatCleanupReport(report), /errors: 1/);
});

ok('CLI dry run and --yes use TMPDIR, never the real temp directory', () => {
  const fake = scratch();
  const home = scratch();
  const probe = spawnSync(process.execPath, ['-e', 'process.stdout.write(require("os").tmpdir())'], {
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: fake, TMP: fake, TEMP: fake, HOME: home },
  });
  assert.equal(probe.stdout, fake, `node did not honour TMPDIR (${probe.stdout})`);

  const old = path.join(fake, 'autodev-pr-cli123');
  fs.mkdirSync(old);
  fs.writeFileSync(path.join(old, 'a.txt'), 'x'.repeat(40));
  const when = new Date(Date.now() - 3 * DAY);
  fs.lutimesSync(old, when, when);
  fs.lutimesSync(path.join(old, 'a.txt'), when, when);
  const fresh = path.join(fake, 'autodev-remote-fresh1');
  fs.mkdirSync(fresh);
  const other = path.join(fake, 'fixloop-old');
  fs.mkdirSync(other);
  fs.utimesSync(other, when, when);

  const env = { ...process.env, TMPDIR: fake, TMP: fake, TEMP: fake, HOME: home, USERPROFILE: home, NO_COLOR: '1' };
  delete env.FORCE_COLOR;
  const dry = spawnSync(process.execPath, [CLI, 'cleanup', '--older-than', '1h'], { encoding: 'utf8', env });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /dry run/);
  assert.match(dry.stdout, /autodev-pr-/);
  assert.match(dry.stdout, /1 dir/);
  assert.ok(fs.existsSync(old), 'dry run must not delete');
  assert.doesNotMatch(dry.stdout, /fixloop/);

  const bad = spawnSync(process.execPath, [CLI, 'cleanup', '--older-than', 'tomorrow'], { encoding: 'utf8', env });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /invalid --older-than/);

  const help = spawnSync(process.execPath, [CLI, 'cleanup', '--help'], { encoding: 'utf8', env });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--yes/);
  assert.match(help.stdout, /--older-than/);

  const yes = spawnSync(process.execPath, [CLI, 'cleanup', '--older-than', '1h', '--yes'], { encoding: 'utf8', env });
  assert.equal(yes.status, 0, yes.stderr);
  assert.match(yes.stdout, /removed 1 dir/);
  assert.ok(!fs.existsSync(old));
  assert.ok(fs.existsSync(fresh));
  assert.ok(fs.existsSync(other));
  // The real temp directory was not the scan root.
  assert.ok(!dry.stdout.includes('\n/') || dry.stdout.includes(fake));
  assert.match(dry.stdout, new RegExp(fake.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

ok('tests do not call mkdtemp on os.tmpdir except through makeTmp', () => {
  const offenders = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      if (name === 'node_modules') { continue; }
      if (fs.statSync(p).isDirectory()) { walk(p); continue; }
      if (!name.endsWith('.mjs') || name === '_tmp.mjs') { continue; }
      const text = fs.readFileSync(p, 'utf8');
      if (/mkdtempSync\(\s*path\.join\(\s*os\.tmpdir\(\)/.test(text)) { offenders.push(path.relative(REPO, p)); }
    }
  };
  walk(path.join(REPO, 'test'));
  assert.deepEqual(offenders, []);
});

{
  let seen = '';
  await withTmp('autodev-withtmp-', async (dir) => {
    seen = dir;
    assert.equal(fs.existsSync(dir), true);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
  });
  assert.equal(fs.existsSync(seen), false);
  console.log('  ✓ withTmp removes the directory from its finally block');
  pass++;
}

ok('makeTmp removes the directory when the process exits', () => {
  const sandbox = scratch();
  const helper = path.join(HERE, '_tmp.mjs');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { makeTmp } from ${JSON.stringify(helper)};
    const d = makeTmp('autodev-helpertmp-');
    process.stdout.write(d);
  `], {
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: sandbox, TMP: sandbox, TEMP: sandbox },
  });
  assert.equal(r.status, 0, r.stderr);
  const created = r.stdout.trim();
  assert.ok(created.startsWith(sandbox), created);
  assert.equal(fs.existsSync(created), false);
});

ok('a checkout named autodev-cli and an autodev-backup survive --yes', () => {
  const tmp = scratch();
  const clone = path.join(tmp, 'autodev-cli');
  fs.mkdirSync(path.join(clone, 'src'), { recursive: true });
  fs.mkdirSync(path.join(clone, '.git'), { recursive: true });
  fs.writeFileSync(path.join(clone, 'src', 'index.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(clone, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const backup = path.join(tmp, 'autodev-backup');
  fs.mkdirSync(backup);
  fs.writeFileSync(path.join(backup, 'db.sql'), 'CREATE TABLE t(x);\n');
  const real = path.join(tmp, 'autodev-pr-abc123');
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, 'body.md'), 'x');
  const taskDir = path.join(tmp, 'autodev-remote-task-abc123');
  fs.mkdirSync(taskDir);
  for (const dir of [clone, backup, real, taskDir]) { touch(dir, 3 * DAY); }
  const report = runCleanup({
    tmpdir: tmp, olderThanMs: DAY, now: NOW, yes: true,
    checkInUse: false, uid: fs.statSync(real).uid,
  });
  assert.equal(report.removed, 2, JSON.stringify({ errors: report.errors, prefixes: report.prefixes }));
  assert.ok(fs.existsSync(path.join(clone, '.git', 'HEAD')));
  assert.ok(fs.existsSync(path.join(clone, 'src', 'index.js')));
  assert.equal(fs.readFileSync(path.join(backup, 'db.sql'), 'utf8'), 'CREATE TABLE t(x);\n');
  assert.ok(!fs.existsSync(real));
  assert.ok(!fs.existsSync(taskDir));
});

ok('age is the newest mtime in the top two levels', () => {
  const tmp = scratch();
  const stale = path.join(tmp, 'autodev-pr-age001');
  const child = path.join(stale, 'child');
  fs.mkdirSync(child, { recursive: true });
  fs.writeFileSync(path.join(child, 'deep.txt'), 'new-but-deep');
  touch(stale, 3 * DAY);
  const fresh = path.join(tmp, 'autodev-pr-age002');
  fs.mkdirSync(fresh);
  fs.writeFileSync(path.join(fresh, 'new.txt'), 'new');
  touch(fresh, 3 * DAY);
  // The direct child is newer than the directory. Put it back in the present.
  const present = new Date(NOW - 60 * 1000);
  fs.lutimesSync(path.join(fresh, 'new.txt'), present, present);
  const uid = fs.statSync(stale).uid;
  const report = runCleanup({
    tmpdir: tmp, olderThanMs: DAY, now: NOW, yes: true, checkInUse: false, uid,
  });
  assert.equal(report.removed, 1, JSON.stringify(report));
  assert.equal(report.skippedFresh, 1);
  assert.ok(!fs.existsSync(stale), 'a new grandchild does not refresh the age');
  assert.ok(fs.existsSync(fresh), 'a new direct child keeps the directory');
});

ok('TMPDIR relative, /, $HOME, or a parent of $HOME is refused before any delete', () => {
  const rel = runCleanup({ tmpdir: 'relative/dir', yes: true, checkInUse: false });
  assert.equal(rel.removed, 0);
  assert.equal(rel.eligible, 0);
  assert.match(rel.errors[0], /relative/);

  const root = runCleanup({ tmpdir: '/', yes: false, checkInUse: false });
  assert.match(root.errors[0], /filesystem root/);
  assert.equal(root.eligible, 0);
  assert.equal(root.removed, 0);

  const wider = scratch();
  const home = path.join(wider, 'home');
  fs.mkdirSync(home);
  const prey = path.join(wider, 'autodev-pr-prey01');
  fs.mkdirSync(path.join(prey, '.git'), { recursive: true });
  fs.writeFileSync(path.join(prey, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  touch(prey, 5 * DAY);
  const prevHome = process.env.HOME;
  const prevProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    const asHome = runCleanup({
      tmpdir: home, yes: true, checkInUse: false, olderThanMs: 0, now: NOW,
    });
    assert.match(asHome.errors[0], /home directory/);
    assert.equal(asHome.removed, 0);
    const asParent = runCleanup({
      tmpdir: wider, yes: true, checkInUse: false, olderThanMs: DAY, now: NOW, uid: fs.statSync(prey).uid,
    });
    assert.match(asParent.errors[0], /contains it/);
    assert.equal(asParent.removed, 0);
    assert.ok(fs.existsSync(path.join(prey, '.git', 'HEAD')));

    // $HOME/tmp is a temp directory inside home, and a sibling whose name
    // merely starts with home's name (`…/home2`) is not an ancestor of home.
    const nested = path.join(home, 'tmp');
    fs.mkdirSync(nested);
    const nestedOld = path.join(nested, 'autodev-pr-nest01');
    fs.mkdirSync(nestedOld);
    touch(nestedOld, 5 * DAY);
    const asNested = runCleanup({
      tmpdir: nested, yes: true, checkInUse: false, olderThanMs: DAY, now: NOW,
      uid: fs.statSync(nestedOld).uid,
    });
    assert.equal(asNested.errors.length, 0, asNested.errors.join('\n'));
    assert.equal(asNested.removed, 1);

    const cousin = home + '2';
    fs.mkdirSync(cousin);
    const cousinOld = path.join(cousin, 'autodev-pr-cous01');
    fs.mkdirSync(cousinOld);
    touch(cousinOld, 5 * DAY);
    const asCousin = runCleanup({
      tmpdir: cousin, yes: true, checkInUse: false, olderThanMs: DAY, now: NOW,
      uid: fs.statSync(cousinOld).uid,
    });
    assert.equal(asCousin.errors.length, 0, asCousin.errors.join('\n'));
    assert.equal(asCousin.removed, 1);
    assert.ok(!fs.existsSync(cousinOld));
  } finally {
    if (prevHome === undefined) { delete process.env.HOME; } else { process.env.HOME = prevHome; }
    if (prevProfile === undefined) { delete process.env.USERPROFILE; } else { process.env.USERPROFILE = prevProfile; }
  }
});

ok('a directory swapped for a symlink mid-delete stops and leaves the outside folder', () => {
  const tmp = scratch();
  const outside = scratch();
  const victim = path.join(outside, 'victim');
  fs.mkdirSync(victim);
  for (let i = 0; i < 20; i++) { fs.writeFileSync(path.join(victim, `f${i}`), 'victim'); }
  const cand = path.join(tmp, 'autodev-pr-race01');
  const sub = path.join(cand, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  for (let i = 0; i < 20; i++) { fs.writeFileSync(path.join(sub, `f${i}`), 'real'); }
  touch(cand, 3 * DAY);
  let swapped = false;
  const report = runCleanup({
    tmpdir: tmp, olderThanMs: DAY, now: NOW, yes: true, checkInUse: false,
    uid: fs.statSync(cand).uid,
    beforeChild(parent) {
      if (swapped || path.basename(parent) !== 'sub') { return; }
      swapped = true;
      fs.renameSync(sub, `${sub}-held`);
      fs.symlinkSync(victim, sub);
    },
  });
  assert.equal(swapped, true, 'the swap did not run during delete');
  assert.ok(report.errors.some((e) => e.includes('changed during delete')), report.errors.join('\n'));
  assert.equal(report.removed, 0);
  assert.equal(fs.readdirSync(victim).length, 20);
  for (let i = 0; i < 20; i++) {
    assert.equal(fs.readFileSync(path.join(victim, `f${i}`), 'utf8'), 'victim');
  }
  assert.ok(fs.lstatSync(sub).isSymbolicLink());
});

ok('a parent swapped after the check does not delete the outside folder', () => {
  const tmp = scratch();
  const outside = scratch();
  const victim = path.join(outside, 'victim');
  fs.mkdirSync(victim);
  for (let i = 0; i < 20; i++) { fs.writeFileSync(path.join(victim, `f${i}`), 'victim'); }
  const cand = path.join(tmp, 'autodev-pr-race02');
  const sub = path.join(cand, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  for (let i = 0; i < 20; i++) { fs.writeFileSync(path.join(sub, `f${i}`), 'real'); }
  touch(cand, 3 * DAY);
  let swapped = false;
  const report = runCleanup({
    tmpdir: tmp, olderThanMs: DAY, now: NOW, yes: true, checkInUse: false,
    uid: fs.statSync(cand).uid,
    beforeUnlink(child) {
      if (swapped || path.basename(child) !== 'f0' || path.basename(path.dirname(child)) !== 'sub') { return; }
      swapped = true;
      fs.renameSync(sub, `${sub}-held`);
      fs.symlinkSync(victim, sub);
    },
  });
  assert.equal(swapped, true, 'the post-check swap did not run');
  assert.equal(fs.readdirSync(victim).length, 20);
  for (let i = 0; i < 20; i++) {
    assert.equal(fs.readFileSync(path.join(victim, `f${i}`), 'utf8'), 'victim');
  }
  assert.ok(!fs.existsSync(path.join(`${sub}-held`, 'f0')), 'the original file should be the one removed');
  assert.ok(report.errors.some((e) => e.includes('changed during delete')), report.errors.join('\n'));
  assert.equal(report.removed, 0);
  assert.ok(fs.lstatSync(sub).isSymbolicLink());
});

ok('a directory that becomes writable by others during delete stops', () => {
  const tmp = scratch();
  const cand = path.join(tmp, 'autodev-pr-chmod1');
  fs.mkdirSync(cand);
  fs.writeFileSync(path.join(cand, 'a.txt'), 'keep');
  touch(cand, 3 * DAY);
  const report = runCleanup({
    tmpdir: tmp, olderThanMs: DAY, now: NOW, yes: true, checkInUse: false,
    uid: fs.statSync(cand).uid,
    beforeChild(parent) {
      if (path.basename(parent) !== 'autodev-pr-chmod1') { return; }
      fs.chmodSync(parent, 0o777);
    },
  });
  assert.equal(report.removed, 0);
  assert.ok(report.errors.some((e) => e.includes('unsafe during delete')), report.errors.join('\n'));
  assert.ok(fs.existsSync(path.join(cand, 'a.txt')));
});

ok('a failed delete exits as an error and the table lists only what was removed', () => {
  const tmp = scratch();
  const good = path.join(tmp, 'autodev-pr-good01');
  fs.mkdirSync(good);
  fs.writeFileSync(path.join(good, 'a.txt'), 'ok');
  const bad = path.join(tmp, 'autodev-pr-bad001');
  const locked = path.join(bad, 'locked');
  fs.mkdirSync(locked, { recursive: true });
  fs.writeFileSync(path.join(locked, 'a.txt'), 'no');
  touch(good, 3 * DAY);
  touch(bad, 3 * DAY);
  // Root ignores a mode-0555 directory, so the unreadable case is forced here:
  // unlink of this one tree throws EACCES, the same error a non-root user gets.
  const orig = fs.unlinkSync;
  const underBad = (s) => {
    if (s === bad || s.startsWith(bad + path.sep)) { return true; }
    // Linux deletes through /proc/self/fd/<fd>/<name>, not the original path.
    const mark = '/proc/self/fd/';
    if (!s.startsWith(mark)) { return false; }
    const slash = s.indexOf('/', mark.length);
    const fdPath = slash === -1 ? s : s.slice(0, slash);
    let real;
    try { real = fs.realpathSync(fdPath); } catch { return false; }
    const full = slash === -1 ? real : real + s.slice(slash);
    return full === bad || full.startsWith(bad + path.sep);
  };
  fs.unlinkSync = (p, ...args) => {
    if (underBad(String(p))) {
      const err = new Error(`EACCES: permission denied, unlink '${p}'`);
      err.code = 'EACCES';
      throw err;
    }
    return orig.call(fs, p, ...args);
  };
  const uid = fs.statSync(good).uid;
  try {
    const report = runCleanup({
      tmpdir: tmp, olderThanMs: DAY, now: NOW, yes: true, checkInUse: false, uid,
    });
    assert.equal(report.removed, 1, report.errors.join('\n'));
    assert.equal(report.errors.length, 1);
    assert.match(report.errors[0], /EACCES/);
    assert.ok(!fs.existsSync(good));
    assert.ok(fs.existsSync(path.join(locked, 'a.txt')));
    const text = formatCleanupReport(report);
    assert.match(text, /removed 1 dir/);
    assert.match(text, /autodev-pr-\s+1 dir/);
    assert.doesNotMatch(text, /2 dir/);
    assert.match(text, /errors: 1/);
    const byPrefix = Object.fromEntries(report.prefixes.map((p) => [p.prefix, p]));
    assert.equal(byPrefix['autodev-pr-'].count, 1);
  } finally {
    fs.unlinkSync = orig;
  }
});

ok('directories other users can write are skipped as unsafe', () => {
  const tmp = scratch();
  const ww = path.join(tmp, 'autodev-pr-ww0001');
  fs.mkdirSync(ww);
  fs.writeFileSync(path.join(ww, 'a.txt'), 'x');
  touch(ww, 2 * DAY);
  fs.chmodSync(ww, 0o777);
  const nested = path.join(tmp, 'autodev-pr-ww0002');
  const inner = path.join(nested, 'inner');
  fs.mkdirSync(inner, { recursive: true });
  touch(nested, 2 * DAY);
  fs.chmodSync(inner, 0o777);
  const report = runCleanup({
    tmpdir: tmp, olderThanMs: DAY, now: NOW, yes: true, checkInUse: false,
    uid: fs.statSync(ww).uid,
  });
  assert.equal(report.removed, 0);
  assert.equal(report.skippedUnsafe, 2);
  assert.ok(fs.existsSync(path.join(ww, 'a.txt')));
  assert.ok(fs.existsSync(inner));
  assert.match(formatCleanupReport(report), /writable by others/);
});

ok('an unreadable proc root warns and falls back to age', () => {
  const tmp = scratch();
  const old = path.join(tmp, 'autodev-pr-proc01');
  fs.mkdirSync(old);
  touch(old, 2 * DAY);
  const missing = path.join(scratch(), 'no-proc');
  const uid = fs.statSync(old).uid;
  const report = runCleanup({
    tmpdir: tmp, olderThanMs: DAY, now: NOW, yes: false,
    platform: 'linux', procRoot: missing, uid,
  });
  assert.equal(report.errors.length, 0);
  assert.equal(report.eligible, 1);
  assert.match(formatCleanupReport(report), /warning: cannot read/);
  assert.match(report.warnings[0], /age only/);
  const quiet = runCleanup({
    tmpdir: tmp, olderThanMs: DAY, now: NOW, yes: false,
    checkInUse: false, procRoot: missing, uid,
  });
  assert.equal(quiet.warnings.length, 0);
});

ok('in-use lookup is a set: 5000 folders x 20000 paths stays under a second', () => {
  const root = '/tmp/autodev-cleanup-bench';
  const paths = new Array(20_000);
  for (let i = 0; i < paths.length; i++) {
    const name = `autodev-pr-${String(i % 5000).padStart(6, '0')}`;
    paths[i] = `${root}/${name}/file-${i}`;
  }
  const started = performance.now();
  const busy = busyChildNames([root, root], paths);
  let hits = 0;
  for (let i = 0; i < 5000; i++) {
    if (busy.has(`autodev-pr-${String(i).padStart(6, '0')}`)) { hits++; }
  }
  const elapsed = performance.now() - started;
  assert.equal(hits, 5000);
  assert.ok(elapsed < 1000, `in-use check took ${elapsed.toFixed(1)} ms`);
  assert.equal(busy.has('autodev-pr-000000-more'), false);

  // `..foo` is a real directory name. `../…` and a longer sibling prefix are not.
  const root2 = '/tmp/autodev-cleanup-bench';
  const edges = busyChildNames([root2], [
    `${root2}/..foo/file`,
    `${root2}/../outside/file`,
    '/tmp/autodev-cleanup-bench-evil/autodev-pr-aaaaaa/file',
    `${root2}/autodev-pr-aaaaaa/file`,
  ]);
  assert.equal(edges.has('..foo'), true);
  assert.equal(edges.has('outside'), false);
  assert.equal(edges.has('..'), false);
  assert.equal(edges.has('autodev-pr-aaaaaa'), true);
  assert.equal(edges.size, 2);
});

ok('CLI refuses a bad TMPDIR and exits non-zero when a delete fails', () => {
  const baseEnv = { ...process.env, NO_COLOR: '1' };
  delete baseEnv.FORCE_COLOR;

  const home = scratch();
  fs.mkdirSync(path.join(home, 'autodev-cli', '.git'), { recursive: true });
  fs.writeFileSync(path.join(home, 'autodev-cli', '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(home, 'autodev-backup'));
  fs.writeFileSync(path.join(home, 'autodev-backup', 'db.sql'), 'keep');
  const homeEnv = { ...baseEnv, HOME: home, USERPROFILE: home, TMPDIR: home, TMP: home, TEMP: home };
  const homeRun = spawnSync(process.execPath, [CLI, 'cleanup', '--yes', '--older-than', '0s'], {
    encoding: 'utf8', env: homeEnv,
  });
  assert.notEqual(homeRun.status, 0, homeRun.stdout + homeRun.stderr);
  assert.match(homeRun.stdout, /refusing/);
  assert.match(homeRun.stdout, /home directory/);
  assert.ok(fs.existsSync(path.join(home, 'autodev-cli', '.git', 'HEAD')));
  assert.ok(fs.existsSync(path.join(home, 'autodev-backup', 'db.sql')));

  const cwd = scratch();
  fs.mkdirSync(path.join(cwd, 'home'));
  fs.mkdirSync(path.join(cwd, 'autodev-cli', '.git'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'autodev-cli', '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(cwd, 'autodev-backup'));
  fs.writeFileSync(path.join(cwd, 'autodev-backup', 'db.sql'), 'keep');
  const relEnv = {
    ...baseEnv, HOME: path.join(cwd, 'home'), USERPROFILE: path.join(cwd, 'home'),
    TMPDIR: '.', TMP: '.', TEMP: '.',
  };
  const relRun = spawnSync(process.execPath, [CLI, 'cleanup', '--yes', '--older-than', '0s'], {
    encoding: 'utf8', env: relEnv, cwd,
  });
  assert.notEqual(relRun.status, 0, relRun.stdout + relRun.stderr);
  assert.match(relRun.stdout, /relative/);
  assert.ok(fs.existsSync(path.join(cwd, 'autodev-cli', '.git', 'HEAD')));
  assert.ok(fs.existsSync(path.join(cwd, 'autodev-backup', 'db.sql')));

  const rootRun = spawnSync(process.execPath, [CLI, 'cleanup', '--older-than', '24h'], {
    encoding: 'utf8',
    env: { ...baseEnv, TMPDIR: '/', TMP: '/', TEMP: '/' },
  });
  assert.notEqual(rootRun.status, 0, rootRun.stdout + rootRun.stderr);
  assert.match(rootRun.stdout, /filesystem root/);

  const missing = path.join(scratch(), 'missing-tmp');
  const missRun = spawnSync(process.execPath, [CLI, 'cleanup', '--yes', '--older-than', '0s'], {
    encoding: 'utf8',
    env: { ...baseEnv, TMPDIR: missing, TMP: missing, TEMP: missing },
  });
  assert.notEqual(missRun.status, 0, missRun.stdout + missRun.stderr);
  assert.match(missRun.stdout, /cannot read/);

  const fake = scratch();
  const good = path.join(fake, 'autodev-pr-good01');
  fs.mkdirSync(good);
  fs.writeFileSync(path.join(good, 'a.txt'), 'ok');
  const bad = path.join(fake, 'autodev-mcp-doctor-bad123');
  const locked = path.join(bad, 'locked');
  fs.mkdirSync(locked, { recursive: true });
  fs.writeFileSync(path.join(locked, 'a.txt'), 'no');
  const when = new Date(Date.now() - 3 * DAY);
  for (const p of [good, path.join(good, 'a.txt'), bad, locked, path.join(locked, 'a.txt')]) {
    fs.lutimesSync(p, when, when);
  }
  // The child process's unlink throws EACCES inside the one tree (root would
  // otherwise ignore a read-only directory). The report must not count it.
  const hookDir = scratch();
  const hook = path.join(hookDir, 'fail-unlink.cjs');
  fs.writeFileSync(hook, `
    const fs = require('fs');
    const path = require('path');
    const orig = fs.unlinkSync;
    const bad = ${JSON.stringify(bad)};
    function underBad(s) {
      if (s === bad || s.startsWith(bad + path.sep)) return true;
      const mark = '/proc/self/fd/';
      if (!s.startsWith(mark)) return false;
      const slash = s.indexOf('/', mark.length);
      const fdPath = slash === -1 ? s : s.slice(0, slash);
      let real;
      try { real = fs.realpathSync(fdPath); } catch (e) { return false; }
      const full = slash === -1 ? real : real + s.slice(slash);
      return full === bad || full.startsWith(bad + path.sep);
    }
    fs.unlinkSync = function (p) {
      const s = String(p);
      if (underBad(s)) {
        const err = new Error("EACCES: permission denied, unlink '" + s + "'");
        err.code = 'EACCES';
        throw err;
      }
      return orig.apply(this, arguments);
    };
  `);
  const failRun = spawnSync(process.execPath, [CLI, 'cleanup', '--yes', '--older-than', '1h'], {
    encoding: 'utf8',
    env: {
      ...baseEnv, TMPDIR: fake, TMP: fake, TEMP: fake, HOME: scratch(),
      NODE_OPTIONS: `--require ${hook}`,
    },
  });
  assert.notEqual(failRun.status, 0, failRun.stdout + failRun.stderr);
  assert.match(failRun.stdout, /removed 1 dir/);
  assert.match(failRun.stdout, /errors: 1/);
  assert.match(failRun.stdout, /EACCES/);
  assert.match(failRun.stdout, /autodev-pr-\s+1 dir/);
  assert.doesNotMatch(failRun.stdout, /autodev-mcp-doctor-\s+1 dir/);
  assert.ok(!fs.existsSync(good));
  assert.ok(fs.existsSync(path.join(locked, 'a.txt')));
});

console.log(`\ncleanup smoke: ${pass} checks passed`);
