// Agent-socket reconnect after the office refuses the WebSocket upgrade.
//
// A revoked or rotated key used to retry every few seconds forever. An auth
// refusal (HTTP 401 or 403 on the upgrade) now waits 3s, then 6s, 12s, 24s,
// 48s, and 60s after that. Other failures keep the caller's fixed delay.
// The revoked-key line is logged once per process, not on every retry.

/** First wait after an upgrade is refused with 401 or 403. */
export const AUTH_RECONNECT_BASE_MS = 3_000;

/** Longest wait between those retries. */
export const AUTH_RECONNECT_CAP_MS = 60_000;

/** Printed once per process when a socket is refused for auth. */
export const AUTH_KEY_REVOKED_LINE = 'agent key was rotated or revoked; reconnect from the office';

let revokedNoted = false;

/**
 * Delay before the next reconnect after an auth failure.
 * `attempt` is how many auth failures already happened on this socket
 * (0 → 3s, 1 → 6s, …) and is capped at {@link AUTH_RECONNECT_CAP_MS}.
 */
export function authReconnectDelayMs(attempt: number): number {
  const n = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt)) : 0;
  // 2^8 * 3s is already past the cap. Clamping the shift avoids a huge exponent.
  const shift = Math.min(n, 8);
  const raw = AUTH_RECONNECT_BASE_MS * (2 ** shift);
  return Math.min(AUTH_RECONNECT_CAP_MS, raw);
}

/** True when an HTTP upgrade status line is 401 or 403. */
export function isAuthUpgradeStatus(statusLine: string): boolean {
  return /^HTTP\/\d+(?:\.\d+)?\s+(401|403)(?:\s|$)/i.test(String(statusLine ?? '').trim());
}

/**
 * Log {@link AUTH_KEY_REVOKED_LINE} at most once per process.
 * Returns whether this call logged it.
 */
export function noteAuthKeyRevoked(log: (line: string) => void): boolean {
  if (revokedNoted) { return false; }
  revokedNoted = true;
  log(AUTH_KEY_REVOKED_LINE);
  return true;
}

/** Test-only: allow another process-level notice in the same process. */
export function resetAuthKeyRevokedNoticeForTests(): void {
  revokedNoted = false;
}
