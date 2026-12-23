// Office-pushed MCP servers: `enabled: false` is not written as enabled, a later
// push can remove a server this CLI wrote, and servers added locally stay.
//
// An empty push with no `names` list (an older sender) changes nothing. An empty
// `names` list means there are no office-pushed servers.
//
// Run: node test/pushedMcpEnabled.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { isolateHome } from './fixtures/fakeLoop.mjs';

const HOME = isolateHome();
const { applyPushedMcp, readMcpUpdateFrame } = await import('../out/core/pushedMcp.js');
const { loadProjectUserMcp, loadPushedMcpNames } = await import('../out/core/projectMcp.js');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };
const MEM = { type: 'http', url: 'https://mem.example.test/mcp', headers: { Authorization: 'Bearer test-token' } };
const EXTRA = { type: 'http', url: 'https://extra.example.test/mcp', headers: { Authorization: 'Bearer test-token-2' } };
const BOUND = { wsUrl: 'ws://127.0.0.1:9/ws?token=T&endpoint=a' };
let n = 0;

const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
const json = (p) => { const t = read(p); return t ? JSON.parse(t) : null; };

function folder(settings, extra = {}) {
  const d = path.join(HOME, `ws${++n}`);
  fs.mkdirSync(path.join(d, '.autodev'), { recursive: true });
  fs.writeFileSync(path.join(d, '.autodev', 'settings.json'), JSON.stringify(settings));
  if (extra.mcp) fs.writeFileSync(path.join(d, '.mcp.json'), JSON.stringify(extra.mcp));
  if (extra.opencode) fs.writeFileSync(path.join(d, 'opencode.json'), JSON.stringify(extra.opencode));
  if (extra.vscode) {
    fs.mkdirSync(path.join(d, '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(d, '.vscode', 'mcp.json'), JSON.stringify(extra.vscode));
  }
  if (extra.claude) {
    fs.mkdirSync(path.join(d, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(d, '.claude', 'settings.json'), JSON.stringify(extra.claude));
  }
  if (extra.grok) {
    fs.mkdirSync(path.join(d, '.grok'), { recursive: true });
    fs.writeFileSync(path.join(d, '.grok', 'config.toml'), extra.grok);
  }
  return d;
}

/** Where each writer put `name`, and whether that copy would load. */
function placed(root, name) {
  const mcp = json(path.join(root, '.mcp.json'))?.mcpServers ?? {};
  const vs = json(path.join(root, '.vscode', 'mcp.json'))?.servers ?? {};
  const oc = json(path.join(root, 'opencode.json'))?.mcp ?? {};
  const toml = read(path.join(root, '.grok', 'config.toml'));
  const allow = json(path.join(root, '.claude', 'settings.json'))?.permissions?.allow ?? [];
  const claudeJson = json(path.join(HOME, '.claude.json'));
  const loaded = claudeJson?.projects?.[root]?.enabledMcpjsonServers ?? [];
  const copilot = json(path.join(root, '.autodev', 'copilot-mcp.json'))?.mcpServers ?? {};
  const grokBlock = toml.match(new RegExp(`\\[mcp_servers\\.${name}\\]([^\\[]*)`));
  const grokOn = !!grokBlock && !/enabled\s*=\s*false/.test(grokBlock[1]);
  return {
    mcp: !!(mcp[name] && mcp[name].enabled !== false),
    vscode: !!vs[name],
    opencode: !!(oc[name] && oc[name].enabled !== false),
    grok: grokOn,
    claudeAllow: allow.includes(`mcp__${name}`),
    claudeLoad: loaded.includes(name),
    copilot: !!copilot[name],
    mcpEntry: mcp[name] ?? null,
    vscodeEntry: vs[name] ?? null,
    opencodeEntry: oc[name] ?? null,
  };
}

const ALL_ON = { mcp: true, vscode: true, opencode: true, grok: true, claudeAllow: true, claudeLoad: true, copilot: true };
const ALL_OFF = { mcp: false, vscode: false, opencode: false, grok: false, claudeAllow: false, claudeLoad: false, copilot: false };

function flags(root, name) {
  const p = placed(root, name);
  return { mcp: p.mcp, vscode: p.vscode, opencode: p.opencode, grok: p.grok, claudeAllow: p.claudeAllow, claudeLoad: p.claudeLoad, copilot: p.copilot };
}

const LOCAL_MCP = {
  mcpServers: {
    db: { command: 'db-mcp', args: ['--room', 'main'], cwd: '/data' },
  },
};
const SEEDED = {
  mcp: LOCAL_MCP,
  opencode: { mcp: { notes: { type: 'local', command: ['notes-bin'], enabled: true } }, permission: { bash: 'allow' } },
  vscode: { servers: { notes: { command: 'notes-bin', args: [] } } },
  claude: { permissions: { allow: ['Bash', 'mcp__notes'] } },
  grok: 'model = "local-choice"\n',
};

console.log('pushed MCP enabled/removal smoke');

ok('a frame with no names list is not a removal; names: [] is', () => {
  const old = readMcpUpdateFrame({ type: 'mcp_update', mcpServers: {} });
  assert.deepStrictEqual(old, { entries: {} });
  assert.strictEqual(old.names, undefined);
  const listed = readMcpUpdateFrame({ type: 'mcp_update', mcpServers: {}, names: [] });
  assert.deepStrictEqual(listed.names, []);
  const omitted = readMcpUpdateFrame({ type: 'mcp_update', names: ['mem'] });
  assert.deepStrictEqual(omitted, { entries: {}, names: ['mem'] });
  assert.strictEqual(readMcpUpdateFrame({ type: 'mcp_update' }), null);
});

ok('enabled:false is skipped, then a later push re-enables it, in every provider writer', () => {
  const d = folder(BOUND, SEEDED);
  assert.strictEqual(applyPushedMcp(d, { mem: MEM }, false, () => {}), true);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_ON);
  assert.deepStrictEqual(flags(d, 'db'), ALL_ON);
  assert.strictEqual(placed(d, 'mem').mcpEntry.headers.Authorization, 'Bearer test-token');
  assert.strictEqual(placed(d, 'mem').opencodeEntry.url, MEM.url);
  assert.strictEqual(placed(d, 'mem').vscodeEntry.url, MEM.url);
  assert.ok(read(path.join(d, '.grok', 'config.toml')).includes('Bearer test-token'));
  // Local server and foreign entries the user wrote are untouched.
  const db = json(path.join(d, '.mcp.json')).mcpServers.db;
  assert.deepStrictEqual(db, { command: 'db-mcp', args: ['--room', 'main'], cwd: '/data' });
  assert.deepStrictEqual(json(path.join(d, 'opencode.json')).mcp.notes, { type: 'local', command: ['notes-bin'], enabled: true });
  assert.deepStrictEqual(json(path.join(d, '.vscode', 'mcp.json')).servers.notes, { command: 'notes-bin', args: [] });
  assert.ok(json(path.join(d, '.claude', 'settings.json')).permissions.allow.includes('Bash'));
  assert.ok(json(path.join(d, '.claude', 'settings.json')).permissions.allow.includes('mcp__notes'));
  assert.ok(read(path.join(d, '.grok', 'config.toml')).includes('model = "local-choice"'));
  assert.ok(!read(path.join(d, '.grok', 'config.toml')).includes('[mcp_servers.notes]'));

  // An older global Copilot file can still hold a copy. The disable push prunes it
  // and leaves a server this CLI never wrote.
  const globalCopilot = path.join(HOME, '.copilot', 'mcp-config.json');
  fs.mkdirSync(path.dirname(globalCopilot), { recursive: true });
  fs.writeFileSync(globalCopilot, JSON.stringify({
    mcpServers: {
      mem: { type: 'http', url: MEM.url, headers: { Authorization: 'Bearer test-token' } },
      notes: { command: 'notes-bin', args: [] },
    },
  }));

  assert.strictEqual(applyPushedMcp(d, { mem: { ...MEM, enabled: false } }, false, () => {}), true);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_OFF, 'turned off in every writer');
  const globalAfter = json(globalCopilot).mcpServers;
  assert.ok(!globalAfter.mem, 'stale global copilot copy removed');
  assert.ok(globalAfter.notes, 'foreign global copilot server kept');
  assert.deepStrictEqual(flags(d, 'db'), ALL_ON, 'local server still loaded');
  assert.ok(!json(path.join(d, '.autodev', 'mcp-disabled.json')), 'an office disable is a removal, not a hidden enabled entry');
  assert.deepStrictEqual(loadPushedMcpNames(d), []);
  assert.deepStrictEqual(json(path.join(d, '.mcp.json')).mcpServers.db, db);
  assert.ok(json(path.join(d, 'opencode.json')).mcp.notes);
  assert.ok(json(path.join(d, '.vscode', 'mcp.json')).servers.notes);
  assert.ok(json(path.join(d, '.claude', 'settings.json')).permissions.allow.includes('mcp__notes'));

  assert.strictEqual(applyPushedMcp(d, { mem: { ...MEM, headers: { Authorization: 'Bearer test-token-b' } } }, false, () => {}), true);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_ON, 're-enabled');
  assert.strictEqual(placed(d, 'mem').mcpEntry.headers.Authorization, 'Bearer test-token-b');
  assert.strictEqual(placed(d, 'mem').opencodeEntry.headers.Authorization, 'Bearer test-token-b');
  assert.deepStrictEqual(flags(d, 'db'), ALL_ON);
  assert.deepStrictEqual(loadPushedMcpNames(d), ['mem']);
});

