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
