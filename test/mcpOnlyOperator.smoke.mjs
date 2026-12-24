// Offline smoke — the MCP-only OPERATOR wiring.
//
// A pure-MCP office agent (no autodev loop) — e.g. opencode/Kimi or Claude Code
// pointed at the office — depends entirely on WHICH office MCP the config sync
// wires in:
//
//   • Loop agent (mcpOnly:false, the default): the A2A REMOTE
//     (…/api/mcp/a2a) — messaging only. Fine, because a loop agent has its own
//     WebSocket presence + task loop.
//   • MCP-only agent (mcpOnly:true): the OPERATOR bridge —
//     `autodev mcp-operate <root>` (a local stdio server that speaks to
//     …/api/office-mcp). It registers presence AND exposes the full agent
//     toolkit (tasks/report/status) plus A2A, so the client is a real, online
//     office agent rather than a messaging-only, offline one.
//
// This locks that branch so the two agent types never silently collapse into
// one. Fully offline: HOME is redirected to a temp dir so the global copilot
// config write can't touch the real one; no network, no CLI binaries spawned.
// Run: node test/mcpOnlyOperator.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Sandbox HOME before importing anything that may resolve global config paths
// (ConfigManager writes ~/.copilot/mcp-config.json).
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-mcponly-home-'));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const { ConfigManager } = await import('../out/configManager.js');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };

function boundWorkspace(mcpOnly) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-mcponly-')));
  fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
  fs.writeFileSync(
    path.join(root, '.autodev', 'settings.json'),
    JSON.stringify({
      serverBaseUrl: 'wss://office.example/ws',
      serverApiKey: 'AGENTKEY',
      ...(mcpOnly ? { mcpOnly: true } : {}),
    }, null, 2),
  );
  return root;
}

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

// A global install writes `autodev mcp-operate .`. No real install (the usual
// npx launch, and CI images without a global autodev) writes
// `npx -y autodev-cli@latest mcp-operate <root>`. Both are the operator bridge.
function assertOperatorArgv(argv, root) {
  assert.ok(Array.isArray(argv), 'command is an argv list');
  assert.ok(argv.includes('mcp-operate'), 'via the mcp-operate bridge');
  assert.ok(!argv.includes('--url'), 'operator (office-mcp) default, not A2A');
  assert.ok(!argv.includes('--no-socket'), 'no hard-coded --no-socket; bridge self-skips at runtime via the presence lock');
  if (argv[0] === 'autodev' || argv[0] === 'autodev.cmd') {
    assert.strictEqual(argv[1], 'mcp-operate');
    assert.strictEqual(argv[2], '.', 'relative workspace path (portable config)');
  } else {
    assert.ok(argv[0] === 'npx' || argv[0] === 'npx.cmd', `unexpected bridge command ${argv[0]}`);
    assert.deepStrictEqual(argv.slice(1, 4), ['-y', 'autodev-cli@latest', 'mcp-operate']);
    assert.strictEqual(path.resolve(String(argv[4]).replace(/^"|"$/g, '')), path.resolve(root));
  }
}

function assertGrokBridge(toml) {
  assert.ok(/\[mcp_servers\.pixel-office\]/.test(toml), 'has a pixel-office mcp_servers block');
  assert.ok(/command\s*=\s*"(autodev|npx|npx\.cmd)"/.test(toml), 'grok bridges via autodev or npx');
  assert.ok(/"mcp-operate"/.test(toml), 'args include mcp-operate');
  assert.ok(!toml.includes('/api/mcp/a2a'), 'operator (office-mcp) default, not A2A');
  assert.ok(!toml.includes('--no-socket'), 'no hard-coded --no-socket; grok bridge self-skips at runtime via the presence lock');
  assert.ok(!toml.includes('AGENTKEY'), 'no api_key leaked into the grok config');
}

console.log('mcp-only operator wiring smoke');

// ---------------------------------------------------------------------------
// 1. Loop agent (default): A2A remote — messaging only.
// ---------------------------------------------------------------------------
ok('loop agent → pixel-office is the operator bridge (--no-socket) via the autodev CLI, no token', () => {
  const root = boundWorkspace(false);
  ConfigManager.syncProjectMcpServers(root);

  const oc = readJson(path.join(root, 'opencode.json'));
  const po = oc.mcp?.['pixel-office'];
  assert.ok(po, 'opencode.json has a pixel-office server');
  // Now a local stdio bridge (the CLI reads the key from settings) instead of a
  // remote http entry with an embedded Authorization: Bearer header.
  assert.strictEqual(po.type, 'local', 'loop agent uses the local CLI stdio bridge');
  assertOperatorArgv(po.command, root);
});

