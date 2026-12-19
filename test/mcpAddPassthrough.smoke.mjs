// Offline smoke — `autodev mcp add <name> --command <c> -- <args…>` must save the args
// after `--` as the server's args in <cwd>/.mcp.json.
//
// Bug (fixed 1.10.8): commander merges operands before and after `--`, so in
// `mcp add demo-server --command echo -- --version` the `--version` became the optional
// [path]; the server was written to ./--version/.mcp.json while the CLI printed
// "Added" and exited 0, and `mcp list` in the real folder showed nothing.
//
// Locks:
//   - args after `--` land in args (after any --arg values), in the cwd's .mcp.json;
//   - an explicit [path] before `--` is still honoured;
//   - a [path] that is not an existing directory is refused (exit 1, nothing written);
//   - `--` args without --command are refused;
//   - `--arg` alone still works.
// Run: node test/mcpAddPassthrough.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, '..', 'bin', 'autodev.js');
const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-mcpaddpt-home-')));

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };
const ws = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-mcpaddpt-')));
const mcpFile = (root) => path.join(root, '.mcp.json');
const servers = (root) => JSON.parse(fs.readFileSync(mcpFile(root), 'utf8')).mcpServers;
const cli = (cwd, ...args) => spawnSync(process.execPath, [BIN, ...args], {
  cwd, env: { ...process.env, HOME, USERPROFILE: HOME, NO_COLOR: '1' },
  encoding: 'utf8', timeout: 60000,
});

console.log('mcp add -- passthrough args');

ok('`mcp add demo-server --command echo -- --version` writes args to the cwd .mcp.json', () => {
  const root = ws();
  const r = cli(root, 'mcp', 'add', 'demo-server', '--command', 'echo', '--', '--version');
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.ok(!fs.existsSync(path.join(root, '--version')), 'no stray --version folder');
  const e = servers(root)['demo-server'];
  assert.ok(e, 'entry written');
  assert.strictEqual(e.command, 'echo');
  assert.deepStrictEqual(e.args, ['--version']);
  const l = cli(root, 'mcp', 'list');
  assert.match(l.stdout + l.stderr, /demo-server/, 'mcp list shows it');
});

ok('--arg values come first, then the `--` args; explicit [path] honoured', () => {
  const root = ws();
  const r = cli(os.tmpdir(), 'mcp', 'add', 'x2', root, '--command', 'npx', '--arg=-y', '--', 'pkg@1', '--flag', 'v');
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.deepStrictEqual(servers(root).x2.args, ['-y', 'pkg@1', '--flag', 'v']);
});

ok('a [path] that is not a directory is refused and writes nothing', () => {
  const root = ws();
  const r = cli(root, 'mcp', 'add', 'x3', 'no-such-dir', '--command', 'echo');
  assert.notStrictEqual(r.status, 0);
  assert.ok(!/Added MCP server/.test(r.stdout + r.stderr), 'must not claim success');
  assert.ok(!fs.existsSync(path.join(root, 'no-such-dir')), 'folder not created');
  assert.ok(!fs.existsSync(mcpFile(root)));
});

ok('`--` args without --command are refused', () => {
  const root = ws();
  const r = cli(root, 'mcp', 'add', 'x4', '--url', 'https://example.invalid/mcp', '--', 'a');
  assert.notStrictEqual(r.status, 0);
  assert.ok(!fs.existsSync(mcpFile(root)));
});

ok('`--arg hello` still works', () => {
  const root = ws();
  const r = cli(root, 'mcp', 'add', 'x5', '--command', 'echo', '--arg', 'hello');
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.deepStrictEqual(servers(root).x5.args, ['hello']);
});

console.log(`\nmcpAddPassthrough: ${pass} passed`);
