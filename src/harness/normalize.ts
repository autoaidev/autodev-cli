// ---------------------------------------------------------------------------
// normalize — raw hook events (any provider) → harness envelope drafts
// (docs/HARNESS-API-PLAN.md §4.4 event table, §6 caps).
//
// Input is whatever lands in `.autodev/hooks-events.jsonl`:
//   * unified hook events written by the CLI itself (ACP / grok / opencode /
//     copilot-sdk / liveNarration / ProviderEvents): `hook_event_name` +
//     `event_type` + `provider`;
//   * RAW native hook payloads from Claude Code (`hook_event_name`, NO
//     `event_type`, `tool_response`, `transcript_path`) and Copilot CLI (`hook`
//     = camelCase event name injected by hook-append, `toolName`/`toolArgs`/
//     `toolResult`, NO `event_type`);
//   * the opencode plugin's events (`provider: 'opencode'`, no tool call ids).
//
// Output is EventDraft[] (envelope minus epoch/seq, which the ring assigns).
// The normalizer is stateful (tool call pairing, message coalescing, turn-end
// dedupe) and therefore one instance lives per HookBus. Time is injectable.
// ---------------------------------------------------------------------------

import type { EventType, TurnOutcome } from './types';
import type { EventDraft } from './ring';

export type { EventDraft } from './ring';

// ── caps (§6) ──────────────────────────────────────────────────────────────
export const TOOL_HEAD_BYTES = 8 * 1024;
export const TOOL_TAIL_BYTES = 8 * 1024;
export const MESSAGE_COALESCE_MS = 250;
export const MESSAGE_COALESCE_BYTES = 4 * 1024;
export const MESSAGE_MAX_BYTES = 32 * 1024;
export const RAW_MAX_BYTES = 16 * 1024;
export const MAX_OPEN_CALLS = 512;
export const TODO_MAX_ITEMS = 200;
export const TODO_TEXT_MAX = 500;

/** Strings above 2 × this many UTF-8 bytes are head/tail-cut by `preTruncateStrings`
 *  (64 KB each side: larger than every downstream cap, so the cut point itself is
 *  always dropped by the normalizer and never reaches an envelope). */
export const PRE_TRUNCATE_HALF_BYTES = 64 * 1024;

/**
 * Copy of `v` with every over-long string cut to head + tail (B10). The bus runs
 * this on TAILED lines before redaction so an 8 MB PostToolUse line is not
 * regex-scanned in full just to be truncated to 16 KB by the normalizer. Arrays
 * / objects are copied only along changed paths; depth-bounded.
 */
export function preTruncateStrings<T>(v: T, half: number = PRE_TRUNCATE_HALF_BYTES, depth = 0): T {
  if (typeof v === 'string') {
    if (v.length <= (2 * half) / 3 || utf8Bytes(v) <= 2 * half) { return v; }
    return truncateHeadTail(v, half, half).text as unknown as T;
  }
  if (!v || typeof v !== 'object' || depth > 64) { return v; }
  if (Array.isArray(v)) {
    let out: unknown[] | null = null;
    for (let i = 0; i < v.length; i++) {
      const n = preTruncateStrings(v[i], half, depth + 1);
      if (n !== v[i]) { out ??= v.slice(); out[i] = n; }
    }
    return (out ?? v) as unknown as T;
  }
  let out: Record<string, unknown> | null = null;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    const n = preTruncateStrings(x, half, depth + 1);
    if (n !== x) { out ??= { ...(v as Record<string, unknown>) }; out[k] = n; }
  }
  return (out ?? v) as T;
}

/** Keys the HookBus adds to a hooks-events.jsonl line; never part of a payload. */
export const BUS_LINE_KEYS: readonly string[] = ['seq', '_hb', '_task_id', '_turn_id'];

// ── UTF-8 helpers ──────────────────────────────────────────────────────────

export function utf8Bytes(s: string): number { return Buffer.byteLength(s, 'utf8'); }

