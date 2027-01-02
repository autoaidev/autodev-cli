// ---------------------------------------------------------------------------
// AcpSession — a PROVIDER-AGNOSTIC persistent Agent Client Protocol process.
//
// This is the generalization of the grok-only GrokAcpSession (shipped 1.4.188)
// into a single client that can drive ANY agent that speaks ACP over stdio —
// grok (`grok agent … stdio`), opencode (`opencode acp`), and later copilot
// (`copilot --acp`) / claude (via a third-party adapter). One long-lived process
// per workspace root, fed turn-by-turn, kept alive between turns:
//
//   spawn once → `initialize` → `session/new` (or `session/load` to RESTORE a
//   prior session's context at (re)start) → per turn `session/prompt`, awaiting
//   the turn's completion, KEEPING THE PROCESS ALIVE between turns.
//
// Wire protocol (identical across grok + opencode; captured live against
// grok 1.0.13 and opencode 1.14.22):
//   - Framing: line-delimited JSON-RPC 2.0 (NOT LSP Content-Length).
//   - initialize  {protocolVersion:1, clientCapabilities:{}} ->
//                 {protocolVersion, agentCapabilities:{loadSession, sessionCapabilities:{resume,…}}}
//   - session/new {cwd, mcpServers:[]}  -> {sessionId, …}
//     (the agent STILL loads its OWN config MCP servers even with mcpServers:[],
//      so office/operate MCP keeps working — verified for grok AND opencode.)
//   - session/load {sessionId, cwd, mcpServers:[]} -> replays the conversation as
//     session/update notifications, then resolves — restores in-process context.
//   - session/prompt {sessionId, prompt:[{type:'text',text}]} ->
//                 {stopReason:'end_turn'|'cancelled'|…}  (resolves at turn end).
//   - session/update NOTIFICATIONS stream during a turn (agent_message_chunk,
//     agent_thought_chunk, tool_call, tool_call_update, …).
//   - session/cancel {sessionId} (notification) cancels the running turn; the
//     process STAYS ALIVE. A second session/prompt mid-turn is QUEUED (FIFO) by
//     the agent and run after the current turn — this is how a mid-run STEER
//     reaches the live process without exiting it.
//
// With EMPTY client capabilities the agent performs its OWN fs/terminal I/O
// (verified for grok + opencode) — so the client stays tiny. We still answer any
// agent→client request defensively (auto-allow permission) so nothing wedges.
//
// The ONLY provider-specific bits are captured in `AcpLaunchSpec`:
//   - buildArgs(model, extra): the argv after the binary
//     (grok: `agent --always-approve [-m M] --no-leader … stdio`;
//      opencode: `[-m M] acp`)
//   - decodeUpdate: how this provider's session/update maps to AcpUpdate
//     (grok reads the real tool name from `_meta['x.ai/tool']`; opencode uses the
//      standard ACP `title`) — defaults to the standard-ACP decoder below.
//   - narrationTitle: the label attached to narration hooks ('grok' / 'opencode').
//   - narrateReasoning: whether agent_thought_chunk is forwarded (default false —
//     keeps reasoning out of the office chat). When on, reasoning is emitted as its
//     OWN hook kind, `AgentThought` (event_type `thinking`), never mixed into the
//     assistant `Notification` narration.
//
// Cancel (harness, docs/HARNESS-API-PLAN.md §5.1): `cancelTurn()` sends
// session/cancel and waits for the turn to end; if it has not ended within
// `cancelGraceMs()` (30 s) it SIGKILLs the agent's process tree and restarts the
// session (session/load of the same id), so the next task gets a usable session.
//
// Bounds (G11): narration is force-flushed at 4 KB without a newline, and a single
// stdout line over `maxLineChars()` (8 MiB) is dropped with a `ProviderError`
// hook {code:'internal'} instead of growing the buffer forever.
// ---------------------------------------------------------------------------

import * as child_process from 'child_process';
import { killProcessTree } from '../../core/killProcessTree';
import { cancelBudget } from '../base/cancel';
import type { UsagePayload } from '../base/types';
import type { ProviderUsage } from '../base/ProviderUsage';
import { setLatestUsage } from '../base/usageRegistry';
import { formatSteerBatch } from '../../pendingSteers';
import { redactSecrets, redactThenTruncate } from '../../core/redactSecrets';
import { isProviderOutageText, stderrOutageLine } from '../../core/providerOutage';
import { childProcessEnv } from '../../core/childEnv';

/** Callbacks the host injects so hook emission + redaction stay in one place. */
export interface AcpHostHooks {
  /** Emit ONE hook event (host adds redaction + provider tagging). */
  emitHook(name: string, extra: Record<string, unknown>): void;
  /** Human log line. */
  log(msg: string): void;
}

export interface AcpTurnResult {
  clean: boolean;
  stopReason: string;
  error?: string;
  /** True when the turn ended clean but produced NO assistant text / tool calls
   *  (e.g. an unusable model). Lets the host surface a clear log instead of
   *  silently spinning. */
  emptyOutput?: boolean;
  /** The turn was ended by `cancelTurn()` escalating to a SIGKILL (the agent
   *  ignored session/cancel). stopReason is 'cancelled' either way. */
  forced?: boolean;
  /** Wall time of the turn, ms (set by runTurn). */
  durationMs?: number;
  /** The turn streamed assistant text or started a tool call (set by runTurn). */
  hadActivity?: boolean;
  /** stderr the agent wrote DURING this turn (raw, last ACP_STDERR_TAIL_CHARS at most; set by runTurn). */
  turnStderr?: string;
}

/** Rolling stderr tail kept per agent process (the newest output explains a failure). */
export const ACP_STDERR_TAIL_CHARS = 4000;

const PEM_OPEN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
/**
 * Where text resumes after an open key's body, or -1 while it continues. The
 * END line may be split across chunks, so a line holding anything but base64,
 * dashes and spaces also ends the key (from that chunk on, text is kept; with
 * tiny chunks the start of that line can be dropped, which fails closed).
 */
function pemResumeAt(chunk: string): number {
  const end = PEM_END.exec(chunk);
  if (end) { return end.index + end[0].length; }
  let start = 0;
  for (const line of chunk.split('\n')) {
    if (/[^A-Za-z0-9+/= \r-]/.test(line)) { return start; }
    start += line.length + 1;
  }
  return -1;
}

/** Ends the tail while a private key's END line has not arrived yet. */
export const STDERR_PEM_HELD = '-----REDACTED_PRIVATE_KEY (incomplete)-----';

/**
 * Append `chunk` to a rolling tail, keeping the last `max` chars. PURE.
 * Secrets are redacted BEFORE the cut, on every chunk: a key longer than
 * `max` would otherwise lose its BEGIN line to the cut and its body lines
 * would no longer match the PEM pattern. While a key is open (BEGIN seen, no
 * END yet) its body is dropped chunk by chunk.
 */
export function appendStderrTail(tail: string, chunk: string, max: number = ACP_STDERR_TAIL_CHARS): string {
  let next: string;
  if (tail.endsWith(STDERR_PEM_HELD)) {
    const resume = pemResumeAt(chunk);
    if (resume < 0) { return tail; }
    next = tail.slice(0, -STDERR_PEM_HELD.length) + '-----REDACTED_PRIVATE_KEY-----' + chunk.slice(resume);
  } else {
    next = tail + chunk;
  }
  next = redactSecrets(next);
  // Complete blocks are gone now. A BEGIN left over has no END yet.
  const open = PEM_OPEN.exec(next);
  if (open) { next = next.slice(0, open.index) + STDERR_PEM_HELD; }
  return next.length > max ? next.slice(next.length - max) : next;
}

/**
 * The StopFailure payload for a failed turn: the stop reason, the error (at
 * most 500 chars) and the stderr tail (at most 800 chars, newest end). Both are
 * redacted BEFORE they are cut, so a cut can never split a secret past the
 * redaction patterns. A sign-in failure keeps `error: 'reauth_required'`.
 * When `turnStderr` is given (the stderr written during THIS turn), it is kept
 * as `turn_stderr` (same limits; '' when the turn wrote none), so the loop can
 * classify the failure without an older turn's stderr. PURE.
 */
export function acpStopFailurePayload(res: AcpTurnResult, stderrTail: string, signedOut: boolean, turnStderr?: string): Record<string, unknown> {
  const out: Record<string, unknown> = { exit_code: 1, stop_reason: res.stopReason };
  if (signedOut) { out['error'] = 'reauth_required'; }
  else if (res.error) { out['error'] = redactThenTruncate(res.error, 500); }
  const tail = redactThenTruncate((stderrTail || '').trim(), 800, 'tail');
  if (tail) { out['stderr_tail'] = tail; }
  if (turnStderr !== undefined) { out['turn_stderr'] = redactThenTruncate(turnStderr.trim(), 800, 'tail'); }
  return out;
}

/**
 * The error of a FAILED turn, with the provider-outage line from this turn's
 * stderr appended when the error itself does not show one. grok retries an xAI
 * 503 silently inside the turn and only logs it on stderr, so the turn ends as
 * `turn watchdog: idle/stalled` and nothing else would tell the loop it was an
 * outage. Unchanged when stderr has no such line. PURE.
 */
export function acpErrorWithStderrOutage(res: AcpTurnResult): string | undefined {
  const line = stderrOutageLine(res.turnStderr);
  if (!line) { return res.error; }
  if (res.error && isProviderOutageText(res.error)) { return res.error; }
  // No error text: the provider's stdout line already says "turn ended <reason>".
  return res.error ? `${res.error} — provider error on stderr: ${line}` : `provider error on stderr: ${line}`;
}

/** A decoded session/update notification (pure; unit-tested). */
export type AcpUpdate =
  | { kind: 'assistant'; text: string }
  | { kind: 'reasoning'; text: string }
  | { kind: 'tool_call'; id: string; name: string; input: unknown }
  | { kind: 'tool_result'; id: string; outputText: string; status: string; errorText?: string; errorCode?: string }
  | { kind: 'usage'; raw: unknown }
  | { kind: 'other' };

