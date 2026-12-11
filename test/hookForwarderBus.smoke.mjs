// Office hook forwarder — `hookForwarder: 'poll'` (DEFAULT) vs `'bus'` (HARNESS
// plan §4.5, decision Q6). A real TaskLoopRunner bound to a MOCK office WS
// (hand-rolled server, no deps) — offline. Locks:
//   • default (poll): a hook line reaches the office as `hook_event` with data ===
//     the line + `_session_name` (exactly today's frame), within the 10 s tick;
//     hook-forwarder.lock is heartbeated by this pid; no lifecycle frame is ever
//     sent as hook_event; each line is forwarded once.
//   • bus: the same line arrives without the 10 s wait, same data shape; a line
//     recorded in-process (HookBus.record) is forwarded exactly once (record path,
//     the tail skips our own `_hb`) with the additive bus keys; lock heartbeated;
//     B12: the forwarding work is queued and done on the next tick, never inside
//     the provider's record() call.
//   • both: an `AgentThought` (reasoning, AUTODEV_ACP_THOUGHTS=1) line is NEVER
//     forwarded to the office (B8).
// Run: node test/hookForwarderBus.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { isolateHome, startFakeLoop, sleep, waitFor } from './fixtures/fakeLoop.mjs';

isolateHome();
const { HookBus } = await import('../out/core/hookBus.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
console.log('hookForwarderBus smoke');

/** Minimal WS server: accepts the upgrade, decodes masked client text frames as JSON. */
async function mockOffice() {
  const frames = [];
  const sockets = [];
  const srv = http.createServer((_q, r) => { r.writeHead(404); r.end(); });
  srv.on('upgrade', (req, sock) => {
    sock.on('error', () => {});
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.push(sock);
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) { return; }
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) { return; } len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) { return; } len = Number(buf.readBigUInt64BE(2)); off = 10; }
        const need = off + (masked ? 4 : 0) + len;
        if (buf.length < need) { return; }
        let payload = buf.subarray(off + (masked ? 4 : 0), need);
        if (masked) {
          const mask = buf.subarray(off, off + 4);
          payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
        }
        buf = buf.subarray(need);
        if (opcode === 0x1) { try { frames.push(JSON.parse(payload.toString('utf8'))); } catch { /* ignore */ } }
      }
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    frames,
    port: srv.address().port,
    hookEvents: () => frames.filter((f) => f && f.type === 'hook_event'),
    async close() { for (const s of sockets) { s.destroy(); } await new Promise((r) => srv.close(r)); },
  };
}

async function runMode(mode) {
  const office = await mockOffice();
  const settings = {
    serverBaseUrl: `ws://127.0.0.1:${office.port}/ws`, serverApiKey: 'agt_test', webhookSlug: 'tester',
    ...(mode ? { hookForwarder: mode } : {}),
  };
  const L = await startFakeLoop({ todo: [], settings, behavior: (t) => t.done() });
  try {
    await waitFor(() => office.frames.length > 0, 10000, 'office connected');
    await waitFor(() => !!L.runner.harness, 5000, 'engine');
    const hooksFile = path.join(L.root, '.autodev', 'hooks-events.jsonl');
    const line = { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/tmp/x' }, session_id: 's-1', timestamp: new Date().toISOString() };
    const thought = { hook_event_name: 'AgentThought', message: 'private reasoning', title: 'Grok', tool_name: 'Grok', timestamp: new Date().toISOString() };
    const t0 = Date.now();
    fs.appendFileSync(hooksFile, JSON.stringify(thought) + '\n' + JSON.stringify(line) + '\n');
    await waitFor(() => office.hookEvents().some((f) => f.data?.tool_name === 'Read'), 15000, `${mode ?? 'default'}: hook_event`);
    const latency = Date.now() - t0;
    const got = office.hookEvents().find((f) => f.data.tool_name === 'Read');
    assert.deepStrictEqual(got.data, { ...line, _session_name: path.basename(L.root) }, 'frame data = the line + _session_name');
    const lock = JSON.parse(fs.readFileSync(path.join(L.root, '.autodev', 'hook-forwarder.lock'), 'utf8'));
    assert.strictEqual(lock.pid, process.pid, 'hook-forwarder.lock heartbeated by the loop');
    let recorded = null;
    if (mode === 'bus') {
      const sentBefore = office.frames.length;
      HookBus.get(L.root).record({ hook_event_name: 'AgentThought', provider: 'dummy', message: 'more reasoning' });
      HookBus.get(L.root).record({ hook_event_name: 'PostToolUse', event_type: 'tool_end', provider: 'dummy', tool_name: 'Grep', tool_use_id: 'g-1', tool_response: 'ok' });
      // B12: queued for the next tick — nothing was forwarded inside record().
      assert.strictEqual(L.runner._busFwdQueue.length, 1, 'one line queued (the thought is dropped)');
      assert.strictEqual(office.frames.length, sentBefore);
      await waitFor(() => office.hookEvents().some((f) => f.data?.tool_name === 'Grep'), 5000, 'recorded line forwarded');
      await sleep(2500); // > one tail poll: the tail must not forward it a second time
      const grep = office.hookEvents().filter((f) => f.data.tool_name === 'Grep');
      assert.strictEqual(grep.length, 1, 'recorded line forwarded exactly once');
      recorded = grep[0].data;
      for (const k of ['seq', '_hb', '_task_id', '_turn_id']) { assert.ok(k in recorded, `additive bus key ${k} kept`); }
    }
    await sleep(200);
    const all = fs.readFileSync(hooksFile, 'utf8').split('\n').filter((l) => l.trim());
    const lines = all.filter((l) => JSON.parse(l).hook_event_name !== 'AgentThought').length;
    assert.ok(all.length > lines, 'thought lines are in the local file');
    assert.ok(!office.hookEvents().some((f) => f.data.hook_event_name === 'AgentThought'), 'B8: AgentThought never forwarded');
    assert.strictEqual(office.hookEvents().length, lines, 'one hook_event per (non-thought) hooks-events.jsonl line, nothing else');
    assert.ok(office.hookEvents().every((f) => typeof f.data.hook_event_name === 'string'), 'no lifecycle frame sent as hook_event');
    return { latency };
  } finally {
    await L.stop();
    await office.close();
  }
}

await ok("default ('poll'): today's hook_event frame, lock heartbeat, no lifecycle duplication", async () => {
  const { latency } = await runMode(undefined);
  assert.ok(latency >= 0);
  if (process.env.DEBUG_FWD) { console.log("    poll latency", latency); }
});

await ok("'bus': same frame without the 10 s poll, in-process line forwarded once, lock heartbeat", async () => {
  const { latency } = await runMode('bus');
  assert.ok(latency < 5000, `bus forwarder latency ${latency} ms`);
  if (process.env.DEBUG_FWD) { console.log("    bus latency", latency); }
});

console.log(`hookForwarderBus smoke: ${pass} passed`);
process.exit(0);
