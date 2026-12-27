// Smoke — grok-acp: say WHY a turn failed, and self-heal after repeated
// instant failures. Pure parts (stderr tail, StopFailure payload, instant-
// failure classification, failure excerpt/signature, session-aware memory
// accounting) plus offline end-to-end runs of the real sendGrokAcpPrompt
// against the fake ACP agent.
//
// Run: node test/grokInstantFailHeal.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cp from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './_tmp.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
process.env.GROK_BIN = path.join(__dirname, 'fixtures', 'fakeGrokAcpBin.sh');
process.env.FAKE_NODE = process.execPath;
for (const k of ['AUTODEV_GROK_LEADER', 'AUTODEV_GROK_PERSISTENT', 'AUTODEV_GROK_INSTANT_FAIL_HEAL', 'FAKE_ACP_FAIL_FILE', 'FAKE_ACP_STDERR', 'FAKE_ACP_LOG']) { delete process.env[k]; }
process.env.AUTODEV_GROK_RECYCLE = 'off';
process.env.AUTODEV_GROK_KILL_GRACE_MS = '400';

const A = await import('../out/providers/acp/AcpSession.js');
const B = await import('../out/core/retryBackoff.js');
const K = await import('../out/core/killProcessTree.js');
const R = await import('../out/providers/grok/recycle.js');
const tui = await import('../out/providers/grok/tui.js');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };
const okAsync = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitFor(pred, ms = 8000) { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return true; await sleep(20); } return pred(); }
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
// Built at runtime so no token-shaped literal sits in the source.
const FAKE_TOKEN = 'gh' + 'p_' + 'Q'.repeat(30);

console.log('grokInstantFailHeal: failure reason, self-heal, session-aware memory');

// ── (c) stderr tail + StopFailure payload ───────────────────────────────────
ok('appendStderrTail keeps the LAST max chars (rolling, not the first 4 KB)', () => {
  let t = '';
  for (let i = 0; i < 100; i++) { t = A.appendStderrTail(t, `line ${i}\n`.padEnd(100, '.'), 4000); }
  assert.equal(t.length, 4000);
  assert.ok(t.endsWith('.'.repeat(10)) && t.includes('line 99'), 'newest kept');
  assert.ok(!t.includes('line 0\n'), 'oldest dropped');
  assert.equal(A.ACP_STDERR_TAIL_CHARS, 4000);
});
ok('acpStopFailurePayload: stop_reason + error (≤500) + stderr_tail (≤800, newest end), redacted BEFORE the cut', () => {
  const err = 'x'.repeat(495) + ' ' + FAKE_TOKEN; // the token straddles the 500-char cut
  const tail = 'old '.repeat(400) + `boom ${FAKE_TOKEN} at the end`;
  const p = A.acpStopFailurePayload({ clean: false, stopReason: 'error', error: err }, tail, false);
  assert.equal(p.exit_code, 1);
  assert.equal(p.stop_reason, 'error');
  assert.ok(p.error.length <= 500, `error ${p.error.length}`);
  assert.ok(!p.error.includes('ghp_QQQ'), 'no partial token survives the cut');
  assert.ok(p.stderr_tail.length <= 801, `tail ${p.stderr_tail.length}`);
  assert.ok(p.stderr_tail.endsWith('at the end') && p.stderr_tail.includes('gh_REDACTED'), p.stderr_tail.slice(-80));
  assert.ok(!p.stderr_tail.includes(FAKE_TOKEN));
});
ok('acpStopFailurePayload: an xAI key or Bearer header on stderr never reaches the office', () => {
  const xai = 'xai-' + 'Zq9'.repeat(20);
  const p = A.acpStopFailurePayload({ clean: false, stopReason: 'error', error: `invalid key ${xai}` }, `POST /v1/chat Authorization: Bearer ${'Ab1'.repeat(12)}\nkey=${xai}`, false);
  const j = JSON.stringify(p);
  assert.ok(!j.includes(xai) && !j.includes('Ab1Ab1Ab1'), j);
  assert.match(j, /xai-REDACTED/);
});
ok('acpStopFailurePayload: sign-in failure keeps error=reauth_required; empty stderr → no stderr_tail', () => {
  const p = A.acpStopFailurePayload({ clean: false, stopReason: 'exception', error: 'Authentication required' }, '  \n', true);
  assert.equal(p.error, 'reauth_required');
  assert.equal('stderr_tail' in p, false);
});