/** Provider-specific launch + decode configuration. */
export interface AcpLaunchSpec {
  /** Build the argv (after the binary) for `spawn`. */
  buildArgs(model: string | undefined, extraArgs: string[]): string[];
  /** Decode a raw JSON-RPC session/update into an AcpUpdate. Defaults to the
   *  standard-ACP decoder (`decodeAcpUpdateStandard`). */
  decodeUpdate?: (msg: unknown) => AcpUpdate;
  /** Title attached to narration (Notification) hooks. */
  narrationTitle: string;
  /** Forward agent_thought_chunk (default false). Emitted as the separate
   *  `AgentThought` hook kind, never as `Notification`. The env switch
   *  AUTODEV_ACP_THOUGHTS=1 turns it on for every spec (harness `include=thinking`). */
  narrateReasoning?: boolean;
  /** Provider usage extractor. When set, a decoded `usage_update` notification is
   *  packed into the compact {@link UsagePayload} (via this provider's context
   *  limit) and surfaced as the session's latest usage for the start/ACP hook
   *  forwarder. OMIT it to leave this agent without usage (e.g. grok yields none
   *  → no usage frame is ever emitted). PURE — the extractor guards every field. */
  usage?: ProviderUsage;
  /** This agent requires an explicit `authenticate` before session/new|load
   *  (grok ≥1.0.41 does: `initialize` advertises `authMethods` and session/new
   *  otherwise fails "Authentication required: no auth method id provided").
   *  When true AND the agent advertises auth methods but none is usable
   *  headlessly, startup throws a clear reauth error instead of hanging on an
   *  interactive sign-in. Agents that don't gate on auth (opencode) leave it
   *  false; the authenticate call is still made when a non-interactive method is
   *  advertised, and skipped entirely when none is. */
  authRequired?: boolean;
  /** Does this turn error mean the agent is signed out? (StopFailure then says so.) */
  isAuthFailure?: (text: string) => boolean;
}

/**
 * STANDARD-ACP decoder (opencode, and the generic default). Handles the ACP-spec
 * session/update shapes:
 *   agent_message_chunk {content:{type:'text',text}}       -> assistant
 *   agent_thought_chunk {content:{type:'text',text}}       -> reasoning
 *   tool_call           {toolCallId,title,rawInput}        -> tool_call (name=title)
 *   tool_call_update    {toolCallId,status,content|rawOutput} -> tool_result
 * Anything else (available_commands_update, usage_update, plan, …) -> other. PURE.
 */
export function decodeAcpUpdateStandard(msg: unknown): AcpUpdate {
  const m = msg as { method?: string; params?: { update?: Record<string, unknown> } };
  if (!m || m.method !== 'session/update' || !m.params || !m.params.update) { return { kind: 'other' }; }
  const u = m.params.update as Record<string, unknown>;
  const su = u['sessionUpdate'];
  if (su === 'agent_message_chunk') {
    const content = u['content'] as { type?: string; text?: string } | undefined;
    if (content && content.type === 'text' && typeof content.text === 'string') {
      return { kind: 'assistant', text: content.text };
    }
    return { kind: 'other' };
  }
  if (su === 'agent_thought_chunk') {
    const content = u['content'] as { type?: string; text?: string } | undefined;
    if (content && content.type === 'text' && typeof content.text === 'string') {
      return { kind: 'reasoning', text: content.text };
    }
    return { kind: 'other' };
  }
  if (su === 'tool_call') {
    const id = String(u['toolCallId'] ?? '');
    // Standard ACP puts a human title on the tool call; some agents also carry a
    // machine tool id under _meta — prefer an explicit name, fall back to title.
    const meta = u['_meta'] as Record<string, unknown> | undefined;
    const metaName = _metaToolName(meta);
    const name = String(metaName || u['title'] || u['kind'] || '').trim();
    return { kind: 'tool_call', id, name, input: u['rawInput'] };
  }
  if (su === 'tool_call_update') {
    const status = String(u['status'] ?? '');
    // Only TERMINAL statuses close a tool call; in_progress/pending are interim.
    if (status !== 'completed' && status !== 'failed' && status !== 'cancelled') { return { kind: 'other' }; }
    const id = String(u['toolCallId'] ?? '');
    if (status === 'failed') {
      const e = extractToolError(u);
      return { kind: 'tool_result', id, status, outputText: extractToolOutput(u), errorText: e.text, errorCode: e.code };
    }
    return { kind: 'tool_result', id, status, outputText: extractToolOutput(u) };
  }
  if (su === 'usage_update') {
    // Surface the raw token block for the host to pack with its provider context
    // limit. Prefer a nested `usage`/`tokens` object; fall back to the whole
    // update (the extractor guards every field either way).
    const inner = u['usage'] ?? u['tokens'];
    const raw = (inner && typeof inner === 'object') ? inner : u;
    return { kind: 'usage', raw };
  }
  return { kind: 'other' };
}

/** Pull a machine tool name out of a provider `_meta` blob if present. PURE. */
function _metaToolName(meta: Record<string, unknown> | undefined): string {
  if (!meta || typeof meta !== 'object') { return ''; }
  // grok: _meta['x.ai/tool'].name ; opencode: _meta['opencode']?.tool (defensive)
  const xai = meta['x.ai/tool'] as { name?: string } | undefined;
  if (xai?.name) { return String(xai.name); }
  const oc = meta['opencode'] as { tool?: string; toolID?: string } | undefined;
  if (oc?.tool || oc?.toolID) { return String(oc.tool || oc.toolID); }
  return '';
}

/** Best-effort flatten of a tool_call_update's output into a short string. PURE. */
export function extractToolOutput(u: Record<string, unknown>): string {
  const raw = u['rawOutput'];
  if (typeof raw === 'string') { return raw; }
  if (raw && typeof raw === 'object') { try { return JSON.stringify(raw); } catch { /* ignore */ } }
  const content = u['content'];
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const c of content) {
      const cc = c as { type?: string; text?: string; newText?: string; content?: { text?: string } };
      if (cc?.type === 'text' && typeof cc.text === 'string') { parts.push(cc.text); }
      else if (cc?.type === 'diff' && typeof cc.newText === 'string') { parts.push(cc.newText); }
      else if (cc?.content && typeof cc.content.text === 'string') { parts.push(cc.content.text); }
    }
    if (parts.length) { return parts.join('\n'); }
  }
  return '';
}

/**
 * The error of a FAILED tool_call_update: its text and the provider's error
 * code. PURE.
 *   text — the update's content text; else a string rawOutput; else the first
 *          string value of an object rawOutput (grok's tagged variant, e.g.
 *          `{type:'SearchReplace', MultipleMatchesFound:'The string to replace
 *          was found multiple times…'}`), or its `error` / `message`.
 *   code — an explicit `code` / `error_code` on rawOutput, else grok's variant
 *          key (the rawOutput key that is not `type`, e.g. `MultipleMatchesFound`).
 * Either is '' when the update does not carry it.
 */
export function extractToolError(u: Record<string, unknown>): { text: string; code: string } {
  let text = '';
  let code = '';
  const content = u['content'];
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const c of content) {
      const cc = c as { type?: string; text?: string; content?: { text?: string } };
      if (cc?.type === 'text' && typeof cc.text === 'string') { parts.push(cc.text); }
      else if (cc?.content && typeof cc.content.text === 'string') { parts.push(cc.content.text); }
    }
    text = parts.join('\n').trim();
  }
  const raw = u['rawOutput'];
  if (typeof raw === 'string') {
    if (!text) { text = raw.trim(); }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const r = raw as Record<string, unknown>;
    for (const k of ['code', 'error_code', 'errorCode']) {
      if (typeof r[k] === 'string' && (r[k] as string).trim()) { code = (r[k] as string).trim(); break; }
    }
    for (const [k, v] of Object.entries(r)) {
      if (k === 'type' || k === 'code' || k === 'error_code' || k === 'errorCode') { continue; }
      if (!code && /^[A-Z][A-Za-z0-9]*$/.test(k)) { code = k; }
      if (!text && typeof v === 'string' && v.trim()) { text = v.trim(); }
      if (code && text) { break; }
    }
    if (!text) {
      for (const k of ['error', 'message']) {
        const v = r[k];
        if (typeof v === 'string' && v.trim()) { text = v.trim(); break; }
        if (v && typeof v === 'object' && typeof (v as Record<string, unknown>)['message'] === 'string') {
          text = String((v as Record<string, unknown>)['message']).trim(); break;
        }
      }
    }
  }
  return { text, code };
}

/**
 * A short, provider-neutral kind for a tool error, so an agent or a person can
 * tell the common edit failures apart without reading the text. PURE.
 *   multiple_matches — the old text matched more than once
 *   not_found        — the old text / file / path was not found
 *   invalid_input    — the arguments were rejected (e.g. old and new text equal)
 *   permission_denied, timeout — when the code or text says so
 * '' when none applies.
 */
