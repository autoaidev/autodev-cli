// ---------------------------------------------------------------------------
// mcpConfigFiles — every file in a workspace where AutoDev (the CLI's MCP sync,
// the attached-folder sync, the desktop app, the VS Code extension) writes stdio
// MCP entries, and a read-only loader for them. Mirrors the writers:
//   ConfigManager.syncProjectMcpServers: .mcp.json, .vscode/mcp.json, opencode.json,
//     .autodev/copilot-mcp.json (copilotMcpConfigPath), .grok/config.toml
//   ConfigManager.syncAttachedMcp (attachedPaths): .autodev/claude-mcp.json,
//     .autodev/opencode/opencode.json, .autodev/copilot-mcp.json, and the app's
//     key-less office entry .autodev/office-mcp.json
// plus files other MCP clients read the same entries from (.cursor/mcp.json, the
// older VS Code `mcp.servers` in .vscode/settings.json, .github/copilot/settings*.json).
// Never writes; values are returned as found and must be masked before display.
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as path from 'path';
import { readJsonConfig } from './jsoncFile';
import { attachedPaths } from './attachedFolder';

export type McpConfigFormat = 'servers' | 'opencode' | 'grok-toml';

export interface McpConfigLocation {
  /** Path relative to the workspace, `/`-separated. */
  rel: string;
  file: string;
  format: McpConfigFormat;
  /** Object path to the server map (JSON formats). */
  keyPath: string[];
  /** Who reads it. */
  client: string;
}

export function mcpConfigLocations(root: string): McpConfigLocation[] {
  const a = attachedPaths(root);
  const loc = (file: string, format: McpConfigFormat, keyPath: string[], client: string): McpConfigLocation => ({
    rel: path.relative(root, file).split(path.sep).join('/'), file, format, keyPath, client,
  });
  return [
    loc(path.join(root, '.mcp.json'), 'servers', ['mcpServers'], 'Claude Code, grok'),
    loc(path.join(root, '.vscode', 'mcp.json'), 'servers', ['servers'], 'VS Code'),
    loc(path.join(root, '.vscode', 'settings.json'), 'servers', ['mcp', 'servers'], 'VS Code (settings)'),
    loc(path.join(root, '.cursor', 'mcp.json'), 'servers', ['mcpServers'], 'Cursor'),
    loc(path.join(root, 'opencode.json'), 'opencode', ['mcp'], 'opencode'),
    loc(path.join(root, '.autodev', 'copilot-mcp.json'), 'servers', ['mcpServers'], 'Copilot CLI'),
    loc(path.join(root, '.github', 'copilot', 'settings.json'), 'servers', ['mcpServers'], 'Copilot CLI'),
    loc(path.join(root, '.github', 'copilot', 'settings.local.json'), 'servers', ['mcpServers'], 'Copilot CLI'),
    loc(path.join(root, '.grok', 'config.toml'), 'grok-toml', [], 'grok'),
    loc(a.officeMcp, 'servers', ['mcpServers'], 'AutoDev app (office connection)'),
    loc(a.claudeMcp, 'servers', ['mcpServers'], 'AutoDev loop (claude)'),
    loc(a.opencodeConfig, 'opencode', ['mcp'], 'AutoDev loop (opencode)'),
  ];
}

export interface StdioMcpEntry {
  name: string;
  rel: string;
  client: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface LoadedMcpEntries {
  entries: StdioMcpEntry[];
  /** Remote (http/sse) entries seen — not started by a command, so not checked. */
  remote: number;
  /** Files that exist but could not be read. */
  unreadable: Array<{ rel: string; error: string }>;
}

function strRecord(v: unknown): Record<string, string> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) { return {}; }
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) { if (x !== undefined && x !== null) { out[k] = String(x); } }
  return out;
}

