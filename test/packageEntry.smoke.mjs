// Offline smoke — package entry (plan §5 item 7).
//
// Locks:
//   1. Importing the package root (`require('autodev-cli')` / `import('autodev-cli')`)
//      is side-effect free: no commander parse, no help/usage output, no exit, no
//      signal handlers, and the process exits on its own (nothing keeps it alive).
//      Run with `--help` in argv: if the CLI parser ran, it would print usage.
//   2. The root exports the SDK surface (AutoDev, harness contract constants).
//   3. `autodev-cli/harness` resolves to out/harness/client.js (explicit export,
//      not the `./*` pattern's out/harness.js).
//   4. Subpath imports keep working (`autodev-cli/taskLoop`, `autodev-cli/package.json`).
//   5. bin/autodev.js still runs the CLI (`--version`).
//   6. `autodev-cli/mcp-secrets` (the app's off-command-line MCP-secret entry) resolves and works.
//   7. `autodev-cli/mcp-doctor` (the app/extension MCP setup check) resolves and runs.
// Resolution is by package self-reference, so it tests THIS checkout's exports.
// Run: node test/packageEntry.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.join(HERE, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'));

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };
const run = (args) => spawnSync(process.execPath, args, {
  cwd: PKG_ROOT, encoding: 'utf8', timeout: 20_000,
  env: { ...process.env, NO_COLOR: '1' },
});

console.log('package entry smoke');

ok('package.json: main/types/exports point at the side-effect-free entry + ./harness', () => {
  assert.equal(pkg.main, './out/index.js');
  assert.equal(pkg.types, './out/index.d.ts');
  assert.equal(pkg.exports['.'], './out/index.js');
  assert.equal(pkg.exports['./harness'], './out/harness/client.js');
  const keys = Object.keys(pkg.exports);
  assert.ok(keys.indexOf('./harness') < keys.indexOf('./*'), './harness listed before the ./* pattern');
  assert.equal(pkg.bin.autodev, './bin/autodev.js');
  assert.ok(fs.existsSync(path.join(PKG_ROOT, 'out', 'index.d.ts')), 'types emitted');
});

ok('require(root) with --help in argv: no parser, no output, exits 0 on its own', () => {
  const script = `
    const m = require(${JSON.stringify(pkg.name)});
    process.stdout.write(JSON.stringify({
      AutoDev: typeof m.AutoDev, start: typeof m.AutoDev?.loop?.start,
      terminal: m.TERMINAL_STATES, checkRootLock: typeof m.checkRootLock,
      sigint: process.listenerCount('SIGINT'), sigterm: process.listenerCount('SIGTERM'),
    }));`;
  const r = run(['-e', script, '--', '--help']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.signal, null, 'exited on its own (no handle kept it alive)');
  assert.doesNotMatch(r.stdout + r.stderr, /Usage:|Commands:/, 'commander did not run');
  const o = JSON.parse(r.stdout);
  assert.equal(o.AutoDev, 'object');
  assert.equal(o.start, 'function');
  assert.deepEqual(o.terminal, ['succeeded', 'failed', 'cancelled']);
  assert.equal(o.checkRootLock, 'function');
  assert.equal(o.sigint, 0, 'no SIGINT handler installed by import');
  assert.equal(o.sigterm, 0, 'no SIGTERM handler installed by import');
});

ok('ESM import(root) is side-effect free too', () => {
  const r = run(['--input-type=module', '-e',
    `const m = await import(${JSON.stringify(pkg.name)}); console.log('IMPORTED', typeof m.default?.AutoDev ?? typeof m.AutoDev);`,
    '--', 'start', '--help']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^IMPORTED object/m);
  assert.doesNotMatch(r.stdout + r.stderr, /Usage:|Task loop/);
});

ok('autodev-cli/harness resolves to out/harness/client.js and loads', () => {
  const r = run(['-e', `
    const p = require.resolve(${JSON.stringify(pkg.name + '/harness')});
    const m = require(p);
    console.log(JSON.stringify({ p, terminal: m.TERMINAL_STATES }));`]);
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout);
  assert.equal(o.p, path.join(PKG_ROOT, 'out', 'harness', 'client.js'));
  assert.deepEqual(o.terminal, ['succeeded', 'failed', 'cancelled']);
});

ok('subpath imports unchanged (taskLoop, package.json)', () => {
  const r = run(['-e', `
    const t = require(${JSON.stringify(pkg.name + '/taskLoop')});
    const pj = require(${JSON.stringify(pkg.name + '/package.json')});
    console.log(typeof t.TaskLoopRunner, pj.name);`]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), `function ${pkg.name}`);
});