// ---------------------------------------------------------------------------
// 2. MCP-only agent: operator bridge — local stdio, full toolkit + presence.
// ---------------------------------------------------------------------------
ok('mcp-only agent → pixel-office is the OPERATOR bridge (autodev mcp-operate <root>)', () => {
  const root = boundWorkspace(true);
  ConfigManager.syncProjectMcpServers(root);

  const oc = readJson(path.join(root, 'opencode.json'));
  const po = oc.mcp?.['pixel-office'];
  assert.ok(po, 'opencode.json has a pixel-office server');
  assert.strictEqual(po.type, 'local', 'mcp-only agent uses a local stdio bridge');
  assertOperatorArgv(po.command, root);
  assert.strictEqual(po.enabled, true);
});

// ---------------------------------------------------------------------------
// 3. The operator carries no bearer token in the config file (it reads the
//    workspace binding), unlike the A2A remote's Authorization header.
// ---------------------------------------------------------------------------
ok('mcp-only operator entry leaks no api_key into the provider config', () => {
  const root = boundWorkspace(true);
  ConfigManager.syncProjectMcpServers(root);

  const raw = fs.readFileSync(path.join(root, 'opencode.json'), 'utf8');
  assert.ok(!raw.includes('AGENTKEY'), 'no api_key written into opencode.json for the operator bridge');

  // And it is mirrored into the canonical .mcp.json as a built-in.
  const mcp = readJson(path.join(root, '.mcp.json'));
  const entry = mcp.mcpServers?.['pixel-office'] ?? mcp['pixel-office'];
  assert.ok(entry, '.mcp.json carries the pixel-office built-in');
});

// ---------------------------------------------------------------------------
// 3b. Grok gets the SAME operator wiring — the mcp-only fix must not be
//     opencode-only. Grok's config is TOML (.grok/config.toml), a separate
//     writer, so it needs its own assertion.
// ---------------------------------------------------------------------------
ok('grok loop agent → .grok/config.toml pixel-office is the CLI operator bridge (no token)', () => {
  const root = boundWorkspace(false);
  ConfigManager.syncProjectMcpServers(root);
  assertGrokBridge(fs.readFileSync(path.join(root, '.grok', 'config.toml'), 'utf8'));
});

ok('grok mcp-only agent → .grok/config.toml pixel-office is the operator command', () => {
  const root = boundWorkspace(true);
  ConfigManager.syncProjectMcpServers(root);
  assertGrokBridge(fs.readFileSync(path.join(root, '.grok', 'config.toml'), 'utf8'));
});

// ---------------------------------------------------------------------------
// 4. Both modes bridge to the operator (full toolkit, no token, no A2A) with an
//    IDENTICAL managed config. The presence socket is no longer baked in via the
//    static mcpOnly guess (which mis-flagged office/`setup`-bound agents OFFLINE);
//    the bridge decides at RUNTIME from ws-presence.lock — poll-only when a live
//    loop owns the slug, presence socket otherwise. See configManager.ts.
// ---------------------------------------------------------------------------
ok('loop and mcp-only share one config; presence is a runtime decision', () => {
  const loop = boundWorkspace(false);
  const only = boundWorkspace(true);
  ConfigManager.syncProjectMcpServers(loop);
  ConfigManager.syncProjectMcpServers(only);
  const a = readJson(path.join(loop, 'opencode.json')).mcp['pixel-office'];
  const b = readJson(path.join(only, 'opencode.json')).mcp['pixel-office'];
  assert.strictEqual(a.type, 'local');
  assert.strictEqual(b.type, 'local');
  assert.ok(!a.command.includes('--url') && !b.command.includes('--url'), 'both use the operator (office-mcp) default');
  // --no-socket is never hard-coded in either mode now (runtime lock decides).
  assert.ok(!a.command.includes('--no-socket'), 'loop config carries no baked-in --no-socket');
  assert.ok(!b.command.includes('--no-socket'), 'mcp-only config carries no baked-in --no-socket');
  assert.deepStrictEqual(a.command, b.command, 'both modes produce the identical managed config');
});

console.log(`\n${pass} checks passed`);
