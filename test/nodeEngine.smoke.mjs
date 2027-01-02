// Node floor + mailparser load boundary.
//
// domutils 4 is ESM-only. htmlparser2 loads it with require(), which works
// on Node >= 22.12 only. Older Node must get a clear message and a non-zero
// exit from the bin, before the compiled CLI (and mailparser) is loaded.
//
// Run: node test/nodeEngine.smoke.mjs   (after npm run build, for --version)
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  nodeIsOlderThan,
  minNodeFromEngines,
  minimumNode,
  nodeTooOldMessage,
} from '../bin/node-engine.js';
import { makeTmp } from './_tmp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.join(HERE, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8'));

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };

console.log('node engine smoke');

ok('engines.node is >=22.12 and the helper reads it', () => {
  assert.equal(pkg.engines.node, '>=22.12');
  assert.equal(minNodeFromEngines(pkg.engines.node), '22.12');
  assert.equal(minimumNode(), '22.12');
});

ok('domutils override is nested under htmlparser2, not global', () => {
  // An exact 4.x version (4.1.0 or newer) that matches the lockfile: a range
  // breaks `npm ci` for this bundled package whenever domutils publishes.
  const dom = pkg.overrides?.htmlparser2?.domutils;
  const m = /^4\.(\d+)\.(\d+)$/.exec(String(dom));
  assert.ok(m && Number(m[1]) >= 1, `override ${dom} is an exact 4.x version`);
  const lock = JSON.parse(fs.readFileSync(path.join(PKG, 'package-lock.json'), 'utf8'));
  assert.equal(lock.packages['node_modules/domutils'].version, dom);
  assert.equal(pkg.overrides?.domutils, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(pkg.overrides, 'domutils'), false);
});

ok('mailparser is bundled so the patched tree ships in the published tarball', () => {
  assert.deepEqual(pkg.bundleDependencies, ['mailparser']);
});

