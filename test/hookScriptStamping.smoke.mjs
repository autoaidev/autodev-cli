// Smoke test: OUT-OF-PROCESS hook writers stamp the task correlation at WRITE
// time (docs/HARNESS-API-PLAN.md §4.5 "Task correlation").
//   • the generated `.autodev/scripts/hook-append.mjs` (Claude/Copilot native
//     hooks) and `hook-event.mjs` (synthetic SessionStart/End) read
//     `.autodev/current-turn.json` and write `_task_id`/`_turn_id` (always
//     present; null between turns / missing / corrupt file) and exit 0 always;
//   • stale script bodies from an older install are rewritten by the normal
//     `are*HooksInstalled` check;
//   • the opencode plugin template stamps the same keys, honours AUTODEV_ROOT,
//     and an older plugin revision counts as not installed.
// Run after `npm run build`.
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import hm from '../out/hooksManager.js';
import oc from '../out/openCodeHooksManager.js';
import { makeTmp } from './_tmp.mjs';

const { installClaudeHooks, areClaudeHooksInstalled, areHooksInstalled, getManualHookCmd, hookScriptBodies, HOOK_SCRIPTS_VERSION } = hm;
const { installOpenCodeHooks, isOpenCodeHooksInstalled, OPENCODE_PLUGIN_VERSION } = oc;

let failures = 0;
const ok = (cond, msg) => { if (!cond) { failures++; console.error('  ✗ ' + msg); } else { console.log('  ✓ ' + msg); } };
const tmpDirs = [];
const mk = (p) => { const d = fs.realpathSync(makeTmp(p)); tmpDirs.push(d); return d; };

const root = mk('hookstamp-');
installClaudeHooks(root);
const script = path.join(root, '.autodev', 'scripts', 'hook-append.mjs');
const jsonl = path.join(root, '.autodev', 'hooks-events.jsonl');
const turnFile = path.join(root, '.autodev', 'current-turn.json');
const setTurn = (task_id, turn_id) => fs.writeFileSync(turnFile, JSON.stringify({ task_id, turn_id }));
const lastLine = () => JSON.parse(fs.readFileSync(jsonl, 'utf8').trim().split('\n').pop());
const runAppend = (payload, args = [], jsonlPath = jsonl) => spawnSync(process.execPath, [script, jsonlPath, ...args], {
  input: typeof payload === 'string' ? payload : JSON.stringify(payload), encoding: 'utf8', timeout: 15_000,
});

console.log('hook-append.mjs (Claude/Copilot native hooks)');
ok(fs.readFileSync(script, 'utf8').startsWith(`// __autodev_hooks_script__ v${HOOK_SCRIPTS_VERSION}`), `script carries revision v${HOOK_SCRIPTS_VERSION}`);

setTurn('task-A', 't-1');
let r = runAppend({ hook_event_name: 'PreToolUse', tool_name: 'Bash', task_id: 'claude-own-7' });
let l = lastLine();
ok(r.status === 0, 'exit 0');
ok(l.hook_event_name === 'PreToolUse' && l._task_id === 'task-A' && l._turn_id === 't-1', 'task A stamped at write time');
ok(l.task_id === 'claude-own-7', "Claude's own payload task_id untouched");
ok(typeof l.timestamp === 'string', 'timestamp still added');

setTurn('task-B', 't-2');
r = runAppend({ hook_event_name: 'PostToolUse', tool_name: 'Bash' });
l = lastLine();
ok(r.status === 0 && l._task_id === 'task-B' && l._turn_id === 't-2', 'next turn → task B');

r = runAppend({ sessionId: 'x' }, ['postToolUse', 'copilot-cli']);
l = lastLine();
ok(r.status === 0 && l.hook === 'postToolUse' && l.provider === 'copilot-cli' && l._task_id === 'task-B', 'copilot-style args: inject + stamp');

setTurn(null, null);
r = runAppend({ hook_event_name: 'Stop' });
l = lastLine();
ok(r.status === 0 && '_task_id' in l && l._task_id === null && l._turn_id === null, 'between turns → keys present, null');

