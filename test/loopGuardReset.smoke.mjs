// Loop-level no-progress guard, fresh conversation, TODO.md growth (1.10.16).
//
//   1. Pure: pause threshold (env > settings > 6, 0 = off), progress signals,
//      reconcile; the working-tree signature ignores the loop's own files.
//   2. Real loop: N turns that move nothing → loop_paused {reason:'no_progress', …}
//      (office frame + hooks line); resumed by /resume, by a new task and by /new,
//      each with loop_resumed {resumedBy}. A turn that changes a project file is
//      progress and never pauses.
//   3. Fresh conversation: the WS frame agent_reset_conversation → /new; the reset
//      drops queued steers (seen; acked only if sent), clears provider session ids,
//      closes the grok ACP process so the next turn uses session/new (not
//      session/load), archives [x] lines, emits conversation_reset; /clear does the
//      same for a non-Claude provider; a running turn is cancelled first.
//   4. TODO growth: an office task line is capped at ~2000 chars; archived DONE.md
//      lines at ~4 KB.
//
// Offline: fake provider / fake grok ACP agent; HOME isolated.
// Run: node test/loopGuardReset.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolateHome, startFakeLoop, sleep, waitFor } from './fixtures/fakeLoop.mjs';

isolateHome();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
process.env.GROK_BIN = path.join(__dirname, 'fixtures', 'fakeGrokAcpBin.sh');
process.env.FAKE_NODE = process.execPath;
for (const k of ['AUTODEV_GROK_LEADER', 'AUTODEV_GROK_PERSISTENT', 'AUTODEV_NO_PROGRESS_PAUSE_TURNS', 'GROK_HOME']) { delete process.env[k]; }
const METHODS = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'loop-guard-log-')), 'methods.log');
process.env.FAKE_ACP_LOG = METHODS;

