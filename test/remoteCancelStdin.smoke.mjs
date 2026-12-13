// Smoke test: `autodev remote run --cancel-stdin` — the app's cross-platform
// cancel channel (Windows cannot deliver SIGINT/SIGTERM to a child process).
// A fake office API; throwaway HOME + repo; no VM, no SSH, no real logins.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'autodev.js');
let passed = 0;
const ok = (name) => { passed++; console.log(`  ✓ ${name}`); };
console.log('remote run --cancel-stdin smoke');

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-remote-cancel-')));
const HOME = path.join(TMP, 'home');
fs.mkdirSync(HOME);
const BIN = path.join(TMP, 'bin');
fs.mkdirSync(BIN);
fs.writeFileSync(path.join(BIN, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
const ENV = { ...process.env, HOME, USERPROFILE: HOME, PATH: `${BIN}${path.delimiter}${process.env.PATH}`,
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(TMP, 'gitconfig'), NO_COLOR: '1', AUTODEV_REMOTE_POLL_MS: '150' };
for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'AUTODEV_SERVER_URL', 'AUTODEV_SHUTDOWN_TIMEOUT_MS', 'GIT_DIR', 'GIT_WORK_TREE']) { delete ENV[k]; }
fs.writeFileSync(ENV.GIT_CONFIG_GLOBAL, '[user]\n\tname = Ada\n\temail = ada@example.com\n');
const git = (cwd, ...a) => execFileSync('git', a, { cwd, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

const REPO = path.join(TMP, 'repo');
fs.mkdirSync(REPO);
git(REPO, 'init', '-q', '-b', 'main');
fs.writeFileSync(path.join(REPO, 'README.md'), 'hi\n');
git(REPO, 'add', '.');
git(REPO, 'commit', '-q', '-m', 'init');
git(REPO, 'remote', 'add', 'origin', 'https://github.com/acme/demo.git');

const TOKEN = 'pat_cancelplaceholder0000000000';
const state = { createDelayMs: 0, creates: 0, cancels: [] };
const srv = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.statusCode = 401; res.end('{"message":"Unauthenticated."}'); return; }
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const u = req.url ?? '';
    if (u === '/api/user') { res.end('{"data":{"name":"Ada"}}'); return; }
    if (u === '/api/offices') { res.end('{"data":{"offices":[{"slug":"acme","name":"Acme"}]}}'); return; }
    if (req.method === 'POST' && u === '/api/offices/acme/remote-tasks') {
      state.creates++;
      setTimeout(() => res.end(JSON.stringify({ run: { id: 7, status: 'queued' } })), state.createDelayMs);
      return;
    }
    if (req.method === 'POST' && u === '/api/offices/acme/remote-tasks/7/cancel') {
      state.cancels.push(Date.now());
      res.end(JSON.stringify({ run: { id: 7, status: 'cancelling' } }));
      return;
    }
    if (req.method === 'GET' && u === '/api/offices/acme/remote-tasks/7') { res.end(JSON.stringify({ run: { id: 7, status: 'provisioning' } })); return; }
    res.statusCode = 404; res.end('{}');
  });
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const URL_ = `http://127.0.0.1:${srv.address().port}`;

