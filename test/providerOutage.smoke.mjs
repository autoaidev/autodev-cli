// Provider OUTAGE never ends a task (CLI 1.10.3).
//
// Bug: during an xAI outage grok answered "API error (status 503 Service
// Unavailable) … The model did not respond to this request." for 20+ minutes.
// The loop spent its 10-retry budget (~12 min of backoff), moved the task to
// `## Failed` and idled; nothing resumed when grok came back.
//
// Fix: an outage is classified separately, does not use the retry budget, keeps
// the task [~] and probes (5s → 5 min cap) until the provider answers or the
// ceiling (providerOutageMaxMinutes, default 6 h) passes → `provider_unavailable`.
// Tasks an outage already failed are re-queued once (≤24 h) at loop start / on
// recovery. Time is compressed with AUTODEV_OUTAGE_TIME_SCALE (the loop counts
// the NOMINAL waits against the ceiling). Offline; uses the fake 'dummy' loop.
// Run: node test/providerOutage.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { isolateHome, startFakeLoop, sleep } from './fixtures/fakeLoop.mjs';

isolateHome();
process.env.AUTODEV_OUTAGE_TIME_SCALE = '0.001';
const O = await import('../out/core/providerOutage.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
console.log('providerOutage smoke');

const GROK_503 = 'API error (status 503 Service Unavailable): Service temporarily unavailable. The model did not respond to this request.';
/** A failed turn whose error text is a provider outage (StopFailure + exit 1). */
function outageFail(root, t, text = GROK_503) {
  fs.appendFileSync(t.stdoutFile, `\n[Grok ACP: turn ended error — ${text}]\n`);
  fs.appendFileSync(path.join(root, '.autodev', 'hooks-events.jsonl'), JSON.stringify({
    hook_event_name: 'StopFailure', event_type: 'stop_failure', error: text, timestamp: new Date().toISOString(),
  }) + '\n');
  fs.writeFileSync(t.exitFile, '1\n');
}
const hookLines = (root, name) => fs.readFileSync(path.join(root, '.autodev', 'hooks-events.jsonl'), 'utf8')
  .split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } })
  .filter((e) => e.hook_event_name === name);
const today = new Date().toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
await ok('classifier: outages vs auth vs ordinary failures', async () => {
  for (const s of [
    GROK_503, 'Service unavailable (503) | Retrying (attempt 3/15)', 'API Error: 529 {"type":"overloaded_error"}',
    'HTTP 502 Bad Gateway', 'upstream connect error or disconnect/reset before headers', 'Error: read ECONNRESET',
    'fetch failed', '429 Too Many Requests', 'status code 500 internal server error', 'StopFailure error=server_error',
  ]) { assert.ok(O.isProviderOutageText(s), `outage: ${s}`); }
  for (const s of [
    '', 'boom', 'Not signed in. To authenticate without a browser, run: grok login --device-code',
    'Invalid API key · Please run /login', '401 Unauthorized: xai api key invalid', 'session not found (404)',
  ]) { assert.ok(!O.isProviderOutageText(s), `not outage: ${s}`); }
});

await ok('outage backoff grows 5s → 5 min cap; ceiling default 6 h', async () => {
  assert.deepStrictEqual([1, 2, 3, 4, 5, 6, 7, 20].map(O.outageBackoffCenterMs),
    [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]);
  for (let i = 0; i < 500; i++) { assert.ok(O.outageBackoffMs(9) <= O.OUTAGE_CAP_MS); }
  assert.strictEqual(O.outageCeilingMs(undefined), 6 * 3600_000);
  assert.strictEqual(O.outageCeilingMs(10), 600_000);
  assert.deepStrictEqual(O.providerFamily('grok-acp'), { family: 'grok', label: 'Grok' });
});

await ok('requeue rule: once, ≤24 h, outage reason (legacy only with evidence)', async () => {
  const now = Date.now();
  const st = { failed: {}, requeued: {} };
  const f = { id: 'task-a', text: 'a', reason: 'provider_unavailable', date: today };
  assert.ok(O.shouldRequeueOutageFailure(f, st, now, false));
  assert.ok(!O.shouldRequeueOutageFailure(f, { failed: {}, requeued: { 'task-a': 'x' } }, now, false), 'once only');
  assert.ok(!O.shouldRequeueOutageFailure({ ...f, date: '2020-01-01' }, st, now, false), 'too old');
  assert.ok(!O.shouldRequeueOutageFailure(f, { failed: { 'task-a': new Date(now - 25 * 3600_000).toISOString() }, requeued: {} }, now, false), 'recorded >24h');
  assert.ok(!O.shouldRequeueOutageFailure({ ...f, reason: 'stop_failure' }, st, now, false), 'legacy w/o evidence');
  assert.ok(O.shouldRequeueOutageFailure({ ...f, reason: 'stop_failure' }, st, now, true), 'legacy with evidence');
  assert.ok(!O.shouldRequeueOutageFailure({ ...f, reason: 'no_progress' }, st, now, true), 'not a provider failure');
});

