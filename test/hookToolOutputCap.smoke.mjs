// Smoke test: the generated hook-append script caps large tool results in the
// LOCAL hooks-events.jsonl (core/hookToolOutputCap) and tags its lines
// `_src: 'hook'`; lines the CLI writes itself (hookSink) carry `_src: 'loop'`.
// Run after `npm run build`.
import { spawnSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import hm from '../out/hooksManager.js';
import capMod from '../out/core/hookToolOutputCap.js';
import sink from '../out/core/hookSink.js';
import norm from '../out/harness/normalize.js';
import { makeTmp } from './_tmp.mjs';

const { hookScriptBodies } = hm;
const { capHookToolOutputs, HOOK_TOOL_OUTPUT_LIMIT } = capMod;
const { recordHookEvent } = sink;

let failures = 0;
const ok = (cond, msg) => { if (!cond) { failures++; console.error('  ✗ ' + msg); } else { console.log('  ✓ ' + msg); } };
const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

const root = fs.realpathSync(makeTmp('hookcap-'));
const scripts = path.join(root, '.autodev', 'scripts');
fs.mkdirSync(scripts, { recursive: true });
const script = path.join(scripts, 'hook-append.mjs');
fs.writeFileSync(script, hookScriptBodies().append);
const eventScript = path.join(scripts, 'hook-event.mjs');
fs.writeFileSync(eventScript, hookScriptBodies().event);
const jsonl = path.join(root, '.autodev', 'hooks-events.jsonl');
const lastLine = () => JSON.parse(fs.readFileSync(jsonl, 'utf8').trim().split('\n').pop());
const runAppend = (payload) => spawnSync(process.execPath, [script, jsonl], { input: JSON.stringify(payload), encoding: 'utf8', timeout: 15_000 });

console.log('hook-append: small payloads are unchanged');
let r = runAppend({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: { stdout: 'a\nb', stderr: '' } });
let l = lastLine();
ok(r.status === 0, 'exit 0');
ok(l.tool_response.stdout === 'a\nb' && l.tool_response.stderr === '' && !('_truncated' in l.tool_response), 'small tool_response kept as is');
ok(l._src === 'hook', "line tagged _src: 'hook'");

console.log('hook-append: a long string result is capped');
// A fake secret-looking token straddles the 2 KB boundary: it must be dropped whole.
const token = 'TOKEN' + 'x'.repeat(60);
const filler = 'word '.repeat(Math.floor((HOOK_TOOL_OUTPUT_LIMIT - 20) / 5));
const bigText = filler + token + ' tail '.repeat(20000);
r = runAppend({ hookEventName: 'post_tool_use', hook_event_name: 'PostToolUse', toolName: 'read_file', toolOutput: bigText });
l = lastLine();
ok(r.status === 0, 'exit 0');
ok(l.toolOutput && l.toolOutput.truncated === true, 'toolOutput marked truncated');
ok(l.toolOutput.bytes === Buffer.byteLength(bigText, 'utf8'), 'bytes = full byte length');
ok(l.toolOutput.sha256 === sha(bigText), 'sha256 of the full value');
ok(Buffer.byteLength(l.toolOutput.text, 'utf8') <= HOOK_TOOL_OUTPUT_LIMIT, 'kept text within the limit');
ok(bigText.startsWith(l.toolOutput.text), 'kept text is a prefix');
ok(!l.toolOutput.text.includes('TOKEN'), 'the token crossing the cut is dropped whole, not half-kept');
ok(fs.readFileSync(jsonl, 'utf8').trim().split('\n').pop().length < 4096, 'the whole line stays small');

console.log('hook-append: a large object keeps its keys');
const bigStdout = 'line of output\n'.repeat(20000);
r = runAppend({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'cat big.log' }, tool_response: { stdout: bigStdout, stderr: 'warn', interrupted: false } });
l = lastLine();
const full = JSON.stringify({ stdout: bigStdout, stderr: 'warn', interrupted: false });
ok(typeof l.tool_response.stdout === 'string' && bigStdout.startsWith(l.tool_response.stdout) && l.tool_response.stdout.length > 0, 'stdout cut to a non-empty prefix');
ok(l.tool_response.interrupted === false && 'stderr' in l.tool_response, 'other keys kept');
ok(l.tool_response._truncated && l.tool_response._truncated.bytes === Buffer.byteLength(full) && l.tool_response._truncated.sha256 === sha(full), '_truncated carries bytes + sha256 of the whole JSON');
ok(l.tool_input.command === 'cat big.log', 'tool_input untouched');

console.log('hook-append: error and tool_input are never cut');
const bigErr = 'e'.repeat(10_000);
const bigInput = 'i'.repeat(10_000);
r = runAppend({ hook_event_name: 'PostToolUseFailure', tool_name: 'Edit', tool_input: { content: bigInput }, error: bigErr });
l = lastLine();
ok(l.error === bigErr && l.tool_input.content === bigInput, 'error + tool_input kept whole');

console.log('hook-event: synthetic events are tagged too');
const payloadFile = path.join(root, 'payload.json');
fs.writeFileSync(payloadFile, JSON.stringify({ hook_event_name: 'SessionStart' }));
r = spawnSync(process.execPath, [eventScript, jsonl, payloadFile], { encoding: 'utf8', timeout: 15_000 });
l = lastLine();
ok(r.status === 0 && l.hook_event_name === 'SessionStart' && l._src === 'hook', "synthetic line tagged _src: 'hook'");

console.log('capHookToolOutputs (pure)');
{
  const d = { tool_output: { text: 'y'.repeat(5000) } };
  const n = capHookToolOutputs(d, crypto, 2048);
  ok(n === 1 && d.tool_output._truncated && d.tool_output.text === '', 'one unbroken run longer than the limit keeps no text');
  const again = JSON.stringify(d);
  capHookToolOutputs(d, crypto, 2048);
  ok(JSON.stringify(d) === again, 'an already-capped value is left alone');
  const arr = { tool_response: Array.from({ length: 500 }, (_, i) => `item ${i}`) };
  capHookToolOutputs(arr, crypto, 2048);
  ok(arr.tool_response.truncated === true && typeof arr.tool_response.text === 'string', 'an array becomes { text, truncated, bytes, sha256 }');
  const multi = { tool_response: 'é '.repeat(3000) };
  capHookToolOutputs(multi, crypto, 2048);
  ok(Buffer.byteLength(multi.tool_response.text, 'utf8') <= 2048 && !multi.tool_response.text.includes('\uFFFD'), 'multi-byte text cut on a code point');
}

console.log("hookSink: CLI-written lines are tagged _src: 'loop'");
{
  const r2 = fs.realpathSync(makeTmp('hooksrc-'));
  recordHookEvent(r2, { hook_event_name: 'Notification', message: 'hi' });
  recordHookEvent(r2, { hook_event_name: 'Notification', message: 'own', _src: 'custom' });
  const lines = fs.readFileSync(path.join(r2, '.autodev', 'hooks-events.jsonl'), 'utf8').trim().split('\n').map((x) => JSON.parse(x));
  ok(lines[0]._src === 'loop', "loop line tagged _src: 'loop'");
  ok(lines[1]._src === 'custom', "a caller's own _src is kept");
  ok(norm.BUS_LINE_KEYS.includes('_src'), '_src is a bus line key (never payload)');
}

if (failures) { console.error(`\n${failures} failure(s)`); process.exit(1); }
console.log('\nhookToolOutputCap smoke: all passed');