fs.writeFileSync(turnFile, '{"task_id": "trunc');
r = runAppend({ hook_event_name: 'Stop' });
l = lastLine();
ok(r.status === 0 && l._task_id === null && l._turn_id === null, 'corrupt current-turn.json → null, exit 0');

fs.rmSync(turnFile);
r = runAppend({ hook_event_name: 'Stop' });
l = lastLine();
ok(r.status === 0 && l._task_id === null && '_turn_id' in l, 'missing current-turn.json → null, exit 0');

r = runAppend('not json\r\nat all');
l = lastLine();
ok(r.status === 0 && l._raw === 'not json at all' && l._task_id === null, 'non-JSON stdin → _raw line, exit 0');
r = runAppend('42');
l = lastLine();
ok(r.status === 0 && l._raw === '42', 'non-object JSON stdin → _raw line, exit 0');

const blocker = path.join(root, 'blocker');
fs.writeFileSync(blocker, 'x');
r = runAppend({ hook_event_name: 'PreToolUse' }, [], path.join(blocker, 'sub', 'hooks-events.jsonl'));
ok(r.status === 0, 'unwritable sink → still exit 0 (never fails the hook)');

console.log('hook-event.mjs (synthetic SessionStart/SessionEnd)');
if (process.platform !== 'win32') {
  setTurn('task-C', 't-4');
  const cmd = getManualHookCmd('copilot-cli', 'SessionStart', root, 'sess');
  r = spawnSync('/bin/sh', ['-c', cmd], { encoding: 'utf8', timeout: 15_000 });
  l = lastLine();
  ok(r.status === 0 && l.hook === 'SessionStart' && l._session_name === 'sess' && l._task_id === 'task-C' && l._turn_id === 't-4', 'synthetic event stamped');
  ok(fs.readdirSync(path.join(root, '.autodev', 'scripts')).every((f) => !f.startsWith('evt-')), 'temp payload file removed');
} else {
  console.log('  - skipped on win32');
}

console.log('stale scripts are regenerated by repair, not by the install check');
{
  const old = `// __autodev_hooks_script__
// Reads one JSON event from stdin and appends it to <jsonlPath>.
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const [,, jsonlPath] = process.argv;
let s=''; process.stdin.on('data', c => s += c).on('end', () => { require('fs').appendFileSync(jsonlPath, s + '\\n'); });
`;
  fs.writeFileSync(script, old);
  fs.rmSync(path.join(root, '.autodev', 'scripts', 'hook-event.mjs'));
  const beforeCheck = fs.readFileSync(script, 'utf8');
  ok(areClaudeHooksInstalled(root) === true, 'settings entries still count as installed');
  ok(fs.readFileSync(script, 'utf8') === beforeCheck, 'the yes/no check does not rewrite scripts');
  ok(!fs.existsSync(path.join(root, '.autodev', 'scripts', 'hook-event.mjs')), 'the yes/no check does not restore a missing script');
  ok(hm.refreshHookScriptsIfStale(root) === true, 'repair refreshes stale scripts');
  ok(fs.readFileSync(script, 'utf8') === hookScriptBodies().append, 'hook-append.mjs rewritten to the current body');
  ok(fs.readFileSync(path.join(root, '.autodev', 'scripts', 'hook-event.mjs'), 'utf8') === hookScriptBodies().event, 'missing hook-event.mjs restored');
  const st = fs.statSync(script).mtimeMs;
  ok(areHooksInstalled('project', root) === true && fs.statSync(script).mtimeMs === st, 'the install check does not rewrite current scripts');
  ok(hm.refreshHookScriptsIfStale(root) === false, 'identical bodies → nothing rewritten');
  const bare = mk('hookstamp-bare-');
  ok(areHooksInstalled('project', bare) === false && !fs.existsSync(path.join(bare, '.autodev', 'scripts')), 'no install → no scripts written by the check');
}

