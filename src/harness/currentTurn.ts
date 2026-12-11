// ---------------------------------------------------------------------------
// `.autodev/current-turn.json` — the task/turn the loop is dispatching right
// now (docs/HARNESS-API-PLAN.md §4.5 "Task correlation").
//
// The HookBus writes it on every turn boundary (and nulls at bus start); the
// loop writes it directly only when it runs without a harness engine.
// OUT-OF-PROCESS hook writers (Claude/Copilot `hook-append` scripts, the
// opencode plugin) and the no-bus hookSink read it and stamp `_task_id` /
// `_turn_id` on the line AT WRITE TIME, so tail lag can never misattribute a
// line to the next task. Between turns the file holds nulls (writers then stamp
// null, never "inferred later").
//
// The file also names its WRITER (`pid`, and on linux `pidStart` = the
// /proc/<pid>/stat start time): a loop that was SIGKILLed mid-turn cannot null
// the file, so readers ignore a file whose writer is no longer alive (scripts:
// `process.kill(pid, 0)`; in-process readers also compare pidStart, so a
// recycled pid does not revive it). A file without `pid` (older writer) is
// trusted as before.
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as path from 'path';
import { pidAlive, processIdentity } from '../core/rootLock';

export interface CurrentTurn {
  task_id: string | null;
  turn_id: string | null;
  /** Never written; kept for back-compat of the type ('' when absent). */
  at: string;
  /** The writer's pid (0 when absent — a file from an older writer). */
  pid: number;
  /** The writer's start identity (linux), null when absent / unavailable. */
  pidStart: string | null;
}

export function currentTurnPath(root: string): string {
  return path.join(root, '.autodev', 'current-turn.json');
}

/** This process's start identity, computed once (it never changes). */
let _selfStart: string | null | undefined;
function selfStart(): string | null {
  if (_selfStart === undefined) { _selfStart = processIdentity(process.pid); }
  return _selfStart;
}

/**
 * THE writer of current-turn.json (atomic tmp → rename; never throws). The file
 * is `{task_id, turn_id, pid, pidStart}`; the hook scripts read
 * `task_id`/`turn_id` (+ `pid` for the liveness check). Called by the HookBus
 * on turn boundaries (and by the loop directly only when it runs without a
 * harness engine).
 */
export function writeCurrentTurn(root: string, ctx: { task_id: string | null; turn_id: string | null } | null): void {
  const file = currentTurnPath(root);
  const body = {
    task_id: ctx?.task_id ?? null,
    turn_id: ctx?.turn_id ?? null,
    pid: process.pid,
    pidStart: selfStart(),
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

/** Is the process that wrote this file still the one running under its pid? */
export function currentTurnWriterAlive(t: Pick<CurrentTurn, 'pid' | 'pidStart'>): boolean {
  if (!t.pid || t.pid <= 0) { return true; } // older writer without a pid: trusted as before
  if (t.pid === process.pid) { return !t.pidStart || selfStart() === null || t.pidStart === selfStart(); }
  // pid 1 is legitimate: a deployer Docker agent runs the loop AS PID 1 (no
  // --init). It is always "alive" (init / EPERM), so only the start identity can
  // tell the container's loop from the host's init — compare it when present.
  if (!pidAlive(t.pid)) { return false; }
  if (!t.pidStart) { return true; }
  const now = processIdentity(t.pid);
  return now === null || now === t.pidStart;
}

/**
 * The current turn, or null when the file is missing / unreadable. A file whose
 * writer is dead (see currentTurnWriterAlive) reads as task/turn null.
 */
export function readCurrentTurn(root: string): CurrentTurn | null {
  try {
    const j = JSON.parse(fs.readFileSync(currentTurnPath(root), 'utf8')) as Partial<CurrentTurn>;
    const t: CurrentTurn = {
      task_id: typeof j.task_id === 'string' ? j.task_id : null,
      turn_id: typeof j.turn_id === 'string' ? j.turn_id : null,
      at: typeof j.at === 'string' ? j.at : '',
      pid: typeof j.pid === 'number' && Number.isInteger(j.pid) && j.pid > 0 ? j.pid : 0,
      pidStart: typeof j.pidStart === 'string' && j.pidStart ? j.pidStart : null,
    };
    if (!currentTurnWriterAlive(t)) { t.task_id = null; t.turn_id = null; }
    return t;
  } catch { return null; }
}

export function removeCurrentTurn(root: string): void {
  try { fs.unlinkSync(currentTurnPath(root)); } catch { /* ignore */ }
}
