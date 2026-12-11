// `autodev harness submit|get|ls|cancel|steer|answer|prompts|result|watch|agent|pause|resume|stop`
// (the thin CLI clients over the SDK; docs/HARNESS-API.md "CLI"). Against a real
// `harness serve <tmp> -p dummy --no-office`. Locks:
//   1. --format=json success shape {"schema":"autodev.harness.v1","ok":true,…}, exit 0;
//      error shape {"schema":…,"ok":false,"error":{code,message}}, non-zero exit
//      (1 = API/usage error, 2 = no harness serving the root, 3 = submit --wait not succeeded).
//   2. every subcommand round-trips (submit idempotent, get, ls --state, steer, cancel,
//      result 409 → ok, prompts + answer, pause/resume, agent, watch --task NDJSON, submit --wait).
//   3. ls --all lists the live harness from the global registry (with its loop state).
//   4. the bearer token never appears in any output.
//   5. stop --cancel exits the server.
// Run: node test/harnessCli.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import { makeSandbox, mkRoot, startServe, runCli, killChildren, waitFor, sleep } from './fixtures/harnessServe.mjs';

const { base, home } = makeSandbox('adh-cli-');
let pass = 0;
const ok = async (name, fn) => { const t = Date.now(); await fn(); console.log('  ✓', name, `(${((Date.now() - t) / 1000).toFixed(1)}s)`); pass++; };
const outputs = [];

/** Run `autodev harness <args…>`; returns {code, out, json (single object) | lines}. */
async function h(args, { timeout = 60_000 } = {}) {
  const c = runCli(['harness', ...args], { home });
  const r = await Promise.race([c.exited, sleep(timeout).then(() => ({ code: 'timeout' }))]);
  const out = c.text();
  outputs.push(out);
  let json = null;
  try { json = JSON.parse(c.out.trim()); } catch { /* text / ndjson */ }
  return { code: r.code, out, json, lines: c.out.trim().split('\n').filter(Boolean) };
}
const okJson = (r) => {
  assert.equal(r.code, 0, r.out);
  assert.ok(r.json, `json: ${r.out}`);
  assert.equal(r.json.schema, 'autodev.harness.v1');
  assert.equal(r.json.ok, true, r.out);
  return r.json;
};
const errJson = (r, code, exit = 1) => {
  assert.equal(r.code, exit, r.out);
  assert.ok(r.json, `json: ${r.out}`);
  assert.deepStrictEqual(Object.keys(r.json).sort(), ['error', 'ok', 'schema']);
  assert.equal(r.json.schema, 'autodev.harness.v1');
  assert.equal(r.json.ok, false);
  assert.equal(r.json.error.code, code, r.out);
  assert.equal(typeof r.json.error.message, 'string');
};

