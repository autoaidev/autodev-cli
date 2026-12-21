// ---------------------------------------------------------------------------
// Durable steer queue — `.autodev/pending-steers.jsonl`.
//
// A mid-run STEER delivered to a persistent ACP process (grok / opencode) used to
// be acked (marked seen server-side) the MOMENT it was handed to the process. If
// the loop/session restarted BEFORE that steered turn actually ran, the steer was
// silently LOST (the office had already stopped re-delivering it). This queue makes
// steers survive a restart with AT-LEAST-ONCE delivery:
//
//   • A steer is APPENDED here BEFORE it is acked.
//   • The server ack (onDelivered) + local removal fire only AFTER the agent ANSWERED
//     the prompt carrying it (any stopReason) — never merely on hand-off.
//   • At each turn boundary the loop DRAINS this file: everything still queued goes
//     out as ONE combined prompt (formatSteerBatch), at most one drain in flight.
//   • Bounded (1.10.16): an attempt that got no answer counts; after
//     STEER_MAX_ATTEMPTS, past the age limit (steerTtlMs) or beyond the newest
//     STEER_QUEUE_MAX the steer is dropped — marked seen, acked only if it was sent.
//   • Dedup is by `id` (the A2A delivery id): a server reconnect-replay of a still-
//     queued steer, or one already completed, is a no-op.
//
// Deliberately NOT TODO.md: grok rewrites TODO.md mid-turn (taskLoop.ts:1212-1218)
// and would clobber an appended steer. This is a separate, append-only journal.
//
// One loop process owns a given root, so plain sync fs (append + rewrite) is safe;
// malformed / partially-written lines are skipped on read so a torn append (a kill
// mid-write) never poisons the queue.
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as path from 'path';

export interface PendingSteer {
  /** A2A delivery id — the dedup key (a reconnect-replay carries the same id). */
  id: string;
  /** The steer text (already trimmed / attachment-folded by the caller). */
  text: string;
  /** Enqueue time (ms since epoch). */
  ts: number;
  /** Office feed row to ack as delivered when the steered turn completes — kept on disk
   *  so a steer finished by the restart-drain (no live ack callback) is still acked. */
  messageId?: string;
  /** Delivery attempts so far (1.10.16). Counted when a prompt carrying the steer is
   *  handed to the session; a steer is dropped after {@link STEER_MAX_ATTEMPTS}. */
  attempts?: number;
  /** True once a prompt carrying this steer actually went out to the agent — the
   *  office's Delivered ack for a DROPPED steer is sent only then. */
  sent?: boolean;
}

export const PENDING_STEERS_FILE = '.autodev/pending-steers.jsonl';

// ---------------------------------------------------------------------------
// Bounds (1.10.16). Before them a steer whose turn never ended cleanly (a JSON-RPC
// error, `refusal`, the process going away, a held steer failed `not-sent`) stayed
// queued with no attempt or age limit and was re-sent at EVERY turn boundary — one
// session/prompt per steer, all at once. A grok team leader re-answered 166 day-old
// teammate messages 18 times an hour that way.
// ---------------------------------------------------------------------------

/** A steer is dropped after this many delivery attempts. */
export const STEER_MAX_ATTEMPTS = 3;
/** The queue keeps at most this many (the newest) steers. */
export const STEER_QUEUE_MAX = 50;
/** Default age limit (minutes) — `AUTODEV_STEER_TTL_MIN` overrides it (0 = no limit). */
export const STEER_TTL_DEFAULT_MIN = 120;
/** One message in a combined prompt / one office task line in TODO.md is capped at this. */
export const STEER_TEXT_MAX = 2000;
/** What follows a capped text: the office keeps the whole message. */
export const FULL_TEXT_IN_OFFICE = '… (full text in the office)';
/** First line of the ONE prompt that carries every queued steer. */
export const STEER_BATCH_HEADER = 'Messages that arrived while you were busy, oldest first:';

/** The steer age limit in ms (`AUTODEV_STEER_TTL_MIN` minutes; 0 = none; junk → default). */
export function steerTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = String(env['AUTODEV_STEER_TTL_MIN'] ?? '').trim();
  const def = STEER_TTL_DEFAULT_MIN * 60_000;
  if (!raw) { return def; }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) { return def; }
  return Math.round(n * 60_000);
}

