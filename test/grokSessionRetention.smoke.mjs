// Grok session retention and `autodev cleanup` grok history / old binaries.
//
// The CLI records only session ids it minted. Retention keeps the session in
// use plus the newest N per workspace that are not older than D days. A
// directory that is not in the ledger is never deleted. Dry run deletes
// nothing. A second --yes is a no-op.
//
// Run: node test/grokSessionRetention.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './_tmp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);

const {
  acpResumeSeed, applyGrokSessionRetention, formatGrokCleanupReport, isSafeGrokSessionId,
  planOldGrokBinaries, pruneGrokSessionsForRoot, rememberGrokSession, resetGrokSessionPruneThrottle,
  resolveGrokSessionRetention, runGrokCleanup, sessionsToDrop,
} = await import('../out/providers/grok/sessionRetention.js');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };

console.log('grok session retention');

function id(n) {
  return `aaaaaaa${n}-1111-4111-8111-11111111111${n}`;
}

ok('sessionsToDrop keeps in-use plus the newest N, and in-use does not take a slot', () => {
  const root = '/work';
  const row = (name, ageDays) => ({ id: name, root, createdAt: NOW - ageDays * DAY, activeMs: NOW - ageDays * DAY });
  const drop = sessionsToDrop({
    sessions: [row('current', 30), row('n1', 1), row('n2', 2), row('n3', 3), row('old', 20)],
    inUse: new Set(['current']), now: NOW, keep: 2, maxAgeDays: 14,
  }).map((d) => d.id).sort();
  assert.deepEqual(drop, ['n3', 'old']);
});

ok('an in-use session that is also the newest does not consume a newest-N slot', () => {
  const root = '/work';
  const row = (name, ageDays) => ({ id: name, root, createdAt: NOW - ageDays * DAY, activeMs: NOW - ageDays * DAY });
  const drop = sessionsToDrop({
    sessions: [row('current', 1), row('a', 2), row('b', 3)],
    inUse: new Set(['current']), now: NOW, keep: 1, maxAgeDays: 14,
  }).map((d) => d.id);
  assert.deepEqual(drop, ['b']);
});

ok('maxAgeDays 0 keeps an old session that is inside N; keep 0 keeps only in-use', () => {
  const root = '/work';
  const row = (name, ageDays) => ({ id: name, root, createdAt: NOW - ageDays * DAY, activeMs: NOW - ageDays * DAY });
  const sessions = [row('current', 1), row('ancient', 400)];
  assert.deepEqual(sessionsToDrop({
    sessions, inUse: new Set(['current']), now: NOW, keep: 5, maxAgeDays: 0,
  }), []);
  assert.deepEqual(sessionsToDrop({
    sessions, inUse: new Set(['current']), now: NOW, keep: 0, maxAgeDays: 14,
  }).map((d) => d.id), ['ancient']);
});

ok('a session exactly D days old is kept; one millisecond older is not', () => {
  const root = '/work';
  const young = { id: 'exact', root, createdAt: 0, activeMs: NOW - 14 * DAY };
  const older = { id: 'over', root, createdAt: 0, activeMs: NOW - 14 * DAY - 1 };
  assert.deepEqual(sessionsToDrop({
    sessions: [young], inUse: new Set(), now: NOW, keep: 5, maxAgeDays: 14,
  }), []);
  assert.deepEqual(sessionsToDrop({
    sessions: [older], inUse: new Set(), now: NOW, keep: 5, maxAgeDays: 14,
  }).map((d) => d.id), ['over']);
});

