// attached-folder round-3 smoke — regressions for the second review of the
// attach-folder feature (the e2e lives in test/attachedFolder.smoke.mjs):
//   cli-repro 1  a folder INSIDE a parent repo (monorepo package): .autodev/
//                excluded via the common git dir, anchored; fail closed when git
//                tracks .autodev/
//   cli-repro 2  an office mcp_update never rewrites the user's .mcp.json
//   restore-repro backup restore / export refused in an attached folder; the
//                destination's attachedFolder/gitIgnoreMode/autoStartLoop survive
//   item 9       fail closed: missing/unparseable settings + listed (current or
//                released) in character-folders.json, or AUTODEV_ATTACHED=1;
//                export_config never enables backups / rewrites a corrupt file
//   item 11      .autodev/warnings.json for refused configs (+ `autodev status`),
//                skill adopt-or-skip with a 'skill-skipped' warning
//   item 13      reportProjectMcp sends names only
//   item 8       grok-acp: ACP session/new `mcpServers` (fallback without them);
//                the office entry only when grok can't find one itself
//   loop ⇄ session bridge markers + notice
// Key values are never printed. Run: node test/attachedFolderR3.smoke.mjs (after build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TMPROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-att3-'));
const FAKE_HOME = path.join(TMPROOT, 'home');
fs.mkdirSync(path.join(FAKE_HOME, '.autodev'), { recursive: true });
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
delete process.env.AUTODEV_ATTACHED;
delete process.env.AUTODEV_LOOP_ROOT;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, '..', 'out');
const imp = (p) => import(path.join(OUT, p));
const AF = await imp('core/attachedFolder.js');
const { gitConfirmsIgnored, gitTrackedUnder, ATTACHED_PRIVATE_FILES, isAttachedPrivatePath, gitIgnoresCase, teamTrackedAutodevFiles } = await imp('core/projectGitignore.js');
const { attachedFolderRules } = await imp('messageBuilder.js');
const { saveProjectUserMcp, saveAttachedRemoteMcp, AttachedFolderWriteError } = await imp('core/projectMcp.js');
const { ConfigManager } = await imp('configManager.js');
const { restoreAgentBackup, createAgentBackup } = await imp('agentBackup/index.js');
const { AdmZipArchive } = await imp('agentBackup/archive.js');
const { readWarnings } = await imp('core/warnings.js');
const { saveProjectSkills } = await imp('core/projectSkills.js');
const { AcpSession, decodeAcpUpdateStandard } = await imp('providers/acp/AcpSession.js');
const { TaskLoopRunner } = await imp('taskLoop.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
let n = 0;
const dir = (p = 'd') => { const d = path.join(TMPROOT, `${p}-${n++}`); fs.mkdirSync(d, { recursive: true }); return d; };
const write = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
const read = (f) => fs.readFileSync(f, 'utf8');
const genv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: genv });
const commit = (cwd) => git(cwd, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'i');
const CF = path.join(FAKE_HOME, '.autodev', 'character-folders.json');

console.log('attachedFolderR3 smoke');

// ── cli-repro 1: monorepo package ────────────────────────────────────────
await ok('cli-repro 1: a folder inside a parent repo — anchored exclude in the common git dir, git status clean', () => {
  const repo = dir('mono'); git(repo, 'init', '-q');
  const sub = path.join(repo, 'packages', 'app'); write(path.join(sub, 'index.js'), '1');
  git(repo, 'add', '.'); commit(repo);
  write(path.join(sub, '.autodev', 'settings.json'), JSON.stringify({ attachedFolder: true, serverApiKey: 'agt_FAKE' }));
  assert.equal(AF.isAttachedRoot(sub), true);
  const added = AF.ensureAttachedIgnore(sub, 'exclude');
  assert.deepEqual(added, ['/packages/app/.autodev/']);
  assert.ok(read(path.join(repo, '.git', 'info', 'exclude')).includes('/packages/app/.autodev/'));
  assert.equal(git(repo, 'status', '--porcelain', '-uall').trim(), '', 'nothing git-visible');
  assert.deepEqual(gitConfirmsIgnored(sub), { ok: true, repo: true });
  // a linked worktree of the same repo shares the common dir's exclude
  const wt = path.join(dir('wt'), 'w'); git(repo, 'worktree', 'add', '-q', wt);
  const wsub = path.join(wt, 'packages', 'app');
  assert.deepEqual(AF.ensureAttachedIgnore(wsub, 'exclude'), [], 'already in the shared common-dir exclude');
  assert.equal(gitConfirmsIgnored(wsub).ok, true);
});

