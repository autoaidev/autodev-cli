// attached-folder round-4 smoke (final pre-release review):
//   item 6  a JSONC / unparseable attached .autodev/settings.json must never
//           fail OPEN: applyWsUrl refuses to rewrite it (warnings.json records
//           it), keeps an existing attachedFolder, and `autodev office` skips
//           the character with no writes (regression of scratchpad t5.cjs).
//   item 5  the `autodev office` watcher re-reads ~/.autodev/character-folders.json
//           every poll: a running character switched to mode:'session' or
//           detached is STOPPED (folder untouched); a detached one continues in
//           its default folder; a session one gets no loop.
// Key values are never printed. Run: node test/attachedFolderR4.smoke.mjs (after build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TMPROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-att4-'));
const FAKE_HOME = path.join(TMPROOT, 'home');
fs.mkdirSync(path.join(FAKE_HOME, '.autodev'), { recursive: true });
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
delete process.env.AUTODEV_ATTACHED;
delete process.env.AUTODEV_LOOP_ROOT;

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'out');
const imp = (p) => import(path.join(OUT, p));
const { mergeSettingsForRoot, loadSettingsForRoot } = await imp('core/settingsLoader.js');
const { applyWsUrl } = await imp('connect.js');
const { isAttachedRoot } = await imp('core/attachedFolder.js');
const { readWarnings } = await imp('core/warnings.js');
const { readJsonConfig } = await imp('core/jsoncFile.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
let n = 0;
const dir = (p = 'd') => { const d = path.join(TMPROOT, `${p}-${n++}`); fs.mkdirSync(d, { recursive: true }); return d; };
const write = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
const read = (f) => fs.readFileSync(f, 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
const WS = 'wss://office.example/ws?token=agt_T5SECRET&endpoint=alice';
const JSONC_SETTINGS = '{\n  // my notes\n  "provider": "claude-cli",\n}\n';

console.log('attachedFolderR4 smoke');

// ── item 6: t5.cjs regression ─────────────────────────────────────────────
await ok('t5: JSONC settings.json — attach-merge refused, applyWsUrl REFUSES (no rewrite, warning recorded)', () => {
  const d = dir('t5');
  const f = path.join(d, '.autodev', 'settings.json');
  write(f, JSONC_SETTINGS);
  mergeSettingsForRoot(d, { attachedFolder: true, gitIgnoreMode: 'exclude', autoStartLoop: false });
  assert.throws(() => applyWsUrl(d, WS), /Remove the comments from .*settings\.json, then connect again\./);
  assert.equal(read(f), JSONC_SETTINGS, 'byte-identical');
  assert.ok(!read(f).includes('agt_'), 'key not written');
  for (const p of ['.claude', '.github', '.mcp.json', '.vscode', 'opencode.json']) { assert.ok(!fs.existsSync(path.join(d, p)), `${p} written`); }
  for (const p of ['.claude.json', '.claude']) { assert.ok(!fs.existsSync(path.join(FAKE_HOME, p)), `~/${p} written`); }
  assert.ok(readWarnings(d).some((w) => w.code === 'config-unparseable' && w.file === f));
});

await ok('t5: an unparseable settings.json is refused too', () => {
  const d = dir('t5b');
  const f = path.join(d, '.autodev', 'settings.json');
  write(f, '{ "attachedFolder": true, broken');
  assert.throws(() => applyWsUrl(d, WS), /Fix .*settings\.json \(it is not valid JSON.*then connect again\./);
  assert.equal(read(f), '{ "attachedFolder": true, broken');
});

await ok('applyWsUrl keeps attached mode: settings flag, or the character-folders placement when the flag is absent', () => {
  const d = dir('keep');
  write(path.join(d, '.autodev', 'settings.json'), JSON.stringify({ attachedFolder: true, gitIgnoreMode: 'exclude' }));
  applyWsUrl(d, WS);
  let s = JSON.parse(read(path.join(d, '.autodev', 'settings.json')));
  assert.equal(s.attachedFolder, true);
  assert.equal(s.autoStartLoop, false);
  assert.equal(isAttachedRoot(d), true);
  // (round 5: the AUTODEV_ATTACHED env is runtime-only and never persisted —
  // a placement in character-folders.json is what keeps it attached on disk)
  const e = dir('placed');
  fs.writeFileSync(path.join(FAKE_HOME, '.autodev', 'character-folders.json'), JSON.stringify({ version: 1, offices: { o: { x: { path: e, slug: 'x' } } } }));
  try { applyWsUrl(e, WS); } finally { fs.rmSync(path.join(FAKE_HOME, '.autodev', 'character-folders.json')); }
  s = JSON.parse(read(path.join(e, '.autodev', 'settings.json')));
  assert.equal(s.attachedFolder, true);
  assert.equal(s.autoStartLoop, false);
  for (const f of ['.claude.json', '.claude']) { fs.rmSync(path.join(FAKE_HOME, f), { recursive: true, force: true }); }
});

// ── `autodev office` e2e helpers ──────────────────────────────────────────
async function mockOffice(agents) {
  const TOKEN = 'pat_test_att4';
  const srv = http.createServer((req, res) => {
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { return send(401, { message: 'Unauthenticated.' }); }
    const p = new URL(req.url, 'http://x').pathname;
    if (p === '/api/offices') { return send(200, { success: true, data: [{ slug: 'team' }] }); }
    if (p === '/api/user') { return send(200, { name: 'Tester' }); }
    if (p === '/api/offices/team') { return send(200, { success: true, data: { office: { slug: 'team' } } }); }
    if (p === '/api/offices/team/agents') { return send(200, { success: true, data: agents }); }
    const m = p.match(/^\/api\/offices\/team\/agents\/([^/]+)\/credentials$/);
    if (m) { return send(200, { success: true, data: { wsUrl: `ws://${req.headers.host}/ws?token=agt_${m[1]}_secret&endpoint=${m[1]}` } }); }
    return send(404, { message: 'Not Found' });
  });
  const socks = new Set();
  srv.on('connection', (s) => { socks.add(s); s.on('close', () => socks.delete(s)); });
  srv.on('upgrade', (_req, sock) => { sock.on('error', () => {}); sock.end('HTTP/1.1 404 Not Found\r\n\r\n'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const close = () => new Promise((r) => { for (const s of socks) { s.destroy(); } srv.close(() => r()); setTimeout(r, 2000).unref?.(); });
  return { base: `http://127.0.0.1:${srv.address().port}`, TOKEN, close };
}
function officeEnv(HOME) {
  const env = { ...process.env, HOME, USERPROFILE: HOME, NO_COLOR: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  for (const k of ['AUTODEV_SERVER_URL', 'AUTODEV_OFFICE_TOKEN', 'AUTODEV_PAT', 'AUTODEV_WORKSPACE_ROOT', 'AUTODEV_EXIT_WITH_PARENT', 'AUTODEV_LOOP_ROOT', 'AUTODEV_ATTACHED', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR']) { delete env[k]; }
  return env;
}
const clean = (t) => t.replace(/\x1b\[[0-9;]*m/g, '');
const waitFor = async (pred, ms, what, out) => {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await pred()) { return; } await sleep(150); }
  throw new Error(`timed out waiting for: ${what}\n${clean(out()).replace(/agt_[A-Za-z0-9_]+/g, 'agt_***').slice(-3000)}`);
};
async function stopSup(sup) {
  sup.kill('SIGINT');
  await Promise.race([new Promise((r) => sup.once('exit', r)), sleep(15000)]);
  if (sup.exitCode === null && sup.signalCode === null) { sup.kill('SIGKILL'); }
}
const repo = (name, T) => { const d = path.join(T, name); fs.mkdirSync(d, { recursive: true }); git(d, 'init', '-q'); return d; };

// ── item 6 via `autodev office`: JSONC settings in the attached folder ────
{
  const T = dir('office-jsonc');
  const HOME = path.join(T, 'home');
  fs.mkdirSync(path.join(HOME, '.autodev'), { recursive: true });
  const proj = repo('proj', T);
  const f = path.join(proj, '.autodev', 'settings.json');
  write(f, JSONC_SETTINGS);
  fs.writeFileSync(path.join(HOME, '.autodev', 'character-folders.json'), JSON.stringify({ version: 1, offices: { team: { a1: { path: proj, slug: 'alice' } } } }));
  const office = await mockOffice([{ id: 'a1', slug: 'alice', name: 'Alice', isConnected: false }]);
  const sup = spawn(process.execPath, [path.join(OUT, 'cli.js'), 'office', 'team', '--url', office.base, '--token', office.TOKEN,
    '--base-dir', path.join(T, 'office'), '-p', 'dummy', '--no-watch'], { env: officeEnv(HOME), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  sup.stdout.on('data', (d) => { out += d; });
  sup.stderr.on('data', (d) => { out += d; });
  await Promise.race([new Promise((r) => sup.once('exit', r)), sleep(20000)]);
  if (sup.exitCode === null && sup.signalCode === null) { await stopSup(sup); }
  await office.close();
  await ok('office: JSONC attached settings.json → character skipped with a clear message, no writes (never normal mode)', () => {
    assert.ok(/Alice: not started — .*settings\.json couldn't be updated/.test(clean(out)), clean(out).replace(/agt_[A-Za-z0-9_]+/g, 'agt_***'));
    assert.ok(!/▶ .*Alice/.test(clean(out)));
    assert.equal(read(f), JSONC_SETTINGS);
    const visible = fs.readdirSync(proj).sort();
    assert.deepEqual(visible, ['.autodev', '.git'], `written into the folder: ${visible.join(', ')}`);
    assert.deepEqual(fs.readdirSync(path.join(proj, '.autodev')).sort(), ['settings.json', 'warnings.json']);
    assert.ok(readWarnings(proj).some((w) => w.code === 'config-unparseable' && w.file === f), 'the user is told why');
    for (const p of ['.claude.json', '.claude']) { assert.ok(!fs.existsSync(path.join(HOME, p)), `~/${p} written`); }
    assert.ok(!fs.existsSync(path.join(T, 'office', 'alice')), 'no default folder');
  });
}

// ── item 5: placement changes while the watcher runs ──────────────────────
{
  const T = dir('office-watch');
  const HOME = path.join(T, 'home');
  fs.mkdirSync(path.join(HOME, '.autodev'), { recursive: true });
  const projA = repo('proj-a', T);
  const projB = repo('proj-b', T);
  const cf = path.join(HOME, '.autodev', 'character-folders.json');
  const map = (a, b) => fs.writeFileSync(cf, JSON.stringify({ version: 1, offices: { team: { ...(a ? { a1: a } : {}), ...(b ? { b1: b } : {}) } } }));
  map({ path: projA, slug: 'ann' }, { path: projB, slug: 'ben' });
  const office = await mockOffice([
    { id: 'a1', slug: 'ann', name: 'Ann', isConnected: false },
    { id: 'b1', slug: 'ben', name: 'Ben', isConnected: false },
  ]);
  const sup = spawn(process.execPath, [path.join(OUT, 'cli.js'), 'office', 'team', '--url', office.base, '--token', office.TOKEN,
    '--base-dir', path.join(T, 'office'), '-p', 'dummy', '--interval', '1'], { env: officeEnv(HOME), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  sup.stdout.on('data', (d) => { out += d; });
  sup.stderr.on('data', (d) => { out += d; });
  const o = () => out;
  try {
    await waitFor(() => /▶ Ann .*\(its own folder\)/.test(clean(out)) && /▶ Ben .*\(its own folder\)/.test(clean(out)), 30000, 'both attached loops started', o);
    const markerA = path.join(projA, '.autodev', 'settings.json');
    // Ann → "your own session"; Ben → detached.
    map({ path: projA, slug: 'ann', mode: 'session' }, null);
    await waitFor(() => /Ann is now operated by your own session in .* — stopped its loop/.test(clean(out))
      && /Ben was detached from .* — stopped its loop there/.test(clean(out)), 20000, 'both loops stopped on the placement change', o);
    await waitFor(() => new RegExp(`▶ Ben .* → ${path.join(T, 'office', 'ben').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(clean(out)), 30000, 'Ben continues in its default folder', o);
    await sleep(2500);
    await ok('watcher: a running character switched to mode:"session" is stopped (logged once) and NOT respawned', () => {
      const c = clean(out);
      assert.equal(c.match(/Ann is now operated by your own session/g).length, 1, 'logged once');
      assert.equal(c.match(/▶ Ann /g).length, 1, 'not respawned');
      assert.ok(/Ann is operated by your own session in .* — no loop started/.test(c), 'later polls: session mode = no loop');
      assert.ok(fs.existsSync(projA), 'folder kept');
      const sa = JSON.parse(read(markerA)); // never printed (holds the key)
      assert.ok(sa.attachedFolder === true && sa.autoStartLoop === false, 'its settings were not rewritten in normal mode');
    });
    await ok('watcher: a detached character is stopped (folder kept) and continues in its default folder', () => {
      const c = clean(out);
      assert.equal(c.match(/Ben was detached/g).length, 1, 'logged once');
      assert.ok(fs.existsSync(projB) && fs.existsSync(path.join(projB, '.autodev', 'settings.json')), 'old folder untouched');
      assert.ok(fs.existsSync(path.join(T, 'office', 'ben', '.autodev', 'settings.json')), 'bound in the default folder');
      assert.equal(JSON.parse(read(path.join(T, 'office', 'ben', '.autodev', 'settings.json'))).attachedFolder === true, false);
    });
  } finally {
    await stopSup(sup);
    await office.close();
  }
}

try { fs.rmSync(TMPROOT, { recursive: true, force: true }); } catch { /* */ }
console.log(`\nattachedFolderR4 smoke: ${pass} passed`);
process.exit(0);
