// Offline smoke — held steers never leak (review finding 8).
//
// A steer for a QUEUED task is held in memory until the task is dispatched.
// When that task is closed outside the loop (its TODO.md line removed → the
// engine's closeMissing), the loop never emits a lifecycle frame for it.
// Locks:
//   1. The engine calls LoopControl.dropSteersFor on EVERY terminal registry
//      transition: the held steer is dropped (steer.delivered{delivery:'dropped',
//      reason:'task_cancelled'}) and acked, and no longer counts against the cap.
//   2. Held entries whose task is already terminal are pruned before the cap
//      check (even if the drop call was missed), so the cap never fills with
//      dead steers.
//   3. A genuinely full hold queue maps to `steer_queue_full` (HTTP 429), not
//      `internal` (500).
//   4. The API's pending-steer accounting forgets steers whose task is terminal.
// Run: node test/heldSteerLeak.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import { isolateHome, startFakeLoop, sleep } from './fixtures/fakeLoop.mjs';

isolateHome();
const { HELD_STEERS_MAX } = await import('../out/taskLoop.js');
const { HarnessApi } = await import('../out/harness/api.js');

let pass = 0;
const ok = async (name, fn) => { const t = Date.now(); await fn(); console.log('  ✓', name, `(${((Date.now() - t) / 1000).toFixed(1)}s)`); pass++; };
const heldCount = (runner) => { let n = 0; for (const l of runner._heldSteers.values()) { n += l.length; } return n; };

console.log('held steer leak smoke');

const A = 'task-2026-12-11-a0a0a1', B = 'task-2026-12-11-b0b0b1', C = 'task-2026-12-11-c0c0c1', D = 'task-2026-12-11-d0d0d1';
let releaseA = false;
const L = await startFakeLoop({
  todo: [`- [ ] [${A}] alpha`, `- [ ] [${B}] beta`, `- [ ] [${C}] gamma`, `- [ ] [${D}] delta`],
  behavior: async (t) => { if (t.label === 'alpha') { while (!releaseA) { await sleep(20); } } t.done(); },
});
const delivered = [];
L.runner.onSteerDelivered((e) => delivered.push(e));
try {
  await L.waitFor(() => L.runner.currentTaskId === A && L.runner.harness, 10_000, 'A running + engine');
  const reg = () => L.runner.harness.registry;
  await L.waitFor(() => reg().get(B) && reg().get(C) && reg().get(D), 10_000, 'B, C, D in the registry');
  const api = new HarnessApi({ handle: () => L.runner.harness, origin: 'harness' });

  await ok('1: a queued task closed outside the loop (closeMissing) drops its held steers', async () => {
    let acked = 0;
    const r = await L.runner.steer('beta note', { taskId: B, onDelivered: () => { acked++; } });
    assert.equal(r.delivery, 'buffered');
    assert.equal(heldCount(L.runner), 1);
    assert.ok(reg().closeMissing(B), 'registry closed B');
    await L.waitFor(() => delivered.some((e) => e.id === r.id), 5_000, 'dropped event');
    const ev = delivered.find((e) => e.id === r.id);
    assert.equal(ev.delivery, 'dropped');
    assert.equal(ev.reason, 'task_cancelled');
    assert.equal(ev.task_id, B);
    assert.equal(acked, 1, 'acked → no longer pending anywhere');
    assert.equal(heldCount(L.runner), 0, 'held map pruned');
  });

  await ok(`2: held steers of a terminal task are pruned before the cap check (${HELD_STEERS_MAX})`, async () => {
    // Simulate a missed drop: the engine's call is a no-op for this step.
    const real = L.runner.dropSteersFor;
    L.runner.dropSteersFor = () => {};
    try {
      for (let i = 0; i < HELD_STEERS_MAX; i++) { await L.runner.steer(`gamma ${i}`, { taskId: C }); }
      assert.equal(heldCount(L.runner), HELD_STEERS_MAX);
      reg().closeMissing(C);
      await sleep(20);
      assert.equal(heldCount(L.runner), HELD_STEERS_MAX, 'drop missed (simulated)');
    } finally { L.runner.dropSteersFor = real; }
    const r = await L.runner.steer('delta note', { taskId: D });
    assert.equal(r.delivery, 'buffered', 'accepted: dead entries pruned first');
    assert.equal(heldCount(L.runner), 1);
    assert.ok(delivered.filter((e) => e.task_id === C && e.delivery === 'dropped').length === HELD_STEERS_MAX, 'pruned steers reported dropped');
  });

  await ok('3: a full hold queue → steer_queue_full (429), not internal', async () => {
    for (let i = heldCount(L.runner); i < HELD_STEERS_MAX; i++) { await L.runner.steer(`delta ${i}`, { taskId: D }); }
    await assert.rejects(L.runner.steer('one too many', { taskId: D }), (e) => e.code === 'steer_queue_full');
    await assert.rejects(api.steerTask(D, { text: 'via the api' }), (e) => e.code === 'steer_queue_full');
  });

  await ok('4: API pending accounting forgets steers whose task went terminal', async () => {
    // free the hold queue (D closed → its held steers dropped)
    reg().closeMissing(D);
    await L.waitFor(() => heldCount(L.runner) === 0, 5_000, 'D steers dropped');
    // E: a fresh queued task; its API steer stays pending until E is terminal
    const E = (await api.submitTask({ text: 'epsilon' })).task.id;
    assert.equal(reg().get(E).state, 'queued');
    const real = L.runner.dropSteersFor;
    L.runner.dropSteersFor = () => {}; // no ack from the loop: only the API's own prune can free it
    try {
      const s = await api.steerTask(E, { text: 'eps note' });
      assert.equal(s.delivery, 'buffered');
      assert.equal(api.pendingSteers, 1);
      reg().closeMissing(E);
      assert.equal(api.pendingSteers, 0, 'terminal task → not pending');
    } finally { L.runner.dropSteersFor = real; }
  });
} finally {
  releaseA = true;
  await L.stop();
}

console.log(`\nheld steer leak smoke: ${pass} checks passed`);
