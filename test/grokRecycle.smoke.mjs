// Smoke — grok backend RECYCLE + stray leader-client sweep + single-flight
// ensure (1.10.7). Pure parts (limits resolution, recycle decision, /proc
// parsing, the client matcher) plus offline end-to-end runs of the real
// sendGrokAcpPrompt / ensureGrokAcpSteer against the fake ACP agent.
//
// Run: node test/grokRecycle.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cp from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './_tmp.mjs';


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_BIN = path.join(__dirname, 'fixtures', 'fakeGrokAcpBin.sh');
process.env.GROK_BIN = FAKE_BIN;
process.env.FAKE_NODE = process.execPath;
delete process.env.AUTODEV_GROK_LEADER;
delete process.env.AUTODEV_GROK_PERSISTENT;
for (const k of ['AUTODEV_GROK_RECYCLE', 'AUTODEV_GROK_RECYCLE_RSS_MB', 'AUTODEV_GROK_RECYCLE_AGE_H', 'AUTODEV_GROK_RECYCLE_TURNS', 'AUTODEV_GROK_RECYCLE_HARD_MB', 'AUTODEV_GROK_HARDCAP_POLL_MS', 'AUTODEV_GROK_IDLE_STOP_MIN', 'AUTODEV_GROK_SWEEP_MS']) { delete process.env[k]; }
process.env.AUTODEV_GROK_KILL_GRACE_MS = '400';

const R = await import('../out/providers/grok/recycle.js');
const leader = await import('../out/providers/grok/leader.js');
const tui = await import('../out/providers/grok/tui.js');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };
const okAsync = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitFor(pred, ms = 8000) { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return true; await sleep(20); } return pred(); }
const tmp = (p) => makeTmp(p);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

console.log('grokRecycle: limits, decision, sweep matcher, e2e recycle');

// ── limits resolution ───────────────────────────────────────────────────────
ok('defaults: enabled, 1500 MB, 6 h, 150 turns', () => {
  assert.deepEqual(R.resolveRecycleLimits(null, {}), { enabled: true, maxRssMb: 1500, maxAgeHours: 6, maxTurns: 150, hardMaxMb: 3500, idleStopMinutes: 0 });
});
ok('config.json grokRecycle.* overrides; 0 disables one limit; enabled=false disables', () => {
  const l = R.resolveRecycleLimits({ grokRecycle: { maxRssMb: 2000, maxAgeHours: 0, maxTurns: '40' } }, {});
  assert.deepEqual(l, { enabled: true, maxRssMb: 2000, maxAgeHours: 0, maxTurns: 40, hardMaxMb: 4000, idleStopMinutes: 0 });
  assert.equal(R.resolveRecycleLimits({ grokRecycle: { enabled: false } }, {}).enabled, false);
  assert.equal(R.resolveRecycleLimits({ grokRecycle: { maxRssMb: 'junk', maxTurns: -5 } }, {}).maxRssMb, 1500, 'junk → default');
  assert.equal(R.resolveRecycleLimits({ grokRecycle: { maxTurns: -5 } }, {}).maxTurns, 0, 'negative clamps to 0 (off)');
  assert.equal(R.resolveRecycleLimits({ grokRecycle: [] }, {}).maxRssMb, 1500, 'array ignored');
});
ok('env wins over config; AUTODEV_GROK_RECYCLE=off|0 disables, =1 re-enables', () => {
  const cfg = { grokRecycle: { enabled: false, maxRssMb: 2000 } };
  const l = R.resolveRecycleLimits(cfg, { AUTODEV_GROK_RECYCLE: '1', AUTODEV_GROK_RECYCLE_RSS_MB: '50', AUTODEV_GROK_RECYCLE_AGE_H: '0.5', AUTODEV_GROK_RECYCLE_TURNS: '3' });
  assert.deepEqual(l, { enabled: true, maxRssMb: 50, maxAgeHours: 0.5, maxTurns: 3, hardMaxMb: 3500, idleStopMinutes: 0 });
  assert.equal(R.resolveRecycleLimits(null, { AUTODEV_GROK_RECYCLE: 'off' }).enabled, false);
  assert.equal(R.resolveRecycleLimits(null, { AUTODEV_GROK_RECYCLE: '0' }).enabled, false);
  assert.equal(R.resolveRecycleLimits(null, { AUTODEV_GROK_RECYCLE_RSS_MB: '' }).maxRssMb, 1500, 'empty env → ignored');
});

