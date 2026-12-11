// Cancel invariant (docs/HARNESS-API-PLAN.md §3.5) — offline, real TaskLoopRunner
// with a scripted fake provider (test/fixtures/fakeLoop.mjs).
//
// Cancels a RUNNING task at four points — during the completion wait, during the
// post-wait provider busy-loop, during a hard_fail backoff, and right after the
// agent wrote [x] — and checks every time that:
//   • the provider was asked to stop the turn (the fake observes the abort),
//   • NO task_done, NO remind, NO verify-gate run (so no git reset/commit) happens,
//   • the line is rewritten `- [x] <date> [id] text (cancelled)`,
//   • task_fail{reason:'cancelled', cancelled:true} is emitted ONCE (no office bound),
//   • the loop keeps running and completes the next task.
// Plus: queued cancel, a provider restoring the tombstoned `[ ]` line is
// re-cancelled, /cancel command, and a LINT over taskLoop.ts: every `await` in the
// @cancel-invariant regions must be followed by an isCancelled()/gone() check.
// Run: node test/cancelInvariant.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolateHome, startFakeLoop, sleep } from './fixtures/fakeLoop.mjs';

isolateHome();
const HERE = path.dirname(fileURLToPath(import.meta.url));

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
console.log('cancelInvariant smoke');

