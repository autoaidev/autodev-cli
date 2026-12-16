// attached-folder round-5 smoke (minors before release):
//   item 3  an INHERITED AUTODEV_ATTACHED env is never persisted into
//           settings.json — only the folder's own flag, an explicit `attached`
//           bind option, or a positive match in a READABLE character-folders.json;
//           `autodev connect` / `autodev office` drop the env at startup, while
//           `autodev start`-style runtime reads keep it.
//   item 4  the JSONC/unparseable refusal applies to the file that is WRITTEN
//           (.autodev/settings.json), not a commented legacy .vscode/autodev.json.
//   item 5  `autodev office`: a refused bind is logged ONCE per character and its
//           credentials are not refetched until its settings file changes.
// Key values are never printed. Run: node test/attachedFolderR5.smoke.mjs (after build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TMPROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-att5-'));
const FAKE_HOME = path.join(TMPROOT, 'home');
fs.mkdirSync(path.join(FAKE_HOME, '.autodev'), { recursive: true });
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
delete process.env.AUTODEV_ATTACHED;
delete process.env.AUTODEV_LOOP_ROOT;

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'out');
const CLI = path.join(OUT, 'cli.js');
const { applyWsUrl } = await import(path.join(OUT, 'connect.js'));
const { isAttachedRoot } = await import(path.join(OUT, 'core/attachedFolder.js'));

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
let n = 0;
const dir = (p = 'd') => { const d = path.join(TMPROOT, `${p}-${n++}`); fs.mkdirSync(d, { recursive: true }); return d; };
const write = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
const read = (f) => fs.readFileSync(f, 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const settingsOf = (d) => JSON.parse(read(path.join(d, '.autodev', 'settings.json'))); // never printed
const WS = 'wss://office.example/ws?token=agt_R5SECRET&endpoint=alice';
const CF = path.join(FAKE_HOME, '.autodev', 'character-folders.json');
const quiet = (fn) => { const w = process.stdout.write; process.stdout.write = () => true; try { return fn(); } finally { process.stdout.write = w; } };
const resetHome = () => { for (const f of ['.claude.json', '.claude', '.copilot']) { fs.rmSync(path.join(FAKE_HOME, f), { recursive: true, force: true }); } };

console.log('attachedFolderR5 smoke');

// ── item 3 ────────────────────────────────────────────────────────────────
await ok('item 3: an inherited AUTODEV_ATTACHED is never written into settings.json by a bind', () => {
  const d = dir('envonly');
  process.env.AUTODEV_ATTACHED = '1';
  try { quiet(() => applyWsUrl(d, WS)); } finally { delete process.env.AUTODEV_ATTACHED; }
  const s = settingsOf(d);
  assert.notEqual(s.attachedFolder, true, 'env must not be persisted');
  assert.equal(s.autoStartLoop, true, 'a normal bind');
  resetHome();
});

await ok('item 3: persisted only from the folder flag, an explicit option, or a READABLE folder-map match (current or released)', () => {
  const flag = dir('flag');
  write(path.join(flag, '.autodev', 'settings.json'), JSON.stringify({ attachedFolder: true }));
  quiet(() => applyWsUrl(flag, WS));
  assert.equal(settingsOf(flag).attachedFolder, true);
  const opt = dir('opt');
  quiet(() => applyWsUrl(opt, WS, { attached: true }));
  assert.equal(settingsOf(opt).attachedFolder, true);
  const cur = dir('cur'); const rel = dir('rel'); const corrupt = dir('corrupt');
  fs.writeFileSync(CF, JSON.stringify({ version: 1, offices: { o: { a: { path: cur, slug: 'a' } } }, released: [rel] }));
  quiet(() => applyWsUrl(cur, WS));
  quiet(() => applyWsUrl(rel, WS));
  assert.equal(settingsOf(cur).attachedFolder, true, 'current entry');
  assert.equal(settingsOf(rel).attachedFolder, true, 'released entry');
  fs.writeFileSync(CF, `{ "offices": { "o": { "a": { "path": ${JSON.stringify(corrupt)} } } }, broken`);
  quiet(() => applyWsUrl(corrupt, WS));
  assert.notEqual(settingsOf(corrupt).attachedFolder, true, 'an unreadable map is no evidence');
  fs.rmSync(CF);
  resetHome();
});

await ok('item 3: `autodev connect` with an inherited AUTODEV_ATTACHED=1 binds a normal folder; runtime reads still honour the env', () => {
  const d = dir('cliconnect');
  const HOME = dir('home2');
  const r = spawnSync(process.execPath, [CLI, 'connect', d, '--url', WS], {
    encoding: 'utf8', env: { ...process.env, HOME, USERPROFILE: HOME, AUTODEV_ATTACHED: '1', NO_COLOR: '1' },
  });
  assert.equal(r.status, 0, (r.stderr || '').replace(/agt_[A-Za-z0-9_]+/g, 'agt_***'));
  const s = settingsOf(d);
  assert.notEqual(s.attachedFolder, true);
  assert.equal(s.autoStartLoop, true);
  assert.ok(!fs.existsSync(path.join(d, '.autodev', 'claude-settings.json')), 'normal-mode bind, not attached-mode');
  // The loop's RUNTIME check still reads the env (the app sets it on a positive match only).
  process.env.AUTODEV_ATTACHED = '1';
  try { assert.equal(isAttachedRoot(dir('rt')), true); } finally { delete process.env.AUTODEV_ATTACHED; }
});

// ── item 4 ────────────────────────────────────────────────────────────────
await ok('item 4: a commented LEGACY .vscode/autodev.json does not block connect (and is not rewritten)', () => {
  const d = dir('legacy');
  const legacy = path.join(d, '.vscode', 'autodev.json');
  const text = '{\n  // old notes\n  "provider": "claude-cli",\n}\n';
  write(legacy, text);
  quiet(() => applyWsUrl(d, WS));
  assert.equal(read(legacy), text);
  assert.equal(settingsOf(d).provider, 'claude-cli', 'legacy values carried into the canonical file');
  assert.equal(settingsOf(d).webhookSlug, 'alice');
  resetHome();
});

await ok('item 4: the canonical settings.json — JSONC: "Remove the comments from <file>, then connect again."', () => {
  const d = dir('canon');
  const f = path.join(d, '.autodev', 'settings.json');
  write(f, '{\n  // x\n  "provider": "claude-cli"\n}\n');
  assert.throws(() => applyWsUrl(d, WS), (e) => e.message === `Remove the comments from ${f}, then connect again.`);
  assert.ok(read(f).includes('// x'));
  const u = dir('unparse');
  const g = path.join(u, '.autodev', 'settings.json');
  write(g, '{ broken');
  assert.throws(() => applyWsUrl(u, WS), (e) => e.message.startsWith(`Fix ${g} (it is not valid JSON`) && e.message.endsWith('then connect again.'));
  assert.equal(read(g), '{ broken');
});

// ── item 5 ────────────────────────────────────────────────────────────────
{
  const T = dir('office');
  const HOME = path.join(T, 'home');
  fs.mkdirSync(path.join(HOME, '.autodev'), { recursive: true });
  const proj = path.join(T, 'proj');
  fs.mkdirSync(proj);
  execFileSync('git', ['init', '-q'], { cwd: proj });
  const f = path.join(proj, '.autodev', 'settings.json');
  write(f, '{\n  // mine\n  "provider": "dummy"\n}\n');
  fs.writeFileSync(path.join(HOME, '.autodev', 'character-folders.json'), JSON.stringify({ version: 1, offices: { team: { a1: { path: proj, slug: 'alice' } } } }));
  let creds = 0;
  const TOKEN = 'pat_test_att5';
  const srv = http.createServer((req, res) => {
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { return send(401, {}); }
    const p = new URL(req.url, 'http://x').pathname;
    if (p === '/api/offices') { return send(200, { success: true, data: [{ slug: 'team' }] }); }
    if (p === '/api/user') { return send(200, { name: 'T' }); }
    if (p === '/api/offices/team') { return send(200, { success: true, data: { office: { slug: 'team' } } }); }
    if (p === '/api/offices/team/agents') { return send(200, { success: true, data: [{ id: 'a1', slug: 'alice', name: 'Alice', isConnected: false }] }); }
    if (p === '/api/offices/team/agents/a1/credentials') { creds++; return send(200, { success: true, data: { wsUrl: `ws://${req.headers.host}/ws?token=agt_alice_secret&endpoint=alice` } }); }
    return send(404, {});
  });
  const socks = new Set();
  srv.on('connection', (s) => { socks.add(s); s.on('close', () => socks.delete(s)); });
  srv.on('upgrade', (_q, sock) => { sock.on('error', () => {}); sock.end('HTTP/1.1 404 Not Found\r\n\r\n'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const env = { ...process.env, HOME, USERPROFILE: HOME, NO_COLOR: '1', GIT_CONFIG_GLOBAL: '/dev/null', AUTODEV_ATTACHED: '1' };
  for (const k of ['AUTODEV_SERVER_URL', 'AUTODEV_OFFICE_TOKEN', 'AUTODEV_PAT', 'AUTODEV_WORKSPACE_ROOT', 'AUTODEV_EXIT_WITH_PARENT', 'AUTODEV_LOOP_ROOT']) { delete env[k]; }
  const sup = spawn(process.execPath, [CLI, 'office', 'team', '--url', `http://127.0.0.1:${srv.address().port}`, '--token', TOKEN,
    '--base-dir', path.join(T, 'office'), '-p', 'dummy', '--interval', '1'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  sup.stdout.on('data', (d) => { out += d; });
  sup.stderr.on('data', (d) => { out += d; });
  const clean = () => out.replace(/\x1b\[[0-9;]*m/g, '').replace(/agt_[A-Za-z0-9_]+/g, 'agt_***');
  try {
    await sleep(6000); // ~5 polls with a refused bind
    await ok('item 5: a refused bind is logged ONCE and its credentials are not refetched every poll', () => {
      const c = clean();
      assert.equal((c.match(/Alice: not started — .*settings\.json couldn't be updated/g) || []).length, 1, c.slice(-2000));
      assert.equal(creds, 1, `credentials fetched ${creds}x`);
      assert.ok(read(f).includes('// mine'), 'file untouched');
    });
    // The user fixes the file → the next poll retries once and starts it.
    write(f, '{ "provider": "dummy" }\n');
    const until = Date.now() + 30000;
    while (Date.now() < until && !/▶ Alice/.test(clean())) { await sleep(200); }
    await ok('item 5: once the settings file changes the character is retried (once) and starts', () => {
      assert.ok(/▶ Alice .*\(its own folder\)/.test(clean()), clean().slice(-2000));
      assert.equal(creds, 2);
      assert.equal(settingsOf(proj).attachedFolder, true);
    });
  } finally {
    sup.kill('SIGINT');
    await Promise.race([new Promise((r) => sup.once('exit', r)), sleep(15000)]);
    if (sup.exitCode === null && sup.signalCode === null) { sup.kill('SIGKILL'); }
    for (const s of socks) { s.destroy(); }
    await new Promise((r) => { srv.close(() => r()); setTimeout(r, 2000).unref?.(); });
  }
}

try { fs.rmSync(TMPROOT, { recursive: true, force: true }); } catch { /* */ }
console.log(`\nattachedFolderR5 smoke: ${pass} passed`);
process.exit(0);
