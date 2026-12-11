// G17 / Q2 — failed is terminal: a blocked task's line moves into `## Failed` as
// `- [x] <date> [id] text (failed: <reason>)` so neither pickNextTask, the
// stranded sweep nor autoResetPendingTasks re-claims it after a restart; the
// office still gets task_fail. Plus the pure todo.ts helpers (markCancelled,
// moveTaskToFailed, insertTaskAtHead). Offline.
// Run: node test/failedSection.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isolateHome, startFakeLoop, sleep } from './fixtures/fakeLoop.mjs';

isolateHome();
const todo = await import('../out/todo.js');
const { TaskLoopRunner } = await import('../out/taskLoop.js');
const { NodeFileWatcher } = await import('../out/core/adapters.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
console.log('failedSection smoke');

const A = 'task-2026-12-11-f00001';
const B = 'task-2026-12-11-f00002';
const tmp = (content) => {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'failed-sec-')), 'TODO.md');
  fs.writeFileSync(p, content);
  return p;
};

await ok('moveTaskToFailed: creates ## Failed, [x] + reason, id kept, line removed from Todo', async () => {
  const p = tmp(`## Todo\n- [~] [${A}] broken thing\n- [ ] [${B}] next\n`);
  assert.equal(todo.moveTaskToFailed(p, { id: A, text: 'broken thing', line: 2 }, 'stop_failure'), true);
  const s = fs.readFileSync(p, 'utf8');
  assert.match(s, new RegExp(`## Failed\\n- \\[x\\] \\d{4}-\\d{2}-\\d{2} \\[${A}\\] broken thing \\(failed: stop_failure\\)`));
  assert.ok(s.indexOf(`[${B}] next`) < s.indexOf('## Failed'));
  const t = todo.parseTodo(p).find((x) => x.id === A);
  assert.equal(t.status, 'done');
  assert.equal(todo.pickNextTask(todo.parseTodo(p)).id, B);
  // A second failure appends inside the existing section (before a later heading).
  fs.appendFileSync(p, '\n## Notes\nsome notes\n');
  todo.moveTaskToFailed(p, { id: B, text: 'next', line: 2 }, 'no_progress');
  const s2 = fs.readFileSync(p, 'utf8');
  assert.ok(s2.indexOf(`[${B}] next (failed: no_progress)`) < s2.indexOf('## Notes'), s2);
  assert.equal(todo.parseTodo(p).filter((x) => x.status !== 'done').length, 0);
});

await ok('markCancelled / insertTaskAtHead are idempotent and parser-compatible', async () => {
  const p = tmp(`## Todo\n- [x] 2026-12-01 old\n  - [ ] [${A}] indented task\n- [ ] [${B}] second\n`);
  todo.insertTaskAtHead(p, 'urgent', 'task-2026-12-11-aaaaaa');
  todo.insertTaskAtHead(p, 'urgent', 'task-2026-12-11-aaaaaa');
  const parsed = todo.parseTodo(p);
  assert.equal(parsed.filter((t) => t.id === 'task-2026-12-11-aaaaaa').length, 1);
  assert.equal(todo.pickNextTask(parsed).id, 'task-2026-12-11-aaaaaa');
  // A15: inserted at TOP level, before the open sub-item's parent — never between a parent and its children.
  const lines = fs.readFileSync(p, 'utf8').split('\n');
  assert.equal(lines[1], '- [ ] [task-2026-12-11-aaaaaa] urgent', lines.join('\n'));
  assert.equal(lines[2], '- [x] 2026-12-01 old');
  assert.equal(lines[3], `  - [ ] [${A}] indented task`);
  assert.equal(todo.markCancelled(p, { id: B, text: 'second', line: 0 }), true);
  assert.equal(todo.markCancelled(p, { id: B, text: 'second', line: 0 }), true);
  const b = todo.parseTodo(p).find((t) => t.id === B);
  assert.equal(b.status, 'done');
  assert.equal(b.text, 'second (cancelled)', 'label not doubled');
});

await ok('loop: provider hard-fail (no retries) → ## Failed + task_fail; restart never re-claims it', async () => {
  const L = await startFakeLoop({
    todo: [`- [ ] [${A}] broken provider`, `- [ ] [${B}] fine`],
    settings: { maxProviderRetries: 0, autoResetPendingTasks: true },
    behavior: (t) => { if (t.label === 'broken provider') { t.hardFail(); } else { t.done(); } },
  });
  let root;
  try {
    root = L.root;
    await L.waitFor(() => L.events('task_fail', A).length === 1, 20000, 'A failed');
    assert.equal(L.events('task_fail', A)[0].p.reason, 'stop_failure');
    assert.match(L.todoText(), new RegExp(`## Failed\\n- \\[x\\] \\d{4}-\\d{2}-\\d{2} \\[${A}\\] broken provider \\(failed: stop_failure\\)`));
    await L.waitFor(() => L.events('task_done', B).length === 1, 15000, 'B done');
    assert.equal(L.events('task_done', A).length, 0, 'never reported done');
  } finally { await L.stop(); }

  // Restart on the same workspace (autoResetPendingTasks on): nothing to re-claim.
  const r2 = new TaskLoopRunner();
  const dispatched = [];
  const started = r2.start({
    workspaceRoot: root, fileWatcher: new NodeFileWatcher(), log: () => {}, onStatusChange: () => {},
    getActiveProvider: () => 'dummy', sendToAi: async (_p, label) => { dispatched.push(label); },
  });
  await sleep(2500);
  r2.stop();
  await Promise.race([started, sleep(5000)]);
  assert.deepEqual(dispatched, [], 'the failed task is not re-claimed at restart');
});

console.log(`failedSection smoke: ${pass} passed`);
process.exit(0);