const A = 'task-2026-12-11-a0a0a1';
const B = 'task-2026-12-11-b0b0b2';
const C = 'task-2026-12-11-c0c0c3';
// verify gate ON: every verify run appends a line → proves it never ran for a cancelled task.
const GATE = { '.autodev/control.yml': 'verify: echo run >> verify-runs.log\nmax_fix_rounds: 1\n' };
const verifyRuns = (L) => { try { return fs.readFileSync(path.join(L.root, 'verify-runs.log'), 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } };

function assertCancelled(L, id, label) {
  const line = L.line(id);
  assert.ok(line, `line ${id} still present`);
  assert.equal(line.status, 'done', 'rewritten to [x]');
  assert.match(line.text, /\(cancelled\)$/, `labelled (cancelled): ${line.text}`);
  assert.match(L.todoText(), new RegExp(`- \\[x\\] \\d{4}-\\d{2}-\\d{2} \\[${id}\\] ${label} \\(cancelled\\)`));
  const fails = L.events('task_fail', id);
  assert.equal(fails.length, 1, `exactly one task_fail for ${id}: ${JSON.stringify(L.lifecycle.map((e) => e.type))}`);
  assert.equal(fails[0].p.reason, 'cancelled');
  assert.equal(fails[0].p.cancelled, true);
  assert.equal(L.events('task_done', id).length, 0, 'no task_done for the cancelled task');
  assert.equal(L.reminders(label), 0, 'no remind sent for the cancelled task');
}

async function nextTaskCompletes(L, id, label) {
  await L.waitFor(() => L.events('task_done', id).length === 1, 15000, `${label} done`);
  assert.equal(L.events('task_done', id)[0].p.verified, true);
  assert.equal(L.events('task_done', id)[0].p.reason, 'agent_done');
  assert.equal(L.dispatches(label), 1);
}

// ── 1. during the completion wait ─────────────────────────────────────────────
await ok('cancel during the wait → finalizer, line cancelled, next task runs', async () => {
  const L = await startFakeLoop({
    todo: [`- [ ] [${A}] hang forever`, `- [ ] [${B}] quick one`],
    files: GATE,
    behavior: (t) => { if (t.label === 'quick one') { t.done(); } },
  });
  try {
    await L.waitFor(() => L.runner.currentTaskId === A && L.dispatches('hang forever') === 1, 10000, 'A running');
    await sleep(300);
    const r = await L.runner.cancel(A, { reason: 'cancelled_by_client' });
    assert.equal(r.state, 'cancelling');
    await r.done;
    assert.deepEqual(L.cancels, ['hang forever'], 'provider asked to stop the turn');
    assert.equal(L.turns.find((t) => t.label === 'hang forever').aborted, true, 'fake provider observed the abort');
    assertCancelled(L, A, 'hang forever');
    await nextTaskCompletes(L, B, 'quick one');
    assert.equal(verifyRuns(L), 1, 'verify gate ran only for the completed task');
    assert.equal(L.dispatches('hang forever'), 1, 'cancelled task never re-dispatched');
    const ct = JSON.parse(fs.readFileSync(path.join(L.root, '.autodev', 'current-turn.json'), 'utf8'));
    assert.deepEqual({ task_id: ct.task_id, turn_id: ct.turn_id }, { task_id: null, turn_id: null }, 'current-turn cleared at turn end');
  } finally { await L.stop(); }
});

// ── 2. during the post-wait provider busy-loop ────────────────────────────────
await ok('cancel during the post-wait busy-loop ([x] written, exit file pending) → no task_done', async () => {
  const L = await startFakeLoop({
    todo: [`- [ ] [${A}] slow exit`, `- [ ] [${B}] quick one`],
    files: GATE,
    behavior: (t) => { if (t.label === 'slow exit') { t.doneNoExit(); } else if (t.label === 'quick one') { t.done(); } },
  });
  try {
    await L.waitFor(() => L.line(A)?.status === 'done', 10000, 'A marked [x] by agent');
    await sleep(3500); // wait resolved on [x]; loop now polls the exit file (≤30 s)
    assert.equal(L.events('task_done', A).length, 0, 'still in the busy-loop');
    const r = await L.runner.cancel(A);
    assert.equal(r.state, 'cancelling');
    await r.done;
    assertCancelled(L, A, 'slow exit');
    await nextTaskCompletes(L, B, 'quick one');
    assert.equal(verifyRuns(L), 1, 'no verify-gate run for the cancelled task');
  } finally { await L.stop(); }
});

// ── 3. during a hard_fail backoff ─────────────────────────────────────────────
await ok('cancel during the hard_fail backoff → no retry re-dispatch, no blocked task_fail', async () => {
  const L = await startFakeLoop({
    todo: [`- [ ] [${A}] flaky provider`, `- [ ] [${B}] quick one`],
    behavior: (t) => { if (t.label === 'flaky provider') { t.hardFail(); } else if (t.label === 'quick one') { t.done(); } },
  });
  try {
    await L.waitFor(() => L.logs.some((l) => l.includes('Provider turn failed')), 15000, 'hard_fail backoff started');
    const r = await L.runner.cancel(A);
    assert.equal(r.state, 'cancelling');
    await r.done;
    assertCancelled(L, A, 'flaky provider');
    await nextTaskCompletes(L, B, 'quick one');
    await sleep(2500); // a leaked retry would re-dispatch A here
    assert.equal(L.dispatches('flaky provider'), 1, 'no retry re-dispatch after cancel');
    assert.equal(L.runner._pendingRetry.size, 0, '_pendingRetry cleared');
    assert.equal(L.runner._hardFailAttempts.size, 0, '_hardFailAttempts cleared');
  } finally { await L.stop(); }
});

// ── 4. right after [x] appears ────────────────────────────────────────────────
await ok('cancel right after the agent writes [x] → cancelled, not done', async () => {
  let L;
  L = await startFakeLoop({
    todo: [`- [ ] [${A}] racing done`, `- [ ] [${B}] quick one`],
    files: GATE,
    behavior: (t) => {
      if (t.label === 'racing done') { t.done(); void L.runner.cancel(A); }
      else if (t.label === 'quick one') { t.done(); }
    },
  });
  try {
    await L.waitFor(() => L.events('task_fail', A).length === 1, 15000, 'A finalized');
    assertCancelled(L, A, 'racing done');
    await nextTaskCompletes(L, B, 'quick one');
    assert.equal(verifyRuns(L), 1);
  } finally { await L.stop(); }
});

// ── 5. queued cancel + provider restores the tombstoned line ─────────────────
await ok('queued cancel: never dispatched; a provider-restored [ ] line is re-cancelled', async () => {
  let L;
  let restoredOnce = false;
  L = await startFakeLoop({
    todo: [`- [ ] [${A}] hang forever`, `- [ ] [${B}] never run me`, `- [ ] [${C}] third`],
    behavior: (t) => {
      if (t.label === 'third' && !restoredOnce) {
        // A grok-style rewrite: the agent restores B's old [ ] line, then finishes.
        restoredOnce = true;
        fs.writeFileSync(L.todoPath, L.todoText().replace(/- \[x\] \d{4}-\d{2}-\d{2} \[task-2026-12-11-b0b0b2\] never run me \(cancelled\)/, `- [ ] [${B}] never run me`));
        t.done();
      }
    },
  });
  try {
    await L.waitFor(() => L.runner.currentTaskId === A, 10000, 'A running');
    const q = await L.runner.cancel(B);
    assert.equal(q.state, 'cancelled', 'queued cancel completes at once');
    assertCancelled(L, B, 'never run me');
    assert.ok(fs.existsSync(path.join(L.root, '.autodev', 'harness', 'tombstones.json')), 'tombstone persisted');
    // Office path: /cancel cancels the running task.
    assert.equal(L.runner.command('/cancel'), true);
    await L.waitFor(() => L.events('task_fail', A).length === 1, 10000, 'A cancelled via /cancel');
    assert.equal(L.events('task_fail', A)[0].p.cancel_reason, 'cancelled_by_office');
    await L.waitFor(() => L.events('task_done', C).length === 1, 15000, 'C done');
    await L.waitFor(() => /\[x\] \d{4}-\d{2}-\d{2} \[task-2026-12-11-b0b0b2\] never run me \(cancelled\)/.test(L.todoText()), 10000, 'restored line re-cancelled');
    await sleep(1500);
    assert.equal(L.dispatches('never run me'), 0, 'tombstoned task never dispatched');
    assert.equal(L.events('task_fail', B).length, 1, 're-cancel is silent (one event)');
    const nf = await L.runner.cancel('task-2026-12-11-ffffff');
    assert.equal(nf.state, 'not_found');
    const term = await L.runner.cancel(C);
    assert.equal(term.state, 'terminal', 'a finished task cannot be cancelled');
  } finally { await L.stop(); }
});

// ── 6. lint: every await in the post-dispatch path is followed by a check ────
await ok('lint: each await in the @cancel-invariant regions is followed by isCancelled()/gone()', async () => {
  const src = fs.readFileSync(path.join(HERE, '..', 'src', 'taskLoop.ts'), 'utf8').split('\n');
  let inRegion = false;
  let regions = 0;
  const bad = [];
  const checkedLines = [];
  for (let i = 0; i < src.length; i++) {
    const l = src[i];
    if (l.includes('@cancel-invariant:begin')) { inRegion = true; regions++; continue; }
    if (l.includes('@cancel-invariant:end')) { inRegion = false; continue; }
    if (!inRegion) { continue; }
    const code = l.replace(/\/\/.*$/, '');
    if (!/\bawait\b/.test(code)) { continue; }
    if (l.includes('cancel-ok')) { checkedLines.push(l.trim()); continue; }
    let found = false;
    for (let j = i + 1, seen = 0; j < src.length && seen < 3; j++) {
      const t = src[j].trim();
      if (!t || t.startsWith('//')) { continue; }
      seen++;
      if (/isCancelled\(|gone\(\)/.test(t)) { found = true; break; }
    }
    if (found) { checkedLines.push(l.trim()); } else { bad.push(`taskLoop.ts:${i + 1}: ${l.trim()}`); }
  }
  assert.equal(regions, 2, 'both regions (dispatch→task_done, the completion wait) are marked');
  assert.deepEqual(bad, [], `await without a following cancel check:\n${bad.join('\n')}`);
  // The sites §3.5 names explicitly must all be inside a region and checked.
  const required = [
    'await this._cb!.sendToAi(prompt, task.text, includeProfile, messageFile);',
    'await this._waitForTaskCompletion(todoPath, task, claudeCursor);',
    'await sleep(3_000);',
    'await this._backoffSleep(backoffMs, gone);',
    'await todoWriter.markDone(todoPath, task).catch(() => {});',
    'await this._sleepAbortable(500);',
    'await this._sleepAbortable(2_000);',
  ];
  for (const r of required) {
    assert.ok(checkedLines.some((l) => l.startsWith(r)), `required checked site missing: ${r}`);
  }
  assert.ok(checkedLines.length >= 20, `checked ${checkedLines.length} awaits`);
});

console.log(`cancelInvariant smoke: ${pass} passed`);
process.exit(0);
