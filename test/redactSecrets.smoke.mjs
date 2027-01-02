// Smoke test for the outbound secrets anonymizer (src/core/redactSecrets.ts).
// Run after `npm run build` (imports the compiled JS from out/).
//
// NOTE: the fake test credentials are assembled from string FRAGMENTS at
// runtime (never written as one contiguous literal) so this test file itself
// does not trip GitHub push-protection / secret scanners.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeTmp, removeTmp } from './_tmp.mjs';
import { redactSecrets, redactDeep, redactThenTruncate, redactUrl, redactUrlCredentials, URL_CREDENTIAL_MARKER } from '../out/core/redactSecrets.js';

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
ok(String(deepObj.userinfo).includes('https://' + URL_CREDENTIAL_MARKER + 'example.com/a'), 'URL host survives and the whole userinfo is one marker');
ok(!String(deepObj.userinfo).includes('user:'), 'URL user name is not kept');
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

// ── URL credentials (shared by redactSecrets and redactUrl) ────────────────
const M = URL_CREDENTIAL_MARKER;
const eq = (got, exp, msg) => {
  ok(got === exp, got === exp ? msg : `${msg}\n      got: ${JSON.stringify(got)}\n      exp: ${JSON.stringify(exp)}`);
};
const PW = 's3cret-value';
const TOK16 = '0123456789abcdef'; // 16 chars, not a real token
const TOK15 = '0123456789abcde';

eq(redactUrlCredentials(`https://user:${PW}@example.com/a`), `https://${M}example.com/a`, 'user:password replaced whole');
eq(redactSecrets(`https://user:${PW}@example.com/a`), `https://${M}example.com/a`, 'redactSecrets uses the same marker');
eq(redactUrl(`https://user:${PW}@example.com/a`), `https://${M}example.com/a`, 'redactUrl uses the same marker');
ok(!redactSecrets(`see https://user:${PW}@example.com/a`).includes(PW), 'password gone from outbound text');
ok(!redactSecrets(`see https://user:${PW}@example.com/a`).includes('user:'), 'user name gone from outbound text');
eq(redactUrlCredentials(redactUrlCredentials(`https://user:${PW}@example.com/a`)), `https://${M}example.com/a`, 'url redaction is idempotent');

// Password that itself contains `@` — the separator is the last `@` before a host.
eq(redactUrlCredentials(`https://user:p@ss@example.com/x`), `https://${M}example.com/x`, 'password @ uses the last @ before the host');
eq(redactUrlCredentials(`https://user:p@ss@w@rd@example.com:8443/x`), `https://${M}example.com:8443/x`, 'several @ in the password, host and port kept');
eq(redactSecrets(`https://user:p@ss@example.com`), `https://${M}example.com`, 'redactSecrets does not leak the password tail after @');
ok(!redactUrl(`https://user:p@ss@example.com/p?page=2`).includes('p@ss') && redactUrl(`https://user:p@ss@example.com/p?page=2`).includes('page=2'), 'redactUrl drops the @ tail and keeps the query');

// Lone long token as the user name. Shorter names stay (git, a public login).
eq(redactUrlCredentials(`https://${TOK16}@example.com/repo`), `https://${M}example.com/repo`, '16-char token username redacted');
eq(redactUrlCredentials(`https://${TOK15}@example.com/repo`), `https://${TOK15}@example.com/repo`, '15-char username kept');
eq(redactUrlCredentials('https://git@github.com/owner/repo.git'), 'https://git@github.com/owner/repo.git', 'short git username kept');
eq(redactUrlCredentials('ssh://git@github.com/owner/repo.git'), 'ssh://git@github.com/owner/repo.git', 'ssh git username kept');

// JSON-escaped slashes, any number of backslashes, and percent-encoding.
eq(redactUrlCredentials('https:\\/\\/user:' + PW + '@example.com\\/a'), 'https:\\/\\/' + M + 'example.com\\/a', 'JSON-escaped slashes');
eq(redactUrlCredentials('https:\\\\/\\\\/user:' + PW + '@example.com'), 'https:\\\\/\\\\/' + M + 'example.com', 'two backslashes before each slash');
eq(redactUrlCredentials('https:\\\\\\/\\\\\\/user:' + PW + '@example.com'), 'https:\\\\\\/\\\\\\/' + M + 'example.com', 'three backslashes before each slash');
eq(redactUrlCredentials('https:%2F%2Fuser:' + PW + '@example.com/a'), 'https:%2F%2F' + M + 'example.com/a', 'percent-encoded scheme slashes');
eq(redactUrlCredentials('https%3A%2F%2Fuser%3A' + PW + '%40example.com%2Fa'), 'https%3A%2F%2F' + M + 'example.com%2Fa', 'fully percent-encoded URL');
eq(redactUrlCredentials('https://user:p%40ss@example.com/a'), 'https://' + M + 'example.com/a', 'percent-encoded @ inside the password');
eq(redactUrlCredentials('https://user:' + PW + '%40example.com/a'), 'https://' + M + 'example.com/a', 'percent-encoded separator @');
eq(redactUrlCredentials(`HTTPS://User:${PW}@Example.COM/A`), `HTTPS://${M}Example.COM/A`, 'scheme and host case preserved');

