// Regression tests for the harness critique round 1, stream F2 (providers):
//   A8  — a steer / durable steer delivered BETWEEN turns (no runTurn watchdog,
//         prompt requests carry no timeout) is bounded by the idle watchdog, so
//         a hung steer can never keep AcpSession.isBusy() true forever;
//   A13 — provider cancel escalations are bounded below the loop's cancel
//         timeout and scoped to the turn they were started for:
//           * claude-tui: a killed client whose update stream never closes is
//             force-ended (cancelled exit code, busy cleared) instead of hanging,
//             and its late unwind cannot end / clobber the NEXT turn;
//           * copilot-sdk: after an abort that never yields session.idle the
//             session is disposed, so the old turn's late idle cannot complete
//             the next turn early;
//           * cancelBudget arithmetic.
// Offline: fake ACP agent + injected fake claude client / copilot SDK.
// Run after `npm run build`.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AcpSession, decodeAcpUpdateStandard } from '../out/providers/acp/AcpSession.js';
import { CANCELLED_EXIT_CODE, CANCEL_ESCALATION_MS, CANCEL_HEADROOM_MS, CANCEL_MAX_TOTAL_MS, LOOP_CANCEL_TIMEOUT_MS, cancelBudget } from '../out/providers/base/cancel.js';
import { grokCancelSettled, readGrokTurnEndSince, GROK_CANCEL_QUIET_MS } from '../out/providers/grok/tui.js';
import { createRequire } from 'node:module';
import { sendClaudeTuiPrompt, cancelClaudeTui, isClaudeTuiBusy, __setClaudeTuiClientForTest } from '../out/providers/claude/tui.js';
import { sendCopilotSdkPrompt, cancelCopilotSdk, isCopilotSdkBusy, __setCopilotSdkForTest, closeAllCopilotSdkSessions } from '../out/providers/copilot/sdk.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(__dirname, 'fixtures', 'fakeAcpCancelAgent.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms, what) {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (pred()) { return; } await sleep(20); }
  if (!pred()) { throw new Error(`timed out waiting for: ${what}`); }
}
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-cancelscope-')));
const log = () => {};

console.log('provider cancel scope / bounds smoke');

function makeSession(env = {}) {
  const events = [];
  const logs = [];
  const sess = new AcpSession({
    root: TMP, bin: process.execPath, extraEnv: env,
    spec: { buildArgs: () => [FAKE], narrationTitle: 'test', decodeUpdate: decodeAcpUpdateStandard },
    hooks: { emitHook: (name, extra) => events.push({ name, extra }), log: (m) => logs.push(m) },
  });
  return { sess, events, logs };
}

// ── A8 ───────────────────────────────────────────────────────────────────────
await ok('A8: a hung steer between turns is cut by the idle watchdog (isBusy → false), next turn works', async () => {
  process.env.AUTODEV_ACP_IDLE_MS = '400';
  try {
    const { sess, logs } = makeSession();
    await sess.ensureReady();
    const oldPid = sess.pid;
    const p = sess.steerTracked('HANG please');
    assert.ok(p, 'steer handed to the live agent');
    assert.strictEqual(sess.isBusy(), true, 'the steer counts as busy');
    const t0 = Date.now();
    await waitFor(() => !sess.isBusy(), 5000, 'isBusy() false after the idle window');
    const took = Date.now() - t0;
    assert.ok(took >= 300 && took < 4000, `bounded by the idle window (${took} ms)`);
    const res = await p;
    assert.strictEqual(res.clean, false, 'the hung steer resolves as a failure');
    assert.ok(logs.some((l) => /steered prompt idle\/stalled/.test(l)), 'logged');
    const sink = [];
    const r2 = await sess.runTurn('hello again', (t) => sink.push(t));
    assert.strictEqual(r2.clean, true, 'the next turn respawns and completes');
    assert.ok(sess.pid !== oldPid, 'on a fresh agent process');
    sess.close();
  } finally { delete process.env.AUTODEV_ACP_IDLE_MS; }
});

