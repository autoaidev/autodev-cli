// Bounded durable steer queue (1.10.16) — the grok team-leader loop.
//
// A grok-acp leader kept 166 day-old teammate steers in .autodev/pending-steers.jsonl
// and re-sent them every turn boundary (one session/prompt per steer, all at once):
// a steer was de-queued only on a CLEAN turn end, with no attempt or age limit.
//
//   1. pendingSteers: TTL env, text cap, batch format, outcome classes, prune
//      (age / attempts / newest 50 / in-flight kept), no rewrite for an absent id.
//   2. 166 old steers are pruned when the loop starts and never redelivered.
//   3. A steer whose prompt errors is dropped after 3 attempts (seen + acked once).
//   4. The drain sends ONE combined prompt, at most one in flight; an answered
//      prompt (any stopReason) settles every steer in it.
//   5. A held-then-not-sent steer is kept and its attempt given back.
//   6. AcpSession sends the steers held behind a turn as ONE prompt.
//
// Offline: GROK_BIN is a fake that serves the fake ACP agent; HOME is isolated.
// Run: node test/steerQueueBounds.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolateHome, startFakeLoop, sleep, waitFor } from './fixtures/fakeLoop.mjs';

isolateHome();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
process.env.GROK_BIN = path.join(__dirname, 'fixtures', 'fakeGrokAcpBin.sh');
process.env.FAKE_NODE = process.execPath;
for (const k of ['AUTODEV_GROK_LEADER', 'AUTODEV_GROK_PERSISTENT', 'AUTODEV_STEER_TTL_MIN', 'GROK_HOME']) { delete process.env[k]; }
const PROMPTS = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'steer-bounds-log-')), 'prompts.jsonl');
process.env.FAKE_ACP_PROMPT_LOG = PROMPTS;
const FAKE_AGENT = path.join(__dirname, 'fixtures', 'fakeAcpAgent.mjs');

