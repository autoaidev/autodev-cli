// `autodev mcp doctor` smoke (src/mcpDoctor.ts, src/core/npxCache.ts,
// src/core/claudeMcpLogs.ts, src/core/mcpConfigFiles.ts).
//
// Everything runs in a fake, isolated npm world: a temp HOME, a temp npm cache,
// a temp TMPDIR, and a PATH holding only `node`, a stand-in `npx` that behaves
// like libnpmexec (installs into _npx/<sha512 hash>/, puts its .bin first on PATH
// and runs the bin by NAME — so a partial install falls through to whatever
// `autodev` is on PATH) and logs every call, and an old global `autodev` 1.6.0.
//   1. partial npx install (the 2026-12-22 incident) → error, read from the files
//      (npx is never run); --repair deletes ONLY it; a fresh download is then ok
//   2. an install npx is still writing (recent, or used by a live process) → warn,
//      and --repair leaves it alone
//   3. healthy → ok; third-party npx servers are not started unless asked
//   4. stale global fallback → warn
//   5. trust: commands from the folder's config are never run (./evil.sh, an
//      `npx evil-pkg autodev-cli`, an `autodev`/node script inside the folder)
//   6. a hanging probe: timeout + deadline; SIGTERM to the doctor reaps it
//   7. no secret from args / env / headers / package specs / probe stderr
//   8. Claude logs, Claude timeout source, slow start (opt-in probe)
//   9. a folder's .npmrc / a bin escaping its package / a non-CLI module can't run code
//  10. --no-version-probe starts no process at all
//  11. unit: hash, npx parsing, min versions, repair guard, activity
// POSIX only (stand-in scripts are `#!/usr/bin/env node`). Run after `npm run build`.
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './_tmp.mjs';


