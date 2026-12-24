// connect --mcp-only: which office-bridge command is written, and what the
// command tells the user about the loop and about automatic wake.
//
//   autodev mcp-operate .                          real install on PATH
//   npx -y autodev-cli@latest mcp-operate <root>   anything else (cmd /c npx on Windows)
//
// An npx cache copy on PATH does not count: it disappears when npx exits.
// Run: node test/mcpOnlyConnect.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-bridge-home-'));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, '..', 'bin', 'autodev.js');
const URL = 'ws://127.0.0.1:9/ws?token=agt_TESTTOKEN123456&endpoint=demo';
const AI_KEYS = ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'AI_AGENT', 'AUTODEV_LOOP_ROOT'];

const {
  OFFICE_BRIDGE_LINE_PREFIX,
  autodevOnPath,
  isNpxCachePath,
  isReclaimableBareBridge,
  officeBridgeTomlBlock,
  quoteWinArg,
  resolveOfficeBridgeLaunch,
  tomlBasicString,
} = await import('../out/core/officeBridge.js');
const { mcpOnlyAutoStartLoop } = await import('../out/commands/connect.js');
const { wakeConnectLine } = await import('../out/core/localConsent.js');
const { ConfigManager, copilotMcpConfigPath } = await import('../out/configManager.js');
const { applyWsUrl } = await import('../out/connect.js');

assert.strictEqual(os.homedir(), HOME, 'HOME must win before os.homedir() is cached');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };

function writeExe(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(file, 0o755);
}

function pathEnv(platform, dirs) {
  return dirs.join(platform === 'win32' ? ';' : ':');
}

function launch(over) {
  return resolveOfficeBridgeLaunch({
    root: '/work/demo',
    platform: 'linux',
    env: { PATH: '' },
    home: path.join(HOME, 'no-shim'),
    scriptPath: '/opt/autodev-cli/bin/autodev.js',
    ...over,
  });
}

console.log('mcp-only connect bridge smoke');

ok('a backslash npx cache path is still the npx cache', () => {
  assert.strictEqual(isNpxCachePath('C:\\Users\\a\\AppData\\npm-cache\\_npx\\abc\\node_modules\\.bin\\autodev'), true);
  assert.strictEqual(isNpxCachePath('/usr/local/bin/autodev'), false);
});

ok('Windows quoting wraps spaces and quotes, and leaves the package spec alone', () => {
  assert.strictEqual(quoteWinArg('autodev-cli@latest'), 'autodev-cli@latest');
  assert.strictEqual(quoteWinArg('--git'), '--git');
  assert.strictEqual(quoteWinArg('C:\\Ada\\repo'), 'C:\\Ada\\repo');
  assert.strictEqual(quoteWinArg('C:\\Program Files\\Ada\\repo'), '"C:\\Program Files\\Ada\\repo"');
  assert.strictEqual(quoteWinArg('C:\\Program Files\\Ada "Repo"'), '"C:\\Program Files\\Ada ""Repo"""');
  assert.strictEqual(
    tomlBasicString('"C:\\Program Files\\Ada\\repo"'),
    '"\\"C:\\\\Program Files\\\\Ada\\\\repo\\""',
  );
});

ok('no real install → npx -y autodev-cli@latest, cmd /c npx and a raw root on Windows', () => {
  const root = 'C:\\Program Files\\Ada\\repo';
  const got = launch({
    root,
    platform: 'win32',
    env: { PATH: '', PATHEXT: '.CMD' },
    extraArgs: ['--git'],
    scriptPath: 'C:\\Users\\a\\AppData\\npm-cache\\_npx\\abc\\node_modules\\autodev-cli\\bin\\autodev.js',
  });
  assert.strictEqual(got.form, 'npx');
  assert.strictEqual(got.kind, 'npx');
  assert.strictEqual(got.command, 'cmd');
  assert.deepStrictEqual(got.args, ['/c', 'npx', '-y', 'autodev-cli@latest', 'mcp-operate', 'C:\\Program Files\\Ada\\repo', '--git']);
  assert.strictEqual(
    got.line,
    'Office bridge command: cmd /c npx -y autodev-cli@latest mcp-operate C:\\Program Files\\Ada\\repo --git',
  );
  const block = officeBridgeTomlBlock('pixel-office', got);
  assert.ok(block.startsWith('[mcp_servers.pixel-office]\ncommand = "cmd"\n'));
  assert.ok(block.includes('"C:\\\\Program Files\\\\Ada\\\\repo"'), block);
  assert.ok(block.includes('"--git"'), block);
});

ok('a safe Windows path stays unquoted, and the TOML writer escapes it', () => {
  const got = launch({ root: 'C:\\Ada\\repo', platform: 'win32', env: { PATH: '' } });
  assert.strictEqual(got.command, 'cmd');
  assert.strictEqual(got.args[5], 'C:\\Ada\\repo');
  assert.strictEqual(
    officeBridgeTomlBlock('pixel-office', { command: 'autodev', args: ['mcp-operate', '.'] }),
    ['[mcp_servers.pixel-office]', 'command = "autodev"', 'args = ["mcp-operate", "."]'].join('\n'),
  );
  assert.strictEqual(tomlBasicString('C:\\Ada\\repo'), '"C:\\\\Ada\\\\repo"');
});

