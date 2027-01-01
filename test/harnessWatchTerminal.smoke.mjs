// `autodev harness watch --task <id>` against a scripted mock harness, so each
// timing window is hit on purpose instead of by luck:
//   * the task was already terminal before the watch started
//   * it finished between the cursor pin (health) and the task read
//   * it finished between the task read and the stream subscribe
//   * it finished while the stream was live
//   * failed → requeued → failed again (stop on the latest failure)
//   * the ring no longer holds the transition (ends on the quiet timeout, not silent)
//   * --since on a terminal task (replay from the cursor, unchanged)
// Each run must print exactly one terminal task.state for the task (or, when
// the ring dropped it, the stream.reset that reports the gap), seqs strictly
// increasing, exit 0.
// Run: node test/harnessWatchTerminal.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { makeSandbox, mkRoot, CLI, sleep } from './fixtures/harnessServe.mjs';

const rl = await import('../out/core/rootLock.js');
const { base, home } = makeSandbox('adh-wtt-');
const TASK = 't_watch';
const EPOCH = 'e1';
let pass = 0;
const ok = async (name, fn) => { const t = Date.now(); await fn(); console.log('  ✓', name, `(${((Date.now() - t) / 1000).toFixed(1)}s)`); pass++; };

/** A harness that serves health, one task and its SSE event stream from a scripted ring. */
function mockHarness({ root, state, transitions, oldest = 1, hooks = {} }) {
  const ring = [];
  const task = { id: TASK, state };
  const subs = new Set();
  const frame = (ev) => `id: ${ev.epoch}:${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
  const mk = (type, data, seq) => ({ v: 1, epoch: EPOCH, seq, ts: new Date().toISOString(), type, task_id: TASK, turn_id: null, provider: null, data });
  const append = (type, data) => {
    const ev = mk(type, data, ring.length + 1);
    ring.push(ev);
    if (type === 'task.state') { task.state = data.to; }
    for (const res of subs) { res.write(frame(ev)); }
    return ev;
  };
  const move = (from, to, reason = null) => append('task.state', { from, to, reason });
  for (const [from, to, reason] of transitions) { move(from, to, reason); }
  // Evict: keep the seqs, drop the entries before `oldest`.
  const retained = () => ring.filter((e) => e.seq >= oldest);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const json = (body) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/v1/health') {
      hooks.health?.({ move });
      json({ ok: true, version: 'mock', epoch: EPOCH, seq: ring.length });
      return;
    }
    if (url.pathname === `/v1/tasks/${TASK}`) {
      hooks.get?.({ move });
      json({ task: { ...task } });
      return;
    }
    if (url.pathname === `/v1/tasks/${TASK}/events`) {
      hooks.connect?.({ move });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const lei = String(req.headers['last-event-id'] ?? '');
      const m = /^(.*):(\d+)$/.exec(lei);
      if (m) {
        const [e, s] = [m[1], Number(m[2])];
        if (e !== EPOCH || s < oldest - 1) {
          res.write(frame({ ...mk('stream.reset', { reason: e !== EPOCH ? 'epoch_changed' : 'cursor_expired', oldest_seq: oldest }, ring.length) }));
        } else {
          for (const ev of retained()) { if (ev.seq > s) { res.write(frame(ev)); } }
        }
      }
      subs.add(res);
      req.on('close', () => subs.delete(res));
      hooks.live?.({ move });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'not_found', message: url.pathname } }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const disc = { port: server.address().port, token: 'tok', pid: process.pid, pidStart: rl.processIdentity(process.pid), epoch: EPOCH };
    fs.writeFileSync(path.join(root, '.autodev', 'harness.json'), JSON.stringify(disc));
    resolve({ server, close: () => { for (const r of subs) { r.end(); } server.closeAllConnections?.(); server.close(); } });
  }));
}

/** Run the CLI with stdout and stderr kept apart. */
function watch(root, fmt, extra = []) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1' };
  const child = spawn(process.execPath, [CLI, 'harness', 'watch', '--task', TASK, '--root', root, '--format', fmt, ...extra], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const exited = new Promise((r) => child.once('exit', (code) => r(code)));
  return (async () => {
    const code = await Promise.race([exited, sleep(30_000).then(() => { child.kill('SIGKILL'); return 'timeout'; })]);
    return { code, out, err };
  })();
}

const terminalLines = (lines) => lines.filter((e) => e.type === 'task.state' && ['succeeded', 'failed', 'cancelled'].includes(e.data.to));

async function scenario(name, opts, check) {
  const root = mkRoot(base, name.replace(/\W+/g, '-').slice(0, 40));
  const h = await mockHarness({ root, ...opts });
  try {
    const j = await watch(root, 'json', opts.args ?? []);
    assert.equal(j.code, 0, `json exit\n${j.out}\n${j.err}`);
    const lines = j.out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    for (let i = 1; i < lines.length; i++) { assert.ok(lines[i].seq > lines[i - 1].seq || lines[i].type === 'stream.reset', `strictly increasing seq: ${j.out}`); }
    check(lines, j);
  } finally { h.close(); }
}

const LIFE = [[null, 'queued'], ['queued', 'running']];

console.log('harness watch --task terminal-state smoke');

await ok('already terminal before the watch: json replays through the terminal task.state', async () => {
  await scenario('already', { state: 'succeeded', transitions: [...LIFE, ['running', 'succeeded']] }, (lines) => {
    assert.equal(terminalLines(lines).length, 1, JSON.stringify(lines));
    assert.equal(lines.at(-1).type, 'task.state');
    assert.equal(lines.at(-1).data.to, 'succeeded');
    assert.deepEqual(lines.map((e) => e.seq), [1, 2, 3]);
  });
});

await ok('already terminal: text prints the "already" notice on stderr and the transition on stdout', async () => {
  const root = mkRoot(base, 'already-text');
  const h = await mockHarness({ root, state: 'cancelled', transitions: [...LIFE, ['running', 'cancelled', 'cancelled_by_client']] });
  try {
    const t = await watch(root, 'text');
    assert.equal(t.code, 0, t.err);
    assert.match(t.err, new RegExp(`task ${TASK} is already cancelled`));
    const out = t.out.trim().split('\n');
    assert.equal(out.length, 3, t.out);
    assert.match(out.at(-1), /task\.state .*running → cancelled/);
  } finally { h.close(); }
});

await ok('finishes between the cursor pin and the task read: exactly one terminal line', async () => {
  await scenario('gap-pin-get', {
    state: 'running', transitions: LIFE,
    hooks: { get: ({ move }) => { move('running', 'succeeded'); } },
  }, (lines) => {
    // the read sees succeeded, but the pinned head (seq 2) is before the transition (seq 3)
    assert.equal(terminalLines(lines).length, 1, JSON.stringify(lines));
    assert.equal(lines.at(-1).data.to, 'succeeded');
    assert.equal(lines.at(-1).seq, 3);
  });
});

await ok('finishes between the task read and the subscribe: exactly one terminal line', async () => {
  await scenario('gap-get-connect', {
    state: 'running', transitions: LIFE,
    hooks: { connect: ({ move }) => { move('running', 'succeeded'); } },
  }, (lines) => {
    assert.equal(terminalLines(lines).length, 1, JSON.stringify(lines));
    assert.equal(lines.at(-1).data.to, 'succeeded');
    assert.equal(lines.at(-1).seq, 3);
  });
});

await ok('finishes while the stream is live: exits on the terminal task.state', async () => {
  await scenario('live', {
    state: 'running', transitions: LIFE,
    hooks: { live: ({ move }) => { setTimeout(() => move('running', 'failed', 'provider_error'), 300); } },
  }, (lines) => {
    assert.deepEqual(lines.map((e) => `${e.seq}:${e.data.to}`), ['3:failed']);
  });
});

await ok('failed, requeued, failed again: stops on the latest failure', async () => {
  await scenario('requeued', {
    state: 'failed',
    transitions: [...LIFE, ['running', 'failed'], ['failed', 'queued', 'requeued'], ['queued', 'running'], ['running', 'failed']],
  }, (lines) => {
    assert.equal(lines.at(-1).seq, 6);
    assert.equal(lines.at(-1).data.to, 'failed');
    assert.equal(lines.length, 6, JSON.stringify(lines));
  });
});

await ok('ring dropped the transition: ends on the quiet timeout and prints the reset, not nothing', async () => {
  await scenario('evicted', { state: 'succeeded', transitions: [...LIFE, ['running', 'succeeded']], oldest: 4 }, (lines) => {
    assert.ok(lines.length >= 1, 'not silent');
    assert.equal(lines[0].type, 'stream.reset');
    assert.equal(lines[0].data.reason, 'cursor_expired');
    assert.equal(terminalLines(lines).length, 0);
  });
});

await ok('--since on a terminal task replays from that cursor and stops on the transition', async () => {
  await scenario('since', { state: 'succeeded', transitions: [...LIFE, ['running', 'succeeded']], args: ['--since', `${EPOCH}:1`] }, (lines) => {
    assert.deepEqual(lines.map((e) => e.seq), [2, 3]);
    assert.equal(lines.at(-1).data.to, 'succeeded');
  });
});

console.log(`\nharness watch --task terminal-state smoke: ${pass} checks passed`);