// IPv6 host and port. 2001:db8::/32 is the documentation prefix.
eq(redactUrlCredentials(`https://user:${PW}@[2001:db8::1]/a`), `https://${M}[2001:db8::1]/a`, 'IPv6 host');
eq(redactUrlCredentials(`https://user:p@ss@[2001:db8::1]:443/a`), `https://${M}[2001:db8::1]:443/a`, 'password @ before an IPv6 host and port');
eq(redactUrlCredentials(`https://user:${PW}@localhost:65535/a`), `https://${M}localhost:65535/a`, 'host and port');
eq(redactUrlCredentials(`https://user:${PW}@example.com./a`), `https://${M}example.com./a`, 'trailing-dot host');
eq(redactUrlCredentials(`https://user:${PW}@db_primary.example/a`), `https://${M}db_primary.example/a`, 'underscore in the host');
eq(redactUrlCredentials(`https://user:${PW}@example.com%2Fmy_file`), `https://${M}example.com%2Fmy_file`, 'percent-encoded slash ends the host');
eq(redactUrl(`https://user:${PW}@example.com%3Ftoken=${PW}`), `https://${M}example.com%3Ftoken=***`, 'percent-encoded question mark ends the host and masks the token');
eq(redactUrlCredentials('https://user:pa\\ss@example.com/a'), `https://${M}example.com/a`, 'a backslash in the password does not end the authority');
eq(redactUrlCredentials('https:\\/\\/user:' + PW + '@example.com\\",\\"e\\":\\"x:y@example.org'), 'https:\\/\\/' + M + 'example.com\\",\\"e\\":\\"x:y@example.org', 'a JSON-escaped quote ends the URL');
eq(redactUrlCredentials('https:\\/\\/x\\nuser:' + PW + '@example.com'), 'https:\\/\\/x\\nuser:' + PW + '@example.com', 'a JSON-escaped newline ends the userinfo');

// Quotes end a part, so a URL inside JSON or a quoted string never reaches the next field.
eq(redactUrlCredentials(`"https://user:${PW}@example.com/a"`), `"https://${M}example.com/a"`, 'double quote ends the URL');
eq(redactUrlCredentials(`'https://user:${PW}@example.com/a'`), `'https://${M}example.com/a'`, 'single quote ends the URL');
const twoFields = '{"url":"https://example.com","note":"bob:' + PW + '@example.org"}';
eq(redactSecrets(twoFields), twoFields, 'a URL without userinfo does not swallow the next JSON field');
const nestedJson = '{"a":{"u":"https://x"},"v":"a:' + PW + '@example.com"}';
eq(redactSecrets(nestedJson), nestedJson, 'JSON structure after a URL is kept');
const quotedPair = "url='https://x' other='a:" + PW + "@example.com'";
eq(redactSecrets(quotedPair), quotedPair, 'a single-quoted URL does not swallow the next quoted value');
const obj = { a: 'see https://example.com/x', b: `mail https://user:${PW}@example.com/y`, c: { d: 'https://h', e: `k:${PW}@example.org` } };
const round = JSON.parse(redactSecrets(JSON.stringify(obj)));
eq(JSON.stringify(Object.keys(round)), '["a","b","c"]', 'redacting JSON text keeps every key');
eq(round.b, `mail https://${M}example.com/y`, 'the credential URL inside JSON text is redacted');
eq(round.c.e, obj.c.e, 'a schemeless value in a later field stays');
const inner = JSON.stringify({ text: JSON.stringify({ u: `https://user:${PW}@example.com`, n: 'https://x', m: `a:${PW}@example.org` }) });
const innerOut = JSON.parse(JSON.parse(redactSecrets(inner)).text);
ok(innerOut.u === `https://${M}example.com` && innerOut.n === 'https://x' && innerOut.m === `a:${PW}@example.org`, 'JSON text inside a JSON string keeps its fields');
eq(redactSecrets('{"u":"https:\\/\\/user:p@ss@example.com\\/a"}'), '{"u":"https:\\/\\/' + M + 'example.com\\/a"}', 'JSON string with an @ in the password');
eq(redactSecrets('{"u":"https://user:' + PW + '@example.com","e":"a@b.com"}'), '{"u":"https://' + M + 'example.com","e":"a@b.com"}', 'a later email is not swallowed when the URL has no path');

