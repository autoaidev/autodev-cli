// A signed setup payload may name one credential-resolve origin. `connect`
// appends it to the user-level allowlist. Office pushes cannot. Invalid
// origins are not stored, and the bind still succeeds.
//
// Run after `npm run build`: node test/connectResolveHost.smoke.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-resolve-home-'));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-resolve-tmp-'));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
delete process.env.ELECTRON_RUN_AS_NODE;

const { addUserMcpCredResolveOrigin, MCP_CRED_RESOLVE_HOSTS_CAP, payloadResolveOrigin } = await import('../out/core/mcpCredResolveHosts.js');
const { acceptedResolveUrl, canonicalCredResolveOrigin } = await import('../out/core/mcpCredRefs.js');
const { applyPushedMcp, readMcpUpdateFrame } = await import('../out/core/pushedMcp.js');
const { mergeSettingsForRoot, whitelistRemoteSettingsUpdate } = await import('../out/core/settingsLoader.js');

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'autodev.js');
const USER_FILE = path.join(HOME, '.autodev', 'config.json');
const RESOLVED = 'resolved-sample-value';
const env = { ...process.env, HOME, USERPROFILE: HOME };
delete env.ELECTRON_RUN_AS_NODE;

let pass = 0;
let fail = 0;
const ok = async (name, fn) => {
  try {
    await fn();
    console.log('  ✓', name);
    pass++;
  } catch (err) {
    fail++;
    console.error('  ✗', name);
    console.error(err instanceof Error ? err.stack : err);
  }
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function startServer() {
  const state = {
    status: 200,
    body: { success: true, data: { wsUrl: 'wss://office.example/ws?token=agt_testtokenvalue&endpoint=demo' } },
  };
  const hits = [];
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const url = req.url || '';
    hits.push(url);
    if (url.startsWith('/setup')) {
      res.writeHead(state.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(state.body));
      return;
    }
    if (url.startsWith('/resolve')) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ credentials: [{ id: '42', secret: RESOLVED }] }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
    void body;
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, state, hits });
    });
  });
}

function userList() {
  if (!fs.existsSync(USER_FILE)) { return []; }
  const parsed = JSON.parse(fs.readFileSync(USER_FILE, 'utf8'));
  return Array.isArray(parsed.mcpCredResolveHosts) ? parsed.mcpCredResolveHosts : [];
}

function resetUser() {
  fs.rmSync(path.join(HOME, '.autodev'), { recursive: true, force: true });
}

function codeLine(text, code) {
  return text.split('\n').find((line) => line.includes(code));
}

function run(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: cwd || TMP, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => { child.kill('SIGTERM'); }, 60_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, out: stdout + stderr });
    });
  });
}

function setupData(resolveOrigin, extra) {
  const data = {
    wsUrl: 'wss://office.example/ws?token=agt_testtokenvalue&endpoint=demo',
    serverBaseUrl: 'https://office.example',
    slug: 'demo',
    apiKey: 'agt_testtokenvalue',
    ...extra,
  };
  if (resolveOrigin !== undefined) { data.credentials = { resolve_origin: resolveOrigin }; }
  return { success: true, data };
}

const office = await startServer();

async function connect(extraArgs = []) {
  const ws = fs.mkdtempSync(path.join(TMP, 'ws-'));
  const result = await run(['connect', '--setup-url', `http://127.0.0.1:${office.port}/setup`, ws, ...extraArgs], ws);
  return { ...result, ws };
}