ok('a push that drops a name removes it; an empty names list removes every office server; locals stay', () => {
  const d = folder(BOUND, SEEDED);
  applyPushedMcp(d, { mem: MEM, extra: EXTRA }, false, () => {}, false, ['mem', 'extra']);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_ON);
  assert.deepStrictEqual(flags(d, 'extra'), ALL_ON);
  applyPushedMcp(d, { mem: MEM }, false, () => {}, false, ['mem']);
  assert.deepStrictEqual(flags(d, 'extra'), ALL_OFF);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_ON);
  assert.deepStrictEqual(flags(d, 'db'), ALL_ON);
  const before = flags(d, 'db');
  const db = json(path.join(d, '.mcp.json')).mcpServers.db;
  applyPushedMcp(d, {}, false, () => {}, false, []);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_OFF);
  assert.deepStrictEqual(flags(d, 'extra'), ALL_OFF);
  assert.deepStrictEqual(flags(d, 'db'), before);
  assert.deepStrictEqual(json(path.join(d, '.mcp.json')).mcpServers.db, db);
  assert.ok(json(path.join(d, '.mcp.json')).mcpServers.memory, 'built-ins stay');
  assert.ok(json(path.join(d, 'opencode.json')).mcp.notes);
  assert.deepStrictEqual(loadPushedMcpNames(d), []);
  assert.ok(!loadProjectUserMcp(d).mem && !loadProjectUserMcp(d).extra);
});

