// Smoke test for the hooks-events*.jsonl size cap (src/core/hookEventsPrune.ts):
//   • over the cap → cut to the newest ~25% of the cap, whole lines only, atomic;
//   • under the cap → untouched; disabled (config / env) → untouched;
//   • env AUTODEV_HOOK_EVENTS_MAX_MB overrides ~/.autodev/config.json hookEvents;
//   • the generated hook script prunes too; concurrent appenders never leave a
//     partial line; a tailer can map its offset through the prune sidecar.
// Run after `npm run build`.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, spawnSync } from 'child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hookprune-'));
process.env.HOME = path.join(tmp, 'home');
process.env.USERPROFILE = process.env.HOME;
fs.mkdirSync(path.join(process.env.HOME, '.autodev'), { recursive: true });
delete process.env.AUTODEV_HOOK_EVENTS_MAX_MB;

const P = await import('../out/core/hookEventsPrune.js');
const { hookScriptBodies } = await import('../out/hooksManager.js');
const MB = 1024 * 1024;

let failures = 0;
const ok = (cond, msg) => { if (!cond) { failures++; console.error('  ✗ ' + msg); } else { console.log('  ✓ ' + msg); } };
const cfgFile = path.join(process.env.HOME, '.autodev', 'config.json');
const setCfg = (o) => { if (o === null) { fs.rmSync(cfgFile, { force: true }); } else { fs.writeFileSync(cfgFile, JSON.stringify(o)); } P.resetHookEventsPruneCache(); };
const setEnv = (v) => { if (v === undefined) { delete process.env.AUTODEV_HOOK_EVENTS_MAX_MB; } else { process.env.AUTODEV_HOOK_EVENTS_MAX_MB = v; } P.resetHookEventsPruneCache(); };

/** Fill `file` with ~`bytes` of JSON lines (n-numbered, uneven lengths). */
function fill(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const parts = []; let size = 0; let i = 0;
  while (size < bytes) {
    const l = JSON.stringify({ hook_event_name: 'PostToolUse', n: i, pad: 'x'.repeat(50 + (i * 37) % 400) }) + '\n';
    parts.push(l); size += l.length; i++;
  }
  fs.writeFileSync(file, parts.join(''));
  return i; // line count
}
const lines = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
const allParse = (file) => lines(file).every((l) => { try { JSON.parse(l); return true; } catch { return false; } });

// ── defaults / config / env resolution ────────────────────────────────────
setCfg(null); setEnv(undefined);
ok(P.resolveHookEventsMaxBytes() === 50 * MB, 'default cap is 50 MB');
setCfg({ hookEvents: { maxSizeMb: 7 } });
ok(P.resolveHookEventsMaxBytes() === 7 * MB, 'config hookEvents.maxSizeMb is honored');
setCfg({ hookEvents: { maxSizeMb: 7, autoPrune: false } });
ok(P.resolveHookEventsMaxBytes() === 0, 'config hookEvents.autoPrune=false disables');
setCfg({ hookEvents: { maxSizeMb: 0 } });
ok(P.resolveHookEventsMaxBytes() === 0, 'config hookEvents.maxSizeMb=0 disables');
setCfg({ hookEvents: { maxSizeMb: 100 } }); setEnv('3');
ok(P.resolveHookEventsMaxBytes() === 3 * MB, 'env AUTODEV_HOOK_EVENTS_MAX_MB overrides config');
setEnv('off');
ok(P.resolveHookEventsMaxBytes() === 0, 'env off disables');
setEnv('0');
ok(P.resolveHookEventsMaxBytes() === 0, 'env 0 disables');
setCfg({ hookEvents: { autoPrune: false } }); setEnv('2');
ok(P.resolveHookEventsMaxBytes() === 2 * MB, 'env cap re-enables over config autoPrune=false');
setCfg('not json'); fs.writeFileSync(cfgFile, '{bad'); setEnv(undefined);
ok(P.resolveHookEventsMaxBytes() === 50 * MB, 'corrupt config → default');

