// ---------------------------------------------------------------------------
// `.autodev/current-turn.json` — the task/turn the loop is dispatching right
// now (docs/HARNESS-API-PLAN.md §4.5 "Task correlation").
//
// The HookBus writes it on every turn boundary; OUT-OF-PROCESS hook writers
// (Claude/Copilot `hook-append` scripts, the opencode plugin) read it and stamp
// `_task_id` / `_turn_id` on the line AT WRITE TIME, so tail lag can never
// misattribute a line to the next task. Between turns the file holds nulls
// (writers then stamp null, never "inferred later").
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as path from 'path';

export interface CurrentTurn {
  task_id: string | null;
  turn_id: string | null;
  /** Not written any more (the file is exactly `{task_id, turn_id}`); '' when absent. */
  at: string;
  /** Not written any more; 0 when absent. */
  pid: number;
}

export function currentTurnPath(root: string): string {
  return path.join(root, '.autodev', 'current-turn.json');
}

/**
 * THE writer of current-turn.json (atomic tmp → rename; never throws). The file
 * format is exactly `{task_id, turn_id}` — what the loop has always written and
 * what the hook scripts read. Called by the HookBus on turn boundaries (and by
 * the loop directly only when it runs without a harness engine).
 */
export function writeCurrentTurn(root: string, ctx: { task_id: string | null; turn_id: string | null } | null): void {
  const file = currentTurnPath(root);
  const body = {
    task_id: ctx?.task_id ?? null,
    turn_id: ctx?.turn_id ?? null,
  };
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(body) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

/** The current turn, or null when the file is missing / unreadable. */
export function readCurrentTurn(root: string): CurrentTurn | null {
  try {
    const j = JSON.parse(fs.readFileSync(currentTurnPath(root), 'utf8')) as Partial<CurrentTurn>;
    return {
      task_id: typeof j.task_id === 'string' ? j.task_id : null,
      turn_id: typeof j.turn_id === 'string' ? j.turn_id : null,
      at: typeof j.at === 'string' ? j.at : '',
      pid: typeof j.pid === 'number' ? j.pid : 0,
    };
  } catch { return null; }
}

export function removeCurrentTurn(root: string): void {
  try { fs.unlinkSync(currentTurnPath(root)); } catch { /* ignore */ }
}
