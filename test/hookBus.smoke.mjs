// Smoke test for the HookBus (src/core/hookBus.ts): single ingest point for
// in-process record() + tailed out-of-process writers, one seq authority,
// self-dedupe by per-process `_hb` nonce, redaction, task/turn stamping.
// Run after `npm run build`.
//
// Fake credentials are assembled from fragments so this file trips no scanner.
import { HookBus, PROCESS_HB_NONCE, HOOK_LINE_KEYS } from '../out/core/hookBus.js';
import { readCurrentTurn } from '../out/harness/currentTurn.js';
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

let failures = 0;
const ok = (cond, msg) => { if (!cond) { failures++; console.error('  ✗ ' + msg); } else { console.log('  ✓ ' + msg); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms = 10_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (pred()) { return true; } await sleep(20); }
  return pred();
}
const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'out');
const SECRET = 'sk-' + 'ant-' + 'abc123def456ghi789jklmno';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hookbus-'));
const dir = path.join(root, '.autodev');
const file = path.join(dir, 'hooks-events.jsonl');
fs.mkdirSync(dir, { recursive: true });
// History that must NOT be replayed (tail starts at EOF).
fs.writeFileSync(file, JSON.stringify({ hook_event_name: 'PreToolUse', event_type: 'tool_start', tool_name: 'Old', tool_use_id: 'history-1' }) + '\n');

const bus = HookBus.forRoot(root, { provider: 'dummy', pollMs: 100, agentIdleMs: 0 });
ok(HookBus.forRoot(root) === bus && HookBus.get(root) === bus, 'forRoot returns one bus per root');
ok(/^[0-9a-f]{8}$/.test(bus.epoch) && bus.nonce === PROCESS_HB_NONCE && bus.nonce !== bus.epoch, 'random epoch; nonce is per-process, not the epoch');

const all = [];
bus.subscribe({ since: 0, include: { raw: true, thinking: true } }, (ev) => { all.push(ev); });
const lifecycleFrames = [];
bus.onLifecycle((f, p) => { lifecycleFrames.push([f, p]); });

const startsBy = (prefix) => all.filter((e) => e.type === 'tool.started' && String(e.data.call_id).startsWith(prefix));

// ── concurrent in-process record() + tailed child writer (no _hb) ─────────
console.log('concurrent writers');
const N = 150;
const childCode = `
import * as fs from 'fs';
const file = process.argv[1]; const n = Number(process.argv[2]);
for (let i = 0; i < n; i++) {
  fs.appendFileSync(file, JSON.stringify({ hook_event_name: 'PreToolUse', event_type: 'tool_start', provider: 'claude-cli', tool_name: 'Bash', tool_use_id: 'child-' + i, tool_input: { command: 'echo ' + i } }) + '\\n');
  if (i % 10 === 0) { await new Promise((r) => setTimeout(r, 5)); }
}`;
const child = spawn(process.execPath, ['--input-type=module', '-e', childCode, file, String(N)], { stdio: 'ignore' });
const childDone = new Promise((r) => child.on('exit', r));
for (let i = 0; i < N; i++) {
  bus.record({ hook_event_name: 'PreToolUse', event_type: 'tool_start', provider: 'grok-acp', tool_name: 'Read', tool_use_id: 'own-' + i, tool_input: { file_path: '/f' + i } });
  if (i % 7 === 0) { await new Promise((r) => setImmediate(r)); }
}
await childDone;
await waitFor(() => startsBy('child-').length >= N && startsBy('own-').length >= N);
await sleep(300); // a few more polls: nothing may be ingested twice
ok(startsBy('own-').length === N, `own record() events published exactly once (${startsBy('own-').length}/${N})`);
ok(startsBy('child-').length === N, `child lines (no _hb) tailed exactly once (${startsBy('child-').length}/${N})`);
ok(new Set(startsBy('child-').map((e) => e.data.call_id)).size === N, 'no duplicate child call ids');
ok(!all.some((e) => e.data.call_id === 'history-1'), 'pre-existing history not replayed (tail starts at EOF)');
ok(startsBy('child-').every((e) => e.task_id === null && e.data.task_id_inferred === true), 'unkeyed tailed lines get bus-time stamping + task_id_inferred');
ok(startsBy('own-').every((e) => e.task_id === null && !('task_id_inferred' in e.data)), 'own lines outside a turn: task_id null, not inferred');

