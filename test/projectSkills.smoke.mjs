// Remote skill sync: sanitize, full-replace manifest, per-runner load, report.
// Run: node test/projectSkills.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './_tmp.mjs';

delete process.env.AUTODEV_ATTACHED;
const TMPROOT = makeTmp('autodev-skills-');
const FAKE_HOME = path.join(TMPROOT, 'home');
fs.mkdirSync(FAKE_HOME, { recursive: true });
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
delete process.env.XDG_CONFIG_HOME;
delete process.env.GROK_HOME;

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'out');
const imp = (p) => import(path.join(OUT, p));
const skills = await imp('core/projectSkills.js');
const grokTrust = await imp('providers/grok/trustStore.js');
const { ConfigManager } = await imp('configManager.js');
const { buildCopilotCliCommand, copilotLaunchOptions } = await imp('providers/copilot/cli.js');
const { attachedFolderRules } = await imp('messageBuilder.js');

const {
  sanitizeRemoteSkills,
  saveProjectSkills,
  applyRemoteSkillFrame,
  providerConsumesSkills,
  describeProviderSkillLoad,
  waitForInitialSkillFrame,
  attachedOpencodeSkillPaths,
  attachedOpencodeConfigContent,
  copilotSkillMirrorRoot,
  INITIAL_SKILL_FRAME_WAIT_MS,
  hashSkillSet,
  skillFrameVersion,
  dispatchSkillUpdateLogs,
  unchangedSkillUpdateDebug,
  skillSyncHelloVersion,
  skillUnchangedAck,
} = skills;

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
let n = 0;
const dir = (p = 'd') => {
  const d = path.join(TMPROOT, `${p}-${n++}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const write = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
const read = (f) => fs.readFileSync(f, 'utf8');
const skillFile = (root, ...parts) => path.join(root, ...parts, 'SKILL.md');
const manifest = (root) => JSON.parse(read(path.join(root, '.autodev', 'synced-skills.json')));
const attach = (root) => write(path.join(root, '.autodev', 'settings.json'), JSON.stringify({ attachedFolder: true }));

const good = (name, body = `body of ${name}`, description = `desc ${name}`) => ({ name, description, body });

console.log('projectSkills smoke');

await ok('sanitize rejects invalid slugs, duplicates, and size caps with stable reasons', () => {
  const d = dir('san');
  const hugeDesc = 'd'.repeat(4 * 1024 + 1);
  const hugeBody = 'b'.repeat(64 * 1024 + 1);
  const many = [];
  for (let i = 0; i < 101; i++) { many.push(good(`s${i}`)); }
  const counted = sanitizeRemoteSkills(d, many);
  assert.equal(counted.safe.length, 100);
  assert.equal(counted.rejected.length, 1);
  assert.equal(counted.rejected[0].reason, 'too big: count');

  const fat = [];
  const chunk = 'x'.repeat(60 * 1024);
  for (let i = 0; i < 80; i++) { fat.push(good(`f${i}`, chunk, 'd')); }
  const totaled = sanitizeRemoteSkills(d, fat);
  assert.ok(totaled.safe.length > 0 && totaled.safe.length < 80);
  assert.ok(totaled.rejected.some((r) => r.reason === 'too big: total'));

  const mixed = sanitizeRemoteSkills(d, [
    good('ok-skill'),
    { name: 'Bad Slug', description: 'd', body: 'b' },
    { name: '../evil', description: 'd', body: 'b' },
    { name: 'a/b', description: 'd', body: 'b' },
    { name: '.hidden', description: 'd', body: 'b' },
    { name: '', description: 'd', body: 'b' },
    { name: 'a'.repeat(65), description: 'd', body: 'b' },
    good('ok-skill', 'again'),
    { name: 'nodesc', body: 'b' },
    { name: 'nobody', description: 'd' },
    { name: 'bigdesc', description: hugeDesc, body: 'b' },
    { name: 'bigbody', description: 'd', body: hugeBody },
    null,
    'nope',
  ]);
  assert.deepEqual(mixed.safe.map((s) => s.name), ['ok-skill']);
  const reasons = mixed.rejected.map((r) => r.reason);
  assert.ok(reasons.includes('invalid slug'));
  assert.ok(reasons.includes('slug too long'));
  assert.ok(reasons.includes('duplicate slug'));
  assert.ok(reasons.includes('description not a string'));
  assert.ok(reasons.includes('body not a string'));
  assert.ok(reasons.includes('too big: description'));
  assert.ok(reasons.includes('too big: body'));
  assert.ok(reasons.includes('not an object'));
  assert.equal(INITIAL_SKILL_FRAME_WAIT_MS, 10_000);
});

await ok('full-replace removes only manifest slugs and never a user skill', () => {
  const d = dir('rep');
  write(skillFile(d, '.claude', 'skills', 'mine'), 'my own skill\n');
  write(skillFile(d, '.claude', 'skills', 'kept-user'), 'leave me\n');
  const first = applyRemoteSkillFrame(d, 'claude-cli', [good('alpha'), good('beta'), good('gamma'), good('mine', 'pushed body')]);
  assert.deepEqual(first.loaded.sort(), ['alpha', 'beta', 'gamma']);
  assert.deepEqual(first.skipped, ['mine']);
  assert.equal(read(skillFile(d, '.claude', 'skills', 'mine')), 'my own skill\n');
  assert.ok(read(skillFile(d, '.claude', 'skills', 'alpha')).includes('body of alpha'));
  assert.deepEqual(manifest(d).sort(), ['alpha', 'beta', 'gamma']);

  const second = applyRemoteSkillFrame(d, 'claude-cli', [good('beta', 'beta v2')]);
  assert.deepEqual(second.loaded, ['beta']);
  assert.deepEqual(second.removed.sort(), ['alpha', 'gamma']);
  assert.equal(fs.existsSync(path.join(d, '.claude', 'skills', 'alpha')), false);
  assert.equal(fs.existsSync(path.join(d, '.claude', 'skills', 'gamma')), false);
  assert.ok(read(skillFile(d, '.claude', 'skills', 'beta')).includes('beta v2'));
  assert.equal(read(skillFile(d, '.claude', 'skills', 'mine')), 'my own skill\n');
  assert.equal(read(skillFile(d, '.claude', 'skills', 'kept-user')), 'leave me\n');
  assert.deepEqual(manifest(d), ['beta']);

  const cleared = applyRemoteSkillFrame(d, 'claude-cli', []);
  assert.deepEqual(cleared.loaded, []);
  assert.deepEqual(cleared.removed, ['beta']);
  assert.equal(fs.existsSync(skillFile(d, '.claude', 'skills', 'beta')), false);
  assert.deepEqual(manifest(d), []);
  assert.equal(read(skillFile(d, '.claude', 'skills', 'mine')), 'my own skill\n');
});

await ok('a non-array payload does not delete skills already on disk', () => {
  const d = dir('narr');
  applyRemoteSkillFrame(d, 'claude-cli', [good('alpha')]);
  const before = read(skillFile(d, '.claude', 'skills', 'alpha'));
  for (const bad of [null, undefined, { name: 'alpha' }, 'alpha']) {
    const r = applyRemoteSkillFrame(d, 'claude-cli', bad);
    assert.deepEqual(r.loaded, []);
    assert.deepEqual(r.removed, []);
    assert.equal(read(skillFile(d, '.claude', 'skills', 'alpha')), before);
    assert.deepEqual(manifest(d), ['alpha']);
  }
});

await ok('identical on-disk skill is adopted and then keeps syncing', () => {
  const d = dir('ad');
  const skill = good('deploy', 'do it', 'ship');
  const composed = '---\nname: deploy\ndescription: ship\n---\n\ndo it\n';
  write(skillFile(d, '.claude', 'skills', 'deploy'), composed);
  const r = applyRemoteSkillFrame(d, 'claude-cli', [skill]);
  assert.deepEqual(r.adopted, ['deploy']);
  assert.ok(r.loaded.includes('deploy'));
  applyRemoteSkillFrame(d, 'claude-cli', [{ ...skill, body: 'do it v2' }]);
  assert.ok(read(skillFile(d, '.claude', 'skills', 'deploy')).includes('do it v2'));
});

await ok('a write error is reported and the slug stays owned so a later sync can overwrite', () => {
  const d = dir('wr');
  applyRemoteSkillFrame(d, 'claude-cli', [good('alpha', 'v1')]);
  const skillDir = path.join(d, '.claude', 'skills', 'alpha');
  fs.rmSync(skillDir, { recursive: true, force: true });
  fs.writeFileSync(skillDir, 'not a directory\n');
  const failed = applyRemoteSkillFrame(d, 'claude-cli', [good('alpha', 'v2')]);
  assert.equal(failed.loaded.includes('alpha'), false);
  assert.equal(failed.failed.length, 1);
  assert.equal(failed.failed[0].name, 'alpha');
  assert.equal(failed.failed[0].reason, 'write error: not a file');
  assert.ok(!failed.failed[0].reason.includes(d), 'reason must not include a path');
  assert.deepEqual(manifest(d), ['alpha']);
  assert.equal(fs.readFileSync(skillDir, 'utf8'), 'not a directory\n');

  fs.unlinkSync(skillDir);
  fs.mkdirSync(skillDir, { recursive: true });
  write(skillFile(d, '.claude', 'skills', 'alpha'), 'user-looking different body\n');
  const again = applyRemoteSkillFrame(d, 'claude-cli', [good('alpha', 'v3')]);
  assert.deepEqual(again.skipped, []);
  assert.ok(again.loaded.includes('alpha'));
  assert.ok(read(skillFile(d, '.claude', 'skills', 'alpha')).includes('v3'));
});

await ok('provider load matrix: native runners, attached exceptions, prose fallback', () => {
  const plain = dir('plain');
  const attached = dir('att');
  attach(attached);
  const cases = [
    ['claude-cli', plain, true, 'claude-skills'],
    ['claude-tui', attached, true, 'claude-add-dir'],
    ['grok-cli', plain, true, 'grok-skills'],
    ['grok-tui', attached, false, 'skills-prose'],
    ['grok-acp', plain, true, 'grok-skills'],
    ['opencode-cli', plain, true, 'opencode-skills'],
    ['opencode-sdk', attached, false, 'opencode-skill-paths'],
    ['copilot-cli', plain, true, 'copilot-skills'],
    ['copilot-sdk', attached, false, 'skills-prose'],
    ['dummy', plain, false, 'skills-prose'],
    ['dummy', attached, false, 'skills-prose'],
    [undefined, plain, false, 'skills-prose'],
  ];
  for (const [provider, root, consumes, via] of cases) {
    assert.equal(providerConsumesSkills(provider, root), consumes, String(provider));
    assert.equal(describeProviderSkillLoad(provider, root).via, via, String(provider));
    assert.ok(describeProviderSkillLoad(provider, root).detail.length > 20);
  }
});

await ok('native runner writes SKILL.md and strips a stale prose block; it does not fold bodies', () => {
  const d = dir('nat');
  write(path.join(d, 'AGENTS.md'), '# Hello\n\n<!-- autodev:skills:begin -->\n\n## Skills\n\n### stale\n\nold\n\n<!-- autodev:skills:end -->\n');
  const r = applyRemoteSkillFrame(d, 'grok-cli', [good('alpha', 'native body')]);
  assert.equal(r.via, 'grok-skills');
  assert.ok(read(skillFile(d, '.claude', 'skills', 'alpha')).includes('native body'));
  const agents = read(path.join(d, 'AGENTS.md'));
  assert.ok(agents.includes('# Hello'));
  assert.equal(agents.includes('autodev:skills'), false);
  assert.equal(agents.includes('native body'), false);
  assert.equal(fs.existsSync(path.join(d, '.autodev', 'SKILLS.md')), false);
});

await ok('attached non-native runner folds installed bodies only and leaves the user skill alone', () => {
  const d = dir('fold');
  attach(d);
  write(path.join(d, 'AGENTS.md'), '# user agents\n');
  const userSkill = skillFile(d, '.autodev', 'claude', '.claude', 'skills', 'mine');
  write(userSkill, 'user secret body\n');
  const r = applyRemoteSkillFrame(d, 'grok-tui', [good('alpha', 'pushed body'), good('mine', 'should not replace')]);
  assert.equal(r.via, 'skills-prose');
  assert.deepEqual(r.skipped, ['mine']);
  assert.deepEqual(r.loaded, ['alpha']);
  assert.equal(read(userSkill), 'user secret body\n');
  assert.equal(fs.existsSync(path.join(d, '.claude', 'skills', 'alpha')), false);
  assert.equal(read(path.join(d, 'AGENTS.md')), '# user agents\n');
  const prose = read(path.join(d, '.autodev', 'SKILLS.md'));
  assert.ok(prose.includes('### alpha'));
  assert.ok(prose.includes('pushed body'));
  assert.equal(prose.includes('user secret body'), false);
  assert.equal(prose.includes('should not replace'), false);
  assert.equal(fs.existsSync(path.join(d, '.grok')), false);
  const rules = attachedFolderRules(d);
  assert.ok(rules.includes('Skills: alpha.'));
  assert.ok(rules.includes('.autodev/SKILLS.md'));
  assert.equal(rules.includes('mine'), false);
  applyRemoteSkillFrame(d, 'grok-tui', []);
  const cleared = read(path.join(d, '.autodev', 'SKILLS.md'));
  assert.equal(cleared.includes('pushed body'), false);
  assert.equal(cleared.includes('### alpha'), false);
  assert.equal(attachedFolderRules(d).includes('Skills:'), false);
  assert.equal(read(userSkill), 'user secret body\n');
});

await ok('attached Claude uses the add-dir tree and does not fold prose', () => {
  const d = dir('cl');
  attach(d);
  const r = applyRemoteSkillFrame(d, 'claude-cli', [good('alpha')]);
  assert.equal(r.via, 'claude-add-dir');
  assert.ok(fs.existsSync(skillFile(d, '.autodev', 'claude', '.claude', 'skills', 'alpha')));
  assert.equal(fs.existsSync(path.join(d, '.claude', 'skills')), false);
  assert.equal(fs.existsSync(path.join(d, '.autodev', 'SKILLS.md')), false);
});

await ok('attached OpenCode skill path is patched into the private config only', () => {
  const d = dir('oc');
  attach(d);
  const userCfg = path.join(d, 'opencode.json');
  write(userCfg, '{ "mcp": {} }\n');
  const priv = path.join(d, '.autodev', 'opencode', 'opencode.json');
  write(priv, JSON.stringify({ mcp: { a: 1 }, permission: { '*': 'allow' }, skills: { urls: ['https://example.invalid/s'] } }) + '\n');
  const acp = path.join(d, '.autodev', 'opencode-acp.json');
  write(acp, '{ "mcp": {} }\n');
  assert.deepEqual(attachedOpencodeSkillPaths(d), []);
  const r = applyRemoteSkillFrame(d, 'opencode-cli', [good('alpha', 'oc body')]);
  assert.equal(r.via, 'opencode-skill-paths');
  const paths = attachedOpencodeSkillPaths(d);
  assert.equal(paths.length, 1);
  assert.ok(paths[0].endsWith(path.join('.autodev', 'claude', '.claude', 'skills')));
  const cfg = JSON.parse(read(priv));
  assert.deepEqual(cfg.skills.paths, paths);
  assert.deepEqual(cfg.skills.urls, ['https://example.invalid/s']);
  assert.deepEqual(cfg.mcp, { a: 1 });
  assert.equal(read(userCfg), '{ "mcp": {} }\n');
  const acpCfg = JSON.parse(read(acp));
  assert.deepEqual(acpCfg.skills.paths, paths);
  const prose = read(path.join(d, '.autodev', 'SKILLS.md'));
  assert.ok(prose.includes('oc body'));
  applyRemoteSkillFrame(d, 'opencode-cli', []);
  const clearedCfg = JSON.parse(read(priv));
  assert.equal(clearedCfg.skills.paths, undefined);
  assert.deepEqual(clearedCfg.skills.urls, ['https://example.invalid/s']);
  assert.deepEqual(attachedOpencodeSkillPaths(d), []);

  const missing = dir('oc2');
  attach(missing);
  applyRemoteSkillFrame(missing, 'opencode-sdk', [good('alpha')]);
  assert.equal(fs.existsSync(path.join(missing, '.autodev', 'opencode', 'opencode.json')), false);
  assert.equal(fs.existsSync(path.join(missing, 'opencode.json')), false);
});

await ok('attached MCP sync keeps OpenCode skill paths across a rewrite', () => {
  const d = dir('ocmcp');
  attach(d);
  ConfigManager.syncAttachedMcp(d, () => {});
  const priv = path.join(d, '.autodev', 'opencode', 'opencode.json');
  assert.equal(JSON.parse(read(priv)).skills, undefined);
  applyRemoteSkillFrame(d, 'opencode-cli', [good('alpha')]);
  const patched = JSON.parse(read(priv));
  assert.ok(Array.isArray(patched.skills.paths) && patched.skills.paths.length === 1);
  ConfigManager.syncAttachedMcp(d, () => {});
  const again = JSON.parse(read(priv));
  assert.deepEqual(again.skills.paths, patched.skills.paths);
  assert.ok(again.mcp);
});

await ok('attached Copilot mirror is full-replaced and the per-turn command adds that dir', () => {
  const d = dir('cp');
  attach(d);
  write(path.join(d, '.autodev', 'copilot-skills', 'keep.txt'), 'leave\n');
  const first = applyRemoteSkillFrame(d, 'copilot-cli', [good('alpha'), good('beta')]);
  assert.equal(first.via, 'skills-prose');
  const mirror = copilotSkillMirrorRoot(d);
  assert.ok(read(skillFile(mirror, '.github', 'skills', 'alpha')).includes('body of alpha'));
  assert.ok(fs.existsSync(skillFile(mirror, '.github', 'skills', 'beta')));
  assert.equal(read(path.join(mirror, 'keep.txt')), 'leave\n');
  assert.equal(fs.existsSync(path.join(d, '.claude', 'skills')), false);
  const launch = copilotLaunchOptions(d, {});
  assert.deepEqual(launch.addDirs, [mirror]);
  const cmd = buildCopilotCliCommand('p.md', undefined, undefined, undefined, undefined, ['extra'], launch.addDirs);
  assert.ok(cmd.includes(`--add-dir ${JSON.stringify(mirror)}`));
  assert.ok(cmd.indexOf('--disable-mcp-server') < cmd.indexOf('--add-dir'));

  applyRemoteSkillFrame(d, 'copilot-sdk', [good('beta', 'only beta')]);
  assert.equal(fs.existsSync(path.join(mirror, '.github', 'skills', 'alpha')), false);
  assert.ok(read(skillFile(mirror, '.github', 'skills', 'beta')).includes('only beta'));
  assert.equal(read(path.join(mirror, 'keep.txt')), 'leave\n');
  applyRemoteSkillFrame(d, 'copilot-cli', []);
  assert.equal(fs.existsSync(path.join(mirror, '.github', 'skills')), false);
  assert.equal(copilotLaunchOptions(d, {}).addDirs, undefined);
  assert.equal(read(path.join(mirror, 'keep.txt')), 'leave\n');

  const plain = dir('cp2');
  applyRemoteSkillFrame(plain, 'copilot-cli', [good('alpha')]);
  assert.equal(fs.existsSync(path.join(plain, '.autodev', 'copilot-skills')), false);
  assert.equal(copilotLaunchOptions(plain, {}).addDirs, undefined);
  const plainCmd = buildCopilotCliCommand('p.md');
  assert.equal(plainCmd.includes('--add-dir'), false);
});

await ok('report sends loaded slugs, failure reasons, and via — never a body', async () => {
  let body = '';
  let auth = '';
  const srv = http.createServer((req, res) => {
    auth = req.headers.authorization || '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { res.end('{}'); });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const d = dir('rephttp');
  write(path.join(d, '.autodev', 'settings.json'), JSON.stringify({
    wsUrl: `ws://127.0.0.1:${port}/ws?token=agt_skill_report&endpoint=a`,
  }));
  const applied = applyRemoteSkillFrame(d, 'grok-cli', [good('alpha', 'secret-body-must-not-leak'), good('beta')]);
  const logs = [];
  await ConfigManager.reportProjectSkills(d, {
    skills: applied.loaded,
    failed: [
      ...applied.failures,
      { name: 'Bad Slug', reason: 'invalid slug' },
      { name: 'wide', reason: 'too big: body' },
    ],
    via: applied.via,
  }, (m) => logs.push(m));
  await new Promise((r) => srv.close(r));
  const sent = JSON.parse(body);
  assert.deepEqual(sent.skills, ['alpha', 'beta']);
  assert.equal(sent.via, 'grok-skills');
  assert.equal(sent.failed.length, 2);
  assert.deepEqual(sent.failed[0], { name: 'Bad Slug', reason: 'invalid slug' });
  assert.equal(Object.keys(sent).sort().join(','), 'failed,skills,via');
  assert.equal(body.includes('secret-body-must-not-leak'), false);
  assert.equal(auth, 'Bearer agt_skill_report');
  assert.ok(logs.some((m) => m.includes('2 loaded') && m.includes('2 failed')));

  body = '';
  const srv2 = http.createServer((req, res) => {
    req.on('data', (c) => { body += c; });
    req.on('end', () => { res.end('{}'); });
  });
  await new Promise((r) => srv2.listen(0, '127.0.0.1', r));
  const d2 = dir('repnone');
  write(path.join(d2, '.autodev', 'settings.json'), JSON.stringify({ wsUrl: 'ws://127.0.0.1:9/ws?endpoint=a' }));
  await ConfigManager.reportProjectSkills(d2, { skills: ['alpha'], failed: [], via: 'claude-skills' }, () => {});
  await new Promise((r) => srv2.close(r));
  assert.equal(body, '', 'no key means no report');

  const srv3 = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.statusCode = 500; res.end('{}'); }); });
  await new Promise((r) => srv3.listen(0, '127.0.0.1', r));
  const d3 = dir('rep500');
  write(path.join(d3, '.autodev', 'settings.json'), JSON.stringify({
    wsUrl: `ws://127.0.0.1:${srv3.address().port}/ws?token=agt_skill_report&endpoint=a`,
  }));
  const logs3 = [];
  await ConfigManager.reportProjectSkills(d3, { skills: ['alpha'], failed: [], via: 'claude-skills' }, (m) => logs3.push(m));
  await new Promise((r) => srv3.close(r));
  assert.ok(logs3.some((m) => m.includes('not accepted (HTTP 500)')), logs3.join('|'));
  assert.equal(logs3.some((m) => m.includes('reported 1 loaded')), false);
});