// ── decision ────────────────────────────────────────────────────────────────
const L = { enabled: true, maxRssMb: 1500, maxAgeHours: 6, maxTurns: 150, hardMaxMb: 3500 };
const H = 3_600_000;
ok('decideRecycle: below every limit → keep', () => {
  assert.deepEqual(R.decideRecycle({ rssMb: 900, ageMs: 2 * H, turns: 10, busy: false }, L), { recycle: false });
});
ok('decideRecycle: RSS / age / turns each trigger with a reason', () => {
  const a = R.decideRecycle({ rssMb: 3700, ageMs: H, turns: 1, busy: false }, L);
  assert.equal(a.recycle, true); assert.match(a.reason, /memory \(RSS\+swap\) 3700 MB > 1500 MB/);
  const b = R.decideRecycle({ rssMb: 10, ageMs: 7 * H, turns: 1, busy: false }, L);
  assert.equal(b.recycle, true); assert.match(b.reason, /age 7\.0 h > 6 h/);
  const c = R.decideRecycle({ rssMb: null, ageMs: 0, turns: 150, busy: false }, L);
  assert.equal(c.recycle, true); assert.match(c.reason, /150 turns >= 150/);
});
ok('decideRecycle: NEVER while busy (mid-turn / queued steer), even when requested', () => {
  assert.equal(R.decideRecycle({ rssMb: 9999, ageMs: 99 * H, turns: 999, busy: true, requested: true }, L).recycle, false);
});
ok('decideRecycle: disabled → never on limits; an explicit request still recycles', () => {
  const off = { ...L, enabled: false };
  assert.equal(R.decideRecycle({ rssMb: 9999, ageMs: 99 * H, turns: 999, busy: false }, off).recycle, false);
  assert.deepEqual(R.decideRecycle({ rssMb: 1, ageMs: 0, turns: 0, busy: false, requested: true }, off), { recycle: true, reason: 'restart requested' });
});
ok('decideRecycle: a 0 limit is off; unmeasured RSS (null) never triggers the RSS limit', () => {
  const z = { enabled: true, maxRssMb: 0, maxAgeHours: 0, maxTurns: 0 };
  assert.equal(R.decideRecycle({ rssMb: 99999, ageMs: 999 * H, turns: 99999, busy: false }, z).recycle, false);
  assert.equal(R.decideRecycle({ rssMb: null, ageMs: 0, turns: 0, busy: false }, L).recycle, false);
});

// ── RSS reading ─────────────────────────────────────────────────────────────
ok('parseVmRssKb reads VmRSS from /proc/<pid>/status text', () => {
  assert.equal(R.parseVmRssKb('Name:\tgrok\nVmPeak:\t  999 kB\nVmRSS:\t  123456 kB\nThreads: 9\n'), 123456);
  assert.equal(R.parseVmRssKb('Name: x\n'), null);
});
if (process.platform === 'linux') {
  ok('processTreeRssMb: this process (+children) measures > 0 MB; bogus pids → null', () => {
    const mb = R.processTreeRssMb([process.pid]);
    assert.ok(typeof mb === 'number' && mb > 5, `rss ${mb}`);
    assert.equal(R.processTreeRssMb([]), null);
    assert.equal(R.processTreeRssMb([undefined, 1]), null);
  });
}