ok('resolveGrokSessionRetention: config, then env; junk and negatives stay at the default', () => {
  assert.deepEqual(resolveGrokSessionRetention({}, {}), { keep: 5, maxAgeDays: 14 });
  assert.deepEqual(resolveGrokSessionRetention({ grokSessions: { keep: 2, maxAgeDays: 0 } }, {}), { keep: 2, maxAgeDays: 0 });
  assert.deepEqual(resolveGrokSessionRetention(
    { grokSessions: { keep: 2, maxAgeDays: 9 } },
    { AUTODEV_GROK_SESSION_KEEP: '1', AUTODEV_GROK_SESSION_MAX_AGE_DAYS: '3' },
  ), { keep: 1, maxAgeDays: 3 });
  // Negatives and non-numeric junk stay at the default. A fractional number is
  // floored (the config command rejects fractions before they are stored).
  assert.deepEqual(resolveGrokSessionRetention(
    { grokSessions: { keep: -1, maxAgeDays: 1.5 } },
    { AUTODEV_GROK_SESSION_KEEP: 'nope' },
  ), { keep: 5, maxAgeDays: 1 });
});

ok('acpResumeSeed: fresh ignores the newest directory on disk', () => {
  assert.equal(acpResumeSeed({ persisted: 'p', resolved: 'r', latest: 'disk' }), 'p');
  assert.equal(acpResumeSeed({ resolved: 'r', latest: 'disk' }), 'r');
  assert.equal(acpResumeSeed({ latest: 'disk' }), 'disk');
  assert.equal(acpResumeSeed({ latest: 'disk', fresh: true }), undefined);
  assert.equal(acpResumeSeed({ persisted: '', latest: 'disk', fresh: true }), undefined);
  assert.equal(acpResumeSeed({ persisted: 'p', latest: 'disk', fresh: true }), 'p');
});

ok('isSafeGrokSessionId rejects a path segment that could escape', () => {
  assert.equal(isSafeGrokSessionId('ok-id.1'), true);
  assert.equal(isSafeGrokSessionId('../outside'), false);
  assert.equal(isSafeGrokSessionId('a/b'), false);
  assert.equal(isSafeGrokSessionId(''), false);
  assert.equal(isSafeGrokSessionId('.hidden'), false);
});

function withHome(fn) {
  const home = makeTmp('grok-ret-');
  const grokHome = path.join(home, '.grok');
  fs.mkdirSync(grokHome, { recursive: true });
  const prev = process.env.GROK_HOME;
  process.env.GROK_HOME = grokHome;
  try {
    return fn({
      home,
      grokHome,
      ledger: path.join(home, '.autodev', 'grok-sessions.json'),
    });
  } finally {
    if (prev === undefined) { delete process.env.GROK_HOME; }
    else { process.env.GROK_HOME = prev; }
  }
}

function sessDir(grokHome, cwd, sessionId) {
  return path.join(grokHome, 'sessions', encodeURIComponent(path.resolve(cwd)), sessionId);
}

function writeSession(grokHome, cwd, sessionId, ageMs, bytes = 128) {
  const dir = sessDir(grokHome, cwd, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'chat_history.jsonl');
  fs.writeFileSync(file, 'x'.repeat(bytes));
  const when = new Date(NOW - ageMs);
  fs.utimesSync(file, when, when);
  fs.utimesSync(dir, when, when);
  return dir;
}