/** Longest prefix of `s` that is ≤ `n` UTF-8 bytes (never splits a code point). */
export function headBytes(s: string, n: number): string {
  if (s.length * 3 <= n) { return s; }
  const b = Buffer.from(s, 'utf8');
  if (b.length <= n) { return s; }
  let out = b.subarray(0, Math.max(0, n)).toString('utf8');
  while (out.endsWith('�')) { out = out.slice(0, -1); }
  return out;
}

/** Longest suffix of `s` that is ≤ `n` UTF-8 bytes (never splits a code point). */
export function tailBytes(s: string, n: number): string {
  if (s.length * 3 <= n) { return s; }
  const b = Buffer.from(s, 'utf8');
  if (b.length <= n) { return s; }
  let out = b.subarray(b.length - Math.max(0, n)).toString('utf8');
  while (out.startsWith('�')) { out = out.slice(1); }
  return out;
}

export interface Truncated { text: string; truncated: boolean; original_bytes: number }

/** Keep `head` bytes + `tail` bytes with a marker between when `s` is larger than both. */
export function truncateHeadTail(s: string, head = TOOL_HEAD_BYTES, tail = TOOL_TAIL_BYTES): Truncated {
  const total = utf8Bytes(s);
  if (total <= head + tail) { return { text: s, truncated: false, original_bytes: total }; }
  const h = headBytes(s, head);
  const t = tailBytes(s, tail);
  const dropped = total - utf8Bytes(h) - utf8Bytes(t);
  return { text: `${h}\n…[truncated ${dropped} bytes]…\n${t}`, truncated: true, original_bytes: total };
}

/** Split `s` into pieces of ≤ `max` UTF-8 bytes each, on code-point boundaries. */
export function splitUtf8(s: string, max: number): string[] {
  if (utf8Bytes(s) <= max) { return [s]; }
  const out: string[] = [];
  let rest = s;
  while (rest.length > 0 && utf8Bytes(rest) > max) {
    let piece = headBytes(rest, max);
    if (piece.length === 0) { piece = rest.slice(0, 1); }
    out.push(piece);
    rest = rest.slice(piece.length);
  }
  if (rest.length > 0) { out.push(rest); }
  return out;
}

// ── classification ─────────────────────────────────────────────────────────

/** Copilot CLI native hook names (camelCase, injected as `hook`) → PascalCase. */
const COPILOT_NAMES: Record<string, string> = {
  preToolUse: 'PreToolUse',
  postToolUse: 'PostToolUse',
  postToolUseFailure: 'PostToolUseFailure',
  agentStop: 'Stop',
  sessionStart: 'SessionStart',
  sessionEnd: 'SessionEnd',
  userPromptSubmitted: 'UserPromptSubmit',
  subagentStart: 'SubagentStart',
  subagentStop: 'SubagentStop',
  preCompact: 'PreCompact',
  permissionRequest: 'PermissionRequest',
  notification: 'Notification',
  errorOccurred: 'ErrorOccurred',
};

export type HookKind =
  | 'tool.started'
  | 'tool.ended'
  | 'message'
  | 'thinking'
  | 'usage'
  | 'error'
  | 'turn.ended'
  | 'provider.raw';

export interface HookClass {
  kind: HookKind;
  /** Canonical PascalCase hook name ('' when the line names none). */
  name: string;
  /** A raw native Claude/Copilot payload (no `event_type`). */
  native: boolean;
  /** For kind 'error': the error code. */
  errorCode?: ErrorCode;
  /** StopFailure: emit `error` AND `turn.ended`. */
  alsoEndsTurn?: boolean;
}

export type ErrorCode = 'reauth_required' | 'rate_limit' | 'provider_crash' | 'stop_failure' | 'internal';

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** Canonical hook name of a raw line: hook_event_name, else `hook` (Copilot), else `event`. */
export function hookNameOf(raw: Record<string, unknown>): string {
  const n = str(raw['hook_event_name']) ?? str(raw['hook']) ?? str(raw['event']) ?? '';
  if (!n) { return ''; }
  if (COPILOT_NAMES[n]) { return COPILOT_NAMES[n]; }
  return n;
}

