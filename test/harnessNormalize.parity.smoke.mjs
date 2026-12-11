// Parity smoke for the harness normalizer (src/harness/normalize.ts):
// every provider's hook events — factory fixtures, the CLI's own unified
// writers, and RAW native Claude / Copilot hook payloads — map to the right
// §4.4 envelope type; tool I/O truncation; message coalescing / splitting.
// Run after `npm run build`.
import { EnvelopeNormalizer, classifyHook, truncateHeadTail, splitUtf8, utf8Bytes } from '../out/harness/normalize.js';
import { HookEventFactory } from '../out/providers/base/factories.js';
import { normalizeEvent } from '../out/providers/base/ProviderNormalizer.js';

let failures = 0;
const ok = (cond, msg) => { if (!cond) { failures++; console.error('  ✗ ' + msg); } else { console.log('  ✓ ' + msg); } };

function fakeTimers() {
  let now = 1_000_000; let id = 0; const pending = new Map();
  return {
    clock: () => now,
    timers: {
      setTimeout: (fn, ms) => { const h = ++id; pending.set(h, { fn, at: now + ms }); return h; },
      clearTimeout: (h) => { pending.delete(h); },
    },
    advance(ms) {
      now += ms;
      for (const [h, t] of [...pending]) { if (t.at <= now) { pending.delete(h); t.fn(); } }
    },
    get pending() { return pending.size; },
  };
}

function mk(opts = {}) {
  const ft = fakeTimers();
  const out = [];
  const n = new EnvelopeNormalizer({ emit: (d) => out.push(d), clock: ft.clock, timers: ft.timers, ...opts });
  const ctx = { task_id: 'task-1', turn_id: 't-1', provider: 'test' };
  return { n, out, ft, ctx, feed: (ev, c = ctx) => n.ingest(ev, c), types: () => out.map((d) => d.type) };
}

// ── factory fixtures, every provider ─────────────────────────────────────
console.log('factory fixtures (all providers)');
const PROVIDERS = ['claude-cli', 'claude-tui', 'copilot-cli', 'copilot-sdk', 'opencode-cli', 'opencode-sdk', 'grok-cli', 'grok-tui', 'grok-acp', 'dummy'];
for (const provider of PROVIDERS) {
  const f = HookEventFactory.make({ provider, cwd: '/w', timestamp: new Date(0).toISOString() });
  const t = mk();
  for (const ev of f.todoAppLifecycle()) { t.feed(ev); }
  t.n.flush({ final: true });
  const types = t.types();
  const expect = [
    'provider.raw',      // SessionStart
    'provider.raw',      // UserPromptSubmit
    'message',           // Notification (flushed by the following tool event)
    'tool.started', 'tool.ended',
    'tool.started', 'tool.ended',
    'tool.started', 'tool.ended',
    'provider.raw',      // TaskCreated (Claude task list hook, not a TodoWrite)
    'message',           // Notification, flushed (final) by SessionEnd
    'turn.ended',        // SessionEnd
  ];
  const same = types.join(',') === expect.join(',');
  if (!same) { console.error('    got ' + types.join(',')); }
  ok(same, `${provider}: todoAppLifecycle → ${expect.length} envelopes in order`);
  ok(t.out.every((d) => d.provider === provider), `${provider}: provider carried from the line`);
  const ends = t.out.filter((d) => d.type === 'tool.ended');
  ok(ends[1].data.duration_ms === 0 && ends[1].data.call_id === t.out.filter((d) => d.type === 'tool.started')[1].data.call_id, `${provider}: read_file start/end paired by tool_use_id`);
  const lastMsg = t.out.filter((d) => d.type === 'message').pop();
  ok(lastMsg.data.final === true && lastMsg.data.role === 'assistant', `${provider}: message before turn end is final`);
}
{
  const f = HookEventFactory.make({ provider: 'grok-acp' });
  const t = mk();
  t.feed(f.agentMessage('done!'));
  t.feed(f.stopFailure('watchdog_timeout'));
  t.feed(f.sessionEnd('error'));
  t.feed(f.permissionRequest());
  t.feed(f.stop());
  ok(t.types().join(',') === 'message,error,turn.ended,provider.raw,turn.ended', 'AgentMessage / StopFailure(+turn.ended) / SessionEnd deduped / PermissionRequest raw / Stop');
  const err = t.out[1];
  ok(err.data.code === 'stop_failure' && err.data.retryable === true, 'StopFailure → error{stop_failure}');
  ok(t.out[2].data.outcome === 'watchdog', 'watchdog StopFailure → turn.ended{outcome:watchdog}');
  ok(t.out[0].data.final === true, 'text flushed final at StopFailure');
}

