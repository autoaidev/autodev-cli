// character folders smoke — `autodev office <slug>` must run a character in the
// SAME folder the desktop app attached it to (~/.autodev/character-folders.json),
// and keep AutoDev's files out of git via .git/info/exclude for such folders
// instead of editing the user's .gitignore.
//
// The PARITY vectors below are duplicated byte-for-byte in
// autodev-app/test/characterFolders.test.mts — both sides must resolve the same.
// Run: node test/characterFolders.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  characterFoldersPath, readCharacterFolders, characterFolderEntry, characterFolderFor,
} from '../out/core/characterFolders.js';
import {
  gitExcludeFile, ensureGitExclude, ensureProjectIgnore, gitIgnoreModeOf, ATTACHED_EXCLUDE_ENTRIES,
} from '../out/core/projectGitignore.js';

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  \u2713', name); pass++; };
const tmp = (p = 'autodev-cf-') => fs.mkdtempSync(path.join(os.tmpdir(), p));

console.log('characterFolders smoke');

// ── PARITY VECTORS (keep in sync with autodev-app/test/characterFolders.test.mts) ──
const PARITY_FILE = {
  version: 1,
  offices: {
    'my-office': {
      '101': { path: '/home/u/code', slug: 'backend-dev-1a2b3', name: 'Backend', gitExclude: true },
      '102': { path: 'relative/dir', slug: 'bad-rel' },
      '103': { path: '/home/u/other/', slug: 'Front-End' },
    },
    'Mixed-Case': {
      '7': { path: '/srv/proj', slug: 'ops' },
    },
    'broken': 'not-an-object',
  },
};
const PARITY = [
  // [officeSlug, agentId, agentSlug, expected path | null]
  ['my-office', '101', 'whatever', '/home/u/code'],
  ['MY-OFFICE', '101', '', '/home/u/code'],
  ['my-office', '', 'backend-dev-1a2b3', '/home/u/code'],
  ['my-office', '', 'BACKEND-DEV-1A2B3', '/home/u/code'],
  ['my-office', '999', 'backend-dev-1a2b3', null],
  ['my-office', '102', 'bad-rel', null],
  ['my-office', '103', '', '/home/u/other'],
  ['my-office', '', 'front-end', '/home/u/other'],
  ['mixed-case', '7', 'ops', '/srv/proj'],
  ['other-office', '101', 'backend-dev-1a2b3', null],
  ['broken', '1', 'x', null],
  ['', '101', '', null],
];

ok('parity vectors (posix)', () => {
  const dir = tmp();
  const file = path.join(dir, 'character-folders.json');
  fs.writeFileSync(file, JSON.stringify(PARITY_FILE));
  const data = readCharacterFolders(file);
  for (const [office, id, slug, want] of PARITY) {
    const got = characterFolderEntry(data, office, id, slug, path.posix)?.path ?? null;
    assert.equal(got, want, `${office}/${id}/${slug}`);
  }
});

ok('default path is ~/.autodev/character-folders.json', () => {
  assert.equal(characterFoldersPath('/home/u'), path.join('/home/u', '.autodev', 'character-folders.json'));
});

