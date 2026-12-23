// Office-pushed MCP servers: `enabled: false` is not written as enabled, a later
// push can remove a server this CLI wrote, and servers added locally stay.
//
// The frame the sender actually uses is `{ mcpServers, removed }`. `removed` lists
// office servers to unload. An empty `mcpServers` with `removed` unloads those
// names. A frame with no `removed` array is an older sender: an empty push
// changes nothing. `names` is not a field.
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
const MEM = { type: 'http', url: 'https://mem.example.test/mcp', headers: { Authorization: 'Bearer mem-secret-aaa' } };
const EXTRA = { type: 'http', url: 'https://extra.example.test/mcp', headers: { Authorization: 'Bearer extra-secret-bbb' } };
const GITHUB = { type: 'http', url: 'https://github.example.test/mcp', headers: { Authorization: 'Bearer github-secret-ccc' } };
const TOOL = { command: 'npx', args: ['-y', 'some-server'] };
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

/** Apply a frame in the shape the sender emits. `programs` is mcpUpdateEnabled. */
function push(root, msg, programs = false) {
  const frame = readMcpUpdateFrame({ type: 'mcp_update', ...msg });
  assert.ok(frame, `frame parsed: ${JSON.stringify(msg)}`);
  return applyPushedMcp(root, frame.entries, programs, () => {}, false, frame.removed);
}

/** Paths whose text contains `secret`. A removed or switched-off office server must leave none. */
function leaks(root, secret) {
  const hits = [];
  const consider = (file) => {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
    if (text.includes(secret)) { hits.push(file); }
  };
  const walk = (dir) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) { walk(p); } else { consider(p); }
    }
  };
  walk(root);
  consider(path.join(HOME, '.claude.json'));
  consider(path.join(HOME, '.copilot', 'mcp-config.json'));
  return hits;
}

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

ok('a frame parses removed; an older frame has neither removed nor names', () => {
  const old = readMcpUpdateFrame({ type: 'mcp_update', mcpServers: {} });
  assert.deepStrictEqual(old, { entries: {} });
  assert.strictEqual(old.removed, undefined);
  const unload = readMcpUpdateFrame({ type: 'mcp_update', mcpServers: {}, removed: ['mem'] });
  assert.deepStrictEqual(unload, { entries: {}, removed: ['mem'] });
  const onlyRemoved = readMcpUpdateFrame({ type: 'mcp_update', removed: ['mem', 'mem', 1, ''] });
  assert.deepStrictEqual(onlyRemoved, { entries: {}, removed: ['mem'] });
  // `names` is not the field. It must not unload anything, and it must not be
  // required for a removal.
  const ignored = readMcpUpdateFrame({ type: 'mcp_update', mcpServers: { mem: { type: 'http', url: 'https://mem.example.test/mcp' } }, names: ['mem'] });
  assert.deepStrictEqual(ignored, { entries: { mem: { type: 'http', url: 'https://mem.example.test/mcp' } } });
  assert.strictEqual(ignored.removed, undefined);
  assert.strictEqual(readMcpUpdateFrame({ type: 'mcp_update', names: ['mem'] }), null);
  assert.strictEqual(readMcpUpdateFrame({ type: 'mcp_update' }), null);
});

ok('enabled:false is skipped, then a later push re-enables it, in every provider writer', () => {
  const d = folder(BOUND, SEEDED);
  assert.strictEqual(applyPushedMcp(d, { mem: MEM }, false, () => {}), true);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_ON);
  assert.deepStrictEqual(flags(d, 'db'), ALL_ON);
  assert.strictEqual(placed(d, 'mem').mcpEntry.headers.Authorization, MEM.headers.Authorization);
  assert.strictEqual(placed(d, 'mem').opencodeEntry.url, MEM.url);
  assert.strictEqual(placed(d, 'mem').vscodeEntry.url, MEM.url);
  assert.ok(read(path.join(d, '.grok', 'config.toml')).includes(MEM.headers.Authorization));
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
      mem: { type: 'http', url: MEM.url, headers: { Authorization: MEM.headers.Authorization } },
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
  assert.deepStrictEqual(leaks(d, 'mem-secret-aaa'), [], 'no key left for a switched-off office server');
  assert.deepStrictEqual(loadPushedMcpNames(d), []);
  assert.deepStrictEqual(json(path.join(d, '.mcp.json')).mcpServers.db, db);
  assert.ok(json(path.join(d, 'opencode.json')).mcp.notes);
  assert.ok(json(path.join(d, '.vscode', 'mcp.json')).servers.notes);
  assert.ok(json(path.join(d, '.claude', 'settings.json')).permissions.allow.includes('mcp__notes'));

  const again = { ...MEM, headers: { Authorization: 'Bearer mem-secret-bbb' } };
  assert.strictEqual(applyPushedMcp(d, { mem: again }, false, () => {}), true);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_ON, 're-enabled');
  assert.strictEqual(placed(d, 'mem').mcpEntry.headers.Authorization, 'Bearer mem-secret-bbb');
  assert.strictEqual(placed(d, 'mem').opencodeEntry.headers.Authorization, 'Bearer mem-secret-bbb');
  assert.deepStrictEqual(flags(d, 'db'), ALL_ON);
  assert.deepStrictEqual(loadPushedMcpNames(d), ['mem']);
});

