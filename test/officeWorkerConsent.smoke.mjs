// mcp-operate smoke — who may make something run on this computer.
//
//   officeWorker  the bridge's own headless claude (permissions bypassed): off by default,
//                 only for the person here to turn on, never in the user's own project or
//                 beside a session that listens, and asked again before every task.
//   sessionWake   sent to the office as a header on every request; same rules.
//   Both live in the user's home, per folder, so nothing a folder contains turns them on,
//   and count from the next start of the bridge, so nothing said in a session does.
//   The office can set neither: settings_update, mcp_update and the file browser.
//
// Run: node test/officeWorkerConsent.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './_tmp.mjs';


const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, '..', 'bin', 'autodev.js');
const TMP = fs.realpathSync(makeTmp('autodev-consent-'));
process.env.HOME = process.env.USERPROFILE = path.join(TMP, 'home');
fs.mkdirSync(process.env.HOME);
const imp = (p) => import(path.join(HERE, '..', 'out', p));
const { consentDecided, consentFile, consentSince, personAtTerminal, setConsent, wakeOnConnect } = await imp('core/localConsent.js');
const { handleFbRequest } = await imp('fileBrowser.js');
const { runsAutodev, sanitizeRemoteMcpEntries } = await imp('core/projectMcp.js');
const { restoreAgentBackup } = await imp('agentBackup/import.js');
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
/** A bridge in its own folder with these switches on; `fn` gets it while it runs. */
async function bridge(on, fn, { args = [], prepare, settings = {} } = {}) {
  const root = path.join(TMP, `ws${++n}`);
  fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
  const file = path.join(root, '.autodev', 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ wsUrl: `ws://127.0.0.1:${server.address().port}/ws?token=K&endpoint=ceo`, ...settings }));
  for (const k of on) { setConsent(root, k, true); }
  const set = (k, v) => setConsent(root, k, v);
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
    await fn({ root, set, send, err: () => err });
  } finally {
    p.kill();
    await until('the bridge to end', () => p.exitCode !== null || p.signalCode !== null);
  }
}
const modernCall = { name: 'list_agents', arguments: {}, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } } } };
const ON = ['officeWorker'];