await ok('A8: a steer that keeps producing output / completes is NOT cut', async () => {
  process.env.AUTODEV_ACP_IDLE_MS = '400';
  try {
    const { sess } = makeSession();
    await sess.ensureReady();
    const p = sess.steerTracked('quick echo');
    const res = await p;
    assert.strictEqual(res.clean, true, 'completed steer is clean');
    assert.strictEqual(sess.isBusy(), false);
    // WORK streams every 30 ms (well inside the 400 ms window) — it must survive 1 s.
    const w = sess.steerTracked('WORK forever');
    await sleep(1000);
    assert.strictEqual(sess.isBusy(), true, 'an active steer is not cut while it makes progress');
    assert.strictEqual(await sess.cancelTurn({ graceMs: 1000 }), true, 'and cancels normally');
    await w;
    sess.close();
  } finally { delete process.env.AUTODEV_ACP_IDLE_MS; }
});

// ── A13: budget ──────────────────────────────────────────────────────────────
await ok('A13: cancelBudget — grace + escalation, below the loop timeout by default', async () => {
  const b = cancelBudget(1000, Date.now());
  assert.ok(b.graceLeft() <= 1000 && b.graceLeft() > 900);
  assert.ok(b.left() <= 1000 + CANCEL_ESCALATION_MS && b.left() > 1000 + CANCEL_ESCALATION_MS - 100);
  const past = cancelBudget(10, Date.now() - 60_000);
  assert.strictEqual(past.graceLeft(), 0);
  assert.strictEqual(past.left(), 0);
  assert.strictEqual(past.left(250), 0, 'a minMs floor never pierces the hard cap');
  const soft = cancelBudget(10, Date.now() - 10_000);
  assert.strictEqual(soft.left(250), 250, 'minMs floor honoured inside the hard cap');
});

await ok('round-2 #6: ONE shared constant — every budget ≤ loop timeout − 2 s headroom', async () => {
  assert.strictEqual(CANCEL_MAX_TOTAL_MS + CANCEL_HEADROOM_MS, LOOP_CANCEL_TIMEOUT_MS);
  assert.ok(CANCEL_HEADROOM_MS >= 2000);
  const require = createRequire(import.meta.url);
  const { TaskLoopRunner } = require('../out/taskLoop.js');
  assert.strictEqual(new TaskLoopRunner().cancelTimeoutMs, LOOP_CANCEL_TIMEOUT_MS, 'the loop waits exactly the shared constant');
  const now = Date.now();
  for (const [grace, minTotal] of [[30_000, 0], [60_000, 0], [0, 12_000], [30_000, 12_000], [40_000, 40_000]]) {
    const b = cancelBudget(grace, now, { minTotalMs: minTotal });
    assert.ok(b.graceLeft() <= CANCEL_MAX_TOTAL_MS && b.left() <= CANCEL_MAX_TOTAL_MS && b.left(60_000) <= CANCEL_MAX_TOTAL_MS,
      `grace ${grace} / minTotal ${minTotal}: capped at ${CANCEL_MAX_TOTAL_MS}`);
  }
  assert.ok(cancelBudget(0, now, { minTotalMs: 12_000 }).left() >= 11_900, 'tmux minimum reserved even with grace 0');
  assert.strictEqual(30_000 + CANCEL_ESCALATION_MS, CANCEL_MAX_TOTAL_MS, 'default grace + escalation = the cap');
});

await ok('round-2 #3: ACP cancel stops re-sending session/cancel once a new turn started', async () => {
  const logFile = path.join(TMP, 'acp-methods.log');
  const { sess } = makeSession({ FAKE_ACP_CANCEL_MODE: 'ignore', FAKE_ACP_LOG: logFile });
  const turn = sess.runTurn('WORK', () => {});
  await waitFor(() => sess.isBusy(), 5000, 'busy');
  const t0 = Date.now();
  const pc = sess.cancelTurn({ graceMs: 5000, restart: false });
  await sleep(700);
  sess._turnGen++; // what a new runTurn does (the old one ended)
  const res = await pc;
  assert.strictEqual(res, true, 'the cancelled turn is over');
  assert.ok(Date.now() - t0 < 2000, `stopped waiting promptly (${Date.now() - t0} ms), no escalation`);
  const count = () => fs.readFileSync(logFile, 'utf8').split('\n').filter((l) => l === 'session/cancel').length;
  const n = count();
  await sleep(1200);
  assert.strictEqual(count(), n, 'no session/cancel sent at the new turn');
  assert.ok(sess.isAlive(), 'agent not SIGKILLed under the new turn');
  sess.close();
  await turn;
});

