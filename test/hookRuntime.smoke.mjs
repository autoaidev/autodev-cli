// Hook commands must never run an editor or Electron binary.
// Run: node test/hookRuntime.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { makeTmp } from './_tmp.mjs';

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };

const {
  isEditorOrAppBinary,
  isUnsafeHookRuntime,
  hookCommandRuntime,
  repairWorkspaceHookRuntimes,
  resolveSafeNodeBinary,
  NO_SAFE_NODE_WARNING,
} = await import('../out/core/hookRuntime.js');
const { installHooks } = await import('../out/hooksManager.js');

const EDITORS = [
  'code',
  'code.exe',
  'code-insiders',
  'code-insiders.exe',
  'Code.exe',
  'Code - Insiders',
  'Code - Insiders.exe',
  '/usr/share/code/code',
  '/usr/share/code/code-insiders',
  '/Applications/Visual Studio Code.app/Contents/MacOS/Electron',
  '/Applications/Visual Studio Code.app/Contents/MacOS/Code',
  'Cursor.exe',
  'C:\\Users\\me\\AppData\\Local\\Programs\\cursor\\Cursor.exe',
  '/Applications/Cursor.app/Contents/MacOS/Cursor',
  'Windsurf',
  'windsurf.exe',
  '/Applications/Windsurf.app/Contents/MacOS/Windsurf',
  'VSCodium',
  'vscodium.exe',
  'codium',
  'codium.exe',
  '/Applications/VSCodium.app/Contents/MacOS/Electron',
  '/usr/bin/electron',
  'electron.exe',
  '/opt/autodev-app/autodev-app',
  '/opt/autodev-app/autodev-app.exe',
  '/Applications/AutoDev.app/Contents/MacOS/AutoDev',
  'C:\\Program Files\\AutoDev\\AutoDev.exe',
  'autodev.exe',
];

const NODE_OK = [
  '/usr/bin/node',
  '/usr/local/bin/nodejs',
  'C:\\Program Files\\nodejs\\node.exe',
  'C:\\Program Files\\nodejs\\node.cmd',
  'node',
];

console.log('hook runtime');

ok('each editor / app pattern is recognised, and node is not', () => {
  for (const p of EDITORS) {
    assert.equal(isEditorOrAppBinary(p), true, p);
    assert.equal(isUnsafeHookRuntime(p, { realpath: () => null }), true, p);
  }
  for (const p of NODE_OK) {
    assert.equal(isEditorOrAppBinary(p), false, p);
    assert.equal(isUnsafeHookRuntime(p, { realpath: () => null }), false, p);
  }
  // The CLI script is not the desktop app. It is still not a node runtime.
  assert.equal(isEditorOrAppBinary('/usr/local/bin/autodev'), false);
  assert.equal(isUnsafeHookRuntime('/bin/bash', { realpath: () => null }), true);
  assert.equal(isUnsafeHookRuntime('python3', { realpath: () => null }), true);
});

ok('detection uses basename, path shape, and realpath — not process.execPath', () => {
  assert.notEqual(process.execPath, '/usr/share/code/code');
  assert.equal(isUnsafeHookRuntime('/usr/share/code/code', { realpath: () => null }), true);
  assert.equal(isUnsafeHookRuntime(process.execPath, { realpath: () => null }), false);
  const dir = makeTmp('autodev-hook-link-');
  const editor = path.join(dir, 'code');
  fs.writeFileSync(editor, '');
  const link = path.join(dir, 'node');
  fs.symlinkSync(editor, link);
  assert.equal(isUnsafeHookRuntime(link), true, 'node symlink to an editor binary is unsafe');
  const realNode = path.join(dir, 'real-node');
  fs.writeFileSync(realNode, '');
  // Basename must be node for the safe path. A versioned file named `node`.
  const nodeFile = path.join(dir, 'node-real');
  fs.mkdirSync(nodeFile, { recursive: true });
  const nodeBin = path.join(nodeFile, 'node');
  fs.writeFileSync(nodeBin, '');
  const nodeLink = path.join(dir, 'node-link');
  fs.symlinkSync(nodeBin, nodeLink);
  assert.equal(path.basename(nodeLink), 'node-link');
  // The link's own basename is not node, so it is unsafe as a runtime token.
  // A path whose basename is node and whose real file is also named node is safe.
  assert.equal(isUnsafeHookRuntime(nodeBin), false);
});

