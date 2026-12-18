// Offline smoke — `autodev init` / the dispatcher keep agent CLI folders and
// AutoDev state out of git via one shared .gitignore list.
// Run: node test/projectGitignore.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { ensureProjectGitignore, PROJECT_GITIGNORE_ENTRIES } = await import('../out/core/projectGitignore.js');
let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };
const ws = () => fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-gi-'));
const lines = (root) => fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split('\n');

console.log('projectGitignore');

ok('fresh project gets .claude/, .grok/ and .autodev/', () => {
  const root = ws();
  const added = ensureProjectGitignore(root);
  for (const e of ['.claude/', '.grok/', '.autodev/', '.mcp.json', 'CLAUDE.md', '.opencode/', '.github/copilot/settings.json', '.github/copilot-instructions.md', '.vscode/autodev.json', '.env', 'SOUL.md']) {
    assert.ok(lines(root).includes(e), `${e} in .gitignore`);
    assert.ok(added.includes(e));
  }
  assert.strictEqual(added.length, PROJECT_GITIGNORE_ENTRIES.length);
});

ok('idempotent: second run adds nothing and keeps user lines', () => {
  const root = ws();
  fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules\n/.claude\n.grok\n');
  const added = ensureProjectGitignore(root);
  assert.ok(!added.includes('.claude/'), '/.claude counts as present');
  assert.ok(!added.includes('.grok/'), '.grok counts as present');
  assert.ok(lines(root).includes('node_modules'));
  assert.deepStrictEqual(ensureProjectGitignore(root), []);
});

ok('appends a newline to a file without one', () => {
  const root = ws();
  fs.writeFileSync(path.join(root, '.gitignore'), 'dist');
  ensureProjectGitignore(root, ['.claude/']);
  assert.strictEqual(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), 'dist\n.claude/\n');
});

console.log(`\n${pass} passed`);
