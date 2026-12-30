/**
 * Provider OUTAGE classification + the outage-wait schedule (CLI 1.10.3).
 *
 * A provider outage (HTTP 5xx / "Service Unavailable" / "overloaded" / 529 /
 * gateway or connection errors / a non-auth throttle / grok's own
 * "the model did not respond" banner) is NOT a task failure: the task did
 * nothing wrong, the provider is down. The loop keeps the task `[~]`, waits and
 * probes with a backoff that grows to a 5-minute cap, and keeps doing that until
 * the provider answers again or a long ceiling (default 6 h) passes. Only then
 * does the task fail, with reason `provider_unavailable`. Outages never count
 * against `maxProviderRetries` (genuine task failures keep that budget), and
 * `reauth_required` keeps its own pause path.
 *
 * Everything here is pure (no I/O beyond the explicit fs helpers at the bottom)
 * so the unit tests and the loop share the exact same rules.
 */
import * as fs from 'fs';
import * as path from 'path';
import { AuthDetector } from '../rateLimit';

/** The `## Failed` reason a task gets when an outage outlasts the ceiling. */
export const OUTAGE_FAIL_REASON = 'provider_unavailable';

/** First outage wait, ms. */
export const OUTAGE_BASE_MS = 5_000;
/** Cap on any single outage wait (5 minutes). */
export const OUTAGE_CAP_MS = 300_000;
/** Default ceiling before an outage fails the task (6 hours). */
export const OUTAGE_DEFAULT_MAX_MINUTES = 360;
/** Minimum spacing between repeated office status reports during one outage. */
export const OUTAGE_REPORT_INTERVAL_MS = 240_000;
/** A task failed by an outage is re-queued automatically only within this window. */
export const OUTAGE_REQUEUE_WINDOW_MS = 24 * 60 * 60_000;

/**
 * Text markers of a provider outage. Only ever consulted on a turn that already
 * FAILED (the hard_fail branch), never on a successful answer, so a model that
 * merely writes about "503" in its work can't trip it.
 */
const OUTAGE_MARKERS: ReadonlyArray<RegExp> = [
  // "API error (status 503 Service Unavailable)", "HTTP 502", "status code 500", "error 504"
  /\b(?:status|http|error|code)\b[^\n]{0,24}\b5(?:0[0-9]|2[0-9])\b/i,
  /\b5(?:0[0-4]|29)\b[^\n]{0,40}(?:error|service|gateway|unavailable|overloaded|internal|timeout)/i,
  /service (?:is )?(?:temporarily )?unavailable/i,
  /\boverloaded(?:_error)?\b/i,
  /bad gateway|gateway time-?out/i,
  /internal server error|"type"\s*:\s*"api_error"|\bserver_error\b/i,
  // grok's own banners during an xAI outage
  /the model did not respond/i,
  /temporarily (?:unavailable|limiting requests)/i,
  /upstream (?:connect )?error|no healthy upstream/i,
  // connection-level failures
  /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)\b/,
  /socket hang up|fetch failed|network error|connection (?:error|refused|reset|closed|timed out)/i,
  // throttles that are not an auth problem
  /too many requests|\b429\b[^\n]{0,40}(?:error|rate|request|limit)|(?:status|http|error)[^\n]{0,24}\b429\b|rate[ _-]?limit(?:ed|_error)?\b/i,
];

/**
 * True when a FAILED turn's captured error text says the provider itself is
 * unavailable. An auth failure is never an outage (it keeps its reauth path).
 */
export function isProviderOutageText(text: string | null | undefined): boolean {
  const s = String(text ?? '');
  if (!s.trim()) { return false; }
  if (AuthDetector.matches(s)) { return false; }
  return OUTAGE_MARKERS.some((re) => re.test(s));
}

/**
 * Narrower markers for a provider's STDERR. Stderr also carries MCP servers',
 * tools' and the agent's own logs, so a connection error or a rate-limit line
 * there says nothing about the MODEL API. Only lines that name the model API
 * being down count. grok, for one, logs an xAI outage only here, as e.g.
 * `ERROR responses API error status=503 Service Unavailable … The model did
 * not respond to this request.`, while it retries silently inside the turn.
 */