// ── (a) instant-failure classification ──────────────────────────────────────
ok('isInstantFailure: failed, < 15 s, no output, not cancelled, not a sign-in failure', () => {
  const base = { clean: false, stopReason: 'exception', error: 'boom', durationMs: 300, hadActivity: false };
  assert.equal(tui.isInstantFailure(base), true);
  assert.equal(tui.isInstantFailure({ ...base, clean: true }), false, 'clean');
  assert.equal(tui.isInstantFailure({ ...base, stopReason: 'cancelled' }), false, 'cancelled');
  assert.equal(tui.isInstantFailure({ ...base, durationMs: 15_000 }), false, 'took 15 s');
  assert.equal(tui.isInstantFailure({ ...base, durationMs: undefined }), false, 'unknown duration');
  assert.equal(tui.isInstantFailure({ ...base, hadActivity: true }), false, 'did work');
  assert.equal(tui.isInstantFailure({ ...base, error: 'grok: not signed in — run grok login' }), false, 'signed out → reauth path');
  assert.equal(tui.isInstantFailure({ ...base, error: 'API error (status 503 Service Unavailable)' }), false, 'outage → the loop waits it out');
  assert.equal(tui.isInstantFailure({ ...base, error: 'Internal error', turnStderr: 'xai: 429 Too Many Requests: rate limit' }), false, 'throttle seen on stderr');
  assert.equal(tui.isInstantFailure({ ...base, error: 'Internal error', turnStderr: 'panic: session state corrupt' }), true, 'non-outage stderr still heals');
  assert.equal(tui.INSTANT_FAIL_HEAL_AT, 2);
  assert.equal(tui.INSTANT_FAIL_NO_LEADER_AT, 3);
});
ok('instantFailHealEnabled: on by default; AUTODEV_GROK_INSTANT_FAIL_HEAL=off|0|false disables', () => {
  assert.equal(tui.instantFailHealEnabled({}), true);
  assert.equal(tui.instantFailHealEnabled({ AUTODEV_GROK_INSTANT_FAIL_HEAL: 'off' }), false);
  assert.equal(tui.instantFailHealEnabled({ AUTODEV_GROK_INSTANT_FAIL_HEAL: '0' }), false);
  assert.equal(tui.instantFailHealEnabled({ AUTODEV_GROK_INSTANT_FAIL_HEAL: 'false' }), false);
  assert.equal(tui.instantFailHealEnabled({ AUTODEV_GROK_INSTANT_FAIL_HEAL: 'on' }), true);
});

// ── task loop: failure excerpt + repeated-failure signature ─────────────────
ok('turnFailureExcerpt: the LAST "[…: turn ended …]" line, redacted then cut', () => {
  const out = 'hello\n[Grok ACP: turn ended exception — first]\nmore\n[Grok ACP: turn ended exception — fake: backend refused the prompt]\n';
  assert.equal(B.turnFailureExcerpt(out), 'exception — fake: backend refused the prompt');
  assert.equal(B.turnFailureExcerpt('no marker here'), '');
  assert.equal(B.turnFailureExcerpt(''), '');
  const long = `[Grok ACP: turn ended error — ${'y'.repeat(290)} ${FAKE_TOKEN}]`;
  const ex = B.turnFailureExcerpt(long, 300);
  assert.ok(ex.length <= 300 && !ex.includes('ghp_QQQ'), ex.slice(-40));
});
ok('failureSignature folds digit runs; nextRepeatCount counts the same signature in a row', () => {
  const a = B.failureSignature('stop_failure', 'error — request 1234 failed after 812 ms');
  const b = B.failureSignature('stop_failure', 'error — request 98 failed after 7 ms');
  assert.equal(a, b);
  assert.notEqual(a, B.failureSignature('crash', 'error — request 1 failed after 1 ms'));
  let r = B.nextRepeatCount(undefined, a); assert.equal(r.n, 1);
  r = B.nextRepeatCount(r, b); assert.equal(r.n, 2);
  r = B.nextRepeatCount(r, a); assert.equal(r.n, 3);
  r = B.nextRepeatCount(r, 'other'); assert.equal(r.n, 1);
  assert.equal(B.REPEATED_FAILURE_LIMIT, 3);
});

