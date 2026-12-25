// Smoke test: `autodev remote run --dry-run`, the git-author choice, and
// `autodev login --token-stdin` / `--status` / `logout`.
// Throwaway HOME + repo; the dry run must never connect to the office URL.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pickGitAuthor, consentKinds, DEFAULT_AUTHOR_NAME, DEFAULT_AUTHOR_EMAIL } from '../out/remote/credentials.js';
import { makeTmp } from './_tmp.mjs';


const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'autodev.js');
let passed = 0;
const ok = (name) => { passed++; console.log(`  ✓ ${name}`); };
console.log('remote dry-run / login smoke');

const TMP = fs.realpathSync(makeTmp('autodev-remote-dry-'));
const HOME = path.join(TMP, 'home');
fs.mkdirSync(HOME);
// A `gh` that is never logged in, so no real GitHub login is read.
const BIN = path.join(TMP, 'bin');
fs.mkdirSync(BIN);
fs.writeFileSync(path.join(BIN, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
const ENV = { ...process.env, HOME, USERPROFILE: HOME, PATH: `${BIN}${path.delimiter}${process.env.PATH}`,
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(TMP, 'gitconfig'), NO_COLOR: '1' };
for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'AUTODEV_SERVER_URL', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) { delete ENV[k]; }
fs.writeFileSync(ENV.GIT_CONFIG_GLOBAL, '');

function cli(args, { input, cwd = TMP } = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [CLI, ...args], { cwd, env: ENV, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    c.stdout.on('data', (d) => { stdout += d; });
    c.stderr.on('data', (d) => { stderr += d; });
    c.on('close', (code) => resolve({ code, stdout, stderr }));
    c.stdin.end(input ?? '');
  });
}
const git = (cwd, ...a) => execFileSync('git', a, { cwd, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

try {
  // ── pure: git author choice ────────────────────────────────────────────────
  {
    assert.deepEqual(pickGitAuthor('Ada Lovelace', 'ada@example.com'), { name: 'Ada Lovelace', email: 'ada@example.com', source: 'local' });
    const def = { name: DEFAULT_AUTHOR_NAME, email: DEFAULT_AUTHOR_EMAIL, source: 'default' };
    assert.deepEqual(pickGitAuthor('', ''), def);
    assert.deepEqual(pickGitAuthor(null, undefined), def);
    assert.deepEqual(pickGitAuthor('Ada', ''), def, 'name without email → default');
    assert.deepEqual(pickGitAuthor('', 'ada@example.com'), def, 'email without name → default');
    assert.deepEqual(pickGitAuthor('Ada', 'not-an-email'), def);
    assert.deepEqual(pickGitAuthor('Ada', 'a b@example.com'), def);
    assert.equal(pickGitAuthor('Ada\n<x>', 'ada@example.com').name, 'Adax', 'control chars and <> stripped');
    assert.equal(pickGitAuthor('  Ada  \n', ' ada@example.com\n').email, 'ada@example.com');
    assert.equal(DEFAULT_AUTHOR_EMAIL, 'autodev-agent@users.noreply.github.com');
    ok('pickGitAuthor: local identity when complete, else the AutoDev default');

    assert.deepEqual(consentKinds({ github: { token: 'x', login: null }, provider: 'claude', providerFiles: [{ local: 'a', remote: 'b' }] }), ['github', 'claude']);
    assert.deepEqual(consentKinds({ github: null, provider: 'grok', providerFiles: [] }), []);
    ok('consentKinds: only kinds that would actually be forwarded');
  }

  // ── dry run: resolves everything, never connects to the office ─────────────
  {
    let connections = 0;
    const trap = net.createServer((s) => { connections++; s.destroy(); });
    await new Promise((r) => trap.listen(0, '127.0.0.1', r));
    const port = trap.address().port;
    fs.mkdirSync(path.join(HOME, '.autodev'), { recursive: true });
    fs.writeFileSync(path.join(HOME, '.autodev', 'remote.json'), JSON.stringify({ url: `http://127.0.0.1:${port}`, token: 'pat_dryrunplaceholder0000000000' }), { mode: 0o600 });
    fs.writeFileSync(path.join(HOME, '.autodev', 'config.json'), JSON.stringify({ defaultProvider: 'claude-tui', defaultModels: { claude: 'opus' } }));
    // A Claude login whose access token outlives the run (placeholder values).
    fs.mkdirSync(path.join(HOME, '.claude'));
    fs.writeFileSync(path.join(HOME, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'placeholder-access', refreshToken: 'placeholder-refresh', expiresAt: Date.now() + 24 * 3600_000 } }));

    const bare = path.join(TMP, 'origin.git');
    const work = path.join(TMP, 'work');
    git(TMP, 'init', '-q', '--bare', '-b', 'main', bare);
    git(TMP, 'clone', '-q', bare, work);
    git(work, 'config', 'user.name', 'Ada Lovelace');
    git(work, 'config', 'user.email', 'ada@example.com');
    fs.writeFileSync(path.join(work, 'README.md'), 'hi\n');
    git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', 'init'); git(work, 'push', '-q', 'origin', 'main');
    git(work, 'remote', 'set-url', 'origin', 'https://github.com/acme/widgets.git');
    fs.writeFileSync(path.join(work, 'README.md'), 'hi, edited\n');
    fs.writeFileSync(path.join(work, 'new.txt'), 'new\n');
    fs.writeFileSync(path.join(work, 'TODO.md'), '# scaffold\n');
    const indexBefore = fs.readFileSync(path.join(work, '.git', 'index'));
    const statusBefore = git(work, 'status', '--porcelain');
    const tmpBefore = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('autodev-remote-')).length;

    const r = await cli(['remote', 'run', work, '--office', 'acme', '--task', 'add a health endpoint', '--dry-run', '--json']);
    assert.equal(r.code, 0, r.stderr);
    const plan = JSON.parse(r.stdout.trim());
    assert.deepEqual(Object.keys(plan).sort(), ['base', 'consentNeeded', 'forward', 'localState', 'model', 'notes', 'office', 'provider', 'repo'].sort());
    assert.equal(plan.office, 'acme');
    assert.equal(plan.repo, 'https://github.com/acme/widgets');
    assert.equal(plan.base, 'main');
    assert.equal(plan.provider, 'claude');
    assert.equal(plan.model, null);
    assert.equal(plan.localState.mode, 'bundle');
    assert.match(plan.localState.summary, /2 uncommitted file\(s\) as a WIP commit/);
    assert.equal(plan.forward.github, null);
    assert.deepEqual(plan.forward.provider, { label: 'Claude', file: '~/.claude/.credentials.json' });
    assert.deepEqual(plan.forward.gitAuthor, { name: 'Ada Lovelace', email: 'ada@example.com', source: 'local' });
    assert.deepEqual(plan.forward.defaults, { defaultProvider: 'claude-tui', defaultModels: { claude: 'opus' } });
    assert.deepEqual(plan.consentNeeded, ['claude']);
    assert.ok(plan.notes.some((n) => /GitHub/.test(n)));
    assert.ok(!(r.stdout + r.stderr).includes('placeholder-access') && !(r.stdout + r.stderr).includes('pat_dryrun'), 'no secret in output');
    ok('dry-run --json: office, repo, base, provider, bundle summary, forward list, consent');

    // Nothing touched: no connection, same index / status, no temp ref, no temp dir, no saved default office.
    const human = await cli(['remote', 'run', work, '--office', 'acme', '--dry-run', '--no-local-state', '-m', 'sonnet']);
    assert.equal(human.code, 0, human.stderr);
    assert.match(human.stdout, /Dry run/);
    assert.match(human.stdout, /Git author: Ada Lovelace <ada@example\.com>/);
    assert.match(human.stdout, /cloned from GitHub/);
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(connections, 0, 'the office URL was never contacted');
    assert.ok(fs.readFileSync(path.join(work, '.git', 'index')).equals(indexBefore), 'index unchanged');
    assert.equal(git(work, 'status', '--porcelain'), statusBefore);
    assert.equal(git(work, 'for-each-ref', 'refs/autodev-remote'), '');
    assert.equal(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('autodev-remote-')).length, tmpBefore, 'no temp dir left');
    assert.equal(JSON.parse(fs.readFileSync(path.join(HOME, '.autodev', 'remote.json'), 'utf8')).defaultOffice, undefined, 'dry run writes nothing');
    trap.close();
    ok('dry-run: no office connection, no VM, no bundle, no writes; exit 0');

    // No office and no login → still exit 0 with notes.
    fs.rmSync(path.join(HOME, '.autodev', 'remote.json'));
    const bare2 = await cli(['remote', 'run', work, '--dry-run', '--json']);
    assert.equal(bare2.code, 0, bare2.stderr);
    const p2 = JSON.parse(bare2.stdout.trim());
    assert.equal(p2.office, null);
    assert.ok(p2.notes.some((n) => /not logged in/.test(n)) && p2.notes.some((n) => /no office chosen/.test(n)));
    ok('dry-run without login / office: notes, exit 0');
  }

  // ── login --token-stdin / --status / logout ────────────────────────────────
  {
    const TOKEN = 'pat_stdinplaceholder000000000000';
    const srv = http.createServer((req, res) => {
      const authed = req.headers.authorization === `Bearer ${TOKEN}`;
      res.setHeader('Content-Type', 'application/json');
      if (!authed) { res.statusCode = 401; res.end('{"message":"Unauthenticated."}'); return; }
      if (req.url === '/api/offices') { res.end(JSON.stringify({ success: true, data: { offices: [{ slug: 'acme', name: 'Acme' }] } })); return; }
      if (req.url === '/api/user') { res.end(JSON.stringify({ data: { name: 'Ada' } })); return; }
      res.statusCode = 404; res.end('{}');
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${srv.address().port}`;

    const r = await cli(['login', '--url', url, '--token-stdin', '--json'], { input: `${TOKEN}\n` });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.deepEqual(JSON.parse(r.stdout.trim()), { loggedIn: true, url, who: 'Ada', offices: 1 });
    assert.ok(!(r.stdout + r.stderr).includes(TOKEN), 'token never printed');
    const rj = path.join(HOME, '.autodev', 'remote.json');
    assert.equal(fs.statSync(rj).mode & 0o777, 0o600);
    assert.equal(JSON.parse(fs.readFileSync(rj, 'utf8')).token, TOKEN);
    assert.equal(fs.statSync(path.join(HOME, '.autodev', 'config.json')).mode & 0o777, 0o600);
    ok('login --token-stdin: stored 0600 in remote.json + config.json, token not printed');

    const bad = await cli(['login', '--url', url, '--token-stdin'], { input: 'pat_wrongplaceholder00000000000\n' });
    assert.equal(bad.code, 1);
    assert.ok(!(bad.stdout + bad.stderr).includes('pat_wrongplaceholder'));
    ok('login --token-stdin with a bad token: exit 1, token not echoed');

    const st = await cli(['login', '--status', '--json']);
    assert.equal(st.code, 0);
    assert.deepEqual(JSON.parse(st.stdout.trim()), { loggedIn: true, url, defaultOffice: null });
    assert.ok(!st.stdout.includes(TOKEN));
    const out = await cli(['logout']);
    assert.equal(out.code, 0);
    assert.ok(!fs.existsSync(rj));
    assert.equal(JSON.parse(fs.readFileSync(path.join(HOME, '.autodev', 'config.json'), 'utf8')).token, undefined);
    const st2 = await cli(['login', '--status', '--json']);
    assert.deepEqual(JSON.parse(st2.stdout.trim()), { loggedIn: false, url: null, defaultOffice: null });
    srv.close();
    ok('login --status --json (no token) and logout');
  }

  console.log(`\n${passed} passed`);
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
process.exit(0);
