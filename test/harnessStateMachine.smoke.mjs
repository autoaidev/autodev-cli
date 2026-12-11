// Offline smoke — harness task state machine (docs/HARNESS-API-PLAN.md §4.1, §9).
// Table-driven: every allowed edge, every rejected edge → invalid_state,
// succeeded/cancelled final, failed → queued only with `requeued`, forced done →
// verified:false, transient `interrupted`, transitions[] capped at 32.
// Run: node test/harnessStateMachine.smoke.mjs   (after npm run build)
import assert from 'node:assert';

const sm = await import('../out/harness/stateMachine.js');
const { transition, ALL_STATES, ALLOWED_TRANSITIONS, MAX_TRANSITIONS, isTerminal, isFinal } = sm;

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };
const AT = '2026-12-11T10:00:00.000Z';

function mk(state, extra = {}) {
  return {
    id: 'task-2026-12-11-abc123', text: 't', state, reason: null, verified: null,
    source: 'harness', priority: 'normal', attempt: 1, max_attempts: 3,
    provider: null, model: null, session_id: null, usage: null, pending_prompt_id: null,
    delivered_at: null, final_message: null, created_at: AT, started_at: null, updated_at: AT,
    finished_at: null, first_seq: null, last_seq: null,
    transitions: [{ to: state, at: AT, cause: 'submitted', seq: null, reason: null }],
    ...extra,
  };
}

// Reason each allowed edge needs (others use the defaults).
const REASON_FOR = {
  'running->queued': 'reauth_required',
  'failed->queued': 'requeued',
};

const EXPECTED = {
  queued: ['running', 'cancelled'],
  running: ['waiting_input', 'retrying', 'succeeded', 'failed', 'cancelled', 'queued', 'interrupted'],
  waiting_input: ['running', 'cancelled', 'interrupted'],
  retrying: ['running', 'failed', 'cancelled', 'interrupted'],
  failed: ['queued'],
  succeeded: [],
  cancelled: [],
};
const TARGETS = [...ALL_STATES, 'interrupted'];

console.log('harnessStateMachine smoke');

ok('the transition table matches §4.1 exactly', () => {
  for (const s of ALL_STATES) {
    assert.deepStrictEqual([...ALLOWED_TRANSITIONS[s]].sort(), [...EXPECTED[s]].sort(), `edges from ${s}`);
  }
});

let allowedCount = 0; let rejectedCount = 0;
ok('every allowed edge succeeds and stores the right state', () => {
  for (const from of ALL_STATES) {
    for (const to of EXPECTED[from]) {
      const t = mk(from);
      const reason = REASON_FOR[`${from}->${to}`];
      const r = transition(t, to, { cause: 'outcome', at: AT, ...(reason ? { reason } : {}) });
      assert.ok(r.ok, `${from} -> ${to} should be allowed: ${r.message ?? ''}`);
      const stored = to === 'interrupted' ? 'queued' : to;
      assert.strictEqual(r.task.state, stored, `${from} -> ${to} stores ${stored}`);
      assert.strictEqual(t.state, from, 'input task is not mutated');
      allowedCount++;
    }
  }
});

ok('every other edge (incl. self-loops) is rejected with invalid_state', () => {
  for (const from of ALL_STATES) {
    for (const to of TARGETS) {
      if (EXPECTED[from].includes(to)) { continue; }
      const r = transition(mk(from), to, { cause: 'outcome', at: AT });
      assert.strictEqual(r.ok, false, `${from} -> ${to} must be rejected`);
      assert.strictEqual(r.code, 'invalid_state');
      rejectedCount++;
    }
  }
  assert.ok(allowedCount === 17 && rejectedCount === 39, `counts ${allowedCount}/${rejectedCount}`);
});

ok('succeeded and cancelled are final; failed is terminal but not final', () => {
  for (const s of ['succeeded', 'cancelled']) {
    assert.ok(isFinal(s) && isTerminal(s));
    for (const to of TARGETS) {
      for (const reason of [undefined, 'requeued', 'reauth_required']) {
        assert.strictEqual(transition(mk(s), to, { cause: 'requeued', at: AT, reason }).ok, false, `${s} -> ${to}`);
      }
    }
  }
  assert.ok(isTerminal('failed') && !isFinal('failed'));
});

ok('failed → queued only with reason requeued', () => {
  for (const reason of [undefined, null, 'stranded', 'reauth_required', 'agent_done']) {
    assert.strictEqual(transition(mk('failed'), 'queued', { cause: 'requeued', at: AT, reason }).ok, false, String(reason));
  }
  const r = transition(mk('failed', { finished_at: AT, reason: 'retries_exhausted' }), 'queued', { cause: 'requeued', at: AT, reason: 'requeued' });
  assert.ok(r.ok);
  assert.strictEqual(r.task.reason, 'requeued');
  assert.strictEqual(r.task.finished_at, null, 'finished_at cleared on requeue');
});

ok('running → queued only with reauth_required', () => {
  assert.strictEqual(transition(mk('running'), 'queued', { cause: 'requeued', at: AT }).ok, false);
  assert.strictEqual(transition(mk('running'), 'queued', { cause: 'requeued', at: AT, reason: 'rate_limited' }).ok, false);
  assert.ok(transition(mk('running'), 'queued', { cause: 'requeued', at: AT, reason: 'reauth_required' }).ok);
});

