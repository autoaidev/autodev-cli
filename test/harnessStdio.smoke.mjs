// `autodev harness stdio` — newline-delimited JSON-RPC 2.0 over stdin/stdout
// (docs/HARNESS-API-PLAN.md §3.1, §7.3, §9 test 10). Spawns
// `node out/cli.js harness stdio <tmp> -p dummy --no-office` and drives it over
// its pipes. Locks:
//   1. ready notification; error codes: -32601 unknown method, -32602 bad params
//      (missing id / array params / bad types), -32001 task_not_found, -32600
//      invalid request + batch; a malformed JSON line → -32700 and the process
//      keeps going; an oversized (> 256 KB) line → -32600 payload_too_large and
//      the process keeps going; a notification (no id) gets no response.
//   2. submit → subscribe → task.state queued … running … succeeded → task.result;
//      task.result before terminal → -32002 invalid_state; idempotent submit;
//      the subscribe response precedes that subscription's first event.
//   3. cancel a running [dummy:hang] task → cancelled, the dummy saw the cancel.
//   4. steer (queue, idempotent key → duplicate), bad mode → -32602, steer on a
//      terminal task → -32002; events.unsubscribe.
//   5. root lock: a second stdio / a serve on the same root is refused (and the
//      refused stdio writes NOTHING to stdout); no harness.json is written.
//   6. EVERY stdout line of every run parses as a JSON-RPC 2.0 response or
//      notification (provider activity included); heartbeats arrive.
//   7. stdin close → exit 0, lock released; agent.stop → exit 0; SIGTERM → 143.
//   8. hygiene units: installStdioGuard diverts console.log / stray writes and
//      launched children's output to stderr; without it the launcher inherits.
//   9. transport unit: a stuck stdout → stream.overflow + subscription.closed
//      {overflow}, the transport keeps working.
// Run: node test/harnessStdio.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Writable, PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { makeSandbox, mkRoot, runCli, killChildren as killFixtureChildren, waitFor, sleep } from './fixtures/harnessServe.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, '..', 'out');
const CLI = path.join(OUT, 'cli.js');

const { base, home } = makeSandbox('adh-stdio-');
let pass = 0;
const ok = async (name, fn) => { const t = Date.now(); await fn(); console.log('  ✓', name, `(${((Date.now() - t) / 1000).toFixed(1)}s)`); pass++; };

// ── JSON-RPC child harness ──────────────────────────────────────────────────

const children = new Set();

/** Classify one stdout line; returns an error string or null. */
function rpcViolation(line) {
  let m;
  try { m = JSON.parse(line); } catch { return `not JSON: ${line.slice(0, 200)}`; }
  if (!m || typeof m !== 'object' || Array.isArray(m)) { return `not an object: ${line.slice(0, 200)}`; }
  if (m.jsonrpc !== '2.0') { return `jsonrpc != 2.0: ${line.slice(0, 200)}`; }
  if ('id' in m) {
    if (!(m.id === null || typeof m.id === 'string' || typeof m.id === 'number')) { return `bad id: ${line.slice(0, 200)}`; }
    if (('result' in m) === ('error' in m)) { return `response needs exactly one of result/error: ${line.slice(0, 200)}`; }
    if ('method' in m) { return `response with method: ${line.slice(0, 200)}`; }
    if ('error' in m && (typeof m.error.code !== 'number' || typeof m.error.message !== 'string' || typeof m.error.data?.code !== 'string')) {
      return `bad error object: ${line.slice(0, 200)}`;
    }
    return null;
  }
  if (typeof m.method !== 'string' || !m.params || typeof m.params !== 'object') { return `bad notification: ${line.slice(0, 200)}`; }
  return null;
}