// Left alone: no scheme, scp-style git, @ in the path or query, ordinary URLs.
const bare = `user:${PW}@example.com`;
eq(redactUrlCredentials(bare), bare, 'bare user:pass@host without a scheme stays');
eq(redactSecrets(bare), bare, 'redactSecrets leaves a schemeless user:pass@host');
const image = 'registry.example.com/team/image:tag@sha256:0123456789abcdef';
eq(redactUrlCredentials(image), image, 'image:tag@sha256 digest stays');
const scp = 'git@github.com:owner/repo.git';
eq(redactUrlCredentials(scp), scp, 'git@github.com:owner/repo stays');
eq(redactSecrets(scp), scp, 'redactSecrets does not mangle a git scp URL');
eq(redactUrlCredentials('https://example.com/foo@bar'), 'https://example.com/foo@bar', '@ in the path stays');
eq(redactUrlCredentials('https://example.com/search?q=person@example.com'), 'https://example.com/search?q=person@example.com', '@ in the query stays');
eq(redactUrlCredentials('https://github.com/foo@bar/baz'), 'https://github.com/foo@bar/baz', '@ inside a github path stays');
eq(redactUrl('https://example.com/search?q=person@example.com&page=2'), 'https://example.com/search?q=person@example.com&page=2', 'redactUrl leaves an @ in the query');
const plain = 'https://example.com/a/b?page=2';
eq(redactUrlCredentials(plain), plain, 'URL without userinfo stays');
eq(redactUrl(`wss://office.example.test/ws?token=${PW}&endpoint=my-agent`), `wss://office.example.test/ws?token=***&endpoint=my-agent`, 'secret query param still masked');
eq(redactUrl(`https://${M}example.com/p?api_key=${PW}&page=2`), `https://${M}example.com/p?api_key=***&page=2`, 'query masking still runs after userinfo redaction');

// Two URLs in one line, and a git+https package spec.
const line = `clone https://user:${PW}@example.com/a then https://${TOK16}@cdn.example.com/b`;
eq(redactSecrets(line), `clone https://${M}example.com/a then https://${M}cdn.example.com/b`, 'every URL in the line');
eq(redactUrlCredentials(`git+https://oauth2:${PW}@gitlab.example.com/org/srv.git`), `git+https://${M}gitlab.example.com/org/srv.git`, 'git+https userinfo');
eq(redactUrlCredentials(`autodev-cli@git+https://u:${PW}@github.com/x/y.git`), `autodev-cli@git+https://${M}github.com/x/y.git`, 'package spec keeps the leading name@');

// Redact before truncating: a cut through the password must not keep a tail.
const url = `https://user:${PW}@example.com/path`;
const pad = '.'.repeat(40);
const packed = pad + url + ' tail';
const cutAt = pad.length + 'https://user:'.length + 3;
const rawCut = packed.slice(0, cutAt);
ok(rawCut.includes('user:') && rawCut.includes(PW.slice(0, 3)) && !rawCut.includes('@example.com'), 'precondition: the cut splits the password and keeps the user name');
const truncated = redactThenTruncate(packed, cutAt, 'head');
ok(!truncated.includes(PW) && !truncated.includes(PW.slice(0, 3)), 'truncate-after-redact drops the password, including the piece the cut would have kept');
ok(!truncated.includes('user:'), 'truncate-after-redact drops the user name');
ok(truncated.includes(M), 'the marker survives the cut');

// Linear time: a long run of `@` and of almost-URLs must finish quickly.
const t0 = Date.now();
const crafted = 'https://user:' + 'a@'.repeat(100_000) + '!nohost';
const craftedOut = redactUrlCredentials(crafted);
const manyQuotes = 'https://"' + 'a'.repeat(200_000);
redactUrlCredentials(manyQuotes);
redactSecrets('x'.repeat(200_000));
redactUrlCredentials('@'.repeat(200_000));
redactUrlCredentials(('https:\\'.repeat(40_000)));
redactUrlCredentials('a%3A%2F%2Fu:p'.repeat(16_000));
redactUrlCredentials('a%3A%2F%2Fu:p@x.com'.repeat(11_000));
const elapsed = Date.now() - t0;
ok(craftedOut === crafted, 'a password of @ with no host is unchanged');
ok(elapsed < 2000, `200 KB crafted input finished in ${elapsed}ms`);
const tNoColon = Date.now();
const noColon = 'https://' + 'a@'.repeat(100_000) + '!nohost';
const noColonOut = redactUrlCredentials(noColon);
ok(noColonOut === noColon, 'a long username of @ with no host is unchanged');
ok(Date.now() - tNoColon < 2000, `200 KB of @ without a colon finished in ${Date.now() - tNoColon}ms`);