// ── the CLI's own writers + provider dialects ────────────────────────────
console.log('provider dialects');
{
  const t = mk();
  const start = normalizeEvent('copilot-sdk', { type: 'tool.execution_start', data: { toolCallId: 'tc-1', toolName: 'view', arguments: { path: '/w/a' } } });
  const end = normalizeEvent('copilot-sdk', { type: 'tool.execution_complete', data: { toolCallId: 'tc-1', success: true, result: { content: 'file body' } } });
  t.feed(start); t.feed(end);
  ok(t.types().join(',') === 'tool.started,tool.ended', 'copilot-sdk tool.execution_* → tool.started/ended');
  ok(t.out[0].data.call_id === 'tc-1' && t.out[1].data.call_id === 'tc-1' && t.out[1].data.name === 'view' && t.out[1].data.output === 'file body', 'copilot-sdk call id + name + output');
  const t2 = mk();
  t2.feed(normalizeEvent('opencode-sdk', { payload: { type: 'session.error', properties: { error: 'boom' } } }));
  ok(t2.types().join(',') === 'error,turn.ended' && t2.out[0].data.message === 'boom', 'opencode-sdk session.error → error + turn.ended');
}
{
  // opencode plugin: no tool call ids → FIFO pairing by name; StepEnded → usage.
  const t = mk();
  const base = { provider: 'opencode', session_id: 's1' };
  t.feed({ ...base, hook_event_name: 'PreToolUse', tool_name: 'bash', tool_input: { command: 'ls' } });
  t.ft.advance(40);
  t.feed({ ...base, hook_event_name: 'PreToolUse', tool_name: 'bash', tool_input: { command: 'pwd' } });
  t.ft.advance(60);
  t.feed({ ...base, hook_event_name: 'PostToolUse', tool_name: 'bash', tool_output: { title: null, text: 'a\nb' } });
  t.feed({ ...base, hook_event_name: 'PostToolUse', tool_name: 'bash', tool_output: { title: null, text: '/w' } });
  t.feed({ ...base, hook_event_name: 'StepEnded', tokens: { input: 100, output: 20, reasoning: 5 }, cost: 0.01 });
  const [s1, s2, e1, e2, u] = t.out;
  ok(e1.data.call_id === s1.data.call_id && e2.data.call_id === s2.data.call_id, 'opencode: FIFO pairing without ids');
  ok(e1.data.duration_ms === 100 && e2.data.duration_ms === 60, `opencode: duration_ms from the injected clock (${e1.data.duration_ms}, ${e2.data.duration_ms})`);
  ok(u.type === 'usage' && u.data.input_tokens === 100 && u.data.output_tokens === 25 && u.data.tokens === 125, 'opencode StepEnded → usage');
}
{
  const t = mk();
  t.feed({ hook_event_name: 'AgentThought', event_type: 'thinking', provider: 'grok-acp', message: 'considering' });
  t.feed({ hook_event_name: 'Notification', event_type: 'notification', provider: 'grok-acp', message: 'answer' });
  t.n.flush({ final: true });
  ok(t.types().join(',') === 'thinking,message', 'AgentThought → thinking (flushed before the answer text)');
  ok(t.out[0].data.text === 'considering' && t.out[1].data.text === 'answer', 'thinking/message text');
  const t2 = mk();
  t2.feed({ hook_event_name: 'reauth_required', event_type: 'reauth_required', provider: 'claude-cli', message: '401' });
  t2.feed({ hook_event_name: 'rate_limit', event_type: 'rate_limit', provider: 'claude-cli', message: 'slow down', resumeAt: '2026-12-11T00:00:00Z' });
  t2.feed({ hook_event_name: 'SomethingNew', event_type: 'something_new', provider: 'x', blob: 1 });
  ok(t2.types().join(',') === 'error,error,provider.raw', 'reauth_required / rate_limit → error; unknown → provider.raw');
  ok(t2.out[0].data.code === 'reauth_required' && t2.out[0].data.retryable === false, 'reauth error not retryable');
  ok(t2.out[1].data.retry_at === '2026-12-11T00:00:00Z', 'rate_limit retry_at');
  ok(t2.out[2].data.kind === 'SomethingNew' && t2.out[2].data.payload.blob === 1, 'provider.raw keeps kind + payload');
  const raw = mk({ rawMaxBytes: 1024 });
  raw.feed({ hook_event_name: 'Huge', event_type: 'huge', provider: 'x', blob: 'z'.repeat(50_000), seq: 9, _hb: 'n', _task_id: 'a' });
  const p = raw.out[0].data.payload;
  ok(p.truncated === true && utf8Bytes(p.text) < 1200, 'provider.raw is size-capped');
  const raw2 = mk(); raw2.feed({ hook_event_name: 'Small', event_type: 'small', seq: 9, _hb: 'n', _task_id: 'a', _turn_id: 'b' });
  ok(!('_hb' in raw2.out[0].data.payload) && !('seq' in raw2.out[0].data.payload) && !('_task_id' in raw2.out[0].data.payload), 'bus keys stripped from provider.raw payload');
}

