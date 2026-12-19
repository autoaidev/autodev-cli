// Offline smoke — `autodev office <slug>` never starts characters that run on a cloud VM.
//
// pixel-office 954459e added leader-spawned cloud teammates (spawn_agent placement
// remote|ephemeral); start_remote_task creates "Remote · …" characters that also run on
// a VM. Starting them locally runs a second copy of the agent (the server now 409s their
// credentials). Locks:
//   - isCloudRosterRow: placement {kind}/string, kind, remoteRunId, deployerAgentId,
//     "Remote · " name prefix → cloud; plain local rows → not cloud;
//   - parseRosterResponse marks `cloud`; planRosterChanges puts them in plan.cloud, never
//     plan.start (even when offline), and never stops them;
//   - opts.isCloud (ids the server refused with 409) skips too.
// Run: node test/officeCloudSkip.smoke.mjs   (after npm run build)
import assert from 'node:assert';

const { parseRosterResponse, planRosterChanges, isCloudRosterRow } = await import('../out/core/officeRoster.js');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };
console.log('office skips cloud characters');

ok('isCloudRosterRow markers', () => {
  assert.strictEqual(isCloudRosterRow({ name: 'A', placement: { kind: 'ephemeral', expiresAt: null } }), true);
  assert.strictEqual(isCloudRosterRow({ name: 'A', placement: { kind: 'remote' } }), true);
  assert.strictEqual(isCloudRosterRow({ name: 'A', placement: 'remote' }), true);
  assert.strictEqual(isCloudRosterRow({ name: 'A', kind: 'ephemeral' }), true);
  assert.strictEqual(isCloudRosterRow({ name: 'A', placement: { kind: 'remote_task', expiresAt: null }, runsOnVm: true }), true);
  assert.strictEqual(isCloudRosterRow({ name: 'A', runsOnVm: true }), true);
  assert.strictEqual(isCloudRosterRow({ name: 'A', runsOnVm: false, placement: null }), false);
  assert.strictEqual(isCloudRosterRow({ name: 'Remote · old', runsOnVm: false, deployerAgentId: 5 }), false);
  assert.strictEqual(isCloudRosterRow({ name: 'A', remoteRunId: 14 }), true);
  assert.strictEqual(isCloudRosterRow({ name: 'A', deployerAgentId: 7 }), true);
  assert.strictEqual(isCloudRosterRow({ name: 'Remote · fix the bug' }), true);
  assert.strictEqual(isCloudRosterRow({ name: 'A', placement: null, deployerAgentId: null, remoteRunId: null }), false);
  assert.strictEqual(isCloudRosterRow({ name: 'A', placement: { kind: 'local' } }), false);
  assert.strictEqual(isCloudRosterRow({ name: 'Remotely' }), false);
});

ok('roster → plan: cloud rows are skipped, never started or stopped', () => {
  const roster = parseRosterResponse({ success: true, data: [
    { id: 'l1', name: 'Local', isConnected: false, placement: null },
    { id: 'c1', name: 'Eph', isConnected: false, placement: { kind: 'ephemeral', expiresAt: null } },
    { id: 'c2', name: 'Remote · task', isConnected: false },
    { id: 'c3', name: 'Refused', isConnected: false },
  ] });
  assert.strictEqual(roster.find((a) => a.id === 'c1').cloud, true);
  assert.strictEqual(roster.find((a) => a.id === 'l1').cloud, undefined);
  const plan = planRosterChanges(roster, [], { isCloud: (a) => a.id === 'c3' });
  assert.deepStrictEqual(plan.start.map((a) => a.id), ['l1']);
  assert.deepStrictEqual(plan.cloud.map((a) => a.id).sort(), ['c1', 'c2', 'c3']);
  assert.deepStrictEqual(plan.stop, []);
});

console.log(`\nofficeCloudSkip: ${pass} passed`);
