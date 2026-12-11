import { HttpError, fetchJsonAuth, postJsonAuth } from './officeAuth';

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
