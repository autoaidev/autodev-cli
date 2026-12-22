// Smoke test for the outbound secrets anonymizer (src/core/redactSecrets.ts).
// Run after `npm run build` (imports the compiled JS from out/).
//
// NOTE: the fake test credentials are assembled from string FRAGMENTS at
// runtime (never written as one contiguous literal) so this test file itself
// does not trip GitHub push-protection / secret scanners.
import fs from 'node:fs';
import { redactSecrets, redactDeep, redactThenTruncate } from '../out/core/redactSecrets.js';

let failures = 0;
const ok = (cond, msg) => { if (!cond) { failures++; console.error('  ✗ ' + msg); } else { console.log('  ✓ ' + msg); } };

// Fabricated (non-real) secrets, split so no whole token appears in source.
const ANTHROPIC = 'sk-' + 'ant-' + 'abc123def456ghi789jkl';
const GH_TOKEN  = 'gh' + 'p_' + '0123456789abcdef0123456789abcdef0123';
const BEARER    = 'abcdefghij0123456789KLMNOP';
const AWS_ID    = 'AK' + 'IA' + 'IOSFODNN7EXAMPLE';
// A realistic JWT shape (three base64url segments). The reference shorthand
// used literal "…." dots which don't match a real JWT; a real JWT uses single
// dots between segments.
const JWT = 'eyJ' + 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9' + '.eyJ' + 'zdWIiOiIxMjM0NTY3ODkwIn0' + '.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
const ENV_SECRET = 'wJalrXUtnFEMIabcdef1234567890';
const AGT = 'ag' + 't_' + 'ABCDEFGH12345678';

const blob = [
  ANTHROPIC,
  GH_TOKEN,
  'Authorization: Bearer ' + BEARER,
  AWS_ID,
  JWT,
  '{"api_token":"supersecret_value_1234567"}',
  'AWS_SECRET_ACCESS_KEY=' + ENV_SECRET,
  AGT,
  'The quick brown fox jumps over the lazy dog.',
].join('\n');

const red = redactSecrets(blob);
console.log('--- redacted blob ---\n' + red + '\n---------------------');

// Each raw secret must be gone.
ok(!red.includes(ANTHROPIC), 'anthropic key redacted');
ok(red.includes('sk-ant-REDACTED'), 'anthropic replacement present');
ok(!red.includes(GH_TOKEN), 'github token redacted');
ok(red.includes('gh_REDACTED'), 'github replacement present');
ok(!red.includes(BEARER), 'bearer credential redacted');
ok(red.includes('Bearer REDACTED_BEARER'), 'bearer prefix kept, value redacted');
ok(!red.includes(AWS_ID), 'aws access key redacted');
ok(red.includes('AKIA_REDACTED'), 'aws replacement present');
ok(!red.includes(JWT), 'jwt redacted');
ok(red.includes('eyJ.REDACTED.JWT'), 'jwt replacement present');
ok(!red.includes('supersecret_value_1234567'), 'json api_token value redacted');
ok(red.includes('"api_token":"REDACTED"'), 'json token key+structure preserved');
ok(!red.includes(ENV_SECRET), 'env-var secret value redacted');
ok(red.includes('AWS_SECRET_ACCESS_KEY=REDACTED'), 'env-var name+structure preserved');
// Bare names (nothing before TOKEN/SECRET/API_KEY/PASSWORD) must match too.
for (const name of ['API_KEY', 'TOKEN', 'PASSWORD', 'SECRET', 'APIKEY', 'MY_API_KEY']) {
  const line = `${name}=${ENV_SECRET}`;
  const once = redactSecrets(line);
  ok(once === `${name}=REDACTED`, `bare/containing ${name} redacted`);
  ok(!once.includes(ENV_SECRET), `${name} value gone`);
  ok(redactSecrets(once) === once, `${name} redaction is idempotent`);
}
ok(redactSecrets('export API_KEY=' + ENV_SECRET) === 'export API_KEY=REDACTED', 'export API_KEY= redacted');
ok(redactSecrets('API_KEY = "' + ENV_SECRET + '"') === 'API_KEY = "REDACTED"', 'quoted API_KEY value redacted, quotes kept');
ok(redactSecrets('API_KEY=short') === 'API_KEY=short', 'short bare API_KEY value kept');
ok(redactSecrets('NOTE=' + ENV_SECRET) === 'NOTE=' + ENV_SECRET, 'unrelated KEY= assignment kept');
ok(redactSecrets('MY_KEY=' + ENV_SECRET) === 'MY_KEY=' + ENV_SECRET, 'a name that merely ends in KEY is kept');
ok(!red.includes(AGT), 'agent api_key redacted');
ok(red.includes('agt_REDACTED'), 'agent-key replacement present');

