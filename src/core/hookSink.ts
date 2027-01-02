// ---------------------------------------------------------------------------
// hookSink — the ONE function every in-process writer of
// `<root>/.autodev/hooks-events.jsonl` goes through (docs/HARNESS-API-PLAN.md
// §4.5 "One ingest point", G4).
//
//   recordHookEvent(root, ev)
//     ├─ a live HookBus for `root` exists in THIS process
//     │     → bus.record(ev): redact, stamp seq/_hb/_task_id/_turn_id, append
//     │       ONE line, publish to subscribers (the bus's tail skips its own
//     │       `_hb`, so the line is never ingested twice)
//     └─ no bus (plain `autodev start` today, tests, the extension host)
//           → the legacy append: `JSON.stringify(ev) + '\n'`, same field order
//             and the SAME redaction as before (none here — each writer redacts
//             its own payload, as it always did), PLUS `_task_id`/`_turn_id`
//             read from `.autodev/current-turn.json` at write time. The keys are
//             ALWAYS written (null between turns) so a bus in another process
//             treats the stamp as authoritative and never infers it later.
//
// Never throws: a telemetry write must never break a task.
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as path from 'path';
import { HookBus, HOOK_LINE_KEYS, HOOKS_EVENTS_FILE } from './hookBus';
import { readCurrentTurn } from '../harness/currentTurn';
import { maybePruneHookEvents } from './hookEventsPrune';

export interface RecordHookEventOptions {
  /**
   * Skip the in-process bus and always do the legacy append (still stamped).
   * For callers that must hit the file even while a bus owns the root.
   */
  bypassBus?: boolean;
}

/** `<root>/.autodev/hooks-events.jsonl` */
export function hookEventsFile(root: string): string {
  return path.join(root, '.autodev', HOOKS_EVENTS_FILE);
}

/**
 * The task/turn correlation stamped on a line written right now, read from
 * `<root>/.autodev/current-turn.json`. Missing / corrupt file → nulls.
 */
export function currentTurnStamp(root: string): { task_id: string | null; turn_id: string | null } {
  const t = readCurrentTurn(root);
  return { task_id: t?.task_id ?? null, turn_id: t?.turn_id ?? null };
}

function hasOwn(o: object, k: string): boolean {
  return Object.prototype.hasOwnProperty.call(o, k);
}

/**
 * Record one hook event for `root`. Returns true when the event was handed to
 * the bus or appended to the file, false when the write failed (callers may
 * log; nothing is thrown).
 */
export function recordHookEvent(
  root: string,
  ev: Record<string, unknown>,
  opts: RecordHookEventOptions = {},
): boolean {
  try {
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) { return false; }
    // Source tag: lines the CLI writes itself are `loop`; the generated hook
    // scripts tag theirs `hook` (hooksManager v6). A caller's own tag is kept.
    if (!hasOwn(ev, HOOK_LINE_KEYS.src)) { ev = { ...ev, [HOOK_LINE_KEYS.src]: 'loop' }; }
    if (!opts.bypassBus) {
      const bus = HookBus.get(root);
      if (bus && !bus.closed) {
        bus.record(ev);
        return true;
      }
    }
    // Legacy append. A caller that already stamped the line keeps its stamp.
    let line: Record<string, unknown> = ev;
    if (!hasOwn(ev, HOOK_LINE_KEYS.task)) {
      const st = currentTurnStamp(root);
      line = { ...ev, [HOOK_LINE_KEYS.task]: st.task_id, [HOOK_LINE_KEYS.turn]: st.turn_id };
    } else if (!hasOwn(ev, HOOK_LINE_KEYS.turn)) {
      line = { ...ev, [HOOK_LINE_KEYS.turn]: null };
    }
    const dir = path.join(root, '.autodev');
    if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); }
    const file = path.join(dir, HOOKS_EVENTS_FILE);
    fs.appendFileSync(file, JSON.stringify(line) + '\n', 'utf8');
    maybePruneHookEvents(file);
    return true;
  } catch {
    return false; /* non-critical telemetry */
  }
}
