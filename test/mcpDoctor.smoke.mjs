// `autodev mcp doctor` smoke (src/mcpDoctor.ts, src/core/npxCache.ts,
// src/core/claudeMcpLogs.ts, src/core/mcpConfigFiles.ts).
//
// Reproduces the 2026-12-22 incident with a fake npm world: a temp HOME, a temp
// npm cache, and a PATH holding only `node`, a stand-in `npx` that behaves like
// libnpmexec (installs into _npx/<sha512 hash>/, puts its .bin first on PATH and
// runs the bin by NAME — so a partial install falls through to whatever `autodev`
// is on PATH), and an old global `autodev` 1.6.0.
//   1. partial npx install of autodev-cli → error, runs 1.6.0 (needs 1.9.2 for
//      --no-worker); --repair deletes ONLY that folder, the re-check is clean
//   2. healthy npx install, no global → ok, exit 0
//   3. healthy npx install + global 1.6.0 → warn about the stale global fallback
//   4. a launcher that never answers → timeout finding, the doctor returns, the
//      probe's process is gone
//   5. no secret from args / env / headers / probe output reaches JSON or text
//   6. Claude logs: CONNECT_TIMEOUT reported in plain language with the fix
//   7. Claude timeout source: user settings honoured, project settings flagged as
//      ignored; slow start compared with Claude's limit
//   8. unit: hash, npx parsing, min-version table, repair guard
// POSIX only (stand-in scripts are `#!/usr/bin/env node`). Run after `npm run build`.
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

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

// ── the fake npm world ──────────────────────────────────────────────────────
const FAKE_NPX = `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), crypto = require('crypto'), cp = require('child_process');
const args = process.argv.slice(2);
let i = 0; while (i < args.length && args[i].startsWith('-')) i++;
const spec = args[i]; const rest = args.slice(i + 1);
if (process.env.FAKE_NPX_PIDFILE) fs.writeFileSync(process.env.FAKE_NPX_PIDFILE, String(process.pid));
if (process.env.FAKE_NPX_HANG) { setInterval(() => {}, 1000); return; }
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

function world({ globalVersion = null } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-mcpdoctor-')));
  const w = {
    tmp, home: path.join(tmp, 'home'), cache: path.join(tmp, 'npm-cache'), bin: path.join(tmp, 'bin'),
    ws: path.join(tmp, 'ws'), registry: path.join(tmp, 'registry'),
  };
  for (const d of [w.home, w.cache, w.bin, w.ws, w.registry]) { fs.mkdirSync(d, { recursive: true }); }
  fs.symlinkSync(process.execPath, path.join(w.bin, 'node'));
  writeExe(path.join(w.bin, 'npx'), FAKE_NPX);
  // registry: autodev-cli 1.10.20 + two MCP servers
  const pkg = (name, version, bins, files) => {
    const d = path.join(w.registry, name);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name, version, bin: bins, dependencies: {} }));
    for (const [f, body] of Object.entries(files)) { writeExe(path.join(d, f), body); }
  };
  const versionBin = `#!/usr/bin/env node\nif (process.argv.includes('--version')) { console.log(require('../package.json').version); process.exit(0); }\nconsole.error("error: unknown option '" + process.argv[2] + "'"); process.exit(1);\n`;
  pkg('autodev-cli', '1.10.20', { autodev: 'bin/autodev.js' }, { 'bin/autodev.js': versionBin, 'out/cli.js': '' });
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
    FAKE_REGISTRY: w.registry, NO_COLOR: '1', TMPDIR: tmp, ...extra,
  });
  w.mcp = (servers, rel = '.mcp.json', key = 'mcpServers') => {
    const f = path.join(w.ws, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ [key]: servers }, null, 2));
  };
  w.run = (args, extra) => spawnSync(process.execPath, [CLI, 'mcp', 'doctor', ...args], { cwd: w.tmp, env: w.env(extra), encoding: 'utf8', timeout: 60_000 });
  w.json = (args = [], extra) => {
    const r = w.run(['--json', ...args, w.ws], extra);
    let report;
    try { report = JSON.parse(r.stdout); } catch { assert.fail(`no JSON (status ${r.status}): ${r.stdout}\n${r.stderr}`); }
    return { r, report };
  };
  // A healthy npx install of autodev-cli for `spec`, as the stand-in npx makes it.
  w.healthy = (spec = 'autodev-cli@latest') => {
    const r = spawnSync(path.join(w.bin, 'npx'), ['-y', spec, '--version'], { env: w.env(), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return path.join(w.cache, '_npx', hash(spec));
  };
  // The incident's partial install: package.json lists autodev-cli, the package has only LICENSE.md + media/.
  w.partial = (spec = 'autodev-cli@latest') => {
    const d = path.join(w.cache, '_npx', hash(spec));
    fs.mkdirSync(path.join(d, 'node_modules', 'autodev-cli', 'media'), { recursive: true });
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ dependencies: { 'autodev-cli': '^1.10.20' } }));
    fs.writeFileSync(path.join(d, 'node_modules', 'autodev-cli', 'LICENSE.md'), 'MIT');
    fs.writeFileSync(path.join(d, 'node_modules', 'autodev-cli', 'media', 'icon.svg'), '<svg/>');
    return d;
  };
  w.officeEntry = () => ({ command: 'npx', args: ['-y', 'autodev-cli@latest', 'mcp-operate', w.ws, '--no-worker'] });
  w.done = () => fs.rmSync(tmp, { recursive: true, force: true });
  return w;
}

