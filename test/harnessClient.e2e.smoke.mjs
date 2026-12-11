// Harness client SDK (out/harness/client.js) end to end against a real
// `node out/cli.js harness serve <tmp> -p dummy --no-office` (docs/HARNESS-API-PLAN.md §7.2, §9).
// Locks:
//   1. fromWorkspace: reads harness.json; no file / stale pid → HarnessClientError{not_running};
//      importing the module has no side effects (no handlers, exits on its own).
//   2. run(): submit + watch the task to its terminal state, then result(); events in seq order.
//   3. typed errors: get(unknown) → 404 task_not_found; result(running) → 409 invalid_state.
//   4. cancel(): a running task → cancelled (the loop keeps going).
//   5. watch(): the connection is killed mid-stream (TCP proxy drops every socket) → the
//      SDK reconnects with Last-Event-ID; the received seqs have no gaps and no duplicates.
//   6. unix socket (`serve --socket`, no port): fromWorkspace + agent() + watch() via node:http.
// Run: node test/harnessClient.e2e.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { makeSandbox, mkRoot, startServe, killChildren, waitFor, sleep, readDiscovery } from './fixtures/harnessServe.mjs';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT = path.join(HERE, '..', 'out', 'harness', 'client.js');
const { HarnessClient, HarnessClientError } = require(CLIENT);

const { base, home } = makeSandbox('adh-sdk-');
let pass = 0;
const ok = async (name, fn) => { const t = Date.now(); await fn(); console.log('  ✓', name, `(${((Date.now() - t) / 1000).toFixed(1)}s)`); pass++; };
const rejects = async (p, status, code) => {
  try { await p; } catch (e) {
    assert.ok(e instanceof HarnessClientError, `expected HarnessClientError, got ${e}`);
    assert.equal(e.code, code, e.message);
    assert.equal(e.status, status, e.message);
    return e;
  }
  assert.fail(`expected ${code}`);
};

