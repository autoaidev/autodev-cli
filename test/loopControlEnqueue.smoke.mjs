// LoopControl.enqueue — the ONE enqueue body (core/loopControl.ts TaskEnqueuer),
// shared by the office WS path and the harness (docs/HARNESS-API-PLAN.md §3.3/§3.4,
// G14). Offline.
//   1. TaskEnqueuer: append idempotent by id; invalid ids rejected; verifier
//      confirms after 2 ticks → onDelivered; priority:'high' inserts before the
//      first [ ] line and is re-inserted AT THE HEAD after a simulated clobber.
//   2. Office path: WebSocketPoller user_message → the injected enqueuer; the
//      deferred task_ack fires at the verifier confirmation (same moment as before).
//   3. Real loop with NO office: enqueue wakes the idle sleep at once (loopInterval
//      60 s), the task runs, onDelivered fires, lifecycle reaches local listeners
//      (G5), and a high-priority task jumps the queue.
// Run: node test/loopControlEnqueue.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isolateHome, startFakeLoop, sleep } from './fixtures/fakeLoop.mjs';

isolateHome();
const { TaskEnqueuer } = await import('../out/core/loopControl.js');
const { parseTodo, pickNextTask } = await import('../out/todo.js');
const { WebSocketPoller } = await import('../out/webSocketPoller.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
console.log('loopControlEnqueue smoke');

const X = 'task-2026-12-11-111111';
const Y = 'task-2026-12-11-222222';
const H = 'task-2026-12-11-aaaaaa';
function tmpTodo(lines) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-enqueue-'));
  const p = path.join(d, 'TODO.md');
  fs.writeFileSync(p, ['# TODO', '', '## Todo', ...lines, '', '## Done', '- [x] 2026-12-01 old', ''].join('\n'));
  return p;
}

await ok('TaskEnqueuer: append, idempotent by id, wake, invalid id rejected', async () => {
  const todo = tmpTodo([`- [ ] [${X}] one`]);
  let wakes = 0;
  const q = new TaskEnqueuer({ getTodoPath: () => todo, onWake: () => { wakes++; } });
  const r1 = await q.enqueue('two\nlines', { id: Y });
  assert.deepEqual(r1, { id: Y, appended: true });
  const r2 = await q.enqueue('two lines', { id: Y });
  assert.equal(r2.appended, false, 're-submit of the same id is a no-op');
  assert.equal(parseTodo(todo).filter((t) => t.id === Y).length, 1, 'exactly one line');
  assert.equal(parseTodo(todo).find((t) => t.id === Y).text, 'two lines', 'newlines collapsed');
  assert.equal(wakes, 2);
  const minted = await q.enqueue('three');
  assert.match(minted.id, /^task-\d{4}-\d{2}-\d{2}-[a-f0-9]{6}$/);
  await assert.rejects(q.enqueue('bad', { id: 'my-id' }), /invalid task id/);
  await assert.rejects(q.enqueue('   '), /empty/);
  q.stop();
});

await ok('TaskEnqueuer: delivered after 2 present ticks (ack sink + onDelivered at the same moment)', async () => {
  const todo = tmpTodo([]);
  const q = new TaskEnqueuer({ getTodoPath: () => todo });
  const acks = []; const delivered = [];
  q.setAckSink((id) => acks.push(id));
  q.onDelivered((ev) => delivered.push(ev));
  await q.enqueue('office task', { id: X, source: 'office', dbTaskId: X });
  assert.equal(q.isTracking(X), true);
  q.tick();
  assert.equal(delivered.length, 0, 'not yet durable after one tick');
  q.tick();
  assert.deepEqual(acks, [X], 'office ack once durable');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].id, X);
  assert.equal(delivered[0].source, 'office');
  assert.equal(delivered[0].how, 'present');
  assert.ok(delivered[0].delivered_at);
  assert.equal(q.isTracking(X), false);
  q.stop();
});

