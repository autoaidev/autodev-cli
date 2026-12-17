// mcp-operate --no-worker smoke — in a folder where the user runs their own session the
// bridge must not start a second claude for office tasks (it would bypass permissions).
//
// A mock office has a pending task and pushes it over the presence socket; `claude` on
// PATH is a stand-in that only records that it was started.
//   1. officeWorker on  → the stand-in is started (proves the setup can catch one);
//      without it, the default, nothing is
//   2. --no-worker      → online, the task is pushed, nothing is started, the task stays
//   3. --no-socket      → never started either (what older CLIs offer)
// Run: node test/noWorker.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = process.env.AUTODEV_TEST_CLI || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'out', 'cli.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-noworker-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (f()) { return true; } await sleep(50); } return false; };

const frame = (o) => { const p = Buffer.from(JSON.stringify(o)); return Buffer.concat([p.length < 126 ? Buffer.from([0x81, p.length]) : Buffer.from([0x81, 126, p.length >> 8, p.length & 0xff]), p]); };
const calls = [];
let online = null;
const answer = (b) => {
  const name = b.params?.name ?? b.method;
  calls.push(name);
  const text = name === 'whoami' ? 'slug: bob' : name === 'get_tasks' ? '• [pending] T1: Do the thing' : 'ok';
  return b.method === 'initialize' ? { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'mock', version: '1' } } : { content: [{ type: 'text', text }] };
};
const srv = http.createServer((req, res) => {
  let raw = ''; req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    let b = {}; try { b = JSON.parse(raw); } catch { /* */ }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: b.id ?? null, result: answer(b) }));
  });
});
/** Office calls the bridge makes over its socket (masked client text frames). */
function readFrames(sock) {
  let buf = Buffer.alloc(0);
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      if (buf.length < 6) { return; }
      let len = buf[1] & 0x7f, at = 2;
      if (len === 126) { len = buf.readUInt16BE(2); at = 4; } else if (len === 127) { len = Number(buf.readBigUInt64BE(2)); at = 10; }
      if (buf.length < at + 4 + len) { return; }
      const mask = buf.subarray(at, at + 4);
      const body = Buffer.from(buf.subarray(at + 4, at + 4 + len)).map((x, i) => x ^ mask[i % 4]);
      buf = buf.subarray(at + 4 + len);
      let m = null; try { m = JSON.parse(body.toString()); } catch { /* ping/close */ }
      if (m?.type === 'operator_request') { sock.write(frame({ type: 'operator_response', id: m.id, result: answer(m) })); }
    }
  });
}
srv.on('upgrade', (req, sock) => {
  sock.on('error', () => {});
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  readFrames(sock);
  online = sock;
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const port = srv.address().port;

const bin = path.join(TMP, 'bin');
fs.mkdirSync(bin);
const started = path.join(TMP, 'claude-started');
fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\necho "$@" >> '${started}'\necho done\n`, { mode: 0o755 });

async function run(flags, turnedOn = true) {
  const dir = fs.mkdtempSync(path.join(TMP, 'ws-'));
  fs.mkdirSync(path.join(dir, '.autodev'));
  fs.writeFileSync(path.join(dir, '.autodev', 'settings.json'), JSON.stringify({ serverBaseUrl: `http://127.0.0.1:${port}`, serverApiKey: 'agt_test', webhookSlug: 'bob', wsUrl: `ws://127.0.0.1:${port}/ws?token=agt_test&endpoint=bob` }));
  fs.rmSync(started, { force: true });
  if (!process.env.AUTODEV_TEST_CLI && turnedOn) {
    execFileSync(process.execPath, [CLI, 'config', 'set', 'officeWorker', 'true', dir], { env: { ...process.env, HOME: TMP, USERPROFILE: TMP }, stdio: 'ignore' });
  }
  calls.length = 0; online = null;
  const env = { ...process.env, HOME: TMP, USERPROFILE: TMP, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  for (const k of Object.keys(env)) { if (k.startsWith('AUTODEV_') || k === 'ELECTRON_RUN_AS_NODE') { delete env[k]; } }
  const child = spawn(process.execPath, [CLI, 'mcp-operate', dir, ...flags], { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  assert.ok(await until(() => out.includes('"id":1'), 15_000), `${flags}: the bridge answers`);
  const socket = await until(() => !!online, flags.includes('--no-socket') ? 1500 : 10_000);
  if (online) { await sleep(300); online.write(frame({ type: 'new_task', task: { id: 'T1', title: 'Do the thing' } })); }
  const worker = await until(() => fs.existsSync(started), 4000);
  const asked = [...calls];
  const gone = new Promise((r) => child.once('exit', r));
  child.stdin.end();
  setTimeout(() => child.kill(), 3000).unref();
  await gone;
  return { socket, worker, asked };
}

if (process.platform === 'win32') {
  console.log('  - skipped on Windows (the stand-in is a shell script)');
} else {
  const on = await run([]);
  assert.deepEqual([on.socket, on.worker], [true, true], 'officeWorker on: the worker runs the pushed task');
  console.log('  ✓ officeWorker on: the worker runs the pushed task');
  const byDefault = await run([], false);
  assert.deepEqual([byDefault.socket, byDefault.worker], [true, false]);
  assert.ok(!byDefault.asked.includes('start_task'));
  console.log('  ✓ default: online, the task is left to the session');
  const poll = await run(['--no-socket']);
  assert.deepEqual([poll.socket, poll.worker], [false, false]);
  console.log('  ✓ --no-socket: no worker');
  if (!process.env.AUTODEV_TEST_CLI) {
    const off = await run(['--no-worker']);
    assert.deepEqual([off.socket, off.worker], [true, false], '--no-worker: online, but nothing is started');
    assert.ok(!off.asked.includes('start_task') && !off.asked.includes('complete_task'), 'the task is left to the session');
    console.log('  ✓ --no-worker: online, the task is left to the session');
  }
}
srv.closeAllConnections?.(); online?.destroy(); srv.close();
fs.rmSync(TMP, { recursive: true, force: true });
console.log('noWorker smoke: ok');
process.exit(0);
