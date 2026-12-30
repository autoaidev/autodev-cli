// A provider outage that only shows on stderr is still an outage.
//
// Bug: during an xAI outage grok-acp logs
//   ERROR responses API error status=503 Service Unavailable … The model did
//   not respond to this request.
// on stderr and retries inside the turn, silently, until the CLI's idle
// watchdog ends the turn ("turn watchdog: idle/stalled"). The 503 only reached
// the StopFailure hook's `stderr_tail`, which the loop never read, so the turn
// counted as an ordinary failure: after 3 identical ones the task failed
// ("stopped retrying") and a remote run exited 2.
//
// Fix: the loop reads the stderr of failed turns (only lines that say the model
// API is unavailable), and AcpSession appends such a line from THIS turn's
// stderr to the failed turn's error. A successful turn's stderr, or an older
// turn's 503 still in the session tail, never classifies a failure.
//
// Offline: the fake 'dummy' loop and the fake ACP agent.
// Run: node test/acpOutageWatchdog.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolateHome, startFakeLoop } from './fixtures/fakeLoop.mjs';
import { makeTmp } from './_tmp.mjs';

isolateHome();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
process.env.AUTODEV_OUTAGE_TIME_SCALE = '0.001';
process.env.GROK_BIN = path.join(__dirname, 'fixtures', 'fakeGrokAcpBin.sh');
process.env.FAKE_NODE = process.execPath;
for (const k of ['AUTODEV_GROK_LEADER', 'AUTODEV_GROK_PERSISTENT', 'AUTODEV_GROK_INSTANT_FAIL_HEAL', 'FAKE_ACP_FAIL_FILE', 'FAKE_ACP_STDERR', 'FAKE_ACP_LOG', 'FAKE_ACP_PROMPT_STDERR_FILE']) { delete process.env[k]; }
process.env.AUTODEV_GROK_RECYCLE = 'off';
process.env.AUTODEV_GROK_KILL_GRACE_MS = '400';

