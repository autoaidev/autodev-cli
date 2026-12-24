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
const { MCP_CRED_REFS, mcpCredRefsMeta, MCP_CRED_GRANT_PATH } = await import('../out/core/mcpCredRefs.js');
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

function workspace(port) {
  const d = fs.mkdtempSync(path.join(HOME, 'mcpcred-'));
  fs.mkdirSync(path.join(d, '.autodev'), { recursive: true });
  fs.writeFileSync(path.join(d, '.autodev', 'settings.json'), JSON.stringify({
    serverBaseUrl: `http://127.0.0.1:${port}`,
    serverApiKey: KEY,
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

await ok('accepts a values map and a value field', async () => {
  office.hits.length = 0;
  resWrite({ values: { '42': S42 } });
  const root = workspace(office.port);
  let changed = await push(root, {
    mcpServers: { tool: { command: 'npx', args: ['--key'], env: { TOKEN: { $cred: '42' } } } },
    ...offer(),
  }, true, () => {});
  assert.equal(changed, true);
  assert.equal(json(path.join(root, '.mcp.json')).mcpServers.tool.env.TOKEN, S42);

  resWrite({ credentials: [{ id: '42', value: S44 }] });
  const root2 = workspace(office.port);
  changed = await push(root2, {
    mcpServers: { tool: { command: 'npx', args: [{ $cred: '42' }] } },
    credential_ids: ['42'],
    ...offer(),
  }, true, () => {});
  assert.equal(changed, true);
  assert.deepEqual(json(path.join(root2, '.mcp.json')).mcpServers.tool.args, [S44]);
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

await ok('a connect failure is retried once', async () => {
  office.hits.length = 0;
  let n = 0;
  office.state.resolve = (req, res) => {
    n += 1;
    if (n === 1) { req.socket.destroy(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ values: { '42': S42 } }));
  };
  const root = workspace(office.port);
  const changed = await push(root, {
    mcpServers: { tool: { command: 'npx', args: ['--key'], env: { TOKEN: { $cred: '42' } } } },
    credential_ids: ['42'],
    ...offer(),
  }, true, () => {});
  assert.equal(changed, true);
  assert.equal(n, 2);
  assert.equal(json(path.join(root, '.mcp.json')).mcpServers.tool.env.TOKEN, S42);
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
  assert.equal(logs.some((l) => l.includes('grant_unavailable')), true);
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
  resWrite({ values: { '42': S42 } });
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
