// Smoke test for the harness event ring + subscriber delivery
// (src/harness/ring.ts, HookBus.subscribe in src/core/hookBus.ts).
// Run after `npm run build`.
import { EventRing, parseCursor, formatCursor } from '../out/harness/ring.js';
import { HookBus, HarnessBusError } from '../out/core/hookBus.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let failures = 0;
const ok = (cond, msg) => { if (!cond) { failures++; console.error('  ✗ ' + msg); } else { console.log('  ✓ ' + msg); } };
const tick = () => new Promise((r) => setImmediate(r));
const draft = (i, extra = {}) => ({ type: 'message', task_id: null, turn_id: null, provider: 'dummy', data: { i, ...extra } });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-ring-'));
const mkBus = (opts = {}) => new HookBus(path.join(tmp, 'ws-' + Math.random().toString(36).slice(2)), { tail: false, persist: false, persistCurrentTurn: false, agentIdleMs: 0, ...opts });

// ── cursor parsing ────────────────────────────────────────────────────────
console.log('cursor parsing');
ok(JSON.stringify(parseCursor('ab12:42')) === '{"epoch":"ab12","seq":42}', 'epoch:seq parsed');
ok(JSON.stringify(parseCursor('7')) === '{"epoch":null,"seq":7}', 'bare seq parsed');
ok(JSON.stringify(parseCursor(0)) === '{"epoch":null,"seq":0}', 'number 0 parsed');
ok(parseCursor('x:y') === null && parseCursor('') === null && parseCursor(undefined) === null && parseCursor(-1) === null, 'junk → null');
ok(formatCursor('e1', 9) === 'e1:9', 'formatCursor');

// ── eviction by count ─────────────────────────────────────────────────────
console.log('eviction by count');
{
  const r = new EventRing({ epoch: 'e1', maxEvents: 5 });
  for (let i = 1; i <= 12; i++) { r.append(draft(i)); }
  ok(r.length === 5, 'keeps maxEvents entries');
  ok(r.lastSeq === 12 && r.oldestSeq === 8, `oldest=8 last=12 (got ${r.oldestSeq}..${r.lastSeq})`);
  ok(r.at(7) === undefined && r.at(8).ev.seq === 8 && r.at(12).ev.data.i === 12, 'at() by seq after wrap');
  let seqs = []; for (let s = r.oldestSeq; s <= r.lastSeq; s++) { seqs.push(r.at(s).ev.seq); }
  ok(seqs.join(',') === '8,9,10,11,12', 'contiguous seqs retained');
}

// ── eviction by bytes ─────────────────────────────────────────────────────
console.log('eviction by bytes');
{
  const r = new EventRing({ epoch: 'e1', maxEvents: 10_000, maxBytes: 4096 });
  const big = 'x'.repeat(300);
  for (let i = 1; i <= 20; i++) { r.append(draft(i, { big })); }
  ok(r.bytes <= 4096, `bytes within cap (${r.bytes})`);
  ok(r.length < 20 && r.length >= 3, `evicted by bytes (kept ${r.length})`);
  ok(r.lastSeq === 20 && r.at(20) !== undefined, 'newest retained');
  const huge = new EventRing({ epoch: 'e1', maxBytes: 100 });
  huge.append(draft(1, { big })); huge.append(draft(2, { big }));
  ok(huge.length === 1 && huge.at(2), 'a single oversize event is kept (newest always retained)');
  const sizeOk = r.at(r.lastSeq).bytes === Buffer.byteLength(r.at(r.lastSeq).json);
  ok(sizeOk, 'entry bytes = serialized UTF-8 size');
  // B5: the cap counts the JSON AND the envelope object (2 × JSON bytes).
  let sum = 0;
  for (let s = r.oldestSeq; s <= r.lastSeq; s++) { sum += r.at(s).bytes; }
  ok(r.bytes === sum * 2, `accounted bytes = 2 × JSON bytes (${r.bytes} = 2 × ${sum})`);
}

// ── resize (B5: lean ring until a transport attaches) ─────────────────────
console.log('resize');
{
  const r = new EventRing({ epoch: 'e1', maxEvents: 3, maxBytes: 1 << 20 });
  for (let i = 1; i <= 5; i++) { r.append(draft(i)); }
  ok(r.length === 3 && r.oldestSeq === 3, 'lean ring keeps 3');
  r.resize(10, 1 << 20);
  for (let i = 6; i <= 12; i++) { r.append(draft(i)); }
  ok(r.maxEvents === 10 && r.length === 10 && r.oldestSeq === 3 && r.lastSeq === 12, 'grown in place: seqs/order kept, now holds 10');
  ok([...Array(10).keys()].every((k) => r.at(3 + k)?.ev.seq === 3 + k), 'every retained seq addressable after resize');
  r.resize(4, 1 << 20);
  ok(r.length === 4 && r.oldestSeq === 9 && r.at(12)?.ev.seq === 12, 'shrink evicts the oldest');
}

