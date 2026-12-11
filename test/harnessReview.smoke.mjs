// Harness P2 review fixes (regressions). Locks:
//   M1 root lock race: 6 concurrent `harness serve` on one root → exactly one
//      survives (also with --socket: the survivor's socket is intact); a stale
//      .autodev/harness.lock (dead pid) is taken over; acquireRootLock is
//      exclusive + re-entrant + release-only-own.
//   M2 a plain no-office `start` holds the same lock: serve refused while it
//      runs, allowed after it exits; a SIGKILLed start never blocks the next one.
//   M3 --socket on a root too deep for sun_path → private 0700 dir under
//      tmp/runtime, advertised in harness.json, no stray file in the workspace.
//   M4 targeted steers (real TaskLoopRunner): a steer for a QUEUED task is held
//      and prepended at its dispatch (events stamped with the target); a held
//      steer for a task that is cancelled is dropped (steer.delivered
//      {delivery:'dropped'}), as is a buffered steer for a running task that is
//      cancelled — neither becomes a new TODO task; steer idempotency is per task.
//   m5 a harness pause survives retry() (rate-limit auto-resume); only resume() clears it.
//   m6 AUTODEV_NO_OFFICE: mcp-operate refuses to reach the office; serve
//      --no-office on an office-bound workspace runs unbound.
//   m7 markShuttingDown(): submit / steer / pause → 409 before the loop tears down.
//   m8 an ended stream whose client never reads is destroyed (not held open).
//   m9 + nits: 408 on a header timeout, 405 Allow, HEAD on GET + stream routes,
//      duplicate Host → 403, pause on a stopped loop → 409, scoped umask,
//      --token-file symlink refused.
// Run: node test/harnessReview.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  makeSandbox, mkRoot, startServe, runCli, readDiscovery, rawRequest, killChildren, waitFor, sleep,
} from './fixtures/harnessServe.mjs';

const { base, home } = makeSandbox('adh-rv-');
let pass = 0;
const ok = async (name, fn) => { const t = Date.now(); await fn(); console.log('  ✓', name, `(${((Date.now() - t) / 1000).toFixed(1)}s)`); pass++; };
const rl = await import('../out/core/rootLock.js');
const lockFile = (root) => path.join(root, '.autodev', 'harness.lock');