ok('retention keeps current + newest N, ignores a foreign session, dry run deletes nothing, and --yes is idempotent', () => {
  withHome(({ grokHome, ledger }) => {
    const root = makeTmp('grok-ret-ws-');
    const current = id(1);
    const n1 = id(2);
    const n2 = id(3);
    const n3 = id(4);
    const old = id(5);
    const foreign = id(6);
    writeSession(grokHome, root, current, 30 * DAY, 1000);
    writeSession(grokHome, root, n1, 1 * DAY, 100);
    writeSession(grokHome, root, n2, 2 * DAY, 100);
    writeSession(grokHome, root, n3, 3 * DAY, 100);
    writeSession(grokHome, root, old, 20 * DAY, 500);
    writeSession(grokHome, root, foreign, 30 * DAY, 900);
    for (const sessionId of [current, n1, n2, n3, old]) {
      rememberGrokSession({ id: sessionId, root, createdAt: NOW - DAY }, { ledgerFile: ledger, now: NOW });
    }
    // Remembering again must not move createdAt or add a second row.
    rememberGrokSession({ id: n1, root, createdAt: NOW }, { ledgerFile: ledger, now: NOW });
    const rows = JSON.parse(fs.readFileSync(ledger, 'utf8')).sessions;
    assert.equal(rows.length, 5);
    assert.equal(rows.find((r) => r.id === n1).createdAt, NOW - DAY);

    const opts = { root, ledgerFile: ledger, now: NOW, keep: 2, maxAgeDays: 14, inUse: [current], withSizes: true };
    const dry = applyGrokSessionRetention({ ...opts, yes: false });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.removed, 0);
    assert.equal(dry.eligible, 2);
    assert.ok(dry.eligibleBytes >= 600);
    for (const sessionId of [current, n1, n2, n3, old, foreign]) {
      assert.ok(fs.existsSync(sessDir(grokHome, root, sessionId)), sessionId);
    }

    const yes = applyGrokSessionRetention({ ...opts, yes: true });
    assert.equal(yes.removed, 2);
    assert.ok(fs.existsSync(sessDir(grokHome, root, current)), 'current');
    assert.ok(fs.existsSync(sessDir(grokHome, root, n1)));
    assert.ok(fs.existsSync(sessDir(grokHome, root, n2)));
    assert.ok(!fs.existsSync(sessDir(grokHome, root, n3)));
    assert.ok(!fs.existsSync(sessDir(grokHome, root, old)));
    assert.ok(fs.existsSync(sessDir(grokHome, root, foreign)), 'foreign session stays');
    const left = JSON.parse(fs.readFileSync(ledger, 'utf8')).sessions.map((r) => r.id).sort();
    assert.deepEqual(left, [current, n1, n2].sort());

    const again = applyGrokSessionRetention({ ...opts, yes: true });
    assert.equal(again.removed, 0);
    assert.equal(again.eligible, 0);
    assert.ok(fs.existsSync(sessDir(grokHome, root, foreign)));
  });
});

ok('maxAgeDays 0 keeps an old session inside N; keep 0 keeps only the session in use', () => {
  withHome(({ grokHome, ledger }) => {
    const root = makeTmp('grok-ret-age-');
    writeSession(grokHome, root, 'oldkeep', 40 * DAY);
    writeSession(grokHome, root, 'live', 40 * DAY);
    rememberGrokSession({ id: 'oldkeep', root }, { ledgerFile: ledger });
    rememberGrokSession({ id: 'live', root }, { ledgerFile: ledger });
    const aged = applyGrokSessionRetention({
      root, ledgerFile: ledger, now: NOW, keep: 5, maxAgeDays: 0, yes: true, inUse: ['live'],
    });
    assert.equal(aged.removed, 0);
    assert.ok(fs.existsSync(sessDir(grokHome, root, 'oldkeep')));
    const only = applyGrokSessionRetention({
      root, ledgerFile: ledger, now: NOW, keep: 0, maxAgeDays: 14, yes: true, inUse: ['live'],
    });
    assert.equal(only.removed, 1);
    assert.ok(fs.existsSync(sessDir(grokHome, root, 'live')));
    assert.ok(!fs.existsSync(sessDir(grokHome, root, 'oldkeep')));
  });
});

ok('a symlink session dir and an unsafe ledger id are not deleted', () => {
  withHome(({ grokHome, ledger, home }) => {
    const root = makeTmp('grok-ret-safe-');
    const outside = path.join(home, 'outside-target');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'stay');
    const link = sessDir(grokHome, root, 'linkid');
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(outside, link);
    const escaped = path.join(home, 'escaped.txt');
    fs.writeFileSync(escaped, 'stay');
    fs.mkdirSync(path.dirname(ledger), { recursive: true });
    fs.writeFileSync(ledger, JSON.stringify({
      sessions: [
        { id: 'linkid', root, cwd: root, createdAt: NOW },
        { id: '../outside', root, cwd: root, createdAt: NOW },
      ],
    }));
    const r = applyGrokSessionRetention({ root, ledgerFile: ledger, now: NOW, keep: 0, maxAgeDays: 14, yes: true });
    assert.equal(r.removed, 0);
    assert.ok(fs.existsSync(path.join(outside, 'keep.txt')));
    assert.ok(fs.existsSync(link));
    assert.equal(fs.readFileSync(escaped, 'utf8'), 'stay');
    assert.ok(fs.readFileSync(ledger, 'utf8').includes('../outside'));
  });
});