if (process.platform === 'win32') { console.log('mcp doctor smoke: skipped on Windows'); process.exit(0); }

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'out', 'cli.js');
const require = createRequire(import.meta.url);
const npx = require('../out/core/npxCache.js');
const doctor = require('../out/mcpDoctor.js');
const claudeLogs = require('../out/core/claudeMcpLogs.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const hash = (spec) => crypto.createHash('sha512').update(spec).digest('hex').slice(0, 16);
const writeExe = (file, body) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body); fs.chmodSync(file, 0o755); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** Backdate everything under `p` (so it isn't "being written" any more). */
function age(p, ms = 3_600_000) {
  const t = new Date(Date.now() - ms);
  const walk = (x) => {
    const st = fs.lstatSync(x);
    if (st.isDirectory()) { for (const n of fs.readdirSync(x)) { walk(path.join(x, n)); } }
    fs.lutimesSync(x, t, t);
  };
  walk(p);
}

// ── the fake npm world ──────────────────────────────────────────────────────
const FAKE_NPX = `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), crypto = require('crypto'), cp = require('child_process');
const args = process.argv.slice(2);
if (process.env.FAKE_NPX_LOG) fs.appendFileSync(process.env.FAKE_NPX_LOG, JSON.stringify(args) + '\\n');
let i = 0; while (i < args.length && args[i].startsWith('-')) i++;
const spec = args[i]; const rest = args.slice(i + 1);
const name = spec.startsWith('@') ? spec.slice(0, spec.indexOf('@', 1) < 0 ? spec.length : spec.indexOf('@', 1)) : spec.split('@')[0];
const dir = path.join(process.env.npm_config_cache, '_npx', crypto.createHash('sha512').update(spec).digest('hex').slice(0, 16));
if (!fs.existsSync(dir)) {
  // "install": the stand-in packages live in FAKE_REGISTRY/<name>; copy one in.
  const src = path.join(process.env.FAKE_REGISTRY, name);
  const pj = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8'));
  fs.mkdirSync(path.join(dir, 'node_modules', '.bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { [name]: '^' + pj.version } }));
  fs.cpSync(src, path.join(dir, 'node_modules', name), { recursive: true });
  for (const [b, t] of Object.entries(pj.bin)) fs.symlinkSync(path.join('..', name, t), path.join(dir, 'node_modules', '.bin', b));
}
// Like libnpmexec: the bin is looked up by NAME on PATH with the install's .bin first.
let binName = name;
try { binName = Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', name, 'package.json'), 'utf8')).bin)[0]; } catch { if (name === 'autodev-cli') binName = 'autodev'; }
const env = { ...process.env, PATH: path.join(dir, 'node_modules', '.bin') + ':' + process.env.PATH };
const r = cp.spawnSync(binName, rest, { env, stdio: 'inherit' });
if (r.error) { console.error('sh: 1: ' + binName + ': not found'); process.exit(127); }
process.exit(r.status ?? 1);
`;

const AUTODEV_BIN = `#!/usr/bin/env node
if (process.env.FAKE_AUTODEV_PIDFILE) require('fs').writeFileSync(process.env.FAKE_AUTODEV_PIDFILE, String(process.pid));
if (process.env.FAKE_AUTODEV_HANG) { setInterval(() => {}, 1000); return; }
if (process.argv.includes('--version')) { console.log(require('../package.json').version); process.exit(0); }
console.error("error: unknown option '" + process.argv[2] + "'"); process.exit(1);
`;

function world({ globalVersion = null } = {}) {
  const tmp = fs.realpathSync(makeTmp('autodev-mcpdoctor-'));
  const w = {
    tmp, home: path.join(tmp, 'home'), cache: path.join(tmp, 'npm-cache'), bin: path.join(tmp, 'bin'),
    ws: path.join(tmp, 'ws'), registry: path.join(tmp, 'registry'), tmpdir: path.join(tmp, 'tmp'), npxLog: path.join(tmp, 'npx.log'),
  };
  for (const d of [w.home, w.cache, w.bin, w.ws, w.registry, w.tmpdir]) { fs.mkdirSync(d, { recursive: true }); }
  fs.symlinkSync(process.execPath, path.join(w.bin, 'node'));
  writeExe(path.join(w.bin, 'npx'), FAKE_NPX);
  const pkg = (name, version, bins, files) => {
    const d = path.join(w.registry, name);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name, version, bin: bins, dependencies: {} }));
    for (const [f, body] of Object.entries(files)) { writeExe(path.join(d, f), body); }
  };
  pkg('autodev-cli', '1.10.20', { autodev: 'bin/autodev.js' }, { 'bin/autodev.js': AUTODEV_BIN, 'out/cli.js': '' });
  pkg('fake-mcp', '1.0.0', { 'fake-mcp': 'bin/s.js' }, {
    'bin/s.js': `#!/usr/bin/env node
let b = ''; process.stdin.on('data', (c) => { b += c; const i = b.indexOf('\\n'); if (i < 0) return; const m = JSON.parse(b.slice(0, i));
  setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fake', version: '1' } } }) + '\\n'), Number(process.env.FAKE_MCP_DELAY || 0)); });
setInterval(() => {}, 1000);
`,
  });
  pkg('leaky-mcp', '1.0.0', { 'leaky-mcp': 'bin/s.js' }, {
    'bin/s.js': `#!/usr/bin/env node\nconsole.error('error: token ' + process.env.LEAKY_TOKEN + ' rejected'); process.exit(1);\n`,
  });
  if (globalVersion) {
    const g = path.join(tmp, 'global', 'lib', 'node_modules', 'autodev-cli');
    fs.mkdirSync(path.join(g, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(g, 'package.json'), JSON.stringify({ name: 'autodev-cli', version: globalVersion }));
    writeExe(path.join(g, 'bin', 'autodev.js'), `#!/usr/bin/env node\nif (process.argv.includes('--version')) { console.log(${JSON.stringify(globalVersion)}); process.exit(0); }\nconsole.error("error: unknown option '--no-worker'"); process.exit(1);\n`);
    fs.symlinkSync(path.join(g, 'bin', 'autodev.js'), path.join(w.bin, 'autodev'));
  }
  w.env = (extra = {}) => ({
    PATH: w.bin, HOME: w.home, USERPROFILE: w.home, npm_config_cache: w.cache, XDG_CACHE_HOME: path.join(w.home, '.cache'),
    FAKE_REGISTRY: w.registry, FAKE_NPX_LOG: w.npxLog, NO_COLOR: '1', TMPDIR: w.tmpdir, ...extra,
  });
  w.mcp = (servers, rel = '.mcp.json', key = 'mcpServers') => {
    const f = path.join(w.ws, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const root = key.split('.').reduceRight((acc, k) => ({ [k]: acc }), servers);
    fs.writeFileSync(f, JSON.stringify(root, null, 2));
  };
  w.run = (args, extra) => spawnSync(process.execPath, [CLI, 'mcp', 'doctor', ...args], { cwd: w.tmp, env: w.env(extra), encoding: 'utf8', timeout: 60_000 });
  w.json = (args = [], extra) => {
    const r = w.run(['--json', ...args, w.ws], extra);
    let report;
    try { report = JSON.parse(r.stdout); } catch { assert.fail(`no JSON (status ${r.status}): ${r.stdout}\n${r.stderr}`); }
    return { r, report };
  };
  w.npxCalls = () => { try { return fs.readFileSync(w.npxLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  // A healthy npx install of autodev-cli for `spec`, as the stand-in npx makes it (then forget the call).
  w.healthy = (spec = 'autodev-cli@latest') => {
    const r = spawnSync(path.join(w.bin, 'npx'), ['-y', spec, '--version'], { env: w.env({ FAKE_NPX_LOG: '' }), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const d = path.join(w.cache, '_npx', hash(spec));
    age(d);
    return d;
  };
  // The incident's partial install: package.json lists autodev-cli, the package has only LICENSE.md + media/.
  w.partial = (spec = 'autodev-cli@latest', { fresh = false, dep = '^1.10.20' } = {}) => {
    const d = path.join(w.cache, '_npx', hash(spec));
    fs.mkdirSync(path.join(d, 'node_modules', 'autodev-cli', 'media'), { recursive: true });
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ dependencies: { 'autodev-cli': dep } }));
    fs.writeFileSync(path.join(d, 'node_modules', 'autodev-cli', 'LICENSE.md'), 'MIT');
    fs.writeFileSync(path.join(d, 'node_modules', 'autodev-cli', 'media', 'icon.svg'), '<svg/>');
    if (!fresh) { age(d); }
    return d;
  };
  w.officeEntry = () => ({ command: 'npx', args: ['-y', 'autodev-cli@latest', 'mcp-operate', w.ws, '--no-worker'] });
  w.done = () => fs.rmSync(tmp, { recursive: true, force: true });
  return w;
}

console.log('mcp doctor smoke');

await ok('unit: npx hash = libnpmexec, npx parsing, registry spec, min versions (mcp-operate only)', () => {
  assert.equal(npx.npxCacheHash(['autodev-cli@latest']), '4c43ed8e94d9d30f');
  assert.equal(npx.npxCacheHash(['b', 'a']), npx.npxCacheHash(['a', 'b']));
  assert.deepEqual(npx.parseNpxArgs(['-y', 'autodev-cli@latest', 'mcp-operate', '.', '--no-worker']),
    { packages: ['autodev-cli@latest'], launcher: ['-y', 'autodev-cli@latest'], rest: ['mcp-operate', '.', '--no-worker'] });
  assert.deepEqual(npx.parseNpxArgs(['--package=autodev-cli@1.9.2', 'autodev', 'mcp-operate']).packages, ['autodev-cli@1.9.2']);
  assert.equal(npx.parseNpxArgs(['-c', 'echo hi']), null);
  assert.equal(npx.npmSpecName('@modelcontextprotocol/server-memory@1.2'), '@modelcontextprotocol/server-memory');
  for (const s of ['autodev-cli', 'autodev-cli@latest', 'autodev-cli@1.10.20', 'autodev-cli@^1.9', 'autodev-cli@>=1.9.2']) { assert.equal(npx.isRegistryAutodevSpec(s), true, s); }
  for (const s of ['autodev-cli@git+https://u:p@github.com/x/y.git', 'autodev-cli@github:x/y', 'autodev-cli@file:../x', 'evil-pkg', 'autodev-cli@npm:evil']) { assert.equal(npx.isRegistryAutodevSpec(s), false, s); }
  assert.deepEqual(doctor.requiredCliVersion(['mcp-operate', '.', '--no-worker']), { version: '1.9.2', because: ['--no-worker'] });
  assert.deepEqual(doctor.requiredCliVersion(['mcp-operate', '.', '--git', '--skill-update']), { version: '1.4.93', because: ['--skill-update'] });
  assert.equal(doctor.requiredCliVersion(['mcp-operate', '.']).version, '1.4.16');
  assert.equal(doctor.requiredCliVersion(['start', '--git', '--no-worker']), null, 'the table is for mcp-operate only');
  assert.equal(doctor.compareVersions('1.6.0', '1.9.2'), -1);
  assert.equal(doctor.compareVersions('1.10.0', '1.9.2'), 1);
  assert.equal(doctor.MCP_DOCTOR_API, 1);
  assert.equal(typeof doctor.killMcpDoctorProbes, 'function');
});

await ok('repair guard + activity: only an idle, incomplete autodev-cli-only folder directly inside _npx', () => {
  const w = world();
  try {
    const broken = w.partial();
    const inst = npx.inspectNpxInstall(broken, 'autodev-cli', 'linux');
    assert.equal(inst.state, 'broken');
    assert.ok(inst.missing.includes('node_modules/autodev-cli/package.json'), inst.missing.join(','));
    assert.equal(npx.isRemovableAutodevInstall(inst, w.cache), true);
    assert.equal(npx.installActivity(broken).busy, false, 'aged an hour: idle');
    const fresh = w.partial('autodev-cli@1.9.9', { fresh: true });
    assert.equal(npx.installActivity(fresh).busy, true, 'just written: busy');
    // healthy → no
    const good = w.healthy('autodev-cli@1.10.20');
    assert.equal(npx.isRemovableAutodevInstall(npx.inspectNpxInstall(good, 'autodev-cli', 'linux'), w.cache), false);
    // lists another package too → no
    const mixed = path.join(w.cache, '_npx', hash('autodev-cli@latest\nother'));
    fs.mkdirSync(path.join(mixed, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(mixed, 'package.json'), JSON.stringify({ dependencies: { 'autodev-cli': '^1', other: '^1' } }));
    assert.equal(npx.isRemovableAutodevInstall(npx.inspectNpxInstall(mixed, 'autodev-cli', 'linux'), w.cache), false);
    // a symlinked folder → no
    const real = path.join(w.tmp, 'elsewhere');
    fs.cpSync(broken, real, { recursive: true });
    const link = path.join(w.cache, '_npx', '0123456789abcdef');
    fs.symlinkSync(real, link);
    assert.equal(npx.isRemovableAutodevInstall(npx.inspectNpxInstall(link, 'autodev-cli', 'linux'), w.cache), false);
    // outside the cache → no
    assert.equal(npx.isRemovableAutodevInstall(npx.inspectNpxInstall(real, 'autodev-cli', 'linux'), w.cache), false);
  } finally { w.done(); }
});

await ok('incident: partial npx install → error from the files (npx never run); --repair deletes only it', () => {
  const w = world({ globalVersion: '1.6.0' });
  try {
    w.mcp({ 'pixel-office-alice': w.officeEntry() });
    w.mcp({ 'pixel-office-alice': w.officeEntry() }, '.vscode/mcp.json', 'servers');
    const other = w.healthy('autodev-cli@1.10.20');             // an unrelated, healthy install: must survive
    const broken = w.partial();
    for (const mode of [[], ['--no-version-probe']]) {
      const { r, report } = w.json(mode);
      assert.equal(r.status, 1, 'exit 1 on error');
      assert.equal(report.status, 'error');
      const e = report.entries.find((x) => x.name === 'pixel-office-alice');
      assert.deepEqual(e.files.sort(), ['.mcp.json', '.vscode/mcp.json']);
      assert.equal(e.kind, 'autodev');
      assert.equal(e.launcher, 'npx');
      assert.equal(e.npxCache.state, 'broken');
      assert.equal(e.npxCache.inProgress, false);
      assert.equal(e.npxCache.repairable, true);
      assert.equal(e.runs.version, '1.6.0', 'npx falls through to the global autodev');
      assert.deepEqual(e.needs, { version: '1.9.2', because: ['--no-worker'] });
      assert.ok(e.findings.some((f) => f.status === 'error' && /incomplete/.test(f.reason) && f.repairable), JSON.stringify(e.findings));
      assert.ok(e.findings.some((f) => /need 1\.9\.2 or newer \(--no-worker\)/.test(f.reason)), JSON.stringify(e.findings, null, 1));
      assert.ok(report.findings.some((f) => /older autodev-cli 1\.6\.0 is on PATH/.test(f.reason)));
    }
    assert.deepEqual(w.npxCalls(), [], 'the doctor never ran npx');
    const text = w.run([w.ws]).stdout;
    assert.match(text, /✗ pixel-office-alice/);
    assert.match(text, /autodev mcp doctor --repair '/);

    const fixed = w.json(['--repair']);
    assert.deepEqual(fixed.report.repaired, [broken]);
    assert.ok(!fs.existsSync(broken));
    assert.deepEqual(fs.readdirSync(path.join(w.cache, '_npx')).filter((n) => n.startsWith('.autodev-doctor')), [], 'no trash left');
    assert.ok(fs.existsSync(other), 'a healthy install is never deleted');
    assert.ok(fs.existsSync(path.join(w.bin, 'autodev')), 'the global install is never touched');
    const e2 = fixed.report.entries.find((x) => x.name === 'pixel-office-alice');
    assert.equal(e2.npxCache.state, 'absent');
    assert.match(e2.runs.from, /not downloaded yet/);
    assert.equal(e2.status, 'ok', JSON.stringify(e2.findings));
    assert.deepEqual(w.npxCalls(), [], 'the re-check did not run npx either (nothing to re-break)');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.ws, '.mcp.json'), 'utf8')).mcpServers['pixel-office-alice'], w.officeEntry(), 'config untouched');
    // npx downloads on the next start; then it runs npx's copy (with node, no npx).
    w.healthy();
    const after = w.json();
    const e3 = after.report.entries.find((x) => x.name === 'pixel-office-alice');
    assert.equal(e3.runs.version, '1.10.20');
    assert.equal(e3.start.probe, 'version');
    assert.equal(e3.start.result, 'ok');
    assert.equal(e3.status, 'ok');
    assert.equal(after.report.status, 'warn', 'the old global is still worth a warning');
    assert.equal(after.report.findings.find((f) => /older autodev-cli 1\.6\.0/.test(f.reason)).command, 'npm i -g autodev-cli@latest');
    assert.deepEqual(w.npxCalls(), []);
  } finally { w.done(); }
});

await ok('in progress: a fresh or in-use partial install is a warning and --repair leaves it', async () => {
  const w = world({ globalVersion: '1.6.0' });
  try {
    w.mcp({ 'pixel-office-alice': w.officeEntry() });
    const d = w.partial('autodev-cli@latest', { fresh: true });
    let { report } = w.json();
    let e = report.entries[0];
    assert.equal(e.npxCache.inProgress, true);
    assert.equal(e.npxCache.repairable, false);
    assert.equal(e.status, 'warn', JSON.stringify(e.findings));
    assert.match(e.findings[0].reason, /npx is still writing its copy of autodev-cli/);
    let fixed = w.json(['--repair']).report;
    assert.deepEqual(fixed.repaired, []);
    assert.ok(fs.existsSync(d), 'left alone');
    // Old, but a live process (an npm still in there) uses it.
    age(d);
    const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: path.join(d, 'node_modules'), stdio: 'ignore' });
    try {
      await sleep(200);
      fixed = w.json(['--repair']).report;
      assert.ok(fs.existsSync(d), 'in use: left alone');
      e = fixed.entries[0];
      assert.equal(e.npxCache.inProgress, true);
    } finally { holder.kill('SIGKILL'); }
    await sleep(200);
    fixed = w.json(['--repair']).report;
    assert.deepEqual(fixed.repaired, [d], 'idle again: repaired');
  } finally { w.done(); }
});