const O = await import('../out/core/providerOutage.js');
const A = await import('../out/providers/acp/AcpSession.js');
const { recentFailureText } = await import('../out/cliExit.js');
const tui = await import('../out/providers/grok/tui.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms = 8000) { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return true; await sleep(20); } return pred(); }
console.log('acpOutageWatchdog smoke');

/** The line grok wrote on stderr during the xAI outage. */
const XAI_503 = 'ERROR responses API error status=503 Service Unavailable error_message=unavailable: Service temporarily unavailable. The model did not respond to this request. model_id=grok-4.7';
const WATCHDOG = 'turn watchdog: idle/stalled';
/** Stderr of an ordinary stall: MCP and connection noise, no model-API outage. */
const NOISE = 'INFO tool bash finished\nWARN mcp server "files": 503 Service Unavailable\nERROR connect ECONNREFUSED 127.0.0.1:9\nWARN rate limit reached for tool search';

const hooksPath = (root) => path.join(root, '.autodev', 'hooks-events.jsonl');
const hookLines = (root) => { try { return fs.readFileSync(hooksPath(root), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const isOutage = (root, since) => O.isProviderOutageText(recentFailureText(root, since));

/**
 * A grok-acp turn the idle watchdog ended, as the CLI before this fix wrote it:
 * the stdout line says only "watchdog", the StopFailure keeps stderr in `stderr_tail`.
 */
function watchdogFail(root, t, hook = {}) {
  fs.appendFileSync(t.stdoutFile, `\n[Grok ACP: turn ended timeout — ${WATCHDOG}]\n`);
  const ts = new Date().toISOString();
  fs.appendFileSync(hooksPath(root),
    JSON.stringify({ hook_event_name: 'StopFailure', event_type: 'stop_failure', exit_code: 1, stop_reason: 'timeout', error: WATCHDOG, ...hook, timestamp: ts }) + '\n'
    + JSON.stringify({ hook_event_name: 'SessionEnd', reason: 'error', timestamp: ts }) + '\n');
  fs.writeFileSync(t.exitFile, '1\n');
}

// ── classification (pure) ───────────────────────────────────────────────────
await ok('the real xAI 503 line is an outage, on its own and as a stderr line', async () => {
  assert.ok(O.isProviderOutageText(XAI_503));
  assert.strictEqual(O.stderrOutageLine(`DEBUG sending request\n${XAI_503}\nDEBUG retrying in 2s`), XAI_503);
  // Only lines that name the model API: a tool or sub-process hitting a 5xx site is not an outage.
  for (const l of ['ERROR responses API error status=500 Internal Server Error', 'ERROR AI_APICallError: Service Unavailable', 'ERROR service=llm providerID=anthropic error=Overloaded']) {
    assert.strictEqual(O.stderrOutageLine(l), l, l);
  }
  for (const l of [
    'ERROR tool web_fetch failed: GET https://example.com/health -> 503 Service Unavailable',
    'WARN bash: curl: (22) The requested URL returned error: 502 Bad Gateway',
    'npm ERR! 503 Service Unavailable - GET https://registry.npmjs.org/x',
    'docker: Error response from daemon: Service Unavailable',
    'INFO nginx: no healthy upstream',
    'ERROR responses API error status=429 Too Many Requests',
  ]) {
    assert.strictEqual(O.stderrOutageLine(l), '', `not a model-API outage: ${l}`);
  }
  for (const s of ['', NOISE, 'Not signed in. To authenticate without a browser, run: grok login --device-code', `${XAI_503}\n401 Unauthorized: invalid api key`]) {
    assert.strictEqual(O.stderrOutageLine(s), '', `no outage line: ${JSON.stringify(s)}`);
  }
});

await ok('a failed turn gets the outage line from its own stderr; otherwise its error is unchanged', async () => {
  const err = A.acpErrorWithStderrOutage({ clean: false, stopReason: 'timeout', error: WATCHDOG, turnStderr: `x\n${XAI_503}\n` });
  assert.strictEqual(err, `${WATCHDOG} — provider error on stderr: ${XAI_503}`);
  assert.ok(O.isProviderOutageText(err));
  assert.strictEqual(A.acpErrorWithStderrOutage({ clean: false, stopReason: 'timeout', error: WATCHDOG, turnStderr: NOISE }), WATCHDOG);
  assert.strictEqual(A.acpErrorWithStderrOutage({ clean: false, stopReason: 'timeout', error: WATCHDOG }), WATCHDOG);
  assert.strictEqual(A.acpErrorWithStderrOutage({ clean: false, stopReason: 'unknown', turnStderr: XAI_503 }), `provider error on stderr: ${XAI_503}`, 'no "turn ended" twice in the stdout line');
  const already = 'API error (status 503 Service Unavailable)';
  assert.strictEqual(A.acpErrorWithStderrOutage({ clean: false, stopReason: 'error', error: already, turnStderr: XAI_503 }), already, 'not said twice');
  const p = A.acpStopFailurePayload({ clean: false, stopReason: 'timeout', error: WATCHDOG }, `old\n${XAI_503}`, false, '');
  assert.strictEqual(p.turn_stderr, '', 'turn_stderr is present even when this turn wrote nothing');
  assert.ok(!('turn_stderr' in A.acpStopFailurePayload({ clean: false, stopReason: 'error' }, '', false)), 'old call shape unchanged');
});

await ok('recentFailureText: a watchdog StopFailure whose stderr_tail has the 503 is an outage', async () => {
  const root = makeTmp('acp-outage-ws-');
  fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
  const since = Date.now() - 1000;
  const ts = new Date().toISOString();
  const write = (rec) => fs.writeFileSync(hooksPath(root), JSON.stringify({ hook_event_name: 'StopFailure', error: WATCHDOG, timestamp: ts, ...rec }) + '\n');
  write({ stderr_tail: `boot\n${XAI_503}` });
  assert.ok(isOutage(root, since), 'stderr_tail read');
  write({ stderr_tail: NOISE });
  assert.ok(!isOutage(root, since), 'MCP / connection / rate-limit noise on stderr is not an outage');
  write({ stderr_tail: `boot\n${XAI_503}`, turn_stderr: '' });
  assert.ok(!isOutage(root, since), 'an older turn\'s 503 in the session tail does not count when this turn wrote none');
  write({ stderr_tail: 'x', turn_stderr: XAI_503 });
  assert.ok(isOutage(root, since), 'turn_stderr read');
  // A successful turn leaves no failure record: its stderr never counts.
  fs.writeFileSync(hooksPath(root), [
    { hook_event_name: 'Stop', stderr_tail: XAI_503, timestamp: ts },
    { hook_event_name: 'SessionEnd', reason: 'completed', timestamp: ts },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  assert.ok(!isOutage(root, since), 'success records are not read');
});

// ── the loop ────────────────────────────────────────────────────────────────
const TA = 'task-2026-12-30-0a0001';
await ok('loop: watchdog stalls with the 503 on stderr wait as an outage: no 3-strikes, no retry budget, no task_fail (no exit 2)', async () => {
  let n = 0;
  const L = await startFakeLoop({
    todo: [`- [ ] [${TA}] build during the outage`],
    settings: { maxProviderRetries: 1 },
    behavior: (t) => {
      if (t.reminder) { t.done(); return; }
      n++;
      if (n <= 5) { watchdogFail(L.root, t, { stderr_tail: `INFO started\n${XAI_503}\nINFO retrying` }); } else { t.done(); }
    },
  });
  try {
    await L.waitFor(() => L.events('task_done', TA).length === 1, 60_000, 'done once xAI is back');
    assert.strictEqual(L.events('task_fail', TA).length, 0, 'never failed (exit-when-done exits 2 only on a task_fail)');
    assert.strictEqual(L.dispatches('build during the outage'), 6, '5 outage probes + the good turn, past both the 3-strikes rule and the 1-retry budget');
    assert.ok(!L.logs.some((l) => /same way \d+ times in a row|Provider hard-failure|Provider turn failed/.test(l)), L.logs.filter((l) => /fail/i.test(l)).join('\n'));
    assert.strictEqual(L.events('provider_unavailable').length, 1, 'one outage report');
    assert.match(L.events('provider_unavailable')[0].p.message, /status=503 Service Unavailable/);
    assert.strictEqual(L.events('provider_recovered').length, 1);
    assert.doesNotMatch(L.todoText(), /## Failed\n- /);
  } finally { await L.stop(); }
});

const TB = 'task-2026-12-30-0b0002';
await ok('loop: an ordinary stall (no outage on stderr) still fails after 3 identical failures', async () => {
  const L = await startFakeLoop({
    todo: [`- [ ] [${TB}] plain stall`],
    settings: { maxProviderRetries: 10 },
    behavior: (t) => watchdogFail(L.root, t, { stderr_tail: NOISE }),
  });
  try {
    await L.waitFor(() => L.events('task_fail', TB).length === 1, 30_000, 'TB failed');
    assert.strictEqual(L.dispatches('plain stall'), 3);
    const err = L.events('task_fail', TB)[0].p.error;
    assert.match(err, /turn watchdog: idle\/stalled/, err);
    assert.match(err, /same failure 3 times in a row/, err);
    assert.strictEqual(L.events('provider_unavailable').length, 0);
  } finally { await L.stop(); }
});

const TC = 'task-2026-12-30-0c0003';
await ok('loop: a stale 503 from an earlier turn (turn_stderr empty) does not turn a stall into an outage', async () => {
  const L = await startFakeLoop({
    todo: [`- [ ] [${TC}] stale stderr`],
    settings: { maxProviderRetries: 10 },
    behavior: (t) => watchdogFail(L.root, t, { stderr_tail: `${XAI_503}\nINFO recovered`, turn_stderr: '' }),
  });
  try {
    await L.waitFor(() => L.events('task_fail', TC).length === 1, 30_000, 'TC failed');
    assert.strictEqual(L.dispatches('stale stderr'), 3);
    assert.strictEqual(L.events('provider_unavailable').length, 0);
  } finally { await L.stop(); }
});

// ── e2e: the real AcpSession watchdog over the fake ACP agent ───────────────
function workspace() {
  const root = makeTmp('acp-outage-e2e-');
  fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
  return root;
}
async function turn(root, text) {
  const pf = path.join(root, 'prompt.txt'); fs.writeFileSync(pf, text);
  const out = path.join(root, 'out.txt'); const ex = path.join(root, 'exit.txt');
  try { fs.unlinkSync(ex); } catch { /* none */ }
  try { fs.unlinkSync(out); } catch { /* none */ }
  tui.sendGrokAcpPrompt(root, pf, undefined, out, ex, () => {}, 'grok-acp');
  assert.ok(await waitFor(() => { try { return fs.readFileSync(ex, 'utf8').trim() !== ''; } catch { return false; } }, 15000), 'turn ended');
  return { code: fs.readFileSync(ex, 'utf8').trim(), out: fs.readFileSync(out, 'utf8') };
}
const lastStopFailure = (root) => hookLines(root).filter((e) => e.hook_event_name === 'StopFailure').pop();

process.env.AUTODEV_ACP_IDLE_MS = '800';
await ok('e2e: the watchdog ends a turn that only logged a 503 on stderr → its error and hook say so', async () => {
  const root = workspace();
  const errFile = path.join(root, 'stderr.txt');
  fs.writeFileSync(errFile, `${XAI_503}\n`);
  process.env.FAKE_ACP_PROMPT_STDERR_FILE = errFile;
  try {
    const since = Date.now();
    const r = await turn(root, 'HANG');
    assert.strictEqual(r.code, '1');
    assert.match(r.out, /\[Grok ACP: turn ended timeout — turn watchdog: [^\]]* — provider error on stderr: ERROR responses API error status=503/, r.out);
    assert.ok(O.isProviderOutageText(r.out), 'the stdout line alone is enough (hook file not needed)');
    const sf = lastStopFailure(root);
    assert.ok(sf && /status=503/.test(sf.turn_stderr) && /provider error on stderr/.test(sf.error), JSON.stringify(sf));
    assert.ok(isOutage(root, since));
  } finally {
    delete process.env.FAKE_ACP_PROMPT_STDERR_FILE;
    tui.closeGrokTuiSession(root, () => {});
  }
});

await ok('e2e: a successful turn\'s 503 on stderr never classifies a later stall', async () => {
  const root = workspace();
  const errFile = path.join(root, 'stderr.txt');
  fs.writeFileSync(errFile, `${XAI_503}\n`);
  process.env.FAKE_ACP_PROMPT_STDERR_FILE = errFile;
  try {
    const t0 = Date.now();
    const good = await turn(root, 'hello');
    assert.strictEqual(good.code, '0', 'grok got past the 503 and answered');
    assert.strictEqual(lastStopFailure(root), undefined, 'no failure record');
    assert.ok(!isOutage(root, t0), 'a clean turn adds no failure text');
    fs.unlinkSync(errFile); // the next turn writes nothing on stderr
    const since = Date.now();
    const r = await turn(root, 'HANG');
    assert.strictEqual(r.code, '1');
    assert.doesNotMatch(r.out, /provider error on stderr/, r.out);
    assert.ok(!O.isProviderOutageText(r.out), r.out);
    const sf = lastStopFailure(root);
    assert.ok(sf && sf.turn_stderr === '' && /status=503/.test(sf.stderr_tail ?? ''), JSON.stringify(sf));
    assert.ok(!isOutage(root, since), 'the old 503 in stderr_tail is ignored');
  } finally {
    delete process.env.FAKE_ACP_PROMPT_STDERR_FILE;
    tui.closeGrokTuiSession(root, () => {});
  }
});
delete process.env.AUTODEV_ACP_IDLE_MS;

console.log(`acpOutageWatchdog smoke: ${pass} passed`);
process.exit(0);