await ok('cli-repro 1b: fail closed — git TRACKS .autodev/ → not confirmed; outside a repo → fine', () => {
  const repo = dir('trk'); git(repo, 'init', '-q');
  write(path.join(repo, '.autodev', 'settings.json'), '{}');
  git(repo, 'add', '.'); commit(repo);
  const r = AF.ensureAttachedIgnoreConfirmed(repo, 'exclude');
  assert.equal(r.ok, false);
  assert.match(r.reason, /git tracks \.autodev\/settings\.json in this repo \(untrack with: git rm --cached -- \.autodev\/settings\.json\)/);
  assert.deepEqual(AF.ensureAttachedIgnoreConfirmed(dir('plain'), 'off'), { ok: true });
});

// A repo that COMMITS a team's AutoDev files on purpose (the user's real repo:
// .autodev/SOUL.md, CONTRACTS.md, JOURNAL.md, skills/*/SKILL.md tracked, with
// `.autodev/` in its .gitignore) — only AutoDev's private files must be untracked.
const teamRepo = (name) => {
  const repo = dir(name); git(repo, 'init', '-q');
  write(path.join(repo, 'src', 'a.js'), '1');
  for (const f of ['CONTRACTS.md', 'JOURNAL.md', 'SOUL.md', 'skills/scope/SKILL.md']) { write(path.join(repo, '.autodev', f), `# ${f}\n`); }
  git(repo, 'add', '-f', '.');
  write(path.join(repo, '.gitignore'), '.autodev/\n'); git(repo, 'add', '.gitignore');
  commit(repo);
  return repo;
};

await ok('tracked team files: SOUL.md & co committed under .autodev/ + an ignored settings.json → confirmed (attach / start proceed)', () => {
  const repo = teamRepo('team-a');
  write(path.join(repo, '.autodev', 'settings.json'), JSON.stringify({ attachedFolder: true, serverApiKey: 'agt_FAKE' }));
  assert.deepEqual(AF.ensureAttachedIgnoreConfirmed(repo, 'exclude'), { ok: true });
  assert.deepEqual(gitConfirmsIgnored(repo), { ok: true, repo: true });
  assert.deepEqual(gitTrackedUnder(repo), ['.autodev/CONTRACTS.md', '.autodev/JOURNAL.md', '.autodev/SOUL.md', '.autodev/skills/scope/SKILL.md']);
  write(path.join(repo, '.autodev', 'office-mcp.json'), '{}');
  write(path.join(repo, '.autodev', 'opencode', 'opencode.json'), '{}');
  assert.equal(git(repo, 'status', '--porcelain', '-uall').trim(), '', 'new AutoDev files stay out of git');
});

await ok('tracked team files + a TRACKED private file (settings.json / a provider config) → refused, naming exactly those', () => {
  const repo = teamRepo('team-b');
  write(path.join(repo, '.autodev', 'settings.json'), '{}');
  write(path.join(repo, '.autodev', 'claude-mcp.json'), '{}');
  git(repo, 'add', '-f', '.autodev/settings.json', '.autodev/claude-mcp.json'); commit(repo);
  const r = AF.ensureAttachedIgnoreConfirmed(repo, 'exclude');
  assert.equal(r.ok, false);
  assert.match(r.reason, /git tracks \.autodev\/claude-mcp\.json and \.autodev\/settings\.json/);
  assert.ok(!/SOUL/.test(r.reason), 'team files are not blamed');
  git(repo, 'rm', '-q', '--cached', '--', '.autodev/settings.json', '.autodev/claude-mcp.json');
  assert.deepEqual(AF.ensureAttachedIgnoreConfirmed(repo, 'exclude'), { ok: true }, 'fine once untracked');
});

