// ---------------------------------------------------------------------------
// EventRing — the bounded, seq-assigning ring buffer behind the harness event
// stream (docs/HARNESS-API-PLAN.md §4.4 "Replay", §6 caps).
//
// * The ring is the ONE seq authority: `append()` assigns the next seq of the
//   epoch. Nothing else mints seqs, so seqs inside the ring are contiguous and
//   `at(seq)` is O(1).
// * Bounded by count AND serialized bytes (10,000 events / 16 MB by default);
//   the oldest entries are evicted first. Each entry keeps its serialized JSON
//   so transports (SSE/stdio) never re-stringify and the byte cap is exact.
// * `since(cursor)` replays everything after a cursor and reports a reset when
//   the cursor belongs to another epoch or points before the oldest retained
//   event (the client then re-fetches snapshots and continues live).
// ---------------------------------------------------------------------------

import type { EventType, HarnessEvent } from './types';

export const RING_MAX_EVENTS = 10_000;
export const RING_MAX_BYTES = 16 * 1024 * 1024;

/** Everything about an event except what the ring assigns (`v`, `epoch`, `seq`). */
export interface EventDraft {
  type: EventType;
  task_id: string | null;
  turn_id: string | null;
  provider: string | null;
  data: Record<string, unknown>;
  /** ISO timestamp; the ring stamps "now" when omitted. */
  ts?: string;
}

export interface RingEntry {
  ev: HarnessEvent;
  /** `JSON.stringify(ev)`, computed once. */
  json: string;
  /** UTF-8 byte length of `json`. */
  bytes: number;
}

export type ResetReason = 'epoch_changed' | 'cursor_expired';

export interface StreamResetInfo {
  reason: ResetReason;
  /** Oldest seq still retained (lastSeq + 1 when the ring is empty). */
  oldest_seq: number;
}

export interface SinceResult {
  events: HarnessEvent[];
  /** Non-null when the cursor cannot be honoured; `events` is then empty. */
  reset: StreamResetInfo | null;
}

export interface ParsedCursor {
  /** null when the cursor carried no epoch (a bare seq): read as "this epoch". */
  epoch: string | null;
  seq: number;
}

/** `"<epoch>:<seq>"` — the SSE `id:` / Last-Event-ID form. */
export function formatCursor(epoch: string, seq: number): string {
  return `${epoch}:${seq}`;
}

/**
 * Parse a cursor: `"<epoch>:<seq>"`, a bare `"<seq>"`, or a number. Returns
 * null for anything unparseable (callers treat that as "no cursor": live only).
 */
export function parseCursor(v: string | number | null | undefined): ParsedCursor | null {
  if (v === null || v === undefined) { return null; }
  if (typeof v === 'number') {
    return Number.isSafeInteger(v) && v >= 0 ? { epoch: null, seq: v } : null;
  }
  const s = String(v).trim();
  if (!s) { return null; }
  const i = s.lastIndexOf(':');
  const epoch = i >= 0 ? s.slice(0, i) : null;
  const seqStr = i >= 0 ? s.slice(i + 1) : s;
  if (!/^\d{1,15}$/.test(seqStr)) { return null; }
  if (epoch !== null && !/^[A-Za-z0-9_-]{1,64}$/.test(epoch)) { return null; }
  return { epoch, seq: Number(seqStr) };
}

export interface EventRingOptions {
  epoch: string;
  /** Last seq already used in this epoch (e.g. a journal tail). Next append gets startSeq + 1. */
  startSeq?: number;
  maxEvents?: number;
  maxBytes?: number;
  /** Clock for the default `ts` (ms since epoch). */
  clock?: () => number;
}

export class EventRing {
  readonly epoch: string;
  readonly maxEvents: number;
  readonly maxBytes: number;
  private readonly _clock: () => number;
  private readonly _buf: Array<RingEntry | undefined>;
  private _head = 0;   // index of the oldest entry
  private _count = 0;
  private _bytes = 0;
  private _lastSeq: number;

