// `autodev harness serve` end to end (docs/HARNESS-API-PLAN.md §3.1-3.4, §4.4, §9
// integration). Spawns `node out/cli.js harness serve <tmp> -p dummy --no-office`,
// reads .autodev/harness.json and drives it with plain fetch. Locks:
//   1. happy path: submit → SSE task.state queued → running (turn.started) →
//      succeeded; result 409 before terminal, 200 after; task.delivered arrives.
//   2. idempotent submit (same idempotency_key → 200 + same task, one TODO line).
//   3. priority high is inserted before normal lines and picked next.
//   4. cancel queued (immediate) + cancel running ([dummy:hang]) → cancelled, the
//      dummy turn really stopped, the loop picks the next task.
//   5. steer queue (idempotent key) + interrupt (turn re-dispatched, steer.delivered).
//   6. ask_user: internal prompt → waiting_input → GET /v1/prompts → answer →
//      internal long-poll returns the answer; prompt.requested/answered on the bus.
//   7. pause / resume.
//   8. SSE reconnect with Last-Event-ID: no gaps, no duplicates.
//   9. ndjson long-poll (wakes on a new event; wait=0) + the 32-subscriber cap (503).
//  10. second serve on the same root refused; `start` on that root refused.
//  11. POST /v1/agent/stop{cancel} → exit 0, harness.json + registry entry removed.
//  12. restart → new epoch → Last-Event-ID from the old epoch gets stream.reset.
// Run: node test/harnessServe.e2e.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeSandbox, mkRoot, startServe, runCli, readDiscovery, openSse, killChildren, waitFor, sleep,
} from './fixtures/harnessServe.mjs';

const { base, home } = makeSandbox('adh-e2e-');
let pass = 0;
const ok = async (name, fn) => { const t = Date.now(); await fn(); console.log('  ✓', name, `(${((Date.now() - t) / 1000).toFixed(1)}s)`); pass++; };
const seqOf = (id) => Number(String(id).split(':')[1]);
const registryFile = () => path.join(home, '.autodev', 'harness', 'registry.json');
const registryEntries = () => { try { return JSON.parse(fs.readFileSync(registryFile(), 'utf8')).entries ?? []; } catch { return []; } };

