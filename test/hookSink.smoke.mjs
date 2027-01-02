// Smoke test for the single hook-event sink (src/core/hookSink.ts,
// docs/HARNESS-API-PLAN.md §4.5): every in-process writer of
// `.autodev/hooks-events.jsonl` goes through recordHookEvent().
//   • with a HookBus for the root → bus.record(): one line per record, and the
//     bus's own tail never ingests it a second time;
//   • without a bus → the exact legacy line + `_task_id`/`_turn_id` read from
//     `.autodev/current-turn.json` (keys always present, null between turns);
//   • never throws (unwritable dir → false).
// Run after `npm run build`.
import { recordHookEvent, currentTurnStamp, hookEventsFile } from '../out/core/hookSink.js';
import { HookBus } from '../out/core/hookBus.js';
import { appendHookEventLine, buildNotificationEvent } from '../out/core/liveNarration.js';
import { ProviderEvents } from '../out/providers/base/ProviderEvents.js';
import * as fs from 'fs';
import * as path from 'path';
import { makeTmp } from './_tmp.mjs';


let failures = 0;
const ok = (cond, msg) => { if (!cond) { failures++; console.error('  ✗ ' + msg); } else { console.log('  ✓ ' + msg); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms = 5_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (pred()) { return true; } await sleep(20); }
  return pred();
}
const tmpDirs = [];
const mkTmp = (prefix) => { const d = makeTmp(prefix); tmpDirs.push(d); return d; };
const readLines = (root) => {
  try { return fs.readFileSync(hookEventsFile(root), 'utf8').split('\n').filter(Boolean); } catch { return []; }
};
const setTurn = (root, task_id, turn_id) => {
  fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
  fs.writeFileSync(path.join(root, '.autodev', 'current-turn.json'), JSON.stringify({ task_id, turn_id }));
};

class TestEvents extends ProviderEvents {
  provider = 'dummy';
  listSupported() { return ['PreToolUse']; }
}

// ── no bus: legacy format + write-time stamping ───────────────────────────
console.log('no bus (legacy append)');
{
  const root = mkTmp('hooksink-legacy-');
  ok(HookBus.get(root) === undefined, 'no bus for this root');

  const ev1 = { hook_event_name: 'PreToolUse', event_type: 'tool_start', provider: 'grok-tui', cwd: root, tool_name: 'Read', timestamp: '2026-01-01T00:00:00.000Z' };
  ok(recordHookEvent(root, ev1) === true, 'recordHookEvent returns true (also creates .autodev/)');
  let lines = readLines(root);
  ok(lines.length === 1, 'one line written');
  ok(lines[0] === JSON.stringify({ ...ev1, _src: 'loop', _task_id: null, _turn_id: null }),
    "exact legacy line (same key order) + _src 'loop' + _task_id/_turn_id null when no current-turn.json");
  ok(!('_task_id' in ev1), 'caller event object not mutated');

  setTurn(root, 'task-A', 't-1');
  ok(currentTurnStamp(root).task_id === 'task-A', 'currentTurnStamp reads current-turn.json');
  recordHookEvent(root, { hook_event_name: 'PostToolUse', tool_name: 'Read' });
  setTurn(root, 'task-B', 't-3');
  appendHookEventLine(root, buildNotificationEvent('opencode-sdk', root, 'hello'));
  new TestEvents().emit(root, 'PreToolUse', { tool_name: 'Bash' });
  setTurn(root, null, null);
  recordHookEvent(root, { hook_event_name: 'Stop' });
  fs.writeFileSync(path.join(root, '.autodev', 'current-turn.json'), '{not json');
  recordHookEvent(root, { hook_event_name: 'SessionEnd' });
  fs.rmSync(path.join(root, '.autodev', 'current-turn.json'));
  recordHookEvent(root, { hook_event_name: 'Notification', message: 'x' });
  recordHookEvent(root, { hook_event_name: 'Custom', _task_id: 'pre', _turn_id: 't-9' });

  lines = readLines(root).map((l) => JSON.parse(l));
  ok(lines.length === 8, `8 lines (${lines.length})`);
  ok(lines[1]._task_id === 'task-A' && lines[1]._turn_id === 't-1', 'task A stamped');
  ok(lines[2].hook_event_name === 'Notification' && lines[2].message === 'hello' && lines[2]._task_id === 'task-B' && lines[2]._turn_id === 't-3',
    'liveNarration.appendHookEventLine goes through the sink (task B stamped)');
  ok(lines[3].hook_event_name === 'PreToolUse' && lines[3].provider === 'dummy' && lines[3]._task_id === 'task-B',
    'ProviderEvents.emit/append goes through the sink');
  ok(lines[4]._task_id === null && lines[4]._turn_id === null && '_task_id' in lines[4], 'between turns: keys present, null');
  ok(lines[5]._task_id === null && lines[5]._turn_id === null, 'corrupt current-turn.json → null');
  ok(lines[6]._task_id === null && '_turn_id' in lines[6], 'missing current-turn.json → null');
  ok(lines[7]._task_id === 'pre' && lines[7]._turn_id === 't-9', 'a pre-stamped line keeps its stamp');
  ok(lines.every((l) => !('_hb' in l) && !('seq' in l)), 'legacy lines carry no bus marker / seq');
}