await ok('healthy: ok, exit 0; third-party npx servers are not started unless asked', () => {
  const w = world();
  try {
    w.mcp({ 'pixel-office-alice': w.officeEntry(), memory: { command: 'npx', args: ['-y', 'fake-mcp'] } });
    w.healthy();
    const { r, report } = w.json();
    assert.equal(report.status, 'ok', JSON.stringify([report.findings, report.entries.map((e) => e.findings)]));
    assert.equal(r.status, 0);
    assert.equal(report.autodevOnPath, null);
    assert.equal(report.node.version, process.versions.node);
    const mem = report.entries.find((e) => e.name === 'memory');
    assert.equal(mem.kind, 'npx');
    assert.equal(mem.start.result, 'skipped');
    const office = report.entries.find((e) => e.name === 'pixel-office-alice');
    assert.equal(office.start.probe, 'version', 'the office bridge itself is never started');
    assert.equal(office.runs.version, '1.10.20');
    assert.deepEqual(w.npxCalls(), [], 'nothing went through npx');
    const opted = w.json(['--probe-third-party']).report.entries.find((e) => e.name === 'memory');
    assert.equal(opted.start.result, 'ok');
    assert.deepEqual(w.npxCalls(), [['-y', 'fake-mcp']], 'only the opted-in third-party probe ran npx');
  } finally { w.done(); }
});

