// ---------------------------------------------------------------------------
// PromptStore — bounded store of ask_user prompts (docs/HARNESS-API-PLAN.md
// §3.3 `/v1/prompts`, §3.4 "answer", §6 "Pending prompts 50").
//
//   producer (P4: `mcp-operate --harness` via POST /v1/internal/prompts)
//        └─► create() ──► onRequested(prompt)   → HarnessApi publishes prompt.requested
//                                                   (registry: task → waiting_input)
//   client (POST /v1/prompts/:id/answer) ─► answer() ──► onAnswered(prompt)
//                                                   → prompt.answered (task → running)
//                                                   + every wait() for that id resolves
//
// Caps: 50 pending (create past that → prompt_queue_full), 200 settled kept for
// reads (oldest evicted), request_id index ≤ the records it points at, waiters
// ≤ 64 in total. A pending prompt expires after 24 h so a vanished producer can
// never pin the pending cap forever. Transport-agnostic: no HTTP in here.
// ---------------------------------------------------------------------------

import * as crypto from 'crypto';
import { HarnessError } from './registry';
import type { ActorOrigin, Prompt, PromptState } from './types';

export const PROMPT_PENDING_MAX = 50;
export const PROMPT_SETTLED_MAX = 200;
export const PROMPT_WAITERS_MAX = 64;
export const PROMPT_TTL_MS = 24 * 60 * 60 * 1000;
export const PROMPT_QUESTION_MAX = 8 * 1024;
export const PROMPT_OPTIONS_MAX = 50;
export const PROMPT_OPTION_MAX = 1024;
export const PROMPT_ANSWERS_MAX = 50;
export const PROMPT_ANSWER_MAX = 8 * 1024;
export const PROMPT_STEPS_MAX_BYTES = 32 * 1024;

export interface PromptCreateInput {
  question: string;
  options?: string[];
  allow_other?: boolean;
  multi_select?: boolean;
  steps?: unknown[];
  /** Producer re-call key: the same request_id returns the existing prompt. */
  request_id?: string;
}

export interface PromptStoreOptions {
  clock?: () => number;
  /** A prompt was created (publish prompt.requested). */
  onRequested?: (p: Prompt) => void;
  /** A prompt was answered (publish prompt.answered). */
  onAnswered?: (p: Prompt) => void;
}

interface Rec { p: Prompt; requestId: string | null; createdMs: number }

const ID_RE = /^prompt-[0-9a-f]{12}$/;

export function isPromptId(id: unknown): id is string {
  return typeof id === 'string' && ID_RE.test(id);
}

function bad(msg: string): HarnessError { return new HarnessError('bad_request', msg); }

function clone(p: Prompt): Prompt {
  return {
    ...p,
    options: [...p.options],
    answers: p.answers ? [...p.answers] : null,
    ...(p.steps ? { steps: JSON.parse(JSON.stringify(p.steps)) as unknown[] } : {}),
  };
}

export class PromptStore {
  private readonly _recs = new Map<string, Rec>();
  private readonly _byRequest = new Map<string, string>();
  private readonly _waiters = new Map<string, Set<(p: Prompt) => void>>();
  private _waiterCount = 0;
  private readonly _clock: () => number;

  constructor(private readonly _o: PromptStoreOptions = {}) {
    this._clock = _o.clock ?? Date.now;
  }

  get pendingCount(): number {
    this._expire();
    let n = 0;
    for (const r of this._recs.values()) { if (r.p.state === 'pending') { n++; } }
    return n;
  }

