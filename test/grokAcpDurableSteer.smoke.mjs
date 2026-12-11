// G8 — grok-acp steers take the DURABLE path (persisted to
// .autodev/pending-steers.jsonl BEFORE any ack, acked only when the steered turn
// completes, redelivered at turn boundaries) — like every other ACP provider.
// Before: _acpSteerKind('grok-acp') was null, so a grok-acp steer fell through to
// the fire-and-forget steerGrokAcp branch and was acked immediately (lost on a
// restart). Offline: no grok process is spawned (no live session → it stays
// queued, un-acked). The queue/AcpSession mechanics are covered by durableSteer.
// Also: interrupt-mode steer and the steer-delivered event on the live path.
// Run: node test/grokAcpDurableSteer.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isolateHome, startFakeLoop, sleep } from './fixtures/fakeLoop.mjs';

isolateHome();
process.env.AUTODEV_GROK_PERSISTENT = 'off'; // grok-cli/grok-tui legacy path; grok-acp is ACP regardless
const { TaskLoopRunner } = await import('../out/taskLoop.js');
const { readPendingSteers, PENDING_STEERS_FILE } = await import('../out/pendingSteers.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
console.log('grokAcpDurableSteer smoke');

function runnerFor(provider) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-acp-steer-'));
  const r = new TaskLoopRunner();
  const logs = [];
  r._workspaceRoot = root;
  r._settings = { todoPath: path.join(root, 'TODO.md') };
  r._cb = { log: (m) => logs.push(m), getActiveProvider: () => provider, onStatusChange: () => {} };
  return { r, root, logs };
}

await ok('_acpSteerKind: grok-acp → grok (always); grok-cli follows the persistent gate', async () => {
  const { r } = runnerFor('grok-acp');
  assert.equal(r._acpSteerKind('grok-acp'), 'grok');
  assert.equal(r._acpSteerKind('grok-cli'), null, 'gate off → legacy path unchanged');
  assert.equal(r._acpSteerKind('claude-tui'), null);
});

await ok('grok-acp steer is persisted before any ack; replay is deduped; no ack without a completed turn', async () => {
  const { r, root } = runnerFor('grok-acp');
  let acks = 0;
  const delivery = await r._handleSteer('make me an html file', () => { acks++; }, 'deliv-1');
  assert.equal(delivery, 'durable');
  const q = readPendingSteers(root);
  assert.equal(q.length, 1);
  assert.equal(q[0].id, 'deliv-1');
  assert.equal(q[0].text, 'make me an html file');
  assert.ok(fs.existsSync(path.join(root, PENDING_STEERS_FILE)));
  assert.equal(acks, 0, 'NOT acked: no live session ran it yet (redelivered at the next boundary)');
  // Office reconnect-replay of the same delivery id.
  await r._handleSteer('make me an html file', () => { acks++; }, 'deliv-1');
  assert.equal(readPendingSteers(root).length, 1, 'deduped by id');
  assert.equal(acks, 0);
});

await ok('LoopControl.steer on grok-acp → {delivery:"durable"} with a minted id', async () => {
  const { r, root } = runnerFor('grok-acp');
  const receipt = await r.steer('use port 8081');
  assert.equal(receipt.delivery, 'durable');
  assert.match(receipt.id, /^steer-[0-9a-f]{12}$/);
  assert.equal(readPendingSteers(root)[0].id, receipt.id);
  await assert.rejects(r.steer('   '), /empty/);
});

await ok('interrupt steer: running turn stopped, SAME task re-dispatched with the steer first, no attempt counted', async () => {
  const A = 'task-2026-12-11-5a5a5a';
  const L = await startFakeLoop({
    todo: [`- [ ] [${A}] build the page`],
    behavior: (t) => { if (t.prompt.includes('use port 8081')) { t.done(); } },
  });
  try {
    await L.waitFor(() => L.runner.currentTaskId === A, 10000, 'A running');
    const delivered = [];
    L.runner.onSteerDelivered((ev) => delivered.push(ev));
    let acked = 0;
    const receipt = await L.runner.steer('use port 8081', { mode: 'interrupt', taskId: A, onDelivered: () => { acked++; } });
    assert.equal(receipt.delivery, 'live');
    await L.waitFor(() => L.events('task_done', A).length === 1, 15000, 'A done after the resumed turn');
    assert.equal(L.cancels.length, 1, 'the in-flight turn was stopped');
    assert.equal(L.dispatches('build the page'), 2, 're-dispatched once');
    const resumed = L.turns.filter((t) => t.label === 'build the page')[1];
    assert.ok(resumed.prompt.startsWith('⚡ STEER (interrupt)'), 'steer prepended');
    assert.ok(!L.logs.some((l) => /Retrying task \(attempt 2/.test(l)), 'the resume is not counted as attempt 2');
    assert.equal(L.events('task_fail', A).length, 0, 'an interrupt is not a cancel');
    assert.equal(L.line(A).text, 'build the page', 'line not labelled cancelled');
    assert.equal(acked, 1);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].mode, 'interrupt');
    assert.equal(delivered[0].id, receipt.id);
    assert.equal(L.reminders('build the page'), 0, 'no remind escalation');
  } finally { await L.stop(); }
  await sleep(10);
});

console.log(`grokAcpDurableSteer smoke: ${pass} passed`);
process.exit(0);