ok('an old-style push (no names list) is unchanged: empty does not remove, locals stay', () => {
  const d = folder(BOUND, SEEDED);
  applyPushedMcp(d, { mem: MEM, extra: EXTRA }, false, () => {});
  const snap = (name) => JSON.stringify(flags(d, name));
  const memOn = snap('mem');
  const extraOn = snap('extra');
  const dbOn = snap('db');
  const db = JSON.stringify(json(path.join(d, '.mcp.json')).mcpServers.db);
  assert.strictEqual(applyPushedMcp(d, {}, false, () => {}), false);
  assert.strictEqual(snap('mem'), memOn);
  assert.strictEqual(snap('extra'), extraOn);
  assert.strictEqual(snap('db'), dbOn);
  assert.strictEqual(JSON.stringify(json(path.join(d, '.mcp.json')).mcpServers.db), db);
  // A non-empty old push still replaces the office set and leaves the local server.
  applyPushedMcp(d, { mem: MEM }, false, () => {});
  assert.deepStrictEqual(flags(d, 'mem'), ALL_ON);
  assert.deepStrictEqual(flags(d, 'extra'), ALL_OFF);
  assert.deepStrictEqual(flags(d, 'db'), ALL_ON);
  assert.strictEqual(JSON.stringify(json(path.join(d, '.mcp.json')).mcpServers.db), db);
  assert.ok(json(path.join(d, 'opencode.json')).mcp.notes);
  assert.ok(json(path.join(d, '.claude', 'settings.json')).permissions.allow.includes('mcp__notes'));
});

