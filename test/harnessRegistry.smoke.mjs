// Offline smoke — harness TaskRegistry (docs/HARNESS-API-PLAN.md §3.3, §4.2, §6).
// Idempotent submit, queue_full, terminal eviction at 500, persistence round-trip
// + debounce + corrupt-file recovery, lifecycle frames (old text-only and new
// id/verified/cancel payload shapes), events (usage / final message / prompts),
// adoptFromTodo stranded path, list cursor paging, result on non-terminal.
// Run: node test/harnessRegistry.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { TaskRegistry, HarnessError, stableTaskIdForText, tailBytes } = await import('../out/harness/registry.js');
const { parseTodoContent } = await import('../out/todo.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const tmpRoot = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-harness-reg-')));

/** Fake clock + manual timers. */
function env() {
  let now = Date.parse('2026-12-11T10:00:00.000Z');
  const pending = new Map(); let n = 0;
  return {
    clock: () => now,
    advance(ms) { now += ms; },
    timers: {
      setTimeout(fn, ms) { const h = ++n; pending.set(h, { fn, ms }); return h; },
      clearTimeout(h) { pending.delete(h); },
    },
    pending,
    fire() { const all = [...pending.entries()]; pending.clear(); for (const [, t] of all) { t.fn(); } },
  };
}

const mem = (extra = {}) => new TaskRegistry({ persist: false, ...extra });
const code = (fn) => { try { fn(); } catch (e) { assert.ok(e instanceof HarnessError, `HarnessError expected, got ${e}`); return e.code; } return null; };

console.log('harnessRegistry smoke');

await ok('submit creates a queued task with the todo.ts id format + a submitted transition', () => {
  const events = [];
  const r = mem({ onTransition: (t, s) => { events.push([s.from, s.to, s.cause]); return 7; } });
  const { task, created } = r.submit({ text: '  Fix the flaky test ', source: 'harness', metadata: { a: 1 } });
  assert.ok(created);
  assert.match(task.id, /^task-\d{4}-\d{2}-\d{2}-[a-f0-9]{6}$/);
  assert.strictEqual(task.text, 'Fix the flaky test');
  assert.strictEqual(task.state, 'queued');
  assert.strictEqual(task.delivered_at, null);
  assert.deepStrictEqual(task.metadata, { a: 1 });
  assert.deepStrictEqual(events, [[null, 'queued', 'submitted']]);
  const stored = r.get(task.id);
  assert.strictEqual(stored.transitions[0].seq, 7, 'seq returned by onTransition is stamped');
  assert.strictEqual(stored.first_seq, 7); assert.strictEqual(stored.last_seq, 7);
  assert.ok(!('internal' in stored), 'engine counters are not part of the public Task JSON');
  assert.strictEqual(code(() => r.submit({ text: '   ', source: 'harness' })), 'bad_request');
  assert.strictEqual(code(() => r.submit({ text: 'x', id: 'not an id', source: 'harness' })), 'bad_request');
  assert.strictEqual(code(() => r.submit({ text: 'x', priority: 'urgent', source: 'harness' })), 'bad_request');
});

await ok('idempotency: same key → same task (created:false); TTL 24 h; LRU bound', () => {
  const e = env();
  const r = mem({ clock: e.clock, limits: { idempotencyMax: 3 } });
  const a = r.submit({ text: 'A', idempotency_key: 'ci-42', source: 'harness' });
  const b = r.submit({ text: 'A again', idempotency_key: 'ci-42', source: 'harness' });
  assert.ok(a.created && !b.created);
  assert.strictEqual(b.task.id, a.task.id);
  assert.strictEqual(r.counts().nonTerminal, 1);
  // explicit id is idempotent too
  const c = r.submit({ text: 'C', id: 'task-2026-12-11-cccccc', source: 'harness' });
  const c2 = r.submit({ text: 'C', id: 'task-2026-12-11-cccccc', source: 'harness' });
  assert.ok(c.created && !c2.created);
  // TTL expiry → a new task
  e.advance(24 * 60 * 60 * 1000 + 1);
  const d = r.submit({ text: 'A', idempotency_key: 'ci-42', source: 'harness' });
  assert.ok(d.created); assert.notStrictEqual(d.task.id, a.task.id);
  // LRU: max 3 keys — k1 is evicted after 3 newer keys
  r.submit({ text: 'k1', idempotency_key: 'k1', source: 'harness' });
  r.submit({ text: 'k2', idempotency_key: 'k2', source: 'harness' });
  r.submit({ text: 'k3', idempotency_key: 'k3', source: 'harness' });
  r.submit({ text: 'k4', idempotency_key: 'k4', source: 'harness' });
  assert.ok(r.submit({ text: 'k1', idempotency_key: 'k1', source: 'harness' }).created, 'evicted key creates anew');
  assert.ok(!r.submit({ text: 'k4', idempotency_key: 'k4', source: 'harness' }).created);
});

