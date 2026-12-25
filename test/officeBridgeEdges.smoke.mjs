// Office bridge edge cases for `connect --mcp-only` / the MCP sync:
//   - an `autodev` in a project's node_modules/.bin is not a real install;
//   - a git-tracked .mcp.json keeps its own pixel-office row and gets no local path;
//   - Windows writes `cmd /c npx …` with raw arguments;
//   - a plain bind keeps an MCP-only folder's loop off and keeps a value the user set.
// Run: node test/officeBridgeEdges.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeTmp, trackTmp } from './_tmp.mjs';


const HOME = makeTmp('autodev-bridge-edges-');
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const { resolveOfficeBridgeLaunch, isReclaimableBareBridge } = await import('../out/core/officeBridge.js');
const { ConfigManager } = await import('../out/configManager.js');
const { applyWsUrl } = await import('../out/connect.js');

assert.strictEqual(os.homedir(), HOME);

const URL = 'ws://127.0.0.1:9/ws?token=agt_EDGETOKEN123456&endpoint=demo';
let pass = 0;
const failed = [];
const ok = (name, fn) => {
  try { fn(); console.log('  ✓', name); pass++; } catch (e) { console.log('  ✗', name, '\n     ', String(e.message).split('\n')[0]); failed.push(name); }
};
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const fresh = (tag) => fs.realpathSync(makeTmp(`autodev-bridge-${tag}-`));
function writeExe(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(file, 0o755);
}
function bind(dir, extra = {}) {
  fs.mkdirSync(path.join(dir, '.autodev'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.autodev', 'settings.json'), JSON.stringify({
    wsUrl: URL, serverBaseUrl: 'http://127.0.0.1:9', serverApiKey: 'agt_EDGETOKEN123456', webhookSlug: 'demo', ...extra,
  }));
}
const savedPath = process.env.PATH;
const emptyBin = makeTmp('autodev-bridge-empty-');

console.log('office bridge edge cases');

if (process.platform !== 'win32') {
  ok('an autodev in a project node_modules/.bin is not a real install → npx form', () => {
    const proj = fresh('localbin');
    const localBin = path.join(proj, 'node_modules', '.bin');
    writeExe(path.join(proj, 'node_modules', 'autodev-cli', 'bin', 'autodev.js'));
    fs.mkdirSync(localBin, { recursive: true });
    fs.symlinkSync(path.join(proj, 'node_modules', 'autodev-cli', 'bin', 'autodev.js'), path.join(localBin, 'autodev'));
    // An ancestor's node_modules/.bin (npm exec in a workspace package) too.
    // The sibling sits next to the mkdtemp dir, so track it on its own.
    const mono = path.join(path.dirname(proj), path.basename(proj) + '-mono');
    trackTmp(mono);
    const parentBin = path.join(mono, 'node_modules', '.bin');
    writeExe(path.join(parentBin, 'autodev'));
    for (const dir of [localBin, parentBin]) {
      const got = resolveOfficeBridgeLaunch({
        root: proj, platform: 'linux', env: { PATH: dir }, home: path.join(HOME, 'no-shim'),
        scriptPath: path.join(proj, 'node_modules', 'autodev-cli', 'bin', 'autodev.js'),
      });
      assert.strictEqual(got.form, 'npx', `${dir}: ${got.line}`);
      assert.deepStrictEqual(got.args.slice(0, 3), ['-y', 'autodev-cli@latest', 'mcp-operate']);
    }
    // A real global install later on PATH still wins.
    const globalBin = path.join(HOME, 'prefix', 'bin');
    writeExe(path.join(globalBin, 'autodev'));
    const both = resolveOfficeBridgeLaunch({
      root: proj, platform: 'linux', env: { PATH: `${localBin}:${globalBin}` }, home: path.join(HOME, 'no-shim'),
    });
    assert.strictEqual(both.form, 'autodev');
  });

  ok('a sync from a shell with only a local node_modules/.bin writes npx, not a bare autodev', () => {
    const proj = fresh('localsync');
    bind(proj, { mcpOnly: true });
    writeExe(path.join(proj, 'node_modules', '.bin', 'autodev'));
    process.env.PATH = `${path.join(proj, 'node_modules', '.bin')}:${emptyBin}`;
    try { ConfigManager.syncProjectMcpServers(proj, () => {}); } finally { process.env.PATH = savedPath; }
    const e = readJson(path.join(proj, '.mcp.json')).mcpServers['pixel-office'];
    assert.strictEqual(e.command, 'npx', JSON.stringify(e));
  });
}

