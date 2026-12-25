// Fails when a command or option from `autodev --help` is missing in docs/commands.md.
// Regenerate with: npm run build && npm run docs:commands
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectCommandTree } from '../scripts/command-help.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const md = fs.readFileSync(path.join(repo, 'docs', 'commands.md'), 'utf8');

function sectionOf(title) {
  const heading = `## ${title}\n`;
  const start = md.indexOf(heading);
  if (start < 0) return '';
  const rest = md.slice(start + heading.length);
  const next = rest.search(/\n## /);
  return heading + (next < 0 ? rest : rest.slice(0, next));
}

const tree = collectCommandTree(repo);
assert.ok(tree.length >= 40, `expected the full command tree, got ${tree.length}`);
assert.match(md, /npm run docs:commands/);

const missing = [];
for (const node of tree) {
  const section = sectionOf(node.title);
  if (!section) {
    missing.push(`missing section: ${node.title}`);
    continue;
  }
  for (const alias of node.aliases) {
    if (!section.includes(`\`${alias}\``)) missing.push(`${node.title} alias ${alias}`);
  }
  for (const flag of node.longFlags) {
    if (!section.includes(flag)) missing.push(`${node.title} option ${flag}`);
  }
}

const required = ['cleanup', 'mcp doctor', 'office', 'session-show', 'harness cancel', 'remote run', 'logout'];
for (const title of required.map((t) => `autodev ${t}`)) {
  if (!sectionOf(title)) missing.push(`missing required command: ${title}`);
}
for (const flag of ['--yes', '--older-than', '--mcp-only', '--all', '--no-version-probe', '--repair']) {
  if (!md.includes(flag)) missing.push(`missing flag somewhere: ${flag}`);
}

if (missing.length) {
  console.error(missing.join('\n'));
  process.exit(1);
}

console.log(`  ✓ docs/commands.md covers ${tree.length} commands`);
