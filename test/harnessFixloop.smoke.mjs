// Harness critique round 1, stream F1 — regression locks (offline; real
// TaskLoopRunner + scripted fake provider from test/fixtures/fakeLoop.mjs).
//   A1  signed out: the loop waits with the task kept and runs it after a sign-in
//   A2  stable ids are salted per workspace (.autodev/harness/id-salt)
//   B1  no startup id write-back; the id the registry adopted in memory is the one written at dispatch
//   A3  duplicate cancelled ids; an un-rewritable tombstoned line never spins / is never forced done
//   A4  cancel landing during sendToAi is re-sent; unconfirmed cancel keeps the next task waiting;
//       provider.cancel()=false falls back to launcher.killActive(); the SDK wires its launcher
//   A5  CRLF TODO.md helpers; a failed id write-back dispatches the task without an id
//   A6  tombstone prune at start; re-added cancelled text gets a fresh id; un-check re-queue rule
//   A7  AUTODEV_HARNESS_ENGINE=0 → no write-back, no ## Failed, random A2A task ids
//   A9  ## Failed lines are not archived / not "all tasks done"; cancelled lines archived, not counted
//   A10 a queued-cancel task_fail does not end the running task's A2A id
//   A11 interrupt during a hard-fail backoff: the old wait never runs its cleanup again
//   A12 interrupt whose cancel was not confirmed → the steer goes through the queue path
//   A14 a queued registry task whose line is gone is closed (cancelled) after the grace
//   A15 ## Failed move keeps detail lines; text lookup prefers the open line
//   A16 no id write-back while the previous CLI turn still runs
//   A18 a throwing engine turn hook never breaks the loop
//   B2  registry: one message copy, 8 KB persisted cap, usage-only events do not arm a write
// Run: node test/harnessFixloop.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { isolateHome, startFakeLoop, sleep, waitFor } from './fixtures/fakeLoop.mjs';

isolateHome();
const require = createRequire(import.meta.url);
const todo = await import('../out/todo.js');
const { WebhookClient } = await import('../out/webhook.js');
const { TaskRegistry } = await import('../out/harness/registry.js');
const { TaskLoopRunner } = await import('../out/taskLoop.js');
const { providerRegistry } = await import('../out/providers/base/ProviderRegistry.js');

let pass = 0;
const ok = async (name, fn) => { if (process.env.ONLY && !name.startsWith(process.env.ONLY)) { return; } await fn(); console.log('  ✓', name); pass++; };
console.log('harnessFixloop smoke');

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fixloop-'));
const tmpTodo = (content) => { const p = path.join(tmpDir(), 'TODO.md'); fs.writeFileSync(p, content); return p; };
const hookLine = (root, obj) => fs.appendFileSync(path.join(root, '.autodev', 'hooks-events.jsonl'), JSON.stringify({ ...obj, timestamp: new Date().toISOString() }) + '\n');
const ID = (n) => `task-2026-12-11-${String(n).padStart(6, '0').replace(/[^a-f0-9]/g, 'a')}`;

// ── A1 ────────────────────────────────────────────────────────────────────────
// A missing login is nobody's failure: the loop waits for a sign-in with the task kept
// (it used to flag it blocked + task_fail), then runs it by itself.
await ok('A1: signed out → the loop waits, the task stays open, and it runs after a sign-in', async () => {
  const A = ID(1101); const B = ID(1102);
  let signedIn = false;
  let L;
  L = await startFakeLoop({
    todo: [`- [ ] [${A}] needs auth`, `- [ ] [${B}] other work`],
    settings: { maxProviderRetries: 3 },
    provider: 'grok-cli',
    behavior: (t) => {
      if (t.label === 'needs auth' && !signedIn) {
        hookLine(L.root, { hook_event_name: 'reauth_required', event_type: 'reauth_required' });
        t.exit(1);
      } else { t.done(); }
    },
  });
  try {
    await L.waitFor(() => L.events('reauth_required').length === 1, 20000, 'signed out');
    await L.waitFor(() => L.runner.state === 'paused', 5000, 'paused');
    assert.equal(L.events('task_fail').length, 0);
    assert.equal(L.line(A).status, 'todo', 'back to [ ]');
    assert.ok(!L.todoText().includes('## Failed'));
    assert.ok(!fs.readFileSync(path.join(L.root, '.autodev', 'hooks-events.jsonl'), 'utf8').includes('StopFailure'));
    await sleep(2500);
    assert.equal(L.dispatches('other work'), 0, 'the next task would fail the same way');
    signedIn = true;
    const dir = path.join(process.env.HOME, '.grok');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ x: { key: 'k' } })); // signed in by hand
    await L.waitFor(() => L.events('task_done', A).length === 1 && L.events('task_done', B).length === 1, 20000, 'both done');
    assert.equal(L.dispatches('needs auth'), 2);
    assert.match(fs.readFileSync(path.join(L.root, '.autodev', 'hooks-events.jsonl'), 'utf8'), /login_restored/);
  } finally { await L.stop(); }
});

await ok('A1b: a run that must end fails the task instead of waiting', async () => {
  const A = ID(1103);
  let L;
  L = await startFakeLoop({
    todo: [`- [ ] [${A}] needs auth`], settings: { maxProviderRetries: 3 },
    behavior: (t) => {
      L.runner.failWhenSignedOut = true;
      hookLine(L.root, { hook_event_name: 'reauth_required', event_type: 'reauth_required' });
      t.exit(1);
    },
  });
  try {
    await L.waitFor(() => L.events('task_fail', A).length === 1, 20000, 'A failed');
    assert.equal(L.events('task_fail', A)[0].p.reason, 'reauth_required');
    assert.equal(L.events('task_progress').filter((e) => e.p.retrying).length, 0, 'never retried');
    assert.equal(L.line(A).status, 'in-progress', 'stays [~], never ## Failed');
  } finally { await L.stop(); }
});

// ── A7 ────────────────────────────────────────────────────────────────────────
await ok('A7: AUTODEV_HARNESS_ENGINE=0 → no id write-back, blocked [~] instead of ## Failed, random A2A ids', async () => {
  const B = ID(7702);
  process.env.AUTODEV_HARNESS_ENGINE = '0';
  try {
    const L = await startFakeLoop({
      todo: ['- [ ] plain line without id', `- [ ] [${B}] breaks`],
      settings: { maxProviderRetries: 0 },
      behavior: (t) => { if (t.label === 'breaks') { t.hardFail(); } else { t.done(); } },
    });
    try {
      await L.waitFor(() => L.events('task_fail', B).length === 1, 20000, 'B failed');
      assert.equal(L.runner.harness, null, 'no engine');
      const plain = todo.parseTodo(L.todoPath).find((t) => t.text === 'plain line without id');
      assert.equal(plain.status, 'done');
      assert.equal(plain.id, undefined, 'no id written back');
      assert.equal(L.events('task_done')[0].p.task.id, undefined);
      assert.equal(L.line(B).status, 'in-progress', 'pre-1.5 blocked [~]');
      assert.ok(!L.todoText().includes('## Failed'));
      assert.ok(!fs.existsSync(path.join(L.root, '.autodev', 'harness', 'id-salt')), 'no salt needed');
    } finally { await L.stop(); }
    const frames = [];
    const wc = new WebhookClient('wss://office.example/ws', 'KEY', 'ctx');
    wc.setWsSender((f) => { frames.push(f); return true; });
    wc.send('task_start', { task: { text: 'T', id: B } });
    wc.send('task_done', { task: { text: 'T', id: B } });
    assert.notEqual(frames[0].statusUpdate.taskId, B, 'random A2A id with the kill switch');
    assert.equal(frames[1].task.id, frames[0].statusUpdate.taskId, 'done closes the same A2A task');
  } finally { delete process.env.AUTODEV_HARNESS_ENGINE; }
});

