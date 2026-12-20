// Sign-in started from the office (core/providerLogin.ts): output parsing, the fixed
// command per platform, and whole logins against FAKE grok / claude programs in a
// throwaway HOME. Never runs a real login.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'signin-'));
process.env.HOME = HOME; process.env.USERPROFILE = HOME;
delete process.env.GROK_HOME; delete process.env.GROK_BIN; delete process.env.CLAUDE_CONFIG_DIR;
const BIN = path.join(HOME, 'bin');
fs.mkdirSync(BIN, { recursive: true });
process.env.PATH = `${BIN}${path.delimiter}${process.env.PATH}`;

const require = createRequire(import.meta.url);
const L = require('../out/core/providerLogin.js');
const { isPidAlive } = require('../out/core/killProcessTree.js');
let n = 0;
const ok = async (name, fn) => { await fn(); n++; console.log(`  ✓ ${name}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, what, ms = 15000) => { const t = Date.now(); for (;;) { const v = f(); if (v) { return v; } if (Date.now() - t > ms) { throw new Error(`timeout: ${what}`); } await sleep(20); } };

const GROK_OUT = '\nTo sign in, open this URL in your browser:\n\n  https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH\n\nConfirm this code in your browser:\n\n  ABCD-EFGH\n\n\x1b[90mOnly continue with a code you requested. Don\'t share it with anyone.\x1b[0m\n\nWaiting for authorization...\n';

await ok('reads the link and code grok 1.0.116 prints', () => {
  assert.deepEqual(L.parseLoginOutput('grok', GROK_OUT), { url: 'https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH', userCode: 'ABCD-EFGH' });
});
await ok('reads claude\'s link, also inside a terminal hyperlink', () => {
  const url = 'https://claude.ai/oauth/authorize?code=true&state=x';
  assert.equal(L.parseLoginOutput('claude', `Opening browser to sign in…\nIf the browser didn't open, visit:\n${url}\nPaste code here if prompted > `).url, url);
  assert.equal(L.parseLoginOutput('claude', `\x1b]8;;${url}\x07${url}\x1b]8;;\x07\n`).url, url);
});
await ok('a link cut off by the chunk boundary is not used yet', () => {
  assert.equal(L.parseLoginOutput('grok', 'open\n  https://accounts.x.ai/oauth2/dev').url, undefined);
});
await ok('only https links on the provider\'s own hosts', () => {
  for (const bad of ['http://accounts.x.ai/', 'https://x.ai.evil.com/', 'https://evilx.ai/', 'https://u:p@x.ai/', 'https://x.ai:8443/', 'https://claude.ai/']) {
    assert.equal(L.providerUrl('grok', bad), undefined, bad);
  }
  assert.ok(L.providerUrl('claude', 'https://platform.claude.com/oauth'));
});
await ok('failure text: the command\'s own words, without links or what was pasted', () => {
  assert.equal(L.failureMessage('claude', "x\nCouldn't log in: That code wasn't accepted."), "Couldn't log in: That code wasn't accepted.");
  assert.ok(!L.failureMessage('claude', 'Bad code SECRETCODE1 given', ['SECRETCODE1']).includes('SECRET'));
  assert.ok(!L.failureMessage('grok', GROK_OUT).includes('ABCD'));
});
await ok('fixed command, never a shell; npm shims on Windows are resolved', () => {
  const g = L.loginCommand('grok', { platform: 'linux', env: { PATH: '' }, detect: () => '/opt/grok', exists: () => false });
  assert.deepEqual([g.command, g.args, g.env.BROWSER], ['/opt/grok', ['login', '--device-auth'], 'true']);
  const npm = 'C:\\npm\\claude.cmd';
  const exe = 'C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
  assert.deepEqual(L.loginCommand('claude', { platform: 'win32', env: {}, detect: () => npm, exists: (p) => p === exe }).command, exe);
  const js = L.loginCommand('claude', { platform: 'win32', env: {}, detect: () => npm, exists: (p) => p.endsWith('cli.js') });
  assert.equal(js.command, process.execPath); assert.ok(js.args[0].endsWith('cli.js')); assert.deepEqual(js.args.slice(1), ['auth', 'login']);
  assert.equal(L.loginCommand('claude', { platform: 'win32', env: {}, detect: () => npm, exists: () => false }), null);
  assert.equal(L.loginCommand('claude', { env: {}, detect: () => null }), null);
});

