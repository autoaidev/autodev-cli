// graceful shutdown smoke — ONE shutdown path for signals and office removal.
//
// Locks:
//   1. core/shutdown: steps run in order under one bounded deadline, then exit with
//      the requested code; a hanging step can't block the exit; first SIGINT →
//      graceful (130), SIGTERM → 143, a duplicate within the debounce is ignored,
//      a deliberate second signal force-exits immediately.
//   2. TaskLoopRunner.stopGracefully ordering: providers closed → buffered steers
//      flushed into TODO.md + acked → agent_offline sent → THEN the socket closed.
//   3. `autodev start` e2e (fake WS office + fake `opencode acp` persistent session
//      mid-turn): SIGINT → offline notice + WS close frame reach the server, the
//      persistent ACP process is closed, presence lock released, exit 130 within
//      the budget. (Regression: the grok module's import-time SIGINT handler used
//      to process.exit() first — no offline notice, non-grok sessions left open.)
//   4. SIGTERM → same teardown, exit 143.
//   5. Office removal (agent_removed) → same teardown, exit 0, session closed.
// Run: node test/gracefulShutdown.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'out', 'cli.js');
const FAKE_AGENT = path.join(HERE, 'fixtures', 'fakeAcpAgent.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-graceful-'));
const HOME = path.join(TMP, 'home');
fs.mkdirSync(HOME, { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const shutdown = await import('../out/core/shutdown.js');
const { TaskLoopRunner } = await import('../out/taskLoop.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (pred, ms, what) => {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await pred()) { return; } await sleep(50); }
  throw new Error(`timed out waiting for: ${what}`);
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
console.log('gracefulShutdown smoke');

// ── 1. core/shutdown coordinator ─────────────────────────────────────────────
function fakeProc() {
  const em = new EventEmitter();
  const exits = [];
  em.exit = (code) => { exits.push({ code, at: Date.now() }); };
  em.exits = exits;
  return em;
}

await ok('requestShutdown: ordered steps, then exit(code); idempotent', async () => {
  shutdown.__resetShutdownForTest();
  const proc = fakeProc();
  shutdown.installShutdownSignals({ proc, timeoutMs: 2000, log: () => {} });
  const order = [];
  shutdown.onShutdown('a', async (reason, remaining) => { order.push(`a:${reason}`); assert.ok(remaining > 0 && remaining <= 2000); await sleep(30); });
  shutdown.onShutdown('b', () => { order.push('b'); });
  const p1 = shutdown.requestShutdown('test', 7);
  const p2 = shutdown.requestShutdown('other', 9);
  assert.equal(p1, p2, 'second request joins the first');
  await p1;
  assert.deepEqual(order, ['a:test', 'b']);
  assert.deepEqual(proc.exits.map((e) => e.code), [7]);
  assert.equal(shutdown.isShuttingDown(), true);
});

await ok('requestShutdown: a hanging step is bounded by the budget', async () => {
  shutdown.__resetShutdownForTest();
  const proc = fakeProc();
  const logs = [];
  shutdown.installShutdownSignals({ proc, timeoutMs: 300, log: (m) => logs.push(m) });
  let laterRan = false;
  shutdown.onShutdown('hang', () => new Promise(() => {}));
  shutdown.onShutdown('later', () => { laterRan = true; });
  const t0 = Date.now();
  await shutdown.requestShutdown('test', 0);
  const took = Date.now() - t0;
  assert.ok(took < 900, `bounded (${took}ms)`);
  assert.equal(proc.exits.length, 1);
  assert.equal(laterRan, false, 'budget spent → later step skipped');
  assert.ok(logs.some((l) => /"hang" timed out/.test(l)), logs.join('\n'));
});

await ok('signals: SIGINT→130 graceful, duplicate ignored, deliberate 2nd forces exit', async () => {
  shutdown.__resetShutdownForTest();
  const proc = fakeProc();
  shutdown.installShutdownSignals({ proc, timeoutMs: 10_000, log: () => {} });
  let started = 0;
  shutdown.onShutdown('slow', async () => { started++; await sleep(5000); });
  proc.emit('SIGINT');
  await sleep(20);
  assert.equal(started, 1, 'teardown started');
  proc.emit('SIGINT'); // duplicate (process-group + forwarded) — ignored
  assert.equal(proc.exits.length, 0, 'duplicate within debounce ignored');
  await sleep(shutdown.FORCE_EXIT_DEBOUNCE_MS + 50);
  proc.emit('SIGINT');
  assert.deepEqual(proc.exits.map((e) => e.code), [130], 'second Ctrl+C forces exit immediately');
  assert.equal(started, 1);
});

await ok('signals: SIGTERM → graceful teardown, exit 143', async () => {
  shutdown.__resetShutdownForTest();
  const proc = fakeProc();
  shutdown.installShutdownSignals({ proc, timeoutMs: 1000, log: () => {} });
  let ran = false;
  shutdown.onShutdown('x', () => { ran = true; });
  proc.emit('SIGTERM');
  await waitFor(() => proc.exits.length > 0, 2000, 'exit');
  assert.equal(ran, true);
  assert.deepEqual(proc.exits.map((e) => e.code), [143]);
  shutdown.__resetShutdownForTest();
});

await ok('requestShutdown: a stale teardown exits ITS proc, not the one installed after a reset', async () => {
  // Regression: the coordinator read the module-level proc when the final exit /
  // backstop fired, so a teardown still in flight across __resetShutdownForTest
  // (which restores the real process) called process.exit(130) on the runner.
  // Before the fix this case killed the test process (exit 130, no ✓ line).
  shutdown.__resetShutdownForTest();
  const proc = fakeProc();
  shutdown.installShutdownSignals({ proc, timeoutMs: 200, log: () => {} });
  shutdown.onShutdown('slow', () => sleep(150));
  proc.emit('SIGINT');
  shutdown.__resetShutdownForTest(); // _proc is the real process again
  await sleep(900); // past the step AND the hard backstop (timeout + 500)
  assert.deepEqual(proc.exits.map((e) => e.code), [130], 'exit went to the fake proc');
  shutdown.__resetShutdownForTest();
});

// ── 2. TaskLoopRunner.stopGracefully ordering ────────────────────────────────
await ok('stopGracefully: providers → steers flushed+acked → offline → socket close', async () => {
  const root = fs.mkdtempSync(path.join(TMP, 'runner-'));
  const todoPath = path.join(root, 'TODO.md');
  fs.writeFileSync(todoPath, '# TODO\n\n- [x] done thing\n');
  const order = [];
  const r = new TaskLoopRunner();
  r._state = 'running';
  r._workspaceRoot = root;
  r._settings = { todoPath };
  r._cb = { log: () => {}, onStatusChange: () => {} };
  r._webhook = { send: (ev) => order.push(`send:${ev}`), flush: async () => { order.push('flush'); } };
  r._webhookPoller = { destroy: () => order.push('destroy'), whenClosed: () => Promise.resolve() };
  r._pendingSteers.push({ text: 'make me an html file', onDelivered: () => order.push('ack') });
  await r.stopGracefully({ timeoutMs: 900, beforeDisconnect: () => { order.push('providers'); } });
  assert.deepEqual(order, ['providers', 'ack', 'send:agent_offline', 'destroy', 'flush']);
  assert.match(fs.readFileSync(todoPath, 'utf8'), /make me an html file/);
  assert.equal(r._pendingSteers.length, 0);
  // Not running → still runs beforeDisconnect, never re-sends offline.
  const order2 = [];
  const idle = new TaskLoopRunner();
  idle._cb = { log: () => {}, onStatusChange: () => {} };
  await idle.stopGracefully({ timeoutMs: 200, beforeDisconnect: () => { order2.push('providers'); } });
  assert.deepEqual(order2, ['providers']);
});

// ── fake office (WS) — parses the client's masked frames ─────────────────────
function wsFrame(obj) {
  const p = Buffer.from(JSON.stringify(obj));
  const head = p.length < 126 ? Buffer.from([0x81, p.length])
    : Buffer.from([0x81, 126, (p.length >> 8) & 0xff, p.length & 0xff]);
  return Buffer.concat([head, p]);
}
function parseClientFrames(state, chunk) {
  state.buf = Buffer.concat([state.buf, chunk]);
  for (;;) {
    const b = state.buf;
    if (b.length < 2) { return; }
    const op = b[0] & 0x0f;
    let len = b[1] & 0x7f; let off = 2;
    if (len === 126) { if (b.length < 4) { return; } len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (b.length < 10) { return; } len = Number(b.readBigUInt64BE(2)); off = 10; }
    const masked = (b[1] & 0x80) !== 0;
    const need = off + (masked ? 4 : 0) + len;
    if (b.length < need) { return; }
    const mask = masked ? b.subarray(off, off + 4) : null;
    const data = Buffer.from(b.subarray(off + (masked ? 4 : 0), need));
    if (mask) { for (let i = 0; i < data.length; i++) { data[i] ^= mask[i & 3]; } }
    state.buf = b.subarray(need);
    if (op === 0x8) { state.closed = true; }
    else if (op === 0x1) { try { state.messages.push(JSON.parse(data.toString('utf8'))); } catch { /* ignore */ } }
  }
}
async function fakeOffice(onOpen = () => {}) {
  const state = { upgrades: 0, sockets: [], messages: [], closed: false, buf: Buffer.alloc(0) };
  const srv = http.createServer((_q, r) => { r.writeHead(200, { 'Content-Type': 'application/json' }); r.end('{}'); });
  srv.on('upgrade', (req, sock) => {
    state.upgrades++;
    sock.on('error', () => {});
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sock.on('data', (c) => parseClientFrames(state, c));
    state.sockets.push(sock);
    onOpen(sock, state.upgrades);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  state.port = srv.address().port;
  state.close = async () => { for (const s of state.sockets) { s.destroy(); } await new Promise((r) => srv.close(r)); };
  state.offline = () => state.messages.some((m) => m?.message?.parts?.[0]?.text === 'autodev going offline');
  return state;
}

// A fake `opencode` on PATH: `opencode acp --help` advertises ACP; `opencode acp`
// becomes the fake ACP agent (exec keeps the pid, recorded for the liveness check).
const BIN = path.join(TMP, 'bin');
fs.mkdirSync(BIN, { recursive: true });
fs.writeFileSync(path.join(BIN, 'opencode'), `#!/bin/sh
for a in "$@"; do [ "$a" = "--help" ] && { echo "Start ACP (Agent Client Protocol) server"; exit 0; }; done
case " $* " in *" acp "*) echo $$ >> "$FAKE_ACP_PIDS"; exec "${process.execPath}" "${FAKE_AGENT}";; esac
exit 0
`, { mode: 0o755 });

function makeWorkspace(name, port, { task } = {}) {
  const root = fs.mkdtempSync(path.join(TMP, `${name}-`));
  fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
  const ws = `ws://127.0.0.1:${port}/ws?token=agt_graceful&endpoint=${name}`;
  fs.writeFileSync(path.join(root, '.autodev', 'settings.json'), JSON.stringify({
    wsUrl: ws, serverBaseUrl: ws, serverApiKey: 'agt_graceful', webhookSlug: name, hooksEnabled: false,
  }));
  if (task) { fs.writeFileSync(path.join(root, 'TODO.md'), `# TODO\n\n- [ ] ${task}\n`); }
  return root;
}
function startLoop(root, provider, extraEnv = {}) {
  const env = { ...process.env, HOME, USERPROFILE: HOME, NO_COLOR: '1', PATH: `${BIN}${path.delimiter}${process.env.PATH}`, ...extraEnv };
  for (const k of ['AUTODEV_EXIT_WITH_PARENT', 'AUTODEV_OPENCODE_ACP', 'AUTODEV_SHUTDOWN_TIMEOUT_MS']) { if (!(k in extraEnv)) { delete env[k]; } }
  const child = spawn(process.execPath, [CLI, 'start', root, '-p', provider], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.out = '';
  child.stdout.on('data', (d) => { child.out += d; });
  child.stderr.on('data', (d) => { child.out += d; });
  child.text = () => child.out.replace(/\x1b\[[0-9;]*m/g, '');
  child.exited = new Promise((r) => child.once('exit', (c, sig) => r({ code: c, sig, at: Date.now() })));
  return child;
}
const BUDGET = 3000; // default AUTODEV_SHUTDOWN_TIMEOUT_MS

// Start a loop whose opencode ACP session is mid-turn (an endless ACTIVE turn).
async function loopWithLiveSession(name, office) {
  const pidsFile = path.join(TMP, `${name}.pids`);
  const acpLog = path.join(TMP, `${name}.acp.log`);
  const root = makeWorkspace(name, office.port, { task: 'ACTIVE long running task' });
  const child = startLoop(root, 'opencode-sdk', {
    FAKE_ACP_PIDS: pidsFile, FAKE_ACP_LOG: acpLog, FAKE_ACP_ACTIVE_TICKS: '1000000', FAKE_ACP_ACTIVE_STEP_MS: '50',
  });
  await waitFor(() => fs.existsSync(acpLog) && fs.readFileSync(acpLog, 'utf8').includes('session/prompt'), 25_000,
    `ACP session mid-turn\n${child.text()}`);
  await waitFor(() => office.upgrades > 0, 10_000, 'office connected');
  await sleep(500); // let agent_online / presence settle
  const pid = Number(fs.readFileSync(pidsFile, 'utf8').trim().split('\n')[0]);
  assert.ok(pid > 0 && alive(pid), 'fake ACP agent running');
  return { root, child, pid };
}

try {
  // ── 3. SIGINT e2e ──────────────────────────────────────────────────────────
  await ok('autodev start: SIGINT → offline notice + WS close + ACP session closed, exit 130 in budget', async () => {
    const office = await fakeOffice();
    const { root, child, pid } = await loopWithLiveSession('sigint', office);
    try {
      assert.ok(fs.existsSync(path.join(root, '.autodev', 'ws-presence.lock')), 'presence lock held while running');
      assert.equal(office.offline(), false, 'not offline yet');
      const t0 = Date.now();
      child.kill('SIGINT');
      const res = await Promise.race([child.exited, sleep(BUDGET + 4000).then(() => null)]);
      assert.ok(res, `loop did not exit\n${child.text()}`);
      const took = res.at - t0;
      assert.equal(res.code, 130, `exit code\n${child.text()}`);
      assert.ok(took < BUDGET + 1000, `exited within the budget (${took}ms)`);
      assert.ok(office.offline(), `office got the offline notice\n${JSON.stringify(office.messages.map((m) => m?.message?.parts?.[0]?.text ?? m?.statusUpdate?.metadata?.event ?? m?.type))}`);
      assert.ok(office.closed, 'WS close frame sent');
      await waitFor(() => !alive(pid), 2000, 'fake ACP agent reaped');
      assert.ok(!fs.existsSync(path.join(root, '.autodev', 'ws-presence.lock')), 'presence lock released');
      assert.match(child.text(), /Stopping task loop \(SIGINT\)/);
    } finally {
      if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); }
      try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
      await office.close();
    }
  });

  // ── 4. SIGTERM e2e ─────────────────────────────────────────────────────────
  await ok('autodev start: SIGTERM → same teardown, exit 143', async () => {
    const office = await fakeOffice();
    const { child, pid } = await loopWithLiveSession('sigterm', office);
    try {
      const t0 = Date.now();
      child.kill('SIGTERM');
      const res = await Promise.race([child.exited, sleep(BUDGET + 4000).then(() => null)]);
      assert.ok(res, `loop did not exit\n${child.text()}`);
      assert.equal(res.code, 143, child.text());
      assert.ok(res.at - t0 < BUDGET + 1000, `in budget (${res.at - t0}ms)`);
      assert.ok(office.offline(), 'offline notice');
      await waitFor(() => !alive(pid), 2000, 'fake ACP agent reaped');
    } finally {
      if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); }
      try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
      await office.close();
    }
  });

  // ── 5. removal e2e ─────────────────────────────────────────────────────────
  await ok('autodev start: agent_removed → same teardown (session closed), exit 0, marker kept', async () => {
    const office = await fakeOffice();
    const { root, child, pid } = await loopWithLiveSession('removed', office);
    try {
      const t0 = Date.now();
      office.sockets[0].write(wsFrame({ type: 'agent_removed', officeSlug: 'team', reason: 'leader removed you' }));
      const res = await Promise.race([child.exited, sleep(BUDGET + 4000).then(() => null)]);
      assert.ok(res, `loop did not exit after removal\n${child.text()}`);
      assert.equal(res.code, 0, child.text());
      assert.ok(res.at - t0 < BUDGET + 1000, `in budget (${res.at - t0}ms)`);
      assert.match(child.text(), /removed from the office/);
      assert.match(child.text(), /Stopping task loop \(removed from office\)/);
      await waitFor(() => !alive(pid), 2000, 'fake ACP agent reaped');
      assert.ok(fs.existsSync(path.join(root, '.autodev', 'stopped')), 'stopped marker written');
      assert.equal(office.upgrades, 1, 'never reconnected');
    } finally {
      if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); }
      try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
      await office.close();
    }
  });
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* */ }
}

console.log(`gracefulShutdown smoke: ${pass} passed`);
process.exit(0);
