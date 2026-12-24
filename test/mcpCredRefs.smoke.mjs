// Credential placeholders on an office-pushed MCP config.
// A {"$cred":"<id>"} object in env, headers or args is resolved with the grant
// the office sent, then written only through the existing MCP config files.
// Failure leaves those files byte-identical and reports a status code.
//
// Run after `npm run build`: node test/mcpCredRefs.smoke.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { isolateHome } from './fixtures/fakeLoop.mjs';

const HOME = isolateHome();
const { applyPushedMcp, readMcpUpdateFrame } = await import('../out/core/pushedMcp.js');
const { MCP_CRED_REFS, mcpCredRefsMeta, MCP_CRED_GRANT_PATH, acceptedResolveUrl } = await import('../out/core/mcpCredRefs.js');
const { rememberSecret, redactSecrets, redactDeep } = await import('../out/core/redactSecrets.js');

const S42 = 'sek-' + 'env-' + 'value-42-aaaa';
const S43 = 'sek-' + 'hdr-' + 'value-43-bbbb';
const S44 = 'sek-' + 'arg-' + 'value-44-cccc';
const TRICKY = 'pre-$&-post-value';
const GRANT = 'opaque-' + 'grant-' + 'token-1';
const KEY = 'agt_' + 'testkey1234567890';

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
  const hits = [];
  const state = {
    resolve(req, res) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end('{}');
    },
    grant(req, res) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ reason: 'not_found' }));
    },
  };
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const url = req.url || '';
    hits.push({ url, body, auth: String(req.headers.authorization || ''), req });
    try {
      if (url.startsWith('/api/agent-mcp-report')) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end('{}');
        return;
      }
      if (url.startsWith(MCP_CRED_GRANT_PATH)) { state.grant(req, res, body); return; }
      if (url.startsWith('/resolve')) { state.resolve(req, res, body); return; }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{}');
    } catch {
      try { res.writeHead(500); res.end('{}'); } catch { /* socket already gone */ }
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        hits,
        state,
        resolveHits() { return hits.filter((h) => h.url.startsWith('/resolve')); },
        reports() {
          return hits.filter((h) => h.url.startsWith('/api/agent-mcp-report')).map((h) => JSON.parse(h.body));
        },
      });
    });
  });
}

function workspace(port, extra = {}) {
  const d = fs.mkdtempSync(path.join(HOME, 'mcpcred-'));
  fs.mkdirSync(path.join(d, '.autodev'), { recursive: true });
  fs.writeFileSync(path.join(d, '.autodev', 'settings.json'), JSON.stringify({
    serverBaseUrl: `http://127.0.0.1:${port}`,
    serverApiKey: KEY,
    ...extra,
  }));
  return d;
}

function treeBytes(root) {
  const out = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) { walk(p); }
      else { out.push(path.relative(root, p) + '\0' + fs.readFileSync(p).toString('base64')); }
    }
  };
  walk(root);
  return out.sort().join('\n');
}

function filesText(root) {
  const out = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) { walk(p); }
      else { out.push(fs.readFileSync(p, 'utf8')); }
    }
  };
  walk(root);
  return out.join('\n');
}

function leaked(text, secrets) {
  return secrets.filter((s) => s && text.includes(s));
}

async function push(root, msg, programs, log) {
  const frame = readMcpUpdateFrame({ type: 'mcp_update', ...msg });
  assert.ok(frame, 'frame parsed');
  return applyPushedMcp(root, frame.entries, programs, log, false, frame.removed, frame.cred);
}

function json(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

const MEM = { type: 'http', url: 'https://mem.example.test/mcp', headers: { Authorization: 'Bearer mem-secret-aaa' } };

const office = await startServer();
const resolveUrl = `http://127.0.0.1:${office.port}/resolve`;

function offer(extra = {}) {
  return { grant: GRANT, resolve_url: resolveUrl, expires_in: 60, purpose: 'mcp_resolve', ...extra };
}

function credServers() {
  return {
    tool: {
      command: 'npx',
      args: ['--key', { $cred: '44' }],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: { $cred: '42' } },
    },
    remote: {
      type: 'http',
      url: 'https://example.test/mcp',
      headers: { Authorization: { $cred: '43', $template: 'Bearer {value}' } },
    },
  };
}