// ── since + reset detection ───────────────────────────────────────────────
console.log('since / reset');
{
  const r = new EventRing({ epoch: 'ep', maxEvents: 5 });
  for (let i = 1; i <= 3; i++) { r.append(draft(i)); }
  let res = r.since(0);
  ok(!res.reset && res.events.map((e) => e.seq).join(',') === '1,2,3', 'since=0 replays all when nothing evicted');
  res = r.since('ep:2');
  ok(!res.reset && res.events.length === 1 && res.events[0].seq === 3, 'since=ep:2 → [3]');
  res = r.since('other:2');
  ok(res.reset?.reason === 'epoch_changed' && res.events.length === 0, 'different epoch → epoch_changed');
  for (let i = 4; i <= 10; i++) { r.append(draft(i)); }
  res = r.since('ep:2');
  ok(res.reset?.reason === 'cursor_expired' && res.reset.oldest_seq === 6, 'cursor older than ring → cursor_expired (oldest_seq=6)');
  res = r.since('ep:5');
  ok(!res.reset && res.events[0].seq === 6, 'cursor == oldest-1 is still resumable');
  res = r.since('ep:99');
  ok(res.reset?.reason === 'cursor_expired', 'cursor from the future → reset');
  const inj = new EventRing({ epoch: 'j', startSeq: 100 });
  ok(inj.append(draft(1)).ev.seq === 101, 'injected startSeq continues numbering');
  ok(inj.since('j:50').reset?.reason === 'cursor_expired' && !inj.since('j:100').reset, 'journal-style cursors');
}

// ── bus: reset delivered first to a subscriber ────────────────────────────
console.log('subscriber reset');
{
  const bus = mkBus({ ringMaxEvents: 5 });
  for (let i = 1; i <= 10; i++) { bus.publish('message', null, { i }); }
  const got = [];
  bus.subscribe({ since: bus.epoch + ':1' }, (ev) => { got.push(ev); });
  await tick();
  ok(got.length === 1 && got[0].type === 'stream.reset' && got[0].data.reason === 'cursor_expired' && got[0].data.oldest_seq === 6, 'expired cursor → first event stream.reset');
  ok(got[0].seq === 10, 'reset carries the current seq (resume point)');
  bus.publish('message', null, { i: 11 });
  await tick();
  ok(got.length === 2 && got[1].seq === 11, 'then live from current seq');
  const got2 = [];
  bus.subscribe({ since: 'zzzz:3' }, (ev) => { got2.push(ev); });
  await tick();
  ok(got2[0]?.type === 'stream.reset' && got2[0].data.reason === 'epoch_changed', 'other epoch → epoch_changed reset');
  bus.close();
}

// ── slow subscriber overflow, others unaffected ───────────────────────────
console.log('overflow');
{
  const bus = mkBus({ subscriberMaxEvents: 50 });
  const fast = []; const slow = []; let slowClosed = null;
  bus.subscribe({}, (ev) => { fast.push(ev.seq); });
  const s = bus.subscribe({}, (ev) => { slow.push(ev); return false; }); // never drains
  s.onClose((r) => { slowClosed = r; });
  for (let i = 0; i < 30; i++) { bus.publish('message', null, { i }); }
  await tick();
  ok(slow.length === 1 && s.paused, 'slow subscriber took one event then paused');
  for (let i = 30; i < 120; i++) { bus.publish('message', null, { i }); }
  await tick();
  const last = slow[slow.length - 1];
  ok(slowClosed === 'overflow' && s.closed, 'slow subscriber closed with overflow');
  ok(last.type === 'stream.overflow' && last.data.dropped_from_seq === 2 && last.seq === 1, `stream.overflow{dropped_from_seq:2} is its final event (got ${JSON.stringify(last.data)})`);
  ok(fast.length === 120 && fast.every((q, i) => q === i + 1), 'fast subscriber got all 120 in order');
  ok(bus.subscriberCount === 1, 'overflowed subscriber removed');
  // byte cap
  const b2 = mkBus({ subscriberMaxBytes: 2000 });
  let r2 = null; const s2 = b2.subscribe({}, () => false); s2.onClose((r) => { r2 = r; });
  b2.publish('message', null, { t: 'a' }); await tick();
  for (let i = 0; i < 10; i++) { b2.publish('message', null, { t: 'y'.repeat(400) }); }
  ok(r2 === 'overflow', 'overflow by backlog bytes');
  b2.close(); bus.close();
}

