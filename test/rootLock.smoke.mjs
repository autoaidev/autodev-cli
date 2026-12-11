// Offline smoke — core/rootLock: one loop per workspace root without an office (G13).
//
// Locks:
//   1. processIdentity: linux returns /proc/<pid>/stat starttime (stable, differs per
//      process); dead pid → null.
//   2. writeHarnessDiscovery: atomic (no leftover tmp files, overwrite replaces) and 0600.
//   3. checkRootLock: no files → unlocked; harness.json naming a live process that holds
//      the root lock → locked (harness.json alone is a leftover)
//      (by:'harness'); dead pid → unlocked; mismatched identity (recycled pid) →
//      unlocked; own pid → unlocked; fresh ws-presence.lock of a live foreign pid →
//      locked (by:'ws-presence'); stale ws-presence ts → unlocked.
//   4. removeHarnessDiscovery only removes a file that names us.
//   5. Registry (~/.autodev/harness/registry.json under an isolated HOME): 0600,
//      one entry per root, dead pids pruned on read and write, capped.
// Run: node test/rootLock.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-rootlock-')));
const HOME = path.join(TMP, 'home');
fs.mkdirSync(HOME, { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const rl = await import('../out/core/rootLock.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const mode = (f) => fs.statSync(f).mode & 0o777;
const posix = process.platform !== 'win32';

// A live child we own (killed at the end by its PID) and a dead pid.
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
const dead = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
await new Promise((r) => dead.on('exit', r));
const DEAD_PID = dead.pid;
await new Promise((r) => setTimeout(r, 100));

const disc = (pid, pidStart) => ({
  v: 1, pid, pidStart, port: 4100, socket: null, token: 'test-token-not-a-secret',
  epoch: 'e1', startedAt: new Date().toISOString(), provider: 'dummy', root: '/x',
});
const mkRoot = (name) => { const r = path.join(TMP, name); fs.mkdirSync(path.join(r, '.autodev'), { recursive: true }); return r; };

console.log('rootLock smoke');

try {
  await ok('processIdentity: numeric + stable for a live process, null when dead', async () => {
    const a = rl.processIdentity(child.pid);
    if (process.platform === 'linux') {
      assert.match(a, /^\d+$/);
      assert.equal(rl.processIdentity(child.pid), a, 'stable');
      assert.match(rl.processIdentity(process.pid), /^\d+$/);
      assert.equal(rl.processIdentity(DEAD_PID), null);
    } else {
      assert.equal(a, null);
    }
    assert.equal(rl.processIdentity(-1), null);
  });

  await ok('writeHarnessDiscovery: 0600, atomic (no tmp leftovers), overwrite replaces', async () => {
    const root = mkRoot('w');
    rl.writeHarnessDiscovery(root, disc(111, 'a'));
    rl.writeHarnessDiscovery(root, disc(222, 'b'));
    const f = rl.harnessDiscoveryPath(root);
    if (posix) { assert.equal(mode(f), 0o600); }
    assert.equal(rl.readHarnessDiscovery(root).pid, 222);
    const left = fs.readdirSync(path.dirname(f)).filter((n) => n.endsWith('.tmp'));
    assert.deepEqual(left, []);
    // a pre-existing looser file is tightened
    if (posix) { fs.chmodSync(f, 0o644); rl.writeHarnessDiscovery(root, disc(333, 'c')); assert.equal(mode(f), 0o600); }
  });

  await ok('readHarnessDiscovery: absent / bad JSON / wrong shape → null', async () => {
    const root = mkRoot('r');
    assert.equal(rl.readHarnessDiscovery(root), null);
    fs.writeFileSync(rl.harnessDiscoveryPath(root), '{nope');
    assert.equal(rl.readHarnessDiscovery(root), null);
    fs.writeFileSync(rl.harnessDiscoveryPath(root), JSON.stringify({ v: 2, pid: 5 }));
    assert.equal(rl.readHarnessDiscovery(root), null);
  });

  await ok('checkRootLock: no files → unlocked', async () => {
    assert.deepEqual(rl.checkRootLock(mkRoot('empty')), { locked: false });
  });

  await ok('checkRootLock: live harness (pid + identity, holding the root lock) → locked by harness', async () => {
    const root = mkRoot('live');
    rl.writeHarnessDiscovery(root, disc(child.pid, rl.processIdentity(child.pid)));
    // harness.json alone is a leftover (a live harness always holds the lock)
    assert.deepEqual(rl.checkRootLock(root), { locked: false });
    fs.writeFileSync(rl.rootLockPath(root), JSON.stringify({ v: 1, pid: child.pid, pidStart: rl.processIdentity(child.pid), kind: 'harness', at: '' }));
    assert.deepEqual(rl.checkRootLock(root), { locked: true, by: 'harness', pid: child.pid });
    assert.equal(rl.isLiveHarness(rl.readHarnessDiscovery(root)), true);
  });

  await ok('checkRootLock: stale harness.json with a dead pid → unlocked', async () => {
    const root = mkRoot('deadpid');
    rl.writeHarnessDiscovery(root, disc(DEAD_PID, '12345'));
    assert.deepEqual(rl.checkRootLock(root), { locked: false });
  });

  await ok('checkRootLock: live pid but mismatched identity (recycled pid) → unlocked', async () => {
    if (process.platform !== 'linux') { console.log('    (skip: identity is linux-only)'); return; }
    const root = mkRoot('recycled');
    rl.writeHarnessDiscovery(root, disc(child.pid, '1'));
    assert.deepEqual(rl.checkRootLock(root), { locked: false });
    assert.equal(rl.isLiveHarness({ pid: child.pid, pidStart: '1' }), false);
    assert.equal(rl.isLiveHarness({ pid: child.pid, pidStart: null }), false, 'linux: no recorded identity → stale (B7)');
    assert.equal(rl.isLiveHarness({ pid: child.pid, pidStart: rl.processIdentity(child.pid) }), true, 'matching identity → live');
  });

  await ok('B7: pid ≤ 1 is never a live owner; identity-less harness.json does not lock a linux root', async () => {
    assert.equal(rl.isLiveHarness({ pid: 1, pidStart: null }), false, 'pid 1 (init, EPERM-alive) is not an owner');
    if (process.platform === 'linux' && rl.processIdentity(1)) {
      assert.equal(rl.isLiveHarness({ pid: 1, pidStart: rl.processIdentity(1) }), true, 'pid 1 WITH a matching identity is live (Docker PID-1 harness)');
      assert.equal(rl.isLiveHarness({ pid: 1, pidStart: '999999999999' }), false, 'pid 1 with another identity → not');
    }
    assert.equal(rl.isLiveHarness({ pid: 0 }), false);
    const root = mkRoot('pid1');
    fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
    fs.writeFileSync(rl.harnessDiscoveryPath(root), JSON.stringify({ v: 1, pid: 1 }));
    assert.deepEqual(rl.checkRootLock(root), { locked: false }, '{"v":1,"pid":1} does not lock the root');
    if (process.platform === 'linux') {
      const r2 = mkRoot('noident');
      fs.mkdirSync(path.join(r2, '.autodev'), { recursive: true });
      fs.writeFileSync(rl.harnessDiscoveryPath(r2), JSON.stringify({ v: 1, pid: child.pid }));
      assert.deepEqual(rl.checkRootLock(r2), { locked: false }, 'live pid without pidStart → stale on linux');
    }
  });

  await ok('B7: registerHarness fills a missing pidStart from the live process', async () => {
    rl.registerHarness({ root: path.join(TMP, 'autoident'), pid: process.pid, pidStart: null, port: 5, socket: null });
    const e = rl.listLiveHarnesses().find((x) => x.root === path.resolve(path.join(TMP, 'autoident')));
    assert.ok(e, 'entry kept (not pruned as identity-less)');
    if (process.platform === 'linux') { assert.equal(e.pidStart, rl.processIdentity(process.pid)); }
    rl.unregisterHarness(path.join(TMP, 'autoident'), process.pid);
  });

  await ok('checkRootLock: harness.json naming us → unlocked (we own it)', async () => {
    const root = mkRoot('self');
    rl.writeHarnessDiscovery(root, disc(process.pid, rl.processIdentity(process.pid)));
    fs.writeFileSync(rl.rootLockPath(root), JSON.stringify({ v: 1, pid: process.pid, pidStart: rl.processIdentity(process.pid), kind: 'harness', at: '' }));
    assert.deepEqual(rl.checkRootLock(root), { locked: false });
    assert.deepEqual(rl.checkRootLock(root, { selfPid: 1 }).locked, true);
  });

  await ok('checkRootLock: fresh ws-presence.lock of a live foreign pid → locked by ws-presence; stale → unlocked', async () => {
    const root = mkRoot('ws');
    const lockFile = path.join(root, '.autodev', 'ws-presence.lock');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: child.pid, slug: 's', ts: Date.now() }));
    assert.deepEqual(rl.checkRootLock(root), { locked: true, by: 'ws-presence', pid: child.pid });
    fs.writeFileSync(lockFile, JSON.stringify({ pid: child.pid, slug: 's', ts: Date.now() - 10 * 60_000 }));
    assert.deepEqual(rl.checkRootLock(root), { locked: false });
    fs.writeFileSync(lockFile, JSON.stringify({ pid: DEAD_PID, slug: 's', ts: Date.now() }));
    assert.deepEqual(rl.checkRootLock(root), { locked: false });
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, slug: 's', ts: Date.now() }));
    assert.deepEqual(rl.checkRootLock(root), { locked: false }, 'own presence lock never locks us out');
  });

  await ok('removeHarnessDiscovery: only removes a file naming ownPid', async () => {
    const root = mkRoot('rm');
    rl.writeHarnessDiscovery(root, disc(child.pid, null));
    assert.equal(rl.removeHarnessDiscovery(root, process.pid), false);
    assert.ok(fs.existsSync(rl.harnessDiscoveryPath(root)));
    assert.equal(rl.removeHarnessDiscovery(root, child.pid), true);
    assert.ok(!fs.existsSync(rl.harnessDiscoveryPath(root)));
    assert.equal(rl.removeHarnessDiscovery(root, child.pid), false, 'absent → false');
  });

  await ok('registry: 0600 under ~/.autodev/harness, one entry per root, unregister', async () => {
    const reg = rl.harnessRegistryPath();
    assert.ok(reg.startsWith(HOME), 'honours HOME override');
    const me = { pid: process.pid, pidStart: rl.processIdentity(process.pid), port: 4101, socket: null };
    rl.registerHarness({ root: path.join(TMP, 'A'), ...me });
    rl.registerHarness({ root: path.join(TMP, 'A'), ...me, port: 4102 });
    if (posix) { assert.equal(mode(reg), 0o600); }
    const live = rl.listLiveHarnesses();
    assert.equal(live.length, 1);
    assert.equal(live[0].port, 4102);
    rl.unregisterHarness(path.join(TMP, 'A'), process.pid);
    assert.equal(rl.listLiveHarnesses().length, 0);
  });

  await ok('registry: dead pids and mismatched identities pruned on read and on write', async () => {
    const reg = rl.harnessRegistryPath();
    fs.writeFileSync(reg, JSON.stringify({ v: 1, entries: [
      { root: '/dead', pid: DEAD_PID, pidStart: null, port: 1, socket: null },
      ...(process.platform === 'linux' ? [{ root: '/recycled', pid: child.pid, pidStart: '1', port: 2, socket: null }] : []),
      { root: '/live', pid: child.pid, pidStart: rl.processIdentity(child.pid), port: 3, socket: null },
    ] }));
    const live = rl.listLiveHarnesses();
    assert.deepEqual(live.map((e) => e.root), ['/live']);
    const onDisk = JSON.parse(fs.readFileSync(reg, 'utf8')).entries;
    assert.deepEqual(onDisk.map((e) => e.root), ['/live'], 'pruned list written back');
    // a write also prunes
    fs.writeFileSync(reg, JSON.stringify({ v: 1, entries: [{ root: '/dead', pid: DEAD_PID, pidStart: null, port: 1, socket: null }] }));
    rl.registerHarness({ root: path.join(TMP, 'B'), pid: process.pid, pidStart: rl.processIdentity(process.pid), port: 9, socket: null });
    assert.deepEqual(JSON.parse(fs.readFileSync(reg, 'utf8')).entries.map((e) => e.pid), [process.pid]);
    rl.unregisterHarness(path.join(TMP, 'B'), process.pid);
  });

  await ok(`registry: capped at ${rl.HARNESS_REGISTRY_CAP} (oldest dropped)`, async () => {
    const reg = rl.harnessRegistryPath();
    const id = rl.processIdentity(child.pid);
    const many = Array.from({ length: rl.HARNESS_REGISTRY_CAP + 50 }, (_, i) => ({ root: `/r${i}`, pid: child.pid, pidStart: id, port: i, socket: null }));
    fs.writeFileSync(reg, JSON.stringify({ v: 1, entries: many }));
    const live = rl.listLiveHarnesses();
    assert.equal(live.length, rl.HARNESS_REGISTRY_CAP);
    assert.equal(live[0].root, '/r50', 'oldest dropped first');
    assert.equal(JSON.parse(fs.readFileSync(reg, 'utf8')).entries.length, rl.HARNESS_REGISTRY_CAP);
    // registering on a full list keeps it bounded and includes the new entry
    rl.registerHarness({ root: path.join(TMP, 'C'), pid: process.pid, pidStart: rl.processIdentity(process.pid), port: 7, socket: null });
    const after = rl.listLiveHarnesses();
    assert.equal(after.length, rl.HARNESS_REGISTRY_CAP);
    assert.equal(after[after.length - 1].root, path.join(TMP, 'C'));
  });

  await ok('registry: unreadable/corrupt file → empty list, never throws', async () => {
    fs.writeFileSync(rl.harnessRegistryPath(), 'garbage');
    assert.deepEqual(rl.listLiveHarnesses(), []);
  });
} finally {
  try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ }
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\nrootLock smoke: ${pass} checks passed`);
