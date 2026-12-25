// The VS Code extension bundles `autodev-cli/mcp-doctor` with esbuild
// (`--bundle --platform=node --format=cjs`). A Node-version helper loaded
// through a path built at runtime is not in that bundle, and the doctor
// throws "Cannot find module …/bin/node-engine.js" as soon as it sees `node`
// on PATH next to an npx MCP entry. This test bundles the same entry and
// runs it.
//
// Run: node test/mcpDoctorBundle.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { makeTmp } from './_tmp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.join(HERE, '..');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };

console.log('mcp doctor bundle smoke');

const entry = path.join(PKG, 'out', 'mcpDoctor.js');
assert.ok(fs.existsSync(entry), 'build out/mcpDoctor.js first');

await ok('esbuild bundles the doctor and the run does not look up bin/node-engine.js', async () => {
  const out = makeTmp('autodev-doctor-bundle-');
  const outfile = path.join(out, 'mcp-doctor.cjs');
  await esbuild.build({
    absWorkingDir: PKG,
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    logLevel: 'silent',
  });
  const bundled = fs.readFileSync(outfile, 'utf8');
  // esbuild names the inlined module "bin/node-engine.js". A runtime require()
  // of that path is the failure mode; the function body has to be in the file.
  assert.doesNotMatch(bundled, /require\([^)]*bin\/node-engine\.js/);
  assert.match(bundled, /function nodeIsOlderThan/);
  assert.match(bundled, /autodev requires Node\.js/);

  const home = makeTmp('autodev-doctor-home-');
  const ws = path.join(home, 'ws');
  const cache = path.join(home, 'npm-cache');
  fs.mkdirSync(ws);
  fs.mkdirSync(cache);
  fs.writeFileSync(path.join(ws, '.mcp.json'), JSON.stringify({
    mcpServers: {
      demo: { command: 'npx', args: ['-y', 'example-mcp-server'] },
    },
  }));

  const runBundled = (mod) => {
    const runner = path.join(out, `run-${path.basename(mod)}.cjs`);
    fs.writeFileSync(runner, `'use strict';
const { runMcpDoctor } = require(${JSON.stringify(mod)});
runMcpDoctor(${JSON.stringify(ws)}, {
  versionProbe: false,
  home: ${JSON.stringify(home)},
  npmCache: ${JSON.stringify(cache)},
  env: process.env,
}).then((report) => {
  process.stdout.write(JSON.stringify({
    status: report.status,
    findings: report.findings.length,
    node: report.node && report.node.version,
  }));
}).catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
`);
    return spawnSync(process.execPath, [runner], {
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        npm_config_cache: cache,
        NO_COLOR: '1',
      },
    });
  };

  const bundledRun = runBundled(outfile);
  assert.equal(bundledRun.status, 0, `bundled doctor failed\n${bundledRun.stdout}\n${bundledRun.stderr}`);
  assert.doesNotMatch(`${bundledRun.stdout}\n${bundledRun.stderr}`, /Cannot find module|node-engine\.js/);
  const bundledReport = JSON.parse(bundledRun.stdout);
  assert.equal(bundledReport.status, 'ok', JSON.stringify(bundledReport));
  assert.equal(bundledReport.findings, 0);

  const plain = runBundled(entry);
  assert.equal(plain.status, 0, `unbundled doctor failed\n${plain.stdout}\n${plain.stderr}`);
  assert.deepEqual(JSON.parse(plain.stdout), bundledReport);
});

await ok('a neighbouring package.json cannot lower the bundled Node floor', async () => {
  const root = makeTmp('autodev-doctor-foreign-');
  const dist = path.join(root, 'dist');
  fs.mkdirSync(dist);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'other-app',
    engines: { node: '>=18' },
  }));
  const outfile = path.join(dist, 'mcp-doctor.cjs');
  await esbuild.build({
    absWorkingDir: PKG,
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    logLevel: 'silent',
  });
  const home = makeTmp('autodev-doctor-foreign-home-');
  const ws = path.join(home, 'ws');
  fs.mkdirSync(ws);
  fs.writeFileSync(path.join(ws, '.mcp.json'), JSON.stringify({
    mcpServers: { demo: { command: 'npx', args: ['-y', 'example-mcp-server'] } },
  }));
  const preload = path.join(root, 'preload.cjs');
  fs.writeFileSync(preload, `'use strict';
Object.defineProperty(process.versions, 'node', { value: '22.11.0', configurable: true });
`);
  const runner = path.join(root, 'run.cjs');
  fs.writeFileSync(runner, `'use strict';
const { runMcpDoctor } = require(${JSON.stringify(outfile)});
runMcpDoctor(${JSON.stringify(ws)}, {
  versionProbe: false,
  home: ${JSON.stringify(home)},
  npmCache: ${JSON.stringify(path.join(home, 'cache'))},
  env: process.env,
}).then((report) => {
  const reasons = []
    .concat(report.findings.map((f) => f.reason))
    .concat(report.entries.flatMap((e) => e.findings.map((f) => f.reason)));
  process.stdout.write(JSON.stringify({ status: report.status, reasons }));
}).catch((err) => { console.error(err && err.stack ? err.stack : err); process.exit(1); });
`);
  fs.mkdirSync(path.join(home, 'cache'));
  const r = spawnSync(process.execPath, ['--require', preload, runner], {
    encoding: 'utf8',
    timeout: 30_000,
    env: { PATH: process.env.PATH, HOME: home, NO_COLOR: '1' },
  });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.doesNotMatch(`${r.stdout}\n${r.stderr}`, /Cannot find module/);
  const report = JSON.parse(r.stdout);
  assert.ok(report.reasons.some((reason) => /22\.11\.0/.test(reason) && /22\.12/.test(reason)), JSON.stringify(report));
});

console.log(`\nmcp doctor bundle smoke: ${pass} checks passed`);