const TL = await import('../out/taskLoop.js');
const { TaskLoopRunner } = TL;
const P = await import('../out/pendingSteers.js');
const { WebSocketPoller } = await import('../out/webSocketPoller.js');
const { isKnownSlashCommand } = await import('../out/core/commands.js');
const { getSessionId, saveSessionId } = await import('../out/sessionState.js');
const { pruneTodoToArchive, parseTodo } = await import('../out/todo.js');
const tui = await import('../out/providers/grok/tui.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const hookLines = (root) => {
  try { return fs.readFileSync(path.join(root, '.autodev', 'hooks-events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};
const methods = () => { try { return fs.readFileSync(METHODS, 'utf8').split('\n').filter(Boolean); } catch { return []; } };

console.log('loopGuardReset smoke');

// ── 1. pure ──────────────────────────────────────────────────────────────────
await ok('noProgressPauseTurns: env > settings > 6; 0 = off; junk ignored', () => {
  assert.equal(TL.noProgressPauseTurns(undefined, {}), 6);
  assert.equal(TL.noProgressPauseTurns(4, {}), 4);
  assert.equal(TL.noProgressPauseTurns(4, { AUTODEV_NO_PROGRESS_PAUSE_TURNS: '9' }), 9);
  assert.equal(TL.noProgressPauseTurns(4, { AUTODEV_NO_PROGRESS_PAUSE_TURNS: '0' }), 0);
  assert.equal(TL.noProgressPauseTurns(0, {}), 0);
  assert.equal(TL.noProgressPauseTurns(undefined, { AUTODEV_NO_PROGRESS_PAUSE_TURNS: 'x' }), 6);
});

await ok('reconcileLoopProgress: no baseline → baseline; nothing moved → count; any signal → reset; pause at max', () => {
  const m = { closed: 0, input: 0, head: 'a', tree: 't' };
  let r = TL.reconcileLoopProgress(null, m, 0, 3);
  assert.deepEqual([r.count, r.pause], [0, false]);
  r = TL.reconcileLoopProgress(r.base, { ...m }, r.count, 3); assert.equal(r.count, 1);
  r = TL.reconcileLoopProgress(r.base, { ...m }, r.count, 3); assert.equal(r.count, 2);
  r = TL.reconcileLoopProgress(r.base, { ...m }, r.count, 3); assert.deepEqual([r.count, r.pause], [3, true]);
  for (const [k, v, sig] of [['closed', 1, 'task_closed'], ['input', 1, 'new_input'], ['head', 'b', 'commit'], ['tree', 'u', 'files']]) {
    const x = TL.reconcileLoopProgress(m, { ...m, [k]: v }, 5, 3);
    assert.deepEqual([x.count, x.pause, x.signals], [0, false, [sig]], k);
  }
  assert.equal(TL.reconcileLoopProgress(m, { ...m }, 99, 0).pause, false, 'max 0 = off');
});

await ok('working-tree signature ignores the loop own files (TODO.md, DONE.md, SOUL.md, .autodev, .grok, media/profile); a project file counts', async () => {
  const root = tmp('loop-guard-tree-');
  const r = new TaskLoopRunner();
  r._workspaceRoot = root;
  const todo = path.join(root, 'TODO.md');
  fs.writeFileSync(todo, '- [ ] a\n');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'app.js'), '1');
  const sig0 = r._computeWorkTreeSignature(todo);
  await sleep(15);
  fs.writeFileSync(todo, '- [ ] a — a long "Verified" note the agent keeps rewriting\n');
  fs.writeFileSync(path.join(root, 'DONE.md'), 'x');
  fs.writeFileSync(path.join(root, 'SOUL.md'), 'x');
  fs.writeFileSync(path.join(root, 'JOURNAL.md'), 'x');
  for (const d of ['.autodev', '.grok', 'media/profile']) { fs.mkdirSync(path.join(root, d), { recursive: true }); fs.writeFileSync(path.join(root, d, 'f'), 'x'); }
  assert.equal(r._computeWorkTreeSignature(todo), sig0, 'loop files are not progress');
  fs.writeFileSync(path.join(root, 'src', 'app.js'), '22');
  assert.notEqual(r._computeWorkTreeSignature(todo), sig0, 'a project file is');
});

// ── 2. real loop: pause + resume ─────────────────────────────────────────────
await ok('no-progress guard on a real loop: paused after 2 idle turns; re-sent on reconnect; the /resume frame, a new task and /new each resume it', async () => {
  const L = await startFakeLoop({
    todo: ['- [ ] [task-2026-12-21-aaaaaa] keep checking old claims'],
    settings: { noProgressPauseTurns: 2, maxTaskAttempts: 1000 },
    // The leader's turn: re-edit DONE.md / .autodev, leave the task [~] ("stays open"), close nothing.
    behavior: (t) => {
      if (t.label === 'fresh work') { t.done(); return; }
      try { fs.appendFileSync(path.join(L.root, 'DONE.md'), 'verified again\n'); } catch { /* */ }
      try { fs.writeFileSync(path.join(L.root, '.autodev', 'scratch.json'), String(Date.now())); } catch { /* */ }
      t.progress();
    },
  });
  const paused = () => L.lifecycle.filter((e) => e.type === 'loop_paused');
  const resumed = () => L.lifecycle.filter((e) => e.type === 'loop_resumed');
  try {
    await L.waitFor(() => paused().length === 1, 40000, 'first loop_paused');
    const p = paused()[0].p;
    assert.equal(p.reason, 'no_progress');
    assert.equal(p.turns, 2);
    assert.match(p.since, /^\d{4}-\d\d-\d\dT/);
    assert.match(p.message, /No progress in 2 turns/);
    assert.equal(p.task.id, 'task-2026-12-21-aaaaaa');
    assert.equal(p.workDir, L.root);
    assert.ok('gitRepo' in p && 'gitBranch' in p);
    assert.equal(L.runner.snapshot().loop_state, 'paused');
    const h = hookLines(L.root).find((e) => e.hook_event_name === 'loop_paused');
    assert.ok(h, 'hooks line written');
    assert.equal(h.title, 'Paused: no progress in 2 turns');
    assert.equal(h.reason, 'no_progress');
    const turnsAtPause = L.turns.length;
    await sleep(1500);
    assert.equal(L.turns.length, turnsAtPause, 'no turns while paused');

    // WS reconnect while paused: the office clears its paused state on reconnect, so
    // loop_paused is sent again (frame + hooks line), never agent_online.
    const sent = [];
    L.runner._webhook = { send: (event, payload) => sent.push({ event, payload }) };
    L.runner._reassertPause();
    L.runner._webhook = null;
    assert.deepEqual(sent.map((x) => x.event), ['loop_paused']);
    assert.deepEqual(sent[0].payload, p, 'the same payload (turns, since, task …)');
    assert.equal(hookLines(L.root).filter((e) => e.hook_event_name === 'loop_paused').length, 2);
    assert.equal(paused().length, 2, 'the re-sent frame reached the local listeners too');

    // a) the office's /resume task frame (no DB task id) → command → resumed
    const poller = new WebSocketPoller('wss://x/ws?token=t&endpoint=e', 'key', 'lead');
    poller._todoPath = L.todoPath;
    poller._workspaceRoot = L.root;
    poller.setOnCommand((c) => L.runner._handleCommand(c));
    poller._onFrame(true, 0x1, Buffer.from(JSON.stringify({
      task: { id: 'deliv-resume-1', status: { state: 'TASK_STATE_SUBMITTED' }, metadata: { event: 'user_message', task: { text: '/resume' } } },
    })));
    await L.waitFor(() => resumed().length === 1, 5000, 'loop_resumed after the /resume frame');
    assert.doesNotMatch(L.todoText(), /\/resume/, 'a command, not a task');
    poller.destroy();
    assert.equal(resumed()[0].p.resumedBy, 'resume');
    assert.equal(resumed()[0].p.reason, 'no_progress');
    assert.ok(hookLines(L.root).some((e) => e.hook_event_name === 'loop_resumed' && e.resumedBy === 'resume'));

    // b) a new task from outside
    await L.waitFor(() => paused().length === 3, 40000, 'second loop_paused');
    await L.runner.enqueue('fresh work');
    await L.waitFor(() => resumed().length === 2, 5000, 'loop_resumed after a new task');
    assert.equal(resumed()[1].p.resumedBy, 'new_task');

    // c) a fresh conversation
    await L.waitFor(() => paused().length === 4, 60000, 'third loop_paused');
    assert.equal(L.runner.command('/new'), true);
    await L.waitFor(() => resumed().length === 3, 5000, 'loop_resumed after /new');
    assert.equal(resumed()[2].p.resumedBy, 'conversation_reset');
    assert.ok(L.lifecycle.some((e) => e.type === 'conversation_reset'));
  } finally { await L.stop(); }
});

await ok('a turn that changes a project file is progress — the guard never pauses', async () => {
  let n = 0;
  const L = await startFakeLoop({
    todo: ['- [ ] [task-2026-12-21-bbbbbb] build it'],
    settings: { noProgressPauseTurns: 2, maxTaskAttempts: 1000 },
    behavior: (t) => {
      n++;
      fs.mkdirSync(path.join(L.root, 'src'), { recursive: true });
      fs.writeFileSync(path.join(L.root, 'src', `part${n}.js`), `// ${n}`);
      if (n >= 4) { t.done(); } else { t.progress(); }
    },
  });
  try {
    await L.waitFor(() => L.events('task_done').length === 1, 40000, 'done after 4 working turns');
    assert.equal(L.lifecycle.filter((e) => e.type === 'loop_paused').length, 0);
  } finally { await L.stop(); }
});

// ── 3. fresh conversation ────────────────────────────────────────────────────
await ok('WS agent_reset_conversation → /new; /new is a known command', async () => {
  assert.equal(isKnownSlashCommand('/new'), true);
  const poller = new WebSocketPoller('wss://x/ws?token=t&endpoint=e', 'key', 'lead');
  const cmds = [];
  poller.setOnCommand((c) => cmds.push(c));
  poller._onFrame(true, 0x1, Buffer.from(JSON.stringify({ type: 'agent_reset_conversation' })));
  assert.deepEqual(cmds, ['/new']);
});

function setup(provider = 'grok-acp') {
  const root = tmp('loop-guard-reset-');
  const poller = new WebSocketPoller('wss://x/ws?token=t&endpoint=e', 'key', 'lead');
  poller._workspaceRoot = root;
  const r = new TaskLoopRunner();
  const logs = [];
  const events = [];
  r._workspaceRoot = root;
  r._settings = { todoPath: path.join(root, 'TODO.md'), provider };
  r._cb = { log: (m) => logs.push(m), getActiveProvider: () => provider, onStatusChange: () => {} };
  r._webhookPoller = poller;
  r.onLifecycle((type, p) => events.push({ type, p }));
  return { root, poller, r, logs, events };
}
const acks = (poller) => poller._pendingFrames
  .filter((f) => f?.statusUpdate?.metadata?.event === 'task_ack' && f.statusUpdate.metadata.messageId)
  .map((f) => f.statusUpdate.metadata.messageId);

await ok('resetConversation (grok-acp): steers dropped, session ids cleared, process closed, [x] archived, conversation_reset; next turn = session/new', async () => {
  const { root, poller, r, events } = setup('grok-acp');
  // A live grok conversation with a saved session id.
  const first = await tui.ensureGrokAcpSteer(root, 'grok-acp', undefined, 'hello', () => {}, 'k0');
  assert.equal(first.clean, true);
  assert.equal(getSessionId(root, 'grok-acp'), 'fake-1');
  saveSessionId(root, 'claude-cli', 'claude-old');
  // Without a reset a new process resumes it (session/load).
  tui.closeAllGrokTuiSessions();
  fs.writeFileSync(METHODS, '');
  await tui.ensureGrokAcpSteer(root, 'grok-acp', undefined, 'again', () => {}, 'k1');
  assert.ok(methods().includes('session/load'), `resumed: ${methods()}`);
  assert.equal(tui.hasGrokAcpSession(root), true);

  P.enqueuePendingSteer(root, { id: 'q-sent', text: 'seen once', ts: Date.now(), messageId: 'm-sent', attempts: 1, sent: true });
  P.enqueuePendingSteer(root, { id: 'q-new', text: 'never sent', ts: Date.now(), messageId: 'm-new' });
  fs.writeFileSync(path.join(root, 'TODO.md'), ['# TODO', '', '- [x] [task-2026-12-20-111111] old done one', '- [x] [task-2026-12-20-222222] old done two', '- [ ] [task-2026-12-21-333333] still open', ''].join('\n'));

  await r.resetConversation('/new');

  assert.equal(P.readPendingSteers(root).length, 0, 'queue dropped');
  assert.ok(poller._seenTaskIds.has('q-sent') && poller._seenTaskIds.has('q-new'), 'both marked seen');
  assert.deepEqual(acks(poller), ['m-sent'], 'Delivered ack only for the one that was sent');
  assert.equal(getSessionId(root, 'grok-acp'), undefined);
  assert.equal(getSessionId(root, 'claude-cli'), undefined, 'every provider with a saved id');
  assert.equal(tui.hasGrokAcpSession(root), false, 'the grok process was closed');
  const todo = parseTodo(path.join(root, 'TODO.md'));
  assert.deepEqual(todo.map((t) => t.id), ['task-2026-12-21-333333'], 'finished lines archived');
  assert.match(fs.readFileSync(path.join(root, 'DONE.md'), 'utf8'), /old done one[\s\S]*old done two/);
  const ev = events.find((e) => e.type === 'conversation_reset');
  assert.ok(ev, 'conversation_reset emitted');
  assert.deepEqual(
    { source: ev.p.source, provider: ev.p.provider, steersDropped: ev.p.steersDropped, archived: ev.p.archived, cancelledTask: ev.p.cancelledTask, workDir: ev.p.workDir },
    { source: '/new', provider: 'grok-acp', steersDropped: 2, archived: 2, cancelledTask: null, workDir: root },
  );
  assert.match(ev.p.message, /Fresh conversation \(\/new\)/);
  assert.ok('gitRepo' in ev.p && 'gitBranch' in ev.p);
  const h = hookLines(root).find((e) => e.hook_event_name === 'conversation_reset');
  assert.ok(h && h.title === 'Fresh conversation' && h.source === '/new');

  // The next turn starts a brand-new conversation.
  fs.writeFileSync(METHODS, '');
  await tui.ensureGrokAcpSteer(root, 'grok-acp', undefined, 'after reset', () => {}, 'k2');
  assert.ok(methods().includes('session/new') && !methods().includes('session/load'), `fresh: ${methods()}`);
  tui.closeAllGrokTuiSessions();
});

await ok('/clear on a non-Claude provider does the reset; on Claude it keeps the Claude clear', async () => {
  const g = setup('grok-acp');
  assert.equal(g.r.command('/clear'), true);
  await waitFor(() => g.events.some((e) => e.type === 'conversation_reset'), 5000, 'reset via /clear');
  assert.equal(g.events.find((e) => e.type === 'conversation_reset').p.source, '/clear');
  const c = setup('claude-cli');
  c.r.command('/clear');
  await sleep(100);
  assert.equal(c.events.some((e) => e.type === 'conversation_reset'), false);
  assert.ok(c.logs.some((l) => /clearing Claude session/.test(l)));
});

await ok('/new during a running turn cancels it first, then resets', async () => {
  const A = 'task-2026-12-21-cccccc';
  const L = await startFakeLoop({ todo: [`- [ ] [${A}] long running`], behavior: () => { /* never ends by itself */ } });
  try {
    await L.waitFor(() => L.runner.currentTaskId === A && L.turns.length === 1, 10000, 'running');
    await sleep(100);
    assert.equal(L.runner.command('/new'), true);
    await L.waitFor(() => L.lifecycle.some((e) => e.type === 'conversation_reset'), 15000, 'reset');
    const ev = L.lifecycle.find((e) => e.type === 'conversation_reset');
    assert.equal(ev.p.cancelledTask?.id, A);
    assert.equal(L.cancels.length, 1, 'the provider turn was stopped');
    // The cancelled line is history: the reset archived it to DONE.md with the other finished ones.
    assert.doesNotMatch(L.todoText(), /long running/);
    assert.match(fs.readFileSync(path.join(L.root, 'DONE.md'), 'utf8'), /long running.*\(cancelled\)/);
  } finally { await L.stop(); }
});

// ── 4. TODO growth ───────────────────────────────────────────────────────────
await ok('an office task line is capped at ~2000 chars + "… (full text in the office)" (attachments kept)', async () => {
  const root = tmp('loop-guard-todo-');
  const todo = path.join(root, 'TODO.md');
  fs.writeFileSync(todo, '# TODO\n');
  const poller = new WebSocketPoller('wss://x/ws?token=t&endpoint=e', 'key', 'slug');
  poller._todoPath = todo;
  poller._workspaceRoot = root;
  poller._sendTaskAck = () => {};
  const DB = 'abcdefabcdef0456';
  poller._onFrame(true, 0x1, Buffer.from(JSON.stringify({
    task: { id: 'delivery-big', status: { state: 'TASK_STATE_SUBMITTED' },
      metadata: { event: 'user_message', taskId: DB, task: { text: 'Verified. ' + 'w'.repeat(25000) },
        parts: [{ kind: 'file', file: { name: 'shot.png', uri: 'https://office/x/shot.png' } }] } },
  })));
  await sleep(100);
  const line = parseTodo(todo).find((t) => t.id === DB);
  assert.ok(line, 'appended');
  assert.ok(line.text.length < 2200, `capped: ${line.text.length}`);
  assert.match(line.text, /… \(full text in the office\) \[attachment: https:\/\/office\/x\/shot\.png\]$/);
  poller.destroy();
});

await ok('archived DONE.md lines are capped at ~4 KB', () => {
  const root = tmp('loop-guard-archive-');
  const todo = path.join(root, 'TODO.md');
  fs.writeFileSync(todo, ['# TODO', '', `- [x] [task-2026-12-20-444444] huge ${'v'.repeat(10000)}`, '- [ ] [task-2026-12-21-555555] open', ''].join('\n'));
  assert.equal(pruneTodoToArchive(todo, root), 1);
  const done = fs.readFileSync(path.join(root, 'DONE.md'), 'utf8').split('\n').find((l) => l.includes('task-2026-12-20-444444'));
  assert.ok(done.length <= 4096 + 40, `capped: ${done.length}`);
  assert.match(done, /… \(truncated in the archive\)$/);
  assert.match(fs.readFileSync(todo, 'utf8'), /still|open/);
});

console.log(`loopGuardReset: ${pass} passed`);
process.exit(0);
