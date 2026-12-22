// ---------------------------------------------------------------------------
// claudeMcpLogs — what Claude Code itself recorded about starting a folder's MCP
// servers, and how long it waits for them.
//
// Claude Code writes one JSONL file per session and server to
//   <cache>/claude-cli-nodejs/<cwd, every non-alphanumeric char → "-">/mcp-logs-<server>/<ts>.jsonl
// (<cache> = $XDG_CACHE_HOME or ~/.cache on Linux, ~/Library/Caches on macOS,
// %LOCALAPPDATA%\claude-cli-nodejs\Cache on Windows). Lines we read:
//   {"debug":"Starting connection with timeout of 30000ms","event":"dial_start",…}
//   {"debug":"Successfully connected (transport: stdio) in 8374ms",…}
//   {"error":"Connection failed (CONNECT_TIMEOUT): Request timed out","event":"dial_failed",…}
// Server stderr lines (event server_stderr) are never read into a report.
//
// The connect timeout is MCP_TIMEOUT (ms, default 30000). Verified on Claude Code
// 2.1.351 (CLI) and 2.1.353 (VS Code): it is honoured from the process
// environment, from the USER settings file (~/.claude/settings.json "env", which
// wins over the environment) and from a `--settings <file>`. It is IGNORED in a
// project's .claude/settings.json and .claude/settings.local.json "env".
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { redactSecrets } from './redactSecrets';

export const CLAUDE_DEFAULT_MCP_TIMEOUT_MS = 30_000;
/** What the docs and the doctor recommend for machines that start many npx servers at once. */
export const RECOMMENDED_MCP_TIMEOUT_MS = 120_000;

export interface ClaudePaths {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
}

/** Claude Code's cache root (`…/claude-cli-nodejs`). */
export function claudeCacheRoot(o: ClaudePaths = {}): string {
  const env = o.env ?? process.env;
  const platform = o.platform ?? process.platform;
  const home = o.home ?? os.homedir();
  if (platform === 'win32') { return path.join(env['LOCALAPPDATA'] || path.join(home, 'AppData', 'Local'), 'claude-cli-nodejs', 'Cache'); }
  if (platform === 'darwin') { return path.join(home, 'Library', 'Caches', 'claude-cli-nodejs'); }
  return path.join(env['XDG_CACHE_HOME'] || path.join(home, '.cache'), 'claude-cli-nodejs');
}

/** The folder name Claude Code derives from a path (`/a/b.c` → `-a-b-c`). */
export function claudePathKey(p: string): string {
  return p.replace(/[^a-zA-Z0-9]/g, '-');
}

export type ClaudeDialResult = 'connected' | 'timeout' | 'failed';

export interface ClaudeMcpLogSummary {
  /** Server name as it appears in the log folder (`mcp-logs-<this>`). */
  server: string;
  /** Connection attempts found in the files read. */
  attempts: number;
  /** Of those, how many hit CONNECT_TIMEOUT. */
  timeouts: number;
  /** The newest attempt's outcome. */
  last: ClaudeDialResult | 'unknown';
  lastAt: string | null;
  /** The newest CONNECT_TIMEOUT. */
  lastTimeoutAt: string | null;
  /** The timeout Claude used for that attempt (ms). */
  timeoutMs: number | null;
  /** How long the newest successful connect took (ms). */
  lastConnectMs: number | null;
  /** Short, redacted reason of the newest non-timeout failure. */
  lastError: string | null;
}

async function tailText(file: string, maxBytes: number): Promise<string> {
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(file, 'r');
    const size = (await fh.stat()).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    let s = buf.toString('utf8');
    if (len < size) { s = s.slice(s.indexOf('\n') + 1); }
    return s;
  } catch { return ''; } finally { if (fh) { try { await fh.close(); } catch { /* ignore */ } } }
}

/** Fold one log file's lines into attempts (oldest first). */
export function parseClaudeMcpLog(text: string): Array<{ at: string | null; result: ClaudeDialResult; timeoutMs: number | null; connectMs: number | null; error: string | null }> {
  const out: Array<{ at: string | null; result: ClaudeDialResult; timeoutMs: number | null; connectMs: number | null; error: string | null }> = [];
  let pendingTimeout: number | null = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) { continue; }
    let o: Record<string, unknown>;
    try { o = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (o['event'] === 'server_stderr') { continue; }
    const msg = typeof o['debug'] === 'string' ? o['debug'] : typeof o['error'] === 'string' ? o['error'] : '';
    const at = typeof o['timestamp'] === 'string' ? o['timestamp'] : null;
    const start = /Starting connection with timeout of (\d+)ms/.exec(msg);
    if (start) { pendingTimeout = Number(start[1]); continue; }
    const ok = /Successfully connected\b.*?\bin (\d+)ms/.exec(msg);
    if (ok) { out.push({ at, result: 'connected', timeoutMs: pendingTimeout, connectMs: Number(ok[1]), error: null }); pendingTimeout = null; continue; }
    // Only the dial_failed event closes an attempt (the debug line before it says the same).
    if (o['event'] === 'dial_failed' || (/^Connection failed\b/.test(msg) && typeof o['error'] === 'string')) {
      const timedOut = /CONNECT_TIMEOUT|timed out after \d+ms/i.test(msg);
      const t = /timed out after (\d+)ms/i.exec(msg);
      out.push({
        at, result: timedOut ? 'timeout' : 'failed',
        timeoutMs: pendingTimeout ?? (t ? Number(t[1]) : null), connectMs: null,
        error: timedOut ? null : redactSecrets(msg).slice(0, 160),
      });
      pendingTimeout = null;
    }
  }
  return out;
}

