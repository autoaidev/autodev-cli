// HTML mail text must stay byte-for-byte identical to the domutils 3.2.2 baseline.
//
// The fixture is a small synthetic HTML-only message. Its expected text was
// produced by mailparser 3.12.4 → html-to-text 10.0.1 → htmlparser2 10.1.0
// with domutils 3.2.2. The CLI overrides htmlparser2's domutils to an exact 4.x version;
// this test fails if that change alters the text the poller would store.
//
// Run: node test/htmlMailText.smoke.mjs
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { simpleParser } from 'mailparser';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.join(HERE, '..');
const require = createRequire(import.meta.url);

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };

console.log('html mail text smoke');

await ok('installed domutils is 4.x only', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(PKG, 'package-lock.json'), 'utf8'));
  const versions = Object.entries(lock.packages)
    .filter(([key]) => key === 'node_modules/domutils' || key.endsWith('/node_modules/domutils'))
    .map(([, meta]) => meta.version);
  assert.ok(versions.length >= 1, 'lockfile has no domutils package');
  for (const version of versions) {
    assert.match(version, /^4\./, `domutils ${version} is not 4.x`);
  }
  const installed = require(path.join(PKG, 'node_modules', 'domutils', 'package.json')).version;
  assert.match(installed, /^4\./);
});

await ok('sample HTML email text matches the domutils 3.2.2 baseline', async () => {
  const raw = fs.readFileSync(path.join(HERE, 'fixtures', 'html-mail-sample.eml'));
  const expected = fs.readFileSync(path.join(HERE, 'fixtures', 'html-mail-sample.domutils-3.2.2.txt'));
  const source = raw.toString('utf8');
  assert.match(source, /Content-Type: text\/html/i);
  assert.doesNotMatch(source, /text\/plain/i);
  const parsed = await simpleParser(raw);
  assert.equal(typeof parsed.text, 'string', 'mailparser produced no text');
  const got = Buffer.from(parsed.text, 'utf8');
  assert.ok(
    got.equals(expected),
    `text drifted from the domutils 3.2.2 baseline\n--- got ---\n${JSON.stringify(parsed.text)}\n--- expected ---\n${JSON.stringify(expected.toString('utf8'))}`,
  );
});

console.log(`\nhtml mail text smoke: ${pass} checks passed`);
