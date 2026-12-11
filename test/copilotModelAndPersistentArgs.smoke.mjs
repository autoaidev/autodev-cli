// Offline smoke — copilot model / session name / per-workspace MCP reach EVERY
// copilot spawn path, not only the per-turn `copilot … -p` command.
//
// THE BUGS:
//   - copilot-sdk never passed `copilotModel` to the SDK session → always ran
//     the account default model.
//   - persistent copilot-cli (the long-lived in-process LocalSession, default ON)
//     dropped `sessionName` AND the per-workspace MCP config
//     (.autodev/copilot-mcp.json, see f2453ea) that the per-turn command passes
//     with `--name` / `--additional-mcp-config @<file>`.
//
// THE FIX: one helper (cli.ts copilotLaunchOptions) decides model / name / MCP
// file for both paths; sdk.ts buildCopilotSessionOptions maps it onto the SDK's
// own SessionOptions fields (`model`, `name`, `mcpServers` + envValueMode).
//
// No real copilot is spawned and the SDK is never loaded: the persistent sender
// is swapped for a spy via the __set*SenderForTest seams. Placeholder values only.
//
// Run: node test/copilotModelAndPersistentArgs.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const {
  CopilotCliProvider, CopilotSdkProvider, __setCopilotCliSenderForTest, __setCopilotSdkSenderForTest,
} = await import('../out/providers/copilot/ProviderManager.js');
const { __setCopilotCliPersistentForTest, buildCopilotSessionOptions } = await import('../out/providers/copilot/sdk.js');
const { copilotLaunchOptions } = await import('../out/providers/copilot/cli.js');
const { copilotMcpConfigPath } = await import('../out/configManager.js');
const { DispatchRequestFactory } = await import('../out/providers/base/factories.js');
const { SETTINGS_DEFAULTS } = await import('../out/core/settingsLoader.js');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };
const ctx = { log: () => {}, launcher: { launch() {} }, showOutput: () => {} };

console.log('copilot: model + session name + per-workspace MCP on every spawn path');

// A workspace whose MCP sync has written .autodev/copilot-mcp.json.
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-copilot-args-')));
const MCP_FILE = copilotMcpConfigPath(ROOT);
fs.mkdirSync(path.dirname(MCP_FILE), { recursive: true });
const SERVERS = {
  'pixel-office': { type: 'local', command: 'autodev', args: ['mcp-operate', ROOT], env: { PLACEHOLDER: 'x' }, tools: ['*'], timeout: 90000 },
  remote: { type: 'http', url: 'https://mcp.example.invalid/mcp', tools: ['*'], timeout: 90000 },
};
fs.writeFileSync(MCP_FILE, JSON.stringify({ mcpServers: SERVERS }));

const settings = { ...SETTINGS_DEFAULTS, hooksEnabled: false, copilotModel: 'gpt-placeholder-1', sessionName: 'Agent Placeholder' };
const req = DispatchRequestFactory.make({ root: ROOT, settings });

// ---------------------------------------------------------------------------
// 1. The shared helper.
// ---------------------------------------------------------------------------
ok('copilotLaunchOptions: model + name + MCP file (only when the file exists)', () => {
  assert.deepEqual(copilotLaunchOptions(ROOT, settings),
    { model: 'gpt-placeholder-1', sessionName: 'Agent Placeholder', mcpConfigFile: MCP_FILE });
  assert.deepEqual(copilotLaunchOptions(ROOT, { copilotModel: '  ', sessionName: '' }, () => false),
    { model: undefined, sessionName: undefined, mcpConfigFile: undefined });
});

// ---------------------------------------------------------------------------
// 2. Per-turn command (persistence OFF) — the reference behaviour.
// ---------------------------------------------------------------------------
await (async () => {
  __setCopilotCliPersistentForTest(false);
  const off = await new CopilotCliProvider().dispatch(req, ctx);
  ok('per-turn copilot-cli command carries --model, --name and --additional-mcp-config', () => {
    assert.ok(off.command.includes('--model=gpt-placeholder-1'));
    assert.ok(off.command.includes('--name "Agent Placeholder"'));
    assert.ok(off.command.includes(`--additional-mcp-config ${JSON.stringify('@' + MCP_FILE)}`));
  });
  __setCopilotCliPersistentForTest(null);
})();

// ---------------------------------------------------------------------------
// 3. Persistent copilot-cli (persistence ON) — must get the SAME options.
// ---------------------------------------------------------------------------
await (async () => {
  let launch = null;
  __setCopilotCliSenderForTest((...args) => { launch = args[7]; });
  __setCopilotCliPersistentForTest(true);
  const on = await new CopilotCliProvider().dispatch(req, ctx);
  ok('persistent copilot-cli hands the sender model + session name + MCP file', () => {
    assert.equal(on.command, undefined, 'no per-turn command');
    assert.deepEqual(launch, copilotLaunchOptions(ROOT, settings), 'identical to the per-turn options');
  });
  ok('…which become LocalSession options: name + mcpServers (direct env) + model', () => {
    const o = buildCopilotSessionOptions(ROOT, { placeholder: true }, launch);
    assert.equal(o.name, 'Agent Placeholder');
    assert.equal(o.model, 'gpt-placeholder-1');
    assert.deepEqual(o.mcpServers, SERVERS);
    assert.equal(o.envValueMode, 'direct', 'env values in the file are literals');
    assert.equal(o.workingDirectory, ROOT);
    assert.equal(typeof o.permissionRequestHandler, 'function', 'still auto-approves');
  });
  __setCopilotCliSenderForTest(null);
  __setCopilotCliPersistentForTest(null);
})();

// ---------------------------------------------------------------------------
// 4. copilot-sdk — the model now reaches the session.
// ---------------------------------------------------------------------------
await (async () => {
  let launch = null;
  __setCopilotSdkSenderForTest((...args) => { launch = args[7]; });
  await new CopilotSdkProvider().dispatch(req, ctx);
  ok('copilot-sdk passes copilotModel into the session options', () => {
    assert.equal(launch?.model, 'gpt-placeholder-1');
    assert.equal(buildCopilotSessionOptions(ROOT, {}, launch).model, 'gpt-placeholder-1');
  });
  __setCopilotSdkSenderForTest(null);
})();

// ---------------------------------------------------------------------------
// 5. Nothing set → no model/name/MCP keys (SDK defaults, as before).
// ---------------------------------------------------------------------------
ok('unset model/name and missing or malformed MCP file add nothing', () => {
  const bare = buildCopilotSessionOptions(ROOT, {}, {});
  for (const k of ['model', 'name', 'mcpServers', 'envValueMode']) { assert.ok(!(k in bare), `${k} absent`); }
  const bad = path.join(ROOT, '.autodev', 'bad.json');
  fs.writeFileSync(bad, '{not json');
  assert.ok(!('mcpServers' in buildCopilotSessionOptions(ROOT, {}, { mcpConfigFile: bad })));
  assert.ok(!('mcpServers' in buildCopilotSessionOptions(ROOT, {}, { mcpConfigFile: path.join(ROOT, 'missing.json') })));
});

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${pass} passed`);