function resWrite(body, status = 200) {
  office.state.resolve = (_req, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
}

await ok('build advertises mcpCredRefs on hello payloads only', async () => {
  assert.equal(MCP_CRED_REFS, true);
  assert.deepEqual(mcpCredRefsMeta(), { mcpCredRefs: true });
  const loop = fs.readFileSync(new URL('../src/taskLoop.ts', import.meta.url), 'utf8');
  const bridge = fs.readFileSync(new URL('../src/commands/mcpOperate.ts', import.meta.url), 'utf8');
  assert.equal((loop.match(/mcpCredRefsMeta\(\)/g) || []).length, 2);
  assert.equal((bridge.match(/mcpCredRefsMeta\(\)/g) || []).length, 1);
  const setMeta = loop.slice(loop.indexOf('.setMeta('), loop.indexOf('.setMeta(') + 500);
  assert.equal(setMeta.includes('mcpCredRefs'), false);
});

await ok('runtime redaction hides a remembered value in strings and objects', async () => {
  const hidden = 'sek-' + 'redact-' + 'runtime-zzzz';
  assert.equal(redactSecrets('leak ' + hidden).includes(hidden), true);
  rememberSecret(hidden);
  assert.equal(redactSecrets('leak ' + hidden).includes(hidden), false);
  assert.equal(JSON.stringify(redactDeep({ note: hidden, ok: true })).includes(hidden), false);
  rememberSecret('ab');
  assert.equal(redactSecrets('ab'), 'ab');
});

await ok('env, header template and arg resolve into the existing config files', async () => {
  office.hits.length = 0;
  resWrite({
    credentials: [
      { id: '42', secret: S42 },
      { id: '43', secret: S43 },
      { id: '44', secret: S44 },
    ],
  });
  const root = workspace(office.port);
  const logs = [];
  const changed = await push(root, {
    mcpServers: credServers(),
    credential_ids: ['42', '43', '44'],
    ...offer(),
  }, true, (m) => logs.push(m));
  assert.equal(changed, true);
  const mcp = json(path.join(root, '.mcp.json')).mcpServers;
  assert.equal(mcp.tool.env.GITHUB_PERSONAL_ACCESS_TOKEN, S42);
  assert.deepEqual(mcp.tool.args, ['--key', S44]);
  assert.equal(mcp.remote.headers.Authorization, 'Bearer ' + S43);
  assert.equal(JSON.stringify(mcp).includes('"$cred"'), false);
  const mode = fs.statSync(path.join(root, '.mcp.json')).mode & 0o777;
  assert.equal(mode, 0o600);
  const posted = office.resolveHits();
  assert.equal(posted.length, 1);
  assert.deepEqual(JSON.parse(posted[0].body), { credential_ids: ['42', '43', '44'] });
  assert.equal(posted[0].auth, 'Bearer ' + GRANT);
  const joined = logs.join('\n');
  assert.deepEqual(leaked(joined, [S42, S43, S44, GRANT, resolveUrl]), []);
  await waitReport(office);
  const reportText = JSON.stringify(office.reports());
  assert.deepEqual(leaked(reportText, [S42, S43, S44, GRANT]), []);
  assert.equal(redactSecrets('trace ' + S42 + ' ' + S43 + ' ' + S44).includes(S42), false);
});

await ok('$template does not expand replacement patterns', async () => {
  office.hits.length = 0;
  resWrite({ credentials: [{ id: '43', secret: TRICKY }] });
  const root = workspace(office.port);
  const changed = await push(root, {
    mcpServers: {
      remote: {
        type: 'http',
        url: 'https://example.test/mcp',
        headers: { Authorization: { $cred: '43', $template: 'X{value}Y' } },
      },
    },
    credential_ids: ['43'],
    ...offer(),
  }, false, () => {});
  assert.equal(changed, true);
  const mcp = json(path.join(root, '.mcp.json')).mcpServers;
  assert.equal(mcp.remote.headers.Authorization, 'X' + TRICKY + 'Y');
});

await ok('only the contract response shape is accepted', async () => {
  for (const body of [{ values: { '42': S42 } }, { credentials: [{ id: '42', value: S42 }] }]) {
    office.hits.length = 0;
    resWrite(body);
    const root = workspace(office.port);
    const before = treeBytes(root);
    const changed = await push(root, {
      mcpServers: { tool: { command: 'npx', args: ['--key'], env: { TOKEN: { $cred: '42' } } } },
      credential_ids: ['42'],
      ...offer(),
    }, true, () => {});
    assert.equal(changed, false);
    assert.equal(treeBytes(root), before);
    assert.equal(office.resolveHits().length, 1);
  }
});

await ok('a 404 without a reason reports resolve_unavailable', async () => {
  office.hits.length = 0;
  office.state.resolve = (_req, res) => { res.writeHead(404, { 'Content-Type': 'text/html' }); res.end('<html>Not Found</html>'); };
  const root = workspace(office.port);
  const logs = [];
  const changed = await push(root, {
    mcpServers: { gh: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '42' } } } },
    credential_ids: ['42'],
    ...offer(),
  }, false, (m) => logs.push(m));
  assert.equal(changed, false);
  assert.equal(logs.some((l) => l.includes('(resolve_unavailable)')), true);
});

await ok('ids past 19 digits or PHP_INT_MAX are refused before any request', async () => {
  for (const id of ['12345678901234567890', '9223372036854775808']) {
    office.hits.length = 0;
    const root = workspace(office.port);
    const changed = await push(root, {
      mcpServers: { tool: { command: 'npx', env: { T: { $cred: id } } } },
      credential_ids: [id],
      ...offer(),
    }, true, () => {});
    assert.equal(changed, false);
    assert.equal(office.resolveHits().length, 0);
  }
});

await ok('a value too short to redact logs a code-only line', async () => {
  office.hits.length = 0;
  resWrite({ credentials: [{ id: '42', secret: 'ab1' }] });
  const root = workspace(office.port);
  const logs = [];
  const changed = await push(root, {
    mcpServers: { tool: { command: 'npx', env: { T: { $cred: '42' } } } },
    credential_ids: ['42'],
    ...offer(),
  }, true, (m) => logs.push(m));
  assert.equal(changed, true);
  const line = logs.find((l) => l.includes('short_secret'));
  assert.ok(line);
  assert.equal(line.includes('ab1'), false);
});

await ok('failure codes do not start the server and report only the code', async () => {
  const cases = [
    [404, { reason: 'not_found' }, 'not_found'],
    [403, { reason: 'purpose_forbidden' }, 'purpose_forbidden'],
    [403, { message: 'nope', reason: 'scope_mismatch' }, 'scope_mismatch'],
    [401, { reason: 'assertion_invalid' }, 'assertion_invalid'],
    [401, { reason: 'replay' }, 'replay'],
    [401, { error: 'assertion_replayed' }, 'assertion_replayed'],
  ];
  for (const [status, body, code] of cases) {
    office.hits.length = 0;
    resWrite(body, status);
    const root = workspace(office.port);
    assert.equal(applyPushedMcp(root, { mem: MEM }, false, () => {}), true);
    const before = treeBytes(root);
    const logs = [];
    const changed = await push(root, {
      mcpServers: {
        gh: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '42' } } },
        plain: { type: 'http', url: 'https://plain.example.test/mcp' },
      },
      removed: ['mem'],
      credential_ids: ['42'],
      ...offer(),
    }, false, (m) => logs.push(m));
    assert.equal(changed, false, code);
    assert.equal(treeBytes(root), before, code + ' files changed');
    assert.equal(office.resolveHits().length, 1, code + ' retried a consumed grant');
    assert.equal(logs.some((l) => l.includes(code)), true, logs.join(' | '));
    assert.deepEqual(leaked(logs.join('\n'), [S42, GRANT, resolveUrl]), []);
    const reportText = JSON.stringify(office.reports());
    const note = office.reports().flatMap((r) => r.servers).find((s) => s.name === 'gh' && s.detail === code);
    assert.ok(note, code + ' ' + reportText);
    assert.equal(note.enabled, false, code);
    assert.equal(note.detail, code, code);
    assert.equal(reportText.includes(S42), false);
    assert.equal(reportText.includes('"$cred"'), false);
  }
});

