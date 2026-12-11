// Regression tests for the harness critique round 1, stream F2 (bus / infra):
//   A17/B11 — HookBus.record still appends the file line when redaction or
//             normalization throws (best-effort redaction fallback, never raw);
//   B3      — current-turn.json names its writer (pid/pidStart); a dead writer's
//             file reads as nulls (readCurrentTurn, hookSink, hook-append script);
//             a new bus resets the file to nulls;
//   B4      — hook scripts / opencode plugin are upgrade-only (never downgraded
//             by an older CLI copy) and written atomically;
//   B5      — the bus ring starts lean; enableFullRetention() / subscribe() raise it;
//   B6      — killProcessTree refuses self / ancestors;
//   B8      — the mcp-operate forwarder skips AgentThought lines;
//   B9      — ProviderError → `error{code}` (not provider.raw);
//   B10     — tailed lines are string-truncated BEFORE redaction.
// Run after `npm run build`.
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { HookBus, RING_LEAN_MAX_EVENTS, RING_LEAN_MAX_BYTES } from '../out/core/hookBus.js';
import { RING_MAX_EVENTS, RING_MAX_BYTES } from '../out/harness/ring.js';
import { readCurrentTurn, writeCurrentTurn, currentTurnPath } from '../out/harness/currentTurn.js';
import { recordHookEvent } from '../out/core/hookSink.js';
import { EnvelopeNormalizer, classifyHook, preTruncateStrings, PRE_TRUNCATE_HALF_BYTES } from '../out/harness/normalize.js';
import { killProcessTree, killProcessTreeAndWait, selfAndAncestors, isPidAlive, processTableSnapshotCount } from '../out/core/killProcessTree.js';
import { processIdentity } from '../out/core/rootLock.js';
import { isOperateForwardableHook } from '../out/commands/mcpOperate.js';
import hm from '../out/hooksManager.js';
import oc from '../out/openCodeHooksManager.js';

let failures = 0;
const ok = (cond, msg) => { if (!cond) { failures++; console.error('  ✗ ' + msg); } else { console.log('  ✓ ' + msg); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpDirs = [];
const mk = (p) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p))); tmpDirs.push(d); return d; };
const SECRET = 'sk-' + 'ant-' + 'abc123def456ghi789jklmno';
const readLines = (f) => fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

// A pid that is certainly dead: spawn + reap a child.
const deadPid = (() => { const r = spawnSync(process.execPath, ['-e', '0']); return r.pid; })();

// ── A17 / B11 ──────────────────────────────────────────────────────────────
console.log('A17/B11: record() never loses the file line');
{
  const root = mk('f2-record-');
  const file = path.join(root, '.autodev', 'hooks-events.jsonl');
  const bus = new HookBus(root, { tail: false, agentIdleMs: 0, persistCurrentTurn: false, redact: () => { throw new Error('redactor bug'); } });
  bus.record({ hook_event_name: 'PreToolUse', event_type: 'tool_start', tool_name: 'Bash', tool_use_id: 'r1', tool_input: { command: `echo ${SECRET}` } });
  const lines = readLines(file);
  ok(lines.length === 1 && lines[0].tool_use_id === 'r1', 'line appended although the redactor threw');
  ok(!JSON.stringify(lines[0]).includes(SECRET), 'fallback redaction still removed the secret');
  ok(lines[0]._redaction === 'fallback' && '_task_id' in lines[0] && typeof lines[0]._hb === 'string', 'marked as fallback, still stamped');
  bus.close();

  const root2 = mk('f2-record2-');
  const file2 = path.join(root2, '.autodev', 'hooks-events.jsonl');
  const bus2 = new HookBus(root2, { tail: false, agentIdleMs: 0, persistCurrentTurn: false });
  // Make the normalizer throw on ingest.
  bus2._norm.ingest = () => { throw new Error('normalizer bug'); };
  const raw = [];
  bus2.onRawLine((l, json, origin) => raw.push(origin));
  bus2.record({ hook_event_name: 'Notification', event_type: 'notification', message: 'hello' });
  const l2 = readLines(file2);
  ok(l2.length === 1 && l2[0].message === 'hello', 'line appended although normalize threw');
  ok(raw.length === 1 && raw[0] === 'record', 'raw-line listeners (office forwarder) still see it');
  bus2.close();
}