ok('removed unloads exactly those office servers and leaves the ones it does not name', () => {
  const d = folder(BOUND, SEEDED);
  assert.strictEqual(push(d, { mcpServers: { mem: MEM, extra: EXTRA } }), true);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_ON);
  assert.deepStrictEqual(flags(d, 'extra'), ALL_ON);
  // A merge: extra is not in `removed`, so it stays even though the body only carries mem.
  assert.strictEqual(push(d, { mcpServers: { mem: MEM }, removed: [] }), false);
  assert.deepStrictEqual(flags(d, 'extra'), ALL_ON);
  assert.strictEqual(push(d, { mcpServers: { mem: MEM }, removed: ['extra'] }), true);
  assert.deepStrictEqual(flags(d, 'extra'), ALL_OFF);
  assert.deepStrictEqual(leaks(d, 'extra-secret-bbb'), []);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_ON);
  assert.deepStrictEqual(flags(d, 'db'), ALL_ON);
  const db = json(path.join(d, '.mcp.json')).mcpServers.db;
  assert.strictEqual(push(d, { mcpServers: {}, removed: ['mem'] }), true);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_OFF);
  assert.deepStrictEqual(leaks(d, 'mem-secret-aaa'), []);
  assert.deepStrictEqual(flags(d, 'db'), ALL_ON);
  assert.deepStrictEqual(json(path.join(d, '.mcp.json')).mcpServers.db, db);
  assert.ok(json(path.join(d, '.mcp.json')).mcpServers.memory, 'built-ins stay');
  assert.ok(json(path.join(d, 'opencode.json')).mcp.notes);
  assert.deepStrictEqual(loadPushedMcpNames(d), []);
  assert.ok(!loadProjectUserMcp(d).mem && !loadProjectUserMcp(d).extra);
  assert.strictEqual(push(d, { mcpServers: {}, removed: ['mem'] }), false, 'repeating the unload changes nothing');
});

ok('an old-style push (no removed list) is unchanged: empty does not remove, locals stay', () => {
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

ok('a refused body is not a removal unless the name is in removed', () => {
  const d = folder(BOUND, SEEDED);
  assert.strictEqual(push(d, { mcpServers: { mem: MEM }, removed: [] }), true);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_ON);
  // A command entry is not accepted unless program pushes are enabled.
  // The name is not in `removed`, so the http server already written stays loaded.
  assert.strictEqual(push(d, { mcpServers: { mem: TOOL }, removed: [] }), false);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_ON);
  assert.strictEqual(placed(d, 'mem').mcpEntry.url, MEM.url);
  assert.deepStrictEqual(flags(d, 'db'), ALL_ON);
  assert.deepStrictEqual(loadPushedMcpNames(d), ['mem']);
});

