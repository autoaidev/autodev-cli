#!/usr/bin/env node
// htmlparser2 still declares domutils ^3.2.2. The override in this package
// installs 4.x while developing, but npm applies overrides only in the root
// project — a global install, an npx install, or any other consumer ignores
// it. bundleDependencies ships the installed mailparser tree inside the
// tarball. That tree still contains htmlparser2's original range, which does
// not accept 4.x, so a consumer can throw the bundled copy out and fetch
// 3.2.2. Rewrite the copy that gets packed so it depends on domutils ^4.1.0,
// then put the registry file back.
//
//   node scripts/patch-bundled-domutils.mjs apply
//   node scripts/patch-bundled-domutils.mjs restore
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const htmlparser = path.join(repo, 'node_modules', 'htmlparser2', 'package.json');
const backup = path.join(repo, 'node_modules', '.htmlparser2-package.json.bak');
const RANGE = '^4.1.0';

function fail(msg) {
  console.error(`patch-bundled-domutils: ${msg}`);
  process.exit(1);
}

function apply() {
  if (!fs.existsSync(htmlparser)) {
    fail('node_modules/htmlparser2 is not installed (run npm ci first)');
  }
  const pkg = JSON.parse(fs.readFileSync(htmlparser, 'utf8'));
  const current = pkg.dependencies && pkg.dependencies.domutils;
  if (current === RANGE) {
    if (!fs.existsSync(backup)) fail(`htmlparser2 already depends on ${RANGE}, but the original package.json was not saved`);
    return;
  }
  if (!current) fail('htmlparser2 has no domutils dependency');
  if (!fs.existsSync(backup)) fs.copyFileSync(htmlparser, backup);
  pkg.dependencies.domutils = RANGE;
  fs.writeFileSync(htmlparser, JSON.stringify(pkg, null, 2) + '\n');
}

function restore() {
  if (!fs.existsSync(backup)) return;
  fs.copyFileSync(backup, htmlparser);
  fs.rmSync(backup, { force: true });
}

const cmd = process.argv[2] || 'apply';
if (cmd === 'apply') apply();
else if (cmd === 'restore') restore();
else fail('usage: patch-bundled-domutils.mjs apply|restore');