ok('cancelled needs a cancel reason (default cancelled_by_client)', () => {
  const d = transition(mk('queued'), 'cancelled', { cause: 'outcome', at: AT });
  assert.ok(d.ok); assert.strictEqual(d.task.reason, 'cancelled_by_client');
  assert.ok(transition(mk('running'), 'cancelled', { cause: 'outcome', at: AT, reason: 'cancelled_by_office' }).ok);
  assert.strictEqual(transition(mk('running'), 'cancelled', { cause: 'outcome', at: AT, reason: 'agent_done' }).ok, false);
});

ok('agent done → verified:true agent_done; forced done → verified:false forced_done', () => {
  const a = transition(mk('running'), 'succeeded', { cause: 'outcome', at: AT });
  assert.ok(a.ok);
  assert.strictEqual(a.task.verified, true); assert.strictEqual(a.task.reason, 'agent_done');
  assert.strictEqual(a.steps[0].verified, true);
  const f1 = transition(mk('running'), 'succeeded', { cause: 'outcome', at: AT, verified: false });
  assert.strictEqual(f1.task.verified, false); assert.strictEqual(f1.task.reason, 'forced_done');
  assert.strictEqual(f1.steps[0].verified, false);
  const f2 = transition(mk('running'), 'succeeded', { cause: 'outcome', at: AT, reason: 'forced_done' });
  assert.strictEqual(f2.task.verified, false); assert.strictEqual(f2.task.reason, 'forced_done');
  // verified:false wins over an agent_done reason: a forced done is always labeled.
  const f3 = transition(mk('running'), 'succeeded', { cause: 'outcome', at: AT, reason: 'agent_done', verified: false });
  assert.strictEqual(f3.task.reason, 'forced_done');
  assert.strictEqual(f3.task.finished_at, AT);
  // verified is null outside succeeded
  assert.strictEqual(transition(mk('running'), 'failed', { cause: 'outcome', at: AT }).task.verified, null);
});

ok('interrupted is transient: two entries, stored as queued{stranded}', () => {
  for (const from of ['running', 'waiting_input', 'retrying']) {
    const r = transition(mk(from, { pending_prompt_id: 'p1' }), 'interrupted', { cause: 'interrupted', at: AT });
    assert.ok(r.ok);
    assert.strictEqual(r.task.state, 'queued');
    assert.strictEqual(r.task.reason, 'stranded');
    assert.strictEqual(r.task.pending_prompt_id, null);
    const last2 = r.task.transitions.slice(-2).map((x) => x.to);
    assert.deepStrictEqual(last2, ['interrupted', 'queued']);
    assert.deepStrictEqual(r.steps.map((s) => [s.from, s.to]), [[from, 'interrupted'], ['interrupted', 'queued']]);
    assert.ok(!sm.isValidState('interrupted'), 'interrupted is not a stored state');
  }
});

ok('attempt counts dispatches (queued/retrying → running) only', () => {
  const t0 = mk('queued', { attempt: 0 });
  const r1 = transition(t0, 'running', { cause: 'picked', at: AT });
  assert.strictEqual(r1.task.attempt, 1); assert.strictEqual(r1.task.started_at, AT);
  const r2 = transition(r1.task, 'retrying', { cause: 'retry', at: AT });
  const r3 = transition(r2.task, 'running', { cause: 'retry', at: AT });
  assert.strictEqual(r3.task.attempt, 2);
  const r4 = transition(r3.task, 'waiting_input', { cause: 'prompt', at: AT });
  const r5 = transition({ ...r4.task, pending_prompt_id: 'p' }, 'running', { cause: 'answered', at: AT });
  assert.strictEqual(r5.task.attempt, 2, 'answering is not a new attempt');
  assert.strictEqual(r5.task.pending_prompt_id, null, 'prompt cleared on leaving waiting_input');
});

ok(`transitions[] is capped at ${MAX_TRANSITIONS}, oldest dropped`, () => {
  assert.strictEqual(MAX_TRANSITIONS, 32);
  let t = mk('queued', { attempt: 0 });
  for (let i = 0; i < 40; i++) {
    t = transition(t, 'running', { cause: 'picked', at: `2026-12-11T10:00:${String(i).padStart(2, '0')}.000Z`, seq: i }).task;
    t = transition(t, 'retrying', { cause: 'retry', at: AT, seq: 1000 + i }).task;
    t = transition(t, 'running', { cause: 'retry', at: AT }).task;
    t = transition(t, 'interrupted', { cause: 'interrupted', at: AT }).task;
  }
  assert.strictEqual(t.transitions.length, 32);
  assert.strictEqual(t.transitions[t.transitions.length - 1].to, 'queued');
  assert.ok(!t.transitions.some((x) => x.cause === 'submitted'), 'the oldest (submitted) entry was dropped');
  const r = transition(t, 'running', { cause: 'picked', at: AT });
  assert.strictEqual(r.steps[0].index, 31, 'step index points at the newest entry after the cap');
});

console.log(`harnessStateMachine smoke: ${pass} passed`);