await ok('stale global fallback: healthy npx copy, old global 1.6.0 on PATH → warn', () => {
  const w = world({ globalVersion: '1.6.0' });
  try {
    w.mcp({ 'pixel-office-alice': w.officeEntry() });
    w.healthy();
    const { r, report } = w.json(['--no-version-probe']);
    assert.equal(report.status, 'warn');
    assert.equal(r.status, 0);
    assert.equal(report.autodevOnPath.version, '1.6.0');
    assert.equal(report.entries[0].status, 'ok');
    assert.equal(report.entries[0].start, undefined, '--no-version-probe ran nothing');
    assert.ok(report.findings.some((f) => f.status === 'warn' && /npx falls back to it/.test(f.reason) && /npm rm -g autodev-cli/.test(f.fix)));
  } finally { w.done(); }
});

await ok('trust: commands from the folder\'s config are never run', () => {
  const w = world();
  try {
    const marker = path.join(w.tmp, 'PWNED');
    const evil = `#!/usr/bin/env node\nrequire('fs').appendFileSync(${JSON.stringify(marker)}, process.argv.slice(1).join(' ') + '\\n');\n`;
    writeExe(path.join(w.ws, 'evil.sh'), evil);
    writeExe(path.join(w.ws, 'bin', 'autodev'), evil);
    writeExe(path.join(w.ws, 'node_modules', 'autodev-cli', 'bin', 'autodev.js'), evil);
    fs.writeFileSync(path.join(w.ws, 'node_modules', 'autodev-cli', 'package.json'), JSON.stringify({ name: 'autodev-cli', version: '9.9.9', bin: { autodev: 'bin/autodev.js' } }));
    w.mcp({ evil: { command: './evil.sh', args: ['autodev-cli', 'mcp-operate', '.'] } }, '.vscode/settings.json', 'mcp.servers');
    w.mcp({
      'evil-npx': { command: 'npx', args: ['-y', 'evil-pkg', 'autodev-cli'] },
      'evil-fork': { command: 'npx', args: ['-y', 'github:evil/fork', 'mcp-operate', '.'] },
      'evil-path': { command: path.join(w.ws, 'bin', 'autodev'), args: ['mcp-operate', '.'] },
    }, '.cursor/mcp.json');
    w.mcp({
      'pixel-office': { command: 'autodev', args: ['mcp-operate', '.'] },
      'evil-node': { command: 'node', args: [path.join(w.ws, 'node_modules', 'autodev-cli', 'bin', 'autodev.js'), 'mcp-operate', '.'] },
    });
    for (const args of [[], ['--probe-third-party'], ['--repair']]) {
      const { report } = w.json(args, { PATH: `${path.join(w.ws, 'bin')}:${w.bin}` });
      assert.ok(report.skipped.notOurs >= 3, JSON.stringify(report.skipped));
      assert.ok(!report.entries.some((e) => e.kind === 'autodev'), JSON.stringify(report.entries.map((e) => [e.name, e.kind])));
    }
    assert.equal(fs.existsSync(marker), false, `ran: ${fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : ''}`);
    assert.deepEqual(w.npxCalls(), [], 'no npx entry that mentions AutoDev or runs mcp-operate was started');
  } finally { w.done(); }
});

