// Offline smoke — provider cancel (harness plan §5.1, P0 item 1).
//
// Covers:
//   - dummy provider: a [dummy:hang] turn runs until cancel(); cancel resolves
//     true, the turn REALLY stops (stdout stops growing), exit file = 130, Stop
//     carries stop_reason:'cancelled', the cancel is recorded in
//     .autodev/dummy-cancelled.jsonl; [dummy:stubborn] ignores it (→ false);
//     cancel with nothing in flight → true.
//   - NodeProcessLauncher.killActive(): kills a real child TREE (shell + a
//     backgrounded grandchild) and resolves once it exited; true when idle.
//   - AcpSession.cancelTurn() against a fake ACP agent that HONOURS session/cancel
//     (ends fast, same process kept) and one that IGNORES it (SIGKILL after the
//     grace, session restarted with a NEW process, usable for the next turn).
//   - a prompt turn is not subject to the 120 s control-request timeout.
//   - every provider in the registry implements cancel.
// Run: node test/providerCancel.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { dummyProvider, DUMMY_CANCEL_LOG } from '../out/providers/dummy/ProviderManager.js';
import { parseDummyLongMarker } from '../out/providers/dummy/commands.js';
import { DispatchRequestFactory } from '../out/providers/base/factories.js';
import { NodeProcessLauncher } from '../out/core/adapters.js';
import { isPidAlive } from '../out/core/killProcessTree.js';
import { AcpSession, decodeAcpUpdateStandard } from '../out/providers/acp/AcpSession.js';
import { CANCELLED_EXIT_CODE } from '../out/providers/base/cancel.js';
import { providerRegistry } from '../out/providers/base/ProviderRegistry.js';
import { PROVIDERS } from '../out/providers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(__dirname, 'fixtures', 'fakeAcpCancelAgent.mjs');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const log = () => {};

console.log('provider cancel smoke');

// ---------------------------------------------------------------------------
// dummy
// ---------------------------------------------------------------------------
function dummyReq(root, text) {
  fs.mkdirSync(path.join(root, '.autodev', 'messages'), { recursive: true });
  const combined = path.join(root, '.autodev', 'messages', 'temp.md');
  fs.writeFileSync(combined, text, 'utf8');
  return DispatchRequestFactory.make({
    root, combinedFile: combined,
    stdoutFile: path.join(root, 'out.log'), exitFile: path.join(root, 'exit.code'),
  });
}

await ok('parseDummyLongMarker: hang / sleep / stubborn markers anywhere in the prompt', async () => {
  assert.deepStrictEqual(parseDummyLongMarker('preamble …\n[dummy:sleep 1500]\nmore'), { mode: 'sleep', ms: 1500 });
  assert.strictEqual(parseDummyLongMarker('do [dummy:hang] now').mode, 'hang');
  assert.strictEqual(parseDummyLongMarker('[DUMMY:stubborn 300]').mode, 'stubborn');
  assert.strictEqual(parseDummyLongMarker('hang a picture'), null, 'plain words never trigger it');
});

await ok('dummy: cancel with nothing in flight resolves true', async () => {
  assert.strictEqual(await dummyProvider.cancel(tmp('autodev-dc0-'), log), true);
});

