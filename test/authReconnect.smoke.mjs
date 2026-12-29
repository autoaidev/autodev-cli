// Auth-failure reconnect: 3s, 6s, 12s, 24s, 48s, then 60s.
// A 401/403 WebSocket upgrade uses that schedule and logs the revoked-key
// line once per process. Any other refusal keeps the fixed delay.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { makeTmp } from './_tmp.mjs';
import {
  AUTH_KEY_REVOKED_LINE,
  AUTH_RECONNECT_CAP_MS,
  authReconnectDelayMs,
  isAuthUpgradeStatus,
  noteAuthKeyRevoked,
  resetAuthKeyRevokedNoticeForTests,
} from '../out/core/authReconnect.js';
import { OfficeSocket } from '../out/officeSocket.js';
import { WebSocketPoller } from '../out/webSocketPoller.js';

let passed = 0;
const ok = (name) => { passed++; console.log(`  ✓ ${name}`); };

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

/** Raw TCP. `decide` is a status line, or a function of the hit index (0-based) returning a status line, `fin`, or `rst`. */
function statusServer(decide) {
  const hits = { n: 0 };
  const server = net.createServer((sock) => {
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (!buf.includes('\r\n\r\n')) { return; }
      const n = hits.n;
      hits.n += 1;
      const action = typeof decide === 'function' ? decide(n) : decide;
      if (action === 'fin') { sock.end(); return; }
      if (action === 'rst') { sock.destroy(); return; }
      sock.end(`${action}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    });
    sock.on('error', () => { /* client hangup */ });
  });
  return { server, hits };
}

function waitFor(fn, ms, label) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      let value;
      try { value = fn(); }
      catch (err) { reject(err); return; }
      if (value) { resolve(value); return; }
      if (Date.now() - start > ms) { reject(new Error(`timeout: ${label}`)); return; }
      setTimeout(tick, 20);
    };
    tick();
  });
}

try {
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6, 20].map((n) => authReconnectDelayMs(n)),
    [3_000, 6_000, 12_000, 24_000, 48_000, AUTH_RECONNECT_CAP_MS, AUTH_RECONNECT_CAP_MS, AUTH_RECONNECT_CAP_MS],
  );
  assert.equal(authReconnectDelayMs(-4), 3_000);
  assert.equal(authReconnectDelayMs(Number.NaN), 3_000);
  assert.equal(authReconnectDelayMs(1.9), 6_000);
  assert.equal(AUTH_RECONNECT_CAP_MS, 60_000);
  ok('backoff schedule is 3s doubling, capped at 60s');

  assert.equal(isAuthUpgradeStatus('HTTP/1.1 401 Unauthorized'), true);
  assert.equal(isAuthUpgradeStatus('HTTP/1.0 403 Forbidden'), true);
  assert.equal(isAuthUpgradeStatus('HTTP/1.1 401'), true);
  assert.equal(isAuthUpgradeStatus('HTTP/1.1 404 Not Found'), false);
  assert.equal(isAuthUpgradeStatus('HTTP/1.1 500 Internal Server Error'), false);
  assert.equal(isAuthUpgradeStatus('HTTP/1.1 4010 nope'), false);
  assert.equal(isAuthUpgradeStatus('HTTP/1.1 200 OK'), false);
  ok('only an upgrade status of 401 or 403 is an auth refusal');

  resetAuthKeyRevokedNoticeForTests();
  const lines = [];
  assert.equal(noteAuthKeyRevoked((line) => lines.push(line)), true);
  assert.equal(noteAuthKeyRevoked((line) => lines.push(line)), false);
  assert.deepEqual(lines, [AUTH_KEY_REVOKED_LINE]);
  ok('revoked-key line is logged once per process');

  // A non-auth reject keeps the poller's fixed 5s delay and does not log the line.
  {
    resetAuthKeyRevokedNoticeForTests();
    const { server, hits } = statusServer('HTTP/1.1 500 Internal Server Error');
    const port = await listen(server);
    const logs = [];
    const dir = makeTmp('autodev-reconn-');
    const poller = new WebSocketPoller(`ws://127.0.0.1:${port}/ws`, 'agt_testkey', 'slug');
    try {
      poller.start(path.join(dir, 'TODO.md'), (line) => logs.push(line), dir);
      await waitFor(() => logs.some((line) => /reconnecting in 5000ms/.test(line)), 2000, '500 delay');
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(hits.n, 1, 'fixed delay does not reconnect immediately');
      assert.ok(!logs.some((line) => line.includes(AUTH_KEY_REVOKED_LINE)), logs.join('\n'));
      ok('a non-auth upgrade keeps the fixed delay and stays quiet');
    } finally {
      poller.destroy();
      await new Promise((r) => server.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 401 backs off. The second attempt (after the first 3s) logs 6s.
  // The poller, started after the office socket already logged the line, does not log it again.
  {
    resetAuthKeyRevokedNoticeForTests();
    const { server, hits } = statusServer('HTTP/1.1 401 Unauthorized');
    const port = await listen(server);
    const officeLogs = [];
    const pollerLogs = [];
    const dir = makeTmp('autodev-reconn-');
    const office = new OfficeSocket(`ws://127.0.0.1:${port}/ws`, 'agt_testkey', 'slug', {
      log: (line) => officeLogs.push(line),
    });
    const poller = new WebSocketPoller(`ws://127.0.0.1:${port}/ws`, 'agt_testkey', 'slug');
    try {
      office.start();
      await waitFor(() => officeLogs.some((line) => /retrying in 3000ms/.test(line)), 2000, 'office 3s');
      assert.ok(officeLogs.some((line) => line === AUTH_KEY_REVOKED_LINE), officeLogs.join('\n'));
      poller.start(path.join(dir, 'TODO.md'), (line) => pollerLogs.push(line), dir);
      await waitFor(() => pollerLogs.some((line) => /reconnecting in 3000ms/.test(line)), 2000, 'poller 3s');
      assert.ok(!pollerLogs.some((line) => line.includes(AUTH_KEY_REVOKED_LINE)), pollerLogs.join('\n'));
      await waitFor(() => officeLogs.some((line) => /retrying in 6000ms/.test(line)), 5000, 'office 6s');
      const delays = officeLogs.filter((line) => /retrying in \d+ms/.test(line));
      assert.deepEqual(delays.map((line) => Number(/retrying in (\d+)ms/.exec(line)[1])).slice(0, 2), [3000, 6000]);
      assert.equal(officeLogs.filter((line) => line === AUTH_KEY_REVOKED_LINE).length, 1);
      assert.ok(hits.n >= 2, `expected a second upgrade, saw ${hits.n}`);
      ok('401/403 backs off 3s then 6s, and the revoked-key line is once across sockets');
    } finally {
      office.destroy();
      poller.destroy();
      await new Promise((r) => server.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // After a 401 the delay is 3s. A later handshake that ends with FIN and no
  // status is not another auth refusal, so the poller returns to its fixed 5s.
  {
    resetAuthKeyRevokedNoticeForTests();
    let fin = false;
    const { server, hits } = statusServer(() => (fin ? 'fin' : 'HTTP/1.1 401 Unauthorized'));
    const port = await listen(server);
    const logs = [];
    const dir = makeTmp('autodev-reconn-');
    const poller = new WebSocketPoller(`ws://127.0.0.1:${port}/ws`, 'agt_testkey', 'slug');
    try {
      poller.start(path.join(dir, 'TODO.md'), (line) => logs.push(line), dir);
      await waitFor(() => logs.some((line) => /reconnecting in 3000ms/.test(line)), 2000, 'poller auth 3s');
      assert.equal(poller._reconnectDelayMs, 3000);
      fin = true;
      const before = hits.n;
      await waitFor(() => hits.n > before, 5000, 'poller fin');
      await waitFor(() => poller._reconnectDelayMs === 5000, 1000, `poller delay stayed ${poller._reconnectDelayMs}`);
      ok('a clean close after an auth refusal returns the poller to the fixed delay');
    } finally {
      poller.destroy();
      await new Promise((r) => server.close(r));
    }
  }

  // Two auth refusals arm 6s. The next FIN must not keep that wait (office fixed delay is 3s).
  {
    resetAuthKeyRevokedNoticeForTests();
    let fin = false;
    const { server, hits } = statusServer(() => (fin ? 'fin' : 'HTTP/1.1 403 Forbidden'));
    const port = await listen(server);
    const logs = [];
    const office = new OfficeSocket(`ws://127.0.0.1:${port}/ws`, 'agt_testkey', 'slug', {
      log: (line) => logs.push(line),
    });
    try {
      office.start();
      await waitFor(() => logs.some((line) => /retrying in 6000ms/.test(line)), 8000, 'office 6s');
      assert.equal(office._reconnectDelayMs, 6000);
      fin = true;
      const before = hits.n;
      await waitFor(() => hits.n > before, 8000, 'office fin');
      await waitFor(() => office._reconnectDelayMs === 3000, 1000, `office delay stayed ${office._reconnectDelayMs}`);
      ok('a clean close after auth backoff returns the office socket to the fixed delay');
    } finally {
      office.destroy();
      await new Promise((r) => server.close(r));
    }
  }

  console.log(`\n✓ auth reconnect (${passed})`);
} catch (err) {
  console.error(err);
  process.exit(1);
}