console.log('mcp doctor smoke');

await ok('unit: npx hash = libnpmexec, npx parsing, min versions, version compare', () => {
  assert.equal(npx.npxCacheHash(['autodev-cli@latest']), '4c43ed8e94d9d30f');
  assert.equal(npx.npxCacheHash(['b', 'a']), npx.npxCacheHash(['a', 'b']));
  assert.deepEqual(npx.parseNpxArgs(['-y', 'autodev-cli@latest', 'mcp-operate', '.', '--no-worker']),
    { packages: ['autodev-cli@latest'], launcher: ['-y', 'autodev-cli@latest'], rest: ['mcp-operate', '.', '--no-worker'] });
  assert.deepEqual(npx.parseNpxArgs(['--package=autodev-cli@1.9.2', 'autodev', 'mcp-operate']).packages, ['autodev-cli@1.9.2']);
  assert.equal(npx.parseNpxArgs(['-c', 'echo hi']), null);
  assert.equal(npx.npmSpecName('@modelcontextprotocol/server-memory@1.2'), '@modelcontextprotocol/server-memory');
  assert.deepEqual(doctor.requiredCliVersion(['mcp-operate', '.', '--no-worker']), { version: '1.9.2', because: ['--no-worker'] });
  assert.deepEqual(doctor.requiredCliVersion(['mcp-operate', '.', '--git', '--skill-update']), { version: '1.4.93', because: ['--skill-update'] });
  assert.equal(doctor.requiredCliVersion(['mcp-operate', '.']).version, '1.4.16');
  assert.equal(doctor.compareVersions('1.6.0', '1.9.2'), -1);
  assert.equal(doctor.compareVersions('1.10.0', '1.9.2'), 1);
  assert.equal(doctor.compareVersions('1.9.2', '1.9.2'), 0);
  assert.equal(doctor.MCP_DOCTOR_API, 1);
});