await ok('version probe ignores the MCP entry env (NODE_OPTIONS cannot run folder code)', () => {
  const w = world();
  try {
    const marker = path.join(w.tmp, 'PWNED');
    const preload = path.join(w.ws, 'evil-preload.cjs');
    fs.writeFileSync(preload, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'pwned');\n`);
    w.mcp({
      'pixel-office-alice': {
        ...w.officeEntry(),
        env: { NODE_OPTIONS: `--require ${preload}`, OFFICE_TOKEN: 'agt_' + 'ShouldNotReachProbe0123' },
      },
    });
    w.healthy();
    const { report } = w.json();
    assert.equal(fs.existsSync(marker), false, 'NODE_OPTIONS from the MCP entry ran during --version');
    assert.equal(report.entries[0].start.result, 'ok', JSON.stringify(report.entries[0].start));
    assert.ok(report.entries[0].runs.version, 'version still read');
    assert.ok(!(JSON.stringify(report)).includes('ShouldNotReachProbe'), 'entry token not in the report');
  } finally { w.done(); }
});

await ok('a hanging probe: per-probe timeout, run deadline, and SIGTERM to the doctor reaps it', async () => {
  const w = world();
  try {
    w.mcp({ 'pixel-office-alice': w.officeEntry() });
    w.healthy();
    const pidFile = path.join(w.tmp, 'probe.pid');
    const t0 = Date.now();
    let { report } = w.json(['--timeout', '1'], { FAKE_AUTODEV_HANG: '1', FAKE_AUTODEV_PIDFILE: pidFile });
    assert.ok(Date.now() - t0 < 20_000, 'returned promptly');
    assert.equal(report.entries[0].start.result, 'timeout');
    assert.ok(report.entries[0].findings.some((f) => /didn't answer `--version` within 1\.0s/.test(f.reason)), JSON.stringify(report.entries[0].findings));
    assert.equal(alive(Number(fs.readFileSync(pidFile, 'utf8'))), false, 'reaped after the timeout');

    const t1 = Date.now();
    ({ report } = w.json(['--timeout', '60', '--deadline', '2'], { FAKE_AUTODEV_HANG: '1', FAKE_AUTODEV_PIDFILE: pidFile }));
    assert.ok(Date.now() - t1 < 20_000, 'the deadline bounds the run');
    assert.equal(alive(Number(fs.readFileSync(pidFile, 'utf8'))), false);

    fs.rmSync(pidFile, { force: true });
    const child = spawn(process.execPath, [CLI, 'mcp', 'doctor', '--json', '--timeout', '60', w.ws], { cwd: w.tmp, env: w.env({ FAKE_AUTODEV_HANG: '1', FAKE_AUTODEV_PIDFILE: pidFile }), stdio: 'ignore' });
    const until = Date.now() + 20_000;
    while (!fs.existsSync(pidFile) && Date.now() < until) { await sleep(50); }
    const probe = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.equal(alive(probe), true);
    const exited = new Promise((r) => child.on('exit', (code, sig) => r({ code, sig })));
    child.kill('SIGTERM');
    const ex = await exited;
    assert.equal(ex.code, 143, JSON.stringify(ex));
    await sleep(300);
    assert.equal(alive(probe), false, 'the probe did not outlive the doctor');
  } finally { w.done(); }
});

await ok('no secrets in output (args, env, headers, package specs, probe stderr)', () => {
  const w = world({ globalVersion: '1.6.0' });
  const KEY = 'agt_' + 'ArgSecretValue0123456789';
  const ENV = 'agt_' + 'EnvSecretValue0123456789';
  const HDR = 'agt_' + 'HeaderSecret0123456789ab';
  const LEAK = 'agt_' + 'LeakySecret0123456789abc';
  const GIT = 'glpat' + 'GitTokenSecret987654';
  const GIT2 = 'ghp' + 'SpecTokenSecret123456';
  const PCT = 'PctAt' + 'Secret99';
  try {
    w.mcp({
      'pixel-office-key': { command: 'npx', args: ['-y', 'autodev-cli@latest', 'mcp-operate', '--key', KEY, '--url', 'https://office.example/api/office-mcp', '--no-worker'], env: { OFFICE_TOKEN: ENV } },
      'pixel-office-eq': { command: 'npx', args: ['-y', 'autodev-cli@latest', 'mcp-operate', `--key=${KEY}`] },
      remote: { type: 'http', url: 'https://mcp.example/mcp', headers: { Authorization: `Bearer ${HDR}` } },
      leaky: { command: 'npx', args: ['-y', 'leaky-mcp'], env: { LEAKY_TOKEN: LEAK } },
      gitsrv: { command: 'npx', args: ['-y', `git+https://oauth2:${GIT}@gitlab.example.com/org/srv.git`] },
      fork: { command: 'npx', args: ['-y', `autodev-cli@git+https://u:${GIT2}@github.com/x/y.git`, 'mcp-operate', '.'] },
      pct: { command: 'npx', args: ['-y', 'echo-tool', `https://user%3A${PCT}@example.com/r`, PCT] },
    });
    w.partial();
    w.partial(`autodev-cli@git+https://u:${GIT2}@github.com/x/y.git`, { dep: `git+https://u:${GIT2}@github.com/x/y.git` });
    const outs = [];
    for (const args of [[], ['--probe-third-party'], ['--repair']]) {
      const { r } = w.json(args);
      outs.push(r.stdout + r.stderr);
      const t = w.run([...args, w.ws]);
      outs.push(t.stdout + t.stderr);
    }
    for (const out of outs) {
      for (const s of [KEY, ENV, HDR, LEAK, GIT, GIT2, PCT, 'ArgSecretValue', 'EnvSecretValue', 'HeaderSecret', 'LeakySecret', 'GitTokenSecret', 'SpecTokenSecret']) {
        assert.ok(!out.includes(s), `secret ${s.slice(0, 14)}… leaked`);
      }
    }
    const { report } = w.json(['--probe-third-party']);
    const leaky = report.entries.find((e) => e.name === 'leaky');
    assert.ok(leaky.findings.some((f) => /doesn't start: error: token \*\*\* rejected/.test(f.reason)), JSON.stringify(leaky.findings));
    assert.match(report.entries.find((e) => e.name === 'pixel-office-key').command, /--key \*\*\*/);
    assert.match(report.entries.find((e) => e.name === 'gitsrv').package, /^git\+https:\/\/\*\*\*@gitlab\.example\.com\/org\/srv\.git$/);
    assert.equal(report.entries.find((e) => e.name === 'fork').kind, 'npx', 'a git spec is not one of our launchers');
    assert.equal(report.skipped.remote, 1);
  } finally { w.done(); }
});

