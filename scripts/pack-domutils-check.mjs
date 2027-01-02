#!/usr/bin/env node
// Pack this package and install the tarball the three ways users get it.
// npm applies `overrides` only for the root project, so a global install and
// an npx install used to keep htmlparser2's domutils 3.2.2. mailparser is a
// bundled dependency, and the packed htmlparser2 depends on domutils ^4.1.0.
// Each install must resolve only domutils 4.x:
//   global — npm install -g <tgz>
//   npx    — npx --package=<tgz>, which installs it as a dependency
//   local  — unpack the tarball and npm install --omit=dev inside it
//            (the desktop app installs this package's dependencies itself)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-pack-domutils-'));
// npm and npx turn on Node's module compile cache, which defaults to the temp
// directory. Keep it inside `work` so the run leaves TMPDIR empty.
process.env.NODE_COMPILE_CACHE = path.join(work, 'node-compile-cache');

function die(msg) {
  const err = new Error(msg);
  err.packDomutils = true;
  throw err;
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd || repo,
    encoding: 'utf8',
    timeout: opts.timeout || 180_000,
    maxBuffer: 32 * 1024 * 1024,
    env: opts.env || process.env,
  });
  if (r.error) die(`${cmd} ${args.join(' ')} failed to start: ${r.error.message}`);
  if (r.status !== 0 && !opts.allowFail) {
    die(`${cmd} ${args.join(' ')} exited ${r.status}\n${r.stdout || ''}\n${r.stderr || ''}`);
  }
  return r;
}