// ── (b) session-aware memory accounting ─────────────────────────────────────
ok('detachedDescendants: a session change below the root\'s children (and its subtree); unknown sessions are not detached', () => {
  // 10 root; 11 plain child; 12 child grok put in its own session (MCP server) → NOT detached;
  // 15 under 11 that called setsid → detached, 16 under it too; 14 unknown session.
  const parent = new Map([[11, 10], [12, 10], [13, 12], [15, 11], [16, 15], [14, 11]]);
  const sid = { 10: 10, 11: 10, 12: 500, 13: 500, 15: 700, 16: 700, 14: null };
  assert.deepEqual(K.detachedDescendants(10, [11, 12, 13, 15, 16, 14], parent, (p) => sid[p] ?? null), [15, 16]);
  assert.deepEqual(K.detachedDescendants(10, [11, 15], parent, () => null), [], 'unknown sessions → none');
  assert.deepEqual(K.detachedDescendants(10, [11, 15], null, (p) => sid[p] ?? null), [], 'no table → none');
});
ok('sumTreeMem: grokMb = roots + grok binaries, childrenMb = the rest, totalMb = both', () => {
  const s = { 1: { kb: 1024 * 100, swapKb: 1024 * 50, comm: 'node' }, 2: { kb: 1024 * 400, swapKb: 0, comm: 'grok' }, 3: { kb: 1024 * 500, swapKb: 0, comm: 'node' }, 4: { kb: 1024 * 70, swapKb: 0, comm: '/opt/x/bin/grok' } };
  const m = R.sumTreeMem([1], [2, 3, 4, 3], (p) => s[p] ?? null, [77]);
  assert.equal(Math.round(m.grokMb), 620, 'root 150 + grok 400 + grok 70');
  assert.equal(Math.round(m.childrenMb), 500, 'the MCP-server-like child');
  assert.equal(Math.round(m.totalMb), 1120);
  assert.equal(Math.round(m.swapMb), 50);
  assert.deepEqual(m.detachedPids, [77]);
  assert.equal(R.sumTreeMem([1], [], () => null), null);
  assert.equal(R.isGrokProcessName('/home/u/.grok/bin/grok'), true);
  assert.equal(R.isGrokProcessName('node'), false);
});
if (process.platform === 'linux') {
  await okAsync('processTreeMem + terminateProcessTree(keepDetached): a grandchild setsid daemon is neither counted nor killed; a setsid CHILD (MCP-server-like) is', async () => {
    const dir = makeTmp('grok-heal-pids-');
    const pidFile = path.join(dir, 'pids.json');
    const midFile = path.join(dir, 'mid.json');
    // m: a plain child (like a tool shell) that starts a setsid daemon d; s: a
    // child the root itself put in its own session (grok does that for MCP servers).
    const midCode = `const d=require('child_process').spawn('sleep',['31'],{stdio:'ignore',detached:true});`
      + `require('fs').writeFileSync(${JSON.stringify(midFile)},JSON.stringify({d:d.pid}));setInterval(()=>{},1000)`;
    const code = `const cp=require('child_process');`
      + `const a=cp.spawn(process.execPath,['-e',${JSON.stringify(midCode)}],{stdio:'ignore'});`
      + `const s=cp.spawn('sleep',['32'],{stdio:'ignore',detached:true});`
      + `const t=setInterval(()=>{try{const d=JSON.parse(require('fs').readFileSync(${JSON.stringify(midFile)},'utf8')).d;`
      + `require('fs').writeFileSync(${JSON.stringify(pidFile)},JSON.stringify({a:a.pid,d,s:s.pid}));clearInterval(t)}catch{}},20);setInterval(()=>{},1000)`;
    const parent = cp.spawn(process.execPath, ['-e', code], { stdio: 'ignore' });
    let pids = null;
    try {
      assert.ok(await waitFor(() => { try { pids = JSON.parse(fs.readFileSync(pidFile, 'utf8')); return true; } catch { return false; } }, 5000), 'children started');
      await sleep(100);
      assert.notEqual(K.processSessionId(pids.d), K.processSessionId(parent.pid), 'detached daemon has its own session');
      assert.notEqual(K.processSessionId(pids.s), K.processSessionId(parent.pid), 'setsid child has its own session');
      assert.equal(K.processSessionId(pids.a), K.processSessionId(parent.pid), 'plain child shares the session');
      const m = R.processTreeMem([parent.pid]);
      assert.ok(m, 'measured');
      assert.deepEqual(m.detachedPids, [pids.d]);
      assert.ok(m.grokMb > 0 && m.childrenMb > 0, JSON.stringify(m));
      assert.ok(Math.abs(m.totalMb - (m.grokMb + m.childrenMb)) < 0.01);
      assert.equal(await K.terminateProcessTree(parent.pid, { graceMs: 1000, keepDetached: true }), true);
      assert.ok(await waitFor(() => !alive(pids.a), 3000), 'the plain child was stopped');
      assert.ok(await waitFor(() => !alive(pids.s), 3000), 'the root\'s own setsid child (MCP-server-like) was stopped');
      assert.equal(alive(pids.d), true, 'the detached daemon was left running');
    } finally {
      try { parent.kill('SIGKILL'); } catch { /* gone */ }
      if (pids) { for (const p of [pids.a, pids.d, pids.s]) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } } }
    }
  });
}