ok('autodev-cli/mcp-secrets: public entry adds a secret-bearing MCP server (no argv), refuses built-ins', () => {
  assert.equal(pkg.exports['./mcp-secrets'], './out/mcpSecrets.js');
  const keys = Object.keys(pkg.exports);
  assert.ok(keys.indexOf('./mcp-secrets') < keys.indexOf('./*'), './mcp-secrets listed before the ./* pattern');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-mcpsecrets-')));
  const ws = path.join(tmp, 'ws'); const home = path.join(tmp, 'home');
  fs.mkdirSync(ws, { recursive: true }); fs.mkdirSync(home, { recursive: true });
  try {
    const r = spawnSync(process.execPath, ['-e', `
      const m = require(${JSON.stringify(pkg.name + '/mcp-secrets')});
      const ws = process.env.T_WS;
      m.addProjectMcpServerFromSpec({ workspace: ws, name: 'mem2', server: { type: 'http', url: 'http://127.0.0.1:9/mcp', headers: { Authorization: 'Bearer agt_' + 'exporttest1' } } });
      let refused = '';
      try { m.addProjectMcpServer(ws, 'memory', { command: 'npx', args: [] }); } catch (e) { refused = e.name + ': ' + e.message; }
      let invalid = '';
      try { m.addProjectMcpServerFromSpec({ workspace: ws, name: 'x' }); } catch (e) { invalid = e.message; }
      console.log(JSON.stringify({ api: m.MCP_SECRETS_API, refused, invalid, p: require.resolve(${JSON.stringify(pkg.name + '/mcp-secrets')}) }));`], {
      cwd: PKG_ROOT, encoding: 'utf8', timeout: 20_000,
      env: { ...process.env, NO_COLOR: '1', HOME: home, USERPROFILE: home, T_WS: ws },
    });
    assert.equal(r.status, 0, r.stderr);
    const o = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.equal(o.api, 1);
    assert.equal(o.p, path.join(PKG_ROOT, 'out', 'mcpSecrets.js'));
    assert.match(o.refused, /^McpSecretsError: "memory" is a built-in/);
    assert.match(o.invalid, /mcp spec invalid/);
    const mcp = JSON.parse(fs.readFileSync(path.join(ws, '.mcp.json'), 'utf8')).mcpServers;
    assert.equal(mcp.mem2.url, 'http://127.0.0.1:9/mcp');
    assert.equal(mcp.mem2.headers.Authorization, 'Bearer agt_exporttest1');
    assert.equal(mcp.memory?._meta?.kind === 'user', false, 'built-in name not stored as a user entry');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

ok('autodev-cli/mcp-doctor: public entry resolves and checks a workspace', () => {
  assert.equal(pkg.exports['./mcp-doctor'], './out/mcpDoctor.js');
  const keys = Object.keys(pkg.exports);
  assert.ok(keys.indexOf('./mcp-doctor') < keys.indexOf('./*'), './mcp-doctor listed before the ./* pattern');
  assert.ok(fs.existsSync(path.join(PKG_ROOT, 'out', 'mcpDoctor.d.ts')), 'types emitted');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-mcpdoctor-entry-')));
  try {
    const r = spawnSync(process.execPath, ['-e', `
      const m = require(${JSON.stringify(pkg.name + '/mcp-doctor')});
      m.runMcpDoctor(process.env.T_WS, { versionProbe: false, probeThirdParty: false, npmCache: process.env.T_WS }).then((rep) => {
        console.log(JSON.stringify({ api: m.MCP_DOCTOR_API, status: rep.status, entries: rep.entries.length, fns: [typeof m.repairMcpDoctor, typeof m.formatMcpDoctorReport, typeof m.killMcpDoctorProbes], p: require.resolve(${JSON.stringify(pkg.name + '/mcp-doctor')}) }));
      });`], {
      cwd: PKG_ROOT, encoding: 'utf8', timeout: 20_000,
      env: { ...process.env, NO_COLOR: '1', HOME: tmp, USERPROFILE: tmp, T_WS: tmp, XDG_CACHE_HOME: tmp },
    });
    assert.equal(r.status, 0, r.stderr);
    const o = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.equal(o.api, 1);
    assert.equal(o.p, path.join(PKG_ROOT, 'out', 'mcpDoctor.js'));
    assert.equal(o.entries, 0);
    assert.deepEqual(o.fns, ['function', 'function', 'function']);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

ok('bin/autodev.js still runs the CLI (--version)', () => {
  const r = run([path.join(PKG_ROOT, 'bin', 'autodev.js'), '--version']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), pkg.version);
});

console.log(`\npackage entry smoke: ${pass} checks passed`);
