// Harness engine (P1 integration) — the HookBus + TaskRegistry live inside a REAL
// TaskLoopRunner (scripted fake provider, no network). Locks:
//   1. submit → queued → task.delivered → running(turn.started) → tool/message/usage
//      → turn.ended → succeeded; seq strictly monotonic; registry result + final
//      message + usage; idempotent submit (same key → same task, one TODO line);
//      agent.state / todo.updated / steer.accepted are published; snapshot (§4.3).
//   2. cancel queued + cancel running → `cancelled` (task.state) and the loop
//      picks the next task.
//   3. forced done (give_up) → succeeded{verified:false, reason:forced_done}.
//   4. hard fail → retrying → failed{retries_exhausted}; line in `## Failed`;
//      G2 counters mirrored into the registry (persisted).
//   5. stranded `[~]` at startup → interrupted → queued → running → succeeded.
//   6. priority:'high' is picked next.
//   7. a hook line STAMPED by a child process (no _hb, `_task_id` read from
//      current-turn.json) during task A but TAILED after task B started keeps A.
//   8. restart: tasks.json reloads the registry (0600); runner.harness is null after stop.
// Run: node test/harnessEngine.e2e.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { isolateHome, startFakeLoop, sleep, waitFor } from './fixtures/fakeLoop.mjs';