await ok('rate_limited is retried and then applied', async () => {
  office.hits.length = 0;
  let n = 0;
  office.state.resolve = (_req, res) => {
    n += 1;
    if (n < 3) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' });
      res.end(JSON.stringify({ reason: 'rate_limited' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ credentials: [{ id: '42', secret: S42 }] }));
  };
  const root = workspace(office.port);
  const logs = [];
  const changed = await push(root, {
    mcpServers: { tool: { command: 'npx', args: ['--key'], env: { TOKEN: { $cred: '42' } } } },
    credential_ids: ['42'],
    ...offer(),
  }, true, (m) => logs.push(m));
  assert.equal(changed, true);
  assert.equal(n, 3);
  assert.equal(json(path.join(root, '.mcp.json')).mcpServers.tool.env.TOKEN, S42);
  assert.deepEqual(leaked(logs.join('\n'), [S42, GRANT]), []);
});

await ok('a socket reset after the request is read is not retried', async () => {
  office.hits.length = 0;
  let n = 0;
  office.state.resolve = (req, res) => {
    n += 1;
    req.socket.destroy();
  };
  const root = workspace(office.port);
  const before = treeBytes(root);
  const changed = await push(root, {
    mcpServers: { tool: { command: 'npx', args: ['--key'], env: { TOKEN: { $cred: '42' } } } },
    credential_ids: ['42'],
    ...offer(),
  }, true, () => {});
  assert.equal(changed, false);
  assert.equal(n, 1);
  assert.equal(treeBytes(root), before);
  assert.equal(fs.existsSync(path.join(root, '.mcp.json')), false);
});

await ok('capability off leaves placeholders unwritten', async () => {
  for (const extra of [{}, { mcpCredRefs: false, grant: GRANT, resolve_url: resolveUrl }]) {
    office.hits.length = 0;
    const root = workspace(office.port);
    assert.equal(applyPushedMcp(root, { mem: MEM }, false, () => {}), true);
    const before = treeBytes(root);
    const logs = [];
    const changed = await push(root, {
      mcpServers: { gh: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '42' } } } },
      removed: ['mem'],
      ...extra,
    }, false, (m) => logs.push(m));
    assert.equal(changed, false);
    assert.equal(treeBytes(root), before);
    assert.equal(office.resolveHits().length, 0);
    assert.equal(logs.some((l) => l.includes('capability_off')), true);
    const note = office.reports().at(-1).servers.find((s) => s.name === 'gh');
    assert.equal(note.detail, 'capability_off');
    assert.equal(note.enabled, false);
  }
});

await ok('illegal placeholders abort before any resolve call', async () => {
  const bad = [
    { gh: { type: 'http', url: { $cred: '42' } } },
    { gh: { command: { $cred: '42' }, args: [] } },
    { gh: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '42', $template: 'Bearer {value} {value}' } } } },
    { gh: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '42', extra: 'no' } } } },
    { gh: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '01' } } } },
    { gh: { type: 'http', url: 'https://example.test/mcp', cwd: { $cred: '42' } } },
  ];
  for (const mcpServers of bad) {
    office.hits.length = 0;
    const root = workspace(office.port);
    fs.writeFileSync(path.join(root, '.mcp.json'), '{"mcpServers":{"mem":{"type":"http","url":"https://mem.example.test/mcp"}}}\n');
    const before = treeBytes(root);
    const logs = [];
    const changed = await push(root, { mcpServers, removed: ['mem'], ...offer(), credential_ids: ['42'] }, true, (m) => logs.push(m));
    assert.equal(changed, false);
    assert.equal(treeBytes(root), before);
    assert.equal(office.resolveHits().length, 0);
    assert.equal(logs.some((l) => l.includes('invalid_placeholder')), true);
  }
});

await ok('an id outside the grant is not sent', async () => {
  office.hits.length = 0;
  const root = workspace(office.port);
  const before = treeBytes(root);
  const logs = [];
  const changed = await push(root, {
    mcpServers: { gh: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '42' } } } },
    credential_ids: ['99'],
    ...offer(),
  }, false, (m) => logs.push(m));
  assert.equal(changed, false);
  assert.equal(treeBytes(root), before);
  assert.equal(office.resolveHits().length, 0);
  assert.equal(logs.some((l) => l.includes('scope_mismatch')), true);
});

await ok('expired grant and a non-http resolve URL are not posted', async () => {
  office.hits.length = 0;
  const root = workspace(office.port);
  const logs = [];
  let changed = await push(root, {
    mcpServers: { gh: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '42' } } } },
    ...offer({ expires_in: 0 }),
  }, false, (m) => logs.push(m));
  assert.equal(changed, false);
  assert.equal(office.resolveHits().length, 0);
  assert.equal(logs.some((l) => l.includes('assertion_expired')), true);

  logs.length = 0;
  changed = await push(root, {
    mcpServers: { gh: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '42' } } } },
    grant: GRANT,
    resolve_url: 'file:///tmp/secret',
    expires_in: 60,
  }, false, (m) => logs.push(m));
  assert.equal(changed, false);
  assert.equal(office.resolveHits().length, 0);
  assert.equal(logs.some((l) => l.includes('resolve_url_refused')), true);
});