/**
 * Cap a message at `max` chars + {@link FULL_TEXT_IN_OFFICE}. Trailing
 * `[attachment: …]` refs are kept whole (the agent needs the paths). PURE.
 */
export function capOfficeText(text: string, max: number = STEER_TEXT_MAX): string {
  const t = String(text ?? '');
  if (t.length <= max) { return t; }
  const m = /(?:\s*\[attachment: [^\]]*\])+\s*$/u.exec(t);
  const tail = m ? m[0].trim() : '';
  const body = m ? t.slice(0, m.index) : t;
  if (body.length <= max) { return t; }
  return body.slice(0, max).trimEnd() + FULL_TEXT_IN_OFFICE + (tail ? ' ' + tail : '');
}

/**
 * The ONE prompt that delivers several queued messages: a header, then each
 * message numbered, oldest first, each capped with {@link capOfficeText}. PURE.
 */
export function formatSteerBatch(texts: readonly string[], max: number = STEER_TEXT_MAX): string {
  const lines = texts.map((t, i) => `${i + 1}. ${capOfficeText(String(t ?? '').trim(), max)}`);
  return `${STEER_BATCH_HEADER}\n\n${lines.join('\n\n')}`;
}

/** What became of one delivery attempt. */
export type SteerOutcome = 'delivered' | 'failed' | 'unsent' | 'withdrawn';

/**
 * Classify a steered prompt's result. PURE.
 *  - null / `not-sent` → **unsent**: it never left (no live session, or held behind
 *    a prompt that was cancelled / torn down) — keep it, the attempt does not count;
 *  - `withdrawn` → the office took it back (the model read it some other way);
 *  - a JSON-RPC error / exception (the agent rejected it, the process went away,
 *    the session was closed) → **failed**: an attempt that got no answer;
 *  - ANY real stopReason (end_turn, cancelled, refusal, max_tokens, an unknown
 *    one …) → **delivered**: the model got the message and answered.
 */
export function steerOutcome(res: { clean?: boolean; stopReason?: string; error?: string } | null | undefined): SteerOutcome {
  if (!res) { return 'unsent'; }
  const sr = String(res.stopReason ?? '');
  if (sr === 'withdrawn') { return 'withdrawn'; }
  if (sr === 'not-sent') { return 'unsent'; }
  if (res.clean) { return 'delivered'; }
  if (res.error || sr === 'error' || sr === 'exception' || sr === '') { return 'failed'; }
  return 'delivered';
}

function filePath(root: string): string {
  return path.join(root, PENDING_STEERS_FILE);
}

/**
 * Read + parse the queue, deduped by id (last write wins), skipping any malformed
 * / partially-written lines. Returns [] when the file is absent. PURE read.
 */
export function readPendingSteers(root: string): PendingSteer[] {
  let raw: string;
  try { raw = fs.readFileSync(filePath(root), 'utf8'); }
  catch { return []; }
  const byId = new Map<string, PendingSteer>();
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) { continue; }
    let obj: unknown;
    try { obj = JSON.parse(t); } catch { continue; } // torn / bad line → skip
    const o = obj as Partial<PendingSteer>;
    if (!o || typeof o.id !== 'string' || typeof o.text !== 'string') { continue; }
    byId.set(o.id, {
      id: o.id, text: o.text, ts: typeof o.ts === 'number' ? o.ts : Date.now(),
      ...(typeof o.messageId === 'string' && o.messageId ? { messageId: o.messageId } : {}),
      ...(typeof o.attempts === 'number' && o.attempts > 0 ? { attempts: Math.floor(o.attempts) } : {}),
      ...(o.sent === true ? { sent: true } : {}),
    });
  }
  // Preserve first-seen order (Map keeps insertion order; last-value wins but the
  // key's position is its first insertion, which is the delivery order we want).
  return [...byId.values()];
}

/** True if a steer with this id is already queued. */
export function hasPendingSteer(root: string, id: string): boolean {
  return readPendingSteers(root).some((s) => s.id === id);
}

/**
 * Append a steer to the queue unless one with the same id is already present
 * (dedup). Returns true if it was newly enqueued, false if it was a duplicate
 * (or could not be written). Best-effort; a write failure is swallowed.
 */
