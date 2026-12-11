// Offline smoke — root lock review fixes for CLI 1.6.0 (findings 1, 2, 4, 5, 6).
//
// Locks:
//   1  No hard links (link() → EPERM/ENOTSUP/…): acquireRootLock falls back to
//      O_EXCL + write (0600, no tmp leftover). A YOUNG unparsable lock counts as
//      held (being written), an old one is taken over. `autodev start` with
//      fs.linkSync patched (preloaded with --require) to throw EPERM starts and
//      holds the lock; patched to throw an UNEXPECTED error (EIO) it warns and
//      runs unlocked — also with --force.
//   2  Staleness by mtime: the holder refreshes the lock's mtime; off linux (and
//      without a verifiable start identity) a lock not refreshed for 30 s is
//      stale even with a live pid; on linux a 2-min backstop applies.
//   4  `start` refused by a live lock holder exits 75 (EX_TEMPFAIL); the kill
//      switch AUTODEV_ROOT_LOCK=0 skips the lock.
//   5  The wait is shutdownTimeoutMs() + 1.5 s (AUTODEV_SHUTDOWN_TIMEOUT_MS).
//   6  An unreadable lock is held (never unlinked); stale
//      harness.lock.<pid>.<rand>.tmp files are swept; a zombie holder is dead;
//      a SIGKILLed harness's stale socket + private fallback dir are removed.
// Run: node test/rootLockFailOpen.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { makeSandbox, mkRoot, runCli, killChildren, waitFor, sleep } from './fixtures/harnessServe.mjs';

const require = createRequire(import.meta.url);
const cjsFs = require('fs');
const { base, home } = makeSandbox('adh-rlfo-');
const rl = await import('../out/core/rootLock.js');
const start = await import('../out/commands/start.js');
const api = await import('../out/harness/api.js');