const STDERR_OUTAGE_MARKERS: ReadonlyArray<RegExp> = [
  /service (?:is )?(?:temporarily )?unavailable/i,
  /the model did not respond/i,
  /\boverloaded(?:_error)?\b/i,
  /bad gateway|gateway time-?out|no healthy upstream/i,
  /\b(?:status|http)\b[\s=:(]{0,3}5(?:0[0-9]|29)\b/i,
];
/** A stderr line must name the model API to count (`AI_APICallError` and `api_error` too). */
const STDERR_MODEL_API = /\b(?:api|responses|completions?|chat|messages|model|inference|llm|provider)\b|apicallerror|\bapi_?error\b/i;
/** Lines about an MCP server, a tool or a sub-process the agent ran never count. */
const STDERR_NOT_MODEL = /\bmcp\b|\btool(?:s|_call)?\b|\bweb[_ -]?(?:fetch|search)\b|\bcurl\b|\bnpm\b|\bdocker\b/i;

/**
 * The newest stderr line that says the provider's model API is unavailable
 * (≤300 chars, whitespace folded), or '' when there is none. The line must name
 * the model API; lines about MCP, a tool or a sub-process (a fetched site that
 * answers 503, curl, npm, docker) are skipped, and so is the whole text when it
 * shows a sign-in failure. Only ever consulted for a turn that already FAILED.
 */
export function stderrOutageLine(text: string | null | undefined): string {
  const s = String(text ?? '');
  if (!s.trim() || AuthDetector.matches(s)) { return ''; }
  const lines = s.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (STDERR_NOT_MODEL.test(l) || !STDERR_MODEL_API.test(l)) { continue; }
    if (STDERR_OUTAGE_MARKERS.some((re) => re.test(l))) { return l.replace(/\s+/g, ' ').trim().slice(0, 300); }
  }
  return '';
}

/** Short one-line excerpt of the outage text for the office (≤200 chars). */
export function outageExcerpt(text: string | null | undefined): string {
  const s = String(text ?? '');
  const line = s.split(/\r?\n/).find((l) => isProviderOutageText(l)) ?? s;
  return line.replace(/\s+/g, ' ').trim().slice(0, 200);
}

/**
 * Deterministic outage wait for the n-th consecutive outage failure (1-based):
 * 5s, 10s, 20s, 40s, 80s, 160s, then 300s (cap) forever.
 */
export function outageBackoffCenterMs(attempt: number): number {
  const n = Math.max(1, Math.floor(attempt));
  return Math.min(OUTAGE_BASE_MS * Math.pow(2, n - 1), OUTAGE_CAP_MS);
}

/** Outage wait with ±10% jitter, clamped to the cap. */
export function outageBackoffMs(attempt: number): number {
  const c = outageBackoffCenterMs(attempt);
  return Math.max(0, Math.min(Math.round(c + c * 0.1 * (Math.random() * 2 - 1)), OUTAGE_CAP_MS));
}

/** The outage ceiling in ms from settings (`providerOutageMaxMinutes`, default 360). */
export function outageCeilingMs(maxMinutes: unknown): number {
  const n = Number(maxMinutes);
  return (Number.isFinite(n) && n > 0 ? n : OUTAGE_DEFAULT_MAX_MINUTES) * 60_000;
}

/** Provider id → family + human label ('grok-acp' → grok / Grok). */
export function providerFamily(provider: string | null | undefined): { family: string; label: string } {
  const p = String(provider ?? '').toLowerCase();
  if (p.startsWith('grok')) { return { family: 'grok', label: 'Grok' }; }
  if (p.startsWith('claude')) { return { family: 'claude', label: 'Claude' }; }
  if (p.startsWith('opencode')) { return { family: 'opencode', label: 'OpenCode' }; }
  if (p.startsWith('copilot')) { return { family: 'copilot', label: 'Copilot' }; }
  if (p.startsWith('codex')) { return { family: 'codex', label: 'Codex' }; }
  if (!p) { return { family: 'provider', label: 'the provider' }; }
  const base = p.split('-')[0];
  return { family: base, label: base.charAt(0).toUpperCase() + base.slice(1) };
}

/**
 * Test-only time compression: AUTODEV_OUTAGE_TIME_SCALE=0.001 makes every outage
 * wait 1000× shorter in real time while the loop still accounts the NOMINAL wait
 * against the ceiling (so a "6 hour" outage can be simulated in seconds).
 */
export function outageTimeScale(): number {
  const n = Number(process.env.AUTODEV_OUTAGE_TIME_SCALE);
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : 1;
}

// ---------------------------------------------------------------------------
// Re-queue of tasks that already failed because of an outage.
// ---------------------------------------------------------------------------