const TOOL_START = new Set(['PreToolUse']);
const TOOL_END = new Set(['PostToolUse', 'PostToolUseFailure']);
const TURN_END = new Set(['Stop', 'SessionEnd']);
const USAGE = new Set(['StepEnded', 'Usage', 'UsageUpdate', 'usage_update']);
const CRASH = new Set(['ErrorOccurred', 'SessionError', 'Error']);

const ERROR_CODES: ReadonlySet<string> = new Set<ErrorCode>(['reauth_required', 'rate_limit', 'provider_crash', 'stop_failure', 'internal']);

/** A ProviderError payload's `code` when it is one of the envelope codes, else `internal`. */
function providerErrorCode(v: unknown): ErrorCode {
  return typeof v === 'string' && ERROR_CODES.has(v) ? v as ErrorCode : 'internal';
}

/** Pure classification of one raw hook line (no state). */
export function classifyHook(raw: Record<string, unknown>): HookClass {
  const name = hookNameOf(raw);
  const et = str(raw['event_type']);
  const native = !Object.prototype.hasOwnProperty.call(raw, 'event_type');

  if (TOOL_START.has(name) || et === 'tool_start') { return { kind: 'tool.started', name, native }; }
  if (TOOL_END.has(name) || et === 'tool_end' || et === 'tool_error') { return { kind: 'tool.ended', name, native }; }
  if (name === 'AgentThought' || et === 'thinking' || et === 'agent_thought') { return { kind: 'thinking', name, native }; }
  if (name === 'AgentMessage' || et === 'agent_message') { return { kind: 'message', name, native }; }
  if (name === 'Notification' || et === 'notification') {
    // A NATIVE Claude/Copilot Notification is a system notice ("Claude needs your
    // permission"), not assistant text — it stays raw. The CLI's own narration
    // Notifications (ACP / grok / liveNarration) always carry event_type.
    return native ? { kind: 'provider.raw', name, native } : { kind: 'message', name, native };
  }
  if (name === 'StopFailure' || et === 'stop_failure') {
    return { kind: 'error', name, native, errorCode: 'stop_failure', alsoEndsTurn: true };
  }
  if (name === 'reauth_required' || et === 'reauth_required') { return { kind: 'error', name, native, errorCode: 'reauth_required' }; }
  if (name === 'rate_limit' || et === 'rate_limit') { return { kind: 'error', name, native, errorCode: 'rate_limit' }; }
  if (CRASH.has(name) || et === 'error_occurred' || et === 'session_error') { return { kind: 'error', name, native, errorCode: 'provider_crash' }; }
  // The CLI's own provider-side error report (e.g. ACP line over the cap): an
  // `error` envelope with the payload's code (§6/G11 → `internal`), never raw.
  if (name === 'ProviderError' || et === 'provider_error') {
    return { kind: 'error', name, native, errorCode: providerErrorCode(raw['code']) };
  }
  if (TURN_END.has(name) || et === 'session_end') { return { kind: 'turn.ended', name, native }; }
  if (USAGE.has(name) || et === 'usage' || et === 'step_ended') { return { kind: 'usage', name, native }; }
  return { kind: 'provider.raw', name, native };
}

// ── field extraction ───────────────────────────────────────────────────────

const CALL_ID_KEYS = ['tool_use_id', 'toolUseId', 'tool_call_id', 'toolCallId', 'call_id', 'callId'];

function callIdOf(raw: Record<string, unknown>): string | null {
  for (const k of CALL_ID_KEYS) {
    const v = raw[k];
    if (typeof v === 'string' && v) { return v; }
    if (typeof v === 'number') { return String(v); }
  }
  // copilot-sdk unified events keep the SDK payload under `data`.
  const d = raw['data'];
  if (raw['sdk_type'] && d && typeof d === 'object') {
    const v = (d as Record<string, unknown>)['toolCallId'];
    if (typeof v === 'string' && v) { return v; }
  }
  return null;
}

function toolNameOf(raw: Record<string, unknown>): string {
  return str(raw['tool_name']) ?? str(raw['toolName']) ?? str(raw['tool']) ?? str(raw['name']) ?? 'unknown';
}