ok('a corrupt ledger deletes nothing and is not rewritten', () => {
  withHome(({ grokHome, ledger }) => {
    const root = makeTmp('grok-ret-bad-');
    const dir = writeSession(grokHome, root, 'kept1', DAY);
    fs.mkdirSync(path.dirname(ledger), { recursive: true });
    fs.writeFileSync(ledger, '{');
    const r = applyGrokSessionRetention({ root, ledgerFile: ledger, now: NOW, keep: 0, maxAgeDays: 1, yes: true });
    assert.equal(r.ledgerUnreadable, true);
    assert.equal(r.removed, 0);
    assert.ok(fs.existsSync(dir));
    assert.equal(fs.readFileSync(ledger, 'utf8'), '{');
  });
});

ok('prune is idempotent within an hour and runs again when forced', () => {
  withHome(({ grokHome, ledger }) => {
    resetGrokSessionPruneThrottle();
    const root = makeTmp('grok-ret-throttle-');
    writeSession(grokHome, root, 'keepme', DAY);
    writeSession(grokHome, root, 'dropme', 3 * DAY);
    rememberGrokSession({ id: 'keepme', root }, { ledgerFile: ledger });
    rememberGrokSession({ id: 'dropme', root }, { ledgerFile: ledger });
    const first = pruneGrokSessionsForRoot(root, { ledgerFile: ledger, now: NOW, keep: 1, maxAgeDays: 14 });
    assert.equal(first.removed, 1);
    assert.ok(!fs.existsSync(sessDir(grokHome, root, 'dropme')));
    writeSession(grokHome, root, 'later', 10 * DAY);
    rememberGrokSession({ id: 'later', root }, { ledgerFile: ledger });
    const skipped = pruneGrokSessionsForRoot(root, { ledgerFile: ledger, now: NOW + 1000, keep: 1, maxAgeDays: 14 });
    assert.equal(skipped.removed, 0);
    assert.ok(fs.existsSync(sessDir(grokHome, root, 'later')));
    const forced = pruneGrokSessionsForRoot(root, { force: true, ledgerFile: ledger, now: NOW + 2000, keep: 1, maxAgeDays: 14 });
    assert.equal(forced.removed, 1);
    assert.ok(!fs.existsSync(sessDir(grokHome, root, 'later')));
    assert.ok(fs.existsSync(sessDir(grokHome, root, 'keepme')));
  });
});

function installBins(grokHome) {
  const downloads = path.join(grokHome, 'downloads');
  fs.mkdirSync(downloads, { recursive: true });
  fs.mkdirSync(path.join(grokHome, 'bin'), { recursive: true });
  const current = path.join(downloads, 'grok-new');
  fs.writeFileSync(current, 'new-binary');
  fs.writeFileSync(path.join(downloads, 'grok-old'), 'old-binary-bytes');
  fs.linkSync(current, path.join(downloads, 'grok-new-link'));
  fs.symlinkSync('../downloads/grok-new', path.join(grokHome, 'bin', 'grok'));
  fs.symlinkSync('grok-old', path.join(downloads, 'grok-old-link'));
}