// ── never throws ──────────────────────────────────────────────────────────
console.log('never throws');
{
  const base = mkTmp('hooksink-bad-');
  const notADir = path.join(base, 'file-not-dir');
  fs.writeFileSync(notADir, 'x');
  let threw = false; let r;
  try { r = recordHookEvent(notADir, { hook_event_name: 'PreToolUse' }); } catch { threw = true; }
  ok(!threw && r === false, 'root under a regular file (unwritable) → false, no throw');
  const ro = path.join(base, 'ro');
  fs.mkdirSync(path.join(ro, '.autodev'), { recursive: true });
  fs.chmodSync(path.join(ro, '.autodev'), 0o500);
  threw = false;
  try { r = recordHookEvent(ro, { hook_event_name: 'PreToolUse' }); } catch { threw = true; }
  ok(!threw && (r === false || process.getuid?.() === 0), 'read-only .autodev → false, no throw');
  fs.chmodSync(path.join(ro, '.autodev'), 0o700);
  const circ = { hook_event_name: 'X' }; circ.self = circ;
  threw = false;
  try { r = recordHookEvent(base, circ); } catch { threw = true; }
  ok(!threw && r === false, 'unserializable event → false, no throw');
  threw = false;
  try { r = recordHookEvent(base, null); recordHookEvent(base, [1]); appendHookEventLine(notADir, buildNotificationEvent('x', notADir, 'y')); } catch { threw = true; }
  ok(!threw, 'bad inputs through every entry point → no throw');
}

// ── with a bus: one line per record, no duplicate from the tail ───────────
console.log('with a HookBus');
{
  const root = mkTmp('hooksink-bus-');
  fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
  const bus = HookBus.forRoot(root, { provider: 'dummy', pollMs: 50, agentIdleMs: 0, persistCurrentTurn: false });
  const all = [];
  bus.subscribe({ since: 0, include: { raw: true } }, (ev) => { all.push(ev); });
  const started = (id) => all.filter((e) => e.type === 'tool.started' && e.data.call_id === id);

  bus.setCurrentTurn({ task_id: 'task-X', turn_id: 't-1' });
  ok(recordHookEvent(root, { hook_event_name: 'PreToolUse', event_type: 'tool_start', provider: 'grok-acp', tool_name: 'Read', tool_use_id: 'own-1' }) === true,
    'recordHookEvent → bus (true)');
  new TestEvents().emit(root, 'PreToolUse', { tool_name: 'Bash', tool_use_id: 'own-2' });
  // An out-of-process writer (no _hb) appends directly → the tail must ingest it.
  fs.appendFileSync(hookEventsFile(root), JSON.stringify({ hook_event_name: 'PreToolUse', event_type: 'tool_start', tool_name: 'Edit', tool_use_id: 'ext-1', _task_id: 'task-X', _turn_id: 't-1' }) + '\n');
  await waitFor(() => started('ext-1').length >= 1);
  await sleep(400); // several more tail polls: our own lines must never come back

  ok(started('ext-1').length === 1, 'tail is live (out-of-process line ingested once)');
  ok(started('own-1').length === 1, `own record published exactly once (${started('own-1').length})`);
  ok(started('own-2').length === 1, `ProviderEvents line published exactly once (${started('own-2').length})`);
  ok(started('own-1')[0]?.task_id === 'task-X' && started('own-1')[0]?.turn_id === 't-1', 'bus stamped the current turn');

  const lines = readLines(root).map((l) => JSON.parse(l));
  const own = lines.filter((l) => l._hb === bus.nonce);
  ok(own.length === 2, `one file line per record (${own.length})`);
  ok(own.every((l) => l._task_id === 'task-X' && l._turn_id === 't-1' && typeof l.seq === 'number'), 'bus lines carry seq/_hb/_task_id/_turn_id');
  ok(lines.length === 3, 'no extra lines in the file');

  // Bus closed → sink falls back to the legacy append.
  bus.close();
  ok(HookBus.get(root) === undefined, 'closed bus is unregistered');
  setTurn(root, 'task-Y', 't-2');
  recordHookEvent(root, { hook_event_name: 'Stop' });
  const last = JSON.parse(readLines(root).pop());
  ok(last.hook_event_name === 'Stop' && last._task_id === 'task-Y' && !('_hb' in last), 'after close: legacy append + file stamp');
}

HookBus.closeAll();
for (const d of tmpDirs) { try { fs.chmodSync(path.join(d, 'ro', '.autodev'), 0o700); } catch { /* n/a */ } try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
if (failures) { console.error(`\nhookSink: ${failures} failure(s)`); process.exit(1); }
console.log('\nhookSink: all passed');