await ok('a frame without a grant fetches one, then resolves', async () => {
  office.hits.length = 0;
  office.state.grant = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      grant: GRANT,
      expires_in: 60,
      credential_ids: ['42'],
      resolve_url: resolveUrl,
      purpose: 'mcp_resolve',
    }));
  };
  resWrite({ credentials: [{ id: '42', secret: S42 }] });
  const root = workspace(office.port);
  const logs = [];
  const changed = await push(root, {
    mcpServers: { tool: { command: 'npx', args: ['--key'], env: { TOKEN: { $cred: '42' } } } },
    mcpCredRefs: true,
  }, true, (m) => logs.push(m));
  assert.equal(changed, true);
  assert.equal(json(path.join(root, '.mcp.json')).mcpServers.tool.env.TOKEN, S42);
  const grantHit = office.hits.find((h) => h.url.startsWith(MCP_CRED_GRANT_PATH));
  assert.ok(grantHit);
  assert.equal(grantHit.auth, 'Bearer ' + KEY);
  assert.deepEqual(JSON.parse(grantHit.body), {});
  const posted = office.resolveHits();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].auth, 'Bearer ' + GRANT);
  assert.deepEqual(JSON.parse(posted[0].body), { credential_ids: ['42'] });
  assert.deepEqual(leaked(logs.join('\n'), [S42, GRANT, KEY]), []);
});

await ok('grant endpoint refusal does not resolve or write', async () => {
  office.hits.length = 0;
  office.state.grant = (_req, res) => {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ reason: 'purpose_forbidden' }));
  };
  const root = workspace(office.port);
  const before = treeBytes(root);
  const logs = [];
  const changed = await push(root, {
    mcpServers: { gh: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '42' } } } },
    mcpCredRefs: true,
  }, false, (m) => logs.push(m));
  assert.equal(changed, false);
  assert.equal(treeBytes(root), before);
  assert.equal(office.resolveHits().length, 0);
  assert.equal(logs.some((l) => l.includes('purpose_forbidden')), true);
  assert.equal(office.reports().at(-1).servers.find((s) => s.name === 'gh').detail, 'purpose_forbidden');
});

await ok('enabled:false with a placeholder is not resolved and not stored', async () => {
  office.hits.length = 0;
  const root = workspace(office.port);
  assert.equal(applyPushedMcp(root, { mem: MEM }, false, () => {}), true);
  const logs = [];
  await push(root, {
    mcpServers: {
      mem: { ...MEM, enabled: false, headers: { Authorization: { $cred: '42', $template: 'Bearer {value}' } } },
    },
  }, false, (m) => logs.push(m));
  assert.equal(office.resolveHits().length, 0);
  const text = treeBytes(root);
  assert.equal(text.includes('"$cred"'), false);
  assert.equal(text.includes(S42), false);
  const mcp = json(path.join(root, '.mcp.json')).mcpServers || {};
  assert.equal(mcp.mem, undefined);
  assert.equal(logs.some((l) => l.includes('capability_off')), false);
});

await ok('a resolved push applies removed in the same write', async () => {
  office.hits.length = 0;
  resWrite({ credentials: [{ id: '42', secret: S42 }] });
  const root = workspace(office.port);
  assert.equal(applyPushedMcp(root, { mem: MEM }, false, () => {}), true);
  const changed = await push(root, {
    mcpServers: { gh: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '42' } } } },
    removed: ['mem'],
    credential_ids: ['42'],
    ...offer(),
  }, false, () => {});
  assert.equal(changed, true);
  const mcp = json(path.join(root, '.mcp.json')).mcpServers;
  assert.equal(mcp.mem, undefined);
  assert.equal(mcp.gh.headers.Authorization, S42);
  assert.equal(JSON.stringify(mcp).includes('mem-secret-aaa'), false);
});

await ok('a partial resolve map fails closed after one request', async () => {
  office.hits.length = 0;
  resWrite({ credentials: [{ id: '99', secret: S43 }] });
  const root = workspace(office.port);
  const before = treeBytes(root);
  const logs = [];
  const changed = await push(root, {
    mcpServers: { gh: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '42' } } } },
    credential_ids: ['42', '99'],
    ...offer(),
  }, false, (m) => logs.push(m));
  assert.equal(changed, false);
  assert.equal(treeBytes(root), before);
  assert.equal(office.resolveHits().length, 1);
  assert.equal(logs.some((l) => l.includes('not_found')), true);
  assert.equal(logs.join('\n').includes(S43), false);
  assert.equal(redactSecrets('later ' + S43).includes(S43), false);
});

await ok('one id can fill two slots', async () => {
  office.hits.length = 0;
  resWrite({ credentials: [{ id: '42', secret: S42 }] });
  const root = workspace(office.port);
  const changed = await push(root, {
    mcpServers: {
      tool: {
        command: 'npx',
        args: [{ $cred: '42' }],
        env: { TOKEN: { $cred: '42' } },
      },
    },
    credential_ids: ['42'],
    ...offer(),
  }, true, () => {});
  assert.equal(changed, true);
  const tool = json(path.join(root, '.mcp.json')).mcpServers.tool;
  assert.equal(tool.env.TOKEN, S42);
  assert.deepEqual(tool.args, [S42]);
  assert.equal(office.resolveHits().length, 1);
});

await ok('a plain string is not treated as a placeholder', async () => {
  office.hits.length = 0;
  const root = workspace(office.port);
  const changed = await push(root, {
    mcpServers: { mem: { type: 'http', url: 'https://mem.example.test/mcp', headers: { 'X-Note': 'cred-ref-not-an-object' } } },
  }, false, () => {});
  assert.equal(changed, true);
  assert.equal(office.resolveHits().length, 0);
  assert.equal(json(path.join(root, '.mcp.json')).mcpServers.mem.headers['X-Note'], 'cred-ref-not-an-object');
});

await ok('a frame id list is not widened by a minted grant', async () => {
  office.hits.length = 0;
  office.state.grant = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      grant: GRANT,
      expires_in: 60,
      credential_ids: ['42'],
      resolve_url: resolveUrl,
      purpose: 'mcp_resolve',
    }));
  };
  resWrite({ credentials: [{ id: '42', secret: S42 }] });
  const root = workspace(office.port);
  const before = treeBytes(root);
  const logs = [];
  const changed = await push(root, {
    mcpServers: { gh: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '42' } } } },
    mcpCredRefs: true,
    credential_ids: ['99'],
  }, false, (m) => logs.push(m));
  assert.equal(changed, false);
  assert.equal(treeBytes(root), before);
  assert.equal(office.hits.filter((h) => h.url.startsWith(MCP_CRED_GRANT_PATH)).length, 0);
  assert.equal(office.resolveHits().length, 0);
  assert.equal(logs.some((l) => l.includes('scope_mismatch')), true);
  assert.equal(logs.join('\n').includes(S42), false);
});

