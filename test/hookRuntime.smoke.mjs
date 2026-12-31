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
  nodeCandidatePaths,
  clearNodeProbeCache,
  verifyNodeBinary,
  NO_SAFE_NODE_WARNING,
} = await import('../out/core/hookRuntime.js');
const { installHooks, areClaudeHooksInstalled, areCopilotHooksInstalled } = await import('../out/hooksManager.js');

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
  // A pin that is not node is ignored. With no PATH and no well-known install,
  // the result is null — not the editor. A real node in a common location is
  // used instead of failing closed.
  const home = fs.realpathSync(makeTmp('autodev-hook-pin-'));
  const sys = fs.realpathSync(makeTmp('autodev-hook-pin-sys-'));
  const env = { PATH: '', HOME: home, USERPROFILE: home, AUTODEV_HOOK_NODE: '/usr/share/code/code' };
  const search = { home, systemRoot: sys };
  assert.equal(resolveSafeNodeBinary(env, '/usr/share/code/code', '30.0.0', search), null);
  writeNodeShim(path.join(sys, 'usr/local/bin/node'));
  clearNodeProbeCache();
  assert.equal(
    resolveSafeNodeBinary(env, '/usr/share/code/code', '30.0.0', search),
    path.join(sys, 'usr/local/bin/node'),
  );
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

