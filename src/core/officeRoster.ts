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
  /** Runs on a cloud VM (see isCloudRosterRow) — never started locally. */
  cloud?: boolean;
}

/** Placement / kind values that mean "this character runs on its own VM". */
const CLOUD_KINDS = new Set(['remote', 'ephemeral', 'cloud', 'vm', 'remote-run', 'remote_run', 'remote_task', 'remote-task']);
/** Name prefix of the characters `start_remote_task` creates (fallback marker for older servers). */
export const REMOTE_NAME_PREFIX = 'Remote · ';

function cloudKind(v: unknown): boolean {
  if (typeof v === 'string') { return CLOUD_KINDS.has(v.trim().toLowerCase()); }
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return cloudKind(o.kind) || cloudKind(o.type) || cloudKind(o.placement);
  }
  return false;
}
const present = (v: unknown): boolean => v !== null && v !== undefined && v !== '' && v !== 0 && v !== false;

/**
 * Does this roster row run on a cloud VM (and so must never be started on this machine)?
 * Markers, any one is enough:
 *  - `placement` remote|ephemeral (pixel-office 954459e/c185e5a: `{kind, expiresAt}` or a bare string),
 *    `runsOnVm: true` (c185e5a), placement kind remote_task (start_remote_task characters),
 *    or `kind` / `runsOn` / `location` with a cloud value;
 *  - a remote-run link: `remoteRunId` / `remote_run_id` / `remoteRun`;
 *  - `deployerAgentId` / `deployer_agent_id` (a character bound to a deployer VM agent);
 *  - fallback: the "Remote · " name start_remote_task gives its characters.
 */
export function isCloudRosterRow(a: Record<string, unknown>): boolean {
  // pixel-office 21a1446+: `runsOnVm` is authoritative when sent; the rest are fallbacks for older servers.
  if (typeof a.runsOnVm === 'boolean') { return a.runsOnVm || cloudKind(a.placement); }
  if (cloudKind(a.placement) || cloudKind(a.kind) || cloudKind(a.runsOn) || cloudKind(a.location)) { return true; }
  if (a.cloud === true || a.isCloud === true || a.isRemote === true || a.runsOnVm === true) { return true; }
  if (present(a.remoteRunId) || present(a.remote_run_id) || present(a.remoteRun)) { return true; }
  if (present(a.deployerAgentId) || present(a.deployer_agent_id)) { return true; }
  return typeof a.name === 'string' && a.name.startsWith(REMOTE_NAME_PREFIX);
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
      ...(isCloudRosterRow(a) ? { cloud: true } : {}),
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
  /** Skipped: runs on a cloud VM (roster marker, or the server refused its credentials with 409). */
  cloud: RosterAgent[];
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
  opts: { isStopped?: (a: RosterAgent) => boolean; isCloud?: (a: RosterAgent) => boolean } = {},
): RosterPlan {
  const activeIds = new Set(active);
  const rosterIds = new Set(roster.map((a) => a.id));
  const plan: RosterPlan = { start: [], stop: [], onlineElsewhere: [], cloud: [], userStopped: [], suspiciousEmpty: false };

  const seen = new Set<string>();
  for (const a of roster) {
    if (seen.has(a.id)) { continue; }            // duplicate row → act once
    seen.add(a.id);
    if (activeIds.has(a.id)) { continue; }       // already running / in flight here
    if (a.cloud || opts.isCloud?.(a)) { plan.cloud.push(a); continue; } // its own VM runs it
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