await ok('queue_full at 1,000 non-terminal tasks', () => {
  const r = mem();
  for (let i = 0; i < 1000; i++) { r.submit({ text: `t${i}`, source: 'harness' }); }
  assert.strictEqual(code(() => r.submit({ text: 'one too many', source: 'harness' })), 'queue_full');
  // a terminal task frees a slot
  const first = r.list({ limit: 1 }).tasks[0];
  r.cancel(first.id);
  assert.ok(r.submit({ text: 'fits now', source: 'harness' }).created);
});

await ok('terminal eviction keeps the last 500 terminal tasks (oldest finished evicted)', () => {
  const r = mem();
  const ids = [];
  for (let i = 0; i < 520; i++) { ids.push(r.submit({ text: `t${i}`, source: 'harness' }).task.id); }
  for (const id of ids) { r.cancel(id); }
  const c = r.counts();
  assert.strictEqual(c.terminal, 500); assert.strictEqual(c.nonTerminal, 0);
  assert.strictEqual(r.get(ids[0]), null, 'oldest terminal evicted');
  assert.strictEqual(r.get(ids[19]), null);
  assert.ok(r.get(ids[20]), '21st kept');
  // non-terminal tasks are never evicted
  const live = r.submit({ text: 'live', source: 'harness' }).task.id;
  for (let i = 0; i < 10; i++) { r.cancel(r.submit({ text: `x${i}`, source: 'harness' }).task.id); }
  assert.ok(r.get(live));
});

await ok('persistence: debounced 500 ms (not re-armed), atomic file, round-trip incl. internal + idempotency', () => {
  const root = tmpRoot(); const e = env();
  const file = path.join(root, '.autodev', 'harness', 'tasks.json');
  const r = new TaskRegistry({ root, clock: e.clock, timers: e.timers });
  const a = r.submit({ text: 'persist me', idempotency_key: 'k', source: 'harness' }).task;
  r.submit({ text: 'second', source: 'office' });
  assert.strictEqual(e.pending.size, 1, 'one coalesced timer for many changes');
  assert.strictEqual([...e.pending.values()][0].ms, 500);
  assert.ok(!fs.existsSync(file), 'nothing written before the debounce fires');
  e.fire();
  assert.ok(fs.existsSync(file));
  assert.ok(!fs.readdirSync(path.dirname(file)).some((f) => f.endsWith('.tmp')), 'no tmp left behind');
  r.applyLifecycle('task_start', { task: { text: a.text, id: a.id } });
  r.updateInternal(a.id, { strandCount: 2, noProgressCount: 1 });
  r.flush();
  assert.strictEqual(e.pending.size, 0, 'flush clears the timer');
  const r2 = new TaskRegistry({ root, clock: e.clock, timers: e.timers });
  const back = r2.get(a.id);
  assert.strictEqual(back.state, 'running');
  assert.strictEqual(back.attempt, 1);
  assert.strictEqual(r2.internal(a.id).strandCount, 2);
  assert.strictEqual(r2.internal(a.id).noProgressCount, 1);
  assert.strictEqual(r2.counts().nonTerminal, 2);
  assert.ok(!r2.submit({ text: 'dup', idempotency_key: 'k', source: 'harness' }).created, 'idempotency survives restart');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(raw.v, 1);
  assert.ok(!('internal' in raw.tasks[0].task), 'internal kept beside, not inside, the Task');
  // list order (ords) survives too
  assert.deepStrictEqual(r2.list().tasks.map((t) => t.text), ['persist me', 'second']);
  const newer = r2.submit({ text: 'third', source: 'harness' }).task;
  assert.strictEqual(r2.list().tasks[2].id, newer.id, 'new tasks sort after reloaded ones');
});