ok('an editor host never bakes the editor into hooks', () => {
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
    const texts = ['.claude/settings.json', '.github/copilot/settings.json']
      .map((rel) => path.join(root, rel))
      .filter((f) => fs.existsSync(f))
      .map((f) => fs.readFileSync(f, 'utf8'))
      .join('\n');
    assert.ok(!texts.includes('Code.exe'), texts);
    assert.ok(!texts.includes('ELECTRON_RUN_AS_NODE'), texts);
    if (!result.installed) {
      assert.equal(result.warning, NO_SAFE_NODE_WARNING);
      assert.equal(texts, '');
      assert.ok(!fs.existsSync(path.join(root, '.autodev', 'scripts', 'hook-append.mjs')));
    } else {
      // A machine with Node in a well-known location (not on PATH) may install.
      assert.match(texts, /node/i);
    }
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

function writeNodeShim(file, { electron = false, logFile = null } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const logLine = logFile ? `printf '%s\\n' "$1" >> ${JSON.stringify(logFile)}\n` : '';
  const id = electron ? 'echo 28.0.0' : 'printf "\\n"';
  const body = `#!/bin/sh\n${logLine}if [ "$1" = "--version" ]; then echo v22.14.0; exit 0; fi\nif [ "$1" = "-p" ]; then ${id}; exit 0; fi\nexit 1\n`;
  fs.writeFileSync(file, body, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

ok('node is found in Homebrew, nvm (newest), Volta, fnm, and asdf when PATH is empty', () => {
  clearNodeProbeCache();
  const cases = [
    {
      name: 'homebrew',
      place: (home, sys) => path.join(sys, 'opt/homebrew/bin/node'),
    },
    {
      name: 'nvm-newest',
      place: (home) => path.join(home, '.nvm/versions/node/v22.14.0/bin/node'),
      prep: (home) => {
        fs.mkdirSync(path.join(home, '.nvm/versions/node/v9.0.0/bin'), { recursive: true });
        fs.mkdirSync(path.join(home, '.nvm/versions/node/v10.0.0/bin'), { recursive: true });
        writeNodeShim(path.join(home, '.nvm/versions/node/v10.0.0/bin/node'));
        writeNodeShim(path.join(home, '.nvm/versions/node/v18.20.0/bin/node'));
      },
    },
    {
      name: 'volta',
      place: (home) => path.join(home, '.volta/bin/node'),
    },
    {
      name: 'fnm',
      place: (home) => path.join(home, '.fnm/aliases/default/bin/node'),
    },
    {
      name: 'asdf',
      place: (home) => path.join(home, '.asdf/shims/node'),
    },
    {
      name: 'usr-bin',
      place: (_home, sys) => path.join(sys, 'usr/bin/node'),
    },
  ];
  for (const c of cases) {
    const home = fs.realpathSync(makeTmp(`autodev-node-${c.name}-`));
    const sys = fs.realpathSync(makeTmp(`autodev-node-${c.name}-sys-`));
    if (c.prep) { c.prep(home); }
    const bin = c.place(home, sys);
    writeNodeShim(bin);
    clearNodeProbeCache();
    const found = resolveSafeNodeBinary({ PATH: '', HOME: home, USERPROFILE: home }, '/usr/share/code/code', '30.0.0', { home, systemRoot: sys });
    assert.equal(found, bin, c.name);
  }
});

ok('nvm version order is numeric, newest first, and windows install paths are listed', () => {
  const home = fs.realpathSync(makeTmp('autodev-node-order-'));
  for (const v of ['v9.0.0', 'v10.0.0', 'v20.9.0', 'v20.10.0']) {
    fs.mkdirSync(path.join(home, '.nvm/versions/node', v, 'bin'), { recursive: true });
  }
  const listed = nodeCandidatePaths({ PATH: '', HOME: home, USERPROFILE: home }, { home, systemRoot: '/no-such-root', platform: 'linux' });
  const nvm = listed.filter((p) => p.includes(`${path.sep}.nvm${path.sep}`));
  assert.deepEqual(nvm.map((p) => p.split(path.sep).slice(-3, -2)[0]), ['v20.10.0', 'v20.9.0', 'v10.0.0', 'v9.0.0']);
  const win = nodeCandidatePaths({
    PATH: '',
    ProgramFiles: 'C:\\Program Files',
    LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
    NVM_SYMLINK: 'C:\\nvm\\symlink',
    HOME: 'C:\\Users\\me',
  }, { platform: 'win32', home: 'C:\\Users\\me', systemRoot: '/no-such-root' });
  const norm = win.map((p) => p.replace(/\\/g, '/').toLowerCase());
  assert.ok(norm.some((p) => p.endsWith('/program files/nodejs/node.exe')), norm.join('\n'));
  assert.ok(norm.some((p) => p.endsWith('/appdata/local/programs/nodejs/node.exe')), norm.join('\n'));
  assert.ok(norm.some((p) => p.endsWith('/nvm/symlink/node.exe')), norm.join('\n'));
});

ok('a broken newest nvm install is skipped for an older real node', () => {
  clearNodeProbeCache();
  const home = fs.realpathSync(makeTmp('autodev-node-nvm-skip-'));
  const sys = fs.realpathSync(makeTmp('autodev-node-nvm-skip-sys-'));
  writeNodeShim(path.join(home, '.nvm/versions/node/v22.14.0/bin/node'), { electron: true });
  const older = path.join(home, '.nvm/versions/node/v20.11.0/bin/node');
  writeNodeShim(older);
  const found = resolveSafeNodeBinary(
    { PATH: '', HOME: home, USERPROFILE: home },
    '/usr/share/code/code',
    '30.0.0',
    { home, systemRoot: sys },
  );
  assert.equal(found, older);
});

ok('an Electron binary named node is skipped, and a PATH node wins over Homebrew', () => {
  clearNodeProbeCache();
  const home = fs.realpathSync(makeTmp('autodev-node-elec-'));
  const sys = fs.realpathSync(makeTmp('autodev-node-elec-sys-'));
  const pathDir = fs.realpathSync(makeTmp('autodev-node-elec-path-'));
  writeNodeShim(path.join(pathDir, 'node'), { electron: true });
  const brew = path.join(sys, 'opt/homebrew/bin/node');
  writeNodeShim(brew);
  const found = resolveSafeNodeBinary({ PATH: pathDir, HOME: home, USERPROFILE: home }, '/usr/share/code/code', '30.0.0', { home, systemRoot: sys });
  assert.equal(found, brew);
  const goodDir = fs.realpathSync(makeTmp('autodev-node-pathwin-'));
  writeNodeShim(path.join(goodDir, 'node'));
  clearNodeProbeCache();
  const preferPath = resolveSafeNodeBinary({ PATH: goodDir, HOME: home, USERPROFILE: home }, '/usr/share/code/code', '30.0.0', { home, systemRoot: sys });
  assert.equal(preferPath, path.join(goodDir, 'node'));
});

ok('a real Electron named node is rejected at once, and a hung node cannot block past the timeout', () => {
  clearNodeProbeCache();
  const dir = fs.realpathSync(makeTmp('autodev-node-hang-'));
  // Electron without ELECTRON_RUN_AS_NODE: --version prints its own vX.Y.Z and
  // `-p` would open a window (here: hang). With the flag it runs as node.
  const elec = path.join(dir, 'elec', 'node');
  fs.mkdirSync(path.dirname(elec), { recursive: true });
  fs.writeFileSync(elec, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo v31.2.0; exit 0; fi\nif [ "$ELECTRON_RUN_AS_NODE" = "1" ]; then echo 31.2.0; exit 0; fi\nexec sleep 30\n', { mode: 0o755 });
  let t = Date.now();
  assert.equal(verifyNodeBinary(elec), false);
  assert.ok(Date.now() - t < 1500, `Electron answered as itself instead of timing out (${Date.now() - t} ms)`);
  // A binary that ignores SIGTERM: spawnSync would wait for it forever.
  const hung = path.join(dir, 'hung', 'node');
  fs.mkdirSync(path.dirname(hung), { recursive: true });
  fs.writeFileSync(hung, '#!/bin/sh\ntrap "" TERM\nsleep 30\n', { mode: 0o755 });
  t = Date.now();
  assert.equal(verifyNodeBinary(hung), false);
  assert.ok(Date.now() - t < 6000, `the probe timeout holds (${Date.now() - t} ms)`);
});

ok('a node --version probe is cached', () => {
  clearNodeProbeCache();
  const home = fs.realpathSync(makeTmp('autodev-node-cache-'));
  const sys = fs.realpathSync(makeTmp('autodev-node-cache-sys-'));
  const logFile = path.join(home, 'probes.log');
  const bin = path.join(sys, 'usr/local/bin/node');
  writeNodeShim(bin, { logFile });
  const env = { PATH: '', HOME: home, USERPROFILE: home };
  const a = resolveSafeNodeBinary(env, '/usr/share/code/code', '30.0.0', { home, systemRoot: sys });
  const b = resolveSafeNodeBinary(env, '/usr/share/code/code', '30.0.0', { home, systemRoot: sys });
  assert.equal(a, bin);
  assert.equal(b, bin);
  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
  assert.deepEqual(lines, ['--version', '-p'], `probe ran once, got ${lines.join(',')}`);
});

ok('no well-known node means hooks stay uninstalled under an editor host', () => {
  clearNodeProbeCache();
  const home = fs.realpathSync(makeTmp('autodev-node-none-'));
  const sys = fs.realpathSync(makeTmp('autodev-node-none-sys-'));
  assert.equal(resolveSafeNodeBinary({ PATH: '', HOME: home, USERPROFILE: home }, '/usr/share/code/code', '30.0.0', { home, systemRoot: sys }), null);
});

ok('the hooks backup is refreshed when the file changed since the last backup', () => {
  const root = fs.realpathSync(makeTmp('autodev-hook-bak-'));
  const claude = path.join(root, '.claude', 'settings.json');
  writeJson(claude, {
    hooks: { PreToolUse: [{ __autodev_hooks__: true, matcher: '', hooks: [{ type: 'command', command: BAD }] }] },
  }, 2);
  repairWorkspaceHookRuntimes(root, { fix: true, nodeBin: '/usr/bin/node' });
  const bak = claude + '.autodev-hooks.bak';
  const firstBak = fs.readFileSync(bak, 'utf8');
  assert.ok(firstBak.includes('/usr/share/code/code'));
  const editedCmd = '"/usr/share/code/code" "/ws/.autodev/scripts/hook-append.mjs" "/ws/.autodev/hooks-events.jsonl" --touched';
  writeJson(claude, {
    theme: 'kept-edit',
    hooks: { PreToolUse: [{ __autodev_hooks__: true, matcher: '', hooks: [{ type: 'command', command: editedCmd }] }] },
  }, 2);
  const beforeRepair = fs.readFileSync(claude, 'utf8');
  repairWorkspaceHookRuntimes(root, { fix: true, nodeBin: '/usr/bin/node' });
  assert.equal(fs.readFileSync(bak, 'utf8'), beforeRepair, 'backup is the file as it was just before this rewrite');
  assert.ok(fs.readFileSync(bak, 'utf8').includes('kept-edit'));
  assert.notEqual(fs.readFileSync(bak, 'utf8'), firstBak);
  const after = fs.readFileSync(claude, 'utf8');
  assert.ok(after.includes('/usr/bin/node'));
  assert.ok(after.includes('kept-edit'));
  assert.ok(!after.includes('/usr/share/code/code'));
});

ok('areClaudeHooksInstalled and areCopilotHooksInstalled do not write', () => {
  const root = fs.realpathSync(makeTmp('autodev-hook-nowrite-'));
  const claude = path.join(root, '.claude', 'settings.json');
  const copilot = path.join(root, '.github', 'copilot', 'settings.json');
  const script = path.join(root, '.autodev', 'scripts', 'hook-append.mjs');
  writeJson(claude, {
    hooks: {
      PostToolBatch: [{ __autodev_hooks__: true, matcher: '', hooks: [{ type: 'command', command: 'echo obsolete' }] }],
      PreToolUse: [{ __autodev_hooks__: true, matcher: '', hooks: [{ type: 'command', command: BAD }] }],
    },
  }, 2);
  writeJson(copilot, {
    hooks: { preToolUse: [{ type: 'command', bash: BAD, powershell: BAD, timeoutSec: 30 }] },
  }, 2);
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, '// stale hook script\n');
  const snap = (file) => fs.readFileSync(file);
  const before = [claude, copilot, script].map(snap);
  assert.equal(areClaudeHooksInstalled(root), false);
  assert.equal(areCopilotHooksInstalled(root), false);
  const after = [claude, copilot, script].map(snap);
  assert.deepEqual(after.map((b) => b.toString('utf8')), before.map((b) => b.toString('utf8')));
  assert.ok(!fs.existsSync(claude + '.autodev-hooks.bak'));
  assert.ok(!fs.existsSync(copilot + '.autodev-hooks.bak'));
  const bare = fs.realpathSync(makeTmp('autodev-hook-nowrite-bare-'));
  assert.equal(areClaudeHooksInstalled(bare), false);
  assert.equal(areCopilotHooksInstalled(bare), false);
  assert.deepEqual(fs.readdirSync(bare), []);
});

console.log(`\n${pass} checks passed`);
