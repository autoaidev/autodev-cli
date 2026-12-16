// office set-leader smoke — `autodev office <slug> --set-leader <agent>` / `--clear-leader`.
//
// Locks: resolveLeaderTarget (exact id wins, else case-insensitive slug/name,
// ambiguity + not-found errors that list the characters), the PATCH request shape
// (Bearer, JSON {leaderAgentId: id|null}) against a mock pixel-office, the reply
// handling (changed / no-op / lost race / 403 / 422 / 404), and the real command:
// it sets the leader and EXITS without creating a workspace or spawning anything.
// Run: node test/officeSetLeader.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'out', 'cli.js');
const { resolveLeaderTarget, setOfficeLeader, setLeaderBody, decideLeaderAction, normalizeOffice } = await import('../out/core/officeLeader.js');
const { launchOnlyFlagsGiven } = await import('../out/commands/office.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
console.log('office set-leader smoke');

const ROSTER = [
  { id: 'a1', slug: 'ada', name: 'Ada', isConnected: true },
  { id: 'b2', slug: 'robert', name: 'Bob', isConnected: false },
  { id: 'c3', slug: 'bob-2', name: 'Bob', isConnected: false },
  { id: '42', slug: 'lead', name: 'Lead', isConnected: false },
  { id: 'x9', slug: '42', name: 'Answer', isConnected: false },
];

// ── resolveLeaderTarget ─────────────────────────────────────────────────────
await ok('resolveLeaderTarget: name / slug / id, case-insensitive', () => {
  assert.equal(resolveLeaderTarget(ROSTER, 'ada').agent.id, 'a1');
  assert.equal(resolveLeaderTarget(ROSTER, 'ADA').agent.id, 'a1');
  assert.equal(resolveLeaderTarget(ROSTER, '  Ada ').agent.id, 'a1');
  assert.equal(resolveLeaderTarget(ROSTER, 'BOB-2').agent.id, 'c3');
  assert.equal(resolveLeaderTarget(ROSTER, 'b2').agent.id, 'b2');
  assert.equal(resolveLeaderTarget(ROSTER, 'Robert').agent.id, 'b2');
  assert.equal(resolveLeaderTarget(ROSTER, 'lead').agent.id, '42');
});

await ok('resolveLeaderTarget: id beats slug beats name', () => {
  // "42" is Lead's id AND Answer's slug — ids are unique, so the id wins.
  assert.equal(resolveLeaderTarget(ROSTER, '42').agent.id, '42');
  // A slug beats another character's display name.
  const r = [{ id: 'p', slug: 'lead', name: 'Pat' }, { id: 'q', slug: 'q', name: 'Lead' }];
  assert.equal(resolveLeaderTarget(r, 'LEAD').agent.id, 'p');
});

await ok('resolveLeaderTarget: two characters named "Bob" → ambiguity error listing both', () => {
  const r = resolveLeaderTarget(ROSTER, 'bob');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'ambiguous');
  assert.deepEqual(r.matches.map((a) => a.id).sort(), ['b2', 'c3']);
  assert.match(r.message, /matches 2 characters/);
  assert.match(r.message, /Bob \(bob-2\) \[id c3\]/);
  assert.match(r.message, /Use the slug or id/);
});

await ok('resolveLeaderTarget: not found lists the roster; empty roster says so', () => {
  const r = resolveLeaderTarget(ROSTER, 'zed');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not-found');
  assert.match(r.message, /No character "zed" in this office\. Characters: Ada \(ada\), Bob \(robert\), Bob \(bob-2\)/);
  assert.match(resolveLeaderTarget([], 'x').message, /no characters yet/);
  assert.equal(resolveLeaderTarget(ROSTER, '').ok, false);
});

// ── mock pixel-office ───────────────────────────────────────────────────────
const TOKEN = 'pat_test_set_leader_smoke';
const SLUG = 'team-office';
const state = { leader: null, withLeader: null, patches: [], patchStatus: 200, race: null, agentsStatus: 200, oldServer: false };
function reset(over = {}) {
  state.leader = over.leader ?? null;
  state.patches = [];
  state.patchStatus = over.patchStatus ?? 200;
  state.race = over.race ?? null; // a leader id someone else set first
  state.agentsStatus = over.agentsStatus ?? 200;
  state.withLeader = over.withLeader ?? null;
  state.oldServer = over.oldServer ?? false; // a pixel-office without team leaders
}
const AGENTS = [
  { id: 'a1', slug: 'ada', name: 'Ada', isConnected: true, provider: 'dummy' },
  { id: 'b2', slug: 'bob', name: 'Bob', isConnected: false, provider: 'dummy' },
];