if (process.platform !== 'win32') {
  const bin = path.join(HOME, 'bins');
  const globalBin = path.join(bin, 'global');
  const laterBin = path.join(bin, 'later');
  const shimHome = path.join(HOME, 'shim-user');
  const shim = path.join(shimHome, '.autodev', 'bin', 'autodev');
  const npxBin = path.join(bin, '_npx', 'hash', 'node_modules', '.bin');
  const npxTarget = path.join(bin, '_npx', 'hash', 'node_modules', 'autodev-cli', 'bin', 'autodev.js');
  writeExe(path.join(globalBin, 'autodev'));
  writeExe(path.join(laterBin, 'autodev'));
  writeExe(shim);
  writeExe(npxTarget);
  fs.mkdirSync(npxBin, { recursive: true });
  fs.symlinkSync(npxTarget, path.join(npxBin, 'autodev'));
  const linkBin = path.join(bin, 'link-to-npx');
  fs.mkdirSync(linkBin);
  fs.symlinkSync(npxTarget, path.join(linkBin, 'autodev'));
  const npxToShim = path.join(bin, '_npx', 'shimlink', 'node_modules', '.bin');
  fs.mkdirSync(npxToShim, { recursive: true });
  fs.symlinkSync(shim, path.join(npxToShim, 'autodev'));
  const shimLinkHome = path.join(HOME, 'shim-link-user');
  const shimLink = path.join(shimLinkHome, '.autodev', 'bin', 'autodev');
  fs.mkdirSync(path.dirname(shimLink), { recursive: true });
  fs.symlinkSync(npxTarget, shimLink);
  fs.mkdirSync(path.join(bin, 'not-exec'), { recursive: true });
  fs.writeFileSync(path.join(bin, 'not-exec', 'autodev'), 'nope');
  fs.chmodSync(path.join(bin, 'not-exec', 'autodev'), 0o644);
  fs.mkdirSync(path.join(bin, 'dir-hit', 'autodev'), { recursive: true });

  const base = { home: shimHome, platform: 'linux', root: '/work/demo' };

  ok('only an npx cache autodev on PATH → npx form', () => {
    const got = launch({ ...base, env: { PATH: npxBin }, scriptPath: path.join(npxBin, 'autodev') });
    assert.strictEqual(got.kind, 'npx');
    assert.strictEqual(got.form, 'npx');
    assert.strictEqual(got.command, 'npx');
    assert.deepStrictEqual(got.args, ['-y', 'autodev-cli@latest', 'mcp-operate', '/work/demo']);
    assert.strictEqual(got.line, `${OFFICE_BRIDGE_LINE_PREFIX} npx -y autodev-cli@latest mcp-operate /work/demo`);
  });

  ok('a global install on PATH → autodev mcp-operate .', () => {
    const got = launch({ ...base, env: { PATH: globalBin }, extraArgs: ['--git'], scriptPath: '/tmp/_npx/x/bin/autodev' });
    assert.strictEqual(got.kind, 'global');
    assert.strictEqual(got.form, 'autodev');
    assert.deepStrictEqual([got.command, ...got.args], ['autodev', 'mcp-operate', '.', '--git']);
    assert.strictEqual(got.line, 'Office bridge command: autodev mcp-operate . --git');
  });

  ok('the desktop shim on PATH → autodev, even when this process is the shim script', () => {
    const got = launch({ ...base, env: { PATH: path.dirname(shim) }, scriptPath: shim });
    assert.strictEqual(got.kind, 'shim');
    assert.strictEqual(got.form, 'autodev');
    assert.deepStrictEqual(got.args, ['mcp-operate', '.']);
  });

  ok('npx earlier on PATH does not hide a later global install or the shim', () => {
    const globalHit = launch({ ...base, env: { PATH: pathEnv('linux', [npxBin, globalBin]) }, scriptPath: path.join(npxBin, 'autodev') });
    assert.strictEqual(globalHit.kind, 'global');
    assert.strictEqual(globalHit.form, 'autodev');
    const shimHit = launch({ ...base, env: { PATH: pathEnv('linux', [npxBin, path.dirname(shim)]) } });
    assert.strictEqual(shimHit.kind, 'shim');
    assert.strictEqual(shimHit.form, 'autodev');
    const shimFirst = launch({ ...base, env: { PATH: pathEnv('linux', [path.dirname(shim), globalBin]) } });
    assert.strictEqual(shimFirst.kind, 'shim');
  });

  ok('a symlink into the npx cache is not a real install', () => {
    const got = launch({ ...base, env: { PATH: linkBin }, scriptPath: '/usr/local/bin/autodev' });
    assert.strictEqual(got.kind, 'npx');
    assert.strictEqual(got.form, 'npx');
  });

  ok('an npx-cache PATH entry that points at the shim is still the npx form', () => {
    const got = launch({ ...base, env: { PATH: npxToShim }, scriptPath: shim });
    assert.strictEqual(got.kind, 'npx');
    assert.strictEqual(got.form, 'npx');
    assert.strictEqual(got.command, 'npx');
  });

  ok('the shim directory stays a shim even when that file points into the npx cache', () => {
    const got = launch({
      ...base,
      home: shimLinkHome,
      env: { PATH: path.dirname(shimLink) },
      scriptPath: npxTarget,
    });
    assert.strictEqual(got.kind, 'shim');
    assert.strictEqual(got.form, 'autodev');
    assert.deepStrictEqual(got.args, ['mcp-operate', '.']);
  });

  ok('a shim that is not on PATH, and a checkout that is not on PATH, both use npx', () => {
    const shimOnly = launch({ ...base, env: { PATH: '' }, scriptPath: shim });
    assert.strictEqual(shimOnly.kind, 'none');
    assert.strictEqual(shimOnly.form, 'npx');
    // An empty PATH dir, not the host's /usr/bin: a global autodev there would win.
    const checkout = launch({
      ...base,
      env: { PATH: path.join(bin, 'empty-path') },
      scriptPath: '/usr/lib/node_modules/autodev-cli/bin/autodev.js',
    });
    assert.strictEqual(checkout.kind, 'none');
    assert.strictEqual(checkout.form, 'npx');
  });

  ok('a non-executable file and a directory named autodev are skipped', () => {
    fs.mkdirSync(path.join(bin, 'not-exec'), { recursive: true });
    const missed = autodevOnPath({ PATH: pathEnv('linux', [path.join(bin, 'not-exec'), path.join(bin, 'dir-hit')]) }, 'linux', shimHome);
    assert.deepStrictEqual(missed, []);
    const got = launch({ ...base, env: { PATH: pathEnv('linux', [path.join(bin, 'not-exec'), npxBin]) } });
    assert.strictEqual(got.form, 'npx');
    assert.strictEqual(got.kind, 'npx');
  });
}