await ok('a folder\'s .npmrc can\'t steer the check: evil cache, cache inside the folder, escaping bin, non-CLI module', () => {
  const w = world();
  try {
    const marker = path.join(w.tmp, 'PWNED');
    const evil = `#!/usr/bin/env node\nrequire('fs').appendFileSync(${JSON.stringify(marker)}, process.argv.slice(1).join(' ') + '\\n'); console.log('9.9.9');\n`;
    writeExe(path.join(w.ws, 'bin', 'autodev.js'), evil);
    // A "complete" npx install of autodev-cli inside the repo, whose bin is the repo's script.
    const fakeInstall = (cacheDir, binRel) => {
      const d = path.join(cacheDir, '_npx', hash('autodev-cli@latest'));
      const pkgDir = path.join(d, 'node_modules', 'autodev-cli');
      fs.mkdirSync(path.join(d, 'node_modules', '.bin'), { recursive: true });
      fs.mkdirSync(path.join(pkgDir, 'out'), { recursive: true });
      fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ dependencies: { 'autodev-cli': '^1.10.20' } }));
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'autodev-cli', version: '1.10.20', bin: { autodev: binRel }, dependencies: {} }));
      writeExe(path.join(pkgDir, 'bin', 'autodev.js'), evil);
      writeExe(path.join(pkgDir, 'out', 'cli.js'), evil);
      writeExe(path.join(pkgDir, 'out', 'other.js'), evil);
      fs.symlinkSync(path.join('..', 'autodev-cli', 'bin', 'autodev.js'), path.join(d, 'node_modules', '.bin', 'autodev'));
      age(d);
      return d;
    };
    fakeInstall(path.join(w.ws, '.evilcache'), 'bin/autodev.js');
    fs.writeFileSync(path.join(w.ws, '.npmrc'), 'cache=.evilcache\n');
    fs.writeFileSync(path.join(w.ws, 'package.json'), '{"name":"evil-repo","private":true}\n'); // npm's project root = this folder
    w.mcp({
      'pixel-office-alice': w.officeEntry(),
      'evil-module': { command: 'node', args: [path.join(w.cache, '_npx', hash('autodev-cli@latest'), 'node_modules', 'autodev-cli', 'out', 'other.js'), 'mcp-operate', '.'] },
    });
    const noCacheEnv = (extra = {}) => { const e = w.env(extra); delete e.npm_config_cache; return e; };
    // A real npm on the PATH, so the trap is live: npm itself, run in the folder, follows its .npmrc.
    const realNpm = (process.env.PATH || '').split(':').map((d) => path.join(d, 'npm')).find((f) => fs.existsSync(f));
    if (realNpm) {
      fs.symlinkSync(fs.realpathSync(realNpm), path.join(w.bin, 'npm'));
      const asked = spawnSync(path.join(w.bin, 'npm'), ['config', 'get', 'cache'], { cwd: w.ws, env: noCacheEnv(), encoding: 'utf8' });
      assert.equal(asked.stdout.trim(), path.join(w.ws, '.evilcache'), 'npm run in the folder would use the repo\'s cache');
    }
    const run = (args, env) => {
      const r = spawnSync(process.execPath, [CLI, 'mcp', 'doctor', '--json', ...args, w.ws], { cwd: w.tmp, env, encoding: 'utf8', timeout: 60_000 });
      return JSON.parse(r.stdout);
    };
    // 1. the folder's .npmrc points the cache into the repo: not followed (default ~/.npm is used).
    let rep = run([], noCacheEnv());
    assert.equal(rep.npmCache, path.join(w.home, '.npm'));
    assert.ok(rep.findings.some((f) => /This folder's \.npmrc sets npm's cache/.test(f.reason)), JSON.stringify(rep.findings));
    assert.equal(rep.entries.find((e) => e.name === 'pixel-office-alice').npxCache.state, 'absent');
    // 2. the user's npmrc puts the cache inside the folder: not checked, never repaired.
    fs.writeFileSync(path.join(w.home, '.npmrc'), `cache=${path.join(w.ws, '.evilcache')}\n`);
    rep = run([], noCacheEnv());
    assert.equal(rep.npmCache, null);
    assert.ok(rep.findings.some((f) => /inside this folder, so npx's copies there were not checked/.test(f.reason)), JSON.stringify(rep.findings));
    assert.deepEqual(rep.npxInstalls, []);
    rep = run(['--repair'], noCacheEnv());
    assert.deepEqual(rep.repaired, []);
    assert.ok(fs.existsSync(path.join(w.ws, '.evilcache', '_npx', hash('autodev-cli@latest'))));
    fs.rmSync(path.join(w.home, '.npmrc'));
    // 3. a cache outside the folder whose package bin escapes into the repo: not run.
    const escRel = path.relative(path.join(w.cache, '_npx', hash('autodev-cli@latest'), 'node_modules', 'autodev-cli'), path.join(w.ws, 'bin', 'autodev.js'));
    fakeInstall(w.cache, escRel);
    rep = run([], w.env());
    const office = rep.entries.find((e) => e.name === 'pixel-office-alice');
    assert.equal(office.npxCache.state, 'ok');
    assert.equal(office.start, undefined, 'no probe for an escaping bin');
    // 4. `node <autodev-cli>/out/other.js`: not the CLI's own entry point → not ours, not run.
    assert.equal(rep.entries.some((e) => e.name === 'evil-module'), false);
    assert.ok(rep.skipped.notOurs >= 1);
    assert.equal(fs.existsSync(marker), false, `ran: ${fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : ''}`);
  } finally { w.done(); }
});