await ok('dummy: [dummy:hang] runs until cancel; cancel stops it for real and records it', async () => {
  const root = tmp('autodev-dc1-');
  const req = dummyReq(root, 'Task: wait for me [dummy:hang]');
  assert.deepStrictEqual(await dummyProvider.dispatch(req, DispatchRequestFactory.context()), {});
  await sleep(250);
  assert.strictEqual(dummyProvider.isBusy(root), true, 'turn in flight → busy');
  assert.strictEqual(fs.readFileSync(req.exitFile, 'utf8'), '', 'no exit code while running');
  assert.ok(fs.readFileSync(req.stdoutFile, 'utf8').includes('tick'), 'the turn is ticking');

  const t0 = Date.now();
  assert.strictEqual(await dummyProvider.cancel(root, log), true);
  assert.ok(Date.now() - t0 < 1000, 'cancel is prompt');
  assert.strictEqual(dummyProvider.isBusy(root), false);
  assert.strictEqual(fs.readFileSync(req.exitFile, 'utf8').trim(), String(CANCELLED_EXIT_CODE));
  const size = fs.statSync(req.stdoutFile).size;
  await sleep(200);
  assert.strictEqual(fs.statSync(req.stdoutFile).size, size, 'stdout stopped growing → the turn really stopped');

  const rec = fs.readFileSync(path.join(root, '.autodev', DUMMY_CANCEL_LOG), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(rec.length, 1);
  assert.strictEqual(rec[0].mode, 'hang');
  assert.ok(rec[0].ticks > 0);
  const hooks = fs.readFileSync(path.join(root, '.autodev', 'hooks-events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const stop = hooks.find((e) => e.hook_event_name === 'Stop');
  assert.strictEqual(stop?.stop_reason, 'cancelled', 'Stop carries stop_reason:cancelled');
  assert.ok(!hooks.some((e) => e.hook_event_name === 'StopFailure'), 'a cancel is not a failure');
  assert.ok(hooks.some((e) => e.hook_event_name === 'PostToolUseFailure'), 'the open tool is closed');
});

await ok('dummy: [dummy:sleep N] completes normally when not cancelled', async () => {
  const root = tmp('autodev-dc2-');
  const req = dummyReq(root, '[dummy:sleep 150]');
  await dummyProvider.dispatch(req, DispatchRequestFactory.context());
  await sleep(400);
  assert.strictEqual(dummyProvider.isBusy(root), false);
  assert.strictEqual(fs.readFileSync(req.exitFile, 'utf8').trim(), '0');
  assert.ok(!fs.existsSync(path.join(root, '.autodev', DUMMY_CANCEL_LOG)), 'no cancel recorded');
});

await ok('dummy: [dummy:stubborn] ignores cancel → false, then ends on its own', async () => {
  const root = tmp('autodev-dc3-');
  const req = dummyReq(root, '[dummy:stubborn 600]');
  await dummyProvider.dispatch(req, DispatchRequestFactory.context());
  await sleep(60);
  assert.strictEqual(await dummyProvider.cancel(root, log), false);
  assert.strictEqual(dummyProvider.isBusy(root), true, 'still running');
  await sleep(800);
  assert.strictEqual(dummyProvider.isBusy(root), false);
  assert.strictEqual(fs.readFileSync(req.exitFile, 'utf8').trim(), '0');
});

// ---------------------------------------------------------------------------
// NodeProcessLauncher.killActive
// ---------------------------------------------------------------------------
await ok('launcher.killActive: true when nothing was launched', async () => {
  assert.strictEqual(await new NodeProcessLauncher().killActive(), true);
});

if (process.platform !== 'win32') {
  await ok('launcher.killActive: kills the whole tree (shell + grandchild) and waits for exit', async () => {
    const dir = tmp('autodev-lk-');
    const pidFile = path.join(dir, 'grandchild.pid');
    const launcher = new NodeProcessLauncher();
    // The shell backgrounds a grandchild (records its pid) and then waits on a
    // foreground sleep: a shell-only kill would orphan the grandchild.
    launcher.launch(`sleep 30 & echo $! > ${JSON.stringify(pidFile)}; sleep 30`, 'kill-test', dir);
    let gpid = 0;
    for (let i = 0; i < 100 && !gpid; i++) {
      await sleep(20);
      try { gpid = Number(fs.readFileSync(pidFile, 'utf8').trim()) || 0; } catch { /* not yet */ }
    }
    assert.ok(gpid > 1, 'grandchild started');
    const [shellPid] = launcher.activePids;
    assert.ok(shellPid > 1 && isPidAlive(shellPid) && isPidAlive(gpid), 'tree alive before the kill');
    const t0 = Date.now();
    assert.strictEqual(await launcher.killActive(), true);
    assert.ok(Date.now() - t0 < 3000, 'resolves promptly');
    assert.strictEqual(isPidAlive(shellPid), false, 'shell gone');
    assert.strictEqual(isPidAlive(gpid), false, 'grandchild gone (no orphan)');
    assert.deepStrictEqual(launcher.activePids, [], 'no tracked children left');
  });
}

// ---------------------------------------------------------------------------
// AcpSession.cancelTurn against a fake ACP agent
// ---------------------------------------------------------------------------
function makeSession(env) {
  const events = [];
  const logs = [];
  const spec = { buildArgs: () => [FAKE], narrationTitle: 'test', decodeUpdate: decodeAcpUpdateStandard };
  const sess = new AcpSession({
    root: process.cwd(), bin: process.execPath, spec, extraEnv: env,
    hooks: { emitHook: (name, extra) => events.push({ name, extra }), log: (m) => logs.push(m) },
  });
  return { sess, events, logs };
}
/** The turn really runs: its prompt is with the agent (a fixed wait is too short on a busy machine). */
const working = async (sess) => {
  for (let i = 0; i < 1500 && !(sess.isBusy() && sess._inflight.size > 0); i++) { await sleep(20); }
  assert.strictEqual(sess.isBusy(), true);
  assert.ok(sess._inflight.size > 0, 'the prompt was sent');
};
const pidsIn = (f) => { try { return fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(Number); } catch { return []; } };

await ok('AcpSession.cancelTurn: nothing in flight → true', async () => {
  const { sess } = makeSession({});
  assert.strictEqual(await sess.cancelTurn({ graceMs: 100 }), true);
  sess.close();
});

await ok('AcpSession.cancelTurn: agent HONOURS session/cancel → ends fast, process kept', async () => {
  const pidFile = path.join(tmp('autodev-acpc1-'), 'pids');
  const { sess, events } = makeSession({ FAKE_ACP_CANCEL_MODE: 'honour', FAKE_ACP_PIDFILE: pidFile });
  const turn = sess.runTurn('WORK please', () => {});
  await working(sess);
  const pid = sess.pid;
  const t0 = Date.now();
  assert.strictEqual(await sess.cancelTurn({ graceMs: 3000 }), true);
  assert.ok(Date.now() - t0 < 1500, 'honoured cancel does not wait for the grace');
  const res = await turn;
  assert.strictEqual(res.stopReason, 'cancelled');
  assert.ok(!res.forced, 'no SIGKILL needed');
  assert.strictEqual(res.emptyOutput, false, 'a cancel is never reported as an empty turn');
  assert.strictEqual(sess.pid, pid, 'same agent process kept alive');
  assert.deepStrictEqual(pidsIn(pidFile), [pid], 'never respawned');
  const stop = events.find((e) => e.name === 'Stop');
  assert.strictEqual(stop?.extra.stop_reason, 'cancelled');
  assert.ok(!events.some((e) => e.name === 'StopFailure'));
  // usable for the next task
  const next = await sess.runTurn('hello again', () => {});
  assert.strictEqual(next.clean, true);
  assert.strictEqual(next.stopReason, 'end_turn');
  sess.close();
});

await ok('AcpSession.cancelTurn: agent IGNORES session/cancel → SIGKILL after grace + restart, next turn works', async () => {
  const pidFile = path.join(tmp('autodev-acpc2-'), 'pids');
  const { sess, events, logs } = makeSession({ FAKE_ACP_CANCEL_MODE: 'ignore', FAKE_ACP_PIDFILE: pidFile });
  const turn = sess.runTurn('WORK forever', () => {});
  await working(sess);
  const oldPid = sess.pid;
  const t0 = Date.now();
  assert.strictEqual(await sess.cancelTurn({ graceMs: 300 }), true);
  const took = Date.now() - t0;
  assert.ok(took >= 280 && took < 3000, `escalated after the grace (${took} ms)`);
  const res = await turn;
  assert.strictEqual(res.stopReason, 'cancelled');
  assert.strictEqual(res.forced, true, 'reported as a forced cancel, not a crash');
  assert.strictEqual(isPidAlive(oldPid), false, 'the ignoring agent was killed');
  assert.ok(logs.some((l) => /SIGKILL/.test(l)));
  const stop = events.find((e) => e.name === 'Stop');
  assert.strictEqual(stop?.extra.stop_reason, 'cancelled');
  assert.ok(!events.some((e) => e.name === 'StopFailure'), 'forced cancel is not a StopFailure');
  // The session restarts in the background (spawn + session/load).
  for (let i = 0; i < 150 && !(sess.isAlive() && sess.pid !== oldPid && pidsIn(pidFile).length >= 2); i++) { await sleep(20); }
  assert.ok(sess.isAlive() && sess.pid !== oldPid, 'a NEW agent process is running');
  assert.strictEqual(pidsIn(pidFile).length, 2, 'exactly one respawn');
  const next = await sess.runTurn('hello after restart', () => {});
  assert.strictEqual(next.clean, true, 'the restarted session serves the next task');
  sess.close();
});

await ok('AcpSession.cancelGraceMs: default 30 s, env override, 0 allowed', async () => {
  assert.strictEqual(AcpSession.cancelGraceMs(), 30000);
  process.env.AUTODEV_ACP_CANCEL_GRACE_MS = '1234';
  assert.strictEqual(AcpSession.cancelGraceMs(), 1234);
  process.env.AUTODEV_ACP_CANCEL_GRACE_MS = '0';
  assert.strictEqual(AcpSession.cancelGraceMs(), 0);
  delete process.env.AUTODEV_ACP_CANCEL_GRACE_MS;
});

await ok('AcpSession: a prompt turn is NOT cut by the control-request timeout', async () => {
  const { sess } = makeSession({ FAKE_ACP_CANCEL_MODE: 'honour' });
  try {
    await sess.ensureReady(); // the short timeout is for the turn, not for a slow start
    process.env.AUTODEV_ACP_REQUEST_TIMEOUT_MS = '150';
    const turn = sess.runTurn('WORK long', () => {});
    await working(sess);
    await sleep(500); // > the 150 ms request timeout
    assert.strictEqual(sess.isBusy(), true, 'the turn is still running past the control timeout');
    await sess.cancelTurn({ graceMs: 2000 });
    assert.strictEqual((await turn).stopReason, 'cancelled');
  } finally {
    delete process.env.AUTODEV_ACP_REQUEST_TIMEOUT_MS;
    sess.close();
  }
});

// ---------------------------------------------------------------------------
// every registered provider implements cancel (never throws when idle)
// ---------------------------------------------------------------------------
await ok('every registered provider implements cancel(); idle cancel never throws', async () => {
  const root = tmp('autodev-allc-');
  for (const id of Object.keys(PROVIDERS)) {
    const p = providerRegistry.get(id);
    assert.strictEqual(typeof p.cancel, 'function', `${id} implements cancel`);
    const r = await p.cancel(root, log);
    assert.strictEqual(typeof r, 'boolean', `${id}.cancel resolves a boolean`);
  }
});

console.log(`\n${pass} checks passed ✓`);