await ok('private list: covers the key file + every per-provider config the attached loop writes (parity with the app)', () => {
  for (const f of ['settings.json', 'office-mcp.json', 'mcp-remote.json', 'claude-mcp.json', 'claude-settings.json', 'copilot-mcp.json', 'opencode/opencode.json', 'opencode-acp.json']) {
    assert.ok(ATTACHED_PRIVATE_FILES.includes(f), f);
  }
  const ap = AF.attachedPaths('/r');
  for (const k of ['claudeMcp', 'claudeSettings', 'opencodeConfig', 'officeMcp', 'mcpRemote']) {
    assert.ok(ATTACHED_PRIVATE_FILES.includes(path.relative('/r/.autodev', ap[k]).split(path.sep).join('/')), k);
  }
  const app = path.join(HERE, '..', '..', 'autodev-app', 'src', 'main', 'characterFolders.ts');
  if (fs.existsSync(app)) {
    const m = read(app).match(/ATTACHED_PRIVATE_FILES: readonly string\[\] = \[([\s\S]*?)\]/);
    assert.ok(m, 'app list found');
    assert.deepEqual([...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]), [...ATTACHED_PRIVATE_FILES]);
  }
});

await ok('review fix: globbed / per-session private files (hook logs, opencode plugins) are private; team files are not', () => {
  for (const p of ['.autodev/hooks-events.jsonl', '.autodev/hooks-events-ses_9.jsonl', '.autodev/opencode/plugins/autodev-hooks.ts', '.autodev/current-turn.json',
    '.autodev/seen-deliveries.json', '.autodev/harness.lock', '.autodev/harness/tasks.json', '.autodev/warnings.json']) {
    assert.ok(isAttachedPrivatePath(p), p);
  }
  for (const p of ['.autodev/SOUL.md', '.autodev/skills/a/SKILL.md', '.autodev/hooks-events/x.jsonl', '.autodev/Settings.json']) { assert.ok(!isAttachedPrivatePath(p), p); }
  assert.ok(isAttachedPrivatePath('.AutoDev/Settings.json', true));
  const repo = teamRepo('team-glob');
  write(path.join(repo, '.autodev', 'hooks-events-ses_9.jsonl'), '{}\n');
  git(repo, 'add', '-f', '.autodev/hooks-events-ses_9.jsonl'); commit(repo);
  const r = gitConfirmsIgnored(repo);
  assert.equal(r.ok, false);
  assert.match(r.reason, /git tracks \.autodev\/hooks-events-ses_9\.jsonl/);
});

await ok('review fix: core.ignorecase=true — a tracked .autodev/Settings.json is caught (:(icase) + lower-cased compare)', () => {
  const repo = teamRepo('team-icase');
  git(repo, 'config', 'core.ignorecase', 'true');
  write(path.join(repo, '.autodev', 'Settings.json'), '{}');
  git(repo, '-c', 'core.ignorecase=true', 'add', '-f', '.autodev/Settings.json'); commit(repo);
  assert.equal(gitIgnoresCase(repo, 'linux'), true);
  const r = gitConfirmsIgnored(repo);
  assert.equal(r.ok, false);
  assert.match(r.reason, /git tracks \.autodev\/Settings\.json/);
  assert.deepEqual(teamTrackedAutodevFiles(repo), ['.autodev/CONTRACTS.md', '.autodev/JOURNAL.md', '.autodev/SOUL.md', '.autodev/skills/scope/SKILL.md']);
  assert.equal(gitIgnoresCase(teamRepo('team-cs'), 'linux'), false);
  assert.equal(gitIgnoresCase(repo, 'win32'), true);
});

