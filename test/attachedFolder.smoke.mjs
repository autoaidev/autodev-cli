// attached-folder smoke — an office character attached to the USER'S OWN repo
// runs in LOW-FOOTPRINT mode, and every config writer refuses a file it cannot
// parse instead of starting fresh (review findings B1, B3, M4–M8, Minor 4).
//
//   unit: jsoncFile refuse/JSONC edit, projectMcp + ConfigManager + hooks +
//         settings + mcpManager refuse-unparseable, replaceProjectBuiltinMcp
//         user-pixel-office guard, office-skill guard (M8), file browser
//         delete/rename refused (M7), hook-script loop gate (M4), attached MCP
//         wiring (one office connection, per-process files only).
//   e2e : `autodev office <slug> -p dummy` against a real `git init` repo with
//         COMMITTED user files (a commented JSONC .mcp.json — tracked in one
//         variant, untracked in the other — CLAUDE.md, AGENTS.md, a user TODO.md,
//         .claude/settings.json, a user skill): bind + start + a dummy turn, then
//         every tracked file is byte-identical, the user TODO.md is not consumed,
//         nothing git-visible holds an agent key and nothing outside .autodev/
//         shows up in `git status`.
// Key values are NEVER printed — presence is asserted as a boolean.
// Run: node test/attachedFolder.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const TMPROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-att-'));
const FAKE_HOME = path.join(TMPROOT, 'home');
fs.mkdirSync(FAKE_HOME, { recursive: true });
// In-process units below must never touch the real ~/.claude.json etc.
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'out');
const imp = (p) => import(path.join(OUT, p));
const { readJsonConfig, updateJsonConfig, ConfigParseError, ConfigJsoncError, stripJsonc } = await imp('core/jsoncFile.js');
const { saveProjectUserMcp, replaceProjectBuiltinMcp, loadProjectUserMcp } = await imp('core/projectMcp.js');
const { ConfigManager } = await imp('configManager.js');
const { installClaudeHooks, hookScriptBodies } = await imp('hooksManager.js');
const { mergeSettingsForRoot } = await imp('core/settingsLoader.js');
const { McpServerManager } = await imp('mcpManager.js');
const { saveProjectSkills } = await imp('core/projectSkills.js');
const { handleFbRequest } = await imp('fileBrowser.js');
const { claudeAttachedArgs, resolveTodoPath, isAttachedRoot } = await imp('core/attachedFolder.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
let n = 0;
const dir = (p = 'd') => { const d = path.join(TMPROOT, `${p}-${n++}`); fs.mkdirSync(d, { recursive: true }); return d; };
const write = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
const read = (f) => fs.readFileSync(f, 'utf8');
const BROKEN = '{ "mcpServers": { "mine": { "command": "x" } \n'; // missing braces — does not parse
const JSONC_MCP = `{
  // my servers — hand-written
  "mcpServers": {
    "my-db": { "command": "db-mcp", "args": ["--ro"] }, /* keep me */
    "remote-docs": { "type": "http", "url": "https://docs.example/mcp" },
  },
}
`;

console.log('attachedFolder smoke');

// ── B1: refuse unparseable, edit JSONC in place ───────────────────────────
await ok('jsoncFile: JSONC parses; unparseable → ok:false; update refuses + leaves bytes', () => {
  const d = dir();
  const f = path.join(d, 'a.json');
  write(f, JSONC_MCP);
  const r = readJsonConfig(f);
  assert.equal(r.ok, true);
  assert.deepEqual(Object.keys(r.value.mcpServers), ['my-db', 'remote-docs']);
  write(f, BROKEN);
  assert.equal(readJsonConfig(f).ok, false);
  assert.throws(() => updateJsonConfig(f, (c) => { c.x = 1; }), ConfigParseError);
  assert.equal(read(f), BROKEN);
});

await ok('jsoncFile: a JSONC file is read but never rewritten (comments would be lost)', () => {
  const d = dir();
  const f = path.join(d, 'a.json');
  write(f, JSONC_MCP);
  assert.equal(updateJsonConfig(f, () => {}), 'unchanged');
  assert.throws(() => updateJsonConfig(f, (c) => { c.mcpServers['new-one'] = { command: 'n' }; }), ConfigJsoncError);
  assert.equal(read(f), JSONC_MCP);
  // strings that look like comments / URLs survive the strip
  assert.deepEqual(JSON.parse(stripJsonc('{"u":"https://x//y","c":"/* no */", /* yes */ "a":[1,2,],}')), { u: 'https://x//y', c: '/* no */', a: [1, 2] });
  // plain JSON is rewritten as before
  const g = path.join(d, 'b.json');
  write(g, '{"a":1}');
  assert.equal(updateJsonConfig(g, (c) => { c.b = 2; }), 'written');
  assert.deepEqual(JSON.parse(read(g)), { a: 1, b: 2 });
});

await ok('projectMcp: an unparseable .mcp.json is never rewritten (save + builtin replace throw)', () => {
  const d = dir();
  write(path.join(d, '.mcp.json'), BROKEN);
  assert.throws(() => saveProjectUserMcp(d, { a: { command: 'a' } }), ConfigParseError);
  assert.throws(() => replaceProjectBuiltinMcp(d, { memory: { command: 'npx', args: [] } }), ConfigParseError);
  assert.equal(read(path.join(d, '.mcp.json')), BROKEN);
});

await ok('projectMcp: a commented .mcp.json is read (user servers kept) but never rewritten', () => {
  const d = dir();
  write(path.join(d, '.mcp.json'), JSONC_MCP);
  assert.deepEqual(Object.keys(loadProjectUserMcp(d)).sort(), ['my-db', 'remote-docs']);
  assert.throws(() => replaceProjectBuiltinMcp(d, { memory: { command: 'npx', args: ['-y', 'mem'] } }), ConfigJsoncError);
  const logs = [];
  ConfigManager.syncProjectMcpServers(d, (m) => logs.push(m));
  assert.equal(read(path.join(d, '.mcp.json')), JSONC_MCP);
  // the fan-out still carries the user's servers (read from the JSONC file)
  assert.ok(JSON.parse(read(path.join(d, '.vscode', 'mcp.json'))).servers['my-db']);
  assert.ok(logs.some((m) => /comments or trailing commas/.test(m)), logs.join('\n'));
});

await ok('M5: replaceProjectBuiltinMcp never overwrites a USER pixel-office entry', () => {
  const d = dir();
  const mine = { command: '/opt/my/office-bridge', args: ['--mine'] };
  write(path.join(d, '.mcp.json'), JSON.stringify({ mcpServers: { 'pixel-office': mine } }));
  const { skipped } = replaceProjectBuiltinMcp(d, { 'pixel-office': { command: 'autodev', args: ['mcp-operate', '.'] } });
  assert.deepEqual(skipped, ['pixel-office']);
  assert.deepEqual(JSON.parse(read(path.join(d, '.mcp.json'))).mcpServers['pixel-office'], mine);
});

await ok('ConfigManager: unparseable .mcp.json → whole MCP sync skipped (no fan-out files), logged', () => {
  const d = dir();
  write(path.join(d, '.mcp.json'), BROKEN);
  const logs = [];
  ConfigManager.syncProjectMcpServers(d, (m) => logs.push(m));
  assert.equal(read(path.join(d, '.mcp.json')), BROKEN);
  for (const f of ['.vscode/mcp.json', 'opencode.json', '.grok/config.toml', '.claude/settings.json']) {
    assert.ok(!fs.existsSync(path.join(d, f)), `${f} written`);
  }
  assert.ok(logs.some((m) => /does not parse/.test(m)), logs.join('\n'));
});

await ok('ConfigManager._mergeJson: unparseable .claude/settings.json / .vscode/mcp.json left byte-identical', () => {
  const d = dir();
  write(path.join(d, '.claude', 'settings.json'), BROKEN);
  write(path.join(d, '.vscode', 'mcp.json'), BROKEN);
  const logs = [];
  ConfigManager.applyClaudePermissions(d, (m) => logs.push(m));
  ConfigManager.syncProjectMcpServers(d, (m) => logs.push(m));
  assert.equal(read(path.join(d, '.claude', 'settings.json')), BROKEN);
  assert.equal(read(path.join(d, '.vscode', 'mcp.json')), BROKEN);
  assert.ok(logs.some((m) => /refusing to modify/.test(m)), logs.join('\n'));
});

await ok('hooks + settings + mcpManager writers refuse an unparseable file', () => {
  const d = dir();
  const cs = path.join(d, '.claude', 'settings.json');
  write(cs, BROKEN);
  assert.throws(() => installClaudeHooks(d), ConfigParseError);
  assert.equal(read(cs), BROKEN);
  const sf = path.join(d, '.autodev', 'settings.json');
  write(sf, BROKEN);
  mergeSettingsForRoot(d, { gitEnabled: true });
  assert.equal(read(sf), BROKEN);
  const cj = path.join(FAKE_HOME, '.claude.json');
  write(cj, BROKEN);
  assert.throws(() => McpServerManager.enableForClaudeProject(d, ['x']), ConfigParseError);
  assert.equal(read(cj), BROKEN);
  fs.rmSync(cj);
});

// ── M8: office skill sync never overwrites a user skill ───────────────────
await ok('M8: saveProjectSkills skips an existing skill that is not in AutoDev\'s manifest', () => {
  const d = dir();
  const mine = path.join(d, '.claude', 'skills', 'deploy', 'SKILL.md');
  write(mine, 'my own deploy skill\n');
  const { written } = saveProjectSkills(d, [
    { name: 'deploy', description: 'office deploy', body: 'office body' },
    { name: 'office-only', description: 'x', body: 'y' },
  ]);
  assert.deepEqual(written, ['office-only']);
  assert.equal(read(mine), 'my own deploy skill\n');
  // A skill WE wrote is still updated on the next sync.
  saveProjectSkills(d, [{ name: 'office-only', description: 'x2', body: 'y2' }]);
  assert.ok(read(path.join(d, '.claude', 'skills', 'office-only', 'SKILL.md')).includes('y2'));
});

// ── Attached-mode units ──────────────────────────────────────────────────
const attachedRoot = (extra = {}) => {
  const d = dir('att');
  fs.mkdirSync(path.join(d, '.git', 'info'), { recursive: true });
  write(path.join(d, '.autodev', 'settings.json'), JSON.stringify({
    attachedFolder: true, gitIgnoreMode: 'exclude',
    wsUrl: 'ws://127.0.0.1:9/ws?token=agt_unit_secret&endpoint=alice', ...extra,
  }, null, 2));
  return d;
};

await ok('M7: file browser refuses delete/rename in an attached folder (even when enabled)', () => {
  const d = attachedRoot({ enableFileBrowser: true });
  write(path.join(d, 'keep.txt'), 'k');
  const frames = [];
  for (const action of ['delete', 'rename']) {
    handleFbRequest({ root: d, enabled: true, requestId: action, action, relPath: 'keep.txt', newPath: 'moved.txt', sendFrame: (f) => frames.push(f) });
  }
  assert.ok(frames.every((f) => f.ok === false && /disabled in an attached folder/.test(f.error)), JSON.stringify(frames));
  assert.equal(read(path.join(d, 'keep.txt')), 'k');
  assert.ok(!fs.existsSync(path.join(d, 'moved.txt')));
});

await ok('M4: hook script drops events in an attached folder unless AUTODEV_LOOP_ROOT is this root', () => {
  const { append } = hookScriptBodies();
  const runHook = (root, env) => {
    const script = path.join(root, '.autodev', 'scripts', 'hook-append.mjs');
    write(script, append);
    const sink = path.join(root, '.autodev', 'hooks-events.jsonl');
    const e = { ...process.env }; delete e.AUTODEV_LOOP_ROOT; Object.assign(e, env);
    spawnSync(process.execPath, [script, sink], { input: '{"hook_event_name":"PreToolUse"}', env: e });
    return fs.existsSync(sink) ? read(sink).trim().split('\n').filter(Boolean).length : 0;
  };
  const att = attachedRoot();
  assert.equal(runHook(att, {}), 0, 'user session in attached folder must not report');
  assert.equal(runHook(att, { AUTODEV_LOOP_ROOT: path.join(TMPROOT, 'elsewhere') }), 0);
  assert.equal(runHook(att, { AUTODEV_LOOP_ROOT: att }), 1, 'the loop\'s own process reports');
  const plain = dir();
  write(path.join(plain, '.autodev', 'settings.json'), '{}');
  assert.equal(runHook(plain, {}), 1, 'non-attached workspace: unchanged');
});

await ok('attached MCP: only .autodev/ files, ONE office connection, user servers read-only', () => {
  // Earlier (non-attached) units legitimately wrote user-level files — start clean.
  for (const f of ['.claude.json', '.claude', '.copilot']) { fs.rmSync(path.join(FAKE_HOME, f), { recursive: true, force: true }); }
  const d = attachedRoot();
  write(path.join(d, '.mcp.json'), JSONC_MCP.replace('"remote-docs"', '"pixel-office-alice": { "command": "/x/autodev", "args": ["mcp-operate", "/p"] },\n    "remote-docs"'));
  const before = read(path.join(d, '.mcp.json'));
  ConfigManager.applyAll(d, () => {});
  assert.equal(read(path.join(d, '.mcp.json')), before);
  for (const f of ['.vscode/mcp.json', 'opencode.json', '.grok/config.toml', '.claude/settings.json', '.claude/settings.local.json']) {
    assert.ok(!fs.existsSync(path.join(d, f)), `${f} must not be written`);
  }
  for (const f of ['.claude.json', '.claude/settings.json', '.copilot/mcp-config.json']) {
    assert.ok(!fs.existsSync(path.join(FAKE_HOME, f)), `~/${f} must not be written`);
  }
  const servers = JSON.parse(read(path.join(d, '.autodev', 'claude-mcp.json'))).mcpServers;
  const office = Object.keys(servers).filter((k) => k.startsWith('pixel-office'));
  assert.deepEqual(office, ['pixel-office']);
  assert.ok(servers['my-db'] && servers['remote-docs'] && servers.memory);
  assert.ok(!JSON.stringify(servers).includes('agt_'), 'office entry is key-less');
  const oc = JSON.parse(read(path.join(d, '.autodev', 'opencode', 'opencode.json')));
  assert.deepEqual(Object.keys(oc.mcp).filter((k) => k.startsWith('pixel-office')), ['pixel-office']);
  const args = claudeAttachedArgs(d);
  assert.ok(args.includes('--strict-mcp-config') && args.includes('--mcp-config') && args.includes('--settings'), args.join(' '));
});

await ok('attached: the app\'s key-less office-mcp.json entry is the one office connection', () => {
  const d = attachedRoot();
  write(path.join(d, '.autodev', 'office-mcp.json'), JSON.stringify({ mcpServers: { 'pixel-office-alice': { command: '/home/u/.autodev/bin/autodev', args: ['mcp-operate', d] } } }));
  ConfigManager.syncProjectMcpServers(d, () => {});
  const servers = JSON.parse(read(path.join(d, '.autodev', 'claude-mcp.json'))).mcpServers;
  assert.deepEqual(servers['pixel-office'], { command: '/home/u/.autodev/bin/autodev', args: ['mcp-operate', d] });
  assert.equal(Object.keys(servers).filter((k) => k.startsWith('pixel-office')).length, 1);
});

await ok('attached: queue + notes default under .autodev/', () => {
  const d = attachedRoot();
  assert.ok(isAttachedRoot(d));
  assert.equal(resolveTodoPath(d, ''), path.join(d, '.autodev', 'TODO.md'));
  assert.equal(resolveTodoPath(d, 'q/T.md'), path.join(d, 'q', 'T.md'));
  const plain = dir();
  assert.equal(resolveTodoPath(plain, ''), path.join(plain, 'TODO.md'));
});

// ── e2e: `autodev office` in a real git repo ──────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (pred, ms, what) => {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await pred()) { return; } await sleep(150); }
  throw new Error(`timed out waiting for: ${what}`);
};
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
const CLI = path.join(OUT, 'cli.js');