await ok('a minted grant past its expiry is not resolved', async () => {
  const root = workspace(office.port);
  const before = treeBytes(root);
  const mint = (body) => {
    office.hits.length = 0;
    office.state.grant = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
  };
  const frame = {
    mcpServers: { gh: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '42' } } } },
    mcpCredRefs: true,
  };
  mint({
    grant: GRANT,
    resolve_url: resolveUrl,
    expires_at: 1_600_000_000,
    credential_ids: ['42'],
    purpose: 'mcp_resolve',
  });
  const logs = [];
  let changed = await push(root, frame, false, (m) => logs.push(m));
  assert.equal(changed, false);
  assert.equal(office.resolveHits().length, 0);
  assert.equal(office.hits.filter((h) => h.url.startsWith(MCP_CRED_GRANT_PATH)).length, 1);
  assert.equal(logs.some((l) => l.includes('assertion_expired')), true);

  logs.length = 0;
  mint({
    grant: GRANT,
    resolve_url: resolveUrl,
    expires_in: 60,
    expiry: '2000-01-01T00:00:00.000Z',
    credential_ids: ['42'],
    purpose: 'mcp_resolve',
  });
  changed = await push(root, frame, false, (m) => logs.push(m));
  assert.equal(changed, false);
  assert.equal(office.resolveHits().length, 0);
  assert.equal(logs.some((l) => l.includes('assertion_expired')), true);

  logs.length = 0;
  mint({
    grant: GRANT,
    resolve_url: resolveUrl,
    expires_in: 60,
    expires_at: 0,
    credential_ids: ['42'],
    purpose: 'mcp_resolve',
  });
  changed = await push(root, frame, false, (m) => logs.push(m));
  assert.equal(changed, false);
  assert.equal(office.resolveHits().length, 0);
  assert.equal(logs.some((l) => l.includes('assertion_expired')), true);
  assert.equal(treeBytes(root), before);
});

await ok('a small expires_at is unix time and a small expiry stays a TTL', async () => {
  office.hits.length = 0;
  const root = workspace(office.port);
  const logs = [];
  const servers = { gh: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '42' } } } };
  let changed = await push(root, {
    mcpServers: servers,
    ...offer({ expires_in: 30, expires_at: 60 }),
  }, false, (m) => logs.push(m));
  assert.equal(changed, false);
  assert.equal(office.resolveHits().length, 0);
  assert.equal(logs.some((l) => l.includes('assertion_expired')), true);

  logs.length = 0;
  office.hits.length = 0;
  changed = await push(root, {
    mcpServers: servers,
    ...offer({ expires_in: 60, expires_at: 999_999_999_999 }),
  }, false, (m) => logs.push(m));
  assert.equal(changed, false);
  assert.equal(office.resolveHits().length, 0);
  assert.equal(logs.some((l) => l.includes('assertion_expired')), true);

  logs.length = 0;
  office.hits.length = 0;
  resWrite({ credentials: [{ id: '42', secret: S42 }] });
  changed = await push(root, {
    mcpServers: servers,
    grant: GRANT,
    resolve_url: resolveUrl,
    expiry: 60,
    credential_ids: ['42'],
    purpose: 'mcp_resolve',
  }, false, (m) => logs.push(m));
  assert.equal(changed, true);
  assert.equal(office.resolveHits().length, 1);
  assert.equal(json(path.join(root, '.mcp.json')).mcpServers.gh.headers.Authorization, S42);
  assert.equal(logs.join('\n').includes(S42), false);
});

await ok('a placeholder on a field the writer drops is not resolved', async () => {
  office.hits.length = 0;
  resWrite({ credentials: [{ id: '42', secret: S42 }] });
  const root = workspace(office.port);
  const before = treeBytes(root);
  const logs = [];
  const changed = await push(root, {
    mcpServers: {
      remote: { type: 'http', url: 'https://example.test/mcp', env: { TOKEN: { $cred: '42' } } },
      local: { command: 'npx', args: ['--flag'], headers: { Authorization: { $cred: '42' } } },
    },
    ...offer(),
    credential_ids: ['42'],
  }, true, (m) => logs.push(m));
  assert.equal(changed, false);
  assert.equal(treeBytes(root), before);
  assert.equal(office.resolveHits().length, 0);
  assert.equal(logs.some((l) => l.includes('invalid_placeholder')), true);
  assert.equal(logs.join('\n').includes(S42), false);
});

await ok('a non-200 resolve response is not written', async () => {
  office.hits.length = 0;
  office.state.resolve = (_req, res) => {
    res.writeHead(201, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ credentials: [{ id: '42', secret: S42 }] }));
  };
  const root = workspace(office.port);
  const before = treeBytes(root);
  const logs = [];
  const changed = await push(root, {
    mcpServers: { gh: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '42' } } } },
    ...offer(),
    credential_ids: ['42'],
  }, false, (m) => logs.push(m));
  assert.equal(changed, false);
  assert.equal(treeBytes(root), before);
  assert.equal(office.resolveHits().length, 1);
  assert.equal(fs.existsSync(path.join(root, '.mcp.json')), false);
  assert.equal(logs.join('\n').includes(S42), false);
});

await ok('nested grant fields are accepted', async () => {
  office.hits.length = 0;
  resWrite({ credentials: [{ id: '42', secret: S42 }] });
  const root = workspace(office.port);
  const frame = readMcpUpdateFrame({
    type: 'mcp_update',
    mcpServers: { gh: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '42' } } } },
    credential_grant: { grant: GRANT, resolve_url: resolveUrl, credential_ids: ['42'], expiry: 60 },
  });
  assert.equal(frame.cred.grant, GRANT);
  assert.equal(frame.cred.resolveUrl, resolveUrl);
  const changed = await applyPushedMcp(root, frame.entries, false, () => {}, false, frame.removed, frame.cred);
  assert.equal(changed, true);
  assert.equal(json(path.join(root, '.mcp.json')).mcpServers.gh.headers.Authorization, S42);
});