// ── A2 + B1 ───────────────────────────────────────────────────────────────────
await ok('A2+B1: salted ids differ per workspace; startup adoption is in memory; dispatch writes the adopted id', async () => {
  let release = false;
  const mk = () => startFakeLoop({
    todo: [`- [ ] [${ID(2201)}] hold`, '- [ ] same text everywhere'],
    behavior: async (t) => { if (t.label === 'hold') { while (!release) { await sleep(20); } } t.done(); },
  });
  const L1 = await mk(); const L2 = await mk();
  try {
    await waitFor(() => !!L1.runner.harness && !!L2.runner.harness && L1.dispatches('hold') === 1 && L2.dispatches('hold') === 1, 15000, 'both holding');
    const expected = [];
    for (const L of [L1, L2]) {
      const lines = todo.parseTodo(L.todoPath);
      const same = lines.find((t) => t.text === 'same text everywhere');
      assert.equal(same.id, undefined, 'B1: no startup write-back');
      const salt = fs.readFileSync(path.join(L.root, '.autodev', 'harness', 'id-salt'), 'utf8').trim();
      assert.match(salt, /^[a-f0-9]{32}$/);
      assert.equal(todo.stableIdSalt(L.root), salt);
      const id = todo.stableIdForLine(lines, same, { salt });
      assert.equal(L.runner.harness.registry.get(id)?.state, 'queued', 'adopted in memory under the salted id');
      expected.push(id);
    }
    assert.notEqual(expected[0], expected[1], 'same text, two workspaces → two ids');
    release = true;
    for (const [i, L] of [L1, L2].entries()) {
      await L.waitFor(() => L.events('task_done').length === 2, 15000, 'both done');
      const id = todo.parseTodo(L.todoPath).find((t) => t.text === 'same text everywhere').id;
      assert.equal(id, expected[i], 'dispatch wrote the id the registry adopted');
      assert.equal(L.runner.harness.registry.get(id).state, 'succeeded');
      assert.deepEqual(fs.readdirSync(L.root).filter((f) => f.endsWith('.tmp')), [], 'atomic writes leave no tmp files');
    }
    assert.notEqual(todo.stableTaskId('x', 0, 'a'.repeat(32)), todo.stableTaskId('x', 0, 'b'.repeat(32)));
    assert.equal(todo.stableTaskId('x', 0), todo.stableTaskId('x', 0, ''), 'unsalted form unchanged');
  } finally { release = true; await L1.stop(); await L2.stop(); }
});

// ── A3 ────────────────────────────────────────────────────────────────────────
await ok('A3: markCancelled rewrites every open line with the id', async () => {
  const X = ID(3301);
  const p = tmpTodo(`## Todo\n- [ ] [${X}] dup\n- [ ] other\n- [~] [${X}] dup\n`);
  assert.equal(todo.markCancelled(p, { id: X, text: 'dup', line: 2 }), true);
  const xs = todo.parseTodo(p).filter((t) => t.id === X);
  assert.equal(xs.length, 2);
  assert.ok(xs.every((t) => t.status === 'done' && t.text === 'dup (cancelled)'), JSON.stringify(xs));
});

await ok('A3: a tombstoned line the loop cannot rewrite is never dispatched, never forced done, no spin', async () => {
  const X = ID(3302);
  // Simulate a locked TODO.md (Windows file lock): every cancel rewrite fails.
  const { todoWriter } = require('../out/todoWriteManager.js');
  const orig = todoWriter.markCancelled;
  todoWriter.markCancelled = async () => { throw new Error('EBUSY: locked'); };
  let L;
  try {
    L = await startFakeLoop({
      todo: [`- [ ] [${X}] cancelled before`],
      files: { '.autodev/harness/tombstones.json': JSON.stringify([{ id: X, reason: 'cancelled_by_client', at: '' }]) },
      behavior: (t) => t.done(),
    });
    await sleep(3000);
    assert.equal(L.turns.length, 0, 'never dispatched');
    assert.equal(L.events('task_done').length, 0, 'never force-marked done');
    assert.equal(L.runner._iterations, 0, 'no attempt bookkeeping for it');
    assert.equal(L.line(X).status, 'todo', 'the rewrite really failed');
    const reapply = L.logs.filter((l) => l.includes('Re-applying cancellation')).length;
    assert.ok(reapply >= 1 && reapply <= 8, `bounded re-apply attempts (no spin): ${reapply}`);
  } finally {
    todoWriter.markCancelled = orig;
    if (L) { await L.stop(); }
  }
});

// ── A4 ────────────────────────────────────────────────────────────────────────
await ok('A4: a cancel that lands while sendToAi is starting the turn stops the turn once it exists', async () => {
  const A = ID(4401); const B = ID(4402);
  const L = await startFakeLoop({
    todo: [`- [ ] [${A}] slow start`, `- [ ] [${B}] after it`],
    sendDelayMs: 600,
    behavior: (t) => { if (t.label === 'after it') { t.done(); } },
  });
  try {
    await L.waitFor(() => L.runner.currentTaskId === A, 10000, 'A picked');
    assert.equal(L.turns.length, 0, 'turn not started yet');
    const r = await L.runner.cancel(A);
    assert.equal(r.state, 'cancelling');
    await r.done;
    const turn = L.turns.find((t) => t.label === 'slow start');
    assert.ok(turn, 'the turn did start');
    assert.equal(turn.aborted, true, 'the started turn was stopped by the second cancel');
    assert.deepEqual(L.cancels, [null, 'slow start']);
    assert.equal(L.line(A).text, 'slow start (cancelled)');
    await L.waitFor(() => L.events('task_done', B).length === 1, 15000, 'B done');
  } finally { await L.stop(); }
});