  /** Validate + create (or return the existing prompt for a repeated request_id). */
  create(input: PromptCreateInput, taskId: string | null): { prompt: Prompt; created: boolean } {
    if (!input || typeof input !== 'object') { throw bad('body must be an object'); }
    const question = typeof input.question === 'string' ? input.question.trim() : '';
    if (!question) { throw bad('question is required'); }
    if (question.length > PROMPT_QUESTION_MAX) { throw bad(`question exceeds ${PROMPT_QUESTION_MAX} chars`); }
    let options: string[] = [];
    if (input.options !== undefined) {
      if (!Array.isArray(input.options) || input.options.length > PROMPT_OPTIONS_MAX) {
        throw bad(`options must be an array of ≤${PROMPT_OPTIONS_MAX} strings`);
      }
      options = input.options.map((o) => {
        if (typeof o !== 'string' || !o.trim() || o.length > PROMPT_OPTION_MAX) {
          throw bad(`each option must be a non-empty string ≤${PROMPT_OPTION_MAX} chars`);
        }
        return o.trim();
      });
    }
    if (input.allow_other !== undefined && typeof input.allow_other !== 'boolean') { throw bad('allow_other must be boolean'); }
    if (input.multi_select !== undefined && typeof input.multi_select !== 'boolean') { throw bad('multi_select must be boolean'); }
    let steps: unknown[] | undefined;
    if (input.steps !== undefined) {
      if (!Array.isArray(input.steps)) { throw bad('steps must be an array'); }
      let json = '';
      try { json = JSON.stringify(input.steps); } catch { throw bad('steps must be JSON'); }
      if (json.length > PROMPT_STEPS_MAX_BYTES) { throw bad(`steps exceed ${PROMPT_STEPS_MAX_BYTES} bytes`); }
      steps = JSON.parse(json) as unknown[];
    }
    let requestId: string | null = null;
    if (input.request_id !== undefined) {
      if (typeof input.request_id !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(input.request_id)) {
        throw bad('request_id must be 1-128 chars of [A-Za-z0-9._:-]');
      }
      requestId = input.request_id;
      const existing = this._byRequest.get(requestId);
      const r = existing ? this._recs.get(existing) : undefined;
      if (r) { this._expire(); return { prompt: clone(r.p), created: false }; }
      if (existing) { this._byRequest.delete(requestId); }
    }
    if (this.pendingCount >= PROMPT_PENDING_MAX) {
      throw new HarnessError('prompt_queue_full', `too many pending prompts (${PROMPT_PENDING_MAX})`);
    }
    const now = this._clock();
    const p: Prompt = {
      id: `prompt-${crypto.randomBytes(6).toString('hex')}`,
      task_id: taskId,
      question,
      options,
      allow_other: input.allow_other ?? options.length === 0,
      multi_select: input.multi_select ?? false,
      ...(steps ? { steps } : {}),
      state: 'pending',
      answers: null,
      by: null,
      created_at: new Date(now).toISOString(),
      answered_at: null,
    };
    this._recs.set(p.id, { p, requestId, createdMs: now });
    if (requestId) { this._byRequest.set(requestId, p.id); }
    this._evictSettled();
    try { this._o.onRequested?.(clone(p)); } catch { /* publisher owns its errors */ }
    return { prompt: clone(p), created: true };
  }

  get(id: string): Prompt {
    this._expire();
    const r = isPromptId(id) ? this._recs.get(id) : undefined;
    if (!r) { throw new HarnessError('prompt_not_found', `prompt ${id} not found`); }
    return clone(r.p);
  }

  list(q: { state?: PromptState | PromptState[] } = {}): Prompt[] {
    this._expire();
    const states = q.state === undefined ? null : new Set(Array.isArray(q.state) ? q.state : [q.state]);
    if (states) {
      for (const s of states) {
        if (s !== 'pending' && s !== 'answered' && s !== 'expired') { throw bad(`unknown prompt state ${String(s)}`); }
      }
    }
    const out: Prompt[] = [];
    for (const r of this._recs.values()) { if (!states || states.has(r.p.state)) { out.push(clone(r.p)); } }
    return out;
  }