ok('a refused body for a name still on the list does not remove the server already written', () => {
  const d = folder(BOUND, SEEDED);
  applyPushedMcp(d, { mem: MEM }, false, () => {}, false, ['mem']);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_ON);
  // A command entry is not accepted unless program pushes are enabled. The name
  // stays on the list, so the http server already written stays loaded.
  applyPushedMcp(d, { mem: { command: 'npx', args: ['-y', 'some-server'] } }, false, () => {}, false, ['mem']);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_ON);
  assert.strictEqual(placed(d, 'mem').mcpEntry.url, MEM.url);
  assert.deepStrictEqual(flags(d, 'db'), ALL_ON);
  assert.deepStrictEqual(loadPushedMcpNames(d), ['mem']);
});

ok('a name kept on the list with no new body is left in place', () => {
  const d = folder(BOUND, SEEDED);
  applyPushedMcp(d, { mem: MEM, extra: EXTRA }, false, () => {}, false, ['mem', 'extra']);
  applyPushedMcp(d, {}, false, () => {}, false, ['mem']);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_ON);
  assert.strictEqual(placed(d, 'mem').mcpEntry.url, MEM.url);
  assert.deepStrictEqual(flags(d, 'extra'), ALL_OFF);
  assert.deepStrictEqual(flags(d, 'db'), ALL_ON);
});

ok('a server the user added is not removed or disabled when the push says enabled:false', () => {
  const d = folder(BOUND, SEEDED);
  applyPushedMcp(d, { db: { ...MEM, enabled: false }, mem: { ...MEM, enabled: false } }, false, () => {});
  assert.deepStrictEqual(json(path.join(d, '.mcp.json')).mcpServers.db, LOCAL_MCP.mcpServers.db);
  assert.deepStrictEqual(flags(d, 'db'), ALL_ON);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_OFF);
});

ok('the user switching a pushed server off still wins over a later push that omits enabled', () => {
  const d = folder(BOUND, { mcp: LOCAL_MCP });
  applyPushedMcp(d, { mem: MEM }, false, () => {});
  const all = json(path.join(d, '.mcp.json'));
  all.mcpServers.mem.enabled = false;
  fs.writeFileSync(path.join(d, '.mcp.json'), JSON.stringify(all));
  applyPushedMcp(d, { mem: MEM }, false, () => {});
  assert.strictEqual(loadProjectUserMcp(d).mem.enabled, false);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_OFF);
  assert.deepStrictEqual(flags(d, 'db'), ALL_ON);
});