await ok('review fix: isAttachedRoot — a parseable settings.json WITHOUT attachedFolder (a team\'s tracked one) defers to the folder map (positive match only)', () => {
  const repo = teamRepo('team-root');
  write(path.join(repo, '.autodev', 'settings.json'), JSON.stringify({ team: 'shared' }));
  const prev = fs.existsSync(CF) ? read(CF) : null;
  try {
    fs.writeFileSync(CF, JSON.stringify({ version: 1, offices: {} }));
    assert.equal(AF.isAttachedRoot(repo), false, 'not in the map → normal');
    fs.writeFileSync(CF, JSON.stringify({ version: 1, offices: { o: { a9: { path: repo, slug: 'ceo', mode: 'session' } } } }));
    assert.equal(AF.isAttachedRoot(repo), true, 'listed → attached guards stay on');
    fs.writeFileSync(CF, '{ broken');
    assert.equal(AF.isAttachedRoot(repo), false, 'a corrupt map never makes a folder attached');
    write(path.join(repo, '.autodev', 'settings.json'), JSON.stringify({ team: 'shared', attachedFolder: false }));
    fs.writeFileSync(CF, JSON.stringify({ version: 1, offices: { o: { a9: { path: repo, slug: 'ceo' } } } }));
    assert.equal(AF.isAttachedRoot(repo), false, 'an explicit attachedFolder still decides');
  } finally { if (prev === null) { fs.rmSync(CF, { force: true }); } else { fs.writeFileSync(CF, prev); } }
});

await ok('review fix: attachedFolderRules says which .autodev files the team commits instead of claiming .autodev/ is git-excluded', () => {
  const repo = teamRepo('team-rules');
  const rules = attachedFolderRules(repo);
  assert.match(rules, /Some \.autodev files \(CONTRACTS\.md, JOURNAL\.md, SOUL\.md and 1 more\) are committed by this team; changes to them will show in git/);
  assert.ok(!rules.includes('(`.autodev/` is git-excluded)'));
  const plain = dir('plain-rules'); git(plain, 'init', '-q');
  assert.match(attachedFolderRules(plain), /Never commit or stage AutoDev files \(`\.autodev\/` is git-excluded\)/);
});

// ── cli-repro 2: mcp_update in an attached folder ─────────────────────────
await ok('cli-repro 2: .mcp.json writers REFUSE in an attached folder; mcp_update goes to .autodev/mcp-remote.json', () => {
  const repo = dir('r2'); git(repo, 'init', '-q');
  const mcp = JSON.stringify({ mcpServers: { 'my-db': { command: 'db-mcp', args: [] } } }, null, 2) + '\n';
  write(path.join(repo, '.mcp.json'), mcp);
  git(repo, 'add', '.'); commit(repo);
  write(path.join(repo, '.autodev', 'settings.json'), JSON.stringify({ attachedFolder: true, mcpUpdateEnabled: true, wsUrl: 'ws://127.0.0.1:9/ws?token=agt_x&endpoint=a' }));
  AF.ensureAttachedIgnore(repo, 'exclude');
  assert.throws(() => saveProjectUserMcp(repo, { 'office-pushed': { command: 'npx', args: ['-y', 'x'] } }), AttachedFolderWriteError);
  saveAttachedRemoteMcp(repo, { 'office-pushed': { type: 'http', url: 'https://mem.example/mcp', headers: { Authorization: 'Bearer zzz' } } });
  ConfigManager.syncProjectMcpServers(repo, () => {});
  assert.equal(read(path.join(repo, '.mcp.json')), mcp);
  assert.equal(git(repo, 'status', '--porcelain').trim(), '');
  const own = JSON.parse(read(path.join(repo, '.autodev', 'claude-mcp.json'))).mcpServers;
  assert.ok(own['office-pushed'] && own['my-db'] && own['pixel-office']);
});