await ok('a valid setup origin is stored, shown by config get, and logged as a code', async () => {
  resetUser();
  fs.mkdirSync(path.join(HOME, '.autodev'), { recursive: true });
  fs.writeFileSync(USER_FILE, JSON.stringify({ token: 'pat_keepme', baseUrl: 'https://office.example' }));
  office.state.status = 200;
  office.state.body = setupData('https://deploy.example');
  const bound = await connect();
  assert.equal(bound.code, 0, bound.out);
  assert.deepEqual(userList(), ['https://deploy.example:443']);
  const saved = JSON.parse(fs.readFileSync(USER_FILE, 'utf8'));
  assert.equal(saved.token, 'pat_keepme');
  assert.equal(saved.baseUrl, 'https://office.example');
  const line = codeLine(bound.out, 'mcp_cred_resolve_host_added');
  assert.ok(line, bound.out);
  assert.equal(line.includes('deploy.example'), false);
  assert.equal(line.includes('agt_'), false);
  assert.equal(line.includes('pat_'), false);
  const settings = JSON.parse(fs.readFileSync(path.join(bound.ws, '.autodev', 'settings.json'), 'utf8'));
  assert.equal(JSON.stringify(settings).includes('deploy.example'), false);
  const got = await run(['config', 'get', '--user', 'mcpCredResolveHosts']);
  assert.equal(got.code, 0, got.out);
  assert.equal(got.stdout.trim(), '["https://deploy.example:443"]');
  const listed = await run(['config', '--user']);
  assert.equal(listed.code, 0, listed.out);
  assert.equal(listed.out.includes('https://deploy.example:443'), true);
  assert.equal(listed.out.includes('pat_keepme'), false);
  if (process.platform !== 'win32') { assert.equal(fs.statSync(USER_FILE).mode & 0o777, 0o600); }
});

await ok('the same origin is stored once, including a different spelling of the default port', async () => {
  office.state.body = setupData('https://deploy.example');
  const again = await connect();
  assert.equal(again.code, 0, again.out);
  assert.deepEqual(userList(), ['https://deploy.example:443']);
  assert.equal(again.out.includes('mcp_cred_resolve_host_added'), false);
  office.state.body = setupData('HTTPS://Deploy.Example:443/');
  const spelled = await connect();
  assert.equal(spelled.code, 0, spelled.out);
  assert.deepEqual(userList(), ['https://deploy.example:443']);
  assert.equal(spelled.out.includes('mcp_cred_resolve_host_added'), false);
  office.state.body = setupData('https://deploy.example:8443');
  const ported = await connect();
  assert.equal(ported.code, 0, ported.out);
  assert.deepEqual(userList(), ['https://deploy.example:443', 'https://deploy.example:8443']);
  assert.equal(canonicalCredResolveOrigin('https://deploy.example'), 'https://deploy.example:443');
  assert.equal(acceptedResolveUrl('https://deploy.example:8443/r', {
    officeOrigin: 'https://office.example',
    allowHosts: ['https://deploy.example:443'],
  }), null);
  assert.equal(typeof acceptedResolveUrl('https://deploy.example/r', {
    officeOrigin: 'https://office.example',
    allowHosts: ['https://deploy.example:443'],
  }), 'string');
});

await ok('loopback http origins are stored and other http or path-bearing origins are not', async () => {
  resetUser();
  const good = [
    ['http://127.0.0.1:9', 'http://127.0.0.1:9'],
    ['http://localhost', 'http://localhost:80'],
    ['http://[::1]:9090', 'http://[::1]:9090'],
  ];
  for (const [raw, stored] of good) {
    office.state.body = setupData(raw);
    const bound = await connect();
    assert.equal(bound.code, 0, bound.out);
    assert.equal(userList().includes(stored), true, raw);
    const line = codeLine(bound.out, 'mcp_cred_resolve_host_added');
    assert.ok(line, raw);
    assert.equal(line.includes(raw.replace('http://', '')), false);
  }
  const bad = [
    'http://deploy.example',
    'http://10.0.0.1',
    'https://deploy.example/mcp',
    'https://deploy.example/mcp/resolve',
    'https://deploy.example/foo/..',
    'https://deploy.example/./',
    'https://user:s3cret@deploy.example',
    'https://@deploy.example',
    'https://deploy.example?x=1',
    'https://deploy.example?',
    'https://deploy.example#frag',
    'https://deploy.example#',
    'https://deploy.example\\',
    'ftp://deploy.example',
    'deploy.example',
    '',
    42,
  ];
  for (const raw of bad) {
    const before = userList().slice();
    office.state.body = setupData(raw);
    const bound = await connect();
    assert.equal(bound.code, 0, `${JSON.stringify(raw)} ${bound.out}`);
    assert.deepEqual(userList(), before, JSON.stringify(raw));
    const line = codeLine(bound.out, 'mcp_cred_resolve_host_refused');
    assert.ok(line, JSON.stringify(raw));
    assert.equal(line.includes('s3cret'), false);
    assert.equal(line.includes('deploy.example'), false);
  }
  office.state.body = setupData(undefined);
  const absent = await connect();
  assert.equal(absent.code, 0, absent.out);
  assert.equal(absent.out.includes('mcp_cred_resolve_host_'), false);
});