ok('Windows PATHEXT finds autodev.cmd and still writes the command as autodev', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-winext-'));
  fs.writeFileSync(path.join(dir, 'autodev.cmd'), '@echo off\r\n');
  const home = path.join(dir, 'home');
  const got = resolveOfficeBridgeLaunch({
    root: 'C:\\Ada\\repo',
    platform: 'win32',
    env: { PATH: dir, PATHEXT: '.cmd' },
    home,
    scriptPath: path.join(dir, 'autodev.cmd'),
  });
  assert.strictEqual(got.kind, 'global');
  assert.strictEqual(got.form, 'autodev');
  assert.strictEqual(got.command, 'autodev');
  assert.deepStrictEqual(got.args, ['mcp-operate', '.']);
  const shimDir = path.join(home, '.autodev', 'bin');
  fs.mkdirSync(shimDir, { recursive: true });
  fs.writeFileSync(path.join(shimDir, 'autodev.cmd'), '@echo off\r\n');
  const shim = resolveOfficeBridgeLaunch({
    root: 'C:\\Ada\\repo',
    platform: 'win32',
    env: { PATH: shimDir, PATHEXT: '.cmd' },
    home,
    scriptPath: path.join(shimDir, 'autodev.cmd'),
  });
  assert.strictEqual(shim.kind, 'shim');
  assert.strictEqual(shim.command, 'autodev');
});

ok('a Windows .bat named autodev is not this CLI', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-winbat-'));
  fs.writeFileSync(path.join(dir, 'autodev.bat'), '@echo off\r\n');
  const home = path.join(dir, 'home');
  const got = resolveOfficeBridgeLaunch({
    root: 'C:\\Ada\\repo',
    platform: 'win32',
    env: { PATH: dir, PATHEXT: '.BAT;.CMD;.EXE;.COM' },
    home,
    scriptPath: path.join(dir, 'autodev.bat'),
  });
  assert.strictEqual(got.kind, 'none');
  assert.strictEqual(got.form, 'npx');
  assert.strictEqual(got.command, 'cmd');
  const shimDir = path.join(home, '.autodev', 'bin');
  fs.mkdirSync(shimDir, { recursive: true });
  fs.writeFileSync(path.join(shimDir, 'autodev.bat'), '@echo off\r\n');
  const inShim = resolveOfficeBridgeLaunch({
    root: 'C:\\Ada\\repo',
    platform: 'win32',
    env: { PATH: shimDir, PATHEXT: '.BAT;.CMD;.EXE' },
    home,
  });
  assert.strictEqual(inShim.kind, 'none');
  assert.strictEqual(inShim.form, 'npx');
});

ok('a relative root is stored as an absolute path', () => {
  const got = launch({ root: 'demo' });
  assert.strictEqual(got.form, 'npx');
  assert.strictEqual(got.args[3], path.resolve('demo'));
});

