// ---------------------------------------------------------------------------
// Public entry point: `require('autodev-cli/mcp-secrets')` (package.json
// "exports" subpath). Adds one MCP server that carries a secret (a bearer
// header, env values) to a project WITHOUT a command line: `autodev mcp add
// --header=…` puts the bearer in `ps` and in error text. The desktop app calls
// this from a short-lived child that reads the spec from a 0600 temp file.
//
// Same steps as `autodev mcp add`: refuse a built-in name, save the user entry
// to .mcp.json, verify it was stored, propagate to every provider config.
// Stable contract (MCP_SECRETS_API): callers may rely on these names; the CLI
// internals behind them may move.
// ---------------------------------------------------------------------------

import { loadProjectUserMcp, saveProjectUserMcp, type McpJsonEntry } from './core/projectMcp';
import { ConfigManager } from './configManager';
import { builtinAddRefusal } from './commands/mcp';

/** Bumped only on a breaking change to this module's exports. */
export const MCP_SECRETS_API = 1;

export type McpServerSpec = McpJsonEntry;

/** Thrown with a message that is safe to show (it never contains the server's header / env values). */
export class McpSecretsError extends Error {
  constructor(message: string) { super(message); this.name = 'McpSecretsError'; }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Add (or replace) the user MCP server `name` in the project at `workspace` and
 * sync it to every provider. Throws McpSecretsError on a refused name, an
 * invalid spec, or when the entry was not stored.
 */
export function addProjectMcpServer(workspace: string, name: string, server: McpServerSpec, log: (m: string) => void = () => {}): void {
  if (typeof workspace !== 'string' || !workspace) { throw new McpSecretsError('mcp spec invalid: no workspace'); }
  if (typeof name !== 'string' || !name.trim()) { throw new McpSecretsError('mcp spec invalid: no server name'); }
  if (!isPlainObject(server)) { throw new McpSecretsError('mcp spec invalid: server must be an object'); }
  const refusal = builtinAddRefusal(workspace, name);
  if (refusal) { throw new McpSecretsError(refusal); }
  const user = loadProjectUserMcp(workspace);
  user[name] = server;
  saveProjectUserMcp(workspace, user);
  if (!loadProjectUserMcp(workspace)[name]) { throw new McpSecretsError('MCP server was not saved'); }
  ConfigManager.syncProjectMcpServers(workspace, log);
}

/** `addProjectMcpServer` from a parsed `{ workspace, name, server }` spec (the app's temp-file shape). */
export function addProjectMcpServerFromSpec(spec: unknown, log?: (m: string) => void): void {
  if (!isPlainObject(spec) || typeof spec['workspace'] !== 'string' || typeof spec['name'] !== 'string' || !isPlainObject(spec['server'])) {
    throw new McpSecretsError('mcp spec invalid');
  }
  addProjectMcpServer(spec['workspace'], spec['name'], spec['server'] as McpServerSpec, log);
}