ok('a server the push does not mention stays; removed drops only the named one', () => {
  const d = folder(BOUND, SEEDED);
  assert.strictEqual(push(d, { mcpServers: { mem: MEM, extra: EXTRA } }), true);
  assert.strictEqual(push(d, { mcpServers: {}, removed: ['extra'] }), true);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_ON);
  assert.strictEqual(placed(d, 'mem').mcpEntry.url, MEM.url);
  assert.deepStrictEqual(flags(d, 'extra'), ALL_OFF);
  assert.deepStrictEqual(leaks(d, 'extra-secret-bbb'), []);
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

ok('attached folder: enabled:false and removed leave .mcp.json alone and drop the loop copies', () => {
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
  assert.strictEqual(push(d, { mcpServers: {}, removed: ['mem'] }), true);
  assert.deepStrictEqual(json(path.join(d, '.autodev', 'mcp-remote.json')).mcpServers, {});
  assert.ok(!json(path.join(d, '.autodev', 'claude-mcp.json')).mcpServers.mem);
  assert.ok(json(path.join(d, '.autodev', 'claude-mcp.json')).mcpServers.db);
  assert.deepStrictEqual(leaks(d, 'mem-secret-aaa'), []);
  assert.strictEqual(read(path.join(d, '.mcp.json')), mine);
  assert.strictEqual(push(d, { mcpServers: {}, removed: ['mem'] }), false, 'repeating the unload changes nothing');
});

ok('mcpUpdateEnabled does not wipe a user server when the frame carries removed', () => {
  const d = folder(BOUND, SEEDED);
  assert.strictEqual(push(d, { mcpServers: { mem: MEM, tool: TOOL }, removed: [] }, true), true);
  assert.deepStrictEqual(json(path.join(d, '.mcp.json')).mcpServers.db.command, 'db-mcp');
  assert.ok(loadProjectUserMcp(d).tool);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_ON);
  assert.ok(json(path.join(d, 'opencode.json')).mcp.notes);
  // The office turns mem off beside an http sibling. The user server stays.
  assert.strictEqual(push(d, { mcpServers: { github: GITHUB }, removed: ['mem'] }, true), true);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_OFF);
  assert.deepStrictEqual(leaks(d, 'mem-secret-aaa'), []);
  assert.deepStrictEqual(flags(d, 'github'), ALL_ON);
  assert.ok(loadProjectUserMcp(d).tool, 'stdio sibling not listed in removed stays');
  assert.strictEqual(json(path.join(d, '.mcp.json')).mcpServers.db.command, 'db-mcp');
  assert.ok(json(path.join(d, 'opencode.json')).mcp.notes);
  assert.strictEqual(push(d, { mcpServers: { github: GITHUB }, removed: ['mem'] }, true), false, 'same frame again is a no-op');
});

ok('the only office server is unloaded by an empty mcpServers plus removed', () => {
  const d = folder(BOUND, SEEDED);
  assert.strictEqual(push(d, { mcpServers: { mem: MEM } }), true);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_ON);
  const globalCopilot = path.join(HOME, '.copilot', 'mcp-config.json');
  fs.mkdirSync(path.dirname(globalCopilot), { recursive: true });
  fs.writeFileSync(globalCopilot, JSON.stringify({
    mcpServers: {
      mem: { type: 'http', url: MEM.url, headers: MEM.headers },
      notes: { command: 'notes-bin', args: [] },
    },
  }));
  assert.strictEqual(push(d, { mcpServers: {}, removed: ['mem'] }), true);
  assert.ok(!json(globalCopilot).mcpServers.mem, 'stale global copilot copy removed');
  assert.ok(json(globalCopilot).mcpServers.notes, 'foreign global copilot server kept');
  assert.deepStrictEqual(flags(d, 'mem'), ALL_OFF);
  assert.deepStrictEqual(leaks(d, 'mem-secret-aaa'), []);
  assert.deepStrictEqual(flags(d, 'db'), ALL_ON);
  assert.deepStrictEqual(loadPushedMcpNames(d), []);
  const back = { ...MEM, headers: { Authorization: 'Bearer mem-secret-re' } };
  assert.strictEqual(push(d, { mcpServers: { mem: back } }), true, 're-enable after removal');
  assert.deepStrictEqual(flags(d, 'mem'), ALL_ON);
  assert.strictEqual(placed(d, 'mem').mcpEntry.headers.Authorization, 'Bearer mem-secret-re');
  assert.strictEqual(push(d, { mcpServers: { mem: back } }), false, 'the same push again changes nothing');
});

ok('removed unloads the office server when the only siblings are stdio and mcpUpdateEnabled is off', () => {
  const d = folder(BOUND, SEEDED);
  assert.strictEqual(push(d, { mcpServers: { mem: MEM, tool: TOOL }, removed: [] }, true), true);
  assert.ok(loadProjectUserMcp(d).tool);
  assert.strictEqual(json(path.join(d, '.mcp.json')).mcpServers.db.command, 'db-mcp');
  // Opt-in is off. The stdio body is refused, which must not keep mem loaded.
  assert.strictEqual(push(d, { mcpServers: { tool: TOOL }, removed: ['mem'] }, false), true);
  assert.deepStrictEqual(flags(d, 'mem'), ALL_OFF);
  assert.deepStrictEqual(leaks(d, 'mem-secret-aaa'), []);
  assert.ok(loadProjectUserMcp(d).tool, 'the stdio server this CLI already wrote stays');
  assert.strictEqual(json(path.join(d, '.mcp.json')).mcpServers.db.command, 'db-mcp');
  assert.ok(json(path.join(d, 'opencode.json')).mcp.notes);
  assert.deepStrictEqual(flags(d, 'db'), ALL_ON);
});