await ok('round-2 #1 / round-3 #3: grok-tui cancel — scrollback ignored; a visible running indicator needs turn_ended', async () => {
  const stale = 'answer text\n\nShift+Tab:mode │ Ctrl+c:cancel';
  const running = '⠧ Waiting for response… 1.5s … [stop]';
  assert.strictEqual(grokCancelSettled({ sessionAlive: true, turnEndedSinceEscape: true, visiblePane: running, paneQuietMs: 0 }), true, 'turn_ended since the Escape → settled, whatever the pane says');
  // round 3 #3: a visible running indicator is never settled by quiet alone — a long silent tool step
  // looks exactly like this; only turn_ended / a gone session settle it (else the cancel kills + resumes).
  assert.strictEqual(grokCancelSettled({ sessionAlive: true, turnEndedSinceEscape: false, visiblePane: stale, paneQuietMs: GROK_CANCEL_QUIET_MS }), false, 'Ctrl+c footer + quiet pane, no turn_ended → NOT settled');
  assert.strictEqual(grokCancelSettled({ sessionAlive: true, turnEndedSinceEscape: false, visiblePane: running, paneQuietMs: 60_000 }), false, 'spinner + a minute of quiet (silent tool step) → NOT settled');
  assert.strictEqual(grokCancelSettled({ sessionAlive: true, turnEndedSinceEscape: true, visiblePane: stale, paneQuietMs: 0 }), true, 'stale footer + turn_ended → settled');
  assert.strictEqual(grokCancelSettled({ sessionAlive: true, turnEndedSinceEscape: false, visiblePane: 'Shift+Tab:mode │ Ctrl+x:shortcuts', paneQuietMs: 0 }), true, 'idle footer in the visible pane → settled');
  assert.strictEqual(grokCancelSettled({ sessionAlive: false, turnEndedSinceEscape: false, visiblePane: '', paneQuietMs: 0 }), true, 'session gone → settled');
  assert.strictEqual(grokCancelSettled({ sessionAlive: true, turnEndedSinceEscape: false, visiblePane: running, paneQuietMs: 300 }), false, 'running indicator + repainting + no turn_ended → still running (only then kill)');

  const ev = path.join(TMP, 'events.jsonl');
  fs.writeFileSync(ev, JSON.stringify({ type: 'turn_ended', outcome: 'completed' }) + '\n'); // a PREVIOUS turn
  const start = fs.statSync(ev).size;
  let r = readGrokTurnEndSince(ev, start);
  assert.strictEqual(r.ended, false, 'an older turn_ended (before the Escape) does not count');
  fs.appendFileSync(ev, JSON.stringify({ type: 'tool_call', name: 'x' }) + '\n');
  r = readGrokTurnEndSince(ev, r.offset);
  assert.strictEqual(r.ended, false);
  fs.appendFileSync(ev, JSON.stringify({ type: 'turn_ended', outcome: 'cancelled' }) + '\n' + '{"type":"partial');
  r = readGrokTurnEndSince(ev, r.offset);
  assert.strictEqual(r.ended, true, 'a cancelled turn_ended after the Escape counts');
  assert.strictEqual(r.offset, fs.statSync(ev).size - '{"type":"partial'.length, 'partial last line left for the next read');
  assert.deepStrictEqual(readGrokTurnEndSince(path.join(TMP, 'missing.jsonl'), 0), { ended: false, offset: 0 }, 'missing file → no');
});