function fromJsonEntry(loc: McpConfigLocation, name: string, raw: unknown): StdioMcpEntry | 'remote' | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return null; }
  const e = raw as Record<string, unknown>;
  if (e['enabled'] === false || e['disabled'] === true) { return null; }
  if (loc.format === 'opencode') {
    if (e['type'] === 'remote' || typeof e['url'] === 'string') { return 'remote'; }
    const cmd = Array.isArray(e['command']) ? (e['command'] as unknown[]).map(String) : [];
    if (!cmd.length || !cmd[0]) { return null; }
    return { name, rel: loc.rel, client: loc.client, command: cmd[0], args: cmd.slice(1), env: strRecord(e['environment']) };
  }
  if (typeof e['url'] === 'string') { return 'remote'; }
  if (typeof e['command'] !== 'string' || !e['command']) { return null; }
  const args = Array.isArray(e['args']) ? (e['args'] as unknown[]).map(String) : [];
  return { name, rel: loc.rel, client: loc.client, command: e['command'] as string, args, env: strRecord(e['env']) };
}

/** `[mcp_servers.<name>]` tables of a grok config.toml, as written by the sync (`command = "…"`, `args = […]`). */
export function parseGrokMcpToml(text: string): Array<{ name: string; command?: string; args?: string[]; url?: string; env: Record<string, string>; enabled: boolean }> {
  const out: Array<{ name: string; command?: string; args?: string[]; url?: string; env: Record<string, string>; enabled: boolean }> = [];
  let cur: (typeof out)[number] | null = null;
  let inEnv = false;
  let inOther = false;
  const unquote = (k: string): string => { const t = k.trim(); if (t.startsWith('"')) { try { return JSON.parse(t) as string; } catch { return t; } } return t; };
  for (const line of text.split(/\r?\n/)) {
    const h = /^\s*\[\s*mcp_servers\.((?:"(?:[^"\\]|\\.)*")|[A-Za-z0-9_-]+)(\.env|\.headers)?\s*\]\s*$/.exec(line);
    if (h) {
      const name = unquote(h[1]!);
      if (!h[2]) { cur = { name, env: {}, enabled: true }; out.push(cur); inEnv = false; inOther = false; }
      else { inEnv = h[2] === '.env' && !!cur && cur.name === name; inOther = !inEnv; }
      continue;
    }
    if (/^\s*\[/.test(line)) { cur = null; inEnv = false; inOther = false; continue; }
    if (!cur || inOther) { continue; }
    const kv = /^\s*((?:"(?:[^"\\]|\\.)*")|[A-Za-z0-9_-]+)\s*=\s*(.+?)\s*$/.exec(line);
    if (!kv) { continue; }
    const key = unquote(kv[1]!);
    let val: unknown;
    try { val = JSON.parse(kv[2]!); } catch { val = kv[2]; }
    if (inEnv) { cur.env[key] = String(val); continue; }
    if (key === 'command' && typeof val === 'string') { cur.command = val; }
    else if (key === 'args' && Array.isArray(val)) { cur.args = val.map(String); }
    else if (key === 'url' && typeof val === 'string') { cur.url = val; }
    else if (key === 'enabled') { cur.enabled = val !== false; }
  }
  return out;
}

/** Read every stdio MCP entry from the workspace's provider configs (read-only). */
export function loadWorkspaceMcpEntries(root: string): LoadedMcpEntries {
  const entries: StdioMcpEntry[] = [];
  const unreadable: Array<{ rel: string; error: string }> = [];
  let remote = 0;
  for (const loc of mcpConfigLocations(root)) {
    if (loc.format === 'grok-toml') {
      let text: string;
      try { text = fs.readFileSync(loc.file, 'utf8'); } catch { continue; }
      for (const t of parseGrokMcpToml(text)) {
        if (!t.enabled) { continue; }
        if (t.url) { remote++; continue; }
        if (!t.command) { continue; }
        entries.push({ name: t.name, rel: loc.rel, client: loc.client, command: t.command, args: t.args ?? [], env: t.env });
      }
      continue;
    }
    const r = readJsonConfig(loc.file);
    if (!r.ok) { unreadable.push({ rel: loc.rel, error: 'not valid JSON' }); continue; }
    if (!r.exists) { continue; }
    let map: unknown = r.value;
    for (const k of loc.keyPath) { map = map && typeof map === 'object' ? (map as Record<string, unknown>)[k] : undefined; }
    if (!map || typeof map !== 'object' || Array.isArray(map)) { continue; }
    for (const [name, raw] of Object.entries(map as Record<string, unknown>)) {
      const e = fromJsonEntry(loc, name, raw);
      if (e === 'remote') { remote++; } else if (e) { entries.push(e); }
    }
  }
  return { entries, remote, unreadable };
}
