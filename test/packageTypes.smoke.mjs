// Offline smoke — the package's TypeScript entry points resolve for every
// consumer `moduleResolution` (review finding 10).
//
// Locks:
//   1. `autodev-cli/harness` → out/harness/client.d.ts under classic `node10`
//      (via `typesVersions`), `node16` and `bundler` (via `exports`).
//   2. The root (`autodev-cli` → out/index.d.ts) and the `./*` subpaths
//      (`autodev-cli/core/rootLock` → out/core/rootLock.d.ts) keep resolving
//      under all three.
//   3. A wrong import is still an error (the check is not vacuous).
//   4. package.json declares `engines.node`.
// A temp consumer links this checkout as node_modules/autodev-cli and runs the
// repo's own typescript (no install).
// Run: node test/packageTypes.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './_tmp.mjs';


const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'));
const TSC = path.join(PKG_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };
console.log('package types smoke');

const TMP = fs.realpathSync(makeTmp('autodev-pkgtypes-'));
const compileCache = path.join(TMP, 'node-compile-cache');
fs.mkdirSync(compileCache, { recursive: true });
// Node's module compile cache otherwise lands in the real temp directory.
process.env.NODE_COMPILE_CACHE = compileCache;
try {
  fs.mkdirSync(path.join(TMP, 'node_modules'), { recursive: true });
  fs.symlinkSync(PKG_ROOT, path.join(TMP, 'node_modules', 'autodev-cli'), 'dir');
  fs.symlinkSync(path.join(PKG_ROOT, 'node_modules', '@types'), path.join(TMP, 'node_modules', '@types'), 'dir');
  fs.writeFileSync(path.join(TMP, 'consumer.ts'), [
    "import { HarnessClient, TERMINAL_STATES, type Task } from 'autodev-cli/harness';",
    "import { AutoDev, checkRootLock } from 'autodev-cli';",
    "import { acquireRootLock, type RootLockRecord } from 'autodev-cli/core/rootLock';",
    'export const c: typeof HarnessClient = HarnessClient;',
    'export const t: readonly string[] = TERMINAL_STATES;',
    'export let task: Task | null = null;',
    'export const a = AutoDev.loop;',
    'export const k: typeof checkRootLock = checkRootLock;',
    'export const r: typeof acquireRootLock = acquireRootLock;',
    'export let rec: RootLockRecord | null = null;',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(TMP, 'bad.ts'), "import { NoSuchExport } from 'autodev-cli/harness';\nexport const x = NoSuchExport;\n");

  const tsc = (file, resolution, module) => spawnSync(process.execPath, [
    TSC, '--noEmit', '--strict', '--skipLibCheck', '--types', 'node', '--target', 'es2022',
    '--module', module, '--moduleResolution', resolution, '--traceResolution', file,
  ], {
    cwd: TMP,
    encoding: 'utf8',
    timeout: 120_000,
    env: {
      ...process.env,
      NODE_COMPILE_CACHE: compileCache,
      TMPDIR: TMP,
      TMP: TMP,
      TEMP: TMP,
    },
  });

  for (const [resolution, module] of [['node10', 'commonjs'], ['node16', 'node16'], ['bundler', 'esnext']]) {
    ok(`moduleResolution ${resolution}: harness, root and ./* subpath types resolve`, () => {
      const r = tsc('consumer.ts', resolution, module);
      const errors = r.stdout.split('\n').filter((l) => /error TS\d+/.test(l));
      assert.equal(r.status, 0, `${resolution}: ${errors.join('\n') || r.stderr}`);
      const resolvedTo = (spec) => {
        const m = r.stdout.match(new RegExp(`Module name '${spec.replace(/\//g, '\\/')}' was successfully resolved to '([^']+)'`));
        return m ? path.relative(fs.realpathSync(PKG_ROOT), fs.realpathSync(m[1])) : null;
      };
      assert.equal(resolvedTo('autodev-cli/harness'), path.join('out', 'harness', 'client.d.ts'));
      assert.equal(resolvedTo('autodev-cli'), path.join('out', 'index.d.ts'));
      assert.equal(resolvedTo('autodev-cli/core/rootLock'), path.join('out', 'core', 'rootLock.d.ts'));
    });
  }

  ok('a missing export is still a type error (node10)', () => {
    const r = tsc('bad.ts', 'node10', 'commonjs');
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /NoSuchExport/);
  });

  ok('package.json: engines.node + typesVersions for ./harness', () => {
    assert.match(pkg.engines?.node ?? '', /^>=\d+/);
    assert.deepEqual(pkg.typesVersions?.['*']?.harness, ['out/harness/client.d.ts']);
  });
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\npackage types smoke: ${pass} checks passed`);