// ── over the cap → tail kept, whole lines, atomic ─────────────────────────
const ws = path.join(tmp, 'ws');
const file = path.join(ws, '.autodev', 'hooks-events.jsonl');
const total = fill(file, 3 * MB);
const before = fs.statSync(file);
const r = P.pruneHookEventsFile(file, 2 * MB);
const after = fs.statSync(file);
ok(r === 'pruned', 'over-cap file is pruned');
ok(after.size <= 0.5 * MB && after.size > 0.4 * MB, `kept ~25% of the cap (${after.size} bytes)`);
ok(allParse(file), 'every kept line is whole JSON (no partial first line)');
ok(fs.readFileSync(file, 'utf8').endsWith('\n'), 'file still ends with a newline');
ok(JSON.parse(lines(file).pop()).n === total - 1, 'newest line kept');
const ns = lines(file).map((l) => JSON.parse(l).n);
ok(ns.every((n, i) => i === 0 || n === ns[i - 1] + 1), 'kept lines are a contiguous tail');
ok(after.mode === before.mode, 'file mode preserved');
const leftovers = fs.readdirSync(path.dirname(file)).filter((n) => /\.prune\.(lock|tmp)$|\.tmp$/.test(n));
ok(leftovers.length === 0, 'no lock / tmp files left behind');
const side = JSON.parse(fs.readFileSync(file + '.prune.json', 'utf8'));
ok(side.fromIno === before.ino && side.toIno === after.ino && side.cut === before.size - after.size, 'sidecar records the cut');
// tailer offset mapping: offset at old EOF → new EOF
ok(P.rebasePrunedOffset(file, before.size, before.ino, after) === after.size, 'rebasePrunedOffset maps old EOF to new EOF');
ok(P.rebasePrunedOffset(file, 10, before.ino, after) === null, 'offset before the cut → null');

// ── under cap / disabled → untouched ──────────────────────────────────────
const small = path.join(ws, '.autodev', 'hooks-events-agent1.jsonl');
fill(small, 200 * 1024);
const smallBefore = fs.readFileSync(small);
ok(P.pruneHookEventsFile(small, 1 * MB) === 'skip' && fs.readFileSync(small).equals(smallBefore), 'under-cap file untouched');
const big2 = path.join(ws, '.autodev', 'hooks-events-agent2.jsonl');
fill(big2, 3 * MB);
const big2Size = fs.statSync(big2).size;
setCfg({ hookEvents: { autoPrune: false } }); setEnv(undefined);
let res = P.pruneAllHookEvents([ws], { includeGlobal: false });
ok(fs.statSync(big2).size === big2Size && res.every((x) => x.result === 'skip'), 'disabled in config → untouched');
setCfg({ hookEvents: { maxSizeMb: 1 } }); setEnv('off');
P.maybePruneHookEvents(big2);
ok(fs.statSync(big2).size === big2Size, 'env off → maybePrune leaves it alone');

// ── env override + pruneAll (workspace + global) ──────────────────────────
setCfg({ hookEvents: { maxSizeMb: 100 } }); setEnv('1');
const glob = path.join(process.env.HOME, '.autodev', 'hooks-events.jsonl');
fill(glob, 1.5 * MB);
res = P.pruneAllHookEvents([ws]);
ok(fs.statSync(big2).size <= 0.25 * MB && allParse(big2), 'env cap (1 MB) prunes the per-agent file');
ok(fs.statSync(glob).size <= 0.25 * MB && allParse(glob), 'global ~/.autodev file pruned too');
ok(fs.readFileSync(small).equals(smallBefore), 'small file still untouched');