  constructor(opts: EventRingOptions) {
    this.epoch = opts.epoch;
    this.maxEvents = Math.max(1, Math.floor(opts.maxEvents ?? RING_MAX_EVENTS));
    this.maxBytes = Math.max(1, Math.floor(opts.maxBytes ?? RING_MAX_BYTES));
    this._clock = opts.clock ?? Date.now;
    this._lastSeq = Math.max(0, Math.floor(opts.startSeq ?? 0));
    this._buf = new Array(this.maxEvents);
  }

  /** Highest seq assigned so far (0 before the first event of a fresh epoch). */
  get lastSeq(): number { return this._lastSeq; }
  /** Oldest retained seq; `lastSeq + 1` when the ring is empty. */
  get oldestSeq(): number { return this._lastSeq - this._count + 1; }
  get length(): number { return this._count; }
  get bytes(): number { return this._bytes; }

  /** Assign the next seq, store the envelope, evict as needed. */
  append(d: EventDraft): RingEntry {
    const ev: HarnessEvent = {
      v: 1,
      epoch: this.epoch,
      seq: this._lastSeq + 1,
      ts: d.ts ?? new Date(this._clock()).toISOString(),
      type: d.type,
      task_id: d.task_id ?? null,
      turn_id: d.turn_id ?? null,
      provider: d.provider ?? null,
      data: d.data ?? {},
    };
    const json = JSON.stringify(ev);
    const entry: RingEntry = { ev, json, bytes: Buffer.byteLength(json, 'utf8') };
    this._lastSeq = ev.seq;
    // Evict before inserting when full by count.
    if (this._count === this.maxEvents) { this._evictOldest(); }
    this._buf[(this._head + this._count) % this.maxEvents] = entry;
    this._count++;
    this._bytes += entry.bytes;
    // Byte cap: evict oldest, but always keep the newest entry.
    while (this._bytes > this.maxBytes && this._count > 1) { this._evictOldest(); }
    return entry;
  }

  private _evictOldest(): void {
    const e = this._buf[this._head];
    this._buf[this._head] = undefined;
    this._head = (this._head + 1) % this.maxEvents;
    this._count--;
    if (e) { this._bytes -= e.bytes; }
  }

  /** The entry for `seq`, or undefined when evicted / not yet assigned. */
  at(seq: number): RingEntry | undefined {
    if (seq < this.oldestSeq || seq > this._lastSeq) { return undefined; }
    return this._buf[(this._head + (seq - this.oldestSeq)) % this.maxEvents];
  }

  /**
   * Why a cursor cannot be resumed from, or null when it can. A cursor is the
   * last seq the client HAS; resuming needs every seq after it still retained.
   */
  checkCursor(c: ParsedCursor): StreamResetInfo | null {
    if (c.epoch !== null && c.epoch !== this.epoch) {
      return { reason: 'epoch_changed', oldest_seq: this.oldestSeq };
    }
    // Events (c.seq, oldest) were evicted, or the cursor is from the future
    // (a same-named epoch that is not this run's) → cannot resume.
    if (c.seq < this.oldestSeq - 1 || c.seq > this._lastSeq) {
      return { reason: 'cursor_expired', oldest_seq: this.oldestSeq };
    }
    return null;
  }

  /** Events after `cursor` (optionally filtered), or a reset. No cursor → nothing to replay. */
  since(cursor: string | number | ParsedCursor | null | undefined, filter?: (ev: HarnessEvent) => boolean): SinceResult {
    const c = cursor !== null && typeof cursor === 'object' ? cursor : parseCursor(cursor);
    if (!c) { return { events: [], reset: null }; }
    const reset = this.checkCursor(c);
    if (reset) { return { events: [], reset }; }
    const out: HarnessEvent[] = [];
    for (let s = c.seq + 1; s <= this._lastSeq; s++) {
      const e = this.at(s);
      if (e && (!filter || filter(e.ev))) { out.push(e.ev); }
    }
    return { events: out, reset: null };
  }
}
