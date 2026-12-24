// Offline smoke — PR mode (src/git/prFlow.ts + the loop / WS integration).
// pixel-office docs/REMOTE-PR-WORKFLOW.md D2/D3/D10/D11/D12/D16, contracts 5.1-5.4.
//
// `origin` is a LOCAL bare repo: the work clone's origin URL is a github-looking
// https URL (so the repo check passes) rewritten by a GLOBAL `url.<bare>.insteadOf`
// (GIT_CONFIG_GLOBAL — repo-local rewrites are refused by design), and
// `gh` is a fake executable first on PATH that records its argv and keeps a tiny
// PR store (JSON), resolving head SHAs from the bare repo (proves the push).
//
// Covers: spec validation; origin parsing + mismatch refusal; prepare a new
// branch (identity D16, state 0600); scaffold exclusion (TODO.md / .autodev /
// tracked TODO.md never committed); dirty refusal (no stash); publish creates a
// PR via gh (title/body from PR.md, footer, redaction); no-changes (D12); never
// publishes from / pushes to base (D11); edit mode comment + refusals (closed /
// fork); non-fast-forward → one pull --rebase; fresh-clone marker; the loop
// (prepare before the first turn, PR block in the prompt, `pr` on task_done,
// prepare failure → task_fail with prError); the WS frame `metadata.git` path.
// Run: node test/prFlow.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isolateHome, startFakeLoop, sleep } from './fixtures/fakeLoop.mjs';

isolateHome();
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-prflow-')));
const BIN = path.join(TMP, 'bin');
fs.mkdirSync(BIN);
const GH_STATE = path.join(TMP, 'gh-state.json');
const GH_LOG = path.join(TMP, 'gh-calls.jsonl');
process.env.FAKE_GH_STATE = GH_STATE;
process.env.FAKE_GH_LOG = GH_LOG;
process.env.PATH = `${BIN}${path.delimiter}${process.env.PATH}`;
delete process.env.AUTODEV_GH_BIN;
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) { delete process.env[k]; }
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = path.join(TMP, 'gitconfig');
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '');

// ── fake gh ───────────────────────────────────────────────────────────────────
fs.writeFileSync(path.join(BIN, 'gh'), `#!${process.execPath}
const fs = require('fs');
const { execFileSync } = require('child_process');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + '\\n');
const st = fs.existsSync(process.env.FAKE_GH_STATE) ? JSON.parse(fs.readFileSync(process.env.FAKE_GH_STATE, 'utf8')) : { prs: [], comments: [], bare: '' };
const save = () => fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(st, null, 2));
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const bareOf = (repo) => {
  const out = execFileSync('git', ['config', '--global', '--get-regexp', '^url\\..*\\.insteadof$']).toString();
  for (const l of out.split('\\n')) { const m = l.match(/^url\.(.*)\.insteadof (.*)$/); if (m && m[2] === 'https://github.com/' + repo + '.git') { return m[1]; } }
  return '';
};
const sha = (b) => { try { return execFileSync('git', ['--git-dir', bareOf(opt('--repo')), 'rev-parse', 'refs/heads/' + b]).toString().trim(); } catch { return ''; } };
const view = (p) => ({ number: p.number, url: p.url, state: p.state, headRefName: p.head, baseRefName: p.base, isCrossRepository: !!p.fork, headRefOid: sha(p.head) });
if (args[0] === 'repo' && args[1] === 'view') { process.stdout.write(JSON.stringify({ defaultBranchRef: { name: st.defaultBranch || 'main' } })); process.exit(0); }
if (args[0] === 'api') {
  if (st.apiFail) { process.stderr.write('visibility unavailable'); process.exit(1); }
  const specArg = args.find((a) => String(a).startsWith('repos/')) || '';
  const repo = specArg.replace(/^repos\\//, '');
  const vis = (st.visibility && (st.visibility[repo] || st.visibility['*'])) || st.visibilityDefault || 'private';
  process.stdout.write(JSON.stringify({ visibility: vis, private: vis === 'private' }));
  process.exit(0);
}
if (args[0] !== 'pr') { process.stderr.write('fake gh: unsupported'); process.exit(1); }
const sub = args[1];
if (sub === 'view') {
  const ref = args[2] && !args[2].startsWith('--') ? args[2] : '';
  const p = st.prs.find((x) => String(x.number) === ref || x.head === ref);
  if (!p) { process.stderr.write('no pull requests found'); process.exit(1); }
  process.stdout.write(JSON.stringify(view(p)));
} else if (sub === 'list') {
  const head = opt('--head');
  process.stdout.write(JSON.stringify(st.prs.filter((x) => x.head === head && x.state === 'OPEN').map((p) => ({ number: p.number, url: p.url, state: p.state }))));
} else if (sub === 'create') {
  const n = st.prs.length + 1;
  const p = { number: n, url: 'https://github.com/' + opt('--repo') + '/pull/' + n, state: 'OPEN', head: opt('--head'), base: opt('--base'),
    title: opt('--title'), body: fs.readFileSync(opt('--body-file'), 'utf8'), draft: args.includes('--draft') };
  st.prs.push(p); save();
  process.stdout.write(p.url + '\\n');
} else if (sub === 'comment') {
  st.comments.push({ number: Number(args[2]), body: fs.readFileSync(opt('--body-file'), 'utf8') }); save();
  process.stdout.write('https://github.com/x/y/pull/' + args[2] + '#issuecomment-1\\n');
} else { process.stderr.write('fake gh: unsupported ' + sub); process.exit(1); }
`, { mode: 0o755 });