console.log('harness CLI client smoke');
try {
  const empty = mkRoot(base, 'empty');

  await ok('no harness serving the root → not_running, exit 2 (json + text)', async () => {
    errJson(await h(['agent', '--format=json', '--root', empty]), 'not_running', 2);
    const t = await h(['agent', '--root', empty]);
    assert.equal(t.code, 2);
    assert.match(t.out, /✖ .*no harness is serving/);
  });

  await ok('usage error: bad --format → exit 1', async () => {
    const r = await h(['agent', '--format=xml', '--root', empty]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /--format must be json or text/);
  });

  const root = mkRoot(base, 'ws');
  const S = await startServe(root, { home });
  const J = ['--format=json', '--root', root];

  let A;
  await ok('submit (json), idempotent repeat, get, ls --state', async () => {
    const s = okJson(await h(['submit', 'long one [dummy:hang 60000]', '--idempotency-key', 'cli-1', ...J]));
    A = s.task.id;
    assert.equal(s.task.source, 'harness');
    const again = okJson(await h(['submit', 'long one [dummy:hang 60000]', '--idempotency-key', 'cli-1', ...J]));
    assert.equal(again.task.id, A);
    await waitFor(async () => okJson(await h(['get', A, ...J])).task.state === 'running', 30_000, 'A running');
    const l = okJson(await h(['ls', '--state', 'queued,running', '--limit', '10', ...J]));
    assert.ok(l.tasks.some((t) => t.id === A));
    assert.ok('next_cursor' in l);
    const txt = await h(['ls', '--root', root]);
    assert.equal(txt.code, 0);
    assert.match(txt.out, new RegExp(`${A}\\s+running`));
  });

  await ok('typed errors: get unknown → task_not_found; result while running → invalid_state; usage + bad input → bad_request; prompt_not_found', async () => {
    errJson(await h(['get', 'task-nope', ...J]), 'task_not_found');
    errJson(await h(['result', A, ...J]), 'invalid_state');
    errJson(await h(['ls', '--state', 'bogus', ...J]), 'bad_request');
    errJson(await h(['steer', A, 'x', '--mode', 'sideways', ...J]), 'bad_request');
    errJson(await h(['answer', 'prompt-000000000000', ...J]), 'bad_request');
    errJson(await h(['answer', 'prompt-000000000000', 'x', ...J]), 'prompt_not_found');
  });

  await ok('agent / pause / resume', async () => {
    const a = okJson(await h(['agent', ...J]));
    assert.equal(a.agent.root, root);
    assert.equal(a.agent.current_task_id, A);
    const p = okJson(await h(['pause', '--reason', 'cli test', ...J]));
    assert.equal(p.agent.pause_requested, true);
    const r = okJson(await h(['resume', ...J]));
    assert.equal(r.agent.pause_requested, false);
    const t = await h(['agent', '--root', root]);
    assert.match(t.out, /loop_state\s+\w+/);
  });

  await ok('prompts + answer (--answers)', async () => {
    const p = await S.api.post('/v1/internal/prompts', { question: 'Which database?', options: ['postgres', 'sqlite'], request_id: 'cli-q' });
    assert.equal(p.status, 201, p.text);
    const pid = p.json.prompt.id;
    const l = okJson(await h(['prompts', '--state', 'pending', ...J]));
    assert.ok(l.prompts.some((x) => x.id === pid));
    const a = okJson(await h(['answer', pid, '--answers', 'sqlite', ...J]));
    assert.equal(a.prompt.state, 'answered');
    assert.deepStrictEqual(a.prompt.answers, ['sqlite']);
    assert.equal(a.prompt.by, 'harness');
    errJson(await h(['answer', pid, 'postgres', ...J]), 'invalid_state');
  });

  await ok('steer, then cancel; result ok; watch --task replays NDJSON and exits at terminal', async () => {
    const s = okJson(await h(['steer', A, 'also update the changelog', '--idempotency-key', 'st-cli', ...J]));
    assert.equal(s.steer.mode, 'queue');
    assert.equal(s.steer.task_id, A);
    const c = okJson(await h(['cancel', A, '--reason', 'cli test', ...J]));
    assert.equal(c.task.id, A);
    await waitFor(async () => okJson(await h(['get', A, ...J])).task.state === 'cancelled', 30_000, 'A cancelled');
    const r = okJson(await h(['result', A, ...J]));
    assert.equal(r.task.state, 'cancelled');
    assert.ok('final_message' in r && 'usage' in r);
    const w = await h(['watch', '--task', A, '--since', `${S.disc.epoch}:0`, ...J], { timeout: 20_000 });
    assert.equal(w.code, 0, w.out);
    const evs = w.lines.map((l) => JSON.parse(l));
    assert.ok(evs.length >= 3);
    assert.ok(evs.every((e) => e.v === 1 && e.task_id === A && typeof e.seq === 'number'), 'NDJSON envelopes for A');
    assert.deepStrictEqual(evs.filter((e) => e.type === 'task.state').map((e) => e.data.to).slice(-1), ['cancelled']);
    const wt = await h(['watch', '--task', A, '--since', `${S.disc.epoch}:0`, '--types', 'task', '--root', root], { timeout: 20_000 });
    assert.equal(wt.code, 0, wt.out);
    assert.match(wt.out, /task\.state\s+\S+\s+running → cancelled/);
  });

  await ok('submit --wait: follows to the end, prints the result (json), exit 0', async () => {
    const r = okJson(await h(['submit', 'write the summary [dummy:sleep 300]', '--wait', ...J], { timeout: 90_000 }));
    assert.equal(r.task.state, 'succeeded');
    assert.equal(r.result.task.id, r.task.id);
  });

  await ok('ls --all lists the live harness from the global registry', async () => {
    const r = okJson(await h(['ls', '--all', '--format=json']));
    const e = r.harnesses.find((x) => x.pid === S.child.pid);
    assert.ok(e, r.out);
    assert.equal(e.root, root);
    assert.equal(e.port, S.disc.port);
    assert.ok(['idle', 'running', 'paused'].includes(e.loop_state), JSON.stringify(e));
    const t = await h(['ls', '--all']);
    assert.equal(t.code, 0);
    assert.ok(t.out.includes(root) && t.out.includes(String(S.child.pid)), t.out);
  });

  await ok('stop --cancel → server exits 0; next call → not_running (exit 2)', async () => {
    const r = okJson(await h(['stop', '--cancel', ...J]));
    assert.equal(r.agent.stopping, true);
    const ex = await Promise.race([S.child.exited, sleep(30_000).then(() => ({ code: 'timeout' }))]);
    assert.equal(ex.code, 0, S.child.text());
    errJson(await h(['agent', ...J]), 'not_running', 2);
  });

  await ok('the bearer token never appears in any output', async () => {
    assert.ok(outputs.length > 20);
    for (const o of outputs) { assert.ok(!o.includes(S.disc.token), 'token leaked into CLI output'); }
  });
} finally {
  killChildren();
  fs.rmSync(base, { recursive: true, force: true });
}
console.log(`\nharness CLI client smoke: ${pass} checks passed`);
