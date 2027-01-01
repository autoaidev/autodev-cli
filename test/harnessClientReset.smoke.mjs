// Harness client review fixes (findings 11, 12, 13) against a real
// `harness serve -p dummy --no-office`.
// Locks:
//   11 watch(): on stream.reset{epoch_changed} (the harness restarted) the SDK
//      reconnects from the new epoch's oldest retained event instead of the
//      head, so a task that finished early in the new epoch is still seen;
//      de-dupe is per epoch+seq (no duplicates, seq strictly increasing).
//   12 `autodev harness watch --task <id>` exits at once on an already-terminal
//      task and still prints that task's terminal task.state (a late connect
//      must not be silent). It also exits after a reset that hid the transition.
//   13 health(): non-JSON → unavailable; HTTP error → typed; timeout →
//      unavailable. discoveryAlive: pid 1 needs a matching pidStart; linux
//      without pidStart → stale (same rule as rootLock).
// Run: node test/harnessClientReset.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { makeSandbox, mkRoot, startServe, runCli, killChildren, waitFor, sleep } from './fixtures/harnessServe.mjs';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const { HarnessClient, HarnessClientError, discoveryAlive } = require(path.join(HERE, '..', 'out', 'harness', 'client.js'));
const rl = await import('../out/core/rootLock.js');

const { base, home } = makeSandbox('adh-crs-');
let pass = 0;
const ok = async (name, fn) => { const t = Date.now(); await fn(); console.log('  ✓', name, `(${((Date.now() - t) / 1000).toFixed(1)}s)`); pass++; };
const rejectsCode = async (p, code) => {
  try { await p; } catch (e) { assert.ok(e instanceof HarnessClientError, String(e)); assert.equal(e.code, code, e.message); return e; }
  assert.fail(`expected ${code}`);
};