// ── B3 ─────────────────────────────────────────────────────────────────────
console.log('B3: current-turn.json liveness');
{
  const root = mk('f2-turn-');
  writeCurrentTurn(root, { task_id: 'T1', turn_id: 't-1' });
  const onDisk = JSON.parse(fs.readFileSync(currentTurnPath(root), 'utf8'));
  ok(onDisk.task_id === 'T1' && onDisk.pid === process.pid, 'writer pid recorded');
  ok(process.platform !== 'linux' || (typeof onDisk.pidStart === 'string' && onDisk.pidStart.length > 0), 'linux: writer start identity recorded');
  ok(readCurrentTurn(root).task_id === 'T1', 'live writer → task read');

  fs.writeFileSync(currentTurnPath(root), JSON.stringify({ task_id: 'STALE', turn_id: 't-9', pid: deadPid }));
  ok(readCurrentTurn(root).task_id === null && readCurrentTurn(root).turn_id === null, 'dead writer (SIGKILLed loop) → nulls');
  recordHookEvent(root, { hook_event_name: 'PreToolUse', tool_name: 'Bash' });
  const sinkLine = readLines(path.join(root, '.autodev', 'hooks-events.jsonl')).pop();
  ok(sinkLine._task_id === null && sinkLine._turn_id === null, 'hookSink (no bus) does not stamp the stale task');

  if (process.platform === 'linux') {
    fs.writeFileSync(currentTurnPath(root), JSON.stringify({ task_id: 'RECYCLED', turn_id: 't-2', pid: process.pid, pidStart: '1' }));
    ok(readCurrentTurn(root).task_id === null, 'own pid but other start identity (recycled pid) → nulls');
  }
  fs.writeFileSync(currentTurnPath(root), JSON.stringify({ task_id: 'OLD', turn_id: 't-3' }));
  ok(readCurrentTurn(root).task_id === 'OLD', 'file from an older writer (no pid) is trusted as before');
  // round-2 #2: a Docker loop runs AS PID 1 — compare its start identity, never reject pid 1 outright.
  const id1 = processIdentity(1);
  fs.writeFileSync(currentTurnPath(root), JSON.stringify({ task_id: 'PID1', turn_id: 't-1', pid: 1, pidStart: id1 }));
  ok(process.platform !== 'linux' || id1 === null || readCurrentTurn(root).task_id === 'PID1', 'writer is PID 1 with a matching identity → live');
  fs.writeFileSync(currentTurnPath(root), JSON.stringify({ task_id: 'PID1', turn_id: 't-1', pid: 1, pidStart: '999999999999' }));
  ok(process.platform !== 'linux' || id1 === null || readCurrentTurn(root).task_id === null, 'PID 1 with another identity (host init) → nulls');
  fs.writeFileSync(currentTurnPath(root), JSON.stringify({ task_id: 'PID1', turn_id: 't-1', pid: 1 }));
  ok(readCurrentTurn(root).task_id === 'PID1', 'PID 1 without a recorded identity → trusted (cannot tell)');

  // hook-append.mjs (Claude/Copilot hooks) honours the dead pid too.
  hm.installClaudeHooks(root);
  const script = path.join(root, '.autodev', 'scripts', 'hook-append.mjs');
  const jsonl = path.join(root, '.autodev', 'hooks-events.jsonl');
  fs.writeFileSync(currentTurnPath(root), JSON.stringify({ task_id: 'STALE', turn_id: 't-9', pid: deadPid }));
  let r = spawnSync(process.execPath, [script, jsonl], { input: JSON.stringify({ hook_event_name: 'Stop' }), encoding: 'utf8', timeout: 15_000 });
  let l = readLines(jsonl).pop();
  ok(r.status === 0 && l._task_id === null && l._turn_id === null, 'hook-append.mjs: dead writer → null stamp');
  fs.writeFileSync(currentTurnPath(root), JSON.stringify({ task_id: 'LIVE', turn_id: 't-1', pid: process.pid }));
  r = spawnSync(process.execPath, [script, jsonl], { input: JSON.stringify({ hook_event_name: 'Stop' }), encoding: 'utf8', timeout: 15_000 });
  l = readLines(jsonl).pop();
  ok(r.status === 0 && l._task_id === 'LIVE' && l._turn_id === 't-1', 'hook-append.mjs: live writer → stamped');

  // A new bus resets a leftover file to nulls.
  const root2 = mk('f2-busstart-');
  fs.mkdirSync(path.join(root2, '.autodev'), { recursive: true });
  fs.writeFileSync(currentTurnPath(root2), JSON.stringify({ task_id: 'LEFTOVER', turn_id: 't-7' }));
  const bus = new HookBus(root2, { tail: false, agentIdleMs: 0 });
  const after = JSON.parse(fs.readFileSync(currentTurnPath(root2), 'utf8'));
  ok(after.task_id === null && after.turn_id === null && after.pid === process.pid, 'bus start writes nulls (with its pid)');
  bus.close();
}