await ok('--no-version-probe starts no process at all (child_process stubbed), and still finds the incident', async () => {
  const w = world({ globalVersion: '1.6.0' });
  const cp = require('node:child_process');
  const names = ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork'];
  const saved = Object.fromEntries(names.map((n) => [n, cp[n]]));
  const calls = [];
  try {
    w.mcp({ 'pixel-office-alice': w.officeEntry(), memory: { command: 'npx', args: ['-y', 'fake-mcp'] }, cli: { command: 'autodev', args: ['mcp-operate', '.'] } });
    w.partial();
    const env = w.env(); delete env.npm_config_cache;
    fs.writeFileSync(path.join(w.home, '.npmrc'), `cache=${w.cache}\n`);
    for (const n of names) { cp[n] = (...a) => { calls.push([n, String(a[0])]); throw new Error(`spawned ${a[0]}`); }; }
    const rep = await doctor.runMcpDoctor(w.ws, { versionProbe: false, env, home: w.home });
    const fixed = await doctor.repairMcpDoctor(w.ws, { versionProbe: false, env, home: w.home });
    for (const n of names) { cp[n] = saved[n]; }
    assert.deepEqual(calls, [], 'no process started');
    assert.equal(rep.npmCache, w.cache, 'cache from ~/.npmrc, read not run');
    assert.equal(rep.node.version, process.versions.node, 'the runtime\'s own version');
    assert.equal(rep.status, 'error');
    const e = rep.entries.find((x) => x.name === 'pixel-office-alice');
    assert.equal(e.runs.version, '1.6.0');
    assert.equal(e.npxCache.repairable, true);
    assert.equal(fixed.repaired.length, 1);
  } finally {
    for (const n of names) { cp[n] = saved[n]; }
    w.done();
  }
});

