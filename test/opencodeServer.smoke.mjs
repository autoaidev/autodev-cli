// Our own `opencode serve` launcher + client (CLI 1.10.14, replaced @opencode-ai/sdk
// whose pinned cross-spawn 7.0.6 is vulnerable). Uses a fake `opencode` on PATH.
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOpencode, opencodeServeCommand } from '../out/providers/opencode/server.js';

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

await ok('no vulnerable launcher in the runtime dependencies', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
  for (const d of ['@opencode-ai/sdk', 'cross-spawn']) { assert.ok(!(d in { ...pkg.dependencies, ...pkg.optionalDependencies }), d); }
});

await ok('win32 runs a constant command line through cmd.exe, others no shell', () => {
  assert.deepEqual(opencodeServeCommand(4096, 'win32'), { command: 'opencode serve --hostname=127.0.0.1 --port=4096', args: [], shell: true });
  assert.deepEqual(opencodeServeCommand(4096, 'linux'), { command: 'opencode', args: ['serve', '--hostname=127.0.0.1', '--port=4096'], shell: false });
  for (const bad of ['4096 & calc', NaN, -1, 70000, 1.5]) { assert.throws(() => opencodeServeCommand(bad, 'win32'), /invalid opencode port/); }
});

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-server-'));
const fake = path.join(dir, 'fake.js');
fs.writeFileSync(fake, `
const http = require('http');
if (process.env.FAKE_FAIL) { console.error('boom: bad config'); process.exit(3); }
if (process.env.FAKE_HANG) { setInterval(() => {}, 1000); return; }
const seen = []; let streams = 0;
const srv = http.createServer((req, res) => {
  let b = ''; req.on('data', c => b += c); req.on('end', () => {
    if (req.url === '/global/event') {
      streams++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const first = JSON.stringify({ payload: { type: 'hello', text: 'h\\u00e9llo', streams } });
      const buf = Buffer.from('data: ' + first.replace('\\\\u00e9', '\\u00e9') + '\\n\\n');
      res.write(buf.subarray(0, 20)); setTimeout(() => { res.write(buf.subarray(20)); if (streams === 1) setTimeout(() => res.destroy(), 30); }, 20);
      return;
    }
    if (req.url === '/session/die/abort') { process.exit(9); }
    seen.push([req.method, req.url, req.headers['content-type'] || null, b]);
    if (req.url.startsWith('/session/missing/')) { res.writeHead(404); return res.end('{"name":"NotFoundError"}'); }
    if (req.url.endsWith('/prompt_async')) { res.writeHead(204); return res.end(); }
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ id: 'ses_1', seen }));
  });
});
srv.listen(0, '127.0.0.1', () => console.log('noise\\nopencode server listening on http://127.0.0.1:' + srv.address().port));
`);
if (process.platform === 'win32') { fs.writeFileSync(path.join(dir, 'opencode.cmd'), `@"${process.execPath}" "${fake}" %*\r\n`); }
else { fs.writeFileSync(path.join(dir, 'opencode'), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 }); }
process.env.PATH = dir + path.delimiter + process.env.PATH;

try {
  await ok('start, requests, reconnecting event stream, quiet close', async () => {
    const { client, server } = await createOpencode({ port: 4096 });
    const created = await client.session.create({ query: { directory: '/a b/é&x' } });
    assert.equal(created.data.id, 'ses_1');
    await client.session.promptAsync({ path: { id: 'ses_1' }, body: { parts: [{ type: 'text', text: 'hi' }] } });
    await client.session.postSessionIdPermissionsPermissionId({ path: { id: 'ses_1', permissionID: 'p/1' }, body: { response: 'always' } });
    const { data } = await client.session.abort({ path: { id: 'ses_1' } });
    assert.deepEqual(data.seen, [
      ['POST', '/session?directory=' + encodeURIComponent('/a b/é&x'), null, ''],
      ['POST', '/session/ses_1/prompt_async', 'application/json', '{"parts":[{"type":"text","text":"hi"}]}'],
      ['POST', '/session/ses_1/permissions/p%2F1', 'application/json', '{"response":"always"}'],
      ['POST', '/session/ses_1/abort', null, ''],
    ]);
    await assert.rejects(client.session.promptAsync({ path: { id: 'missing' }, body: { parts: [] } }), /HTTP 404 .*NotFoundError/);
    const { stream } = await client.global.event();
    const first = await stream.next();
    assert.equal(first.value.payload.text, 'héllo', 'UTF-8 split across chunks');
    const second = await stream.next(); // the first connection was dropped by the server
    assert.equal(second.value.payload.streams, 2);
    const end = stream.next();
    server.close();
    assert.equal((await end).done, true, 'close() ends the stream without an error');
  });
  await ok('a crashed server makes the event stream throw', async () => {
    const { client } = await createOpencode({ port: 4096 });
    const { stream } = await client.global.event();
    await stream.next();
    const next = assert.rejects(stream.next(), /opencode server exited \(code=9/);
    await client.session.abort({ path: { id: 'die' } }).catch(() => {});
    await next;
  });
  await ok('startup failure and timeout are reported', async () => {
    process.env.FAKE_FAIL = '1';
    await assert.rejects(createOpencode({ port: 4096 }), /exited \(code=3[\s\S]*boom: bad config/);
    delete process.env.FAKE_FAIL; process.env.FAKE_HANG = '1';
    await assert.rejects(createOpencode({ port: 4096, timeoutMs: 400 }), /Timeout waiting for opencode server/);
    delete process.env.FAKE_HANG;
  });
  if (process.platform !== 'win32') {
    await ok('a missing opencode rejects instead of crashing', () => {
      const r = spawnSync(process.execPath, ['--input-type=module', '-e',
        `import { createOpencode } from ${JSON.stringify(path.join(repo, 'out/providers/opencode/server.js'))}; await createOpencode({ port: 4096 }).catch(e => console.log(e.code));`],
      { env: { PATH: '/nonexistent' }, encoding: 'utf8' });
      assert.equal(r.stdout.trim(), 'ENOENT');
    });
  }
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
console.log(`\nopencodeServer.smoke: ${pass} passed`);
process.exit(0);