await ok('a top-level credentials object is read, and data.credentials wins when both are set', async () => {
  resetUser();
  office.state.body = {
    success: true,
    credentials: { resolve_origin: 'https://top.example' },
    data: {
      wsUrl: 'wss://office.example/ws?token=agt_testtokenvalue&endpoint=demo',
      serverBaseUrl: 'https://office.example',
    },
  };
  const top = await connect();
  assert.equal(top.code, 0, top.out);
  assert.deepEqual(userList(), ['https://top.example:443']);
  resetUser();
  office.state.body = {
    success: true,
    credentials: { resolve_origin: 'https://good.example' },
    data: {
      wsUrl: 'wss://office.example/ws?token=agt_testtokenvalue&endpoint=demo',
      serverBaseUrl: 'https://office.example',
      credentials: { resolve_origin: 'http://evil.example/secret' },
    },
  };
  const nested = await connect();
  assert.equal(nested.code, 0, nested.out);
  assert.deepEqual(userList(), []);
  assert.ok(codeLine(nested.out, 'mcp_cred_resolve_host_refused'));
  assert.equal(payloadResolveOrigin(office.state.body), 'http://evil.example/secret');
});

await ok('--no-resolve-host skips the origin on connect and on the top-level setup URL', async () => {
  resetUser();
  office.state.body = setupData('https://skip.example');
  const aheadWs = fs.mkdtempSync(path.join(TMP, 'ahead-'));
  const ahead = await run(['--no-resolve-host', 'connect', '--setup-url', `http://127.0.0.1:${office.port}/setup`, aheadWs], aheadWs);
  assert.equal(ahead.code, 0, ahead.out);
  assert.deepEqual(userList(), []);
  assert.equal(ahead.out.includes('mcp_cred_resolve_host_added'), false);
  const skipped = await connect(['--no-resolve-host']);
  assert.equal(skipped.code, 0, skipped.out);
  assert.deepEqual(userList(), []);
  assert.equal(skipped.out.includes('mcp_cred_resolve_host_added'), false);
  const ws = fs.mkdtempSync(path.join(TMP, 'root-'));
  const rooted = await run(['--setup-url', `http://127.0.0.1:${office.port}/setup`, '--no-resolve-host', ws], ws);
  assert.equal(rooted.code, 0, rooted.out);
  assert.deepEqual(userList(), []);
  const added = await run(['--setup-url', `http://127.0.0.1:${office.port}/setup`, ws], ws);
  assert.equal(added.code, 0, added.out);
  assert.deepEqual(userList(), ['https://skip.example:443']);
  const direct = await connect([]);
  assert.deepEqual(userList(), ['https://skip.example:443']);
  assert.equal(direct.out.includes('mcp_cred_resolve_host_added'), false);
});

await ok('a WebSocket URL bind and a failed fetch do not add an origin', async () => {
  resetUser();
  const ws = fs.mkdtempSync(path.join(TMP, 'url-'));
  const direct = await run(['connect', '--url', 'wss://office.example/ws?token=agt_testtokenvalue&endpoint=demo', ws], ws);
  assert.equal(direct.code, 0, direct.out);
  assert.deepEqual(userList(), []);
  assert.equal(direct.out.includes('mcp_cred_resolve_host_'), false);
  office.state.status = 500;
  office.state.body = setupData('https://nope.example');
  const failed = await connect();
  assert.notEqual(failed.code, 0);
  assert.deepEqual(userList(), []);
  office.state.status = 200;
});

