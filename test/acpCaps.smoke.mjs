// Offline smoke — AcpSession bounds (G11) + the AgentThought hook kind.
//
//   - narration with no newline is force-flushed at 4 KB (never one huge buffer);
//   - a single ACP stdout line over the cap (default 8 MiB) is DROPPED with a
//     ProviderError{code:'internal'} hook, and the session keeps working (the
//     next line is parsed, the turn completes);
//   - reasoning (agent_thought_chunk) is its own `AgentThought` hook, separate
//     from assistant `Notification` narration; OFF by default (the office never
//     showed reasoning), on via spec.narrateReasoning or AUTODEV_ACP_THOUGHTS=1;
//   - EVENT_TYPE_MAP: AgentThought → 'thinking', ProviderError → 'provider_error'.
// Run: node test/acpCaps.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AcpSession, decodeAcpUpdateStandard } from '../out/providers/acp/AcpSession.js';
import { eventTypeFor } from '../out/providers/base/ProviderNormalizer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(__dirname, 'fixtures', 'fakeAcpCancelAgent.mjs');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };

console.log('acpSession caps + AgentThought smoke');

function makeSession(specOver = {}, env = {}) {
  const events = [];
  const logs = [];
  const spec = { buildArgs: () => [FAKE], narrationTitle: 'test', decodeUpdate: decodeAcpUpdateStandard, ...specOver };
  const sess = new AcpSession({
    root: process.cwd(), bin: process.execPath, spec, extraEnv: env,
    hooks: { emitHook: (name, extra) => events.push({ name, extra }), log: (m) => logs.push(m) },
  });
  return { sess, events, logs };
}

await ok('event types: AgentThought → thinking, ProviderError → provider_error, Notification unchanged', async () => {
  assert.strictEqual(eventTypeFor('AgentThought'), 'thinking');
  assert.strictEqual(eventTypeFor('ProviderError'), 'provider_error');
  assert.strictEqual(eventTypeFor('Notification'), 'notification');
});

await ok('narration without a newline is force-flushed in ≤4 KB pieces', async () => {
  const { sess, events } = makeSession();
  const sink = [];
  const res = await sess.runTurn('NARR4K', (t) => sink.push(t));
  assert.strictEqual(res.clean, true);
  const notes = events.filter((e) => e.name === 'Notification').map((e) => e.extra.message);
  assert.ok(notes.length >= 3, `10 000 chars → at least 3 Notification pieces (got ${notes.length})`);
  assert.ok(notes.every((m) => m.length <= AcpSession.NARRATION_FLUSH_CHARS), 'no piece exceeds 4 KB');
  assert.strictEqual(notes.join(''), 'x'.repeat(10000), 'nothing lost or duplicated');
  assert.strictEqual(sink.join(''), 'x'.repeat(10000), 'the stdout sink still gets the whole text');
  sess.close();
});

await ok('an over-long stdout line (> 8 MiB) is dropped with ProviderError{internal}; the turn still completes', async () => {
  assert.strictEqual(AcpSession.maxLineChars(), 8 * 1024 * 1024, 'default cap is 8 MiB');
  const { sess, events } = makeSession({}, { FAKE_ACP_BIGLINE_CHARS: String(9 * 1024 * 1024) });
  const sink = [];
  const res = await sess.runTurn('BIGLINE', (t) => sink.push(t));
  assert.strictEqual(res.clean, true, 'the session survived the oversized line');
  const errs = events.filter((e) => e.name === 'ProviderError');
  assert.strictEqual(errs.length, 1, 'reported exactly once');
  assert.strictEqual(errs[0].extra.code, 'internal');
  assert.strictEqual(errs[0].extra.reason, 'acp_line_too_long');
  assert.ok(sink.join('').includes('after-big'), 'the line AFTER the dropped one was parsed');
  sess.close();
});

await ok('line cap is configurable (AUTODEV_ACP_MAX_LINE_CHARS) and a line just under it is kept', async () => {
  process.env.AUTODEV_ACP_MAX_LINE_CHARS = '200000';
  try {
    const small = makeSession({}, { FAKE_ACP_BIGLINE_CHARS: '1000' });
    await small.sess.runTurn('BIGLINE', () => {});
    assert.ok(!small.events.some((e) => e.name === 'ProviderError'), 'a 1 000-char line is fine');
    small.sess.close();
    const big = makeSession({}, { FAKE_ACP_BIGLINE_CHARS: '300000' });
    const sink = [];
    await big.sess.runTurn('BIGLINE', (t) => sink.push(t));
    assert.strictEqual(big.events.filter((e) => e.name === 'ProviderError').length, 1);
    assert.ok(sink.join('').includes('after-big'));
    big.sess.close();
  } finally {
    delete process.env.AUTODEV_ACP_MAX_LINE_CHARS;
  }
});

await ok('reasoning is OFF by default: no AgentThought, and never mixed into Notification', async () => {
  const { sess, events } = makeSession();
  await sess.runTurn('THINK', () => {});
  assert.ok(!events.some((e) => e.name === 'AgentThought'));
  const notes = events.filter((e) => e.name === 'Notification').map((e) => e.extra.message);
  assert.deepStrictEqual(notes, ['answer'], 'only assistant text is narrated');
  sess.close();
});

await ok('narrateReasoning: reasoning comes out as AgentThought, separate from Notification', async () => {
  const { sess, events } = makeSession({ narrateReasoning: true });
  await sess.runTurn('THINK', () => {});
  const thoughts = events.filter((e) => e.name === 'AgentThought').map((e) => e.extra.message);
  const notes = events.filter((e) => e.name === 'Notification').map((e) => e.extra.message);
  assert.deepStrictEqual(thoughts, ['pondering']);
  assert.deepStrictEqual(notes, ['answer'], 'assistant narration does not contain the reasoning');
  sess.close();
});

await ok('AUTODEV_ACP_THOUGHTS=1 turns AgentThought on for any spec', async () => {
  process.env.AUTODEV_ACP_THOUGHTS = '1';
  try {
    assert.strictEqual(AcpSession.thoughtsEnabled(), true);
    const { sess, events } = makeSession();
    await sess.runTurn('THINK', () => {});
    assert.deepStrictEqual(events.filter((e) => e.name === 'AgentThought').map((e) => e.extra.message), ['pondering']);
    sess.close();
  } finally {
    delete process.env.AUTODEV_ACP_THOUGHTS;
  }
  assert.strictEqual(AcpSession.thoughtsEnabled(), false);
});

console.log(`\n${pass} checks passed ✓`);