await ok('A4: unconfirmed cancel → exit file not unblocked, the next task waits for the old CLI', async () => {
  const A = ID(4403); const B = ID(4404);
  const L = await startFakeLoop({
    todo: [`- [ ] [${A}] unstoppable`, `- [ ] [${B}] next one`],
    cancelResult: false,
    behavior: (t) => { if (t.label !== 'unstoppable') { t.done(); } },
  });
  try {
    await L.waitFor(() => L.runner.currentTaskId === A && L.dispatches('unstoppable') === 1, 10000, 'A running');
    const r = await L.runner.cancel(A);
    await r.done;
    assert.equal(L.line(A).text, 'unstoppable (cancelled)');
    const turnA = L.turns.find((t) => t.label === 'unstoppable');
    await sleep(2000);
    assert.equal(fs.readFileSync(turnA.exitFile, 'utf8'), '', 'exit file NOT written while the CLI may still run');
    assert.equal(L.turns.filter((t) => t.label === 'next one').length, 0, 'B not sent onto the still-running CLI');
    fs.writeFileSync(turnA.exitFile, '130\n'); // the old CLI finally exits
    await L.waitFor(() => L.events('task_done', B).length === 1, 30000, 'B done after the old CLI exited');
  } finally { await L.stop(); }
});

await ok('A4: provider.cancel()=false falls back to launcher.killActive(); the SDK passes its launcher', async () => {
  const r = new TaskLoopRunner();
  r._workspaceRoot = tmpDir();
  let kills = 0;
  r._cb = { log: () => {}, getActiveProvider: () => 'dummy', launcher: { launch() {}, killActive: async () => { kills++; return true; } } };
  assert.ok(providerRegistry.has('dummy'));
  const dummy = providerRegistry.get('dummy');
  const orig = dummy.cancel;
  try {
    dummy.cancel = async () => false;
    assert.equal(await r._cancelProviderTurn(), true, 'confirmed by the launcher kill');
    assert.equal(kills, 1);
    r._cb.launcher = undefined;
    assert.equal(await r._cancelProviderTurn(), false, 'nothing could confirm it');
  } finally { dummy.cancel = orig; }
  const sdkSrc = fs.readFileSync(new URL('../out/sdk/index.js', import.meta.url), 'utf8');
  assert.match(sdkSrc, /\blauncher,\s*\n?\s*sendToAi/, 'LoopApi passes `launcher` in its callbacks');
});

// ── A5 ────────────────────────────────────────────────────────────────────────
await ok('A5: CRLF TODO.md — id write-back / cancel / ## Failed / insert keep CRLF', async () => {
  const a = 'a'.repeat(16);
  const p = tmpTodo('## Todo\r\n- [ ] first\r\n- [ ] second\r\n- [ ] third\r\n');
  assert.equal(todo.assignTaskId(p, { text: 'first', line: 2 }, a), true);
  assert.equal(fs.readFileSync(p, 'utf8'), `## Todo\r\n- [ ] [${a}] first\r\n- [ ] second\r\n- [ ] third\r\n`);
  assert.equal(todo.markCancelled(p, { id: a, text: 'first', line: 2 }), true);
  assert.equal(todo.moveTaskToFailed(p, { text: 'second', line: 3 }, 'boom'), true);
  todo.insertTaskAtHead(p, 'urgent', 'task-2026-12-11-cccccc');
  const raw = fs.readFileSync(p, 'utf8');
  const lines = raw.split('\n');
  assert.equal(lines.pop(), '', 'trailing newline');
  assert.ok(lines.every((l) => l.endsWith('\r')), JSON.stringify(raw));
  const parsed = todo.parseTodo(p);
  assert.equal(parsed.find((t) => t.id === a).text, 'first (cancelled)');
  assert.equal(parsed.find((t) => t.text.startsWith('second')).text, 'second (failed: boom)');
  assert.equal(todo.pickNextTask(parsed).id, 'task-2026-12-11-cccccc');
});

await ok('A5: a failed id write-back dispatches the task WITHOUT an id (no in-memory-only id)', async () => {
  const r = new TaskLoopRunner();
  r._workspaceRoot = tmpDir();
  r._cb = { log: () => {} };
  // The line is gone (closed under us) → null: skip it this iteration.
  const t = { status: 'todo', text: 'x', line: 1 };
  assert.equal(await r._ensureTaskId(path.join(r._workspaceRoot, 'missing-TODO.md'), t, [t]), null);
  // The line is still open but the write fails (locked file) → dispatched WITHOUT an id.
  const p = path.join(r._workspaceRoot, 'TODO.md');
  fs.writeFileSync(p, '- [ ] x\n');
  const { todoWriter } = require('../out/todoWriteManager.js');
  const orig = todoWriter.assignId;
  todoWriter.assignId = async () => false;
  try {
    const [line] = todo.parseTodo(p);
    const out = await r._ensureTaskId(p, line, [line]);
    assert.equal(out.id, undefined);
    assert.equal(out.text, 'x');
  } finally { todoWriter.assignId = orig; }
});

// ── A6 ────────────────────────────────────────────────────────────────────────
await ok('A6: re-queue rule — an un-checked (cancelled) line gets a fresh id, an un-checked (failed) line keeps its id', async () => {
  const X = ID(6601); const Y = ID(6602); const W = ID(6603);
  const p = tmpTodo([
    `- [ ] 2026-12-01 [${X}] redo this (cancelled)`,
    `- [ ] [${Y}] fix it (failed: stop_failure)`,
    '- [ ] no id here (cancelled)',
    `- [x] 2026-12-01 [${W}] stays cancelled (cancelled)`,
    '',
  ].join('\n'));
  // Evidence: the dated form always; for the undated failed line the caller says it knows Y failed.
  const accept = (c) => c.dated || (c.kind === 'failed' && c.id === Y);
  const res = todo.requeueUncheckedTerminalLines(p, { mintId: () => 'task-2026-12-11-ffffff', accept });
  assert.deepEqual(res.map((r) => [r.kind, r.oldId, r.id, r.text]), [
    ['cancelled', X, 'task-2026-12-11-ffffff', 'redo this'],
    ['failed', Y, Y, 'fix it'],
  ]);
  const parsed = todo.parseTodo(p);
  assert.deepEqual(parsed.map((t) => [t.id, t.status, t.text]), [
    ['task-2026-12-11-ffffff', 'todo', 'redo this'],
    [Y, 'todo', 'fix it'],
    [undefined, 'todo', 'no id here (cancelled)'],
    [W, 'done', 'stays cancelled (cancelled)'],
  ]);
  assert.deepEqual(todo.requeueUncheckedTerminalLines(p, { accept }), [], 'idempotent');
});