/** Start a remote run; `when` decides when to act on its stdin. */
function run({ flag = true, act }) {
  return new Promise((resolve) => {
    const args = [CLI, 'remote', 'run', REPO, '--task', 'Fix the README typo', '--office', 'acme', '--base', 'main',
      '--provider', 'claude', '--managed-creds', '--no-local-state', '--yes', '--json'];
    if (flag) { args.push('--cancel-stdin'); }
    const c = spawn(process.execPath, args, { cwd: REPO, env: ENV, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = ''; let acted = false;
    const kill = setTimeout(() => { try { c.kill('SIGKILL'); } catch { /* gone */ } }, 30_000);
    c.stdout.on('data', (d) => { stdout += d; });
    c.stderr.on('data', (d) => {
      stderr += d;
      if (!acted && act.on && stderr.includes(act.on)) { acted = true; act.do(c); }
    });
    c.stdin.on('error', () => { /* child exited */ });
    if (!act.on) { acted = true; act.do(c); }
    c.on('close', (code, signal) => { clearTimeout(kill); resolve({ code, signal, stdout, stderr }); });
  });
}
const lastJson = (s) => JSON.parse(s.trim().split('\n').filter(Boolean).pop());
const reset = (delay = 0) => { state.createDelayMs = delay; state.creates = 0; state.cancels = []; };

let code = 0;
try {
  {
    const r = await new Promise((resolve) => {
      const c = spawn(process.execPath, [CLI, 'login', '--url', URL_, '--token-stdin', '--json'], { env: ENV, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = ''; c.stdout.on('data', (d) => { out += d; });
      c.on('close', (k) => resolve({ code: k, out }));
      c.stdin.end(`${TOKEN}\n`);
    });
    assert.equal(r.code, 0, r.out);
  }

  // 1. "cancel" line once the run exists → POST cancel once, exit 130, JSON cancelled.
  reset();
  {
    const r = await run({ act: { on: 'Remote run #7 created', do: (c) => c.stdin.write('cancel\n') } });
    assert.equal(r.code, 130, r.stderr);
    assert.equal(state.creates, 1);
    assert.equal(state.cancels.length, 1, 'cancel POSTed exactly once');
    const j = lastJson(r.stdout);
    assert.equal(j.status, 'cancelled');
    assert.equal(j.runId, 7);
    assert.ok(r.stderr.includes('Cancelled remote run #7'));
    ok('cancel line → office cancel POSTed once, exit 130, final JSON status=cancelled');
  }

  // 2. stdin closes (the app went away) → cancel too, exit 143.
  reset();
  {
    const r = await run({ act: { on: 'Remote run #7 created', do: (c) => c.stdin.end() } });
    assert.equal(r.code, 143, r.stderr);
    assert.equal(state.cancels.length, 1);
    assert.equal(lastJson(r.stdout).status, 'cancelled');
    ok('stdin EOF while the run is live → cancelled, exit 143 (no orphan VM)');
  }

  // 3. cancel while the office is still creating the run → wait for its id, then cancel it.
  reset(1500);
  {
    let created = 0;
    const r = await new Promise((resolve) => {
      const iv = setInterval(() => { if (state.creates > 0 && !created) { created = Date.now(); } }, 10);
      run({ act: { on: 'Remote run →', do: (c) => {
        const t = setInterval(() => { if (state.creates > 0) { clearInterval(t); c.stdin.write('cancel\n'); } }, 10);
      } } }).then((x) => { clearInterval(iv); resolve(x); });
    });
    assert.equal(r.code, 130, r.stderr);
    assert.equal(state.creates, 1);
    assert.equal(state.cancels.length, 1, 'the run created mid-cancel was still cancelled');
    assert.ok(state.cancels[0] >= created + 1000, 'cancel waited for the create response');
    ok('cancel during an in-flight create → waits for the run id, then cancels it');
  }

  // 4. cancel before anything was created → no run is ever created.
  reset();
  {
    const r = await run({ act: { do: (c) => c.stdin.write('cancel\n') } });
    assert.equal(r.code, 130, r.stderr);
    assert.equal(state.creates, 0, 'no run created');
    assert.equal(state.cancels.length, 0);
    ok('cancel before the run exists → nothing created, exit 130');
  }

  // 5. without --cancel-stdin, stdin is ignored (closing it does not cancel); SIGINT still works on POSIX.
  if (process.platform !== 'win32') {
    reset();
    const r = await run({ flag: false, act: { on: 'Remote run #7 created', do: (c) => {
      c.stdin.end();
      setTimeout(() => { assert.equal(state.cancels.length, 0, 'stdin EOF ignored without the flag'); c.kill('SIGINT'); }, 600);
    } } });
    assert.equal(r.code, 130, r.stderr);
    assert.equal(state.cancels.length, 1);
    ok('no flag: stdin EOF ignored; SIGINT still cancels (POSIX)');
  }
  // 6. the app dies mid-run (crash / quit): it spawned the CLI detached with a stdin pipe,
  //    exactly like autodev-app's remoteRun.ts. The pipe closes → the CLI still cancels,
  //    even though its stdout/stderr readers are gone (EPIPE must not crash it).
  if (process.platform !== 'win32') {
    reset();
    const parentSrc = `
      const { spawn } = require('child_process');
      const c = spawn(process.execPath, JSON.parse(process.argv[1]), { cwd: process.argv[2], detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      c.stderr.pipe(process.stderr);
      c.stdout.resume();
      setInterval(() => {}, 1000);`;
    const args = [CLI, 'remote', 'run', REPO, '--task', 'Fix the README typo', '--office', 'acme', '--base', 'main',
      '--provider', 'claude', '--managed-creds', '--no-local-state', '--yes', '--json', '--cancel-stdin'];
    await new Promise((resolve) => {
      const app = spawn(process.execPath, ['-e', parentSrc, JSON.stringify(args), REPO], { env: ENV, stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      app.stderr.on('data', (d) => { err += d; if (err.includes('Remote run #7 created')) { app.kill('SIGKILL'); } });
      app.on('close', resolve);
    });
    const t0 = Date.now();
    while (state.cancels.length === 0 && Date.now() - t0 < 15_000) { await new Promise((r) => setTimeout(r, 100)); }
    assert.equal(state.cancels.length, 1, 'the orphaned CLI cancelled the run after its parent died');
    ok('app killed mid-run → detached CLI sees stdin close and cancels the run');
  }
  console.log(`remote cancel-stdin smoke: ${passed} passed`);
} catch (e) {
  console.error(e);
  code = 1;
} finally {
  srv.close();
  fs.rmSync(TMP, { recursive: true, force: true });
}
process.exit(code);