ok('missing / malformed file → no folders (never throws)', () => {
  const dir = tmp();
  assert.deepEqual(readCharacterFolders(path.join(dir, 'nope.json')).offices, {});
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{not json');
  assert.deepEqual(readCharacterFolders(bad).offices, {});
  assert.equal(characterFolderFor('my-office', '101', 'x', bad), null);
});

ok('gitExclude flag survives the read', () => {
  const dir = tmp();
  const file = path.join(dir, 'f.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, offices: { o: { a: { path: '/x', gitExclude: false } } } }));
  assert.equal(characterFolderFor('o', 'a', '', file)?.gitExclude, false);
});

ok('Windows paths resolve with path.win32', () => {
  const data = { version: 1, offices: { o: { '1': { path: 'D:\\Code\\proj\\' } } } };
  assert.equal(characterFolderEntry(data, 'o', '1', '', path.win32)?.path, 'D:\\Code\\proj');
});

// ── git exclude ────────────────────────────────────────────────────────────
ok('gitExcludeFile: plain repo, worktree (.git file + commondir), non-repo', () => {
  const repo = tmp();
  fs.mkdirSync(path.join(repo, '.git'));
  assert.equal(gitExcludeFile(repo), path.join(repo, '.git', 'info', 'exclude'));

  const wt = tmp();
  const wtGitDir = path.join(repo, '.git', 'worktrees', 'wt');
  fs.mkdirSync(wtGitDir, { recursive: true });
  fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n');
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${wtGitDir}\n`);
  assert.equal(gitExcludeFile(wt), path.join(repo, '.git', 'info', 'exclude'));

  assert.equal(gitExcludeFile(tmp()), null);
});

ok('ensureGitExclude: adds once, keeps user lines, never touches .gitignore', () => {
  const repo = tmp();
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), '# mine\n*.log');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n');
  const added = ensureGitExclude(repo);
  assert.deepEqual(added, [...ATTACHED_EXCLUDE_ENTRIES]);
  const txt = fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
  assert.ok(txt.startsWith('# mine\n*.log\n.autodev/\n'), txt);
  assert.deepEqual(ensureGitExclude(repo), []);
  assert.equal(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8'), 'node_modules\n');
});

ok('ensureGitExclude on a non-repo writes nothing', () => {
  const d = tmp();
  assert.deepEqual(ensureGitExclude(d), []);
  assert.deepEqual(fs.readdirSync(d), []);
});

ok('ensureProjectIgnore modes: gitignore / exclude / off', () => {
  const a = tmp(); fs.mkdirSync(path.join(a, '.git'));
  ensureProjectIgnore(a, 'gitignore');
  assert.ok(fs.existsSync(path.join(a, '.gitignore')));
  const b = tmp(); fs.mkdirSync(path.join(b, '.git'));
  ensureProjectIgnore(b, 'exclude');
  assert.ok(!fs.existsSync(path.join(b, '.gitignore')));
  assert.ok(fs.readFileSync(path.join(b, '.git', 'info', 'exclude'), 'utf8').includes('.autodev/'));
  const c = tmp(); fs.mkdirSync(path.join(c, '.git'));
  assert.deepEqual(ensureProjectIgnore(c, 'off'), []);
  assert.deepEqual(fs.readdirSync(c), ['.git']);
  assert.equal(gitIgnoreModeOf('exclude'), 'exclude');
  assert.equal(gitIgnoreModeOf('off'), 'off');
  assert.equal(gitIgnoreModeOf(undefined), 'gitignore');
  assert.equal(gitIgnoreModeOf('rm -rf'), 'gitignore');
});

// ── `autodev office` e2e: an attached character runs IN its folder ─────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (pred, ms, what) => {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await pred()) { return; } await sleep(100); }
  throw new Error(`timed out waiting for: ${what}`);
};
{
  const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'out', 'cli.js');
  const TMP = tmp('autodev-cf-e2e-');
  const HOME = path.join(TMP, 'home');
  fs.mkdirSync(path.join(HOME, '.autodev'), { recursive: true });
  const project = path.join(TMP, 'my-project');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.writeFileSync(path.join(project, '.gitignore'), 'node_modules\n');
  fs.writeFileSync(path.join(project, 'app.js'), 'console.log(1)\n');
  const gone = path.join(TMP, 'deleted-folder');
  const SLUG = 'team';
  const TOKEN = 'pat_test_cf';
  const A = { id: 'a1', slug: 'alice', name: 'Alice', isConnected: false };
  const B = { id: 'b2', slug: 'bob', name: 'Bob', isConnected: false };
  fs.writeFileSync(path.join(HOME, '.autodev', 'character-folders.json'), JSON.stringify({
    version: 1,
    offices: { team: { a1: { path: project, slug: 'alice', gitExclude: true }, b2: { path: gone, slug: 'bob' } } },
  }));
  const srv = http.createServer((req, res) => {
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { return send(401, { message: 'Unauthenticated.' }); }
    const p = new URL(req.url, 'http://x').pathname;
    if (p === '/api/offices') { return send(200, { success: true, data: [{ slug: SLUG }] }); }
    if (p === '/api/user') { return send(200, { name: 'Tester' }); }
    if (p === `/api/offices/${SLUG}`) { return send(200, { success: true, data: { office: { slug: SLUG } } }); }
    if (p === `/api/offices/${SLUG}/agents`) { return send(200, { success: true, data: [A, B] }); }
    const m = p.match(new RegExp(`^/api/offices/${SLUG}/agents/([^/]+)/credentials$`));
    if (m) {
      const who = [A, B].find((a) => a.id === m[1]);
      return send(200, { success: true, data: { wsUrl: `ws://${req.headers.host}/ws?token=agt_${who.slug}&endpoint=${who.slug}` } });
    }
    return send(404, { message: 'Not Found' });
  });
  srv.on('upgrade', (_req, sock) => { sock.on('error', () => {}); sock.end('HTTP/1.1 404 Not Found\r\n\r\n'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const env = { ...process.env, HOME, USERPROFILE: HOME, NO_COLOR: '1' };
  for (const k of ['AUTODEV_SERVER_URL', 'AUTODEV_OFFICE_TOKEN', 'AUTODEV_PAT', 'AUTODEV_WORKSPACE_ROOT', 'AUTODEV_EXIT_WITH_PARENT']) { delete env[k]; }
  const officeDir = path.join(TMP, 'office');
  const sup = spawn(process.execPath, [CLI, 'office', SLUG, '--url', base, '--token', TOKEN,
    '--base-dir', officeDir, '-p', 'dummy', '--no-watch'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const clean = () => out.replace(/\x1b\[[0-9;]*m/g, '');
  sup.stdout.on('data', (d) => { out += d; });
  sup.stderr.on('data', (d) => { out += d; });
  try {
    await waitFor(() => /▶ Alice/.test(clean()) && /Bob: its folder/.test(clean()), 20000, `alice started + bob refused\n${clean()}`);
    ok('autodev office runs an attached character in ITS folder (not <office>/<slug>)', () => {
      assert.ok(clean().includes(`→ ${project} (its own folder)`), clean());
      assert.ok(fs.existsSync(path.join(project, '.autodev', 'settings.json')), 'bound in the project');
      assert.ok(!fs.existsSync(path.join(officeDir, 'alice')), 'no default dir created');
      const s = JSON.parse(fs.readFileSync(path.join(project, '.autodev', 'settings.json'), 'utf8'));
      assert.equal(s.gitIgnoreMode, 'exclude');
    });
    ok('attached folder: user files + .gitignore untouched; AutoDev kept out via .git/info/exclude', () => {
      assert.equal(fs.readFileSync(path.join(project, '.gitignore'), 'utf8'), 'node_modules\n');
      assert.equal(fs.readFileSync(path.join(project, 'app.js'), 'utf8'), 'console.log(1)\n');
      assert.ok(fs.readFileSync(path.join(project, '.git', 'info', 'exclude'), 'utf8').includes('.autodev/'));
    });
    ok('a missing attached folder is reported, never recreated (and no fallback dir)', () => {
      assert.ok(/Bob: its folder .* doesn't exist any more/.test(clean()), clean());
      assert.ok(!fs.existsSync(gone), 'not recreated');
      assert.ok(!fs.existsSync(path.join(officeDir, 'bob')), 'no silent fallback');
      assert.ok(!/▶ Bob/.test(clean()));
    });
  } finally {
    sup.kill('SIGINT');
    await Promise.race([new Promise((r) => sup.once('exit', r)), sleep(8000)]);
    if (sup.exitCode === null && sup.signalCode === null) { sup.kill('SIGKILL'); }
    await new Promise((r) => srv.close(r));
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* */ }
  }
}

console.log(`\ncharacterFolders smoke: ${pass} passed`);
process.exit(0);