await ok('A6: loop — un-checking a cancelled line re-queues it (fresh id) and runs it', async () => {
  const A = ID(6611); const X = ID(6612);
  let release = false;
  const L = await startFakeLoop({
    todo: [`- [ ] [${A}] hold the loop`, `- [ ] [${X}] run me later`],
    behavior: async (t) => { if (t.label === 'hold the loop') { while (!release) { await sleep(20); } } t.done(); },
  });
  try {
    await L.waitFor(() => L.dispatches('hold the loop') === 1, 10000, 'A running');
    const r = await L.runner.cancel(X);
    assert.equal(r.state, 'cancelled');
    assert.equal(L.line(X).text, 'run me later (cancelled)');
    // The user flips [x] back to [ ] (the date and label stay).
    fs.writeFileSync(L.todoPath, L.todoText().replace(/- \[x\] (\d{4}-\d{2}-\d{2} \[)/, '- [ ] $1'));
    release = true;
    await L.waitFor(() => L.events('task_done').some((e) => e.p.task.text === 'run me later'), 15000, 're-queued task done');
    const done = L.events('task_done').find((e) => e.p.task.text === 'run me later');
    assert.ok(done.p.task.id && done.p.task.id !== X, `fresh id: ${done.p.task.id}`);
    assert.equal(L.runner.isCancelled(X), false, 'the old tombstone went with the line');
  } finally { release = true; await L.stop(); }
});

await ok('A6: a re-added cancelled text gets a fresh stable id (not the tombstoned one) and runs', async () => {
  let first = true;
  const L = await startFakeLoop({
    todo: ['- [ ] redo plain'],
    behavior: (t) => { if (first) { first = false; return; } t.done(); },
  });
  try {
    await L.waitFor(() => !!L.runner.currentTaskId && L.dispatches('redo plain') === 1, 10000, 'running');
    const S = L.runner.currentTaskId;
    await (await L.runner.cancel(S)).done;
    assert.equal(L.line(S).text, 'redo plain (cancelled)');
    // The user deletes the cancelled line and adds the same text again.
    fs.writeFileSync(L.todoPath, L.todoText().split('\n').filter((l) => !l.includes(S)).concat(['- [ ] redo plain', '']).join('\n'));
    await L.waitFor(() => L.events('task_done').length === 1, 15000, 're-added task done');
    const id = L.events('task_done')[0].p.task.id;
    assert.ok(id && id !== S, `fresh id ${id} (tombstoned ${S})`);
  } finally { await L.stop(); }
});

await ok('A6: tombstones whose id is no longer in TODO.md are pruned at start', async () => {
  const KEEP = ID(6621); const GONE = ID(6622);
  const L = await startFakeLoop({
    todo: [`- [x] 2026-12-01 [${KEEP}] kept (cancelled)`],
    files: { '.autodev/harness/tombstones.json': JSON.stringify([{ id: KEEP, reason: 'x', at: '' }, { id: GONE, reason: 'x', at: '' }]) },
    behavior: (t) => t.done(),
  });
  try {
    await waitFor(() => !!L.runner.harness, 10000, 'started');
    const ids = JSON.parse(fs.readFileSync(path.join(L.root, '.autodev', 'harness', 'tombstones.json'), 'utf8')).map((t) => t.id);
    assert.deepEqual(ids, [KEEP]);
  } finally { await L.stop(); }
});

// ── A9 ────────────────────────────────────────────────────────────────────────
await ok('A9: prune keeps ## Failed lines, archives cancelled ones without counting them', async () => {
  const dir = tmpDir();
  const p = path.join(dir, 'TODO.md');
  fs.writeFileSync(p, [
    '## Todo', '- [x] 2026-12-01 [task-2026-12-01-aaaaaa] really done', '- [x] 2026-12-01 [task-2026-12-01-bbbbbb] dropped (cancelled)',
    '- [ ] open', '', '## Failed', '- [x] 2026-12-01 [task-2026-12-01-cccccc] broke (failed: stop_failure)', '  why it broke', '',
  ].join('\n'));
  assert.equal(todo.pruneTodoToArchive(p, dir), 1, 'only completed work is counted');
  const kept = fs.readFileSync(p, 'utf8');
  assert.ok(kept.includes('broke (failed: stop_failure)') && kept.includes('  why it broke'), kept);
  assert.ok(!kept.includes('really done') && !kept.includes('dropped (cancelled)'), kept);
  const done = fs.readFileSync(path.join(dir, 'DONE.md'), 'utf8');
  assert.ok(done.includes('really done') && done.includes('dropped (cancelled)') && !done.includes('broke'));
});

await ok('A9 / round 2 #2: a task in ## Failed never blocks idle — all_tasks_done + agent_idle carry needs_attention', async () => {
  const F = ID(9901);
  const L = await startFakeLoop({
    todo: [`- [ ] [${F}] only task breaks`], settings: { maxProviderRetries: 0 }, behavior: (t) => t.hardFail(),
  });
  try {
    await L.waitFor(() => L.events('task_fail', F).length === 1, 20000, 'failed');
    assert.ok(L.todoText().includes('## Failed'));
    await L.waitFor(() => L.events('all_tasks_done').length === 1, 10000, 'all_tasks_done fires');
    assert.equal(L.events('all_tasks_done')[0].p.needs_attention, 1);
    assert.equal(L.events('agent_idle')[0].p.needs_attention, 1);
    await sleep(2500);
    assert.equal(L.events('all_tasks_done').length, 1, 'once, not every interval');
    assert.ok(!L.logs.some((l) => l.includes('No pending tasks — waiting')), 'no idle-poll spam');
    assert.ok(L.todoText().includes(`[${F}] only task breaks (failed:`), 'still not archived');
  } finally { await L.stop(); }
});

await ok('round 2 #2: a clean all-done frame carries no needs_attention field (unchanged frame)', async () => {
  const L = await startFakeLoop({ todo: [`- [ ] [${ID(9902)}] fine`], behavior: (t) => t.done() });
  try {
    await L.waitFor(() => L.events('all_tasks_done').length === 1, 15000, 'all done');
    assert.ok(!('needs_attention' in L.events('all_tasks_done')[0].p));
    assert.ok(!('needs_attention' in L.events('agent_idle')[0].p));
  } finally { await L.stop(); }
});

// ── A10 ───────────────────────────────────────────────────────────────────────
await ok('A10: a task_fail for another (queued) task leaves the running task\'s A2A id alone', async () => {
  const run = ID(1001); const queued = ID(1002);
  const frames = [];
  const wc = new WebhookClient('wss://office.example/ws', 'KEY', 'ctx');
  wc.setWsSender((f) => { frames.push(f); return true; });
  wc.send('task_start', { task: { text: 'running', id: run } });
  wc.send('task_fail', { task: { text: 'queued', id: queued }, reason: 'cancelled', cancelled: true });
  wc.send('task_progress', { total: 2 });
  wc.send('task_done', { task: { text: 'running', id: run } });
  wc.send('task_progress', { total: 2 });
  assert.equal(frames[1].task.id, queued);
  assert.equal(frames[2].statusUpdate.taskId, run, 'progress still rides the running task');
  assert.equal(frames[3].task.id, run);
  assert.notEqual(frames[4].statusUpdate.taskId, run, 'closed after its own task_done');
});

// ── A11 ───────────────────────────────────────────────────────────────────────
await ok('A11: interrupt during a hard-fail backoff — the old wait never acts again (no stale cleanup)', async () => {
  const A = ID(1111);
  const rb = require('../out/core/retryBackoff.js');
  const origBackoff = rb.providerRetryBackoffMs;
  rb.providerRetryBackoffMs = () => 8000;
  const acts = [];
  let n = 0;
  const L = await startFakeLoop({
    todo: [`- [ ] [${A}] flaky provider`], settings: { maxProviderRetries: 5 },
    callbacks: { onActivityChange: (a) => { acts.push(a); } },
    behavior: (t) => { n++; if (n === 1) { t.hardFail(); } else { t.done(); } },
  });
  try {
    await L.waitFor(() => L.events('task_progress').some((e) => e.p.retrying), 20000, 'in backoff');
    const t0 = Date.now();
    await L.runner.steer('try another approach', { mode: 'interrupt' });
    await L.waitFor(() => L.events('task_done', A).length === 1, 15000, 'resumed + done');
    assert.ok(Date.now() - t0 < 7000, 'resumed without waiting out the backoff');
    const resumed = L.turns.filter((t) => t.label === 'flaky provider' && !t.reminder);
    assert.match(resumed[resumed.length - 1].prompt, /STEER \(interrupt\)/);
    const cleanupsAtDone = acts.filter((a) => a === undefined).length;
    await sleep(Math.max(0, 9000 - (Date.now() - t0))); // past the old 8 s backoff
    assert.equal(L.events('task_progress').filter((e) => e.p.retrying).length, 1, 'no stale retrying progress');
    assert.equal(acts.filter((a) => a === undefined).length, cleanupsAtDone, 'old wait did not run cleanup() again');
  } finally { rb.providerRetryBackoffMs = origBackoff; await L.stop(); }
});

// ── A12 ───────────────────────────────────────────────────────────────────────
await ok('A12: interrupt whose cancel was not confirmed → steer delivered through the queue path', async () => {
  const A = ID(1201);
  const accepted = [];
  let delivered = false;
  const L = await startFakeLoop({ todo: [`- [ ] [${A}] stuck turn`], cancelResult: false, behavior: () => {} });
  L.runner.onSteerAccepted((ev) => accepted.push(ev));
  try {
    await L.waitFor(() => L.runner.currentTaskId === A && L.dispatches('stuck turn') === 1, 10000, 'A running');
    await L.runner.steer('please pivot', { mode: 'interrupt', onDelivered: () => { delivered = true; } });
    await L.waitFor(() => L.logs.some((l) => l.includes('delivering the steer as a queued steer instead')), 10000, 'queued instead of a skipped re-dispatch');
    assert.equal(L.dispatches('stuck turn'), 1, 'no re-dispatch onto the still-running CLI');
    assert.equal(accepted.length, 1, 'round 2 #9: steer.accepted emitted once (by steer()), not again by the fallback');
    // The old turn finally finishes the task → turn boundary → the steer lands in TODO.md.
    const turn = L.turns[0];
    turn.done();
    await L.waitFor(() => delivered, 20000, 'steer delivered');
    assert.ok(L.todoText().includes('please pivot'));
  } finally { await L.stop(); }
});

// ── A14 ───────────────────────────────────────────────────────────────────────
await ok('A14: a queued registry task whose TODO line is gone is closed after the grace; present ones are kept', async () => {
  const A = ID(1401);
  let release = false;
  const L = await startFakeLoop({
    todo: [`- [ ] [${A}] hold`],
    behavior: async (t) => { if (t.label === 'hold') { while (!release) { await sleep(20); } } t.done(); },
  });
  try {
    await waitFor(() => !!L.runner.harness && L.dispatches('hold') === 1, 10000, 'holding');
    const h = L.runner.harness;
    const gone = (await h.engine.submit({ text: 'will vanish' })).task;
    const stays = (await h.engine.submit({ text: 'stays queued' })).task;
    await L.waitFor(() => L.todoText().includes(gone.id) && L.todoText().includes(stays.id), 5000, 'lines written');
    fs.writeFileSync(L.todoPath, L.todoText().split('\n').filter((l) => !l.includes(gone.id)).join('\n'));
    h.engine.missingLineGraceMs = 0;
    h.engine.reconcileMissingLines(); // first sighting
    h.engine.reconcileMissingLines(); // past the grace
    assert.equal(h.registry.get(gone.id).state, 'cancelled');
    assert.equal(h.registry.get(gone.id).reason, 'cancelled_by_client');
    assert.equal(h.registry.get(stays.id).state, 'queued');
    assert.equal(h.registry.get(A).state, 'running', 'running tasks are never closed');
  } finally { release = true; await L.stop(); }
});

// ── A15 ───────────────────────────────────────────────────────────────────────
await ok('A15: ## Failed move carries detail lines; text lookup prefers the open line', async () => {
  const A = ID(1501); const B = ID(1502);
  const p = tmpTodo(`## Todo\n- [~] [${A}] broken\n  detail one\n  detail two\n  - [ ] [${B}] sub item\n`);
  assert.equal(todo.moveTaskToFailed(p, { id: A, text: 'broken', line: 2 }, 'x'), true);
  const s = fs.readFileSync(p, 'utf8');
  assert.match(s, new RegExp(`## Failed\\n- \\[x\\] \\d{4}-\\d{2}-\\d{2} \\[${A}\\] broken \\(failed: x\\)\\n  detail one\\n  detail two\\n`), s);
  assert.ok(s.indexOf(`[${B}] sub item`) < s.indexOf('## Failed'), 'sub-tasks are not details');
  assert.equal(todo.moveTaskToFailed(p, { id: A, text: 'broken', line: 0 }, 'x'), true, 'idempotent');
  assert.equal(fs.readFileSync(p, 'utf8'), s);
  const p2 = tmpTodo('- [x] 2026-01-01 same\n- [ ] same\n');
  assert.equal(todo.assignTaskId(p2, { text: 'same', line: 99 }, 'd'.repeat(16)), true);
  assert.deepEqual(todo.parseTodo(p2).map((t) => t.id), [undefined, 'd'.repeat(16)]);
});

// ── A16 ───────────────────────────────────────────────────────────────────────
await ok('A16: no id write-back while the previous CLI turn still runs', async () => {
  const A = ID(1601);
  const L = await startFakeLoop({ todo: [`- [ ] [${A}] first`, '- [ ] second without id'], behavior: (t) => t.done() });
  // When A completes, make its CLI look alive again (exit file empty): the next pick sees cliIsRunning.
  L.runner.onLifecycle((type, p) => {
    if (type === 'task_done' && p?.task?.id === A) {
      const t = L.turns.find((x) => x.label === 'first');
      fs.writeFileSync(t.exitFile, '');
    }
  });
  try {
    await L.waitFor(() => L.events('task_done', A).length === 1, 15000, 'A done');
    await L.waitFor(() => L.logs.some((l) => l.includes('CLI still running — skipping send')), 10000, 'next pick waits on the running CLI');
    const second = todo.parseTodo(L.todoPath).find((t) => t.text === 'second without id');
    assert.equal(second.id, undefined, 'no write-back racing the running turn');
  } finally { await L.stop(); }
});

// ── A18 ───────────────────────────────────────────────────────────────────────
await ok('A18: a throwing engine.beginTurn/endTurn never breaks the loop', async () => {
  const X = ID(1801);
  const L = await startFakeLoop({ todo: [], behavior: (t) => t.done() });
  try {
    await waitFor(() => !!L.runner.harness, 10000, 'engine');
    const e = L.runner.harness.engine;
    e.beginTurn = () => { throw new Error('boom-begin'); };
    e.endTurn = () => { throw new Error('boom-end'); };
    await L.runner.enqueue('survive a broken engine', { id: X });
    await L.waitFor(() => L.events('task_done', X).length === 1, 15000, 'done anyway');
    assert.ok(L.logs.some((l) => l.includes('turn start bookkeeping failed')));
  } finally { await L.stop(); }
});

// ── B2 ────────────────────────────────────────────────────────────────────────
await ok('B2: one message copy at terminal, 8 KB persisted cap, usage does not arm a write, old messages trimmed', async () => {
  const root = tmpDir();
  const r = new TaskRegistry({ root, debounceMs: 5 });
  const big = 'x'.repeat(20_000) + 'END';
  const a = r.submit({ text: 't', source: 'harness' }).task;
  r.applyLifecycle('task_start', { task: { id: a.id, text: 't' } });
  r.applyEvent({ type: 'message', task_id: a.id, seq: 5, data: { role: 'assistant', text: big, final: true } });
  assert.equal(r.internal(a.id).lastMessage.length, big.length);
  r.applyLifecycle('task_done', { task: { id: a.id, text: 't' } });
  assert.equal(r.internal(a.id).lastMessage, null, 'no second copy once terminal');
  assert.equal(r.get(a.id).final_message, big, 'full message in memory');
  r.flush();
  const disk = JSON.parse(fs.readFileSync(path.join(root, '.autodev', 'harness', 'tasks.json'), 'utf8'));
  const row = disk.tasks.find((x) => x.task.id === a.id);
  assert.ok(Buffer.byteLength(row.task.final_message) <= 8192 && row.task.final_message.endsWith('END'));
  assert.equal(row.internal.lastMessage, null);
  assert.equal(new TaskRegistry({ root }).get(a.id).final_message.length <= 8192, true, 'reload keeps the capped copy');

  // usage-only events mark dirty but never arm the persist timer
  const armed = [];
  const r2 = new TaskRegistry({ root: tmpDir(), timers: { setTimeout: (_fn, ms) => { armed.push(ms); return armed.length; }, clearTimeout: () => {} } });
  const b = r2.submit({ text: 'u', source: 'harness' }).task;
  r2.applyLifecycle('task_start', { task: { id: b.id, text: 'u' } });
  r2.flush();
  const before = armed.length;
  for (let i = 0; i < 50; i++) { r2.applyEvent({ type: 'usage', task_id: b.id, seq: 10 + i, data: { input_tokens: i, output_tokens: 1 } }); }
  assert.equal(armed.length, before, 'no timer per usage event');
  assert.equal(r2.get(b.id).usage.input_tokens, 49);

  // memory: only the 50 most recently finished keep the full ≤32 KB message
  const r3 = new TaskRegistry({ persist: false });
  const ids = [];
  for (let i = 0; i < 60; i++) {
    const t = r3.submit({ text: `m${i}`, source: 'harness' }).task;
    r3.applyLifecycle('task_start', { task: { id: t.id, text: `m${i}` } });
    r3.applyEvent({ type: 'message', task_id: t.id, seq: i + 1, data: { role: 'assistant', text: big, final: true } });
    r3.applyLifecycle('task_done', { task: { id: t.id, text: `m${i}` } });
    ids.push(t.id);
  }
  assert.ok(Buffer.byteLength(r3.get(ids[0]).final_message) <= 8192, 'oldest trimmed');
  assert.equal(r3.get(ids[59]).final_message, big, 'newest full');
});

// ══ round 2 ══════════════════════════════════════════════════════════════════

await ok('R2 #1: no evidence → a line whose text ends in "(cancelled)" is never rewritten; id-less dated line re-queued clean', async () => {
  const X = ID(2101);
  const p = tmpTodo([`- [ ] [${X}] Report on what got (cancelled)`, '- [ ] 2026-12-11 old idea (cancelled)', ''].join('\n'));
  const res = todo.requeueUncheckedTerminalLines(p); // default: dated evidence only
  assert.deepEqual(res.map((r) => [r.kind, r.oldId, r.id, r.text]), [['cancelled', undefined, undefined, 'old idea']]);
  assert.deepEqual(todo.parseTodo(p).map((t) => [t.id, t.text]), [[X, 'Report on what got (cancelled)'], [undefined, 'old idea']]);
});

await ok('R2 #1: loop — an office task ending in "(cancelled)" (still verifier-tracked) runs once, untouched, no duplicate lines', async () => {
  const X = ID(2102); const Y = ID(2103);
  const L = await startFakeLoop({ todo: [`- [ ] [${Y}] plain note (cancelled)`], behavior: (t) => t.done() });
  try {
    await L.runner.enqueue('ship the item (cancelled)', { id: X, source: 'office', dbTaskId: X });
    assert.ok(L.runner._enqueuer.isTracking(X));
    await L.waitFor(() => L.events('task_done', X).length === 1 && L.events('task_done', Y).length === 1, 15000, 'both done');
    assert.equal(L.events('task_done', X)[0].p.task.text, 'ship the item (cancelled)', 'label kept in the user text');
    assert.equal(L.events('task_done', Y)[0].p.task.text, 'plain note (cancelled)');
    L.runner._enqueuer.tick(); L.runner._enqueuer.tick();
    await sleep(300);
    assert.equal(L.todoText().split('ship the item').length - 1, 1, 'exactly one line');
    assert.ok(!L.logs.some((l) => l.includes('Re-queued un-checked')));
  } finally { await L.stop(); }
});

await ok('R2 #3: cancelling an id-less queued line by its adopted stable id tombstones + labels it; it never runs', async () => {
  const A = ID(2301);
  let release = false;
  const L = await startFakeLoop({
    todo: [`- [ ] [${A}] hold`, '- [ ] id-less queued line'],
    behavior: async (t) => { if (t.label === 'hold') { while (!release) { await sleep(20); } } t.done(); },
  });
  try {
    await waitFor(() => !!L.runner.harness && L.dispatches('hold') === 1, 10000, 'holding');
    const h = L.runner.harness;
    const lines = todo.parseTodo(L.todoPath);
    const S = todo.stableIdForLine(lines, lines.find((t) => t.text === 'id-less queued line'), { salt: todo.stableIdSalt(L.root) });
    assert.equal(h.registry.get(S)?.state, 'queued');
    const res = await h.engine.cancel(S);
    assert.equal(res.loop, 'cancelled', 'the loop found the line');
    assert.equal(h.registry.get(S).state, 'cancelled');
    assert.match(L.todoText(), new RegExp(`- \\[x\\] \\d{4}-\\d{2}-\\d{2} \\[${S}\\] id-less queued line \\(cancelled\\)`));
    assert.equal(L.events('task_fail', S).length, 1);
    release = true;
    await L.waitFor(() => L.events('task_done', A).length === 1, 10000, 'A done');
    await sleep(2000);
    assert.equal(L.dispatches('id-less queued line'), 0, 'never dispatched');
  } finally { release = true; await L.stop(); }
});

await ok('R2 #4: cancel during a reminder send — the reminder turn that starts later is stopped too', async () => {
  const A = ID(2401);
  let L;
  L = await startFakeLoop({
    todo: [`- [ ] [${A}] needs a reminder`],
    sendDelayMs: 1500,
    behavior: (t) => { if (!t.reminder) { t.exit(0); } }, // exits without marking → remind
  });
  try {
    await L.waitFor(() => L.logs.some((l) => l.includes('CLI exited: reminding AI')), 20000, 'reminder send started');
    const r = await L.runner.cancel(A);
    await r.done;
    const rem = L.turns.find((t) => t.reminder);
    assert.ok(rem, 'the reminder turn started (after the cancel began)');
    assert.equal(rem.aborted, true, 'and was cancelled by the finalizer');
    assert.equal(L.line(A).text, 'needs a reminder (cancelled)');
  } finally { await L.stop(); }
});

await ok('R2 #5: tombstones of ids archived in DONE.md survive the start-up prune; a queued cancel stops verifier delivery (+ ack)', async () => {
  const ARCH = ID(2501); const GONE = ID(2502); const A = ID(2503); const X = ID(2504);
  let release = false;
  const L = await startFakeLoop({
    todo: [`- [ ] [${A}] hold`],
    files: {
      'DONE.md': `# TODO Archive\n\n- [x] 2026-12-01 [${ARCH}] archived (cancelled)\n`,
      '.autodev/harness/tombstones.json': JSON.stringify([{ id: ARCH, reason: 'x', at: '' }, { id: GONE, reason: 'x', at: '' }]),
    },
    behavior: async (t) => { if (t.label === 'hold') { while (!release) { await sleep(20); } } t.done(); },
  });
  try {
    await waitFor(() => L.dispatches('hold') === 1, 10000, 'holding');
    const ids = JSON.parse(fs.readFileSync(path.join(L.root, '.autodev', 'harness', 'tombstones.json'), 'utf8')).map((t) => t.id);
    assert.deepEqual(ids, [ARCH]);
    const acks = [];
    L.runner._enqueuer.setAckSink((db) => acks.push(db));
    await L.runner.enqueue('queued then cancelled', { id: X, dbTaskId: 'db-x' });
    assert.ok(L.runner._enqueuer.isTracking(X));
    const r = await L.runner.cancel(X);
    assert.equal(r.state, 'cancelled');
    assert.equal(L.runner._enqueuer.isTracking(X), false, 'verifier no longer delivers it');
    assert.deepEqual(acks, ['db-x'], 'deferred office ack sent');
  } finally { release = true; await L.stop(); }
});

await ok('R2 #6: _findLine prefers the open line over an older [x] with the same id', async () => {
  const X = ID(2601);
  const r = new TaskLoopRunner();
  r._workspaceRoot = tmpDir();
  const p = path.join(r._workspaceRoot, 'TODO.md');
  fs.writeFileSync(p, `- [x] 2026-12-01 [${X}] old copy\n- [ ] [${X}] live copy\n`);
  const line = r._findLine(p, X);
  assert.equal(line.status, 'todo');
  assert.equal(line.text, 'live copy');
});

await ok('R2 #7: registry adoption == the loop mapping (reserved ids bumped, no text match)', async () => {
  const salt = 'e'.repeat(32);
  const lines = todo.parseTodoContent('- [ ] dup\n- [ ] dup\n');
  const reservedId = todo.stableTaskId('dup', 0, salt);
  const reserved = (id) => id === reservedId;
  const expected = todo.stableIdsForLines(lines, { salt, reserved });
  assert.ok(!expected.includes(reservedId));
  const r = new TaskRegistry({ persist: false, idSalt: salt, reservedId: reserved });
  // A queued record with the same TEXT under another id must not capture a line.
  r.submit({ text: 'dup', id: 'task-2026-12-11-0d0d0d', source: 'harness' });
  const res = r.adoptFromTodo(lines);
  assert.deepEqual(res.adopted.map((t) => t.id), expected);
  const runner = new TaskLoopRunner();
  runner._workspaceRoot = tmpDir();
  runner._tombstones.add(todo.stableTaskId('dup', 0, todo.stableIdSalt(runner._workspaceRoot)), 'x');
  const loopIds = runner._lineIds(lines);
  assert.deepEqual(loopIds, todo.stableIdsForLines(lines, { salt: todo.stableIdSalt(runner._workspaceRoot), reserved: (id) => runner._tombstones.has(id) }));
});

await ok('R2 #8: a [x] … (failed: …) line reconciles to failed, not succeeded; todo.updated says failed / cancelled', async () => {
  const F = ID(2801);
  const r = new TaskRegistry({ persist: false });
  r.submit({ text: 'boom', id: F, source: 'harness' });
  r.adoptFromTodo(todo.parseTodoContent(`- [x] 2026-12-01 [${F}] boom (failed: stranded)`));
  assert.equal(r.get(F).state, 'failed');
  assert.equal(r.get(F).reason, 'stranded');
  assert.notEqual(r.get(F).verified, true);
  const L = await startFakeLoop({ todo: [], behavior: (t) => t.done() });
  try {
    await waitFor(() => !!L.runner.harness, 10000, 'engine');
    fs.appendFileSync(L.todoPath, `- [x] 2026-12-01 [${ID(2802)}] broke (failed: stop_failure)\n- [x] 2026-12-01 [${ID(2803)}] dropped (cancelled)\n- [x] 2026-12-01 [${ID(2804)}] fine\n`);
    const ev = L.runner.harness.engine.scanTodo();
    const st = Object.fromEntries(ev.data.items.map((i) => [i.id, i.state]));
    assert.deepEqual([st[ID(2802)], st[ID(2803)], st[ID(2804)]], ['failed', 'cancelled', 'completed']);
  } finally { await L.stop(); }
});

await ok('R2 #9: _abandonCancel keeps an interrupt steer (TODO line + buffered ack); kill fallback when the cancel times out', async () => {
  const r = new TaskLoopRunner();
  r._workspaceRoot = tmpDir();
  r._cb = { log: () => {} };
  const p = path.join(r._workspaceRoot, 'TODO.md');
  fs.writeFileSync(p, '## Todo\n');
  const evs = [];
  r.onSteerDelivered((e) => evs.push(e));
  let delivered = false;
  r._cancel = {
    taskId: ID(2901), text: 't', reason: 'interrupted', done: Promise.resolve(true), finalized: Promise.resolve(),
    resolveFinalized: () => {}, resume: { text: 'late steer', steerId: 's-1', onDelivered: () => { delivered = true; } },
  };
  await r._abandonCancel(p);
  assert.ok(fs.readFileSync(p, 'utf8').includes('late steer'));
  assert.equal(delivered, true);
  assert.deepEqual(evs.map((e) => [e.id, e.delivery]), [['s-1', 'buffered']]);

  let kills = 0;
  r.cancelTimeoutMs = 100;
  r._cb = { log: () => {}, getActiveProvider: () => 'dummy', cancelProviderTurn: () => new Promise(() => {}), launcher: { launch() {}, killActive: async () => { kills++; return true; } } };
  assert.equal(await r._cancelProviderTurn(), true);
  assert.equal(kills, 1);
});

// ══ round 3 ══════════════════════════════════════════════════════════════════

await ok('R3 #1: legacy rewriters (markDone / markInProgress / resetToTodo / appendTask) are CRLF-safe', async () => {
  const A = ID(3101);
  const p = tmpTodo(`## Todo\r\n- [ ] [${A}] crlf task\r\n- [ ] other\r\n`);
  const t = () => todo.parseTodo(p).find((x) => x.id === A);
  todo.markInProgress(p, t()); assert.equal(t().status, 'in-progress');
  todo.resetToTodo(p, t()); assert.equal(t().status, 'todo');
  todo.markDone(p, t()); assert.equal(t().status, 'done');
  todo.markDone(p, { status: 'todo', text: 'other', line: 99 }); // fallback scan path
  assert.equal(todo.parseTodo(p).find((x) => x.text === 'other').status, 'done');
  todo.appendTask(p, 'appended', 'task-2026-12-11-0a0a0a');
  const raw = fs.readFileSync(p, 'utf8');
  const lines = raw.split('\n');
  assert.equal(lines.pop(), '');
  assert.ok(lines.every((l) => l.endsWith('\r')), JSON.stringify(raw));
});

await ok('R3 #1: CRLF TODO.md + a provider that never marks done → the loop marks it done itself, task runs once', async () => {
  const A = ID(3102);
  const L = await startFakeLoop({
    todoRaw: `# TODO\r\n\r\n## Todo\r\n- [ ] [${A}] never marked by the agent\r\n`,
    behavior: (t) => t.exit(0), // exits without touching TODO.md (reminder turns too)
  });
  try {
    await L.waitFor(() => L.events('task_done', A).length === 1, 30000, 'loop marked it done');
    assert.equal(L.events('task_done', A)[0].p.reason, 'forced_done');
    await sleep(4000);
    assert.equal(L.dispatches('never marked by the agent'), 1, 'dispatched once, not re-run');
    assert.equal(L.events('task_done', A).length, 1);
    assert.equal(L.line(A).status, 'done');
    assert.ok(L.todoText().split('\n').slice(0, -1).every((l) => l.endsWith('\r')), 'still CRLF');
  } finally { await L.stop(); }
});

await ok('R3 #2: re-added id-less text never reuses an archived / deleted (finished) task id', async () => {
  const L = await startFakeLoop({ todo: ['- [ ] reuse me'], behavior: (t) => t.done() });
  try {
    await L.waitFor(() => L.events('task_done').length === 1, 15000, 'first done');
    const S1 = L.events('task_done')[0].p.task.id;
    assert.ok(S1);
    // archived to DONE.md, then the same text is added again
    todo.pruneTodoToArchive(L.todoPath, L.root);
    assert.ok(todo.archivedTaskIds(L.root).has(S1));
    fs.appendFileSync(L.todoPath, '- [ ] reuse me\n');
    await L.waitFor(() => L.events('task_done').length === 2, 15000, 'second done');
    const S2 = L.events('task_done')[1].p.task.id;
    assert.ok(S2 && S2 !== S1, `archived id not reused: ${S1} → ${S2}`);
    // deleted (not archived) — the registry knows S2 finished
    fs.writeFileSync(L.todoPath, L.todoText().split('\n').filter((l) => !l.includes(S2)).join('\n') + '- [ ] reuse me\n');
    assert.equal(L.runner.isReservedId(S2), true);
    await L.waitFor(() => L.events('task_done').length === 3, 15000, 'third done');
    const S3 = L.events('task_done')[2].p.task.id;
    assert.ok(S3 && S3 !== S1 && S3 !== S2, `finished id not reused: ${S3}`);
    // the engine maps id-less lines through the same predicate
    assert.equal(L.runner.harness.engine._isReserved(S1), true);
  } finally { await L.stop(); }
});

await ok('R3 #4: a late re-cancel (no task running) is held as _lateCancel until it settles', async () => {
  const X = ID(3401);
  const r = new TaskLoopRunner();
  r._workspaceRoot = tmpDir();
  let release;
  const calls = [];
  r._cb = { log: () => {}, getActiveProvider: () => 'dummy', cancelProviderTurn: () => { calls.push(1); return new Promise((res) => { release = () => res(true); }); } };
  r._lastCancelledId = X;
  r._recancelAfterSend(X);
  assert.equal(calls.length, 1);
  assert.ok(r._lateCancel, 'the loop has something to await before the next pick / send');
  r._recancelAfterSend(X);
  assert.equal(calls.length, 1, 'never two at once');
  release();
  await r._lateCancel;
  await sleep(10);
  assert.equal(r._lateCancel, null);
  const src = fs.readFileSync(new URL('../out/taskLoop.js', import.meta.url), 'utf8');
  assert.ok((src.match(/if \(this\._lateCancel\) \{/g) || []).length >= 2, 'awaited at the loop top and before the send');
});

await ok('R3 #5: only the dated cancel / failed forms count; a plain "[x] … (cancelled)" task is completed work', async () => {
  const plain = todo.parseTodoContent('- [x] Report on what got (cancelled)')[0];
  const dated = todo.parseTodoContent(`- [x] 2026-12-01 [${ID(3501)}] dropped (cancelled)`)[0];
  assert.equal(todo.isCancelledLine(plain), false);
  assert.equal(todo.isCancelledLine(dated), true);
  assert.equal(todo.isFailedLine(todo.parseTodoContent('- [x] note (failed: x)')[0]), false);
  const X = ID(3502);
  const r = new TaskRegistry({ persist: false });
  r.submit({ text: 'Report on what got (cancelled)', id: X, source: 'harness' });
  r.adoptFromTodo(todo.parseTodoContent(`- [x] [${X}] Report on what got (cancelled)`));
  assert.equal(r.get(X).state, 'succeeded');
});

console.log(`harnessFixloop smoke: ${pass} passed`);
process.exit(0);