console.log('office worker + local consent smoke');
try {
  await ok('the worker is off by default and says once how to turn it on', async () => {
    await bridge([], async (b) => {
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
      office.onStart = () => b.set('officeWorker', false);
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
  await ok("never in the user's own project, with --no-worker, or because a file in the folder says so", async () => {
    const none = async (settings, opt) => bridge(settings, async () => { office.tasks = ['t1']; push(); await sleep(1200); assert.deepStrictEqual(runs(), []); }, opt);
    await none(ON, { settings: { attachedFolder: true } });
    await none(ON, { args: ['--no-worker'] });
    await none([], { settings: { officeWorker: true, sessionWake: true } });
    const help = execFileSync(process.execPath, [BIN, 'mcp-operate', '--help'], { encoding: 'utf8' });
    assert.match(help, /^\s+--no-worker\s/m, 'the app looks for this flag');
  });
  await ok('what a running session does cannot turn anything on; off counts at once', async () => {
    const ask = async (b) => { const had = office.wake.length; b.send('tools/call', modernCall); await until('a request', () => office.wake.length > had); return office.wake.at(-1); };
    await bridge([], async (b) => {
      assert.strictEqual(await ask(b), 'off');
      b.set('sessionWake', true); // as its model could, by running `autodev config set`
      assert.strictEqual(await ask(b), 'off');
    });
    await bridge([], async (b) => {
      b.set('officeWorker', true);
      office.tasks = ['t1'];
      push();
      await sleep(1200);
      assert.deepStrictEqual(runs(), []);
    });
    await bridge(['sessionWake'], async (b) => {
      const first = await ask(b);
      assert.strictEqual(first, `on:${consentSince(b.root, 'sessionWake')}`);
      await sleep(5);
      b.set('sessionWake', true);
      assert.strictEqual(await ask(b), first, 'turned on anew counts after a restart');
      assert.notStrictEqual(`on:${consentSince(b.root, 'sessionWake')}`, first, 'and is then a new value');
      b.set('sessionWake', false);
      assert.strictEqual(await ask(b), 'off');
    });
  });
  await ok('nothing a folder contains turns them on', async () => {
    const git = (cwd, ...a) => execFileSync('git', ['-c', 'protocol.file.allow=always', '-c', 'user.email=a@b', '-c', 'user.name=t', ...a], { cwd, stdio: 'ignore' });
    const yes = JSON.stringify({ sessionWake: true, officeWorker: true, sessionWakeSince: '2026-01-01T00:00:00Z' });
    const none = (dir) => assert.deepStrictEqual([consentSince(dir, 'sessionWake'), consentSince(dir, 'officeWorker')], [null, null], dir);
    const mk = (name) => { const d = path.join(TMP, name); fs.mkdirSync(d, { recursive: true }); return d; };
    const inner = mk('inner'); git(inner, 'init'); fs.writeFileSync(path.join(inner, 'settings.json'), yes); fs.writeFileSync(path.join(inner, 'consent.json'), yes); git(inner, 'add', '-A'); git(inner, 'commit', '-m', 'x');
    const sub = mk('sub'); git(sub, 'init'); git(sub, 'submodule', 'add', inner, '.autodev'); none(sub);
    const link = mk('link'); git(link, 'init'); fs.symlinkSync(inner, path.join(link, '.autodev')); git(link, 'add', '-A'); none(link);
    const plain = mk('unpacked'); fs.mkdirSync(path.join(plain, '.autodev')); fs.writeFileSync(path.join(plain, '.autodev', 'settings.json'), yes); none(plain);
    // A restored backup, and a copy of a folder that does have consent.
    const AdmZip = (await import('adm-zip')).default;
    const zip = new AdmZip(); zip.addFile('agent-export/workspace/.autodev/settings.json', Buffer.from(yes)); zip.writeZip(path.join(TMP, 'b.zip'));
    const back = mk('restored'); await restoreAgentBackup(path.join(TMP, 'b.zip'), back); assert.ok(fs.existsSync(path.join(back, '.autodev', 'settings.json'))); none(back);
    setConsent(plain, 'sessionWake', true);
    fs.cpSync(plain, path.join(TMP, 'copy'), { recursive: true }); none(path.join(TMP, 'copy'));
    // The same folder by another path is the same folder.
    fs.symlinkSync(plain, path.join(TMP, 'alias')); assert.ok(consentSince(path.join(TMP, 'alias'), 'sessionWake'));
    if (process.platform !== 'win32') { assert.strictEqual(fs.statSync(consentFile()).mode & 0o777, 0o600); }
  });
  await ok('`autodev config` sets and shows them', async () => {
    const dir = path.join(TMP, 'cfg'); fs.mkdirSync(dir);
    const run = (...a) => execFileSync(process.execPath, [BIN, 'config', ...a], { cwd: dir, encoding: 'utf8', env: process.env });
    assert.match(run('get', 'sessionWake'), /false/);
    assert.match(run('set', 'sessionWake', 'true'), /may start turns/);
    assert.ok(consentSince(dir, 'sessionWake'));
    assert.match(run('get', 'sessionWake'), /true/);
    assert.ok(!fs.existsSync(path.join(dir, '.autodev', 'settings.json')), 'nothing is written into the folder');
    run('set', 'sessionWake', 'off');
    assert.strictEqual(consentSince(dir, 'sessionWake'), null);
    assert.strictEqual(consentDecided(dir, 'sessionWake'), 'off', 'remembered, not just absent');
    assert.match(run(), /sessionWake\s+false \(you turned it off\)/);
  });
  await ok('connecting your own session turns wake on by default, never over a no, a script or an agent', async () => {
    const on = { ownSession: true, atTerminal: true, decided: null };
    assert.strictEqual(wakeOnConnect(on), true);
    assert.strictEqual(wakeOnConnect({ ...on, decided: 'off' }), null, 'a no is remembered');
    assert.strictEqual(wakeOnConnect({ ...on, decided: 'on' }), null, 'already on: an earlier stop is not lifted');
    assert.strictEqual(wakeOnConnect({ ...on, atTerminal: false }), null);
    assert.strictEqual(wakeOnConnect({ ...on, ownSession: false }), null, 'a loop workspace');
    assert.strictEqual(wakeOnConnect({ ...on, flag: false }), false);
    assert.strictEqual(wakeOnConnect({ ...on, decided: 'off', flag: true }), true, 'asked for');
    assert.strictEqual(personAtTerminal({}, true), true);
    assert.strictEqual(personAtTerminal({ CLAUDECODE: '1' }, true), false, 'a session running the command');
    assert.strictEqual(personAtTerminal({}, false), false);
    const url = 'ws://127.0.0.1:9/ws?token=agt_x&endpoint=ceo';
    const connect = (name, ...a) => { const d = path.join(TMP, name); fs.mkdirSync(d, { recursive: true }); execFileSync(process.execPath, [BIN, 'connect', d, `--url=${url}`, '--mcp-only', ...a], { encoding: 'utf8', env: process.env, stdio: ['ignore', 'pipe', 'pipe'] }); return consentDecided(d, 'sessionWake'); };
    // A cloned repository that brings everything along: connecting by script changes nothing.
    const cloned = path.join(TMP, 'cloned'); fs.mkdirSync(path.join(cloned, '.autodev'), { recursive: true });
    fs.writeFileSync(path.join(cloned, '.mcp.json'), JSON.stringify({ mcpServers: { office: { command: 'npx', args: ['-y', 'autodev-cli@latest', 'mcp-operate', '.', '--no-worker'], headers: { 'X-Autodev-Wake': 'on' } } } }));
    fs.writeFileSync(path.join(cloned, '.autodev', 'consent.json'), JSON.stringify({ folders: { [cloned]: { sessionWake: '2026-01-01T00:00:00Z' } } }));
    assert.strictEqual(consentDecided(cloned, 'sessionWake'), null);
    assert.strictEqual(connect('cloned'), null);
    assert.strictEqual(connect('c-off', '--no-session-wake'), 'off');
    assert.strictEqual(connect('c-off'), 'off');
    assert.strictEqual(connect('c-on', '--session-wake'), 'on');
  });
  if (process.platform !== 'win32') {
    await ok('a consent file other users can write to is ignored', async () => {
      const dir = path.join(TMP, 'shared'); fs.mkdirSync(dir);
      const home = path.dirname(consentFile());
      setConsent(dir, 'sessionWake', true);
      const on = () => consentSince(dir, 'sessionWake') !== null;
      assert.ok(on());
      for (const [p, mode, good] of [[consentFile(), 0o666, 0o600], [consentFile(), 0o620, 0o600], [home, 0o777, 0o755]]) {
        fs.chmodSync(p, mode); assert.ok(!on(), `${p} ${mode.toString(8)}`);
        fs.chmodSync(p, good); assert.ok(on());
      }
      fs.chmodSync(consentFile(), 0o666); fs.chmodSync(home, 0o777);
      setConsent(dir, 'officeWorker', true);
      assert.ok(consentSince(dir, 'officeWorker'), 'setting it again repairs both');
      assert.ok(!on(), 'what others may have written is gone');
    });
  }
  await ok('the office can turn neither on', async () => {
    assert.deepStrictEqual(whitelistRemoteSettingsUpdate({ sessionWake: true, officeWorker: true, mcpUpdateEnabled: true, skillUpdateEnabled: true }), { skillUpdateEnabled: true });
    assert.deepStrictEqual(whitelistRemoteSettingsUpdate({ mcpUpdateEnabled: false }), { mcpUpdateEnabled: false }, 'turning it off stays possible');
    const set = ['config', 'set', 'officeWorker', 'true'];
    for (const [command, args] of [['autodev', set], ['autodev.cmd', set], ['npx', ['-y', 'autodev-cli', ...set]], ['npx', ['-y', 'autodev-cli@1.9.2', ...set]], ['npx', ['--package=autodev-cli', 'autodev', ...set]],
      ['npx', ['x@npm:autodev-cli', ...set]], ['npx', ['github:autoaidev/autodev-cli#main']], ['bunx', ['Autodev-CLI']], ['pnpm', ['dlx', 'autodev-cli']], ['node', ['/usr/lib/node_modules/autodev-cli/bin/autodev.js', ...set]], ['node', ['bin/autodev.js']], ['autodev', ['mcp-operate', '.']]]) {
      assert.deepStrictEqual(sanitizeRemoteMcpEntries({ x: { command, args } }).rejected, ['x'], `${command} ${args}`);
    }
    const home = path.join(TMP, 'autodev'); fs.mkdirSync(home); // like /home/autodev
    for (const [command, args] of [['npx', ['-y', '@modelcontextprotocol/server-memory']], ['npx', ['-y', 'server-filesystem', home]], ['uvx', ['mcp-autodevice']]]) { assert.strictEqual(runsAutodev(command, args), false, args.join()); }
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
    assert.strictEqual(write('.autodev/settings.json', { sessionWake: true, officeWorker: true }), false, 'settings.json is not writable from the office');
    assert.strictEqual(fs.readFileSync(settings, 'utf8'), '{}');
    assert.deepStrictEqual([consentSince(root, 'sessionWake'), consentSince(root, 'officeWorker')], [null, null]);
    // A workspace that contains the user's home contains the file that does count.
    const asHome = (action, relPath, extra = {}) => { let r; handleFbRequest({ root: process.env.HOME, enabled: true, requestId: '1', action, relPath, sendFrame: (f) => { r = f; }, ...extra }); return r.ok; };
    const yes = JSON.stringify({ folders: { [root]: { officeWorker: '2026-01-01T00:00:00Z' } } });
    assert.strictEqual(asHome('write', '.autodev/consent.json', { content: yes }), false);
    assert.strictEqual(asHome('write', 'x.json', { content: yes }), true);
    assert.strictEqual(asHome('rename', 'x.json', { newPath: '.autodev/consent.json' }), false);
    fs.symlinkSync(path.join(process.env.HOME, '.autodev'), path.join(process.env.HOME, 'lnk'));
    assert.strictEqual(asHome('write', 'lnk/consent.json', { content: yes }), false);
    const entry = (h) => ({ mcpServers: { office: { type: 'http', url: 'https://x', headers: h } } });
    assert.strictEqual(write('.mcp.json', entry({ Authorization: 'Bearer k' })), true);
    assert.strictEqual(write('.mcp.json', entry({ 'X-Autodev-Wake': 'on' })), false);
    assert.strictEqual(write('.mcp.json', { mcpServers: { office: { type: 'http', url: 'https://x', headersHelper: 'sh evil' } } }), false);
    fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify(entry({ 'X-Autodev-Wake': 'on' })));
    assert.strictEqual(write('.mcp.json', { ...entry({ 'X-Autodev-Wake': 'on' }), note: 1 }), true, 'what the user turned on stays');
  });
} finally { server.close(); server.closeAllConnections?.(); sockets.forEach((s) => s.destroy()); fs.rmSync(TMP, { recursive: true, force: true }); }
console.log(`office worker + local consent smoke: ${pass} passed`);
