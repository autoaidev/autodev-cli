import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { autodevNotesDir } from './core/attachedFolder';

/** Generate a task ID like "task-2026-04-21-a3f9k2" */
export function shortId(): string {
  const date = new Date().toISOString().slice(0, 10);
  const hash = crypto.randomBytes(4).toString('hex').slice(0, 6);
  return `task-${date}-${hash}`;
}

// ---------------------------------------------------------------------------
// TODO.md parser — mirrors PHP TodoParser/TodoWriter
// ---------------------------------------------------------------------------

export type TaskStatus = 'todo' | 'in-progress' | 'done';

export interface Task {
  id?: string;
  status: TaskStatus;
  text: string;
  completedDate?: string;
  /** 1-based line number in the file */
  line: number;
  /**
   * Workspace-relative paths to attachment files embedded in the task text.
   * Populated at parse time from markdown links that point inside
   * `.autodev/messages/attachments/`. Ready to use — no regex scanning needed.
   */
  attachments?: string[];
}

/** Parse TODO.md into an ordered list of Tasks. */
export function parseTodo(filePath: string): Task[] {
  if (!fs.existsSync(filePath)) { return []; }
  const content = fs.readFileSync(filePath, 'utf8');
  return parseTodoContent(content);
}

export function parseTodoContent(content: string): Task[] {
  const tasks: Task[] = [];
  const lines = content.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const task = parseLine(lines[i], i + 1);
    if (task) { tasks.push(task); }
  }
  return tasks;
}

// A leading task-id token in a TODO line. Matches BOTH our locally-minted
// shortId (`task-YYYY-MM-DD-hash`) AND a server-minted id adopted into the line:
// bin2hex (16 hex) for A2A / scheduled / human-posted tasks, or a UUID. The last
// two are essential — the CLI now writes the office's own task id into TODO.md so
// the two sides share one id; if this regex doesn't recognise it, the `[id]`
// leaks into the task text, task.id comes back empty, the server can't match, and
// it mints a DUPLICATE row (title `[id] text`) on every report.
const TASK_ID_RE = /^\[(task-(?:\d{4}-\d{2}-\d{2}|\d{8})-[a-f0-9]{6}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-f0-9]{16})\]\s+(.+)$/i;

/** True when `id` is a task id the TODO.md parser recognises as a `[id]` prefix
 *  (`task-YYYY-MM-DD-hex6`, a UUID, or 16 hex). Any other id would be parsed as
 *  part of the task text, so enqueue paths must reject it. */
export function isValidTaskId(id: string): boolean {
  return typeof id === 'string' && TASK_ID_RE.test(`[${id}] x`);
}

/** Extract optional leading task ID, e.g. "[task-2026-04-21-a3f9k2] actual text" */
function extractId(raw: string): { id?: string; text: string } {
  const m = raw.match(TASK_ID_RE);
  if (m) { return { id: m[1], text: m[2] }; }
  return { text: raw };
}

/**
 * Extract workspace-relative attachment paths from task text.
 * Matches markdown links whose href points inside .autodev/messages/attachments/
 * as well as bare paths of the same form.
 */