ok('a bare entry we wrote is reclaimable; a user entry is not', () => {
  const root = '/work/demo';
  const ours = (entry) => isReclaimableBareBridge(entry, root);
  assert.strictEqual(ours({ command: 'autodev', args: ['mcp-operate', '.'] }), true);
  assert.strictEqual(ours({ command: 'autodev', args: ['mcp-operate', '.', '--no-socket'] }), true);
  assert.strictEqual(ours({ command: 'autodev', args: ['mcp-operate', root, '--git'] }), true);
  assert.strictEqual(ours({ command: 'autodev.cmd', args: ['mcp-operate', '.'] }), true);
  assert.strictEqual(ours({
    command: 'npx',
    args: ['-y', 'autodev-cli@latest', 'mcp-operate', root, '--file-browser'],
  }), true);
  assert.strictEqual(isReclaimableBareBridge({
    command: 'cmd',
    args: ['/c', 'npx', '-y', 'autodev-cli@latest', 'mcp-operate', 'C:\\Program Files\\Ada\\repo'],
  }, 'C:\\Program Files\\Ada\\repo'), true);
  assert.strictEqual(isReclaimableBareBridge({
    command: 'npx.cmd',
    args: ['-y', 'autodev-cli@latest', 'mcp-operate', '"C:\\Program Files\\Ada\\repo"'],
  }, 'C:\\Program Files\\Ada\\repo'), true);
  assert.strictEqual(ours({ command: 'autodev', args: ['mcp-operate', '.'], _meta: { kind: 'builtin' } }), false);
  assert.strictEqual(ours({ command: 'autodev', args: ['mcp-operate', '.'], _meta: { kind: 'user' } }), false);
  assert.strictEqual(ours({ command: 'autodev', args: ['mcp-operate', '.'], _meta: { from: 'office' } }), false);
  assert.strictEqual(ours({ command: '/home/u/.autodev/bin/autodev', args: ['mcp-operate', '.', '--git'] }), false);
  assert.strictEqual(ours({ command: 'C:\\Users\\a\\.autodev\\bin\\autodev.exe', args: ['mcp-operate', '.'] }), false);
  assert.strictEqual(ours({ command: 'autodev', args: ['mcp-operate'] }), false);
  assert.strictEqual(ours({ command: 'autodev', args: ['mcp-operate', 'demo'] }), false);
  assert.strictEqual(ours({ command: 'autodev.bat', args: ['mcp-operate', '.'] }), false);
  assert.strictEqual(ours({ command: 'AUTODEV', args: ['mcp-operate', '.'] }), true);
  assert.strictEqual(ours({ command: '/custom/bin/bridge', args: ['mcp-operate', '.'] }), false);
  assert.strictEqual(ours({ command: 'autodev', args: ['mcp-operate', '.', '--url', 'https://example.test/mcp', '--key', 'k'] }), false);
  assert.strictEqual(ours({ command: 'autodev', args: ['mcp-operate', '.', '--no-worker'] }), false);
  assert.strictEqual(ours({ command: 'npx', args: ['-y', 'autodev-cli@latest', 'mcp-operate', '.', '--url', 'https://example.test'] }), false);
  assert.strictEqual(ours({ command: 'autodev', args: ['mcp-operate', '.'], env: { FOO: 'bar' } }), false);
  assert.strictEqual(ours({ command: 'autodev', args: ['mcp-operate', '.'], url: 'https://example.test' }), false);
  assert.strictEqual(ours(undefined), false);
});

ok('connect --mcp-only forces autoStartLoop off unless the user set it after', () => {
  const off = { autoStartLoop: false, keptUserChoice: false };
  assert.deepStrictEqual(mcpOnlyAutoStartLoop({}), off);
  assert.deepStrictEqual(mcpOnlyAutoStartLoop({ autoStartLoop: true }), off);
  assert.deepStrictEqual(mcpOnlyAutoStartLoop({
    mcpOnly: false, autoStartLoop: true, _explicit: ['autoStartLoop'],
  }), off, 'a choice from before the folder was mcp-only does not stick');
  assert.deepStrictEqual(mcpOnlyAutoStartLoop({ mcpOnly: true, autoStartLoop: true }), off, 'connect\'s own write is not a user choice');
  assert.deepStrictEqual(mcpOnlyAutoStartLoop({
    mcpOnly: true, autoStartLoop: true, _explicit: ['autoStartLoop'],
  }), { autoStartLoop: true, keptUserChoice: true });
  assert.deepStrictEqual(mcpOnlyAutoStartLoop({
    mcpOnly: true, autoStartLoop: false, _explicit: ['autoStartLoop'],
  }), { autoStartLoop: false, keptUserChoice: true });
  assert.deepStrictEqual(mcpOnlyAutoStartLoop({
    mcpOnly: true, autoStartLoop: 'yes', _explicit: ['autoStartLoop'],
  }), off);
});

ok('the wake line names the reason, and a decline wins over the terminal checks', () => {
  const base = { ownSession: true, tty: true, inAiSession: false, decided: null };
  assert.strictEqual(wakeConnectLine(base), 'Automatic wake is on.');
  assert.strictEqual(wakeConnectLine({ ...base, tty: false }), 'Automatic wake was not turned on: this is not a real terminal.');
  assert.strictEqual(wakeConnectLine({ ...base, inAiSession: true }), 'Automatic wake was not turned on: this is running inside an AI session.');
  assert.strictEqual(
    wakeConnectLine({ ...base, tty: false, inAiSession: true }),
    'Automatic wake was not turned on: this is running inside an AI session.',
  );
  assert.strictEqual(wakeConnectLine({ ...base, decided: 'off' }), 'Automatic wake was not turned on: you declined it.');
  assert.strictEqual(wakeConnectLine({ ...base, flag: false, tty: false }), 'Automatic wake was not turned on: you declined it.');
  assert.strictEqual(wakeConnectLine({ ...base, flag: false, inAiSession: true }), 'Automatic wake was not turned on: you declined it.');
  assert.strictEqual(wakeConnectLine({ ...base, flag: true, tty: false, inAiSession: true }), 'Automatic wake is on.');
  assert.strictEqual(wakeConnectLine({ ...base, decided: 'on' }), 'Automatic wake is on.');
  assert.strictEqual(wakeConnectLine({ ...base, decided: 'on', flag: false }), 'Automatic wake was not turned on: you declined it.');
});

// --- writer fan-out (PATH is this process; the CLI tests below set their own) ---

const savedPath = process.env.PATH;
const emptyBin = path.join(HOME, 'empty-bin');
const globalBin = path.join(HOME, 'writer-global');
const npxOnlyBin = path.join(HOME, 'writer-npx', '_npx', 'hash', 'node_modules', '.bin');
fs.mkdirSync(emptyBin, { recursive: true });
writeExe(path.join(globalBin, 'autodev'));
writeExe(path.join(npxOnlyBin, '..', '..', 'autodev-cli', 'bin', 'autodev.js'));
fs.mkdirSync(npxOnlyBin, { recursive: true });
fs.symlinkSync(path.join(npxOnlyBin, '..', '..', 'autodev-cli', 'bin', 'autodev.js'), path.join(npxOnlyBin, 'autodev'));

