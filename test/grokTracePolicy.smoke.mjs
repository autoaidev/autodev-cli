// Smoke — grok session-trace UPLOAD policy (1.10.9): off by default for every
// grok process AutoDev starts (GROK_TELEMETRY_TRACE_UPLOAD=false), opt-in via
// config grokTraceUpload / AUTODEV_GROK_TRACE_UPLOAD, the user's own
// GROK_TELEMETRY_TRACE_UPLOAD respected; stale upload_queue purge; the env really
// reaches a spawned grok (fake ACP agent) and a leader-style child (/proc environ).
// Run: node test/grokTracePolicy.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as cp from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-trace-home-'));
process.env.HOME = home; process.env.USERPROFILE = home;
for (const k of ['GROK_TELEMETRY_TRACE_UPLOAD', 'AUTODEV_GROK_TRACE_INJECTED', 'AUTODEV_GROK_TRACE_UPLOAD', 'GROK_HOME', 'AUTODEV_GROK_LEADER']) { delete process.env[k]; }
process.env.GROK_BIN = path.join(__dirname, 'fixtures', 'fakeGrokAcpBin.sh');
process.env.FAKE_NODE = process.execPath;

const T = await import('../out/providers/grok/tracePolicy.js');
const tui = await import('../out/providers/grok/tui.js');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };
const okAsync = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitFor(pred, ms = 8000) { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return true; await sleep(20); } return pred(); }
console.log('grokTracePolicy: default off, opt-in, user env, purge, env reaches grok');