// Values that must stay raw: vault/secret set, MCP config on disk, git push remote.
const { redactOfficeRpc } = await import('../out/commands/mcpOperate.js');
const { saveProjectUserMcp, loadProjectUserMcp } = await import('../out/core/projectMcp.js');
const { githubRepoFromUrl, originRepo } = await import('../out/git/prFlow.js');
const credUrl = `https://user:${PW}@github.com/acme/widgets.git`;
const vaultBody = redactOfficeRpc({
  jsonrpc: '2.0', method: 'tools/call',
  params: { name: 'vault_set', arguments: { key: 'git', value: credUrl, note: `see ${credUrl}` } },
});
eq(vaultBody.params.arguments.value, credUrl, 'vault_set value is not redacted');
ok(vaultBody.params.arguments.note.includes(M) && !vaultBody.params.arguments.note.includes(PW), 'vault_set note prose is redacted');
const secretBody = redactOfficeRpc({
  jsonrpc: '2.0', method: 'tools/call',
  params: { name: 'secret_set', arguments: { name: 'git', value: credUrl } },
});
eq(secretBody.params.arguments.value, credUrl, 'secret_set value is not redacted');
const mcpUrl = `https://oauth2:${PW}@mcp.example.com/mcp`;
const servers = [{ name: 'demo', url: mcpUrl, env: { GIT_ASKPASS: credUrl }, args: ['--url', credUrl], headers: { Authorization: credUrl } }];
const mcpBody = redactOfficeRpc({
  jsonrpc: '2.0', method: 'tools/call',
  params: { name: 'set_mcp_servers', arguments: { servers, url: mcpUrl } },
});
eq(mcpBody.params.arguments.servers[0].url, mcpUrl, 'set_mcp_servers url stays raw');
eq(mcpBody.params.arguments.servers[0].env.GIT_ASKPASS, credUrl, 'set_mcp_servers env stays raw');
eq(mcpBody.params.arguments.servers[0].args[1], credUrl, 'set_mcp_servers args stay raw');
eq(mcpBody.params.arguments.url, mcpUrl, 'set_mcp_servers top-level url stays raw');
const fileBody = `remote ${credUrl}\n`;
const writeBody = redactOfficeRpc({
  jsonrpc: '2.0', method: 'tools/call',
  params: { name: 'write_file', arguments: { path: 'x', content: fileBody } },
});
eq(writeBody.params.arguments.content, fileBody, 'write_file content stays raw');
const leaked = redactOfficeRpc({
  jsonrpc: '2.0', method: 'tools/call',
  params: { name: 'post_message', arguments: { message: credUrl } },
});
ok(!leaked.params.arguments.message.includes(PW), 'the same URL in a chat message is redacted');

const mcpRoot = makeTmp('autodev-urlcred-');
try {
  saveProjectUserMcp(mcpRoot, { demo: { type: 'http', url: mcpUrl, headers: { Authorization: `Bearer ${PW}` } } });
  const onDisk = fs.readFileSync(path.join(mcpRoot, '.mcp.json'), 'utf8');
  ok(onDisk.includes(PW) && onDisk.includes(mcpUrl), 'MCP server URL is written to disk raw');
  ok(!onDisk.includes(M), 'disk MCP config is not run through the redactor');
  eq(loadProjectUserMcp(mcpRoot).demo.url, mcpUrl, 'loaded MCP url matches what was saved');
} finally {
  removeTmp(mcpRoot);
}

eq(githubRepoFromUrl(credUrl), 'acme/widgets', 'a credentialed origin still parses to the repo');
ok(githubRepoFromUrl(credUrl) !== null && !`https://github.com/${githubRepoFromUrl(credUrl)}.git`.includes(PW), 'the push URL is rebuilt without the userinfo');
const gitRoot = makeTmp('autodev-urlcred-git-');
try {
  execFileSync('git', ['init', '-q'], { cwd: gitRoot });
  execFileSync('git', ['remote', 'add', 'origin', credUrl], { cwd: gitRoot });
  const stored = execFileSync('git', ['config', '--get', 'remote.origin.url'], { cwd: gitRoot, encoding: 'utf8' }).trim();
  eq(stored, credUrl, 'git remote url on disk is the raw credential URL');
  const parsed = await originRepo(gitRoot);
  eq(parsed, 'acme/widgets', 'originRepo reads the raw remote');
  const again = execFileSync('git', ['config', '--get', 'remote.origin.url'], { cwd: gitRoot, encoding: 'utf8' }).trim();
  eq(again, credUrl, 'reading the remote for a push does not rewrite it');
} finally {
  removeTmp(gitRoot);
}