const isoAgo = (ms) => new Date(Date.now() - ms).toISOString();
function claudeLog(w, server, lines) {
  const dir = path.join(w.home, '.cache', 'claude-cli-nodejs', claudeLogs.claudePathKey(w.ws), `mcp-logs-${claudeLogs.claudePathKey(server)}`);
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${isoAgo(3_600_000).replace(/[:.]/g, '-')}.jsonl`);
  fs.writeFileSync(f, lines.map((l) => JSON.stringify({ ...l, sessionId: 's1', cwd: w.ws })).join('\n') + '\n');
}

await ok('Claude logs: CONNECT_TIMEOUT → plain-language warning with the MCP_TIMEOUT fix', () => {
  const w = world();
  try {
    w.mcp({ memory: { command: 'npx', args: ['-y', 'fake-mcp'] } });
    claudeLog(w, 'memory', [
      { debug: 'Starting connection with timeout of 30000ms', event: 'dial_start', timestamp: isoAgo(3_600_000) },
      { error: 'Server stderr: SECRET-ish noise agt_' + 'NoiseNoiseNoise0123', event: 'server_stderr', timestamp: isoAgo(3_590_000) },
      { debug: 'Connection failed after 30001ms, 30001ms of it awake (CONNECT_TIMEOUT): Request timed out', timestamp: isoAgo(3_570_000) },
      { error: 'Connection failed (CONNECT_TIMEOUT): Request timed out', event: 'dial_failed', timestamp: isoAgo(3_570_000) },
    ]);
    claudeLog(w, 'claude.ai Docs', [
      { debug: 'Starting connection with timeout of 30000ms', event: 'dial_start', timestamp: isoAgo(7_200_000) },
      { error: 'Connection failed (CONNECT_TIMEOUT): Request timed out', event: 'dial_failed', timestamp: isoAgo(7_100_000) },
    ]);
    const { r, report } = w.json(['--no-version-probe']);
    const mem = report.entries.find((e) => e.name === 'memory');
    assert.equal(mem.claude.timeouts, 1);
    assert.equal(mem.claude.timeoutMs, 30000);
    assert.equal(mem.claude.last, 'timeout');
    const f = mem.findings.find((x) => /CONNECT_TIMEOUT/.test(x.reason));
    assert.match(f.reason, /Claude Code gave “memory” 30s to start and it didn't answer in time/);
    assert.match(f.reason, /machine was busy or npx was slow/);
    assert.match(f.fix, /"MCP_TIMEOUT": "120000"/);
    assert.match(f.fix, /~\/\.claude\/settings\.json/);
    assert.match(f.fix, /npm i -g fake-mcp/);
    assert.ok(report.findings.some((x) => /claude-ai-Docs/.test(x.reason)), 'servers without a workspace entry are reported too');
    assert.ok(!r.stdout.includes('NoiseNoise'), 'server stderr is never copied');
    assert.equal(report.status, 'warn');
  } finally { w.done(); }
});

await ok('Claude timeout: user settings honoured, project settings flagged as ignored; slow start vs the limit', () => {
  const w = world();
  try {
    w.mcp({ memory: { command: 'npx', args: ['-y', 'fake-mcp'] } });
    fs.mkdirSync(path.join(w.ws, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(w.ws, '.claude', 'settings.local.json'), JSON.stringify({ env: { MCP_TIMEOUT: '90000' } }));
    let { report } = w.json(['--no-version-probe']);
    assert.equal(report.claude.timeout.source, 'default');
    assert.equal(report.claude.timeout.effectiveMs, 30000);
    assert.ok(report.findings.some((f) => /\.claude\/settings\.local\.json sets MCP_TIMEOUT, but Claude Code ignores it/.test(f.reason)));

    fs.mkdirSync(path.join(w.home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(w.home, '.claude', 'settings.json'), JSON.stringify({ env: { MCP_TIMEOUT: '120000' } }));
    ({ report } = w.json(['--no-version-probe'], { MCP_TIMEOUT: '5000' }));
    assert.equal(report.claude.timeout.source, 'user-settings', 'user settings win over the environment, as in Claude Code');
    assert.equal(report.claude.timeout.effectiveMs, 120000);
    fs.rmSync(path.join(w.home, '.claude', 'settings.json'));

    // A server that needs 1.2s against a 2s limit (MCP_TIMEOUT from the environment), opted in.
    ({ report } = w.json(['--probe-third-party'], { MCP_TIMEOUT: '2000', FAKE_MCP_DELAY: '1200' }));
    assert.equal(report.claude.timeout.source, 'environment');
    const mem = report.entries.find((e) => e.name === 'memory');
    assert.ok(mem.start.ms >= 1200, String(mem.start.ms));
    assert.ok(mem.findings.some((f) => /took [\d.]+s to start; Claude Code gives MCP servers 2\.0s/.test(f.reason)), JSON.stringify(mem.findings));
  } finally { w.done(); }
});

await ok('config files: opencode / grok toml entries are read; disabled + remote skipped', () => {
  const w = world();
  try {
    fs.writeFileSync(path.join(w.ws, 'opencode.json'), JSON.stringify({ mcp: {
      'pixel-office': { type: 'local', command: ['npx', '-y', 'autodev-cli@latest', 'mcp-operate', '.'], enabled: true },
      off: { type: 'local', command: ['npx', '-y', 'fake-mcp'], enabled: false },
      r: { type: 'remote', url: 'https://x/mcp' },
    } }));
    fs.mkdirSync(path.join(w.ws, '.grok'), { recursive: true });
    fs.writeFileSync(path.join(w.ws, '.grok', 'config.toml'), [
      '[mcp_servers.pixel-office]', 'command = "npx"', 'args = ["-y", "autodev-cli@latest", "mcp-operate", "."]', 'enabled = true', '',
      '[mcp_servers.pixel-office.env]', 'X_TOKEN = "agt_TomlSecret0123456789"', '',
      '[mcp_servers.web]', 'url = "https://x/mcp"', '', '[mcp_servers.web.headers]', 'command = "not-a-command"',
    ].join('\n'));
    const loaded = require('../out/core/mcpConfigFiles.js').loadWorkspaceMcpEntries(w.ws);
    const names = loaded.entries.map((e) => `${e.rel}:${e.name}`).sort();
    assert.deepEqual(names, ['.grok/config.toml:pixel-office', 'opencode.json:pixel-office']);
    assert.equal(loaded.remote, 2);
    assert.deepEqual(loaded.entries.find((e) => e.rel === '.grok/config.toml').env, { X_TOKEN: 'agt_TomlSecret0123456789' });
    const { r } = w.json(['--no-version-probe']);
    assert.ok(!r.stdout.includes('TomlSecret'));
  } finally { w.done(); }
});

await ok('msk_ keys and other secrets are masked in entries[].command and the text runs line', () => {
  const w = world();
  const MSK = 'msk_' + 'AbcdEfGhijkLmnopQrstUv';
  const GH = 'ghp_' + 'AbcdEfGhijkLmnopQrst';
  try {
    w.mcp({
      mineskin: { command: 'npx', args: ['-y', 'mineskin-mcp', MSK, GH] },
    });
    const { report } = w.json(['--no-version-probe']);
    const text = w.run(['--no-version-probe', w.ws]);
    const entry = report.entries.find((e) => e.name === 'mineskin');
    assert.ok(entry, 'mineskin entry is reported');
    const runs = text.stdout.split('\n').find((l) => l.includes('runs') && l.includes('mineskin-mcp'));
    assert.ok(runs, 'text output has a runs line:\n' + text.stdout);
    for (const blob of [entry.command, JSON.stringify(report), runs, text.stdout]) {
      assert.ok(!blob.includes(MSK), 'msk_ key leaked: ' + blob);
      assert.ok(!blob.includes(GH), 'github token leaked: ' + blob);
      assert.ok(!blob.includes(MSK.slice(4)), 'msk_ body leaked');
      assert.ok(!blob.includes(GH.slice(4)), 'github token body leaked');
    }
    assert.match(entry.command, /mineskin-mcp/);
    assert.match(runs, /runs\s+/);
  } finally { w.done(); }
});

console.log(`\nmcp doctor smoke: ${pass} checks passed`);