// ---------------------------------------------------------------------------
const A = 'task-2026-12-18-0a0001';
await ok('loop: 503 for >12 simulated minutes — task survives, runs when grok is back, no event flood', async () => {
  let n = 0;
  const L = await startFakeLoop({
    todo: [`- [ ] [${A}] build the thing`],
    settings: { maxProviderRetries: 2 }, // the OLD path would have failed after 2 retries
    behavior: (t) => { if (t.reminder) { t.done(); return; } n++; if (n <= 9) { outageFail(L.root, t); } else { t.done(); } },
  });
  try {
    await L.waitFor(() => L.events('task_done', A).length === 1, 90_000, 'A done after the outage');
    assert.strictEqual(L.events('task_fail', A).length, 0, 'never failed');
    assert.strictEqual(L.dispatches('build the thing'), 10, '9 outage probes + the good turn');
    const mins = Math.max(...L.logs.map((l) => +(l.match(/outage (\d+)m/)?.[1] ?? -1)));
    assert.ok(mins >= 12, `simulated outage outlasted the old 12 min budget (saw ${mins}m)`);
    // Office traffic during the outage: ONE unavailable report (throttled), ONE recovery,
    // ONE task_start, and no per-retry task_progress.
    assert.strictEqual(L.events('provider_unavailable').length, 1, 'one outage report');
    assert.strictEqual(L.events('provider_recovered').length, 1, 'one recovery report');
    assert.strictEqual(L.events('task_start', A).length, 1, 'probes do not re-send task_start');
    assert.strictEqual(L.events('task_progress').filter((e) => e.p?.retrying).length, 0, 'no retry progress spam');
    const u = L.events('provider_unavailable')[0].p;
    assert.strictEqual(u.providerLabel, 'Dummy');
    assert.ok(u.since && u.nextTryAt && u.message.includes('503'), JSON.stringify(u));
    assert.strictEqual(hookLines(L.root, 'provider_unavailable').length, 1, 'one local hook line');
    assert.strictEqual(hookLines(L.root, 'provider_recovered').length, 1);
  } finally { await L.stop(); }
});

const B = 'task-2026-12-18-0b0002';
await ok('loop: a non-outage failure still fails after the retry budget', async () => {
  const L = await startFakeLoop({
    todo: [`- [ ] [${B}] broken`],
    settings: { maxProviderRetries: 1 },
    behavior: (t) => t.hardFail(),
  });
  try {
    await L.waitFor(() => L.events('task_fail', B).length === 1, 30_000, 'B failed');
    assert.strictEqual(L.events('task_fail', B)[0].p.reason, 'stop_failure');
    assert.strictEqual(L.dispatches('broken'), 2, '1 try + 1 retry');
    assert.strictEqual(L.events('provider_unavailable').length, 0);
  } finally { await L.stop(); }
});

const B2 = 'task-2026-12-27-0b0003';
await ok('loop: the SAME failure 3 times in a row fails the task at once, with the provider\'s reason', async () => {
  let n = 0;
  const L = await startFakeLoop({
    todo: [`- [ ] [${B2}] same failure`],
    settings: { maxProviderRetries: 10 },
    // Only the request id differs between the failures: still the same failure.
    behavior: (t) => { n++; outageFail(L.root, t, `backend refused the prompt (request ${1000 + n})`); },
  });
  try {
    await L.waitFor(() => L.events('task_fail', B2).length === 1, 30_000, 'B2 failed');
    assert.strictEqual(L.dispatches('same failure'), 3, 'stopped after 3 identical failures, not 10 retries');
    const err = L.events('task_fail', B2)[0].p.error;
    assert.match(err, /backend refused the prompt \(request \d+\)/, err);
    assert.match(err, /same failure 3 times in a row/, err);
    const progress = L.events('task_progress').filter((e) => e.p?.retrying);
    assert.strictEqual(progress.length, 2);
    assert.match(progress[0].p.note, /retrying \(1\/10\): error — backend refused the prompt/, progress[0].p.note);
    assert.match(progress[0].p.detail, /backend refused the prompt/);
  } finally { await L.stop(); }
});