ok('old grok binaries are listed and, with --yes, removed; the current binary and a missing link are kept', () => {
  withHome(({ home, grokHome, ledger }) => {
    installBins(grokHome);
    const dry = runGrokCleanup({ yes: false, homeDir: home, grokHome, ledgerFile: ledger, now: NOW, config: {} });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.binariesRemoved, 0);
    assert.ok(dry.binaries.remove.some((b) => b.name === 'grok-old'));
    assert.ok(!dry.binaries.remove.some((b) => b.name === 'grok-new' || b.name === 'grok-new-link'));
    assert.ok(fs.existsSync(path.join(grokHome, 'downloads', 'grok-old')));
    const text = formatGrokCleanupReport(dry);
    assert.match(text, /grok sessions:/);
    assert.match(text, /grok binaries:/);
    assert.match(text, /remove grok-old/);
    assert.ok(!text.split('\n').some((line) => line.startsWith('/')), text);

    const yes = runGrokCleanup({ yes: true, homeDir: home, grokHome, ledgerFile: ledger, now: NOW, config: {} });
    assert.equal(yes.binariesRemoved, 1);
    assert.ok(!fs.existsSync(path.join(grokHome, 'downloads', 'grok-old')));
    assert.ok(fs.existsSync(path.join(grokHome, 'downloads', 'grok-new')));
    assert.ok(fs.existsSync(path.join(grokHome, 'downloads', 'grok-new-link')));
    assert.equal(fs.readlinkSync(path.join(grokHome, 'bin', 'grok')), '../downloads/grok-new');
    const twice = runGrokCleanup({ yes: true, homeDir: home, grokHome, ledgerFile: ledger, now: NOW, config: {} });
    assert.equal(twice.binariesRemoved, 0);
    assert.match(formatGrokCleanupReport(twice), /no old binaries/);

    fs.rmSync(path.join(grokHome, 'bin', 'grok'));
    const blind = planOldGrokBinaries(grokHome);
    assert.equal(blind.current, null);
    assert.deepEqual(blind.remove, []);
    assert.ok(fs.existsSync(path.join(grokHome, 'downloads', 'grok-new')));
  });
});

ok('a download another bin/ link or GROK_BIN points at is not an old binary', () => {
  withHome(({ grokHome }) => {
    installBins(grokHome);
    const downloads = path.join(grokHome, 'downloads');
    fs.writeFileSync(path.join(downloads, 'grok-mid'), 'agent-binary');
    fs.symlinkSync('../downloads/grok-mid', path.join(grokHome, 'bin', 'agent'));
    fs.writeFileSync(path.join(downloads, 'grok-pinned'), 'pinned-binary');
    const prev = process.env.GROK_BIN;
    process.env.GROK_BIN = path.join(downloads, 'grok-pinned');
    try {
      const names = planOldGrokBinaries(grokHome).remove.map((b) => b.name);
      assert.ok(names.includes('grok-old'));
      assert.ok(!names.includes('grok-mid'), 'bin/agent target kept');
      assert.ok(!names.includes('grok-pinned'), 'GROK_BIN target kept');
    } finally {
      if (prev === undefined) { delete process.env.GROK_BIN; } else { process.env.GROK_BIN = prev; }
    }
  });
});

ok('a dry run does not rewrite the ledger, even for a row whose directory is gone', () => {
  withHome(({ home, ledger }) => {
    rememberGrokSession({ id: 'gone-session', root: path.join(home, 'ws') }, { ledgerFile: ledger, now: NOW });
    const before = fs.readFileSync(ledger, 'utf8');
    applyGrokSessionRetention({ ledgerFile: ledger, now: NOW, keep: 5, maxAgeDays: 14, yes: false });
    assert.equal(fs.readFileSync(ledger, 'utf8'), before, 'dry run left the ledger alone');
    applyGrokSessionRetention({ ledgerFile: ledger, now: NOW, keep: 5, maxAgeDays: 14, yes: true });
    assert.ok(!fs.readFileSync(ledger, 'utf8').includes('gone-session'), '--yes drops the stale row');
    assert.deepEqual(fs.readdirSync(path.dirname(ledger)).filter((n) => n.endsWith('.tmp')), [], 'no temp file left');
  });
});

