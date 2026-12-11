import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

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
  const lines = content.split('\n');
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
      fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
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
      fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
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
  const lines = content.split('\n');

  // Primary: replace by line number — preserves the full original text including
  // any [task-id] prefix, which the regex approach would miss (task.text strips the ID).
  const lineIdx = task.line - 1;
  if (lineIdx >= 0 && lineIdx < lines.length) {
    const ln = lines[lineIdx];
    const m = ln.match(/^(\s*(?:-\s*)?)(?:\[~\]|\[\s+\])(\s+.+)$/iu);
    if (m) {
      // Preserve everything after the marker (including any [task-id] prefix)
      lines[lineIdx] = `${m[1]}[x] ${date}  ${m[2].trimStart()}`;
      fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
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
      fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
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
    const sep = before.length > 0 && !before.endsWith('\n') ? '\n' : '';
    content = before + sep + line + '\n' + after;
  } else {
    const sep = content.length > 0 && !content.endsWith('\n') ? '\n' : '';
    content += sep + `## Todo\n${line}\n`;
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
 * - Returns the number of top-level `[x]` lines moved.
 */
export function pruneTodoToArchive(todoPath: string, workspaceRoot: string): number {
  if (!fs.existsSync(todoPath)) { return 0; }

  const raw = fs.readFileSync(todoPath, 'utf8');
  const lines = raw.split('\n');

  const keptLines: string[] = [];
  const doneLines: string[] = [];
  let doneCount = 0;

  // Walk line-by-line.  A done block = the [x] line itself plus any
  // immediately-following lines that are indented (subtasks / continuations).
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const isDone = /^\s*(?:-\s*)?\[x\]/iu.test(line);

    if (isDone) {
      doneCount++;
      doneLines.push(line);
      i++;
      // Collect indented continuation lines that belong to this done task
      while (i < lines.length) {
        const next = lines[i];
        // A continuation is any non-empty line that starts with whitespace
        // (indented subtask) and is not itself a new top-level task marker
        if (next.trim() === '') { break; }
        if (/^\s+/.test(next) && !/^\s*(?:-\s*)?\[/.test(next)) {
          doneLines.push(next);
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

  if (doneCount === 0) { return 0; }

  // Re-write TODO.md without the done lines, collapsing consecutive blank lines
  const newTodo = keptLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')  // collapse 3+ blank lines to 2
    .trimEnd() + '\n';
  fs.writeFileSync(todoPath, newTodo, 'utf8');

  // Append to DONE.md
  const archivePath = path.join(workspaceRoot, 'DONE.md');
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
// ---------------------------------------------------------------------------

/** Locate the line index of `task` in `lines`: by id, then by line number (text
 *  verified), then by text. Returns -1 when nothing matches. Any marker matches. */
function findTaskLineIndex(lines: string[], task: Pick<Task, 'id' | 'text' | 'line'>): number {
  const parsed = lines.map((ln, i) => parseLine(ln, i + 1));
  if (task.id) {
    const i = parsed.findIndex(t => t?.id === task.id);
    if (i >= 0) { return i; }
  }
  const li = (task.line ?? 0) - 1;
  if (li >= 0 && li < parsed.length && parsed[li] && parsed[li]!.text === task.text) { return li; }
  return parsed.findIndex(t => !!t && t.text === task.text);
}

/** Leading indent + optional `- ` of a task line (preserved on rewrites). */
function linePrefix(ln: string): string {
  const m = ln.match(/^(\s*(?:-\s*)?)\[/u);
  return m ? m[1] : '- ';
}

/**
 * Stable id for a TODO line that has no `[id]` (G15). 16 hex (matches TASK_ID_RE),
 * derived from the text plus how many identical lines precede it, so two equal
 * lines still get distinct ids. Written back to the line by {@link assignTaskId}.
 */
export function stableTaskId(text: string, occurrence = 0): string {
  return crypto.createHash('sha1').update(`${text}\n${occurrence}`).digest('hex').slice(0, 16);
}

/**
 * THE id an id-less line of `tasks` gets (the loop's dispatch backfill AND the
 * harness registry's adoption use this one function, so both agree): the
 * occurrence index is the number of identical lines above it, bumped past any
 * id already present in the file. A line that already has an id returns it.
 */
export function stableIdForLine(tasks: ReadonlyArray<Pick<Task, 'id' | 'text' | 'line'>>, task: Pick<Task, 'id' | 'text' | 'line'>): string {
  if (task.id) { return task.id; }
  let occurrence = tasks.filter(t => t.line < task.line && t.text === task.text).length;
  const taken = new Set(tasks.map(t => t.id).filter((x): x is string => !!x));
  let id = stableTaskId(task.text, occurrence);
  while (taken.has(id)) { id = stableTaskId(task.text, ++occurrence); }
  return id;
}

/**
 * `stableIdForLine` for every line of `tasks` in one O(n) pass (same result per
 * line; for watchers / adoption over a whole file). Index-aligned with `tasks`.
 */
export function stableIdsForLines(tasks: ReadonlyArray<Pick<Task, 'id' | 'text' | 'line'>>): string[] {
  const taken = new Set(tasks.map(t => t.id).filter((x): x is string => !!x));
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
      let id = stableTaskId(t.text, occurrence);
      while (taken.has(id)) { id = stableTaskId(t.text, ++occurrence); }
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
  if (!fs.existsSync(filePath)) { return false; }
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split('\n');
  const idx = findTaskLineIndex(lines, { text: task.text, line: task.line });
  if (idx < 0) { return false; }
  const cur = parseLine(lines[idx], idx + 1);
  if (!cur) { return false; }
  if (cur.id) { return cur.id === id; }
  const m = lines[idx].match(/^(\s*(?:-\s*)?(?:\[x\]\s*(?:\d{4}-\d{2}-\d{2}\s+)?|\[~\]\s*|\[\s+\]\s*))(.+)$/iu);
  if (!m) { return false; }
  lines[idx] = `${m[1]}[${id}] ${m[2]}`;
  fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
  return true;
}

/**
 * Insert a `- [ ] [id] text` line BEFORE the first `[ ]` line in the file
 * (`priority:"high"`). parseTodo/pickNextTask ignore sections, so the first open
 * line anywhere is what the loop picks next. Idempotent by id: a no-op when a
 * line with this id already exists. Falls back to {@link appendTask} when the file
 * has no `[ ]` line.
 */
export function insertTaskAtHead(filePath: string, text: string, id: string): string {
  const content = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  const parsed = parseTodoContent(content);
  if (parsed.some(t => t.id === id)) { return id; }
  const first = parsed.find(t => t.status === 'todo');
  if (!first) { return appendTask(filePath, text, id); }
  const lines = content.split('\n');
  const idx = first.line - 1;
  lines.splice(idx, 0, `${linePrefix(lines[idx])}[ ] [${id}] ${text}`);
  fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
  return id;
}

/** Text of a terminal line without a trailing `(cancelled)` / `(failed: …)` label. */
function baseText(text: string): string {
  return text.replace(/\s+\((?:cancelled|failed:[^)]*)\)\s*$/u, '');
}

/**
 * Rewrite `task`'s line (any marker) to `- [x] <date> [id] text (cancelled)` (Q2).
 * `[x]` keeps the parser unchanged and older loops from re-claiming it. Returns
 * true when a line was rewritten (or already carried the label).
 */
export function markCancelled(filePath: string, task: Pick<Task, 'id' | 'text' | 'line'>): boolean {
  if (!fs.existsSync(filePath)) { return false; }
  const lines = fs.readFileSync(filePath, 'utf8').split('\n');
  const idx = findTaskLineIndex(lines, task);
  if (idx < 0) { return false; }
  const cur = parseLine(lines[idx], idx + 1);
  if (!cur) { return false; }
  if (cur.status === 'done' && /\(cancelled\)\s*$/u.test(cur.text)) { return true; }
  const date = new Date().toISOString().slice(0, 10);
  const id = cur.id ?? task.id;
  lines[idx] = `${linePrefix(lines[idx])}[x] ${date} ${id ? `[${id}] ` : ''}${baseText(cur.text)} (cancelled)`;
  fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
  return true;
}

/**
 * Move `task`'s line into a `## Failed` section as
 * `- [x] <date> [id] text (failed: <reason>)` (G17 / Q2). `[x]` means neither
 * pickNextTask, the stranded sweep nor `autoResetPendingTasks` (which only touches
 * `[~]`) can re-claim it. The section is created at the end of the file when
 * absent. Returns true when the line was moved.
 */
export function moveTaskToFailed(filePath: string, task: Pick<Task, 'id' | 'text' | 'line'>, reason: string): boolean {
  if (!fs.existsSync(filePath)) { return false; }
  const lines = fs.readFileSync(filePath, 'utf8').split('\n');
  const idx = findTaskLineIndex(lines, task);
  if (idx < 0) { return false; }
  const cur = parseLine(lines[idx], idx + 1);
  if (!cur) { return false; }
  const date = new Date().toISOString().slice(0, 10);
  const id = cur.id ?? task.id;
  const safeReason = String(reason || 'failed').replace(/[()\n\r]/g, ' ').trim().slice(0, 120);
  const entry = `- [x] ${date} ${id ? `[${id}] ` : ''}${baseText(cur.text)} (failed: ${safeReason})`;
  lines.splice(idx, 1);
  const headIdx = lines.findIndex(l => /^##\s+Failed\s*$/u.test(l.trim()));
  if (headIdx >= 0) {
    // Insert at the end of the Failed section (before the next heading).
    let at = headIdx + 1;
    while (at < lines.length && !/^#{1,6}\s+/u.test(lines[at])) { at++; }
    while (at > headIdx + 1 && lines[at - 1].trim() === '') { at--; }
    lines.splice(at, 0, entry);
  } else {
    while (lines.length && lines[lines.length - 1].trim() === '') { lines.pop(); }
    lines.push('', '## Failed', entry, '');
  }
  fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
  return true;
}