function startStdio(root, { env = {}, extra = [] } = {}) {
  const e = { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1', AUTODEV_HARNESS_HEARTBEAT_MS: '300', ...env };
  for (const k of ['AUTODEV_EXIT_WITH_PARENT', 'AUTODEV_SHUTDOWN_TIMEOUT_MS', 'AUTODEV_GROK_LEADER']) { if (!(k in env)) { delete e[k]; } }
  const child = spawn(process.execPath, [CLI, 'harness', 'stdio', root, '-p', 'dummy', '--no-office', ...extra], { env: e, stdio: ['pipe', 'pipe', 'pipe'] });
  children.add(child);
  const s = {
    child,
    lines: [],          // every stdout line, raw
    violations: [],
    msgs: [],           // every parsed message, in order
    notes: [],          // notifications
    stderr: '',
    nextId: 1,
    pending: new Map(),
    exited: new Promise((r) => child.once('exit', (code, sig) => { children.delete(child); r({ code, sig }); })),
  };
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      s.lines.push(line);
      const v = rpcViolation(line);
      if (v) { s.violations.push(v); continue; }
      const m = JSON.parse(line);
      s.msgs.push(m);
      if ('id' in m) {
        const p = s.pending.get(m.id);
        if (p) { s.pending.delete(m.id); p(m); }
      } else {
        s.notes.push(m);
      }
    }
  });
  child.stdout.on('end', () => { if (buf.length) { s.lines.push(buf); s.violations.push(`unterminated last line: ${buf.slice(0, 200)}`); } });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { s.stderr += d; if (s.stderr.length > 2_000_000) { s.stderr = s.stderr.slice(-1_000_000); } });
  s.send = (obj) => child.stdin.write((typeof obj === 'string' ? obj : JSON.stringify(obj)) + '\n');
  s.call = (method, params, ms = 20_000) => {
    const id = s.nextId++;
    const p = new Promise((resolve, reject) => {
      const t = setTimeout(() => { s.pending.delete(id); reject(new Error(`no response to ${method} #${id}\n${s.stderr.slice(-3000)}`)); }, ms);
      s.pending.set(id, (m) => { clearTimeout(t); resolve(m); });
    });
    s.send({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
    return p;
  };
  /** Response by a raw-line request with a fixed id. */
  s.raw = (line, id, ms = 10_000) => {
    const p = new Promise((resolve, reject) => {
      const t = setTimeout(() => { s.pending.delete(id); reject(new Error(`no response for id ${JSON.stringify(id)}`)); }, ms);
      s.pending.set(id, (m) => { clearTimeout(t); resolve(m); });
    });
    s.send(line);
    return p;
  };
  s.result = async (method, params) => {
    const m = await s.call(method, params);
    assert.ok(!m.error, `${method} failed: ${JSON.stringify(m.error)}`);
    return m.result;
  };
  s.events = (sid) => s.notes.filter((n) => n.method === 'event' && (!sid || n.params.subscription_id === sid)).map((n) => n.params.event);
  s.waitEvent = (pred, ms, what) => waitFor(() => s.events().find(pred), ms, () => `${what}\n--- stderr tail ---\n${s.stderr.slice(-3000)}`);
  return s;
}

async function waitReady(s) {
  return waitFor(() => {
    if (s.child.exitCode !== null) { throw new Error(`stdio exited early:\n${s.stderr}`); }
    return s.notes.find((n) => n.method === 'ready');
  }, 30_000, () => `ready notification\n${s.stderr.slice(-3000)}`);
}

function killChildren() {
  for (const c of children) { try { if (c.exitCode === null) { process.kill(c.pid, 'SIGKILL'); } } catch { /* gone */ } }
  children.clear();
  killFixtureChildren();
}

const lockFile = (root) => path.join(root, '.autodev', 'harness.lock');
const discFile = (root) => path.join(root, '.autodev', 'harness.json');
const allRuns = [];

console.log('harness stdio smoke');
try {
  // ── 8. hygiene units (no loop) ──────────────────────────────────────────────
  await ok('hygiene: guard diverts console.log / stray writes / launched children to stderr; JSON-RPC keeps stdout', async () => {
    const script = `
      const { installStdioGuard } = require(${JSON.stringify(path.join(OUT, 'harness', 'stdio.js'))});
      const { NodeProcessLauncher } = require(${JSON.stringify(path.join(OUT, 'core', 'adapters.js'))});
      const write = installStdioGuard();
      console.log('STRAY-CONSOLE');
      process.stdout.write('STRAY-WRITE\\n');
      write(JSON.stringify({ jsonrpc: '2.0', method: 'heartbeat', params: { cursor: null } }) + '\\n');
      const l = new NodeProcessLauncher();
      l.launch('echo CHILD-OUT; echo CHILD-ERR 1>&2', 'test', process.cwd());
      setTimeout(() => {}, 600);
    `;
    const r = await new Promise((resolve) => {
      const c = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
      children.add(c);
      let out = ''; let err = '';
      c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
      c.on('exit', (code) => { children.delete(c); resolve({ code, out, err }); });
    });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, '{"jsonrpc":"2.0","method":"heartbeat","params":{"cursor":null}}\n', `stdout must be JSON-RPC only, got:\n${r.out}`);
    for (const s of ['STRAY-CONSOLE', 'STRAY-WRITE', 'CHILD-OUT', 'CHILD-ERR']) { assert.ok(r.err.includes(s), `${s} on stderr:\n${r.err}`); }
    // Normal mode unchanged: without the guard a launched child inherits stdout.
    const plain = await new Promise((resolve) => {
      const c = spawn(process.execPath, ['-e', `
        const { NodeProcessLauncher } = require(${JSON.stringify(path.join(OUT, 'core', 'adapters.js'))});
        new NodeProcessLauncher().launch('echo INHERITED', 'test', process.cwd()); setTimeout(() => {}, 500);`], { stdio: ['ignore', 'pipe', 'pipe'] });
      children.add(c);
      let out = '';
      c.stdout.on('data', (d) => { out += d; });
      c.on('exit', () => { children.delete(c); resolve(out); });
    });
    assert.match(plain, /INHERITED/);
  });

  // ── 9. transport unit: overflow under a stuck stdout ────────────────────────
  await ok('transport: stuck stdout → stream.overflow + subscription.closed{overflow}; transport keeps working', async () => {
    const { StdioJsonRpcTransport } = await import(path.join(OUT, 'harness', 'stdio.js'));
    const { parseEventQuery } = await import(path.join(OUT, 'harness', 'api.js'));
    const { HookBus } = await import(path.join(OUT, 'core', 'hookBus.js'));
    const root = mkRoot(base, 'unit');
    const bus = new HookBus(root, { tail: false, persist: false, persistCurrentTurn: false, agentIdleMs: 0, subscriberMaxEvents: 20 });
    const fakeApi = {
      subscribe: (q, sink) => bus.subscribe(parseEventQuery(q), sink),
      health: () => ({ ok: true, version: 'x', epoch: bus.epoch, seq: bus.lastSeq }),
    };
    let flowing = false;
    const stuck = [];
    const written = [];
    const output = new Writable({
      highWaterMark: 256,
      write(chunk, _enc, cb) { written.push(chunk.toString()); if (flowing) { cb(); } else { stuck.push(cb); } },
    });
    const input = new PassThrough();
    // `attempted` = every line the transport wrote (the Writable buffers what it cannot flush).
    const attempted = [];
    const t = new StdioJsonRpcTransport({ api: fakeApi, input, output, heartbeatMs: 60_000, write: (s) => { attempted.push(s); return output.write(s); } });
    t.open();
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events.subscribe', params: {} }) + '\n');
    await sleep(20);
    assert.equal(t.subscriptions, 1);
    for (let i = 0; i < 200; i++) { bus.publish('artifact', null, { path: `f${i}.txt`, pad: 'y'.repeat(200) }); await new Promise((r) => setImmediate(r)); }
    await sleep(20);
    const all = () => attempted.join('').split('\n').filter(Boolean);
    assert.ok(all().filter((l) => l.includes('"type":"artifact"')).length < 100, 'the subscription paused under backpressure');
    assert.ok(all().some((l) => l.includes('"type":"stream.overflow"')), 'stream.overflow written');
    assert.ok(all().some((l) => l.includes('"method":"subscription.closed"') && l.includes('"reason":"overflow"')), 'subscription.closed{overflow}');
    assert.equal(t.subscriptions, 0, 'subscription closed');
    // Unstick: everything flushes, every line is JSON-RPC, and a new request works.
    flowing = true;
    while (stuck.length) { stuck.shift()(); await new Promise((r) => setImmediate(r)); }
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'events.unsubscribe', params: { subscription_id: 'sub-1' } }) + '\n');
    await sleep(20);
    const lines = all();
    assert.equal(written.join(''), attempted.join(''), 'everything attempted reached the stream once unstuck');
    for (const l of lines) { assert.equal(rpcViolation(l), null); }
    assert.ok(lines.some((l) => l === '{"jsonrpc":"2.0","id":2,"result":{"unsubscribed":false}}'), lines.slice(-3).join('\n'));
    const before = attempted.length;
    // An event after the overflow close goes nowhere.
    bus.publish('artifact', null, { path: 'after.txt' });
    await sleep(20);
    assert.equal(attempted.length, before);
    await t.close();
    bus.close();
  });

  // ── the main run ────────────────────────────────────────────────────────────
  const root = mkRoot(base, 'ws');
  const todo = path.join(root, 'TODO.md');
  const S = startStdio(root);
  allRuns.push(S);
  const ready = await waitReady(S);
  const epoch = ready.params.epoch;
  assert.ok(epoch && typeof ready.params.cursor === 'string');

  await ok('root lock held, no harness.json; a second stdio and a serve are refused (refused stdio stdout empty)', async () => {
    const lk = JSON.parse(fs.readFileSync(lockFile(root), 'utf8'));
    assert.equal(lk.pid, S.child.pid);
    assert.equal(lk.kind, 'harness');
    assert.ok(!fs.existsSync(discFile(root)), 'stdio writes no harness.json');
    const S2 = startStdio(root);
    allRuns.push(S2);
    const r2 = await S2.exited;
    assert.equal(r2.code, 75, S2.stderr);
    assert.match(S2.stderr, /already owns this workspace/);
    assert.equal(S2.lines.length, 0, `refused stdio wrote to stdout: ${S2.lines.join('\n')}`);
    const sv = runCli(['harness', 'serve', root, '-p', 'dummy', '--no-office'], { home });
    const rs = await sv.exited;
    assert.equal(rs.code, 75, sv.text());
    assert.match(sv.text(), new RegExp(`\\(pid ${S.child.pid}\\) already owns this workspace`));
  });

  await ok('error codes: -32601, -32602, -32001, -32600 (+batch), -32700 and oversized lines keep the process going', async () => {
    const unk = await S.call('task.frobnicate', {});
    assert.equal(unk.error.code, -32601);
    assert.equal(unk.error.data.code, 'not_found');
    const noId = await S.call('task.get', {});
    assert.equal(noId.error.code, -32602);
    assert.equal(noId.error.data.code, 'bad_request');
    const arr = await S.call('task.get', ['x']);
    assert.equal(arr.error.code, -32602);
    const badSub = await S.call('events.subscribe', { types: 'nonsense' });
    assert.equal(badSub.error.code, -32602);
    const badList = await S.call('task.list', { state: 7 });
    assert.equal(badList.error.code, -32602);
    const nf = await S.call('task.get', { id: 'task-does-not-exist' });
    assert.equal(nf.error.code, -32001);
    assert.equal(nf.error.data.code, 'task_not_found');
    const pnf = await S.call('prompt.answer', { id: 'p-nope', text: 'x' });
    assert.equal(pnf.error.code, -32008, JSON.stringify(pnf.error));
    assert.equal(pnf.error.data.code, 'prompt_not_found');
    const inv = await S.raw('{"jsonrpc":"1.0","id":"inv-1","method":"agent.get"}', 'inv-1');
    assert.equal(inv.error.code, -32600);
    // id:null errors (parse / batch / oversized) are matched by order.
    const nullErrs = () => S.msgs.filter((m) => m.id === null && m.error);
    const n0 = nullErrs().length;
    S.send('{"jsonrpc":"2.0","id":"trunc-5","method":"agent.get"');             // truncated JSON
    S.send('[{"jsonrpc":"2.0","id":"batch-6","method":"agent.get"}]');            // batch
    S.send(JSON.stringify({ jsonrpc: '2.0', id: 'big', method: 'agent.get', params: { pad: 'x'.repeat(300 * 1024) } }));
    S.send({ jsonrpc: '2.0', method: 'agent.get' });                      // notification: no response
    const after = await S.call('agent.get');
    assert.ok(after.result.agent, 'process keeps going after bad lines');
    await waitFor(() => nullErrs().length >= n0 + 3, 5_000, 'three id:null errors');
    const [pe, be, oe] = nullErrs().slice(n0);
    assert.equal(pe.error.code, -32700);
    assert.equal(be.error.code, -32600);
    assert.equal(be.error.data.code, 'bad_request');
    assert.equal(oe.error.code, -32600);
    assert.equal(oe.error.data.code, 'payload_too_large');
    assert.ok(!S.msgs.some((m) => m.id === 'big' || m.id === 'trunc-5' || m.id === 'batch-6'), 'no response carries the ids of rejected lines');
    assert.equal(S.child.exitCode, null);
  });

  let happyId;
  await ok('submit → subscribe → task.state queued … running … succeeded → task.result; idempotent submit; result before terminal → -32002', async () => {
    const sr = await S.call('events.subscribe', { since: `${epoch}:0`, include: ['thinking', 'raw'] });
    const sid = sr.result.subscription_id;
    assert.match(sr.result.cursor, new RegExp(`^${epoch}:`));
    const subLine = S.msgs.indexOf(sr);
    const r1 = await S.result('task.submit', { text: 'write the summary [dummy:sleep 1500]', idempotency_key: 'ci-1' });
    happyId = r1.task.id;
    assert.equal(r1.created, true);
    assert.equal(r1.task.source, 'harness');
    const r2 = await S.result('task.submit', { text: 'write the summary [dummy:sleep 1500]', idempotency_key: 'ci-1' });
    assert.equal(r2.created, false);
    assert.equal(r2.task.id, happyId);
    assert.equal(fs.readFileSync(todo, 'utf8').split('\n').filter((l) => l.includes(happyId)).length, 1);
    await S.waitEvent((e) => e.type === 'task.state' && e.task_id === happyId && e.data.to === 'running', 20_000, 'running');
    const early = await S.call('task.result', { id: happyId });
    assert.equal(early.error.code, -32002);
    assert.equal(early.error.data.code, 'invalid_state');
    await S.waitEvent((e) => e.type === 'task.state' && e.task_id === happyId && e.data.to === 'succeeded', 45_000, 'succeeded');
    const evs = S.events(sid);
    const states = evs.filter((e) => e.type === 'task.state' && e.task_id === happyId).map((e) => e.data.to);
    assert.deepStrictEqual(states.slice(0, 2), ['queued', 'running'], states.join(','));
    assert.ok(evs.some((e) => e.type === 'turn.started' && e.task_id === happyId), 'turn.started');
    // seqs strictly increasing on the subscription
    for (let i = 1; i < evs.length; i++) { assert.ok(evs[i].seq > evs[i - 1].seq, `seq order at ${i}`); }
    // the subscribe response came before the first event of that subscription
    const firstEv = S.msgs.findIndex((m) => m.method === 'event' && m.params.subscription_id === sid);
    assert.ok(subLine >= 0 && firstEv > subLine, `subscribe response (${subLine}) before first event (${firstEv})`);
    const res = await S.result('task.result', { id: happyId });
    assert.equal(res.task.state, 'succeeded');
    assert.ok('final_message' in res && 'usage' in res);
    const got = await S.result('task.get', { id: happyId });
    assert.equal(got.task.state, 'succeeded');
    const listed = await S.result('task.list', { state: 'succeeded' });
    assert.ok(listed.tasks.some((t) => t.id === happyId));
  });

  await ok('cancel a running [dummy:hang] task → cancelled, the dummy observed it, the loop keeps going', async () => {
    const A = (await S.result('task.submit', { text: 'long one [dummy:hang 60000]' })).task.id;
    await S.waitEvent((e) => e.type === 'task.state' && e.task_id === A && e.data.to === 'running', 20_000, 'A running');
    const c = await S.result('task.cancel', { id: A, reason: 'test' });
    assert.equal(c.task.id, A);
    await S.waitEvent((e) => e.type === 'task.state' && e.task_id === A && e.data.to === 'cancelled', 40_000, 'A cancelled');
    const log = fs.readFileSync(path.join(root, '.autodev', 'dummy-cancelled.jsonl'), 'utf8').trim().split('\n');
    assert.ok(log.length >= 1, 'dummy observed the cancel');
    assert.match(fs.readFileSync(todo, 'utf8'), new RegExp(`- \\[x\\][^\\n]*${A}[^\\n]*\\(cancelled\\)`));
    const again = await S.call('task.cancel', { id: A });
    assert.equal(again.error.code, -32002, 'cancel of a terminal task');
  });

  await ok('steer: queue (idempotent key → duplicate), bad mode → -32602, terminal → -32002; unsubscribe', async () => {
    const B = (await S.result('task.submit', { text: 'steer me [dummy:hang 60000]' })).task.id;
    await S.waitEvent((e) => e.type === 'task.state' && e.task_id === B && e.data.to === 'running', 20_000, 'B running');
    const s1 = await S.result('task.steer', { id: B, text: 'also update the changelog', idempotency_key: 'st-1' });
    assert.equal(s1.steer.mode, 'queue');
    assert.equal(s1.steer.from, 'harness');
    assert.equal(s1.steer.task_id, B);
    assert.ok(['durable', 'live', 'buffered'].includes(s1.steer.delivery));
    const s1b = await S.result('task.steer', { id: B, text: 'also update the changelog', idempotency_key: 'st-1' });
    assert.equal(s1b.steer.id, s1.steer.id);
    assert.equal(s1b.steer.duplicate, true);
    await S.waitEvent((e) => e.type === 'steer.accepted' && e.data.steer_id === s1.steer.id, 10_000, 'steer.accepted');
    const bad = await S.call('task.steer', { id: B, text: 'x', mode: 'sideways' });
    assert.equal(bad.error.code, -32602);
    const term = await S.call('task.steer', { id: happyId, text: 'too late' });
    assert.equal(term.error.code, -32002);
    await S.result('task.cancel', { id: B });
    await S.waitEvent((e) => e.type === 'task.state' && e.task_id === B && e.data.to === 'cancelled', 40_000, 'B cancelled');
    const sub = await S.result('events.subscribe', { task_id: B, types: 'task' });
    assert.deepStrictEqual(await S.result('events.unsubscribe', { subscription_id: sub.subscription_id }), { unsubscribed: true });
    assert.deepStrictEqual(await S.result('events.unsubscribe', { subscription_id: sub.subscription_id }), { unsubscribed: false });
    const ag = await S.result('agent.get');
    assert.equal(ag.agent.provider, 'dummy');
    assert.equal(ag.agent.stopping, false);
    const pl = await S.result('prompt.list', { state: 'pending' });
    assert.deepStrictEqual(pl.prompts, []);
  });

  await ok('heartbeats arrive with a cursor', async () => {
    await waitFor(() => S.notes.filter((n) => n.method === 'heartbeat').length >= 2, 5_000, 'two heartbeats');
    const hb = S.notes.filter((n) => n.method === 'heartbeat').at(-1);
    assert.match(hb.params.cursor, new RegExp(`^${epoch}:\\d+$`));
  });

  await ok('stdin close → graceful exit 0, lock released', async () => {
    S.child.stdin.end();
    const r = await Promise.race([S.exited, sleep(20_000).then(() => ({ code: 'timeout' }))]);
    assert.equal(r.code, 0, S.stderr.slice(-3000));
    assert.ok(!fs.existsSync(lockFile(root)), 'harness.lock released');
    assert.ok(!fs.existsSync(discFile(root)));
  });

  await ok('agent.stop → response, then exit 0, lock released', async () => {
    const root2 = mkRoot(base, 'ws2');
    const S3 = startStdio(root2);
    allRuns.push(S3);
    await waitReady(S3);
    const st = await S3.result('agent.stop', { cancel: true, reason: 'test stop' });
    assert.equal(st.agent.stopping, true);
    const r = await Promise.race([S3.exited, sleep(20_000).then(() => ({ code: 'timeout' }))]);
    assert.equal(r.code, 0, S3.stderr.slice(-3000));
    assert.ok(!fs.existsSync(lockFile(root2)));
  });

  await ok('SIGTERM → graceful exit 143, lock released', async () => {
    const root3 = mkRoot(base, 'ws3');
    const S4 = startStdio(root3);
    allRuns.push(S4);
    await waitReady(S4);
    assert.ok(fs.existsSync(lockFile(root3)));
    process.kill(S4.child.pid, 'SIGTERM');
    const r = await Promise.race([S4.exited, sleep(20_000).then(() => ({ code: 'timeout' }))]);
    assert.equal(r.code, 143, S4.stderr.slice(-3000));
    assert.ok(!fs.existsSync(lockFile(root3)));
  });

  await ok('EVERY stdout line of every run is a JSON-RPC 2.0 response or notification', async () => {
    let total = 0;
    for (const run of allRuns) {
      assert.deepStrictEqual(run.violations, [], `stdout violations:\n${run.violations.join('\n')}`);
      total += run.lines.length;
    }
    assert.ok(total > 50, `expected real traffic, saw ${total} lines`);
    // Provider + loop logging really happened — on stderr.
    assert.match(allRuns[0].stderr, /Task loop|Provider/);
  });

  console.log(`\n${pass} passed`);
} catch (e) {
  console.error('\n✗ FAILED:', e?.stack ?? e);
  for (const r of allRuns) { if (r.violations.length) { console.error('violations:', r.violations.slice(0, 5)); } }
  process.exitCode = 1;
} finally {
  killChildren();
  try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
}
