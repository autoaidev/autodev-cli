import { HttpError, fetchJsonAuth, patchJsonAuth, postJsonAuth } from './officeAuth';
import { parseRosterResponse, type RosterAgent } from './officeRoster';

// ---------------------------------------------------------------------------
// `autodev office <slug> --leader / --no-leader` — the optional team leader.
//
// The SERVER owns the "ensure a leader" algorithm (keep an existing one, else
// pick the best-suited agent, else add a dedicated "Lead"); the CLI only decides
// WHETHER to ask for it and reports the outcome. See the pixel-office contract:
//   GET  /api/offices/{slug}                → { success, data: { office: { leaderAgentId, withLeader, … } } }
//   POST /api/offices/{slug}/leader/ensure  → { leaderAgentId, outcome, agent, office }  (owner-only)
// ---------------------------------------------------------------------------

export type LeaderAction = 'keep' | 'ensure' | 'none';
export type LeaderOutcome = 'kept' | 'picked' | 'created' | 'empty';

export interface LeaderOfficeInfo {
  leaderAgentId?: string | null;
  /** The office's stored preference (null/undefined = the user never said). */
  withLeader?: boolean | null;
}

/**
 * What to do about a team leader before spawning the roster. Precedence:
 *   an existing leader is ALWAYS kept (never replaced, never cleared — not even by --no-leader)
 *   > --leader ('ensure') / --no-leader ('none')
 *   > the office's stored withLeader preference (true → 'ensure')
 *   > nothing (back-compat: no flag + no preference = no leader action).
 */
export function decideLeaderAction(input: { flag: boolean | undefined; office: LeaderOfficeInfo | null | undefined }): LeaderAction {
  const office = input.office ?? {};
  const existing = typeof office.leaderAgentId === 'string' ? office.leaderAgentId.trim() : '';
  if (existing) { return 'keep'; }
  if (input.flag === true) { return 'ensure'; }
  if (input.flag === false) { return 'none'; }
  return office.withLeader === true ? 'ensure' : 'none';
}

/** Pull the office object out of the assorted GET /api/offices/{slug} shapes. */
export function normalizeOffice(json: unknown): LeaderOfficeInfo | null {
  const pick = (v: unknown): Record<string, unknown> | null =>
    v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
  const root = pick(json);
  if (!root) { return null; }
  const data = pick(root.data);
  const office = pick(data?.office) ?? pick(root.office) ?? data ?? root;
  const id = office.leaderAgentId ?? office.leader_agent_id;
  const wl = office.withLeader ?? office.with_leader;
  return {
    leaderAgentId: id != null && String(id).trim() ? String(id) : null,
    withLeader: typeof wl === 'boolean' ? wl : (wl === 1 || wl === 0 ? wl === 1 : null),
  };
}

export interface LeaderLog {
  success: (msg: string) => void;
  warn: (msg: string) => void;
  gray: (msg: string) => void;
}

export interface ApplyLeaderResult {
  action: LeaderAction;
  /** The office's leader after this step (null when none / unknown). */
  leaderAgentId: string | null;
  outcome?: LeaderOutcome;
  leaderName?: string;
}

const isOutcome = (v: unknown): v is LeaderOutcome =>
  v === 'kept' || v === 'picked' || v === 'created' || v === 'empty';

/** Best-effort display name for an agent id from the office roster (never throws). */
async function rosterName(base: string, token: string, slug: string, id: string): Promise<string | undefined> {
  try {
    const json = await fetchJsonAuth<unknown>(`${base}/api/offices/${encodeURIComponent(slug)}/agents`, token, 8_000);
    const raw = json as { data?: unknown; agents?: unknown };
    const list = Array.isArray(raw?.data) ? raw.data
      : Array.isArray((raw?.data as { agents?: unknown })?.agents) ? (raw.data as { agents: unknown[] }).agents
      : Array.isArray(raw?.agents) ? raw.agents
      : Array.isArray(json) ? json : [];
    const hit = (list as Record<string, unknown>[]).find((a) => String(a?.id) === id);
    return hit && typeof hit.name === 'string' && hit.name.trim() ? hit.name.trim() : undefined;
  } catch { return undefined; }
}

/**
 * The leader step of `autodev office`, run once BEFORE the first roster spawn so a
 * newly created Lead is listed (and spawned) like every other character. Never
 * throws and never aborts the launch: every failure degrades to "no leader action"
 * with a one-line explanation.
 */
