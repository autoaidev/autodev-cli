// Instant-message delivery record (Sent → Delivered) + withdraw-on-read.
//
//   1. Poller: a steer frame carrying metadata.messageId hands it to onSteer, and the
//      onDelivered callback sends task_ack + metadata.messageId. No id → no ack.
//   2. grok-acp: the steer is persisted WITH its messageId; nothing is acked until the
//      steered turn completes; then exactly one ack. A restart-drain completion (no
//      live callback) acks from the persisted id.
//   3. claude (next-turn buffer): ack once the steer is handed over at the boundary.
//   4. Withdraw: when the office says the model already read the message
//      (steer_withdrawn), the durable copy and the buffered copy are dropped; an
//      AcpSession steer still HELD behind the running prompt is recalled unsent.
//
// Run: node test/steerDeliveryAck.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolateHome } from './fixtures/fakeLoop.mjs';
import { makeTmp } from './_tmp.mjs';


isolateHome();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(__dirname, 'fixtures', 'fakeAcpAgent.mjs');
const { WebSocketPoller } = await import('../out/webSocketPoller.js');
const { TaskLoopRunner } = await import('../out/taskLoop.js');
const { readPendingSteers, enqueuePendingSteer } = await import('../out/pendingSteers.js');
const { AcpSession, decodeAcpUpdateStandard } = await import('../out/providers/acp/AcpSession.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
console.log('steerDeliveryAck smoke');

const steerFrame = (id, text, messageId) => ({
  task: {
    id, contextId: 'lead',
    status: { state: 'TASK_STATE_SUBMITTED', timestamp: new Date().toISOString() },
    metadata: { event: 'steer', task: { text }, source: 'a2a', from: 'ceo', ...(messageId ? { messageId } : {}) },
  },
});
const deliver = (poller, frame) => poller._onFrame(true, 0x1, Buffer.from(JSON.stringify(frame)));
const acks = (poller) => poller._pendingFrames
  .filter((f) => f?.statusUpdate?.metadata?.event === 'task_ack' && f.statusUpdate.metadata.messageId)
  .map((f) => f.statusUpdate.metadata.messageId);

function setup(provider) {
  const root = makeTmp('steer-ack-');
  const poller = new WebSocketPoller('wss://x/ws?token=t&endpoint=e', 'key', 'lead');
  poller._workspaceRoot = root;
  const r = new TaskLoopRunner();
  const logs = [];
  r._workspaceRoot = root;
  r._settings = { todoPath: path.join(root, 'TODO.md') };
  r._cb = { log: (m) => logs.push(m), getActiveProvider: () => provider, onStatusChange: () => {} };
  r._webhookPoller = poller; // exposes markDeliverySeen + sendSteerAck like the wrapper
  poller.setOnSteer((text, onDelivered, id, messageId) => void r._onOfficeSteer(text, onDelivered, id, messageId));
  poller.setOnSteerWithdrawn((messageId) => r._withdrawSteer(messageId));
  return { root, poller, r, logs };
}

await ok('poller: messageId reaches onSteer; onDelivered acks it; no id → no ack', async () => {
  const poller = new WebSocketPoller('wss://x/ws?token=t&endpoint=e', 'key', 'lead');
  const got = [];
  poller.setOnSteer((text, onDelivered, id, messageId) => got.push({ text, onDelivered, id, messageId }));
  deliver(poller, steerFrame('d-1', 'with id', 'msg-1'));
  deliver(poller, steerFrame('d-2', 'old office', undefined));
  assert.equal(got[0].messageId, 'msg-1');
  assert.equal(got[1].messageId, undefined);
  assert.deepEqual(acks(poller), [], 'nothing acked before the steer is handed over');
  got[0].onDelivered();
  got[1].onDelivered();
  assert.deepEqual(acks(poller), ['msg-1'], 'one ack, only for the steer that carried an id');
});

await ok('grok-acp: persisted with its messageId; acked once, only when the steered turn completes', async () => {
  const { root, poller, r } = setup('grok-acp');
  deliver(poller, steerFrame('d-1', 'ship it', 'msg-1'));
  await sleep(20);
  const q = readPendingSteers(root);
  assert.equal(q.length, 1);
  assert.equal(q[0].messageId, 'msg-1', 'messageId kept on disk for a restart');
  assert.deepEqual(acks(poller), [], 'not acked: no turn ran it yet');
  r._settleAcpSteer(root, 'd-1'); // the steered turn completed (live callback present)
  assert.deepEqual(acks(poller), ['msg-1']);
  assert.equal(readPendingSteers(root).length, 0);
});

await ok('restart: a steer completed by the drain (no live callback) is acked from pending-steers', async () => {
  const { root, poller, r } = setup('grok-acp');
  // Written by the previous process before it was restarted.
  enqueuePendingSteer(root, { id: 'd-9', text: 'old steer', ts: Date.now(), messageId: 'msg-9' });
  enqueuePendingSteer(root, { id: 'd-10', text: 'no id steer', ts: Date.now() });
  r._settleAcpSteer(root, 'd-9');
  r._settleAcpSteer(root, 'd-10');
  assert.deepEqual(acks(poller), ['msg-9'], 'acked once; the id-less steer sends nothing');
});

await ok('claude loop (next-turn buffer): acked once handed over at the turn boundary', async () => {
  const { root, poller, r } = setup('claude');
  deliver(poller, steerFrame('d-1', 'look at the logs', 'msg-1'));
  await sleep(20);
  assert.deepEqual(acks(poller), [], 'buffered, not yet submitted');
  await r._drainPendingSteers(path.join(root, 'TODO.md'));
  assert.match(fs.readFileSync(path.join(root, 'TODO.md'), 'utf8'), /look at the logs/);
  assert.deepEqual(acks(poller), ['msg-1']);
});

await ok('withdraw: the model read it via check_messages → durable and buffered copies dropped', async () => {
  const g = setup('grok-acp');
  deliver(g.poller, steerFrame('d-1', 'read already', 'msg-1'));
  deliver(g.poller, steerFrame('d-2', 'still wanted', 'msg-2'));
  await sleep(20);
  deliver(g.poller, { type: 'steer_withdrawn', messageId: 'msg-1' });
  assert.deepEqual(readPendingSteers(g.root).map((s) => s.id), ['d-2'], 'only the read one is dropped');

  const c = setup('claude');
  deliver(c.poller, steerFrame('d-1', 'read already', 'msg-1'));
  await sleep(20);
  deliver(c.poller, { type: 'steer_withdrawn', messageId: 'msg-1' });
  await c.r._drainPendingSteers(path.join(c.root, 'TODO.md'));
  assert.ok(!fs.existsSync(path.join(c.root, 'TODO.md')) || !/read already/.test(fs.readFileSync(path.join(c.root, 'TODO.md'), 'utf8')), 'not appended to TODO');
  assert.deepEqual(acks(c.poller), [], 'no second delivery, no ack');
});

await ok('AcpSession: a steer held behind the running prompt can be withdrawn unsent; others still run', async () => {
  const root = makeTmp('steer-hold-');
  const sess = new AcpSession({
    root, bin: process.execPath,
    spec: { buildArgs: () => [FAKE], narrationTitle: 'test', decodeUpdate: decodeAcpUpdateStandard },
    hooks: { emitHook: () => {}, log: () => {} },
  });
  await sess.ensureReady();
  let out = '';
  const turn = sess.runTurn('primary work', (t) => { out += t; });
  await sleep(10);
  const withdrawn = sess.steerTracked('WITHDRAWN-STEER', 'k1');
  const kept = sess.steerTracked('KEPT-STEER', 'k2');
  assert.equal(sess.withdrawSteer('k1'), true);
  assert.equal(sess.withdrawSteer('k1'), false, 'only once');
  assert.equal((await withdrawn).stopReason, 'withdrawn');
  assert.equal((await kept).clean, true, 'the other held steer runs after the primary prompt');
  await turn;
  assert.match(out, /KEPT-STEER/);
  assert.doesNotMatch(out, /WITHDRAWN-STEER/, 'the agent never received the withdrawn steer');
  assert.equal(sess.withdrawSteer('k2'), false, 'already sent → cannot be recalled');
  sess.close();
});

await ok('AcpSession: Stop (cancelled primary prompt) does NOT send held steers — they stay unsent', async () => {
  const root = makeTmp('steer-stop-');
  const sess = new AcpSession({
    root, bin: process.execPath,
    spec: { buildArgs: () => [FAKE], narrationTitle: 'test', decodeUpdate: decodeAcpUpdateStandard },
    hooks: { emitHook: () => {}, log: () => {} },
  });
  await sess.ensureReady();
  let out = '';
  const turn = sess.runTurn('CANCELLABLE primary', (t) => { out += t; });
  await sleep(30);
  const held = sess.steerTracked('HELD-AFTER-STOP', 'k1');
  assert.equal(await sess.cancelTurn({ graceMs: 3000, restart: false }), true);
  const r = await held;
  assert.equal(r.clean, false, 'not reported as delivered');
  assert.equal(r.stopReason, 'not-sent');
  assert.equal((await turn).stopReason, 'cancelled');
  assert.equal(sess.isBusy(), false, 'nothing started after Stop');
  let next = '';
  await sess.runTurn('next real turn', (t) => { next += t; });
  assert.doesNotMatch(out + next, /HELD-AFTER-STOP/, 'the agent never received the held steer');
  sess.close();
});

await ok('two instant messages with the same text are both delivered and acked', async () => {
  const { root, poller, r } = setup('claude');
  deliver(poller, steerFrame('d-1', 'same words', 'msg-1'));
  deliver(poller, steerFrame('d-2', 'same words', 'msg-2'));
  await sleep(30);
  assert.deepEqual(acks(poller), [], 'same words are not a duplicate ack');
  await r._drainPendingSteers(path.join(root, 'TODO.md'));
  const todo = fs.readFileSync(path.join(root, 'TODO.md'), 'utf8');
  assert.equal(todo.split('same words').length - 1, 2, todo);
  assert.deepEqual([...acks(poller)].sort(), ['msg-1', 'msg-2']);
});

await ok('a second frame of the same message id is not queued twice', async () => {
  const { root, poller, r } = setup('claude');
  deliver(poller, steerFrame('d-1', 'same words', 'msg-1'));
  deliver(poller, steerFrame('d-1-replay', 'same words', 'msg-1'));
  await sleep(30);
  await r._drainPendingSteers(path.join(root, 'TODO.md'));
  const todo = fs.readFileSync(path.join(root, 'TODO.md'), 'utf8');
  assert.equal(todo.split('same words').length - 1, 1, todo);
  assert.ok(acks(poller).includes('msg-1'));
  assert.ok(!acks(poller).includes('msg-2'));
});

await ok('edit while buffered delivers the edited text, acks the new id, and does not claim it was already read', async () => {
  const { root, poller, r, logs } = setup('claude');
  deliver(poller, steerFrame('d-1', '📨 Message from Ada: ship the old plan', 'msg-old'));
  await sleep(20);
  // The office sends these back to back: withdraw the unread copy, then the new text.
  deliver(poller, { type: 'steer_withdrawn', messageId: 'msg-old' });
  deliver(poller, steerFrame('d-2', '📨 Message from Ada (edited, replaces the earlier version if you already saw it): ship the new plan', 'msg-new'));
  await sleep(30);
  await r._drainPendingSteers(path.join(root, 'TODO.md'));
  const todo = fs.readFileSync(path.join(root, 'TODO.md'), 'utf8');
  assert.match(todo, /📨 Message from Ada: ship the new plan/);
  assert.doesNotMatch(todo, /old plan/);
  assert.doesNotMatch(todo, /already saw it/);
  assert.deepEqual(acks(poller), ['msg-new']);
  assert.ok(logs.some((l) => l.includes('replaced while buffered')), logs.join('\n'));
  assert.ok(!logs.some((l) => l.includes('already read')), logs.join('\n'));
});

await ok('an edit from one sender does not claim another sender\'s withdrawn copy', async () => {
  const { root, poller, r, logs } = setup('claude');
  deliver(poller, steerFrame('d-b', '📨 Message from Bob: read via check_messages', 'msg-bob'));
  await sleep(20);
  // Bob's copy is withdrawn because the model read it; then Ada edits a message
  // whose first copy this loop never buffered.
  deliver(poller, { type: 'steer_withdrawn', messageId: 'msg-bob' });
  deliver(poller, steerFrame('d-a', '📨 Message from Ada (edited, replaces the earlier version if you already saw it): new plan', 'msg-ada'));
  await sleep(30);
  await r._drainPendingSteers(path.join(root, 'TODO.md'));
  const todo = fs.readFileSync(path.join(root, 'TODO.md'), 'utf8');
  assert.match(todo, /Message from Ada \(edited/);
  assert.ok(!logs.some((l) => l.includes('replaced while buffered')), logs.join('\n'));
  await sleep(1100);
  assert.ok(logs.some((l) => /already read it via the office \(message msg-bob\)/.test(l)), logs.join('\n'));
});

await ok('a buffered steer the model read via the office is still logged as read when no edit follows', async () => {
  const { poller, r, logs } = setup('claude');
  deliver(poller, steerFrame('d-1', 'read already', 'msg-1'));
  await sleep(20);
  assert.equal(r._withdrawSteer('msg-1'), true);
  assert.ok(!logs.some((l) => l.includes('already read')), 'an edit may still be the next frame');
  await sleep(1100);
  assert.ok(logs.some((l) => /already read it via the office \(message msg-1\)/.test(l)), logs.join('\n'));
});

await ok('steerMode reported to the office matches how the provider takes a steer', async () => {
  const r = new TaskLoopRunner();
  assert.equal(r._steerMode('grok-acp'), 'step');
  assert.equal(r._steerMode('claude-tui'), 'live');
  assert.equal(r._steerMode('copilot-sdk'), 'live');
  assert.equal(r._steerMode('codex'), 'turn');
  assert.equal(r._steerMode(undefined), 'turn');
});

console.log(`steerDeliveryAck: ${pass} passed`);
process.exit(0);