isolateHome();
const { TaskRegistry } = await import('../out/harness/registry.js');
const { HookBus } = await import('../out/core/hookBus.js');
const { AutoDev, HarnessEngine } = await import('../out/sdk/index.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
console.log('harnessEngine e2e smoke');

/** Attach to a fake loop's engine and record every event from seq 1. */
async function attach(L) {
  await waitFor(() => !!L.runner.harness, 10000, 'harness engine');
  const h = L.runner.harness;
  const events = [];
  h.bus.subscribe({ since: `${h.bus.epoch}:0`, include: { thinking: true } }, (ev) => { events.push(ev); });
  return { h, events };
}
const states = (events, id) => events.filter((e) => e.type === 'task.state' && e.task_id === id).map((e) => e.data.to);
const assertMonotonic = (events) => {
  for (let i = 1; i < events.length; i++) {
    assert.ok(events[i].seq > events[i - 1].seq, `seq not monotonic at ${i}: ${events[i - 1].seq} → ${events[i].seq}`);
  }
};

// ── 0. one stable-id function family (loop backfill == registry adoption) ─────
await ok('stableIdsForLines == stableIdForLine per line; registry adoption uses the same ids', async () => {
  const todo = await import('../out/todo.js');
  const lines = todo.parseTodoContent([
    '## Todo', '- [ ] dup', '- [ ] [task-2026-12-11-abcdef] has id', '- [ ] dup', '- [~] other', '- [ ] dup',
  ].join('\n'));
  const batch = todo.stableIdsForLines(lines);
  assert.deepStrictEqual(batch, lines.map((t) => todo.stableIdForLine(lines, t)));
  assert.strictEqual(new Set(batch).size, batch.length, 'duplicates get distinct ids');
  const r = new TaskRegistry({ persist: false });
  const res = r.adoptFromTodo(lines, { startup: true });
  assert.deepStrictEqual(res.needsIdWriteBack.map((w) => w.id), batch.filter((id, i) => !lines[i].id));
});

// ── 1. happy path ────────────────────────────────────────────────────────────
await ok('submit → queued → delivered → running → tool/message/usage → succeeded (monotonic seq, result)', async () => {
  let release = false;
  const L = await startFakeLoop({
    todo: [],
    behavior: async (t) => {
      if (t.label !== 'write the report') { t.done(); return; }
      const bus = HookBus.get(L.root);
      bus.record({ hook_event_name: 'PreToolUse', event_type: 'tool_start', provider: 'dummy', tool_name: 'Bash', tool_use_id: 'call-1', tool_input: { command: 'ls' } });
      bus.record({ hook_event_name: 'PostToolUse', event_type: 'tool_end', provider: 'dummy', tool_name: 'Bash', tool_use_id: 'call-1', tool_response: 'a\nb' });
      bus.record({ hook_event_name: 'Usage', event_type: 'usage', provider: 'dummy', usage: { inputTokens: 120, outputTokens: 30, contextPct: 12 } });
      bus.record({ hook_event_name: 'Notification', event_type: 'notification', provider: 'dummy', message: 'The report is written.' });
      while (!release) { await sleep(20); }
      t.done();
    },
  });
  try {
    const { h, events } = await attach(L);
    assert.ok(h.engine instanceof HarnessEngine);
    assert.strictEqual(HarnessEngine.get(L.root), h.engine);
    const a = await h.engine.submit({ text: 'write the report', idempotency_key: 'k-1' });
    assert.strictEqual(a.created, true);
    assert.ok(['queued', 'running'].includes(a.task.state), a.task.state); // the loop may pick it at once
    assert.strictEqual(a.task.transitions[0].to, 'queued');
    const again = await h.engine.submit({ text: 'write the report', idempotency_key: 'k-1' });
    assert.strictEqual(again.created, false);
    assert.strictEqual(again.task.id, a.task.id, 'idempotent by key');
    const id = a.task.id;
    assert.strictEqual(L.todoText().split(`[${id}]`).length - 1, 1, 'one TODO line');
    await waitFor(() => h.registry.get(id)?.state === 'running', 10000, 'running');
    // verifier confirmation → task.delivered (drive the 10 s poller by hand)
    L.runner._enqueuer.tick(); L.runner._enqueuer.tick();
    await waitFor(() => !!h.registry.get(id)?.delivered_at, 5000, 'delivered');
    // a steer while the task runs → steer.accepted
    await L.runner.steer('also add a summary');
    release = true;
    await waitFor(() => h.registry.get(id)?.state === 'succeeded', 15000, 'succeeded');
    await sleep(100); // async subscriber delivery
    const mine = events.filter((e) => e.task_id === id);
    const types = mine.map((e) => e.type);
    for (const t of ['task.state', 'task.delivered', 'turn.started', 'tool.started', 'tool.ended', 'usage', 'message', 'turn.ended']) {
      assert.ok(types.includes(t), `missing ${t}: ${types.join(',')}`);
    }
    assert.deepStrictEqual(states(events, id), ['queued', 'running', 'succeeded']);
    const idx = (pred) => mine.findIndex(pred);
    assert.ok(idx((e) => e.type === 'task.state' && e.data.to === 'running') < idx((e) => e.type === 'turn.started'), 'running before turn.started');
    assert.ok(idx((e) => e.type === 'turn.ended') < idx((e) => e.type === 'task.state' && e.data.to === 'succeeded'), 'turn.ended before succeeded');
    const ended = mine.find((e) => e.type === 'turn.ended');
    assert.strictEqual(ended.data.outcome, 'end_turn');
    assert.ok(typeof ended.data.duration_ms === 'number');
    assertMonotonic(events);
    const res = h.registry.result(id);
    assert.strictEqual(res.task.verified, true);
    assert.strictEqual(res.task.reason, 'agent_done');
    assert.strictEqual(res.task.source, 'harness');
    assert.match(res.final_message ?? '', /The report is written\./);
    assert.strictEqual(res.usage.input_tokens, 120);
    const succ = res.task.transitions.find((x) => x.to === 'succeeded');
    assert.strictEqual(succ.seq, events.find((e) => e.type === 'task.state' && e.task_id === id && e.data.to === 'succeeded').seq, 'seq stamped into transitions');
    assert.ok(res.task.first_seq <= res.task.last_seq);
    // agent.state, todo.updated, steer.accepted
    assert.ok(events.some((e) => e.type === 'agent.state' && e.data.loop_state === 'running'));
    assert.ok(events.some((e) => e.type === 'agent.state' && e.data.loop_state === 'idle'));
    await h.engine.scanTodo();
    await sleep(50);
    const todoEv = events.filter((e) => e.type === 'todo.updated');
    assert.ok(todoEv.some((e) => e.data.items.some((it) => it.id === id && it.state === 'completed')), JSON.stringify(todoEv.map((e) => e.data)));
    assert.ok(events.some((e) => e.type === 'steer.accepted'), 'steer.accepted');
    const acc = events.find((e) => e.type === 'steer.accepted');
    const del = events.find((e) => e.type === 'steer.delivered' && e.data.steer_id === acc.data.steer_id);
    if (del) { assert.ok(del.seq > acc.seq, 'accepted before delivered'); }
    // snapshot §4.3
    const snap = h.engine.snapshot();
    for (const k of ['root', 'provider', 'model', 'loop_state', 'liveness', 'current_task_id', 'queue_depth', 'usage', 'office_bound', 'epoch', 'seq', 'started_at', 'version']) {
      assert.ok(k in snap, `snapshot.${k}`);
    }
    assert.strictEqual(snap.liveness, 'ok');
    assert.strictEqual(snap.office_bound, false);
    assert.strictEqual(snap.epoch, h.bus.epoch);
    assert.strictEqual(AutoDev.loop.harness, null, 'sdk loop (not started) has no harness');
  } finally { await L.stop(); }
});

// ── 2. cancel queued + running ───────────────────────────────────────────────
const A = 'task-2026-12-11-e00001';
const B = 'task-2026-12-11-e00002';
await ok('cancel queued → cancelled now; cancel running → cancelled after the finalizer; loop picks the next', async () => {
  const L = await startFakeLoop({
    todo: [`- [ ] [${A}] hang forever`, `- [ ] [${B}] quick one`],
    behavior: (t) => { if (t.label === 'quick one') { t.done(); } },
  });
  try {
    const { h, events } = await attach(L);
    await waitFor(() => h.registry.get(A)?.state === 'running', 10000, 'A running');
    const c = await h.engine.submit({ text: 'never run me' });
    const q = await h.engine.cancel(c.task.id);
    assert.strictEqual(q.pending, false);
    assert.strictEqual(q.task.state, 'cancelled');
    assert.strictEqual(q.task.reason, 'cancelled_by_client');
    const r = await h.engine.cancel(A, 'cancelled_by_client');
    assert.strictEqual(r.pending, true);
    assert.strictEqual(r.loop, 'cancelling');
    const final = await r.done;
    await waitFor(() => h.registry.get(A)?.state === 'cancelled', 5000, 'A cancelled');
    assert.ok(final);
    await waitFor(() => h.registry.get(B)?.state === 'succeeded', 15000, 'B succeeded');
    await sleep(50);
    assert.deepStrictEqual(states(events, c.task.id), ['queued', 'cancelled']);
    assert.deepStrictEqual(states(events, A).slice(-1), ['cancelled']);
    const endA = events.find((e) => e.type === 'turn.ended' && e.task_id === A);
    assert.strictEqual(endA?.data.outcome, 'cancelled', 'turn.ended{cancelled}');
    assert.strictEqual(L.dispatches('never run me'), 0);
    assert.match(L.todoText(), new RegExp(`\\[x\\].*\\[${c.task.id}\\] never run me \\(cancelled\\)`));
    assertMonotonic(events);
  } finally { await L.stop(); }
});

// ── 3. forced done ───────────────────────────────────────────────────────────
const F = 'task-2026-12-11-e0000f';
await ok('give_up forced [x] → succeeded{verified:false, reason:forced_done}', async () => {
  const L = await startFakeLoop({ todo: [`- [ ] [${F}] forgetful agent`], behavior: (t) => t.exit(0) });
  try {
    const { h, events } = await attach(L);
    await waitFor(() => h.registry.get(F)?.state === 'succeeded', 30000, 'forced done');
    const t = h.registry.get(F);
    assert.strictEqual(t.verified, false);
    assert.strictEqual(t.reason, 'forced_done');
    await sleep(50);
    const ev = events.find((e) => e.type === 'task.state' && e.task_id === F && e.data.to === 'succeeded');
    assert.strictEqual(ev.data.verified, false);
  } finally { await L.stop(); }
});

// ── 4. hard fail → retrying → failed ─────────────────────────────────────────
const H = 'task-2026-12-11-e00004';
let hardRoot;
await ok('hard fail → retrying → failed{retries_exhausted}; ## Failed; G2 counters mirrored', async () => {
  const L = await startFakeLoop({
    todo: [`- [ ] [${H}] broken provider`],
    settings: { maxProviderRetries: 1 },
    behavior: (t) => t.hardFail(),
  });
  hardRoot = L.root;
  try {
    const { h, events } = await attach(L);
    await waitFor(() => h.registry.get(H)?.state === 'failed', 30000, 'failed');
    const t = h.registry.get(H);
    assert.strictEqual(t.reason, 'retries_exhausted');
    assert.deepStrictEqual(states(events, H), ['queued', 'running', 'retrying', 'running', 'failed']);
    assert.match(L.todoText(), new RegExp(`## Failed\\n- \\[x\\] \\d{4}-\\d{2}-\\d{2} \\[${H}\\] broken provider \\(failed: `));
    const internal = h.registry.internal(H);
    assert.strictEqual(internal.blocked, true, 'blocked mirrored');
    assert.strictEqual(internal.hardFailAttempts, 2, 'hard-fail attempts mirrored');
    const ended = events.filter((e) => e.type === 'turn.ended' && e.task_id === H).map((e) => e.data.outcome);
    assert.ok(ended.length >= 1 && ended.every((o) => o !== 'end_turn'), `hard-fail turns are not end_turn: ${ended}`);
  } finally { await L.stop(); }
  const reloaded = new TaskRegistry({ root: hardRoot });
  assert.strictEqual(reloaded.get(H).state, 'failed');
  assert.strictEqual(reloaded.internal(H).hardFailAttempts, 2, 'counters persisted (G2)');
});

// ── 5. stranded at startup ───────────────────────────────────────────────────
const S = 'task-2026-12-11-e00005';
await ok('stranded [~] at startup → interrupted → queued → running → succeeded', async () => {
  const L = await startFakeLoop({ todo: [`- [~] [${S}] left half done`], behavior: (t) => t.done() });
  try {
    const { h, events } = await attach(L);
    await waitFor(() => h.registry.get(S)?.state === 'succeeded', 20000, 'succeeded');
    await sleep(50);
    assert.deepStrictEqual(states(events, S), ['running', 'interrupted', 'queued', 'running', 'succeeded']);
    const q = events.find((e) => e.type === 'task.state' && e.task_id === S && e.data.to === 'queued');
    assert.strictEqual(q.data.reason, 'stranded');
  } finally { await L.stop(); }
});

// ── 5b. the stranded sweep's local frame (never sent to the office) ──────────
await ok('task_stranded (local frame): running → interrupted → queued{stranded}; queued → no-op', async () => {
  const steps = [];
  const r = new TaskRegistry({ persist: false, onTransition: (t, s) => { steps.push(`${s.from}>${s.to}`); } });
  r.applyLifecycle('task_start', { task: { id: S, text: 'x' } });
  const res = r.applyLifecycle('task_stranded', { task: { id: S, text: 'x' }, reason: 'stranded', count: 1, max: 3 });
  assert.strictEqual(res.task.state, 'queued');
  assert.strictEqual(res.task.reason, 'stranded');
  assert.strictEqual(r.internal(S).strandCount, 1);
  assert.deepStrictEqual(steps.slice(-2), ['running>interrupted', 'interrupted>queued']);
  assert.strictEqual(r.applyLifecycle('task_stranded', { task: { id: S, text: 'x' } }).steps.length, 0);
});

// ── 6. priority high ─────────────────────────────────────────────────────────
await ok("priority:'high' is picked next", async () => {
  let release = false;
  const L = await startFakeLoop({
    todo: [`- [ ] [${A}] blocker`],
    behavior: async (t) => { if (t.label === 'blocker') { while (!release) { await sleep(20); } } t.done(); },
  });
  try {
    const { h } = await attach(L);
    await waitFor(() => h.registry.get(A)?.state === 'running', 10000, 'blocker running');
    const n = await h.engine.submit({ text: 'normal one' });
    const hi = await h.engine.submit({ text: 'urgent one', priority: 'high' });
    release = true;
    await waitFor(() => h.registry.get(n.task.id)?.state === 'succeeded', 20000, 'both done');
    const starts = L.events('task_start').map((e) => e.p.task.id);
    assert.deepStrictEqual(starts, [A, hi.task.id, n.task.id]);
    assert.strictEqual(h.registry.get(hi.task.id).priority, 'high');
  } finally { await L.stop(); }
});

// ── 7. child-process line stamped during A, tailed during B ──────────────────
await ok('hook line stamped by a child during A, tailed after B started → task A', async () => {
  let releaseB = false;
  let child;
  const L = await startFakeLoop({
    todo: [`- [ ] [${A}] task a`, `- [ ] [${B}] task b`],
    behavior: async (t) => {
      if (t.label === 'task a') {
        // What a hook script does: read current-turn.json at WRITE time, stamp the line.
        const script = `
          const fs = require('fs'), path = require('path'); const root = process.argv[1];
          const ct = JSON.parse(fs.readFileSync(path.join(root, '.autodev', 'current-turn.json'), 'utf8'));
          const line = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'child-call-1',
            tool_input: { command: 'echo hi' }, timestamp: new Date().toISOString(), _task_id: ct.task_id, _turn_id: ct.turn_id });
          fs.writeFileSync(path.join(root, 'child-ready'), String(ct.task_id));
          const go = path.join(root, 'child-go');
          const iv = setInterval(() => { if (fs.existsSync(go)) { fs.appendFileSync(path.join(root, '.autodev', 'hooks-events.jsonl'), line + '\\n'); clearInterval(iv); } }, 20);`;
        child = spawn(process.execPath, ['-e', script, L.root], { stdio: 'ignore' });
        await waitFor(() => fs.existsSync(path.join(L.root, 'child-ready')), 10000, 'child stamped');
        t.done();
      } else {
        while (!releaseB) { await sleep(20); }
        t.done();
      }
    },
  });
  try {
    const { h, events } = await attach(L);
    await waitFor(() => h.bus.currentTurn?.task_id === B, 15000, 'B turn open');
    assert.strictEqual(fs.readFileSync(path.join(L.root, 'child-ready'), 'utf8'), A, 'child stamped task A');
    const ct = JSON.parse(fs.readFileSync(path.join(L.root, '.autodev', 'current-turn.json'), 'utf8'));
    assert.deepStrictEqual({ task_id: ct.task_id, turn_id: ct.turn_id }, { task_id: B, turn_id: 't-1' }, 'one writer, loop format');
    assert.strictEqual(ct.pid, process.pid, 'current-turn.json names its writer (B3)');
    fs.writeFileSync(path.join(L.root, 'child-go'), '1');
    await waitFor(() => events.some((e) => e.type === 'tool.started' && e.data.call_id === 'child-call-1'), 5000, 'tailed line');
    const ev = events.find((e) => e.type === 'tool.started' && e.data.call_id === 'child-call-1');
    assert.strictEqual(ev.task_id, A, 'kept task A');
    assert.strictEqual(ev.turn_id, 't-1');
    assert.ok(!ev.data.task_id_inferred, 'stamped, not inferred');
    assert.ok(h.registry.get(A).last_seq >= ev.seq, 'folded into task A');
    releaseB = true;
    await waitFor(() => h.registry.get(B)?.state === 'succeeded', 10000, 'B done');
  } finally { releaseB = true; child?.kill(); await L.stop(); }
});

// ── 8. restart: registry reload, handle gone ─────────────────────────────────
await ok('after stop: runner.harness null, current-turn.json removed by the bus, tasks.json 0600 reloads', async () => {
  const L = await startFakeLoop({ todo: [`- [ ] [${S}] one`], behavior: (t) => t.done() });
  let h;
  try {
    ({ h } = await attach(L));
    await waitFor(() => h.registry.get(S)?.state === 'succeeded', 15000, 'done');
  } finally { await L.stop(); }
  await waitFor(() => L.runner.harness === null, 5000, 'harness closed');
  assert.strictEqual(h.engine.closed, true);
  assert.strictEqual(HookBus.get(L.root), undefined, 'engine closed the bus it created');
  assert.strictEqual(HarnessEngine.get(L.root), undefined);
  assert.strictEqual(fs.existsSync(path.join(L.root, '.autodev', 'current-turn.json')), false);
  const file = path.join(L.root, '.autodev', 'harness', 'tasks.json');
  if (process.platform !== 'win32') { assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600); }
  const r = new TaskRegistry({ root: L.root });
  assert.strictEqual(r.get(S).state, 'succeeded');
  assert.strictEqual(r.get(S).verified, true);
});

console.log(`harnessEngine e2e smoke: ${pass} passed`);
process.exit(0);