let hasGit = true;
try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { hasGit = false; }
if (hasGit) {
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
  const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  // The sync asks git whether .mcp.json is tracked, so git must be on PATH; autodev must not.
  let gitOnly = emptyBin;
  if (process.platform !== 'win32') {
    gitOnly = makeTmp('autodev-bridge-gitbin-');
    const gitPath = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    fs.symlinkSync(gitPath, path.join(gitOnly, 'git'));
  }

  ok('a git-tracked .mcp.json keeps its committed pixel-office row', () => {
    const proj = fresh('tracked');
    git(proj, 'init', '-q');
    const committed = { command: 'autodev', args: ['mcp-operate', '.'] };
    fs.writeFileSync(path.join(proj, '.mcp.json'), JSON.stringify({ mcpServers: { 'pixel-office': committed } }, null, 2));
    git(proj, 'add', '.mcp.json');
    git(proj, 'commit', '-qm', 'team mcp');
    bind(proj, { mcpOnly: true });
    process.env.PATH = gitOnly;
    try { ConfigManager.syncProjectMcpServers(proj, () => {}); } finally { process.env.PATH = savedPath; }
    const e = readJson(path.join(proj, '.mcp.json')).mcpServers['pixel-office'];
    assert.deepStrictEqual([e.command, e.args], [committed.command, committed.args], JSON.stringify(e));
  });

  ok('a git-tracked .mcp.json gets no absolute local path in the npx form', () => {
    const proj = fresh('tracked-new');
    git(proj, 'init', '-q');
    fs.writeFileSync(path.join(proj, '.mcp.json'), JSON.stringify({ mcpServers: {} }));
    git(proj, 'add', '.mcp.json');
    git(proj, 'commit', '-qm', 'empty');
    bind(proj, { mcpOnly: true });
    process.env.PATH = gitOnly;
    try { ConfigManager.syncProjectMcpServers(proj, () => {}); } finally { process.env.PATH = savedPath; }
    const text = fs.readFileSync(path.join(proj, '.mcp.json'), 'utf8');
    const e = JSON.parse(text).mcpServers['pixel-office'];
    assert.deepStrictEqual(e.args, ['-y', 'autodev-cli@latest', 'mcp-operate', '.']);
    assert.ok(!text.includes(proj), 'no local path in a shared file');
  });

  ok('an untracked .mcp.json still has a bare row we wrote replaced', () => {
    const proj = fresh('untracked');
    git(proj, 'init', '-q');
    fs.writeFileSync(path.join(proj, '.mcp.json'), JSON.stringify({ mcpServers: { 'pixel-office': { command: 'autodev', args: ['mcp-operate', '.'] } } }));
    bind(proj, { mcpOnly: true });
    process.env.PATH = gitOnly;
    try { ConfigManager.syncProjectMcpServers(proj, () => {}); } finally { process.env.PATH = savedPath; }
    const e = readJson(path.join(proj, '.mcp.json')).mcpServers['pixel-office'];
    assert.strictEqual(e.command, process.platform === 'win32' ? 'cmd' : 'npx');
  });
}

ok('Windows: cmd /c npx with raw arguments (clients quote argv themselves)', () => {
  const root = 'C:\\Users\\Ann Lee\\repo';
  const got = resolveOfficeBridgeLaunch({ root, platform: 'win32', env: { PATH: '' }, home: 'C:\\Users\\Ann Lee', extraArgs: ['--git'] });
  assert.strictEqual(got.command, 'cmd');
  assert.deepStrictEqual(got.args, ['/c', 'npx', '-y', 'autodev-cli@latest', 'mcp-operate', root, '--git']);
  assert.ok(!got.args.some((a) => a.includes('"')), 'no pre-quoted argument');
  assert.strictEqual(isReclaimableBareBridge({ command: 'cmd', args: got.args }, root), true);
});

ok('a plain bind keeps an MCP-only folder off and keeps a value the user set', () => {
  const mcpOnly = fresh('bind-mcponly');
  bind(mcpOnly, { mcpOnly: true, autoStartLoop: false });
  process.env.PATH = emptyBin;
  try { applyWsUrl(mcpOnly, URL); } finally { process.env.PATH = savedPath; }
  assert.strictEqual(readJson(path.join(mcpOnly, '.autodev', 'settings.json')).autoStartLoop, false);

  const loop = fresh('bind-explicit');
  bind(loop, { autoStartLoop: false, _explicit: ['autoStartLoop'] });
  process.env.PATH = emptyBin;
  try { applyWsUrl(loop, URL); } finally { process.env.PATH = savedPath; }
  const s = readJson(path.join(loop, '.autodev', 'settings.json'));
  assert.strictEqual(s.autoStartLoop, false, 'autodev config set autoStartLoop false survives a reconnect');
  assert.ok(Array.isArray(s._explicit) && s._explicit.includes('autoStartLoop'));

  const plain = fresh('bind-plain');
  process.env.PATH = emptyBin;
  try { applyWsUrl(plain, URL); } finally { process.env.PATH = savedPath; }
  assert.strictEqual(readJson(path.join(plain, '.autodev', 'settings.json')).autoStartLoop, true);
});

console.log(`\n${pass} checks passed${failed.length ? `, ${failed.length} failed` : ''}`);
if (failed.length) { process.exit(1); }