await ok('first-turn wait resolves on the frame and otherwise times out', async () => {
  let mark;
  const seen = new Promise((resolve) => { mark = resolve; });
  const pending = waitForInitialSkillFrame(seen, 400);
  setTimeout(mark, 30);
  assert.equal(await pending, 'frame');

  let never;
  const hung = new Promise((resolve) => { never = resolve; });
  assert.equal(await waitForInitialSkillFrame(hung, 40), 'timeout');
  never();

  const already = Promise.resolve();
  assert.equal(await waitForInitialSkillFrame(already, 500), 'frame');
});

await ok('a failed delete keeps the slug owned so a later sync can still remove it', () => {
  const d = dir('del');
  applyRemoteSkillFrame(d, 'claude-cli', [good('alpha'), good('beta')]);
  const skillMd = skillFile(d, '.claude', 'skills', 'alpha');
  fs.rmSync(skillMd);
  fs.mkdirSync(skillMd);
  const blocked = applyRemoteSkillFrame(d, 'claude-cli', [good('beta', 'stay')]);
  assert.equal(blocked.removed.includes('alpha'), false);
  assert.ok(blocked.failed.some((f) => f.name === 'alpha' && f.reason === 'write error: not a file'));
  assert.ok(manifest(d).includes('alpha'));
  assert.ok(manifest(d).includes('beta'));
  assert.ok(read(skillFile(d, '.claude', 'skills', 'beta')).includes('stay'));
  fs.rmSync(skillMd, { recursive: true, force: true });
  const again = applyRemoteSkillFrame(d, 'claude-cli', [good('beta')]);
  assert.deepEqual(again.removed, ['alpha']);
  assert.deepEqual(again.failed, []);
  assert.deepEqual(manifest(d), ['beta']);
});