/** Every file git can see (tracked + untracked-not-ignored). */
const gitVisible = (repo) => git(repo, 'ls-files', '-co', '--exclude-standard', '-z').split('\0').filter(Boolean);

function wsFrame(obj) {
  const p = Buffer.from(JSON.stringify(obj));
  const head = p.length < 126 ? Buffer.from([0x81, p.length])
    : Buffer.from([0x81, 126, (p.length >> 8) & 0xff, p.length & 0xff]);
  return Buffer.concat([head, p]);
}

/** A mock pixel-office: REST for `autodev office` + a WS that pushes `frames` once. */
async function mockOffice({ agents, credsFor, frames = [] }) {
  const TOKEN = 'pat_test_att';
  const SLUG = 'team';
  const srv = http.createServer((req, res) => {
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { return send(401, { message: 'Unauthenticated.' }); }
    const p = new URL(req.url, 'http://x').pathname;
    if (p === '/api/offices') { return send(200, { success: true, data: [{ slug: SLUG }] }); }
    if (p === '/api/user') { return send(200, { name: 'Tester' }); }
    if (p === `/api/offices/${SLUG}`) { return send(200, { success: true, data: { office: { slug: SLUG } } }); }
    if (p === `/api/offices/${SLUG}/agents`) { return send(200, { success: true, data: agents }); }
    const m = p.match(new RegExp(`^/api/offices/${SLUG}/agents/([^/]+)/credentials$`));
    if (m) { return send(200, { success: true, data: { wsUrl: `ws://${req.headers.host}/ws?token=agt_${credsFor(m[1])}_secret&endpoint=${credsFor(m[1])}` } }); }
    return send(404, { message: 'Not Found' });
  });
  const ws = { upgrades: 0, sockets: [] };
  srv.on('upgrade', (req, sock) => {
    sock.on('error', () => {});
    ws.sockets.push(sock);
    ws.upgrades++;
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    if (ws.upgrades === 1) { setTimeout(() => { for (const f of frames) { try { sock.write(wsFrame(f)); } catch { /* */ } } }, 1500); }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const close = () => new Promise((r) => {
    for (const k of ws.sockets) { try { k.destroy(); } catch { /* */ } }
    srv.closeAllConnections?.();
    srv.close(() => r());
    setTimeout(r, 2000).unref?.();
  });
  return { srv, ws, close, base: `http://127.0.0.1:${srv.address().port}`, TOKEN, SLUG };
}

const clean = (t) => t.replace(/\x1b\[[0-9;]*m/g, '').replace(/agt_[A-Za-z0-9_]+/g, 'agt_***');

function officeEnv(HOME) {
  const env = { ...process.env, HOME, USERPROFILE: HOME, NO_COLOR: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  for (const k of ['AUTODEV_SERVER_URL', 'AUTODEV_OFFICE_TOKEN', 'AUTODEV_PAT', 'AUTODEV_WORKSPACE_ROOT', 'AUTODEV_EXIT_WITH_PARENT', 'AUTODEV_LOOP_ROOT', 'AUTODEV_ATTACHED', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR']) { delete env[k]; }
  return env;
}

async function stopChild(sup) {
  sup.kill('SIGINT');
  await Promise.race([new Promise((r) => sup.once('exit', r)), sleep(10000)]);
  if (sup.exitCode === null && sup.signalCode === null) { sup.kill('SIGKILL'); }
}

/**
 * variant: 'tracked' | 'untracked' (.mcp.json committed or not);
 * mono: the attached folder is packages/app inside a parent repo.
 * Every run also receives an office `mcp_update` frame (mcpUpdateEnabled on, as
 * the app seeds it) carrying a Bearer remote entry.
 */
async function e2e(variant, { mono = false } = {}) {
  const label = `${variant}${mono ? ', monorepo package' : ''}`;
  const T = dir(`e2e-${variant}${mono ? '-mono' : ''}`);
  const HOME = path.join(T, 'home');
  fs.mkdirSync(path.join(HOME, '.autodev'), { recursive: true });
  const top = path.join(T, 'repo');
  const repo = mono ? path.join(top, 'packages', 'app') : top; // the ATTACHED folder
  fs.mkdirSync(repo, { recursive: true });
  git(top, 'init', '-q');
  git(top, 'config', 'user.email', 't@example.test');
  git(top, 'config', 'user.name', 'T');
  const USER_FILES = {
    'CLAUDE.md': '# Project rules\n\nUse tabs.\n',
    'AGENTS.md': '# Agents\n\nBe careful.\n',
    'TODO.md': '# My TODO\n\n- [ ] user task one\n- [ ] user task two — complete this later\n',
    '.claude/settings.json': '{\n  // my claude settings\n  "permissions": { "allow": ["Bash(npm test)"] }\n}\n',
    '.claude/skills/my-skill/SKILL.md': '---\nname: my-skill\ndescription: mine\n---\nbody\n',
    '.gitignore': 'node_modules\n',
    'src/app.js': 'console.log(1)\n',
  };
  for (const [f, s] of Object.entries(USER_FILES)) { write(path.join(repo, f), s); }
  if (mono) { write(path.join(top, 'package.json'), '{ "private": true, "workspaces": ["packages/*"] }\n'); }
  // The untracked variant simulates the app's key-less `pixel-office-<slug>` entry.
  const mcpText = variant === 'untracked'
    ? JSONC_MCP.replace('"remote-docs"', '"pixel-office-alice": { "command": "/home/u/.autodev/bin/autodev", "args": ["mcp-operate", "/x"] },\n    "remote-docs"')
    : JSONC_MCP;
  write(path.join(repo, '.mcp.json'), mcpText);
  const relTop = (f) => path.relative(top, path.join(repo, f)).split(path.sep).join('/');
  git(top, 'add', '-A');
  if (variant === 'untracked') { git(top, 'rm', '-q', '--cached', relTop('.mcp.json')); }
  git(top, 'commit', '-q', '-m', 'init');
  const tracked = git(top, 'ls-files', '-z').split('\0').filter(Boolean);
  const snapshot = Object.fromEntries([...tracked, relTop('.mcp.json')].map((f) => [f, fs.readFileSync(path.join(top, f))]));
  const statusBefore = git(top, 'status', '--porcelain');
  // The app seeds the folder's settings (mcpUpdateEnabled ON) and a queued task
  // for the LOOP (its own queue: .autodev/TODO.md).
  write(path.join(repo, '.autodev', 'settings.json'), JSON.stringify({ attachedFolder: true, gitIgnoreMode: 'exclude', mcpUpdateEnabled: true }, null, 2));
  write(path.join(repo, '.autodev', 'TODO.md'), '# TODO\n\n- [ ] run `true` in the shell\n');

  const A = { id: 'a1', slug: 'alice', name: 'Alice', isConnected: false };
  fs.writeFileSync(path.join(HOME, '.autodev', 'character-folders.json'), JSON.stringify({
    version: 1, offices: { team: { a1: { path: repo, slug: 'alice', gitExclude: true } } },
  }));
  const office = await mockOffice({
    agents: [A], credsFor: () => 'alice',
    frames: [{ type: 'mcp_update', mcpServers: { 'synthetic-mem': { type: 'http', url: 'https://mem.example.test/mcp', headers: { Authorization: 'Bearer fake-bearer-value' } } } }],
  });
  const sup = spawn(process.execPath, [CLI, 'office', office.SLUG, '--url', office.base, '--token', office.TOKEN,
    '--base-dir', path.join(T, 'office'), '-p', 'dummy', '--no-watch'], { env: officeEnv(HOME), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  sup.stdout.on('data', (d) => { out += d; });
  sup.stderr.on('data', (d) => { out += d; });
  const msgs = path.join(repo, '.autodev', 'messages');
  const remote = path.join(repo, '.autodev', 'mcp-remote.json');
  try {
    await waitFor(() => fs.existsSync(msgs) && fs.readdirSync(msgs).some((f) => f.startsWith('temp_')), 45000,
      `a dummy turn in the attached folder (${label})`);
    await waitFor(() => fs.existsSync(remote), 20000, `the mcp_update frame handled (${label})`);
    await sleep(2500); // let the turn / restart settle
  } finally {
    await stopChild(sup);
    await office.close();
  }

  await ok(`e2e(${label}): bound + ran IN the folder, attached mode recorded, no auto-start`, () => {
    const s = JSON.parse(read(path.join(repo, '.autodev', 'settings.json')));
    assert.equal(s.attachedFolder, true);
    assert.equal(s.gitIgnoreMode, 'exclude');
    assert.equal(s.autoStartLoop, false, 'M6: never auto-start in an attached folder');
    assert.ok(/its own folder/.test(out.replace(/\x1b\[[0-9;]*m/g, '')), 'office output');
  });
  await ok(`e2e(${label}): every tracked user file (and .mcp.json) byte-identical — also after an office mcp_update`, () => {
    for (const [f, buf] of Object.entries(snapshot)) {
      assert.ok(fs.readFileSync(path.join(top, f)).equals(buf), `${f} changed`);
    }
    assert.equal(git(top, 'status', '--porcelain'), statusBefore, 'git status changed');
    const pushed = JSON.parse(read(remote)).mcpServers;
    assert.ok(pushed['synthetic-mem'], 'mcp_update stored in .autodev/mcp-remote.json');
    assert.ok(JSON.parse(read(path.join(repo, '.autodev', 'claude-mcp.json'))).mcpServers['synthetic-mem'], 'the loop gets the pushed server');
  });
  await ok(`e2e(${label}): the user's TODO.md was not consumed; the loop used .autodev/TODO.md`, () => {
    assert.equal(read(path.join(repo, 'TODO.md')), USER_FILES['TODO.md']);
    const combined = fs.readdirSync(msgs).filter((f) => f.startsWith('temp_')).map((f) => read(path.join(msgs, f))).join('\n');
    assert.ok(combined.includes(path.join(repo, '.autodev', 'TODO.md')), 'task points at .autodev/TODO.md');
    assert.ok(!combined.includes('user task one'), 'user TODO item dispatched');
    assert.ok(combined.includes('Attached folder — low-footprint rules'), 'per-turn rules delivered');
  });
  await ok(`e2e(${label}): no agent key or pushed bearer in any git-visible file; nothing new outside .autodev/`, () => {
    const visible = git(top, 'ls-files', '-co', '--exclude-standard', '-z').split('\0').filter(Boolean);
    const leaks = visible.filter((f) => { try { const t = read(path.join(top, f)); return t.includes('agt_') || t.includes('fake-bearer-value'); } catch { return false; } });
    assert.equal(leaks.length, 0, `git-visible files holding a secret: ${leaks.join(', ')}`);
    assert.ok(!visible.some((f) => f.split('/').includes('.autodev')), '.autodev/ is git-visible');
    const created = visible.filter((f) => !(f in snapshot));
    assert.deepEqual(created, [], `new git-visible files: ${created.join(', ')}`);
    const exclude = read(path.join(top, '.git', 'info', 'exclude'));
    assert.ok(exclude.includes(mono ? '/packages/app/.autodev/' : '.autodev/'), 'anchored exclude');
    // The key is where it belongs (owner-only, excluded): asserted as a boolean.
    assert.equal(read(path.join(repo, '.autodev', 'settings.json')).includes('agt_'), true);
  });
  await ok(`e2e(${label}): no repo/global provider config written; one office connection for the loop`, () => {
    for (const f of ['.vscode/mcp.json', 'opencode.json', '.grok/config.toml', '.claude/settings.local.json', 'SOUL.md', 'DONE.md', '.opencode', '.github']) {
      assert.ok(!fs.existsSync(path.join(repo, f)), `${f} created in the repo`);
    }
    for (const f of ['.claude.json', '.claude/settings.json', '.copilot/mcp-config.json']) {
      assert.ok(!fs.existsSync(path.join(HOME, f)), `~/${f} written`);
    }
    assert.ok(fs.existsSync(path.join(repo, '.autodev', 'SOUL.md')), 'SOUL.md lives under .autodev/');
    const servers = JSON.parse(read(path.join(repo, '.autodev', 'claude-mcp.json'))).mcpServers;
    assert.deepEqual(Object.keys(servers).filter((k) => k.startsWith('pixel-office')), ['pixel-office']);
    const cs = JSON.parse(read(path.join(repo, '.autodev', 'claude-settings.json')));
    assert.ok(cs.hooks && cs.hooks.PreToolUse, 'loop-only hooks live in .autodev/claude-settings.json');
    assert.ok(fs.existsSync(path.join(repo, '.autodev', 'claude', '.claude', 'skills', 'autodev', 'SKILL.md')), 'AutoDev skill kept out of the repo');
  });
}

// ── `autodev office`: session mode, corrupt mapping, fail-closed exclude ──
async function officePlacement() {
  const T = dir('office-place');
  const HOME = path.join(T, 'home');
  fs.mkdirSync(path.join(HOME, '.autodev'), { recursive: true });
  const mk = (name) => { const d = path.join(T, name); fs.mkdirSync(d); git(d, 'init', '-q'); return d; };
  const sessionDir = mk('session-proj');
  const trackedDir = mk('tracked-autodev');
  // A repo that COMMITS .autodev/settings.json: git can never ignore it → fail closed.
  write(path.join(trackedDir, '.autodev', 'settings.json'), '{ "note": "committed" }\n');
  git(trackedDir, 'add', '-A');
  git(trackedDir, '-c', 'user.email=t@e', '-c', 'user.name=T', 'commit', '-qm', 'i');
  const agents = [
    { id: 's1', slug: 'sam', name: 'Sam', isConnected: false },
    { id: 't1', slug: 'tia', name: 'Tia', isConnected: false },
  ];
  const cf = path.join(HOME, '.autodev', 'character-folders.json');
  const run = async () => {
    const office = await mockOffice({ agents, credsFor: (id) => (id === 's1' ? 'sam' : 'tia') });
    const sup = spawn(process.execPath, [CLI, 'office', office.SLUG, '--url', office.base, '--token', office.TOKEN,
      '--base-dir', path.join(T, 'office'), '-p', 'dummy', '--no-watch'], { env: officeEnv(HOME), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    sup.stdout.on('data', (d) => { out += d; });
    sup.stderr.on('data', (d) => { out += d; });
    await Promise.race([new Promise((r) => sup.once('exit', r)), sleep(20000)]);
    if (sup.exitCode === null && sup.signalCode === null) { await stopChild(sup); }
    await office.close();
    return out.replace(/\x1b\[[0-9;]*m/g, '');
  };

  fs.writeFileSync(cf, JSON.stringify({ version: 1, offices: { team: {
    s1: { path: sessionDir, slug: 'sam', mode: 'session' },
    t1: { path: trackedDir, slug: 'tia' },
  } } }));
  const out1 = await run();
  await ok('office: a mode:"session" character gets NO loop (logged once), and no default-folder fallback', () => {
    assert.ok(out1.includes(`Sam is operated by your own session in ${sessionDir} — no loop started`), out1);
    assert.ok(!fs.existsSync(path.join(sessionDir, '.autodev')), 'nothing written into the session folder');
    assert.ok(!fs.existsSync(path.join(T, 'office', 'sam')), 'no default folder');
    assert.ok(!/▶ .*Sam/.test(out1));
  });
  await ok('office: fail closed — a folder whose .autodev/ git tracks is refused, the key never written', () => {
    assert.ok(/Tia: not started — git tracks \.autodev\/settings\.json in this repo/.test(out1), out1);
    assert.equal(read(path.join(trackedDir, '.autodev', 'settings.json')), '{ "note": "committed" }\n');
    assert.ok(!fs.existsSync(path.join(T, 'office', 'tia')));
  });

  fs.writeFileSync(cf, '{ "version": 1, "offices": { broken');
  const out2 = await run();
  await ok('office: corrupt character-folders.json → nobody is placed (never the default folder)', () => {
    assert.ok(/Sam: not started — .*character-folders\.json can't be read/.test(out2), out2);
    assert.ok(/Tia: not started — .*character-folders\.json can't be read/.test(out2), out2);
    assert.ok(!fs.existsSync(path.join(T, 'office', 'sam')) && !fs.existsSync(path.join(T, 'office', 'tia')), 'no default folders');
  });
}

try {
  await e2e('tracked');
  await e2e('untracked');
  await e2e('tracked', { mono: true });
  await officePlacement();
} finally {
  try { fs.rmSync(TMPROOT, { recursive: true, force: true }); } catch { /* */ }
}

console.log(`\nattachedFolder smoke: ${pass} passed`);
process.exit(0);