await ok('corrupt tasks.json → start empty and keep a .bad copy', () => {
  const root = tmpRoot();
  const dir = path.join(root, '.autodev', 'harness'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'tasks.json'), '{"v":1,"tasks":[{"task":');
  const logs = [];
  const r = new TaskRegistry({ root, log: (m) => logs.push(m) });
  assert.strictEqual(r.counts().nonTerminal + r.counts().terminal, 0);
  assert.ok(fs.existsSync(path.join(dir, 'tasks.json.bad')));
  assert.strictEqual(fs.readFileSync(path.join(dir, 'tasks.json.bad'), 'utf8'), '{"v":1,"tasks":[{"task":');
  assert.ok(logs.some((l) => /starting empty/.test(l)));
  r.submit({ text: 'fresh', source: 'harness' }); r.flush();
  assert.strictEqual(new TaskRegistry({ root }).counts().nonTerminal, 1);
  // wrong shape is also "corrupt"
  fs.writeFileSync(path.join(dir, 'tasks.json'), '[1,2,3]');
  assert.strictEqual(new TaskRegistry({ root }).counts().nonTerminal, 0);
});

await ok('lifecycle, OLD text-only payloads: start → retry progress → start → checkin → done', () => {
  const steps = [];
  const r = mem({ onTransition: (t, s) => { steps.push(`${s.from}>${s.to}`); } });
  // picked straight from TODO.md, text only → adopted source 'todo'
  const s1 = r.applyLifecycle('task_start', { iteration: 1, task: { text: 'Do the thing' }, remaining: 2 });
  assert.ok(s1.adopted);
  const id = s1.task.id;
  assert.strictEqual(id, stableTaskIdForText('Do the thing'), 'stable hash id for an id-less line');
  assert.strictEqual(s1.task.source, 'todo');
  assert.strictEqual(s1.task.state, 'running');
  assert.strictEqual(r.currentTaskId, id);
  // re-sync task_start (WS reconnect) is a no-op
  assert.strictEqual(r.applyLifecycle('task_start', { task: { text: 'Do the thing' } }).steps.length, 0);
  // the retry task_progress carries NO task — resolves to the current task
  const p = r.applyLifecycle('task_progress', { iteration: 1, total: 3, remaining: 2, note: 'provider turn failed — retrying (2/10)', reason: 'watchdog' });
  assert.strictEqual(p.task.state, 'retrying');
  assert.strictEqual(r.internal(id).hardFailAttempts, 2);
  assert.strictEqual(r.internal(id).pendingRetry, true);
  // a plain progress counter changes nothing
  assert.strictEqual(r.applyLifecycle('task_progress', { iteration: 1, total: 3, remaining: 2 }).task, null);
  const s2 = r.applyLifecycle('task_start', { task: { text: 'Do the thing' } });
  assert.strictEqual(s2.task.state, 'running'); assert.strictEqual(s2.task.attempt, 2);
  assert.strictEqual(r.internal(id).pendingRetry, false);
  // check-in (text only) is not a transition
  assert.strictEqual(r.applyLifecycle('task_checkin', { task: { text: 'Do the thing' }, elapsedMinutes: 15 }).steps.length, 0);
  // old task_done: no verified/reason → agent_done, verified true
  const d = r.applyLifecycle('task_done', { task: { text: 'Do the thing' }, output: 'ok', duration: 3 });
  assert.strictEqual(d.task.state, 'succeeded'); assert.strictEqual(d.task.verified, true);
  assert.strictEqual(d.task.reason, 'agent_done');
  assert.strictEqual(r.currentTaskId, null);
  assert.deepStrictEqual(steps, ['null>queued', 'queued>running', 'running>retrying', 'retrying>running', 'running>succeeded']);
  // non-task frames are ignored
  assert.strictEqual(r.applyLifecycle('agent_online', {}).task, null);
});

