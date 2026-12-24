// Offline smoke — binding a workspace to an office must write the pixel-office
// (office) MCP server, not just the credential-free built-ins.
//
// The bug: `autodev --setup-url=…` (and `--connect=…`) saved the binding and set
// up the credential-free built-ins (memory/playwright/…) but left the *office*
// MCP server unconfigured — it was only written lazily, whenever the loop next
// started, and could miss its (origin && key) guard. A user reported "it set up
// the others but not the pixel office mcp". applyWsUrl/applySetupUrl now sync the
// MCP config as part of binding. This locks that the office entry lands.
// Run: node test/setupWritesOfficeMcp.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { applyWsUrl } = await import('../out/connect.js');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };

function bind() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-setup-mcp-')));
  // A real bind URL: token + endpoint embedded (what the office hands out).
  applyWsUrl(d, 'wss://example.test/ws?token=agt_TESTKEY1234567890&endpoint=demo');
  return { mcp: JSON.parse(fs.readFileSync(path.join(d, '.mcp.json'), 'utf8')), root: d };
}

console.log('setup writes office MCP smoke');

const { mcp, root } = bind();
const servers = mcp.mcpServers ?? mcp.servers ?? {};

ok('the pixel-office (office) MCP server is written on bind', () => {
  assert.ok(servers['pixel-office'], 'pixel-office entry must exist after binding — this is the whole bug');
});

ok('it is the CLI operator bridge (office-mcp) — NO bearer token in the file', () => {
  const po = servers['pixel-office'];
  // Stdio bridge, not a remote http entry. `autodev` when that command is a real
  // install on PATH; otherwise `npx -y autodev-cli@latest mcp-operate <root>`.
  assert.ok(po.command === 'autodev' || po.command === 'npx' || po.command === 'npx.cmd', po.command);
  assert.ok(Array.isArray(po.args), 'has args');
  assert.ok(po.args.includes('mcp-operate'), 'uses the mcp-operate bridge');
  if (po.command === 'autodev') {
    assert.strictEqual(po.args[1], '.', 'relative workspace path so the config is portable');
  } else {
    assert.deepStrictEqual(po.args.slice(0, 3), ['-y', 'autodev-cli@latest', 'mcp-operate']);
    assert.strictEqual(path.resolve(String(po.args[3]).replace(/^"|"$/g, '')), root);
  }
  assert.ok(!po.args.includes('--url'), 'operator (office-mcp) default — the full toolkit, not the A2A endpoint');
  // --no-socket is no longer baked in: the bridge self-skips its presence socket
  // at RUNTIME when a live loop owns the slug (ws-presence.lock). See configManager.ts.
  assert.ok(!po.args.includes('--no-socket'), 'no hard-coded --no-socket; presence is a runtime decision via the lock');
  // The whole point: the token lives in .autodev/settings.json, never here.
  assert.strictEqual(po.type, undefined, 'not a remote http entry');
  assert.strictEqual(po.headers, undefined, 'no headers block');
  assert.ok(!JSON.stringify(po).includes('agt_'), 'the agent key must NOT appear in .mcp.json');
});

ok('the credential-free built-ins are still there (no regression)', () => {
  for (const name of ['memory', 'playwright', 'sequential-thinking']) {
    assert.ok(servers[name], `${name} must still be present`);
  }
});

console.log(`\n${pass} checks passed`);