ok('a user server that replaced an office server of the same name survives removed', () => {
  const d = folder(BOUND, SEEDED);
  assert.strictEqual(push(d, { mcpServers: { mem: MEM } }), true);
  assert.ok(read(path.join(d, '.grok', 'config.toml')).includes('mem-secret-aaa'));
  const mine = { type: 'http', url: 'https://mine.example.test/mcp', headers: { Authorization: 'Bearer user-secret-eee' } };
  const all = json(path.join(d, '.mcp.json'));
  all.mcpServers.mem = mine;
  fs.writeFileSync(path.join(d, '.mcp.json'), JSON.stringify(all));
  assert.strictEqual(push(d, { mcpServers: {}, removed: ['mem'] }), false);
  assert.deepStrictEqual(json(path.join(d, '.mcp.json')).mcpServers.mem, mine);
  assert.ok(!loadPushedMcpNames(d).includes('mem'));
  assert.deepStrictEqual(leaks(d, 'mem-secret-aaa'), [], 'the office key is not kept under the user server');
  assert.ok(leaks(d, 'user-secret-eee').length > 0);
  assert.deepStrictEqual(flags(d, 'db'), ALL_ON);
});

ok('a user server with the same name survives removed, and a removed http sibling does not', () => {
  const mine = { type: 'http', url: 'https://mine.example.test/mcp', headers: { Authorization: 'Bearer user-secret-ddd' } };
  const d = folder(BOUND, {
    ...SEEDED,
    mcp: { mcpServers: { ...LOCAL_MCP.mcpServers, mem: mine } },
  });
  assert.strictEqual(push(d, { mcpServers: {}, removed: ['mem'] }), false);
  assert.deepStrictEqual(json(path.join(d, '.mcp.json')).mcpServers.mem, mine);
  assert.ok(leaks(d, 'user-secret-ddd').length > 0, 'the user key stays');
  // An office server under another name can still be removed beside an http sibling.
  assert.strictEqual(push(d, { mcpServers: { extra: EXTRA, github: GITHUB }, removed: [] }), true);
  assert.strictEqual(push(d, { mcpServers: { github: GITHUB }, removed: ['extra'] }), true);
  assert.deepStrictEqual(flags(d, 'extra'), ALL_OFF);
  assert.deepStrictEqual(leaks(d, 'extra-secret-bbb'), []);
  assert.deepStrictEqual(flags(d, 'github'), ALL_ON);
  assert.deepStrictEqual(json(path.join(d, '.mcp.json')).mcpServers.mem, mine);
  assert.strictEqual(json(path.join(d, '.mcp.json')).mcpServers.db.command, 'db-mcp');
});

ok('enabled false, the string "false", and 0 store no key, including when program pushes are on', () => {
  for (const flag of [false, 'false', 0, '0']) {
    const d = folder(BOUND, SEEDED);
    assert.strictEqual(push(d, { mcpServers: { mem: MEM } }), true);
    assert.strictEqual(applyPushedMcp(d, { mem: { ...MEM, enabled: flag } }, false, () => {}), true, `off via ${JSON.stringify(flag)}`);
    assert.deepStrictEqual(flags(d, 'mem'), ALL_OFF);
    assert.deepStrictEqual(leaks(d, 'mem-secret-aaa'), []);
    assert.ok(!json(path.join(d, '.autodev', 'mcp-disabled.json')));
    assert.strictEqual(json(path.join(d, '.mcp.json')).mcpServers.db.command, 'db-mcp');
  }
  const opted = folder(BOUND, SEEDED);
  assert.strictEqual(push(opted, { mcpServers: { mem: MEM }, removed: [] }, true), true);
  assert.strictEqual(json(path.join(opted, '.mcp.json')).mcpServers.db.command, 'db-mcp');
  // An older sender (no `removed`) with the opt-in still replaces user entries.
  // The switched-off office entry must not leave its key behind either way.
  assert.strictEqual(applyPushedMcp(opted, { mem: { ...MEM, enabled: 'false' } }, true, () => {}), true);
  assert.deepStrictEqual(flags(opted, 'mem'), ALL_OFF);
  assert.deepStrictEqual(leaks(opted, 'mem-secret-aaa'), []);
  assert.ok(!json(path.join(opted, '.autodev', 'mcp-disabled.json')));
});

console.log(`pushed MCP enabled/removal smoke: ${pass} passed`);
process.exit(0);
