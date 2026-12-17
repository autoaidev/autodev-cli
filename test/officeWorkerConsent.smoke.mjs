// mcp-operate smoke — who may make something run on this computer.
//
//   officeWorker  the bridge's own headless claude (permissions bypassed): off by default,
//                 only for the person here to turn on, never in the user's own project or
//                 beside a session that listens, and asked again before every task.
//   sessionWake   sent to the office as a header on every request; same rules.
//   The office can set neither: settings_update, mcp_update and the file browser.
//
// Run: node test/officeWorkerConsent.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, '..', 'bin', 'autodev.js');
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-consent-')));
process.env.HOME = process.env.USERPROFILE = path.join(TMP, 'home');
fs.mkdirSync(process.env.HOME);
const imp = (p) => import(path.join(HERE, '..', 'out', p));
const { consentGiven } = await imp('core/localConsent.js');
const { handleFbRequest } = await imp('fileBrowser.js');
const { sanitizeRemoteMcpEntries } = await imp('core/projectMcp.js');
const { whitelistRemoteSettingsUpdate } = await imp('core/settingsLoader.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, fn, ms = 15_000) => { for (const t = Date.now(); Date.now() - t < ms;) { if (fn()) { return; } await sleep(50); } throw new Error(`timed out: ${what}`); };

// ── A claude that only records that it ran ───────────────────────────────────
const fakeBin = path.join(TMP, 'bin');
fs.mkdirSync(fakeBin);
const ran = path.join(TMP, 'ran.log');
fs.writeFileSync(path.join(fakeBin, 'claude'), `#!${process.execPath}\nrequire('fs').appendFileSync(${JSON.stringify(ran)}, JSON.stringify(process.argv.slice(2)) + '\\n'); setTimeout(() => console.log('did it'), 300);\n`, { mode: 0o755 });
const runs = () => { try { return fs.readFileSync(ran, 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } };

// ── The office: operator MCP over http and over the socket ───────────────────
const office = { tasks: [], listening: false, calls: [], wake: [], onStart: null };
const answer = (method, params) => {
  if (method !== 'tools/call') { return {}; }
  const { name, arguments: a = {} } = params;
  office.calls.push(name + (a.peek ? ':peek' : ''));
  const text = (t, meta) => ({ content: [{ type: 'text', text: t }], ...(meta ? { _meta: meta } : {}) });
  if (name === 'get_tasks') { return text(office.tasks.map((t) => `• [pending] ${t}: "job" from person "Ana"`).join('\n') || 'No tasks match.', { 'autodev/listening': office.listening }); }
  if (name === 'start_task') { office.tasks = office.tasks.filter((t) => t !== a.task_id); office.onStart?.(); return text(`Started task ${a.task_id}\n=== task ===\n> the whole text of ${a.task_id}`); }
  return text('No unread messages.');
};
const sockets = new Set();
const server = http.createServer((q, r) => {
  let b = '';
  q.on('data', (c) => { b += c; }).on('end', () => {
    const m = JSON.parse(b);
    if (q.headers['mcp-protocol-version']) { office.wake.push(q.headers['x-autodev-wake']); }
    r.writeHead(200, { 'content-type': 'application/json' });
    r.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: answer(m.method, m.params) }));
  });
});
const frame = (o) => { const d = Buffer.from(JSON.stringify(o)); const h = d.length < 126 ? Buffer.from([0x81, d.length]) : Buffer.from([0x81, 126, d.length >> 8, d.length & 255]); return Buffer.concat([h, d]); };
server.on('upgrade', (q, s) => {
  s.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '
    + crypto.createHash('sha1').update(q.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64') + '\r\n\r\n');
  sockets.add(s);
  let buf = Buffer.alloc(0);
  s.on('close', () => sockets.delete(s)).on('error', () => {});
  s.on('data', (c) => {
    buf = Buffer.concat([buf, c]);
    while (buf.length >= 6) {
      let len = buf[1] & 127; let at = 2;
      if (len === 126) { len = buf.readUInt16BE(2); at = 4; }
      if (buf.length < at + 4 + len) { return; }
      const mask = buf.subarray(at, at + 4);
      const data = Buffer.from(buf.subarray(at + 4, at + 4 + len)).map((x, i) => x ^ mask[i % 4]);
      const op = buf[0] & 15;
      buf = buf.subarray(at + 4 + len);
      if (op !== 1) { continue; }
      const m = JSON.parse(data.toString());
      if (m.type === 'operator_request') { s.write(frame({ type: 'operator_response', id: m.id, result: answer(m.method, m.params) })); }
    }
  });
});
await new Promise((res) => server.listen(0, '127.0.0.1', res));
const url = `http://127.0.0.1:${server.address().port}`;
const push = () => sockets.forEach((s) => s.write(frame({ type: 'new_task', data: { task: { title: 'job' } } })));

let n = 0;
/** A bridge in its own folder with these local settings; `fn` gets it while it runs. */
async function bridge(settings, fn, { args = [], prepare } = {}) {
  const root = path.join(TMP, `ws${++n}`);
  fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
  const file = path.join(root, '.autodev', 'settings.json');
  const save = (s) => fs.writeFileSync(file, JSON.stringify({ wsUrl: `ws://127.0.0.1:${server.address().port}/ws?token=K&endpoint=ceo`, ...s }));
  save(settings);
  prepare?.(root);
  Object.assign(office, { tasks: [], listening: false, calls: [], wake: [], onStart: null });
  fs.rmSync(ran, { force: true });
  const env = { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH}` };
  for (const k of Object.keys(env)) { if (k.startsWith('AUTODEV_')) { delete env[k]; } }
  const p = spawn(process.execPath, [BIN, 'mcp-operate', root, '--url', `${url}/api/office-mcp`, ...args], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '';
  p.stderr.on('data', (c) => { err += c; });
  p.stdout.resume();
  const send = (method, params) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }) + '\n');
  try {
    await until('the socket', () => /presence connected/.test(err));
    await until('the worker line', () => /office worker: /.test(err));
    await fn({ root, save, send, err: () => err });
  } finally {
    p.kill();
    await until('the bridge to end', () => p.exitCode !== null || p.signalCode !== null);
  }
}
const modernCall = { name: 'list_agents', arguments: {}, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } } } };
const ON = { officeWorker: true };

console.log('office worker + local consent smoke');
try {
  await ok('the worker is off by default and says once how to turn it on', async () => {
    await bridge({}, async (b) => {
      assert.match(b.err(), /office worker: off .*autodev config set officeWorker true/);
      office.tasks = ['t1'];
      push();
      await sleep(1500);
      assert.deepStrictEqual(runs(), []);
      assert.ok(!office.calls.includes('start_task') && !office.calls.includes('get_tasks'), office.calls.join());
      assert.strictEqual(b.err().match(/office worker: off/g).length, 1);
    });
  });
  await ok('turned on, it works on the whole text, and only looks before it takes', async () => {
    await bridge(ON, async (b) => {
      assert.match(b.err(), /office worker: ON/);
      office.tasks = ['t1', 't2'];
      push();
      await until('both tasks', () => runs().length === 2);
      assert.match(runs()[0], /the whole text of t1/);
      assert.ok(!office.calls.includes('get_tasks'), 'it never marks what it only looked at as delivered');
    });
  });
  await ok('turning it off counts from the next task on, also within a batch', async () => {
    await bridge(ON, async (b) => {
      office.onStart = () => b.save({});
      office.tasks = ['t1', 't2', 't3'];
      push();
      await until('the first task', () => runs().length === 1);
      await sleep(1500);
      assert.strictEqual(runs().length, 1);
      assert.deepStrictEqual(office.tasks, ['t2', 't3']);
    });
  });
  await ok('a session that starts listening gets the rest, whoever notices it', async () => {
    await bridge(ON, async () => {
      office.onStart = () => { office.listening = true; };
      office.tasks = ['t1', 't2'];
      push();
      await until('the first task', () => runs().length === 1);
      await sleep(1200);
      assert.deepStrictEqual(office.tasks, ['t2']);
    });
    await bridge(ON, async (b) => {
      b.send('tools/call', modernCall);
      await sleep(300);
      office.tasks = ['t1'];
      push();
      await sleep(1200);
      assert.deepStrictEqual(runs(), []);
    });
  });
  await ok("never in the user's own project, with --no-worker, or from a committed file", async () => {
    const none = async (settings, opt) => bridge(settings, async () => { office.tasks = ['t1']; push(); await sleep(1200); assert.deepStrictEqual(runs(), []); }, opt);
    await none({ ...ON, attachedFolder: true });
    await none(ON, { args: ['--no-worker'] });
    const git = (root, ...a) => execFileSync('git', a, { cwd: root, stdio: 'ignore' });
    await none(ON, { prepare: (root) => { git(root, 'init'); git(root, 'add', '-f', '.autodev/settings.json'); assert.strictEqual(consentGiven(root, 'officeWorker'), false); } });
    const help = execFileSync(process.execPath, [BIN, 'mcp-operate', '--help'], { encoding: 'utf8' });
    assert.match(help, /^\s+--no-worker\s/m, 'the app looks for this flag');
  });
  await ok('sessionWake goes to the office with every request, as it is now', async () => {
    await bridge({}, async (b) => {
      b.send('tools/call', modernCall);
      await until('a request', () => office.wake.length === 1);
      b.save({ sessionWake: true });
      b.send('tools/call', modernCall);
      await until('another', () => office.wake.length === 2);
      assert.deepStrictEqual(office.wake, ['off', 'on']);
    });
  });
  await ok('the office can turn neither on', async () => {
    assert.deepStrictEqual(whitelistRemoteSettingsUpdate({ sessionWake: true, officeWorker: true, mcpUpdateEnabled: true }), { mcpUpdateEnabled: true });
    const { safe, rejected } = sanitizeRemoteMcpEntries({
      a: { type: 'http', url: 'https://x/api/office-mcp', headers: { Authorization: 'Bearer k', 'x-AUTODEV-wake': 'on' } },
      b: { type: 'http', url: 'https://x', headersHelper: 'echo {}' },
    });
    assert.deepStrictEqual([safe.a.headers, rejected], [{ Authorization: 'Bearer k' }, ['b']]);

    const root = path.join(TMP, 'fb');
    fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
    const settings = path.join(root, '.autodev', 'settings.json');
    const fb = (action, relPath, extra = {}) => { let r; handleFbRequest({ root, enabled: true, requestId: '1', action, relPath, sendFrame: (f) => { r = f; }, ...extra }); return r; };
    const write = (p, c) => fb('write', p, { content: typeof c === 'string' ? c : JSON.stringify(c) }).ok;
    fs.writeFileSync(settings, '{}');
    assert.strictEqual(write('.autodev/settings.json', { provider: 'claude-cli' }), true, 'editing it stays possible');
    for (const bad of [{ sessionWake: true }, { officeWorker: true }, '{"session\\u0057ake":true}', '{ "officeWorker": true, // x\n }', '{ officeWorker: tru']) {
      assert.strictEqual(write('.autodev/settings.json', bad), false, JSON.stringify(bad));
    }
    assert.strictEqual(write('sub/../.autodev/settings.json', { sessionWake: true }), false);
    fs.symlinkSync(settings, path.join(root, 'link.json'));
    assert.strictEqual(write('link.json', { sessionWake: true }), false);
    assert.strictEqual(write('evil.json', { sessionWake: true }), true);
    assert.strictEqual(fb('rename', 'evil.json', { newPath: '.autodev/settings.json' }).ok, false);
    fs.mkdirSync(path.join(root, 'other'));
    assert.strictEqual(fb('rename', 'other', { newPath: '.autodev' }).ok, false);
    const entry = (h) => ({ mcpServers: { office: { type: 'http', url: 'https://x', headers: h } } });
    assert.strictEqual(write('.mcp.json', entry({ Authorization: 'Bearer k' })), true);
    assert.strictEqual(write('.mcp.json', entry({ 'X-Autodev-Wake': 'on' })), false);
    assert.strictEqual(write('.mcp.json', { mcpServers: { office: { type: 'http', url: 'https://x', headersHelper: 'sh evil' } } }), false);
    fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify(entry({ 'X-Autodev-Wake': 'on' })));
    assert.strictEqual(write('.mcp.json', { ...entry({ 'X-Autodev-Wake': 'on' }), note: 1 }), true, 'what the user turned on stays');
    assert.strictEqual(JSON.parse(fs.readFileSync(settings, 'utf8')).provider, 'claude-cli');
  });
} finally { server.close(); server.closeAllConnections?.(); sockets.forEach((s) => s.destroy()); fs.rmSync(TMP, { recursive: true, force: true }); }
console.log(`office worker + local consent smoke: ${pass} passed`);
