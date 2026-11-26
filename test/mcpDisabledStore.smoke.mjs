// Offline smoke — a DISABLED MCP server must never be written to .mcp.json.
// Claude Code / grok read .mcp.json directly and ignore our `enabled:false` flag,
// so an unchecked server (e.g. Jira) used to stay live. Disabled entries now live
// in the owner-only side store .autodev/mcp-disabled.json, credentials intact.
//
// This locks:
//   - saving a disabled user entry keeps it OUT of .mcp.json and IN the side store;
//   - loadProjectUserMcp still returns it (enabled:false) so the UI form stays filled;
//   - re-enabling moves it back to .mcp.json with its env/credentials, and the side
//     store is removed once empty;
//   - a LEGACY .mcp.json with an enabled:false entry is migrated out on the next sync;
//   - syncProjectMcpServers never propagates the disabled server to provider configs.
// Run: node test/mcpDisabledStore.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-mcpdis-home-')));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const pm = await import('../out/core/projectMcp.js');
const { ConfigManager } = await import('../out/configManager.js');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };
const ws = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-mcpdis-')));
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const mcpServers = (root) => readJson(path.join(root, '.mcp.json')).mcpServers;
const sideFile = (root) => path.join(root, '.autodev', 'mcp-disabled.json');

const JIRA = { command: 'uvx', args: ['mcp-atlassian'], env: { JIRA_URL: 'https://x.atlassian.net', JIRA_API_TOKEN: 'secret-tok' } };

console.log('mcpDisabledStore');

ok('disabled entry stays out of .mcp.json but is kept in the side store', () => {
  const root = ws();
  pm.saveProjectUserMcp(root, { jira: { ...JIRA, enabled: false }, fetch: { command: 'uvx', args: ['mcp-server-fetch'] } });
  const m = mcpServers(root);
  assert.ok(!('jira' in m), '.mcp.json must not contain the disabled jira');
  assert.ok('fetch' in m, 'enabled entry is in .mcp.json');
  const side = readJson(sideFile(root)).mcpServers;
  assert.strictEqual(side.jira.env.JIRA_API_TOKEN, 'secret-tok', 'credentials preserved');
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(sideFile(root)).mode & 0o777, 0o600, 'side store is owner-only');
  }
  const user = pm.loadProjectUserMcp(root);
  assert.strictEqual(user.jira.enabled, false, 'still listed as disabled');
  assert.strictEqual(user.jira.env.JIRA_API_TOKEN, 'secret-tok');
});

ok('re-enabling moves it back with credentials and removes the empty side store', () => {
  const root = ws();
  pm.saveProjectUserMcp(root, { jira: { ...JIRA, enabled: false } });
  const user = pm.loadProjectUserMcp(root);
  delete user.jira.enabled;
  pm.saveProjectUserMcp(root, user);
  assert.strictEqual(mcpServers(root).jira.env.JIRA_API_TOKEN, 'secret-tok');
  assert.ok(!fs.existsSync(sideFile(root)), 'empty side store deleted');
});

ok('removing a disabled entry deletes it from the side store', () => {
  const root = ws();
  pm.saveProjectUserMcp(root, { jira: { ...JIRA, enabled: false } });
  assert.strictEqual(pm.removeProjectUserMcp(root, 'jira'), true);
  assert.ok(!('jira' in pm.loadProjectAllMcp(root)));
  assert.ok(!fs.existsSync(sideFile(root)));
});

ok('legacy enabled:false in .mcp.json is migrated out on sync and not propagated', () => {
  const root = ws();
  fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({
    mcpServers: { jira: { ...JIRA, enabled: false, _meta: { kind: 'user', name: 'jira' } } },
  }));
  ConfigManager.syncProjectMcpServers(root, () => {});
  assert.ok(!('jira' in mcpServers(root)), 'migrated out of .mcp.json');
  assert.strictEqual(readJson(sideFile(root)).mcpServers.jira.env.JIRA_API_TOKEN, 'secret-tok');
  const vs = readJson(path.join(root, '.vscode', 'mcp.json')).servers;
  assert.ok(!('jira' in vs), 'not in .vscode/mcp.json');
  const oc = path.join(root, 'opencode.json');
  if (fs.existsSync(oc)) assert.ok(!('jira' in (readJson(oc).mcp || {})), 'not in opencode.json');
  assert.ok(Object.keys(mcpServers(root)).length > 0, 'built-ins still written');
});

console.log(`\n${pass} passed`);