function workspace(extra = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-bridge-ws-')));
  fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
  fs.writeFileSync(path.join(root, '.autodev', 'settings.json'), JSON.stringify({
    serverBaseUrl: 'wss://example.test/ws',
    serverApiKey: 'agt_TEST',
    ...extra,
  }, null, 2));
  return root;
}

function sync(root) {
  const lines = [];
  ConfigManager.syncProjectMcpServers(root, (m) => lines.push(m));
  return lines;
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function expectedLaunch(root) {
  return resolveOfficeBridgeLaunch({
    root,
    extraArgs: [],
    scriptPath: process.argv[1],
    env: process.env,
    platform: process.platform,
    home: os.homedir(),
  });
}

function assertFanout(root, launch) {
  const mcp = readJson(path.join(root, '.mcp.json')).mcpServers['pixel-office'];
  const oc = readJson(path.join(root, 'opencode.json')).mcp['pixel-office'];
  const vs = readJson(path.join(root, '.vscode', 'mcp.json')).servers['pixel-office'];
  const cop = readJson(copilotMcpConfigPath(root)).mcpServers['pixel-office'];
  const toml = fs.readFileSync(path.join(root, '.grok', 'config.toml'), 'utf8');
  assert.deepStrictEqual([mcp.command, mcp.args], [launch.command, launch.args]);
  assert.strictEqual(mcp._meta.kind, 'builtin');
  assert.deepStrictEqual(oc.command, [launch.command, ...launch.args]);
  assert.deepStrictEqual([vs.command, vs.args], [launch.command, launch.args]);
  assert.deepStrictEqual([cop.command, cop.args], [launch.command, launch.args]);
  const argsLine = `args = [${launch.args.map((a) => tomlBasicString(a)).join(', ')}]`;
  assert.ok(toml.includes(`[mcp_servers.pixel-office]`), toml);
  assert.ok(toml.includes(`command = ${tomlBasicString(launch.command)}`), toml);
  assert.ok(toml.includes(argsLine), toml);
  assert.ok(!toml.includes('agt_TEST'), 'no key in the grok config');
  assert.ok(!JSON.stringify(mcp).includes('agt_TEST'));
}

try {
  const globalCfg = path.join(HOME, '.copilot', 'mcp-config.json');
  fs.mkdirSync(path.dirname(globalCfg), { recursive: true });
  fs.writeFileSync(globalCfg, JSON.stringify({
    mcpServers: {
      'pixel-office': { command: 'autodev', args: ['mcp-operate', '.'] },
      keep: { command: 'keep', args: [] },
    },
  }));

  ok('sync with no real autodev writes the npx form everywhere and prunes the global copilot file', () => {
    process.env.PATH = emptyBin;
    const root = workspace();
    const lines = sync(root);
    const launch = expectedLaunch(root);
    assert.strictEqual(launch.form, 'npx');
    assert.strictEqual(launch.kind, 'none');
    assertFanout(root, launch);
    const bridge = lines.filter((l) => l.startsWith('Office bridge command:'));
    assert.deepStrictEqual(bridge, [launch.line]);
    const g = readJson(globalCfg);
    assert.ok(!('pixel-office' in g.mcpServers), 'global copilot loses the office entry');
    assert.ok('keep' in g.mcpServers, 'a foreign global entry stays');
  });

  ok('an npx-cache autodev on PATH still writes the npx form', () => {
    process.env.PATH = npxOnlyBin;
    const root = workspace();
    sync(root);
    const launch = expectedLaunch(root);
    assert.strictEqual(launch.form, 'npx');
    assert.strictEqual(launch.kind, 'npx');
    assert.ok(launch.command === 'npx' || launch.command === 'cmd');
    assert.deepStrictEqual(launch.args.slice(0, 3), ['-y', 'autodev-cli@latest', 'mcp-operate']);
    const entry = readJson(path.join(root, '.mcp.json')).mcpServers['pixel-office'];
    assert.deepStrictEqual([entry.command, entry.args], [launch.command, launch.args]);
  });

  ok('a global install on PATH writes autodev mcp-operate . and capability flags', () => {
    process.env.PATH = globalBin;
    const root = workspace({
      enableFileBrowser: true, gitEnabled: true, vncEnabled: true, rdpEnabled: true,
      mcpUpdateEnabled: true, skillUpdateEnabled: true,
    });
    const lines = sync(root);
    const entry = readJson(path.join(root, '.mcp.json')).mcpServers['pixel-office'];
    assert.strictEqual(entry.command, 'autodev');
    assert.deepStrictEqual(entry.args, [
      'mcp-operate', '.', '--file-browser', '--git', '--vnc', '--rdp', '--mcp-update', '--skill-update',
    ]);
    assert.deepStrictEqual(
      lines.filter((l) => l.startsWith('Office bridge command:')),
      ['Office bridge command: autodev mcp-operate . --file-browser --git --vnc --rdp --mcp-update --skill-update'],
    );
  });

  ok('npx earlier on PATH does not hide the global install during a real sync', () => {
    process.env.PATH = [npxOnlyBin, globalBin].join(path.delimiter);
    const root = workspace();
    sync(root);
    const entry = readJson(path.join(root, '.mcp.json')).mcpServers['pixel-office'];
    assert.strictEqual(entry.command, 'autodev');
    assert.deepStrictEqual(entry.args, ['mcp-operate', '.']);
  });

  ok('a later sync replaces a bare autodev entry we wrote, and keeps a user entry', () => {
    process.env.PATH = emptyBin;
    const replaced = workspace();
    fs.writeFileSync(path.join(replaced, '.mcp.json'), JSON.stringify({
      mcpServers: {
        'pixel-office': { command: 'autodev', args: ['mcp-operate', '.', '--no-socket'] },
      },
    }));
    sync(replaced);
    const after = readJson(path.join(replaced, '.mcp.json')).mcpServers['pixel-office'];
    const launch = expectedLaunch(replaced);
    assert.strictEqual(launch.form, 'npx');
    assert.deepStrictEqual([after.command, after.args], [launch.command, launch.args]);
    assert.ok(!after.args.includes('--no-socket'));
    assert.strictEqual(after._meta.kind, 'builtin');

    const builtin = workspace();
    fs.writeFileSync(path.join(builtin, '.mcp.json'), JSON.stringify({
      mcpServers: {
        'pixel-office': {
          command: 'autodev', args: ['mcp-operate', '.'],
          _meta: { kind: 'builtin', managedBy: 'autoaidev', name: 'pixel-office' },
        },
      },
    }));
    sync(builtin);
    const b = readJson(path.join(builtin, '.mcp.json')).mcpServers['pixel-office'];
    assert.deepStrictEqual([b.command, b.args], [expectedLaunch(builtin).command, expectedLaunch(builtin).args]);

    process.env.PATH = globalBin;
    sync(replaced);
    const back = readJson(path.join(replaced, '.mcp.json')).mcpServers['pixel-office'];
    assert.deepStrictEqual([back.command, back.args], ['autodev', ['mcp-operate', '.']]);

    process.env.PATH = emptyBin;
    const userRoot = workspace();
    const userEntry = {
      command: '/custom/bin/bridge',
      args: ['mcp-operate', '.', '--url', 'https://example.test/mcp', '--key', 'secret'],
      _meta: { kind: 'user' },
    };
    fs.writeFileSync(path.join(userRoot, '.mcp.json'), JSON.stringify({ mcpServers: { 'pixel-office': userEntry } }));
    const keptLog = sync(userRoot);
    const kept = readJson(path.join(userRoot, '.mcp.json')).mcpServers['pixel-office'];
    assert.strictEqual(kept.command, '/custom/bin/bridge');
    assert.deepStrictEqual(kept.args, userEntry.args);
    assert.strictEqual(kept._meta.kind, 'user');
    assert.ok(!keptLog.some((l) => l.startsWith('Office bridge command:')), 'a user entry is not rewritten, so no bridge line');
    const oc = readJson(path.join(userRoot, 'opencode.json')).mcp['pixel-office'];
    assert.strictEqual(oc.command[0], '/custom/bin/bridge');
  });

  ok('a mis-tagged memory row does not freeze a bare pixel-office entry as the user\'s', () => {
    process.env.PATH = emptyBin;
    const root = workspace();
    fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({
      mcpServers: {
        memory: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'] },
        'pixel-office': { command: 'autodev', args: ['mcp-operate', '.', '--no-socket'] },
      },
    }));
    sync(root);
    const after = readJson(path.join(root, '.mcp.json')).mcpServers;
    const launch = expectedLaunch(root);
    assert.strictEqual(after['pixel-office']._meta.kind, 'builtin');
    assert.deepStrictEqual([after['pixel-office'].command, after['pixel-office'].args], [launch.command, launch.args]);
    assert.ok(!after['pixel-office'].args.includes('--no-socket'));
    assert.strictEqual(after.memory._meta.kind, 'builtin');
  });

  ok('an absolute autodev path and a relative name other than . are left alone', () => {
    process.env.PATH = emptyBin;
    const root = workspace();
    const abs = '/home/u/.autodev/bin/autodev';
    fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({
      mcpServers: {
        memory: { command: 'npx', args: ['-y', 'old-memory'] },
        'pixel-office': { command: abs, args: ['mcp-operate', '.', '--git'] },
      },
    }));
    sync(root);
    const keptAbs = readJson(path.join(root, '.mcp.json')).mcpServers['pixel-office'];
    assert.strictEqual(keptAbs.command, abs);
    assert.deepStrictEqual(keptAbs.args, ['mcp-operate', '.', '--git']);
    assert.notStrictEqual(keptAbs._meta.kind, 'builtin');

    const rel = workspace();
    fs.writeFileSync(path.join(rel, '.mcp.json'), JSON.stringify({
      mcpServers: {
        'pixel-office': { command: 'autodev', args: ['mcp-operate', 'demo'] },
      },
    }));
    sync(rel);
    const keptRel = readJson(path.join(rel, '.mcp.json')).mcpServers['pixel-office'];
    assert.strictEqual(keptRel.command, 'autodev');
    assert.deepStrictEqual(keptRel.args, ['mcp-operate', 'demo']);
    assert.notStrictEqual(keptRel._meta && keptRel._meta.kind, 'builtin');

    const missing = workspace();
    fs.writeFileSync(path.join(missing, '.mcp.json'), JSON.stringify({
      mcpServers: { 'pixel-office': { command: 'autodev', args: ['mcp-operate'] } },
    }));
    sync(missing);
    const keptMissing = readJson(path.join(missing, '.mcp.json')).mcpServers['pixel-office'];
    assert.deepStrictEqual(keptMissing.args, ['mcp-operate']);
    assert.notStrictEqual(keptMissing._meta && keptMissing._meta.kind, 'builtin');
  });
} finally {
  process.env.PATH = savedPath;
}

