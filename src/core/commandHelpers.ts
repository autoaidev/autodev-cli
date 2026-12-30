// ---------------------------------------------------------------------------
// Shared shell-command builders used by every CLI provider strategy AND the
// dispatcher. Extracted from dispatcher.ts so the provider classes can reuse
// them without a circular import (DRY — one definition of how we tee output,
// capture exit codes, and bracket a run with synthetic hook events).
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getManualHookCmd } from '../hooksManager';

/** Tee a command's combined stdout/stderr to `outFile` (UTF-8, BOM-aware). */
export function teeCommand(cmd: string, outFile: string): string {
  if (os.platform() === 'win32') {
    const utf8NoBom = 'New-Object System.Text.UTF8Encoding($false)';
    return `$OutputEncoding=${utf8NoBom}; [Console]::OutputEncoding=${utf8NoBom}; ${cmd} 2>&1 | Tee-Object -FilePath ${JSON.stringify(outFile)}`;
  }
  return `{ LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 ${cmd}; } 2>&1 | tee ${JSON.stringify(outFile)}`;
}

/** Append a step that writes the command's exit code to `exitFile`. */
export function withExitFile(cmd: string, exitFile: string): string {
  const q = JSON.stringify(exitFile);
  if (os.platform() === 'win32') {
    return `${cmd}; [System.IO.File]::WriteAllText(${q}, $LASTEXITCODE.ToString())`;
  }
  return `{ ${cmd}; echo $? > ${q}; }`;
}

/**
 * Bracket a command with synthetic SessionStart / SessionEnd hook events
 * (`.autodev/hooks-events.jsonl`) for providers without native hooks
 * (copilot-cli, opencode-cli). The post hook always runs even on failure.
 */
export function wrapWithSyntheticHooks(cmd: string, provider: string, workspaceRoot: string, sessionName: string): string {
  const pre  = getManualHookCmd(provider, 'SessionStart', workspaceRoot, sessionName);
  const post = getManualHookCmd(provider, 'SessionEnd',   workspaceRoot, sessionName);
  // No safe node runtime: skip the synthetic hooks rather than launch an editor.
  if (!pre || !post) { return cmd; }
  if (os.platform() === 'win32') {
    return `${pre}; ${cmd}; ${post}`;
  }
  return `${pre}; { ${cmd}; }; ${post}`;
}

/** Combine profile + message into a temp file under `.autodev/messages/` and return its path. */
export function writeCombinedFile(root: string, agentProfileFile: string, messageFile: string, includeProfile: boolean): string {
  const msgsDir = path.join(root, '.autodev', 'messages');
  if (!fs.existsSync(msgsDir)) { fs.mkdirSync(msgsDir, { recursive: true }); }
  const msgContent = fs.readFileSync(messageFile, 'utf8');
  let combined = msgContent;
  if (includeProfile) {
    // DEFENSIVE: a missing/unreadable PROGRAM.md must NEVER fail dispatch (→ a
    // failed task). The callers try rebuildProfile first, but if that throws (a
    // Windows media-layout / path issue in an office scratch dir left PROGRAM.md
    // uncreated), we must still dispatch — the agent runs without the inlined
    // profile this turn and picks it up via the AGENTS.md → @.autodev/PROGRAM.md
    // pointer once the next rebuild lands. Read defensively rather than throwing.
    let profileContent = '';
    try { profileContent = fs.readFileSync(agentProfileFile, 'utf8'); } catch { profileContent = ''; }
    // Task message FIRST so the agent sees the current task immediately.
    combined = profileContent ? `${msgContent}\n\n---\n\n${profileContent}` : msgContent;
  }
  // Reclaim the combined files of PREVIOUS turns (each embeds the whole PROGRAM.md
  // and they were never deleted). Done here — at the start of the next dispatch —
  // not right after dispatch, because providers READ this file during their turn
  // (see reminder-dispatch-seam). Only old ones beyond the newest few are removed.
  pruneMessagesDir(root);
  const combinedFile = path.join(msgsDir, `temp_${Date.now()}.md`);
  fs.writeFileSync(combinedFile, combined, 'utf8');
  return combinedFile;
}

/** Newest combined `temp_<ms>.md` files kept (current turn + a possible steer/overlap). */
export const TEMP_COMBINED_KEEP = 5;
/** A `temp_*` file younger than this is never removed (a long turn may still read it). */
export const TEMP_COMBINED_MIN_AGE_MS = 30 * 60 * 1000;
/** Newest `MESSAGE_<ts>.md` task messages kept. */
export const MESSAGE_FILES_KEEP = 300;

/**
 * Bound `.autodev/messages/`: keep the newest TEMP_COMBINED_KEEP `temp_*.md`
 * (and any younger than TEMP_COMBINED_MIN_AGE_MS) and the newest
 * MESSAGE_FILES_KEEP `MESSAGE_*.md`. Only plain files matching those two exact
 * patterns directly in the dir are touched — `attachments/` and anything else is
 * never visited. Best-effort; never throws.
 */
export function pruneMessagesDir(root: string, now = Date.now()): void {
  const dir = path.join(root, '.autodev', 'messages');
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return; }
  const temps = names.filter(n => /^temp_\d+\.md$/.test(n))
    .sort((a, b) => Number(a.slice(5, -3)) - Number(b.slice(5, -3)));
  for (const n of temps.slice(0, Math.max(0, temps.length - TEMP_COMBINED_KEEP))) {
    const f = path.join(dir, n);
    try {
      const st = fs.lstatSync(f);
      if (!st.isFile() || now - st.mtimeMs < TEMP_COMBINED_MIN_AGE_MS) { continue; }
      fs.unlinkSync(f);
    } catch { /* ignore */ }
  }
  const msgs = names.filter(n => /^MESSAGE_\d{8}_\d{6}\.md$/.test(n)).sort(); // timestamp-sortable
  for (const n of msgs.slice(0, Math.max(0, msgs.length - MESSAGE_FILES_KEEP))) {
    const f = path.join(dir, n);
    try { if (fs.lstatSync(f).isFile()) { fs.unlinkSync(f); } } catch { /* ignore */ }
  }
}