// Normal content must survive verbatim.
ok(red.includes('The quick brown fox jumps over the lazy dog.'), 'normal sentence intact');

// A few extra credential shapes (also fragment-assembled).
ok(redactSecrets('use ' + 'pa' + 't_' + 'ABCDEF1234567890zz here').includes('pat_REDACTED'), 'pat_ token redacted');
ok(redactSecrets('gith' + 'ub_pat_' + '11ABCDEFG0abcdefghij1234567890').includes('github_pat_REDACTED'), 'github_pat redacted');
ok(redactSecrets('key ' + 'AI' + 'za' + 'SyA1234567890abcdefghijklmnopqrstuvwx done').includes('AIza_REDACTED'), 'google api key redacted');
ok(redactSecrets('xo' + 'xb-' + '1234567890-abcdefghijklmnop done').includes('xoxX-REDACTED'), 'slack token redacted');
ok(redactSecrets('pk' + '_live_' + '0123456789abcdefghijABCD done').includes('stripe_REDACTED'), 'stripe key redacted');

// redactDeep: structure + keys intact, only string LEAVES redacted.
const nested = { tool_input: { command: 'export TOKEN=' + GH_TOKEN }, count: 7, ok: true, nada: null };
const deep = redactDeep(nested);
ok(deep.tool_input.command.includes('gh_REDACTED'), 'redactDeep redacts nested string leaf');
ok(!deep.tool_input.command.includes(GH_TOKEN), 'redactDeep removed the raw token');
ok(Object.prototype.hasOwnProperty.call(deep.tool_input, 'command'), 'redactDeep keeps object keys');
ok(deep.count === 7 && deep.ok === true && deep.nada === null, 'redactDeep leaves non-string leaves untouched');
ok(nested.tool_input.command.includes(GH_TOKEN), 'redactDeep did NOT mutate the input');

// Arrays walked too.
const arr = redactDeep(['plain text', { pw: '{"password":"hunter2000000000"}' }]);
ok(arr[0] === 'plain text', 'redactDeep leaves plain array string');
ok(arr[1].pw.includes('"password":"REDACTED"'), 'redactDeep walks array->object->string');

// Date / URL (and anything else with toJSON) must not collapse to {}.
const when = new Date('2020-01-02T03:04:05.000Z');
const link = new URL('https://example.com/a/b');
const secretLink = new URL('https://example.com/' + GH_TOKEN);
const userinfo = new URL('https://user:' + 'supersecretvalue' + '@example.com/a?token=' + 'anothersecretvalue1');
const deepObj = redactDeep({ when, link, secretLink, userinfo, note: 'see ' + GH_TOKEN, n: 3 });
ok(JSON.stringify(deepObj.when) !== '{}' && JSON.stringify(deepObj.when) === JSON.stringify(when.toISOString()), 'redactDeep keeps a Date (ISO via toJSON)');
ok(JSON.stringify(deepObj.link) === JSON.stringify(link.href), 'redactDeep keeps a URL href');
ok(!JSON.stringify(deepObj.secretLink).includes(GH_TOKEN), 'redactDeep redacts a secret inside a URL');
ok(!String(deepObj.userinfo).includes('supersecretvalue') && !String(deepObj.userinfo).includes('anothersecretvalue1'), 'URL userinfo and secret query are masked');
ok(String(deepObj.userinfo).includes('https://user:***@example.com/a'), 'URL host survives');
ok(deepObj.note.includes('gh_REDACTED') && deepObj.n === 3, 'sibling fields still redact');
ok(nested.tool_input.command.includes(GH_TOKEN), 'Date walk did not mutate earlier input');
const box = new Map([['k', GH_TOKEN]]);
ok(redactDeep({ box }).box === box, 'a non-plain object without toJSON stays intact');
class SecretBox { constructor() { this.token = GH_TOKEN; this.n = 1; } }
const boxed = new SecretBox();
const deepBox = redactDeep({ boxed });
ok(deepBox.boxed !== boxed && String(deepBox.boxed.token).includes('gh_REDACTED') && !String(deepBox.boxed.token).includes(GH_TOKEN), 'enumerable class fields are redacted');
ok(boxed.token === GH_TOKEN, 'class instance input is not mutated');
const buf = Buffer.from('prefix ' + GH_TOKEN + ' suffix');
const deepBuf = redactDeep({ buf });
ok(typeof deepBuf.buf === 'string' && deepBuf.buf.includes('gh_REDACTED') && !deepBuf.buf.includes(GH_TOKEN), 'Buffer text is redacted, not emitted as bytes');
ok(!JSON.stringify(deepBuf).includes('"data"'), 'Buffer toJSON byte array is not published');