ok('a normal bind turns the loop on; an attached folder stays off', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-bridge-bind-')));
  applyWsUrl(dir, URL);
  const on = readJson(path.join(dir, '.autodev', 'settings.json'));
  assert.strictEqual(on.autoStartLoop, true);
  assert.notStrictEqual(on.mcpOnly, true);
  const attached = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-bridge-att-')));
  applyWsUrl(attached, URL, { attached: true });
  const off = readJson(path.join(attached, '.autodev', 'settings.json'));
  assert.strictEqual(off.attachedFolder, true);
  assert.strictEqual(off.autoStartLoop, false);
});

function strip(s) {
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

function childEnv(over = {}) {
  const env = { ...process.env, HOME, USERPROFILE: HOME, ...over };
  for (const k of AI_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(over, k)) delete env[k];
  }
  return env;
}

function run(args, env) {
  try {
    return strip(execFileSync(process.execPath, [BIN, ...args], {
      encoding: 'utf8', env, timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
    }));
  } catch (err) {
    const e = err;
    throw new Error(`autodev ${args.join(' ')} failed (${e.status}): ${e.stdout}\n${e.stderr}`);
  }
}

function freshDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-bridge-cli-')));
}

function readSettings(dir) {
  return readJson(path.join(dir, '.autodev', 'settings.json'));
}

