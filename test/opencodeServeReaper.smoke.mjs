// opencode serve reaper (CLI 1.10.10): fake /proc tree → only same-uid serves in
// our port range that are ours (parent = us) or orphaned (parent = 1), plus their
// shim-spawned serve children, are signalled. Live-parent serves are untouched.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseOpencodeServeArgv, listOpencodeServes, reapOpencodeServePort, sweepOrphanOpencodeServes } from '../out/providers/opencode/serveReaper.js';

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const proc = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-reaper-'));
const mk = (pid, ppid, uid, argv) => {
  fs.mkdirSync(path.join(proc, String(pid)), { recursive: true });
  fs.writeFileSync(path.join(proc, String(pid), 'cmdline'), argv.join('\0') + '\0');
  fs.writeFileSync(path.join(proc, String(pid), 'status'), `Name:\tx\nPPid:\t${ppid}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
};
const serve = (port) => ['serve', '--hostname=127.0.0.1', `--port=${port}`];
const SELF = 5000, UID = 1002;
try {
  mk(10, 1, UID, ['node', '/usr/bin/opencode', ...serve(4096)]);          // orphan shim
  mk(11, 10, UID, ['/x/opencode-linux-x64/bin/opencode', ...serve(4096)]); // its native child
  mk(20, 777, UID, ['/x/bin/opencode', ...serve(4097)]);                  // live foreign parent
  mk(30, SELF, UID, ['node', '/usr/bin/opencode', ...serve(4098)]);       // ours
  mk(31, 30, UID, ['/x/bin/opencode', ...serve(4098)]);                   // ours, native
  mk(40, 1, 0, ['/x/bin/opencode', ...serve(4099)]);                      // orphan, other uid
  mk(50, 1, UID, ['/x/bin/opencode', 'serve', '--hostname=127.0.0.1', '--port=4599']); // out of range
  mk(60, 1, UID, ['/bin/bash', '-c', 'opencode serve --hostname=127.0.0.1 --port=4100']); // a shell, not opencode
  mk(70, 1, UID, ['/x/bin/opencode', 'run', '--port=4100']);              // not serve

  await ok('argv parser', () => {
    assert.equal(parseOpencodeServeArgv(['/x/opencode', ...serve(4100)]), 4100);
    assert.equal(parseOpencodeServeArgv(['node', '/usr/bin/opencode', ...serve(4200)]), 4200);
    assert.equal(parseOpencodeServeArgv(['/x/opencode', ...serve(4201)]), null);
    assert.equal(parseOpencodeServeArgv(['/bin/bash', '-c', 'opencode serve --hostname=127.0.0.1 --port=4100']), null);
  });
  await ok('lists only real serves in range', () => {
    assert.deepEqual(listOpencodeServes(proc).map(p => p.pid).sort((a, b) => a - b), [10, 11, 20, 30, 31, 40]);
  });
  const killed = [];
  const kill = (pid, sig) => { killed.push([pid, sig]); if (sig === 'SIGKILL') { fs.rmSync(path.join(proc, String(pid)), { recursive: true, force: true }); } };
  await ok('sweep kills only same-uid orphans (+ shim child), SIGTERM then SIGKILL', async () => {
    const pids = sweepOrphanOpencodeServes({ procRoot: proc, uid: UID, selfPid: SELF, graceMs: 30, kill });
    assert.deepEqual(pids.sort(), [10, 11]);
    assert.deepEqual(killed.map(k => k.join(':')).sort(), ['10:SIGTERM', '11:SIGTERM']);
    await new Promise(r => setTimeout(r, 80));
    assert.ok(killed.some(k => k[0] === 11 && k[1] === 'SIGKILL'));
    assert.ok(fs.existsSync(path.join(proc, '20')), 'live-parent serve untouched');
    assert.ok(fs.existsSync(path.join(proc, '40')), 'other uid untouched');
  });
  await ok('port reap kills our serve + its child only', async () => {
    killed.length = 0;
    assert.deepEqual(reapOpencodeServePort(4097, { procRoot: proc, uid: UID, selfPid: SELF, graceMs: 10, kill }), []);
    const pids = reapOpencodeServePort(4098, { procRoot: proc, uid: UID, selfPid: SELF, graceMs: 10, kill });
    assert.deepEqual(pids.sort(), [30, 31]);
    assert.equal(killed[0][0], 31, 'child signalled first');
    await new Promise(r => setTimeout(r, 50));
  });
  await ok('no SIGKILL when the PID was reused by a different process', async () => {
    killed.length = 0;
    mk(80, 1, UID, ['/x/bin/opencode', ...serve(4150)]);
    sweepOrphanOpencodeServes({ procRoot: proc, uid: UID, selfPid: SELF, graceMs: 20, kill: (pid, sig) => {
      killed.push([pid, sig]);
      if (sig === 'SIGTERM') { mk(80, 1, UID, ['/usr/bin/sleep', '100']); } // pid reused
    } });
    await new Promise(r => setTimeout(r, 60));
    assert.deepEqual(killed.map(k => k.join(':')), ['80:SIGTERM']);
  });
} finally { fs.rmSync(proc, { recursive: true, force: true }); }
console.log(`opencodeServeReaper: ${pass} passed`);