// Truncate AFTER redacting. Cutting first leaks the tail of a token and the
// body of a PEM block whose BEGIN line fell on the other side of the cut.
const pemHeader = '-----BEGIN RSA PRIVATE KEY-----\n';
const pemLine = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo';
let pemBody = '';
while ((pemHeader + pemBody + '\n-----END RSA PRIVATE KEY-----').length < 4000 + pemHeader.length) { pemBody += pemLine + '\n'; }
const pem = pemHeader + pemBody + '-----END RSA PRIVATE KEY-----';
const pemText = 'p'.repeat(250) + pem;
const pemCut = pemText.length - (pemText.indexOf(pem) + pemHeader.length);
const rawPemTail = pemText.slice(-pemCut);
ok(!rawPemTail.includes('BEGIN') && rawPemTail.includes(pemLine), 'precondition: the cut drops the PEM header and keeps body lines');
ok(redactSecrets(rawPemTail).includes(pemLine), 'slice-then-redact leaks PEM body lines');
const pemOut = redactThenTruncate(pemText, pemCut, 'tail');
ok(!pemOut.includes(pemLine), 'PEM body cut at the boundary does not survive');
ok(pemOut.includes('-----REDACTED_PRIVATE_KEY-----'), 'PEM is redacted before the tail is kept');
ok(redactThenTruncate(pemOut, pemCut, 'tail') === pemOut, 'tail truncation is idempotent');

const token = 'ghp_' + 'AbcdEfGhijkLmnopQrstUvwxYz012345';
const cap = 1500;
const tokenText = 'h'.repeat(cap - 10) + token + 'tail-prose';
const rawHead = tokenText.slice(0, cap);
ok(rawHead.includes('ghp_') && !rawHead.includes(token), 'precondition: head cut splits the token');
ok(redactSecrets(rawHead).includes('ghp_'), 'slice-then-redact leaves the unmatched ghp_ prefix');
const tokenOut = redactThenTruncate(tokenText, cap, 'head');
ok(!tokenOut.includes(token.slice(4)), 'a token cut mid-way leaves no secret suffix');
ok(!tokenOut.includes('ghp_'), 'a token cut mid-way leaves no ghp_ prefix');
ok(tokenOut.includes('gh_RED'), 'the cut keeps the redacted marker, not the raw token');
ok(redactThenTruncate('short ' + token, 10_000).includes('gh_REDACTED'), 'a token that fits is still redacted');
ok(!redactThenTruncate('short ' + token, 10_000).includes(token), 'fitted token value is gone');

// The four result paths must redact before they cut (a raw slice first leaks).
const loopSrc = fs.readFileSync(new URL('../src/taskLoop.ts', import.meta.url), 'utf8');
const operateSrc = fs.readFileSync(new URL('../src/commands/mcpOperate.ts', import.meta.url), 'utf8');
ok(loopSrc.includes("redactThenTruncate(clean, 4000, 'tail')"), 'task stdout redacts before the 4000 tail cut');
ok(!loopSrc.includes('clean.slice(-4000)'), 'task stdout no longer slices the raw tail');
ok(loopSrc.includes('redactThenTruncate(taskOutput, 1800)'), 'Discord redacts before the 1800 cut');
ok(!loopSrc.includes('taskOutput.slice(0, 1800)'), 'Discord no longer slices raw task output');
ok(operateSrc.includes("redactThenTruncate(result || 'Done.', 1500)"), 'complete_task redacts before the 1500 cut');
ok(operateSrc.includes('redactThenTruncate(reply, 1000)'), 'send_message redacts before the 1000 cut');
ok(!operateSrc.includes(".slice(0, 1500)") && !operateSrc.includes('.slice(0, 1000)'), 'office replies are not sliced before redaction');
ok((loopSrc.match(/redactThenTruncate\(err\.rawMessage, 300\)/g) || []).length === 4, 'auth/rate/context errors redact before the 300 cut');
ok(!loopSrc.includes('rawMessage.slice(0, 300)'), 'those error texts are not sliced raw');
ok(loopSrc.includes('const redacted = redactSecrets(first)'), 'Discord task title redacts before the 200 cut');
ok(!loopSrc.includes('first.slice(0, 197)'), 'Discord task title does not slice the raw line');

if (failures) { console.error(`\nredactSecrets smoke: ${failures} FAILED`); process.exit(1); }
console.log('\nredactSecrets smoke: ALL PASS');