  /**
   * Answer a pending prompt. `answers` is a string[] (or one string). Rules:
   * single-select takes exactly one answer; with options and !allow_other each
   * answer must be one of the options. `by` is the server-set origin.
   * Throws prompt_not_found / invalid_state (not pending) / bad_request.
   */
  answer(id: string, answers: unknown, by: ActorOrigin): Prompt {
    this._expire();
    const r = isPromptId(id) ? this._recs.get(id) : undefined;
    if (!r) { throw new HarnessError('prompt_not_found', `prompt ${id} not found`); }
    if (r.p.state !== 'pending') { throw new HarnessError('invalid_state', `prompt ${id} is ${r.p.state}`); }
    const list = typeof answers === 'string' ? [answers] : answers;
    if (!Array.isArray(list) || list.length === 0 || list.length > PROMPT_ANSWERS_MAX) {
      throw bad(`answers must be a non-empty array of ≤${PROMPT_ANSWERS_MAX} strings (or text)`);
    }
    const clean = list.map((a) => {
      if (typeof a !== 'string' || !a.trim() || a.length > PROMPT_ANSWER_MAX) {
        throw bad(`each answer must be a non-empty string ≤${PROMPT_ANSWER_MAX} chars`);
      }
      return a.trim();
    });
    if (!r.p.multi_select && clean.length !== 1) { throw bad('this prompt takes exactly one answer'); }
    if (r.p.options.length && !r.p.allow_other) {
      const allowed = new Set(r.p.options);
      for (const a of clean) { if (!allowed.has(a)) { throw bad(`"${a.slice(0, 80)}" is not one of the options`); } }
    }
    r.p.state = 'answered';
    r.p.answers = clean;
    r.p.by = by;
    r.p.answered_at = new Date(this._clock()).toISOString();
    this._evictSettled();
    const snap = clone(r.p);
    try { this._o.onAnswered?.(clone(snap)); } catch { /* publisher owns its errors */ }
    this._wake(id, snap);
    return snap;
  }

  /**
   * Resolve when the prompt is answered/expired, or after `ms` with the prompt
   * as it is then (still `pending`). Rejects prompt_not_found, or
   * too_many_subscribers past PROMPT_WAITERS_MAX concurrent waits.
   */
  wait(id: string, ms: number, signal?: AbortSignal): Promise<Prompt> {
    const cur = this.get(id);
    if (cur.state !== 'pending' || ms <= 0) { return Promise.resolve(cur); }
    if (this._waiterCount >= PROMPT_WAITERS_MAX) {
      return Promise.reject(new HarnessError('too_many_subscribers', 'too many prompt waiters'));
    }
    return new Promise<Prompt>((resolve) => {
      let set = this._waiters.get(id);
      if (!set) { set = new Set(); this._waiters.set(id, set); }
      const done = (p: Prompt): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const s = this._waiters.get(id);
        if (s?.delete(done)) { this._waiterCount--; if (!s.size) { this._waiters.delete(id); } }
        resolve(p);
      };
      const onAbort = (): void => { let p: Prompt; try { p = this.get(id); } catch { p = cur; } done(p); };
      const timer = setTimeout(onAbort, ms);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      set.add(done);
      this._waiterCount++;
    });
  }

  /** Resolve every waiter (shutdown). */
  close(): void {
    for (const [id, set] of [...this._waiters]) {
      let p: Prompt | null = null;
      try { p = this.get(id); } catch { p = null; }
      for (const w of [...set]) { if (p) { w(p); } }
    }
  }

  private _wake(id: string, p: Prompt): void {
    const set = this._waiters.get(id);
    if (!set) { return; }
    for (const w of [...set]) { w(clone(p)); }
  }

  /** Pending prompts older than PROMPT_TTL_MS become `expired`. */
  private _expire(): void {
    const now = this._clock();
    for (const r of this._recs.values()) {
      if (r.p.state === 'pending' && now - r.createdMs > PROMPT_TTL_MS) {
        r.p.state = 'expired';
        this._wake(r.p.id, clone(r.p));
      }
    }
  }

  /** Keep at most PROMPT_SETTLED_MAX answered/expired records (oldest first out). */
  private _evictSettled(): void {
    let settled = 0;
    for (const r of this._recs.values()) { if (r.p.state !== 'pending') { settled++; } }
    if (settled <= PROMPT_SETTLED_MAX) { return; }
    for (const [id, r] of this._recs) {
      if (settled <= PROMPT_SETTLED_MAX) { break; }
      if (r.p.state === 'pending' || this._waiters.has(id)) { continue; }
      this._recs.delete(id);
      if (r.requestId && this._byRequest.get(r.requestId) === id) { this._byRequest.delete(r.requestId); }
      settled--;
    }
  }
}