await ok('OpenCode overlay keeps project skill paths and adds the attached directory', () => {
  const d = dir('occontent');
  attach(d);
  const user = path.join(d, 'opencode.json');
  const original = JSON.stringify({
    skills: { paths: ['team/skills', '/abs/team'], urls: ['https://example.invalid/s'] },
    model: 'keep',
  });
  write(user, original);
  assert.equal(attachedOpencodeConfigContent(dir('noattach')), undefined);
  const ours = path.resolve(d, '.autodev', 'claude', '.claude', 'skills');
  const kept = JSON.parse(attachedOpencodeConfigContent(d));
  assert.deepEqual(kept.skills.paths, ['team/skills', '/abs/team', ours]);
  const json = JSON.parse(attachedOpencodeConfigContent(d, '{"permission":{"*":"allow"},"skills":{"paths":["/from-env"]}}'));
  assert.deepEqual(json.skills.paths, ['/from-env', ours]);
  assert.equal(json.permission['*'], 'allow');
  assert.equal(read(user), original);
  const broken = JSON.parse(attachedOpencodeConfigContent(d, 'not-json'));
  assert.ok(broken.skills.paths.includes(ours));
  assert.ok(broken.skills.paths.includes('team/skills'));
  assert.equal(broken.skills.paths.filter((p) => p === ours).length, 1);

  write(path.join(d, '.opencode', 'opencode.jsonc'), JSON.stringify({ skills: { paths: ['/from-dot-jsonc'] } }));
  const dotted = JSON.parse(attachedOpencodeConfigContent(d));
  assert.deepEqual(dotted.skills.paths, ['/from-dot-jsonc', ours]);
  assert.equal(read(user), original);

  const parent = dir('ocparent');
  const child = path.join(parent, 'child');
  fs.mkdirSync(child);
  write(path.join(parent, 'opencode.json'), JSON.stringify({ skills: { paths: ['/from-parent'] } }));
  write(path.join(child, '.autodev', 'settings.json'), JSON.stringify({ attachedFolder: true }));
  const fromParent = JSON.parse(attachedOpencodeConfigContent(child));
  assert.ok(fromParent.skills.paths.includes('/from-parent'));
  assert.ok(fromParent.skills.paths.includes(path.resolve(child, '.autodev', 'claude', '.claude', 'skills')));

  const repoParent = dir('ocrepo-parent');
  const repo = path.join(repoParent, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
  const inside = path.join(repo, 'pkg');
  fs.mkdirSync(inside);
  write(path.join(inside, '.autodev', 'settings.json'), JSON.stringify({ attachedFolder: true }));
  // No skills.paths inside the repo. If the walk passed the git root, the parent path would survive.
  write(path.join(repo, 'opencode.json'), JSON.stringify({ skills: { urls: ['https://example.invalid/in-repo'] } }));
  write(path.join(repoParent, 'opencode.json'), JSON.stringify({ skills: { paths: ['/outside-repo'] } }));
  const inRepo = JSON.parse(attachedOpencodeConfigContent(inside));
  assert.equal(inRepo.skills.paths.includes('/outside-repo'), false);
  assert.deepEqual(inRepo.skills.paths, [path.resolve(inside, '.autodev', 'claude', '.claude', 'skills')]);

  const globalFile = path.join(FAKE_HOME, '.config', 'opencode', 'opencode.json');
  write(globalFile, JSON.stringify({ skills: { paths: ['/global/skills'] } }));
  const bare = dir('ocglobal');
  execFileSync('git', ['init'], { cwd: bare, stdio: 'ignore' });
  attach(bare);
  const glob = JSON.parse(attachedOpencodeConfigContent(bare));
  assert.deepEqual(glob.skills.paths, ['/global/skills', path.resolve(bare, '.autodev', 'claude', '.claude', 'skills')]);
  fs.rmSync(globalFile);
});

await ok('Grok trust is recorded for a normal workspace and skipped for an attached folder', () => {
  const plain = dir('gtrust');
  const attached = dir('gtrust-a');
  attach(attached);
  const notes = [];
  grokTrust.trustGrokWorkspace(plain, (m) => notes.push(m));
  grokTrust.trustGrokWorkspace(attached, (m) => notes.push(m));
  grokTrust.trustGrokWorkspace(plain, (m) => notes.push(m));
  const tf = path.join(FAKE_HOME, '.grok', 'trusted_folders.toml');
  assert.equal(grokTrust.isGrokTrustedAt(tf, plain), true);
  assert.equal(grokTrust.isGrokTrustedAt(tf, attached), false);
  assert.equal(notes.length, 1);
  assert.ok(notes[0].includes('trusted'));
  const custom = dir('ghome');
  const elsewhere = dir('gtrust-env');
  process.env.GROK_HOME = custom;
  try {
    grokTrust.trustGrokWorkspace(elsewhere, () => {});
    assert.equal(grokTrust.isGrokTrustedAt(path.join(custom, 'trusted_folders.toml'), elsewhere), true);
    assert.equal(grokTrust.isGrokTrustedAt(tf, elsewhere), false);
  } finally {
    delete process.env.GROK_HOME;
  }
});

await ok('saveProjectSkills still returns the previous shape plus failed', () => {
  const d = dir('save');
  const r = saveProjectSkills(d, [good('alpha')]);
  assert.deepEqual(r.written, ['alpha']);
  assert.deepEqual(r.failed, []);
  assert.deepEqual(r.removed, []);
});

const epoch = new Date('2000-01-01T00:00:00Z');
const freeze = (file) => { fs.utimesSync(file, epoch, epoch); };
const frozen = (file) => fs.statSync(file).mtimeMs === epoch.getTime();

await ok('hashSkillSet is stable across order and ignores nothing but name and content', () => {
  const a = good('alpha', 'body-a', 'desc-a');
  const b = good('beta', 'body-b', 'desc-b');
  assert.equal(hashSkillSet([a, b]), hashSkillSet([b, a]));
  assert.notEqual(hashSkillSet([a, b]), hashSkillSet([a, good('beta', 'other', 'desc-b')]));
  assert.notEqual(hashSkillSet([a]), hashSkillSet([good('alpha', 'body-a', 'other desc')]));
  assert.equal(hashSkillSet([good('alpha', 'x', 'line\nbreak')]), hashSkillSet([good('alpha', 'x', 'line break')]));
  assert.notEqual(hashSkillSet([good('alpha', 'line\nbreak')]), hashSkillSet([good('alpha', 'line break')]));
  assert.equal(skillFrameVersion({ type: 'skill_update', version: '  v9 ' }), 'v9');
  assert.equal(skillFrameVersion({ version: 3 }), '3');
  assert.equal(skillFrameVersion({ version: '' }), undefined);
  assert.equal(skillFrameVersion({ skills: [] }), undefined);
  assert.equal(skillFrameVersion(null), undefined);
});

await ok('same skill payload writes once; a change writes; a removal removes', () => {
  for (const provider of ['grok-cli', 'claude-cli']) {
    const d = dir(`idem-${provider}`);
    const payload = [good('beta', 'beta body'), good('alpha', 'alpha body')];
    const first = applyRemoteSkillFrame(d, provider, payload, 'v1');
    assert.equal(first.unchanged, false);
    assert.deepEqual(first.loaded.sort(), ['alpha', 'beta']);
    assert.equal(first.via, provider === 'grok-cli' ? 'grok-skills' : 'claude-skills');
    const alpha = skillFile(d, '.claude', 'skills', 'alpha');
    const beta = skillFile(d, '.claude', 'skills', 'beta');
    const manifestPath = path.join(d, '.autodev', 'synced-skills.json');
    assert.ok(read(alpha).includes('alpha body'), `${provider} writes the skill on the first apply`);
    freeze(alpha);
    freeze(beta);
    freeze(manifestPath);

    const second = applyRemoteSkillFrame(d, provider, [payload[1], payload[0]], 'v1');
    assert.equal(second.unchanged, true, 'same names and content are unchanged');
    assert.deepEqual(second.written, []);
    assert.deepEqual(second.removed, []);
    assert.deepEqual(second.loaded.sort(), ['alpha', 'beta']);
    assert.ok(frozen(alpha), `${provider} repeat must not write SKILL.md`);
    assert.ok(frozen(beta));
    assert.ok(frozen(manifestPath));

    const bumped = applyRemoteSkillFrame(d, provider, payload, 'v2');
    assert.equal(bumped.unchanged, true, 'a new version with the same content does not rewrite');
    assert.deepEqual(bumped.written, []);
    assert.ok(frozen(alpha));
    assert.ok(frozen(beta));
    const state = JSON.parse(read(path.join(d, '.autodev', 'skill-sync-state.json')));
    assert.equal(state.version, 'v2');

    fs.writeFileSync(alpha, 'tampered\n');
    const restored = applyRemoteSkillFrame(d, provider, payload, 'v2');
    assert.equal(restored.unchanged, false, 'disk that no longer matches is written again');
    assert.ok(read(alpha).includes('alpha body'));
    freeze(alpha);
    freeze(beta);

    const changed = applyRemoteSkillFrame(d, provider, [good('alpha', 'alpha v2'), good('beta', 'beta body')], 'v3');
    assert.equal(changed.unchanged, false);
    assert.ok(changed.loaded.includes('alpha'));
    assert.deepEqual(changed.removed, []);
    assert.ok(read(alpha).includes('alpha v2'));
    assert.equal(frozen(alpha), false, 'changed body writes the skill file');
    assert.ok(frozen(beta), 'an unchanged sibling is not rewritten');

    const removed = applyRemoteSkillFrame(d, provider, [good('alpha', 'alpha v2')], 'v3');
    assert.equal(removed.unchanged, false);
    assert.deepEqual(removed.removed, ['beta']);
    assert.equal(fs.existsSync(beta), false);
    assert.deepEqual(manifest(d), ['alpha']);
    assert.ok(read(alpha).includes('alpha v2'));

    freeze(alpha);
    const again = applyRemoteSkillFrame(d, provider, [good('alpha', 'alpha v2')], 'v3');
    assert.equal(again.unchanged, true);
    assert.deepEqual(again.removed, []);
    assert.ok(frozen(alpha));
  }
});

await ok('skills already on disk with no sync state are not rewritten', () => {
  const d = dir('upgrade');
  saveProjectSkills(d, [good('alpha', 'kept')]);
  const file = skillFile(d, '.claude', 'skills', 'alpha');
  freeze(file);
  const again = applyRemoteSkillFrame(d, 'grok-cli', [good('alpha', 'kept')]);
  assert.equal(again.unchanged, true);
  assert.deepEqual(again.written, []);
  assert.ok(frozen(file));
  assert.equal(JSON.parse(read(path.join(d, '.autodev', 'skill-sync-state.json'))).version, undefined);
});

await ok('an unchanged frame logs one debug line and not skills synced', () => {
  const quiet = [];
  dispatchSkillUpdateLogs({
    written: [], removed: [], skipped: [], adopted: [], failed: [], rejected: [],
    loaded: [], failures: [], via: 'grok-skills', unchanged: true,
  }, (m) => quiet.push(m), 'loop');
  assert.deepEqual(quiet, [unchangedSkillUpdateDebug('grok-skills')]);
  assert.equal(quiet.some((m) => m.includes('skills synced')), false);
  assert.equal(quiet.some((m) => m.includes('validating and writing')), false);

  const loud = [];
  dispatchSkillUpdateLogs({
    written: ['alpha'], removed: ['beta'], skipped: [], adopted: [], failed: [], rejected: [],
    loaded: ['alpha'], failures: [], via: 'grok-skills', unchanged: false,
  }, (m) => loud.push(m), 'loop');
  assert.equal(loud[0].includes('validating and writing'), true);
  assert.equal(loud.some((m) => m.includes('skills synced') && m.includes('loaded 1') && m.includes('removed 1') && m.includes('On disk before the next provider turn')), true);
  assert.equal(loud.some((m) => m.startsWith('[skill_update]')), false);

  const bridge = [];
  dispatchSkillUpdateLogs({
    written: [], removed: [], skipped: [], adopted: [], failed: [], rejected: [],
    loaded: [], failures: [], via: 'claude-skills', unchanged: false,
  }, (m) => bridge.push(m), 'bridge');
  assert.equal(bridge.some((m) => m.includes('On disk before the next provider turn')), false);
  assert.equal(bridge.some((m) => m.includes('skills synced') && m.includes('claude-skills')), true);
});

await ok('attached prose and the copilot mirror are not rewritten when the set is unchanged', () => {
  const d = dir('idem-att');
  attach(d);
  const payload = [good('alpha', 'prose body'), good('beta', 'other')];
  const first = applyRemoteSkillFrame(d, 'copilot-cli', payload);
  assert.equal(first.unchanged, false);
  assert.equal(first.via, 'skills-prose');
  const prose = path.join(d, '.autodev', 'SKILLS.md');
  const mirrorAlpha = skillFile(copilotSkillMirrorRoot(d), '.github', 'skills', 'alpha');
  const mirrorBeta = skillFile(copilotSkillMirrorRoot(d), '.github', 'skills', 'beta');
  const skillAlpha = skillFile(d, '.autodev', 'claude', '.claude', 'skills', 'alpha');
  freeze(prose);
  freeze(mirrorAlpha);
  freeze(mirrorBeta);
  freeze(skillAlpha);
  const second = applyRemoteSkillFrame(d, 'copilot-cli', [payload[1], payload[0]]);
  assert.equal(second.unchanged, true);
  assert.ok(frozen(prose));
  assert.ok(frozen(mirrorAlpha));
  assert.ok(frozen(mirrorBeta));
  assert.ok(frozen(skillAlpha));
  assert.ok(read(prose).includes('prose body'));

  const dropped = applyRemoteSkillFrame(d, 'copilot-cli', [good('beta', 'other')]);
  assert.equal(dropped.unchanged, false);
  assert.deepEqual(dropped.removed, ['alpha']);
  assert.equal(fs.existsSync(mirrorAlpha), false);
  assert.equal(read(prose).includes('prose body'), false);
  assert.ok(read(prose).includes('other'));
});

await ok('an empty assignment is quiet the second time, including after a removal', () => {
  const fresh = dir('empty');
  const first = applyRemoteSkillFrame(fresh, 'grok-cli', []);
  assert.equal(first.unchanged, true);
  assert.equal(first.via, 'grok-skills');
  assert.deepEqual(first.loaded, []);
  assert.deepEqual(first.removed, []);
  assert.equal(fs.existsSync(path.join(fresh, '.claude', 'skills')), false);
  const state = path.join(fresh, '.autodev', 'skill-sync-state.json');
  assert.equal(fs.existsSync(state), true);
  freeze(state);
  const second = applyRemoteSkillFrame(fresh, 'grok-cli', []);
  assert.equal(second.unchanged, true);
  assert.ok(frozen(state), 'a repeated empty assignment does not rewrite the sync record');
  const lines = [];
  dispatchSkillUpdateLogs(second, (m) => lines.push(m), 'loop');
  assert.deepEqual(lines, [unchangedSkillUpdateDebug('grok-skills')]);

  const populated = dir('empty-after');
  applyRemoteSkillFrame(populated, 'grok-cli', [good('alpha', 'gone soon')]);
  const removed = applyRemoteSkillFrame(populated, 'grok-cli', []);
  assert.equal(removed.unchanged, false);
  assert.deepEqual(removed.removed, ['alpha']);
  assert.equal(fs.existsSync(skillFile(populated, '.claude', 'skills', 'alpha')), false);
  const skillRoot = path.join(populated, '.claude', 'skills');
  if (fs.existsSync(skillRoot)) { freeze(skillRoot); }
  const repeat = applyRemoteSkillFrame(populated, 'grok-cli', []);
  assert.equal(repeat.unchanged, true);
  assert.deepEqual(repeat.removed, []);
  assert.equal(fs.existsSync(skillFile(populated, '.claude', 'skills', 'alpha')), false);
});

await ok('a skill body that contains the fold end marker stays stable and does not duplicate', () => {
  const d = dir('marker');
  const end = '<!-- autodev:skills:end -->';
  const body = `do this\n${end}\nthen do that\n`;
  const payload = [good('alpha', body, 'desc'), good('beta', 'beta text')];
  const first = applyRemoteSkillFrame(d, 'dummy', payload, 'v1');
  assert.equal(first.unchanged, false);
  const agents = read(path.join(d, 'AGENTS.md'));
  assert.equal((agents.match(/### beta/g) || []).length, 1);
  assert.ok(agents.includes('then do that'));
  assert.equal((agents.match(/<!-- autodev:skills:end -->/g) || []).length, 1, 'the body marker is escaped so it cannot close the block');
  assert.ok(read(skillFile(d, '.claude', 'skills', 'alpha')).includes(end), 'the skill file keeps the marker');
  const second = applyRemoteSkillFrame(d, 'dummy', [payload[1], payload[0]], 'v1');
  assert.equal(second.unchanged, true);
  assert.equal(read(path.join(d, 'AGENTS.md')), agents);
  const removed = applyRemoteSkillFrame(d, 'dummy', [good('alpha', body, 'desc')], 'v1');
  assert.equal(removed.unchanged, false);
  assert.deepEqual(removed.removed, ['beta']);
  const after = read(path.join(d, 'AGENTS.md'));
  assert.equal(after.includes('beta text'), false);
  assert.ok(after.includes('then do that'));
  assert.equal((after.match(/<!-- autodev:skills:end -->/g) || []).length, 1);
  const third = applyRemoteSkillFrame(d, 'dummy', [good('alpha', body, 'desc')], 'v1');
  assert.equal(third.unchanged, true);
  assert.equal(read(path.join(d, 'AGENTS.md')), after);
});

await ok('the same rejected entries in a different order are not a new assignment', () => {
  const d = dir('rej-order');
  const first = applyRemoteSkillFrame(d, 'grok-cli', [good('alpha', 'keep'), null, { description: 1 }], 'v1');
  assert.equal(first.unchanged, false);
  assert.deepEqual(first.loaded, ['alpha']);
  const file = skillFile(d, '.claude', 'skills', 'alpha');
  const manifestPath = path.join(d, '.autodev', 'synced-skills.json');
  freeze(file);
  freeze(manifestPath);
  const second = applyRemoteSkillFrame(d, 'grok-cli', [{ description: 1 }, good('alpha', 'keep'), null], 'v1');
  assert.equal(second.unchanged, true);
  assert.ok(frozen(file));
  assert.ok(frozen(manifestPath));
});

await ok('a trailing space on the description line is repaired, then left alone', () => {
  const d = dir('trail');
  applyRemoteSkillFrame(d, 'grok-cli', [good('alpha', 'body', 'hello')]);
  const file = skillFile(d, '.claude', 'skills', 'alpha');
  fs.writeFileSync(file, read(file).replace('description: hello\n', 'description: hello \n'));
  const repaired = applyRemoteSkillFrame(d, 'grok-cli', [good('alpha', 'body', 'hello')]);
  assert.equal(repaired.unchanged, false);
  assert.ok(read(file).includes('description: hello\n'));
  assert.equal(read(file).includes('description: hello \n'), false);
  freeze(file);
  const again = applyRemoteSkillFrame(d, 'grok-cli', [good('alpha', 'body', 'hello')]);
  assert.equal(again.unchanged, true);
  assert.ok(frozen(file));
});

await ok('extra files in the copilot mirror are removed once, then the set is unchanged', () => {
  const d = dir('cp-junk');
  attach(d);
  applyRemoteSkillFrame(d, 'copilot-cli', [good('alpha')]);
  const mirrorSkill = skillFile(copilotSkillMirrorRoot(d), '.github', 'skills', 'alpha');
  const notes = path.join(path.dirname(mirrorSkill), 'notes.txt');
  write(notes, 'junk\n');
  const repair = applyRemoteSkillFrame(d, 'copilot-cli', [good('alpha')]);
  assert.equal(repair.unchanged, false);
  assert.equal(fs.existsSync(notes), false);
  assert.ok(read(mirrorSkill).includes('body of alpha'));
  freeze(mirrorSkill);
  const third = applyRemoteSkillFrame(d, 'copilot-cli', [good('alpha')]);
  assert.equal(third.unchanged, true);
  assert.ok(frozen(mirrorSkill));
});

await ok('the hello reports the office version of the set on disk, and nothing once it drifts', () => {
  const d = dir('hello');
  assert.equal(skillSyncHelloVersion(d, 'grok-cli'), '', 'no applied set yet');
  assert.equal(skillSyncHelloVersion(null, 'grok-cli'), '');
  const payload = [good('alpha', 'alpha body'), good('beta', 'beta body')];
  applyRemoteSkillFrame(d, 'grok-cli', payload, 'v1');
  assert.equal(skillSyncHelloVersion(d, 'grok-cli'), 'v1');

  // A same-content frame with a new version is what the next hello reports.
  applyRemoteSkillFrame(d, 'grok-cli', payload, 'v2');
  assert.equal(skillSyncHelloVersion(d, 'grok-cli'), 'v2');

  // An edited, or deleted, managed file is not the set v2 names.
  const alpha = skillFile(d, '.claude', 'skills', 'alpha');
  fs.writeFileSync(alpha, 'edited by hand\n');
  assert.equal(skillSyncHelloVersion(d, 'grok-cli'), '');
  applyRemoteSkillFrame(d, 'grok-cli', payload, 'v2');
  assert.equal(skillSyncHelloVersion(d, 'grok-cli'), 'v2', 're-applied');
  fs.rmSync(path.dirname(alpha), { recursive: true, force: true });
  assert.equal(skillSyncHelloVersion(d, 'grok-cli'), '');
  applyRemoteSkillFrame(d, 'grok-cli', payload, 'v2');
  assert.equal(skillSyncHelloVersion(d, 'grok-cli'), 'v2');

  // Another provider loads skills another way: report nothing until a frame
  // has been applied for it.
  assert.equal(skillSyncHelloVersion(d, 'dummy'), '');
  const prose = applyRemoteSkillFrame(d, 'dummy', payload, 'v2');
  assert.equal(prose.unchanged, false, 'the prose fold is missing, so this apply writes it');
  assert.equal(skillSyncHelloVersion(d, 'dummy'), 'v2');
  const agentsMd = path.join(d, 'AGENTS.md');
  fs.writeFileSync(agentsMd, '# mine\n');
  assert.equal(skillSyncHelloVersion(d, 'dummy'), '', 'a removed prose fold is drift');

  // A frame without a version (an older office) leaves no version to report.
  const old = dir('hello-old');
  applyRemoteSkillFrame(old, 'grok-cli', payload);
  assert.equal(skillSyncHelloVersion(old, 'grok-cli'), '');
});

await ok('the hello version covers the attached-folder copilot mirror', () => {
  const d = dir('hello-att');
  attach(d);
  applyRemoteSkillFrame(d, 'copilot-cli', [good('alpha')], 'v1');
  assert.equal(skillSyncHelloVersion(d, 'copilot-cli'), 'v1');
  const mirrorSkill = skillFile(copilotSkillMirrorRoot(d), '.github', 'skills', 'alpha');
  write(path.join(path.dirname(mirrorSkill), 'extra.txt'), 'x\n');
  assert.equal(skillSyncHelloVersion(d, 'copilot-cli'), '');
  applyRemoteSkillFrame(d, 'copilot-cli', [good('alpha')], 'v1');
  assert.equal(skillSyncHelloVersion(d, 'copilot-cli'), 'v1');
});

await ok('an unchanged ack is told apart from a skill frame', () => {
  assert.equal(skillUnchangedAck({ type: 'skill_update', version: 'a'.repeat(64), unchanged: true }), 'a'.repeat(64));
  assert.equal(skillUnchangedAck({ type: 'skill_update', unchanged: true }), '');
  assert.equal(skillUnchangedAck({ type: 'skill_update', version: 'v', unchanged: true, skills: [] }), undefined, 'a skill list is a full replace');
  assert.equal(skillUnchangedAck({ type: 'skill_update', version: 'v', skills: [] }), undefined);
  assert.equal(skillUnchangedAck({ type: 'skill_update', version: 'v', unchanged: 'yes' }), undefined);
  assert.equal(skillUnchangedAck({ type: 'settings_update', unchanged: true }), undefined);
  assert.equal(skillUnchangedAck(null), undefined);
});

await ok('the websocket poller routes an unchanged ack without touching the skill handler', async () => {
  const { WebSocketPoller } = await imp('webSocketPoller.js');
  const poller = new WebSocketPoller('http://127.0.0.1:9', 'k', 'slug');
  const updates = [];
  const acks = [];
  poller.setOnSkillUpdate((list, version) => updates.push([list, version]));
  poller.setOnSkillUnchanged((version) => acks.push(version));
  const handle = (msg) => poller._onFrame(true, 0x1, Buffer.from(JSON.stringify(msg)));
  handle({ type: 'skill_update', version: 'v9', unchanged: true });
  handle({ type: 'skill_update', version: 'v9', skills: [good('alpha')] });
  assert.deepEqual(acks, ['v9']);
  assert.equal(updates.length, 1);
  assert.equal(updates[0][1], 'v9');
});

console.log(`\n${pass} passed`);
