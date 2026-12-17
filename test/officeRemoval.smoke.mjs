// office removal smoke — a character removed from the office is stopped.
//
// Locks:
//   1. parseRosterResponse: only a valid success body with an array is a roster
//      (malformed / success:false / id-less rows → null, never []).
//   2. planRosterChanges: added → start, removed → stop, EMPTY roster while
//      running → no stops (suspicious), online-elsewhere / user-stopped skipped.
//   3. matchAgentRemovedFrame: type + agentId matching.
//   4. WebSocketPoller over a REAL (mock) socket: agent_removed → callback once,
//      socket torn down, NO reconnect; a frame for another agentId is ignored.
//   5. TaskLoopRunner: agent_removed writes .autodev/stopped and hands off to the
//      host's onRemovedFromOffice hook (or stops itself without one).
//   6. `autodev mcp-operate` e2e: after agent_removed the presence socket never
//      reconnects, tool calls return a clear isError result, the process stays up.
//   7. `autodev office` watcher e2e (-p dummy): a character dropped from the
//      roster gets its loop stopped; an empty / malformed roster stops nothing.
// Run: node test/officeRemoval.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'out', 'cli.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-office-removal-'));
const HOME = path.join(TMP, 'home');
fs.mkdirSync(HOME, { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const { parseRosterResponse, planRosterChanges } = await import('../out/core/officeRoster.js');
const { matchAgentRemovedFrame, REMOVED_TOOL_ERROR } = await import('../out/core/agentRemoved.js');
const { WebSocketPoller } = await import('../out/webSocketPoller.js');
const { TaskLoopRunner } = await import('../out/taskLoop.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (pred, ms, what) => {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await pred()) { return; } await sleep(100); }
  throw new Error(`timed out waiting for: ${what}`);
};
console.log('officeRemoval smoke');

// ── 1. parseRosterResponse ───────────────────────────────────────────────────
const A = { id: 'a1', slug: 'alice', name: 'Alice', isConnected: false };
const B = { id: 'b2', slug: 'bob', name: 'Bob', isConnected: false };
await ok('parseRosterResponse: accepted shapes', () => {
  for (const body of [{ success: true, data: [A, B] }, { data: { agents: [A, B] } }, { agents: [A, B] }, [A, B]]) {
    const r = parseRosterResponse(body);
    assert.deepEqual(r.map((a) => a.id), ['a1', 'b2'], JSON.stringify(body));
  }
  assert.deepEqual(parseRosterResponse({ success: true, data: [] }), []);
  const [row] = parseRosterResponse({ data: [{ id: 7, online: true, model: ' m ', is_leader: true }] });
  assert.deepEqual(row, { id: '7', slug: '7', name: '7', isConnected: true, provider: undefined, model: 'm', isLeader: true });
});
await ok('parseRosterResponse: untrusted bodies → null (never [])', () => {
  for (const body of [null, undefined, 'x', 42, {}, { success: true }, { success: false, data: [A] },
    { data: { nope: 1 } }, { data: [A, { name: 'no id' }] }, { data: [A, null] }, { data: [{ id: '  ' }] }]) {
    assert.equal(parseRosterResponse(body), null, JSON.stringify(body));
  }
});

// ── 2. planRosterChanges ─────────────────────────────────────────────────────
await ok('planRosterChanges: added → start, removed → stop', () => {
  const p = planRosterChanges([A, B], ['a1', 'gone']);
  assert.deepEqual(p.start.map((a) => a.id), ['b2']);
  assert.deepEqual(p.stop, ['gone']);
  assert.equal(p.suspiciousEmpty, false);
});
await ok('planRosterChanges: empty roster while running → no stops, flagged', () => {
  const p = planRosterChanges([], ['a1', 'b2']);
  assert.deepEqual(p.stop, []);
  assert.equal(p.suspiciousEmpty, true);
  const idle = planRosterChanges([], []);
  assert.equal(idle.suspiciousEmpty, false);
  assert.deepEqual(idle.start, []);
});
await ok('planRosterChanges: online-elsewhere / user-stopped skipped, dup rows once', () => {
  const online = { ...B, isConnected: true };
  const C = { id: 'c3', slug: 'cara', name: 'Cara', isConnected: false };
  const p = planRosterChanges([A, online, C, A], [], { isStopped: (a) => a.id === 'c3' });
  assert.deepEqual(p.start.map((a) => a.id), ['a1']);
  assert.deepEqual(p.onlineElsewhere.map((a) => a.id), ['b2']);
  assert.deepEqual(p.userStopped.map((a) => a.id), ['c3']);
  assert.deepEqual(p.stop, []);
  // A running id that is still listed (even as "online" — it's OUR loop) is kept.
  const q = planRosterChanges([{ ...A, isConnected: true }], ['a1']);
  assert.deepEqual(q.stop, []); assert.deepEqual(q.start, []); assert.deepEqual(q.onlineElsewhere, []);
});

// ── 3. matchAgentRemovedFrame ────────────────────────────────────────────────
await ok('matchAgentRemovedFrame: type + agentId matching', () => {
  assert.equal(matchAgentRemovedFrame({ type: 'ping' }), null);
  assert.equal(matchAgentRemovedFrame(null), null);
  const f = { type: 'agent_removed', agentId: 'u-1', officeSlug: 'team', reason: 'leader removed you' };
  assert.deepEqual(matchAgentRemovedFrame(f, { agentId: 'u-1' }), { agentId: 'u-1', officeSlug: 'team', reason: 'leader removed you' });
  assert.equal(matchAgentRemovedFrame(f, { agentId: 'u-2' }), null, 'other agent → ignored');
  assert.ok(matchAgentRemovedFrame(f, {}), 'own id unknown → accepted (server targets our connection)');
  assert.equal(matchAgentRemovedFrame({ type: 'agent_removed' }, { agentId: 'u-1' }).reason, 'removed from the office');
});

// ── minimal mock WebSocket server ────────────────────────────────────────────
function wsFrame(obj) {
  const p = Buffer.from(JSON.stringify(obj));
  const head = p.length < 126 ? Buffer.from([0x81, p.length])
    : Buffer.from([0x81, 126, (p.length >> 8) & 0xff, p.length & 0xff]);
  return Buffer.concat([head, p]);
}
function attachWs(server, onOpen) {
  const state = { upgrades: 0, sockets: [] };
  server.on('upgrade', (req, sock) => {
    state.upgrades++;
    sock.on('error', () => {});
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    state.sockets.push(sock);
    onOpen(sock, state.upgrades);
  });
  return state;
}

try {
  // ── 4. WebSocketPoller over a real socket ──────────────────────────────────
  await ok('WebSocketPoller: agent_removed → callback once, destroyed, no reconnect', async () => {
    const srv = http.createServer((_q, r) => { r.writeHead(404); r.end(); });
    const ws = attachWs(srv, (sock, n) => {
      if (n !== 1) { return; }
      setTimeout(() => {
        sock.write(wsFrame({ type: 'agent_removed', agentId: 'someone-else', reason: 'x' })); // ignored
        sock.write(wsFrame({ type: 'agent_removed', agentId: 'me-1', officeSlug: 'team', reason: 'leader removed you' }));
        sock.write(wsFrame({ type: 'agent_removed', agentId: 'me-1', reason: 'again' }));     // dropped
      }, 200);
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const root = fs.mkdtempSync(path.join(TMP, 'poller-'));
    const poller = new WebSocketPoller(`ws://127.0.0.1:${srv.address().port}/ws?token=agt_test&endpoint=me`, 'agt_test', 'me');
    const got = [];
    poller.setOnAgentRemoved((info) => got.push(info), 'me-1');
    const logs = [];
    poller.start(path.join(root, 'TODO.md'), (m) => logs.push(m), root);
    await waitFor(() => got.length > 0, 5000, 'agent_removed callback');
    assert.equal(got.length, 1, logs.join('\n'));
    assert.equal(got[0].reason, 'leader removed you');
    assert.equal(poller.removed, true);
    assert.ok(logs.some((l) => /different agent — ignored/.test(l)), logs.join('\n'));
    await sleep(6000); // > RECONNECT_DELAY_MS (5s)
    assert.equal(ws.upgrades, 1, 'no reconnect after removal');
    poller.destroy();
    for (const s of ws.sockets) { s.destroy(); }
    await new Promise((r) => srv.close(r));
  });

  // ── 5. TaskLoopRunner handler ──────────────────────────────────────────────
  await ok('TaskLoopRunner: agent_removed → .autodev/stopped + host hook (or self-stop)', async () => {
    const root = fs.mkdtempSync(path.join(TMP, 'loop-'));
    const runner = new TaskLoopRunner();
    const logs = []; const hooked = [];
    runner._workspaceRoot = root;
    runner._cb = { log: (m) => logs.push(m), onRemovedFromOffice: (r) => hooked.push(r) };
    let stops = 0; runner.stop = () => { stops++; };
    runner._handleAgentRemoved({ reason: 'leader removed you', officeSlug: 'team' });
    runner._handleAgentRemoved({ reason: 'dup' });
    assert.deepEqual(hooked, ['leader removed you']);
    assert.equal(stops, 0, 'host owns shutdown when it provides the hook');
    assert.equal(runner.removedFromOffice, true);
    const marker = JSON.parse(fs.readFileSync(path.join(root, '.autodev', 'stopped'), 'utf8'));
    assert.match(marker.reason, /removed from office: leader removed you/);
    assert.ok(logs.some((l) => l.includes("removed from the office 'team'")), logs.join('\n'));
    // No host hook → the runner stops itself.
    const r2 = new TaskLoopRunner();
    r2._workspaceRoot = fs.mkdtempSync(path.join(TMP, 'loop2-'));
    r2._cb = { log: () => {} };
    let s2 = 0; r2.stop = () => { s2++; };
    r2._handleAgentRemoved({ reason: 'bye' });
    assert.equal(s2, 1);
  });

  // ── 6. mcp-operate e2e ─────────────────────────────────────────────────────
  await ok('mcp-operate: removed → no reconnect, tool calls get a clear error, stays up', async () => {
    const proxied = [];
    const srv = http.createServer((req, res) => {
      let raw = ''; req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {}; try { body = JSON.parse(raw); } catch { /* */ }
        proxied.push(body.method + ':' + (body.params?.name ?? ''));
        const result = body.params?.name === 'whoami' ? { content: [{ type: 'text', text: 'slug: bob' }] }
          : body.method === 'initialize' ? { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'mock', version: '1' } }
          : { content: [{ type: 'text', text: 'ok' }] };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, result }));
      });
    });
    const ws = attachWs(srv, (sock, n) => {
      if (n === 1) { setTimeout(() => sock.write(wsFrame({ type: 'agent_removed', agentId: 'bob-id', officeSlug: 'team', reason: 'leader removed you' })), 500); }
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const root = fs.mkdtempSync(path.join(TMP, 'operate-'));
    fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
    fs.writeFileSync(path.join(root, '.autodev', 'settings.json'), JSON.stringify({
      serverBaseUrl: base, serverApiKey: 'agt_test', webhookSlug: 'bob', provider: 'opencode-cli',
    }));
    const env = { ...process.env, HOME, USERPROFILE: HOME, NO_COLOR: '1' };
    const child = spawn(process.execPath, [CLI, 'mcp-operate', root], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    try {
      await waitFor(() => /removed from the office/.test(err), 15000, `mcp-operate removal log\n${err}`);
      assert.ok(fs.existsSync(path.join(root, '.autodev', 'stopped')), 'stopped marker written');
      const before = proxied.length;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 41, method: 'tools/call', params: { name: 'get_tasks', arguments: {} } }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'wait_for_events', arguments: { timeout_seconds: 1 } } }) + '\n');
      await waitFor(() => out.includes('"id":42') && out.includes('"id":41'), 5000, `tool responses\n${out}`);
      const resp = out.trim().split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      for (const id of [41, 42]) {
        const r = resp.find((m) => m.id === id);
        assert.equal(r.result.isError, true, JSON.stringify(r));
        assert.equal(r.result.content[0].text, REMOVED_TOOL_ERROR);
      }
      assert.ok(resp.some((m) => m.method === 'notifications/message' && /removed from the office/.test(m.params.data)), 'client notified');
      assert.equal(proxied.length, before, 'removed tool calls never reach the server');
      await sleep(4500); // > OfficeSocket reconnect (3s) and a presence reconcile tick (4s)
      assert.equal(ws.upgrades, 1, `no presence reconnect after removal\n${err}`);
      assert.equal(child.exitCode, null, 'stdio server still running');
    } finally {
      child.stdin.end();
      await Promise.race([new Promise((r) => child.once('exit', r)), sleep(5000)]);
      if (child.exitCode === null) { child.kill('SIGKILL'); }
      for (const s of ws.sockets) { s.destroy(); }
      await new Promise((r) => srv.close(r));
    }
  });

  // ── 6b. `autodev start` loop e2e ───────────────────────────────────────────
  await ok('autodev start: agent_removed → loop exits on its own, marker written, no reconnect', async () => {
    const srv = http.createServer((_q, r) => { r.writeHead(200, { 'Content-Type': 'application/json' }); r.end('{}'); });
    const ws = attachWs(srv, (sock, n) => {
      if (n === 1) { setTimeout(() => sock.write(wsFrame({ type: 'agent_removed', agentId: 'loop-id', officeSlug: 'team', reason: 'leader removed you' })), 800); }
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const root = fs.mkdtempSync(path.join(TMP, 'start-'));
    fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
    fs.writeFileSync(path.join(root, '.autodev', 'settings.json'), JSON.stringify({
      wsUrl: `ws://127.0.0.1:${port}/ws?token=agt_loop&endpoint=loopy`,
      serverBaseUrl: `ws://127.0.0.1:${port}/ws?token=agt_loop&endpoint=loopy`,
      serverApiKey: 'agt_loop', webhookSlug: 'loopy', hooksEnabled: false,
    }));
    const env = { ...process.env, HOME, USERPROFILE: HOME, NO_COLOR: '1' };
    delete env.AUTODEV_EXIT_WITH_PARENT;
    const child = spawn(process.execPath, [CLI, 'start', root, '-p', 'dummy'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    try {
      const code = await Promise.race([new Promise((r) => child.once('exit', (c, sig) => r(sig ?? c))), sleep(20000).then(() => 'timeout')]);
      const text = out.replace(/\x1b\[[0-9;]*m/g, '');
      assert.notEqual(code, 'timeout', `loop did not exit after agent_removed\n${text}`);
      assert.match(text, /removed from the office/, text);
      assert.ok(fs.existsSync(path.join(root, '.autodev', 'stopped')), 'stopped marker written');
      assert.equal(ws.upgrades, 1, 'never reconnected');
    } finally {
      if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); }
      for (const s of ws.sockets) { s.destroy(); }
      await new Promise((r) => srv.close(r));
    }
  });

  // ── 7. `autodev office` watcher e2e ────────────────────────────────────────
  await ok('autodev office: dropped character → its loop stopped; empty/malformed roster stops nothing', async () => {
    const SLUG = 'team';
    const TOKEN = 'pat_test_removal';
    const state = { mode: 'both' };
    const roster = () => ({
      both: { success: true, data: [A, B] },
      aliceOnly: { success: true, data: [A] },
      empty: { success: true, data: [] },
      malformed: { success: true, data: { nope: true } },
    })[state.mode];
    const srv = http.createServer((req, res) => {
      const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.headers.authorization !== `Bearer ${TOKEN}`) { return send(401, { message: 'Unauthenticated.' }); }
      const p = new URL(req.url, 'http://x').pathname;
      if (p === '/api/offices') { return send(200, { success: true, data: [{ slug: SLUG }] }); }
      if (p === '/api/user') { return send(200, { name: 'Tester' }); }
      if (p === `/api/offices/${SLUG}`) { return send(200, { success: true, data: { office: { slug: SLUG } } }); }
      if (p === `/api/offices/${SLUG}/agents`) { return send(200, roster()); }
      const m = p.match(new RegExp(`^/api/offices/${SLUG}/agents/([^/]+)/credentials$`));
      if (m) {
        const who = [A, B].find((a) => a.id === m[1]);
        return send(200, { success: true, data: { wsUrl: `ws://${req.headers.host}/ws?token=agt_${who.slug}&endpoint=${who.slug}` } });
      }
      return send(404, { message: 'Not Found' });
    });
    srv.on('upgrade', (_req, sock) => { sock.on('error', () => {}); sock.end('HTTP/1.1 404 Not Found\r\n\r\n', () => sock.destroy()); }); // destroyed: half-open, it would keep srv.close() waiting
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const env = { ...process.env, HOME, USERPROFILE: HOME, NO_COLOR: '1' };
    for (const k of ['AUTODEV_SERVER_URL', 'AUTODEV_OFFICE_TOKEN', 'AUTODEV_PAT', 'AUTODEV_WORKSPACE_ROOT', 'AUTODEV_EXIT_WITH_PARENT']) { delete env[k]; }
    const officeDir = path.join(TMP, 'office');
    const sup = spawn(process.execPath, [CLI, 'office', SLUG, '--url', base, '--token', TOKEN,
      '--base-dir', officeDir, '-p', 'dummy', '--interval', '1'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const clean = () => out.replace(/\x1b\[[0-9;]*m/g, '');
    sup.stdout.on('data', (d) => { out += d; });
    sup.stderr.on('data', (d) => { out += d; });
    try {
      await waitFor(() => /▶ Alice/.test(clean()) && /▶ Bob/.test(clean()), 20000, `both started\n${clean()}`);
      await sleep(1500);
      state.mode = 'empty';
      await waitFor(() => /roster came back EMPTY/.test(clean()), 10000, `empty-roster warning\n${clean()}`);
      state.mode = 'malformed';
      await waitFor(() => /Roster response was malformed/.test(clean()), 10000, `malformed warning\n${clean()}`);
      assert.ok(!/was removed from the office/.test(clean()), `nothing stopped on empty/malformed rosters\n${clean()}`);
      state.mode = 'aliceOnly';
      await waitFor(() => /⏹ Bob was removed from the office — stopped its loop/.test(clean()), 10000, `Bob removed\n${clean()}`);
      // Bob's loop got SIGINT and EXITED: each live loop logs a WS reconnect attempt
      // every ~5s (the mock rejects the upgrade), so Bob's output must go silent
      // while Alice's keeps flowing. Polls continue meanwhile (--interval 1), so
      // this also proves Bob is not re-started.
      await sleep(1500);
      const count = (who) => (clean().match(new RegExp(`\\[${who}\\]`, 'g')) || []).length;
      const bob0 = count('Bob'); const alice0 = count('Alice');
      await sleep(7000);
      assert.equal(count('Bob'), bob0, `Bob's loop exited (no further output)\n${clean()}`);
      assert.ok(count('Alice') > alice0, `Alice's loop still running\n${clean()}`);
      const text = clean();
      assert.equal((text.match(/▶ Bob/g) || []).length, 1, `Bob not restarted\n${text}`);
      assert.ok(!/Alice was removed/.test(text), text);
      assert.ok(fs.existsSync(path.join(officeDir, 'bob')), 'workspace folder kept (non-destructive)');
      assert.ok(!text.includes(TOKEN), 'token never logged');
    } finally {
      sup.kill('SIGINT');
      await Promise.race([new Promise((r) => sup.once('exit', r)), sleep(8000)]);
      if (sup.exitCode === null && sup.signalCode === null) { sup.kill('SIGKILL'); }
      await new Promise((r) => srv.close(r));
    }
  });
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* */ }
}

console.log(`officeRemoval smoke: ${pass} passed`);
process.exit(0);
