// Smoke test: a FAILED ACP tool call carries the provider's error text, its
// error code and a short kind on PostToolUseFailure (never an empty `error`),
// and the harness `tool.ended` event surfaces them. No process is spawned: the
// session's update handler is fed decoded session/update messages directly.
// Run after `npm run build`.
import assert from 'node:assert';

const { AcpSession, decodeAcpUpdateStandard, extractToolError, toolErrorKind } = await import('../out/providers/acp/AcpSession.js');
const { EnvelopeNormalizer: HookNormalizer } = await import('../out/harness/normalize.js');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };

// Failed updates in the shape grok 1.0.12x sends over ACP.
const upd = (update) => ({ method: 'session/update', params: { sessionId: 's', update } });
const MULTI = upd({
  sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'failed',
  content: [{ type: 'content', content: { type: 'text', text: 'The string to replace was found multiple times in the file. Use replace_all to replace all occurrences, or include more context to only edit one occurrence.' } }],
  rawOutput: { type: 'SearchReplace', MultipleMatchesFound: 'The string to replace was found multiple times in the file. Use replace_all to replace all occurrences, or include more context to only edit one occurrence.' },
});
const SAME = upd({
  sessionUpdate: 'tool_call_update', toolCallId: 'c2', status: 'failed',
  content: [{ type: 'content', content: { type: 'text', text: 'Old string and new string are the same' } }],
  rawOutput: { type: 'SearchReplace', InvalidInput: 'Old string and new string are the same' },
});
const NOTFOUND = upd({
  sessionUpdate: 'tool_call_update', toolCallId: 'c3', status: 'failed',
  rawOutput: { type: 'SearchReplace', OldStringNotFound: 'The string to replace was not found in the file.' },
});
const READ = upd({
  sessionUpdate: 'tool_call_update', toolCallId: 'c4', status: 'failed',
  rawOutput: 'No such file or directory: src/missing.ts',
});

console.log('acpToolError: decode');
ok('multiple matches: text + variant code', () => {
  const d = decodeAcpUpdateStandard(MULTI);
  assert.equal(d.kind, 'tool_result');
  assert.equal(d.status, 'failed');
  assert.match(d.errorText, /found multiple times/);
  assert.equal(d.errorCode, 'MultipleMatchesFound');
  assert.equal(toolErrorKind(d.errorCode, d.errorText), 'multiple_matches');
});
ok('old == new: invalid_input', () => {
  const d = decodeAcpUpdateStandard(SAME);
  assert.equal(d.errorCode, 'InvalidInput');
  assert.equal(d.errorText, 'Old string and new string are the same');
  assert.equal(toolErrorKind(d.errorCode, d.errorText), 'invalid_input');
});
ok('not found: text from rawOutput when content is missing', () => {
  const d = decodeAcpUpdateStandard(NOTFOUND);
  assert.equal(d.errorCode, 'OldStringNotFound');
  assert.match(d.errorText, /not found/);
  assert.equal(toolErrorKind(d.errorCode, d.errorText), 'not_found');
});
ok('string rawOutput: text, no code, kind from the text', () => {
  const e = extractToolError(READ.params.update);
  assert.equal(e.code, '');
  assert.match(e.text, /No such file/);
  assert.equal(toolErrorKind(e.code, e.text), 'not_found');
});
ok('a completed update carries no error fields', () => {
  const d = decodeAcpUpdateStandard(upd({ sessionUpdate: 'tool_call_update', toolCallId: 'c5', status: 'completed', rawOutput: 'fine' }));
  assert.equal(d.errorText, undefined);
  assert.equal(d.errorCode, undefined);
});
ok('explicit code / error object on rawOutput', () => {
  assert.deepEqual(extractToolError({ rawOutput: { code: 'ETIMEDOUT', error: { message: 'request timed out' } } }), { text: 'request timed out', code: 'ETIMEDOUT' });
  assert.equal(toolErrorKind('ETIMEDOUT', 'request timed out'), 'timeout');
  assert.equal(toolErrorKind('', 'permission denied'), 'permission_denied');
  assert.equal(toolErrorKind('', 'something else'), '');
});

