// Shared offline harness for the LoopControl / cancel-invariant smokes: runs a
// REAL TaskLoopRunner on a temp workspace with a scripted fake provider (the
// 'dummy' id, CLI-shaped: per-message stdout/exit files) — no network, no model.
//
//   const L = await startFakeLoop({ todo: [...lines], behavior: (turn) => … });
//   await L.waitFor(() => …, ms, 'what');
//   await L.stop();
//
// A turn's behavior gets helpers: done() marks the line [x] + exit 0, doneNoExit()
// marks [x] only, exit(code), hardFail() writes a StopFailure hook + exit 1.
// cancelProviderTurn is wired so the "provider" observes the abort (turn.aborted).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(pred, ms, what) {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await pred()) { return; } await sleep(20); }
  throw new Error(`timed out waiting for: ${what}`);
}

/** A temp folder that goes when the test process ends, however it ends. */
const made = [];
process.on('exit', () => { for (const d of made) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* still in use */ } } });
function tempDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(d);
  return d;
}

/** Isolate HOME so no user ~/.autodev config leaks in. Call before importing out/. */
export function isolateHome() {
  const home = tempDir('autodev-fakeloop-home-');
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return home;
}

export async function startFakeLoop({
  todo, behavior, settings = {}, files = {}, cancelTimeoutMs = 3000,
  /** ms sendToAi takes BEFORE the turn exists (ACP startup / ensureReady). */
  sendDelayMs = 0,
  /** What cancelProviderTurn reports. false = the provider could NOT stop the turn (it keeps running). */
  cancelResult = true,
  /** Extra / overriding LoopCallbacks (e.g. launcher). */
  callbacks: extraCallbacks = {},
  /** Provider id the loop believes it runs. */
  provider = 'dummy',
  /** Raw TODO.md content (overrides `todo`). */
  todoRaw,
}) {
  const { TaskLoopRunner } = await import('../../out/taskLoop.js');
  const { NodeFileWatcher } = await import('../../out/core/adapters.js');
  const { newMessageOutput } = await import('../../out/sessionState.js');
  const { parseTodo, markDone, markInProgress } = await import('../../out/todo.js');

  const root = tempDir('autodev-fakeloop-');
  fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
  fs.writeFileSync(path.join(root, '.autodev', 'settings.json'), JSON.stringify({
    provider, loopInterval: 1, resumeSession: true, ...settings,
  }, null, 2));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  const todoPath = path.join(root, 'TODO.md');
  fs.writeFileSync(todoPath, todoRaw ?? ['# TODO', '', '## Todo', ...todo, ''].join('\n'));

  const runner = new TaskLoopRunner();
  runner.cancelTimeoutMs = cancelTimeoutMs;
  const logs = [];
  const turns = [];
  const lifecycle = [];
  const cancels = [];
  let current = null;
  runner.onLifecycle((type, p) => lifecycle.push({ type, p }));

  const findLine = (label) => parseTodo(todoPath).find((t) => t.text === label);
  const mkTurn = (label, prompt, exitFile, stdoutFile) => {
    const turn = {
      label, prompt, exitFile, stdoutFile, aborted: false,
      reminder: /ACTION REQUIRED|REMINDER: you have an unfinished task/.test(prompt),
      done() { const t = findLine(label); if (t) { markDone(todoPath, t); } fs.writeFileSync(exitFile, '0\n'); },
      doneNoExit() { const t = findLine(label); if (t) { markDone(todoPath, t); } },
      exit(code) { fs.writeFileSync(exitFile, `${code}\n`); },
      /** Mark the line [~] (deferred / in progress) and exit 0. */
      progress() { const t = findLine(label); if (t) { markInProgress(todoPath, t); } fs.writeFileSync(exitFile, '0\n'); },
      hardFail() {
        fs.appendFileSync(path.join(root, '.autodev', 'hooks-events.jsonl'), JSON.stringify({
          hook_event_name: 'StopFailure', event_type: 'stop_failure', error: 'boom', timestamp: new Date().toISOString(),
        }) + '\n');
        fs.writeFileSync(exitFile, '1\n');
      },
    };
    return turn;
  };

  const callbacks = {
    workspaceRoot: root,
    fileWatcher: new NodeFileWatcher(),
    log: (m) => logs.push(String(m)),
    onStatusChange: () => {},
    getActiveProvider: () => provider,
    sendToAi: async (prompt, label) => {
      if (sendDelayMs) { await sleep(sendDelayMs); }
      const { exitFile, stdoutFile } = newMessageOutput(root, provider);
      fs.writeFileSync(exitFile, '');
      fs.writeFileSync(stdoutFile, '');
      const turn = mkTurn(label, prompt, exitFile, stdoutFile);
      current = turn;
      turns.push(turn);
      setTimeout(() => { try { behavior(turn); } catch (e) { logs.push(`behavior threw: ${e}`); } }, 10);
    },
    cancelProviderTurn: async () => {
      const t = current;
      cancels.push(t?.label ?? null);
      if (!cancelResult) { return false; } // the turn keeps running
      if (t) { t.aborted = true; try { if (!fs.readFileSync(t.exitFile, 'utf8').trim()) { fs.writeFileSync(t.exitFile, '130\n'); } } catch { /* */ } }
      return true;
    },
    ...extraCallbacks,
  };
  const started = runner.start(callbacks);

  return {
    root, todoPath, runner, logs, turns, lifecycle, cancels,
    waitFor,
    todoText: () => fs.readFileSync(todoPath, 'utf8'),
    line: (id) => parseTodo(todoPath).find((t) => t.id === id),
    /** Real (non-reminder) dispatches of a task label. */
    dispatches: (label) => turns.filter((t) => t.label === label && !t.reminder).length,
    reminders: (label) => turns.filter((t) => t.label === label && t.reminder).length,
    events: (type, id) => lifecycle.filter((e) => e.type === type && (!id || e.p?.task?.id === id)),
    async stop() {
      runner.stop();
      await Promise.race([started, sleep(5000)]);
    },
  };
}