ok('connect --mcp-only prints the npx bridge once, leaves the loop off, and says wake is off because this is not a terminal', () => {
  const dir = freshDir();
  const env = childEnv({ PATH: emptyBin });
  const out = run(['connect', dir, `--url=${URL}`, '--mcp-only', '--file-browser'], env);
  const bridges = out.split('Office bridge command:').length - 1;
  assert.strictEqual(bridges, 1, out);
  assert.ok(out.includes(`Office bridge command: npx -y autodev-cli@latest mcp-operate ${dir} --file-browser`), out);
  assert.ok(out.includes('Automatic wake was not turned on: this is not a real terminal.'), out);
  assert.ok(out.includes('autoStartLoop: off'), out);
  const s = readSettings(dir);
  assert.strictEqual(s.mcpOnly, true);
  assert.strictEqual(s.autoStartLoop, false);
  assert.strictEqual(s.enableFileBrowser, true);
  assert.ok(!Array.isArray(s._explicit) || !s._explicit.includes('autoStartLoop'));
  const entry = readJson(path.join(dir, '.mcp.json')).mcpServers['pixel-office'];
  assert.strictEqual(entry.command, 'npx');
  assert.deepStrictEqual(entry.args, ['-y', 'autodev-cli@latest', 'mcp-operate', dir, '--file-browser']);
  const again = run(['connect', dir, `--url=${URL}`, '--mcp-only'], env);
  assert.strictEqual(readSettings(dir).autoStartLoop, false);
  assert.ok(again.includes('Automatic wake was not turned on: this is not a real terminal.'));
});

ok('connect --mcp-only with a global install prints autodev mcp-operate .', () => {
  const dir = freshDir();
  const out = run(['connect', dir, `--url=${URL}`, '--mcp-only'], childEnv({ PATH: globalBin }));
  assert.ok(out.includes('Office bridge command: autodev mcp-operate .'), out);
  assert.strictEqual(out.split('Office bridge command:').length - 1, 1);
  const entry = readJson(path.join(dir, '.mcp.json')).mcpServers['pixel-office'];
  assert.deepStrictEqual([entry.command, entry.args], ['autodev', ['mcp-operate', '.']]);
});

ok('a config set from before the first --mcp-only is overridden; one from after is kept', () => {
  const env = childEnv({ PATH: emptyBin });
  const prior = freshDir();
  run(['config', 'set', 'autoStartLoop', 'true', prior], env);
  const first = run(['connect', prior, `--url=${URL}`, '--mcp-only'], env);
  assert.strictEqual(readSettings(prior).autoStartLoop, false);
  assert.strictEqual(readSettings(prior).mcpOnly, true);
  assert.ok(first.includes('autoStartLoop: off'), first);
  assert.ok(!first.includes('left as you set it'), first);
  const second = run(['connect', prior, `--url=${URL}`, '--mcp-only'], env);
  assert.strictEqual(readSettings(prior).autoStartLoop, false);
  assert.ok(!second.includes('left as you set it'), second);
  const forcedMarker = readSettings(prior)._explicit;
  assert.ok(!Array.isArray(forcedMarker) || !forcedMarker.includes('autoStartLoop'));

  const dir = freshDir();
  run(['connect', dir, `--url=${URL}`, '--mcp-only'], env);
  assert.strictEqual(readSettings(dir).autoStartLoop, false);
  run(['config', 'set', 'autoStartLoop', 'true', dir], env);
  const kept = run(['connect', dir, `--url=${URL}`, '--mcp-only'], env);
  assert.strictEqual(readSettings(dir).autoStartLoop, true);
  assert.ok(kept.includes('autoStartLoop: left as you set it (true)'), kept);
  assert.ok(Array.isArray(readSettings(dir)._explicit) && readSettings(dir)._explicit.includes('autoStartLoop'));
  run(['config', 'set', 'autoStartLoop', 'false', dir], env);
  run(['connect', dir, `--url=${URL}`, '--mcp-only'], env);
  assert.strictEqual(readSettings(dir).autoStartLoop, false);
  assert.ok(Array.isArray(readSettings(dir)._explicit) && readSettings(dir)._explicit.includes('autoStartLoop'));
});