function parseJson(stdout, what) {
  const start = stdout.search(/[\[{]/);
  if (start < 0) die(`${what} did not print JSON:\n${stdout}`);
  return JSON.parse(stdout.slice(start));
}

function collectDomutils(node, out, seen = new Set()) {
  if (!node || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  if (node.dependencies) {
    for (const [name, dep] of Object.entries(node.dependencies)) {
      if (name === 'domutils' && dep && dep.version) out.push(dep.version);
      collectDomutils(dep, out, seen);
    }
  }
}

function diskVersions(root) {
  const r = run('find', [root, '-path', '*/node_modules/domutils/package.json', '-print'], { allowFail: true });
  const files = (r.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);
  return files.map((file) => {
    const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
    return `${path.relative(root, file)}@${meta.version}`;
  });
}

function assertOnly4(label, cwd) {
  const ls = run('npm', ['ls', 'domutils', '--all', '--json'], { cwd, allowFail: true });
  let tree;
  try { tree = parseJson(ls.stdout || '', `${label} npm ls`); }
  catch (err) {
    if (err.packDomutils) throw err;
    die(`${label}: ${err.message}\n${ls.stdout}\n${ls.stderr}`);
  }
  const versions = [];
  collectDomutils(tree, versions);
  const onDisk = diskVersions(cwd);
  const bad = [...versions, ...onDisk.map((row) => row.split('@').pop())].filter((v) => !/^4\./.test(v));
  if (versions.length === 0 || onDisk.length === 0) {
    die(`${label}: no domutils found\nnpm ls exit ${ls.status}\n${ls.stdout}\n${ls.stderr}\non disk: ${onDisk.join(', ') || '(none)'}`);
  }
  if (bad.length) {
    die(`${label}: expected only domutils 4.x, found ${[...versions, ...onDisk].join(', ')}\n${ls.stdout}\n${ls.stderr}`);
  }
  const problems = Array.isArray(tree.problems) ? tree.problems : [];
  const domProblems = problems.filter((p) => /domutils/i.test(p));
  if (domProblems.length) die(`${label}: npm ls problems:\n${domProblems.join('\n')}`);
  console.log(`  ${label}: ${[...new Set(versions)].join(', ')} (${onDisk.length} copy on disk)`);
}

function npmEnv(extra = {}) {
  return {
    ...process.env,
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
    NO_COLOR: '1',
    ...extra,
  };
}

if (!fs.existsSync(path.join(repo, 'out', 'cli.js'))) {
  die('out/cli.js is missing; run npm run build first');
}
if (!Array.isArray(pkg.bundleDependencies) || pkg.bundleDependencies.join(',') !== 'mailparser') {
  die('package.json bundleDependencies must be ["mailparser"]');
}
// The override is an exact version, not a range. domutils is a bundled
// dependency, and `npm ci` (npm 10) checks a bundled package against the
// newest registry version the override allows: with a range, every new
// domutils release breaks `npm ci` until the lockfile is regenerated.
const domOverride = pkg.overrides?.htmlparser2?.domutils;
const m = /^4\.(\d+)\.(\d+)$/.exec(String(domOverride));
if (!m || Number(m[1]) < 1) {
  die(`package.json overrides.htmlparser2.domutils must be an exact 4.x version (4.1.0 or newer), not ${domOverride}`);
}
const lock = JSON.parse(fs.readFileSync(path.join(repo, 'package-lock.json'), 'utf8'));
const lockedDom = lock.packages?.['node_modules/domutils']?.version;
if (lockedDom !== domOverride) {
  die(`package-lock.json has domutils ${lockedDom}, but the override is ${domOverride}; run npm install`);
}

let tgz = '';
try {
  const dest = path.join(work, 'pack');
  fs.mkdirSync(dest);
  const packed = run('npm', ['pack', '--pack-destination', dest, '--json']);
  const info = parseJson(packed.stdout, 'npm pack');
  const row = Array.isArray(info) ? info[0] : info;
  tgz = path.join(dest, row.filename);
  if (!fs.existsSync(tgz)) die(`npm pack did not write ${tgz}`);
  const bytes = fs.statSync(tgz).size;
  const mb = (bytes / (1024 * 1024)).toFixed(2);
  console.log(`tarball: ${row.filename} ${bytes} bytes (${mb} MB)`);

  const names = run('tar', ['-tzf', tgz]).stdout.split('\n');
  const htmlPkgPath = names.find((n) => n.endsWith('node_modules/htmlparser2/package.json'));
  const domPkgPaths = names.filter((n) => /(^|\/)node_modules\/domutils\/package\.json$/.test(n));
  if (!htmlPkgPath) die('tarball has no bundled htmlparser2');
  if (domPkgPaths.length === 0) die('tarball has no bundled domutils');
  const htmlPkg = JSON.parse(run('tar', ['-xOf', tgz, htmlPkgPath]).stdout);
  if (htmlPkg.dependencies?.domutils !== '^4.1.0') {
    die(`bundled htmlparser2 depends on ${htmlPkg.dependencies?.domutils}, not ^4.1.0`);
  }
  for (const rel of domPkgPaths) {
    const meta = JSON.parse(run('tar', ['-xOf', tgz, rel]).stdout);
    if (!/^4\./.test(meta.version)) die(`bundled ${rel} is domutils ${meta.version}`);
  }
  console.log(`  tarball: htmlparser2 → domutils ${htmlPkg.dependencies.domutils}; bundled domutils ${domPkgPaths.length} copy`);

  const env = npmEnv();

  const globalPrefix = path.join(work, 'global');
  fs.mkdirSync(globalPrefix);
  run('npm', ['install', '--global', '--prefix', globalPrefix, tgz, '--ignore-scripts', '--omit=dev'], { env, cwd: work });
  const globalPkg = ['lib/node_modules/autodev-cli', 'node_modules/autodev-cli']
    .map((rel) => path.join(globalPrefix, rel))
    .find((dir) => fs.existsSync(path.join(dir, 'package.json')));
  if (!globalPkg) die(`global install did not land under ${globalPrefix}`);
  assertOnly4('global', globalPkg);
  const globalBin = path.join(globalPrefix, 'bin', 'autodev');
  const globalVer = run(globalBin, ['--version'], { env, cwd: work });
  if (globalVer.stdout.trim() !== pkg.version) die(`global --version printed ${JSON.stringify(globalVer.stdout)}`);
  const mailparser = path.join(globalPkg, 'node_modules', 'mailparser');
  const raw = [
    'From: a@example.com',
    'To: b@example.com',
    'Subject: hi',
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<p>Hi <b>there</b></p>',
  ].join('\r\n');
  const parsed = run(process.execPath, ['-e', `
    const { simpleParser } = require(${JSON.stringify(mailparser)});
    simpleParser(Buffer.from(${JSON.stringify(raw)})).then((mail) => {
      if (mail.text !== 'Hi there') {
        console.error(JSON.stringify(mail.text));
        process.exit(2);
      }
      process.stdout.write('parsed');
    }).catch((err) => { console.error(err); process.exit(1); });
  `], { env, cwd: globalPkg });
  if (parsed.stdout.trim() !== 'parsed') die(`global mailparser parse returned ${JSON.stringify(parsed.stdout)} ${parsed.stderr}`);

  const npxHome = path.join(work, 'npx-home');
  const npxCache = path.join(work, 'npx-cache');
  fs.mkdirSync(path.join(npxHome, 'cwd'), { recursive: true });
  fs.mkdirSync(npxCache, { recursive: true });
  const npxEnv = npmEnv({
    HOME: npxHome,
    npm_config_cache: npxCache,
    XDG_CONFIG_HOME: path.join(npxHome, '.config'),
    XDG_CACHE_HOME: path.join(npxHome, '.cache'),
  });
  const npxRun = run('npx', ['--yes', '--package', tgz, 'autodev', '--version'], {
    env: npxEnv,
    cwd: path.join(npxHome, 'cwd'),
    allowFail: true,
  });
  if (npxRun.status !== 0 || npxRun.stdout.trim() !== pkg.version) {
    die(`npx --version failed (${npxRun.status}): ${npxRun.stdout}\n${npxRun.stderr}`);
  }
  const npxDirs = fs.readdirSync(path.join(npxCache, '_npx')).map((name) => path.join(npxCache, '_npx', name));
  if (npxDirs.length === 0) die('npx did not create a cache install');
  for (const dir of npxDirs) assertOnly4('npx', dir);

  const localRoot = path.join(work, 'local');
  fs.mkdirSync(localRoot);
  run('tar', ['-xzf', tgz, '-C', localRoot]);
  const unpacked = path.join(localRoot, 'package');
  if (!fs.existsSync(path.join(unpacked, 'package.json'))) die('tarball did not unpack to package/');
  run('npm', ['install', '--omit=dev', '--ignore-scripts'], { env, cwd: unpacked });
  assertOnly4('local', unpacked);

  console.log('pack-domutils: global, npx and local installs resolve only domutils 4.x');
} catch (err) {
  console.error(`pack-domutils: ${err && err.message ? err.message : err}`);
  process.exitCode = 1;
} finally {
  run(process.execPath, [path.join(repo, 'scripts', 'patch-bundled-domutils.mjs'), 'restore'], { allowFail: true });
  fs.rmSync(work, { recursive: true, force: true });
}
if (process.exitCode) process.exit(process.exitCode);
