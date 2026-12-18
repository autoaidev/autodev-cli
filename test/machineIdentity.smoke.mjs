// Offline smoke — machine fingerprint reported on agent_online (CLI side).
// PARITY: autodev-app src/main/machineIdentity.ts must produce the SAME hash for
// the same raw id — both repos pin this vector. Never log a raw machine id.
// Run: node test/machineIdentity.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import * as fs from 'node:fs';

const { fingerprintFromRawId, machineIdentity, MACHINE_FP_SALT } = await import('../out/machineIdentity.js');

assert.strictEqual(MACHINE_FP_SALT, 'autodev-machine-fp:v1:');
// Shared parity vector (also in autodev-app test/machineIdentity.test.ts).
assert.strictEqual(fingerprintFromRawId('0123456789abcdef0123456789abcdef'), '645fdaf802f8de7649eb64f2584982e2');
// Normalised: whitespace / case do not change it (Windows GUIDs are upper-case + dashed elsewhere).
assert.strictEqual(fingerprintFromRawId('  0123456789ABCDEF0123456789ABCDEF\n'), '645fdaf802f8de7649eb64f2584982e2');
assert.strictEqual(fingerprintFromRawId(''), undefined);
assert.strictEqual(fingerprintFromRawId(null), undefined);

const id = machineIdentity();
assert.strictEqual(id.platform, process.platform);
assert.ok(id.osUser, 'osUser resolved');
if (process.platform === 'linux' && fs.existsSync('/etc/machine-id')) {
  const raw = fs.readFileSync('/etc/machine-id', 'utf8').trim();
  assert.match(id.machineFp, /^[0-9a-f]{32}$/);
  assert.ok(!id.machineFp.includes(raw) && !raw.includes(id.machineFp), 'never the raw id');
  assert.ok(!JSON.stringify(id).includes(raw), 'raw id absent from payload');
}
console.log('machineIdentity smoke: OK');