ok('default: uploads OFF (source default)', () => {
  assert.deepEqual(T.resolveGrokTracePolicy(null, {}), { upload: false, source: 'default' });
  assert.deepEqual(T.resolveGrokTracePolicy({ grokTraceUpload: 'junk' }, {}), { upload: false, source: 'default' });
});
ok('opt-in: config grokTraceUpload=true, or AUTODEV_GROK_TRACE_UPLOAD=on (env beats config)', () => {
  assert.deepEqual(T.resolveGrokTracePolicy({ grokTraceUpload: true }, {}), { upload: true, source: 'config' });
  assert.deepEqual(T.resolveGrokTracePolicy(null, { AUTODEV_GROK_TRACE_UPLOAD: 'on' }), { upload: true, source: 'autodev-env' });
  assert.deepEqual(T.resolveGrokTracePolicy({ grokTraceUpload: true }, { AUTODEV_GROK_TRACE_UPLOAD: 'off' }), { upload: false, source: 'autodev-env' });
});
ok("the user's own GROK_TELEMETRY_TRACE_UPLOAD wins and is never rewritten; ours (marked) is not mistaken for it", () => {
  assert.deepEqual(T.resolveGrokTracePolicy({ grokTraceUpload: false }, { GROK_TELEMETRY_TRACE_UPLOAD: 'true' }), { upload: true, source: 'grok-env' });
  assert.deepEqual(T.resolveGrokTracePolicy(null, { GROK_TELEMETRY_TRACE_UPLOAD: '0' }), { upload: false, source: 'grok-env' });
  const env = { GROK_TELEMETRY_TRACE_UPLOAD: 'true' };
  T.applyGrokTraceEnv(env, T.resolveGrokTracePolicy(null, env));
  assert.equal(env.GROK_TELEMETRY_TRACE_UPLOAD, 'true', 'user value untouched');
  const marked = { GROK_TELEMETRY_TRACE_UPLOAD: 'false', AUTODEV_GROK_TRACE_INJECTED: '1' };
  assert.deepEqual(T.resolveGrokTracePolicy({ grokTraceUpload: true }, marked), { upload: true, source: 'config' });
});
ok('applyGrokTraceEnv: off → GROK_TELEMETRY_TRACE_UPLOAD=false (+mark); opt-in drops only OUR value', () => {
  const e = {};
  T.applyGrokTraceEnv(e, { upload: false, source: 'default' });
  assert.equal(e.GROK_TELEMETRY_TRACE_UPLOAD, 'false'); assert.equal(e.AUTODEV_GROK_TRACE_INJECTED, '1');
  T.applyGrokTraceEnv(e, { upload: true, source: 'config' });
  assert.equal(e.GROK_TELEMETRY_TRACE_UPLOAD, undefined); assert.equal(e.AUTODEV_GROK_TRACE_INJECTED, undefined);
});
ok('startup line says traces are not uploaded + how to opt in', () => {
  const l = T.grokTraceStartupLine({ upload: false, source: 'default' });
  assert.match(l, /not uploaded to xAI/); assert.match(l, /config set grokTraceUpload true --user/);
  assert.match(T.grokTraceStartupLine({ upload: true, source: 'config' }), /MAY be uploaded/);
});
ok('grokSpawnEnv + process.env: default → false; config opt-in → unset', () => {
  T.resetGrokTracePolicyCache();
  assert.equal(T.grokSpawnEnv({ X: '1' }).GROK_TELEMETRY_TRACE_UPLOAD, 'false');
  fs.mkdirSync(path.join(home, '.autodev'), { recursive: true });
  fs.writeFileSync(path.join(home, '.autodev', 'config.json'), JSON.stringify({ grokTraceUpload: true }));
  T.resetGrokTracePolicyCache();
  T.applyGrokTracePolicyToProcess();
  assert.equal(process.env.GROK_TELEMETRY_TRACE_UPLOAD, undefined, 'opted in → our false removed');
  fs.writeFileSync(path.join(home, '.autodev', 'config.json'), JSON.stringify({}));
  T.resetGrokTracePolicyCache();
  T.applyGrokTracePolicyToProcess();
  assert.equal(process.env.GROK_TELEMETRY_TRACE_UPLOAD, 'false');
});
ok('purgeGrokUploadQueue: only regular files directly in upload_queue (GROK_HOME honored)', () => {
  const gh = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-home-'));
  const q = T.grokUploadQueueDir({ GROK_HOME: gh });
  assert.equal(q, path.join(gh, 'upload_queue'));
  fs.mkdirSync(path.join(q, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(q, 'a_turn1'), 'x'.repeat(100));
  fs.writeFileSync(path.join(q, 'a_turn1.meta.json'), '{}');
  fs.writeFileSync(path.join(q, 'sub', 'keep'), 'k');
  const outside = path.join(gh, 'precious'); fs.writeFileSync(outside, 'p');
  fs.symlinkSync(outside, path.join(q, 'link'));
  const r = T.purgeGrokUploadQueue(q);
  assert.equal(r.files, 2); assert.equal(r.bytes, 102);
  assert.ok(fs.existsSync(path.join(q, 'sub', 'keep')), 'sub-dir untouched');
  assert.ok(fs.existsSync(outside) && fs.lstatSync(path.join(q, 'link')).isSymbolicLink(), 'symlink + its target untouched');
  assert.deepEqual(T.purgeGrokUploadQueue(path.join(gh, 'nope')), { files: 0, bytes: 0 });
});

if (process.platform === 'linux') {
  ok('processHasTraceUploadOff reads /proc/<pid>/environ (leader restart check)', () => {
    const on = cp.spawn('sleep', ['30'], { stdio: 'ignore', env: T.grokSpawnEnv() });
    const off = cp.spawn('sleep', ['30'], { stdio: 'ignore', env: { PATH: process.env.PATH } });
    try {
      assert.equal(T.processHasTraceUploadOff(on.pid), true);
      assert.equal(T.processHasTraceUploadOff(off.pid), false);
      assert.equal(T.processHasTraceUploadOff(999999999), null);
    } finally { on.kill('SIGKILL'); off.kill('SIGKILL'); }
  });
}

if (process.platform === 'linux') {
  await okAsync('a live leader WITHOUT the setting (started by an older CLI) is restarted; one WITH it is adopted', async () => {
    delete process.env.GROK_TELEMETRY_TRACE_UPLOAD; delete process.env.AUTODEV_GROK_TRACE_INJECTED;
    T.resetGrokTracePolicyCache();
    const leader = await import('../out/providers/grok/leader.js');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-trace-leader-'));
    fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
    process.env.AUTODEV_GROK_LEADER_SOCKET_MS = '300';
    const bare = { PATH: process.env.PATH };
    const mk = (env) => cp.spawn('sleep', ['60'], { stdio: 'ignore', env });
    const sock = leader.leaderSocketPath(root);
    // 1) old leader (no GROK_TELEMETRY_TRACE_UPLOAD) → restarted
    let l1 = mk(bare), k1 = mk(bare);
    fs.writeFileSync(sock, '');
    leader.writeLeaderInfo(root, { pid: l1.pid, keepalivePid: k1.pid, socket: sock, startedAt: new Date().toISOString(), sessionId: 's1', root });
    const logs = [];
    await leader.ensureLeader({ root, bin: process.env.GROK_BIN, providerId: 'grok-acp', log: (m) => logs.push(m) });
    assert.ok(logs.some((l) => /still uploads session traces to xAI — restarting it/.test(l)), logs.join('\n'));
    assert.ok(await waitFor(() => { try { process.kill(l1.pid, 0); return false; } catch { return true; } }, 12000), 'old leader stopped');
    // 2) leader with the setting → adopted untouched
    const l2 = mk(T.grokSpawnEnv()), k2 = mk(T.grokSpawnEnv());
    fs.writeFileSync(sock, '');
    leader.writeLeaderInfo(root, { pid: l2.pid, keepalivePid: k2.pid, socket: sock, startedAt: new Date().toISOString(), sessionId: 's2', root });
    const logs2 = [];
    const info = await leader.ensureLeader({ root, bin: process.env.GROK_BIN, providerId: 'grok-acp', log: (m) => logs2.push(m) });
    assert.equal(info && info.pid, l2.pid, logs2.join('\n'));
    assert.ok(logs2.some((l) => /adopting live backend/.test(l)));
    for (const c of [l1, k1, l2, k2]) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
    try { fs.unlinkSync(sock); } catch { /* gone */ }
    delete process.env.AUTODEV_GROK_LEADER_SOCKET_MS;
  });
}

await okAsync('e2e: the persistent grok-acp child gets GROK_TELEMETRY_TRACE_UPLOAD=false; first dispatch logs + purges', async () => {
  // A user-exported value would win — make sure none is set for this check.
  delete process.env.GROK_TELEMETRY_TRACE_UPLOAD; delete process.env.AUTODEV_GROK_TRACE_INJECTED;
  T.resetGrokTracePolicyCache();
  const gh = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-home-'));
  process.env.GROK_HOME = gh;
  fs.mkdirSync(path.join(gh, 'upload_queue')); fs.writeFileSync(path.join(gh, 'upload_queue', 'old'), 'zz');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-trace-ws-'));
  fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
  const envLog = path.join(root, 'env.log'); process.env.FAKE_ACP_ENV_LOG = envLog;
  const logs = [];
  const PM = await import('../out/providers/grok/ProviderManager.js');
  const p = new PM.GrokAcpProvider();
  const pf = path.join(root, 'p.txt'); fs.writeFileSync(pf, 'hello');
  const ex = path.join(root, 'exit.txt'); const out = path.join(root, 'out.txt');
  await p.dispatch({ root, combinedFile: pf, resolvedSessionId: undefined, stdoutFile: out, exitFile: ex, settings: {} }, { log: (m) => logs.push(m) });
  assert.ok(await waitFor(() => { try { return fs.readFileSync(ex, 'utf8').trim() === '0'; } catch { return false; } }), 'turn ended');
  assert.equal(fs.readFileSync(envLog, 'utf8').trim(), 'false', 'grok child env');
  assert.ok(logs.some((l) => /not uploaded to xAI/.test(l)), logs.join('\n'));
  assert.ok(logs.some((l) => /removed 1 queued trace upload/.test(l)), logs.join('\n'));
  assert.equal(fs.existsSync(path.join(gh, 'upload_queue', 'old')), false);
  tui.closeGrokTuiSession(root, () => {});
  delete process.env.FAKE_ACP_ENV_LOG; delete process.env.GROK_HOME;
});

console.log(`grokTracePolicy smoke: ${pass} passed`);
