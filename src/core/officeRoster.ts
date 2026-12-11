// ---------------------------------------------------------------------------
// Office roster helpers for the `autodev office <slug>` supervisor.
//
// Pure (no I/O) so the add/remove decision is unit-testable:
//   • parseRosterResponse — turns a GET /api/offices/{slug}/agents body into a
//     roster, or `null` when the body is not a trustworthy success response.
//   • planRosterChanges   — given the roster and the ids we are running (or
//     starting), decides which characters to start and which loops to stop.
//
// Safety rule behind both: a removal is DESTRUCTIVE to a running loop, so we only
// ever stop a loop on a roster we positively trust. A malformed/failed response
// yields `null` (caller skips the poll entirely) and a completely EMPTY roster
// while loops are running is treated as suspicious (no stops that poll).
// ---------------------------------------------------------------------------

export interface RosterAgent {
  id: string;
  slug: string;
  name: string;
  isConnected: boolean;
  provider?: string;
  model?: string;
  /** Server-flagged team leader (GET /agents rows carry `isLeader`). */
  isLeader?: boolean;
}

/**
 * Normalise the /agents roster response (data[] | data.agents[] | agents[] | bare
 * array). Returns `null` — never `[]` — when the body is not a valid success
 * response: `success:false`, no array anywhere, or a row without an id. A null
 * roster must never be used to stop anything.
 */
export function parseRosterResponse(json: unknown): RosterAgent[] | null {
  if (json === null || json === undefined || typeof json !== 'object') { return null; }
  const raw = json as { success?: unknown; data?: unknown; agents?: unknown };
  if (raw.success === false) { return null; }
  let list: unknown;
  if (Array.isArray(raw.data)) { list = raw.data; }
  else if (Array.isArray((raw.data as { agents?: unknown } | undefined)?.agents)) { list = (raw.data as { agents: unknown[] }).agents; }
  else if (Array.isArray(raw.agents)) { list = raw.agents; }
  else if (Array.isArray(json)) { list = json; }
  if (!Array.isArray(list)) { return null; }
  const out: RosterAgent[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') { return null; }
    const a = item as Record<string, unknown>;
    const id = a.id;
    if ((typeof id !== 'string' && typeof id !== 'number') || String(id).trim() === '') { return null; }
    out.push({
      id: String(id),
      slug: String(a.slug ?? id),
      name: String(a.name ?? a.slug ?? id),
      isConnected: Boolean(a.isConnected ?? a.online),
      provider: a.provider != null ? String(a.provider) : undefined,
      model: typeof a.model === 'string' && a.model.trim() ? a.model.trim() : undefined,
      // undefined when the server doesn't send the flag at all (older pixel-office),
      // so the ★ can fall back to the leader id the leader step reported.
      isLeader: typeof a.isLeader === 'boolean' ? a.isLeader
        : typeof a.is_leader === 'boolean' ? a.is_leader : undefined,
    });
  }
  return out;
}

export interface RosterPlan {
  /** Characters to start now (not running here, offline, not user-stopped). */
  start: RosterAgent[];
  /** Running/starting agent ids that are no longer in the office → stop them. */
  stop: string[];
  /** Skipped: online from somewhere else (don't flap its WebSocket). */
  onlineElsewhere: RosterAgent[];
  /** Skipped: the workspace carries a user "stay stopped" marker. */
  userStopped: RosterAgent[];
  /** The roster came back EMPTY while loops are running — removals were skipped. */
  suspiciousEmpty: boolean;
}

/**
 * Decide what the supervisor should do for one (successfully fetched) roster.
 *
 * @param roster  the parsed roster (from parseRosterResponse — never null here)
 * @param active  agent ids running OR mid-start in this supervisor
 * @param opts.isStopped  true when a character's workspace is marked user-stopped
 */
export function planRosterChanges(
  roster: RosterAgent[],
  active: Iterable<string>,
  opts: { isStopped?: (a: RosterAgent) => boolean } = {},
): RosterPlan {
  const activeIds = new Set(active);
  const rosterIds = new Set(roster.map((a) => a.id));
  const plan: RosterPlan = { start: [], stop: [], onlineElsewhere: [], userStopped: [], suspiciousEmpty: false };

  const seen = new Set<string>();
  for (const a of roster) {
    if (seen.has(a.id)) { continue; }            // duplicate row → act once
    seen.add(a.id);
    if (activeIds.has(a.id)) { continue; }       // already running / in flight here
    if (a.isConnected) { plan.onlineElsewhere.push(a); continue; }
    if (opts.isStopped?.(a)) { plan.userStopped.push(a); continue; }
    plan.start.push(a);
  }

  // A completely empty office while we're running loops is far more likely a
  // server glitch (bad query, wrong tenant, partial deploy) than "the user deleted
  // everyone at once" — don't mass-stop on it. The next non-empty poll reconciles.
  if (roster.length === 0 && activeIds.size > 0) {
    plan.suspiciousEmpty = true;
    return plan;
  }
  for (const id of activeIds) {
    if (!rosterIds.has(id)) { plan.stop.push(id); }
  }
  return plan;
}