export async function applyLeaderFlag(opts: {
  base: string; token: string; slug: string; flag: boolean | undefined; log: LeaderLog;
}): Promise<ApplyLeaderResult> {
  const { token, slug, flag, log } = opts;
  const base = String(opts.base ?? '').replace(/\/+$/, '');
  const officeUrl = `${base}/api/offices/${encodeURIComponent(slug)}`;

  let office: LeaderOfficeInfo | null;
  try {
    office = normalizeOffice(await fetchJsonAuth<unknown>(officeUrl, token));
  } catch (err) {
    // Only nag when the user explicitly asked for a leader; otherwise this is a
    // quiet no-op exactly like a pre-leader CLI.
    const msg = `Couldn't read the office settings (${(err as Error).message.slice(0, 160)}) — skipping the team-leader step.`;
    if (flag === true) { log.warn(`⚠ ${msg}`); } else { log.gray(`  • ${msg}`); }
    return { action: 'none', leaderAgentId: null };
  }

  const action = decideLeaderAction({ flag, office });
  if (action === 'keep') {
    const id = office!.leaderAgentId as string;
    const name = await rosterName(base, token, slug, id);
    log.success(`★ ${name ?? 'The current team leader'} already leads this office — kept.`);
    return { action, leaderAgentId: id, outcome: 'kept', leaderName: name };
  }
  if (action === 'none') {
    if (flag === false) { log.gray('  • No team leader (--no-leader).'); }
    return { action, leaderAgentId: null };
  }

  // action === 'ensure'
  let res: Record<string, unknown>;
  try {
    const json = await postJsonAuth<Record<string, unknown>>(`${officeUrl}/leader/ensure`, token, { remember: true });
    res = (json && !isOutcome(json.outcome) && json.data && typeof json.data === 'object')
      ? json.data as Record<string, unknown>
      : (json ?? {});
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 0;
    if (status === 403) {
      log.warn('⚠ only the office owner can set a leader — continuing without');
    } else if (status === 404 || status === 405) {
      log.warn('⚠ server doesn\'t support --leader yet — continuing without a team leader');
    } else {
      log.warn(`⚠ couldn't ensure a team leader (${(err as Error).message.slice(0, 160)}) — continuing without`);
    }
    return { action, leaderAgentId: null };
  }

  const outcome = isOutcome(res.outcome) ? res.outcome : undefined;
  const agent = res.agent && typeof res.agent === 'object' ? res.agent as Record<string, unknown> : null;
  const rawId = res.leaderAgentId ?? agent?.id;
  const leaderAgentId = rawId != null && String(rawId).trim() ? String(rawId) : null;
  const leaderName = typeof agent?.name === 'string' && agent.name.trim() ? agent.name.trim() : undefined;
  const who = leaderName ?? 'An agent';

  switch (outcome) {
    case 'kept':    log.success(`★ ${who} already leads this office — kept.`); break;
    case 'picked':  log.success(`★ ${who} will lead this office (picked from the team).`); break;
    case 'created': log.success(`★ ${leaderName ?? 'Lead'} (new) will lead this office.`); break;
    case 'empty':   log.warn('⚠ the office has no characters yet — no team leader to pick (preference saved).'); break;
    default:
      log.gray(leaderAgentId ? `★ team leader: ${who}` : '  • server returned no team leader.');
  }
  return { action, leaderAgentId, outcome, leaderName };
}

// ---------------------------------------------------------------------------
// `autodev office <slug> --set-leader <agent>` / `--clear-leader` — make any
// character the team leader, or clear it, then exit (nothing is spawned).
//   GET   /api/offices/{slug}/agents                       → the roster to resolve <agent>
//   PATCH /api/offices/{slug} { leaderAgentId: id | null } → { office, leaderChanged, leaderApplied }
// Owner-only (403); 422 when the agent isn't in the office. The server tells the
// old and new leader's running loops itself — nothing here restarts anything.
// ---------------------------------------------------------------------------

export type LeaderTargetResult =
  | { ok: true; agent: RosterAgent }
  | { ok: false; reason: 'not-found' | 'ambiguous'; matches: RosterAgent[]; message: string };

const label = (a: RosterAgent): string => (a.slug && a.slug !== a.name ? `${a.name} (${a.slug})` : a.name);

/**
 * Find the character `query` names in an office roster, case-insensitively, in
 * this order: id, then slug (unique within an office), then display name. Two
 * characters sharing a name is an error that lists them (pick by slug or id
 * instead) — never a guess.
 */
export function resolveLeaderTarget(roster: RosterAgent[], query: string): LeaderTargetResult {
  const q = String(query ?? '').trim();
  const lq = q.toLowerCase();
  const tiers: Array<(a: RosterAgent) => boolean> = [
    (a) => a.id === q,
    (a) => a.id.toLowerCase() === lq,
    (a) => a.slug.toLowerCase() === lq,
    (a) => a.name.trim().toLowerCase() === lq,
  ];
  for (const match of q ? tiers : []) {
    const hits = roster.filter(match);
    if (hits.length === 1) { return { ok: true, agent: hits[0] }; }
    if (hits.length > 1) {
      return {
        ok: false, reason: 'ambiguous', matches: hits,
        message: `"${q}" matches ${hits.length} characters: ${hits.map((a) => `${label(a)} [id ${a.id}]`).join(', ')}. Use the slug or id.`,
      };
    }
  }
  const names = roster.map(label);
  return {
    ok: false, reason: 'not-found', matches: [],
    message: names.length
      ? `No character "${q}" in this office. Characters: ${names.join(', ')}.`
      : `No character "${q}" — this office has no characters yet.`,
  };
}

