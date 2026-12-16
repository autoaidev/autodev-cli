import * as fs from 'fs';
import * as path from 'path';

// ---------------------------------------------------------------------------
// warnings — problems the USER should see, beyond a log line nobody reads.
//
// `<root>/.autodev/warnings.json`:
//   { "warnings": [ { "code": "config-unparseable", "file": "/abs/path",
//                     "message": "plain words", "at": "ISO" } ] }
// One entry per code+file (re-recording refreshes it). An entry is cleared once
// the problem is gone (e.g. the file parses / is written again). The desktop
// app displays this file; `autodev status` prints it.
//
// Codes: 'config-unparseable' (a config AutoDev refused to rewrite: it does not
// parse, or it has comments a rewrite would drop), 'skill-skipped' (an office
// skill not written because a different skill with that name already exists).
// Best-effort: never throws.
// ---------------------------------------------------------------------------

export type WarningCode = 'config-unparseable' | 'skill-skipped';

export interface UserWarning { code: WarningCode | string; file: string; message: string; at: string }

export function warningsPath(root: string): string {
  return path.join(root, '.autodev', 'warnings.json');
}

export function readWarnings(root: string): UserWarning[] {
  try {
    const raw = JSON.parse(fs.readFileSync(warningsPath(root), 'utf8')) as { warnings?: unknown };
    return Array.isArray(raw.warnings)
      ? raw.warnings.filter((w): w is UserWarning => !!w && typeof w === 'object' && typeof (w as UserWarning).code === 'string' && typeof (w as UserWarning).file === 'string')
      : [];
  } catch { return []; }
}

function writeWarnings(root: string, list: UserWarning[]): void {
  const f = warningsPath(root);
  try {
    if (list.length === 0) { if (fs.existsSync(f)) { fs.unlinkSync(f); } return; }
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ warnings: list }, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, f);
  } catch { /* best effort */ }
}

/** Record (or refresh) a warning, deduped by code + file. */
export function recordWarning(root: string | undefined | null, code: WarningCode, file: string, message: string): void {
  if (!root) { return; }
  const abs = path.resolve(file);
  const list = readWarnings(root).filter((w) => !(w.code === code && path.resolve(w.file) === abs));
  list.push({ code, file: abs, message, at: new Date().toISOString() });
  writeWarnings(root, list);
}

/** Clear the warning for code + file (no-op when absent). */
export function clearWarning(root: string | undefined | null, code: WarningCode, file: string): void {
  if (!root) { return; }
  const abs = path.resolve(file);
  const cur = readWarnings(root);
  const next = cur.filter((w) => !(w.code === code && path.resolve(w.file) === abs));
  if (next.length !== cur.length) { writeWarnings(root, next); }
}