function parseMaybeJson(v: unknown): unknown {
  if (typeof v !== 'string') { return v; }
  const t = v.trim();
  if (!(t.startsWith('{') || t.startsWith('['))) { return v; }
  try { return JSON.parse(t); } catch { return v; }
}

function toolInputOf(raw: Record<string, unknown>): unknown {
  for (const k of ['tool_input', 'toolArgs', 'input', 'args', 'arguments']) {
    if (raw[k] !== undefined) { return parseMaybeJson(raw[k]); }
  }
  return null;
}

function toolOutputOf(raw: Record<string, unknown>): unknown {
  const to = raw['tool_output'];
  if (to && typeof to === 'object' && typeof (to as Record<string, unknown>)['text'] === 'string') {
    return (to as Record<string, unknown>)['text'];
  }
  if (typeof to === 'string') { return to; }
  if (raw['tool_response'] !== undefined) { return raw['tool_response']; }
  const tr = raw['toolResult'];
  if (tr && typeof tr === 'object') {
    const t = (tr as Record<string, unknown>)['textResultForLlm'];
    if (t !== undefined) { return t; }
    return tr;
  }
  for (const k of ['error', 'output', 'result']) {
    if (raw[k] !== undefined && raw[k] !== null) { return raw[k]; }
  }
  return to ?? null;
}

/** A failed tool's error text / code / kind, when the line carries them
 *  (ACP PostToolUseFailure `error`/`error_code`/`error_kind`, grok native hook
 *  `error`, Cursor-style `error_message`). Text capped at 500 chars. */
function toolErrorOf(raw: Record<string, unknown>): { error: string; code: string; kind: string } {
  const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  let error = str(raw['error']) || str(raw['error_message']);
  if (!error && raw['error'] && typeof raw['error'] === 'object') { error = str((raw['error'] as Record<string, unknown>)['message']); }
  return { error: error.slice(0, 500), code: str(raw['error_code']).slice(0, 80), kind: str(raw['error_kind']).slice(0, 40) };
}

function toolOk(raw: Record<string, unknown>, name: string): boolean {
  if (name === 'PostToolUseFailure' || raw['event_type'] === 'tool_error') { return false; }
  if (raw['success'] === false) { return false; }
  const tr = raw['toolResult'];
  if (tr && typeof tr === 'object') {
    const rt = (tr as Record<string, unknown>)['resultType'];
    if (rt === 'failure' || rt === 'denied' || rt === 'rejected') { return false; }
  }
  return true;
}

function textOf(raw: Record<string, unknown>): string {
  for (const k of ['message', 'text', 'content', 'prompt']) {
    const v = raw[k];
    if (typeof v === 'string') { return v; }
  }
  return '';
}

function stringify(v: unknown): string {
  if (typeof v === 'string') { return v; }
  try { return JSON.stringify(v) ?? ''; } catch { return String(v); }
}

/** Cap a structured value: kept as-is when its JSON fits, else a head+tail string. */
function capValue(v: unknown, head: number, tail: number): { value: unknown; truncated: boolean } {
  if (v === null || v === undefined) { return { value: null, truncated: false }; }
  if (typeof v === 'string') {
    const t = truncateHeadTail(v, head, tail);
    return { value: t.text, truncated: t.truncated };
  }
  const s = stringify(v);
  if (utf8Bytes(s) <= head + tail) { return { value: v, truncated: false }; }
  const t = truncateHeadTail(s, head, tail);
  return { value: t.text, truncated: true };
}