await ok('lifecycle, NEW payloads: real ids, forced done verified:false, cancel frames', () => {
  const r = mem();
  const a = r.submit({ text: 'A', source: 'harness' }).task;
  r.applyLifecycle('task_start', { task: { text: 'A', id: a.id } });
  const fd = r.applyLifecycle('task_done', { task: { text: 'A', id: a.id }, verified: false, reason: 'forced_done' });
  assert.strictEqual(fd.task.state, 'succeeded');
  assert.strictEqual(fd.task.verified, false); assert.strictEqual(fd.task.reason, 'forced_done');
  // top-level task_id on a frame
  const b = r.submit({ text: 'B', source: 'harness' }).task;
  r.applyLifecycle('task_start', { task_id: b.id, task: { text: 'B' } });
  const c1 = r.cancel(b.id, 'cancelled_by_client');
  assert.strictEqual(c1.pending, true, 'running cancel waits for the engine finalizer');
  assert.strictEqual(r.get(b.id).state, 'running');
  assert.ok(r.isCancelled(b.id));
  const cf = r.applyLifecycle('task_fail', { task: { text: 'B', id: b.id }, reason: 'cancelled' });
  assert.strictEqual(cf.task.state, 'cancelled'); assert.strictEqual(cf.task.reason, 'cancelled_by_client');
  // task_cancelled frame with an office detail
  const c = r.submit({ text: 'C', source: 'office' }).task;
  r.applyLifecycle('task_start', { task: { text: 'C', id: c.id } });
  const tc = r.applyLifecycle('task_cancelled', { task: { text: 'C', id: c.id }, reason: 'cancelled', cancel_reason: 'cancelled_by_office' });
  assert.strictEqual(tc.task.state, 'cancelled'); assert.strictEqual(tc.task.reason, 'cancelled_by_office');
  // task_fail reason 'cancelled' + reason_detail
  const d = r.submit({ text: 'D', source: 'harness' }).task;
  r.applyLifecycle('task_start', { task: { text: 'D', id: d.id } });
  assert.strictEqual(r.applyLifecycle('task_fail', { task: { id: d.id, text: 'D' }, reason: 'cancelled', reason_detail: 'cancelled_by_office' }).task.reason, 'cancelled_by_office');
  // frames after the final state are ignored
  assert.ok(r.applyLifecycle('task_done', { task: { id: d.id, text: 'D' } }).ignored);
  assert.strictEqual(r.get(d.id).state, 'cancelled');
});

await ok('lifecycle failures: stranded / no_progress / retries_exhausted / provider_error, requeue on re-claim', () => {
  const r = mem();
  const mkRun = (text) => { const t = r.submit({ text, source: 'harness' }).task; r.applyLifecycle('task_start', { task: { text, id: t.id } }); return t.id; };
  const s = mkRun('S');
  assert.strictEqual(r.applyLifecycle('task_fail', { task: { text: 'S', id: s }, reason: 'stranded', error: 'stranded' }).task.reason, 'stranded');
  const n = mkRun('N');
  assert.strictEqual(r.applyLifecycle('task_fail', { task: { text: 'N', id: n }, reason: 'no_progress' }).task.reason, 'no_progress');
  const h = mkRun('H');
  r.applyLifecycle('task_progress', { note: 'provider turn failed — retrying (1/10)', reason: 'crash' });
  const hf = r.applyLifecycle('task_fail', { task: { text: 'H', id: h }, reason: 'crash', error: 'provider hard-failure: crash' });
  assert.strictEqual(hf.task.state, 'failed'); assert.strictEqual(hf.task.reason, 'retries_exhausted');
  assert.strictEqual(r.internal(h).blocked, true);
  assert.strictEqual(r.result(h).error, 'provider hard-failure: crash');
  const e = mkRun('E');
  assert.strictEqual(r.applyLifecycle('task_fail', { task: { text: 'E', id: e }, error: 'boom' }).task.reason, 'provider_error');
  // engine re-claims the blocked [~] task: failed → queued{requeued} → running
  const again = r.applyLifecycle('task_start', { task: { text: 'H', id: h } });
  assert.deepStrictEqual(again.steps.map((x) => `${x.from}>${x.to}:${x.reason ?? ''}`), ['failed>queued:requeued', 'queued>running:']);
  assert.strictEqual(again.task.finished_at, null);
  assert.strictEqual(r.internal(h).blocked, false);
});