// ── stray-client matcher ────────────────────────────────────────────────────
const SOCK = '/home/u/off/a/.autodev/grok-leader.sock';
ok('isLeaderClientArgv: loop client + keepalive client of THIS socket match', () => {
  assert.equal(R.isLeaderClientArgv(['/home/u/.grok/bin/grok', 'agent', '--always-approve', '-m', 'grok-4', '--leader', '--leader-socket', SOCK, 'stdio'], SOCK), true);
  assert.equal(R.isLeaderClientArgv(['grok', 'agent', '--always-approve', '--leader', '--leader-socket', SOCK, 'stdio'], SOCK), true);
  assert.equal(R.isLeaderClientArgv(['grok', 'agent', '--leader', `--leader-socket=${SOCK}`, 'stdio'], SOCK), true);
});
ok('isLeaderClientArgv: the DAEMON, another agent\'s socket, non-grok, non-stdio never match', () => {
  assert.equal(R.isLeaderClientArgv(['grok', 'agent', '--always-approve', 'leader', '--no-exit-on-disconnect', '--relay-on-demand', '--no-auto-update', '--leader-socket', SOCK], SOCK), false, 'daemon');
  assert.equal(R.isLeaderClientArgv(['grok', 'agent', 'leader', '--leader-socket', SOCK, 'stdio'], SOCK), false, 'leader subcommand');
  assert.equal(R.isLeaderClientArgv(['grok', 'agent', '--leader', '--leader-socket', '/home/u/off/b/.autodev/grok-leader.sock', 'stdio'], SOCK), false, 'other agent');
  assert.equal(R.isLeaderClientArgv(['node', 'agent', '--leader-socket', SOCK, 'stdio'], SOCK), false, 'not grok');
  assert.equal(R.isLeaderClientArgv(['grok', 'agent', '--leader-socket', SOCK], SOCK), false, 'no stdio');
  assert.equal(R.isLeaderClientArgv(['grok', 'agent', '--no-leader', 'stdio'], SOCK), false, 'non-leader client');
  assert.equal(R.isLeaderClientArgv([], SOCK), false);
});
ok('selectStrayLeaderClients: same uid only; keeps held sessions + the keepalive\'s child', () => {
  const argv = ['grok', 'agent', '--leader', '--leader-socket', SOCK, 'stdio'];
  const procs = [
    { pid: 10, ppid: 1, uid: 1000, argv },          // stray (orphan)            → kill
    { pid: 11, ppid: 500, uid: 1000, argv },        // child of live keepalive   → keep
    { pid: 12, ppid: 600, uid: 1000, argv },        // our held session          → keep
    { pid: 13, ppid: 1, uid: 1001, argv },          // another user              → keep
    { pid: 14, ppid: 600, uid: 1000, argv },        // stray of this loop        → kill
    { pid: 15, ppid: 1, uid: 1000, argv: ['grok', 'agent', 'leader', '--leader-socket', SOCK] }, // daemon → keep
  ];
  assert.deepEqual(R.selectStrayLeaderClients(procs, SOCK, { uid: 1000, keep: new Set([12]), keepParents: new Set([500]) }), [10, 14]);
});
if (process.platform === 'linux') {
  ok('listProcsLinux sees a real process with a grok leader-client argv (matcher end-to-end)', () => {
    const dir = tmp('grok-sweep-');
    const fakeGrok = path.join(dir, 'grok');
    fs.symlinkSync(process.execPath, fakeGrok);
    const sock = path.join(dir, 'grok-leader.sock');
    const child = cp.spawn(fakeGrok, ['-e', 'setTimeout(()=>{},20000)', 'agent', '--leader', '--leader-socket', sock, 'stdio'], { stdio: 'ignore' });
    try {
      const deadline = Date.now() + 3000; let found = [];
      while (Date.now() < deadline) { found = R.selectStrayLeaderClients(R.listProcsLinux(), sock, { uid: process.getuid() }); if (found.includes(child.pid)) break; }
      assert.deepEqual(found, [child.pid]);
      assert.deepEqual(R.selectStrayLeaderClients(R.listProcsLinux(), sock + 'x', { uid: process.getuid() }), [], 'other socket');
    } finally { child.kill('SIGKILL'); }
  });
}
ok('leaderRetryDelayMs: Windows socket failure = not this run; everything else retries in 10 min', () => {
  assert.equal(leader.leaderRetryDelayMs('socket', 'win32'), Number.POSITIVE_INFINITY);
  assert.equal(leader.leaderRetryDelayMs('socket', 'linux'), 600_000);
  assert.equal(leader.leaderRetryDelayMs('keepalive', 'win32'), 600_000);
  assert.equal(leader.leaderRetryDelayMs('spawn', 'darwin'), 600_000);
});