function tsMs(raw: Record<string, unknown>): number | null {
  const t = raw['timestamp'];
  if (typeof t !== 'string') { return null; }
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? ms : null;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Usage payload from opencode StepEnded `tokens`, a UsagePayload `usage`, or snake_case fields. */
function usageOf(raw: Record<string, unknown>): Record<string, unknown> | null {
  const tk = raw['tokens'];
  if (tk && typeof tk === 'object') {
    const t = tk as Record<string, unknown>;
    const input = num(t['input']) ?? 0;
    const output = (num(t['output']) ?? 0) + (num(t['reasoning']) ?? 0);
    return { input_tokens: input, output_tokens: output, tokens: input + output, context_tokens: null, context_pct: null, model: str(raw['model']) };
  }
  const u = (raw['usage'] && typeof raw['usage'] === 'object' ? raw['usage'] : raw) as Record<string, unknown>;
  const input = num(u['inputTokens']) ?? num(u['input_tokens']);
  const output = num(u['outputTokens']) ?? num(u['output_tokens']);
  const tokens = num(u['tokens']) ?? (input !== null || output !== null ? (input ?? 0) + (output ?? 0) : null);
  if (tokens === null) { return null; }
  return {
    input_tokens: input ?? 0,
    output_tokens: output ?? 0,
    tokens,
    context_tokens: num(u['contextTokens']) ?? num(u['context_tokens']),
    context_pct: num(u['contextPct']) ?? num(u['context_pct']),
    model: str(u['model']) ?? str(raw['model']),
  };
}

function turnOutcomeOf(raw: Record<string, unknown>, cls: HookClass): TurnOutcome {
  if (cls.alsoEndsTurn) {
    const r = stringify(raw['reason'] ?? raw['message'] ?? '');
    return /watchdog/i.test(r) ? 'watchdog' : 'error';
  }
  const reason = str(raw['reason']);
  if (reason === 'error') { return 'error'; }
  if (reason === 'cancelled') { return 'cancelled'; }
  return 'end_turn';
}

/** Payload of a provider.raw event: the line minus bus keys, size-capped. */
function rawPayload(raw: Record<string, unknown>, max: number): unknown {
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!BUS_LINE_KEYS.includes(k)) { copy[k] = v; }
  }
  const s = stringify(copy);
  if (utf8Bytes(s) <= max) { return copy; }
  const t = truncateHeadTail(s, Math.floor(max / 2), Math.floor(max / 2));
  return { truncated: true, text: t.text };
}

function todoItemsOf(input: unknown): Array<{ id: string; text: string; state: string }> | null {
  const todos = input && typeof input === 'object' ? (input as Record<string, unknown>)['todos'] : null;
  if (!Array.isArray(todos)) { return null; }
  return todos.slice(0, TODO_MAX_ITEMS).map((t, i) => {
    const o = (t && typeof t === 'object' ? t : {}) as Record<string, unknown>;
    const text = str(o['content']) ?? str(o['text']) ?? str(o['title']) ?? str(o['subject']) ?? '';
    return {
      id: str(o['id']) ?? (typeof o['id'] === 'number' ? String(o['id']) : String(i + 1)),
      text: text.length > TODO_TEXT_MAX ? text.slice(0, TODO_TEXT_MAX) : text,
      state: str(o['status']) ?? str(o['state']) ?? 'pending',
    };
  });
}

const TODO_TOOLS = new Set(['TodoWrite', 'todo_write', 'todowrite', 'todoWrite']);

// ── the stateful normalizer ────────────────────────────────────────────────

export interface NormalizeContext {
  task_id: string | null;
  turn_id: string | null;
  /** Default provider when the raw line names none. */
  provider: string | null;
  /** task_id was stamped by the bus at tail time (the line carried no key). */
  inferred?: boolean;
}

export interface NormalizerTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
}

export interface NormalizerOptions {
  /** Receives every draft, in order. Coalesced text arrives later (timer / flush). */
  emit: (d: EventDraft) => void;
  clock?: () => number;
  timers?: NormalizerTimers;
  coalesceMs?: number;
  coalesceBytes?: number;
  maxMessageBytes?: number;
  toolHeadBytes?: number;
  toolTailBytes?: number;
  rawMaxBytes?: number;
  maxOpenCalls?: number;
}

interface TextBuf {
  type: 'message' | 'thinking';
  key: string;
  task_id: string | null;
  turn_id: string | null;
  provider: string | null;
  parts: string[];
  bytes: number;
  inferred: boolean;
  timer: unknown;
}