ok('runtime token skips ELECTRON_RUN_AS_NODE and quotes', () => {
  const cmd = 'ELECTRON_RUN_AS_NODE=1 "/usr/share/code/code" "/ws/.autodev/scripts/hook-append.mjs" "/ws/.autodev/hooks-events.jsonl"';
  assert.equal(hookCommandRuntime(cmd), '/usr/share/code/code');
});

function writeJson(file, value, space) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = JSON.stringify(value, null, space) + '\n';
  fs.writeFileSync(file, text);
  return text;
}

const BAD = '"/usr/share/code/code" "/ws/.autodev/scripts/hook-append.mjs" "/ws/.autodev/hooks-events.jsonl"';
const USER = 'echo keep-this-user-hook';

ok('mixed Claude and Copilot settings: only AutoDev commands are rewritten, formatting stays', () => {
  const root = fs.realpathSync(makeTmp('autodev-hook-repair-'));
  const claude = path.join(root, '.claude', 'settings.json');
  const before = writeJson(claude, {
    theme: 'dark',
    hooks: {
      PreToolUse: [
        { matcher: 'Read', hooks: [{ type: 'command', command: USER }] },
        { __autodev_hooks__: true, matcher: '', hooks: [{ type: 'command', command: BAD }] },
      ],
      PostToolUse: [
        { __autodev_hooks__: true, matcher: '', hooks: [{ type: 'command', command: BAD }] },
      ],
    },
  }, 4);
  const copilot = path.join(root, '.github', 'copilot', 'settings.json');
  writeJson(copilot, {
    editor: { fontSize: 14 },
    hooks: {
      preToolUse: [
        { type: 'command', bash: 'echo user-copilot' },
        { type: 'command', bash: BAD, powershell: 'ELECTRON_RUN_AS_NODE=1 ' + BAD, timeoutSec: 30 },
      ],
    },
  }, 4);
  const rep = repairWorkspaceHookRuntimes(root, { fix: true, nodeBin: '/usr/bin/node' });
  const after = fs.readFileSync(claude, 'utf8');
  assert.ok(after.includes(USER), 'user hook kept');
  assert.ok(after.includes('"theme": "dark"'), 'other keys kept');
  assert.ok(after.includes('\n    "theme"'), '4-space indent kept');
  assert.ok(!after.includes('/usr/share/code/code'));
  // The command is a JSON string, so the shell quotes are escaped in the file.
  assert.ok(after.includes('/usr/bin/node'));
  assert.equal(after.split('\n').length, before.split('\n').length);
  const cop = fs.readFileSync(copilot, 'utf8');
  assert.ok(cop.includes('echo user-copilot'));
  assert.ok(cop.includes('"fontSize": 14'));
  assert.ok(!cop.includes('/usr/share/code/code'));
  assert.ok(!cop.includes('ELECTRON_RUN_AS_NODE'));
  assert.ok(cop.includes('/usr/bin/node'));
  const bak = fs.readFileSync(claude + '.autodev-hooks.bak', 'utf8');
  assert.ok(bak.includes('/usr/share/code/code'), 'backup is the original');
  const again = repairWorkspaceHookRuntimes(root, { fix: true, nodeBin: '/usr/bin/node' });
  assert.equal(fs.readFileSync(claude, 'utf8'), after, 'second run does not rewrite');
  assert.equal(fs.readFileSync(claude + '.autodev-hooks.bak', 'utf8'), bak, 'backup is not overwritten');
  assert.ok(again.files.every((f) => f.rewritten === 0 && f.removed === 0));
  assert.ok(rep.files.some((f) => f.rewritten > 0));
});