/** Hard-fail reasons the pre-1.10.3 loop wrote for what may have been an outage. */
const LEGACY_PROVIDER_FAIL_REASONS = new Set<string>([
  'stop_failure', 'error', 'turn-failed', 'exit_nonzero', 'session-error', 'session.error',
  'watchdog', 'startup-exit', 'session-exit', 'launch-failed',
]);

export interface FailedLineInfo { id?: string; text: string; reason: string; date?: string }

export interface OutageRequeueState {
  /** task key → ISO time a task failed with provider_unavailable (this CLI). */
  failed: Record<string, string>;
  /** task key → ISO time it was re-queued (once only). */
  requeued: Record<string, string>;
}

function statePath(root: string): string { return path.join(root, '.autodev', 'outage-requeue.json'); }

export function readOutageRequeueState(root: string): OutageRequeueState {
  try {
    const j = JSON.parse(fs.readFileSync(statePath(root), 'utf8'));
    return { failed: j?.failed && typeof j.failed === 'object' ? j.failed : {}, requeued: j?.requeued && typeof j.requeued === 'object' ? j.requeued : {} };
  } catch { return { failed: {}, requeued: {} }; }
}

export function writeOutageRequeueState(root: string, st: OutageRequeueState): void {
  try {
    fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
    const tmp = `${statePath(root)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(st, null, 2));
    fs.renameSync(tmp, statePath(root));
  } catch { /* best effort */ }
}

/**
 * Did this workspace see outage text in a provider capture within the window?
 * Used as evidence for LEGACY `## Failed` lines (written before 1.10.3 with a
 * generic reason like `stop_failure`). Scans the kept per-message stdout
 * captures (`.autodev/messages-output/<provider>/*.txt`, bounded) by mtime.
 */
export function workspaceSawOutageSince(root: string, sinceMs: number): boolean {
  const bases = [path.join(root, '.autodev', 'output'), path.join(root, '.autodev', 'messages-output'), path.join(root, '.autodev', 'outputs')];
  let scanned = 0;
  for (const base of bases) {
    let provs: string[] = [];
    try { provs = fs.readdirSync(base); } catch { continue; }
    for (const p of provs) {
      const dir = path.join(base, p);
      let files: string[] = [];
      try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.txt') && !f.endsWith('.exit.txt')); } catch { continue; }
      for (const f of files) {
        if (++scanned > 400) { return false; }
        const fp = path.join(dir, f);
        try {
          const st = fs.statSync(fp);
          if (st.mtimeMs < sinceMs || st.size === 0) { continue; }
          const fd = fs.openSync(fp, 'r');
          const len = Math.min(st.size, 64 * 1024);
          const buf = Buffer.alloc(len);
          fs.readSync(fd, buf, 0, len, st.size - len);
          fs.closeSync(fd);
          if (isProviderOutageText(buf.toString('utf8'))) { return true; }
        } catch { /* skip */ }
      }
    }
  }
  return false;
}

/**
 * Should this `## Failed` line be re-queued after an outage? Pure decision:
 *   - never twice (state.requeued has the key);
 *   - reason `provider_unavailable` (or outage text in the reason) failed within
 *     24 h — by the recorded time when we have it, else by the line's date;
 *   - a LEGACY generic provider-hard-fail reason only with `legacyEvidence`
 *     (the workspace saw outage text in the window) and a date within 24 h.
 */
export function shouldRequeueOutageFailure(
  f: FailedLineInfo, st: OutageRequeueState, nowMs: number, legacyEvidence: boolean,
): boolean {
  const key = f.id ?? f.text;
  if (st.requeued[key]) { return false; }
  const reason = String(f.reason ?? '').trim().toLowerCase();
  const isOutage = reason === OUTAGE_FAIL_REASON || isProviderOutageText(reason);
  const isLegacy = !isOutage && LEGACY_PROVIDER_FAIL_REASONS.has(reason);
  if (!isOutage && !(isLegacy && legacyEvidence)) { return false; }
  const recorded = st.failed[key] ? Date.parse(st.failed[key]) : NaN;
  if (Number.isFinite(recorded)) { return nowMs - recorded <= OUTAGE_REQUEUE_WINDOW_MS; }
  // Only a date: accept today / yesterday-within-24h (a date covers a whole day,
  // so compare against the END of that UTC day).
  const d = f.date ? Date.parse(`${f.date}T23:59:59Z`) : NaN;
  if (!Number.isFinite(d)) { return false; }
  return nowMs - d <= OUTAGE_REQUEUE_WINDOW_MS;
}