// ── config set --user (real CLI, temp HOME) ─────────────────────────────────
await okAsync('`autodev config set grokRecycle.* --user` writes ~/.autodev/config.json; limits resolve from it', async () => {
  const home = tmp('grok-recycle-home-');
  const bin = path.join(__dirname, '..', 'bin', 'autodev.js');
  const run = (...a) => cp.spawnSync(process.execPath, [bin, 'config', 'set', ...a, '--user'], { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8' });
  assert.equal(run('grokRecycle.maxRssMb', '2000').status, 0);
  assert.equal(run('grokRecycle.enabled', 'false').status, 0);
  assert.notEqual(run('grokRecycle.maxTurns', '-1').status, 0, 'negative rejected');
  const cfg = JSON.parse(fs.readFileSync(path.join(home, '.autodev', 'config.json'), 'utf8'));
  assert.deepEqual(cfg.grokRecycle, { maxRssMb: 2000, enabled: false });
  const l = R.resolveRecycleLimits(cfg, {});
  assert.equal(l.maxRssMb, 2000); assert.equal(l.enabled, false);
});

// ── e2e: real sendGrokAcpPrompt over the fake ACP agent ─────────────────────
function workspace() {
  const root = tmp('grok-recycle-ws-');
  fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
  return root;
}
async function turn(root, text, logs) {
  const pf = path.join(root, 'prompt.txt'); fs.writeFileSync(pf, text);
  const out = path.join(root, 'out.txt'); const ex = path.join(root, 'exit.txt');
  try { fs.unlinkSync(ex); } catch { /* none */ }
  tui.sendGrokAcpPrompt(root, pf, undefined, out, ex, (m) => logs.push(m), 'grok-acp');
  assert.ok(await waitFor(() => { try { return fs.readFileSync(ex, 'utf8').trim() !== ''; } catch { return false; } }), 'turn ended');
  return fs.readFileSync(ex, 'utf8').trim();
}
function hookLines(root) {
  try { return fs.readFileSync(path.join(root, '.autodev', 'hooks-events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}

await okAsync('turn limit: recycles AFTER turn 2 (never mid-turn); turn 3 restores the session via session/load', async () => {
  resetEnv({ AUTODEV_GROK_RECYCLE_TURNS: '2', AUTODEV_GROK_RECYCLE_RSS_MB: '0' });
  const root = workspace(); const logs = [];
  const mlog = path.join(root, 'methods.log'); process.env.FAKE_ACP_LOG = mlog;
  assert.equal(await turn(root, 'one', logs), '0');
  assert.equal(tui.hasGrokAcpSession(root), true, 'alive after turn 1');
  assert.equal(await turn(root, 'two', logs), '0');
  assert.equal(tui.hasGrokAcpSession(root), false, 'recycled at the turn-2 boundary');
  assert.ok(logs.some((l) => /Recycled the grok process \(2 turns >= 2; 2 turns/.test(l)), logs.join('\n'));
  assert.ok(hookLines(root).some((e) => e.hook_event_name === 'Notification' && /Recycled the grok process/.test(e.message)), 'office-visible Notification');
  assert.equal(await turn(root, 'three', logs), '0');
  const methods = fs.readFileSync(mlog, 'utf8').split('\n').filter(Boolean);
  assert.equal(methods.filter((m) => m === 'initialize').length, 2, 'exactly one respawn');
  assert.equal(methods.filter((m) => m === 'session/load').length, 1, 'fresh process restored the session');
  tui.closeGrokTuiSession(root, () => {});
});

if (process.platform === 'linux') {
  await okAsync('RSS limit: a tiny limit recycles after the first turn; Stop carries usage.rssMb for the office', async () => {
    resetEnv({ AUTODEV_GROK_RECYCLE_RSS_MB: '1' });
    const root = workspace(); const logs = [];
    assert.equal(await turn(root, 'one', logs), '0');
    assert.equal(tui.hasGrokAcpSession(root), false);
    assert.ok(logs.some((l) => /Recycled the grok process \(memory \(RSS\+swap\) \d+ MB > 1 MB/.test(l)), logs.join('\n'));
    const stop = hookLines(root).find((e) => e.hook_event_name === 'Stop');
    assert.ok(stop && stop.usage && stop.usage.rssMb > 0 && stop.usage.rssLimitMb === 1, JSON.stringify(stop));
  });
}

await okAsync('disabled (AUTODEV_GROK_RECYCLE=off): never recycles on limits', async () => {
  resetEnv({ AUTODEV_GROK_RECYCLE: 'off', AUTODEV_GROK_RECYCLE_TURNS: '1', AUTODEV_GROK_RECYCLE_RSS_MB: '1' });
  const root = workspace(); const logs = [];
  await turn(root, 'one', logs); await turn(root, 'two', logs);
  assert.equal(tui.hasGrokAcpSession(root), true);
  assert.equal(tui.__grokRecycleStateForTest(root).turns, 2);
  // …but an explicit restart (office restart_agent / /restart) still recycles, idle → now.
  assert.equal(tui.requestGrokRecycle(root, (m) => logs.push(m)), 'now');
  assert.equal(tui.hasGrokAcpSession(root), false, 'dropped synchronously');
  assert.ok(await waitFor(() => logs.some((l) => /restart requested/.test(l)), 5000), 'logged once stopped (SIGTERM, then SIGKILL after the grace)');
});

await okAsync('restart requested mid-turn → the turn is interrupted, grok restarted, the task continued (one loop turn, exit 0)', async () => {
  resetEnv({ AUTODEV_GROK_RECYCLE: 'off' });
  const root = workspace(); const logs = [];
  const mlog = path.join(root, 'methods.log'); process.env.FAKE_ACP_LOG = mlog;
  const plog = path.join(root, 'prompts.log');
  await turn(root, 'warm', logs);
  const pf = path.join(root, 'p2.txt'); fs.writeFileSync(pf, 'CANCELLABLE long turn');
  const ex = path.join(root, 'exit2.txt');
  tui.sendGrokAcpPrompt(root, pf, undefined, path.join(root, 'o2.txt'), ex, (m) => logs.push(m), 'grok-acp');
  await waitFor(() => tui.isGrokAcpBusy(root), 3000);
  assert.equal(tui.requestGrokRecycle(root, (m) => logs.push(m)), 'interrupting');
  assert.ok(await waitFor(() => { try { return fs.readFileSync(ex, 'utf8').trim() !== ''; } catch { return false; } }, 15000), 'turn ended');
  assert.equal(fs.readFileSync(ex, 'utf8').trim(), '0', 'the continued turn ended cleanly');
  assert.ok(logs.some((l) => /restart requested during a turn — interrupting it/.test(l)), logs.join('\n'));
  assert.ok(logs.some((l) => /Recycled the grok process \(restart requested/.test(l)), logs.join('\n'));
  assert.ok(logs.some((l) => /continuing the task \(1\/3\)/.test(l)), logs.join('\n'));
  const methods = fs.readFileSync(mlog, 'utf8').split('\n').filter(Boolean);
  assert.equal(methods.filter((m) => m === 'initialize').length, 2, 'one fresh process');
  assert.equal(methods.filter((m) => m === 'session/load').length, 1, 'session restored');
  assert.ok(fs.readFileSync(path.join(root, 'o2.txt'), 'utf8').includes('Continue the task exactly where you left off'), 'continue prompt sent');
  assert.equal(tui.__grokRecycleStateForTest(root).requested, false);
  tui.closeGrokTuiSession(root, () => {});
  void plog;
});

if (process.platform === 'linux') {
  await okAsync('HARD CAP mid-turn: over grokRecycle.hardMaxMb → cancel (SIGKILL after the grace when ignored), recycle, continue', async () => {
    // ACTIVE ignores session/cancel → exercises the kill escalation (grace 400 ms).
    resetEnv({ AUTODEV_GROK_RECYCLE_HARD_MB: '1', AUTODEV_GROK_HARDCAP_POLL_MS: '100', AUTODEV_GROK_RECYCLE_RSS_MB: '0' });
    process.env.FAKE_ACP_ACTIVE_TICKS = '400'; process.env.FAKE_ACP_ACTIVE_STEP_MS = '30';
    const root = workspace(); const logs = [];
    const pf = path.join(root, 'p.txt'); fs.writeFileSync(pf, 'ACTIVE big turn');
    const ex = path.join(root, 'exit.txt');
    tui.sendGrokAcpPrompt(root, pf, undefined, path.join(root, 'o.txt'), ex, (m) => {
      logs.push(m);
      // After the first interrupt, lift the cap so the continuation can finish.
      if (/during a turn — interrupting it/.test(m)) { process.env.AUTODEV_GROK_RECYCLE_HARD_MB = '0'; R.resetRecycleLimitsCache(); }
    }, 'grok-acp');
    assert.ok(await waitFor(() => { try { return fs.readFileSync(ex, 'utf8').trim() !== ''; } catch { return false; } }, 20000), 'turn ended');
    assert.equal(fs.readFileSync(ex, 'utf8').trim(), '0', logs.join('\n'));
    assert.ok(logs.some((l) => /memory \(RSS\+swap\) \d+ MB > hard cap 1 MB during a turn/.test(l)), logs.join('\n'));
    assert.ok(logs.some((l) => /SIGKILL the agent/.test(l)), 'cancel ignored → escalated');
    assert.ok(logs.some((l) => /(Recycled the grok process|The grok process was stopped) \(memory/.test(l)), logs.join('\n'));
    assert.ok(hookLines(root).some((e) => e.hook_event_name === 'Notification' && /hard cap/.test(e.message)), 'office-visible Notification');
    assert.ok(fs.readFileSync(path.join(root, 'o.txt'), 'utf8').includes('went over its memory limit'), 'continue prompt names the reason');
    delete process.env.FAKE_ACP_ACTIVE_TICKS; delete process.env.FAKE_ACP_ACTIVE_STEP_MS;
    tui.closeGrokTuiSession(root, () => {});
  });

  await okAsync('HARD CAP: a restored process that is ALREADY over the cap pauses the cap (no restart loop); the turn finishes', async () => {
    resetEnv({ AUTODEV_GROK_RECYCLE_HARD_MB: '1', AUTODEV_GROK_HARDCAP_POLL_MS: '60', AUTODEV_GROK_RECYCLE_RSS_MB: '0' });
    const root = workspace(); const logs = [];
    const pf = path.join(root, 'p.txt'); fs.writeFileSync(pf, 'CANCELLABLE big');
    const ex = path.join(root, 'exit.txt');
    // Every prompt (the continue prompt too) runs until cancelled — once the cap is
    // paused, end the continuation by cancelling it ourselves.
    process.env.FAKE_ACP_ALL_CANCELLABLE = '1';
    tui.sendGrokAcpPrompt(root, pf, undefined, path.join(root, 'o.txt'), ex, (m) => {
      logs.push(m);
      if (/mid-turn cap is paused/.test(m)) { setTimeout(() => { void tui.cancelGrokTurn(root, () => {}, { graceMs: 200 }); }, 200); }
    }, 'grok-acp');
    assert.ok(await waitFor(() => { try { return fs.readFileSync(ex, 'utf8').trim() !== ''; } catch { return false; } }, 30000), 'turn ended');
    assert.equal(logs.filter((l) => /during a turn — interrupting it/.test(l)).length, 1, logs.join('\n'));
    assert.ok(logs.some((l) => /mid-turn cap is paused for this process/.test(l)), logs.join('\n'));
    delete process.env.FAKE_ACP_ALL_CANCELLABLE;
    tui.closeGrokTuiSession(root, () => {});
  });

  await okAsync('restart requested over and over mid-turn: bounded — gives up after 3 continues (exit 1)', async () => {
    resetEnv({ AUTODEV_GROK_RECYCLE: 'off' });
    process.env.FAKE_ACP_ALL_CANCELLABLE = '1';
    const root = workspace(); const logs = [];
    const pf = path.join(root, 'p.txt'); fs.writeFileSync(pf, 'forever');
    const ex = path.join(root, 'exit.txt');
    tui.sendGrokAcpPrompt(root, pf, undefined, path.join(root, 'o.txt'), ex, (m) => {
      logs.push(m);
      if (/continuing the task \(\d\/3\)/.test(m)) { setTimeout(() => tui.requestGrokRecycle(root, () => {}), 150); }
    }, 'grok-acp');
    await waitFor(() => tui.isGrokAcpBusy(root), 3000);
    tui.requestGrokRecycle(root, (m) => logs.push(m));
    assert.ok(await waitFor(() => { try { return fs.readFileSync(ex, 'utf8').trim() !== ''; } catch { return false; } }, 30000), 'turn ended');
    assert.equal(fs.readFileSync(ex, 'utf8').trim(), '1', 'gave up → the loop retries the task');
    assert.ok(logs.some((l) => /interrupted 4 times in one turn/.test(l)), logs.join('\n'));
    delete process.env.FAKE_ACP_ALL_CANCELLABLE;
    tui.closeGrokTuiSession(root, () => {});
  });
}

// ── RSS + swap accounting, hard cap decision, graceful kill ────────────────
ok('parseVmSwapKb + processTreeMem (RSS + swap; total = rss + swap)', () => {
  assert.equal(R.parseVmSwapKb('VmRSS:\t 10 kB\nVmSwap:\t  2048 kB\n'), 2048);
  assert.equal(R.parseVmSwapKb('Name: kthread\n'), null);
  if (process.platform === 'linux') {
    const m = R.processTreeMem([process.pid]);
    assert.ok(m && m.rssMb > 0 && m.swapMb >= 0 && Math.abs(m.totalMb - (m.rssMb + m.swapMb)) < 0.01, JSON.stringify(m));
    assert.equal(R.processTreeMem([]), null);
  }
});
ok('hardMaxMb: default max(2 × maxRssMb, 3500); config/env override; 0 = off; decideHardCap', () => {
  assert.equal(R.resolveRecycleLimits({ grokRecycle: { maxRssMb: 3000 } }, {}).hardMaxMb, 6000);
  assert.equal(R.resolveRecycleLimits({ grokRecycle: { maxRssMb: 0 } }, {}).hardMaxMb, 3500);
  assert.equal(R.resolveRecycleLimits({ grokRecycle: { hardMaxMb: 5000 } }, {}).hardMaxMb, 5000);
  assert.equal(R.resolveRecycleLimits({ grokRecycle: { hardMaxMb: 5000 } }, { AUTODEV_GROK_RECYCLE_HARD_MB: '0' }).hardMaxMb, 0);
  assert.deepEqual(R.decideHardCap(3000, L), { interrupt: false });
  assert.equal(R.decideHardCap(3600, L).interrupt, true);
  assert.match(R.decideHardCap(3600, L).reason, /RSS\+swap\) 3600 MB > hard cap 3500 MB/);
  assert.equal(R.decideHardCap(99999, { ...L, hardMaxMb: 0 }).interrupt, false, '0 = off');
  assert.equal(R.decideHardCap(99999, { ...L, enabled: false }).interrupt, false, 'recycling off');
  assert.equal(R.decideHardCap(null, L).interrupt, false, 'unmeasured');
});
if (process.platform !== 'win32') {
  const K = await import('../out/core/killProcessTree.js');
  await okAsync('terminateProcessTree: SIGTERM-honouring tree exits within the grace (no SIGKILL)', async () => {
    const c = cp.spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    await sleep(150);
    let esc = null; const t0 = Date.now();
    assert.equal(await K.terminateProcessTree(c.pid, { graceMs: 4000, onEscalate: (s) => { esc = s; } }), true);
    assert.ok(Date.now() - t0 < 3000, 'fast'); assert.equal(esc, null, 'no escalation');
  });
  await okAsync('terminateProcessTree: SIGTERM ignored (parent + child) → SIGKILL after the grace', async () => {
    const code = "process.on('SIGTERM',()=>{});require('child_process').spawn(process.execPath,['-e',\"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)\"],{stdio:'ignore'});setInterval(()=>{},1000)";
    const c = cp.spawn(process.execPath, ['-e', code], { stdio: 'ignore' });
    await sleep(400);
    const kids = K.collectDescendants(c.pid);
    assert.equal(kids.length, 1, 'has a child');
    let esc = null; const t0 = Date.now();
    assert.equal(await K.terminateProcessTree(c.pid, { graceMs: 500, onEscalate: (s) => { esc = s; } }), true);
    const dt = Date.now() - t0;
    assert.ok(dt >= 450 && dt < 4000, `escalated after the grace (${dt} ms)`);
    assert.ok(esc && esc.length === 2, `both escalated: ${JSON.stringify(esc)}`);
    // terminateProcessTree treats a zombie as already dead. kill(pid, 0) stays
    // true until the parent (or init) reaps it, which loses the race when the
    // suite is busy. Yield so the SIGCHLD is handled, then wait until the pid
    // is gone — a child that is still running fails this.
    if (c.exitCode === null && c.signalCode === null) {
      await Promise.race([new Promise((r) => c.once('exit', r)), sleep(2000)]);
    }
    assert.ok(await waitFor(() => !alive(kids[0]), 2000), 'child gone too');
  });
  ok('grokKillGraceMs: default 8000; env override; 0 allowed', () => {
    assert.equal(K.grokKillGraceMs({}), 8000);
    assert.equal(K.grokKillGraceMs({ AUTODEV_GROK_KILL_GRACE_MS: '0' }), 0);
    assert.equal(K.grokKillGraceMs({ AUTODEV_GROK_KILL_GRACE_MS: 'x' }), 8000);
  });
}

// ── leader mode: single-flight ensure (the 10-clients-in-one-second bug) ─────
await okAsync('leader mode: 5 concurrent durable-steer ensures share ONE client (no pileup)', async () => {
  resetEnv({ AUTODEV_GROK_RECYCLE: 'off' });
  process.env.AUTODEV_GROK_LEADER = '1';
  const root = workspace(); const logs = [];
  const mlog = path.join(root, 'methods.log'); process.env.FAKE_ACP_LOG = mlog;
  // A "live" leader + keepalive (stand-in sleep processes) and its socket path.
  const l1 = cp.spawn('sleep', ['60'], { stdio: 'ignore' }); const k1 = cp.spawn('sleep', ['60'], { stdio: 'ignore' });
  const sock = leader.leaderSocketPath(root); fs.writeFileSync(sock, '');
  leader.writeLeaderInfo(root, { pid: l1.pid, keepalivePid: k1.pid, socket: sock, startedAt: new Date().toISOString(), sessionId: 'fake-1', root });
  try {
    const res = await Promise.all([1, 2, 3, 4, 5].map((i) => tui.ensureGrokAcpSteer(root, 'grok-acp', undefined, `steer ${i}`, (m) => logs.push(m), `k${i}`)));
    assert.ok(res.every((r) => r && r.clean), JSON.stringify(res));
    const methods = fs.readFileSync(mlog, 'utf8').split('\n').filter(Boolean);
    assert.equal(methods.filter((m) => m === 'initialize').length, 1, `one client process, got: ${methods.join(',')}`);
    assert.equal(methods.filter((m) => m === 'session/load').length, 0, 'attached without load');
    // An office restart recycles the LEADER backend (reaped by pid), idle → now.
    assert.equal(tui.requestGrokRecycle(root, (m) => logs.push(m)), 'now');
    assert.ok(await waitFor(() => !alive(l1.pid) && !alive(k1.pid), 3000), 'leader + keepalive reaped');
    assert.ok(await waitFor(() => leader.readLeaderInfo(root) === null, 5000), 'leader.json removed');
    await waitFor(() => logs.some((l) => /Recycled the grok leader backend/.test(l)), 5000);
    assert.ok(logs.some((l) => /Recycled the grok leader backend \(restart requested/.test(l)), logs.join('\n'));
  } finally {
    try { l1.kill('SIGKILL'); } catch { /* gone */ } try { k1.kill('SIGKILL'); } catch { /* gone */ }
    tui.closeGrokTuiSession(root, () => {});
    delete process.env.AUTODEV_GROK_LEADER;
  }
});

// ── idle stop (opt-in) ───────────────────────────────────────────────────────
await okAsync('idle stop: off by default — a turn end arms nothing', async () => {
  resetEnv({ AUTODEV_GROK_RECYCLE: 'off' });
  const root = workspace(); const logs = [];
  assert.equal(await turn(root, 'one', logs), '0');
  assert.equal(tui.__grokIdleStopArmedForTest(root), false);
  assert.equal(tui.hasGrokAcpSession(root), true);
  tui.closeGrokTuiSession(root, () => {});
});

await okAsync('idle stop: an idle backend is stopped after the window; the next task restores the session', async () => {
  resetEnv({ AUTODEV_GROK_RECYCLE: 'off', AUTODEV_GROK_IDLE_STOP_MIN: '0.01' }); // 600 ms
  const root = workspace(); const logs = [];
  const mlog = path.join(root, 'methods.log'); process.env.FAKE_ACP_LOG = mlog;
  assert.equal(await turn(root, 'one', logs), '0');
  assert.equal(tui.__grokIdleStopArmedForTest(root), true, 'armed at the turn end');
  assert.ok(await waitFor(() => !tui.hasGrokAcpSession(root) && logs.some((l) => /💤 grok: idle for/.test(l)), 8000), logs.join('\n'));
  assert.ok(hookLines(root).some((e) => e.hook_event_name === 'Notification' && e.title === 'grok idle stop'), 'office-visible Notification');
  assert.equal(await turn(root, 'two', logs), '0');
  assert.ok(logs.some((l) => /starting grok again after the idle stop/.test(l)), 'restart logged');
  const methods = fs.readFileSync(mlog, 'utf8').split('\n').filter(Boolean);
  assert.equal(methods.filter((m) => m === 'initialize').length, 2, 'one respawn');
  assert.equal(methods.filter((m) => m === 'session/load').length, 1, 'session restored, not a new one');
  tui.closeGrokTuiSession(root, () => {});
  assert.equal(tui.__grokIdleStopArmedForTest(root), false, 'close clears the timer');
});

// ── leader mode: turn-end sweep of leftover clients ──────────────────────────
if (process.platform === 'linux') {
  await okAsync('leader mode: a leftover client is closed at the turn end; the keepalive\'s client (below a wrapper) and the held one stay', async () => {
    resetEnv({ AUTODEV_GROK_RECYCLE: 'off', AUTODEV_GROK_SWEEP_MS: '0' });
    process.env.AUTODEV_GROK_LEADER = '1';
    const root = workspace(); const logs = [];
    const dir = tmp('grok-sweep-bin-');
    const fakeGrok = path.join(dir, 'grok');
    fs.symlinkSync(process.execPath, fakeGrok);
    const sock = leader.leaderSocketPath(root); fs.writeFileSync(sock, '');
    const clientArgs = ['-e', 'setInterval(()=>{},1000)', 'agent', '--leader', '--leader-socket', sock, 'stdio'];
    const l1 = cp.spawn('sleep', ['60'], { stdio: 'ignore' });
    // keepalive stand-in → wrapper → client: the client is a GRANDCHILD of the keepalive.
    const kaCode = `const cp=require('child_process');cp.spawn('sh',['-c',${JSON.stringify(`"${fakeGrok}" ${clientArgs.map((a) => `'${a}'`).join(' ')}; :`)}],{stdio:'ignore'});setInterval(()=>{},1000)`;
    const k1 = cp.spawn(process.execPath, ['-e', kaCode], { stdio: 'ignore' });
    leader.writeLeaderInfo(root, { pid: l1.pid, keepalivePid: k1.pid, socket: sock, startedAt: new Date().toISOString(), sessionId: 'fake-1', root });
    let stray = null;
    const kaClient = () => R.selectStrayLeaderClients(R.listProcsLinux(), sock, { uid: process.getuid() });
    try {
      assert.ok(await waitFor(() => kaClient().length === 1, 5000), 'keepalive client up');
      const kaPid = kaClient()[0];
      assert.equal(await turn(root, 'one', logs), '0');
      assert.equal(tui.hasGrokAcpSession(root), true);
      // A client nobody owns (e.g. left by a killed loop) appears after the client was made.
      stray = cp.spawn(fakeGrok, clientArgs, { stdio: 'ignore' });
      await waitFor(() => kaClient().includes(stray.pid), 3000);
      assert.equal(await turn(root, 'two', logs), '0');
      assert.ok(await waitFor(() => !alive(stray.pid) || stray.exitCode !== null || stray.signalCode !== null, 3000), 'stray closed');
      assert.ok(logs.some((l) => new RegExp(`closed 1 leftover client process\\(es\\) of this agent \\(pids ${stray.pid}\\)`).test(l)), logs.join('\n'));
      assert.ok(alive(kaPid), 'keepalive client kept');
      assert.equal(tui.hasGrokAcpSession(root), true, 'held client kept');
    } finally {
      for (const c of [stray, l1]) { try { c?.kill('SIGKILL'); } catch { /* gone */ } }
      try { (await import('../out/core/killProcessTree.js')).killProcessTree(k1.pid); } catch { /* gone */ }
      tui.closeGrokTuiSession(root, () => {});
      delete process.env.AUTODEV_GROK_LEADER;
    }
  });
}

function resetEnv(vars) {
  for (const k of ['AUTODEV_GROK_RECYCLE', 'AUTODEV_GROK_RECYCLE_RSS_MB', 'AUTODEV_GROK_RECYCLE_AGE_H', 'AUTODEV_GROK_RECYCLE_TURNS', 'AUTODEV_GROK_RECYCLE_HARD_MB', 'AUTODEV_GROK_HARDCAP_POLL_MS', 'AUTODEV_GROK_IDLE_STOP_MIN', 'AUTODEV_GROK_SWEEP_MS', 'FAKE_ACP_LOG', 'FAKE_ACP_PARAMS_LOG']) { delete process.env[k]; }
  Object.assign(process.env, vars);
  R.resetRecycleLimitsCache();
}

tui.closeAllGrokTuiSessions();
console.log(`grokRecycle: ${pass} passed`);
process.exit(0);