ok('autodev cleanup dry run deletes nothing; --yes prunes tracked history and the stale binary', () => {
  const home = makeTmp('grok-ret-cli-');
  const grokHome = path.join(home, '.grok');
  const tmp = makeTmp('grok-ret-tmp-');
  const root = makeTmp('grok-ret-cliws-');
  const prev = process.env.GROK_HOME;
  process.env.GROK_HOME = grokHome;
  try {
    fs.mkdirSync(grokHome, { recursive: true });
    installBins(grokHome);
    const ledger = path.join(home, '.autodev', 'grok-sessions.json');
    writeSession(grokHome, root, 'current1', 1 * DAY, 200);
    writeSession(grokHome, root, 'stale1', 30 * DAY, 400);
    writeSession(grokHome, root, 'foreign1', 30 * DAY, 300);
    rememberGrokSession({ id: 'current1', root }, { ledgerFile: ledger });
    rememberGrokSession({ id: 'stale1', root }, { ledgerFile: ledger });
    fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
    fs.writeFileSync(path.join(root, '.autodev', 'session-state.json'), JSON.stringify({
      'grok-acp': 'current1',
    }));
    const env = {
      ...process.env, HOME: home, USERPROFILE: home, GROK_HOME: grokHome,
      TMPDIR: tmp, TMP: tmp, TEMP: tmp, NO_COLOR: '1',
    };
    delete env.FORCE_COLOR;
    delete env.AUTODEV_GROK_SESSION_KEEP;
    delete env.AUTODEV_GROK_SESSION_MAX_AGE_DAYS;
    const bin = path.join(REPO, 'out', 'cli.js');
    const dry = spawnSync(process.execPath, [bin, 'cleanup', '--older-than', '1h'], { encoding: 'utf8', env });
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /dry run/);
    assert.match(dry.stdout, /stale1/);
    assert.match(dry.stdout, /foreign1|not created by this CLI/);
    assert.match(dry.stdout, /grok-old/);
    assert.ok(!dry.stdout.split('\n').some((line) => line.startsWith('/')));
    assert.ok(fs.existsSync(sessDir(grokHome, root, 'stale1')));
    assert.ok(fs.existsSync(path.join(grokHome, 'downloads', 'grok-old')));

    const yes = spawnSync(process.execPath, [bin, 'cleanup', '--older-than', '1h', '--yes'], { encoding: 'utf8', env });
    assert.equal(yes.status, 0, yes.stderr);
    assert.match(yes.stdout, /removed 1 session directory/);
    assert.match(yes.stdout, /removed 1 old binary/);
    assert.ok(fs.existsSync(sessDir(grokHome, root, 'current1')));
    assert.ok(!fs.existsSync(sessDir(grokHome, root, 'stale1')));
    assert.ok(fs.existsSync(sessDir(grokHome, root, 'foreign1')));
    assert.ok(!fs.existsSync(path.join(grokHome, 'downloads', 'grok-old')));
    assert.ok(fs.existsSync(path.join(grokHome, 'downloads', 'grok-new')));

    const again = spawnSync(process.execPath, [bin, 'cleanup', '--older-than', '1h', '--yes'], { encoding: 'utf8', env });
    assert.equal(again.status, 0, again.stderr);
    assert.ok(fs.existsSync(sessDir(grokHome, root, 'current1')));
    assert.ok(fs.existsSync(sessDir(grokHome, root, 'foreign1')));
    assert.ok(fs.existsSync(path.join(grokHome, 'downloads', 'grok-new')));
  } finally {
    if (prev === undefined) { delete process.env.GROK_HOME; }
    else { process.env.GROK_HOME = prev; }
  }
});

ok('autodev config set grokSessions.* --user rejects junk and writes the user config', () => {
  const home = makeTmp('grok-ret-cfg-');
  const bin = path.join(REPO, 'bin', 'autodev.js');
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const run = (...args) => spawnSync(process.execPath, [bin, 'config', 'set', ...args, '--user'], { encoding: 'utf8', env });
  assert.equal(run('grokSessions.keep', '3').status, 0);
  assert.equal(run('grokSessions.maxAgeDays', '0').status, 0);
  assert.notEqual(run('grokSessions.keep', '-1').status, 0);
  assert.notEqual(run('grokSessions.maxAgeDays', '2.5').status, 0);
  const cfg = JSON.parse(fs.readFileSync(path.join(home, '.autodev', 'config.json'), 'utf8'));
  assert.deepEqual(cfg.grokSessions, { keep: 3, maxAgeDays: 0 });
  assert.deepEqual(resolveGrokSessionRetention(cfg, {}), { keep: 3, maxAgeDays: 0 });
});

console.log(`\n${pass} passed`);
