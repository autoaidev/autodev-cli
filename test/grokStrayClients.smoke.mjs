// Smoke — grok leader-client hygiene: the ancestry-aware stray selector, the
// idle-stop decision + its config, and AcpSession.close() reaping the WHOLE
// process tree (a wrapper's child / a forked worker must not outlive it).
// Only processes this test spawns itself are signalled, always by pid.
//
// Run: node test/grokStrayClients.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cp from 'node:child_process';
import { makeTmp } from './_tmp.mjs';

for (const k of ['AUTODEV_GROK_IDLE_STOP_MIN', 'AUTODEV_GROK_RECYCLE']) { delete process.env[k]; }

const R = await import('../out/providers/grok/recycle.js');
const { AcpSession, decodeAcpUpdateStandard } = await import('../out/providers/acp/AcpSession.js');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };
const okAsync = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const tmp = (p) => makeTmp(p);
console.log('grok stray leader clients + idle stop smoke');

const SOCK = '/work/agent-a/.autodev/grok-leader.sock';
const CLIENT = ['grok', 'agent', '--always-approve', '--leader', '--leader-socket', SOCK, 'stdio'];

// ── selector ────────────────────────────────────────────────────────────────
ok('selector: held client and its forked worker are kept; an orphan is reaped', () => {
  const procs = [
    { pid: 20, ppid: 700, uid: 1000, argv: CLIENT },   // held by this loop (700)
    { pid: 21, ppid: 20, uid: 1000, argv: CLIENT },    // its per-turn worker (same argv)
    { pid: 22, ppid: 1, uid: 1000, argv: CLIENT },     // orphan → reap
  ];
  assert.deepEqual(R.selectStrayLeaderClients(procs, SOCK, { uid: 1000, keep: new Set([20]) }), [22]);
});
ok('selector: the keepalive\'s client is kept even below a wrapper (full table)', () => {
  const procs = [
    { pid: 31, ppid: 30, uid: 1000, argv: ['sh', '/opt/grok-wrapper', 'agent', '--leader', '--leader-socket', SOCK, 'stdio'] },
    { pid: 32, ppid: 31, uid: 1000, argv: CLIENT },    // real client under the wrapper
  ];
  // Without the ancestry the wrapper chain still resolves from procs alone.
  assert.deepEqual(R.selectStrayLeaderClients(procs, SOCK, { uid: 1000, keepParents: new Set([30]) }), []);
  // A node shim in between that is NOT in the pre-filtered list: needs the table.
  const only = [{ pid: 42, ppid: 41, uid: 1000, argv: CLIENT }];
  assert.deepEqual(R.selectStrayLeaderClients(only, SOCK, { uid: 1000, keepParents: new Set([40]) }), [42], 'no table: cannot see the shim');
  const table = new Map([[41, 40], [42, 41], [40, 1]]);
  assert.deepEqual(R.selectStrayLeaderClients(only, SOCK, { uid: 1000, keepParents: new Set([40]), table }), [], 'table: grandchild of the keepalive kept');
});
ok('selector: a stray\'s own worker is not listed twice (the tree kill covers it)', () => {
  const procs = [
    { pid: 50, ppid: 1, uid: 1000, argv: CLIENT },
    { pid: 51, ppid: 50, uid: 1000, argv: CLIENT },
  ];
  assert.deepEqual(R.selectStrayLeaderClients(procs, SOCK, { uid: 1000 }), [50]);
});
ok('selector: other uid, other socket, the daemon and non-clients are ignored', () => {
  const procs = [
    { pid: 60, ppid: 1, uid: 1001, argv: CLIENT },
    { pid: 61, ppid: 1, uid: 1000, argv: ['grok', 'agent', '--leader', '--leader-socket', '/work/agent-b/.autodev/grok-leader.sock', 'stdio'] },
    { pid: 62, ppid: 1, uid: 1000, argv: ['grok', 'agent', '--always-approve', 'leader', '--leader-socket', SOCK] },
    { pid: 63, ppid: 1, uid: 1000, argv: ['node', 'agent', '--leader-socket', SOCK, 'stdio'] },
  ];
  assert.deepEqual(R.selectStrayLeaderClients(procs, SOCK, { uid: 1000 }), []);
});