/** Copy for an office server without team leaders (older pixel-office). */
export const LEADER_UNSUPPORTED = 'This office server doesn\'t support team leaders yet — update Pixel Office to use them.';

/**
 * The PATCH body for a leader change. The office's "include a team leader"
 * preference rides along — on when a leader is picked, OFF when it is cleared — so
 * the next plain `autodev office <slug>` (or the app's Spawn) doesn't ensure a new
 * leader right after the user removed it.
 */
export function setLeaderBody(agentId: string | null): { leaderAgentId: string | null; withLeader: boolean } {
  return { leaderAgentId: agentId, withLeader: agentId !== null };
}

export interface SetLeaderOutcome {
  /** 0 = done (or already so), 1 = failed / someone else's change won. */
  code: number;
  /** The leader after the call (null = none / unknown on failure). */
  leaderAgentId: string | null;
}

/**
 * Set (`target` = name/slug/id) or clear (`target` = null) the office's team
 * leader. Prints one plain line and returns the exit code. Never throws.
 */
export async function setOfficeLeader(opts: {
  base: string; token: string; slug: string; target: string | null; log: LeaderLog & { error: (msg: string) => void };
}): Promise<SetLeaderOutcome> {
  const { token, slug, target, log } = opts;
  const base = String(opts.base ?? '').replace(/\/+$/, '');
  const officeUrl = `${base}/api/offices/${encodeURIComponent(slug)}`;
  const fail = (msg: string): SetLeaderOutcome => { log.error(`✗ ${msg}`); return { code: 1, leaderAgentId: null }; };

  // The roster: to resolve the name, and to name the leader in the reply.
  let roster: RosterAgent[] | null = null;
  try {
    roster = parseRosterResponse(await fetchJsonAuth<unknown>(`${officeUrl}/agents`, token));
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 0;
    if (target !== null) {
      if (status === 404) { return fail(`Office "${slug}" is gone, or you no longer have access to it.`); }
      if (status === 401 || status === 403) { return fail('Not allowed — check your token (`autodev login`).'); }
      return fail(`Couldn't read the office roster (${(err as Error).message.slice(0, 160)}).`);
    }
  }
  if (target !== null && !roster) { return fail('The office returned an unexpected roster.'); }
  const nameOf = (id: string | null): string | undefined => (id ? roster?.find((a) => a.id === id)?.name : undefined);
  const before = roster?.find((a) => a.isLeader === true) ?? null;

  let agentId: string | null = null;
  if (target !== null) {
    const hit = resolveLeaderTarget(roster as RosterAgent[], target);
    if (!hit.ok) { return fail(hit.message); }
    agentId = hit.agent.id;
  }

  let res: Record<string, unknown>;
  try {
    const json = await patchJsonAuth<Record<string, unknown>>(officeUrl, token, setLeaderBody(agentId));
    res = json && json.data && typeof json.data === 'object' ? json.data as Record<string, unknown> : (json ?? {});
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 0;
    if (status === 403) { return fail('Only the office owner can change the team leader.'); }
    if (status === 422) { return fail('That character isn\'t in this office any more — list the office and try again.'); }
    if (status === 404) { return fail(`Office "${slug}" is gone, or you no longer have access to it.`); }
    if (status === 405) { return fail(LEADER_UNSUPPORTED); }
    if (status === 401) { return fail('Not signed in — run `autodev login`.'); }
    return fail(`Couldn't change the team leader (${(err as Error).message.slice(0, 160)}).`);
  }

  const office = res.office && typeof res.office === 'object' ? res.office as Record<string, unknown> : null;
  // No leaderAgentId field = a server without team leaders: it ignored the request.
  if (!office || !('leaderAgentId' in office)) { return fail(LEADER_UNSUPPORTED); }
  const storedRaw = office.leaderAgentId;
  const stored = storedRaw != null && String(storedRaw).trim() ? String(storedRaw) : null;
  const applied = typeof res.leaderApplied === 'boolean' ? res.leaderApplied : stored === agentId;
  const changed = typeof res.leaderChanged === 'boolean' ? res.leaderChanged : applied;

  if (!applied) {
    const now = stored ? `${nameOf(stored) ?? 'another character'} now leads` : 'no one leads now';
    log.warn(`⚠ Someone else just changed the leader — ${now}.`);
    return { code: 1, leaderAgentId: stored };
  }
  if (agentId === null) {
    if (!changed) { log.gray(`  • ${slug} has no team leader — nothing to clear.`); }
    else { log.success(`✓ ${before ? `${before.name} is no longer the team leader` : 'Team leader cleared'} — ${slug} has no leader now.`); }
    return { code: 0, leaderAgentId: null };
  }
  const who = nameOf(agentId) ?? 'That character';
  if (!changed) { log.gray(`  • ★ ${who} already leads ${slug} — nothing changed.`); }
  else { log.success(`★ ${who} is now the team leader of ${slug}.`); }
  return { code: 0, leaderAgentId: stored };
}