export function enqueuePendingSteer(root: string, steer: PendingSteer): boolean {
  if (hasPendingSteer(root, steer.id)) { return false; }
  try {
    fs.mkdirSync(path.dirname(filePath(root)), { recursive: true });
    fs.appendFileSync(filePath(root), JSON.stringify(steer) + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** Rewrite the whole queue (empty file when nothing is left). Best-effort. */
function writeAll(root: string, list: readonly PendingSteer[]): void {
  try {
    fs.mkdirSync(path.dirname(filePath(root)), { recursive: true });
    fs.writeFileSync(filePath(root), list.length ? list.map((s) => JSON.stringify(s)).join('\n') + '\n' : '', 'utf8');
  } catch { /* ignore */ }
}

/**
 * Remove these ids from the queue in ONE rewrite. The file is rewritten only when
 * one of them is actually queued — it used to be rewritten (byte-identical) for an
 * id that was not there. Returns how many were removed.
 */
export function removePendingSteers(root: string, ids: Iterable<string>): number {
  const drop = new Set(ids);
  if (!drop.size) { return 0; }
  const all = readPendingSteers(root);
  const remaining = all.filter((s) => !drop.has(s.id));
  if (remaining.length === all.length) { return 0; }
  writeAll(root, remaining);
  return all.length - remaining.length;
}

/**
 * Remove the steer with this id from the queue. Best-effort. When the queue
 * becomes empty the file is left as an empty file (readPendingSteers treats it
 * as []). No write when the id is not queued.
 */
export function removePendingSteer(root: string, id: string): boolean {
  return removePendingSteers(root, [id]) > 0;
}

/** Apply `fn` to the queued records with these ids (one rewrite, only when one changed). */
export function updatePendingSteers(root: string, ids: Iterable<string>, fn: (s: PendingSteer) => PendingSteer): void {
  const want = new Set(ids);
  if (!want.size) { return; }
  let changed = false;
  const next = readPendingSteers(root).map((s) => {
    if (!want.has(s.id)) { return s; }
    const u = fn(s);
    if (JSON.stringify(u) !== JSON.stringify(s)) { changed = true; }
    return u;
  });
  if (changed) { writeAll(root, next); }
}

export type SteerDropReason = 'expired' | 'attempts' | 'overflow';

/**
 * Drop what the queue must not keep: steers older than `ttlMs` (0 = no age limit),
 * steers with `maxAttempts` attempts spent, and everything beyond the `maxEntries`
 * newest. Ids in `keep` (in flight right now) are never dropped — their outcome
 * settles them. One rewrite, only when something is dropped. Returns the dropped
 * records with the reason; the CALLER marks them seen / acks them.
 */
export function prunePendingSteers(root: string, opts: {
  now?: number; ttlMs?: number; maxEntries?: number; maxAttempts?: number; keep?: ReadonlySet<string>;
} = {}): { kept: PendingSteer[]; dropped: Array<{ steer: PendingSteer; reason: SteerDropReason }> } {
  const now = opts.now ?? Date.now();
  const ttlMs = opts.ttlMs ?? steerTtlMs();
  const maxEntries = opts.maxEntries ?? STEER_QUEUE_MAX;
  const maxAttempts = opts.maxAttempts ?? STEER_MAX_ATTEMPTS;
  const keep = opts.keep ?? new Set<string>();
  const all = readPendingSteers(root);
  const dropped: Array<{ steer: PendingSteer; reason: SteerDropReason }> = [];
  let kept: PendingSteer[] = [];
  for (const s of all) {
    if (keep.has(s.id)) { kept.push(s); continue; }
    if (ttlMs > 0 && now - s.ts > ttlMs) { dropped.push({ steer: s, reason: 'expired' }); continue; }
    if ((s.attempts ?? 0) >= maxAttempts) { dropped.push({ steer: s, reason: 'attempts' }); continue; }
    kept.push(s);
  }
  if (maxEntries >= 0 && kept.length > maxEntries) {
    // File order is arrival order: the oldest are first. In-flight ones stay.
    let excess = kept.length - maxEntries;
    const next: PendingSteer[] = [];
    for (const s of kept) {
      if (excess > 0 && !keep.has(s.id)) { dropped.push({ steer: s, reason: 'overflow' }); excess--; continue; }
      next.push(s);
    }
    kept = next;
  }
  if (dropped.length) { writeAll(root, kept); }
  return { kept, dropped };
}