// ── pause / resume + max subscribers ──────────────────────────────────────
console.log('backpressure + caps');
{
  const bus = mkBus({ maxSubscribers: 2 });
  const got = []; let budget = 3;
  const sub = bus.subscribe({}, (ev) => { got.push(ev.seq); return --budget > 0; });
  for (let i = 0; i < 10; i++) { bus.publish('message', null, { i }); }
  await tick();
  ok(got.length === 3 && sub.paused, 'paused after sink returned false');
  budget = 100; sub.resume();
  ok(got.length === 10 && got.join(',') === '1,2,3,4,5,6,7,8,9,10', 'resume() drains synchronously, in order');
  bus.subscribe({}, () => {});
  let err = null; try { bus.subscribe({}, () => {}); } catch (e) { err = e; }
  ok(err instanceof HarnessBusError && err.code === 'too_many_subscribers', 'subscriber cap → too_many_subscribers');
  sub.close();
  let err2 = null; try { bus.subscribe({}, () => {}); } catch (e) { err2 = e; }
  ok(err2 === null, 'closing frees a slot');
  bus.close();
}

// ── filters ───────────────────────────────────────────────────────────────
console.log('filters');
{
  const bus = mkBus();
  const all = [], task = [], tools = [], think = [];
  bus.subscribe({}, (ev) => { all.push(ev.type); });
  bus.subscribe({ task_id: 'T1' }, (ev) => { task.push(ev.task_id); });
  bus.subscribe({ types: ['tool'] }, (ev) => { tools.push(ev.type); });
  bus.subscribe({ include: { thinking: true, raw: true } }, (ev) => { think.push(ev.type); });
  bus.publish('tool.started', 'T1', {}); bus.publish('tool.ended', 'T2', {}); bus.publish('thinking', 'T1', { text: 'hm' });
  bus.publish('provider.raw', null, {}); bus.publish('message', 'T1', { text: 'x' });
  await tick();
  ok(all.join(',') === 'tool.started,tool.ended,message', 'thinking + provider.raw are opt-in');
  ok(task.join(',') === 'T1,T1', 'task filter');
  ok(tools.join(',') === 'tool.started,tool.ended', 'type prefix filter');
  ok(think.join(',') === 'tool.started,tool.ended,thinking,provider.raw,message', 'include.thinking/raw');
  bus.close();
}

// ── replay → live: no gap, no dup under concurrent publish ────────────────
console.log('replay → live');
{
  const bus = mkBus();
  for (let i = 0; i < 500; i++) { bus.publish('message', null, { i }); }
  // A producer keeps publishing on every macrotask while subscribers join mid-stream.
  let stop = false; let produced = 500;
  const producer = (async () => { while (!stop) { for (let k = 0; k < 7; k++) { bus.publish('message', null, { i: produced++ }); } await tick(); } })();
  const results = [];
  for (let n = 0; n < 5; n++) {
    await tick();
    const since = 100 + n * 50;
    const seen = [];
    // Slow-ish consumer: pauses every 13 events and resumes on a later tick.
    let count = 0; let sub;
    sub = bus.subscribe({ since: `${bus.epoch}:${since}` }, (ev) => {
      seen.push(ev.seq);
      if (++count % 13 === 0) { setImmediate(() => sub.resume()); return false; }
      return true;
    });
    results.push({ since, seen, sub });
  }
  for (let i = 0; i < 40; i++) { await tick(); }
  stop = true; await producer;
  for (let i = 0; i < 20; i++) { await tick(); }
  const last = bus.lastSeq;
  let allGood = true;
  for (const r of results) {
    const expectLen = last - r.since;
    const contiguous = r.seen.every((q, i) => q === r.since + 1 + i);
    if (!contiguous || r.seen.length !== expectLen) { allGood = false; console.error(`    since=${r.since} len=${r.seen.length} expected=${expectLen}`); }
  }
  ok(allGood, `5 subscribers replay+live without gap or duplicate (last seq ${last})`);
  // async iterator view
  const it = bus.stream({ since: `${bus.epoch}:${last - 3}` });
  const pulled = [];
  for (let i = 0; i < 3; i++) { pulled.push((await it.next()).value.seq); }
  const p = it.next();
  bus.publish('message', null, { i: 'live' });
  pulled.push((await p).value.seq);
  ok(pulled.join(',') === [last - 2, last - 1, last, last + 1].join(','), 'stream() iterator: replay then live');
  await it.return();
  ok(it.subscription.closed, 'iterator return() closes the subscription');
  bus.close();
}

fs.rmSync(tmp, { recursive: true, force: true });
if (failures) { console.error(`\n${failures} failure(s)`); process.exit(1); }
console.log('\nharnessRing smoke: all passed');