// ── B4 ─────────────────────────────────────────────────────────────────────
console.log('B4: hook scripts / opencode plugin are upgrade-only + atomic');
{
  const root = mk('f2-scripts-');
  hm.installClaudeHooks(root);
  const sdir = path.join(root, '.autodev', 'scripts');
  const append = path.join(sdir, 'hook-append.mjs');
  const event = path.join(sdir, 'hook-event.mjs');
  ok(hm.hookScriptRevisionOnDisk(append) === hm.HOOK_SCRIPTS_VERSION, `installed at v${hm.HOOK_SCRIPTS_VERSION}`);
  const newer = `// __autodev_hooks_script__ v${hm.HOOK_SCRIPTS_VERSION + 5}\n// from a NEWER cli copy\n`;
  fs.writeFileSync(append, newer);
  fs.writeFileSync(event, newer);
  ok(hm.refreshHookScriptsIfStale(root) === false, 'refresh: newer revision on disk → nothing rewritten');
  ok(fs.readFileSync(append, 'utf8') === newer, 'newer hook-append.mjs NOT downgraded');
  hm.installClaudeHooks(root); // install path too
  hm.getManualHookCmd('copilot-cli', 'SessionStart', root, 's');
  ok(fs.readFileSync(append, 'utf8') === newer && fs.readFileSync(event, 'utf8') === newer, 'install / manual-hook paths do not downgrade either');
  fs.writeFileSync(append, `// __autodev_hooks_script__ v${hm.HOOK_SCRIPTS_VERSION - 1}\n// older\n`);
  ok(hm.refreshHookScriptsIfStale(root) === true && fs.readFileSync(append, 'utf8') === hm.hookScriptBodies().append, 'older revision → upgraded');
  ok(fs.readFileSync(event, 'utf8') === newer, '…while the newer sibling stays');
  ok(fs.readdirSync(sdir).every((f) => !f.endsWith('.tmp')), 'no tmp files left behind (atomic write)');
  // round-2 #4: same revision, different body → repaired (still never downgraded).
  fs.writeFileSync(event, hm.hookScriptBodies().event.replace('stampTurn(d, jsonlPath);', '/* hand edit */'));
  ok(hm.hookScriptRevisionOnDisk(event) === hm.HOOK_SCRIPTS_VERSION, 'hand-edited file keeps the current revision line');
  ok(hm.refreshHookScriptsIfStale(root) === true && fs.readFileSync(event, 'utf8') === hm.hookScriptBodies().event, 'same revision + different body → repaired');
  ok(hm.refreshHookScriptsIfStale(root) === false, 'identical bodies → nothing rewritten');

  const ocRoot = mk('f2-oc-');
  oc.installOpenCodeHooks(ocRoot);
  const plugin = path.join(ocRoot, '.opencode', 'plugins', 'autodev-hooks.ts');
  const src = fs.readFileSync(plugin, 'utf8');
  const newerPlugin = src.replace(/^.*\n/, `// __autodev_opencode_hooks__ v${oc.OPENCODE_PLUGIN_VERSION + 3}\n`);
  fs.writeFileSync(plugin, newerPlugin);
  ok(oc.isOpenCodeHooksInstalled(ocRoot) === true, 'newer plugin revision counts as installed');
  oc.installOpenCodeHooks(ocRoot);
  ok(fs.readFileSync(plugin, 'utf8') === newerPlugin, 'installOpenCodeHooks does not downgrade a newer plugin');
  fs.writeFileSync(plugin, src.replace(/^.*\n/, `// __autodev_opencode_hooks__ v${oc.OPENCODE_PLUGIN_VERSION - 1}\n`));
  ok(oc.isOpenCodeHooksInstalled(ocRoot) === false, 'older plugin revision → not installed');
  fs.writeFileSync(plugin, src.replace('process.kill(t.pid, 0)', 'void 0'));
  ok(oc.isOpenCodeHooksInstalled(ocRoot) === false, 'same plugin revision with a different body → not installed (repair)');
  oc.installOpenCodeHooks(ocRoot);
  ok(fs.readFileSync(plugin, 'utf8') === src, 'older plugin upgraded');
  ok(fs.readdirSync(path.dirname(plugin)).every((f) => !f.endsWith('.tmp')), 'no tmp plugin files left behind');
  ok(src.includes('process.kill(t.pid, 0)'), 'plugin template checks the current-turn writer pid (B3)');
}