// ── RAW native Claude Code payloads (no event_type) ──────────────────────
console.log('raw Claude Code hooks');
{
  const t = mk();
  const common = { session_id: 'abc', transcript_path: '/home/u/.claude/projects/x/abc.jsonl', cwd: '/w', permission_mode: 'bypassPermissions' };
  t.feed({ ...common, hook_event_name: 'UserPromptSubmit', prompt: 'do it', timestamp: '2026-12-11T10:00:00.000Z' });
  t.feed({ ...common, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls', description: 'list' }, tool_use_id: 'toolu_01', timestamp: '2026-12-11T10:00:01.000Z' });
  t.feed({ ...common, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: { stdout: 'a\nb', stderr: '', interrupted: false, isImage: false }, tool_use_id: 'toolu_01', timestamp: '2026-12-11T10:00:03.500Z' });
  t.feed({ ...common, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/nope' }, tool_use_id: 'toolu_02' });
  t.feed({ ...common, hook_event_name: 'PostToolUseFailure', tool_name: 'Read', tool_input: { file_path: '/nope' }, tool_use_id: 'toolu_02', error: 'File does not exist.' });
  t.feed({ ...common, hook_event_name: 'PreToolUse', tool_name: 'TodoWrite', tool_input: { todos: [{ content: 'Write tests', status: 'in_progress', activeForm: 'Writing tests' }, { content: 'Ship', status: 'pending', activeForm: 'Shipping' }] }, tool_use_id: 'toolu_03' });
  t.feed({ ...common, hook_event_name: 'Notification', message: 'Claude needs your permission to use Bash', title: 'Claude Code' });
  t.feed({ ...common, hook_event_name: 'TaskCreated', task_id: '1', task_subject: 'Write tests' });
  t.feed({ ...common, hook_event_name: 'Stop', stop_hook_active: false });
  t.feed({ ...common, hook_event_name: 'SessionEnd', reason: 'exit' });
  const types = t.types();
  ok(types.join(',') === 'provider.raw,tool.started,tool.ended,tool.started,tool.ended,tool.started,todo.updated,provider.raw,provider.raw,turn.ended', 'Claude native hooks map (Stop+SessionEnd → one turn.ended): ' + types.join(','));
  const [, s1, e1, , e2, , todo, notif] = t.out;
  ok(s1.data.call_id === 'toolu_01' && s1.data.name === 'Bash' && s1.data.input.command === 'ls', 'Claude PreToolUse → tool.started{call_id,name,input}');
  ok(e1.data.ok === true && e1.data.output.includes('"stdout":"a\\nb"') && e1.data.duration_ms === 2500, 'Claude tool_response object → output string; duration from line timestamps');
  ok(e2.data.ok === false && e2.data.output === 'File does not exist.', 'Claude PostToolUseFailure → ok:false + error text');
  ok(todo.data.items.length === 2 && todo.data.items[0].text === 'Write tests' && todo.data.items[0].state === 'in_progress' && todo.data.items[1].id === '2', 'TodoWrite → todo.updated items');
  ok(notif.data.kind === 'Notification', 'native Claude Notification (system notice) stays provider.raw, not message');
  ok(classifyHook({ hook_event_name: 'Notification', event_type: 'notification', message: 'x' }).kind === 'message', 'CLI narration Notification (has event_type) → message');
}

// ── RAW native Copilot CLI payloads (`hook` camelCase, no event_type) ────
console.log('raw Copilot CLI hooks');
{
  const t = mk();
  const c = { provider: 'copilot-cli', cwd: '/w' };
  t.feed({ ...c, hook: 'sessionStart', source: 'new', initialPrompt: 'hi', timestamp: '2026-12-11T10:00:00.000Z' });
  t.feed({ ...c, hook: 'preToolUse', toolName: 'bash', toolArgs: '{"command":"npm test"}', timestamp: '2026-12-11T10:00:01.000Z' });
  t.feed({ ...c, hook: 'postToolUse', toolName: 'bash', toolArgs: '{"command":"npm test"}', toolResult: { resultType: 'success', textResultForLlm: 'all green' }, timestamp: '2026-12-11T10:00:04.000Z' });
  t.feed({ ...c, hook: 'preToolUse', toolName: 'edit', toolArgs: '{"path":"a"}' });
  t.feed({ ...c, hook: 'postToolUse', toolName: 'edit', toolArgs: '{"path":"a"}', toolResult: { resultType: 'denied', textResultForLlm: 'denied by policy' } });
  t.feed({ ...c, hook: 'errorOccurred', error: { message: 'model overloaded', name: 'Error' } });
  t.feed({ ...c, hook: 'notification', message: 'waiting' });
  t.feed({ ...c, hook: 'agentStop' });
  ok(t.types().join(',') === 'provider.raw,tool.started,tool.ended,tool.started,tool.ended,error,provider.raw,turn.ended', 'Copilot native hooks map: ' + t.types().join(','));
  const [, s1, e1, , e2, err] = t.out;
  ok(s1.data.input.command === 'npm test' && s1.data.name === 'bash', 'Copilot toolArgs JSON string → structured input');
  ok(e1.data.call_id === s1.data.call_id && e1.data.output === 'all green' && e1.data.ok === true && e1.data.duration_ms === 3000, 'Copilot postToolUse paired, output from toolResult');
  ok(e2.data.ok === false, 'Copilot resultType denied → ok:false');
  ok(err.data.code === 'provider_crash' && err.data.message.includes('model overloaded'), 'errorOccurred → error{provider_crash}');
}

// ── truncation ────────────────────────────────────────────────────────────
console.log('truncation');
{
  const small = truncateHeadTail('hello');
  ok(!small.truncated && small.text === 'hello', 'small text untouched');
  const big = 'A'.repeat(10_000) + 'MIDDLE' + 'Z'.repeat(10_000);
  const tr = truncateHeadTail(big);
  ok(tr.truncated && tr.text.startsWith('A'.repeat(8192)) && tr.text.endsWith('Z'.repeat(8192)) && !tr.text.includes('MIDDLE'), 'head 8 KB + tail 8 KB kept, middle dropped');
  ok(utf8Bytes(tr.text) <= 16_384 + 64, 'truncated ≤ 16 KB + marker');
  const emoji = '😀'.repeat(6000); // 4 bytes each
  const te = truncateHeadTail(emoji);
  ok(te.truncated && !te.text.includes('�'), 'multibyte boundaries never split (no U+FFFD)');
  const t = mk();
  t.feed({ hook_event_name: 'PreToolUse', event_type: 'tool_start', tool_name: 'Write', tool_use_id: 'w1', tool_input: { file_path: '/a', content: 'x'.repeat(40_000) } });
  t.feed({ hook_event_name: 'PostToolUse', event_type: 'tool_end', tool_name: 'Write', tool_use_id: 'w1', tool_output: { text: 'y'.repeat(100_000) } });
  t.feed({ hook_event_name: 'PreToolUse', event_type: 'tool_start', tool_name: 'Read', tool_use_id: 'r1', tool_input: { file_path: '/a' } });
  const [s, e, s2] = t.out;
  ok(s.data.truncated === true && typeof s.data.input === 'string' && utf8Bytes(s.data.input) < 16_500, 'oversize tool input → head+tail string, truncated:true');
  ok(e.data.truncated === true && utf8Bytes(e.data.output) < 16_500, 'oversize tool output → truncated:true');
  ok(!('truncated' in s2.data) && s2.data.input.file_path === '/a', 'small input stays structured, no flag');
}

// ── coalescing + splitting ───────────────────────────────────────────────
console.log('coalescing');
{
  const t = mk();
  const note = (m) => ({ hook_event_name: 'Notification', event_type: 'notification', provider: 'grok-acp', message: m });
  t.feed(note('line one')); t.ft.advance(100);
  t.feed(note('line two')); t.ft.advance(100);
  t.feed(note('line three'));
  ok(t.out.length === 0 && t.n.pending, 'chunks inside the 250 ms window are buffered');
  t.ft.advance(60);
  ok(t.out.length === 1 && t.out[0].data.text === 'line one\nline two\nline three' && t.out[0].data.final === false, 'one coalesced message after 250 ms');
  t.feed(note('a'.repeat(3000)));
  t.feed(note('b'.repeat(1500)));
  ok(t.out.length === 2 && t.ft.pending === 0, '4 KB threshold flushes immediately');
  t.feed(note('before tool'));
  t.feed({ hook_event_name: 'PreToolUse', event_type: 'tool_start', tool_name: 'Bash', tool_use_id: 'b1', tool_input: { command: 'ls' } });
  ok(t.types().slice(-2).join(',') === 'message,tool.started' && t.out[2].data.text === 'before tool', 'a tool event flushes buffered text first (ordering)');
  const t2 = mk({ coalesceBytes: 1 << 20 }); // keep the chunk buffered until turn end
  const huge = ('0123456789'.repeat(10) + '\n').repeat(1000); // ~101 KB, one chunk
  t2.feed(note(huge));
  t2.n.flush({ final: true, task_id: 'task-1', turn_id: 't-1' });
  const pieces = t2.out.map((d) => d.data.text);
  ok(pieces.length === 4 && pieces.every((p) => utf8Bytes(p) <= 32_768), `101 KB message split into ${pieces.length} events ≤ 32 KB`);
  ok(pieces.join('') === huge, 'split pieces re-join to the original');
  ok(t2.out.map((d) => d.data.final).join(',') === 'false,false,false,true', 'only the last piece is final at turn end');
  const t2b = mk();
  t2b.feed(note(huge));
  ok(t2b.out.length === 4 && t2b.out.every((d) => d.data.final === false), 'a chunk over 4 KB is flushed (split) immediately, not final');
  const t3 = mk();
  t3.feed(note('task A text'), { task_id: 'A', turn_id: 'a1', provider: 'p' });
  t3.feed(note('task B text'), { task_id: 'B', turn_id: 'b1', provider: 'p' });
  ok(t3.out.length === 1 && t3.out[0].task_id === 'A', 'text of a different task/turn flushes the previous buffer');
  t3.n.flush({ final: true, task_id: 'B', turn_id: 'b1' });
  ok(t3.out[1].task_id === 'B' && t3.out[1].data.final === true, 'scoped final flush');
  const t4 = mk();
  t4.feed(note('hi'), { task_id: null, turn_id: null, provider: 'p', inferred: true });
  t4.feed({ hook_event_name: 'PreToolUse', event_type: 'tool_start', tool_name: 'X' }, { task_id: null, turn_id: null, provider: 'p', inferred: true });
  ok(t4.out.every((d) => d.data.task_id_inferred === true), 'inferred stamping is carried into data.task_id_inferred');
  const sp = splitUtf8('é'.repeat(100), 33);
  ok(sp.every((p) => utf8Bytes(p) <= 33 && !p.includes('�')) && sp.join('') === 'é'.repeat(100), 'splitUtf8 respects code points');
}

if (failures) { console.error(`\n${failures} failure(s)`); process.exit(1); }
console.log('\nharnessNormalize parity smoke: all passed');