ok('attached folder: enabled:false and an empty names list leave .mcp.json alone and drop the loop copies', () => {
  const mine = JSON.stringify({ mcpServers: { db: { command: 'db-mcp', args: [] } } });
  const d = folder({ ...BOUND, attachedFolder: true }, {});
  fs.writeFileSync(path.join(d, '.mcp.json'), mine);
  assert.strictEqual(applyPushedMcp(d, { mem: MEM }, false, () => {}), true);
  const remote = json(path.join(d, '.autodev', 'mcp-remote.json')).mcpServers;
  assert.strictEqual(remote.mem.url, MEM.url);
  assert.notStrictEqual(remote.mem.enabled, false);
  const claude = json(path.join(d, '.autodev', 'claude-mcp.json')).mcpServers;
  const oc = json(path.join(d, '.autodev', 'opencode', 'opencode.json')).mcp;
  const allow = json(path.join(d, '.autodev', 'claude-settings.json')).permissions.allow;
  const copilot = json(path.join(d, '.autodev', 'copilot-mcp.json')).mcpServers;
  assert.ok(claude.mem && claude.db);
  assert.strictEqual(oc.mem.enabled, true);
  assert.ok(oc.db);
  assert.ok(allow.includes('mcp__mem') && allow.includes('mcp__db'));
  assert.ok(copilot.mem && copilot.db);
  assert.strictEqual(read(path.join(d, '.mcp.json')), mine);
  assert.ok(!fs.existsSync(path.join(d, '.vscode', 'mcp.json')));
  assert.ok(!fs.existsSync(path.join(d, 'opencode.json')));
  assert.ok(!fs.existsSync(path.join(d, '.grok', 'config.toml')));

  applyPushedMcp(d, { mem: { ...MEM, enabled: false } }, false, () => {});
  assert.ok(!json(path.join(d, '.autodev', 'mcp-remote.json')).mcpServers.mem);
  assert.ok(!json(path.join(d, '.autodev', 'claude-mcp.json')).mcpServers.mem);
  assert.notStrictEqual(json(path.join(d, '.autodev', 'opencode', 'opencode.json')).mcp.mem?.enabled, true);
  assert.ok(!json(path.join(d, '.autodev', 'claude-settings.json')).permissions.allow.includes('mcp__mem'));
  assert.ok(!json(path.join(d, '.autodev', 'copilot-mcp.json')).mcpServers.mem);
  assert.ok(json(path.join(d, '.autodev', 'claude-mcp.json')).mcpServers.db, 'local server stays on the loop');
  assert.strictEqual(read(path.join(d, '.mcp.json')), mine);

  applyPushedMcp(d, { mem: MEM }, false, () => {});
  assert.ok(json(path.join(d, '.autodev', 'claude-mcp.json')).mcpServers.mem, 're-enabled on the loop');
  assert.strictEqual(read(path.join(d, '.mcp.json')), mine);

  const withMem = read(path.join(d, '.autodev', 'mcp-remote.json'));
  assert.strictEqual(applyPushedMcp(d, {}, false, () => {}), false, 'old empty push changes nothing');
  assert.strictEqual(read(path.join(d, '.autodev', 'mcp-remote.json')), withMem);
  applyPushedMcp(d, {}, false, () => {}, false, []);
  assert.deepStrictEqual(json(path.join(d, '.autodev', 'mcp-remote.json')).mcpServers, {});
  assert.ok(!json(path.join(d, '.autodev', 'claude-mcp.json')).mcpServers.mem);
  assert.ok(json(path.join(d, '.autodev', 'claude-mcp.json')).mcpServers.db);
  assert.strictEqual(read(path.join(d, '.mcp.json')), mine);
});

ok('an explicit list does not wipe a local server when program entries are accepted', () => {
  const d = folder(BOUND, SEEDED);
  applyPushedMcp(d, { mem: MEM, tool: { command: 'npx', args: ['-y', 'some-server'] } }, true, () => {}, false, ['mem', 'tool']);
  assert.deepStrictEqual(json(path.join(d, '.mcp.json')).mcpServers.db.command, 'db-mcp');
  assert.ok(loadProjectUserMcp(d).tool);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_ON);
  applyPushedMcp(d, { tool: { command: 'npx', args: ['-y', 'some-server'], enabled: false } }, true, () => {}, false, ['tool']);
  assert.ok(!loadProjectUserMcp(d).tool);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_OFF);
  assert.strictEqual(json(path.join(d, '.mcp.json')).mcpServers.db.command, 'db-mcp');
  assert.ok(json(path.join(d, 'opencode.json')).mcp.notes);
});

console.log(`pushed MCP enabled/removal smoke: ${pass} passed`);
process.exit(0);