await ok('rate_limit → retrying, reauth_required → queued; re-emitted pause frames are no-ops', () => {
  const r = mem();
  const a = r.submit({ text: 'RL', source: 'harness' }).task;
  r.applyLifecycle('task_start', { task: { text: 'RL', id: a.id } });
  const rl = r.applyLifecycle('rate_limit', { task: { text: 'RL' }, message: 'slow down', resumeAt: 'x' });
  assert.strictEqual(rl.task.state, 'retrying'); assert.strictEqual(rl.task.reason, 'rate_limited');
  assert.strictEqual(r.applyLifecycle('rate_limit', { task: { text: 'RL' } }).steps.length, 0, 'reconnect re-emit');
  r.applyLifecycle('task_start', { task: { text: 'RL', id: a.id } });
  const ra = r.applyLifecycle('reauth_required', { task: { text: 'RL', id: a.id }, message: '401' });
  assert.strictEqual(ra.task.state, 'queued'); assert.strictEqual(ra.task.reason, 'reauth_required');
  assert.strictEqual(r.currentTaskId, null);
  // timed-out check-in with retry
  r.applyLifecycle('task_start', { task: { text: 'RL', id: a.id } });
  assert.strictEqual(r.applyLifecycle('task_checkin', { task: { text: 'RL' }, timedOut: true, retrying: true }).task.state, 'retrying');
});

await ok('applyEvent: seq range, usage, final message (≤32 KB tail), prompts → waiting_input', () => {
  const r = mem();
  const a = r.submit({ text: 'EV', source: 'harness' }).task;
  r.applyLifecycle('task_start', { task: { text: 'EV', id: a.id } });
  const ev = (seq, type, data, task_id = a.id) => ({ v: 1, epoch: 'e', seq, ts: 'now', type, task_id, turn_id: null, provider: 'dummy', data });
  r.applyEvent(ev(10, 'tool.started', { name: 'x' }));
  r.applyEvent(ev(12, 'usage', { input_tokens: 100, output_tokens: 20, tokens: 120, context_tokens: 9, context_pct: 41 }));
  assert.deepStrictEqual(r.get(a.id).usage, { input_tokens: 100, output_tokens: 20, tokens: 120, context_pct: 41 });
  r.applyEvent(ev(13, 'message', { role: 'assistant', text: 'Hello ', final: false }));
  r.applyEvent(ev(14, 'message', { role: 'assistant', text: 'world', final: true }));
  assert.strictEqual(r.get(a.id).final_message, null, 'final_message is terminal-only');
  // prompt without task_id binds to the current task
  const pr = r.applyEvent(ev(15, 'prompt.requested', { prompt_id: 'p1', question: '?' }, null));
  assert.strictEqual(pr.task.state, 'waiting_input'); assert.strictEqual(pr.task.pending_prompt_id, 'p1');
  assert.strictEqual(r.applyEvent(ev(16, 'prompt.answered', { prompt_id: 'other' })).steps.length, 0, 'other prompt id ignored');
  const an = r.applyEvent(ev(17, 'prompt.answered', { prompt_id: 'p1', answers: ['a'], by: 'harness' }));
  assert.strictEqual(an.task.state, 'running'); assert.strictEqual(an.task.pending_prompt_id, null);
  r.applyLifecycle('task_done', { task: { id: a.id, text: 'EV' } });
  const t = r.get(a.id);
  assert.strictEqual(t.final_message, 'Hello world');
  assert.strictEqual(t.first_seq, 10); assert.strictEqual(t.last_seq, 17);
  assert.strictEqual(r.applyEvent(ev(1, 'usage', {}, 'task-2026-01-01-ffffff')).task, null, 'unknown task ignored');
  // 32 KB cap keeps the tail
  const b = r.submit({ text: 'BIG', source: 'harness' }).task;
  r.applyLifecycle('task_start', { task: { text: 'BIG', id: b.id } });
  r.applyEvent(ev(20, 'message', { role: 'assistant', text: 'A'.repeat(40000) + 'END', final: true }, b.id));
  r.applyLifecycle('task_done', { task: { id: b.id, text: 'BIG' } });
  const fm = r.get(b.id).final_message;
  assert.strictEqual(Buffer.byteLength(fm), 32 * 1024); assert.ok(fm.endsWith('END'));
  assert.ok(!tailBytes('é'.repeat(20000)).startsWith('�'), 'UTF-8 safe tail');
  // a final message that lands after the terminal frame still sets final_message
  r.applyEvent(ev(21, 'message', { role: 'assistant', text: 'late', final: true }, b.id));
  assert.strictEqual(r.get(b.id).final_message, 'late');
});