const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const ownLines = lines.filter((l) => l._hb === bus.nonce);
ok(ownLines.length === N, 'one hooks-events.jsonl line per record()');
const l0 = ownLines[0];
ok(l0.hook_event_name === 'PreToolUse' && l0.event_type === 'tool_start' && l0.tool_use_id === 'own-0' && typeof l0.timestamp === 'string', 'existing line format preserved (+timestamp default)');
ok(HOOK_LINE_KEYS.task in l0 && l0._task_id === null && l0._turn_id === null && typeof l0.seq === 'number' && !('task_id' in l0), 'additive keys: seq, _task_id, _turn_id, _hb (native task_id untouched)');
const ownSeqs = all.filter((e) => String(e.data.call_id).startsWith('own-')).map((e) => e.seq);
ok(ownLines.every((l, i) => l.seq === ownSeqs[i]), 'line seq = the seq its tool.started got');

// ── another process's HookBus (different _hb) IS ingested ─────────────────
console.log('cross-process bus');
const otherCode = `
import { HookBus, PROCESS_HB_NONCE } from ${JSON.stringify(path.join(OUT, 'core', 'hookBus.js'))};
const b = new HookBus(process.argv[1], { tail: false, persistCurrentTurn: false, agentIdleMs: 0, provider: 'copilot-sdk' });
for (let i = 0; i < 20; i++) { b.record({ hook_event_name: 'PreToolUse', event_type: 'tool_start', tool_name: 'X', tool_use_id: 'other-' + i }); }
b.close();
process.stdout.write(PROCESS_HB_NONCE);`;
const other = spawnSync(process.execPath, ['--input-type=module', '-e', otherCode, root], { encoding: 'utf8' });
ok(other.status === 0 && /^[0-9a-f]{12}$/.test(other.stdout) && other.stdout !== bus.nonce, 'other process wrote with its own nonce');
await waitFor(() => startsBy('other-').length >= 20);
await sleep(250);
ok(startsBy('other-').length === 20, `other process's bus lines ingested exactly once (${startsBy('other-').length})`);
ok(startsBy('other-').every((e) => e.task_id === null && !e.data.task_id_inferred), 'their stamped `_task_id: null` is kept (not inferred)');

// ── redaction ─────────────────────────────────────────────────────────────
console.log('redaction');
bus.record({ hook_event_name: 'PreToolUse', event_type: 'tool_start', tool_name: 'Bash', tool_use_id: 'sec-own', tool_input: { command: 'export ANTHROPIC_API_KEY=' + SECRET } });
fs.appendFileSync(file, JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'sec-child', tool_input: { command: 'curl -H "x: ' + SECRET + '"' } }) + '\n');
await waitFor(() => startsBy('sec-').length >= 2);
const secEvents = startsBy('sec-');
ok(secEvents.length === 2 && secEvents.every((e) => !JSON.stringify(e).includes(SECRET)), 'secrets redacted in envelopes (record + tail)');
ok(!fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.includes('"_hb"')).some((l) => l.includes(SECRET)), 'secrets redacted in the line record() wrote');