console.log('harness client reset/watch/health smoke');
const servers = [];
const aborts = [];
try {
  // ── 13 ─────────────────────────────────────────────────────────────────────
  await ok('13: discoveryAlive follows the rootLock pid rule', async () => {
    assert.equal(discoveryAlive({ pid: 1, pidStart: null }), false, 'pid 1 without identity');
    assert.equal(discoveryAlive({ pid: 0, pidStart: null }), false);
    const self = { pid: process.pid, pidStart: rl.processIdentity(process.pid) };
    assert.equal(discoveryAlive(self), true);
    assert.equal(discoveryAlive(self), rl.isLiveHarness(self));
    if (process.platform === 'linux') {
      assert.equal(discoveryAlive({ pid: process.pid, pidStart: null }), false, 'linux: no pidStart → stale');
      assert.equal(discoveryAlive({ pid: process.pid, pidStart: '1' }), false, 'mismatched identity');
      const one = rl.processIdentity(1);
      if (one) { assert.equal(discoveryAlive({ pid: 1, pidStart: one }), rl.isLiveHarness({ pid: 1, pidStart: one })); }
    }
  });

  await ok('13: health() → unavailable on non-JSON / timeout, typed error on HTTP error', async () => {
    const mk = (handler) => new Promise((r) => { const s = http.createServer(handler); servers.push(s); s.listen(0, '127.0.0.1', () => r(s.address().port)); });
    const html = await mk((_q, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>not a harness</html>'); });
    await rejectsCode(new HarnessClient({ baseUrl: `http://127.0.0.1:${html}`, token: 't' }).health(), 'unavailable');
    const err = await mk((_q, res) => { res.writeHead(503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code: 'internal', message: 'no engine' } })); });
    const e = await rejectsCode(new HarnessClient({ baseUrl: `http://127.0.0.1:${err}`, token: 't' }).health(), 'internal');
    assert.equal(e.status, 503);
    const hang = await mk(() => { /* never answers */ });
    await rejectsCode(new HarnessClient({ baseUrl: `http://127.0.0.1:${hang}`, token: 't', timeoutMs: 300 }).health(), 'unavailable');
    await rejectsCode(new HarnessClient({ baseUrl: 'http://127.0.0.1:1', token: 't', timeoutMs: 2000 }).health(), 'unavailable');
  });

  // ── 11 + 12 ────────────────────────────────────────────────────────────────
  const root = mkRoot(base, 'ws');
  let S = await startServe(root, { home });
  let c = await HarnessClient.fromWorkspace(root);
  const t0 = await c.submit('first epoch task [dummy:sleep 100]');
  await waitFor(async () => (await c.get(t0.id)).state === 'succeeded', 30_000, 't0 succeeded');
  const h1 = await c.health();
  const oldCursor = `${h1.epoch}:${h1.seq}`;

  await ok('12: `harness watch --task` on an already-terminal task exits at once', async () => {
    for (const fmt of ['text', 'json']) {
      const w = runCli(['harness', 'watch', '--task', t0.id, '--root', root, '--format', fmt], { home });
      const r = await Promise.race([w.exited, sleep(15_000).then(() => ({ code: 'timeout' }))]);
      assert.equal(r.code, 0, w.text());
      if (fmt === 'text') { assert.match(w.text(), new RegExp(`task ${t0.id} is already succeeded`)); }
      if (fmt === 'json') {
        const lines = w.out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
        assert.equal(lines.at(-1).type, 'task.state', w.out);
        assert.equal(lines.at(-1).data.to, 'succeeded');
        assert.equal(lines.at(-1).task_id, t0.id);
      }
    }
  });

  // Restart the harness: a new epoch. A task finishes right away in it.
  S.child.kill('SIGTERM');
  await S.child.exited;
  S = await startServe(root, { home });
  c = await HarnessClient.fromWorkspace(root);
  const h2 = await c.health();
  assert.notEqual(h2.epoch, h1.epoch, 'new epoch');
  const t1 = await c.submit('second epoch task [dummy:sleep 100]');
  await waitFor(async () => (await c.get(t1.id)).state === 'succeeded', 30_000, 't1 succeeded');

  await ok('11: watch() after stream.reset{epoch_changed} replays the new epoch\'s retained events (no skip, no dupes)', async () => {
    const ac = new AbortController();
    aborts.push(ac);
    const got = [];
    const it = (async () => {
      for await (const e of c.watch({ since: oldCursor, signal: ac.signal })) { got.push(e); }
    })();
    await waitFor(() => got.some((e) => e.type === 'task.state' && e.task_id === t1.id && e.data.to === 'succeeded'), 15_000,
      () => `t1 succeeded replayed after the reset; got ${got.map((e) => `${e.type}:${e.seq}`).join(' ')}`);
    ac.abort();
    await it;
    assert.equal(got[0].type, 'stream.reset');
    assert.equal(got[0].data.reason, 'epoch_changed');
    const rest = got.slice(1).filter((e) => e.type !== 'stream.reset');
    assert.ok(rest.every((e) => e.epoch === h2.epoch), 'only the new epoch');
    for (let i = 1; i < rest.length; i++) { assert.ok(rest[i].seq > rest[i - 1].seq, `strictly increasing: ${rest[i - 1].seq} → ${rest[i].seq}`); }
    assert.ok(rest.some((e) => e.type === 'task.state' && e.task_id === t1.id && e.data.to === 'queued'), 'early events of the new epoch replayed');
  });

  await ok('12: `harness watch --task --since <old epoch>` exits once the reset reveals the task is terminal', async () => {
    // t1 is terminal already: the reset replays the new epoch's t1 events, then the watch ends
    const w = runCli(['harness', 'watch', '--task', t1.id, '--since', oldCursor, '--root', root, '--format', 'json'], { home });
    const r = await Promise.race([w.exited, sleep(15_000).then(() => ({ code: 'timeout' }))]);
    assert.equal(r.code, 0, w.text());
    const replayed = w.out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(replayed[0].type, 'stream.reset');
    assert.ok(replayed.some((e) => e.type === 'task.state' && e.task_id === t1.id && e.data.to === 'succeeded'), 'terminal transition replayed');
    // a running task that finishes while we watch → exits on its terminal task.state
    const t2 = await c.submit('third task [dummy:sleep 1500]');
    const w2 = runCli(['harness', 'watch', '--task', t2.id, '--root', root, '--format', 'json'], { home });
    const r2 = await Promise.race([w2.exited, sleep(30_000).then(() => ({ code: 'timeout' }))]);
    assert.equal(r2.code, 0, w2.text());
    const lines = w2.out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(lines.at(-1).type, 'task.state', w2.text());
    assert.equal(lines.at(-1).data.to, 'succeeded');
    // whether the watch attached before or after t2 finished: one terminal line, no repeats
    assert.equal(lines.filter((e) => e.type === 'task.state' && e.data.to === 'succeeded').length, 1, w2.out);
    for (let i = 1; i < lines.length; i++) { assert.ok(lines[i].seq > lines[i - 1].seq, w2.out); }
  });

  S.child.kill('SIGTERM');
  await S.child.exited;
} finally {
  for (const a of aborts) { a.abort(); }
  for (const s of servers) { s.closeAllConnections?.(); s.close(); }
  killChildren();
}

console.log(`\nharness client reset/watch/health smoke: ${pass} checks passed`);
