// G3 — forced "done" is labelled (docs/HARNESS-API-PLAN.md §5 item 4). Offline,
// real TaskLoopRunner + scripted fake provider.
//   • agent marks [x]                → task_done{verified:true,  reason:'agent_done'}
//   • give_up (exit twice, no [x])   → line still forced [x], task_done{verified:false, reason:'forced_done'}
//   • attempt limit (verify gate red, budget 1) → forced [x] + task_done{verified:false, reason:'forced_done'}
//     (that path used to write [x] and report NOTHING)
// Also checks G15: the remind task_checkin carries the task id.
// Run: node test/forcedDoneLabel.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import { isolateHome, startFakeLoop } from './fixtures/fakeLoop.mjs';

isolateHome();
let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
console.log('forcedDoneLabel smoke');

const A = 'task-2026-12-11-0000a1';
const B = 'task-2026-12-11-0000b2';

await ok('agent_done vs give_up forced_done', async () => {
  const L = await startFakeLoop({
    todo: [`- [ ] [${A}] forgetful agent`, `- [ ] [${B}] good agent`],
    // forgetful: every turn (incl. the reminder) exits 0 without ticking the box.
    behavior: (t) => { if (t.label === 'forgetful agent') { t.exit(0); } else { t.done(); } },
  });
  try {
    await L.waitFor(() => L.events('task_done', A).length === 1, 30000, 'A forced done');
    const a = L.events('task_done', A)[0].p;
    assert.equal(a.verified, false);
    assert.equal(a.reason, 'forced_done');
    assert.equal(L.line(A).status, 'done', 'still written [x] (behaviour kept)');
    assert.equal(L.reminders('forgetful agent'), 1, 'one reminder before give_up');
    const checkin = L.events('task_checkin', A);
    assert.equal(checkin.length, 1, 'remind task_checkin carries the task id (G15)');
    await L.waitFor(() => L.events('task_done', B).length === 1, 15000, 'B done');
    const b = L.events('task_done', B)[0].p;
    assert.equal(b.verified, true);
    assert.equal(b.reason, 'agent_done');
  } finally { await L.stop(); }
});

await ok('attempt limit (verify gate exhausted) → forced [x] now reported as task_done{verified:false}', async () => {
  const L = await startFakeLoop({
    todo: [`- [ ] [${A}] never green`],
    files: { '.autodev/control.yml': 'verify: exit 1\nmax_fix_rounds: 0\nmax_mechanical_fixes: 0\n' },
    // The agent defers ([~]) → verify RED → reset to [ ] → re-pick exceeds the budget of 1.
    behavior: (t) => { t.progress(); },
  });
  try {
    await L.waitFor(() => L.events('task_done', A).some((e) => e.p.reason === 'forced_done'), 30000, 'forced done after attempt limit');
    const ev = L.events('task_done', A).find((e) => e.p.reason === 'forced_done').p;
    assert.equal(ev.verified, false);
    assert.equal(ev.reason, 'forced_done');
    assert.equal(ev.task.id, A);
    assert.equal(L.line(A).status, 'done');
    assert.ok(L.logs.some((l) => /force-marking complete/.test(l)), 'took the attempt-limit path');
  } finally { await L.stop(); }
});

console.log(`forcedDoneLabel smoke: ${pass} passed`);
process.exit(0);