ok('a user hook that reuses the script name is not ours, with or without node', () => {
  for (const nodeBin of ['/usr/bin/node', null]) {
    const root = fs.realpathSync(makeTmp('autodev-hook-userscript-'));
    const claude = path.join(root, '.claude', 'settings.json');
    const before = writeJson(claude, {
      hooks: {
        PreToolUse: [
          { matcher: '*', hooks: [{ type: 'command', command: 'bun ./tools/hook-event.mjs' }] },
          { matcher: '*', hooks: [{ type: 'command', command: 'deno run -A ./hooks/hook-append.mjs' }] },
        ],
      },
    }, 2);
    const rep = repairWorkspaceHookRuntimes(root, { fix: true, nodeBin });
    assert.equal(fs.readFileSync(claude, 'utf8'), before, `user hooks unchanged (nodeBin=${nodeBin})`);
    assert.ok(rep.files.every((f) => f.bad === 0));
    assert.ok(!fs.existsSync(claude + '.autodev-hooks.bak'), 'no backup when nothing changed');
  }
});

ok('a Windows node path with backslashes is node, not a bad runtime', () => {
  const cmd = '"C:\\Program Files\\nodejs\\node.exe" "h:/ws/.autodev/scripts/hook-append.mjs" "h:/ws/.autodev/hooks-events.jsonl"';
  assert.equal(hookCommandRuntime(cmd), 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(isUnsafeHookRuntime(hookCommandRuntime(cmd), { realpath: () => null }), false);
});

ok('the desktop app env contract: AUTODEV_SKIP_HOOKS wins, AUTODEV_HOOK_NODE is used under Electron', () => {
  const nodeDir = path.dirname(process.execPath);
  assert.equal(resolveSafeNodeBinary({ PATH: nodeDir, AUTODEV_SKIP_HOOKS: '1' }, process.execPath, undefined), null);
  if (/^node(\.exe)?$/i.test(path.basename(process.execPath))) {
    assert.equal(resolveSafeNodeBinary({ PATH: '', AUTODEV_HOOK_NODE: process.execPath }, '/usr/share/code/code', '30.0.0'), process.execPath);
  }
  assert.equal(resolveSafeNodeBinary({ PATH: '', AUTODEV_HOOK_NODE: '/usr/share/code/code' }, '/usr/share/code/code', '30.0.0'), null);
});

ok('unparseable settings are not rewritten', () => {
  const root = fs.realpathSync(makeTmp('autodev-hook-badjson-'));
  const file = path.join(root, '.claude', 'settings.local.json');
  const text = '{ not json, "hook-append.mjs": true\n';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  const rep = repairWorkspaceHookRuntimes(root, { fix: true, nodeBin: '/usr/bin/node' });
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  assert.ok(!fs.existsSync(file + '.autodev-hooks.bak'));
  assert.ok(rep.files.some((f) => f.unparseable && f.mentionsHooks));
});

ok('with no node runtime, only the unsafe AutoDev commands are removed', () => {
  const root = fs.realpathSync(makeTmp('autodev-hook-remove-'));
  const claude = path.join(root, '.claude', 'settings.json');
  writeJson(claude, {
    theme: 'dark',
    hooks: {
      PreToolUse: [
        { matcher: 'Read', hooks: [{ type: 'command', command: USER }] },
        { __autodev_hooks__: true, matcher: '', hooks: [{ type: 'command', command: BAD }] },
      ],
    },
  }, 2);
  const rep = repairWorkspaceHookRuntimes(root, { fix: true, nodeBin: null });
  assert.equal(rep.warning, NO_SAFE_NODE_WARNING);
  const after = JSON.parse(fs.readFileSync(claude, 'utf8'));
  assert.equal(after.theme, 'dark');
  const cmds = after.hooks.PreToolUse.flatMap((g) => (g.hooks ?? []).map((h) => h.command));
  assert.deepEqual(cmds, [USER]);
  assert.ok(!JSON.stringify(after).includes('hook-append.mjs'));
  assert.ok(!JSON.stringify(after).includes('/usr/share/code/code'));
});

ok('no node under an editor host installs nothing (the Windows failure mode)', () => {
  const savedExec = process.execPath;
  const savedElectron = process.versions.electron;
  const savedPath = process.env.PATH;
  const savedPathWin = process.env.Path;
  try {
    Object.defineProperty(process, 'execPath', {
      value: 'C:\\Program Files\\Microsoft VS Code\\Code.exe',
      configurable: true,
      writable: true,
    });
    process.versions.electron = '30.0.0';
    process.env.PATH = '';
    delete process.env.Path;
    const root = fs.realpathSync(makeTmp('autodev-hook-nonode-'));
    const result = installHooks('project', root);
    assert.equal(result.installed, false);
    assert.equal(result.warning, NO_SAFE_NODE_WARNING);
    assert.ok(!fs.existsSync(path.join(root, '.claude', 'settings.json')));
    assert.ok(!fs.existsSync(path.join(root, '.github', 'copilot', 'settings.json')));
    assert.ok(!fs.existsSync(path.join(root, '.autodev', 'scripts', 'hook-append.mjs')));
  } finally {
    Object.defineProperty(process, 'execPath', { value: savedExec, configurable: true, writable: true });
    if (savedElectron === undefined) { delete process.versions.electron; }
    else { process.versions.electron = savedElectron; }
    process.env.PATH = savedPath;
    if (savedPathWin === undefined) { delete process.env.Path; }
    else { process.env.Path = savedPathWin; }
  }
});

ok('hooks doctor --fix rewrites a workspace and a second run is clean', () => {
  const root = fs.realpathSync(makeTmp('autodev-hook-doctor-'));
  const settings = path.join(root, '.claude', 'settings.json');
  writeJson(settings, {
    hooks: {
      PreToolUse: [
        { matcher: '', hooks: [{ type: 'command', command: USER }] },
        { __autodev_hooks__: true, matcher: '', hooks: [{ type: 'command', command: BAD }] },
      ],
    },
  }, 2);
  const before = fs.readFileSync(settings, 'utf8');
  const cli = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'autodev.js');
  const report = spawnSync(process.execPath, [cli, 'hooks', 'doctor', root], { encoding: 'utf8' });
  assert.equal(report.status, 1, report.stderr || report.stdout);
  assert.match(report.stdout, /\/usr\/share\/code\/code/);
  assert.equal(fs.readFileSync(settings, 'utf8'), before, 'doctor without --fix does not write');
  assert.ok(!fs.existsSync(settings + '.autodev-hooks.bak'));
  const first = spawnSync(process.execPath, [cli, 'hooks', 'doctor', '--fix', root], { encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr || first.stdout);
  const text = fs.readFileSync(settings, 'utf8');
  assert.ok(text.includes(USER));
  assert.ok(!text.includes('/usr/share/code/code'));
  assert.ok(text.includes('hook-append.mjs'));
  const second = spawnSync(process.execPath, [cli, 'hooks', 'doctor', root], { encoding: 'utf8' });
  assert.equal(second.status, 0, second.stderr || second.stdout);
  assert.match(second.stdout, /no AutoDev hook commands run a non-node program/);
});

{
  const root = fs.realpathSync(makeTmp('autodev-hook-mcpdoc-'));
  const home = fs.realpathSync(makeTmp('autodev-hook-mcpdoc-home-'));
  const settings = path.join(root, '.claude', 'settings.json');
  writeJson(settings, {
    hooks: { PreToolUse: [{ __autodev_hooks__: true, matcher: '', hooks: [{ type: 'command', command: BAD }] }] },
  }, 2);
  const before = fs.readFileSync(settings, 'utf8');
  const { runMcpDoctor } = await import('../out/mcpDoctor.js');
  const rep = await runMcpDoctor(root, {
    versionProbe: false,
    home,
    deadlineMs: 8000,
    env: { PATH: '', HOME: home, USERPROFILE: home },
  });
  const hit = (rep.findings ?? []).find((f) => /non-node program/.test(f.reason) && /hooks doctor --fix/.test(f.fix ?? ''));
  assert.ok(hit, `expected a hook-runtime finding, got ${JSON.stringify(rep.findings)}`);
  assert.equal(fs.readFileSync(settings, 'utf8'), before, 'mcp doctor does not rewrite settings');
  console.log('  ✓ mcp doctor reports a bad hook runtime and does not rewrite it');
  pass++;
}

console.log(`\n${pass} checks passed`);