export interface ReadClaudeLogsOptions extends ClaudePaths {
  /** Only files newer than this (ms since epoch). Default: 7 days ago. */
  sinceMs?: number;
  /** Newest files read per server. Default 5. */
  maxFiles?: number;
  /** Servers read at most. Default 40. */
  maxServers?: number;
  /** Bytes read from the end of each file. Default 128 KiB. */
  maxBytes?: number;
  now?: number;
}

/**
 * Summaries of Claude Code's MCP connect attempts for sessions started in
 * `workspace`. Bounded (servers × newest files × tail bytes) and asynchronous,
 * so an extension host can call it in-process.
 */
export async function readClaudeMcpLogs(workspace: string, o: ReadClaudeLogsOptions = {}): Promise<ClaudeMcpLogSummary[]> {
  const root = claudeCacheRoot(o);
  const now = o.now ?? Date.now();
  const since = o.sinceMs ?? now - 7 * 24 * 3600_000;
  const maxFiles = o.maxFiles ?? 5;
  const maxServers = o.maxServers ?? 40;
  const maxBytes = o.maxBytes ?? 128 * 1024;
  const keys = new Set<string>([claudePathKey(path.resolve(workspace))]);
  try { keys.add(claudePathKey(await fs.promises.realpath(workspace))); } catch { /* keep the given path */ }
  const byServer = new Map<string, ClaudeMcpLogSummary>();
  for (const key of keys) {
    const projDir = path.join(root, key);
    let dirs: string[] = [];
    try { dirs = (await fs.promises.readdir(projDir)).filter((d) => d.startsWith('mcp-logs-')).sort().slice(0, maxServers); } catch { continue; }
    for (const d of dirs) {
      const server = d.slice('mcp-logs-'.length);
      const dir = path.join(projDir, d);
      // File names are timestamps: take the newest by name, then check their age.
      let names: string[] = [];
      try { names = (await fs.promises.readdir(dir)).filter((f) => f.endsWith('.jsonl') || f.endsWith('.txt')).sort().slice(-maxFiles); } catch { continue; }
      const files: string[] = [];
      for (const f of names) {
        try { if ((await fs.promises.stat(path.join(dir, f))).mtimeMs >= since) { files.push(f); } } catch { /* gone */ }
      }
      if (!files.length) { continue; }
      const sum: ClaudeMcpLogSummary = byServer.get(server) ?? {
        server, attempts: 0, timeouts: 0, last: 'unknown', lastAt: null, lastTimeoutAt: null, timeoutMs: null, lastConnectMs: null, lastError: null,
      };
      for (const f of files) {
        for (const a of parseClaudeMcpLog(await tailText(path.join(dir, f), maxBytes))) {
          sum.attempts++;
          if (!sum.lastAt || (a.at ?? '') >= sum.lastAt) { sum.last = a.result; sum.lastAt = a.at; }
          if (a.result === 'timeout') {
            sum.timeouts++;
            if (!sum.lastTimeoutAt || (a.at ?? '') >= sum.lastTimeoutAt) { sum.lastTimeoutAt = a.at; sum.timeoutMs = a.timeoutMs; }
          } else if (a.result === 'connected') {
            sum.lastConnectMs = a.connectMs;
          } else if (a.error) {
            sum.lastError = a.error;
          }
        }
      }
      if (sum.attempts) { byServer.set(server, sum); }
    }
  }
  return [...byServer.values()].sort((a, b) => a.server.localeCompare(b.server));
}

export interface ClaudeMcpTimeout {
  /** The connect timeout Claude Code will use (ms). */
  effectiveMs: number;
  source: 'user-settings' | 'environment' | 'default';
  /** Where it was set: a file path or "MCP_TIMEOUT in this environment". */
  where: string | null;
  /** Project files that set MCP_TIMEOUT, which Claude Code ignores. */
  ignored: Array<{ file: string; value: string }>;
}

function envTimeoutIn(file: string): string | null {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const o = JSON.parse(raw.replace(/^\uFEFF/, '')) as { env?: Record<string, unknown> };
    const v = o?.env?.['MCP_TIMEOUT'];
    return v === undefined || v === null || v === '' ? null : String(v);
  } catch { return null; }
}

function asMs(v: string | null | undefined): number | null {
  if (v === null || v === undefined) { return null; }
  const n = Number(String(v).trim());
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

/** Claude Code's MCP connect timeout for sessions in `workspace`, and where it comes from. */
export function claudeMcpTimeout(workspace: string, o: ClaudePaths = {}): ClaudeMcpTimeout {
  const env = o.env ?? process.env;
  const home = o.home ?? os.homedir();
  const configDir = env['CLAUDE_CONFIG_DIR'] || path.join(home, '.claude');
  const userFile = path.join(configDir, 'settings.json');
  const ignored: Array<{ file: string; value: string }> = [];
  for (const rel of [path.join('.claude', 'settings.json'), path.join('.claude', 'settings.local.json')]) {
    const v = envTimeoutIn(path.join(workspace, rel));
    if (v !== null) { ignored.push({ file: rel.split(path.sep).join('/'), value: v }); }
  }
  const user = asMs(envTimeoutIn(userFile));
  if (user) { return { effectiveMs: user, source: 'user-settings', where: userFile, ignored }; }
  const fromEnv = asMs(env['MCP_TIMEOUT']);
  if (fromEnv) { return { effectiveMs: fromEnv, source: 'environment', where: 'MCP_TIMEOUT in this environment', ignored }; }
  return { effectiveMs: CLAUDE_DEFAULT_MCP_TIMEOUT_MS, source: 'default', where: null, ignored };
}
