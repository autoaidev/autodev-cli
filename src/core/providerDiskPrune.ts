// ---------------------------------------------------------------------------
// Bounds on what Claude Code and opencode leave on disk for AutoDev's agents
// (CLI 1.10.12). Both tools have a sweep of their own, but Claude's can be paused
// (unreadable settings, unknown managed settings) and opencode's only runs after a
// process has been up for a minute, which a one-shot `opencode run` often is not.
//
// claude: transcripts in the AGENT'S OWN project dir, written by a headless claude
//   (entrypoint sdk-*), started in this folder, untouched for
//   max(claudeTranscriptDays, the user's cleanupPeriodDays). A conversation the user
//   had in a terminal or in VS Code, memory/ and everything else there stays.
//   Never in an attached folder (the user's own project).
//   A long-lived session is bounded by CLAUDE_CODE_TRANSCRIPT_LOCAL_GC=1: after a
//   compaction Claude drops the history before it from a file over 5 MB. Resume
//   restores the same conversation (checked on 2.1.351: 7.6 MB → 60 KB).
// opencode: tool-output/tool_* older than 7 days, opencode's own limit.
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isAttachedRoot } from './attachedFolder';
import { readUserConfig } from './providerTelemetry';
import { getSessionId } from '../sessionState';

export const CLAUDE_TRANSCRIPT_DAYS = 30;
const OPENCODE_TOOL_OUTPUT_DAYS = 7;
const DAY = 86_400_000;
const UUID_JSONL = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i;

type Removed = { files: number; bytes: number };

/** config `claudeTranscriptDays`; 0 = AutoDev removes and trims nothing. */
export function claudeTranscriptDays(config: Record<string, unknown> = readUserConfig()): number {
  const v = config['claudeTranscriptDays'];
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < 0) { return CLAUDE_TRANSCRIPT_DAYS; }
  return n === 0 ? 0 : Math.max(1, n);
}

const claudeHome = (): string => process.env['CLAUDE_CONFIG_DIR'] || path.join(os.homedir(), '.claude');

function claudeSettingsFiles(root: string): string[] {
  const managed = process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode'
    : process.platform === 'win32' ? 'C:\\Program Files\\ClaudeCode' : '/etc/claude-code';
  const files = [
    path.join(claudeHome(), 'settings.json'), path.join(claudeHome(), 'remote-settings.json'),
    path.join(root, '.claude', 'settings.json'), path.join(root, '.claude', 'settings.local.json'),
    path.join(managed, 'managed-settings.json'),
  ];
  try {
    const d = path.join(managed, 'managed-settings.d');
    for (const f of fs.readdirSync(d)) { if (f.endsWith('.json')) { files.push(path.join(d, f)); } }
  } catch { /* none */ }
  return files;
}

/** The longest cleanupPeriodDays the user set (0 = none); null = a settings file
 *  cannot be read, so the wanted retention is unknown and nothing may be removed. */
function userRetentionDays(files: string[]): number | null {
  let max = 0;
  for (const f of files) {
    let text: string;
    try { text = fs.readFileSync(f, 'utf8'); } catch (e) {
      if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) { continue; }
      return null;
    }
    try {
      const n = JSON.parse(text.replace(/^\uFEFF/, ''))?.cleanupPeriodDays;
      if (typeof n === 'number' && n > max) { max = n; }
    } catch { return null; }
  }
  return max;
}

/** Was this transcript written only by a headless claude started in `root`? Reads
 *  the first and last 256 KB; anything unclear counts as no. */
function isAgentTranscript(file: string, size: number, root: string): boolean {
  const CH = 256 * 1024;
  const fd = fs.openSync(file, 'r');
  try {
    const read = (pos: number, len: number): string => {
      const b = Buffer.alloc(len);
      return b.toString('utf8', 0, fs.readSync(fd, b, 0, len, pos));
    };
    const text = read(0, Math.min(CH, size)) + '\n' + (size > CH ? read(Math.max(CH, size - CH), Math.min(CH, size - CH)) : '');
    const entry = [...text.matchAll(/"entrypoint":"([^"]*)"/g)].map((m) => m[1]);
    if (!entry.length || entry.some((e) => !e.startsWith('sdk-'))) { return false; }
    return text.includes(`"cwd":${JSON.stringify(root)}`);
  } finally { fs.closeSync(fd); }
}