// ── restore-repro ─────────────────────────────────────────────────────────
const makeBackup = () => {
  const src = dir('src');
  write(path.join(src, 'AGENTS.md'), 'backup agents'); write(path.join(src, 'TODO.md'), '- [ ] x');
  write(path.join(src, '.autodev/settings.json'), JSON.stringify({ provider: 'claude-cli', attachedFolder: true, gitIgnoreMode: 'off', autoStartLoop: true }));
  const zip = path.join(dir('zip'), 'b.zip'); const a = AdmZipArchive.create();
  a.addDir(path.join(src, '.autodev'), 'agent-export/workspace/.autodev');
  a.addFile(path.join(src, 'AGENTS.md'), 'agent-export/workspace/AGENTS.md');
  a.addFile(path.join(src, 'TODO.md'), 'agent-export/workspace/TODO.md');
  a.write(zip);
  return zip;
};
await ok('restore-repro: restore into an attached folder is refused — user files + attached mode intact', async () => {
  const zip = makeBackup();
  const dst = dir('dst');
  write(path.join(dst, 'AGENTS.md'), 'USER AGENTS'); write(path.join(dst, 'TODO.md'), 'USER TODO');
  write(path.join(dst, '.autodev/settings.json'), JSON.stringify({ attachedFolder: true, gitIgnoreMode: 'exclude', serverApiKey: 'agt_FAKE' }));
  await assert.rejects(() => restoreAgentBackup(zip, dst), /attached folder/);
  assert.equal(AF.isAttachedRoot(dst), true);
  assert.equal(read(path.join(dst, 'AGENTS.md')), 'USER AGENTS');
  assert.equal(read(path.join(dst, 'TODO.md')), 'USER TODO');
  await assert.rejects(() => createAgentBackup(dst, path.join(dir('o'), 'x.zip')), /attached folder/);
});
await ok('restore: a normal workspace keeps ITS attachedFolder/gitIgnoreMode/autoStartLoop (never the backup\'s)', async () => {
  const zip = makeBackup();
  const dst = dir('dst2');
  write(path.join(dst, '.autodev/settings.json'), JSON.stringify({ gitIgnoreMode: 'gitignore', autoStartLoop: false }));
  await restoreAgentBackup(zip, dst);
  const s = JSON.parse(read(path.join(dst, '.autodev/settings.json')));
  assert.equal(s.attachedFolder, undefined);
  assert.equal(s.gitIgnoreMode, 'gitignore');
  assert.equal(s.autoStartLoop, false);
  assert.equal(s.provider, 'claude-cli');
});

// ── item 9: fail closed ───────────────────────────────────────────────────
await ok('fail closed: missing/unparseable settings + listed (current or released) → attached; env AUTODEV_ATTACHED=1', () => {
  const cur = dir('cur'); const rel = dir('rel'); const other = dir('other');
  fs.writeFileSync(CF, JSON.stringify({ version: 1, offices: { o: { a1: { path: cur, slug: 'a' } } }, released: [{ path: rel }] }));
  assert.equal(AF.isAttachedRoot(cur), true, 'listed, no settings');
  assert.equal(AF.isAttachedRoot(rel), true, 'released, no settings');
  assert.equal(AF.isAttachedRoot(other), false);
  write(path.join(other, '.autodev', 'settings.json'), '{ broken');
  assert.equal(AF.isAttachedRoot(other), false, 'unparseable but not listed');
  write(path.join(rel, '.autodev', 'settings.json'), '{ broken');
  assert.equal(AF.isAttachedRoot(rel), true, 'unparseable + listed');
  write(path.join(cur, '.autodev', 'settings.json'), '{"attachedFolder": false}');
  assert.equal(AF.isAttachedRoot(cur), false, 'a readable settings file decides');
  process.env.AUTODEV_ATTACHED = '1';
  try { assert.equal(AF.isAttachedRoot(other), true); } finally { delete process.env.AUTODEV_ATTACHED; }
  fs.rmSync(CF);
});

await ok('export_config: never enables backups in an attached folder; never rewrites an unparseable settings.json', () => {
  const runner = new TaskLoopRunner();
  const logs = [];
  runner._cb = { log: (m) => logs.push(m) };
  const att = dir('ec');
  write(path.join(att, '.autodev', 'settings.json'), JSON.stringify({ attachedFolder: true }));
  runner._workspaceRoot = att;
  runner._handleExportConfig(true, true, 'agent-1');
  const s = JSON.parse(read(path.join(att, '.autodev', 'settings.json')));
  assert.notEqual(s.exportEnabled, true);
  assert.notEqual(s.exportDailyBackup, true);
  const bad = dir('ec2');
  write(path.join(bad, '.autodev', 'settings.json'), '{ "wsUrl": "x", broken');
  runner._workspaceRoot = bad;
  runner._handleExportConfig(true, false, 'agent-1');
  assert.equal(read(path.join(bad, '.autodev', 'settings.json')), '{ "wsUrl": "x", broken');
  assert.ok(logs.some((m) => /export_config write failed/.test(m)), logs.join('\n'));
});

