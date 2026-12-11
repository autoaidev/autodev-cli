// ---------------------------------------------------------------------------
// Shared bits of the provider cancel contract (IProvider.cancel, harness plan
// §5.1). Every provider's cancel: interrupt the in-flight turn WITHOUT tearing
// the session down, resolve true once the turn has ended (or none was in
// flight), false when it could not be confirmed. Never throws.
// ---------------------------------------------------------------------------

/**
 * Exit code a provider writes to the per-turn exit file when the turn ended
 * because WE cancelled it (the conventional "interrupted" code, 128 + SIGINT).
 * The loop's cancel invariant decides the task outcome itself; this code only
 * makes a cancelled turn distinguishable from a clean or crashed one in the
 * exit file. An agent that reports `cancelled` on its own (not requested by us)
 * keeps its previous exit code.
 */
export const CANCELLED_EXIT_CODE = 130;

/** Default wait for a turn to end after an in-band interrupt (TUI / SDK abort)
 *  before escalating. Env AUTODEV_CANCEL_GRACE_MS (0 = escalate at once);
 *  default 30 s, the same window the ACP cancel uses. */
export function cancelGraceMs(): number {
  const raw = String(process.env['AUTODEV_CANCEL_GRACE_MS'] ?? process.env['AUTODEV_ACP_CANCEL_GRACE_MS'] ?? '').trim();
  const n = Number.parseInt(raw, 10);
  if (raw !== '' && Number.isFinite(n) && n >= 0) { return n; }
  return 30 * 1000;
}

/** Poll `cond` every `stepMs` until it is true (→ true) or `ms` elapse (→ false). */
export async function waitUntil(cond: () => boolean, ms: number, stepMs = 25): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, ms);
  for (;;) {
    let done = false;
    try { done = cond(); } catch { done = false; }
    if (done) { return true; }
    if (Date.now() >= deadline) { return false; }
    await new Promise<void>((r) => setTimeout(r, stepMs));
  }
}

/** Race a promise against a timeout; resolves `fallback` when it does not settle
 *  (or rejects) within `ms`. */
export async function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p.catch(() => fallback),
      new Promise<T>((resolve) => { t = setTimeout(() => resolve(fallback), Math.max(0, ms)); }),
    ]);
  } finally {
    if (t) { clearTimeout(t); }
  }
}

/**
 * The task loop's own wait for a provider cancel (`TaskLoopRunner.cancelTimeoutMs`,
 * src/taskLoop.ts). Every provider-side budget below is DERIVED from it, so the
 * two cannot drift: a provider cancel always ends before the loop stops waiting
 * and moves on to the next task (otherwise a late escalation would act on the
 * NEXT turn).
 */
export const LOOP_CANCEL_TIMEOUT_MS = 35_000;

/** Minimum slack between the end of any provider cancel and the loop's timeout. */
export const CANCEL_HEADROOM_MS = 2_000;

/** Absolute ceiling of ONE provider cancel, nested calls included
 *  (= LOOP_CANCEL_TIMEOUT_MS − CANCEL_HEADROOM_MS = 33 s). */
export const CANCEL_MAX_TOTAL_MS = LOOP_CANCEL_TIMEOUT_MS - CANCEL_HEADROOM_MS;

/**
 * Time a provider cancel may spend AFTER its grace: the kill / evict / dispose
 * escalation plus the wait for the turn to unwind. With the default 30 s grace,
 * grace + escalation = CANCEL_MAX_TOTAL_MS exactly. A larger
 * AUTODEV_CANCEL_GRACE_MS is clamped by CANCEL_MAX_TOTAL_MS (the escalation then
 * gets what is left).
 */
export const CANCEL_ESCALATION_MS = 3_000;

/** A cancel's time budget, measured from its start. The in-band interrupt (and
 *  the wait for the turn to end) gets `graceMs`; the escalation gets the rest of
 *  `max(graceMs + CANCEL_ESCALATION_MS, minTotalMs)`; EVERYTHING is hard-capped
 *  at CANCEL_MAX_TOTAL_MS from the start — `minMs` floors never pierce the cap. */
export interface CancelBudget {
  /** ms left of the grace (≥ 0, ≤ the hard cap). */
  graceLeft(): number;
  /** ms left of the whole budget (≥ `minMs` while the hard cap allows, never past it). */
  left(minMs?: number): number;
  /** ms left until the hard cap (CANCEL_MAX_TOTAL_MS from the start). */
  hardLeft(): number;
}

export function cancelBudget(graceMs: number, now: number = Date.now(), opts: { minTotalMs?: number } = {}): CancelBudget {
  const g = Math.max(0, graceMs);
  const hardEnd = now + CANCEL_MAX_TOTAL_MS;
  const softEnd = Math.min(hardEnd, now + Math.max(g + CANCEL_ESCALATION_MS, opts.minTotalMs ?? 0));
  const graceEnd = Math.min(hardEnd, now + g);
  const hardLeft = (): number => Math.max(0, hardEnd - Date.now());
  return {
    graceLeft: () => Math.max(0, graceEnd - Date.now()),
    left: (minMs = 0) => Math.min(hardLeft(), Math.max(minMs, softEnd - Date.now())),
    hardLeft,
  };
}