const C = 'task-2026-12-18-0c0003';
await ok('loop: Stop during the outage wait returns at once and keeps the task', async () => {
  process.env.AUTODEV_OUTAGE_TIME_SCALE = '1'; // a REAL 5 s wait to interrupt
  const L = await startFakeLoop({
    todo: [`- [ ] [${C}] waits`],
    behavior: (t) => outageFail(L.root, t),
  });
  try {
    await L.waitFor(() => L.events('provider_unavailable').length === 1, 20_000, 'waiting');
    await sleep(300);
    const t0 = Date.now();
    await L.stop();
    assert.ok(Date.now() - t0 < 2_000, `stop took ${Date.now() - t0} ms`);
    assert.strictEqual(L.events('task_fail', C).length, 0);
    assert.notStrictEqual(L.line(C)?.status, 'done', 'not failed/done');
  } finally { process.env.AUTODEV_OUTAGE_TIME_SCALE = '0.001'; await L.stop(); }
});

const D = 'task-2026-12-18-0d0004';
let ceilingRoot;
await ok('loop: past the ceiling the task fails as provider_unavailable (not before)', async () => {
  const L = await startFakeLoop({
    todo: [`- [ ] [${D}] never comes back`],
    settings: { providerOutageMaxMinutes: 10, maxProviderRetries: 1 },
    behavior: (t) => outageFail(L.root, t),
  });
  try {
    ceilingRoot = L.root;
    await L.waitFor(() => L.events('task_fail', D).length === 1, 90_000, 'D failed at the ceiling');
    assert.strictEqual(L.events('task_fail', D)[0].p.reason, 'provider_unavailable');
    assert.ok(L.dispatches('never comes back') >= 7, `waited through the outage (${L.dispatches('never comes back')} probes)`);
    assert.match(L.todoText(), new RegExp(`## Failed\\n- \\[x\\] ${today} \\[${D}\\] never comes back \\(failed: provider_unavailable\\)`));
  } finally { await L.stop(); }
});

await ok('re-queue: an outage failure comes back once at loop start (logged); never twice; old/legacy lines stay', async () => {
  const E = 'task-2026-12-18-0e0005';
  const F = 'task-2026-12-18-0f0006';
  const failedLines = () => [
    '## Failed',
    `- [x] ${today} [${D}] never comes back (failed: provider_unavailable)`,
    `- [x] 2020-01-01 [${E}] ancient (failed: provider_unavailable)`,
    `- [x] ${today} [${F}] legacy generic (failed: stop_failure)`,
  ];
  const raw = ['# TODO', '', '## Todo', '', ...failedLines(), ''].join('\n');
  // Seed the ceiling run's requeue state (records D's outage failure time).
  const seeded = async (state) => {
    const L = await startFakeLoop({
      todoRaw: raw, behavior: (t) => t.done(),
      files: { '.autodev/outage-requeue.json': JSON.stringify(state) },
    });
    return L;
  };
  const st0 = JSON.parse(fs.readFileSync(path.join(ceilingRoot, '.autodev', 'outage-requeue.json'), 'utf8'));
  assert.ok(st0.failed[D], 'ceiling failure was recorded');
  const L1 = await seeded(st0);
  let st1;
  try {
    await L1.waitFor(() => L1.events('task_done', D).length === 1, 20_000, 'D re-queued and done');
    assert.strictEqual(L1.logs.filter((l) => l.includes('Re-queued a task that failed during a provider outage')).length, 1, 'one logged re-queue');
    assert.strictEqual(L1.dispatches('ancient'), 0, '>24h stays failed');
    assert.strictEqual(L1.dispatches('legacy generic'), 0, 'legacy reason without outage evidence stays failed');
    st1 = JSON.parse(fs.readFileSync(path.join(L1.root, '.autodev', 'outage-requeue.json'), 'utf8'));
    assert.ok(st1.requeued[D]);
  } finally { await L1.stop(); }
  // Run 2: the same task failed again by an outage → NOT re-queued a second time.
  const L2 = await seeded(st1);
  try {
    await sleep(2_500);
    assert.strictEqual(L2.dispatches('never comes back'), 0, 're-queued once only');
    assert.ok(!L2.logs.some((l) => l.includes('Re-queued')), 'nothing re-queued');
  } finally { await L2.stop(); }
});

console.log(`providerOutage smoke: ${pass} passed`);
process.exit(0);