await ok('resolve URL must be https or loopback, and the office origin or the allowlist', async () => {
  const officeOnly = { officeOrigin: 'https://office.example', allowHosts: [] };
  assert.equal(typeof acceptedResolveUrl('https://office.example/resolve', officeOnly), 'string');
  assert.equal(acceptedResolveUrl('http://office.example/resolve', officeOnly), null);
  assert.equal(acceptedResolveUrl('https://office.example.evil/resolve', officeOnly), null);
  assert.equal(acceptedResolveUrl('https://deploy.example/resolve', officeOnly), null);
  assert.equal(acceptedResolveUrl('https://user:pw@office.example/resolve', officeOnly), null);
  assert.equal(typeof acceptedResolveUrl('https://deploy.example/resolve', { officeOrigin: 'https://office.example', allowHosts: ['deploy.example'] }), 'string');
  assert.equal(acceptedResolveUrl('http://deploy.example/resolve', { officeOrigin: 'https://office.example', allowHosts: ['deploy.example'] }), null);
  assert.equal(typeof acceptedResolveUrl('https://deploy.example:8443/r', { officeOrigin: 'https://office.example', allowHosts: ['deploy.example:8443'] }), 'string');
  assert.equal(acceptedResolveUrl('https://deploy.example/r', { officeOrigin: 'https://office.example', allowHosts: ['deploy.example:8443'] }), null);
  assert.equal(typeof acceptedResolveUrl('https://deploy.example/r', { officeOrigin: 'https://office.example', allowHosts: ['https://deploy.example'] }), 'string');
  assert.equal(typeof acceptedResolveUrl('http://127.0.0.1:9/r', { officeOrigin: 'http://127.0.0.1:9', allowHosts: [] }), 'string');
  assert.equal(acceptedResolveUrl('http://127.0.0.1:8/r', { officeOrigin: 'http://127.0.0.1:9', allowHosts: [] }), null);
  assert.equal(typeof acceptedResolveUrl('http://127.0.0.1:8/r', { officeOrigin: 'http://127.0.0.1:9', allowHosts: ['127.0.0.1'] }), 'string');
  assert.equal(typeof acceptedResolveUrl('http://[::1]:9/r', { officeOrigin: 'http://[::1]:9', allowHosts: [] }), 'string');
  assert.equal(typeof acceptedResolveUrl('http://localhost:9/r', { officeOrigin: 'http://localhost:9', allowHosts: [] }), 'string');
  // URL parsers store IPv4-mapped loopback as hex (::ffff:7f00:1). A mapped
  // address outside 127.0.0.0/8 stays on the https rule.
  const mappedLoop = new URL('http://[::ffff:127.0.0.1]:9/r');
  assert.equal(typeof acceptedResolveUrl(mappedLoop.href, { officeOrigin: `${mappedLoop.protocol}//${mappedLoop.host}`, allowHosts: [] }), 'string');
  const mappedOther = new URL('http://[::ffff:10.1.2.3]:9/r');
  assert.equal(acceptedResolveUrl(mappedOther.href, { officeOrigin: `${mappedOther.protocol}//${mappedOther.host}`, allowHosts: [] }), null);
  assert.equal(typeof acceptedResolveUrl(`https://${mappedOther.host}/r`, { officeOrigin: `https://${mappedOther.host}`, allowHosts: [] }), 'string');
  assert.equal(typeof acceptedResolveUrl('http://127.42.1.5/r', { officeOrigin: 'http://127.42.1.5', allowHosts: [] }), 'string');
  assert.equal(acceptedResolveUrl('http://127.42.1.5/r', officeOnly), null);
  assert.equal(acceptedResolveUrl('http://10.0.0.1/r', { officeOrigin: 'http://10.0.0.1', allowHosts: [] }), null);
  assert.equal(acceptedResolveUrl('http://0.0.0.0/r', { officeOrigin: 'http://0.0.0.0', allowHosts: [] }), null);
  assert.equal(acceptedResolveUrl('https://localhost/r', { officeOrigin: 'http://127.0.0.1', allowHosts: [] }), null);
  assert.equal(acceptedResolveUrl('https://a.deploy.example/r', { officeOrigin: 'https://office.example', allowHosts: ['*.deploy.example'] }), null);
  assert.equal(acceptedResolveUrl('file:///tmp/secret', officeOnly), null);

  const gh = { gh: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '42' } } } };
  const refuse = async (root, resolve_url) => {
    office.hits.length = 0;
    const before = treeBytes(root);
    const logs = [];
    const changed = await push(root, {
      mcpServers: gh,
      grant: GRANT,
      resolve_url,
      expires_in: 60,
      credential_ids: ['42'],
      purpose: 'mcp_resolve',
    }, false, (m) => logs.push(m));
    assert.equal(changed, false, resolve_url);
    assert.equal(office.resolveHits().length, 0, resolve_url);
    assert.equal(treeBytes(root), before, resolve_url);
    assert.equal(logs.some((l) => l.includes('resolve_url_refused')), true, resolve_url);
  };
  const root = workspace(office.port);
  await refuse(root, 'http://attacker.example/resolve');
  await refuse(root, 'https://attacker.example/resolve');
  await refuse(root, `http://127.0.0.1:${office.port + 1}/resolve`);
  await refuse(workspace(office.port, { mcpCredResolveHosts: ['attacker.example'] }), 'http://attacker.example/resolve');
  // Loopback does not skip the origin pin. This office is somewhere else, and
  // the list is empty, so the grant is not posted at the test server.
  await refuse(workspace(office.port, { serverBaseUrl: 'https://office.example' }), resolveUrl);

  office.hits.length = 0;
  resWrite({ credentials: [{ id: '42', secret: S42 }] });
  const allowed = workspace(office.port, {
    serverBaseUrl: 'https://office.example',
    mcpCredResolveHosts: ['127.0.0.1'],
  });
  const changed = await push(allowed, {
    mcpServers: gh,
    credential_ids: ['42'],
    ...offer(),
  }, false, () => {});
  assert.equal(changed, true);
  assert.equal(office.resolveHits().length, 1);
  assert.equal(json(path.join(allowed, '.mcp.json')).mcpServers.gh.headers.Authorization, S42);
});