await ok('adoptFromTodo: [ ] queued, [~] at startup → running→interrupted→queued{stranded}, write-back ids', () => {
  const steps = [];
  const r = mem({ onTransition: (t, s) => { steps.push(`${t.text}:${s.from}>${s.to}`); } });
  const parsed = parseTodoContent([
    '## Todo',
    '- [ ] [task-2026-12-10-aaaaaa] pending one',
    '- [~] [task-2026-12-10-bbbbbb] was running',
    '- [ ] no id line',
    '- [x] 2026-12-09 [task-2026-12-09-cccccc] old history',
  ].join('\n'));
  const res = r.adoptFromTodo(parsed, { startup: true });
  assert.strictEqual(res.adopted.length, 3, '[x] history is not adopted');
  assert.strictEqual(r.get('task-2026-12-10-aaaaaa').state, 'queued');
  const st = r.get('task-2026-12-10-bbbbbb');
  assert.strictEqual(st.state, 'queued'); assert.strictEqual(st.reason, 'stranded'); assert.strictEqual(st.source, 'todo');
  assert.deepStrictEqual(st.transitions.map((x) => x.to), ['running', 'interrupted', 'queued']);
  assert.ok(steps.includes('was running:running>interrupted') && steps.includes('was running:interrupted>queued'));
  const noId = stableTaskIdForText('no id line');
  assert.deepStrictEqual(res.needsIdWriteBack, [{ line: 4, id: noId, text: 'no id line' }]);
  assert.ok(r.get(noId));
  // idempotent: re-adopting adds nothing
  assert.strictEqual(r.adoptFromTodo(parsed, { startup: true }).adopted.length, 0);
  // a known running task whose line is still [~] at the next startup is stranded too
  r.applyLifecycle('task_start', { task: { id: 'task-2026-12-10-aaaaaa', text: 'pending one' } });
  const again = r.adoptFromTodo(parseTodoContent('- [~] [task-2026-12-10-aaaaaa] pending one'), { startup: true });
  assert.strictEqual(again.reconciled[0].state, 'queued'); assert.strictEqual(again.reconciled[0].reason, 'stranded');
  // [x] for a non-terminal task reconciles to succeeded; "(cancelled)" to cancelled
  const rec = r.adoptFromTodo(parseTodoContent([
    '- [x] 2026-12-11 [task-2026-12-10-aaaaaa] pending one',
    '- [x] 2026-12-11 [task-2026-12-10-bbbbbb] was running (cancelled)',
  ].join('\n')));
  assert.deepStrictEqual(rec.reconciled.map((t) => t.state), ['succeeded', 'cancelled']);
  // non-startup [~] adoption = the engine is working it
  const live = r.adoptFromTodo(parseTodoContent('- [~] [task-2026-12-11-dddddd] live one'));
  assert.strictEqual(live.adopted[0].state, 'running'); assert.strictEqual(r.currentTaskId, 'task-2026-12-11-dddddd');
});