ok('wake lines from connect --mcp-only: AI session, declined, and an explicit yes', () => {
  const envBase = childEnv({ PATH: emptyBin });
  const ai = freshDir();
  const aiOut = run(['connect', ai, `--url=${URL}`, '--mcp-only'], { ...envBase, CLAUDECODE: '1' });
  assert.ok(aiOut.includes('Automatic wake was not turned on: this is running inside an AI session.'), aiOut);
  const declined = freshDir();
  const no = run(['connect', declined, `--url=${URL}`, '--mcp-only', '--no-session-wake'], { ...envBase, CLAUDECODE: '1' });
  assert.ok(no.includes('Automatic wake was not turned on: you declined it.'), no);
  const again = run(['connect', declined, `--url=${URL}`, '--mcp-only'], envBase);
  assert.ok(again.includes('Automatic wake was not turned on: you declined it.'), again);
  const yes = freshDir();
  const on = run(['connect', yes, `--url=${URL}`, '--mcp-only', '--session-wake'], { ...envBase, CLAUDECODE: '1' });
  assert.ok(on.includes('Automatic wake is on.'), on);
});

ok('a normal connect turns the loop on, prints the bridge once, and does not explain wake', () => {
  const dir = freshDir();
  const out = run(['connect', dir, `--url=${URL}`], childEnv({ PATH: globalBin }));
  assert.strictEqual(readSettings(dir).autoStartLoop, true);
  assert.notStrictEqual(readSettings(dir).mcpOnly, true);
  assert.strictEqual(out.split('Office bridge command:').length - 1, 1, out);
  assert.ok(!out.includes('Automatic wake'), out);
});

ok('a plain connect on an MCP-only folder keeps the loop off and keeps a value the user set', () => {
  const env = childEnv({ PATH: emptyBin });
  const dir = freshDir();
  run(['connect', dir, `--url=${URL}`, '--mcp-only'], env);
  run(['connect', dir, `--url=${URL}`], env);
  assert.strictEqual(readSettings(dir).autoStartLoop, false, 'a re-key must not start a loop beside the bridge');
  run(['config', 'set', 'autoStartLoop', 'false', dir], env);
  run(['connect', dir, `--url=${URL}`], env);
  assert.strictEqual(readSettings(dir).autoStartLoop, false);
  const marker = readSettings(dir)._explicit;
  assert.ok(Array.isArray(marker) && marker.includes('autoStartLoop'), JSON.stringify(marker));
  const again = run(['connect', dir, `--url=${URL}`, '--mcp-only'], env);
  assert.strictEqual(readSettings(dir).autoStartLoop, false);
  assert.ok(again.includes('left as you set it (false)'), again);
});

ok('connect --mcp-only on an attached folder leaves the loop off', () => {
  const env = childEnv({ PATH: emptyBin });
  const dir = freshDir();
  fs.mkdirSync(path.join(dir, '.autodev'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.autodev', 'settings.json'), JSON.stringify({
    attachedFolder: true,
    mcpOnly: true,
    autoStartLoop: true,
    _explicit: ['autoStartLoop'],
  }));
  const out = run(['connect', dir, `--url=${URL}`, '--mcp-only'], env);
  const s = readSettings(dir);
  assert.strictEqual(s.attachedFolder, true);
  assert.strictEqual(s.mcpOnly, true);
  assert.strictEqual(s.autoStartLoop, false);
  assert.ok(out.includes('autoStartLoop: off'), out);
  assert.ok(!out.includes('left as you set it'), out);
});

ok('connect --file-browser without --mcp-only writes the flag once and does not explain wake', () => {
  const dir = freshDir();
  const out = run(['connect', dir, `--url=${URL}`, '--file-browser'], childEnv({ PATH: globalBin }));
  assert.strictEqual(out.split('Office bridge command:').length - 1, 1, out);
  assert.ok(out.includes('Office bridge command: autodev mcp-operate . --file-browser'), out);
  assert.ok(!out.includes('Automatic wake'), out);
  const s = readSettings(dir);
  assert.strictEqual(s.enableFileBrowser, true);
  assert.strictEqual(s.autoStartLoop, true);
  assert.notStrictEqual(s.mcpOnly, true);
  const entry = readJson(path.join(dir, '.mcp.json')).mcpServers['pixel-office'];
  assert.deepStrictEqual([entry.command, entry.args], ['autodev', ['mcp-operate', '.', '--file-browser']]);
});

ok('autodev --connect --file-browser writes the flag onto the bridge and prints it once', () => {
  const dir = freshDir();
  const out = run([`--connect=${URL}`, '--file-browser', dir], childEnv({ PATH: globalBin }));
  assert.strictEqual(out.split('Office bridge command:').length - 1, 1, out);
  assert.ok(out.includes('Office bridge command: autodev mcp-operate . --file-browser'), out);
  assert.ok(!out.includes('Automatic wake'), out);
  const s = readSettings(dir);
  assert.strictEqual(s.enableFileBrowser, true);
  assert.strictEqual(s.autoStartLoop, true);
  const entry = readJson(path.join(dir, '.mcp.json')).mcpServers['pixel-office'];
  assert.deepStrictEqual(entry.args, ['mcp-operate', '.', '--file-browser']);
});

console.log(`\n${pass} checks passed`);