// ── task/turn stamping ────────────────────────────────────────────────────
console.log('task / turn stamping');
bus.record({ hook_event_name: 'PreToolUse', event_type: 'tool_start', tool_name: 'T', tool_use_id: 'pre-turn' });
const started = bus.setCurrentTurn({ task_id: 'task-A', turn_id: 'a1', attempt: 1 });
ok(started?.type === 'turn.started' && started.task_id === 'task-A' && started.data.attempt === 1, 'setCurrentTurn → turn.started');
ok(readCurrentTurn(root)?.task_id === 'task-A' && readCurrentTurn(root)?.turn_id === 'a1', 'current-turn.json written for out-of-process writers');
bus.record({ hook_event_name: 'PreToolUse', event_type: 'tool_start', tool_name: 'T', tool_use_id: 'in-A' });
// The child stamps from current-turn.json at WRITE time (what hook-append will do);
// spawnSync blocks this process so the bus cannot tail before task B starts.
const stampCode = `
import * as fs from 'fs'; import * as path from 'path';
const root = process.argv[1];
const cur = JSON.parse(fs.readFileSync(path.join(root, '.autodev', 'current-turn.json'), 'utf8'));
const f = path.join(root, '.autodev', 'hooks-events.jsonl');
fs.appendFileSync(f, JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'late-A', _task_id: cur.task_id, _turn_id: cur.turn_id }) + '\\n');
fs.appendFileSync(f, JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'unkeyed-late' }) + '\\n');
fs.appendFileSync(f, JSON.stringify({ hook_event_name: 'Stop', stop_hook_active: false, _task_id: cur.task_id, _turn_id: cur.turn_id }) + '\\n');`;
const st = spawnSync(process.execPath, ['--input-type=module', '-e', stampCode, root], { encoding: 'utf8' });
ok(st.status === 0, 'child wrote stamped lines during task A');
const endA = bus.setCurrentTurn(null, {});
bus.setCurrentTurn({ task_id: 'task-B', turn_id: 'b1' });
await waitFor(() => all.some((e) => e.data.call_id === 'unkeyed-late'));
const get = (id) => all.find((e) => e.data.call_id === id);
ok(get('pre-turn').task_id === null && get('pre-turn').turn_id === null, 'record() before any turn → task_id null');
ok(get('in-A').task_id === 'task-A' && get('in-A').turn_id === 'a1', 'record() inside turn → stamped task-A/a1');
ok(get('late-A').task_id === 'task-A' && get('late-A').turn_id === 'a1' && !get('late-A').data.task_id_inferred, 'line written during A, tailed during B keeps task A');
ok(get('unkeyed-late').task_id === 'task-B' && get('unkeyed-late').data.task_id_inferred === true, 'no-key line gets the bus-time turn + task_id_inferred');
ok(endA?.type === 'turn.ended' && endA.task_id === 'task-A' && endA.data.source === 'loop' && typeof endA.data.duration_ms === 'number', 'setCurrentTurn(null) → turn.ended from the loop');
await sleep(150);
ok(!all.some((e) => e.type === 'turn.ended' && e.data.source === 'provider' && e.turn_id === 'a1'), 'provider Stop inside a loop-managed turn does not publish a second turn.ended');
// provider outcome hint feeds the loop's turn.ended when the loop gives none
bus.record({ hook_event_name: 'StopFailure', event_type: 'stop_failure', reason: 'watchdog_timeout' });
const endB = bus.setCurrentTurn(null);
ok(endB.data.outcome === 'watchdog', 'provider StopFailure outcome used as the turn.ended hint');
ok(readCurrentTurn(root)?.task_id === null, 'current-turn.json cleared (nulls) between turns');
bus.record({ hook_event_name: 'PreToolUse', event_type: 'tool_start', tool_name: 'T', tool_use_id: 'post-turn' });
await sleep(50);
ok(get('post-turn').task_id === null, 'record() after the turn → task_id null again');

// ── lifecycle ─────────────────────────────────────────────────────────────
console.log('lifecycle');
const sizeBefore = fs.statSync(file).size;
bus.setCurrentTurn({ task_id: 'task-C', turn_id: 'c1' });
const lc = bus.lifecycle('reauth_required', { task: { id: 'task-C', text: 'x' }, message: '401 ' + SECRET, provider: 'claude-cli' });
ok(lc.length === 1 && lc[0].type === 'error' && lc[0].data.code === 'reauth_required' && lc[0].task_id === 'task-C' && lc[0].turn_id === 'c1', 'reauth_required frame → error envelope on the task/turn');
ok(!JSON.stringify(lc[0]).includes(SECRET) && !JSON.stringify(lifecycleFrames).includes(SECRET), 'lifecycle payload redacted (bus + listeners)');
const dup = bus.record({ hook_event_name: 'reauth_required', event_type: 'reauth_required', provider: 'claude-cli', message: '401' });
ok(dup.length === 0, 'the matching hook line within 10 s is deduped (one error, two sources)');
const tf = bus.lifecycle('task_fail', { task: { id: 'task-C' }, error: 'x' });
ok(tf.length === 0 && lifecycleFrames.map((f) => f[0]).join(',') === 'reauth_required,task_fail', 'task_* frames go to listeners only (task.state is the registry\'s)');
const rl = bus.lifecycle('rate_limit', { task: { text: 'x' }, message: 'slow', resumeAt: '2026-12-11T12:00:00.000Z' });
ok(rl[0]?.data.code === 'rate_limit' && rl[0].data.retry_at === '2026-12-11T12:00:00.000Z' && rl[0].data.retryable === true, 'rate_limit frame → error{retry_at}');
const fileText = fs.readFileSync(file, 'utf8').slice(sizeBefore);
ok(!fileText.includes('"rate_limit"') && fileText.split('\n').filter(Boolean).length === 1, 'lifecycle frames are not written to hooks-events.jsonl');
const ts = bus.publish('task.state', 'task-C', { from: 'running', to: 'failed', reason: 'provider_error', attempt: 1 });
ok(ts.type === 'task.state' && ts.turn_id === 'c1' && ts.seq === bus.lastSeq, 'publish() for registry-driven task.state');
bus.setCurrentTurn(null);

