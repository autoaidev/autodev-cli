// Run after `npm run build` (imports the compiled JS from out/).
// Verifies killProcessTree reaps a whole tree (parent + grandchildren) on the
// current platform, and that the win32 taskkill argv is built correctly.
import * as child_process from 'child_process';
import * as fs from 'fs';
import assert from 'assert';
import { killProcessTree, killProcessTreeByPids, ownProcessGroup, taskkillArgs } from '../out/core/killProcessTree.js';

let failures = 0;
function ok(cond, msg) {
  if (cond) { console.log(`  ok - ${msg}`); }
  else { console.error(`  FAIL - ${msg}`); failures++; }
}

// --- 1. win32 taskkill argv construction (pure, platform-independent) --------
assert.deepStrictEqual(taskkillArgs(1234), ['/PID', '1234', '/T', '/F']);
ok(true, 'taskkillArgs builds `/PID <pid> /T /F`');

// --- 2. guards: refuse pid <= 1 and non-integers (must not throw) ------------
killProcessTree(0);
killProcessTree(1);
killProcessTree(-5);
killProcessTree(NaN);
killProcessTreeByPids([]);
ok(true, 'guards (pid<=1, NaN, empty list) are safe no-ops');

const alive = (p) => { try { process.kill(p, 0); return true; } catch { return false; } };

// Read direct children of a pid from /proc (Linux); [] elsewhere.
function childrenOf(pid) {
  const kids = [];
  try {
    for (const name of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) { continue; }
      try {
        const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
        const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (Number(rest[1]) === pid) { kids.push(Number(name)); }
      } catch { /* vanished */ }
    }
  } catch { /* no /proc */ }
  return kids;
}

async function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// --- 3. live tree kill on the current platform -------------------------------
// `sh -c 'sleep 300 & sleep 300'`: the sh (child.pid) has two sleep children.
const child = child_process.spawn('sh', ['-c', 'sleep 300 & sleep 300'], { stdio: 'ignore' });
await new Promise((resolve, reject) => {
  child.once('spawn', resolve);
  child.once('error', reject);
});
await sleep(600); // let the grandchildren come up

const grandchildren = childrenOf(child.pid);
ok(alive(child.pid), 'parent sh is alive before kill');
if (process.platform === 'linux') {
  ok(grandchildren.length >= 2, `found ${grandchildren.length} grandchild sleep(s) before kill`);
}

killProcessTree(child.pid);

// Poll up to ~3s for the whole tree to die.
let deadline = Date.now() + 3000;
let allGone = false;
while (Date.now() < deadline) {
  const parentGone = !alive(child.pid);
  const kidsGone = grandchildren.every((p) => !alive(p));
  if (parentGone && kidsGone) { allGone = true; break; }
  await sleep(100);
}
try { child.kill('SIGKILL'); } catch { /* already dead */ }

ok(!alive(child.pid), 'parent sh is dead after killProcessTree');
if (process.platform === 'linux') {
  const survivors = grandchildren.filter((p) => alive(p));
  ok(survivors.length === 0, `all grandchildren reaped (survivors: ${survivors.join(',') || 'none'})`);
} else {
  ok(allGone, 'tree reaped (parent gone)');
}

// --- 4. never signal OUR OWN process group ----------------------------------
// A non-detached child shares our group; killing its tree must never fan out to
// -<our pgid> (that would hit us and whoever spawned us: the desktop app, a
// harness client, npm). And even when handed the leader of our own group (or our
// own pid) it must not group-kill. process.kill is spied: case (a) forwards real
// signals except to our own group/pid, case (b) records only.
if (process.platform !== 'win32') {
  const pgid = ownProcessGroup();
  ok(pgid > 1, `ownProcessGroup() resolves (${pgid})`);
  const realKill = process.kill.bind(process);
  const calls = [];
  const guarded = new Set([process.pid, -process.pid, -pgid]);
  process.kill = (target, sig) => {
    calls.push(target);
    if (guarded.has(target)) { return true; } // never actually signal ourselves
    return realKill(target, sig);
  };
  try {
    const nd = child_process.spawn('sh', ['-c', 'sleep 300 & sleep 300'], { stdio: 'ignore' });
    await new Promise((resolve, reject) => { nd.once('spawn', resolve); nd.once('error', reject); });
    await sleep(300);
    killProcessTree(nd.pid);
    let until = Date.now() + 3000;
    while (Date.now() < until && alive(nd.pid)) { await sleep(50); }
    try { realKill(nd.pid, 'SIGKILL'); } catch { /* gone */ }
    ok(!calls.includes(-pgid) && !calls.includes(-process.pid), 'non-detached child: no signal to our own process group');
    ok(!alive(nd.pid), 'non-detached child tree still reaped');

    // (b) record-only: hand it the leader of our own group and our own pid.
    calls.length = 0;
    process.kill = (target) => { calls.push(target); return true; };
    killProcessTree(pgid);
    killProcessTree(process.pid);
    ok(!calls.includes(-pgid) && !calls.includes(-process.pid), `own group leader / own pid: never group-killed (targets: ${calls.filter((c) => c < 0).join(',') || 'none negative'})`);
  } finally {
    process.kill = realKill;
  }
}

if (failures) {
  console.error(`killProcessTree.smoke: ${failures} FAILURE(S)`);
  process.exit(1);
}
console.log('killProcessTree.smoke: PASS');