const P = await import('../out/pendingSteers.js');
const { TaskLoopRunner } = await import('../out/taskLoop.js');
const { WebSocketPoller } = await import('../out/webSocketPoller.js');
const tui = await import('../out/providers/grok/tui.js');
const { AcpSession, decodeAcpUpdateStandard } = await import('../out/providers/acp/AcpSession.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const prompts = () => { try { return fs.readFileSync(PROMPTS, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const resetPrompts = () => { try { fs.rmSync(PROMPTS, { force: true }); } catch { /* */ } };
const HOUR = 3_600_000;

console.log('steerQueueBounds smoke');

// ── 1. pendingSteers ─────────────────────────────────────────────────────────
await ok('steerTtlMs: 2 h default; AUTODEV_STEER_TTL_MIN overrides; 0 = no limit; junk → default', () => {
  assert.equal(P.steerTtlMs({}), 2 * HOUR);
  assert.equal(P.steerTtlMs({ AUTODEV_STEER_TTL_MIN: '30' }), 30 * 60_000);
  assert.equal(P.steerTtlMs({ AUTODEV_STEER_TTL_MIN: '0' }), 0);
  assert.equal(P.steerTtlMs({ AUTODEV_STEER_TTL_MIN: 'soon' }), 2 * HOUR);
  assert.equal(P.steerTtlMs({ AUTODEV_STEER_TTL_MIN: '-5' }), 2 * HOUR);
});

await ok('capOfficeText: ~2000 chars + "… (full text in the office)"; trailing attachments kept whole', () => {
  assert.equal(P.capOfficeText('short'), 'short');
  const long = 'x'.repeat(5000);
  const c = P.capOfficeText(long);
  assert.equal(c, 'x'.repeat(2000) + '… (full text in the office)');
  const withAtt = 'y'.repeat(3000) + ' [attachment: .autodev/attachments/a.png] [attachment: b.txt]';
  const ca = P.capOfficeText(withAtt);
  assert.ok(ca.startsWith('y'.repeat(2000) + '… (full text in the office)'));
  assert.ok(ca.endsWith('[attachment: .autodev/attachments/a.png] [attachment: b.txt]'), ca.slice(-80));
});

await ok('formatSteerBatch: header, numbered oldest first, each capped', () => {
  const t = P.formatSteerBatch(['first', 'z'.repeat(2500), 'third']);
  assert.ok(t.startsWith('Messages that arrived while you were busy, oldest first:\n\n1. first\n\n2. '));
  assert.ok(t.includes('z'.repeat(2000) + '… (full text in the office)\n\n3. third'));
});

await ok('steerOutcome: answered (any stopReason) / failed (error) / unsent / withdrawn', () => {
  assert.equal(P.steerOutcome({ clean: true, stopReason: 'end_turn' }), 'delivered');
  assert.equal(P.steerOutcome({ clean: true, stopReason: 'cancelled' }), 'delivered');
  assert.equal(P.steerOutcome({ clean: false, stopReason: 'refusal' }), 'delivered', 'a refusal is still an answer');
  assert.equal(P.steerOutcome({ clean: false, stopReason: 'unknown' }), 'delivered');
  assert.equal(P.steerOutcome({ clean: false, stopReason: 'error', error: 'closed' }), 'failed');
  assert.equal(P.steerOutcome({ clean: false, stopReason: 'error', error: 'acp agent exited' }), 'failed');
  assert.equal(P.steerOutcome({ clean: false, stopReason: 'not-sent' }), 'unsent');
  assert.equal(P.steerOutcome(null), 'unsent');
  assert.equal(P.steerOutcome({ clean: false, stopReason: 'withdrawn' }), 'withdrawn');
});

await ok('attempts + sent round-trip through the file; update rewrites only on change', () => {
  const root = tmp('steer-bounds-');
  P.enqueuePendingSteer(root, { id: 'a', text: 'one', ts: 1 });
  P.updatePendingSteers(root, ['a'], (s) => ({ ...s, attempts: 2, sent: true }));
  assert.deepEqual(P.readPendingSteers(root)[0], { id: 'a', text: 'one', ts: 1, attempts: 2, sent: true });
});

await ok('removePendingSteer of an id that is not queued does NOT rewrite the file (the identical-rewrite bug)', async () => {
  const root = tmp('steer-bounds-');
  P.enqueuePendingSteer(root, { id: 'a', text: 'one', ts: 1 });
  const f = path.join(root, P.PENDING_STEERS_FILE);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(f, old, old);
  const before = fs.statSync(f).mtimeMs;
  assert.equal(P.removePendingSteer(root, 'not-there'), false);
  assert.equal(P.removePendingSteers(root, ['nope', 'nada']), 0);
  assert.equal(fs.statSync(f).mtimeMs, before, 'mtime unchanged');
  assert.equal(P.removePendingSteer(root, 'a'), true);
  assert.equal(P.readPendingSteers(root).length, 0);
});

await ok('prunePendingSteers: drops expired, spent (3 attempts) and beyond the newest 50; in-flight ids kept', () => {
  const root = tmp('steer-bounds-');
  const now = Date.now();
  P.enqueuePendingSteer(root, { id: 'old', text: 'old', ts: now - 3 * HOUR });
  P.enqueuePendingSteer(root, { id: 'old-inflight', text: 'old but running', ts: now - 3 * HOUR });
  P.enqueuePendingSteer(root, { id: 'spent', text: 'spent', ts: now, attempts: 3 });
  for (let i = 0; i < 55; i++) { P.enqueuePendingSteer(root, { id: `n${i}`, text: `n${i}`, ts: now - 1000 + i }); }
  const r = P.prunePendingSteers(root, { now, ttlMs: 2 * HOUR, keep: new Set(['old-inflight']) });
  const by = (reason) => r.dropped.filter((d) => d.reason === reason).map((d) => d.steer.id);
  assert.deepEqual(by('expired'), ['old']);
  assert.deepEqual(by('attempts'), ['spent']);
  assert.deepEqual(by('overflow'), ['n0', 'n1', 'n2', 'n3', 'n4', 'n5'], 'oldest go first; the in-flight one counts but stays');
  const left = P.readPendingSteers(root).map((s) => s.id);
  assert.equal(left.length, 50);
  assert.equal(left[0], 'old-inflight');
  assert.equal(left[49], 'n54');
});

// ── loop helpers ─────────────────────────────────────────────────────────────
function setup(provider = 'grok-acp') {
  const root = tmp('steer-bounds-root-');
  const poller = new WebSocketPoller('wss://x/ws?token=t&endpoint=e', 'key', 'lead');
  poller._workspaceRoot = root;
  const r = new TaskLoopRunner();
  const logs = [];
  r._workspaceRoot = root;
  r._settings = { todoPath: path.join(root, 'TODO.md') };
  r._cb = { log: (m) => logs.push(m), getActiveProvider: () => provider, onStatusChange: () => {} };
  r._webhookPoller = poller;
  return { root, poller, r, logs };
}
const acks = (poller) => poller._pendingFrames
  .filter((f) => f?.statusUpdate?.metadata?.event === 'task_ack' && f.statusUpdate.metadata.messageId)
  .map((f) => f.statusUpdate.metadata.messageId);
const seen = (poller, id) => poller._seenTaskIds.has(id);
const idle = async (r, root) => { await waitFor(() => !r._steerDrainBusy && !tui.isGrokAcpBusy(root), 8000, 'drain settled'); await sleep(20); };

// ── 2. 166 old steers ────────────────────────────────────────────────────────
function write166(root) {
  const yesterday = Date.now() - 20 * HOUR;
  const lines = [];
  for (let i = 0; i < 166; i++) {
    lines.push(JSON.stringify({ id: `old-${i}`, text: `Correction ${i}: pid ${794000 + i} is gone. Not a pass.`, ts: yesterday + i * 60_000, messageId: `msg-${i}` }));
  }
  fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
  fs.writeFileSync(path.join(root, P.PENDING_STEERS_FILE), lines.join('\n') + '\n');
}

await ok('166 day-old steers: pruned when the loop starts — marked seen, NOT acked (never sent), file emptied', async () => {
  const { root, poller, r, logs } = setup();
  write166(root);
  assert.equal(r._pruneDurableSteers(root, 'loop start'), 166);
  assert.equal(P.readPendingSteers(root).length, 0);
  assert.equal(fs.readFileSync(path.join(root, P.PENDING_STEERS_FILE), 'utf8'), '');
  assert.ok(seen(poller, 'old-0') && seen(poller, 'old-165'), 'server replay stopped');
  assert.deepEqual(acks(poller), [], 'never sent → no Delivered ack');
  assert.ok(logs.some((l) => /Dropped 166 queued steer\(s\): 166 older than 120 min \(loop start\)/.test(l)), logs.join('\n'));
});

await ok('166 day-old steers on a REAL loop start (grok-acp): cleaned at start and never redelivered', async () => {
  resetPrompts();
  const pre = tmp('steer-bounds-pre-');
  write166(pre);
  const L = await startFakeLoop({
    todo: [], provider: 'grok-acp', behavior: () => {},
    files: { '.autodev/pending-steers.jsonl': fs.readFileSync(path.join(pre, P.PENDING_STEERS_FILE), 'utf8') },
  });
  try {
    await L.waitFor(() => L.logs.some((l) => /Dropped 166 queued steer/.test(l)), 8000, 'start prune');
    assert.equal(P.readPendingSteers(L.root).length, 0);
    await sleep(2500); // two idle iterations (loopInterval 1 s) — each runs the drain
    assert.deepEqual(prompts(), [], 'not one of them was sent to the agent');
    assert.equal(tui.hasGrokAcpSession(L.root), false, 'no session was even started for them');
  } finally { await L.stop(); tui.closeAllGrokTuiSessions(); }
});

// ── 3. erroring steer → dropped after 3 attempts ─────────────────────────────
await ok('a steer whose prompt errors is retried at boundaries and dropped after 3 attempts (seen + acked once)', async () => {
  resetPrompts();
  const { root, poller, r, logs } = setup();
  r._steerMessageIds.set('d-err', 'msg-err');
  let liveAcks = 0;
  const delivery = await r._handleSteer('please ERRPROMPT now', () => { liveAcks++; }, 'd-err');
  assert.equal(delivery, 'durable');
  assert.equal(P.readPendingSteers(root)[0].attempts, undefined, 'no live session → queued, no attempt');
  for (let attempt = 1; attempt <= 3; attempt++) {
    r._drainDurableAcpSteers(root, 'grok-acp');
    await idle(r, root);
    const q = P.readPendingSteers(root);
    if (attempt < 3) {
      assert.equal(q.length, 1, `kept after attempt ${attempt}`);
      assert.equal(q[0].attempts, attempt);
      assert.equal(q[0].sent, true, 'it reached the agent');
    } else {
      assert.equal(q.length, 0, 'dropped after the 3rd attempt');
    }
  }
  assert.equal(prompts().length, 3, 'exactly 3 prompts');
  assert.ok(seen(poller, 'd-err'), 'marked seen');
  assert.equal(liveAcks, 1, 'the live ack fired once (it was sent)');
  assert.ok(logs.some((l) => /Dropped 1 queued steer\(s\): no answer after 3 attempts/.test(l)), logs.join('\n'));
  r._drainDurableAcpSteers(root, 'grok-acp');
  await sleep(300);
  assert.equal(prompts().length, 3, 'never a 4th time');
  tui.closeAllGrokTuiSessions();
});

// ── 4. one combined prompt ───────────────────────────────────────────────────
await ok('drain: every queued steer goes out as ONE prompt, one drain in flight; the answer settles all', async () => {
  resetPrompts();
  const { root, poller, r } = setup();
  const now = Date.now();
  P.enqueuePendingSteer(root, { id: 's1', text: 'Heard.', ts: now - 3000, messageId: 'm1' });
  P.enqueuePendingSteer(root, { id: 's2', text: 'Acknowledged. The pause stands.', ts: now - 2000, messageId: 'm2' });
  P.enqueuePendingSteer(root, { id: 's3', text: 'use port 8081', ts: now - 1000 });
  r._drainDurableAcpSteers(root, 'grok-acp');
  r._drainDurableAcpSteers(root, 'grok-acp'); // a second boundary while the first is in flight
  await idle(r, root);
  const p = prompts();
  assert.equal(p.length, 1, `one prompt, got ${p.length}`);
  assert.equal(p[0], 'Messages that arrived while you were busy, oldest first:\n\n1. Heard.\n\n2. Acknowledged. The pause stands.\n\n3. use port 8081');
  assert.equal(P.readPendingSteers(root).length, 0, 'all three settled');
  assert.ok(['s1', 's2', 's3'].every((id) => seen(poller, id)));
  assert.deepEqual(acks(poller).sort(), ['m1', 'm2'], 'acked from the persisted message ids');
  tui.closeAllGrokTuiSessions();
});

// ── 5. never sent → kept, attempt given back ─────────────────────────────────
await ok('a steer that was never sent (held, then not-sent) is kept and its attempt given back', async () => {
  const { root, r } = setup();
  P.enqueuePendingSteer(root, { id: 'h1', text: 'held one', ts: Date.now(), attempts: 1 });
  r._acpSteerInflight.add('h1');
  r._onSteerOutcome(root, ['h1'], { clean: false, stopReason: 'not-sent' }, r._steerGen, 'live');
  const q = P.readPendingSteers(root);
  assert.equal(q.length, 1);
  assert.equal(q[0].attempts ?? 0, 0);
  assert.equal(r._acpSteerInflight.has('h1'), false);
  // An outcome from before a conversation reset is ignored.
  r._acpSteerInflight.add('h1');
  r._steerGen++;
  r._onSteerOutcome(root, ['h1'], { clean: true, stopReason: 'end_turn' }, r._steerGen - 1, 'live');
  assert.equal(P.readPendingSteers(root).length, 1, 'stale outcome did not settle it');
});

// ── 6. AcpSession: held steers → one prompt ──────────────────────────────────
await ok('AcpSession: steers held behind a running turn go out as ONE prompt; each caller gets the answer', async () => {
  resetPrompts();
  const root = tmp('steer-bounds-acp-');
  const sess = new AcpSession({
    root, bin: process.execPath,
    spec: { buildArgs: () => [FAKE_AGENT], narrationTitle: 'test', decodeUpdate: decodeAcpUpdateStandard },
    hooks: { emitHook: () => {}, log: () => {} },
  });
  await sess.ensureReady();
  const turn = sess.runTurn('primary work', () => {});
  await sleep(10);
  const held = [sess.steerTracked('first note', 'k1'), sess.steerTracked('second note', 'k2'), sess.steerTracked('third note', 'k3')];
  const res = await Promise.all(held);
  await turn;
  assert.ok(res.every((x) => x.clean && x.stopReason === 'end_turn'));
  const p = prompts();
  assert.equal(p.length, 2, `primary + ONE combined prompt, got ${JSON.stringify(p)}`);
  assert.equal(p[1], 'Messages that arrived while you were busy, oldest first:\n\n1. first note\n\n2. second note\n\n3. third note');
  sess.close();
});

console.log(`steerQueueBounds: ${pass} passed`);
process.exit(0);