// ── maybePrune throttle: first call checks, next calls are counted ────────
setEnv('1');
const thr = path.join(ws, '.autodev', 'hooks-events-thr.jsonl');
fill(thr, 1.5 * MB);
const now = Date.now();
P.maybePruneHookEvents(thr, now);
ok(fs.statSync(thr).size <= 0.25 * MB, 'maybePrune prunes on its first check');
fill(thr, 1.5 * MB);
P.maybePruneHookEvents(thr, now + 1000);
ok(fs.statSync(thr).size > MB, 'throttled: no stat within 60 s / 500 appends');
P.maybePruneHookEvents(thr, now + 61_000);
ok(fs.statSync(thr).size <= 0.25 * MB, 'checks again after 60 s');
ok(P.maybePruneHookEvents(path.join(ws, 'nope.jsonl'), now + 999_999) === undefined, 'missing file: no throw');

// ── generated hook script prunes (external writer path) ───────────────────
const scr = path.join(tmp, 'hook-append.mjs');
fs.writeFileSync(scr, hookScriptBodies().append);
const sFile = path.join(tmp, 'ws2', '.autodev', 'hooks-events.jsonl');
fill(sFile, 1.5 * MB);
const env = { ...process.env, AUTODEV_HOOK_EVENTS_MAX_MB: '1' };
let run = spawnSync(process.execPath, [scr, sFile, 'Stop', 'claude'], { input: '{"x":1}', env });
ok(run.status === 0 && fs.statSync(sFile).size <= 0.25 * MB && allParse(sFile), 'hook script prunes the sink over the cap');
ok(JSON.parse(lines(sFile).pop()).hook === 'Stop', 'hook script still appended its event');
fill(sFile, 1.5 * MB);
const sz0 = fs.statSync(sFile).size;
run = spawnSync(process.execPath, [scr, sFile], { input: '{"x":2}', env: { ...env, AUTODEV_HOOK_EVENTS_MAX_MB: 'off' } });
ok(run.status === 0 && fs.statSync(sFile).size > sz0, 'hook script: env off → no prune');

// ── concurrent appenders while pruning: no partial lines, file never lost ─
const cFile = path.join(tmp, 'ws3', '.autodev', 'hooks-events.jsonl');
fill(cFile, 0.9 * MB);
const writer = `const fs=require('fs');const f=process.argv[1];const id=process.argv[2];
for(let i=0;i<4000;i++){fs.appendFileSync(f,JSON.stringify({w:id,i,pad:'y'.repeat(200)})+'\\n');}`;
const kids = [0, 1, 2].map((k) => new Promise((resolve) => {
  const c = spawn(process.execPath, ['-e', writer, cFile, String(k)], { stdio: 'ignore' });
  c.on('exit', resolve);
}));
let done = false; let prunes = 0; let lost = false;
Promise.all(kids).then(() => { done = true; });
while (!done) {
  if (P.pruneHookEventsFile(cFile, 1 * MB) === 'pruned') { prunes++; }
  if (!fs.existsSync(cFile)) { lost = true; }
  await new Promise((r) => setTimeout(r, 2));
}
ok(!lost, 'file never disappears during concurrent prune');
ok(prunes > 0, `pruned ${prunes}× while 3 writers appended`);
ok(allParse(cFile), 'no partial / interleaved line after concurrent prunes');
// Per writer, the kept lines must be a gap-free run of `i` ending at its last
// line (a gap = a line lost in the prune race).
const objs = lines(cFile).map((l) => JSON.parse(l)).filter((o) => o.w !== undefined);
const gapFree = [0, 1, 2].every((k) => {
  const is = objs.filter((o) => o.w === String(k)).map((o) => o.i).sort((a, b) => a - b);
  return is.every((v, j) => j === 0 || v === is[j - 1] + 1) && (is.length === 0 || is[is.length - 1] === 3999);
});
ok(gapFree, 'no appended line lost across prunes (gap-free per writer)');

fs.rmSync(tmp, { recursive: true, force: true });
if (failures) { console.error(`\nhookEventsPrune: ${failures} failure(s)`); process.exit(1); }
console.log('\nhookEventsPrune: all passed');