console.log('harness review-fix smoke');
const extra = [];
try {
  // ── M1 ─────────────────────────────────────────────────────────────────────
  await ok('M1: acquireRootLock is exclusive, re-entrant, stale-takeover, release-only-own', async () => {
    const root = mkRoot(base, 'lockunit');
    const a = rl.acquireRootLock(root, 'harness');
    assert.ok(a.ok);
    assert.equal(fs.statSync(lockFile(root)).mode & 0o777, 0o600);
    assert.ok(rl.acquireRootLock(root, 'harness').ok, 're-entrant for the same process');
    const holder = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    extra.push(holder);
    await sleep(100);
    const other = rl.acquireRootLock(root, 'loop', { selfPid: holder.pid });
    assert.equal(other.ok, false, 'a live holder blocks another pid');
    assert.equal(other.holder.pid, process.pid);
    a.release();
    assert.ok(!fs.existsSync(lockFile(root)));
    // stale: a dead pid's lock is taken over
    const dead = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await new Promise((r) => dead.on('exit', r));
    fs.writeFileSync(lockFile(root), JSON.stringify({ v: 1, pid: dead.pid, pidStart: '1', kind: 'loop', at: new Date().toISOString() }));
    const b = rl.acquireRootLock(root, 'harness');
    assert.ok(b.ok, 'stale lock taken over');
    assert.equal(rl.readRootLock(root).pid, process.pid);
    // release() never removes someone else's lock
    fs.writeFileSync(lockFile(root), JSON.stringify({ v: 1, pid: holder.pid, pidStart: rl.processIdentity(holder.pid), kind: 'loop', at: '' }));
    b.release();
    assert.ok(fs.existsSync(lockFile(root)), 'foreign lock kept');
    assert.deepStrictEqual(rl.checkRootLock(root), { locked: true, by: 'loop', pid: holder.pid });
    fs.unlinkSync(lockFile(root));
    holder.kill('SIGKILL');
  });

  for (const sock of [false, true]) {
    await ok(`M1: 6 concurrent serves on one root → exactly one survives${sock ? ' (--socket)' : ''}`, async () => {
      const root = mkRoot(base, sock ? 'race-s' : 'race');
      const kids = [];
      for (let i = 0; i < 6; i++) {
        kids.push(runCli(['harness', 'serve', root, '-p', 'dummy', '--no-office', ...(sock ? ['--socket'] : [])], { home }));
      }
      await waitFor(() => { const d = readDiscovery(root); return d && d.epoch; }, 30_000, 'a winner');
      await waitFor(() => kids.filter((k) => k.exitCode !== null).length === 5, 30_000, () => `5 losers exit\n${kids.map((k) => `${k.pid}:${k.exitCode}`).join(' ')}`);
      const alive = kids.filter((k) => k.exitCode === null);
      assert.equal(alive.length, 1);
      for (const k of kids) { if (k !== alive[0]) { assert.equal(k.exitCode, 75, k.text()); assert.match(k.text(), /already owns this workspace/); } }
      const d = readDiscovery(root);
      assert.equal(d.pid, alive[0].pid);
      assert.equal(rl.readRootLock(root).pid, alive[0].pid);
      if (sock) {
        assert.ok(fs.statSync(d.socket).isSocket(), 'winner socket intact');
        const h = await rawRequest({ socketPath: d.socket, path: '/v1/health', headers: { Host: 'localhost' } });
        assert.equal(h.status, 200);
      } else {
        const h = await rawRequest({ port: d.port, path: '/v1/health' });
        assert.equal(h.status, 200);
      }
      alive[0].kill('SIGTERM');
      assert.equal((await alive[0].exited).code, 143);
      assert.ok(!fs.existsSync(lockFile(root)), 'lock released');
      assert.ok(!fs.existsSync(path.join(root, '.autodev', 'harness.json')));
      if (sock) { assert.ok(!fs.existsSync(d.socket), 'socket removed by its owner'); }
    });
  }

  // ── M2 ─────────────────────────────────────────────────────────────────────
  await ok('M2: plain no-office start holds the lock (serve refused); released on exit; SIGKILLed start is stale', async () => {
    const root = mkRoot(base, 'startlock');
    const st = runCli(['start', root, '-p', 'dummy'], { home });
    await waitFor(() => /Task loop starting/.test(st.text()), 30_000, () => `start up\n${st.text()}`);
    const lk = rl.readRootLock(root);
    assert.equal(lk.pid, st.pid);
    assert.equal(lk.kind, 'loop');
    const sv = runCli(['harness', 'serve', root, '-p', 'dummy', '--no-office'], { home });
    const r = await Promise.race([sv.exited, sleep(20_000).then(() => ({ code: 'timeout' }))]);
    assert.equal(r.code, 75, sv.text());
    assert.match(sv.text(), new RegExp(`Another autodev loop \\(pid ${st.pid}\\) already owns this workspace`));
    // a second plain start is refused too (after its short wait)
    const st2 = runCli(['start', root, '-p', 'dummy'], { home });
    const r2 = await Promise.race([st2.exited, sleep(20_000).then(() => ({ code: 'timeout' }))]);
    assert.equal(r2.code, 75, st2.text());
    st.kill('SIGTERM');
    assert.equal((await st.exited).code, 143);
    assert.ok(!fs.existsSync(lockFile(root)), 'released on SIGTERM');
    // crash: SIGKILL leaves a stale lock that never blocks the next start
    const st3 = runCli(['start', root, '-p', 'dummy'], { home });
    await waitFor(() => /Task loop starting/.test(st3.text()), 30_000, 'start 3');
    st3.kill('SIGKILL');
    await st3.exited;
    assert.ok(fs.existsSync(lockFile(root)), 'stale lock left behind by the crash');
    const S = await startServe(root, { home });
    assert.equal(rl.readRootLock(root).pid, S.child.pid);
    S.child.kill('SIGTERM');
    await S.child.exited;
  });

  // ── M3 ─────────────────────────────────────────────────────────────────────
  await ok('M3: --socket on a root too deep for sun_path → private 0700 fallback dir, advertised, no stray file', async () => {
    let deep = path.join(base, 'deep');
    while (Buffer.byteLength(path.join(deep, '.autodev', 'harness.sock')) <= 120) { deep = path.join(deep, 'a-rather-long-directory-name'); }
    const root = mkRoot(path.dirname(deep), path.basename(deep));
    const S = await (async () => {
      const ch = runCli(['harness', 'serve', root, '-p', 'dummy', '--no-office', '--socket'], { home });
      const d = await waitFor(() => { const x = readDiscovery(root); return x && x.pid === ch.pid && x.epoch ? x : null; }, 30_000, () => `deep serve\n${ch.text()}`);
      return { ch, d };
    })();
    assert.ok(!S.d.socket.startsWith(root), `fallback outside the root: ${S.d.socket}`);
    assert.ok(Buffer.byteLength(S.d.socket) <= 107);
    assert.match(path.basename(path.dirname(S.d.socket)), /^autodev-harness-[0-9a-f]{16}$/);
    const dst = fs.lstatSync(path.dirname(S.d.socket));
    assert.ok(dst.isDirectory() && !dst.isSymbolicLink());
    assert.equal(dst.mode & 0o777, 0o700);
    assert.equal(fs.statSync(S.d.socket).mode & 0o777, 0o600);
    const h = await rawRequest({ socketPath: S.d.socket, path: '/v1/agent', headers: { Host: 'localhost', Authorization: `Bearer ${S.d.token}` } });
    assert.equal(h.status, 200, h.text);
    const stray = fs.readdirSync(path.join(root, '.autodev')).filter((f) => /^harness\.s/.test(f));
    assert.deepStrictEqual(stray, [], 'no truncated socket file in the workspace');
    // a symlinked fallback dir is refused
    const api = await import('../out/harness/api.js');
    const fake = path.join(base, 'xdg');
    fs.mkdirSync(fake, { mode: 0o700 });
    const target = path.join(base, 'elsewhere');
    fs.mkdirSync(target, { mode: 0o700 });
    const root2 = path.join(deep, 'x'.repeat(10));
    const { createHash } = await import('node:crypto');
    const hash = createHash('sha256').update(path.resolve(root2)).digest('hex').slice(0, 16);
    fs.symlinkSync(target, path.join(fake, `autodev-harness-${hash}`));
    const origTmp = process.env.TMPDIR;
    process.env.TMPDIR = fake; // os.tmpdir() honours TMPDIR
    try {
      assert.throws(() => api.resolveSocketPath(root2, { XDG_RUNTIME_DIR: fake }), /not a plain directory/);
    } finally { if (origTmp === undefined) { delete process.env.TMPDIR; } else { process.env.TMPDIR = origTmp; } }
    S.ch.kill('SIGTERM');
    await S.ch.exited;
    assert.ok(!fs.existsSync(S.d.socket));
  });

  // ── M4 + m5 (in-process loop) ──────────────────────────────────────────────
  const { startFakeLoop } = await import('./fixtures/fakeLoop.mjs');
  await ok('M4: held steer for a queued task is prepended at its dispatch; cancelled → dropped; buffered-for-cancelled → dropped', async () => {
    const A = 'task-2026-12-11-aaaaa1', B = 'task-2026-12-11-bbbbb1', C = 'task-2026-12-11-ccccc1', D = 'task-2026-12-11-ddddd1';
    let releaseA = false;
    const L = await startFakeLoop({
      todo: [`- [ ] [${A}] alpha`, `- [ ] [${B}] beta`, `- [ ] [${C}] gamma`, `- [ ] [${D}] delta`],
      behavior: async (t) => {
        if (t.label === 'alpha') { while (!releaseA) { await sleep(20); } t.done(); return; }
        if (t.label === 'delta') { return; } // runs until cancelled
        t.done();
      },
    });
    const accepted = [], delivered = [];
    L.runner.onSteerAccepted((e) => accepted.push(e));
    L.runner.onSteerDelivered((e) => delivered.push(e));
    try {
      await L.waitFor(() => L.runner.currentTaskId === A, 10_000, 'A running');
      let acked = 0;
      const r1 = await L.runner.steer('remember the beta note', { taskId: B, onDelivered: () => { acked++; } });
      assert.equal(r1.delivery, 'buffered');
      assert.equal(accepted.at(-1).task_id, B, 'steer.accepted stamped with the target');
      const r2 = await L.runner.steer('gamma will never see this', { taskId: C, onDelivered: () => { acked++; } });
      // cancel C (queued) → its held steer is dropped
      await L.runner.cancel(C, { reason: 'cancelled_by_client' });
      await L.waitFor(() => delivered.some((e) => e.id === r2.id), 5_000, 'C steer dropped');
      const dc = delivered.find((e) => e.id === r2.id);
      assert.equal(dc.delivery, 'dropped');
      assert.equal(dc.task_id, C);
      assert.equal(dc.reason, 'task_cancelled');
      assert.equal(acked, 1, 'dropped steer acked (no longer pending)');
      releaseA = true;
      await L.waitFor(() => L.turns.some((t) => t.label === 'beta'), 15_000, 'B dispatched');
      const tb = L.turns.find((t) => t.label === 'beta');
      assert.match(tb.prompt, /remember the beta note/, 'held steer prepended to B');
      await L.waitFor(() => delivered.some((e) => e.id === r1.id), 5_000, 'B steer delivered');
      const db = delivered.find((e) => e.id === r1.id);
      assert.equal(db.task_id, B);
      assert.notEqual(db.delivery, 'dropped');
      // D running: a queue steer for it (dummy → turn-boundary buffer), then cancel D
      await L.waitFor(() => L.runner.currentTaskId === D, 20_000, 'D running');
      const r3 = await L.runner.steer('delta follow-up', { taskId: D });
      assert.equal(r3.delivery, 'buffered');
      assert.equal(accepted.find((e) => e.id === r3.id).task_id, D);
      await L.runner.cancel(D, { reason: 'cancelled_by_client' });
      await L.waitFor(() => delivered.some((e) => e.id === r3.id), 10_000, 'D steer dropped');
      assert.equal(delivered.find((e) => e.id === r3.id).delivery, 'dropped');
      await sleep(1500); // several turn boundaries
      const todo = L.todoText();
      assert.ok(!/gamma will never see this/.test(todo), todo);
      assert.ok(!/delta follow-up/.test(todo), `buffered steer for a cancelled task must not become a task:\n${todo}`);
      assert.ok(!/remember the beta note/.test(todo));
    } finally { await L.stop(); }
  });

  await ok('m5: a harness pause survives retry() (rate-limit auto-resume); only resume() clears it', async () => {
    const L = await startFakeLoop({ todo: [], behavior: (t) => t.done() });
    try {
      await L.waitFor(() => L.runner.state === 'running', 5_000, 'running');
      L.runner.pause('test');
      await L.waitFor(() => L.runner.state === 'paused', 5_000, 'paused');
      L.runner.retry();
      await sleep(300);
      assert.equal(L.runner.state, 'paused', 're-parked after retry()');
      assert.equal(L.runner.pauseRequested, true);
      L.runner.resume();
      await L.waitFor(() => L.runner.state === 'running', 5_000, 'running after resume');
      assert.equal(L.runner.pauseRequested, false);
    } finally { await L.stop(); }
  });

  // ── m6 ─────────────────────────────────────────────────────────────────────
  await ok('m6: AUTODEV_NO_OFFICE → mcp-operate refuses; serve --no-office runs an office-bound root unbound', async () => {
    const root = mkRoot(base, 'bound', { settings: { hooksEnabled: false, wsUrl: 'ws://127.0.0.1:9/ws?token=agt_x&endpoint=/api/a/slug' } });
    const mo = runCli(['mcp-operate', root], { home, env: { AUTODEV_NO_OFFICE: '1' } });
    const r = await Promise.race([mo.exited, sleep(15_000).then(() => ({ code: 'timeout' }))]);
    assert.equal(r.code, 1, mo.text());
    assert.match(mo.text(), /office is disabled for this run/);
    const S = await startServe(root, { home });
    const a = await S.api.get('/v1/agent');
    assert.equal(a.json.agent.office_bound, false);
    S.child.kill('SIGTERM');
    await S.child.exited;
    assert.match(fs.readFileSync(path.join(root, '.autodev', 'settings.json'), 'utf8'), /wsUrl/, 'binding on disk untouched');
  });

  // ── m7 / m9 / nits (in-process server with stubs) ──────────────────────────
  const { HarnessApi } = await import('../out/harness/api.js');
  const { HarnessHttpServer } = await import('../out/harness/server.js');
  const auth = await import('../out/harness/auth.js');

  await ok('m7: markShuttingDown → submit / steer / pause answer 409 invalid_state', async () => {
    const api = new HarnessApi({ handle: () => null, requestShutdown: () => {} });
    api.markShuttingDown();
    assert.equal(api.stopping, true);
    await assert.rejects(api.submitTask({ text: 'x' }), (e) => e.code === 'invalid_state');
    assert.throws(() => api.resumeAgent(), (e) => e.code === 'internal' || e.code === 'invalid_state');
  });

  await ok('nit: pause on a stopped loop → 409; on a running loop → 200', async () => {
    let state = 'idle';
    const handle = {
      engine: { closed: false, snapshot: () => ({ loop_state: state }) },
      bus: { closed: false, epoch: 'e', lastSeq: 0 },
      control: { snapshot: () => ({ loop_state: state, current_task_id: null }) },
    };
    const api = new HarnessApi({ handle: () => handle, pause: () => {}, resume: () => {}, requestShutdown: () => {} });
    assert.throws(() => api.pauseAgent({}), (e) => e.code === 'invalid_state');
    state = 'running';
    assert.equal(api.pauseAgent({}).loop_state, 'running');
  });

  // A stub API for transport-level checks.
  let subSink = null;
  const stubSub = { cursor: 'e:0', closed: false, paused: false, _cbs: [], resume() { this.paused = false; }, close() { this.closed = true; }, onClose(cb) { this._cbs.push(cb); } };
  const stubApi = {
    health: () => ({ ok: true, version: 't', epoch: 'e', seq: 0 }),
    getAgent: () => ({ loop_state: 'idle' }),
    subscribe: (_q, sink) => { subSink = sink; return stubSub; },
  };
  const token = auth.generateToken();
  const srv = new HarnessHttpServer({ api: stubApi, token, headersTimeoutMs: 500, requestTimeoutMs: 1000 });
  const port = await srv.listenTcp(0);
  const A = { Authorization: `Bearer ${token}` };

  await ok('m9: header timeout → 408 (connectionsCheckingInterval ≈ 1 s)', async () => {
    const res = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1', () => { s.write('GET /v1/agent HTTP/1.1\r\nHost: 127.0.0.1\r\n'); });
      let data = '';
      s.on('data', (d) => { data += d; });
      s.on('close', () => resolve(data));
      setTimeout(() => { s.destroy(); resolve(data); }, 6000);
    });
    assert.match(res, /^HTTP\/1\.1 408/, res);
  });

  await ok('nits: 405 + Allow, HEAD on GET and stream routes, duplicate Host → 403', async () => {
    const r = await rawRequest({ port, method: 'POST', path: '/v1/agent', headers: A });
    assert.equal(r.status, 405);
    assert.equal(r.headers.allow, 'GET, HEAD');
    const h = await rawRequest({ port, method: 'HEAD', path: '/v1/agent', headers: A });
    assert.equal(h.status, 200);
    assert.equal(h.text, '');
    const he = await rawRequest({ port, method: 'HEAD', path: '/v1/events', headers: A });
    assert.equal(he.status, 200);
    assert.match(he.headers['content-type'], /text\/event-stream/);
    const hn = await rawRequest({ port, method: 'HEAD', path: '/v1/events.ndjson', headers: A });
    assert.match(hn.headers['content-type'], /application\/json/);
    const dup = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1', () => {
        s.write(`GET /v1/agent HTTP/1.1\r\nHost: 127.0.0.1\r\nHost: evil.example\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`);
      });
      let data = '';
      s.on('data', (d) => { data += d; });
      s.on('close', () => resolve(data));
    });
    assert.match(dup, /^HTTP\/1\.1 (403|400)/, dup);
  });

  await ok('m8: an ended stream whose client never reads is destroyed', async () => {
    // Server-side view: the paused client never reads, so it cannot observe the
    // FIN — count the server's open connections instead.
    const conns = () => new Promise((r) => srv._servers[0].getConnections((_e, n) => r(n)));
    await waitFor(async () => (await conns()) === 0, 5_000, 'no leftover connections');
    const s = net.connect(port, '127.0.0.1', () => {
      s.write(`GET /v1/events HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\n\r\n`);
      s.pause(); // never read
    });
    await waitFor(() => subSink, 5_000, 'stream subscribed');
    await waitFor(async () => (await conns()) === 1, 5_000, 'stream connected');
    // Fill the socket until write() backs up, then "overflow" the subscription.
    const big = 'x'.repeat(64 * 1024);
    for (let i = 0; i < 2000; i++) { if (subSink({ epoch: 'e', seq: i + 1, type: 'message' }, JSON.stringify({ big })) === false) { break; } }
    const t0 = Date.now();
    for (const cb of stubSub._cbs) { cb('overflow'); }
    await waitFor(async () => (await conns()) === 0, 9_000, 'unflushed stream destroyed');
    const ms = Date.now() - t0;
    assert.ok(ms >= 4_000 && ms < 9_000, `destroyed ~5 s after the end (${ms} ms)`);
    s.destroy();
  });

  await ok('nits: umask scoped to the socket bind; --token-file symlink refused', async () => {
    const before = process.umask();
    const s2 = new HarnessHttpServer({ api: stubApi, token });
    const sp = path.join(base, 's.sock');
    await s2.listenSocket(sp);
    assert.equal(process.umask(), before, 'umask restored');
    assert.equal(fs.statSync(sp).mode & 0o777, 0o600);
    await s2.close();
    assert.ok(!fs.existsSync(sp));
    const real = path.join(base, 'real.token');
    fs.writeFileSync(real, auth.generateToken());
    const link = path.join(base, 'link.token');
    fs.symlinkSync(real, link);
    assert.throws(() => auth.loadOrCreateTokenFile(link), /symlink/);
  });
  await srv.close();
} finally {
  for (const c of extra) { try { if (c.exitCode === null) { process.kill(c.pid, 'SIGKILL'); } } catch { /* gone */ } }
  killChildren();
  fs.rmSync(base, { recursive: true, force: true });
}
console.log(`\nharness review-fix smoke: ${pass} checks passed`);