const ghState = () => JSON.parse(fs.readFileSync(GH_STATE, 'utf8'));
const ghCalls = () => (fs.existsSync(GH_LOG) ? fs.readFileSync(GH_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const setGh = (o) => { fs.writeFileSync(GH_STATE, JSON.stringify(o, null, 2)); fs.writeFileSync(GH_LOG, ''); };

// ── git fixtures ──────────────────────────────────────────────────────────────
const REPO = 'acme/widgets'; // validation tests only — each fixture gets its own acme/w<n>
const ghUrl = (repo) => `https://github.com/${repo}.git`;
const ID = ['-c', 'user.name=Seed', '-c', 'user.email=seed@example.com'];
const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
let n = 0;

/** A bare origin with `main` (README.md + TODO.md tracked) and a work clone wired to it via insteadOf. */
function mkRepo({ trackTodo = false } = {}) {
  const dir = path.join(TMP, `r${++n}`);
  const bare = path.join(dir, 'origin.git');
  const seed = path.join(dir, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  git(dir, 'init', '-q', '--bare', '-b', 'main', bare);
  git(seed, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(seed, 'README.md'), '# widgets\n');
  if (trackTodo) { fs.writeFileSync(path.join(seed, 'TODO.md'), '# TODO\n\n## Todo\n'); }
  git(seed, 'add', '-A');
  git(seed, ...ID, 'commit', '-q', '-m', 'init');
  git(seed, 'push', '-q', bare, 'main:main');
  const repo = `acme/w${n}`;
  git(dir, 'config', '--global', `url.${bare}.insteadOf`, ghUrl(repo));
  const work = path.join(dir, 'work');
  wireClone(work, repo);
  setGh({ prs: [], comments: [], visibilityDefault: 'private' });
  return { dir, bare, work, seed, repo };
}
function wireClone(work, repo) {
  fs.mkdirSync(work, { recursive: true });
  git(work, 'init', '-q', '-b', 'tmp');
  git(work, 'remote', 'add', 'origin', ghUrl(repo));
  git(work, 'fetch', '-q', 'origin');
  git(work, 'checkout', '-q', '-b', 'main', 'origin/main');
}

const { validateGitSpec, parseGitSpec, githubRepoFromUrl, preparePrBranch, resumePrBranch, publishPr, loadPrState, prStatePath,
  saveTaskGitSpec, loadTaskGitEntry, defaultBranchName, publicBranchName, branchLeaksIdentity, repoExposureFrom, scrub, officeHostsFor, publicCommitMessage, prModePromptBlock, readPrMd, rewrittenSection } = await import('../out/git/prFlow.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
console.log('prFlow smoke');

const spec = (X, o = {}) => ({ mode: 'pr', repo: X.repo, base: 'main', ...o });

try {
  // ── validation ──────────────────────────────────────────────────────────────
  await ok('validateGitSpec: strict repo / branch / prNumber rules', async () => {
    assert.deepEqual(validateGitSpec({ repo: 'o/r', base: 'main', branch: 'autodev/x/1-a' }).branch, 'autodev/x/1-a');
    assert.equal(validateGitSpec({ repo: 'o/r.git', base: 'main' }).repo, 'o/r');
    for (const bad of [
      { repo: 'o', base: 'main' }, { repo: 'o/r/x', base: 'main' }, { repo: 'o/r;rm', base: 'main' },
      { repo: 'o/r', base: '-x' }, { repo: 'o/r', base: 'a..b' }, { repo: 'o/r', base: 'main', branch: 'feature/x' },
      { repo: 'o/r', base: 'main', branch: 'autodev/-x/../y' }, { repo: 'o/r', base: 'main', prNumber: -1 },
      { repo: 'o/r', base: 'main', mode: 'merge' }, null, [],
    ]) { assert.ok(parseGitSpec(bad).error, `rejects ${JSON.stringify(bad)}`); }
    const e = validateGitSpec({ repo: 'o/r', base: 'main', prNumber: '7', branch: 'ignored' });
    assert.equal(e.prNumber, 7); assert.equal(e.branch, undefined, 'branch ignored in edit mode');
    assert.equal(defaultBranchName('3f2a9c1d', 'Add /health endpoint!'), 'autodev/3f2a9c1d-add-health-endpoint');
    const pub = publicBranchName('Add /health endpoint!', '3f2a9c1d');
    assert.match(pub, /^autodev\/[a-f0-9]{12}-add-health-endpoint$/);
    assert.doesNotMatch(pub, /3f2a9c1d/);
    assert.doesNotMatch(publicBranchName('Fix t1 now', 't1'), /(?:^|[^a-z0-9])t1(?![a-z0-9])/);
    assert.match(publicBranchName('taskid99', 'taskid99'), /^autodev\/[a-f0-9]{12}$/);
    assert.equal(branchLeaksIdentity('autodev/acme/t1-add', 't1'), true);
    assert.equal(branchLeaksIdentity('autodev/t1-add', 't1'), true);
    assert.equal(branchLeaksIdentity('autodev/task_id99-fix', 'task_id99'), true);
    assert.equal(branchLeaksIdentity('autodev/ab.cd-fix', 'ab.cd'), true);
    assert.equal(branchLeaksIdentity('autodev/fix-login', 't1'), false);
    assert.equal(branchLeaksIdentity('autodev/about-page', 'ab'), false);
    assert.equal(repoExposureFrom('{"visibility":"private","private":true}', true), 'private');
    assert.equal(repoExposureFrom('{"visibility":"public","private":false}', true), 'public');
    assert.equal(repoExposureFrom('{"visibility":"internal","private":false}', true), 'public');
    assert.equal(repoExposureFrom('{"visibility":"internal","private":true}', true), 'public', 'internal stays public when the private flag is set');
    assert.equal(repoExposureFrom('{"visibility":"public","private":true}', true), 'public');
    assert.equal(repoExposureFrom('private', true), 'private');
    assert.equal(repoExposureFrom('internal', true), 'public');
    assert.equal(repoExposureFrom('{"private":true}', true), 'private', 'an explicit private signal is kept');
    assert.equal(repoExposureFrom('', false), 'public', 'a failed lookup is public');
    const pubPrompt = prModePromptBlock({ branch: 'autodev/x', base: 'main', mode: 'new', repoExposure: 'public' });
    assert.match(pubPrompt, /commit messages/);
    assert.doesNotMatch(prModePromptBlock({ branch: 'autodev/x', base: 'main', mode: 'new', repoExposure: 'private' }), /This repository is public/);
  });

  await ok('githubRepoFromUrl: https / ssh / scp forms; scrub strips URL credentials', async () => {
    assert.equal(githubRepoFromUrl('https://github.com/Acme/Widgets.git'), 'acme/widgets');
    assert.equal(githubRepoFromUrl('https://x-access-token:abc@github.com/acme/widgets'), 'acme/widgets');
    assert.equal(githubRepoFromUrl('git@github.com:acme/widgets.git'), 'acme/widgets');
    assert.equal(githubRepoFromUrl('ssh://git@github.com/acme/widgets.git'), 'acme/widgets');
    assert.equal(githubRepoFromUrl('https://gitlab.com/acme/widgets.git'), null);
    assert.equal(githubRepoFromUrl('https://github.com.evil.io/acme/widgets.git'), null);
    assert.equal(scrub('fatal: https://user:ghp_secret@github.com/x'), 'fatal: https://***@github.com/x');
    const leaked = 'see https://office.example/o/acme?task=taskid99 and https://github.com/acme/widgets/pull/1';
    assert.equal(scrub(leaked), leaked, 'without a host list the office URL stays (private repos)');
    assert.equal(scrub(leaked, ['office.example']), 'see [redacted] and https://github.com/acme/widgets/pull/1');
    assert.equal(scrub('token https://user:ghp_secret@office.example/a next', ['office.example']), 'token [redacted] next');
    assert.equal(scrub('token https://user:p/ass@office.example/t/1 next', ['office.example']), 'token [redacted] next');
    assert.equal(scrub('link (https://office.example/a).', ['OFFICE.EXAMPLE']), 'link ([redacted]).');
    assert.equal(
      scrub('see https://github.com/acme/widgets?next=https://office.example/o/acme?task=1', ['office.example']),
      'see https://github.com/acme/widgets?next=[redacted]',
    );
    assert.equal(scrub('note https://github.com/foo@bar/baz'), 'note https://github.com/foo@bar/baz');
    assert.equal(scrub('code `https://office.example/a` end', ['office.example']), 'code `[redacted]` end');
    assert.equal(scrub('see "https://office.example/a" end', ['office.example']), 'see "[redacted]" end');
    assert.equal(scrub("see 'https://office.example/a' end", ['office.example']), "see '[redacted]' end");
    assert.equal(scrub('see [text](https://office.example/a) end', ['office.example']), 'see [text]([redacted]) end');
    assert.equal(scrub('wss://api.office.example/socket', ['office.example']), '[redacted]');
    assert.equal(scrub('note office.example/o/acme?task=1 next', ['office.example']), 'note [redacted] next');
    assert.equal(scrub('note api.office.example/v1 next', ['office.example']), 'note [redacted] next');
    assert.equal(scrub('note //office.example/v1 next', ['office.example']), 'note [redacted] next');
    assert.equal(scrub('keep office.example in prose', ['office.example']), 'keep office.example in prose');
    assert.equal(scrub('https://notoffice.example/a', ['office.example']), 'https://notoffice.example/a');
    assert.equal(scrub('https://office.example.evil/a', ['office.example']), 'https://office.example.evil/a');
    assert.equal(scrub('see [https://office.example/a](https://github.com/o/r/pull/1) end', ['office.example']), 'see [[redacted]](https://github.com/o/r/pull/1) end');
    assert.equal(scrub('see [office.example/a](https://github.com/o/r) end', ['office.example']), 'see [[redacted]](https://github.com/o/r) end');
    assert.equal(scrub('**office.example/x** and _https://office.example/y_', ['office.example']), '**[redacted]** and _[redacted]_');
  });

  // ── prepare ─────────────────────────────────────────────────────────────────
  let R;
  await ok('prepare: new branch from origin/base, scaffold excluded, identity set repo-locally, state 0600', async () => {
    R = mkRepo();
    fs.writeFileSync(path.join(R.work, 'TODO.md'), '# TODO\n- [ ] do it\n');
    fs.mkdirSync(path.join(R.work, '.autodev'), { recursive: true });
    fs.writeFileSync(path.join(R.work, '.autodev', 'settings.json'), '{}');
    fs.writeFileSync(path.join(R.work, '.autodev', 'pr-stale.md'), 'x');
    const st = await preparePrBranch(R.work, spec(R, { branch: 'autodev/acme/t1-add-health' }), { taskId: 't1' });
    assert.equal(st.branch, 'autodev/acme/t1-add-health');
    assert.equal(st.mode, 'new');
    assert.equal(git(R.work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'autodev/acme/t1-add-health');
    assert.equal(st.baseSha, git(R.bare, 'rev-parse', 'refs/heads/main'));
    assert.equal(git(R.work, 'config', '--local', 'user.name'), 'AutoDev Agent');
    assert.equal(git(R.work, 'config', '--local', 'user.email'), 'autodev-agent@users.noreply.github.com');
    assert.equal(git(R.work, 'status', '--porcelain'), '', 'scaffold invisible to git status');
    assert.equal(fs.statSync(prStatePath(R.work, 't1')).mode & 0o777, 0o600);
    assert.equal(loadPrState(R.work, 't1').branch, st.branch);
    assert.equal(git(R.bare, 'branch', '--list', 'autodev/*'), '', 'not pushed without pushOnPrepare');
  });

  await ok('prepare refuses an origin that is not the spec repo', async () => {
    await assert.rejects(preparePrBranch(R.work, spec(R, { repo: 'acme/other' }), { taskId: 'tx' }), /refusing to push to a different repository/);
  });

  await ok('prepare refuses non-scaffold dirt and never stashes / resets it', async () => {
    const D = mkRepo();
    fs.writeFileSync(path.join(D.work, 'README.md'), '# my local edit\n');
    fs.writeFileSync(path.join(D.work, 'notes.txt'), 'mine\n');
    await assert.rejects(preparePrBranch(D.work, spec(D), { taskId: 'td' }), /working tree has uncommitted changes/);
    assert.equal(fs.readFileSync(path.join(D.work, 'README.md'), 'utf8'), '# my local edit\n');
    assert.equal(git(D.work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main', 'still on main');
    assert.equal(git(D.work, 'stash', 'list'), '', 'nothing stashed');
  });

  // ── publish ─────────────────────────────────────────────────────────────────
  await ok('publish: commits (not scaffold), pushes the branch, opens the PR via gh with PR.md title/body', async () => {
    fs.mkdirSync(path.join(R.work, 'src'), { recursive: true });
    fs.writeFileSync(path.join(R.work, 'src', 'health.js'), 'export const health = () => "ok";\n');
    fs.appendFileSync(path.join(R.work, 'TODO.md'), '- [x] did it\n');
    fs.mkdirSync(path.join(R.work, '.autodev', 'pr'), { recursive: true });
    fs.writeFileSync(path.join(R.work, '.autodev', 'pr', 'PR.md'), '# Add /health endpoint\n\nAdds `GET /health`. token sk-ant-api03-abcdefghijklmnopqrstuvwxyz\n');
    const res = await publishPr(R.work, spec(R, { branch: 'autodev/acme/t1-add-health', officeTaskUrl: 'https://office.example/o/acme?task=t1' }),
      { taskId: 't1', taskTitle: 'add health', finalOutput: 'done', agentName: 'Coder' });
    assert.equal(res.prError, undefined, res.prError);
    const pr = res.pr;
    assert.deepEqual(Object.keys(pr).sort(), ['base', 'branch', 'commits', 'created', 'headSha', 'number', 'repo', 'state', 'updated', 'url'].sort());
    assert.equal(pr.number, 1); assert.equal(pr.created, true); assert.equal(pr.updated, false);
    assert.equal(pr.state, 'open'); assert.equal(pr.repo, R.repo); assert.equal(pr.base, 'main'); assert.equal(pr.commits, 1);
    assert.equal(pr.url, `https://github.com/${R.repo}/pull/1`);
    assert.equal(pr.headSha, git(R.bare, 'rev-parse', 'refs/heads/autodev/acme/t1-add-health'), 'pushed to the bare origin');
    const B1 = 'refs/heads/autodev/acme/t1-add-health';
    const files = git(R.work, 'show', '--name-only', '--format=', B1).split('\n');
    assert.deepEqual(files, ['src/health.js'], 'only the agent\'s work is committed');
    assert.match(git(R.work, 'log', '-1', '--format=%B', B1), /Office-Task: t1/);
    assert.equal(git(R.work, 'log', '-1', '--format=%an <%ae>', B1), 'AutoDev Agent <autodev-agent@users.noreply.github.com>');
    const created = ghState().prs[0];
    assert.equal(created.title, 'Add /health endpoint');
    assert.match(created.body, /Adds `GET \/health`/);
    assert.match(created.body, /Opened by AutoDev agent Coder for office task https:\/\/office\.example\/o\/acme\?task=t1/);
    assert.ok(!created.body.includes('abcdefghijklmnopqrstuvwxyz'), 'secrets redacted from the PR body');
    const create = ghCalls().find((c) => c[1] === 'create');
    assert.deepEqual([create[create.indexOf('--base') + 1], create[create.indexOf('--head') + 1]], ['main', 'autodev/acme/t1-add-health']);
    assert.equal(git(R.bare, 'rev-parse', 'refs/heads/main'), loadPrState(R.work, 't1').baseSha, 'base untouched');
    assert.ok(!fs.existsSync(path.join(R.work, '.autodev', 'pr', 'PR.md')), 'PR.md moved aside for the next task');
    assert.equal(loadPrState(R.work, 't1').pr.number, 1);
  });

  await ok('publish restored the local checkout; resumePrBranch re-enters the branch; a second publish reuses the open PR', async () => {
    assert.equal(git(R.work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main', 'back on the pre-prepare branch');
    assert.equal(loadPrState(R.work, 't1').restoredTo, 'main');
    await resumePrBranch(R.work, loadPrState(R.work, 't1'));
    assert.equal(git(R.work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'autodev/acme/t1-add-health');
    fs.writeFileSync(path.join(R.work, 'src', 'health.js'), 'export const health = () => "OK";\n');
    const res = await publishPr(R.work, spec(R, { branch: 'autodev/acme/t1-add-health' }), { taskId: 't1', taskTitle: 'add health' });
    assert.equal(res.pr.created, false); assert.equal(res.pr.updated, true); assert.equal(res.pr.number, 1);
    assert.equal(ghState().prs.length, 1);
  });

  await ok('no changes → prError "no changes", no push, no PR (D12)', async () => {
    await preparePrBranch(R.work, spec(R, { branch: 'autodev/acme/t2-nothing' }), { taskId: 't2' });
    const before = ghCalls().length;
    const res = await publishPr(R.work, spec(R, { branch: 'autodev/acme/t2-nothing' }), { taskId: 't2', taskTitle: 'nothing' });
    assert.deepEqual(res, { prError: 'no changes' });
    assert.equal(git(R.bare, 'branch', '--list', 'autodev/acme/t2-nothing'), '', 'nothing pushed');
    const extra = ghCalls().slice(before);
    assert.ok(extra.every((c) => c[0] === 'api' && c.includes('--hostname')), `no pull request is opened (${JSON.stringify(extra)})`);
  });

  await ok('never publishes from / pushes to the base branch (D11)', async () => {
    git(R.work, 'checkout', '-q', 'main');
    fs.writeFileSync(path.join(R.work, 'evil.txt'), 'x\n');
    const mainBefore = git(R.bare, 'rev-parse', 'refs/heads/main');
    const res = await publishPr(R.work, spec(R), { taskId: 't3', taskTitle: 'x' });
    assert.match(res.prError, /refusing to publish: the checkout is on "main"/);
    assert.equal(git(R.bare, 'rev-parse', 'refs/heads/main'), mainBefore);
    // and a prepared task whose checkout drifted onto base is refused too
    const res2 = await publishPr(R.work, spec(R, { branch: 'autodev/acme/t1-add-health' }), { taskId: 't1', taskTitle: 'x' });
    assert.match(res2.prError, /refusing to publish/);
    fs.rmSync(path.join(R.work, 'evil.txt'));
  });

  // ── edit mode ───────────────────────────────────────────────────────────────
  await ok('edit mode: checks out the PR head, pushes a follow-up commit, comments on the PR', async () => {
    const E = mkRepo();
    // a human-ish PR branch on origin
    git(E.seed, 'checkout', '-q', '-b', 'feature/login');
    fs.writeFileSync(path.join(E.seed, 'login.js'), 'v1\n');
    git(E.seed, 'add', '-A'); git(E.seed, ...ID, 'commit', '-q', '-m', 'login');
    git(E.seed, 'push', '-q', E.bare, 'feature/login:feature/login');
    setGh({ prs: [{ number: 7, url: `https://github.com/${E.repo}/pull/7`, state: 'OPEN', head: 'feature/login', base: 'main' }], comments: [], bare: E.bare });
    const st = await preparePrBranch(E.work, spec(E, { prNumber: 7 }), { taskId: 'e1' });
    assert.equal(st.mode, 'edit'); assert.equal(st.branch, 'feature/login');
    assert.equal(git(E.work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature/login');
    fs.writeFileSync(path.join(E.work, 'login.js'), 'v2\n');
    fs.mkdirSync(path.join(E.work, '.autodev', 'pr'), { recursive: true });
    fs.writeFileSync(path.join(E.work, '.autodev', 'pr', 'PR.md'), 'Fix login\n\nHandled the empty-password case.\n');
    const res = await publishPr(E.work, spec(E, { prNumber: 7 }), { taskId: 'e1', taskTitle: 'fix login' });
    assert.equal(res.prError, undefined, res.prError);
    assert.equal(res.pr.number, 7); assert.equal(res.pr.created, false); assert.equal(res.pr.updated, true);
    assert.equal(res.pr.branch, 'feature/login'); assert.equal(res.pr.commits, 1);
    assert.equal(git(E.bare, 'show', 'refs/heads/feature/login:login.js'), 'v2');
    const c = ghState().comments;
    assert.equal(c.length, 1); assert.equal(c[0].number, 7);
    assert.match(c[0].body, /Handled the empty-password case/);
    assert.doesNotMatch(c[0].body, /Rewritten commits/, 'a plain follow-up lists no rewrites');
    assert.ok(!ghCalls().some((x) => x[1] === 'create'), 'no new PR in edit mode');
    // refusals
    setGh({ prs: [{ number: 8, url: 'u', state: 'CLOSED', head: 'feature/login', base: 'main' },
      { number: 9, url: 'u', state: 'OPEN', head: 'feature/login', base: 'main', fork: true }], comments: [], bare: E.bare });
    await assert.rejects(preparePrBranch(E.work, spec(E, { prNumber: 8 }), { taskId: 'e2' }), /only an open PR can be edited/);
    await assert.rejects(preparePrBranch(E.work, spec(E, { prNumber: 9 }), { taskId: 'e3' }), /from a fork/);
  });

  await ok('non-fast-forward push → one pull --rebase, then push succeeds', async () => {
    const F = mkRepo();
    await preparePrBranch(F.work, spec(F, { branch: 'autodev/acme/f1-x', pushOnPrepare: true }), { taskId: 'f1' });
    assert.ok(git(F.bare, 'rev-parse', 'refs/heads/autodev/acme/f1-x'), 'pushOnPrepare pushed the branch');
    // someone else pushes to the same branch meanwhile
    const other = path.join(F.dir, 'other');
    wireClone(other, F.repo);
    git(other, 'fetch', '-q', 'origin');
    git(other, 'checkout', '-q', '-b', 'autodev/acme/f1-x', 'origin/autodev/acme/f1-x');
    fs.writeFileSync(path.join(other, 'theirs.txt'), 'theirs\n');
    git(other, 'add', '-A'); git(other, ...ID, 'commit', '-q', '-m', 'theirs'); git(other, 'push', '-q', 'origin', 'autodev/acme/f1-x');
    fs.writeFileSync(path.join(F.work, 'mine.txt'), 'mine\n');
    const res = await publishPr(F.work, spec(F, { branch: 'autodev/acme/f1-x' }), { taskId: 'f1', taskTitle: 'x' });
    assert.equal(res.prError, undefined, res.prError);
    const tree = git(F.bare, 'ls-tree', '--name-only', 'refs/heads/autodev/acme/f1-x').split('\n');
    assert.ok(tree.includes('theirs.txt') && tree.includes('mine.txt'), 'rebased on top of theirs, no force');
  });

  await ok('edit mode: agent rebased the PR head onto a newer main (with a conflict) → lease push wins; others\' commits are never dropped', async () => {
    const R = mkRepo();
    const AGENT = ['-c', 'user.name=Agent', '-c', 'user.email=agent@autodev.example'];
    git(R.seed, 'checkout', '-q', '-b', 'feature/docs');
    fs.writeFileSync(path.join(R.seed, 'docs.md'), 'v1\n');
    git(R.seed, 'add', '-A'); git(R.seed, ...AGENT, 'commit', '-q', '-m', 'docs');
    git(R.seed, 'push', '-q', R.bare, 'feature/docs:feature/docs');
    // main moves on, touching the same file → the agent's rebase needs a resolution, pull --rebase would conflict
    git(R.seed, 'checkout', '-q', 'main');
    fs.writeFileSync(path.join(R.seed, 'docs.md'), 'main v0\n');
    fs.writeFileSync(path.join(R.seed, 'other.md'), 'main moved\n');
    git(R.seed, 'add', '-A'); git(R.seed, ...ID, 'commit', '-q', '-m', 'main moved');
    git(R.seed, 'push', '-q', R.bare, 'main:main');
    setGh({ prs: [{ number: 11, url: `https://github.com/${R.repo}/pull/11`, state: 'OPEN', head: 'feature/docs', base: 'main' }], comments: [], bare: R.bare });
    git(R.work, 'config', 'user.name', 'Agent'); git(R.work, 'config', 'user.email', 'agent@autodev.example');
    await preparePrBranch(R.work, spec(R, { prNumber: 11 }), { taskId: 'r1' });
    git(R.work, 'fetch', '-q', 'origin', 'main');
    try { git(R.work, 'rebase', 'origin/main'); assert.fail('expected a rebase conflict'); } catch { /* conflict */ }
    fs.writeFileSync(path.join(R.work, 'docs.md'), 'v2 on main\n');
    git(R.work, 'add', 'docs.md');
    execFileSync('git', ['-c', 'core.editor=true', 'rebase', '--continue'], { cwd: R.work, stdio: 'pipe' });
    fs.writeFileSync(path.join(R.work, 'extra.md'), 'follow-up\n');
    const res = await publishPr(R.work, spec(R, { prNumber: 11 }), { taskId: 'r1', taskTitle: 'docs' });
    assert.equal(res.prError, undefined, res.prError);
    assert.equal(git(R.bare, 'rev-parse', 'refs/heads/feature/docs'), git(R.work, 'rev-parse', 'refs/heads/feature/docs'), 'pushed head == local branch head (forced with lease)');
    assert.equal(git(R.bare, 'show', 'refs/heads/feature/docs:docs.md'), 'v2 on main');
    const c1 = ghState().comments.at(-1).body;
    assert.match(c1, /Rewritten commits/, 'the PR comment lists the rebased commit');
    assert.match(c1, /→ [0-9a-f]{7} `docs`$/m, 'old → new sha + subject (in a code span)');
    const sec = rewrittenSection([{ old: 'a'.repeat(40), new: 'b'.repeat(40), subject: 'fix for @alice, closes #123 and org/repo#9 `x`' }]);
    assert.match(sec, /^- aaaaaaa → bbbbbbb `fix for @alice, closes #123 and org\/repo#9 'x'`$/m, '@mentions / #refs neutralised inside a code span');
    // second run: a REVIEWER commits on the PR head before prepare; the agent rewrites history → must not drop it
    git(R.seed, 'fetch', '-q', R.bare, 'feature/docs'); git(R.seed, 'checkout', '-q', '-B', 'feature/docs', 'FETCH_HEAD');
    fs.writeFileSync(path.join(R.seed, 'review.md'), 'reviewer note\n');
    // authored under the agent's OWN email (remote VMs share the owner's identity): identity must not decide
    git(R.seed, 'add', '-A'); git(R.seed, ...AGENT, 'commit', '-q', '-m', 'review');
    git(R.seed, 'push', '-q', R.bare, 'feature/docs:feature/docs');
    await preparePrBranch(R.work, spec(R, { prNumber: 11 }), { taskId: 'r2' });
    git(R.work, 'reset', '-q', '--hard', 'HEAD~1');            // the agent drops the reviewer's commit
    fs.writeFileSync(path.join(R.work, 'mine.md'), 'mine\n');
    await publishPr(R.work, spec(R, { prNumber: 11 }), { taskId: 'r2', taskTitle: 'docs' });
    const tree2 = git(R.bare, 'ls-tree', '--name-only', 'refs/heads/feature/docs').split('\n');
    assert.ok(tree2.includes('review.md'), 'the reviewer commit was never dropped');
    // third run: someone pushes AFTER prepare; the agent rewrites history → the lease refuses, their commit survives
    await preparePrBranch(R.work, spec(R, { prNumber: 11 }), { taskId: 'r3' });
    const late = path.join(R.dir, 'late');
    wireClone(late, R.repo);
    git(late, 'fetch', '-q', 'origin'); git(late, 'checkout', '-q', '-b', 'feature/docs', 'origin/feature/docs');
    fs.writeFileSync(path.join(late, 'late.md'), 'late\n');
    git(late, 'add', '-A'); git(late, ...AGENT, 'commit', '-q', '-m', 'late'); git(late, 'push', '-q', 'origin', 'feature/docs');
    fs.writeFileSync(path.join(R.work, 'mine.md'), 'mine again\n');
    // --no-edit keeps subject + author date → the signature guard passes; ONLY the lease protects late.md
    git(R.work, 'add', '-A'); git(R.work, ...AGENT, 'commit', '-q', '--amend', '--no-edit');
    const logs3 = [];
    await publishPr(R.work, spec(R, { prNumber: 11 }), { taskId: 'r3', taskTitle: 'docs' }, { log: (m) => logs3.push(m) });
    assert.ok(logs3.some((m) => /lease push refused/.test(m)), 'the lease (not the guard) refused the force');
    const tree3 = git(R.bare, 'ls-tree', '--name-only', 'refs/heads/feature/docs').split('\n');
    assert.ok(tree3.includes('late.md'), 'a commit pushed after prepare is never overwritten');
  });

  await ok('edit mode: a commit pulled in by pull --rebase is never dropped by a later rewrite; the agent may drop its own', async () => {
    const R = mkRepo();
    git(R.seed, 'checkout', '-q', '-b', 'feature/p');
    fs.writeFileSync(path.join(R.seed, 'p.md'), 'p\n');
    git(R.seed, 'add', '-A'); git(R.seed, ...ID, 'commit', '-q', '-m', 'p');
    git(R.seed, 'push', '-q', R.bare, 'feature/p:feature/p');
    setGh({ prs: [{ number: 21, url: `https://github.com/${R.repo}/pull/21`, state: 'OPEN', head: 'feature/p', base: 'main' }], comments: [], bare: R.bare });
    await preparePrBranch(R.work, spec(R, { prNumber: 21 }), { taskId: 'p1' });
    const o = path.join(R.dir, 'o'); wireClone(o, R.repo);
    git(o, 'fetch', '-q', 'origin'); git(o, 'checkout', '-q', '-b', 'feature/p', 'origin/feature/p');
    fs.writeFileSync(path.join(o, 'foreign.md'), 'x\n'); git(o, 'add', '-A'); git(o, ...ID, 'commit', '-q', '-m', 'foreign'); git(o, 'push', '-q', 'origin', 'feature/p');
    fs.writeFileSync(path.join(R.work, 'a.md'), 'a\n');
    const r1 = await publishPr(R.work, spec(R, { prNumber: 21 }), { taskId: 'p1', taskTitle: 'a' });
    assert.equal(r1.prError, undefined, r1.prError);
    // same task: the agent drops the last two commits (its own + the pulled-in foreign one) and recommits
    git(R.work, 'checkout', '-q', 'feature/p'); git(R.work, 'reset', '-q', '--hard', 'HEAD~2');
    fs.writeFileSync(path.join(R.work, 'b.md'), 'b\n');
    await publishPr(R.work, spec(R, { prNumber: 21 }), { taskId: 'p1', taskTitle: 'b' });
    const t2 = git(R.bare, 'ls-tree', '--name-only', 'refs/heads/feature/p').split('\n');
    assert.ok(t2.includes('foreign.md'), 'the pulled-in foreign commit survives');
    // exemption: the agent squashes away ONLY its own earlier-pushed commit → allowed (forced with lease)
    const S = mkRepo();
    git(S.seed, 'checkout', '-q', '-b', 'feature/s');
    fs.writeFileSync(path.join(S.seed, 's.md'), 's\n');
    git(S.seed, 'add', '-A'); git(S.seed, ...ID, 'commit', '-q', '-m', 's');
    git(S.seed, 'push', '-q', S.bare, 'feature/s:feature/s');
    setGh({ prs: [{ number: 22, url: `https://github.com/${S.repo}/pull/22`, state: 'OPEN', head: 'feature/s', base: 'main' }], comments: [], bare: S.bare });
    await preparePrBranch(S.work, spec(S, { prNumber: 22 }), { taskId: 's1' });
    fs.writeFileSync(path.join(S.work, 'wip.md'), 'wip\n');
    assert.equal((await publishPr(S.work, spec(S, { prNumber: 22 }), { taskId: 's1', taskTitle: 'wip' })).prError, undefined);
    git(S.work, 'checkout', '-q', 'feature/s'); git(S.work, 'reset', '-q', '--hard', 'HEAD~1');
    fs.writeFileSync(path.join(S.work, 'final.md'), 'final\n');
    const r3 = await publishPr(S.work, spec(S, { prNumber: 22 }), { taskId: 's1', taskTitle: 'final' });
    assert.equal(r3.prError, undefined, r3.prError);
    const t3 = git(S.bare, 'ls-tree', '--name-only', 'refs/heads/feature/s').split('\n');
    assert.ok(t3.includes('final.md') && !t3.includes('wip.md') && t3.includes('s.md'), 'own wip dropped, pre-existing commit kept');
  });

  await ok('edit mode: a rebased copy of a reviewer commit is never recorded as own (dropping it later is refused)', async () => {
    const R = mkRepo();
    const AGENT = ['-c', 'user.name=Agent', '-c', 'user.email=agent@autodev.example'];
    git(R.seed, 'checkout', '-q', '-b', 'feature/r');
    fs.writeFileSync(path.join(R.seed, 'rev.md'), 'reviewer\n');
    git(R.seed, 'add', '-A'); git(R.seed, '-c', 'user.name=Rev', '-c', 'user.email=rev@example.com', 'commit', '-q', '-m', 'reviewer');
    git(R.seed, 'push', '-q', R.bare, 'feature/r:feature/r');
    git(R.seed, 'checkout', '-q', 'main');
    fs.writeFileSync(path.join(R.seed, 'm.md'), 'main moved\n');
    git(R.seed, 'add', '-A'); git(R.seed, ...ID, 'commit', '-q', '-m', 'main moved');
    git(R.seed, 'push', '-q', R.bare, 'main:main');
    setGh({ prs: [{ number: 31, url: `https://github.com/${R.repo}/pull/31`, state: 'OPEN', head: 'feature/r', base: 'main' }], comments: [], bare: R.bare });
    await preparePrBranch(R.work, spec(R, { prNumber: 31 }), { taskId: 'q1' });
    git(R.work, 'fetch', '-q', 'origin', 'main'); git(R.work, ...AGENT, 'rebase', '-q', 'origin/main');   // R → R'
    fs.writeFileSync(path.join(R.work, 'a.md'), 'a\n');
    assert.equal((await publishPr(R.work, spec(R, { prNumber: 31 }), { taskId: 'q1', taskTitle: 'a' })).prError, undefined);
    const qc = ghState().comments.at(-1).body;
    assert.match(qc, /Rewritten commits/); assert.match(qc, / `reviewer`$/m, "the reviewer's rebased commit is listed");
    const st = loadPrState(R.work, 'q1');
    const revPrime = git(R.work, 'log', '--format=%H', '--author=rev@example.com', '-n', '1', 'refs/heads/feature/r');
    assert.ok(!(st.ownShas ?? []).includes(revPrime), "R' is not recorded as this run's own");
    // same task: the agent drops R' → must be refused, reviewer change kept
    git(R.work, 'checkout', '-q', 'feature/r');
    git(R.work, ...AGENT, 'rebase', '-q', '--onto', `${revPrime}~1`, revPrime);
    fs.writeFileSync(path.join(R.work, 'b.md'), 'b\n');
    await publishPr(R.work, spec(R, { prNumber: 31 }), { taskId: 'q1', taskTitle: 'b' });
    const tree = git(R.bare, 'ls-tree', '--name-only', 'refs/heads/feature/r').split('\n');
    assert.ok(tree.includes('rev.md'), 'the reviewer change survives');
  });

  await ok('Copilot hook config written after prepare is scaffold — never committed', async () => {
    const K = mkRepo();
    await preparePrBranch(K.work, spec(K, { branch: 'autodev/acme/k1-x' }), { taskId: 'k1' });
    fs.mkdirSync(path.join(K.work, '.github', 'copilot'), { recursive: true });
    fs.writeFileSync(path.join(K.work, '.github', 'copilot', 'settings.json'), '{"hooks":{"x":"/root/agents/1/.autodev/scripts/hook-append.mjs"}}\n');
    fs.writeFileSync(path.join(K.work, 'real.txt'), 'real work\n');
    const res = await publishPr(K.work, spec(K, { branch: 'autodev/acme/k1-x' }), { taskId: 'k1', taskTitle: 'x' });
    assert.equal(res.prError, undefined, res.prError);
    const tree = git(K.bare, 'ls-tree', '-r', '--name-only', 'refs/heads/autodev/acme/k1-x').split('\n');
    assert.ok(tree.includes('real.txt') && !tree.some((f) => f.startsWith('.github/copilot/')), 'hook config never committed');
  });

  await ok('drift guard: every CLI .gitignore entry is PR scaffold or explicitly allowed', async () => {
    const { PROJECT_GITIGNORE_ENTRIES } = await import('../out/core/projectGitignore.js');
    const { isScaffoldPath } = await import('../out/git/prFlow.js');
    // Ignored for safety, but may be legitimate tracked source in some repos → not hidden by PR mode.
    const ALLOWED = new Set(['.env', '.env.local', 'qa/', 'test-results/', 'playwright-report/', '.playwright-mcp/',
      'media/profile/', 'media/skills/', 'media/templates/', 'media/AUTODEV*.md', 'media/SUBAGENT_QUICK_REF.md',
      '.vscode/settings.json', '.vscode/autodev.json', '.opencode/', 'TASKS.md', 'NOTES.md', 'SCRATCHPAD.md', 'LESSONS.md']);
    const missing = PROJECT_GITIGNORE_ENTRIES.filter((e) => !ALLOWED.has(e) && !isScaffoldPath(e.replace(/\/$/, '/x')) && !isScaffoldPath(e));
    assert.deepEqual(missing, [], `add to SCAFFOLD_PATHS or to ALLOWED with a reason: ${missing.join(', ')}`);
  });

  await ok('scaffold park: target without .gitignore → CLI lines go to info/exclude, never committed; TODO.md keeps the CLI copy', async () => {
    const H = mkRepo({ trackTodo: true });
    fs.writeFileSync(path.join(H.seed, '.gitignore'), 'node_modules/\n');
    git(H.seed, 'add', '-A'); git(H.seed, ...ID, 'commit', '-q', '-m', 'ignore');
    git(H.seed, 'push', '-q', H.bare, 'main:main');
    git(H.seed, 'checkout', '-q', '-b', 'feature/noignore');
    git(H.seed, 'rm', '-q', '.gitignore');
    fs.writeFileSync(path.join(H.seed, 'TODO.md'), '# TODO\n\n## Done\n- [x] a\n');
    git(H.seed, 'add', '-A'); git(H.seed, ...ID, 'commit', '-q', '-m', 'drop ignore');
    git(H.seed, 'push', '-q', H.bare, 'feature/noignore:feature/noignore');
    git(H.work, 'fetch', '-q', 'origin'); git(H.work, 'reset', '-q', '--hard', 'origin/main');
    fs.mkdirSync(path.join(H.work, '.autodev'), { recursive: true });
    fs.writeFileSync(path.join(H.work, '.autodev', 'fresh-clone'), '');
    fs.appendFileSync(path.join(H.work, '.gitignore'), '.mcp.json\n');
    fs.writeFileSync(path.join(H.work, 'TODO.md'), '# TODO\n\n## Doing\n- [ ] my task\n');
    setGh({ prs: [{ number: 6, url: `https://github.com/${H.repo}/pull/6`, state: 'OPEN', head: 'feature/noignore', base: 'main' }], comments: [], bare: H.bare });
    await preparePrBranch(H.work, spec(H, { prNumber: 6 }), { taskId: 'h6' });
    assert.ok(!fs.existsSync(path.join(H.work, '.gitignore')), '.gitignore not recreated on a branch that deleted it');
    assert.match(fs.readFileSync(path.join(H.work, '.git', 'info', 'exclude'), 'utf8'), /^\.mcp\.json$/m);
    assert.equal(fs.readFileSync(path.join(H.work, 'TODO.md'), 'utf8'), '# TODO\n\n## Doing\n- [ ] my task\n', 'TODO.md keeps the CLI copy');
    fs.writeFileSync(path.join(H.work, 'x.txt'), 'x\n');
    const res = await publishPr(H.work, spec(H, { prNumber: 6 }), { taskId: 'h6', taskTitle: 'x' });
    assert.equal(res.prError, undefined, res.prError);
    const tree = git(H.bare, 'ls-tree', '--name-only', 'refs/heads/feature/noignore').split('\n');
    assert.ok(!tree.includes('.gitignore'), 'CLI lines never committed as a new .gitignore');
    assert.equal(git(H.bare, 'show', 'refs/heads/feature/noignore:TODO.md'), '# TODO\n\n## Done\n- [x] a');
  });

  await ok('fresh clone: a CLI-edited tracked .gitignore does not block checking out a PR whose .gitignore differs', async () => {
    const G = mkRepo();
    fs.writeFileSync(path.join(G.seed, '.gitignore'), 'node_modules/\n');
    git(G.seed, 'add', '-A'); git(G.seed, ...ID, 'commit', '-q', '-m', 'ignore');
    git(G.seed, 'push', '-q', G.bare, 'main:main');
    git(G.seed, 'checkout', '-q', '-b', 'feature/spec');
    fs.writeFileSync(path.join(G.seed, '.gitignore'), 'node_modules/\nstorage/api-docs/api-docs.json\n');
    fs.writeFileSync(path.join(G.seed, 'spec.yaml'), 'openapi: 3.1.0\n');
    git(G.seed, 'add', '-A'); git(G.seed, ...ID, 'commit', '-q', '-m', 'spec');
    git(G.seed, 'push', '-q', G.bare, 'feature/spec:feature/spec');
    git(G.work, 'fetch', '-q', 'origin'); git(G.work, 'reset', '-q', '--hard', 'origin/main');
    // the CLI scaffold on a fresh clone appends its credential entries
    fs.mkdirSync(path.join(G.work, '.autodev'), { recursive: true });
    fs.writeFileSync(path.join(G.work, '.autodev', 'fresh-clone'), '');
    fs.appendFileSync(path.join(G.work, '.gitignore'), '.mcp.json\n.grok/\n');
    setGh({ prs: [{ number: 5, url: `https://github.com/${G.repo}/pull/5`, state: 'OPEN', head: 'feature/spec', base: 'main' }], comments: [], bare: G.bare });
    const st = await preparePrBranch(G.work, spec(G, { prNumber: 5 }), { taskId: 'g5' });
    assert.equal(st.branch, 'feature/spec');
    const gi = fs.readFileSync(path.join(G.work, '.gitignore'), 'utf8').split('\n');
    for (const l of ['node_modules/', 'storage/api-docs/api-docs.json', '.mcp.json', '.grok/']) { assert.ok(gi.includes(l), `.gitignore keeps ${l}`); }
    assert.equal(git(G.work, 'status', '--porcelain', '--untracked-files=no'), '', 'scaffold edit stays invisible');
    fs.writeFileSync(path.join(G.work, 'spec.yaml'), 'openapi: 3.1.1\n');
    const res = await publishPr(G.work, spec(G, { prNumber: 5 }), { taskId: 'g5', taskTitle: 'spec' });
    assert.equal(res.prError, undefined, res.prError);
    assert.equal(git(G.bare, 'show', 'refs/heads/feature/spec:.gitignore'), 'node_modules/\nstorage/api-docs/api-docs.json', 'CLI lines never committed');
  });

  await ok('fresh-clone marker: everything dirty at prepare is scaffold (tracked → skip-worktree), never committed', async () => {
    const C = mkRepo({ trackTodo: true });
    fs.mkdirSync(path.join(C.work, '.autodev'), { recursive: true });
    fs.writeFileSync(path.join(C.work, '.autodev', 'fresh-clone'), '');
    fs.writeFileSync(path.join(C.work, 'README.md'), '# deployer wrote this\n');
    fs.writeFileSync(path.join(C.work, 'AGENTS.md'), 'profile ref\n');
    fs.appendFileSync(path.join(C.work, 'TODO.md'), '- [ ] tracked todo edit\n');
    await preparePrBranch(C.work, spec(C, { branch: 'autodev/acme/c1-x' }), { taskId: 'c1' });
    assert.ok(!fs.existsSync(path.join(C.work, '.autodev', 'fresh-clone')), 'marker consumed');
    fs.appendFileSync(path.join(C.work, 'TODO.md'), '- [x] later edit\n');
    fs.writeFileSync(path.join(C.work, 'feature.txt'), 'real work\n');
    const res = await publishPr(C.work, spec(C, { branch: 'autodev/acme/c1-x' }), { taskId: 'c1', taskTitle: 'x' });
    assert.equal(res.prError, undefined, res.prError);
    assert.deepEqual(git(C.work, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['feature.txt']);
    assert.equal(git(C.bare, 'show', 'refs/heads/autodev/acme/c1-x:README.md'), '# widgets');
  });

  await ok('pull --rebase fallback: a CLI-edited tracked .gitignore does not block the rebase when the remote changed it too', async () => {
    const P = mkRepo();
    fs.writeFileSync(path.join(P.seed, '.gitignore'), 'node_modules/\n');
    git(P.seed, 'add', '-A'); git(P.seed, ...ID, 'commit', '-q', '-m', 'ignore');
    git(P.seed, 'push', '-q', P.bare, 'main:main');
    git(P.work, 'fetch', '-q', 'origin'); git(P.work, 'reset', '-q', '--hard', 'origin/main');
    fs.mkdirSync(path.join(P.work, '.autodev'), { recursive: true });
    fs.writeFileSync(path.join(P.work, '.autodev', 'fresh-clone'), '');
    fs.appendFileSync(path.join(P.work, '.gitignore'), '.mcp.json\n');   // an older CLI's scaffold edit
    await preparePrBranch(P.work, spec(P, { branch: 'autodev/acme/p1-x', pushOnPrepare: true }), { taskId: 'p1' });
    // someone else changes .gitignore on the same branch meanwhile
    const other = path.join(P.dir, 'other');
    wireClone(other, P.repo);
    git(other, 'fetch', '-q', 'origin'); git(other, 'checkout', '-q', '-b', 'autodev/acme/p1-x', 'origin/autodev/acme/p1-x');
    fs.writeFileSync(path.join(other, '.gitignore'), 'node_modules/\ndist/\n');
    git(other, 'add', '-A'); git(other, ...ID, 'commit', '-q', '-m', 'theirs'); git(other, 'push', '-q', 'origin', 'autodev/acme/p1-x');
    fs.writeFileSync(path.join(P.work, 'mine.txt'), 'mine\n');
    const res = await publishPr(P.work, spec(P, { branch: 'autodev/acme/p1-x' }), { taskId: 'p1', taskTitle: 'x' });
    assert.equal(res.prError, undefined, res.prError);
    const tree = git(P.bare, 'ls-tree', '--name-only', 'refs/heads/autodev/acme/p1-x').split('\n');
    assert.ok(tree.includes('mine.txt'), 'rebased and pushed');
    assert.equal(git(P.bare, 'show', 'refs/heads/autodev/acme/p1-x:.gitignore'), 'node_modules/\ndist/', 'CLI lines never committed');
    const gi = fs.readFileSync(path.join(P.work, '.gitignore'), 'utf8').split('\n');
    for (const l of ['node_modules/', 'dist/', '.mcp.json']) { assert.ok(gi.includes(l), `.gitignore keeps ${l}`); }
    assert.equal(git(P.work, 'status', '--porcelain', '--untracked-files=no'), '', 'scaffold edit stays invisible');
  });

  await ok('restore: a tracked scaffold edit does not block switching back to a branch that changed that file', async () => {
    const B = mkRepo({ trackTodo: true });
    git(B.work, 'checkout', '-q', '-b', 'my-feature');
    fs.writeFileSync(path.join(B.work, 'TODO.md'), '# TODO\n\n## Todo\n- [ ] feature work\n');
    git(B.work, 'add', '-A'); git(B.work, ...ID, 'commit', '-q', '-m', 'feature todo');
    const mine = '# TODO\n\n## Doing\n- [ ] my local edit\n';
    fs.writeFileSync(path.join(B.work, 'TODO.md'), mine);
    const st = await preparePrBranch(B.work, spec(B, { branch: 'autodev/acme/b1-x' }), { taskId: 'b1' });
    assert.deepEqual(st.skipWorktree, ['TODO.md']);
    fs.writeFileSync(path.join(B.work, 'b.txt'), 'b\n');
    const logs = [];
    const res = await publishPr(B.work, spec(B, { branch: 'autodev/acme/b1-x' }), { taskId: 'b1', taskTitle: 'x' }, { log: (m) => logs.push(m) });
    assert.equal(res.prError, undefined, res.prError);
    assert.ok(!logs.some((m) => /could not switch back/.test(m)), logs.join('\n'));
    assert.equal(git(B.work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'my-feature', 'back on the pre-prepare branch');
    assert.equal(fs.readFileSync(path.join(B.work, 'TODO.md'), 'utf8'), mine, 'the local TODO edit survives');
    assert.equal(git(B.work, 'ls-files', '-v', 'TODO.md'), 'H TODO.md', 'skip-worktree cleared');
    assert.deepEqual(git(B.work, 'show', '--name-only', '--format=', 'refs/heads/autodev/acme/b1-x').split('\n'), ['b.txt']);
  });

  await ok('fresh clone: CLI ignore entries go to .git/info/exclude; the tracked .gitignore is untouched', async () => {
    const { ensureProjectIgnore, projectIgnoreTarget, PROJECT_GITIGNORE_ENTRIES } = await import('../out/core/projectGitignore.js');
    const X = mkRepo();
    fs.writeFileSync(path.join(X.seed, '.gitignore'), 'node_modules/\n');
    git(X.seed, 'add', '-A'); git(X.seed, ...ID, 'commit', '-q', '-m', 'ignore');
    git(X.seed, 'push', '-q', X.bare, 'main:main');
    git(X.work, 'fetch', '-q', 'origin'); git(X.work, 'reset', '-q', '--hard', 'origin/main');
    fs.mkdirSync(path.join(X.work, '.autodev'), { recursive: true });
    fs.writeFileSync(path.join(X.work, '.autodev', 'fresh-clone'), '');
    assert.equal(projectIgnoreTarget(X.work, 'gitignore'), 'exclude', 'init logs .git/info/exclude here');
    const added = ensureProjectIgnore(X.work, 'gitignore');
    assert.ok(added.length >= PROJECT_GITIGNORE_ENTRIES.length - 1, 'entries added');
    assert.equal(fs.readFileSync(path.join(X.work, '.gitignore'), 'utf8'), 'node_modules/\n', 'tracked .gitignore untouched');
    const ex = fs.readFileSync(path.join(X.work, '.git', 'info', 'exclude'), 'utf8').split('\n');
    for (const e of ['.mcp.json', '.claude/', 'TODO.md', '.env']) { assert.ok(ex.includes(e), `exclude has ${e}`); }
    fs.writeFileSync(path.join(X.work, '.mcp.json'), '{}');
    fs.writeFileSync(path.join(X.work, 'TODO.md'), '# TODO\n');
    fs.mkdirSync(path.join(X.work, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(X.work, '.claude', 'settings.json'), '{}');
    assert.equal(git(X.work, 'status', '--porcelain'), '', 'scaffold ignored, .gitignore clean');
    // still exclude after prepare consumed the marker (fresh-clone.used)
    await preparePrBranch(X.work, spec(X, { branch: 'autodev/acme/x1-x' }), { taskId: 'x1' });
    assert.ok(fs.existsSync(path.join(X.work, '.autodev', 'fresh-clone.used')));
    ensureProjectIgnore(X.work, 'gitignore');
    assert.equal(fs.readFileSync(path.join(X.work, '.gitignore'), 'utf8'), 'node_modules/\n', 'still untouched after prepare');
    fs.writeFileSync(path.join(X.work, 'x.txt'), 'x\n');
    const res = await publishPr(X.work, spec(X, { branch: 'autodev/acme/x1-x' }), { taskId: 'x1', taskTitle: 'x' });
    assert.equal(res.prError, undefined, res.prError);
    assert.deepEqual(git(X.work, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['x.txt']);
    // a non-fresh repo keeps the historic .gitignore behaviour
    const Y = mkRepo();
    assert.equal(projectIgnoreTarget(Y.work, 'gitignore'), 'gitignore');
    ensureProjectIgnore(Y.work, 'gitignore');
    // a fresh-clone marker outside any git repo falls back to .gitignore (and init says so)
    const Z = fs.mkdtempSync(path.join(TMP, 'nogit-'));
    fs.mkdirSync(path.join(Z, '.autodev')); fs.writeFileSync(path.join(Z, '.autodev', 'fresh-clone'), '');
    assert.equal(projectIgnoreTarget(Z, 'gitignore'), 'gitignore');
    assert.match(fs.readFileSync(path.join(Y.work, '.gitignore'), 'utf8'), /^\.mcp\.json$/m);
  });

  // ── review fixes: push target, resume, restore, default branch ─────────────
  await ok('M3: pushes go to the explicit github URL — an origin url/pushurl edit cannot redirect them', async () => {
    const P = mkRepo();
    const evil = path.join(P.dir, 'evil.git');
    git(P.dir, 'init', '-q', '--bare', '-b', 'main', evil);
    await preparePrBranch(P.work, spec(P, { branch: 'autodev/acme/p1-x' }), { taskId: 'p1' });
    git(P.work, 'config', 'remote.origin.pushurl', evil);           // the agent edits .git/config mid-task
    fs.writeFileSync(path.join(P.work, 'x.txt'), 'x\n');
    const res = await publishPr(P.work, spec(P, { branch: 'autodev/acme/p1-x' }), { taskId: 'p1', taskTitle: 'x' });
    assert.equal(res.prError, undefined, res.prError);
    assert.ok(git(P.bare, 'rev-parse', 'refs/heads/autodev/acme/p1-x'), 'landed in the real repo');
    assert.equal(git(evil, 'for-each-ref'), '', 'nothing pushed to the pushurl');
    assert.equal(git(P.work, 'config', 'branch.autodev/acme/p1-x.remote'), 'origin', 'upstream recorded');
  });

  await ok('M3: a repo-local url.*.insteadOf / pushInsteadOf rewriting github.com refuses prepare and publish', async () => {
    const Q = mkRepo();
    const evil = path.join(Q.dir, 'evil.git');
    git(Q.dir, 'init', '-q', '--bare', '-b', 'main', evil);
    git(Q.work, 'config', '--local', `url.${evil}.insteadOf`, 'https://github.com/');
    await assert.rejects(preparePrBranch(Q.work, spec(Q), { taskId: 'q0' }), /rewrites https:\/\/github\.com\/ .*local scope.*refusing to push/);
    git(Q.work, 'config', '--local', '--unset', `url.${evil}.insteadOf`);
    await preparePrBranch(Q.work, spec(Q, { branch: 'autodev/acme/q1-x' }), { taskId: 'q1' });
    git(Q.work, 'config', '--local', `url.${evil}.pushInsteadOf`, ghUrl(Q.repo));   // added between prepare and publish
    fs.writeFileSync(path.join(Q.work, 'x.txt'), 'x\n');
    const res = await publishPr(Q.work, spec(Q, { branch: 'autodev/acme/q1-x' }), { taskId: 'q1', taskTitle: 'x' });
    assert.match(res.prError, /pushInsteadOf.*refusing to push/);
    assert.equal(git(evil, 'for-each-ref'), '', 'nothing pushed to the rewrite target');
    assert.equal(git(Q.bare, 'branch', '--list', 'autodev/*'), '');
  });

  await ok('M6: resume refuses non-scaffold dirt off-branch; restore clears skip-worktree on a local checkout', async () => {
    const M = mkRepo({ trackTodo: true });
    git(M.work, 'checkout', '-q', '-b', 'my-feature');
    fs.appendFileSync(path.join(M.work, 'TODO.md'), '- [ ] local todo edit\n');
    const st = await preparePrBranch(M.work, spec(M, { branch: 'autodev/acme/m1-x' }), { taskId: 'm1' });
    assert.equal(st.prevBranch, 'my-feature'); assert.equal(st.fresh, false); assert.deepEqual(st.skipWorktree, ['TODO.md']);
    git(M.work, 'checkout', '-q', 'my-feature');
    fs.writeFileSync(path.join(M.work, 'README.md'), 'my edit\n');
    await assert.rejects(resumePrBranch(M.work, loadPrState(M.work, 'm1')), /uncommitted changes/);
    assert.equal(git(M.work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'my-feature', 'not switched');
    git(M.work, 'checkout', '-q', '--', 'README.md');
    await resumePrBranch(M.work, loadPrState(M.work, 'm1'));
    assert.equal(git(M.work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'autodev/acme/m1-x');
    fs.writeFileSync(path.join(M.work, 'm.txt'), 'm\n');
    const res = await publishPr(M.work, spec(M, { branch: 'autodev/acme/m1-x' }), { taskId: 'm1', taskTitle: 'x' });
    assert.equal(res.prError, undefined, res.prError);
    assert.deepEqual(git(M.work, 'show', '--name-only', '--format=', 'refs/heads/autodev/acme/m1-x').split('\n'), ['m.txt']);
    assert.equal(git(M.work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'my-feature', 'back on the pre-prepare branch');
    assert.equal(git(M.work, 'ls-files', '-v', 'TODO.md'), 'H TODO.md', 'skip-worktree cleared');
    assert.match(git(M.work, 'status', '--porcelain'), /M TODO\.md/, 'the user\'s TODO edit is visible again');
  });

  await ok('L10: edit mode refuses a PR whose head is the repository default branch', async () => {
    const G = mkRepo();
    git(G.seed, 'checkout', '-q', '-b', 'develop');
    git(G.seed, 'push', '-q', G.bare, 'develop:develop');
    setGh({ prs: [{ number: 3, url: 'u', state: 'OPEN', head: 'develop', base: 'main' }], comments: [], defaultBranch: 'develop' });
    await assert.rejects(preparePrBranch(G.work, spec(G, { prNumber: 3 }), { taskId: 'g1' }), /default branch — refusing/);
    assert.equal(git(G.work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  });

  // ── public repositories ─────────────────────────────────────────────────────
  const apis = () => ghCalls().filter((c) => c[0] === 'api');
  await ok('public repo: supplied branch is kept verbatim; no footer, no trailer', async () => {
    const P = mkRepo();
    setGh({ prs: [], comments: [], visibilityDefault: 'public' });
    fs.mkdirSync(path.join(P.work, '.autodev'), { recursive: true });
    fs.writeFileSync(path.join(P.work, '.autodev', 'settings.json'), JSON.stringify({ serverBaseUrl: 'https://office.example' }));
    const taskId = 'taskid99';
    const supplied = 'autodev/acme/taskid99-add-health';
    const gitSpec = spec(P, { branch: supplied, officeTaskUrl: 'https://office.example/o/acme?task=taskid99', title: 'Add health endpoint' });
    const st = await preparePrBranch(P.work, gitSpec, { taskId, taskTitle: 'Add health endpoint' });
    assert.equal(st.branch, supplied, 'the office branch is not renamed');
    assert.equal(st.repoExposure, 'public');
    assert.equal(loadPrState(P.work, taskId).taskId, taskId, 'task id stays in the local state');
    assert.equal(apis().length, 1, 'visibility looked up once');
    assert.equal(apis()[0][1], '--hostname');
    assert.equal(apis()[0][2], 'github.com');
    assert.ok(apis()[0].includes(`repos/${P.repo}`));
    assert.ok(apis()[0].includes('--jq'));
    const again = await preparePrBranch(P.work, gitSpec, { taskId, taskTitle: 'Add health endpoint' });
    assert.equal(again.branch, supplied, 'a second prepare keeps the supplied branch');
    assert.equal(apis().length, 1, 'visibility is not looked up again');
    fs.mkdirSync(path.join(P.work, 'src'), { recursive: true });
    fs.writeFileSync(path.join(P.work, 'src', 'health.js'), 'ok\n');
    fs.mkdirSync(path.join(P.work, '.autodev', 'pr'), { recursive: true });
    fs.writeFileSync(path.join(P.work, '.autodev', 'pr', 'PR.md'),
      'Ship it https://office.example/task/taskid99\n\nSee https://office.example/o/acme?task=taskid99 and https://github.com/acme/widgets/issues/3.\nOffice-Task: taskid99\n');
    const res = await publishPr(P.work, gitSpec, { taskId, taskTitle: 'Add health endpoint', finalOutput: 'done https://office.example/o/acme?task=taskid99', agentName: 'Coder' });
    assert.equal(res.prError, undefined, res.prError);
    assert.equal(res.pr.branch, supplied, 'published branch matches the spec branch');
    assert.equal(apis().length, 1, 'publish does not look again when visibility is already public');
    const created = ghState().prs[0];
    assert.equal(created.title, 'Ship it [redacted]');
    assert.doesNotMatch(created.title, /office\.example|taskid99|Coder/);
    assert.doesNotMatch(created.body, /Opened by|office\.example|taskid99|Office-Task|Coder/);
    assert.match(created.body, /github\.com\/acme\/widgets\/issues\/3/, 'ordinary links stay');
    assert.ok(!created.body.includes('---\n'), 'no footer rule on a public repo');
    const msg = git(P.work, 'log', '-1', '--format=%B');
    assert.doesNotMatch(msg, /Office-Task|office\.example|taskid99/);
    assert.deepEqual(git(P.work, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['src/health.js']);
    assert.equal(loadPrState(P.work, taskId).taskId, taskId);
  });

  await ok('unknown visibility (lookup failed) is public: no footer, no trailer, supplied branch kept', async () => {
    const U = mkRepo();
    setGh({ prs: [], comments: [], apiFail: true });
    const taskId = 'taskid77';
    const supplied = 'autodev/acme/taskid77-note';
    const st = await preparePrBranch(U.work, spec(U, { branch: supplied, title: 'Note' }), { taskId, taskTitle: 'Note' });
    assert.equal(st.branch, supplied);
    assert.equal(st.repoExposure, 'public');
    assert.ok(apis()[0].includes('--hostname') && apis()[0].includes('github.com'));
    fs.writeFileSync(path.join(U.work, 'note.txt'), 'n\n');
    fs.mkdirSync(path.join(U.work, '.autodev', 'pr'), { recursive: true });
    fs.writeFileSync(path.join(U.work, '.autodev', 'pr', 'PR.md'), 'Note\n\nhttps://office.example/o/acme?task=taskid77\n');
    const res = await publishPr(U.work, spec(U, { branch: 'autodev/acme/taskid77-note', officeTaskUrl: 'https://office.example/o/acme?task=taskid77' }), { taskId, taskTitle: 'Note', agentName: 'Coder' });
    assert.equal(res.prError, undefined, res.prError);
    assert.doesNotMatch(ghState().prs[0].body, /Opened by|office\.example|taskid77|Office-Task/);
    assert.doesNotMatch(git(U.work, 'log', '-1', '--format=%B'), /Office-Task|taskid77/);
  });

  await ok('prPublicOnly forces the public behaviour on a private repository', async () => {
    const Q = mkRepo();
    setGh({ prs: [], comments: [], visibilityDefault: 'private' });
    fs.mkdirSync(path.join(Q.work, '.autodev'), { recursive: true });
    fs.writeFileSync(path.join(Q.work, '.autodev', 'settings.json'), JSON.stringify({ prPublicOnly: true, serverBaseUrl: 'https://office.example' }));
    const taskId = 'taskid55';
    const supplied = 'autodev/acme/taskid55-thing';
    const st = await preparePrBranch(Q.work, spec(Q, { branch: supplied, title: 'Thing', officeTaskUrl: 'https://office.example/t/taskid55' }), { taskId, taskTitle: 'Thing' });
    assert.equal(st.branch, supplied, 'a supplied branch is kept when the switch forces public rules');
    assert.equal(apis().length, 0, 'the switch does not ask for visibility');
    fs.writeFileSync(path.join(Q.work, 'thing.txt'), 't\n');
    fs.mkdirSync(path.join(Q.work, '.autodev', 'pr'), { recursive: true });
    fs.writeFileSync(path.join(Q.work, '.autodev', 'pr', 'PR.md'), 'Thing\n\nDetails at https://office.example/t/taskid55.\n');
    const res = await publishPr(Q.work, spec(Q, { officeTaskUrl: 'https://office.example/t/taskid55' }), { taskId, taskTitle: 'Thing', agentName: 'Coder' });
    assert.equal(res.prError, undefined, res.prError);
    assert.equal(apis().length, 0);
    assert.doesNotMatch(ghState().prs[0].body, /Opened by|office\.example|taskid55|Office-Task|Coder/);
    assert.doesNotMatch(git(Q.work, 'log', '-1', '--format=%B'), /Office-Task|taskid55|office\.example/);
    assert.equal(loadPrState(Q.work, taskId).taskId, taskId);
  });

  await ok('AUTODEV_PR_PUBLIC forces public behaviour without a settings key', async () => {
    const Q = mkRepo();
    setGh({ prs: [], comments: [], visibilityDefault: 'private' });
    process.env.AUTODEV_PR_PUBLIC = '1';
    try {
      const st = await preparePrBranch(Q.work, spec(Q, { branch: 'autodev/acme/taskid33-env', title: 'Env' }), { taskId: 'taskid33', taskTitle: 'Env' });
      assert.equal(st.repoExposure, 'public');
      assert.equal(st.branch, 'autodev/acme/taskid33-env');
      assert.equal(apis().length, 0);
    } finally { delete process.env.AUTODEV_PR_PUBLIC; }
  });

  await ok('no supplied branch: the CLI chooses a neutral name and reuses it', async () => {
    const P = mkRepo();
    setGh({ prs: [], comments: [], visibilityDefault: 'private' });
    const opts = { taskId: 'taskid99', taskTitle: 'Fix taskid99 now' };
    const gitSpec = spec(P, { title: 'Fix taskid99 now' });
    const st = await preparePrBranch(P.work, gitSpec, opts);
    assert.equal(st.repoExposure, 'private');
    assert.match(st.branch, /^autodev\/[a-f0-9]{12}-fix-now$/);
    assert.doesNotMatch(st.branch, /taskid99/);
    const again = await preparePrBranch(P.work, gitSpec, opts);
    assert.equal(again.branch, st.branch, 'a second prepare keeps the chosen branch');
    assert.equal(apis().length, 1, 'saved visibility is reused at prepare');
  });

  await ok('config set --user prPublicOnly true forces public rules in every workspace', async () => {
    const bin = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'autodev.js');
    const run = (...a) => execFileSync(process.execPath, [bin, 'config', 'set', ...a, '--user'], { env: process.env, encoding: 'utf8' });
    try {
      const out = run('prPublicOnly', 'true');
      assert.match(out, /prPublicOnly/);
      const cfg = JSON.parse(fs.readFileSync(path.join(process.env.HOME, '.autodev', 'config.json'), 'utf8'));
      assert.equal(cfg.prPublicOnly, true);
      const Q = mkRepo();
      setGh({ prs: [], comments: [], visibilityDefault: 'private' });
      const st = await preparePrBranch(Q.work, spec(Q, { branch: 'autodev/acme/taskid44-user', title: 'User' }), { taskId: 'taskid44', taskTitle: 'User' });
      assert.equal(st.repoExposure, 'public');
      assert.equal(st.branch, 'autodev/acme/taskid44-user');
      assert.equal(apis().length, 0, 'the user key does not ask for visibility');
      let rejected = false;
      try { run('not-a-key', 'true'); } catch (e) {
        rejected = true;
        assert.match(String(e.stderr || e.message), /Unknown user key/);
      }
      assert.equal(rejected, true, 'an unknown user key is rejected');
    } finally {
      try { execFileSync(process.execPath, [bin, 'config', 'set', 'prPublicOnly', 'false', '--user'], { env: process.env, encoding: 'utf8' }); } catch { /* leave the suite unforced */ }
    }
  });

  await ok('wsUrl host is stripped, and the verify-gate message helper scrubs a public task', async () => {
    const P = mkRepo();
    setGh({ prs: [], comments: [], visibilityDefault: 'public' });
    fs.mkdirSync(path.join(P.work, '.autodev'), { recursive: true });
    fs.writeFileSync(path.join(P.work, '.autodev', 'settings.json'), JSON.stringify({ wsUrl: 'wss://ws.example.test/ws?token=sekret&endpoint=e' }));
    const hosts = officeHostsFor(P.work, 'https://office.example/t/1');
    assert.ok(hosts.includes('ws.example.test'), hosts.join(','));
    assert.ok(hosts.includes('office.example'), hosts.join(','));
    assert.equal(scrub('see wss://ws.example.test/ws?token=sekret next', hosts), 'see [redacted] next');
    const taskId = 'taskid61';
    await preparePrBranch(P.work, spec(P, { branch: 'autodev/kept-ws', officeTaskUrl: 'https://office.example/t/1', title: 'Ws' }), { taskId, taskTitle: 'Ws' });
    const msg = publicCommitMessage(P.work, taskId, 'autodev: see https://office.example/t/1 and ws.example.test/a');
    assert.equal(msg.split('\n')[0], 'autodev: see [redacted] and [redacted]');
    assert.doesNotMatch(msg, /office\.example|ws\.example\.test|Office-Task/);
    assert.equal(publicCommitMessage(P.work, 'no-such-task', 'autodev: https://office.example/t/1'), 'autodev: https://office.example/t/1');
  });

  await ok('public publish rewrites the agent commit message and keeps the supplied branch', async () => {
    const P = mkRepo();
    setGh({ prs: [], comments: [], visibilityDefault: 'public' });
    const branch = 'autodev/acme/taskid12-keep';
    const gitSpec = spec(P, { branch, officeTaskUrl: 'https://office.example/t/1', title: 'Keep' });
    await preparePrBranch(P.work, gitSpec, { taskId: 'taskid12', taskTitle: 'Keep' });
    fs.writeFileSync(path.join(P.work, 'a.txt'), 'a\n');
    git(P.work, 'add', '-A');
    git(P.work, ...ID, 'commit', '-q', '-m', 'see office.example/t/1 and https://api.office.example/a', '-m', 'Office-Task: taskid12');
    fs.writeFileSync(path.join(P.work, 'b.txt'), 'b\n');
    fs.mkdirSync(path.join(P.work, '.autodev', 'pr'), { recursive: true });
    fs.writeFileSync(path.join(P.work, '.autodev', 'pr', 'PR.md'), 'Keep\n\nDone.\n');
    const res = await publishPr(P.work, gitSpec, { taskId: 'taskid12', taskTitle: 'Keep', agentName: 'Coder' });
    assert.equal(res.prError, undefined, res.prError);
    assert.equal(res.pr.branch, branch);
    const msgs = git(P.bare, 'log', branch, '--format=%B');
    assert.match(msgs, /\[redacted\]/);
    assert.doesNotMatch(msgs, /office\.example|Office-Task|taskid12/);
  });

  await ok('publish re-checks a saved private visibility and drops the footer if the repo is now public', async () => {
    const P = mkRepo();
    setGh({ prs: [], comments: [], visibilityDefault: 'private' });
    const branch = 'autodev/acme/taskid88-flip';
    const gitSpec = spec(P, { branch, officeTaskUrl: 'https://office.example/t/taskid88', title: 'Flip' });
    const st = await preparePrBranch(P.work, gitSpec, { taskId: 'taskid88', taskTitle: 'Flip' });
    assert.equal(st.repoExposure, 'private');
    assert.equal(apis().length, 1);
    const state = JSON.parse(fs.readFileSync(GH_STATE, 'utf8'));
    state.visibilityDefault = 'public';
    fs.writeFileSync(GH_STATE, JSON.stringify(state));
    fs.writeFileSync(path.join(P.work, 'f.txt'), 'f\n');
    fs.mkdirSync(path.join(P.work, '.autodev', 'pr'), { recursive: true });
    fs.writeFileSync(path.join(P.work, '.autodev', 'pr', 'PR.md'), 'Flip\n\nSee https://office.example/t/taskid88.\n');
    const res = await publishPr(P.work, gitSpec, { taskId: 'taskid88', taskTitle: 'Flip', agentName: 'Coder' });
    assert.equal(res.prError, undefined, res.prError);
    assert.equal(apis().length, 2, 'publish looks again when the saved value is private');
    assert.equal(res.pr.branch, branch);
    assert.doesNotMatch(ghState().prs[0].body, /Opened by|office\.example|taskid88|Office-Task|Coder/);
    assert.doesNotMatch(git(P.bare, 'log', '-1', '--format=%B', branch), /Office-Task|office\.example|taskid88/);
    assert.equal(loadPrState(P.work, 'taskid88').repoExposure, 'public');
  });

  await ok('public edit: follow-up comment has no footer and the office URL is scrubbed', async () => {
    const E = mkRepo();
    git(E.seed, 'checkout', '-q', '-b', 'feature/login');
    fs.writeFileSync(path.join(E.seed, 'login.js'), 'v1\n');
    git(E.seed, 'add', '-A'); git(E.seed, ...ID, 'commit', '-q', '-m', 'login');
    git(E.seed, 'push', '-q', E.bare, 'feature/login:feature/login');
    setGh({ prs: [{ number: 9, url: `https://github.com/${E.repo}/pull/9`, state: 'OPEN', head: 'feature/login', base: 'main' }], comments: [], visibilityDefault: 'public' });
    await preparePrBranch(E.work, spec(E, { prNumber: 9, officeTaskUrl: 'https://office.example/o/acme?task=taskid42' }), { taskId: 'taskid42' });
    assert.equal(git(E.work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature/login', 'edit mode keeps the PR head');
    fs.writeFileSync(path.join(E.work, 'login.js'), 'v2\n');
    fs.mkdirSync(path.join(E.work, '.autodev', 'pr'), { recursive: true });
    fs.writeFileSync(path.join(E.work, '.autodev', 'pr', 'PR.md'), 'Fix login\n\nSee https://office.example/o/acme?task=taskid42.\n');
    const res = await publishPr(E.work, spec(E, { prNumber: 9, officeTaskUrl: 'https://office.example/o/acme?task=taskid42' }), { taskId: 'taskid42', taskTitle: 'fix login', agentName: 'Coder' });
    assert.equal(res.prError, undefined, res.prError);
    assert.equal(res.pr.branch, 'feature/login');
    const c = ghState().comments[0].body;
    assert.match(c, /See \[redacted\]/);
    assert.doesNotMatch(c, /Opened by|office\.example|taskid42|Office-Task|Coder/);
    assert.doesNotMatch(git(E.work, 'log', '-1', '--format=%B', 'feature/login'), /Office-Task|taskid42|office\.example/);
  });

  // ── the loop ────────────────────────────────────────────────────────────────
  await ok('loop: git-spec task → prepare before the first turn, PR block in the prompt, `pr` on task_done', async () => {
    const L = await startFakeLoop({
      todo: [],
      behavior: (t) => {
        if (t.label.includes('build the widget')) {
          fs.writeFileSync(path.join(L.root, 'widget.js'), 'widget\n');
          fs.mkdirSync(path.join(L.root, '.autodev', 'pr'), { recursive: true });
          fs.writeFileSync(path.join(L.root, '.autodev', 'pr', 'PR.md'), 'Build the widget\n\nBody.\n');
          t.done();
        } else { t.done(); }
      },
    });
    try {
      const LR = mkRepo();
      const bare = LR.bare;
      git(L.root, 'init', '-q', '-b', 'tmp');
      git(L.root, 'remote', 'add', 'origin', ghUrl(LR.repo));
      git(L.root, 'fetch', '-q', 'origin');
      git(L.root, 'checkout', '-q', '-b', 'main', 'origin/main');
      const T = 'task-2026-12-12-aaa001';
      await L.runner.enqueue('build the widget', { id: T, git: validateGitSpec(spec(LR, { branch: 'autodev/acme/aaa001-build-widget', officeTaskUrl: 'https://o.example/t/aaa001' })) });
      await L.waitFor(() => L.events('task_done', T).length === 1, 20000, 'task_done')
        .catch((e) => { console.error(L.logs.slice(-40).join('\n')); throw e; });
      const turn = L.turns.find((t) => t.label.includes('build the widget'));
      assert.match(turn.prompt, /PR mode/);
      assert.match(turn.prompt, /autodev\/acme\/aaa001-build-widget/);
      assert.match(turn.prompt, /Do NOT `git push`/);
      assert.match(turn.prompt, /QA output \(screenshots[^\n]*under `\.autodev\/`/, 'QA output goes under .autodev/');
      const done = L.events('task_done', T)[0].p;
      assert.equal(done.prError, undefined, done.prError);
      assert.equal(done.pr.number, 1); assert.equal(done.pr.created, true);
      assert.equal(done.pr.branch, 'autodev/acme/aaa001-build-widget');
      assert.equal(done.gitBranch, 'autodev/acme/aaa001-build-widget', 'task_done reports the PR branch');
      assert.equal(done.pr.headSha, git(bare, 'rev-parse', 'refs/heads/autodev/acme/aaa001-build-widget'));
      assert.deepEqual(git(L.root, 'show', '--name-only', '--format=', 'refs/heads/autodev/acme/aaa001-build-widget').split('\n'), ['widget.js']);
      assert.equal(git(L.root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main', 'local checkout restored after publish');
      assert.equal(loadTaskGitEntry(L.root, T), null, 'spec consumed after publish');
      // prepare failure → task_fail with prError, never dispatched
      const U = 'task-2026-12-12-bbb002';
      fs.writeFileSync(path.join(L.root, 'README.md'), 'dirty!\n');
      await L.runner.enqueue('second task', { id: U, git: validateGitSpec(spec(LR, { branch: 'autodev/acme/bbb002-second' })) });
      await L.waitFor(() => L.events('task_fail', U).length === 1, 15000, 'task_fail');
      const f = L.events('task_fail', U)[0].p;
      assert.equal(f.reason, 'pr_prepare_failed');
      assert.match(f.prError, /uncommitted changes/);
      assert.equal(L.dispatches('second task'), 0, 'never ran outside PR mode');
      assert.match(L.todoText(), /\(failed: pr prepare failed\)/);
      // an invalid office spec is failed the same way
      const V = 'task-2026-12-12-ccc003';
      await L.runner.enqueue('third task', { id: V, git: { invalid: 'invalid repo "x"' } });
      await L.waitFor(() => L.events('task_fail', V).length === 1, 15000, 'task_fail invalid');
      assert.match(L.events('task_fail', V)[0].p.prError, /invalid git spec/);
    } finally { await L.stop(); }
  });

  await ok('WS user_message with metadata.git → spec validated + persisted under the TODO id', async () => {
    const { TaskEnqueuer } = await import('../out/core/loopControl.js');
    const { WebSocketPoller } = await import('../out/webSocketPoller.js');
    const { parseTodo } = await import('../out/todo.js');
    const root = fs.mkdtempSync(path.join(TMP, 'ws-'));
    const todo = path.join(root, 'TODO.md');
    fs.writeFileSync(todo, '# TODO\n\n## Todo\n');
    const q = new TaskEnqueuer({ getTodoPath: () => todo, getWorkspaceRoot: () => root });
    const poller = new WebSocketPoller('wss://x/ws?token=t&endpoint=e', 'key', 'slug');
    poller._todoPath = todo;
    poller._workspaceRoot = root;
    poller._sendTaskAck = () => {};
    poller.setEnqueuer(q);
    const frame = (dbId, git) => poller._onFrame(true, 0x1, Buffer.from(JSON.stringify({
      task: { id: `rd-${dbId}`, status: { state: 'TASK_STATE_SUBMITTED' },
        metadata: { event: 'user_message', taskId: dbId, task: { text: `job ${dbId}` }, git } },
    })));
    frame('abcdefabcdef0001', { mode: 'pr', repo: 'acme/widgets', base: 'main', branch: 'autodev/acme/0001-job', prNumber: null, draft: false, pushOnPrepare: false, officeTaskUrl: 'https://o.example/t/1', title: 'Job' });
    frame('abcdefabcdef0002', { mode: 'pr', repo: 'not a repo', base: 'main' });
    frame('abcdefabcdef0003', undefined);
    await sleep(100);
    assert.equal(parseTodo(todo).filter((t) => t.id?.startsWith('abcdefabcdef')).length, 3, 'all three enqueued');
    const a = loadTaskGitEntry(root, 'abcdefabcdef0001');
    assert.equal(a.spec.branch, 'autodev/acme/0001-job'); assert.equal(a.spec.title, 'Job');
    assert.match(loadTaskGitEntry(root, 'abcdefabcdef0002').error, /invalid repo/);
    assert.equal(loadTaskGitEntry(root, 'abcdefabcdef0003'), null);
    assert.equal(fs.statSync(path.join(root, '.autodev', 'pr', 'specs.json')).mode & 0o777, 0o600);
    poller.destroy(); q.stop();
  });

  await ok('startFrom: validated; "head" branches off the current HEAD (bundled local work), base stays the PR base', async () => {
    assert.equal(validateGitSpec({ repo: 'o/r', base: 'main', startFrom: 'head' }).startFrom, 'head');
    assert.equal(validateGitSpec({ repo: 'o/r', base: 'main', startFrom: 'base' }).startFrom, 'base');
    assert.equal(validateGitSpec({ repo: 'o/r', base: 'main' }).startFrom, undefined);
    assert.equal(validateGitSpec({ repo: 'o/r', base: 'main', prNumber: 3, startFrom: 'head' }).startFrom, undefined, 'ignored in edit mode');
    assert.ok(parseGitSpec({ repo: 'o/r', base: 'main', startFrom: 'tip' }).error);
    const H = mkRepo();
    // local, unpushed work: a commit + a WIP commit on top (what `--remote` bundles)
    fs.writeFileSync(path.join(H.work, 'local.txt'), 'mine\n');
    git(H.work, 'add', '-A'); git(H.work, ...ID, 'commit', '-q', '-m', 'local work');
    fs.writeFileSync(path.join(H.work, 'wip.txt'), 'wip\n');
    git(H.work, 'add', '-A'); git(H.work, ...ID, 'commit', '-q', '-m', 'WIP: local changes (autodev --remote)');
    const localHead = git(H.work, 'rev-parse', 'HEAD');
    const st = await preparePrBranch(H.work, spec(H, { branch: 'autodev/acme/h1-x', startFrom: 'head' }), { taskId: 'h1' });
    assert.equal(git(H.work, 'rev-parse', 'HEAD'), localHead, 'branch starts at the local HEAD, not origin/main');
    assert.equal(st.base, 'main');
    assert.equal(st.baseSha, git(H.bare, 'rev-parse', 'refs/heads/main'), 'commits counted from the merge-base with origin/main');
    // the agent adds nothing: the bundled work alone still makes a PR
    const res = await publishPr(H.work, spec(H, { branch: 'autodev/acme/h1-x', startFrom: 'head' }), { taskId: 'h1', taskTitle: 'x' });
    assert.equal(res.prError, undefined, res.prError);
    assert.equal(res.pr.commits, 2); assert.equal(res.pr.base, 'main');
    assert.deepEqual(git(H.bare, 'ls-tree', '--name-only', 'refs/heads/autodev/acme/h1-x').split('\n').sort(), ['README.md', 'local.txt', 'wip.txt']);
    assert.equal(git(H.bare, 'rev-parse', 'refs/heads/main'), st.baseSha, 'base untouched');
    // default (base) still starts from origin/main even with local commits on HEAD
    git(H.work, 'checkout', '-q', '-B', 'main', localHead);
    const st2 = await preparePrBranch(H.work, spec(H, { branch: 'autodev/acme/h2-x' }), { taskId: 'h2' });
    assert.equal(git(H.work, 'rev-parse', 'HEAD'), git(H.bare, 'rev-parse', 'refs/heads/main'));
    assert.equal(st2.baseSha, git(H.bare, 'rev-parse', 'refs/heads/main'));
  });

  await ok('readPrMd + saveTaskGitSpec roundtrip', async () => {
    const root = fs.mkdtempSync(path.join(TMP, 'md-'));
    fs.mkdirSync(path.join(root, '.autodev', 'pr'), { recursive: true });
    fs.writeFileSync(path.join(root, '.autodev', 'pr', 'PR.md'), '\n## Title here\nline 1\nline 2\n');
    assert.deepEqual(readPrMd(root), { title: 'Title here', body: 'line 1\nline 2' });
    saveTaskGitSpec(root, 'x1', spec({ repo: REPO }));
    assert.equal(loadTaskGitEntry(root, 'x1').spec.repo, REPO);
  });

  console.log(`\n${pass} passed`);
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
process.exit(0);