console.log('harness serve e2e smoke');
const streams = [];
try {
  const root = mkRoot(base, 'ws');
  const todo = path.join(root, 'TODO.md');
  const S = await startServe(root, { home, env: { AUTODEV_HARNESS_HEARTBEAT_MS: '300' } });
  const { api, disc } = S;
  const epoch1 = disc.epoch;
  const sseUrl = (p) => `${api.base}${p}`;
  const taskState = async (id) => (await api.get(`/v1/tasks/${id}`)).json.task.state;
  const waitState = (id, st, ms = 30_000) => waitFor(async () => (await taskState(id)) === st, ms, async () => `${id} → ${st} (now ${await taskState(id).catch(() => '?')})`);

  // Global stream from the start of the epoch (thinking + raw included so seqs are contiguous).
  const all = await openSse(sseUrl(`/v1/events?since=${epoch1}:0&include=thinking,raw`), { token: api.token });
  streams.push(all);
  assert.equal(all.status, 200);

  await ok('registry entry written for the live harness', async () => {
    const e = registryEntries().find((x) => x.pid === S.child.pid);
    assert.ok(e, `registry: ${JSON.stringify(registryEntries())}`);
    assert.equal(e.root, root);
    assert.equal(e.port, disc.port);
  });

  let happyId;
  await ok('happy path: queued → running → succeeded on the per-task SSE; result 409 → 200; idempotent submit', async () => {
    const r = await api.post('/v1/tasks', { text: 'write the summary [dummy:sleep 1500]', idempotency_key: 'ci-42' });
    assert.equal(r.status, 202, r.text);
    happyId = r.json.task.id;
    assert.equal(r.json.task.source, 'harness');
    const again = await api.post('/v1/tasks', { text: 'write the summary [dummy:sleep 1500]', idempotency_key: 'ci-42' });
    assert.equal(again.status, 200, again.text);
    assert.equal(again.json.task.id, happyId);
    const ts = await openSse(sseUrl(`/v1/tasks/${happyId}/events?since=${epoch1}:0`), { token: api.token });
    streams.push(ts);
    await ts.waitFor((e) => e.event === 'task.state' && e.data.data.to === 'running', 20_000, 'running');
    await ts.waitFor((e) => e.event === 'turn.started', 10_000, 'turn.started');
    const early = await api.get(`/v1/tasks/${happyId}/result`);
    assert.equal(early.status, 409, early.text);
    assert.equal(early.json.error.code, 'invalid_state');
    // The dummy checks off the line the turn named, so the loop sees the
    // agent finish it (succeeded{verified:true, reason:agent_done}) with no
    // reminder turn.
    assert.equal(fs.readFileSync(todo, 'utf8').split('\n').filter((l) => l.includes(happyId)).length, 1, 'one TODO line for the idempotent submit');
    await ts.waitFor((e) => e.event === 'task.state' && e.data.data.to === 'succeeded', 40_000, 'succeeded');
    const states = ts.events.filter((e) => e.event === 'task.state').map((e) => e.data.data.to);
    assert.deepStrictEqual(states.slice(0, 2), ['queued', 'running'], states.join(','));
    assert.ok(ts.events.every((e) => e.data.task_id === happyId), 'per-task stream is filtered');
    for (const e of ts.events) { assert.equal(e.id, `${e.data.epoch}:${e.data.seq}`); }
    const res = await api.get(`/v1/tasks/${happyId}/result`);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.task.state, 'succeeded');
    assert.equal(res.json.task.verified, true);
    assert.equal(res.json.task.reason, 'agent_done');
    assert.ok('final_message' in res.json && 'usage' in res.json);
    ts.close();
  });

  let A, B, C;
  await ok('priority high goes before normal; cancel running ([dummy:hang]) → cancelled, turn stopped, high picked next; cancel queued', async () => {
    A = (await api.post('/v1/tasks', { text: 'long one [dummy:hang 60000]' })).json.task.id;
    await waitState(A, 'running');
    B = (await api.post('/v1/tasks', { text: 'normal later [dummy:hang 60000]' })).json.task.id;
    const cr = await api.post('/v1/tasks', { text: 'urgent first [dummy:hang 60000]', priority: 'high' });
    assert.equal(cr.status, 202, cr.text);
    C = cr.json.task.id;
    assert.equal(cr.json.task.priority, 'high');
    const t = fs.readFileSync(todo, 'utf8');
    assert.ok(t.indexOf(C) >= 0 && t.indexOf(B) >= 0 && t.indexOf(C) < t.indexOf(B), `high before normal:\n${t}`);
    const cancelled = await api.post(`/v1/tasks/${A}/cancel`, { reason: 'test' });
    assert.equal(cancelled.status, 202, cancelled.text);
    await waitState(A, 'cancelled');
    await waitState(C, 'running');
    assert.equal(await taskState(B), 'queued', 'B (normal) still waits behind C (high)');
    const log = fs.readFileSync(path.join(root, '.autodev', 'dummy-cancelled.jsonl'), 'utf8').trim().split('\n');
    assert.ok(log.length >= 1, 'dummy observed the cancel');
    const qb = await api.post(`/v1/tasks/${B}/cancel`, {});
    assert.equal(qb.status, 202);
    assert.equal(qb.json.task.state, 'cancelled', 'queued cancel is immediate');
    assert.match(fs.readFileSync(todo, 'utf8'), new RegExp(`- \\[x\\][^\\n]*${B}[^\\n]*\\(cancelled\\)`));
    const again = await api.post(`/v1/tasks/${B}/cancel`, {});
    assert.equal(again.status, 409, 'cancel of a terminal task');
  });

  await ok('steer: queue (idempotent key) and interrupt (turn re-dispatched, steer.delivered)', async () => {
    const s1 = await api.post(`/v1/tasks/${C}/steer`, { text: 'also update the changelog', idempotency_key: 'st-1' });
    assert.equal(s1.status, 202, s1.text);
    assert.equal(s1.json.steer.mode, 'queue');
    assert.equal(s1.json.steer.from, 'harness');
    assert.ok(['durable', 'live', 'buffered'].includes(s1.json.steer.delivery));
    const s1b = await api.post(`/v1/tasks/${C}/steer`, { text: 'also update the changelog', idempotency_key: 'st-1' });
    assert.equal(s1b.json.steer.id, s1.json.steer.id);
    assert.equal(s1b.json.steer.duplicate, true);
    await all.waitFor((e) => e.event === 'steer.accepted' && e.data.data.steer_id === s1.json.steer.id, 10_000, 'steer.accepted (queue)');
    // Idempotency keys are per task; a steer for a QUEUED task is held for it
    // (events stamped with that task) and dropped when the task is cancelled.
    const H = (await api.post('/v1/tasks', { text: 'queued behind C [dummy:hang 60000]' })).json.task.id;
    const sh = await api.post(`/v1/tasks/${H}/steer`, { text: 'note for H', idempotency_key: 'st-1' });
    assert.equal(sh.status, 202, sh.text);
    assert.notEqual(sh.json.steer.id, s1.json.steer.id, 'same key on another task = a new steer');
    assert.equal(sh.json.steer.duplicate, false);
    const acc = await all.waitFor((e) => e.event === 'steer.accepted' && e.data.data.steer_id === sh.json.steer.id, 10_000, 'steer.accepted (held)');
    assert.equal(acc.data.task_id, H);
    await api.post(`/v1/tasks/${H}/cancel`, {});
    const drop = await all.waitFor((e) => e.event === 'steer.delivered' && e.data.data.steer_id === sh.json.steer.id, 10_000, 'held steer dropped');
    assert.equal(drop.data.task_id, H);
    assert.equal(drop.data.data.delivery, 'dropped');
    assert.equal(drop.data.data.reason, 'task_cancelled');
    const turnsBefore = all.events.filter((e) => e.event === 'turn.started' && e.data.task_id === C).length;
    const s2 = await api.post(`/v1/tasks/${C}/steer`, { text: 'use port 8081 instead', mode: 'interrupt' });
    assert.equal(s2.status, 202, s2.text);
    assert.equal(s2.json.steer.mode, 'interrupt');
    await all.waitFor((e) => e.event === 'steer.delivered' && e.data.data.steer_id === s2.json.steer.id, 30_000, 'steer.delivered (interrupt)');
    await waitFor(() => all.events.filter((e) => e.event === 'turn.started' && e.data.task_id === C).length > turnsBefore, 20_000, 'C re-dispatched');
    assert.notEqual(await taskState(C), 'cancelled', 'an interrupt is not a cancel');
    const bad = await api.post(`/v1/tasks/${C}/steer`, { text: 'x', mode: 'sideways' });
    assert.equal(bad.status, 400);
    const term = await api.post(`/v1/tasks/${A}/steer`, { text: 'too late' });
    assert.equal(term.status, 409, 'steer to a terminal task');
  });

  await ok('ask_user: internal prompt → waiting_input → list → answer → internal wait returns it (+ prompt.* events)', async () => {
    assert.equal(await taskState(C), 'running');
    const p = await api.post('/v1/internal/prompts', { question: 'Which database?', options: ['postgres', 'sqlite'], request_id: 'req-1' });
    assert.equal(p.status, 201, p.text);
    const pid = p.json.prompt.id;
    assert.equal(p.json.prompt.task_id, C, 'bound to the running task');
    const dup = await api.post('/v1/internal/prompts', { question: 'Which database?', options: ['postgres', 'sqlite'], request_id: 'req-1' });
    assert.equal(dup.status, 200);
    assert.equal(dup.json.prompt.id, pid);
    await waitState(C, 'waiting_input', 10_000);
    const list = await api.get('/v1/prompts?state=pending');
    assert.ok(list.json.prompts.some((x) => x.id === pid && x.state === 'pending'), list.text);
    const waiter = api.get(`/v1/internal/prompts/${pid}/answer?wait=20`);
    await sleep(300);
    const badAns = await api.post(`/v1/prompts/${pid}/answer`, { answers: ['mysql'] });
    assert.equal(badAns.status, 400, 'not one of the options');
    const ans = await api.post(`/v1/prompts/${pid}/answer`, { answers: ['sqlite'] });
    assert.equal(ans.status, 200, ans.text);
    const w = await waiter;
    assert.equal(w.status, 200, w.text);
    assert.equal(w.json.answered, true);
    assert.deepStrictEqual(w.json.answers, ['sqlite']);
    assert.equal(w.json.by, 'harness');
    const twice = await api.post(`/v1/prompts/${pid}/answer`, { text: 'postgres' });
    assert.equal(twice.status, 409);
    const req = await all.waitFor((e) => e.event === 'prompt.requested' && e.data.data.prompt_id === pid, 5_000, 'prompt.requested');
    assert.equal(req.data.task_id, C);
    assert.deepStrictEqual(req.data.data.options, ['postgres', 'sqlite']);
    const an = await all.waitFor((e) => e.event === 'prompt.answered' && e.data.data.prompt_id === pid, 5_000, 'prompt.answered');
    assert.equal(an.data.data.by, 'harness');
    await waitState(C, 'running', 10_000);
    const nf = await api.post('/v1/prompts/prompt-000000000000/answer', { text: 'x' });
    assert.equal(nf.status, 404);
    assert.equal(nf.json.error.code, 'prompt_not_found');
    const c = await api.post(`/v1/tasks/${C}/cancel`, {});
    assert.equal(c.status, 202);
    await waitState(C, 'cancelled');
  });

  await ok('pause holds new work; resume releases it', async () => {
    const p = await api.post('/v1/agent/pause', { reason: 'maintenance' });
    assert.equal(p.status, 200, p.text);
    assert.equal(p.json.agent.pause_requested, true);
    await waitFor(async () => (await api.get('/v1/agent')).json.agent.loop_state === 'paused', 30_000, 'loop paused');
    const D = (await api.post('/v1/tasks', { text: 'held while paused [dummy:hang 60000]' })).json.task.id;
    await sleep(1500);
    assert.equal(await taskState(D), 'queued', 'not picked while paused');
    const r = await api.post('/v1/agent/resume', {});
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.agent.pause_requested, false);
    await waitState(D, 'running');
    await api.post(`/v1/tasks/${D}/cancel`, {});
    await waitState(D, 'cancelled');
  });

  await ok('SSE reconnect with Last-Event-ID: no gaps, no duplicates', async () => {
    await all.waitFor((e) => e.event === 'task.state' && e.data.data.to === 'cancelled', 5_000, 'some events');
    all.close();
    await all.done;
    const cut = all.lastId;
    // Events happen while disconnected.
    const E = (await api.post('/v1/tasks', { text: 'while away [dummy:hang 60000]' })).json.task.id;
    await waitState(E, 'running');
    await api.post(`/v1/tasks/${E}/cancel`, {});
    await waitState(E, 'cancelled');
    const head = (await api.get('/v1/health')).json.seq;
    const again = await openSse(sseUrl('/v1/events?include=thinking,raw'), { token: api.token, headers: { 'Last-Event-ID': cut } });
    streams.push(again);
    await waitFor(() => again.events.length && seqOf(again.lastId) >= head, 10_000, 'replay to head');
    const seqs = [...all.events, ...again.events].map((e) => seqOf(e.id));
    assert.equal(seqs[0], 1, 'stream from seq 1');
    for (let i = 1; i < seqs.length; i++) { assert.equal(seqs[i], seqs[i - 1] + 1, `gap/dup at ${seqs[i - 1]} → ${seqs[i]}`); }
    assert.equal(seqOf(again.events[0].id), seqOf(cut) + 1);
    assert.ok(again.events.every((e) => e.event !== 'stream.reset'));
    await waitFor(() => again.comments.some((c) => c.startsWith('hb ')), 5_000, 'heartbeat comment');
    assert.match(again.comments.find((c) => c.startsWith('hb ')), new RegExp(`^hb ${epoch1}:\\d+$`));
    again.close();
  });

  await ok('ndjson long-poll wakes on a new event; wait=0 returns at once; 32-subscriber cap → 503', async () => {
    const cur = (await api.get('/v1/agent')).json.agent.cursor;
    const t0 = Date.now();
    const lp = api.get(`/v1/events.ndjson?since=${cur}&wait=20&types=task`);
    await sleep(400);
    const F = (await api.post('/v1/tasks', { text: 'long-poll wake [dummy:hang 60000]' })).json.task.id;
    const r = await lp;
    assert.equal(r.status, 200, r.text);
    assert.ok(Date.now() - t0 < 10_000, 'returned on the event, not the timeout');
    assert.ok(r.json.events.some((e) => e.type === 'task.state' && e.task_id === F), r.text);
    assert.ok(r.json.events.every((e) => e.type.startsWith('task.')));
    assert.match(r.json.next, new RegExp(`^${epoch1}:\\d+$`));
    const t1 = Date.now();
    const z = await api.get(`/v1/events.ndjson?since=${r.json.next}&wait=0&types=agent.state`);
    assert.equal(z.status, 200);
    assert.ok(Date.now() - t1 < 2_000);
    const reset = await api.get('/v1/events.ndjson?since=deadbeef:5&wait=0');
    assert.equal(reset.json.events[0].type, 'stream.reset');
    assert.equal(reset.json.events[0].data.reason, 'epoch_changed');
    // Fill the subscriber cap with SSE streams.
    const held = [];
    let refused = null;
    for (let i = 0; i < 40 && !refused; i++) {
      const s = await openSse(sseUrl('/v1/events'), { token: api.token });
      if (s.status === 200) { held.push(s); streams.push(s); } else { refused = s; }
    }
    assert.ok(refused, 'cap reached');
    assert.equal(refused.status, 503);
    assert.equal(refused.json.error.code, 'too_many_subscribers');
    assert.ok(held.length <= 32);
    const lpFull = await api.get('/v1/events.ndjson?wait=1');
    assert.equal(lpFull.status, 503, 'long-poll counts toward the cap');
    for (const s of held) { s.close(); }
    await sleep(300);
    const lpOk = await api.get('/v1/events.ndjson?wait=0');
    assert.equal(lpOk.status, 200);
    await api.post(`/v1/tasks/${F}/cancel`, {});
    await waitState(F, 'cancelled');
  });

  await ok('task.delivered arrived for the happy-path task; list with state filter + paging', async () => {
    // TodoTaskVerifier confirms after 2 ticks (10 s each).
    const ev = await openSse(sseUrl(`/v1/tasks/${happyId}/events?since=${epoch1}:0&types=task.delivered`), { token: api.token });
    streams.push(ev);
    await ev.waitFor((e) => e.event === 'task.delivered', 30_000, 'task.delivered');
    ev.close();
    const l = await api.get('/v1/tasks?state=cancelled&limit=2');
    assert.equal(l.status, 200);
    assert.equal(l.json.tasks.length, 2);
    assert.ok(l.json.tasks.every((t) => t.state === 'cancelled'));
    assert.ok(l.json.next_cursor);
    const l2 = await api.get(`/v1/tasks?state=cancelled&limit=50&cursor=${l.json.next_cursor}`);
    assert.ok(l2.json.tasks.length >= 1);
    assert.ok(!l2.json.tasks.some((t) => l.json.tasks.some((u) => u.id === t.id)), 'pages do not overlap');
    assert.equal((await api.get('/v1/tasks?state=bogus')).status, 400);
  });

  await ok('second serve on the same root is refused; `start` on that root is refused', async () => {
    const s2 = runCli(['harness', 'serve', root, '-p', 'dummy', '--no-office'], { home });
    const r2 = await Promise.race([s2.exited, sleep(20_000).then(() => ({ code: 'timeout' }))]);
    assert.equal(r2.code, 75, s2.text());
    assert.match(s2.text(), new RegExp(`harness server \\(pid ${S.child.pid}\\) already owns this workspace`));
    assert.equal(readDiscovery(root).pid, S.child.pid, 'the first harness keeps its discovery file');
    const st = runCli(['start', root, '-p', 'dummy'], { home });
    const r3 = await Promise.race([st.exited, sleep(20_000).then(() => ({ code: 'timeout' }))]);
    assert.equal(r3.code, 75, st.text());
    assert.match(st.text(), /harness server .* already owns this workspace/);
  });

  let lastId1;
  await ok('POST /v1/agent/stop{cancel} → exits 0, harness.json + registry entry removed', async () => {
    const G = (await api.post('/v1/tasks', { text: 'running at stop [dummy:hang 60000]' })).json.task.id;
    await waitState(G, 'running');
    lastId1 = `${epoch1}:${(await api.get('/v1/health')).json.seq}`;
    const r = await api.post('/v1/agent/stop', { cancel: true });
    assert.equal(r.status, 202, r.text);
    assert.equal(r.json.agent.stopping, true);
    const ex = await Promise.race([S.child.exited, sleep(30_000).then(() => ({ code: 'timeout' }))]);
    assert.equal(ex.code, 0, S.child.text());
    assert.ok(!fs.existsSync(path.join(root, '.autodev', 'harness.json')), 'harness.json removed');
    assert.ok(!registryEntries().some((e) => e.pid === S.child.pid), 'registry entry removed');
    assert.match(fs.readFileSync(todo, 'utf8'), new RegExp(`- \\[x\\][^\\n]*${G}[^\\n]*\\(cancelled\\)`), 'running task cancelled by stop{cancel}');
  });

  await ok('restart → new epoch; Last-Event-ID from the old epoch → stream.reset{epoch_changed}', async () => {
    const S2 = await startServe(root, { home });
    assert.notEqual(S2.disc.epoch, epoch1);
    assert.notEqual(S2.disc.token, disc.token, 'token rotates per start');
    const s = await openSse(`${S2.api.base}/v1/events`, { token: S2.api.token, headers: { 'Last-Event-ID': lastId1 } });
    streams.push(s);
    const first = await s.waitFor(() => true, 10_000, 'first event');
    assert.equal(first.event, 'stream.reset');
    assert.equal(first.data.data.reason, 'epoch_changed');
    assert.equal(first.data.epoch, S2.disc.epoch);
    // tasks.json survived the restart
    const old = await S2.api.get(`/v1/tasks/${happyId}`);
    assert.equal(old.status, 200, old.text);
    assert.equal(old.json.task.state, 'succeeded');
    s.close();
    S2.child.kill('SIGTERM');
    const ex = await S2.child.exited;
    assert.equal(ex.code, 143, S2.child.text());
    assert.ok(!fs.existsSync(path.join(root, '.autodev', 'harness.json')));
  });
} finally {
  for (const s of streams) { try { s.close(); } catch { /* ignore */ } }
  killChildren();
  fs.rmSync(base, { recursive: true, force: true });
}
console.log(`\nharness serve e2e smoke: ${pass} checks passed`);