export function toolErrorKind(code: string, text: string): string {
  const c = String(code || '').toLowerCase();
  const t = String(text || '').toLowerCase();
  if (/multiple ?match|multiplematch|found multiple times|more than once|ambiguous/.test(c) || /found multiple times|more than once|multiple matches|matches \d+ times/.test(t)) { return 'multiple_matches'; }
  if (/notfound|not_found|nomatch|no_match/.test(c) || /not found|could not find|couldn't find|no such file|does not exist|did not match|no match/.test(t)) { return 'not_found'; }
  if (/permission|denied|forbidden/.test(c) || /permission denied|eacces|eperm|not permitted/.test(t)) { return 'permission_denied'; }
  if (/timeout|timedout/.test(c) || /timed out|timeout/.test(t)) { return 'timeout'; }
  if (/invalid/.test(c) || /invalid|are the same|must be different/.test(t)) { return 'invalid_input'; }
  return '';
}

/**
 * Classify a session/prompt RESULT into clean-vs-error for the exit file. PURE.
 * - end_turn / max_tokens / max_turn_requests → clean (exit 0)
 * - cancelled → clean (an intentional interrupt, not a failure)
 * - a JSON-RPC error, or any other stopReason → error (exit 1)
 */
export function classifyAcpResult(result: { result?: { stopReason?: string }; error?: { message?: string } }): AcpTurnResult {
  if (result.error) { return { clean: false, stopReason: 'error', error: String(result.error.message || 'jsonrpc error') }; }
  const sr = String(result.result?.stopReason ?? '');
  const CLEAN = new Set(['end_turn', 'max_tokens', 'max_turn_requests', 'cancelled']);
  return { clean: CLEAN.has(sr), stopReason: sr || 'unknown' };
}

interface PendingRpc { resolve: (msg: { result?: Record<string, unknown>; error?: { message?: string } }) => void; timer?: ReturnType<typeof setTimeout>; }

/**
 * One persistent ACP process for a workspace root. Not a singleton — the host
 * keeps a Map<root, AcpSession> and reuses it. Provider behaviour is injected via
 * the `spec`.
 */
export class AcpSession {
  protected readonly root: string;
  protected readonly model: string | undefined;
  protected readonly bin: string;
  protected readonly hooks: AcpHostHooks;
  protected readonly extraArgs: string[];
  protected readonly spec: AcpLaunchSpec;
  /** Extra env vars merged into the child's environment (e.g. OPENCODE_CONFIG). */
  protected readonly extraEnv: Record<string, string>;
  private readonly _decode: (msg: unknown) => AcpUpdate;
  /** LEADER attach-without-load (Layer B, 1.4.193): when true and a candidate
   *  session id is known, adopt it DIRECTLY at (re)start — no session/load, no
   *  history replay — because a live keepalive client holds the session warm in
   *  the leader's memory. Default false ⇒ the pre-1.4.193 session/load path is
   *  used byte-for-byte (zero behaviour change when leader mode is off). */
  private readonly _attachWithoutLoad: boolean;
  /** ACP session/new|load `mcpServers` (see constructor). */
  private readonly _mcpServers: unknown[];

  private child: child_process.ChildProcess | null = null;
  /** Children whose exit/error already tore the session down (error+exit both fire). */
  private readonly _finalized = new WeakSet<child_process.ChildProcess>();
  private buf = '';
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private _sessionId: string | undefined;
  private _wantSessionId: string | undefined; // id to session/load on (re)start
  private _ready: Promise<void> | null = null;
  private _busy = false;
  /** The current turn's primary session/prompt has not resolved yet. A tracked steer
   *  arriving now is HELD here (not sent) and sent the moment that prompt ends — the
   *  same point the agent would have started it anyway — so it can still be
   *  withdrawn (e.g. the model already read the message through check_messages). */
  private _primaryPending = false;
  /** cancel() was called during the current turn: steers held behind it must NOT be
   *  sent when its prompt ends — Stop has to really stop. They stay in the durable
   *  queue (resolved 'not-sent') and go out at the next real turn. */
  private _turnCancelRequested = false;
  /** Held steers. `items` = the separate messages the entry carries (a drained batch
   *  carries several); `_flushHeld` sends them all as ONE prompt. */
  private _held: Array<{ text: string; key?: string; items: string[]; resolve: (r: AcpTurnResult) => void }> = [];
  private _startCount = 0;
  private earlyStderr = '';
  /** The LAST ACP_STDERR_TAIL_CHARS of this process's stderr (not the first 4 KB: the newest output explains a failure). */
  private _stderrTail = '';
  /** Total stderr chars seen from this process (marks a turn's own stderr in the tail). */
  private _stderrTotal = 0;
  /** True WHILE session/load is replaying prior history — every session/update
   *  during the replay is dropped (emits ZERO hooks) so a (re)start never
   *  re-spams historical narration + tool_calls to the office feed (Layer A.1). */
  private _loading = false;

  /** The active PRIMARY turn's stdout sink (assistant text). Null between turns. */
  private _sink: ((text: string) => void) | null = null;
  /** Tool-call names by id, so a tool_result can carry the originating name. */
  private readonly _toolNames = new Map<string, string>();
  /** Accumulates assistant chunks so Notification hooks are line-granular.
   *  Force-flushed at NARRATION_FLUSH_CHARS (G11) so it can never grow unbounded. */
  private _narrationBuf = '';
  /** Same for reasoning (agent_thought_chunk) → `AgentThought` hooks. Separate
   *  from `_narrationBuf` so thoughts and assistant text are never interleaved. */
  private _thoughtBuf = '';
  /** True while discarding the rest of an over-long stdout line (G11). */
  private _droppingLine = false;
  /** Chars discarded so far for the line being dropped. */
  private _droppedChars = 0;
  /** Set by cancelTurn() when it had to SIGKILL the agent; read at the end of the
   *  interrupted runTurn so the turn reports 'cancelled' (not a crash). Reset at
   *  the start of every runTurn. */
  private _cancelKilled = false;
  /** The current tool activity label (set on tool_call, cleared on result). */
  private _activity: string | undefined;
  /** Did the active turn produce ANY assistant text or tool call? (empty-turn guard) */
  private _turnHadOutput = false;
  /** Latest token/context snapshot decoded from a `usage_update` notification and
   *  packed with `spec.usage`. Undefined until the agent emits one (and always
   *  undefined for a provider with no `spec.usage`, e.g. grok). Also mirrored into
   *  the shared usage registry so the start/ACP hook forwarder can attach it. */
  private _lastUsage: UsagePayload | undefined;
  /** Timestamp (ms) of the LAST agent activity this turn — bumped on every
   *  session/update (tool_call, tool_call_update, message/thought chunk, plan).
   *  The activity-based watchdog (runTurn) reads this: a turn that keeps producing
   *  activity is healthy no matter how long it runs; only TOTAL SILENCE for the
   *  idle window is a stall. */
  private _lastActivityAt = 0;
  /** True when the session was just session/load-RESTORED and its first turn has
   *  not yet produced any activity — armed in _startup, cleared on the first real
   *  _onUpdate. runTurn uses it to apply the short resume-first-activity deadline. */
  private _resumeNeedsVerify = false;
  /** ALL outstanding session/prompt promises — the primary turn AND any steered
   *  (queued) continuation prompts. The turn is not "done" until this drains, so
   *  the loop keeps the agent WORKING through steers instead of going idle while
   *  the agent runs an untracked queued turn (Bug A). */
  private readonly _inflight = new Set<Promise<{ result?: Record<string, unknown>; error?: { message?: string } }>>();
  /** Idle watchdog for prompts in flight OUTSIDE a runTurn (a steer / durable
   *  steer delivered at a turn boundary). Prompts carry no request timeout, so
   *  without this a hung steer would keep isBusy() true forever. Armed by
   *  `_promptRequest`, a no-op while runTurn's own watchdog is active. */
  private _bgWatchdog: NodeJS.Timeout | undefined;
  /** Generation of the primary turn: bumped at every runTurn start. A turn only
   *  resets the shared busy/sink state when it is still the current one, and a
   *  cancel only escalates (SIGKILL) against the turn it was started for. */
  private _turnGen = 0;

  constructor(opts: {
    root: string; model?: string; bin: string; hooks: AcpHostHooks;
    spec: AcpLaunchSpec; initialSessionId?: string; extraArgs?: string[];
    extraEnv?: Record<string, string>; attachWithoutLoad?: boolean;
    /** ACP `mcpServers` for session/new + session/load (default []). A
     *  session/new the agent rejects WITH servers is retried once without. */
    mcpServers?: unknown[];
  }) {
    this.root = opts.root;
    this.model = opts.model;
    this.bin = opts.bin;
    this.hooks = opts.hooks;
    this.spec = opts.spec;
    this._decode = opts.spec.decodeUpdate ?? decodeAcpUpdateStandard;
    this._wantSessionId = opts.initialSessionId;
    this.extraArgs = opts.extraArgs ?? [];
    this.extraEnv = opts.extraEnv ?? {};
    this._attachWithoutLoad = opts.attachWithoutLoad ?? false;
    this._mcpServers = Array.isArray(opts.mcpServers) ? opts.mcpServers : [];
  }

  /** ACTIVITY-BASED watchdog IDLE window (ms). The per-turn watchdog is RESET on
   *  ANY agent session/update this turn (tool_call, tool_call_update, agent_message
   *  /thought chunk, plan updates — see `_bumpActivity`), so a legitimately LONG,
   *  actively-WORKING turn (e.g. a QA pass firing dozens of search_replace/read_file
   *  tool calls) runs as long as it keeps making progress. Only a TRUE STALL — no
   *  activity at all for this whole window — cancels + reconnects.
   *
   *  This replaces the old TOTAL-runtime cap (1.4.194 and earlier), which wrongly
   *  killed active long turns ("timing out too early, the agent is working").
   *
   *  Env, first set wins: AUTODEV_ACP_IDLE_MS (preferred), else the legacy per-turn
   *  caps AUTODEV_ACP_MAX_RUN_MS / GROK_MAX_RUN_MS (now REINTERPRETED as the idle
   *  window — back-compat: a value that used to be a runtime cap is still a safe,
   *  strictly-more-permissive idle window), else 15 minutes. A 0/negative value
   *  disables the idle guard.
   *
   *  Default 15 min: observed real stalls (grok `waiting_for_model` hang with no
   *  output) were ~2.5 min, so 15 minutes of TOTAL SILENCE is unambiguously a hang
   *  and never a working turn, while still bounding a genuine wedge. */
  static idleMs(): number {
    const raw = process.env['AUTODEV_ACP_IDLE_MS'] ?? process.env['AUTODEV_ACP_MAX_RUN_MS'] ?? process.env['GROK_MAX_RUN_MS'] ?? '';
    const n = Number.parseInt(String(raw), 10);
    if (Number.isFinite(n) && n > 0) { return n; }
    if (Number.isFinite(n) && n <= 0 && String(raw).trim() !== '') { return 2147483647; } // disabled
    return 15 * 60 * 1000;
  }

  /** Absolute per-turn CEILING (ms) — a hard stop regardless of activity, as a last
   *  resort. OFF by default (0): the idle window above is the real guard, so a
   *  productive turn is NEVER killed on wall-clock alone. Set AUTODEV_ACP_ABS_MAX_MS
   *  to a large value (e.g. hours) only if a hard cap is genuinely wanted. */
  static absMaxMs(): number {
    const raw = process.env['AUTODEV_ACP_ABS_MAX_MS'] ?? '';
    const n = Number.parseInt(String(raw), 10);
    if (Number.isFinite(n) && n > 0) { return n; }
    return 0; // disabled — idle timeout is the guard
  }

  /** @deprecated back-compat shim — the watchdog is now activity-based (idle
   *  timeout). Returns the idle window so any external caller keeps working. */
  static maxRunMs(): number { return AcpSession.idleMs(); }

  /** FIRST-ACTIVITY deadline (ms) for the first turn on a freshly session/load-
   *  RESTORED session. Grok sometimes hangs in `waiting_for_model` right after a
   *  session/load (resume) and produces NO activity at all — a true stall that the
   *  15-min idle watchdog would only catch after 15 min. So the first turn after a
   *  resume gets this MUCH shorter deadline: if it has produced ZERO activity by
   *  then, treat the resume as poisoned, drop it, and recover with a fresh
   *  session/new. Only the FIRST post-resume turn is subject to it; once any
   *  activity lands the session is proven healthy and the normal idle watchdog
   *  takes over. 0/negative disables it. Default 90s. */
  static resumeFirstActivityMs(): number {
    const raw = process.env['AUTODEV_ACP_RESUME_FIRST_ACTIVITY_MS'] ?? '';
    const n = Number.parseInt(String(raw), 10);
    if (Number.isFinite(n) && n > 0) { return n; }
    if (Number.isFinite(n) && n <= 0 && String(raw).trim() !== '') { return 0; } // disabled
    return 90 * 1000;
  }

  /** Timeout for a control/handshake `_request` (initialize/authenticate/session/
   *  load/new/list). A wedged live child must not strand the request (and, for
   *  session/load, `_loading=true` → dead hooks). `0`/negative disables it. */
  static requestTimeoutMs(): number {
    const raw = process.env['AUTODEV_ACP_REQUEST_TIMEOUT_MS'] ?? '';
    const n = Number.parseInt(String(raw), 10);
    if (Number.isFinite(n) && n > 0) { return n; }
    if (Number.isFinite(n) && n <= 0 && String(raw).trim() !== '') { return 0; } // disabled
    return 120 * 1000;
  }

  /** PURE watchdog verdict, extracted so the activity-reset logic is unit-testable
   *  deterministically without real timers. Cancels iff there has been NO agent
   *  activity for the whole idle window (a true stall), OR — when an absolute
   *  ceiling is enabled — the turn has run past it. */
  static watchdogVerdict(p: {
    now: number; lastActivityAt: number; turnStart: number; idleMs: number; absMs: number;
  }): { cancel: boolean; reason: string } {
    if (p.idleMs > 0) {
      const idleFor = p.now - p.lastActivityAt;
      if (idleFor >= p.idleMs) {
        return { cancel: true, reason: `idle/stalled — no agent activity for ${Math.round(idleFor / 1000)}s (idle window ${Math.round(p.idleMs / 1000)}s)` };
      }
    }
    if (p.absMs > 0) {
      const ranFor = p.now - p.turnStart;
      if (ranFor >= p.absMs) {
        return { cancel: true, reason: `absolute ceiling ${Math.round(p.absMs / 1000)}s exceeded (ran ${Math.round(ranFor / 1000)}s)` };
      }
    }
    return { cancel: false, reason: '' };
  }

  /** Reset the watchdog: record that the agent just made progress. Called on every
   *  session/update (past the loading-replay guard). */
  private _bumpActivity(): void { this._lastActivityAt = Date.now(); }

  /** Grace window (ms) to wait for a TRAILING agent_message_chunk after a clean
   *  end_turn before declaring the turn empty. gpt-oss:20b (and some slow local
   *  models) can emit their FINAL chunk a beat after end_turn resolves; without
   *  this grace the loop reads _turnHadOutput===false and flags a spuriously-empty
   *  turn. Bounded + only consumed when a clean turn has produced nothing yet, so
   *  it never adds latency to a normal turn. Env: AUTODEV_ACP_TRAILING_CHUNK_MS
   *  (0/negative disables the grace). Default 600ms. */
  /** Wait this long after a FAILED turn for late stderr before reporting it (ms). */
  static stderrGraceMs(): number { return 100; }

  static trailingChunkGraceMs(): number {
    const raw = process.env['AUTODEV_ACP_TRAILING_CHUNK_MS'] ?? '';
    const n = Number.parseInt(String(raw), 10);
    if (Number.isFinite(n) && n > 0) { return n; }
    if (Number.isFinite(n) && n <= 0 && String(raw).trim() !== '') { return 0; } // disabled
    return 600;
  }

  /** Narration / thought buffers are force-flushed at this many chars even
   *  without a newline (G11, plan §6). */
  static readonly NARRATION_FLUSH_CHARS = 4096;

  /** Max chars of ONE stdout line (JSON-RPC message). Longer lines are dropped
   *  with a ProviderError{code:'internal'} hook instead of buffering forever (G11).
   *  Env AUTODEV_ACP_MAX_LINE_CHARS; default 8 MiB. */
  static maxLineChars(): number {
    const n = Number.parseInt(String(process.env['AUTODEV_ACP_MAX_LINE_CHARS'] ?? ''), 10);
    return Number.isFinite(n) && n > 0 ? n : 8 * 1024 * 1024;
  }

  /** How long cancelTurn() waits after session/cancel for the turn to end before
   *  it SIGKILLs the agent and restarts the session. Env AUTODEV_ACP_CANCEL_GRACE_MS
   *  (0 = escalate immediately); default 30 s (grok's urgent-cancel pattern). */
  static cancelGraceMs(): number {
    const raw = String(process.env['AUTODEV_ACP_CANCEL_GRACE_MS'] ?? '').trim();
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n >= 0 && raw !== '') { return n; }
    return 30 * 1000;
  }

  /** Global opt-in for reasoning (`AgentThought`) hooks: AUTODEV_ACP_THOUGHTS=1|true|on|yes. */
  static thoughtsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return /^(1|true|on|yes)$/i.test(String(env['AUTODEV_ACP_THOUGHTS'] ?? '').trim());
  }

  get pid(): number | undefined { return this.child?.pid; }
  get sessionId(): string | undefined { return this._sessionId; }
  get activity(): string | undefined { return this._activity; }
  /** Latest usage snapshot surfaced by the agent this session, or undefined when
   *  none has been seen (always undefined for a provider with no `spec.usage`). */
  get usage(): UsagePayload | undefined { return this._lastUsage; }
  /** Busy while the primary turn is running OR any steered/queued prompt is still
   *  in-flight — so the loop never treats the agent as idle mid-queue (Bug A). */
  isBusy(): boolean { return this._busy || this._inflight.size > 0; }
  isAlive(): boolean { return !!this.child && this.child.exitCode === null && !this.child.killed; }
  /** Alive, starting up, or not started yet — i.e. NOT a session whose process
   *  has died. A host must reuse such a session instead of building a second one
   *  (a second one spawns a second process and orphans the first). */
  isUsable(): boolean { return this.isAlive() || this._ready !== null || this._startCount === 0; }

  /** Spawn + initialize + session/new|load, once. Respawns transparently if dead. */
  async ensureReady(): Promise<void> {
    if (this.isAlive() && this._sessionId) { return; }
    if (this._ready) { return this._ready; }
    this._ready = this._startup().catch((err) => { this._ready = null; throw err; });
    return this._ready;
  }

  private async _startup(): Promise<void> {
    this._spawnChild();
    const init = await this._request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    await this._authenticate(init);
    const want = this._wantSessionId;
    if (want && this._attachWithoutLoad) {
      // Layer B (1.4.193): a live keepalive client holds this session warm in the
      // leader's memory, so ATTACH DIRECTLY — set the id, NO session/load, NO replay.
      // Verify / rediscover via session/list (the persisted id may be stale while a
      // cwd-matching live session exists); optimistic otherwise — a truly-dead id
      // fails the first prompt and the host runs its leader poison-escape.
      const chosen = await this._rediscoverLiveSession(want);
      this._sessionId = chosen;
      this.hooks.log(`ACP: attached to live leader session ${chosen.slice(0, 8)}… (no session/load) — context warm`);
    } else if (want) {
      // Layer A.1: suppress hook emission for the whole session/load replay so a
      // reload restores context QUIETLY (no re-spammed historical narration/tools).
      this._loading = true;
      try {
        const r = await this._request('session/load', { sessionId: want, cwd: this.root, mcpServers: this._mcpServers });
        if (!r.error) {
          this._sessionId = want;
          // A restored session's FIRST turn gets the short resume-first-activity
          // deadline (grok can hang in waiting_for_model after a session/load).
          this._resumeNeedsVerify = true;
          this.hooks.log(`ACP: restored session ${want.slice(0, 8)}… (session/load, quiet) — context intact`);
        }
      } catch (err) {
        this.hooks.log(`ACP: session/load ${want.slice(0, 8)}… failed (${(err as Error)?.message ?? err}); starting fresh`);
      } finally {
        this._loading = false;
        this._narrationBuf = '';   // drop any partial replayed narration
        this._thoughtBuf = '';
        this._toolNames.clear();   // drop replayed open tool ids (never emitted)
      }
    }
    if (!this._sessionId) {
      let sn = await this._request('session/new', { cwd: this.root, mcpServers: this._mcpServers });
      if (sn.error && this._mcpServers.length > 0) {
        this.hooks.log(`ACP: session/new rejected the ${this._mcpServers.length} extra MCP server(s) (${sn.error.message ?? 'error'}) — retrying without them`);
        sn = await this._request('session/new', { cwd: this.root, mcpServers: [] });
      }
      const sid = (sn.result as { sessionId?: string } | undefined)?.sessionId;
      if (!sid) {
        const em = sn.error?.message ? ` (${sn.error.message})` : '';
        throw new Error(`session/new returned no sessionId${em}`);
      }
      this._sessionId = sid;
      this.hooks.log(`ACP: new persistent session ${sid.slice(0, 8)}…`);
    }
    this._wantSessionId = this._sessionId;
    this.hooks.emitHook('SessionStart', { source: this._startCount > 1 ? 'resume' : 'startup' });
  }

  /**
   * Headless ACP authentication. grok ≥1.0.41 advertises `authMethods` from
   * `initialize` and REQUIRES `authenticate({ methodId, _meta:{headless:true} })`
   * before session/new|load — otherwise session/new fails with
   * "Authentication required: no auth method id provided". We pick a
   * NON-INTERACTIVE method so this never opens a browser and hangs:
   *   1. an API-key method (`xai.api_key` / `*api_key*`) when XAI_API_KEY or
   *      GROK_API_KEY is set,
   *   2. else a cached-token method (`cached_token` / `*cached*`, present once the
   *      user has logged in via `grok login`),
   *   3. else, when the agent gates on auth (`spec.authRequired`) and only an
   *      interactive method (e.g. `grok.com` sign-in) is offered, throw a clear
   *      reauth error instead of hanging. `_meta.headless:true` keeps the chosen
   *      method non-interactive. Agents that advertise NO auth methods (opencode)
   *      skip this entirely, so this is safe for every AcpSession consumer.
   */
  private async _authenticate(
    init: { result?: Record<string, unknown>; error?: { message?: string } },
  ): Promise<void> {
    const methods = ((init?.result?.['authMethods'] as Array<{ id?: string }> | undefined) ?? [])
      .map((m) => m?.id)
      .filter((id): id is string => typeof id === 'string');
    if (methods.length === 0) { return; }   // nothing to authenticate (e.g. opencode)
    const hasKey = !!(process.env['XAI_API_KEY'] || process.env['GROK_API_KEY']);
    const methodId =
      (hasKey ? methods.find((m) => m.includes('api_key')) : undefined)
      ?? methods.find((m) => m === 'cached_token' || m.includes('cached'))
      ?? (hasKey ? methods.find((m) => m.includes('api_key')) : undefined);
    if (!methodId) {
      if (this.spec.authRequired) {
        throw new Error(
          `ACP: no non-interactive auth method available (advertised: ${methods.join(', ')}). `
          + 'Set XAI_API_KEY, or run `grok login` so a cached token is offered.',
        );
      }
      return;   // non-gating agent offering only interactive methods — best-effort skip
    }
    const r = await this._request('authenticate', { methodId, _meta: { headless: true } });
    if (r.error) {
      throw new Error(`ACP: authenticate(${methodId}) failed: ${r.error.message ?? 'unknown error'}`);
    }
    this.hooks.log(`ACP: authenticated via ${methodId}`);
  }

  /** True when this session is in LEADER attach-without-load mode. */
  get attachMode(): boolean { return this._attachWithoutLoad; }

  /**
   * Does a JSON-RPC error message look like the leader rejecting our attach id
   * (session evicted / never existed on this leader)? Used by the host to trigger
   * the leader poison-escape. PURE.
   */
  static isUnknownSessionError(msg: string | undefined): boolean {
    return /unknown session id|no such session|session not found|invalid session|unknown session/i.test(String(msg ?? ''));
  }

  /**
   * Best-effort: confirm `want` is a live session on the leader (session/list), or
   * rediscover the session for this cwd if the persisted id is stale. Returns the
   * id to attach to (falls back to `want` when session/list is unavailable). PURE
   * of side effects beyond the one JSON-RPC read.
   */
  private async _rediscoverLiveSession(want: string): Promise<string> {
    try {
      const r = await this._request('session/list', {});
      const sessions = (r.result as { sessions?: Array<{ sessionId?: string; cwd?: string }> } | undefined)?.sessions;
      if (Array.isArray(sessions) && sessions.length) {
        if (sessions.some((s) => s?.sessionId === want)) { return want; }
        const cwdMatch = sessions.find((s) => s?.cwd === this.root && s?.sessionId);
        if (cwdMatch?.sessionId) {
          this.hooks.log(`ACP: persisted id stale; rediscovered cwd session ${cwdMatch.sessionId.slice(0, 8)}… via session/list`);
          return cwdMatch.sessionId;
        }
      }
    } catch { /* session/list unsupported → optimistic attach */ }
    return want;
  }

  private _spawnChild(): void {
    this._startCount++;
    const args = this.spec.buildArgs(this.model, this.extraArgs);
    const child = child_process.spawn(this.bin, args, {
      cwd: this.root,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childProcessEnv(process.env, { TERM: process.env['TERM'] || 'xterm-256color', ...this.extraEnv }),
    });
    this.child = child;
    this.buf = '';
    this._droppingLine = false;
    this._droppedChars = 0;
    this.earlyStderr = '';
    this._stderrTail = '';
    this._stderrTotal = 0;
    child.stdout?.setEncoding('utf8');
    child.stdin?.on('error', () => { /* EPIPE after a failed spawn — teardown is the 'error'/'exit' handler */ });
    child.stdout?.on('data', (chunk: string) => this._onStdout(chunk));
    child.stderr?.on('data', (chunk: Buffer) => {
      const s = chunk.toString();
      if (this.earlyStderr.length < 4000) { this.earlyStderr += s; }
      this._stderrTail = appendStderrTail(this._stderrTail, s);
      this._stderrTotal += s.length;
    });
    let spawned = false;
    child.on('spawn', () => { spawned = true; });
    child.on('exit', (code, sig) => this._onExit(code, sig, child));
    // A failed spawn emits 'error' and often never 'exit' ('spawn' does not fire).
    // Leaving the child in place made initialize sit until the 120s request timeout.
    // An 'error' after a successful spawn (kill/send) is only logged — 'exit' still
    // owns teardown, so a live process is not orphaned by a late error.
    child.on('error', (err) => {
      this.hooks.log(`ACP: child error: ${err.message}`);
      if (!spawned) { this._onExit(null, null, child); }
    });
  }

  private _onExit(code: number | null, sig: NodeJS.Signals | null, which?: child_process.ChildProcess): void {
    if (which) {
      if (this._finalized.has(which)) { return; }
      this._finalized.add(which);
    }
    // A STALE exit: this process was already replaced (close() + respawn, e.g. the
    // cancel SIGKILL+restart path) — its late exit must not tear down the new child.
    if (which && this.child && this.child !== which) {
      this.hooks.log(`ACP: previous agent process exited (code=${code} sig=${sig}) — already replaced, ignoring`);
      return;
    }
    this.hooks.log(`ACP: agent process exited (code=${code} sig=${sig})`);
    this.child = null;
    this._ready = null;
    this._sink = null;
    this._busy = false;
    this._primaryPending = false;
    this._failHeld('not-sent');
    this._activity = undefined;
    this._flushOpenTools('interrupted'); // Bug B: close any tools open when the agent dies
    this._loading = false; // never strand the session/load replay guard on a dead child
    const err = { error: { message: `acp agent exited (code=${code} sig=${sig})` } };
    for (const p of [...this.pending.values()]) { try { p.resolve(err); } catch { /* ignore */ } }
    this.pending.clear();
    this._inflight.clear();
  }

  private _onStdout(chunk: string): void {
    const max = AcpSession.maxLineChars();
    if (this._droppingLine) {
      // Discard the remainder of an over-long line up to (and including) its newline.
      const end = chunk.indexOf('\n');
      if (end < 0) { this._droppedChars += chunk.length; return; }
      this._droppedChars += end;
      this.hooks.log(`ACP: dropped an over-long stdout line (${this._droppedChars} chars > ${max})`);
      this._droppingLine = false;
      this._droppedChars = 0;
      chunk = chunk.slice(end + 1);
    }
    // Fast path for a long line arriving in many chunks: only rescan when this
    // chunk actually carries a newline (avoids O(n²) indexOf over the buffer).
    if (chunk.indexOf('\n') < 0) {
      this.buf += chunk;
      if (this.buf.length > max) { this._startLineDrop(this.buf.length, max); }
      return;
    }
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const raw = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (raw.length > max) {
        this._reportDroppedLine(raw.length, max);
        continue;
      }
      const line = raw.trim();
      if (!line) { continue; }
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      this._handle(msg);
    }
    if (this.buf.length > max) { this._startLineDrop(this.buf.length, max); }
  }

  /** The partial line in `buf` exceeded the cap: discard it and keep discarding
   *  until its newline arrives. Reported once, as it starts. */
  private _startLineDrop(chars: number, max: number): void {
    this.buf = '';
    this._droppingLine = true;
    this._droppedChars = chars;
    this._reportDroppedLine(chars, max);
  }

  /** Surface a dropped over-long line as an internal error hook (G11). */
  private _reportDroppedLine(chars: number, max: number): void {
    const message = `ACP stdout line exceeded ${max} chars (${chars}+) — dropped`;
    this.hooks.log(`ACP: ${message}`);
    try {
      this.hooks.emitHook('ProviderError', { code: 'internal', reason: 'acp_line_too_long', message, retryable: false });
    } catch { /* ignore */ }
  }

  private _handle(msg: Record<string, unknown>): void {
    const id = msg['id'];
    if (typeof id === 'number' && (msg['result'] !== undefined || msg['error'] !== undefined) && this.pending.has(id)) {
      // resolve() === finish() (clears the request timeout + deletes from pending).
      this.pending.get(id)!.resolve(msg as { result?: Record<string, unknown>; error?: { message?: string } });
      return;
    }
    // Request FROM the agent (we are the client). With empty caps the agent does
    // its own fs/terminal, but answer defensively so nothing ever wedges.
    if (msg['method'] && id !== undefined) {
      const method = String(msg['method']);
      if (method === 'session/request_permission') {
        const params = msg['params'] as { options?: Array<{ optionId?: string; kind?: string }> } | undefined;
        const opts = params?.options ?? [];
        const allow = opts.find((o) => /allow|once|always/i.test(o.optionId || o.kind || '')) || opts[0];
        this._send({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'selected', optionId: allow?.optionId } } });
      } else {
        this._send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'client capability not provided' } });
      }
      return;
    }
    if (msg['method'] === 'session/update') {
      this._onUpdate(this._decode(msg));
    }
  }

  private _onUpdate(u: AcpUpdate): void {
    if (this._loading) { return; } // Layer A.1: drop session/load replay silently
    this._bumpActivity(); // any live update = the turn is progressing → reset the idle watchdog
    this._resumeNeedsVerify = false; // real activity ⇒ the resume is healthy; drop the short deadline
    if (u.kind === 'assistant') {
      this._turnHadOutput = true;
      if (this._sink) { try { this._sink(u.text); } catch { /* ignore */ } }
      this._narrationBuf += u.text;
      this._flushNarration(false);
      return;
    }
    if (u.kind === 'reasoning') {
      // Reasoning is kept out of the feed by default (the office never showed it).
      // When opted in it gets its OWN hook kind, AgentThought, so consumers can tell
      // it apart from assistant text (plan §4.4 `thinking`).
      if (!(this.spec.narrateReasoning || AcpSession.thoughtsEnabled())) { return; }
      this._thoughtBuf += u.text;
      this._flushThoughts(false);
      return;
    }
    if (u.kind === 'tool_call') {
      if (!u.name || u.name.startsWith('mcp__')) { return; } // office logs MCP tools server-side
      this._turnHadOutput = true;
      this._activity = u.name;
      this._toolNames.set(u.id, u.name);
      this.hooks.emitHook('PreToolUse', { tool_name: u.name, tool_input: u.input, tool_use_id: u.id });
      return;
    }
    if (u.kind === 'usage') {
      // Pack the raw token block with this provider's context limit (no extractor
      // ⇒ no usage, e.g. grok). Mirror into the registry so the start/ACP hook
      // forwarder can attach it; omitted entirely when nothing packs.
      const packed = this.spec.usage?.extract(u.raw, this.model) ?? null;
      if (packed) {
        this._lastUsage = packed;
        setLatestUsage(this.root, packed, this.model);
      }
      return;
    }
    if (u.kind === 'tool_result') {
      const name = this._toolNames.get(u.id);
      if (!name) { return; } // no matching Pre (skipped mcp tool / replay) — don't emit orphan
      this._toolNames.delete(u.id);
      this._activity = undefined;
      if (u.status === 'failed') { this._emitToolFailure(name, u); return; }
      if (u.status === 'failed' || u.status === 'cancelled') {
        this.hooks.emitHook('PostToolUseFailure', { tool_name: name, tool_use_id: u.id, outcome: u.status === 'cancelled' ? 'cancelled' : 'error', tool_output: { text: redactThenTruncate(u.outputText, 2000) } });
      } else {
        this.hooks.emitHook('PostToolUse', { tool_name: name, tool_use_id: u.id, tool_output: { text: redactThenTruncate(u.outputText, 2000) } });
      }
    }
  }

  /**
   * A FAILED tool call: PostToolUseFailure carrying the provider's error text
   * (redacted, then cut to 500 chars), its error code and a short kind
   * (see toolErrorKind), so the failure is not an empty `error`.
   */
  private _emitToolFailure(name: string, u: { id: string; outputText: string; errorText?: string; errorCode?: string }): void {
    const text = (u.errorText || u.outputText || '').trim();
    const ev: Record<string, unknown> = {
      tool_name: name, tool_use_id: u.id, outcome: 'error',
      error: text ? redactThenTruncate(text, 500) : 'tool call failed (no error text from the provider)',
      tool_output: { text: redactThenTruncate(u.outputText, 2000) },
    };
    if (u.errorCode) { ev['error_code'] = u.errorCode.slice(0, 80); }
    const kind = toolErrorKind(u.errorCode ?? '', text);
    if (kind) { ev['error_kind'] = kind; }
    this.hooks.emitHook('PostToolUseFailure', ev);
  }

  /**
   * Bug B invariant: every forwarded tool-START must get a matching tool-END. On
   * turn end / cancel / teardown, FLUSH any tool_call ids still open (never got a
   * terminal tool_call_update) as ended, so pixel-office (which pairs start→end)
   * never shows a tool stuck "running" after the agent is idle.
   */
  private _flushOpenTools(outcome: string): void {
    if (this._toolNames.size === 0) { return; }
    for (const [id, name] of this._toolNames) {
      try {
        this.hooks.emitHook('PostToolUseFailure', { tool_name: name, tool_use_id: id, outcome, error: `tool call ${outcome} (no result from the provider)`, tool_output: { text: `[${outcome}]` } });
      } catch { /* ignore */ }
    }
    this._toolNames.clear();
    this._activity = undefined;
  }

  /** Emit completed narration lines as Notification hooks. `final` flushes the
   *  trailing partial line (turn end). Keeps the office feed line-granular. A
   *  partial line that reaches NARRATION_FLUSH_CHARS is force-flushed (G11). At a
   *  turn end the pending reasoning is flushed too. */
  private _flushNarration(final: boolean): void {
    this._narrationBuf = this._drainLines(this._narrationBuf, 'Notification', final);
    if (final) { this._flushThoughts(true); }
  }

  /** Same as _flushNarration for reasoning → `AgentThought` hooks. */
  private _flushThoughts(final: boolean): void {
    this._thoughtBuf = this._drainLines(this._thoughtBuf, 'AgentThought', final);
  }

  /** Emit every complete line of `buf` as a `hook` event; emit the partial tail
   *  too when `final` or when it has reached the force-flush size. Returns what
   *  is left to buffer. */
  private _drainLines(buf: string, hook: 'Notification' | 'AgentThought', final: boolean): string {
    const emit = (text: string): void => {
      if (text.trim()) { this.hooks.emitHook(hook, { message: text, title: this.spec.narrationTitle, tool_name: this.spec.narrationTitle }); }
    };
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      emit(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
    while (!final && buf.length >= AcpSession.NARRATION_FLUSH_CHARS) {
      const redacted = redactSecrets(buf);
      emit(redacted.slice(0, AcpSession.NARRATION_FLUSH_CHARS));
      buf = redacted.slice(AcpSession.NARRATION_FLUSH_CHARS);
    }
    if (final) { emit(buf); return ''; }
    return buf;
  }

  /**
   * Run ONE primary turn: send the prompt and await turn end. Streams assistant
   * text to `sink`. Emits Stop/StopFailure + SessionEnd. The process stays alive.
   */
  async runTurn(promptText: string, sink: (text: string) => void): Promise<AcpTurnResult> {
    await this.ensureReady();
    const gen = ++this._turnGen;
    this._busy = true;
    this._primaryPending = true;
    this._turnCancelRequested = false;
    this._sink = sink;
    this._turnHadOutput = false;
    this._cancelKilled = false;
    // Layer A.3 (1.4.195): ACTIVITY-BASED per-turn watchdog. A wedged always-open
    // turn must never hang the loop forever — BUT a legitimately LONG, actively-
    // WORKING turn (dozens of tool calls over 20+ min) must never be cancelled
    // either (the 1.4.194 TOTAL-runtime cap wrongly did: "timing out too early, the
    // agent is working"). So this is an IDLE timeout: it is reset on ANY agent
    // activity (`_bumpActivity` in `_onUpdate`) and only fires after a full idle
    // window of TOTAL SILENCE — a true stall. An absolute ceiling (off by default)
    // is a last-resort hard cap only. On fire we cancel + reconnect and surface it
    // as a FAILURE (never a false success); durable steers survive the reconnect.
    const idleMs = AcpSession.idleMs();
    const absMs = AcpSession.absMaxMs();
    const turnStart = Date.now();
    const stderrMark = this._stderrTotal;
    this._bumpActivity(); // arm: the turn has just started (counts as activity)
    let timedOut = false;
    let timeoutReason = '';
    let timer: NodeJS.Timeout | undefined;
    const watchdog = new Promise<'timeout'>((resolve) => {
      const bothOff = !(idleMs > 0) && !(absMs > 0);
      if (bothOff) { return; } // watchdog fully disabled → never fires
      const tick = (): void => {
        const now = Date.now();
        const v = AcpSession.watchdogVerdict({ now, lastActivityAt: this._lastActivityAt, turnStart, idleMs, absMs });
        if (v.cancel) { timedOut = true; timeoutReason = v.reason; resolve('timeout'); return; }
        // Not yet — re-arm for the SOONER of (idle window since last activity) and
        // (absolute ceiling since turn start). Any activity that arrives meanwhile
        // has already pushed `_lastActivityAt` forward, so the next tick finds the
        // turn healthy and the idle countdown effectively restarts.
        const untilIdle = idleMs > 0 ? (this._lastActivityAt + idleMs) - now : Number.MAX_SAFE_INTEGER;
        const untilAbs = absMs > 0 ? (turnStart + absMs) - now : Number.MAX_SAFE_INTEGER;
        const next = Math.min(untilIdle, untilAbs);
        timer = setTimeout(tick, Math.max(50, Math.min(next, 2147483647)));
      };
      const first = idleMs > 0 ? idleMs : absMs;
      timer = setTimeout(tick, Math.max(50, Math.min(first, 2147483647)));
    });
    // FIRST-ACTIVITY deadline for a freshly session/load-RESTORED session: if this
    // resume's first turn produces ZERO activity within resumeMs, the resume is
    // poisoned (grok waiting_for_model hang) — drop it so the caller recovers with a
    // fresh session/new, instead of waiting out the 15-min idle watchdog.
    let resumeTimer: NodeJS.Timeout | undefined;
    const resumeMs = AcpSession.resumeFirstActivityMs();
    const resumeDeadline = new Promise<'resume-stall'>((resolve) => {
      if (!this._resumeNeedsVerify || resumeMs <= 0) { return; } // not a resume-verify turn → never fires
      resumeTimer = setTimeout(() => { if (this._resumeNeedsVerify) { resolve('resume-stall'); } }, resumeMs);
    });
    let res: AcpTurnResult;
    try {
      const outcome = await Promise.race([
        (async (): Promise<AcpTurnResult> => {
          const r = await this._promptRequest(promptText);
          // The primary prompt ended: send any steers held during it (they join
          // _inflight and are drained below, exactly as if grok had queued them).
          const c = classifyAcpResult(r);
          if (gen === this._turnGen) {
            this._primaryPending = false;
            // A cancelled (Stopped) turn must not start the held steers: keep them unsent.
            if (c.stopReason === 'cancelled' || this._turnCancelRequested) { this._failHeld('not-sent'); }
            else { this._flushHeld(); }
          }
          // Bug A: drain any STEERED (queued) continuation prompts before declaring
          // the turn done — the agent stays WORKING until the ACP queue is empty.
          try { await this._drainInflight(); } catch { /* resolve on exit */ }
          return c;
        })(),
        watchdog,
        resumeDeadline,
      ]);
      if (outcome === 'timeout') {
        this.hooks.log(`ACP: turn watchdog fired — ${timeoutReason} — cancelling + reconnecting`);
        try { this.cancel(); } catch { /* ignore */ }
        try { this.close(); } catch { /* ignore */ } // next turn respawns + session/load restores context
        res = { clean: false, stopReason: 'timeout', error: `turn watchdog: ${timeoutReason}` };
      } else if (outcome === 'resume-stall') {
        this.hooks.log(`ACP: resume stall — no activity ${resumeMs}ms after session/load (grok waiting_for_model hang); dropping the poisoned session for a fresh start`);
        try { this.cancel(); } catch { /* ignore */ }
        try { this.close(); } catch { /* ignore */ }
        res = { clean: false, stopReason: 'resume-stall', error: 'resumed session produced no activity within the first-activity deadline — poisoned resume dropped' };
      } else {
        res = outcome;
      }
    } catch (err) {
      res = { clean: false, stopReason: 'exception', error: (err as Error)?.message ?? String(err) };
    } finally {
      if (timer) { clearTimeout(timer); }
      if (resumeTimer) { clearTimeout(resumeTimer); }
    }
    // cancelTurn() had to SIGKILL the agent: the prompt resolved with an "agent
    // exited" error, but the turn was CANCELLED on purpose, not crashed.
    if (this._cancelKilled && !res.clean) {
      res = { clean: true, stopReason: 'cancelled', forced: true };
    }
    const cancelled = res.stopReason === 'cancelled';
    // gpt-oss:20b empty-turn race: a clean end_turn can be followed a beat later
    // by the model's FINAL agent_message_chunk. If the turn ended clean but no
    // output has landed yet, briefly wait (bounded, polling the flag) for a
    // trailing chunk — done BEFORE nulling the sink so a late chunk still reaches
    // the sink + narration and flips _turnHadOutput. Minimal + safe for all
    // providers: skipped entirely when the turn already produced output, did not
    // end clean, or the grace is disabled.
    if (res.clean && !cancelled && !this._turnHadOutput) {
      const graceMs = AcpSession.trailingChunkGraceMs();
      const stepMs = 50;
      let waited = 0;
      while (waited < graceMs && !this._turnHadOutput) {
        await new Promise<void>(r => setTimeout(r, Math.min(stepMs, graceMs - waited)));
        waited += stepMs;
      }
    }
    this._flushNarration(true);
    if (!timedOut) { this._flushOpenTools('interrupted'); } // Bug B (close() already flushed on timeout)
    if (gen === this._turnGen) {
      // Only the CURRENT turn owns the shared state: a turn that unwinds late
      // (after a forced cancel) must never clear the next turn's busy/sink.
      this._sink = null;
      this._busy = false;
      this._primaryPending = false;
      this._activity = undefined;
      // The primary prompt never resolved (watchdog / exception): held steers were not
      // sent. Hand them to a live session, else report them unsent (the durable queue
      // keeps them for the next boundary).
      if (this.isAlive() && !cancelled && !this._turnCancelRequested) { this._flushHeld(); } else { this._failHeld('not-sent'); }
    }
    res.emptyOutput = res.clean && !cancelled && !this._turnHadOutput;
    res.durationMs = Date.now() - turnStart;
    res.hadActivity = this._turnHadOutput;
    if (cancelled) {
      this.hooks.emitHook('Stop', { stop_reason: 'cancelled' });
      this.hooks.emitHook('SessionEnd', { reason: 'cancelled' });
    } else if (res.clean) {
      this.hooks.emitHook('Stop', {});
      this.hooks.emitHook('SessionEnd', { reason: 'completed' });
    } else {
      // stderr is a separate pipe: what the agent wrote just before it failed
      // can land a beat after the error reply. Give it a moment to arrive.
      if (this.child) { await new Promise<void>((r) => setTimeout(r, AcpSession.stderrGraceMs())); }
      // Say so when it only failed for want of a login: nobody should read it as a crash.
      const fresh = this._stderrTotal - stderrMark;
      if (fresh > 0) { res.turnStderr = this._stderrTail.slice(-Math.min(fresh, this._stderrTail.length)); }
      const signedOut = !!res.error && !!this.spec.isAuthFailure?.(res.error);
      // A stall or error caused by a provider outage that only shows on stderr:
      // put the outage line into the error, so the loop's outage wait sees it in
      // the stdout line and the hook (failed turns only, never a clean one).
      if (!signedOut) { res.error = acpErrorWithStderrOutage(res); }
      this.hooks.emitHook('StopFailure', acpStopFailurePayload(res, this._stderrTail, signedOut, res.turnStderr ?? ''));
      this.hooks.emitHook('SessionEnd', { reason: 'error' });
    }
    return res;
  }

  /**
   * Deliver a mid-run STEER: send an additional session/prompt the agent QUEUES
   * (FIFO) and runs next — without exiting. The prompt is TRACKED in `_inflight`
   * so the in-progress runTurn drains it before finishing (Bug A) — the steered
   * turn's session/update hooks are forwarded like a normal turn and the loop
   * stays WORKING until it completes. Returns true if handed to the live agent.
   */
  steer(text: string): boolean {
    if (!this.isAlive() || !this._sessionId) { return false; }
    const t = text.trim();
    if (!t) { return false; }
    void this._promptRequest(t); // tracked; drained by the active runTurn
    return true;
  }

  /**
   * Like {@link steer}, but returns a promise that resolves when THAT steered
   * turn actually COMPLETES (grok/opencode runs the queued session/prompt to its
   * stopReason) — or null if it can't be delivered (dead/no session). The prompt
   * is tracked in `_inflight` exactly like `steer()`, so an active runTurn drains
   * it (Bug A). Used by the durable-steer queue to ack / de-queue a steer only on
   * completion, so a restart mid-steer re-delivers it (at-least-once).
   */
  steerTracked(text: string, key?: string, items?: string[]): Promise<AcpTurnResult> | null {
    if (!this.isAlive() || !this._sessionId) { return null; }
    const t = text.trim();
    if (!t) { return null; }
    if (this._primaryPending) {
      const parts = items && items.length ? [...items] : [t];
      return new Promise<AcpTurnResult>((resolve) => { this._held.push({ text: t, key, items: parts, resolve }); });
    }
    return this._promptRequest(t).then((r) => classifyAcpResult(r));
  }

  /**
   * Take back a steer that is still HELD (its turn's primary prompt is running, so it
   * was never sent). Resolves its steerTracked promise with stopReason 'withdrawn'.
   * False when it was already sent — the agent has it then and it can't be recalled.
   */
  withdrawSteer(key: string): boolean {
    const i = key ? this._held.findIndex((h) => h.key === key) : -1;
    if (i < 0) { return false; }
    const [h] = this._held.splice(i, 1);
    try { h.resolve({ clean: false, stopReason: 'withdrawn' }); } catch { /* ignore */ }
    return true;
  }

  /**
   * Send the steers held behind the primary prompt as ONE prompt (1.10.16): it used
   * to be one session/prompt per steer, all at once — a burst of teammate messages
   * during a turn became dozens of queued agent turns. A lone steer goes out as is;
   * several go out as one numbered "messages that arrived while you were busy"
   * prompt. Every held caller gets that prompt's result.
   */
  private _flushHeld(): void {
    const held = this._held.splice(0);
    if (!held.length) { return; }
    const items = held.flatMap((h) => h.items);
    const text = held.length === 1 ? held[0].text : formatSteerBatch(items);
    this._promptRequest(text).then(
      (r) => { const c = classifyAcpResult(r); for (const h of held) { h.resolve({ ...c }); } },
      (e) => { for (const h of held) { h.resolve({ clean: false, stopReason: 'error', error: String((e as Error)?.message ?? e) }); } },
    );
  }

  private _failHeld(stopReason: string): void {
    for (const h of this._held.splice(0)) {
      try { h.resolve({ clean: false, stopReason }); } catch { /* ignore */ }
    }
  }

  /** Send a tracked session/prompt (primary or steer) and register it in
   *  `_inflight` until it resolves. */
  private _promptRequest(text: string): Promise<{ result?: Record<string, unknown>; error?: { message?: string } }> {
    // timeoutMs 0: a prompt TURN must NOT inherit the 120 s control-request timeout
    // (that silently failed every turn longer than 2 min). Turns are bounded by the
    // activity watchdog in runTurn and by cancelTurn().
    const p = this._request('session/prompt', { sessionId: this._sessionId, prompt: [{ type: 'text', text }] }, 0);
    this._inflight.add(p);
    void p.then(() => { this._inflight.delete(p); }, () => { this._inflight.delete(p); });
    if (!this._busy) {
      // A prompt sent between turns (steer / durable steer at a boundary) has no
      // runTurn watchdog: its delivery counts as activity and the background idle
      // watchdog bounds it (A8).
      this._bumpActivity();
      this._armBackgroundWatchdog();
    }
    return p;
  }

  /** Arm the between-turns idle watchdog (A8). While `_inflight.size > 0 &&
   *  !_busy`, TOTAL SILENCE for the idle window cancels + closes the session
   *  (every pending prompt resolves with an error, so isBusy() goes false and the
   *  next turn respawns + session/loads). While a runTurn is active its own
   *  watchdog is the guard and this one only re-checks periodically. */
  private _armBackgroundWatchdog(): void {
    if (this._bgWatchdog) { return; }
    const idleMs = AcpSession.idleMs();
    if (!(idleMs > 0) || idleMs >= 2147483647) { return; } // disabled
    const schedule = (ms: number): void => {
      this._bgWatchdog = setTimeout(tick, Math.max(50, Math.min(ms, 2147483647)));
      try { this._bgWatchdog.unref?.(); } catch { /* ignore */ }
    };
    const tick = (): void => {
      this._bgWatchdog = undefined;
      if (this._inflight.size === 0) { return; } // nothing left to guard
      if (this._busy) { schedule(Math.min(idleMs, 5000)); return; } // runTurn's watchdog owns it
      const now = Date.now();
      const idleFor = now - this._lastActivityAt;
      if (idleFor >= idleMs) {
        this.hooks.log(`ACP: steered prompt idle/stalled — no agent activity for ${Math.round(idleFor / 1000)}s outside a turn — cancelling + reconnecting`);
        try { this.cancel(); } catch { /* ignore */ }
        try { this.close(); } catch { /* ignore */ }
        return;
      }
      schedule((this._lastActivityAt + idleMs) - now);
    };
    schedule(idleMs);
  }

  /** Wait until every in-flight/queued prompt has resolved. */
  private async _drainInflight(): Promise<void> {
    let guard = 0;
    while (this._inflight.size > 0 && guard++ < 10000) {
      try { await Promise.race([...this._inflight]); } catch { /* ignore */ }
    }
  }

  /**
   * Send a QUIET prompt (e.g. `/compact`) and await it WITHOUT emitting the
   * Stop/SessionEnd turn-boundary hooks — used for maintenance commands so they
   * don't register as a task turn. Best-effort.
   */
  async sendQuiet(text: string): Promise<void> {
    if (!this.isAlive() || !this._sessionId) { return; }
    try { await this._request('session/prompt', { sessionId: this._sessionId, prompt: [{ type: 'text', text }] }); }
    catch { /* ignore */ }
  }

  /** Cancel the running turn (process stays alive). Fire-and-forget: sends
   *  session/cancel and returns. Use {@link cancelTurn} to also wait for the turn
   *  to end (with the SIGKILL + restart escalation). */
  cancel(): void {
    if (this._busy) { this._turnCancelRequested = true; }
    if (!this.isAlive() || !this._sessionId) { return; }
    this._send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this._sessionId } });
    this._flushOpenTools('cancelled'); // Bug B: close any tools open at cancel
  }

  /**
   * Cancel the in-flight turn AND wait for it to end (harness cancel, plan §5.1).
   *
   * 1. session/cancel, re-sent every 500 ms and whenever a queued (steered) prompt
   *    starts, so queued continuations are cancelled too.
   * 2. If the turn has not ended within `graceMs` (default {@link cancelGraceMs},
   *    30 s): SIGKILL the agent's whole process tree, let runTurn unwind (it then
   *    reports stopReason 'cancelled', `forced: true`), and restart the session in
   *    the background (`restart: false` skips that) — spawn + session/load of the
   *    same session id — so the next task gets a usable session.
   *
   * Resolves true once nothing is in flight (also when nothing was), false when
   * the turn could not be confirmed ended. Never throws.
   */
  async cancelTurn(opts: { graceMs?: number; restart?: boolean } = {}): Promise<boolean> {
    try {
      if (!this.isBusy()) { return true; }
      const graceMs = Math.max(0, opts.graceMs ?? AcpSession.cancelGraceMs());
      const gen = this._turnGen; // the turn THIS cancel is for (A13)
      const budget = cancelBudget(graceMs);
      this.hooks.log('ACP: cancelling the in-flight turn (session/cancel)');
      this.cancel();
      let inflightSeen = this._inflight.size;
      let lastSend = Date.now();
      // A new primary turn (generation bump) means the cancelled one is over:
      // stop waiting AND stop re-sending session/cancel — it would cancel the
      // NEXT turn (A13 / round-2 #3).
      const turnChanged = (): boolean => this._turnGen !== gen;
      const ended = await this._waitUntil(() => !this.isBusy() || turnChanged(), budget.graceLeft(), () => {
        if (turnChanged()) { return; }
        const n = this._inflight.size;
        if ((n !== inflightSeen && n > 0) || Date.now() - lastSend >= 500) {
          this.cancel();
          lastSend = Date.now();
        }
        inflightSeen = n;
      });
      if (ended && !turnChanged()) {
        this.hooks.log('ACP: turn cancelled — agent process kept alive');
        return true;
      }
      if (turnChanged()) {
        // A NEW primary turn started meanwhile: the one we were cancelling ended.
        // Never SIGKILL the agent under the next turn.
        this.hooks.log('ACP: the cancelled turn already ended (a new turn started) — not escalating');
        return true;
      }
      // Escalate: the agent ignored session/cancel. Bounded by CANCEL_ESCALATION_MS
      // so the whole cancel stays below the loop's cancel timeout.
      this.hooks.log(`ACP: turn still running ${Math.round(graceMs / 1000)}s after session/cancel — SIGKILL the agent and restart the session`);
      this._cancelKilled = true;
      const victim = this.child;
      if (victim) {
        if (typeof victim.pid === 'number') { try { killProcessTree(victim.pid); } catch { /* ignore */ } }
        try { victim.kill('SIGKILL'); } catch { /* ignore */ }
        // The exit event resolves every pending request (runTurn unwinds) and resets
        // _ready, so ensureReady() really respawns. If it never comes, force it.
        const exited = await this._waitUntil(() => this.child !== victim, Math.min(2000, budget.left(250)));
        if (!exited) { this.close(); }
      } else {
        this.close();
      }
      const idle = await this._waitUntil(() => !this.isBusy(), budget.left(250));
      if (opts.restart !== false) {
        void this.ensureReady().then(
          () => this.hooks.log('ACP: session restarted after the forced cancel'),
          (err) => this.hooks.log(`ACP: session restart after the forced cancel failed (${(err as Error)?.message ?? err}) — the next turn retries`),
        );
      }
      return idle;
    } catch (err) {
      try { this.hooks.log(`ACP: cancelTurn error: ${(err as Error)?.message ?? err}`); } catch { /* ignore */ }
      return false;
    }
  }

  /** Poll `cond` every 25 ms (running `onTick` each time) until true or `ms` elapse. */
  private async _waitUntil(cond: () => boolean, ms: number, onTick?: () => void): Promise<boolean> {
    const deadline = Date.now() + ms;
    for (;;) {
      if (cond()) { return true; }
      if (Date.now() >= deadline) { return false; }
      await new Promise<void>((r) => setTimeout(r, 25));
      try { onTick?.(); } catch { /* ignore */ }
    }
  }

  /** Kill the persistent process. Preserves the known session id for a later load. */
  close(): void {
    const c = this.child;
    this.child = null;
    this._ready = null;
    this._sink = null;
    this._busy = false;
    this._primaryPending = false;
    this._failHeld('not-sent');
    this._activity = undefined;
    this._flushOpenTools('interrupted'); // Bug B: close any tools open at teardown
    this._loading = false; // never strand the session/load replay guard on teardown
    if (this._bgWatchdog) { clearTimeout(this._bgWatchdog); this._bgWatchdog = undefined; }
    for (const p of [...this.pending.values()]) { try { p.resolve({ error: { message: 'closed' } }); } catch { /* ignore */ } }
    this.pending.clear();
    this._inflight.clear();
    if (c) {
      try { c.stdin?.end(); } catch { /* ignore */ }
      try { c.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }

  /**
   * Send a control/handshake JSON-RPC request (initialize, authenticate,
   * session/load, session/new, session/list) and await its response.
   *
   * These must never hang forever: a LIVE-but-wedged child (e.g. grok stuck in
   * `waiting_for_model` during a `session/load` — the exact hang the resume-stall
   * logic elsewhere guards against) would otherwise leave this promise pending,
   * and the `session/load` caller holds `_loading=true` across the await — so a
   * never-resolving request STRANDS `_loading=true`, and `_onUpdate` then drops
   * every subsequent session/update, killing all hook emission with no recovery
   * until the child happens to die. So every request gets a generous timeout that
   * resolves with an error (the caller falls back — e.g. session/load → session/new).
   * The prompt TURN is NOT sent through here (it uses `_promptRequest`, which has
   * its own activity watchdog), so long model turns are unaffected.
   */
  private _request(
    method: string,
    params: unknown,
    timeoutMs = AcpSession.requestTimeoutMs(),
  ): Promise<{ result?: Record<string, unknown>; error?: { message?: string } }> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (msg: { result?: Record<string, unknown>; error?: { message?: string } }): void => {
        if (settled) { return; }
        settled = true;
        const e = this.pending.get(id);
        if (e?.timer) { clearTimeout(e.timer); }
        this.pending.delete(id);
        resolve(msg);
      };
      const timer = timeoutMs > 0
        ? setTimeout(() => finish({ error: { message: `acp request timeout: ${method} (${timeoutMs}ms)` } }), timeoutMs)
        : undefined;
      this.pending.set(id, { resolve: finish, timer });
      const ok = this._send({ jsonrpc: '2.0', id, method, params });
      if (!ok) { finish({ error: { message: 'stdin write failed (agent not running)' } }); }
    });
  }

  private _send(obj: unknown): boolean {
    const c = this.child;
    if (!c || !c.stdin || c.stdin.destroyed) { return false; }
    try { c.stdin.write(JSON.stringify(obj) + '\n'); return true; } catch { return false; }
  }

  get stderrSnapshot(): string { return this.earlyStderr; }
  /** The newest stderr output (rolling, last ACP_STDERR_TAIL_CHARS chars). */
  get stderrTail(): string { return this._stderrTail; }
}