function dirBytes(dir: string): number {
  let n = 0;
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { n += dirBytes(p); } else { try { n += fs.lstatSync(p).size; } catch { /* gone */ } }
    }
  } catch { /* gone */ }
  return n;
}

/** Remove this agent's old transcripts (see the header). Never throws. */
export function pruneClaudeTranscripts(
  root: string,
  opts: { keep?: Array<string | undefined>; now?: number; days?: number; settingsFiles?: string[] } = {},
): Removed {
  const out: Removed = { files: 0, bytes: 0 };
  try {
    const days = opts.days ?? claudeTranscriptDays();
    if (days <= 0 || isAttachedRoot(root)) { return out; }
    const user = userRetentionDays(opts.settingsFiles ?? claudeSettingsFiles(root));
    if (user === null) { return out; }
    const cutoff = (opts.now ?? Date.now()) - Math.max(days, user) * DAY;
    const keep = new Set([...(opts.keep ?? []), getSessionId(root, 'claude-cli'), getSessionId(root, 'claude-tui')]);
    const dir = path.join(claudeHome(), 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'));
    if (!fs.lstatSync(dir).isDirectory()) { return out; }
    for (const name of fs.readdirSync(dir)) {
      const id = UUID_JSONL.exec(name)?.[1];
      if (!id || keep.has(id)) { continue; }
      const file = path.join(dir, name);
      try {
        const st = fs.lstatSync(file);
        if (!st.isFile() || st.mtimeMs >= cutoff || !isAgentTranscript(file, st.size, root)) { continue; }
        fs.unlinkSync(file);
        out.files++; out.bytes += st.size;
        // <id>/ holds that session's subagent transcripts and large tool results.
        const side = path.join(dir, id);
        const bytes = dirBytes(side);
        if (fs.lstatSync(side).isDirectory()) { fs.rmSync(side, { recursive: true, force: true }); out.bytes += bytes; }
      } catch { /* vanished / no side dir */ }
    }
  } catch { /* no project dir */ }
  return out;
}

/** Remove opencode tool outputs past opencode's own 7 days. Never throws. */
export function pruneOpencodeToolOutput(
  now = Date.now(),
  dir = path.join(process.env['XDG_DATA_HOME'] || path.join(os.homedir(), '.local', 'share'), 'opencode', 'tool-output'),
): Removed {
  const out: Removed = { files: 0, bytes: 0 };
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const n of names) {
    if (!n.startsWith('tool_')) { continue; }
    try {
      const p = path.join(dir, n);
      const st = fs.lstatSync(p);
      if (!st.isFile() || st.mtimeMs >= now - OPENCODE_TOOL_OUTPUT_DAYS * DAY) { continue; }
      fs.unlinkSync(p);
      out.files++; out.bytes += st.size;
    } catch { /* vanished */ }
  }
  return out;
}

const _last = new Map<string, number>();

/** Called at each dispatch: bound the disk use, at most once a day per folder. */
export function boundProviderDisk(
  family: 'claude' | 'opencode', root: string, log: (m: string) => void, resolvedSessionId?: string,
): void {
  const days = family === 'claude' ? claudeTranscriptDays() : 0;
  if (days > 0 && process.env['CLAUDE_CODE_TRANSCRIPT_LOCAL_GC'] === undefined) {
    process.env['CLAUDE_CODE_TRANSCRIPT_LOCAL_GC'] = '1';
  }
  const key = `${family}:${root}`;
  if (Date.now() - (_last.get(key) ?? 0) < DAY) { return; }
  _last.set(key, Date.now());
  const r = family === 'claude' ? pruneClaudeTranscripts(root, { keep: [resolvedSessionId], days }) : pruneOpencodeToolOutput();
  if (r.files) {
    log(`${family}: removed ${r.files} old ${family === 'claude' ? 'agent transcript(s)' : 'tool output file(s)'} (${(r.bytes / 1048576).toFixed(1)} MB)`);
  }
}
