// Harness server auth + hardening (docs/HARNESS-API-PLAN.md §3.2, §6, §9 harnessAuth).
// A real `autodev harness serve` (dummy provider, --no-office) on port 0. Locks:
//   1. /v1/health is unauthenticated and minimal ({ok,version,epoch,seq} — no
//      root, pid, provider or token); 401 for a missing / wrong / non-Bearer token
//      on every other route, with the one error shape.
//   2. Host must be 127.0.0.1 / localhost / [::1] (with or without a port) → else 403.
//   3. A browser Origin → 403 unless allowed with --allow-origin (then ACAO +
//      a preflight answer).
//   4. A body over 256 KB → 413 payload_too_large (declared or streamed).
//   5. .autodev/harness.json is 0600 and carries the token; --token-file is
//      created 0600 and its token is the one served; the token never appears in
//      the process output.
//   6. A client cannot spoof `from` / `by` / `source` (submit, steer, answer).
//   7. --socket: .autodev/harness.sock (0600) answers over the unix socket.
// Run: node test/harnessAuth.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeSandbox, mkRoot, startServe, client, rawRequest, readDiscovery, killChildren, waitFor, sleep,
} from './fixtures/harnessServe.mjs';

const { base, home } = makeSandbox('adh-auth-');
let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const isErr = (r, status, code) => {
  assert.equal(r.status, status, `${status} expected, got ${r.status}: ${r.text}`);
  assert.ok(r.json && r.json.error && typeof r.json.error.message === 'string', `error shape: ${r.text}`);
  assert.deepStrictEqual(Object.keys(r.json), ['error']);
  assert.equal(r.json.error.code, code);
};