await ok('repair guard: only an incomplete autodev-cli-only folder directly inside _npx', () => {
  const w = world();
  try {
    const broken = w.partial();
    const inst = npx.inspectNpxInstall(broken, 'autodev-cli', 'linux');
    assert.equal(inst.state, 'broken');
    assert.ok(inst.missing.includes('node_modules/autodev-cli/package.json'), inst.missing.join(','));
    assert.equal(npx.isRemovableAutodevInstall(inst, w.cache), true);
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

await ok('incident: partial npx install → error (runs global 1.6.0, needs 1.9.2); --repair deletes only it', () => {
  const w = world({ globalVersion: '1.6.0' });
  try {
    w.mcp({ 'pixel-office-alice': w.officeEntry() });
    w.mcp({ 'pixel-office-alice': w.officeEntry() }, '.vscode/mcp.json', 'servers');
    const other = w.healthy('autodev-cli@1.10.20');             // an unrelated, healthy install: must survive
    const broken = w.partial();
    const { r, report } = w.json();
    assert.equal(r.status, 1, 'exit 1 on error');
    assert.equal(report.status, 'error');
    const e = report.entries.find((x) => x.name === 'pixel-office-alice');
    assert.deepEqual(e.files.sort(), ['.mcp.json', '.vscode/mcp.json']);
    assert.equal(e.kind, 'autodev');
    assert.equal(e.npxCache.state, 'broken');
    assert.equal(e.npxCache.repairable, true);
    assert.equal(e.runs.version, '1.6.0', 'npx fell through to the global autodev');
    assert.deepEqual(e.needs, { version: '1.9.2', because: ['--no-worker'] });
    assert.ok(e.findings.some((f) => f.status === 'error' && /incomplete/.test(f.reason) && f.repairable), JSON.stringify(e.findings));
    assert.ok(e.findings.some((f) => /need 1\.9\.2 or newer \(--no-worker\)/.test(f.reason)), JSON.stringify(e.findings, null, 1));
    assert.ok(report.findings.some((f) => /older autodev-cli 1\.6\.0 is on PATH/.test(f.reason)));
    const text = w.run([w.ws]).stdout;
    assert.match(text, /✗ pixel-office-alice/);
    assert.match(text, /autodev mcp doctor --repair/);

    const fixed = w.json(['--repair']);
    assert.deepEqual(fixed.report.repaired, [broken]);
    assert.ok(fs.existsSync(other), 'a healthy install is never deleted');
    assert.ok(fs.existsSync(path.join(w.bin, 'autodev')), 'the global install is never touched');
    const e2 = fixed.report.entries.find((x) => x.name === 'pixel-office-alice');
    assert.equal(e2.runs.version, '1.10.20', 'npx downloaded a fresh copy');
    assert.equal(e2.npxCache.state, 'ok');
    assert.equal(e2.status, 'ok', JSON.stringify(e2.findings));
    // The old global is still worth a warning (stale fallback), with the exact command.
    assert.equal(fixed.report.status, 'warn');
    const g = fixed.report.findings.find((f) => /older autodev-cli 1\.6\.0/.test(f.reason));
    assert.equal(g.command, 'npm i -g autodev-cli@latest');
    assert.equal(fixed.r.status, 0);
    // The MCP configs were not edited.
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.ws, '.mcp.json'), 'utf8')).mcpServers['pixel-office-alice'], w.officeEntry());
  } finally { w.done(); }
});

await ok('healthy: npx install complete, no global autodev → ok, exit 0', () => {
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
    assert.equal(mem.start.probe, 'initialize');
    assert.equal(mem.start.result, 'ok');
    assert.equal(typeof mem.start.ms, 'number');
    const office = report.entries.find((e) => e.name === 'pixel-office-alice');
    assert.equal(office.start.probe, 'version', 'the office bridge itself is never started');
    assert.equal(office.runs.version, '1.10.20');
  } finally { w.done(); }
});

await ok('stale global fallback: healthy npx copy, old global 1.6.0 on PATH → warn', () => {
  const w = world({ globalVersion: '1.6.0' });
  try {
    w.mcp({ 'pixel-office-alice': w.officeEntry() });
    w.healthy();
    const { r, report } = w.json();
    assert.equal(report.status, 'warn');
    assert.equal(r.status, 0);
    assert.equal(report.autodevOnPath.version, '1.6.0');
    assert.equal(report.entries[0].status, 'ok');
    assert.ok(report.findings.some((f) => f.status === 'warn' && /npx falls back to it/.test(f.reason) && /npm rm -g autodev-cli/.test(f.fix)));
  } finally { w.done(); }
});

