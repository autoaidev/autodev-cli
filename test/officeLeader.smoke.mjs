// office leader smoke — `autodev office <slug> --leader / --no-leader`.
//
// Locks: decideLeaderAction precedence (existing leader always kept > --leader /
// --no-leader > office.withLeader preference > nothing), the office GET shape
// normaliser, and applyLeaderFlag against a local mock pixel-office (the ensure
// POST is sent with the Bearer token + {remember:true} only when it should be;
// 403/404/GET failures degrade to "continue without"). Finally runs the real
// `autodev office … --no-watch` against the mock to check the wiring + ★ marker.
// Run: node test/officeLeader.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'out', 'cli.js');
const { decideLeaderAction, normalizeOffice, applyLeaderFlag } = await import('../out/core/officeLeader.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
console.log('officeLeader smoke');

// ── decideLeaderAction (exhaustive) ──────────────────────────────────────────
await ok('decideLeaderAction: full precedence table', () => {
  const flags = [true, false, undefined];
  const leaders = [undefined, null, '', '   ', 'agent-1'];
  const prefs = [true, false, null, undefined];
  for (const flag of flags) {
    for (const leaderAgentId of leaders) {
      for (const withLeader of prefs) {
        const got = decideLeaderAction({ flag, office: { leaderAgentId, withLeader } });
        let want;
        if (typeof leaderAgentId === 'string' && leaderAgentId.trim()) { want = 'keep'; }
        else if (flag === true) { want = 'ensure'; }
        else if (flag === false) { want = 'none'; }
        else { want = withLeader === true ? 'ensure' : 'none'; }
        assert.equal(got, want, JSON.stringify({ flag, leaderAgentId, withLeader }));
      }
    }
  }
  // An unreadable office: the flag alone decides.
  assert.equal(decideLeaderAction({ flag: true, office: null }), 'ensure');
  assert.equal(decideLeaderAction({ flag: false, office: undefined }), 'none');
  assert.equal(decideLeaderAction({ flag: undefined, office: null }), 'none');
  // --no-leader never clears an existing leader.
  assert.equal(decideLeaderAction({ flag: false, office: { leaderAgentId: 'x', withLeader: false } }), 'keep');
});

await ok('normalizeOffice: {success,data:{office}} | {data} | {office} | bare | junk', () => {
  const o = { leaderAgentId: 'L1', withLeader: true, slug: 's' };
  assert.deepEqual(normalizeOffice({ success: true, data: { office: o } }), { leaderAgentId: 'L1', withLeader: true });
  assert.deepEqual(normalizeOffice({ data: o }), { leaderAgentId: 'L1', withLeader: true });
  assert.deepEqual(normalizeOffice({ office: o }), { leaderAgentId: 'L1', withLeader: true });
  assert.deepEqual(normalizeOffice(o), { leaderAgentId: 'L1', withLeader: true });
  assert.deepEqual(normalizeOffice({ data: { office: { leader_agent_id: 7, with_leader: 1 } } }), { leaderAgentId: '7', withLeader: true });
  assert.deepEqual(normalizeOffice({ data: { office: { slug: 's' } } }), { leaderAgentId: null, withLeader: null });
  assert.equal(normalizeOffice(null), null);
  assert.equal(normalizeOffice([1, 2]), null);
});

await ok('commander: paired --leader/--no-leader → true / false / undefined', async () => {
  const { Command } = await import('commander');
  const parse = (args) => {
    const p = new Command().exitOverride().option('--leader').option('--no-leader');
    p.parse(args, { from: 'user' });
    return p.opts().leader;
  };
  assert.equal(parse(['--leader']), true);
  assert.equal(parse(['--no-leader']), false);
  assert.equal(parse([]), undefined);
});

// ── mock pixel-office ───────────────────────────────────────────────────────
const TOKEN = 'pat_test_leader_smoke';
const SLUG = 'lead-office';
const state = {
  office: { leaderAgentId: null, withLeader: null },
  officeStatus: 200,
  ensureStatus: 200,
  ensureOutcome: 'created',
  ensureCalls: [],
  bareEnsure: false,
  agentsNoFlag: false,
  agents: [{ id: 'a1', slug: 'dev', name: 'Dev', isConnected: true, provider: 'dummy', isLeader: false }],
};
function reset(over = {}) {
  state.office = { leaderAgentId: null, withLeader: null, ...(over.office ?? {}) };
  state.officeStatus = over.officeStatus ?? 200;
  state.ensureStatus = over.ensureStatus ?? 200;
  state.ensureOutcome = over.ensureOutcome ?? 'created';
  state.ensureCalls = [];
  state.bareEnsure = over.bareEnsure ?? false;
  state.agentsNoFlag = over.agentsNoFlag ?? false;
  state.agents = [{ id: 'a1', slug: 'dev', name: 'Dev', isConnected: true, provider: 'dummy', isLeader: false }];
}

const server = http.createServer((req, res) => {
  const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (req.headers.authorization !== `Bearer ${TOKEN}`) { return send(401, { message: 'Unauthenticated.' }); }
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (req.method === 'GET' && p === '/api/offices') { return send(200, { success: true, data: [{ slug: SLUG }] }); }
    if (req.method === 'GET' && p === '/api/user') { return send(200, { name: 'Tester' }); }
    if (req.method === 'GET' && p === `/api/offices/${SLUG}`) {
      if (state.officeStatus !== 200) { return send(state.officeStatus, { error: 'boom' }); }
      return send(200, { success: true, data: { office: { slug: SLUG, ...state.office } } });
    }
    if (req.method === 'GET' && p === `/api/offices/${SLUG}/agents`) {
      if (state.agentsNoFlag) { return send(200, { success: true, data: state.agents.map(({ isLeader: _x, ...a }) => a) }); }
      return send(200, { success: true, data: state.agents.map((a) => ({ ...a, isLeader: a.id === state.office.leaderAgentId })) });
    }
    if (req.method === 'POST' && p === `/api/offices/${SLUG}/leader/ensure`) {
      let body = null;
      try { body = JSON.parse(raw); } catch { /* */ }
      state.ensureCalls.push({ auth: req.headers.authorization, contentType: req.headers['content-type'], accept: req.headers.accept, body });
      if (state.ensureStatus === 403) { return send(403, { error: 'Only the office owner can do this.' }); }
      if (state.ensureStatus !== 200) { return send(state.ensureStatus, { message: 'Not Found' }); }
      let agent = null;
      if (state.ensureOutcome === 'created') {
        agent = { id: 'lead1', slug: 'lead', name: 'Lead', isConnected: true, provider: 'dummy', isLeader: true };
        state.agents.push(agent);
      } else if (state.ensureOutcome === 'picked') {
        agent = { ...state.agents[0], isLeader: true };
      }
      if (agent) { state.office.leaderAgentId = agent.id; }
      if (body?.remember) { state.office.withLeader = true; }
      // Contract shape: { success, data: { leaderAgentId, outcome, agent, office } }.
      const payload = { leaderAgentId: agent?.id ?? null, outcome: state.ensureOutcome, agent, office: { slug: SLUG, ...state.office } };
      return send(200, state.bareEnsure ? payload : { success: true, data: payload });
    }
    return send(404, { message: 'Not Found' });
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

function capture() {
  const lines = [];
  const log = { success: (m) => lines.push(m), warn: (m) => lines.push(m), gray: (m) => lines.push(m) };
  return { lines, log, text: () => lines.join('\n') };
}
const run = (flag) => { const c = capture(); return applyLeaderFlag({ base: BASE + '/', token: TOKEN, slug: SLUG, flag, log: c.log }).then((r) => ({ r, c })); };

try {
  await ok('--leader, no leader → ensure POST (Bearer, JSON {remember:true}) → created', async () => {
    reset();
    const { r, c } = await run(true);
    assert.equal(state.ensureCalls.length, 1);
    const call = state.ensureCalls[0];
    assert.equal(call.auth, `Bearer ${TOKEN}`);
    assert.match(call.contentType, /application\/json/);
    assert.equal(call.accept, 'application/json');
    assert.deepEqual(call.body, { remember: true });
    assert.deepEqual(r, { action: 'ensure', leaderAgentId: 'lead1', outcome: 'created', leaderName: 'Lead' });
    assert.ok(c.text().includes('★ Lead (new) will lead this office.'), c.text());
    assert.ok(!c.text().includes(TOKEN), 'token never logged');
  });

  await ok('ensure response without the {success,data} envelope is understood too', async () => {
    reset({ bareEnsure: true });
    const { r } = await run(true);
    assert.deepEqual(r, { action: 'ensure', leaderAgentId: 'lead1', outcome: 'created', leaderName: 'Lead' });
  });

  await ok('--leader → picked / empty outcomes', async () => {
    reset({ ensureOutcome: 'picked' });
    let { r, c } = await run(true);
    assert.equal(r.outcome, 'picked'); assert.equal(r.leaderAgentId, 'a1');
    assert.ok(c.text().includes('★ Dev will lead this office (picked from the team).'), c.text());
    reset({ ensureOutcome: 'empty' });
    ({ r, c } = await run(true));
    assert.equal(r.outcome, 'empty'); assert.equal(r.leaderAgentId, null);
    assert.match(c.text(), /no characters yet/);
  });

  await ok('--no-leader → no POST (even with withLeader=true)', async () => {
    reset({ office: { withLeader: true } });
    const { r, c } = await run(false);
    assert.equal(state.ensureCalls.length, 0);
    assert.equal(r.action, 'none');
    assert.match(c.text(), /No team leader \(--no-leader\)/);
  });

  await ok('existing leader → kept, no POST, for every flag value', async () => {
    for (const flag of [true, false, undefined]) {
      reset({ office: { leaderAgentId: 'a1', withLeader: true } });
      const { r, c } = await run(flag);
      assert.equal(state.ensureCalls.length, 0, `flag=${flag}`);
      assert.deepEqual(r, { action: 'keep', leaderAgentId: 'a1', outcome: 'kept', leaderName: 'Dev' });
      assert.ok(c.text().includes('★ Dev already leads this office — kept.'), c.text());
    }
  });

  await ok('no flag → follows office.withLeader (true → POST; null/false → silent no-op)', async () => {
    reset({ office: { withLeader: true } });
    let { r } = await run(undefined);
    assert.equal(state.ensureCalls.length, 1); assert.equal(r.outcome, 'created');
    for (const withLeader of [null, false]) {
      reset({ office: { withLeader } });
      const { r: r2, c } = await run(undefined);
      assert.equal(state.ensureCalls.length, 0);
      assert.equal(r2.action, 'none');
      assert.equal(c.lines.length, 0, 'back-compat: nothing printed');
    }
  });

  await ok('403 → owner-only warning, continue without', async () => {
    reset({ ensureStatus: 403 });
    const { r, c } = await run(true);
    assert.equal(state.ensureCalls.length, 1);
    assert.deepEqual(r, { action: 'ensure', leaderAgentId: null });
    assert.ok(c.text().includes('only the office owner can set a leader — continuing without'), c.text());
  });

  await ok('404 ensure endpoint (older server) → "doesn\'t support --leader yet"', async () => {
    reset({ ensureStatus: 404 });
    const { r, c } = await run(true);
    assert.equal(r.leaderAgentId, null);
    assert.ok(c.text().includes('server doesn\'t support --leader yet'), c.text());
  });

  await ok('office GET fails → no leader action + warning (no POST)', async () => {
    reset({ officeStatus: 500 });
    const { r, c } = await run(true);
    assert.equal(state.ensureCalls.length, 0);
    assert.deepEqual(r, { action: 'none', leaderAgentId: null });
    assert.match(c.text(), /skipping the team-leader step/);
  });

  // ── end-to-end: the real command against the mock ─────────────────────────
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-office-leader-'));
  const HOME = path.join(TMP, 'home');
  fs.mkdirSync(HOME, { recursive: true });
  const runCli = (extra) => new Promise((resolve, reject) => {
    const env = { ...process.env, HOME, USERPROFILE: HOME, NO_COLOR: '1' };
    for (const k of ['AUTODEV_SERVER_URL', 'AUTODEV_OFFICE_TOKEN', 'AUTODEV_PAT', 'AUTODEV_WORKSPACE_ROOT']) { delete env[k]; }
    const child = spawn(process.execPath, [CLI, 'office', SLUG, '--url', BASE, '--token', TOKEN,
      '--base-dir', path.join(TMP, 'office'), '-p', 'dummy', '--no-watch', ...extra], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const t = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`office CLI timed out:\n${out}`)); }, 30_000);
    child.on('exit', (code) => { clearTimeout(t); resolve({ code, out: out.replace(/\x1b\[[0-9;]*m/g, '') }); });
  });

  await ok('`autodev office --leader` sends ensure before the roster; ★ marks the new Lead', async () => {
    reset();
    const { code, out } = await runCli(['--leader']);
    assert.equal(code, 0, out);
    assert.equal(state.ensureCalls.length, 1, out);
    assert.ok(out.includes('★ Lead (new) will lead this office.'), out);
    // Every roster row is "online elsewhere" → nothing spawned, but the created
    // Lead IS in the first roster listing and carries the ★.
    assert.ok(out.includes('★ Lead already online elsewhere'), out);
    assert.ok(out.includes('  • Dev already online elsewhere'), out);
    assert.ok(!out.includes(TOKEN), 'token never printed');
  });

  await ok('`autodev office --no-leader` / no flag → no ensure POST', async () => {
    reset({ office: { withLeader: true } });
    let r = await runCli(['--no-leader']);
    assert.equal(r.code, 0, r.out);
    assert.equal(state.ensureCalls.length, 0, r.out);
    for (const withLeader of [null, false]) {
      reset({ office: { withLeader } });
      r = await runCli([]);
      assert.equal(r.code, 0, r.out);
      assert.equal(state.ensureCalls.length, 0, r.out);
      assert.ok(!/team leader/i.test(r.out), r.out);
      assert.ok(!r.out.includes('★'), r.out);
    }
  });

  // Proves commander's paired --leader/--no-leader leaves opts.leader UNDEFINED
  // (not false) when neither is passed: otherwise the stored preference would
  // never be consulted and no POST would happen here.
  await ok('`autodev office` with no flag + office.withLeader=true → ensure POST', async () => {
    reset({ office: { withLeader: true } });
    const { code, out } = await runCli([]);
    assert.equal(code, 0, out);
    assert.equal(state.ensureCalls.length, 1, out);
    assert.deepEqual(state.ensureCalls[0].body, { remember: true });
    assert.ok(out.includes('★ Lead (new) will lead this office.'), out);
  });

  await ok('older server (roster rows without isLeader) → ★ falls back to the ensured id', async () => {
    reset({ agentsNoFlag: true });
    const { code, out } = await runCli(['--leader']);
    assert.equal(code, 0, out);
    assert.ok(out.includes('★ Lead already online elsewhere'), out);
    assert.ok(out.includes('  • Dev already online elsewhere'), out);
  });

  await ok('`autodev office --leader` with an existing leader → kept, ★ on it, no POST', async () => {
    reset({ office: { leaderAgentId: 'a1' } });
    const { code, out } = await runCli(['--leader']);
    assert.equal(code, 0, out);
    assert.equal(state.ensureCalls.length, 0, out);
    assert.ok(out.includes('★ Dev already leads this office — kept.'), out);
    assert.ok(out.includes('★ Dev already online elsewhere'), out);
  });

  fs.rmSync(TMP, { recursive: true, force: true });
} finally {
  server.close();
}

console.log(`officeLeader smoke: ${pass} passed`);
