// Child processes must not inherit ELECTRON_RUN_AS_NODE from an Electron host.
// Run: node test/childEnv.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { makeTmp } from './_tmp.mjs';

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };

const { childProcessEnv, ownScriptEnv, captureHostElectronRunAsNode, ELECTRON_RUN_AS_NODE } = await import('../out/core/childEnv.js');
const { grokSpawnEnv } = await import('../out/providers/grok/tracePolicy.js');

console.log('child env');

ok('childProcessEnv drops ELECTRON_RUN_AS_NODE and keeps the rest', () => {
  const env = childProcessEnv(
    { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1', TERM: 'xterm' },
    { FOO: 'bar' },
  );
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.TERM, 'xterm');
  assert.equal(env.FOO, 'bar');
  assert.equal(ELECTRON_RUN_AS_NODE, 'ELECTRON_RUN_AS_NODE');
});

ok('a spawned child does not see ELECTRON_RUN_AS_NODE', () => {
  const dir = fs.realpathSync(makeTmp('autodev-child-env-'));
  const env = childProcessEnv({ ...process.env, ELECTRON_RUN_AS_NODE: '1', CHILD_ENV_DIR: dir });
  const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(process.env.ELECTRON_RUN_AS_NODE || "absent")'], {
    env, encoding: 'utf8', cwd: dir,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'absent');
});

ok('grok spawn env strips the variable unless the keepalive asks to keep it', () => {
  const base = { PATH: process.env.PATH || '/usr/bin', ELECTRON_RUN_AS_NODE: '1', TERM: 'xterm' };
  const stripped = grokSpawnEnv({ TERM: 'xterm' }, base);
  assert.equal(stripped.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(stripped.TERM, 'xterm');
  const kept = grokSpawnEnv({ ELECTRON_RUN_AS_NODE: '1', TERM: 'xterm' }, base);
  assert.equal(kept.ELECTRON_RUN_AS_NODE, '1');
});

ok('ownScriptEnv puts the variable back only for an Electron host', () => {
  const plain = ownScriptEnv({ PATH: '/bin', ELECTRON_RUN_AS_NODE: '1' });
  if (!process.versions.electron) {
    assert.equal(plain.ELECTRON_RUN_AS_NODE, undefined);
  }
  const prev = process.env.ELECTRON_RUN_AS_NODE;
  process.env.ELECTRON_RUN_AS_NODE = '1';
  captureHostElectronRunAsNode();
  try {
    assert.equal(process.env.ELECTRON_RUN_AS_NODE, undefined);
    const env = ownScriptEnv({ PATH: '/bin', ELECTRON_RUN_AS_NODE: '1', KEEP: 'yes' });
    assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(env.KEEP, 'yes');
    assert.equal(env.PATH, '/bin');
    const again = childProcessEnv({ PATH: '/bin', ELECTRON_RUN_AS_NODE: '1' });
    assert.equal(again.ELECTRON_RUN_AS_NODE, undefined);
  } finally {
    if (prev === undefined) { delete process.env.ELECTRON_RUN_AS_NODE; }
    else { process.env.ELECTRON_RUN_AS_NODE = prev; }
  }
});

ok('a provider-style shell started from an Electron host does not pass the variable through', () => {
  const dir = fs.realpathSync(makeTmp('autodev-child-shell-'));
  const marker = path.join(dir, 'out.txt');
  process.env.ELECTRON_RUN_AS_NODE = '1';
  const env = childProcessEnv();
  delete process.env.ELECTRON_RUN_AS_NODE;
  const script = `#!/bin/sh\nprintf '%s' "\${ELECTRON_RUN_AS_NODE-absent}" > ${JSON.stringify(marker)}\n`;
  const sh = path.join(dir, 'tool.sh');
  fs.writeFileSync(sh, script, { mode: 0o755 });
  fs.chmodSync(sh, 0o755);
  const r = spawnSync('/bin/sh', [sh], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'absent');
});

console.log(`\n${pass} checks passed`);