// ── idle stop ───────────────────────────────────────────────────────────────
ok('idle stop is off by default; config and env set it; env wins', () => {
  assert.equal(R.RECYCLE_DEFAULTS.idleStopMinutes, 0);
  assert.equal(R.resolveRecycleLimits(null, {}).idleStopMinutes, 0);
  assert.equal(R.resolveRecycleLimits({ grokRecycle: { idleStopMinutes: 45 } }, {}).idleStopMinutes, 45);
  assert.equal(R.resolveRecycleLimits({ grokRecycle: { idleStopMinutes: 45 } }, { AUTODEV_GROK_IDLE_STOP_MIN: '10' }).idleStopMinutes, 10);
  assert.equal(R.resolveRecycleLimits({ grokRecycle: { idleStopMinutes: 'x' } }, {}).idleStopMinutes, 0, 'bad value ignored');
  // Its own switch: recycling off does not turn it off.
  assert.equal(R.resolveRecycleLimits({ grokRecycle: { enabled: false, idleStopMinutes: 5 } }, {}).idleStopMinutes, 5);
});
ok('decideIdleStop: only an idle, running, unqueued backend past the window', () => {
  const l = { idleStopMinutes: 30 };
  const base = { idleMs: 31 * 60_000, backendUp: true, busy: false, queuedSteers: 0 };
  assert.equal(R.decideIdleStop(base, l).stop, true);
  assert.match(R.decideIdleStop(base, l).reason, /idle for 31 min/);
  assert.equal(R.decideIdleStop({ ...base, idleMs: 29 * 60_000 }, l).stop, false, 'not yet');
  assert.equal(R.decideIdleStop({ ...base, busy: true }, l).stop, false, 'busy');
  assert.equal(R.decideIdleStop({ ...base, queuedSteers: 1 }, l).stop, false, 'queued steer');
  assert.equal(R.decideIdleStop({ ...base, backendUp: false }, l).stop, false, 'nothing running');
  assert.equal(R.decideIdleStop(base, { idleStopMinutes: 0 }).stop, false, 'off');
});

// ── AcpSession.close() reaps the whole tree (own processes only) ────────────
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitFor = async (pred, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) { return true; } await new Promise((r) => setTimeout(r, 25)); } return pred(); };

if (process.platform === 'linux' || process.platform === 'darwin') {
  await okAsync('AcpSession.close(): a wrapper\'s child and its forked worker die with it', async () => {
    const dir = tmp('grok-close-tree-');
    const pidFile = path.join(dir, 'pids');
    // Agent stand-in: a parent that forks a worker with the same argv, both idle.
    const agent = path.join(dir, 'agent.mjs');
    fs.writeFileSync(agent, [
      "import * as cp from 'node:child_process';",
      "import * as fs from 'node:fs';",
      "const [pidFile, role] = process.argv.slice(2);",
      "fs.appendFileSync(pidFile, `${role}:${process.pid}\\n`);",
      "if (role === 'agent') { cp.spawn(process.execPath, [process.argv[1], pidFile, 'worker'], { stdio: 'ignore' }); }",
      "setInterval(() => {}, 1000);",
    ].join('\n'));
    // Wrapper (GROK_BIN pointing at a script): runs the agent as a CHILD, no exec.
    const wrapper = path.join(dir, 'grok');
    fs.writeFileSync(wrapper, `#!/bin/sh\necho "wrapper:$$" >> "${pidFile}"\n"${process.execPath}" "${agent}" "${pidFile}" agent\n`, { mode: 0o755 });
    const sess = new AcpSession({
      root: dir, bin: wrapper,
      spec: { buildArgs: () => [], narrationTitle: 'test', decodeUpdate: decodeAcpUpdateStandard },
      hooks: { emitHook: () => {}, log: () => {} },
    });
    const ready = sess.ensureReady().catch(() => {});
    const pids = () => { try { return Object.fromEntries(fs.readFileSync(pidFile, 'utf8').trim().split('\n').map((l) => l.split(':')).map(([k, v]) => [k, Number(v)])); } catch { return {}; } };
    let mine = {};
    try {
      assert.ok(await waitFor(() => { mine = pids(); return mine.wrapper && mine.agent && mine.worker; }, 8000), 'tree started');
      sess.close();
      assert.ok(await waitFor(() => !alive(mine.agent) && !alive(mine.worker) && !alive(mine.wrapper), 5000), 'wrapper, agent and worker all gone');
    } finally {
      for (const p of Object.values(mine)) { if (p && alive(p)) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } } }
      await ready;
    }
  });
}

console.log(`\n${pass} passed`);