// ── truncation / partial lines ────────────────────────────────────────────
console.log('truncation + partial lines');
await sleep(150);
fs.truncateSync(file, 0);
await sleep(250);
fs.appendFileSync(file, JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Z', tool_use_id: 'after-trunc' }) + '\n');
await waitFor(() => !!get('after-trunc'));
ok(!!get('after-trunc'), 'file truncated → offset reset, new lines ingested');
const half = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Z', tool_use_id: 'partial-1' });
fs.appendFileSync(file, half.slice(0, 20));
await sleep(300);
ok(!get('partial-1'), 'a partial last line is buffered, not parsed');
fs.appendFileSync(file, half.slice(20) + '\n');
await waitFor(() => !!get('partial-1'));
await sleep(250);
ok(all.filter((e) => e.data.call_id === 'partial-1').length === 1, 'completed line ingested exactly once');
fs.renameSync(file, file + '.1');
fs.appendFileSync(file, JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Z', tool_use_id: 'after-rotate' }) + '\n');
await waitFor(() => !!get('after-rotate'));
ok(!!get('after-rotate'), 'rotation (new inode) → read the new file from byte 0');

// ── seq is one strictly monotonic counter over everything ─────────────────
console.log('seq authority');
await sleep(200);
const seqs = all.map((e) => e.seq);
ok(seqs.every((s, i) => s === i + 1) && seqs.length === bus.lastSeq, `subscriber saw seq 1..${bus.lastSeq} with no gap/dup across record + tail + lifecycle + publish`);
ok(bus.cursor() === `${bus.epoch}:${bus.lastSeq}` && bus.heartbeat().seq === bus.lastSeq, 'cursor()/heartbeat() report <epoch>:<seq>');
ok(all.every((e) => e.v === 1 && e.epoch === bus.epoch && typeof e.ts === 'string'), 'envelope v/epoch/ts');

// ── idle agent.state re-emit (injected clock) ─────────────────────────────
console.log('idle heartbeat');
{
  let now = 5_000_000;
  const b = new HookBus(path.join(root, 'idle-ws'), { tail: false, persist: false, persistCurrentTurn: false, clock: () => now, agentIdleMs: 60_000, timers: { setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {} } });
  const s1 = b.setAgentState({ loop_state: 'idle', liveness: 'ok', model: 'm' });
  ok(s1?.type === 'agent.state' && b.setAgentState({ loop_state: 'idle', liveness: 'ok', model: 'm' }) === null, 'agent.state only on change');
  now += 30_000; ok(b.tickIdle() === null, 'no re-emit before 60 s');
  now += 31_000; const re = b.tickIdle();
  ok(re?.type === 'agent.state' && re.data.reemit === true && re.data.loop_state === 'idle', 'agent.state re-emitted after 60 s idle');
  ok(b.tickIdle() === null, 'timer restarts after the re-emit');
  b.setAgentState({ loop_state: 'running', liveness: 'ok', model: 'm' }); now += 120_000;
  ok(b.tickIdle() === null, 'no idle re-emit while running');
  b.close();
}

bus.close();
ok(HookBus.get(root) === undefined && !fs.existsSync(path.join(dir, 'current-turn.json')), 'close() unregisters the bus and removes current-turn.json');
fs.rmSync(root, { recursive: true, force: true });
if (failures) { console.error(`\n${failures} failure(s)`); process.exit(1); }
console.log('\nhookBus smoke: all passed');