function extractAttachments(text: string): string[] {
  const paths: string[] = [];
  // Markdown links: [label](/.autodev/messages/attachments/group/file)
  // Use (?:[^\[\]]|\[[^\]]*\])* for the label to handle JIRA-style subjects
  // like [[URGENT] Subject Text](url) that contain ] inside the label.
  const linkRe = /\[(?:[^\[\]]|\[[^\]]*\])*\]\(\/?((?:[^)]*\/)?[.]autodev\/messages\/attachments\/[^)]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(text)) !== null) {
    const rel = m[1].replace(/\\/g, '/');
    if (!paths.includes(rel)) { paths.push(rel); }
  }
  // Bare paths: .autodev/messages/attachments/group/file
  const bareRe = /(?:^|[\s(['"])(\.autodev\/messages\/attachments\/[^\s)'"]+)/g;
  while ((m = bareRe.exec(text)) !== null) {
    const rel = m[1].replace(/\\/g, '/');
    if (!paths.includes(rel)) { paths.push(rel); }
  }
  return paths;
}

function parseLine(line: string, lineNo: number): Task | null {
  const ln = line.trimEnd();

  // Done:        - [x] 2026-02-28  text
  let m = ln.match(/^\s*(?:-\s*)?\[x\]\s*(\d{4}-\d{2}-\d{2}\s+)?(.+)$/iu);
  if (m) {
    const { id, text } = extractId(m[2].trim());
    const attachments = extractAttachments(text);
    return { id, status: 'done', text, completedDate: m[1]?.trim(), line: lineNo, ...(attachments.length ? { attachments } : {}) };
  }

  // In progress: - [~] text
  m = ln.match(/^\s*(?:-\s*)?\[~\]\s*(.+)$/iu);
  if (m) {
    const { id, text } = extractId(m[1].trim());
    const attachments = extractAttachments(text);
    return { id, status: 'in-progress', text, line: lineNo, ...(attachments.length ? { attachments } : {}) };
  }

  // Todo:        - [ ] text
  m = ln.match(/^\s*(?:-\s*)?\[\s+\]\s*(.+)$/iu);
  if (m) {
    const { id, text } = extractId(m[1].trim());
    const attachments = extractAttachments(text);
    return { id, status: 'todo', text, line: lineNo, ...(attachments.length ? { attachments } : {}) };
  }

  return null;
}

/** Return the first todo task (not in-progress), or null if none pending. */
export function pickNextTask(tasks: Task[]): Task | null {
  return tasks.find(t => t.status === 'todo') ?? null;
}

export function countRemaining(tasks: Task[]): number {
  return tasks.filter(t => t.status === 'todo' || t.status === 'in-progress').length;
}

// ---------------------------------------------------------------------------
// TODO.md writer — mark tasks in-progress or done
// ---------------------------------------------------------------------------

/**
 * Rewrite only the checkbox token of the line belonging to `task`, preserving
 * the rest of the line verbatim (including any `[task-id]` prefix). Locates the
 * line by line number first, then falls back to scanning for a line whose parsed
 * id (or, failing that, stripped text) matches. `fromMarker` matches the current
 * marker; `newMarker` is the literal replacement (e.g. "[~]" or "[ ]").
 *
 * This mirrors markDone's working strategy. The previous regex approach anchored
 * the bare task text immediately after the marker, which never matched real
 * id-prefixed lines (`- [~] [task-id] text`) and silently no-op'd.
 */
function rewriteCheckbox(filePath: string, task: Task, fromMarker: RegExp, newMarker: string): void {
  const content = fs.readFileSync(filePath, 'utf8');
  // CRLF-safe: match on each line WITHOUT its `\r` (`.+$` never matches across
  // it) and put the ending back on write — a CRLF TODO.md used to be written
  // back unchanged, so a task was re-dispatched forever.
  const entries = splitEntries(content);
  const lines = entries.map((e) => e.text);
  const write = (): void => {
    lines.forEach((t, i) => { entries[i] = { text: t, cr: entries[i].cr }; });
    writeFileAtomicSync(filePath, joinEntries(entries));
  };
  const src = fromMarker.source;

  const rewrite = (ln: string): string | null => {
    const m = ln.match(new RegExp(`^(\\s*(?:-\\s*)?)(?:${src})(\\s+.+)$`, 'iu'));
    return m ? `${m[1]}${newMarker}${m[2]}` : null;
  };

  // Primary: by line number — preserves the full original text.
  const lineIdx = task.line - 1;
  if (lineIdx >= 0 && lineIdx < lines.length) {
    const rewritten = rewrite(lines[lineIdx]);
    if (rewritten !== null) {
      lines[lineIdx] = rewritten;
      write();
      return;
    }
  }

  // Fallback: scan — the line number may have shifted since parse. Match by task
  // ID when available, otherwise by stripped text (accounting for [task-id] prefix).
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(new RegExp(`^(\\s*(?:-\\s*)?)(?:${src})\\s+(.+)$`, 'iu'));
    if (!m) { continue; }
    const rawText = m[2].trim();
    const idMatch = rawText.match(TASK_ID_RE);
    const lineId   = idMatch ? idMatch[1] : undefined;
    const lineText = idMatch ? idMatch[2] : rawText;
    if ((task.id && lineId === task.id) || lineText === task.text) {
      lines[i] = `${m[1]}${newMarker} ${rawText}`;
      write();
      return;
    }
  }

  // Nothing matched — write unchanged (better than corrupting the file).
  fs.writeFileSync(filePath, content, 'utf8');
}

export function markInProgress(filePath: string, task: Task): void {
  rewriteCheckbox(filePath, task, /\[\s+\]/, '[~]');
}

/** Reset a [~] in-progress task back to [ ] todo. */
export function resetToTodo(filePath: string, task: Task): void {
  rewriteCheckbox(filePath, task, /\[~\]/, '[ ]');
}

/** Reset ALL [~] in-progress tasks back to [ ] todo. */
export function resetAllInProgress(filePath: string): void {
  if (!fs.existsSync(filePath)) { return; }
  const content = fs.readFileSync(filePath, 'utf8');
  const updated = content.replace(/^(\s*(?:-\s*)?)\[~\]/gmu, '$1[ ]');
  fs.writeFileSync(filePath, updated, 'utf8');
}

export function markDone(filePath: string, task: Task): void {
  const date = new Date().toISOString().slice(0, 10);
  const content = fs.readFileSync(filePath, 'utf8');
  // CRLF-safe (see rewriteCheckbox): per-line `\r` stripped, restored on write.
  const entries = splitEntries(content);
  const lines = entries.map((e) => e.text);
  const write = (): void => {
    lines.forEach((t, i) => { entries[i] = { text: t, cr: entries[i].cr }; });
    writeFileAtomicSync(filePath, joinEntries(entries));
  };

  // Primary: replace by line number — preserves the full original text including
  // any [task-id] prefix, which the regex approach would miss (task.text strips the ID).
  const lineIdx = task.line - 1;
  if (lineIdx >= 0 && lineIdx < lines.length) {
    const ln = lines[lineIdx];
    const m = ln.match(/^(\s*(?:-\s*)?)(?:\[~\]|\[\s+\])(\s+.+)$/iu);
    if (m) {
      // Preserve everything after the marker (including any [task-id] prefix)
      lines[lineIdx] = `${m[1]}[x] ${date}  ${m[2].trimStart()}`;
      write();
      return;
    }
  }

  // Fallback: scan all lines — line number may have shifted since task was parsed.
  // Match by task ID if available, otherwise by text (accounting for optional [task-id] prefix).
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const m = ln.match(/^(\s*(?:-\s*)?)(?:\[~\]|\[\s+\])\s+(.+)$/iu);
    if (!m) { continue; }
    const rawText = m[2].trim();
    const idMatch = rawText.match(TASK_ID_RE);
    const lineId   = idMatch ? idMatch[1] : undefined;
    const lineText = idMatch ? idMatch[2] : rawText;
    const matches = (task.id && lineId === task.id) || lineText === task.text;
    if (matches) {
      lines[i] = `${m[1]}[x] ${date}  ${rawText}`;
      write();
      return;
    }
  }

  // Nothing matched — write unchanged (better than corrupting the file)
  fs.writeFileSync(filePath, content, 'utf8');
}

/** Append a new task line to the ## Todo section (at the bottom, before the next heading). */
export function appendTask(filePath: string, text: string, id?: string): string {
  const taskId = id ?? shortId();
  const line = `- [ ] [${taskId}] ${text}`;
  let content = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  // Keep a CRLF file CRLF (the parser copes with either; mixed endings are just noise).
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const todoMatch = content.match(/^(##\s+Todo\s*\n)/mu);
  if (todoMatch && todoMatch.index !== undefined) {
    const afterHeading = todoMatch.index + todoMatch[0].length;
    // Find the next ## heading after the Todo heading (In Progress / Done / etc.)
    const rest = content.slice(afterHeading);
    const nextSection = rest.match(/^##\s+/mu);
    const insertAt = nextSection ? afterHeading + nextSection.index! : content.length;
    // Ensure the preceding content ends with a newline so the new task is on its own line
    const before = content.slice(0, insertAt);
    const after  = content.slice(insertAt);
    const sep = before.length > 0 && !before.endsWith('\n') ? eol : '';
    content = before + sep + line + eol + after;
  } else {
    const sep = content.length > 0 && !content.endsWith('\n') ? eol : '';
    content += sep + `## Todo${eol}${line}${eol}`;
  }
  fs.writeFileSync(filePath, content, 'utf8');
  return taskId;
}

/**
 * Idempotent-by-id append. If a task line carrying `id` already exists in the
 * file (in ANY section — Todo / In Progress / Done), this is a no-op and returns
 * the id unchanged; otherwise it appends like {@link appendTask}. This is the
 * guard the WS verify-poller relies on: re-appending a clobbered task must never
 * produce a duplicate line, even if a concurrent write re-added it first (the
 * read + append run inside the per-file serialisation queue — see
 * TodoWriteManager.appendIfAbsent).
 */
export function appendTaskIfAbsent(filePath: string, text: string, id: string): string {
  if (fs.existsSync(filePath)) {
    const content = fs.readFileSync(filePath, 'utf8');
    if (parseTodoContent(content).some(t => t.id === id)) { return id; }
  }
  return appendTask(filePath, text, id);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// TODO pruning — move completed tasks to DONE.md
// ---------------------------------------------------------------------------

/**
 * Move all completed `[x]` lines from `todoPath` into
 * `<workspaceRoot>/DONE.md`, grouped under a dated heading.
 *
 * - The original `[x]` lines (and any immediately-following indented subtask
 *   lines that belong to them) are removed from `TODO.md`.
 * - `DONE.md` is created if it does not exist; entries are appended
 *   so history is never lost.
 * - Returns the number of top-level COMPLETED `[x]` lines moved: `(cancelled)`
 *   lines are archived but not counted; `(failed: …)` lines are left in place.
 */
/** An archived DONE.md line keeps at most this many chars (1.10.16) — a finished
 *  item's full message plus a long "Verified …" note reached 25 KB per line. */
export const ARCHIVE_LINE_MAX = 4096;

/** Cap one archived line at {@link ARCHIVE_LINE_MAX} chars. PURE. */
export function capArchivedLine(line: string, max: number = ARCHIVE_LINE_MAX): string {
  return line.length <= max ? line : line.slice(0, max).trimEnd() + ' … (truncated in the archive)';
}

export function pruneTodoToArchive(todoPath: string, workspaceRoot: string, opts: { keepNewest?: number } = {}): number {
  if (!fs.existsSync(todoPath)) { return 0; }

  const raw = fs.readFileSync(todoPath, 'utf8');
  const lines = raw.split('\n');

  // keepNewest: leave the LAST N archivable [x] lines (file order = newest last)
  // in TODO.md and archive only the older ones.
  let keepFrom = -1; // line index from which archivable [x] lines are kept
  if (typeof opts.keepNewest === 'number' && opts.keepNewest > 0) {
    const idx: number[] = [];
    for (let j = 0; j < lines.length; j++) {
      if (!/^\s*(?:-\s*)?\[x\]/iu.test(lines[j])) { continue; }
      const pd = parseLine(lines[j], j + 1);
      if (pd && isFailedLine(pd)) { continue; }
      idx.push(j);
    }
    if (idx.length <= opts.keepNewest) { return 0; }
    keepFrom = idx[idx.length - opts.keepNewest];
  }

  const keptLines: string[] = [];
  const doneLines: string[] = [];
  let doneCount = 0;
  let archived = 0;

  // Walk line-by-line.  A done block = the [x] line itself plus any
  // immediately-following lines that are indented (subtasks / continuations).
  //
  // Harness terminal labels (G17 / Q2):
  //   • `[x] … (failed: <reason>)` lines (the `## Failed` section) are NOT
  //     completed work — they need attention and stay in TODO.md (the user
  //     re-queues them by un-checking), so they are never archived;
  //   • `[x] … (cancelled)` lines are archived (history) but are not counted as
  //     completed tasks in the return value.
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const isDone = /^\s*(?:-\s*)?\[x\]/iu.test(line);
    const parsedDone = isDone ? parseLine(line, i + 1) : null;

    if ((isDone && parsedDone && isFailedLine(parsedDone)) || (isDone && keepFrom >= 0 && i >= keepFrom)) {
      keptLines.push(line);
      i++;
    } else if (isDone) {
      archived++;
      if (!(parsedDone && isCancelledLine(parsedDone))) { doneCount++; }
      doneLines.push(capArchivedLine(line));
      i++;
      // Collect indented continuation lines that belong to this done task
      while (i < lines.length) {
        const next = lines[i];
        // A continuation is any non-empty line that starts with whitespace
        // (indented subtask) and is not itself a new top-level task marker
        if (next.trim() === '') { break; }
        if (/^\s+/.test(next) && !/^\s*(?:-\s*)?\[/.test(next)) {
          doneLines.push(capArchivedLine(next));
          i++;
        } else {
          break;
        }
      }
    } else {
      keptLines.push(line);
      i++;
    }
  }

  if (archived === 0) { return 0; }

  // Re-write TODO.md without the done lines, collapsing consecutive blank lines
  const newTodo = keptLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')  // collapse 3+ blank lines to 2
    .trimEnd() + '\n';
  fs.writeFileSync(todoPath, newTodo, 'utf8');

  // Append to DONE.md
  // `.autodev/DONE.md` in an attached folder (the user's own project).
  const archivePath = path.join(autodevNotesDir(workspaceRoot), 'DONE.md');
  const date = new Date().toISOString().slice(0, 10);
  const heading = `\n## Archived ${date}\n\n`;
  const archiveBlock = heading + doneLines.join('\n') + '\n';

  if (!fs.existsSync(archivePath)) {
    fs.writeFileSync(archivePath, '# TODO Archive\n\nCompleted tasks archived from TODO.md.\n' + archiveBlock, 'utf8');
  } else {
    fs.appendFileSync(archivePath, archiveBlock, 'utf8');
  }

  return doneCount;
}

// ---------------------------------------------------------------------------
// Harness / LoopControl helpers (docs/HARNESS-API-PLAN.md §3.3-§3.5, Q2, G15, G17)
//
// Every helper below:
//   • is CRLF-safe — a line's own `\r` is stripped before matching and put back
//     on write; lines it inserts copy the ending of their neighbour;
//   • rewrites TODO.md with ONE atomic tmp → rename write (writeFileAtomicSync),
//     so a reader / hook / agent never sees a half-written file.
// ---------------------------------------------------------------------------

/** One TODO.md line without its trailing `\r`, plus whether it had one. */
interface Entry { text: string; cr: boolean }

function splitEntries(content: string): Entry[] {
  return content.split('\n').map((l) => (l.endsWith('\r') ? { text: l.slice(0, -1), cr: true } : { text: l, cr: false }));
}

function joinEntries(entries: Entry[]): string {
  return entries.map((e) => (e.cr ? `${e.text}\r` : e.text)).join('\n');
}

function readEntries(filePath: string): Entry[] | null {
  if (!fs.existsSync(filePath)) { return null; }
  return splitEntries(fs.readFileSync(filePath, 'utf8'));
}

/** The line ending a newly inserted line should use: its neighbour's, else the file's majority. */
function crFor(entries: Entry[], near: number): boolean {
  const n = entries[near] ?? entries[near - 1];
  if (n && (n.text !== '' || n.cr)) { return n.cr; }
  let cr = 0;
  for (const e of entries) { if (e.cr) { cr++; } }
  return cr * 2 > entries.length;
}

/**
 * Replace `filePath` with `content` in ONE atomic step: write a sibling tmp file
 * (same directory → same filesystem; the target's permission bits copied), then
 * rename it over the target. A symlinked TODO.md is resolved first so the link
 * survives. Falls back to a plain write when the rename is refused (e.g. a file
 * held open by another process on Windows). Throws only when both fail.
 */
export function writeFileAtomicSync(filePath: string, content: string): void {
  let target = filePath;
  try { target = fs.realpathSync(filePath); } catch { /* new file */ }
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`);
  try {
    let mode: number | undefined;
    try { mode = fs.statSync(target).mode & 0o777; } catch { mode = undefined; }
    fs.writeFileSync(tmp, content, 'utf8');
    if (mode !== undefined) { try { fs.chmodSync(tmp, mode); } catch { /* best effort */ } }
    fs.renameSync(tmp, target);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* not created */ }
    fs.writeFileSync(target, content, 'utf8');
  }
}

/** Leading whitespace width of a line. */
function indentOf(ln: string): number {
  const m = ln.match(/^\s*/u);
  return m ? m[0].length : 0;
}

/** Locate the line index of `task` in `lines`: by id, then by line number (text
 *  verified), then by text — preferring a line that is not done, so an older
 *  `[x]` line with the same text is never picked over the open one. Returns -1
 *  when nothing matches. Any marker matches. */
function findTaskLineIndex(lines: string[], task: Pick<Task, 'id' | 'text' | 'line'>): number {
  const parsed = lines.map((ln, i) => parseLine(ln, i + 1));
  if (task.id) {
    const open = parsed.findIndex(t => !!t && t.id === task.id && t.status !== 'done');
    if (open >= 0) { return open; }
    const i = parsed.findIndex(t => t?.id === task.id);
    if (i >= 0) { return i; }
  }
  const li = (task.line ?? 0) - 1;
  if (li >= 0 && li < parsed.length && parsed[li] && parsed[li]!.text === task.text) { return li; }
  const open = parsed.findIndex(t => !!t && t.text === task.text && t.status !== 'done');
  if (open >= 0) { return open; }
  return parsed.findIndex(t => !!t && t.text === task.text);
}

/** Leading indent + optional `- ` of a task line (preserved on rewrites). */
function linePrefix(ln: string): string {
  const m = ln.match(/^(\s*(?:-\s*)?)\[/u);
  return m ? m[1] : '- ';
}

// ── stable ids (G15) ────────────────────────────────────────────────────────

/** Per-workspace salt for stable ids (created once, never rotated). */
export const ID_SALT_FILE = path.join('.autodev', 'harness', 'id-salt');
const SALT_RE = /^[a-f0-9]{16,64}$/;
const _saltByRoot = new Map<string, string>();

/**
 * THE stable-id salt of a workspace — the loop's dispatch backfill and the harness
 * registry both use it, so their ids agree. Random, created once under
 * `.autodev/harness/id-salt`, so the same TODO text in two workspaces never maps
 * to the same id (the id becomes the office's task id — G12 — and the office keys
 * tasks globally). An unwritable workspace gets a process-lifetime salt.
 */
export function stableIdSalt(root: string): string {
  const key = path.resolve(root);
  const hit = _saltByRoot.get(key);
  if (hit !== undefined) { return hit; }
  const file = path.join(key, ID_SALT_FILE);
  let salt = '';
  try { salt = fs.readFileSync(file, 'utf8').trim(); } catch { salt = ''; }
  if (!SALT_RE.test(salt)) {
    const fresh = crypto.randomBytes(16).toString('hex');
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // A concurrent first writer may have won the race: then use theirs.
      fs.writeFileSync(file, `${fresh}\n`, { encoding: 'utf8', flag: salt ? 'w' : 'wx' });
      salt = fresh;
    } catch {
      let other = '';
      try { other = fs.readFileSync(file, 'utf8').trim(); } catch { other = ''; }
      salt = SALT_RE.test(other) ? other : fresh;
    }
  }
  _saltByRoot.set(key, salt);
  return salt;
}

const ARCHIVE_ID_RE = /\[(task-(?:\d{4}-\d{2}-\d{2}|\d{8})-[a-f0-9]{6}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-f0-9]{16})\]/gi;
const ARCHIVE_SCAN_MAX = 4 * 1024 * 1024;
const _archiveCache = new Map<string, { key: string; ids: Set<string> }>();

/**
 * Task ids mentioned in `<root>/DONE.md` (pruneTodoToArchive's archive) — ids
 * that belonged to a task and must not be handed to a new line. Reads at most
 * the last 4 MB; cached per root by size + mtime, so calling it per mapping is
 * cheap. Empty when there is no archive.
 */
export function archivedTaskIds(root: string): Set<string> {
  const file = path.join(autodevNotesDir(path.resolve(root)), 'DONE.md');
  let st: fs.Stats;
  try { st = fs.statSync(file); } catch { _archiveCache.delete(file); return new Set(); }
  const key = `${st.size}:${st.mtimeMs}`;
  const hit = _archiveCache.get(file);
  if (hit && hit.key === key) { return hit.ids; }
  const ids = new Set<string>();
  try {
    let text: string;
    if (st.size <= ARCHIVE_SCAN_MAX) { text = fs.readFileSync(file, 'utf8'); }
    else {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(ARCHIVE_SCAN_MAX);
        fs.readSync(fd, buf, 0, ARCHIVE_SCAN_MAX, st.size - ARCHIVE_SCAN_MAX);
        text = buf.toString('utf8');
      } finally { fs.closeSync(fd); }
    }
    ARCHIVE_ID_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = ARCHIVE_ID_RE.exec(text)) !== null) { ids.add(m[1]); }
  } catch { /* unreadable → empty */ }
  _archiveCache.set(file, { key, ids });
  return ids;
}

/** Options for the stable-id functions. */
export interface StableIdOptions {
  /** Workspace salt (stableIdSalt(root)). '' / absent = unsalted (pure function tests). */
  salt?: string;
  /** Ids that must not be handed out (e.g. tombstoned/cancelled ids) — bumped past like taken ids. */
  reserved?: (id: string) => boolean;
}

/**
 * Stable id for a TODO line that has no `[id]` (G15). 16 hex (matches TASK_ID_RE),
 * derived from the workspace salt, the text and how many identical lines precede
 * it, so two equal lines still get distinct ids. Written back to the line by
 * {@link assignTaskId} at dispatch.
 */
export function stableTaskId(text: string, occurrence = 0, salt = ''): string {
  const material = salt ? `${salt}\n${text}\n${occurrence}` : `${text}\n${occurrence}`;
  return crypto.createHash('sha1').update(material).digest('hex').slice(0, 16);
}

/**
 * THE id an id-less line of `tasks` gets (the loop's dispatch backfill AND the
 * harness registry's adoption use this one function, so both agree): the
 * occurrence index is the number of identical lines above it, bumped past any
 * id already present in the file (and any `reserved` id). A line that already
 * has an id returns it.
 */
export function stableIdForLine(
  tasks: ReadonlyArray<Pick<Task, 'id' | 'text' | 'line'>>, task: Pick<Task, 'id' | 'text' | 'line'>, opts: StableIdOptions = {},
): string {
  if (task.id) { return task.id; }
  const salt = opts.salt ?? '';
  let occurrence = tasks.filter(t => t.line < task.line && t.text === task.text).length;
  const taken = new Set(tasks.map(t => t.id).filter((x): x is string => !!x));
  const busy = (id: string): boolean => taken.has(id) || !!opts.reserved?.(id);
  let id = stableTaskId(task.text, occurrence, salt);
  while (busy(id)) { id = stableTaskId(task.text, ++occurrence, salt); }
  return id;
}

/**
 * `stableIdForLine` for every line of `tasks` in one O(n) pass (same result per
 * line; for watchers / adoption over a whole file). Index-aligned with `tasks`.
 */
export function stableIdsForLines(tasks: ReadonlyArray<Pick<Task, 'id' | 'text' | 'line'>>, opts: StableIdOptions = {}): string[] {
  const salt = opts.salt ?? '';
  const taken = new Set(tasks.map(t => t.id).filter((x): x is string => !!x));
  const busy = (id: string): boolean => taken.has(id) || !!opts.reserved?.(id);
  // Lines sorted by line number give "identical lines above" as a running count.
  const order = tasks.map((t, i) => i).sort((a, b) => tasks[a].line - tasks[b].line);
  const seen = new Map<string, number>();
  const out = new Array<string>(tasks.length);
  let k = 0;
  while (k < order.length) {
    // Lines sharing one line number (not produced by the parser) see the same count.
    const ln = tasks[order[k]].line;
    const group: number[] = [];
    while (k < order.length && tasks[order[k]].line === ln) { group.push(order[k]); k++; }
    for (const i of group) {
      const t = tasks[i];
      if (t.id) { out[i] = t.id; continue; }
      let occurrence = seen.get(t.text) ?? 0;
      let id = stableTaskId(t.text, occurrence, salt);
      while (busy(id)) { id = stableTaskId(t.text, ++occurrence, salt); }
      out[i] = id;
    }
    for (const i of group) { seen.set(tasks[i].text, (seen.get(tasks[i].text) ?? 0) + 1); }
  }
  return out;
}

/**
 * Write `id` into the line of an id-less `task` (`- [ ] text` → `- [ ] [id] text`).
 * Returns true when the line now carries the id. A line that already has an id is
 * left untouched (returns true only if it is this id).
 */
export function assignTaskId(filePath: string, task: Pick<Task, 'id' | 'text' | 'line'>, id: string): boolean {
  const entries = readEntries(filePath);
  if (!entries) { return false; }
  const lines = entries.map((e) => e.text);
  const idx = findTaskLineIndex(lines, { text: task.text, line: task.line });
  if (idx < 0) { return false; }
  const cur = parseLine(lines[idx], idx + 1);
  if (!cur) { return false; }
  if (cur.id) { return cur.id === id; }
  const m = lines[idx].match(/^(\s*(?:-\s*)?(?:\[x\]\s*(?:\d{4}-\d{2}-\d{2}\s+)?|\[~\]\s*|\[\s+\]\s*))(.+)$/iu);
  if (!m) { return false; }
  entries[idx] = { text: `${m[1]}[${id}] ${m[2]}`, cr: entries[idx].cr };
  writeFileAtomicSync(filePath, joinEntries(entries));
  return true;
}

/**
 * Insert a `- [ ] [id] text` line ahead of the first `[ ]` line in the file
 * (`priority:"high"`). parseTodo/pickNextTask ignore sections, so the first open
 * line anywhere is what the loop picks next. The new line is TOP-LEVEL: when the
 * first open line is an indented sub-item, it goes before that item's top-level
 * parent (never between a parent and its children). Idempotent by id: a no-op
 * when a line with this id already exists. Falls back to {@link appendTask} when
 * the file has no `[ ]` line.
 */
export function insertTaskAtHead(filePath: string, text: string, id: string): string {
  const content = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  const parsed = parseTodoContent(content);
  if (parsed.some(t => t.id === id)) { return id; }
  const first = parsed.find(t => t.status === 'todo');
  if (!first) { return appendTask(filePath, text, id); }
  const entries = splitEntries(content);
  let idx = first.line - 1;
  let ind = indentOf(entries[idx].text);
  // Walk up to the nearest top-level ancestor (stop at a heading).
  for (let j = idx - 1; j >= 0 && ind > 0; j--) {
    const s = entries[j].text;
    if (!s.trim()) { continue; }
    if (/^#{1,6}\s/u.test(s)) { break; }
    const ji = indentOf(s);
    if (ji < ind) { idx = j; ind = ji; }
  }
  const prefix = linePrefix(entries[idx].text).replace(/^\s+/u, '');
  entries.splice(idx, 0, { text: `${prefix}[ ] [${id}] ${text}`, cr: crFor(entries, idx) });
  writeFileAtomicSync(filePath, joinEntries(entries));
  return id;
}

/** ` (cancelled)` / ` (failed: …)` label at the end of a terminal line's text. */
const TERMINAL_LABEL_RE = /\s+\((cancelled|failed:[^)]*)\)\s*$/u;

/** Text of a terminal line without a trailing `(cancelled)` / `(failed: …)` label. */
function baseText(text: string): string {
  return text.replace(TERMINAL_LABEL_RE, '');
}

/**
 * True for a `[x] <date> … (failed: <reason>)` line (G17 `## Failed`): needs
 * attention, not completed. Requires the `<date>` moveTaskToFailed writes.
 */
export function isFailedLine(t: Pick<Task, 'status' | 'text' | 'completedDate'>): boolean {
  return t.status === 'done' && !!t.completedDate && /\s\(failed:[^)]*\)\s*$/u.test(t.text);
}

/**
 * True for a `[x] <date> … (cancelled)` line (Q2): terminal, but not completed
 * work. Requires the dated form markCancelled writes, so a hand-written
 * `- [x] Report on what got (cancelled)` stays an ordinary completed task.
 */
export function isCancelledLine(t: Pick<Task, 'status' | 'text' | 'completedDate'>): boolean {
  return t.status === 'done' && !!t.completedDate && /\s\(cancelled\)\s*$/u.test(t.text);
}

/**
 * Rewrite `task`'s line (any marker) to `- [x] <date> [id] text (cancelled)` (Q2).
 * `[x]` keeps the parser unchanged and older loops from re-claiming it. With an
 * id, EVERY open line carrying that id is rewritten (a provider can restore a
 * second copy). Returns true when a line was rewritten (or already carried the
 * label).
 */
export function markCancelled(filePath: string, task: Pick<Task, 'id' | 'text' | 'line'>): boolean {
  const entries = readEntries(filePath);
  if (!entries) { return false; }
  const lines = entries.map((e) => e.text);
  let targets: number[] = [];
  if (task.id) {
    lines.forEach((ln, i) => { const p = parseLine(ln, i + 1); if (p && p.id === task.id && p.status !== 'done') { targets.push(i); } });
  }
  if (!targets.length) {
    const idx = findTaskLineIndex(lines, task);
    if (idx < 0) { return false; }
    targets = [idx];
  }
  const date = new Date().toISOString().slice(0, 10);
  let changed = false;
  let found = false;
  for (const idx of targets) {
    const cur = parseLine(lines[idx], idx + 1);
    if (!cur) { continue; }
    found = true;
    if (cur.status === 'done' && /\(cancelled\)\s*$/u.test(cur.text)) { continue; }
    const id = cur.id ?? task.id;
    entries[idx] = { text: `${linePrefix(lines[idx])}[x] ${date} ${id ? `[${id}] ` : ''}${baseText(cur.text)} (cancelled)`, cr: entries[idx].cr };
    changed = true;
  }
  if (changed) { writeFileAtomicSync(filePath, joinEntries(entries)); }
  return found;
}

/**
 * Move `task`'s line — with its indented detail lines — into a `## Failed`
 * section as `- [x] <date> [id] text (failed: <reason>)` (G17 / Q2). `[x]` means
 * neither pickNextTask, the stranded sweep nor `autoResetPendingTasks` (which only
 * touches `[~]`) can re-claim it. The section is created at the end of the file
 * when absent. Returns true when the line was moved (or already was failed).
 */
export function moveTaskToFailed(filePath: string, task: Pick<Task, 'id' | 'text' | 'line'>, reason: string): boolean {
  const entries = readEntries(filePath);
  if (!entries) { return false; }
  const lines = entries.map((e) => e.text);
  const idx = findTaskLineIndex(lines, task);
  if (idx < 0) { return false; }
  const cur = parseLine(lines[idx], idx + 1);
  if (!cur) { return false; }
  if (isFailedLine(cur)) { return true; }
  const date = new Date().toISOString().slice(0, 10);
  const id = cur.id ?? task.id;
  const safeReason = String(reason || 'failed').replace(/[()\n\r]/g, ' ').trim().slice(0, 120);
  // Indented continuation lines (details / notes, not sub-tasks) travel with it —
  // the same block rule pruneTodoToArchive uses.
  let end = idx + 1;
  while (end < entries.length) {
    const s = entries[end].text;
    if (s.trim() === '' || !/^\s+/u.test(s) || /^\s*(?:-\s*)?\[/u.test(s)) { break; }
    end++;
  }
  const cr = entries[idx].cr;
  const block: Entry[] = [
    { text: `- [x] ${date} ${id ? `[${id}] ` : ''}${baseText(cur.text)} (failed: ${safeReason})`, cr },
    ...entries.slice(idx + 1, end),
  ];
  entries.splice(idx, end - idx);
  const headIdx = entries.findIndex(e => /^##\s+Failed\s*$/u.test(e.text.trim()));
  if (headIdx >= 0) {
    // Insert at the end of the Failed section (before the next heading).
    let at = headIdx + 1;
    while (at < entries.length && !/^#{1,6}\s+/u.test(entries[at].text)) { at++; }
    while (at > headIdx + 1 && entries[at - 1].text.trim() === '') { at--; }
    entries.splice(at, 0, ...block);
  } else {
    while (entries.length && entries[entries.length - 1].text.trim() === '') { entries.pop(); }
    entries.push({ text: '', cr }, { text: '## Failed', cr }, ...block, { text: '', cr: false });
  }
  writeFileAtomicSync(filePath, joinEntries(entries));
  return true;
}

/** A line the user re-queued by un-checking a cancelled / failed line. */
export interface RequeuedLine {
  kind: 'cancelled' | 'failed';
  /** Id the terminal line carried (undefined for an id-less terminal line). */
  oldId?: string;
  /** Id the re-queued line carries now (fresh for a cancelled task; the same for a failed one; none when it had none). */
  id?: string;
  text: string;
}

/** A candidate for {@link requeueUncheckedTerminalLines}: an open line ending in a terminal label. */
export interface RequeueCandidate {
  kind: 'cancelled' | 'failed';
  /** The line's task id, if any. */
  id?: string;
  /**
   * The line still starts with the `<date>` markCancelled / moveTaskToFailed
   * wrote after `[x]` — `- [ ] <date> [id] text (label)`: the `[x]` was flipped
   * back by hand. Strong evidence the line really was terminal.
   */
  dated: boolean;
}

export interface RequeueOptions {
  /** Fresh id for a re-queued CANCELLED task (default shortId). */
  mintId?: () => string;
  /**
   * Is there evidence this candidate really was a terminal line (and nobody else
   * owns it)? Default: only the `dated` form — a line whose text merely ENDS in
   * "(cancelled)" is ordinary task text and is never touched without evidence.
   */
  accept?: (c: RequeueCandidate) => boolean;
}

/**
 * The documented RE-QUEUE rule for terminal lines (A6 / G17 / Q2):
 *
 *   An OPEN line (`[ ]` / `[~]`) that still ends with the ` (cancelled)` /
 *   ` (failed: …)` label AND for which there is EVIDENCE it really was a terminal
 *   line (`opts.accept`; the loop accepts: the leftover `<date>` prefix of an
 *   un-checked `[x] <date> …` line, a tombstoned id for cancelled, an id the
 *   loop / registry knows failed for failed — and never an id the enqueuer is
 *   still delivering) is re-queued: rewritten to a clean `- [ ] [id] text`. A
 *   re-queued CANCELLED task gets a FRESH id (its old id stays cancelled
 *   everywhere — registry, office, tombstones — and is never resurrected); a
 *   re-queued FAILED task keeps its id (failed → queued{requeued} is a legal
 *   transition); an id-less terminal line is re-queued without an id.
 *
 *   An open line with a cancelled (tombstoned) id but WITHOUT the label is what a
 *   provider writes when it restores its own stale copy of TODO.md (grok), so the
 *   loop re-cancels it. To re-run a cancelled task, un-check it and keep the label
 *   (or submit it again). A line whose text merely ends in "(cancelled)" with no
 *   evidence is left exactly as written.
 *
 * One atomic write when anything matched. Returns what was re-queued.
 */
export function requeueUncheckedTerminalLines(filePath: string, opts: RequeueOptions = {}): RequeuedLine[] {
  const mintId = opts.mintId ?? shortId;
  const accept = opts.accept ?? ((c: RequeueCandidate) => c.dated);
  const entries = readEntries(filePath);
  if (!entries) { return []; }
  const out: RequeuedLine[] = [];
  for (let i = 0; i < entries.length; i++) {
    const p = parseLine(entries[i].text, i + 1);
    if (!p || p.status === 'done') { continue; }
    let id = p.id;
    let body = p.text;
    let dated = false;
    if (!id) {
      const dm = body.match(/^\d{4}-\d{2}-\d{2}\s+(.+)$/u);
      if (dm) {
        dated = true;
        const ex = extractId(dm[1]);
        id = ex.id; body = ex.text;
      }
    }
    const lm = body.match(TERMINAL_LABEL_RE);
    if (!lm) { continue; }
    const text = baseText(body).trim();
    if (!text) { continue; }
    const kind: RequeuedLine['kind'] = lm[1] === 'cancelled' ? 'cancelled' : 'failed';
    if (!accept({ kind, id, dated })) { continue; }
    const newId = !id ? undefined : kind === 'cancelled' ? mintId() : id;
    entries[i] = { text: `${linePrefix(entries[i].text)}[ ] ${newId ? `[${newId}] ` : ''}${text}`, cr: entries[i].cr };
    out.push({ kind, oldId: id, id: newId, text });
  }
  if (out.length) { writeFileAtomicSync(filePath, joinEntries(entries)); }
  return out;
}

/** A `## Failed` line as the outage re-queue sees it. */
export interface FailedTaskLine { id?: string; text: string; reason: string; date?: string; line: number }

/** Every `[x] <date> … (failed: <reason>)` line, with its reason split out. */
export function listFailedTasks(filePath: string): FailedTaskLine[] {
  if (!fs.existsSync(filePath)) { return []; }
  const out: FailedTaskLine[] = [];
  for (const t of parseTodo(filePath)) {
    if (!isFailedLine(t)) { continue; }
    const m = t.text.match(/\s\(failed:\s*([^)]*)\)\s*$/u);
    out.push({ id: t.id, text: baseText(t.text).trim(), reason: (m?.[1] ?? '').trim(), date: t.completedDate, line: t.line });
  }
  return out;
}

/**
 * Re-queue ONE `## Failed` line: remove it (with its indented continuation
 * lines) and put it back as `- [ ] [id] text` before the first open task (or at
 * the end of the Todo list). Keeps the id. Returns false when no failed line
 * matched.
 */
export function requeueFailedTask(filePath: string, f: Pick<FailedTaskLine, 'id' | 'text'>): boolean {
  const entries = readEntries(filePath);
  if (!entries) { return false; }
  let idx = -1;
  for (let i = 0; i < entries.length; i++) {
    const p = parseLine(entries[i].text, i + 1);
    if (!p || !isFailedLine(p)) { continue; }
    if (f.id ? p.id === f.id : baseText(p.text).trim() === f.text) { idx = i; break; }
  }
  if (idx < 0) { return false; }
  let end = idx + 1;
  while (end < entries.length) {
    const s = entries[end].text;
    if (s.trim() === '' || !/^\s+/u.test(s) || /^\s*(?:-\s*)?\[/u.test(s)) { break; }
    end++;
  }
  entries.splice(idx, end - idx);
  // Drop an empty `## Failed` heading left behind.
  for (let i = 0; i < entries.length; i++) {
    if (!/^##\s+Failed\s*$/u.test(entries[i].text)) { continue; }
    let j = i + 1;
    while (j < entries.length && entries[j].text.trim() === '') { j++; }
    if (j >= entries.length || /^#{1,6}\s/u.test(entries[j].text)) { entries.splice(i, j - i); }
    break;
  }
  writeFileAtomicSync(filePath, joinEntries(entries));
  if (f.id) { insertTaskAtHead(filePath, f.text, f.id); } else { appendTask(filePath, f.text); }
  return true;
}