// ── e2e: real sendGrokAcpPrompt over the fake ACP agent ─────────────────────
function workspace() {
  const root = makeTmp('grok-heal-ws-');
  fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
  return root;
}
async function turn(root, text, logs, onLog) {
  const pf = path.join(root, 'prompt.txt'); fs.writeFileSync(pf, text);
  const out = path.join(root, 'out.txt'); const ex = path.join(root, 'exit.txt');
  try { fs.unlinkSync(ex); } catch { /* none */ }
  tui.sendGrokAcpPrompt(root, pf, undefined, out, ex, (m) => { logs.push(m); onLog?.(m); }, 'grok-acp');
  assert.ok(await waitFor(() => { try { return fs.readFileSync(ex, 'utf8').trim() !== ''; } catch { return false; } }, 15000), 'turn ended');
  return { code: fs.readFileSync(ex, 'utf8').trim(), out: fs.readFileSync(out, 'utf8') };
}
function hookLines(root) {
  try { return fs.readFileSync(path.join(root, '.autodev', 'hooks-events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}

await okAsync('a failed turn says why: stdout line + StopFailure {stop_reason, error, stderr_tail}', async () => {
  const root = workspace(); const logs = [];
  const fail = path.join(root, 'fail'); fs.writeFileSync(fail, '');
  process.env.FAKE_ACP_FAIL_FILE = fail;
  process.env.FAKE_ACP_STDERR = `backend state is broken token=${FAKE_TOKEN}`;
  try {
    const r = await turn(root, 'one', logs);
    assert.equal(r.code, '1');
    assert.match(r.out, /\[Grok ACP: turn ended \S+ — .*fake: backend refused the prompt.*\]/, r.out);
    assert.equal(B.turnFailureExcerpt(r.out).includes('backend refused the prompt'), true);
    const sf = hookLines(root).filter((e) => e.hook_event_name === 'StopFailure').pop();
    assert.ok(sf, 'StopFailure emitted');
    assert.ok(sf.stop_reason && /backend refused the prompt/.test(sf.error), JSON.stringify(sf));
    assert.ok(/backend state is broken/.test(sf.stderr_tail ?? ''), JSON.stringify(sf));
    assert.ok(!JSON.stringify(sf).includes(FAKE_TOKEN), 'redacted');
    assert.equal(tui.__grokInstantFailsForTest(root), 1, 'one instant failure counted, no heal yet');
    assert.ok(!logs.some((l) => /self-heal/.test(l)), logs.join('\n'));
  } finally {
    delete process.env.FAKE_ACP_FAIL_FILE; delete process.env.FAKE_ACP_STDERR;
    tui.closeGrokTuiSession(root, () => {});
  }
});

await okAsync('2nd instant failure in a row → self-heal (Notification, fresh process) → the prompt is retried once and succeeds', async () => {
  const root = workspace(); const logs = [];
  const fail = path.join(root, 'fail'); fs.writeFileSync(fail, '');
  const mlog = path.join(root, 'methods.log');
  process.env.FAKE_ACP_FAIL_FILE = fail; process.env.FAKE_ACP_LOG = mlog;
  try {
    assert.equal((await turn(root, 'one', logs)).code, '1');
    // The backend "recovers" once it was restarted: drop the fail switch when the heal starts.
    const r = await turn(root, 'two', logs, (m) => { if (/grok self-heal/.test(m)) { try { fs.unlinkSync(fail); } catch { /* gone */ } } });
    assert.equal(r.code, '0', `healed turn ended clean; out=${r.out}\n${logs.join('\n')}`);
    assert.ok(logs.some((l) => /grok self-heal: 2 turns in a row failed within seconds/.test(l)), logs.join('\n'));
    assert.ok(logs.some((l) => /retrying the prompt once on the fresh session/.test(l)), logs.join('\n'));
    const note = hookLines(root).find((e) => e.hook_event_name === 'Notification' && e.title === 'grok self-heal');
    assert.ok(note && /backend refused the prompt/.test(note.message), JSON.stringify(note));
    const methods = fs.readFileSync(mlog, 'utf8').split('\n').filter(Boolean);
    assert.equal(methods.filter((m) => m === 'initialize').length, 2, `a fresh process: ${methods.join(',')}`);
    assert.equal(methods.filter((m) => m === 'session/load').length, 0, 'session ids cleared → session/new, not a resume');
    assert.equal(tui.__grokInstantFailsForTest(root), 0, 'a clean turn resets the count');
  } finally {
    delete process.env.FAKE_ACP_FAIL_FILE; delete process.env.FAKE_ACP_LOG;
    tui.closeGrokTuiSession(root, () => {});
  }
});

await okAsync('still failing after the retry → counted (3), healed again so the next turn starts clean; exit 1', async () => {
  const root = workspace(); const logs = [];
  const fail = path.join(root, 'fail'); fs.writeFileSync(fail, '');
  process.env.FAKE_ACP_FAIL_FILE = fail;
  try {
    assert.equal((await turn(root, 'one', logs)).code, '1');
    const r = await turn(root, 'two', logs);
    assert.equal(r.code, '1');
    assert.equal(tui.__grokInstantFailsForTest(root), 3);
    assert.equal(logs.filter((l) => /grok self-heal/.test(l)).length, 2, logs.join('\n'));
    assert.ok(logs.some((l) => /grok self-heal: 3 turns in a row/.test(l)), logs.join('\n'));
    assert.match(r.out, /\[Grok ACP: turn ended .*backend refused the prompt.*\]/);
  } finally {
    delete process.env.FAKE_ACP_FAIL_FILE;
    tui.closeGrokTuiSession(root, () => {});
  }
});

await okAsync('AUTODEV_GROK_INSTANT_FAIL_HEAL=off: no self-heal, no retry', async () => {
  const root = workspace(); const logs = [];
  const fail = path.join(root, 'fail'); fs.writeFileSync(fail, '');
  process.env.FAKE_ACP_FAIL_FILE = fail; process.env.AUTODEV_GROK_INSTANT_FAIL_HEAL = 'off';
  try {
    assert.equal((await turn(root, 'one', logs)).code, '1');
    assert.equal((await turn(root, 'two', logs)).code, '1');
    assert.ok(!logs.some((l) => /self-heal|retrying the prompt once/.test(l)), logs.join('\n'));
  } finally {
    delete process.env.FAKE_ACP_FAIL_FILE; delete process.env.AUTODEV_GROK_INSTANT_FAIL_HEAL;
    tui.closeGrokTuiSession(root, () => {});
  }
});

await okAsync('resetGrokConversation clears the instant-failure count', async () => {
  const root = workspace(); const logs = [];
  const fail = path.join(root, 'fail'); fs.writeFileSync(fail, '');
  process.env.FAKE_ACP_FAIL_FILE = fail;
  try {
    assert.equal((await turn(root, 'one', logs)).code, '1');
    assert.equal(tui.__grokInstantFailsForTest(root), 1);
    tui.resetGrokConversation(root, (m) => logs.push(m));
    assert.equal(tui.__grokInstantFailsForTest(root), 0);
  } finally {
    delete process.env.FAKE_ACP_FAIL_FILE;
    tui.closeGrokTuiSession(root, () => {});
  }
});

tui.closeAllGrokTuiSessions();
console.log(`grokInstantFailHeal: ${pass} passed`);
process.exit(0);