await ok('a fetched resolve URL on another host is not posted', async () => {
  office.hits.length = 0;
  office.state.grant = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      grant: GRANT,
      expires_in: 60,
      credential_ids: ['42'],
      resolve_url: 'https://deploy.example/resolve',
      purpose: 'mcp_resolve',
    }));
  };
  const root = workspace(office.port);
  const before = treeBytes(root);
  const logs = [];
  const changed = await push(root, {
    mcpServers: { tool: { command: 'npx', args: ['--key'], env: { TOKEN: { $cred: '42' } } } },
    mcpCredRefs: true,
  }, true, (m) => logs.push(m));
  assert.equal(changed, false);
  assert.equal(treeBytes(root), before);
  assert.equal(office.resolveHits().length, 0);
  assert.equal(office.hits.filter((h) => h.url.startsWith(MCP_CRED_GRANT_PATH)).length, 1);
  assert.equal(logs.some((l) => l.includes('resolve_url_refused')), true);
});

await ok('only a failure before connect is retried once', async () => {
  const orig = globalThis.fetch;
  const retryable = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'];
  const final = ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET'];
  const frame = {
    mcpServers: { gh: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '42' } } } },
    credential_ids: ['42'],
    ...offer(),
  };
  try {
    for (const code of retryable) {
      office.hits.length = 0;
      resWrite({ credentials: [{ id: '42', secret: S42 }] });
      let calls = 0;
      globalThis.fetch = (url, init) => {
        if (String(url).includes('/resolve')) {
          calls += 1;
          if (calls === 1) {
            const err = new TypeError('fetch failed');
            err.cause = Object.assign(new Error(code), { code });
            return Promise.reject(err);
          }
        }
        return orig(url, init);
      };
      const root = workspace(office.port);
      const changed = await push(root, frame, false, () => {});
      assert.equal(calls, 2, code);
      assert.equal(changed, true, code);
      assert.equal(json(path.join(root, '.mcp.json')).mcpServers.gh.headers.Authorization, S42, code);
    }
    for (const code of final) {
      office.hits.length = 0;
      let calls = 0;
      globalThis.fetch = (url, init) => {
        if (String(url).includes('/resolve')) {
          calls += 1;
          const err = new TypeError('fetch failed');
          err.cause = Object.assign(new Error(code), { code });
          return Promise.reject(err);
        }
        return orig(url, init);
      };
      const root = workspace(office.port);
      const before = treeBytes(root);
      const changed = await push(root, frame, false, () => {});
      assert.equal(calls, 1, code);
      assert.equal(changed, false, code);
      assert.equal(treeBytes(root), before, code);
    }
    office.hits.length = 0;
    let bare = 0;
    globalThis.fetch = (url, init) => {
      if (String(url).includes('/resolve')) {
        bare += 1;
        return Promise.reject(new TypeError('fetch failed'));
      }
      return orig(url, init);
    };
    const root = workspace(office.port);
    const before = treeBytes(root);
    const changed = await push(root, frame, false, () => {});
    assert.equal(bare, 1);
    assert.equal(changed, false);
    assert.equal(treeBytes(root), before);

    let nested = 0;
    globalThis.fetch = (url, init) => {
      if (String(url).includes('/resolve')) {
        nested += 1;
        if (nested === 1) {
          const err = new TypeError('fetch failed');
          err.cause = { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) };
          return Promise.reject(err);
        }
      }
      return orig(url, init);
    };
    resWrite({ credentials: [{ id: '42', secret: S42 }] });
    const root2 = workspace(office.port);
    const changed2 = await push(root2, frame, false, () => {});
    assert.equal(nested, 2);
    assert.equal(changed2, true);

    // The shape undici reports: one code inside cause.errors. A mix that
    // includes a reset is not "nothing was sent".
    let agg = 0;
    globalThis.fetch = (url, init) => {
      if (String(url).includes('/resolve')) {
        agg += 1;
        if (agg === 1) {
          const err = new TypeError('fetch failed');
          err.cause = new AggregateError([Object.assign(new Error('connect'), { code: 'ECONNREFUSED' })]);
          return Promise.reject(err);
        }
      }
      return orig(url, init);
    };
    resWrite({ credentials: [{ id: '42', secret: S42 }] });
    const root3 = workspace(office.port);
    const changed3 = await push(root3, frame, false, () => {});
    assert.equal(agg, 2);
    assert.equal(changed3, true);

    let mixed = 0;
    globalThis.fetch = (url, init) => {
      if (String(url).includes('/resolve')) {
        mixed += 1;
        const err = new TypeError('fetch failed');
        err.cause = new AggregateError([
          Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
          Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
        ]);
        return Promise.reject(err);
      }
      return orig(url, init);
    };
    const root4 = workspace(office.port);
    const before4 = treeBytes(root4);
    const changed4 = await push(root4, frame, false, () => {});
    assert.equal(mixed, 1);
    assert.equal(changed4, false);
    assert.equal(treeBytes(root4), before4);
  } finally {
    globalThis.fetch = orig;
  }
});

