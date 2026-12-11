// Offline smoke — `autodev mcp add <built-in name>` must REFUSE (exit non-zero)
// instead of printing "Added" and then losing the entry on the next sync.
//
// Why refuse rather than store a kind:'user' override: built-in names are owned
// by syncProjectMcpServers. Its mis-tag heal deletes any user-tagged entry whose
// name is a core built-in (memory, playwright, …), and pixel-office is
// regenerated from the office binding (replaceProjectBuiltinMcp overwrites a
// same-named user entry). So a "user override" of a built-in can't survive.
//
// Locks:
//   - `mcp add memory …` / `mcp add pixel-office …` exit 1 with a clear message and
//     leave .mcp.json untouched;
//   - the sync really does drop a user-tagged `memory` (the reason we refuse);
//   - an ordinary name still adds fine and survives a resync.
// Run: node test/mcpAddBuiltin.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, '..', 'bin', 'autodev.js');

// Isolated HOME: the sync writes ~/.claude.json (enabledMcpjsonServers) — never
// touch the real one.
const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-mcpaddbi-home-')));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const pm = await import('../out/core/projectMcp.js');
const { ConfigManager } = await import('../out/configManager.js');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };
const ws = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-mcpaddbi-')));
const mcpFile = (root) => path.join(root, '.mcp.json');
const servers = (root) => JSON.parse(fs.readFileSync(mcpFile(root), 'utf8')).mcpServers;

const cli = (...args) => spawnSync(process.execPath, [BIN, ...args], {
  env: { ...process.env, HOME, USERPROFILE: HOME, NO_COLOR: '1' },
  encoding: 'utf8', timeout: 60000,
});

console.log('mcp add refuses built-in names');

ok('`mcp add memory` exits non-zero with a clear message and writes nothing', () => {
  const root = ws();
  const r = cli('mcp', 'add', 'memory', root, '--command', 'npx', '--arg=-y', '--arg', 'some-other-memory');
  assert.notStrictEqual(r.status, 0, 'must exit non-zero');
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /"memory" is a built-in MCP server/, 'explains why');
  assert.ok(!/Added MCP server/.test(out), 'must not claim success');
  assert.ok(!fs.existsSync(mcpFile(root)), '.mcp.json not written');
});

ok('`mcp add pixel-office` is refused and points at enable/disable', () => {
  const root = ws();
  const r = cli('mcp', 'add', 'pixel-office', root, '--url', 'https://example.invalid/mcp');
  assert.notStrictEqual(r.status, 0, 'must exit non-zero');
  assert.match(`${r.stdout}${r.stderr}`, /autodev mcp enable pixel-office/, 'points at the toggle');
  assert.ok(!fs.existsSync(mcpFile(root)), '.mcp.json not written');
});

ok('`mcp add` on a name already tagged builtin in .mcp.json is refused, file unchanged', () => {
  const root = ws();
  ConfigManager.syncProjectMcpServers(root);              // seeds the core built-ins
  const before = fs.readFileSync(mcpFile(root), 'utf8');
  const r = cli('mcp', 'add', 'playwright', root, '--command', 'npx', '--arg', 'x');
  assert.notStrictEqual(r.status, 0, 'must exit non-zero');
  assert.strictEqual(fs.readFileSync(mcpFile(root), 'utf8'), before, '.mcp.json untouched');
});

ok('why: the sync drops a user-tagged entry named like a core built-in', () => {
  const root = ws();
  pm.saveProjectUserMcp(root, { memory: { command: 'npx', args: ['custom-memory'] } });
  assert.strictEqual(servers(root).memory._meta.kind, 'user', 'stored as user first');
  ConfigManager.syncProjectMcpServers(root);
  const m = servers(root).memory;
  assert.strictEqual(m._meta.kind, 'builtin', 'replaced by the built-in');
  assert.ok(!m.args.includes('custom-memory'), 'the user override is gone');
});

ok('an ordinary name still adds (exit 0) and survives a resync', () => {
  const root = ws();
  const r = cli('mcp', 'add', 'fs', root, '--command', 'npx', '--arg=-y', '--arg', '@modelcontextprotocol/server-filesystem');
  assert.strictEqual(r.status, 0, `add should succeed:\n${r.stderr}`);
  assert.strictEqual(servers(root).fs._meta.kind, 'user');
  const r2 = cli('mcp', 'resync', root);
  assert.strictEqual(r2.status, 0, 'resync ok');
  assert.ok(servers(root).fs, 'user entry survives the sync');
});

console.log(`\n${pass} checks passed`);