await ok('priority high: inserted before the first [ ] line; clobber → re-inserted at the head', async () => {
  const todo = tmpTodo([`- [~] [${X}] running`, `- [ ] [${Y}] queued`]);
  const q = new TaskEnqueuer({ getTodoPath: () => todo });
  await q.enqueue('urgent', { id: H, priority: 'high' });
  assert.equal(pickNextTask(parseTodo(todo)).id, H, 'picked next');
  const lines = fs.readFileSync(todo, 'utf8').split('\n');
  assert.ok(lines.indexOf(`- [ ] [${H}] urgent`) < lines.indexOf(`- [ ] [${Y}] queued`));
  // A grok-style clobber drops the line.
  fs.writeFileSync(todo, fs.readFileSync(todo, 'utf8').replace(`- [ ] [${H}] urgent\n`, ''));
  assert.equal(pickNextTask(parseTodo(todo)).id, Y);
  q.tick();
  await sleep(50); // re-append runs on the todoWriter queue
  assert.equal(pickNextTask(parseTodo(todo)).id, H, 're-inserted at the head, still picked next');
  q.stop();
});

await ok('office user_message → injected enqueuer; task_ack deferred to the verifier', async () => {
  const todo = tmpTodo([]);
  const q = new TaskEnqueuer({ getTodoPath: () => todo });
  const poller = new WebSocketPoller('wss://x/ws?token=t&endpoint=e', 'key', 'slug');
  poller._todoPath = todo;
  const acks = [];
  poller._sendTaskAck = (id) => acks.push(id);
  poller.setEnqueuer(q);
  const DB = 'abcdefabcdef0123';
  poller._onFrame(true, 0x1, Buffer.from(JSON.stringify({
    task: { id: 'delivery-1', status: { state: 'TASK_STATE_SUBMITTED' },
      metadata: { event: 'user_message', taskId: DB, task: { text: 'from the office' } } },
  })));
  await sleep(50);
  assert.equal(parseTodo(todo).find((t) => t.id === DB)?.text, 'from the office', 'line adopted the office id');
  assert.deepEqual(acks, [], 'no ack before durable');
  assert.equal(q.isTracking(DB), true, 'tracked by the LOOP enqueuer');
  q.tick(); q.tick();
  assert.deepEqual(acks, [DB], 'ack at confirmation');
  poller.destroy();
  q.stop();
});

await ok('real loop, no office: enqueue wakes at once, runs, delivered + lifecycle locally; high jumps the queue', async () => {
  const L = await startFakeLoop({
    todo: [],
    settings: { loopInterval: 60 },
    behavior: (t) => { if (t.label !== 'hang') { t.done(); } },
  });
  try {
    const delivered = [];
    L.runner.onDelivered((ev) => delivered.push(ev.id));
    await L.waitFor(() => L.logs.some((l) => l.includes('All tasks completed')), 10000, 'idle');
    await sleep(200);
    const t0 = Date.now();
    const r = await L.runner.enqueue('first job', { id: X });
    assert.equal(r.appended, true);
    await L.waitFor(() => L.events('task_done', X).length === 1, 10000, 'first job done');
    assert.ok(Date.now() - t0 < 9000, 'picked up without waiting the 60 s idle interval');
    assert.equal(L.events('task_start', X).length, 1, 'lifecycle reached the local listener with no office');
    assert.equal(L.events('task_start', X)[0].p.task.id, X);
    L.runner._enqueuer.tick(); L.runner._enqueuer.tick();
    assert.deepEqual(delivered, [X], 'delivered (done) without an office');
    // Busy on a hanging task; queue N then H(high); cancel the hang → H runs before N.
    const HANG = 'task-2026-12-11-333333';
    const N = 'task-2026-12-11-444444';
    await L.runner.enqueue('hang', { id: HANG });
    await L.waitFor(() => L.runner.currentTaskId === HANG, 10000, 'hang running');
    await L.runner.enqueue('normal job', { id: N });
    await L.runner.enqueue('high job', { id: H, priority: 'high' });
    const snap = L.runner.snapshot();
    assert.equal(snap.current_task_id, HANG);
    assert.equal(snap.queue_depth, 2);
    assert.equal(snap.office_bound, false);
    assert.equal(snap.provider, 'dummy');
    const c = await L.runner.cancelCurrent();
    await c.done;
    await L.waitFor(() => L.events('task_done', N).length === 1, 15000, 'normal job done');
    const order = L.turns.filter((t) => !t.reminder).map((t) => t.label);
    assert.ok(order.indexOf('high job') < order.indexOf('normal job'), `high first: ${order.join(', ')}`);
  } finally { await L.stop(); }
});

console.log(`loopControlEnqueue smoke: ${pass} passed`);
process.exit(0);