// ── B5 ─────────────────────────────────────────────────────────────────────
console.log('B5: lean ring until a transport attaches');
{
  const root = mk('f2-ring-');
  const bus = new HookBus(root, { tail: false, agentIdleMs: 0, persistCurrentTurn: false });
  ok(bus.fullRetention === false && bus.ring.maxEvents === RING_LEAN_MAX_EVENTS && bus.ring.maxBytes === RING_LEAN_MAX_BYTES,
    `default: lean ring (${RING_LEAN_MAX_EVENTS} events / ${RING_LEAN_MAX_BYTES} bytes)`);
  for (let i = 0; i < RING_LEAN_MAX_EVENTS + 50; i++) { bus.publish('artifact', null, { path: `/f${i}` }); }
  ok(bus.ring.length === RING_LEAN_MAX_EVENTS, 'lean cap enforced');
  const last = bus.lastSeq;
  bus.enableFullRetention();
  ok(bus.fullRetention && bus.ring.maxEvents === RING_MAX_EVENTS && bus.ring.maxBytes === RING_MAX_BYTES, 'enableFullRetention → §6 caps');
  ok(bus.lastSeq === last && bus.ring.at(last)?.ev.data.path === `/f${RING_LEAN_MAX_EVENTS + 49}`, 'retained events + seqs kept');
  bus.enableFullRetention(); // idempotent
  for (let i = 0; i < 100; i++) { bus.publish('artifact', null, { path: `/g${i}` }); }
  ok(bus.ring.length === RING_LEAN_MAX_EVENTS + 100, 'grows past the lean cap afterwards');
  bus.close();

  const bus2 = new HookBus(mk('f2-ring2-'), { tail: false, agentIdleMs: 0, persistCurrentTurn: false });
  const sub = bus2.subscribe({}, () => true);
  ok(bus2.fullRetention, 'the first subscribe() implies full retention');
  sub.close();
  bus2.close();
  const bus3 = new HookBus(mk('f2-ring3-'), { tail: false, agentIdleMs: 0, persistCurrentTurn: false, fullRetention: true, ringMaxEvents: 50 });
  ok(bus3.fullRetention && bus3.ring.maxEvents === 50, 'fullRetention option + custom caps honoured');
  bus3.close();
}