await ok('A13: ACP forced cancel finishes within grace + escalation', async () => {
  const { sess } = makeSession({ FAKE_ACP_CANCEL_MODE: 'ignore' });
  const turn = sess.runTurn('WORK', () => {});
  await waitFor(() => sess.isBusy(), 5000, 'busy');
  await sleep(100);
  const t0 = Date.now();
  const okc = await sess.cancelTurn({ graceMs: 300, restart: false });
  const took = Date.now() - t0;
  assert.strictEqual(okc, true);
  assert.ok(took < 300 + CANCEL_ESCALATION_MS + 500, `bounded (${took} ms)`);
  const res = await turn;
  assert.strictEqual(res.stopReason, 'cancelled');
  sess.close();
});

// ── A13: claude-tui ──────────────────────────────────────────────────────────
function fakeClaudeClient(gate, { endOnInterrupt = false } = {}) {
  const c = {
    sessionId: 'fake-session',
    killed: false,
    raw: { process: {}, kill() { c.killed = true; } },
    interrupted: 0,
    async interruptTurn() { c.interrupted++; if (endOnInterrupt) { gate.resolve(); } },
    send(text) {
      return {
        async *updates() {
          yield { kind: 'update', snapshot: { text: `got ${text.length}\n`, openRequests: [] } };
          await gate.promise; // hangs until released
          yield { kind: 'completed', snapshot: { text: `got ${text.length}\ndone\n`, openRequests: [] } };
        },
      };
    },
  };
  return c;
}

await ok('A13: claude-tui — a hung turn is force-ended within the budget; its late unwind cannot touch the next turn', async () => {
  const root = path.join(TMP, 'claude');
  fs.mkdirSync(root, { recursive: true });
  const prompt = path.join(root, 'prompt.md'); fs.writeFileSync(prompt, 'do the thing');
  const out1 = path.join(root, 'out1'); const exit1 = path.join(root, 'exit');
  const gate1 = deferred();
  const c1 = fakeClaudeClient(gate1);
  __setClaudeTuiClientForTest(root, c1);
  sendClaudeTuiPrompt(root, prompt, undefined, out1, exit1, log);
  await waitFor(() => isClaudeTuiBusy(root) && fs.readFileSync(out1, 'utf8').includes('got'), 5000, 'turn 1 streaming');
  const t0 = Date.now();
  const okc = await cancelClaudeTui(root, log, { graceMs: 200 });
  const took = Date.now() - t0;
  assert.strictEqual(okc, true, 'cancel confirmed');
  assert.ok(took < 200 + CANCEL_ESCALATION_MS + 500, `bounded (${took} ms)`);
  assert.strictEqual(c1.interrupted, 1, 'interrupt was tried first');
  assert.strictEqual(c1.killed, true, 'then the client was killed');
  assert.strictEqual(isClaudeTuiBusy(root), false, 'busy cleared (not stuck ~10 min)');
  assert.strictEqual(fs.readFileSync(exit1, 'utf8').trim(), String(CANCELLED_EXIT_CODE), 'cancelled exit code');

  // Next turn on a fresh client; the SAME exit file path (as the loop uses).
  const gate2 = deferred();
  const c2 = fakeClaudeClient(gate2);
  __setClaudeTuiClientForTest(root, c2);
  sendClaudeTuiPrompt(root, prompt, undefined, path.join(root, 'out2'), exit1, log);
  await waitFor(() => isClaudeTuiBusy(root), 5000, 'turn 2 busy');
  gate1.resolve(); // the abandoned turn 1 unwinds late
  await sleep(150);
  assert.strictEqual(isClaudeTuiBusy(root), true, 'turn 1\'s late end did not clear turn 2\'s busy flag');
  assert.strictEqual(fs.readFileSync(exit1, 'utf8'), '', 'turn 1\'s late end did not write turn 2\'s exit file');
  assert.strictEqual(c2.killed, false, 'turn 1 did not evict turn 2\'s client');
  gate2.resolve();
  await waitFor(() => !isClaudeTuiBusy(root), 5000, 'turn 2 done');
  assert.strictEqual(fs.readFileSync(exit1, 'utf8').trim(), '0', 'turn 2 completes normally');
  __setClaudeTuiClientForTest(root, null);
});