console.log('harness client SDK e2e smoke');
const proxies = [];
const aborts = [];
try {
  await ok('import is side-effect free (no signal handlers, process exits on its own)', async () => {
    const r = spawnSync(process.execPath, ['-e', `const m = require(${JSON.stringify(CLIENT)});
      console.log(JSON.stringify({ c: typeof m.HarnessClient, e: typeof m.HarnessClientError, t: m.TERMINAL_STATES,
        s: process.listenerCount('SIGINT') + process.listenerCount('SIGTERM') }));`], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(r.status, 0, r.stderr);
    const o = JSON.parse(r.stdout);
    assert.deepStrictEqual([o.c, o.e, o.s], ['function', 'function', 0]);
    assert.deepStrictEqual(o.t, ['succeeded', 'failed', 'cancelled'], 'contract types re-exported');
  });

  await ok('fromWorkspace: no harness.json / stale pid → not_running', async () => {
    const empty = mkRoot(base, 'empty');
    await rejects(HarnessClient.fromWorkspace(empty), 0, 'not_running');
    const stale = mkRoot(base, 'stale');
    fs.writeFileSync(path.join(stale, '.autodev', 'harness.json'), JSON.stringify({
      v: 1, pid: 2 ** 22 + 12345, pidStart: '1', port: 1, socket: null, token: 'x'.repeat(43), epoch: 'e', startedAt: '', provider: 'dummy', root: stale,
    }), { mode: 0o600 });
    const e = await rejects(HarnessClient.fromWorkspace(stale), 0, 'not_running');
    assert.ok(!e.message.includes('x'.repeat(43)), 'token never in an error message');
  });

  const root = mkRoot(base, 'ws');
  const S = await startServe(root, { home });
  const c = await HarnessClient.fromWorkspace(root);

  await ok('fromWorkspace connects (TCP); agent() + health()', async () => {
    assert.equal(c.endpoint, `http://127.0.0.1:${S.disc.port}`);
    const a = await c.agent();
    assert.equal(a.root, root);
    assert.equal(a.provider, 'dummy');
    const h = await c.health();
    assert.equal(h.ok, true);
    assert.equal(h.epoch, S.disc.epoch);
  });

  await ok('run(): submit → follow → terminal → result()', async () => {
    const seen = [];
    const r = await c.run('write the summary [dummy:sleep 300]', { idempotencyKey: 'sdk-run-1', onEvent: (e) => seen.push(e) });
    assert.equal(r.task.state, 'succeeded');
    assert.ok('final_message' in r && 'usage' in r);
    const states = seen.filter((e) => e.type === 'task.state').map((e) => e.data.to);
    assert.deepStrictEqual(states.slice(0, 2), ['queued', 'running'], states.join(','));
    assert.equal(states.at(-1), 'succeeded');
    assert.ok(seen.every((e) => e.task_id === r.task.id), 'task-scoped stream');
    for (let i = 1; i < seen.length; i++) { assert.ok(seen[i].seq > seen[i - 1].seq, 'seq strictly increasing'); }
    // Idempotent repeat of a terminal task returns its result straight away.
    const again = await c.run('write the summary [dummy:sleep 300]', { idempotencyKey: 'sdk-run-1' });
    assert.equal(again.task.id, r.task.id);
  });

  let hang;
  await ok('typed errors: get(unknown) 404 task_not_found; result(running) 409 invalid_state', async () => {
    await rejects(c.get('task-does-not-exist'), 404, 'task_not_found');
    hang = await c.submit('long one [dummy:hang 60000]');
    assert.ok(['queued', 'running'].includes(hang.state), hang.state);
    await waitFor(async () => (await c.get(hang.id)).state === 'running', 30_000, 'hang running');
    await rejects(c.result(hang.id), 409, 'invalid_state');
    await rejects(c.steer(hang.id, 'x', { mode: 'sideways' }), 400, 'bad_request');
    const bad = new HarnessClient({ baseUrl: c.endpoint, token: 'wrong-token-wrong-token' });
    await rejects(bad.agent(), 401, 'unauthorized');
  });

  await ok('cancel(): running task → cancelled; result() then 200', async () => {
    const t = await c.cancel(hang.id, 'sdk test');
    assert.equal(t.id, hang.id);
    await waitFor(async () => (await c.get(hang.id)).state === 'cancelled', 30_000, 'cancelled');
    const r = await c.result(hang.id);
    assert.equal(r.task.state, 'cancelled');
    await rejects(c.cancel(hang.id), 409, 'invalid_state');
  });

  await ok('watch(): connection killed mid-stream → reconnect with Last-Event-ID, no gaps, no duplicates', async () => {
    // A TCP proxy in front of the server, so the test can cut live connections.
    const sockets = new Set();
    let connections = 0;
    const lastIds = []; // Last-Event-ID of every request through the proxy
    const proxy = net.createServer((client) => {
      connections++;
      client.on('data', (d) => { const m = /^last-event-id: *(\S+)/im.exec(d.toString('latin1')); if (m) { lastIds.push(m[1]); } });
      const up = net.connect(S.disc.port, '127.0.0.1');
      for (const s of [client, up]) { sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => {}); }
      client.pipe(up); up.pipe(client);
    });
    proxies.push(proxy);
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    const pc = new HarnessClient({ baseUrl: `http://127.0.0.1:${proxy.address().port}`, token: S.disc.token });
    const ac = new AbortController();
    aborts.push(ac);
    const got = [];
    // thinking + raw included so every seq of the epoch is delivered (contiguous).
    const it = (async () => {
      for await (const e of pc.watch({ since: `${S.disc.epoch}:0`, include: ['thinking', 'raw'], signal: ac.signal })) { got.push(e); }
    })();
    await waitFor(() => got.length >= 5, 10_000, 'replay started');
    const before = connections;
    for (const s of sockets) { s.destroy(); } // kill the connection mid-stream
    const t1 = await c.submit('during the cut [dummy:sleep 200]');
    await waitFor(() => connections > before, 15_000, 'reconnected');
    for (const s of sockets) { s.destroy(); } // and once more while the task runs
    await waitFor(() => got.some((e) => e.type === 'task.state' && e.task_id === t1.id && e.data.to === 'succeeded'), 40_000, 'task after the cuts');
    ac.abort();
    await it;
    const seqs = got.filter((e) => !e.type.startsWith('stream.')).map((e) => e.seq);
    assert.ok(!got.some((e) => e.type === 'stream.reset'), 'no reset (the ring still holds everything)');
    assert.equal(seqs[0], 1, 'replay from the start of the epoch');
    for (let i = 1; i < seqs.length; i++) { assert.equal(seqs[i], seqs[i - 1] + 1, `gap/dup at ${seqs[i - 1]} → ${seqs[i]}`); }
    assert.ok(connections >= before + 2, `reconnected after each cut (${connections})`);
    // The reconnects really resumed by Last-Event-ID (the SDK's de-dupe alone would hide a replay-from-0).
    assert.ok(lastIds.length >= 3, `Last-Event-ID on every connect: ${lastIds.join(', ')}`);
    assert.equal(lastIds[0], `${S.disc.epoch}:0`);
    for (const id of lastIds.slice(1)) { assert.ok(Number(id.split(':')[1]) >= 5 && id.startsWith(`${S.disc.epoch}:`), `resume cursor ${id}`); }
  });

  await ok('watch(): stale cursor from another epoch → stream.reset yielded first', async () => {
    const ac = new AbortController();
    aborts.push(ac);
    let first;
    for await (const e of c.watch({ since: 'not-this-epoch:5', signal: ac.signal })) { first = e; break; }
    assert.equal(first.type, 'stream.reset');
    assert.equal(first.data.reason, 'epoch_changed');
  });

  await ok('unix socket harness (serve --socket): fromWorkspace + agent() + watch() via node:http', async () => {
    const sroot = mkRoot(base, 'sk');
    const S2 = await (async () => {
      // startServe waits on a TCP health check; a socket-only harness has no port, so poll harness.json here.
      const { runCli } = await import('./fixtures/harnessServe.mjs');
      const child = runCli(['harness', 'serve', sroot, '-p', 'dummy', '--no-office', '--socket'], { home });
      const disc = await waitFor(() => { const d = readDiscovery(sroot); return d && d.pid === child.pid && d.epoch ? d : null; }, 30_000, () => `socket harness.json\n${child.text()}`);
      return { child, disc };
    })();
    assert.equal(S2.disc.port, null);
    assert.ok(S2.disc.socket);
    const sc = await HarnessClient.fromWorkspace(sroot);
    assert.equal(sc.endpoint, `unix:${S2.disc.socket}`);
    await waitFor(async () => (await sc.health()).ok, 15_000, 'socket health');
    assert.equal((await sc.agent()).root, sroot);
    const ac = new AbortController();
    aborts.push(ac);
    const evs = [];
    const w = (async () => { for await (const e of sc.watch({ signal: ac.signal, types: ['task'] })) { evs.push(e); } })();
    await sleep(300);
    const t = await sc.submit('over the socket [dummy:hang 60000]');
    await waitFor(() => evs.some((e) => e.task_id === t.id && e.data.to === 'running'), 30_000, 'running over socket');
    await sc.cancel(t.id);
    await waitFor(() => evs.some((e) => e.task_id === t.id && e.data.to === 'cancelled'), 30_000, 'cancelled over socket');
    ac.abort();
    await w;
    await sc.stop({ cancel: true });
    const ex = await Promise.race([S2.child.exited, sleep(30_000).then(() => ({ code: 'timeout' }))]);
    assert.equal(ex.code, 0, S2.child.text());
  });

  await ok('stop(): the harness exits; fromWorkspace then → not_running', async () => {
    const a = await c.stop({ cancel: true, reason: 'sdk test done' });
    assert.equal(a.stopping, true);
    const ex = await Promise.race([S.child.exited, sleep(30_000).then(() => ({ code: 'timeout' }))]);
    assert.equal(ex.code, 0, S.child.text());
    await rejects(HarnessClient.fromWorkspace(root), 0, 'not_running');
    await rejects(c.agent(), 0, 'unavailable');
  });
} finally {
  for (const a of aborts) { try { a.abort(); } catch { /* ignore */ } }
  for (const p of proxies) { try { p.close(); } catch { /* ignore */ } }
  killChildren();
  fs.rmSync(base, { recursive: true, force: true });
}
console.log(`\nharness client SDK e2e smoke: ${pass} checks passed`);