await ok('refused servers do not spend the grant', async () => {
  const logs = [];
  office.hits.length = 0;
  resWrite({ credentials: [{ id: '42', secret: S42 }, { id: '43', secret: S43 }] });
  const root = workspace(office.port);
  let changed = await push(root, {
    mcpServers: {
      gh: { command: 'npx', args: ['--key'], env: { TOKEN: { $cred: '42' } } },
      mem: { type: 'http', url: 'https://mem.example.test/mcp' },
    },
    credential_ids: ['42'],
    ...offer(),
  }, false, (m) => logs.push(m));
  assert.equal(office.resolveHits().length, 0);
  assert.equal(changed, true);
  const mcp = json(path.join(root, '.mcp.json')).mcpServers;
  assert.equal(mcp.mem.url, 'https://mem.example.test/mcp');
  assert.equal(mcp.gh, undefined);
  assert.equal(logs.some((l) => l.includes('run programs')), true);
  const text = filesText(root);
  assert.equal(text.includes(S42), false);
  assert.equal(text.includes('"$cred"'), false);
  assert.equal(text.includes('cred-preview'), false);

  office.hits.length = 0;
  logs.length = 0;
  const root2 = workspace(office.port);
  const before = treeBytes(root2);
  changed = await push(root2, {
    mcpServers: { gh: { command: 'npx', args: ['srv'], env: { LD_PRELOAD: { $cred: '42' } } } },
    credential_ids: ['42'],
    ...offer(),
  }, true, (m) => logs.push(m));
  assert.equal(changed, false);
  assert.equal(office.resolveHits().length, 0);
  assert.equal(treeBytes(root2), before);
  assert.equal(logs.some((l) => l.includes('refused as unsafe')), true);
  assert.equal(logs.join('\n').includes(S42), false);

  office.hits.length = 0;
  const root3 = workspace(office.port);
  changed = await push(root3, {
    mcpServers: {
      gh: { command: 'npx', args: ['srv'], env: { LD_PRELOAD: { $cred: '42' }, TOKEN: { $cred: '43' } } },
      remote: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '43' } } },
    },
    credential_ids: ['42', '43'],
    ...offer(),
  }, true, () => {});
  assert.equal(changed, true);
  assert.equal(office.resolveHits().length, 1);
  assert.deepEqual(JSON.parse(office.resolveHits()[0].body).credential_ids, ['43']);
  const wrote = json(path.join(root3, '.mcp.json')).mcpServers;
  assert.equal(wrote.remote.headers.Authorization, S43);
  assert.equal(wrote.gh, undefined);
  assert.equal(treeBytes(root3).includes(S42), false);

  office.hits.length = 0;
  logs.length = 0;
  const unbound = workspace(office.port, { serverApiKey: '', wsUrl: '' });
  const frame = readMcpUpdateFrame({
    type: 'mcp_update',
    mcpServers: { gh: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '42' } } } },
    credential_ids: ['42'],
    ...offer(),
  });
  changed = await applyPushedMcp(unbound, frame.entries, false, (m) => logs.push(m), true, frame.removed, frame.cred);
  assert.equal(changed, false);
  assert.equal(office.resolveHits().length, 0);
  assert.equal(logs.some((l) => l.includes('not an AutoDev workspace')), true);
  assert.equal(fs.existsSync(path.join(unbound, '.mcp.json')), false);
});

await ok('a slow credential push cannot overwrite a newer push', async () => {
  office.hits.length = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const older = 'sek-' + 'race-' + 'older-aaaa';
  const newer = 'sek-' + 'race-' + 'newer-bbbb';
  let root = '';
  let which = 0;
  let duringNewer = '';
  office.state.resolve = (_req, res) => {
    which += 1;
    if (which === 1) {
      void gate.then(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ credentials: [{ id: '42', secret: older }] }));
      });
      return;
    }
    duringNewer = fs.existsSync(path.join(root, '.mcp.json')) ? fs.readFileSync(path.join(root, '.mcp.json'), 'utf8') : '';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ credentials: [{ id: '42', secret: newer }] }));
  };
  root = workspace(office.port);
  const frame = {
    mcpServers: { gh: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $cred: '42' } } } },
    credential_ids: ['42'],
    ...offer(),
  };
  const first = push(root, frame, false, () => {});
  const start = Date.now();
  while (office.resolveHits().length < 1) {
    if (Date.now() - start > 2000) { throw new Error('the first resolve did not start'); }
    await new Promise((r) => setTimeout(r, 10));
  }
  const second = push(root, frame, false, () => {});
  assert.equal(typeof second.then, 'function');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(office.resolveHits().length, 1, 'the newer push waited');
  release();
  const firstChanged = await first;
  const secondChanged = await second;
  assert.equal(firstChanged, false);
  assert.equal(secondChanged, true);
  assert.equal(duringNewer.includes(older), false);
  const raw = filesText(root);
  assert.equal(raw.includes(older), false);
  assert.equal(raw.includes(newer), true);
  assert.equal(raw.includes('cred-preview'), false);
  assert.equal(json(path.join(root, '.mcp.json')).mcpServers.gh.headers.Authorization, newer);

  office.hits.length = 0;
  which = 0;
  let releaseRemoval;
  const holdRemoval = new Promise((resolve) => { releaseRemoval = resolve; });
  office.state.resolve = (_req, res) => {
    which += 1;
    void holdRemoval.then(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ credentials: [{ id: '42', secret: older }] }));
    });
  };
  const root2 = workspace(office.port);
  const adding = push(root2, frame, false, () => {});
  const start2 = Date.now();
  while (office.resolveHits().length < 1) {
    if (Date.now() - start2 > 2000) { throw new Error('the held resolve did not start'); }
    await new Promise((r) => setTimeout(r, 10));
  }
  const removal = push(root2, { mcpServers: {}, removed: ['gh'] }, false, () => {});
  assert.equal(typeof removal.then, 'function', 'a removal waits behind an in-flight push');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(office.resolveHits().length, 1);
  releaseRemoval();
  const added = await adding;
  await removal;
  assert.equal(added, false);
  const removalRaw = filesText(root2);
  assert.equal(removalRaw.includes(older), false);
  assert.equal(removalRaw.includes('"$cred"'), false);
  assert.equal(removalRaw.includes('cred-preview'), false);
  const mcpPath = path.join(root2, '.mcp.json');
  if (fs.existsSync(mcpPath)) {
    assert.equal(json(mcpPath).mcpServers.gh, undefined);
  }
});

function waitReport(office, ms = 1000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (office.reports().length > 0) { resolve(); return; }
      if (Date.now() - start > ms) { reject(new Error('report was not sent')); return; }
      setTimeout(tick, 15);
    };
    tick();
  });
}

office.server.close();
if (fail) {
  console.error(`\n${fail} failed, ${pass} passed`);
  process.exit(1);
}
console.log(`\n${pass} passed`);