await ok('A13: claude-tui — an interrupt that ends the turn is still the fast path (no kill)', async () => {
  const root = path.join(TMP, 'claude2');
  fs.mkdirSync(root, { recursive: true });
  const prompt = path.join(root, 'prompt.md'); fs.writeFileSync(prompt, 'x');
  const exit = path.join(root, 'exit');
  const gate = deferred();
  const c = fakeClaudeClient(gate, { endOnInterrupt: true });
  __setClaudeTuiClientForTest(root, c);
  sendClaudeTuiPrompt(root, prompt, undefined, path.join(root, 'out'), exit, log);
  await waitFor(() => isClaudeTuiBusy(root), 5000, 'busy');
  await sleep(50);
  assert.strictEqual(await cancelClaudeTui(root, log, { graceMs: 2000 }), true);
  assert.strictEqual(c.killed, false, 'client kept');
  assert.strictEqual(fs.readFileSync(exit, 'utf8').trim(), String(CANCELLED_EXIT_CODE));
  __setClaudeTuiClientForTest(root, null);
});

// ── A13: copilot-sdk ─────────────────────────────────────────────────────────
const fakeSessions = [];
class FakeLocalSession {
  constructor() { this.handlers = new Map(); this.disposed = false; this.aborts = 0; fakeSessions.push(this); }
  on(evt, cb) {
    const set = this.handlers.get(evt) ?? new Set();
    set.add(cb); this.handlers.set(evt, set);
    return () => { set.delete(cb); };
  }
  emit(evt, ev = {}) { for (const cb of [...(this.handlers.get(evt) ?? [])]) { cb({ type: evt, ...ev }); } }
  async send() { /* submitted; completion comes via session.idle */ }
  async abort() { this.aborts++; /* never yields session.idle */ }
  dispose() { this.disposed = true; this.handlers.clear(); }
  respondToPermission() {}
  respondToUserInput() {}
}

await ok('A13: copilot-sdk — abort without session.idle disposes the session; the old idle cannot end the next turn', async () => {
  __setCopilotSdkForTest({ sdk: { LocalSession: FakeLocalSession, createCoreServices: () => ({}) }, auth: { type: 'gh-cli', host: 'x', login: 'test', token: 'not-a-token' } });
  try {
    const root = path.join(TMP, 'copilot');
    fs.mkdirSync(root, { recursive: true });
    const prompt = path.join(root, 'prompt.md'); fs.writeFileSync(prompt, 'p');
    const exit = path.join(root, 'exit');
    sendCopilotSdkPrompt(root, prompt, undefined, path.join(root, 'out1'), exit, log);
    await waitFor(() => fakeSessions.length === 1 && isCopilotSdkBusy(root), 5000, 'turn 1 on session 1');
    await sleep(50);
    const s1 = fakeSessions[0];
    const t0 = Date.now();
    assert.strictEqual(await cancelCopilotSdk(root, log, { graceMs: 200 }), true);
    assert.ok(Date.now() - t0 < 200 + CANCEL_ESCALATION_MS + 500, 'bounded');
    assert.strictEqual(s1.aborts, 1, 'abort tried');
    assert.strictEqual(s1.disposed, true, 'the still-mid-turn session was disposed');
    assert.strictEqual(fs.readFileSync(exit, 'utf8').trim(), String(CANCELLED_EXIT_CODE));

    sendCopilotSdkPrompt(root, prompt, undefined, path.join(root, 'out2'), exit, log);
    await waitFor(() => fakeSessions.length === 2 && isCopilotSdkBusy(root), 5000, 'turn 2 on a FRESH session');
    s1.emit('session.idle'); // the old turn's late idle
    await sleep(100);
    assert.strictEqual(isCopilotSdkBusy(root), true, 'turn 2 not completed by session 1\'s late idle');
    assert.strictEqual(fs.readFileSync(exit, 'utf8'), '', 'exit file untouched');
    fakeSessions[1].emit('session.idle');
    await waitFor(() => !isCopilotSdkBusy(root), 5000, 'turn 2 done');
    assert.strictEqual(fs.readFileSync(exit, 'utf8').trim(), '0');
  } finally {
    closeAllCopilotSdkSessions();
    __setCopilotSdkForTest(null);
  }
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
console.log(`\nproviderCancelScope: ${pass} passed`);
process.exit(0);