const defaultTimers: NormalizerTimers = {
  setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/**
 * Stateful raw-hook → envelope-draft normalizer. One per HookBus.
 *
 * Ordering guarantee: any non-text event flushes buffered message/thinking text
 * first, so a message never appears after the tool call that followed it.
 */
export class EnvelopeNormalizer {
  private readonly _o: Required<Omit<NormalizerOptions, 'timers'>> & { timers: NormalizerTimers };
  private readonly _bufs = new Map<'message' | 'thinking', TextBuf>();
  private readonly _open = new Map<string, { name: string; startMs: number }>();
  private readonly _fifo = new Map<string, string[]>();
  private _synth = 0;
  private _lastTurnEndKey: string | null = null;
  private _disposed = false;

  constructor(opts: NormalizerOptions) {
    this._o = {
      emit: opts.emit,
      clock: opts.clock ?? Date.now,
      timers: opts.timers ?? defaultTimers,
      coalesceMs: opts.coalesceMs ?? MESSAGE_COALESCE_MS,
      coalesceBytes: opts.coalesceBytes ?? MESSAGE_COALESCE_BYTES,
      maxMessageBytes: opts.maxMessageBytes ?? MESSAGE_MAX_BYTES,
      toolHeadBytes: opts.toolHeadBytes ?? TOOL_HEAD_BYTES,
      toolTailBytes: opts.toolTailBytes ?? TOOL_TAIL_BYTES,
      rawMaxBytes: opts.rawMaxBytes ?? RAW_MAX_BYTES,
      maxOpenCalls: opts.maxOpenCalls ?? MAX_OPEN_CALLS,
    };
  }

  /** Normalize one raw hook line. Drafts go to `emit` (synchronously, except buffered text). */
  ingest(raw: Record<string, unknown>, ctx: NormalizeContext): void {
    if (this._disposed || !raw || typeof raw !== 'object') { return; }
    const cls = classifyHook(raw);
    const provider = str(raw['provider']) ?? ctx.provider ?? null;
    const base = { task_id: ctx.task_id, turn_id: ctx.turn_id, provider };
    const key = `${ctx.task_id}|${ctx.turn_id}|${provider}`;
    const withInferred = (data: Record<string, unknown>): Record<string, unknown> =>
      (ctx.inferred ? { ...data, task_id_inferred: true } : data);

    if (cls.kind === 'message' || cls.kind === 'thinking') {
      this._lastTurnEndKey = null;
      const text = textOf(raw);
      if (text) { this._pushText(cls.kind, text, base, key, !!ctx.inferred); }
      return;
    }

    if (cls.kind === 'turn.ended' || cls.alsoEndsTurn) {
      // Text of this turn is complete: flush it marked final.
      this.flush({ final: true, task_id: ctx.task_id, turn_id: ctx.turn_id });
    } else {
      this.flush({ final: false });
    }

    switch (cls.kind) {
      case 'tool.started': {
        this._lastTurnEndKey = null;
        const name = toolNameOf(raw);
        const id = callIdOf(raw) ?? this._synthStart(provider, name);
        this._remember(id, name, tsMs(raw) ?? this._o.clock());
        const input = toolInputOf(raw);
        const capped = capValue(input, this._o.toolHeadBytes, this._o.toolTailBytes);
        const data: Record<string, unknown> = { call_id: id, name, input: capped.value };
        if (capped.truncated) { data['truncated'] = true; }
        this._o.emit({ ...base, type: 'tool.started', data: withInferred(data) });
        if (TODO_TOOLS.has(name)) {
          const items = todoItemsOf(input);
          if (items) { this._o.emit({ ...base, type: 'todo.updated', data: withInferred({ items, source: 'agent' }) }); }
        }
        return;
      }
      case 'tool.ended': {
        this._lastTurnEndKey = null;
        const name = toolNameOf(raw);
        const explicit = callIdOf(raw);
        const id = explicit ?? this._synthEnd(provider, name);
        const open = this._open.get(id);
        this._open.delete(id);
        const endMs = tsMs(raw) ?? this._o.clock();
        const out = toolOutputOf(raw);
        const capped = out === null || out === undefined
          ? { value: null, truncated: false }
          : (() => { const t = truncateHeadTail(stringify(out), this._o.toolHeadBytes, this._o.toolTailBytes); return { value: t.text, truncated: t.truncated }; })();
        const data: Record<string, unknown> = {
          call_id: id,
          name: name !== 'unknown' ? name : (open?.name ?? name),
          ok: toolOk(raw, cls.name),
          output: capped.value,
          duration_ms: open ? Math.max(0, endMs - open.startMs) : null,
        };
        if (capped.truncated) { data['truncated'] = true; }
        if (!data['ok']) {
          const err = toolErrorOf(raw);
          if (err.error) { data['error'] = err.error; }
          if (err.code) { data['error_code'] = err.code; }
          if (err.kind) { data['error_kind'] = err.kind; }
        }
        this._o.emit({ ...base, type: 'tool.ended', data: withInferred(data) });
        return;
      }
      case 'usage': {
        this._lastTurnEndKey = null;
        const u = usageOf(raw);
        if (u) { this._o.emit({ ...base, type: 'usage', data: withInferred(u) }); }
        else { this._emitRaw(raw, cls, base, withInferred); }
        return;
      }
      case 'error': {
        const code = cls.errorCode ?? 'internal';
        const message = textOf(raw) || stringify(raw['reason'] ?? raw['error'] ?? '') || cls.name;
        const data: Record<string, unknown> = {
          code,
          message: truncateHeadTail(message, 2048, 2048).text,
          retryable: (cls.name === 'ProviderError' || raw['event_type'] === 'provider_error') && typeof raw['retryable'] === 'boolean'
            ? raw['retryable'] : code !== 'reauth_required',
        };
        const retryAt = str(raw['resumeAt']) ?? str(raw['retry_at']);
        if (retryAt) { data['retry_at'] = retryAt; }
        this._o.emit({ ...base, type: 'error', data: withInferred(data) });
        if (cls.alsoEndsTurn) { this._emitTurnEnd(raw, cls, base, key, withInferred); }
        else { this._lastTurnEndKey = null; }
        return;
      }
      case 'turn.ended':
        this._emitTurnEnd(raw, cls, base, key, withInferred);
        return;
      default:
        this._emitRaw(raw, cls, base, withInferred);
    }
  }

  private _emitTurnEnd(
    raw: Record<string, unknown>, cls: HookClass,
    base: { task_id: string | null; turn_id: string | null; provider: string | null },
    key: string, withInferred: (d: Record<string, unknown>) => Record<string, unknown>,
  ): void {
    // Stop + SessionEnd (ACP) or StopFailure + SessionEnd describe ONE turn end.
    if (this._lastTurnEndKey === key) { return; }
    this._lastTurnEndKey = key;
    this._o.emit({
      ...base,
      type: 'turn.ended',
      data: withInferred({ outcome: turnOutcomeOf(raw, cls), duration_ms: null, source: 'provider', hook: cls.name }),
    });
  }

  private _emitRaw(
    raw: Record<string, unknown>, cls: HookClass,
    base: { task_id: string | null; turn_id: string | null; provider: string | null },
    withInferred: (d: Record<string, unknown>) => Record<string, unknown>,
  ): void {
    this._lastTurnEndKey = null;
    const data: Record<string, unknown> = { kind: cls.name || 'unknown', payload: rawPayload(raw, this._o.rawMaxBytes) };
    const et = str(raw['event_type']);
    if (et) { data['event_type'] = et; }
    this._o.emit({ ...base, type: 'provider.raw', data: withInferred(data) });
  }

  // ── tool call pairing ────────────────────────────────────────────────────

  private _remember(id: string, name: string, startMs: number): void {
    this._open.delete(id);
    this._open.set(id, { name, startMs });
    while (this._open.size > this._o.maxOpenCalls) {
      const oldest = this._open.keys().next().value as string;
      this._open.delete(oldest);
    }
  }

  private _synthStart(provider: string | null, name: string): string {
    const id = `${provider ?? 'p'}:${name}:${++this._synth}`;
    const q = this._fifo.get(name) ?? [];
    q.push(id);
    if (q.length > 64) { q.shift(); }
    this._fifo.set(name, q);
    if (this._fifo.size > this._o.maxOpenCalls) {
      const oldest = this._fifo.keys().next().value as string;
      this._fifo.delete(oldest);
    }
    return id;
  }

  private _synthEnd(provider: string | null, name: string): string {
    const q = this._fifo.get(name);
    const id = q?.shift();
    if (q && q.length === 0) { this._fifo.delete(name); }
    return id ?? `${provider ?? 'p'}:${name}:${++this._synth}`;
  }

  // ── text coalescing ─────────────────────────────────────────────────────

  private _pushText(
    type: 'message' | 'thinking', text: string,
    base: { task_id: string | null; turn_id: string | null; provider: string | null },
    key: string, inferred: boolean,
  ): void {
    // Switching text type (reasoning ↔ answer) keeps order: flush the other first.
    const other = this._bufs.get(type === 'message' ? 'thinking' : 'message');
    if (other) { this._flushBuf(other, false); }
    let buf = this._bufs.get(type);
    if (buf && buf.key !== key) { this._flushBuf(buf, false); buf = undefined; }
    if (!buf) {
      buf = { type, key, ...base, parts: [], bytes: 0, inferred: false, timer: null };
      this._bufs.set(type, buf);
    }
    buf.parts.push(text);
    buf.bytes += utf8Bytes(text);
    buf.inferred = buf.inferred || inferred;
    if (buf.bytes >= this._o.coalesceBytes) {
      this._flushBuf(buf, false);
      return;
    }
    if (buf.timer === null) {
      const b = buf;
      b.timer = this._o.timers.setTimeout(() => { b.timer = null; if (this._bufs.get(b.type) === b) { this._flushBuf(b, false); } }, this._o.coalesceMs);
    }
  }

  private _flushBuf(buf: TextBuf, final: boolean): void {
    if (buf.timer !== null) { this._o.timers.clearTimeout(buf.timer); buf.timer = null; }
    if (this._bufs.get(buf.type) === buf) { this._bufs.delete(buf.type); }
    // Chunks are lines (ACP) or stream fragments (liveNarration): join with a
    // newline unless a boundary already has whitespace.
    let text = '';
    for (const p of buf.parts) {
      if (text && !/\s$/.test(text) && !/^\s/.test(p)) { text += '\n'; }
      text += p;
    }
    if (!text) { return; }
    const pieces = splitUtf8(text, this._o.maxMessageBytes);
    pieces.forEach((piece, i) => {
      const last = i === pieces.length - 1;
      const data: Record<string, unknown> = buf.type === 'message'
        ? { role: 'assistant', text: piece, final: final && last }
        : { text: piece };
      if (buf.inferred) { data['task_id_inferred'] = true; }
      this._o.emit({ type: buf.type, task_id: buf.task_id, turn_id: buf.turn_id, provider: buf.provider, data });
    });
  }

  /**
   * Flush buffered text. `final` marks the last piece of the buffers that
   * belong to the given task/turn (all buffers when no task/turn is given).
   */
  flush(opts: { final?: boolean; task_id?: string | null; turn_id?: string | null } = {}): void {
    for (const type of ['thinking', 'message'] as const) {
      const b = this._bufs.get(type);
      if (!b) { continue; }
      const scoped = opts.task_id !== undefined || opts.turn_id !== undefined;
      const mine = !scoped || (b.task_id === (opts.task_id ?? null) && b.turn_id === (opts.turn_id ?? null));
      this._flushBuf(b, !!opts.final && mine);
    }
  }

  /** True while text is buffered (waiting for the coalescing window). */
  get pending(): boolean { return this._bufs.size > 0; }

  /** Flush (non-final) and stop: no further drafts are emitted. */
  dispose(): void {
    if (this._disposed) { return; }
    this.flush({ final: false });
    this._disposed = true;
    this._open.clear();
    this._fifo.clear();
  }
}

/** Every harness envelope type this module can produce from a raw hook line. */
export const NORMALIZER_OUTPUT_TYPES: readonly EventType[] = [
  'tool.started', 'tool.ended', 'todo.updated', 'message', 'thinking', 'usage', 'error', 'turn.ended', 'provider.raw',
];