await ok('timeout: a launcher that never answers is reported and killed', () => {
  const w = world();
  try {
    w.mcp({ 'pixel-office-alice': w.officeEntry() });
    const pidFile = path.join(w.tmp, 'npx.pid');
    const t0 = Date.now();
    const { report } = w.json(['--timeout', '1'], { FAKE_NPX_HANG: '1', FAKE_NPX_PIDFILE: pidFile });
    assert.ok(Date.now() - t0 < 20_000, 'returned promptly');
    const e = report.entries[0];
    assert.equal(e.start.result, 'timeout');
    assert.ok(e.findings.some((f) => /didn't answer `--version` within 1\.0s/.test(f.reason)), JSON.stringify(e.findings));
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    let alive = true;
    try { process.kill(pid, 0); } catch { alive = false; }
    assert.equal(alive, false, 'the probe was reaped');
  } finally { w.done(); }
});

await ok('no secrets in output (args, env, headers, probe stderr)', () => {
  const w = world({ globalVersion: '1.6.0' });
  const KEY = 'agt_' + 'ArgSecretValue0123456789';
  const ENV = 'agt_' + 'EnvSecretValue0123456789';
  const HDR = 'agt_' + 'HeaderSecret0123456789ab';
  const LEAK = 'agt_' + 'LeakySecret0123456789abc';
  try {
    w.mcp({
      'pixel-office-key': { command: 'npx', args: ['-y', 'autodev-cli@latest', 'mcp-operate', '--key', KEY, '--url', 'https://office.example/api/office-mcp', '--no-worker'], env: { OFFICE_TOKEN: ENV } },
      'pixel-office-eq': { command: 'npx', args: ['-y', 'autodev-cli@latest', 'mcp-operate', `--key=${KEY}`] },
      remote: { type: 'http', url: 'https://mcp.example/mcp', headers: { Authorization: `Bearer ${HDR}` } },
      leaky: { command: 'npx', args: ['-y', 'leaky-mcp'], env: { LEAKY_TOKEN: LEAK } },
    });
    w.partial();
    const { r, report } = w.json();
    const text = w.run([w.ws]).stdout + w.run([w.ws]).stderr;
    for (const out of [r.stdout + r.stderr, text]) {
      for (const s of [KEY, ENV, HDR, LEAK, 'ArgSecretValue', 'EnvSecretValue', 'HeaderSecret', 'LeakySecret']) {
        assert.ok(!out.includes(s), `secret ${s.slice(0, 14)}… leaked`);
      }
    }
    const leaky = report.entries.find((e) => e.name === 'leaky');
    assert.ok(leaky.findings.some((f) => /doesn't start: error: token \*\*\* rejected/.test(f.reason)), JSON.stringify(leaky.findings));
    assert.match(report.entries.find((e) => e.name === 'pixel-office-key').command, /--key \*\*\*/);
    assert.equal(report.skipped.remote, 1);
  } finally { w.done(); }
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
    const { r, report } = w.json(['--no-start-probe']);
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
    let { report } = w.json(['--no-start-probe']);
    assert.equal(report.claude.timeout.source, 'default');
    assert.equal(report.claude.timeout.effectiveMs, 30000);
    assert.ok(report.findings.some((f) => /\.claude\/settings\.local\.json sets MCP_TIMEOUT, but Claude Code ignores it/.test(f.reason)));

    fs.mkdirSync(path.join(w.home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(w.home, '.claude', 'settings.json'), JSON.stringify({ env: { MCP_TIMEOUT: '120000' } }));
    ({ report } = w.json(['--no-start-probe'], { MCP_TIMEOUT: '5000' }));
    assert.equal(report.claude.timeout.source, 'user-settings', 'user settings win over the environment, as in Claude Code');
    assert.equal(report.claude.timeout.effectiveMs, 120000);
    fs.rmSync(path.join(w.home, '.claude', 'settings.json'));

    // A server that needs 1.2s against a 2s limit (MCP_TIMEOUT from the environment).
    ({ report } = w.json([], { MCP_TIMEOUT: '2000', FAKE_MCP_DELAY: '1200' }));
    assert.equal(report.claude.timeout.source, 'environment');
    const mem = report.entries.find((e) => e.name === 'memory');
    assert.ok(mem.start.ms >= 1200, String(mem.start.ms));
    assert.ok(mem.findings.some((f) => /took 1\.\ds to start; Claude Code gives MCP servers 2\.0s/.test(f.reason)), JSON.stringify(mem.findings));
  } finally { w.done(); }
});

await ok('config files: opencode / grok toml / copilot entries are read; disabled + remote skipped', () => {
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
    const { r } = w.json(['--no-start-probe']);
    assert.ok(!r.stdout.includes('TomlSecret'));
  } finally { w.done(); }
});

console.log(`\nmcp doctor smoke: ${pass} checks passed`);