console.log('acpToolError: PostToolUseFailure');
function feed(messages) {
  const events = [];
  const sess = new AcpSession({
    root: process.cwd(), bin: process.execPath,
    spec: { buildArgs: () => [], narrationTitle: 'test', decodeUpdate: decodeAcpUpdateStandard },
    hooks: { emitHook: (name, extra) => events.push({ name, extra }), log: () => {} },
  });
  for (const m of messages) { sess._handle(m); }
  return events;
}
const call = (id, title) => upd({ sessionUpdate: 'tool_call', toolCallId: id, title, rawInput: {} });
ok('failed search_replace → error text, error_code, error_kind', () => {
  const ev = feed([call('c1', 'search_replace'), MULTI]).find((e) => e.name === 'PostToolUseFailure');
  assert.ok(ev, 'PostToolUseFailure emitted');
  assert.equal(ev.extra.outcome, 'error');
  assert.match(ev.extra.error, /found multiple times/);
  assert.equal(ev.extra.error_code, 'MultipleMatchesFound');
  assert.equal(ev.extra.error_kind, 'multiple_matches');
  assert.ok(typeof ev.extra.tool_output.text === 'string', 'tool_output kept');
});
ok('a secret in the error text is redacted before the cut', () => {
  const secret = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  const ev = feed([call('c9', 'run_terminal_command'), upd({ sessionUpdate: 'tool_call_update', toolCallId: 'c9', status: 'failed', rawOutput: 'x'.repeat(490) + ' ' + secret })])
    .find((e) => e.name === 'PostToolUseFailure');
  assert.ok(!ev.extra.error.includes('ghp_A1b2'), 'no token prefix survives');
  assert.ok(ev.extra.error.length <= 520, 'error text is capped');
});
ok('a failure with no text still says so', () => {
  const ev = feed([call('c6', 'read_file'), upd({ sessionUpdate: 'tool_call_update', toolCallId: 'c6', status: 'failed' })])
    .find((e) => e.name === 'PostToolUseFailure');
  assert.ok(ev.extra.error && ev.extra.error.length > 0, 'error is not empty');
  assert.equal(ev.extra.error_code, undefined);
});
ok('cancelled keeps its own path', () => {
  const ev = feed([call('c7', 'grep'), upd({ sessionUpdate: 'tool_call_update', toolCallId: 'c7', status: 'cancelled' })])
    .find((e) => e.name === 'PostToolUseFailure');
  assert.equal(ev.extra.outcome, 'cancelled');
});

console.log('acpToolError: harness tool.ended');
ok('tool.ended carries error, error_code, error_kind on a failed call', () => {
  const out = [];
  const n = new HookNormalizer({ emit: (e) => out.push(e) });
  n.ingest({ hook_event_name: 'PreToolUse', tool_name: 'search_replace', tool_use_id: 'c1' }, { task_id: null, turn_id: null, provider: 'grok-acp' });
  n.ingest({ hook_event_name: 'PostToolUseFailure', tool_name: 'search_replace', tool_use_id: 'c1', outcome: 'error', error: 'found multiple times', error_code: 'MultipleMatchesFound', error_kind: 'multiple_matches', tool_output: { text: 'x' } }, { task_id: null, turn_id: null, provider: 'grok-acp' });
  const ended = out.find((e) => e.type === 'tool.ended');
  assert.ok(ended, 'tool.ended emitted');
  assert.equal(ended.data.ok, false);
  assert.equal(ended.data.error, 'found multiple times');
  assert.equal(ended.data.error_code, 'MultipleMatchesFound');
  assert.equal(ended.data.error_kind, 'multiple_matches');
});
ok('a successful call has no error keys', () => {
  const out = [];
  const n = new HookNormalizer({ emit: (e) => out.push(e) });
  n.ingest({ hook_event_name: 'PostToolUse', tool_name: 'read_file', tool_use_id: 'c2', tool_output: { text: 'ok' } }, { task_id: null, turn_id: null, provider: 'grok-acp' });
  const ended = out.find((e) => e.type === 'tool.ended');
  assert.equal(ended.data.ok, true);
  assert.ok(!('error' in ended.data));
});

console.log(`\nacpToolError smoke: ${pass} passed`);
