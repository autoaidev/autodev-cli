// G15 + G12 + current-turn.json — offline.
//   • stableTaskId / assignTaskId: deterministic 16-hex ids the parser recognises;
//     duplicate texts get distinct ids; a line with an id is left alone.
//   • Loop: id-less TODO lines get their id WRITTEN BACK at dispatch; lifecycle
//     payloads carry it; `.autodev/current-turn.json` is {task_id, turn_id:'t-1'}
//     during the turn and {null,null} after.
//   • G12: WebhookClient's A2A taskId for task_start/done/fail IS the real task id.
// Run: node test/taskIdBackfill.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isolateHome, startFakeLoop } from './fixtures/fakeLoop.mjs';

isolateHome();
const todo = await import('../out/todo.js');
const { WebhookClient } = await import('../out/webhook.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
console.log('taskIdBackfill smoke');

await ok('stableTaskId + assignTaskId', async () => {
  const a0 = todo.stableTaskId('write docs', 0);
  assert.equal(a0, todo.stableTaskId('write docs', 0), 'deterministic');
  assert.notEqual(a0, todo.stableTaskId('write docs', 1), 'duplicate text → distinct id');
  assert.match(a0, /^[a-f0-9]{16}$/);
  assert.equal(todo.isValidTaskId(a0), true);
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'idfill-')), 'TODO.md');
  fs.writeFileSync(p, '## Todo\n- [ ] write docs\n- [~] in flight\n- [ ] [task-2026-12-11-abcdef] has id\n');
  assert.equal(todo.assignTaskId(p, { text: 'write docs', line: 2 }, a0), true);
  assert.equal(todo.assignTaskId(p, { text: 'in flight', line: 3 }, 'b'.repeat(16)), true);
  assert.equal(todo.assignTaskId(p, { text: 'has id', line: 4 }, 'c'.repeat(16)), false, 'existing id kept');
  const parsed = todo.parseTodo(p);
  assert.deepEqual(parsed.map((t) => [t.id, t.status, t.text]), [
    [a0, 'todo', 'write docs'], ['b'.repeat(16), 'in-progress', 'in flight'], ['task-2026-12-11-abcdef', 'todo', 'has id'],
  ]);
});

await ok('loop backfills ids at dispatch; payloads carry them; current-turn.json follows the turn', async () => {
  const seenTurn = [];
  let L;
  L = await startFakeLoop({
    todo: ['- [ ] write docs', '- [ ] write docs'],
    behavior: (t) => {
      const ct = JSON.parse(fs.readFileSync(path.join(L.root, '.autodev', 'current-turn.json'), 'utf8'));
      seenTurn.push({ task_id: ct.task_id, turn_id: ct.turn_id });
      t.done();
    },
  });
  try {
    await L.waitFor(() => L.events('task_done').length === 2, 20000, 'both done');
    const ids = todo.parseTodo(L.todoPath).map((t) => t.id);
    assert.equal(ids.length, 2);
    assert.ok(ids.every((id) => /^[a-f0-9]{16}$/.test(id)), `ids written back: ${ids}`);
    assert.notEqual(ids[0], ids[1]);
    assert.deepEqual(L.events('task_start').map((e) => e.p.task.id), ids, 'task_start carries the id');
    assert.deepEqual(L.events('task_done').map((e) => e.p.task.id), ids, 'task_done carries the id');
    assert.deepEqual(seenTurn, [{ task_id: ids[0], turn_id: 't-1' }, { task_id: ids[1], turn_id: 't-1' }]);
    const after = JSON.parse(fs.readFileSync(path.join(L.root, '.autodev', 'current-turn.json'), 'utf8'));
    assert.deepEqual({ task_id: after.task_id, turn_id: after.turn_id }, { task_id: null, turn_id: null });
  } finally { await L.stop(); }
});

await ok('G12: A2A taskId reuses the real task id', async () => {
  const frames = [];
  const wc = new WebhookClient('wss://office.example/ws', 'KEY', 'ctx');
  wc.setWsSender((f) => { frames.push(f); return true; });
  wc.send('task_start', { task: { text: 'T', id: 'task-2026-12-11-abcdef' } });
  wc.send('task_progress', { total: 1 });
  wc.send('task_done', { task: { text: 'T', id: 'task-2026-12-11-abcdef' } });
  wc.send('task_fail', { task: { text: 'U', id: 'abcdefabcdefabcd' } });
  wc.send('task_start', { task: { text: 'no id' } });
  assert.equal(frames[0].statusUpdate.taskId, 'task-2026-12-11-abcdef');
  assert.equal(frames[1].statusUpdate.taskId, 'task-2026-12-11-abcdef', 'progress rides the same task');
  assert.equal(frames[2].task.id, 'task-2026-12-11-abcdef');
  assert.equal(frames[3].task.id, 'abcdefabcdefabcd');
  assert.match(frames[4].statusUpdate.taskId, /^[0-9a-f-]{36}$/, 'random uuid only without an id');
});

console.log(`taskIdBackfill smoke: ${pass} passed`);
process.exit(0);
