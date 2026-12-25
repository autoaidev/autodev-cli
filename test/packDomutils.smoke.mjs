// Install the packed tarball three ways and require domutils 4.x in each.
// npm applies overrides only in the root project, so this is the check that
// a global install and an npx install do not bring back domutils 3.2.2.
//
// Run: node test/packDomutils.smoke.mjs   (after npm ci && npm run build)
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const r = spawnSync(process.execPath, [path.join(repo, 'scripts', 'pack-domutils-check.mjs')], {
  cwd: repo,
  stdio: 'inherit',
  timeout: 600_000,
  env: process.env,
});
if (r.error) {
  console.error(r.error);
  process.exit(1);
}
process.exit(r.status ?? 1);