const prSrc = fs.readFileSync(new URL('../src/git/prFlow.ts', import.meta.url), 'utf8');
const pushLine = prSrc.split('\n').find((l) => l.includes("const args = ['push', '--quiet', c.remote,"));
ok(!!pushLine && !pushLine.includes('redact') && !pushLine.includes('scrub'), 'git push argv is the raw remote, not a redacted copy');
ok(prSrc.includes('const target = `https://github.com/${spec.repo}.git`;'), 'push target is built as a raw https URL');
ok(prSrc.includes('c.remote = target;'), 'the remote the CLI pushes to is that raw target');
const targetAt = prSrc.indexOf('const target = `https://github.com/${spec.repo}.git`;');
const assignAt = prSrc.indexOf('c.remote = target;');
const between = prSrc.slice(targetAt, assignAt);
ok(targetAt > 0 && assignAt > targetAt && !between.includes('redact'), 'the push target is not redacted before it is stored');
const connectSrc = fs.readFileSync(new URL('../src/connect.ts', import.meta.url), 'utf8');
ok(connectSrc.includes('redactThenTruncate(body, 300)'), 'connect errors redact before the 300 cut');
ok(!connectSrc.includes('redactSecrets(body.slice'), 'connect does not redact a pre-sliced body');
const apiSrc = fs.readFileSync(new URL('../src/remote/api.ts', import.meta.url), 'utf8');
ok(apiSrc.includes('redactThenTruncate(rawMsg, 300)'), 'remote API errors redact before the 300 cut');
ok(!apiSrc.includes('text.slice(0, 300)'), 'remote API does not slice the raw error body first');
const authSrc = fs.readFileSync(new URL('../src/core/officeAuth.ts', import.meta.url), 'utf8');
ok(authSrc.includes('redactThenTruncate(text, 300)') && authSrc.includes('redactUrl(url)'), 'office auth errors redact the URL and body before the cut');
ok(!authSrc.includes('text.slice(0, 300)') && !authSrc.includes('text.slice(0, 200)'), 'office auth does not slice the raw body first');
const loginSrc = fs.readFileSync(new URL('../src/commands/login.ts', import.meta.url), 'utf8');
ok(loginSrc.includes('redactThenTruncate(loginRes.body, 200)') && loginSrc.includes('redactThenTruncate(tokRes.body, 200)'), 'login errors redact before the 200 cut');
ok(!loginSrc.includes('loginRes.body.slice') && !loginSrc.includes('tokRes.body.slice'), 'login does not slice the raw response body first');
const wsSrc = fs.readFileSync(new URL('../src/webSocketPoller.ts', import.meta.url), 'utf8');
ok(wsSrc.includes('const shownTask = redactSecrets(taskText)'), 'websocket task log redacts before the 300 cut');
ok(!wsSrc.includes('taskText.slice(0, 300)'), 'websocket task log does not slice the raw task text');
const ocSrc = fs.readFileSync(new URL('../src/providers/opencode/server.ts', import.meta.url), 'utf8');
ok(ocSrc.includes('redactThenTruncate(text, 500)'), 'opencode server errors redact before the 500 cut');
ok(!ocSrc.includes('text.slice(0, 500)'), 'opencode server does not slice the raw response first');
const repoSrc = fs.readFileSync(new URL('../src/remote/localRepo.ts', import.meta.url), 'utf8');
ok(repoSrc.includes('redactThenTruncate((r.stderr || r.stdout).trim(), 400)'), 'local git errors redact before the 400 cut');
ok(!repoSrc.includes('.trim().slice(0, 400)'), 'local git errors do not slice raw stderr first');
const upSrc = fs.readFileSync(new URL('../src/agentBackup/upload.ts', import.meta.url), 'utf8');
ok(upSrc.includes('redactThenTruncate(raw, 200)'), 'backup upload errors redact before the 200 cut');
ok(!upSrc.includes('raw.slice(0, 200)'), 'backup upload errors do not slice the raw body first');

if (failures) { console.error(`\nredactSecrets smoke: ${failures} FAILED`); process.exit(1); }
console.log('\nredactSecrets smoke: ALL PASS');
