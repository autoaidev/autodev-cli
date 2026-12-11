// Offline smoke — `autodev deprovision` must STICK on a still-bound workspace.
//
// The bug: deprovision stripped pixel-office from every config, but the workspace
// was still bound (wsUrl set), so the very next MCP sync (loop start, any
// `autodev mcp …`, an office mcp_update) re-created it. deprovision now also
// records the existing built-in opt-out (disabledBuiltinMcp: ["pixel-office"],
// the same switch `autodev mcp disable pixel-office` sets), which the sync
// honours. `autodev mcp enable pixel-office` clears it again.
//
// Uses a FAKE placeholder token and an isolated HOME — no real credentials, and
// the real ~/.claude.json is never touched.
// Run: node test/deprovisionPersists.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, '..', 'bin', 'autodev.js');

const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-deprovp-home-')));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const { deprovisionCommand } = await import('../out/commands/deprovision.js');
const { ConfigManager } = await import('../out/configManager.js');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };
const r = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

// Placeholder binding — not a real token or host.
const FAKE_WS_URL = 'wss://office.example.invalid/ws?token=agt_FAKE_PLACEHOLDER_TOKEN&endpoint=fake-agent';

function boundWorkspace(extra = {}) {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-deprovp-ws-')));
  fs.mkdirSync(path.join(ws, '.autodev'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.autodev', 'settings.json'),
    JSON.stringify({ wsUrl: FAKE_WS_URL, gitEnabled: true, someUnmodelledKey: 'keep-me', ...extra }, null, 2));
  return ws;
}
const settings = (ws) => r(path.join(ws, '.autodev', 'settings.json'));
const hasOffice = (ws) => {
  const mcp = r(path.join(ws, '.mcp.json')).mcpServers;
  const oc = r(path.join(ws, 'opencode.json')).mcp ?? {};
  const toml = fs.readFileSync(path.join(ws, '.grok', 'config.toml'), 'utf8');
  const enabled = r(path.join(HOME, '.claude.json')).projects?.[ws]?.enabledMcpjsonServers ?? [];
  return {
    mcp: !!mcp['pixel-office'], opencode: !!oc['pixel-office'],
    grok: /\[mcp_servers\.pixel-office\]/.test(toml), claude: enabled.includes('pixel-office'),
  };
};
const deprovision = async (...args) => {
  const program = new Command();
  program.exitOverride();
  deprovisionCommand(program);
  await program.parseAsync(['node', 'autodev', 'deprovision', ...args]);
};
const cli = (...args) => spawnSync(process.execPath, [BIN, ...args], {
  env: { ...process.env, HOME, USERPROFILE: HOME, NO_COLOR: '1' }, encoding: 'utf8', timeout: 60000,
});

console.log('deprovision persists across sync');

// ── Bound workspace: sync puts pixel-office everywhere ──────────────────────
const ws = boundWorkspace();
ConfigManager.syncProjectMcpServers(ws);
ok('precondition: a bound workspace gets pixel-office on sync', () => {
  assert.deepStrictEqual(hasOffice(ws), { mcp: true, opencode: true, grok: true, claude: true });
});

// ── --dry-run must not record the opt-out ───────────────────────────────────
await deprovision(ws, '--dry-run');
ok('--dry-run writes no opt-out', () => {
  assert.ok(!(settings(ws).disabledBuiltinMcp ?? []).includes('pixel-office'));
  assert.ok(hasOffice(ws).mcp, 'nothing removed in dry-run');
});

// ── Real deprovision, then the sync that used to resurrect it ───────────────
await deprovision(ws);
ok('deprovision records disabledBuiltinMcp: ["pixel-office"] and keeps the binding', () => {
  const s = settings(ws);
  assert.ok(s.disabledBuiltinMcp.includes('pixel-office'), 'opt-out persisted');
  assert.strictEqual(s.wsUrl, FAKE_WS_URL, 'workspace stays bound (loop/presence unaffected)');
  assert.strictEqual(s.someUnmodelledKey, 'keep-me', 'other raw keys preserved');
  assert.strictEqual(s.gitEnabled, true, 'settings preserved');
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(path.join(ws, '.autodev', 'settings.json')).mode & 0o777, 0o600, 'settings stay 0600');
  }
});

ConfigManager.syncProjectMcpServers(ws);
ok('the next sync does NOT re-create pixel-office anywhere', () => {
  assert.deepStrictEqual(hasOffice(ws), { mcp: false, opencode: false, grok: false, claude: false });
});

ok('core built-ins are unaffected', () => {
  assert.ok(r(path.join(ws, '.mcp.json')).mcpServers.memory, 'memory still synced');
});

await deprovision(ws);
ok('a second deprovision is a no-op (opt-out not duplicated)', () => {
  assert.deepStrictEqual(settings(ws).disabledBuiltinMcp.filter((n) => n === 'pixel-office'), ['pixel-office']);
});

// ── Re-enable brings it back ────────────────────────────────────────────────
ok('`autodev mcp enable pixel-office` clears the opt-out and restores it', () => {
  const res = cli('mcp', 'enable', 'pixel-office', ws);
  assert.strictEqual(res.status, 0, `enable should succeed:\n${res.stderr}`);
  assert.ok(!(settings(ws).disabledBuiltinMcp ?? []).includes('pixel-office'), 'opt-out cleared');
  assert.deepStrictEqual(hasOffice(ws), { mcp: true, opencode: true, grok: true, claude: true });
});

// ── --no-workspace and unbound workspaces never get an opt-out ──────────────
const ws2 = boundWorkspace();
await deprovision(ws2, '--no-workspace');
ok('--no-workspace leaves the workspace settings alone', () => {
  assert.strictEqual(settings(ws2).disabledBuiltinMcp, undefined);
});

const unbound = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-deprovp-unbound-')));
await deprovision(unbound);
ok('an unbound workspace gets no settings file written', () => {
  assert.ok(!fs.existsSync(path.join(unbound, '.autodev', 'settings.json')));
});

console.log(`\n${pass} checks passed`);