ok('cli and the doctor load the Node helper with a static require', () => {
  for (const rel of ['out/cli.js', 'out/mcpDoctor.js']) {
    const js = fs.readFileSync(path.join(PKG, rel), 'utf8');
    assert.match(js, /require\(["']\.\.\/bin\/node-engine\.js["']\)/, rel);
    assert.doesNotMatch(js, /path\.join\(__dirname,\s*["']\.\.["'],\s*["']bin["'],\s*["']node-engine\.js["']\)/, rel);
  }
});

ok('version compare: 22.11 is too old, 22.12 and newer are not', () => {
  assert.equal(nodeIsOlderThan('22.11.0', '22.12'), true);
  assert.equal(nodeIsOlderThan('22.11.9', '22.12'), true);
  assert.equal(nodeIsOlderThan('v22.11.0', '22.12'), true);
  assert.equal(nodeIsOlderThan('18.20.8', '22.12'), true);
  assert.equal(nodeIsOlderThan('20.19.0', '22.12'), true);
  assert.equal(nodeIsOlderThan('22.0.0', '22.12'), true);
  assert.equal(nodeIsOlderThan('22.12.0', '22.12'), false);
  assert.equal(nodeIsOlderThan('22.12.0-rc.1', '22.12'), true);
  assert.equal(nodeIsOlderThan('v22.12.0-rc.1', '22.12'), true);
  assert.equal(nodeIsOlderThan('23.0.0-rc.0', '22.12'), false);
  assert.equal(nodeIsOlderThan('22.12.1', '22.12'), false);
  assert.equal(nodeIsOlderThan('22.13.0', '22.12'), false);
  assert.equal(nodeIsOlderThan('23.0.0', '22.12'), false);
  assert.equal(nodeIsOlderThan('24.1.0', '22.12.0'), false);
  assert.equal(nodeIsOlderThan('22.12.0', '22.12.0'), false);
});

ok('too-old message names both versions and is not a module crash', () => {
  const msg = nodeTooOldMessage('22.11.0', '22.12');
  assert.match(msg, /Node\.js 22\.12 or newer/);
  assert.match(msg, /22\.11\.0/);
  assert.doesNotMatch(msg, /ERR_REQUIRE_ESM/);
});

ok('bin checks Node before it loads the compiled CLI', () => {
  const bin = fs.readFileSync(path.join(PKG, 'bin', 'autodev.js'), 'utf8');
  const checkAt = bin.indexOf('enforceSupportedNode');
  const loadAt = bin.indexOf('require(compiled)');
  assert.ok(checkAt > 0, 'bin calls enforceSupportedNode');
  assert.ok(loadAt > checkAt, 'the check runs before require(compiled)');
});

ok('mailparser is not a top-level import of the email poller', () => {
  const src = fs.readFileSync(path.join(PKG, 'src', 'emailPoller.ts'), 'utf8');
  assert.match(src, /import type \{ ParsedMail \} from 'mailparser'/);
  assert.doesNotMatch(src, /^import \{[^}]*simpleParser/m);
  const compiled = path.join(PKG, 'out', 'emailPoller.js');
  assert.ok(fs.existsSync(compiled), 'build out/emailPoller.js first');
  const js = fs.readFileSync(compiled, 'utf8');
  const topLevelRequires = js.split('\n').filter((line) => /^const .* = require\(/.test(line) || /^require\(/.test(line));
  assert.ok(!topLevelRequires.some((line) => line.includes('mailparser')), topLevelRequires.join('\n'));
  assert.match(js, /require\(["']mailparser["']\)/);
});

function spawnVersion(nodeVersion, entry = 'bin/autodev.js') {
  const dir = makeTmp('autodev-node-floor-');
  const preload = path.join(dir, 'preload.cjs');
  fs.writeFileSync(preload, `'use strict';
Object.defineProperty(process.versions, 'node', {
  value: process.env.AUTODEV_TEST_NODE_VERSION,
  configurable: true,
});
`);
  const hook = path.join(dir, 'hook.cjs');
  fs.writeFileSync(hook, `'use strict';
const Module = require('module');
const orig = Module.prototype.require;
Module.prototype.require = function (id) {
  const name = String(id);
  if (name === 'mailparser' || name.includes('htmlparser2') || name.includes('domutils') || name.includes('html-to-text')) {
    console.error('UNEXPECTED_LOAD ' + name);
    process.exit(2);
  }
  return orig.apply(this, arguments);
};
`);
  // Two --require preloads: spoof the version, then refuse the mail parser graph.
  const nodeOptions = `--require ${preload} --require ${hook}`;
  const env = {
    ...process.env,
    AUTODEV_TEST_NODE_VERSION: nodeVersion,
    NODE_OPTIONS: nodeOptions,
    NO_COLOR: '1',
  };
  delete env.FORCE_COLOR;
  try {
    return spawnSync(process.execPath, [path.join(PKG, entry), '--version'], {
      cwd: PKG,
      encoding: 'utf8',
      timeout: 20_000,
      env,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

ok('Node 22.11 exits 1 with a clear message and does not crash on require(esm)', () => {
  for (const version of ['22.11.0', '22.11.9', '20.19.0', '18.20.8']) {
    const r = spawnVersion(version);
    assert.equal(r.status, 1, `${version} status ${r.status} stderr=${r.stderr}`);
    assert.match(r.stderr, /Node\.js 22\.12 or newer/);
    assert.match(r.stderr, new RegExp(version.replace(/\./g, '\\.')));
    assert.doesNotMatch(`${r.stdout}\n${r.stderr}`, /ERR_REQUIRE_ESM|UNEXPECTED_LOAD/);
    assert.equal(r.stdout, '', 'version must not be printed');
  }
});

ok('node out/cli.js --version also refuses Node 22.11 before loading mailparser', () => {
  const r = spawnVersion('22.11.0', 'out/cli.js');
  assert.equal(r.status, 1, `status ${r.status} stderr=${r.stderr} stdout=${r.stdout}`);
  assert.match(r.stderr, /Node\.js 22\.12 or newer/);
  assert.match(r.stderr, /22\.11\.0/);
  assert.doesNotMatch(`${r.stdout}\n${r.stderr}`, /ERR_REQUIRE_ESM|UNEXPECTED_LOAD/);
  assert.equal(r.stdout, '');
});

ok('Node 22.12 and newer still print --version without loading mailparser', () => {
  for (const version of ['22.12.0', '22.24.0', '23.0.0']) {
    const r = spawnVersion(version);
    assert.equal(r.status, 0, `${version} status ${r.status} stderr=${r.stderr} stdout=${r.stdout}`);
    assert.equal(r.stdout.trim(), pkg.version);
    assert.doesNotMatch(`${r.stdout}\n${r.stderr}`, /ERR_REQUIRE_ESM|UNEXPECTED_LOAD|requires Node\.js/);
  }
});

console.log(`\nnode engine smoke: ${pass} checks passed`);