if (process.platform !== 'win32') {
  // grok: prints, waits for the file `approve` / `deny`, then writes its login like the real one.
  fs.writeFileSync(path.join(BIN, 'grok'), `#!${process.execPath}
const fs=require('fs'),H=process.env.HOME;
fs.appendFileSync(H+'/grok.calls',JSON.stringify({argv:process.argv.slice(2),pid:process.pid})+'\\n');
process.stderr.write(${JSON.stringify(GROK_OUT)});
setInterval(()=>{ if(fs.existsSync(H+'/deny')){fs.rmSync(H+'/deny');console.error('Error: the request was denied');process.exit(1);}
 if(fs.existsSync(H+'/approve')){fs.rmSync(H+'/approve');fs.mkdirSync(H+'/.grok',{recursive:true});fs.writeFileSync(H+'/.grok/auth.json',JSON.stringify({a:{key:'tok-123456789',refresh_token:'r'}}));process.exit(0);} },30);
`, { mode: 0o755 });
  fs.writeFileSync(path.join(BIN, 'claude'), `#!${process.execPath}
const fs=require('fs'),H=process.env.HOME;
process.stdout.write("Opening browser to sign in…\\nIf the browser didn't open, visit:\\nhttps://claude.ai/oauth/authorize?x=1\\nPaste code here if prompted > ");
let b='';process.stdin.on('data',d=>{b+=d;if(!b.includes('\\n'))return;
 if(b.trim()==='goodcode#state1'){fs.mkdirSync(H+'/.claude',{recursive:true});fs.writeFileSync(H+'/.claude/.credentials.json',JSON.stringify({claudeAiOauth:{accessToken:'t0k'}}));console.log('Login successful.');process.exit(0);}
 console.error("Couldn't log in: That code wasn't accepted: "+b.trim());process.exit(1);});
`, { mode: 0o755 });

  const client = () => { const c = { frames: [], logs: [], signedIn: [] }; c.it = new L.ProviderLoginClient({ send: (f) => c.frames.push(f), log: (m) => c.logs.push(m), onSignedIn: (f) => c.signedIn.push(f) }); c.last = () => c.frames.at(-1); return c; };
  const calls = () => { try { return fs.readFileSync(path.join(HOME, 'grok.calls'), 'utf8').trim().split('\n').map(JSON.parse); } catch { return []; } };
  const frame = (action, requestId, provider, more = {}) => ({ type: 'provider_login', action, requestId, provider, ...more });

  await ok('grok: link + code, approved, done; a second request joins; nothing sensitive is logged', async () => {
    const a = client(), b = client();
    a.it.handle(frame('start', 'r1', 'grok'));
    await until(() => a.last()?.state === 'waiting', 'waiting');
    b.it.handle(frame('start', 'r2', 'grok'));
    assert.equal(b.last().state, 'waiting'); assert.equal(b.last().userCode, 'ABCD-EFGH'); assert.equal(b.last().requestId, 'r2');
    assert.equal(calls().length, 1); assert.deepEqual(calls()[0].argv, ['login', '--device-auth']);
    if (process.getuid) { assert.equal(fs.statSync(path.join(HOME, '.autodev', 'sign-in-grok.json')).mode & 0o777, 0o600); }
    fs.writeFileSync(path.join(HOME, 'approve'), '');
    await until(() => a.last().state === 'done' && b.last().state === 'done', 'done');
    assert.deepEqual([a.signedIn, b.signedIn], [['grok'], ['grok']]);
    assert.ok(!fs.existsSync(path.join(HOME, '.autodev', 'sign-in-grok.json')));
    const said = JSON.stringify([a.logs, a.frames, b.logs, b.frames]);
    assert.ok(!said.includes('tok-123')); assert.ok(!JSON.stringify(a.logs).includes('ABCD')); assert.ok(!JSON.stringify(a.logs).includes('https'));
  });
  await ok('grok: denied → failed with its own words; a retry starts over', async () => {
    const a = client();
    a.it.handle(frame('start', 'r3', 'grok'));
    await until(() => a.last().state === 'waiting', 'waiting');
    fs.writeFileSync(path.join(HOME, 'deny'), '');
    await until(() => a.last().state === 'failed', 'failed');
    assert.match(a.last().message, /denied/); assert.deepEqual(a.signedIn, []);
  });
  await ok('cancel and stop kill the command; a joined request survives the other\'s cancel', async () => {
    const a = client(), b = client();
    a.it.handle(frame('start', 'r4', 'grok'));
    await until(() => a.last().state === 'waiting', 'waiting');
    b.it.handle(frame('start', 'r5', 'grok'));
    const pid = calls().at(-1).pid;
    a.it.handle(frame('cancel', 'r4', 'grok'));
    assert.equal(a.last().state, 'cancelled'); assert.ok(isPidAlive(pid));
    b.it.handle(frame('cancel', 'someone-elses', 'grok')); assert.ok(isPidAlive(pid));
    b.it.stop();
    await until(() => !isPidAlive(pid), 'killed');
  });
  await ok('a sign-in nobody finishes ends by itself', async () => {
    process.env.AUTODEV_LOGIN_TIMEOUT_MS = '400';
    const a = client();
    a.it.handle(frame('start', 'r6', 'grok'));
    await until(() => a.last().state === 'failed', 'expired');
    assert.match(a.last().message, /expired/);
    delete process.env.AUTODEV_LOGIN_TIMEOUT_MS;
    await until(() => !isPidAlive(calls().at(-1).pid), 'killed');
  });
  await ok('claude: a wrong code fails without echoing it, the right one signs in', async () => {
    const a = client();
    a.it.handle(frame('start', 'c1', 'claude'));
    await until(() => a.last().state === 'waiting', 'waiting');
    assert.equal(a.last().mode, 'paste'); assert.equal(a.last().userCode, undefined);
    a.it.handle(frame('code', 'c1', 'claude', { code: 'two words' })); assert.equal(a.last().state, 'waiting');
    a.it.handle(frame('code', 'c1', 'claude', { code: 'wrongcode#state1' }));
    await until(() => a.last().state === 'failed', 'failed');
    assert.match(a.last().message, /wasn't accepted/); assert.ok(!JSON.stringify([a.frames, a.logs]).includes('wrongcode'));
    a.it.handle(frame('start', 'c2', 'claude'));
    await until(() => a.last().requestId === 'c2' && a.last().state === 'waiting', 'waiting again');
    a.it.handle(frame('code', 'c2', 'claude', { code: 'goodcode#state1' }));
    await until(() => a.last().state === 'done', 'done'); assert.deepEqual(a.signedIn, ['claude']);
    assert.ok(!JSON.stringify([a.frames, a.logs]).includes('t0k'));
  });
  await ok('another process of the same user is signing in: its device code is shown here too', async () => {
    const child = spawn(process.execPath, ['-e', `const L=require(${JSON.stringify(path.resolve('out/core/providerLogin.js'))});new L.ProviderLoginClient({send:f=>console.log(f.state),log(){}}).handle({action:'start',requestId:'x1',provider:'grok'});setInterval(()=>{},1000)`], { env: process.env, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = ''; child.stdout.on('data', (d) => { out += d; });
    await until(() => out.includes('waiting'), 'other process waiting');
    const before = calls().length, a = client();
    a.it.handle(frame('start', 'r7', 'grok'));
    await until(() => a.last().state === 'waiting', 'joined');
    assert.equal(calls().length, before);
    fs.writeFileSync(path.join(HOME, 'approve'), '');
    await until(() => a.last().state === 'done', 'done there, done here');
    child.kill('SIGKILL');
  });
  await ok('check: only a login written after the mark counts; unknown providers fail clearly', () => {
    const a = client();
    a.it.handle(frame('check', 'k1', 'grok', { since: new Date(Date.now() - 60_000).toISOString() })); assert.equal(a.last().state, 'signed_in');
    a.it.handle(frame('check', 'k2', 'grok', { since: new Date(Date.now() + 60_000).toISOString() })); assert.equal(a.last().state, 'signed_out');
    fs.writeFileSync(path.join(HOME, '.grok', 'auth.json'), '{}');
    a.it.handle(frame('check', 'k3', 'grok', { since: '2020-01-01T00:00:00Z' })); assert.equal(a.last().state, 'signed_out');
    a.it.handle(frame('start', 'o1', 'opencode')); assert.equal(a.last().state, 'failed');
    a.it.handle({ action: 'signed_in', provider: 'grok' }); assert.deepEqual(a.signedIn, ['grok']);
  });
}
fs.rmSync(HOME, { recursive: true, force: true });
console.log(`providerLogin: ${n} checks passed`);
process.exit(0);