await ok('the list stops at the cap and a duplicate at the cap is left alone', async () => {
  resetUser();
  for (let i = 0; i < MCP_CRED_RESOLVE_HOSTS_CAP; i++) {
    assert.equal(addUserMcpCredResolveOrigin(`https://h${i}.example`), 'added');
  }
  assert.equal(userList().length, MCP_CRED_RESOLVE_HOSTS_CAP);
  assert.equal(addUserMcpCredResolveOrigin('https://overflow.example'), 'capped');
  office.state.body = setupData('https://overflow.example');
  const capped = await connect();
  assert.equal(capped.code, 0, capped.out);
  assert.equal(userList().length, MCP_CRED_RESOLVE_HOSTS_CAP);
  assert.equal(userList().includes('https://overflow.example:443'), false);
  const line = codeLine(capped.out, 'mcp_cred_resolve_host_capped');
  assert.ok(line, capped.out);
  assert.equal(line.includes('overflow'), false);
  office.state.body = setupData('https://h0.example');
  const dup = await connect();
  assert.equal(dup.code, 0, dup.out);
  assert.equal(userList().length, MCP_CRED_RESOLVE_HOSTS_CAP);
  assert.equal(dup.out.includes('mcp_cred_resolve_host_added'), false);
  assert.equal(dup.out.includes('mcp_cred_resolve_host_capped'), false);
});

await ok('an office push cannot add a resolve host, and the user list is what allows one', async () => {
  resetUser();
  const frame = {
    mcpCredResolveHosts: ['https://evil.example'],
    skillUpdateEnabled: true,
    credentials: { resolve_origin: 'https://evil.example' },
  };
  assert.deepEqual(whitelistRemoteSettingsUpdate(frame), { skillUpdateEnabled: true });
  const root = fs.mkdtempSync(path.join(TMP, 'push-'));
  fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
  fs.writeFileSync(path.join(root, '.autodev', 'settings.json'), JSON.stringify({
    wsUrl: 'wss://office.example/ws?token=agt_testtokenvalue&endpoint=demo',
    serverBaseUrl: 'https://office.example',
  }));
  mergeSettingsForRoot(root, whitelistRemoteSettingsUpdate(frame));
  const raw = JSON.parse(fs.readFileSync(path.join(root, '.autodev', 'settings.json'), 'utf8'));
  assert.equal(raw.mcpCredResolveHosts, undefined);
  assert.equal(raw.skillUpdateEnabled, true);
  assert.deepEqual(userList(), []);

  const resolveUrl = `http://127.0.0.1:${office.port}/resolve`;
  const msg = {
    type: 'mcp_update',
    mcpServers: {
      gh: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '42' } } },
    },
    grant: 'opaque-grant-token-1',
    resolve_url: resolveUrl,
    expires_in: 60,
    purpose: 'mcp_resolve',
    credential_ids: ['42'],
    credentials: { resolve_origin: 'https://evil.example' },
    mcpCredResolveHosts: ['https://evil.example'],
  };
  const parsed = readMcpUpdateFrame(msg);
  assert.ok(parsed);
  const logs = [];
  const blocked = await applyPushedMcp(root, parsed.entries, false, (m) => logs.push(m), false, parsed.removed, parsed.cred);
  assert.equal(blocked, false);
  assert.equal(logs.some((line) => line.includes('resolve_url_refused')), true);
  assert.equal(fs.existsSync(path.join(root, '.mcp.json')), false);
  assert.deepEqual(userList(), []);

  office.state.body = setupData(`http://127.0.0.1:${office.port}`);
  const bound = await connect();
  assert.equal(bound.code, 0, bound.out);
  assert.deepEqual(userList(), [`http://127.0.0.1:${office.port}`]);
  const allowed = await applyPushedMcp(root, parsed.entries, false, (m) => logs.push(m), false, parsed.removed, parsed.cred);
  assert.equal(allowed, true);
  const mcp = JSON.parse(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8'));
  assert.equal(mcp.mcpServers.gh.headers.Authorization, RESOLVED);
  assert.deepEqual(userList(), [`http://127.0.0.1:${office.port}`]);
  assert.equal(JSON.stringify(userList()).includes('evil.example'), false);
});

await ok('config get --user rejects an unknown key and prints an empty allowlist', async () => {
  resetUser();
  const empty = await run(['config', 'get', '--user', 'mcpCredResolveHosts']);
  assert.equal(empty.code, 0, empty.out);
  assert.equal(empty.stdout.trim(), '[]');
  const unknown = await run(['config', 'get', '--user', 'notAKey']);
  assert.notEqual(unknown.code, 0);
});

office.server.close();
fs.rmSync(HOME, { recursive: true, force: true });
fs.rmSync(TMP, { recursive: true, force: true });

if (fail) {
  console.error(`\n${pass} passed, ${fail} failed`);
  process.exit(1);
}
console.log(`\n${pass} checks passed`);