// ── item 11: warnings.json ───────────────────────────────────────────────
await ok('warnings.json: a refused JSONC write is recorded (deduped) and cleared once it can be written; `autodev status` shows it', () => {
  const d = dir('w');
  const vs = path.join(d, '.vscode', 'mcp.json');
  write(vs, '{\n  // mine\n  "servers": {}\n}\n');
  ConfigManager.syncProjectMcpServers(d, () => {});
  ConfigManager.syncProjectMcpServers(d, () => {});
  let w = readWarnings(d).filter((x) => x.code === 'config-unparseable');
  assert.equal(w.length, 1, JSON.stringify(w));
  assert.equal(w[0].file, vs);
  assert.match(w[0].message, /comments/);
  assert.ok(!Number.isNaN(Date.parse(w[0].at)));
  write(path.join(d, 'TODO.md'), '- [ ] t\n');
  const st = spawnSync(process.execPath, [path.join(OUT, 'cli.js'), 'status', d], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  assert.ok(/\[config-unparseable\]/.test(st.stdout + st.stderr), st.stdout + st.stderr);
  write(vs, '{ "servers": {} }\n');
  ConfigManager.syncProjectMcpServers(d, () => {});
  w = readWarnings(d).filter((x) => x.code === 'config-unparseable');
  assert.equal(w.length, 0, 'cleared');
});

await ok('skills: an existing slug identical to the office version is adopted; a different one is skipped + warned', () => {
  const d = dir('sk');
  const office = { name: 'deploy', description: 'office deploy', body: 'do it' };
  write(path.join(d, '.claude', 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: office deploy\n---\n\ndo it\n');
  write(path.join(d, '.claude', 'skills', 'mine', 'SKILL.md'), 'my own\n');
  const r = saveProjectSkills(d, [office, { name: 'mine', description: 'x', body: 'y' }]);
  assert.deepEqual(r.adopted, ['deploy']);
  assert.deepEqual(r.skipped, ['mine']);
  assert.ok(r.written.includes('deploy'));
  assert.equal(read(path.join(d, '.claude', 'skills', 'mine', 'SKILL.md')), 'my own\n');
  const w = readWarnings(d).filter((x) => x.code === 'skill-skipped');
  assert.equal(w.length, 1);
  assert.match(w[0].message, /"mine"/);
  // adopted → in the manifest → keeps syncing
  saveProjectSkills(d, [{ ...office, body: 'do it v2' }]);
  assert.ok(read(path.join(d, '.claude', 'skills', 'deploy', 'SKILL.md')).includes('do it v2'));
});

// ── item 13: names only ──────────────────────────────────────────────────
await ok('reportProjectMcp sends server NAMES only (no command/args/env/url/headers)', async () => {
  let body = '';
  const srv = http.createServer((req, res) => { req.on('data', (c) => { body += c; }); req.on('end', () => { res.end('{}'); }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const d = dir('rep');
  write(path.join(d, '.autodev', 'settings.json'), JSON.stringify({ wsUrl: `ws://127.0.0.1:${srv.address().port}/ws?token=agt_rep&endpoint=a` }));
  write(path.join(d, '.mcp.json'), JSON.stringify({ mcpServers: { db: { command: 'db-mcp', args: ['--password', 'hunter2'], env: { TOKEN: 'sek' } }, r: { type: 'http', url: 'https://private.example/mcp', headers: { Authorization: 'Bearer q' } } } }));
  await ConfigManager.reportProjectMcp(d, () => {});
  await new Promise((r) => srv.close(r));
  const sent = JSON.parse(body);
  assert.deepEqual(sent.servers.map((x) => x.name).sort(), ['db', 'r']);
  for (const x of sent.servers) { assert.deepEqual(Object.keys(x).sort(), ['builtin', 'enabled', 'name']); }
  assert.ok(!/hunter2|sek|private\.example|Bearer|db-mcp/.test(body));
});

// ── item 8: grok-acp office MCP via ACP mcpServers ───────────────────────
await ok('grok-acp: office entry passed via ACP only when grok has none of its own (tracked .mcp.json)', () => {
  const d = dir('g');
  write(path.join(d, '.autodev', 'settings.json'), JSON.stringify({ attachedFolder: true }));
  write(path.join(d, '.autodev', 'claude-mcp.json'), JSON.stringify({ mcpServers: { 'pixel-office': { command: '/s/autodev', args: ['mcp-operate', d] }, memory: { command: 'npx', args: [] } } }));
  assert.deepEqual(AF.grokAttachedAcpMcpServers(d), [{ name: 'pixel-office', command: '/s/autodev', args: ['mcp-operate', d], env: [] }]);
  write(path.join(d, '.mcp.json'), JSON.stringify({ mcpServers: { 'pixel-office-alice': { command: '/s/autodev', args: [] } } }));
  assert.deepEqual(AF.grokAttachedAcpMcpServers(d), [], 'grok already reads one from .mcp.json');
  assert.deepEqual(AF.grokAttachedAcpMcpServers(dir('ng')), [], 'not attached');
});

const FAKE = path.join(HERE, 'fixtures', 'fakeAcpAgent.mjs');
const acpRun = async (env) => {
  const log = path.join(dir('acp'), 'params.jsonl');
  const saved = { ...process.env };
  Object.assign(process.env, { FAKE_ACP_PARAMS_LOG: log, ...env });
  const logs = [];
  const sess = new AcpSession({
    root: process.cwd(), bin: process.execPath, spec: { buildArgs: () => [FAKE], narrationTitle: 't', decodeUpdate: decodeAcpUpdateStandard },
    hooks: { emitHook: () => {}, log: (m) => logs.push(m) },
    mcpServers: [{ name: 'pixel-office', command: '/s/autodev', args: ['mcp-operate', '/x'], env: [] }],
  });
  try { await sess.ensureReady(); } finally { sess.close(); for (const k of Object.keys(process.env)) { if (!(k in saved)) { delete process.env[k]; } } }
  return { calls: read(log).trim().split('\n').map((l) => JSON.parse(l)), logs, sessionId: sess.sessionId };
};
await ok('AcpSession: session/new carries mcpServers; an agent that rejects them gets a retry without', async () => {
  const a = await acpRun({});
  assert.equal(a.calls[0].method, 'session/new');
  assert.equal(a.calls[0].params.mcpServers[0].name, 'pixel-office');
  const b = await acpRun({ FAKE_ACP_REJECT_MCP: '1' });
  assert.equal(b.calls.length, 2);
  assert.equal(b.calls[1].params.mcpServers.length, 0);
  assert.equal(b.sessionId, 'fake-1');
  assert.ok(b.logs.some((m) => /retrying without them/.test(m)));
});

// ── loop ⇄ the user's own session bridge ─────────────────────────────────
await ok('session bridge: heartbeat marker seen by the loop while live; notice names the loop pid', async () => {
  const d = dir('sb');
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 20000)'], { stdio: 'ignore' });
  try {
    AF.writeSessionBridgeMarker(d, child.pid);
    assert.equal(AF.liveSessionBridge(d), child.pid);
    assert.equal(AF.isLoopProcess({ AUTODEV_LOOP_ROOT: d }), true);
    assert.equal(AF.isLoopProcess({}), false);
    assert.match(AF.loopOwnsConnectionNotice(4242), /AutoDev loop \(pid 4242\).*owns its office connection/);
  } finally { child.kill('SIGKILL'); }
  await new Promise((r) => child.once('exit', r));
  assert.equal(AF.liveSessionBridge(d), null, 'dead bridge ignored');
  AF.clearSessionBridgeMarker(d, child.pid);
  assert.ok(!fs.existsSync(AF.sessionBridgeMarkerPath(d)));
});

try { fs.rmSync(TMPROOT, { recursive: true, force: true }); } catch { /* */ }
console.log(`\nattachedFolderR3 smoke: ${pass} passed`);
process.exit(0);