await ok('list: state filter + stable cursor paging (asc/desc), bad cursor → bad_request', () => {
  const r = mem();
  const ids = [];
  for (let i = 0; i < 7; i++) { ids.push(r.submit({ text: `L${i}`, source: 'harness' }).task.id); }
  r.applyLifecycle('task_start', { task: { id: ids[1], text: 'L1' } });
  const p1 = r.list({ limit: 3 });
  assert.deepStrictEqual(p1.tasks.map((t) => t.id), ids.slice(0, 3));
  // a task submitted between pages does not shift the next page
  const late = r.submit({ text: 'late', source: 'harness' }).task.id;
  const p2 = r.list({ limit: 3, cursor: p1.next_cursor });
  assert.deepStrictEqual(p2.tasks.map((t) => t.id), ids.slice(3, 6));
  const p3 = r.list({ limit: 3, cursor: p2.next_cursor });
  assert.deepStrictEqual(p3.tasks.map((t) => t.id), [ids[6], late]);
  assert.strictEqual(p3.next_cursor, null);
  assert.deepStrictEqual(r.list({ state: ['running'] }).tasks.map((t) => t.id), [ids[1]]);
  assert.strictEqual(r.list({ state: ['queued'], limit: 100 }).tasks.length, 7);
  const d1 = r.list({ order: 'desc', limit: 2 });
  assert.deepStrictEqual(d1.tasks.map((t) => t.id), [late, ids[6]]);
  assert.deepStrictEqual(r.list({ order: 'desc', limit: 2, cursor: d1.next_cursor }).tasks.map((t) => t.id), [ids[5], ids[4]]);
  assert.strictEqual(code(() => r.list({ cursor: 'garbage' })), 'bad_request');
  assert.strictEqual(code(() => r.list({ state: ['interrupted'] })), 'bad_request');
});

await ok('result / cancel / markDelivered error codes', () => {
  const r = mem();
  const a = r.submit({ text: 'R', source: 'harness' }).task;
  assert.strictEqual(code(() => r.result(a.id)), 'invalid_state', 'result on non-terminal');
  assert.strictEqual(code(() => r.result('task-2026-01-01-000000')), 'task_not_found');
  assert.strictEqual(code(() => r.cancel('task-2026-01-01-000000')), 'task_not_found');
  const d = r.markDelivered(a.id, '2026-12-11T10:00:01.000Z');
  assert.strictEqual(d.delivered_at, '2026-12-11T10:00:01.000Z');
  assert.strictEqual(r.markDelivered(a.id, 'later').delivered_at, '2026-12-11T10:00:01.000Z', 'set once');
  const c = r.cancel(a.id);
  assert.strictEqual(c.pending, false); assert.strictEqual(c.task.state, 'cancelled');
  assert.strictEqual(code(() => r.cancel(a.id)), 'invalid_state', 'cancel on terminal');
  const res = r.result(a.id);
  assert.strictEqual(res.task.state, 'cancelled'); assert.strictEqual(res.final_message, null);
  // task_start for a cancelled (tombstoned) task is ignored
  assert.ok(r.applyLifecycle('task_start', { task: { id: a.id, text: 'R' } }).ignored);
  assert.strictEqual(r.get(a.id).state, 'cancelled');
  // finalizeCancel for a pending running cancel
  const b = r.submit({ text: 'F', source: 'harness' }).task;
  r.applyLifecycle('task_start', { task: { id: b.id, text: 'F' } });
  r.cancel(b.id, 'cancelled_by_office');
  const f = r.finalizeCancel(b.id);
  assert.strictEqual(f.state, 'cancelled'); assert.strictEqual(f.reason, 'cancelled_by_office');
  assert.strictEqual(r.internal(b.id).cancelRequested, null);
  // a failure racing a pending cancel reports the cancel
  const g = r.submit({ text: 'G', source: 'harness' }).task;
  r.applyLifecycle('task_start', { task: { id: g.id, text: 'G' } });
  r.cancel(g.id);
  assert.strictEqual(r.applyLifecycle('task_fail', { task: { id: g.id, text: 'G' }, error: 'aborted' }).task.state, 'cancelled');
});

await ok('onTransition throwing never breaks the registry', () => {
  const r = mem({ onTransition: () => { throw new Error('bus down'); } });
  const a = r.submit({ text: 'T', source: 'harness' }).task;
  r.applyLifecycle('task_start', { task: { id: a.id, text: 'T' } });
  assert.strictEqual(r.get(a.id).state, 'running');
});

console.log(`harnessRegistry smoke: ${pass} passed`);