// ── B6 ─────────────────────────────────────────────────────────────────────
console.log('B6: killProcessTree never targets self / ancestors');
{
  const anc = selfAndAncestors();
  ok(anc.has(process.pid) && (process.ppid <= 0 || anc.has(process.ppid)), 'self + parent are protected');
  // Run the refusal checks in a child so a regression cannot kill this test
  // runner: the child tries to kill itself and its parent (us) and reports.
  const code = `
    import { killProcessTree, killProcessTreeAndWait } from ${JSON.stringify(path.resolve('out/core/killProcessTree.js'))};
    const a = killProcessTree(process.pid);
    const b = killProcessTree(process.ppid);
    const c = await killProcessTreeAndWait(process.ppid, { timeoutMs: 200 });
    process.stdout.write(JSON.stringify({ a, b, c }));
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 20_000 });
  let res = null;
  try { res = JSON.parse(r.stdout); } catch { /* fallthrough */ }
  ok(r.status === 0 && res && res.a === false && res.b === false && res.c === false, 'child: kill(self) / kill(parent) refused (returns false), child survived');
  ok(isPidAlive(process.pid), 'test runner (the child\'s parent) is alive');
  // A real child tree is still killed.
  const victim = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  await sleep(100);
  const killed = await killProcessTreeAndWait(victim.pid, { timeoutMs: 5000 });
  ok(killed === true && !isPidAlive(victim.pid), 'an ordinary child tree is still reaped');
  ok(killProcessTree(process.pid) === false, 'in-process: kill(self) refused');
  // round-2 #5: ancestors cached; at most ONE process-table snapshot per kill.
  selfAndAncestors();
  const v2 = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  await sleep(100);
  let n0 = processTableSnapshotCount();
  ok(selfAndAncestors() === selfAndAncestors(), 'ancestor set cached (same object while ppid is unchanged)');
  ok(processTableSnapshotCount() === n0, 'cached ancestor lookups take no snapshot');
  await killProcessTreeAndWait(v2.pid, { timeoutMs: 5000 });
  ok(processTableSnapshotCount() - n0 === 1, `killProcessTreeAndWait: exactly one snapshot (${processTableSnapshotCount() - n0})`);
  const v3 = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  await sleep(100);
  n0 = processTableSnapshotCount();
  killProcessTree(v3.pid);
  ok(processTableSnapshotCount() - n0 === 1, 'killProcessTree: exactly one snapshot');
  await sleep(100);
  ok(!isPidAlive(v3.pid), 'and it still kills');
}

// ── B8 ─────────────────────────────────────────────────────────────────────
console.log('B8: mcp-operate forwarder skips reasoning');
ok(isOperateForwardableHook({ hook_event_name: 'AgentThought', event_type: 'thinking', message: 'hmm' }) === false, 'AgentThought skipped');
ok(isOperateForwardableHook({ hook: 'x', event_type: 'thinking' }) === false, 'event_type thinking skipped');
ok(isOperateForwardableHook({ hook_event_name: 'PreToolUse', tool_name: 'mcp__office__get_tasks' }) === false, 'mcp__ tools still skipped');
ok(isOperateForwardableHook({ hook_event_name: 'PreToolUse', tool_name: 'Bash' }) === true, 'native tools forwarded');
ok(isOperateForwardableHook({ hook_event_name: 'Notification', event_type: 'notification', message: 'hi' }) === true, 'narration forwarded');

// ── B9 ─────────────────────────────────────────────────────────────────────
console.log('B9: ProviderError → error{code}');
{
  ok(classifyHook({ hook_event_name: 'ProviderError', event_type: 'provider_error', code: 'internal' }).kind === 'error', 'classified as error');
  const out = [];
  const n = new EnvelopeNormalizer({ emit: (d) => out.push(d) });
  n.ingest({ hook_event_name: 'ProviderError', event_type: 'provider_error', code: 'internal', reason: 'acp_line_too_long', message: 'line too long', retryable: false }, { task_id: 'T', turn_id: 't-1', provider: 'grok-acp' });
  ok(out.length === 1 && out[0].type === 'error' && out[0].data.code === 'internal' && out[0].data.message === 'line too long' && out[0].data.retryable === false, 'error{internal, message, retryable:false}');
  out.length = 0;
  n.ingest({ hook_event_name: 'ProviderError', event_type: 'provider_error', code: 'whatever' }, { task_id: null, turn_id: null, provider: null });
  ok(out[0]?.type === 'error' && out[0].data.code === 'internal', 'unknown code → internal');
  out.length = 0;
  n.ingest({ hook_event_name: 'ProviderError', event_type: 'provider_error', code: 'rate_limit' }, { task_id: null, turn_id: null, provider: null });
  ok(out[0]?.data.code === 'rate_limit', 'a known envelope code is kept');
  n.dispose?.();
}

// ── B10 ────────────────────────────────────────────────────────────────────
console.log('B10: tailed lines are cut before redaction');
{
  const big = 'a'.repeat(3 * 1024 * 1024);
  const t = preTruncateStrings({ k: big, n: { arr: ['s', big] }, small: 'x' });
  ok(Buffer.byteLength(t.k) < 2 * PRE_TRUNCATE_HALF_BYTES + 200 && t.small === 'x' && t.n.arr[0] === 's' && t.n.arr[1].length < 200_000, 'big strings cut, small untouched');
  const same = { a: 'x', b: { c: 1 } };
  ok(preTruncateStrings(same) === same, 'no copy when nothing is cut');

  const root = mk('f2-tail-');
  const file = path.join(root, '.autodev', 'hooks-events.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  let maxSeen = 0;
  const redact = (v) => {
    const walk = (x) => { if (typeof x === 'string') { maxSeen = Math.max(maxSeen, x.length); } else if (x && typeof x === 'object') { Object.values(x).forEach(walk); } };
    walk(v);
    return JSON.parse(JSON.stringify(v));
  };
  const bus = new HookBus(root, { tail: true, pollMs: 50, agentIdleMs: 0, persistCurrentTurn: false, tailChunkBytes: 8 * 1024 * 1024, redact });
  const evs = [];
  bus.subscribe({ include: { raw: true } }, (ev) => { evs.push(ev); });
  fs.appendFileSync(file, JSON.stringify({ hook_event_name: 'PostToolUse', event_type: 'tool_end', tool_name: 'Bash', tool_use_id: 'big-1', tool_response: big, _task_id: null }) + '\n');
  const until = Date.now() + 10_000;
  while (Date.now() < until && !evs.some((e) => e.type === 'tool.ended')) { bus.pollTail(); await sleep(50); }
  const ended = evs.find((e) => e.type === 'tool.ended');
  ok(!!ended, 'huge tailed PostToolUse still normalized');
  ok(maxSeen > 0 && maxSeen <= 2 * PRE_TRUNCATE_HALF_BYTES + 200, `redactor saw ≤ ~128 KB strings (max ${maxSeen}), not the 3 MB original`);
  bus.close();
}

for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
if (failures) { console.error(`\nharnessFixBus: ${failures} failure(s)`); process.exit(1); }
console.log('\nharnessFixBus: all passed');
process.exit(0);
