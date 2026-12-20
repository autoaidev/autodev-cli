// Smoke — claude/opencode telemetry off by default (core/providerTelemetry.ts) and the
// disk bounds (core/providerDiskPrune.ts): opt-in, the user's own variables, the env
// reaches the spawned tool, and only an agent's OWN old transcripts are removed.
// Run: node test/providerTelemetry.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prov-telemetry-')));
process.env.HOME = process.env.USERPROFILE = home;
const CLAUDE = ['DISABLE_ERROR_REPORTING', 'DISABLE_FEEDBACK_COMMAND', 'CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY'];
const BLOCKS_REMOTE_CONTROL = ['DISABLE_TELEMETRY', 'DO_NOT_TRACK', 'DISABLE_GROWTHBOOK', 'CLAUDE_CODE_DISABLE_FEATURE_FLAGS', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'];
for (const k of [...CLAUDE, ...BLOCKS_REMOTE_CONTROL, 'OPENCODE_DISABLE_SHARE', 'CLAUDE_CODE_TRANSCRIPT_LOCAL_GC', 'CLAUDE_CONFIG_DIR', 'XDG_DATA_HOME', 'AUTODEV_CLAUDE_TELEMETRY', 'AUTODEV_OPENCODE_TELEMETRY', 'AUTODEV_CLAUDE_TELEMETRY_INJECTED', 'AUTODEV_OPENCODE_TELEMETRY_INJECTED']) { delete process.env[k]; }
process.env.AUTODEV_CLAUDE_CLI_PERSISTENT = '0';
process.env.AUTODEV_OPENCODE_CLI_PERSISTENT = '0';

const T = await import('../out/core/providerTelemetry.js');
const D = await import('../out/core/providerDiskPrune.js');
const claude = await import('../out/providers/claude/ProviderManager.js');
const opencode = await import('../out/providers/opencode/ProviderManager.js');
const { saveSessionId } = await import('../out/sessionState.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const cfg = (o) => { fs.mkdirSync(path.join(home, '.autodev'), { recursive: true }); fs.writeFileSync(path.join(home, '.autodev', 'config.json'), JSON.stringify(o)); };
console.log('providerTelemetry: off by default, opt-in, user env, reaches the tool, disk bounds');

await ok('default off; opt-in by config or env; env beats config', () => {
  for (const f of ['claude', 'opencode']) {
    const V = f === 'claude' ? CLAUDE : ['OPENCODE_DISABLE_SHARE'];
    const e = {}; T.applyTelemetryEnv(f, e, {});
    for (const k of V) { assert.equal(e[k], '1', k); }
    T.applyTelemetryEnv(f, e, {}); // idempotent
    T.applyTelemetryEnv(f, e, { [`${f}Telemetry`]: true });
    assert.deepEqual(e, {}, 'opt-in removes what we set');
    const O = `AUTODEV_${f.toUpperCase()}_TELEMETRY`;
    assert.equal(T.telemetryAllowed(f, {}, { [O]: 'on' }), true);
    assert.equal(T.telemetryAllowed(f, { [`${f}Telemetry`]: true }, { [O]: 'off' }), false);
    assert.equal(T.telemetryAllowed(f, { [`${f}Telemetry`]: 'junk' }, {}), false);
  }
});
await ok("a variable the user exported (also empty) is never changed, whatever the policy", () => {
  const e = { DISABLE_TELEMETRY: '', DISABLE_ERROR_REPORTING: 'mine' };
  T.applyTelemetryEnv('claude', e, {});
  assert.equal(e.DISABLE_TELEMETRY, ''); assert.equal(e.DISABLE_ERROR_REPORTING, 'mine'); assert.equal(e.DISABLE_FEEDBACK_COMMAND, '1');
  T.applyTelemetryEnv('claude', e, { claudeTelemetry: true });
  assert.deepEqual(e, { DISABLE_TELEMETRY: '', DISABLE_ERROR_REPORTING: 'mine' });
});
await ok('a DISABLE_TELEMETRY that 1.10.12 set is cleared; one the user set stays', () => {
  const e = { DISABLE_TELEMETRY: '1', AUTODEV_CLAUDE_TELEMETRY_INJECTED: 'DISABLE_TELEMETRY,DISABLE_ERROR_REPORTING', DISABLE_ERROR_REPORTING: '1' };
  T.applyTelemetryEnv('claude', e, {});
  assert.ok(!('DISABLE_TELEMETRY' in e)); assert.equal(e.DISABLE_ERROR_REPORTING, '1');
  const u = { DISABLE_TELEMETRY: '1' }; T.applyTelemetryEnv('claude', u, {});
  assert.equal(u.DISABLE_TELEMETRY, '1');
});

const root = path.join(home, 'my.agent'); fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
const bin = path.join(home, 'bin'); fs.mkdirSync(bin);
for (const n of ['claude', 'opencode']) { fs.writeFileSync(path.join(bin, n), '#!/bin/sh\nenv > "$ENV_OUT"\n', { mode: 0o755 }); }
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
const msg = path.join(root, 'm.md'); fs.writeFileSync(msg, 'hi');
const run = async (P, tag) => {
  const out = path.join(home, `${tag}.env`), logs = [];
  const r = await new P().dispatch({ root, agentProfileFile: msg, messageFile: msg, combinedFile: msg, includeProfile: false, settings: {}, stdoutFile: path.join(root, 'o'), exitFile: path.join(root, 'x') }, { log: (m) => logs.push(m) });
  assert.ok(r.command, 'per-turn command');
  spawnSync('bash', ['-c', r.command], { cwd: root, env: { ...process.env, ENV_OUT: out }, timeout: 15000 });
  return { env: fs.readFileSync(out, 'utf8').split('\n'), logs };
};
if (process.platform !== 'win32') {
  await ok('the real dispatch command hands the settings to claude / opencode, and logs it', async () => {
    const c = await run(claude.ClaudeCliProvider, 'claude');
    for (const k of [...CLAUDE, 'CLAUDE_CODE_TRANSCRIPT_LOCAL_GC']) { assert.ok(c.env.includes(`${k}=1`), k); }
    for (const k of BLOCKS_REMOTE_CONTROL) { assert.ok(!c.env.some((l) => l.startsWith(`${k}=`)), `${k} would limit Remote Control`); }
    assert.match(c.logs.join('\n'), /claudeTelemetry true --user/);
    const o = await run(opencode.OpenCodeCliProvider, 'opencode');
    assert.ok(o.env.includes('OPENCODE_DISABLE_SHARE=1'));
  });
  await ok('opted in → claude gets none of the off switches', async () => {
    cfg({ claudeTelemetry: true });
    const c = await run(claude.ClaudeCliProvider, 'claude2');
    for (const k of CLAUDE) { assert.ok(!c.env.some((l) => l.startsWith(`${k}=`)), k); }
    cfg({});
  });
}

const DAY = 86400000;
const proj = path.join(home, '.claude', 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(path.join(proj, 'memory'), { recursive: true });
const id = (n) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
const put = (n, { days = 40, entry = ['sdk-ts'], cwd = root } = {}) => {
  const f = path.join(proj, `${id(n)}.jsonl`);
  fs.writeFileSync(f, entry.map((e) => JSON.stringify({ type: 'user', entrypoint: e, cwd })).join('\n') + '\n');
  const t = new Date(Date.now() - days * DAY); fs.utimesSync(f, t, t);
  return f;
};
const none = { settingsFiles: [] };
await ok('removes only old transcripts of this agent; keeps user, current, recent, other-folder ones and memory/', () => {
  const old = put(1);
  fs.mkdirSync(path.join(proj, id(1), 'subagents'), { recursive: true }); fs.writeFileSync(path.join(proj, id(1), 'subagents', 'a.jsonl'), 'x');
  const mem = path.join(proj, 'memory', 'MEMORY.md'); fs.writeFileSync(mem, 'm'); fs.utimesSync(mem, new Date(0), new Date(0));
  const kept = [mem, put(2, { days: 5 }), put(3, { entry: ['cli'] }), put(4, { entry: ['sdk-ts', 'claude-vscode'] }), put(5, { cwd: '/elsewhere' }), put(6), put(7), put(8, { entry: [] })];
  saveSessionId(root, 'claude-tui', id(6));
  const r = D.pruneClaudeTranscripts(root, { ...none, keep: [id(7)] });
  assert.equal(r.files, 1);
  assert.ok(!fs.existsSync(old) && !fs.existsSync(path.join(proj, id(1))), 'transcript + its side dir gone');
  for (const f of kept) { assert.ok(fs.existsSync(f), f); }
});
await ok("a longer cleanupPeriodDays wins; unreadable settings, 0 days or an attached folder → nothing removed", () => {
  const f = put(9), s = path.join(home, 's.json');
  const n = (o) => D.pruneClaudeTranscripts(root, { settingsFiles: [s], keep: [id(7)], ...o }).files;
  fs.writeFileSync(s, '{"cleanupPeriodDays":365}'); assert.equal(n(), 0);
  fs.writeFileSync(s, '{ broken'); assert.equal(n(), 0);
  fs.writeFileSync(s, '{"cleanupPeriodDays":7}'); assert.equal(n({ days: 0 }), 0);
  assert.equal(D.claudeTranscriptDays({ claudeTranscriptDays: 0 }), 0); assert.equal(D.claudeTranscriptDays({ claudeTranscriptDays: -3 }), 30); assert.equal(D.claudeTranscriptDays({}), 30);
  const set = path.join(root, '.autodev', 'settings.json');
  fs.writeFileSync(set, '{"attachedFolder":true}'); assert.equal(n(), 0, 'attached');
  fs.rmSync(set); assert.ok(fs.existsSync(f));
  assert.equal(n(), 1);
});
await ok('opencode tool outputs older than 7 days are removed', () => {
  const d = path.join(home, 'tool-output'); fs.mkdirSync(d);
  for (const [f, age] of [['tool_old', 8], ['tool_new', 1], ['other', 99]]) { const p = path.join(d, f); fs.writeFileSync(p, 'x'); const t = new Date(Date.now() - age * DAY); fs.utimesSync(p, t, t); }
  assert.equal(D.pruneOpencodeToolOutput(Date.now(), d).files, 1);
  assert.deepEqual(fs.readdirSync(d).sort(), ['other', 'tool_new']);
});
await ok('config set --user stores the keys', () => {
  const b = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'autodev.js');
  for (const [k, v] of [['claudeTelemetry', 'true'], ['opencodeTelemetry', 'on'], ['claudeTranscriptDays', '14']]) { execFileSync(process.execPath, [b, 'config', 'set', k, v, '--user'], { env: process.env, stdio: 'ignore' }); }
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.autodev', 'config.json'), 'utf8')), { claudeTelemetry: true, opencodeTelemetry: true, claudeTranscriptDays: 14 });
});
console.log(`providerTelemetry: ${pass} passed`);
process.exit(0);
