// Offline smoke — `autodev start --exit-when-done` (pixel-office
// docs/REMOTE-PR-WORKFLOW.md D5 / 5.3 / 5.4).
//
// Locks:
//   1. firstTaskTimeoutMs: flag (fractional minutes) > AUTODEV_FIRST_TASK_TIMEOUT_MS
//      > AUTODEV_FIRST_TASK_TIMEOUT_MIN > 20 min.
//   2. buildRemoteResult: contract-5.3 shape; done → 0, any failure → 2, none → 3;
//      the headline task is the last one that carried pr / prError.
//   3. ExitWhenDoneWatcher (fake control): never fires on an empty drain before the
//      timeout; fires no_task at the timeout; waits for pending lines and a running
//      turn; a retrying task_fail is not terminal; settles before firing.
//   4. e2e (dummy provider, no office): an empty workspace does NOT exit on the
//      initial drain, exits 3 after a short first-task timeout, remote-result.json
//      is 0600 with status no_task; a TODO task the dummy completes → exit 0,
//      status done, its taskId.
// Run: node test/exitWhenDone.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'out', 'cli.js');
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-exitdone-')));
const HOME = path.join(TMP, 'home');
fs.mkdirSync(HOME, { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const { firstTaskTimeoutMs, buildRemoteResult, ExitWhenDoneWatcher, REMOTE_RESULT_FILE } = await import('../out/core/exitWhenDone.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];
console.log('exitWhenDone smoke');

function mkRoot(name, todo = '# TODO\n\n## Todo\n') {
  const root = path.join(TMP, name);
  fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
  fs.writeFileSync(path.join(root, '.autodev', 'settings.json'), JSON.stringify({ hooksEnabled: false, loopInterval: 1 }));
  fs.writeFileSync(path.join(root, 'TODO.md'), todo);
  return root;
}
function startCli(args, extraEnv = {}) {
  const env = { ...process.env, HOME, USERPROFILE: HOME, NO_COLOR: '1', ...extraEnv };
  for (const k of ['AUTODEV_EXIT_WITH_PARENT', 'AUTODEV_SHUTDOWN_TIMEOUT_MS', 'AUTODEV_GROK_LEADER', 'AUTODEV_EXIT_WHEN_DONE',
    'AUTODEV_FIRST_TASK_TIMEOUT_MIN', 'AUTODEV_FIRST_TASK_TIMEOUT_MS']) { if (!(k in extraEnv)) { delete env[k]; } }
  const child = spawn(process.execPath, [CLI, 'start', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  child.out = '';
  child.stdout.on('data', (d) => { child.out += d; });
  child.stderr.on('data', (d) => { child.out += d; });
  child.text = () => child.out.replace(/\x1b\[[0-9;]*m/g, '');
  child.alive = true;
  child.exited = new Promise((r) => child.once('exit', (code, sig) => { child.alive = false; r({ code, sig }); }));
  return child;
}
const waitFor = async (pred, ms, what) => {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await pred()) { return; } await sleep(50); }
  throw new Error(`timed out waiting for: ${what}`);
};

/** Minimal LoopControl double for the watcher. */
function fakeControl() {
  const listeners = new Set();
  const snap = { current_task_id: null, queue_depth: 0 };
  return {
    snap,
    onLifecycle(l) { listeners.add(l); return () => listeners.delete(l); },
    snapshot() { return { ...snap }; },
    emit(type, p) { for (const l of listeners) { l(type, p); } },
  };
}

try {
  await ok('firstTaskTimeoutMs precedence + fractional minutes', async () => {
    assert.equal(firstTaskTimeoutMs(undefined, {}), 20 * 60_000);
    assert.equal(firstTaskTimeoutMs('0.05', {}), 3000);
    assert.equal(firstTaskTimeoutMs(undefined, { AUTODEV_FIRST_TASK_TIMEOUT_MIN: '2' }), 120_000);
    assert.equal(firstTaskTimeoutMs(undefined, { AUTODEV_FIRST_TASK_TIMEOUT_MS: '1500', AUTODEV_FIRST_TASK_TIMEOUT_MIN: '2' }), 1500);
    assert.equal(firstTaskTimeoutMs('1', { AUTODEV_FIRST_TASK_TIMEOUT_MS: '1500' }), 60_000);
    assert.equal(firstTaskTimeoutMs('junk', { AUTODEV_FIRST_TASK_TIMEOUT_MIN: '-3' }), 20 * 60_000);
  });

  await ok('buildRemoteResult: contract 5.3 shape and exit codes', async () => {
    const none = buildRemoteResult([]);
    assert.deepEqual({ ...none, finishedAt: 'x' }, { status: 'no_task', taskId: null, pr: null, prError: null, exitCode: 3, finishedAt: 'x', tasks: [] });
    const pr = { url: 'u', number: 7, repo: 'o/r', branch: 'autodev/x', base: 'main', state: 'open', created: true, updated: false, headSha: 'abc', commits: 2 };
    const done = buildRemoteResult([{ taskId: 'a', status: 'done', pr, prError: null }, { taskId: 'b', status: 'done', pr: null, prError: null }]);
    assert.equal(done.status, 'done'); assert.equal(done.exitCode, 0); assert.equal(done.taskId, 'a'); assert.deepEqual(done.pr, pr);
    assert.ok(!Number.isNaN(Date.parse(done.finishedAt)));
    const failed = buildRemoteResult([{ taskId: 'a', status: 'failed', pr: null, prError: 'working tree has uncommitted changes' }]);
    assert.equal(failed.status, 'failed'); assert.equal(failed.exitCode, 2); assert.equal(failed.prError, 'working tree has uncommitted changes');
    assert.equal(buildRemoteResult([{ taskId: 'a', status: 'cancelled', pr: null, prError: null }]).exitCode, 2);
  });

  await ok('watcher: no fire on an empty drain before the timeout; no_task at the timeout', async () => {
    const root = mkRoot('w1');
    const c = fakeControl();
    const fired = [];
    const w = new ExitWhenDoneWatcher({ root, control: c, todoPath: () => path.join(root, 'TODO.md'), firstTaskTimeoutMs: 10_000, pollMs: 60_000, onExit: (r, code) => fired.push([r, code]) });
    w.start();
    const t0 = Date.now();
    w.check(t0 + 9_000);
    assert.equal(fired.length, 0);
    w.check(t0 + 10_500);
    assert.equal(fired.length, 1); assert.equal(fired[0][1], 3); assert.equal(fired[0][0].status, 'no_task');
    const f = path.join(root, REMOTE_RESULT_FILE);
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
    assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).status, 'no_task');
    w.check(t0 + 99_000);
    assert.equal(fired.length, 1, 'fires once');
  });

  await ok('watcher: waits for pending lines / a running turn, ignores retrying failures, settles, then done', async () => {
    const root = mkRoot('w2', '# TODO\n\n## Todo\n- [ ] [task-2026-12-12-aaaaa1] one\n- [ ] [task-2026-12-12-aaaaa2] two\n');
    const todo = path.join(root, 'TODO.md');
    const c = fakeControl();
    const fired = [];
    const w = new ExitWhenDoneWatcher({ root, control: c, todoPath: () => todo, firstTaskTimeoutMs: 1000, settleMs: 1000, pollMs: 60_000, onExit: (r, code) => fired.push([r, code]) });
    w.start();
    const t0 = Date.now();
    w.check(t0 + 5000);
    assert.equal(fired.length, 0, 'pending lines count as an arrived task (no no_task)');
    c.emit('task_start', { task: { id: 'task-2026-12-12-aaaaa1' } });
    c.emit('task_fail', { task: { id: 'task-2026-12-12-aaaaa1' }, retrying: true });
    w.check(Date.now() + 5000);
    assert.equal(fired.length, 0, 'a retrying failure is not terminal');
    fs.writeFileSync(todo, '# TODO\n\n## Todo\n- [x] [task-2026-12-12-aaaaa1] one\n- [ ] [task-2026-12-12-aaaaa2] two\n');
    c.emit('task_done', { task: { id: 'task-2026-12-12-aaaaa1' }, pr: { number: 1, url: 'u' } });
    w.check(Date.now() + 5000);
    assert.equal(fired.length, 0, 'task two still pending');
    fs.writeFileSync(todo, '# TODO\n\n## Todo\n- [x] [task-2026-12-12-aaaaa1] one\n- [x] [task-2026-12-12-aaaaa2] two\n');
    c.snap.current_task_id = 'task-2026-12-12-aaaaa2';
    w.check(Date.now() + 5000);
    assert.equal(fired.length, 0, 'a running turn blocks the exit');
    c.snap.current_task_id = null;
    c.emit('task_done', { task: { id: 'task-2026-12-12-aaaaa2' } });
    w.check(Date.now() + 200);
    assert.equal(fired.length, 0, 'settle time');
    w.check(Date.now() + 1500);
    assert.equal(fired.length, 1);
    const [r, code] = fired[0];
    assert.equal(code, 0); assert.equal(r.status, 'done'); assert.equal(r.taskId, 'task-2026-12-12-aaaaa1', 'headline = the PR task');
    assert.deepEqual(r.tasks.map((t) => t.taskId), ['task-2026-12-12-aaaaa1', 'task-2026-12-12-aaaaa2']);
  });

  await ok('e2e: empty workspace does not exit on the initial drain; exits 3 after the first-task timeout', async () => {
    const root = mkRoot('e1');
    const t0 = Date.now();
    const child = startCli([root, '-p', 'dummy', '--exit-when-done', '--first-task-timeout', '0.06']); // 3.6s
    await waitFor(() => /All tasks completed|polling for new tasks|No pending tasks/.test(child.text()) || !child.alive, 15000, 'initial drain');
    await sleep(800);
    assert.ok(child.alive, `still running after the initial empty drain:\n${child.text()}`);
    const { code } = await Promise.race([child.exited, sleep(20000).then(() => ({ code: 'timeout' }))]);
    assert.equal(code, 3, child.text());
    assert.ok(Date.now() - t0 >= 3500, 'not before the timeout');
    const f = path.join(root, '.autodev', 'remote-result.json');
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
    const r = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.equal(r.status, 'no_task'); assert.equal(r.exitCode, 3); assert.equal(r.taskId, null); assert.equal(r.pr, null);
    assert.match(child.text(), /exit-when-done: no task arrived/);
  });

  await ok('e2e: env AUTODEV_EXIT_WHEN_DONE=1 + a task the dummy completes → exit 0, status done', async () => {
    const id = 'task-2026-12-12-d0d0d1';
    const root = mkRoot('e2', `# TODO\n\n## Todo\n- [ ] [${id}] complete the first task\n`);
    const child = startCli([root, '-p', 'dummy'], { AUTODEV_EXIT_WHEN_DONE: '1', AUTODEV_FIRST_TASK_TIMEOUT_MS: '60000' });
    const { code } = await Promise.race([child.exited, sleep(60000).then(() => ({ code: 'timeout' }))]);
    assert.equal(code, 0, child.text());
    const r = JSON.parse(fs.readFileSync(path.join(root, '.autodev', 'remote-result.json'), 'utf8'));
    assert.equal(r.status, 'done', JSON.stringify(r)); assert.equal(r.exitCode, 0); assert.equal(r.taskId, id);
    assert.match(fs.readFileSync(path.join(root, 'TODO.md'), 'utf8'), /\[x\]/);
  });

  console.log(`\n${pass} passed`);
} finally {
  for (const c of children) { if (c.alive) { try { c.kill('SIGKILL'); } catch { /* ignore */ } } }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
process.exit(0);