const server = http.createServer((req, res) => {
  const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (req.headers.authorization !== `Bearer ${TOKEN}`) { return send(401, { message: 'Unauthenticated.' }); }
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const p = new URL(req.url, 'http://x').pathname;
    if (req.method === 'GET' && p === `/api/offices/${SLUG}/agents`) {
      if (state.agentsStatus !== 200) { return send(state.agentsStatus, { message: 'nope' }); }
      return send(200, { success: true, data: AGENTS.map((a) => ({ ...a, isLeader: a.id === state.leader })) });
    }
    if (req.method === 'GET' && p === `/api/offices/${SLUG}`) {
      return send(200, { success: true, data: { office: { slug: SLUG, leaderAgentId: state.leader, withLeader: state.withLeader } } });
    }
    if (req.method === 'PATCH' && p === `/api/offices/${SLUG}`) {
      let body = null;
      try { body = JSON.parse(raw); } catch { /* */ }
      state.patches.push({ auth: req.headers.authorization, contentType: req.headers['content-type'], body });
      if (state.patchStatus === 403) { return send(403, { success: false, error: 'Forbidden' }); }
      if (state.patchStatus === 422) { return send(422, { success: false, error: 'leaderAgentId must be the id of an agent in this office' }); }
      if (state.patchStatus !== 200) { return send(state.patchStatus, { message: 'Not Found' }); }
      if (state.oldServer) { return send(200, { success: true, data: { office: { slug: SLUG, name: 'Team' } } }); }
      const want = body?.leaderAgentId ?? null;
      if (typeof body?.withLeader === 'boolean') { state.withLeader = body.withLeader; }
      if (state.race !== null) {
        state.leader = state.race;
        return send(200, { success: true, data: { office: { slug: SLUG, leaderAgentId: state.leader }, leaderChanged: false, leaderApplied: false } });
      }
      const changed = state.leader !== want;
      state.leader = want;
      return send(200, { success: true, data: { office: { slug: SLUG, leaderAgentId: state.leader }, leaderChanged: changed, leaderApplied: true } });
    }
    return send(404, { message: 'Not Found' });
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

function capture() {
  const lines = [];
  const push = (m) => lines.push(m);
  return { lines, log: { success: push, warn: push, gray: push, error: push }, text: () => lines.join('\n') };
}
const run = (target) => { const c = capture(); return setOfficeLeader({ base: BASE + '/', token: TOKEN, slug: SLUG, target, log: c.log }).then((r) => ({ r, c })); };

try {
  await ok('set by name → PATCH {leaderAgentId:"a1"} with Bearer JSON; "now the team leader"', async () => {
    reset();
    const { r, c } = await run('ada');
    assert.equal(state.patches.length, 1);
    assert.equal(state.patches[0].auth, `Bearer ${TOKEN}`);
    assert.match(state.patches[0].contentType, /application\/json/);
    assert.deepEqual(state.patches[0].body, { leaderAgentId: 'a1', withLeader: true });
    assert.deepEqual(r, { code: 0, leaderAgentId: 'a1' });
    assert.ok(c.text().includes(`★ Ada is now the team leader of ${SLUG}.`), c.text());
    assert.ok(!c.text().includes(TOKEN), 'token never logged');
  });

  await ok('change to another character at any time (leader already set)', async () => {
    reset({ leader: 'a1' });
    const { r, c } = await run('BOB');
    assert.deepEqual(state.patches[0].body, { leaderAgentId: 'b2', withLeader: true });
    assert.equal(r.code, 0);
    assert.ok(c.text().includes('★ Bob is now the team leader'), c.text());
  });

  await ok('same leader again → no-op line, exit 0', async () => {
    reset({ leader: 'a1' });
    const { r, c } = await run('a1');
    assert.equal(r.code, 0);
    assert.match(c.text(), /Ada already leads/);
  });

  await ok('clear → PATCH {leaderAgentId:null}; says who stopped leading', async () => {
    reset({ leader: 'b2' });
    const { r, c } = await run(null);
    assert.deepEqual(state.patches[0].body, { leaderAgentId: null, withLeader: false });
    assert.deepEqual(r, { code: 0, leaderAgentId: null });
    assert.match(c.text(), /Bob is no longer the team leader/);
    reset();
    const again = await run(null);
    assert.match(again.c.text(), /nothing to clear/);
  });

  await ok('unknown / ambiguous name → error, no PATCH', async () => {
    reset();
    const { r, c } = await run('zed');
    assert.equal(r.code, 1);
    assert.equal(state.patches.length, 0);
    assert.match(c.text(), /No character "zed"/);
  });

  await ok('lost race → warns who leads now, exit 1', async () => {
    reset({ race: 'b2' });
    const { r, c } = await run('ada');
    assert.deepEqual(r, { code: 1, leaderAgentId: 'b2' });
    assert.match(c.text(), /Someone else just changed the leader — Bob now leads/);
  });

  await ok('403 / 422 / 404 → plain messages, exit 1', async () => {
    reset({ patchStatus: 403 });
    let { r, c } = await run('ada');
    assert.equal(r.code, 1);
    assert.match(c.text(), /Only the office owner can change the team leader/);
    reset({ patchStatus: 422 });
    ({ r, c } = await run('ada'));
    assert.match(c.text(), /isn't in this office any more/);
    reset({ patchStatus: 404 });
    ({ r, c } = await run('ada'));
    assert.match(c.text(), /Office "team-office" is gone, or you no longer have access to it/);
    reset({ patchStatus: 405 });
    ({ r, c } = await run('ada'));
    assert.match(c.text(), /doesn't support team leaders yet/);
    reset({ agentsStatus: 404 });
    ({ r, c } = await run('ada'));
    assert.equal(r.code, 1);
    assert.equal(state.patches.length, 0);
    assert.match(c.text(), /is gone, or you no longer have access/);
  });

  await ok('an old server (reply without leaderAgentId) is NOT a success', async () => {
    reset({ oldServer: true });
    const { r, c } = await run('ada');
    assert.equal(r.code, 1);
    assert.match(c.text(), /doesn't support team leaders yet/);
    assert.ok(!/now the team leader/.test(c.text()), c.text());
  });

  await ok('clearing turns the office preference off, so the next plain launch adds no leader', async () => {
    reset({ leader: 'a1', withLeader: true });
    assert.deepEqual(setLeaderBody(null), { leaderAgentId: null, withLeader: false });
    assert.deepEqual(setLeaderBody('x'), { leaderAgentId: 'x', withLeader: true });
    await run(null);
    assert.equal(state.withLeader, false);
    // What `autodev office <slug>` (no flag) decides next: no ensure.
    const office = normalizeOffice({ success: true, data: { office: { leaderAgentId: state.leader, withLeader: state.withLeader } } });
    assert.equal(decideLeaderAction({ flag: undefined, office }), 'none');
    // Setting one turns it back on.
    await run('bob');
    assert.equal(state.withLeader, true);
  });

  await ok('launchOnlyFlagsGiven: only flags typed on the command line count', () => {
    const src = { provider: 'cli', interval: 'default', watch: 'cli', baseDir: undefined, url: 'cli', model: 'env' };
    assert.deepEqual(launchOnlyFlagsGiven((n) => src[n]), ['-p/--provider', '--no-watch']);
    assert.deepEqual(launchOnlyFlagsGiven(() => 'default'), []);
  });

  // ── end-to-end: the real command against the mock ─────────────────────────
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-office-setleader-'));
  const HOME = path.join(TMP, 'home');
  fs.mkdirSync(HOME, { recursive: true });
  // Where `autodev office` would put the workspaces (no --base-dir: that flag is
  // refused together with --set-leader).
  const OFFICE_DIR = path.join(HOME, '.autodev', 'offices', SLUG);
  const runCli = (extra) => new Promise((resolve, reject) => {
    const env = { ...process.env, HOME, USERPROFILE: HOME, NO_COLOR: '1' };
    for (const k of ['AUTODEV_SERVER_URL', 'AUTODEV_OFFICE_TOKEN', 'AUTODEV_PAT', 'AUTODEV_WORKSPACE_ROOT']) { delete env[k]; }
    const child = spawn(process.execPath, [CLI, 'office', SLUG, '--url', BASE, '--token', TOKEN,
      ...extra], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const t = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`office CLI timed out:\n${out}`)); }, 30_000);
    child.on('exit', (code) => { clearTimeout(t); resolve({ code, out: out.replace(/\x1b\[[0-9;]*m/g, '') }); });
  });

  await ok('`autodev office <slug> --set-leader Ada` sets it and exits — no workspace, no loops', async () => {
    reset();
    const { code, out } = await runCli(['--set-leader', 'Ada']);
    assert.equal(code, 0, out);
    assert.deepEqual(state.patches.map((x) => x.body), [{ leaderAgentId: 'a1', withLeader: true }], out);
    assert.ok(out.includes('★ Ada is now the team leader'), out);
    assert.ok(!fs.existsSync(OFFICE_DIR), 'no office folder was created');
    assert.ok(!/Run the whole office/.test(out), out);
    assert.ok(!out.includes(TOKEN), 'token never printed');
  });

  await ok('`--clear-leader` clears it; bad combinations are refused without a request', async () => {
    reset({ leader: 'a1' });
    let r = await runCli(['--clear-leader']);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(state.patches.map((x) => x.body), [{ leaderAgentId: null, withLeader: false }]);
    assert.match(r.out, /Ada is no longer the team leader/);
    reset();
    r = await runCli(['--set-leader', 'ada', '--clear-leader']);
    assert.equal(r.code, 1);
    assert.match(r.out, /either --set-leader/);
    r = await runCli(['--set-leader', 'ada', '--leader']);
    assert.equal(r.code, 1);
    assert.equal(state.patches.length, 0);
    for (const extra of [['-p', 'dummy'], ['--base-dir', path.join(TMP, 'x')], ['--interval', '5'], ['--no-watch']]) {
      r = await runCli(['--set-leader', 'ada', ...extra]);
      assert.equal(r.code, 1, `${extra.join(' ')}: ${r.out}`);
      assert.match(r.out, /apply|applies/, r.out);
    }
    assert.equal(state.patches.length, 0);
    r = await runCli(['--set-leader', 'nobody']);
    assert.equal(r.code, 1);
    assert.match(r.out, /No character "nobody"/);
    assert.ok(!fs.existsSync(OFFICE_DIR), 'still no office folder');
  });

  fs.rmSync(TMP, { recursive: true, force: true });
} finally {
  server.close();
}

console.log(`office set-leader smoke: ${pass} passed`);
