// A reauth pause must keep the process alive until retry or stop.
// The login watcher used to be unref'd, and a pause with no resume timer held
// no referenced handle, so Node exited 0 while the log said it was pausing.
// Providers whose sign-in is not a file never start that watcher at all.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { makeTmp } from './_tmp.mjs';

const HOME = makeTmp('reauth-pause-');
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
delete process.env.GROK_HOME;
delete process.env.CLAUDE_CONFIG_DIR;

const require = createRequire(import.meta.url);
const { TaskLoopRunner } = require('../out/taskLoop.js');

let n = 0;
const ok = async (name, fn) => { await fn(); n++; console.log(`  ✓ ${name}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function timeoutCount() {
  return process.getActiveResourcesInfo().filter((k) => k === 'Timeout').length;
}

await ok('a pause with no resume timer holds a referenced timer, and retry clears it', async () => {
  const loop = new TaskLoopRunner();
  const before = timeoutCount();
  const stop = loop._watchLogin('opencode');
  assert.equal(timeoutCount(), before, 'opencode has no login file to watch');
  const pending = loop._pauseLoop();
  assert.ok(timeoutCount() > before, 'the pause itself must hold the event loop');
  assert.equal(loop._pauseHold && loop._pauseHold.hasRef(), true);
  assert.equal(loop._state, 'paused');
  loop.retry();
  await pending;
  stop();
  assert.equal(timeoutCount(), before, 'retry drops the hold');
  assert.equal(loop._pauseHold, null);
  assert.equal(loop._state, 'running');
});

await ok('stop drops the same hold', async () => {
  const loop = new TaskLoopRunner();
  const before = timeoutCount();
  const pending = loop._pauseLoop();
  assert.ok(timeoutCount() > before);
  assert.equal(loop._beginStop(), true);
  await pending;
  assert.equal(timeoutCount(), before);
  assert.equal(loop._pauseHold, null);
  assert.equal(loop._state, 'stopping');
});

await ok('a visible login watcher stays referenced', () => {
  const grokDir = path.join(HOME, '.grok');
  fs.mkdirSync(grokDir, { recursive: true });
  fs.writeFileSync(path.join(grokDir, 'auth.json'), JSON.stringify({ token: { key: 'present' } }));
  const loop = new TaskLoopRunner();
  const before = timeoutCount();
  const stop = loop._watchLogin('grok');
  assert.ok(timeoutCount() > before, 'the login watcher must be referenced');
  stop();
  assert.equal(timeoutCount(), before);
});

await ok('the process stays alive through a pause and exits once it resumes', async () => {
  // The only other handle is an unref'd timer that resumes the pause, so the
  // pause hold alone must keep the child up until then. Without it, Node exits 0
  // while still paused and "resumed" is never printed.
  const childPath = path.join(HOME, 'hold.cjs');
  const taskLoop = path.join(process.cwd(), 'out', 'taskLoop.js');
  fs.writeFileSync(childPath, `
    const { TaskLoopRunner } = require(${JSON.stringify(taskLoop)});
    const loop = new TaskLoopRunner();
    const stop = loop._watchLogin('copilot');
    const pending = loop._pauseLoop();
    process.stdout.write('paused\\n');
    setTimeout(() => { loop.retry(); stop(); }, 1000).unref();
    pending.then(() => { process.stdout.write('resumed\\n'); });
  `);
  const child = spawn(process.execPath, [childPath], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const code = await new Promise((resolve) => {
    const t = setTimeout(() => { child.kill('SIGKILL'); resolve('timeout'); }, 60_000);
    child.on('exit', (c) => { clearTimeout(t); resolve(c); });
  });
  assert.equal(code, 0, `expected a clean exit after resume, got ${code}: ${err}`);
  assert.match(out, /paused\n/, `never paused: ${out}${err}`);
  assert.match(out, /resumed\n/, `exited while still paused: ${out}${err}`);
});

console.log(`reauth pause hold: ${n} ok`);
