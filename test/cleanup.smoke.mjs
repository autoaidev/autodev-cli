// autodev cleanup — stale AutoDev temp directories.
// The scan always gets a fake temp directory. It never reads the real one.
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp, withTmp } from './_tmp.mjs';
import {
  collectInUsePaths, formatBytes, formatCleanupReport, formatDuration,
  listDirNoFollow, parseOlderThan, prefixFor, runCleanup,
} from '../out/cleanup.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CLI = path.join(REPO, 'out', 'cli.js');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
function touch(p, ageMs) {
  const t = new Date(NOW - ageMs);
  fs.utimesSync(p, t, t);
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

ok('prefixFor matches only AutoDev temp names, longest prefix first', () => {
  assert.equal(prefixFor('autodev-pr-abc'), 'autodev-pr-');
  assert.equal(prefixFor('autodev-mcp-doctor-xyz'), 'autodev-mcp-doctor-');
  assert.equal(prefixFor('autodev-remote-1'), 'autodev-remote-');
  assert.equal(prefixFor('autodev-harness-abcd'), 'autodev-harness-');
  assert.equal(prefixFor('autodev-grok-abc'), 'autodev-grok-');
  assert.equal(prefixFor('autodev-cli-test-xyz'), 'autodev-');
  assert.equal(prefixFor('autodeveloper'), null);
  assert.equal(prefixFor('graph-smoke-abc'), null);
  assert.equal(prefixFor('mcp-foo'), null);
  assert.equal(prefixFor('not-autodev-pr-abc'), null);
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

  const pr = path.join(tmp, 'autodev-pr-old');
  fs.mkdirSync(pr);
  fs.writeFileSync(path.join(pr, 'body.md'), 'x'.repeat(100));
  const escape = path.join(pr, 'escape');
  fs.symlinkSync(outside, escape);
  touch(pr, 2 * DAY);

  const remote = path.join(tmp, 'autodev-remote-old');
  fs.mkdirSync(remote);
  fs.writeFileSync(path.join(remote, 'k'), 'y'.repeat(50));
  touch(remote, 3 * DAY);

  const fresh = path.join(tmp, 'autodev-pr-fresh');
  fs.mkdirSync(fresh);
  touch(fresh, 60 * 1000);

  const foreign = path.join(tmp, 'graph-smoke-old');
  fs.mkdirSync(foreign);
  touch(foreign, 5 * DAY);

  const link = path.join(tmp, 'autodev-pr-link');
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

  const old = path.join(tmp, 'autodev-mcp-doctor-old');
  fs.mkdirSync(path.join(old, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(old, 'nested', 'a.txt'), 'zzz');
  fs.symlinkSync(path.join(outside, 'secret'), path.join(old, 'nested', 'out'));
  touch(old, 2 * DAY);

  const fresh = path.join(tmp, 'autodev-remote-fresh');
  fs.mkdirSync(fresh);

  const otherName = path.join(tmp, 'persona-smoke-old');
  fs.mkdirSync(otherName);
  touch(otherName, 2 * DAY);

  const uid = fs.statSync(old).uid;

  const link = path.join(tmp, 'autodev-harness-link');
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
  const busy = path.join(tmp, 'autodev-remote-busy');
  const sibling = path.join(tmp, 'autodev-remote-busy-more');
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
  const busy = path.join(tmp, 'autodev-pr-busy');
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
  const busy = path.join(real, 'autodev-pr-live');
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
  const sibling = path.join(real, 'autodev-pr-live-more');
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
  const busy = path.join(tmp, 'autodev-harness-live');
  const other = path.join(tmp, 'autodev-harness-other');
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
  const deep = path.join(tmp, 'autodev-pr-deep');
  fs.mkdirSync(path.join(deep, 'n'), { recursive: true });
  fs.writeFileSync(path.join(deep, 'n', 'b.txt'), 'x');
  touch(deep, 2 * DAY);
  const flat = path.join(tmp, 'autodev-pr-flat');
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
  const wide = path.join(tmp2, 'autodev-pr-wide');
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
  const old = path.join(tmp, 'autodev-pr-old');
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

  const old = path.join(fake, 'autodev-pr-cli');
  fs.mkdirSync(old);
  fs.writeFileSync(path.join(old, 'a.txt'), 'x'.repeat(40));
  const when = new Date(Date.now() - 3 * DAY);
  fs.utimesSync(old, when, when);
  const fresh = path.join(fake, 'autodev-remote-fresh');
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

console.log(`\ncleanup smoke: ${pass} checks passed`);