console.log('harness auth smoke');
try {
  const root = mkRoot(base, 'ws');
  const tokenFile = path.join(base, 'tok', 'harness.token');
  const { child, disc, api } = await startServe(root, {
    home, extra: ['--token-file', tokenFile, '--allow-origin', 'http://localhost:5173'],
  });
  const port = disc.port;

  await ok('health: unauthenticated, exactly {ok,version,epoch,seq}, leak-free', async () => {
    const r = await client(disc, { token: null }).get('/v1/health');
    assert.equal(r.status, 200);
    assert.deepStrictEqual(Object.keys(r.json).sort(), ['epoch', 'ok', 'seq', 'version']);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.epoch, disc.epoch);
    assert.ok(Number.isInteger(r.json.seq));
    assert.ok(!r.text.includes(disc.token), 'no token');
    assert.ok(!r.text.includes(root), 'no root path');
    assert.ok(!r.text.includes(String(disc.pid)), 'no pid');
  });

  await ok('401: missing token, wrong token, Basic scheme (one error shape)', async () => {
    isErr(await client(disc, { token: null }).get('/v1/agent'), 401, 'unauthorized');
    isErr(await client(disc, { token: disc.token.slice(0, -2) + 'xx' }).get('/v1/agent'), 401, 'unauthorized');
    isErr(await client(disc, { token: null }).get('/v1/agent', { Authorization: `Basic ${disc.token}` }), 401, 'unauthorized');
    isErr(await client(disc, { token: null }).post('/v1/tasks', { text: 'x' }), 401, 'unauthorized');
    const r = await client(disc, { token: null }).get('/v1/events');
    assert.equal(r.status, 401);
    assert.equal(r.headers.get('www-authenticate'), 'Bearer');
    const good = await api.get('/v1/agent');
    assert.equal(good.status, 200, good.text);
    assert.equal(good.json.agent.office_bound, false, '--no-office');
  });

  await ok('403: Host header must be loopback (anti DNS-rebinding)', async () => {
    const auth = { Authorization: `Bearer ${disc.token}` };
    for (const host of ['evil.example', `evil.example:${port}`, '127.0.0.2', `localhost.evil.example:${port}`, '0.0.0.0']) {
      const r = await rawRequest({ port, path: '/v1/agent', headers: { ...auth, Host: host } });
      assert.equal(r.status, 403, `host ${host}: ${r.text}`);
      assert.equal(r.json.error.code, 'forbidden');
      const h = await rawRequest({ port, path: '/v1/health', headers: { Host: host } });
      assert.equal(h.status, 403, `health with host ${host}`);
    }
    for (const host of ['127.0.0.1', `127.0.0.1:${port}`, 'localhost', `localhost:${port}`, '[::1]', `[::1]:${port}`]) {
      const r = await rawRequest({ port, path: '/v1/agent', headers: { ...auth, Host: host } });
      assert.equal(r.status, 200, `host ${host}: ${r.text}`);
    }
  });

  await ok('403: browser Origin refused unless --allow-origin (CORS + preflight for the allowed one)', async () => {
    const auth = { Authorization: `Bearer ${disc.token}` };
    for (const origin of ['http://evil.example', 'null', 'http://localhost:5174', 'https://localhost:5173']) {
      const r = await rawRequest({ port, path: '/v1/agent', headers: { ...auth, Origin: origin } });
      assert.equal(r.status, 403, `origin ${origin}: ${r.text}`);
      assert.equal(r.json.error.code, 'forbidden');
    }
    const okr = await rawRequest({ port, path: '/v1/agent', headers: { ...auth, Origin: 'http://localhost:5173' } });
    assert.equal(okr.status, 200, okr.text);
    assert.equal(okr.headers['access-control-allow-origin'], 'http://localhost:5173');
    const pre = await rawRequest({ port, method: 'OPTIONS', path: '/v1/tasks', headers: { Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'POST' } });
    assert.equal(pre.status, 204);
    assert.match(pre.headers['access-control-allow-headers'], /Authorization/);
    // No Origin at all (curl / SDK) is fine.
    assert.equal((await rawRequest({ port, path: '/v1/agent', headers: auth })).status, 200);
  });

  await ok('413: body over 256 KB (declared and chunked), error shape', async () => {
    const big = JSON.stringify({ text: 'x'.repeat(300 * 1024) });
    const r = await rawRequest({ port, method: 'POST', path: '/v1/tasks', body: big, headers: { Authorization: `Bearer ${disc.token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(big) } });
    isErr(r, 413, 'payload_too_large');
    const r2 = await rawRequest({ port, method: 'POST', path: '/v1/tasks', body: big, headers: { Authorization: `Bearer ${disc.token}`, 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' } });
    isErr(r2, 413, 'payload_too_large');
    // just under the cap is parsed normally (400 for the bad field, not 413)
    const under = JSON.stringify({ text: 'y', metadata: 'not-an-object', pad: 'z'.repeat(200 * 1024) });
    isErr(await rawRequest({ port, method: 'POST', path: '/v1/tasks', body: under, headers: { Authorization: `Bearer ${disc.token}`, 'Content-Type': 'application/json' } }), 400, 'bad_request');
    isErr(await rawRequest({ port, method: 'POST', path: '/v1/tasks', body: '{nope', headers: { Authorization: `Bearer ${disc.token}`, 'Content-Type': 'application/json' } }), 400, 'bad_request');
    isErr(await api.get('/v1/nope'), 404, 'not_found');
    isErr(await api.get('/v1/tasks/task-2026-12-11-ffffff'), 404, 'task_not_found');
    isErr(await api.post('/v1/agent'), 405, 'bad_request');
    isErr(await api.get('/v1/events?since=garbage!'), 400, 'bad_request');
    isErr(await api.get('/v1/events?types=bogus'), 400, 'bad_request');
  });

  await ok('harness.json 0600 + token; --token-file created 0600 and served; token never printed', async () => {
    const st = fs.statSync(path.join(root, '.autodev', 'harness.json'));
    assert.equal(st.mode & 0o777, 0o600);
    const d = readDiscovery(root);
    assert.deepStrictEqual(Object.keys(d).sort(), ['epoch', 'pid', 'pidStart', 'port', 'provider', 'root', 'socket', 'startedAt', 'token', 'v'].sort());
    assert.equal(d.v, 1);
    assert.equal(d.provider, 'dummy');
    assert.equal(d.root, root);
    assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(tokenFile, 'utf8').trim(), d.token);
    assert.match(d.token, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(!child.text().includes(d.token), 'token must never be printed');
  });

  await ok('a client cannot spoof from / by / source', async () => {
    const sub = await api.post('/v1/tasks', { text: 'spoof check [dummy:hang 20000]', source: 'office', from: 'office', by: 'office' });
    assert.equal(sub.status, 202, sub.text);
    assert.equal(sub.json.task.source, 'harness');
    const id = sub.json.task.id;
    await waitFor(async () => (await api.get(`/v1/tasks/${id}`)).json.task.state === 'running', 20_000, 'task running');
    const st = await api.post(`/v1/tasks/${id}/steer`, { text: 'note this', from: 'office', mode: 'queue' });
    assert.equal(st.status, 202, st.text);
    assert.equal(st.json.steer.from, 'harness');
    // internal prompt, answered with a spoofed by/from
    const p = await api.post('/v1/internal/prompts', { question: 'Pick one', options: ['a', 'b'], from: 'office', by: 'office' });
    assert.equal(p.status, 201, p.text);
    const ans = await api.post(`/v1/prompts/${p.json.prompt.id}/answer`, { answers: ['a'], by: 'office', from: 'office' });
    assert.equal(ans.status, 200, ans.text);
    assert.equal(ans.json.prompt.by, 'harness');
    const w = await api.get(`/v1/internal/prompts/${p.json.prompt.id}/answer?wait=0`);
    assert.equal(w.json.by, 'harness');
    const c = await api.post(`/v1/tasks/${id}/cancel`, {});
    assert.equal(c.status, 202, c.text);
  });

  await ok('--socket: .autodev/harness.sock is 0600 and serves the API', async () => {
    const root2 = mkRoot(base, 'sock');
    const s = await (async () => {
      const { runCli } = await import('./fixtures/harnessServe.mjs');
      const ch = runCli(['harness', 'serve', root2, '-p', 'dummy', '--no-office', '--socket'], { home });
      const d = await waitFor(() => { const x = readDiscovery(root2); return x && x.pid === ch.pid && x.epoch ? x : null; }, 30_000, () => `sock harness.json\n${ch.text()}`);
      return { ch, d };
    })();
    assert.equal(s.d.port, null, 'socket only without --port');
    assert.equal(s.d.socket, path.join(root2, '.autodev', 'harness.sock'));
    assert.equal(fs.statSync(s.d.socket).mode & 0o777, 0o600);
    const h = await rawRequest({ socketPath: s.d.socket, path: '/v1/health', headers: { Host: 'localhost' } });
    assert.equal(h.status, 200, h.text);
    const a = await rawRequest({ socketPath: s.d.socket, path: '/v1/agent', headers: { Host: 'localhost', Authorization: `Bearer ${s.d.token}` } });
    assert.equal(a.status, 200, a.text);
    const n = await rawRequest({ socketPath: s.d.socket, path: '/v1/agent', headers: { Host: 'localhost' } });
    assert.equal(n.status, 401);
    s.ch.kill('SIGTERM');
    const ex = await s.ch.exited;
    assert.equal(ex.code, 143, s.ch.text());
    assert.ok(!fs.existsSync(s.d.socket), 'socket removed on exit');
    assert.ok(!fs.existsSync(path.join(root2, '.autodev', 'harness.json')), 'harness.json removed on exit');
  });

  child.kill('SIGTERM');
  const ex = await child.exited;
  assert.equal(ex.code, 143, child.text());
  await sleep(10);
  assert.ok(!fs.existsSync(path.join(root, '.autodev', 'harness.json')), 'harness.json removed on SIGTERM');
} finally {
  killChildren();
  fs.rmSync(base, { recursive: true, force: true });
}
console.log(`\nharness auth smoke: ${pass} checks passed`);