let pass = 0;
const ok = async (name, fn) => { const t = Date.now(); await fn(); console.log('  ✓', name, `(${((Date.now() - t) / 1000).toFixed(1)}s)`); pass++; };
const lockFile = (root) => rl.rootLockPath(root);
const setAge = (f, ms) => { const t = new Date(Date.now() - ms); fs.utimesSync(f, t, t); };
const linux = process.platform === 'linux';
const extra = [];
const live = () => { const c = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' }); extra.push(c); return c; };
const lockFor = (pid, kind = 'loop') => JSON.stringify({ v: 1, pid, pidStart: rl.processIdentity(pid), kind, at: new Date().toISOString() });

// Preloads for the CLI: make fs.linkSync throw like a filesystem without hard links / a broken one.
const preload = (code) => {
  const f = path.join(base, `nolink-${code}.cjs`);
  fs.writeFileSync(f, `const fs = require('fs'); fs.linkSync = function () { const e = new Error('${code}: link not supported (test)'); e.code = '${code}'; throw e; };\n`);
  return f;
};
const withPreload = (code, env = {}) => ({ ...env, NODE_OPTIONS: `--require=${preload(code)}` });
const tmpLeft = (root) => fs.readdirSync(path.join(root, '.autodev')).filter((n) => n.endsWith('.tmp'));

console.log('root lock fail-open smoke');
try {
  // ── 1 ──────────────────────────────────────────────────────────────────────
  await ok('1: link() EPERM/ENOTSUP/EXDEV → O_EXCL fallback (0600, exclusive, no tmp leftover)', async () => {
    const real = cjsFs.linkSync;
    try {
      for (const code of ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK', 'EACCES']) {
        cjsFs.linkSync = () => { throw Object.assign(new Error(code), { code }); };
        const root = mkRoot(base, `nolink-${code}`);
        const a = rl.acquireRootLock(root, 'loop', { refreshMs: 0 });
        assert.ok(a.ok, code);
        assert.equal(rl.readRootLock(root).pid, process.pid);
        if (process.platform !== 'win32') { assert.equal(fs.statSync(lockFile(root)).mode & 0o777, 0o600); }
        assert.deepEqual(tmpLeft(root), [], 'tmp unlinked');
        const h = live();
        await sleep(50);
        const b = rl.acquireRootLock(root, 'loop', { selfPid: h.pid, refreshMs: 0 });
        assert.equal(b.ok, false, 'still exclusive');
        assert.equal(b.holder.pid, process.pid);
        a.release();
        assert.ok(!fs.existsSync(lockFile(root)));
        h.kill('SIGKILL');
      }
      // an unexpected error is NOT swallowed by the library (start catches it)
      cjsFs.linkSync = () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
      const root = mkRoot(base, 'nolink-eio');
      assert.throws(() => rl.acquireRootLock(root, 'loop', { refreshMs: 0 }), /EIO/);
      assert.deepEqual(tmpLeft(root), [], 'tmp unlinked on failure');
    } finally { cjsFs.linkSync = real; }
  });

  await ok('1: a young unparsable lock (being written) is held; an old one is taken over', async () => {
    const root = mkRoot(base, 'partial');
    fs.writeFileSync(lockFile(root), '');
    const a = rl.acquireRootLock(root, 'loop', { refreshMs: 0 });
    assert.deepStrictEqual(a, { ok: false, holder: null });
    assert.ok(fs.existsSync(lockFile(root)), 'never removed while young');
    setAge(lockFile(root), rl.ROOT_LOCK_PARTIAL_GRACE_MS + 500);
    const b = rl.acquireRootLock(root, 'loop', { refreshMs: 0 });
    assert.ok(b.ok, 'old garbage taken over');
    b.release();
  });

  await ok('1: `start` on a filesystem without hard links (preloaded EPERM) starts and holds the lock', async () => {
    const root = mkRoot(base, 'cli-nolink');
    const st = runCli(['start', root, '-p', 'dummy'], { home, env: withPreload('EPERM') });
    await waitFor(() => /Task loop starting/.test(st.text()), 30_000, () => `start up\n${st.text()}`);
    assert.equal(rl.readRootLock(root).pid, st.pid);
    assert.doesNotMatch(st.text(), /EPERM/);
    st.kill('SIGTERM');
    assert.equal((await st.exited).code, 143, st.text());
    assert.ok(!fs.existsSync(lockFile(root)), 'released');
  });

  for (const force of [false, true]) {
    await ok(`1: \`start${force ? ' --force' : ''}\` with an unexpected lock error (preloaded EIO) warns and runs unlocked`, async () => {
      const root = mkRoot(base, `cli-eio-${force}`);
      const st = runCli(['start', root, '-p', 'dummy', ...(force ? ['--force'] : [])], { home, env: withPreload('EIO') });
      await waitFor(() => /Task loop starting/.test(st.text()), 30_000, () => `start up\n${st.text()}`);
      assert.match(st.text(), /Could not take the workspace root lock \(EIO/);
      assert.ok(!fs.existsSync(lockFile(root)), 'ran unlocked');
      st.kill('SIGTERM');
      assert.equal((await st.exited).code, 143, st.text());
    });
  }

  // ── 2 ──────────────────────────────────────────────────────────────────────
  await ok('2: staleness by mtime (injected clock / platform)', async () => {
    const h = live();
    await sleep(50);
    const rec = JSON.parse(lockFor(h.pid));
    const now = Date.now();
    for (const platform of ['win32', 'darwin']) {
      assert.equal(rl.isRootLockLive(rec, now - 5_000, { now, platform }), true, `${platform}: fresh`);
      assert.equal(rl.isRootLockLive(rec, now - rl.ROOT_LOCK_STALE_MS - 1, { now, platform }), false, `${platform}: not refreshed → stale despite a live pid`);
    }
    if (linux) {
      assert.equal(rl.isRootLockLive(rec, now - 60_000, { now, platform: 'linux' }), true, 'linux: identity verified → 30 s rule does not apply');
      assert.equal(rl.isRootLockLive(rec, now - rl.ROOT_LOCK_STALE_LINUX_MS - 1, { now, platform: 'linux' }), false, 'linux: 2-min backstop');
      assert.equal(rl.isRootLockLive({ ...rec, pidStart: null }, now, { now, platform: 'linux' }), false, 'linux: no pidStart → stale');
    }
    // acquire honours the clock + platform: a "Windows" lock not refreshed for 31 s is taken over
    const root = mkRoot(base, 'mtime');
    fs.writeFileSync(lockFile(root), lockFor(h.pid));
    assert.equal(rl.acquireRootLock(root, 'loop', { platform: 'win32', refreshMs: 0 }).ok, false, 'fresh → held');
    const b = rl.acquireRootLock(root, 'loop', { platform: 'win32', refreshMs: 0, clock: () => Date.now() + rl.ROOT_LOCK_STALE_MS + 1_000 });
    assert.ok(b.ok, 'not refreshed → taken over');
    b.release();
    // the linux backstop, real clock: a lock untouched for > 2 min is stale (other pid namespace / host)
    fs.writeFileSync(lockFile(root), lockFor(h.pid));
    setAge(lockFile(root), rl.ROOT_LOCK_STALE_LINUX_MS + 5_000);
    const c = rl.acquireRootLock(root, 'loop', { refreshMs: 0 });
    assert.ok(c.ok, 'backstop takeover');
    c.release();
    h.kill('SIGKILL');
  });

  await ok('2: the holder refreshes the lock mtime; release() stops it', async () => {
    const root = mkRoot(base, 'refresh');
    const a = rl.acquireRootLock(root, 'loop', { refreshMs: 50 });
    assert.ok(a.ok);
    setAge(lockFile(root), 60_000);
    await waitFor(() => Date.now() - fs.statSync(lockFile(root)).mtimeMs < 5_000, 3_000, 'mtime refreshed');
    a.release();
    assert.ok(!fs.existsSync(lockFile(root)));
    // a refresh never touches a lock that is no longer ours
    const b = rl.acquireRootLock(root, 'loop', { refreshMs: 50 });
    const h = live();
    await sleep(50);
    fs.writeFileSync(lockFile(root), lockFor(h.pid));
    setAge(lockFile(root), 60_000);
    await sleep(250);
    assert.ok(Date.now() - fs.statSync(lockFile(root)).mtimeMs > 50_000, 'foreign lock untouched');
    b.release();
    assert.equal(rl.readRootLock(root).pid, h.pid, 'foreign lock kept on release');
    fs.unlinkSync(lockFile(root));
    h.kill('SIGKILL');
  });

  await ok('2: a lock left by a live but never-refreshing process (stuck 3 min) does not block `start`', async () => {
    const root = mkRoot(base, 'cli-stuck');
    const h = live();
    await sleep(50);
    fs.writeFileSync(lockFile(root), lockFor(h.pid));
    setAge(lockFile(root), rl.ROOT_LOCK_STALE_LINUX_MS + 60_000);
    const st = runCli(['start', root, '-p', 'dummy'], { home });
    await waitFor(() => /Task loop starting/.test(st.text()), 30_000, () => `start up\n${st.text()}`);
    assert.equal(rl.readRootLock(root).pid, st.pid, 'taken over');
    st.kill('SIGTERM');
    await st.exited;
    h.kill('SIGKILL');
  });

  // ── 4 + 5 ──────────────────────────────────────────────────────────────────
  await ok('5: wait = shutdownTimeoutMs() + 1.5 s', async () => {
    assert.equal(start.rootLockWaitMs({}), 3_000 + 1_500);
    assert.equal(start.rootLockWaitMs({ AUTODEV_SHUTDOWN_TIMEOUT_MS: '8000' }), 9_500);
    assert.ok(start.rootLockWaitMs({ AUTODEV_SHUTDOWN_TIMEOUT_MS: '8000' }) >= 8_000 + 500 + 1_000, 'covers the shutdown hard backstop');
    assert.equal(start.EXIT_ROOT_BUSY, 75);
  });

  await ok('4: `start` refused by a live lock holder → exit 75 after the wait; kill switch AUTODEV_ROOT_LOCK=0 runs', async () => {
    const root = mkRoot(base, 'cli-busy');
    const h = live();
    await sleep(50);
    fs.writeFileSync(lockFile(root), lockFor(h.pid));
    const keep = setInterval(() => { try { setAge(lockFile(root), 0); } catch { /* */ } }, 200); // a refreshing holder
    try {
      const t0 = Date.now();
      const st = runCli(['start', root, '-p', 'dummy'], { home, env: { AUTODEV_SHUTDOWN_TIMEOUT_MS: '500' } });
      const r = await Promise.race([st.exited, sleep(20_000).then(() => ({ code: 'timeout' }))]);
      assert.equal(r.code, 75, st.text());
      assert.ok(Date.now() - t0 >= 2_000, 'waited shutdownTimeoutMs + 1.5 s first');
      assert.match(st.text(), new RegExp(`Another autodev loop \\(pid ${h.pid}\\) already owns this workspace`));
      assert.doesNotMatch(st.text(), /Task loop starting/);
      const off = runCli(['start', root, '-p', 'dummy'], { home, env: { AUTODEV_ROOT_LOCK: '0' } });
      await waitFor(() => /Task loop starting/.test(off.text()), 30_000, () => `kill switch start\n${off.text()}`);
      assert.equal(rl.readRootLock(root).pid, h.pid, 'kill switch never touches the lock');
      off.kill('SIGTERM');
      await off.exited;
    } finally { clearInterval(keep); h.kill('SIGKILL'); }
  });

  // ── 6 ──────────────────────────────────────────────────────────────────────
  await ok('6: an unreadable lock is held, never unlinked', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) { console.log('    (skipped: root / win32 can read anything)'); return; }
    const root = mkRoot(base, 'unreadable');
    fs.writeFileSync(lockFile(root), lockFor(process.pid + 1));
    fs.chmodSync(lockFile(root), 0o000);
    try {
      assert.deepStrictEqual(rl.inspectRootLock(root), { state: 'unreadable' });
      assert.deepStrictEqual(rl.acquireRootLock(root, 'loop', { refreshMs: 0 }), { ok: false, holder: null });
      assert.ok(fs.existsSync(lockFile(root)), 'kept');
    } finally { fs.chmodSync(lockFile(root), 0o600); }
  });

  await ok('6: stale harness.lock.<pid>.<rand>.tmp files are swept at acquire (fresh ones kept)', async () => {
    const root = mkRoot(base, 'sweep');
    const d = path.join(root, '.autodev');
    const old = path.join(d, 'harness.lock.4242.deadbeef.tmp');
    const oldJson = path.join(d, 'harness.json.4242.cafef00d.tmp');
    const fresh = path.join(d, 'harness.lock.4243.0badc0de.tmp');
    const other = path.join(d, 'unrelated.4242.deadbeef.tmp');
    for (const f of [old, oldJson, fresh, other]) { fs.writeFileSync(f, '{}'); }
    for (const f of [old, oldJson, other]) { setAge(f, 2 * 60_000); }
    const a = rl.acquireRootLock(root, 'loop', { refreshMs: 0 });
    assert.ok(a.ok);
    assert.ok(!fs.existsSync(old) && !fs.existsSync(oldJson), 'old tmp swept');
    assert.ok(fs.existsSync(fresh), 'fresh tmp kept (may be in flight)');
    assert.ok(fs.existsSync(other), 'unrelated file kept');
    a.release();
  });

  await ok('6: a zombie holder is dead (linux)', async () => {
    if (!linux) { console.log('    (skipped: linux only)'); return; }
    // `sleep 0.05 &` becomes a zombie child of `exec sleep 30`, which never reaps it.
    const p = spawn('bash', ['-c', 'sleep 0.05 & echo $!; exec sleep 30'], { stdio: ['ignore', 'pipe', 'ignore'] });
    extra.push(p);
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    await waitFor(() => /^\d+\s*$/m.test(out), 5_000, 'zombie pid');
    const zpid = Number(out.trim());
    await waitFor(() => rl.processState(zpid) === 'Z', 5_000, 'zombie state');
    assert.equal(rl.pidAlive(zpid), false);
    const root = mkRoot(base, 'zombie');
    fs.writeFileSync(lockFile(root), lockFor(zpid));
    const a = rl.acquireRootLock(root, 'loop', { refreshMs: 0 });
    assert.ok(a.ok, 'zombie holder taken over');
    a.release();
    p.kill('SIGKILL');
  });

  await ok('6: a SIGKILLed harness\'s stale socket + private fallback dir are removed on takeover', async () => {
    if (process.platform === 'win32') { console.log('    (skipped: win32)'); return; }
    const root = mkRoot(base, 'sockdir');
    const runtime = path.join(base, 'rt');
    fs.mkdirSync(runtime, { mode: 0o700 });
    const env = { XDG_RUNTIME_DIR: runtime };
    const [dir] = api.fallbackSocketDirs(root, env);
    fs.mkdirSync(dir, { mode: 0o700 });
    // a socket left behind by a SIGKILLed listener
    const sockPath = path.join(dir, 'harness.sock');
    const listener = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(sockPath)}, () => console.log('up'))`], { stdio: ['ignore', 'pipe', 'ignore'] });
    extra.push(listener);
    await new Promise((r) => listener.stdout.once('data', r));
    listener.kill('SIGKILL');
    await new Promise((r) => listener.once('exit', r));
    assert.ok(fs.lstatSync(sockPath).isSocket(), 'stale socket present');
    api.cleanupStaleSockets(root, env);
    assert.ok(!fs.existsSync(dir), 'fallback dir removed');
    // a dir holding anything but a socket is kept
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'x');
    api.cleanupStaleSockets(root, env);
    assert.ok(fs.existsSync(path.join(dir, 'keep.txt')), 'non-empty dir kept');
    fs.rmSync(dir, { recursive: true, force: true });
  });
} finally {
  for (const c of extra) { try { if (c.exitCode === null) { c.kill('SIGKILL'); } } catch { /* gone */ } }
  killChildren();
  fs.rmSync(base, { recursive: true, force: true });
}

console.log(`\nroot lock fail-open smoke: ${pass} checks passed`);