console.log('opencode plugin');
{
  const ocRoot = mk('hookstamp-oc-');
  installOpenCodeHooks(ocRoot);
  const plugin = path.join(ocRoot, '.opencode', 'plugins', 'autodev-hooks.ts');
  const src = fs.readFileSync(plugin, 'utf8');
  ok(src.startsWith(`// __autodev_opencode_hooks__ v${OPENCODE_PLUGIN_VERSION}`), `plugin carries revision v${OPENCODE_PLUGIN_VERSION}`);
  ok(isOpenCodeHooksInstalled(ocRoot), 'current plugin counts as installed');
  fs.writeFileSync(plugin, src.replace(/^.*\n/, '// __autodev_opencode_hooks__\n'));
  ok(!isOpenCodeHooksInstalled(ocRoot), 'older plugin revision → not installed (dispatcher reinstalls)');
  installOpenCodeHooks(ocRoot);

  // Execute the plugin (TypeScript) under node's type stripping when available.
  const probe = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '-e', '1'], { encoding: 'utf8' });
  if (probe.status === 0) {
    const mts = path.join(ocRoot, 'plugin-copy.mts');
    fs.copyFileSync(plugin, mts);
    const runner = path.join(ocRoot, 'run.mjs');
    fs.writeFileSync(runner, `const m = await import(process.argv[2]);
const p = await m.AutodevHooksPlugin();
await p['tool.execute.before']({ tool: 'bash', sessionID: 's1' }, { args: { command: 'ls' } });
`);
    const run = (env) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', runner, mts], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 15_000 });
    const ocJsonl = path.join(ocRoot, '.autodev', 'hooks-events.jsonl');
    const ocLast = (f) => JSON.parse(fs.readFileSync(f, 'utf8').trim().split('\n').pop());
    const env0 = { AUTODEV_ROOT: '' };

    fs.mkdirSync(path.join(ocRoot, '.autodev'), { recursive: true });
    fs.writeFileSync(path.join(ocRoot, '.autodev', 'current-turn.json'), JSON.stringify({ task_id: 'oc-A', turn_id: 't-1' }));
    r = run(env0);
    l = ocLast(ocJsonl);
    ok(r.status === 0 && l.hook_event_name === 'PreToolUse' && l._task_id === 'oc-A' && l._turn_id === 't-1', 'plugin stamps task A (baked root)');
    ok(ocLast(path.join(ocRoot, '.autodev', 'hooks-events-s1.jsonl'))._task_id === 'oc-A', 'per-session file gets the same stamped line');

    fs.writeFileSync(path.join(ocRoot, '.autodev', 'current-turn.json'), JSON.stringify({ task_id: null, turn_id: null }));
    r = run(env0);
    l = ocLast(ocJsonl);
    ok(r.status === 0 && '_task_id' in l && l._task_id === null && l._turn_id === null, 'between turns → null');

    fs.rmSync(path.join(ocRoot, '.autodev', 'current-turn.json'));
    r = run(env0);
    ok(r.status === 0 && ocLast(ocJsonl)._task_id === null, 'missing current-turn.json → null');

    const other = mk('hookstamp-ocenv-');
    fs.mkdirSync(path.join(other, '.autodev'), { recursive: true });
    fs.writeFileSync(path.join(other, '.autodev', 'current-turn.json'), JSON.stringify({ task_id: 'env-B', turn_id: 't-5' }));
    const before = fs.readFileSync(ocJsonl, 'utf8');
    r = run({ AUTODEV_ROOT: other });
    l = ocLast(path.join(other, '.autodev', 'hooks-events.jsonl'));
    ok(r.status === 0 && l._task_id === 'env-B' && l._turn_id === 't-5', 'AUTODEV_ROOT → writes + stamps per that root');
    ok(fs.readFileSync(ocJsonl, 'utf8') === before, 'baked-root file untouched when AUTODEV_ROOT is set');
  } else {
    console.log('  - node type stripping unavailable: plugin execution skipped');
  }
}

for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
if (failures) { console.error(`\nhookScriptStamping: ${failures} failure(s)`); process.exit(1); }
console.log('\nhookScriptStamping: all passed');
