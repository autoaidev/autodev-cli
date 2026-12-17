// mcp-operate smoke — background wait_for_events (MCP tasks, protocol 2026-07-28).
// A user's own Claude Code session must reach the office's wait through the stdio bridge
// and get a task back at once; older clients and the AutoDev loop keep the old behaviour.
// Run: node test/mcpBackgroundWait.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'autodev.js');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-bgwait-'));
const TASK = 'wait-' + 'a'.repeat(24);

// The office: the newer protocol only for requests that carry its header.
const seen = [];
const office = http.createServer((q, r) => {
  let b = '';
  q.on('data', (c) => { b += c; }).on('end', () => {
    const m = JSON.parse(b);
    const modern = q.headers['mcp-protocol-version'] === '2026-07-28';
    seen.push({ method: m.method, name: m.params?.name, modern });
    const reply = (x) => { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...x })); };
    const wait = { name: 'wait_for_events', inputSchema: { type: 'object' } };
    if (m.method === 'server/discover' && modern) { return reply({ result: { resultType: 'complete', supportedVersions: ['2026-07-28'] } }); }
    if (m.method === 'tools/list') { return reply({ result: { tools: modern ? [wait] : [] } }); }
    if (m.method === 'tools/call' && m.params.name === 'wait_for_events') { return reply({ result: { resultType: 'task', taskId: TASK, status: 'working' } }); }
    if (m.method === 'tools/call') { return reply({ result: { content: [{ type: 'text', text: 'ok' }] } }); }
    if (m.method === 'tasks/get') { return reply({ result: { resultType: 'complete', taskId: m.params.taskId, status: 'working' } }); }
    reply({ error: { code: -32601, message: 'Method not found' } });
  });
});
await new Promise((res) => office.listen(0, '127.0.0.1', res));

function bridge(env = {}) {
  const base = { ...process.env, HOME, USERPROFILE: HOME, ...env };
  if (!('AUTODEV_LOOP_ROOT' in env)) { delete base.AUTODEV_LOOP_ROOT; }
  const p = spawn(process.execPath, [BIN, 'mcp-operate', HOME, '--no-socket', '--url', `http://127.0.0.1:${office.address().port}/api/office-mcp`, '--key', 'TESTKEY'], { cwd: HOME, env: base, stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = new Map();
  let n = 0;
  readline.createInterface({ input: p.stdout }).on('line', (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m); });
  const rpc = (method, params = {}) => new Promise((res, rej) => {
    const id = ++n;
    const t = setTimeout(() => rej(new Error(`${method} timed out`)), 15_000);
    waiting.set(id, (m) => { clearTimeout(t); res(m); });
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const modern = (method, params = {}, tasks = true) => rpc(method, { ...params, _meta: {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': tasks ? { extensions: { 'io.modelcontextprotocol/tasks': {} } } : {},
  } });
  return { rpc, modern, stop: () => p.kill() };
}
let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const names = (r) => r.result.tools.map((t) => t.name);
const a = bridge();
const loop = bridge({ AUTODEV_LOOP_ROOT: HOME });
try {
  await ok('a newer client negotiates through the bridge and waits in the background', async () => {
    assert.deepStrictEqual((await a.modern('server/discover')).result.supportedVersions, ['2026-07-28']);
    const w = (await a.modern('tools/call', { name: 'wait_for_events', arguments: {} })).result;
    assert.deepStrictEqual([w.resultType, w.taskId], ['task', TASK]);
    assert.strictEqual((await a.modern('tasks/get', { taskId: TASK })).result.status, 'working');
    assert.ok(seen.filter((s) => s.name === 'wait_for_events').every((s) => s.modern));
  });
  await ok('its tool list has one wait_for_events, and every result is typed', async () => {
    const list = await a.modern('tools/list');
    assert.strictEqual(names(list).filter((x) => x === 'wait_for_events').length, 1);
    assert.ok(names(list).includes('ask_user'));
    assert.strictEqual(list.result.resultType, 'complete');
    const local = await a.modern('tools/call', { name: 'graph_map', arguments: {} });
    assert.strictEqual(local.result.resultType, 'complete');
  });
  await ok('an older client sees what it always saw', async () => {
    const before = seen.length;
    const list = await a.rpc('tools/list');
    assert.strictEqual(names(list).filter((x) => x === 'wait_for_events').length, 1);
    assert.ok(!('resultType' in list.result));
    assert.ok(seen.slice(before).every((s) => !s.modern), 'the office is not told it speaks the newer protocol');
    const w = await a.rpc('tools/call', { name: 'wait_for_events', arguments: { timeout_seconds: 1 } });
    assert.match(w.result.content[0].text, /No new events/);
  });
  await ok('a newer client whose call cannot be a task gets the local wait', async () => {
    const w = await a.modern('tools/call', { name: 'wait_for_events', arguments: { timeout_seconds: 1 } }, false);
    assert.match(w.result.content[0].text, /No new events/);
    assert.strictEqual(w.result.resultType, 'complete');
  });
  await ok("the AutoDev loop's own bridge does not offer it", async () => {
    assert.strictEqual((await loop.modern('server/discover')).error.code, -32601);
  });
} finally { a.stop(); loop.stop(); office.close(); fs.rmSync(HOME, { recursive: true, force: true }); }
console.log(`mcp background wait smoke: ${pass} passed`);
