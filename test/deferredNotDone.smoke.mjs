// A turn that ends with the task left [~] ("deferred" — the agent says work
// remains) is NOT a completion (1.10.9). Before, the loop fell through to the
// completion path and reported task_done{verified:true} for an unfinished task
// (grok-acp field report: multi-step tasks closed early). Offline, real
// TaskLoopRunner + scripted fake provider.
// Run: node test/deferredNotDone.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import { isolateHome, startFakeLoop } from './fixtures/fakeLoop.mjs';
import { makeTmp } from './_tmp.mjs';


isolateHome();
let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
console.log('deferredNotDone smoke');

const A = 'task-2026-12-20-0000a1';
const B = 'task-2026-12-20-0000b2';

await ok('[~] at turn end → no task_done; the task continues after the other pending task, then completes honestly', async () => {
  let aTurns = 0;
  const L = await startFakeLoop({
    todo: [`- [ ] [${A}] multi step`, `- [ ] [${B}] quick one`],
    behavior: (t) => {
      if (t.label === 'multi step') { aTurns++; if (aTurns === 1) { t.progress(); } else { t.done(); } }
      else { t.done(); }
    },
  });
  try {
    await L.waitFor(() => L.events('task_done', B).length === 1, 20000, 'B done');
    await L.waitFor(() => L.events('task_done', A).length === 1, 20000, 'A done after its continuation');
    const a = L.events('task_done', A)[0].p;
    assert.equal(a.verified, true);
    assert.equal(a.reason, 'agent_done');
    assert.equal(L.events('task_done', A).length, 1, 'exactly one task_done for A (none for the deferred turn)');
    assert.equal(aTurns, 2, 'A was dispatched again after the deferred turn');
    assert.ok(L.logs.some((l) => /not reporting it done/.test(l)), L.logs.join('\n'));
    assert.ok(L.logs.some((l) => /Continuing deferred \[~\] task/.test(l)), 'continued via the retry hook');
    // B ran before A's continuation (other pending tasks first).
    const order = L.turns.filter((t) => !t.reminder).map((t) => t.label);
    assert.deepEqual(order, ['multi step', 'quick one', 'multi step']);
  } finally { await L.stop(); }
});

// ── TODO.md bloat: old [x] lines archived at an idle turn boundary ─────────
const fs = await import('node:fs');
const path = await import('node:path');
const os = await import('node:os');
const todo = await import('../out/todo.js');

await ok('pruneTodoToArchive keepNewest: keeps the newest N [x], never (failed: …) lines', async () => {
  const root = makeTmp('todo-keep-');
  const tp = path.join(root, 'TODO.md');
  const lines = ['# TODO', '', '## Todo'];
  for (let i = 1; i <= 8; i++) { lines.push(`- [x] old ${i}`); }
  lines.push('- [ ] open one', '- [x] 2026-12-20 broke (failed: no_progress)', '');
  fs.writeFileSync(tp, lines.join('\n'));
  assert.equal(todo.pruneTodoToArchive(tp, root, { keepNewest: 8 }), 0, 'nothing beyond the kept count');
  assert.equal(todo.pruneTodoToArchive(tp, root, { keepNewest: 3 }), 5);
  const after = fs.readFileSync(tp, 'utf8');
  for (const n of [6, 7, 8]) { assert.ok(after.includes(`- [x] old ${n}`), `newest kept: ${n}`); }
  for (const n of [1, 2, 3, 4, 5]) { assert.ok(!after.includes(`- [x] old ${n}\n`), `archived: ${n}`); }
  assert.ok(after.includes('- [ ] open one') && after.includes('(failed: no_progress)'));
  const done = fs.readFileSync(path.join(root, 'DONE.md'), 'utf8');
  assert.ok(done.includes('- [x] old 1') && done.includes('- [x] old 5') && !done.includes('old 6'));
});

await ok('loop: > 60 done lines → archived down to the newest 50 between turns', async () => {
  const done = []; for (let i = 1; i <= 75; i++) { done.push(`- [x] finished ${i}`); }
  const C = 'task-2026-12-20-0000c3';
  const L = await startFakeLoop({ todo: [...done, `- [ ] [${C}] new work`], behavior: (t) => t.done() });
  try {
    await L.waitFor(() => L.events('task_done', C).length === 1, 20000, 'C done');
    await L.waitFor(() => L.logs.some((l) => /Archived \d+ old completed task/.test(l)), 10000, 'archive log');
    const left = todo.parseTodo(L.todoPath).filter((t) => t.status === 'done').length;
    assert.ok(left >= 50 && left <= 61, `kept ~50, got ${left}`);
    assert.ok(L.todoText().includes('- [x] finished 75'), 'newest kept');
    assert.ok(!L.todoText().includes('- [x] finished 1\n'), 'oldest archived');
  } finally { await L.stop(); }
});

console.log(`deferredNotDone smoke: ${pass} passed`);
