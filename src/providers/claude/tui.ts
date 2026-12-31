// ---------------------------------------------------------------------------
// claudeTuiProvider -- long-running TUI session via @raylin01/claude-client.
//
// Uses ClaudeClient.init() (StructuredClaudeClient) to keep a single Claude
// process alive per workspace root.  Each task calls client.send(text) and
// iterates turn.updates() to stream output to the AutoDev output channel.
//
// No terminal is spawned -- all I/O goes through the extension-host process.
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import { RateLimitDetector } from '../../rateLimit';
import { buildTaskProtocolBlock } from '../../messageBuilder';
import { claudeAttachedArgs } from '../../core/attachedFolder';
import { captureHostElectronRunAsNode } from '../../core/childEnv';
import { killProcessTree } from '../../core/killProcessTree';
import { CANCELLED_EXIT_CODE, cancelBudget, cancelGraceMs, waitUntil, withTimeout } from '../base/cancel';

// ---------------------------------------------------------------------------
// Minimal TypeScript interfaces for the parts of the library we use.
// The library is require()'d at runtime so we stay loosely coupled.
// ---------------------------------------------------------------------------
interface OpenRequest { id: string; kind: string; }

interface TurnSnapshot {
  text: string;
  status: string;
  openRequests: OpenRequest[];
  result?: { subtype?: string; isError?: boolean; error?: string };
}

interface TurnUpdate { kind: string; snapshot: TurnSnapshot; }

interface TurnHandle {
  updates(): AsyncGenerator<TurnUpdate>;
  done: Promise<TurnSnapshot>;
}

interface RawClient { kill(): void; process: unknown; }

interface StructuredClient {
  sessionId: string | undefined;
  send(text: string): TurnHandle;
  approveRequest(id: string): Promise<void>;
  answerQuestion(id: string, answers: Record<string, unknown>): Promise<void>;
  /** stream-json `interrupt` control request — the protocol form of pressing Esc
   *  in the Claude TUI: ends the current turn, keeps the process + session. */
  interruptTurn?(turnId?: string): Promise<void>;
  readonly raw: RawClient;
}

interface RawSteerClient extends RawClient {
  /** Write a user message to the live process stdin (stream-json input). */
  sendMessage(text: string): Promise<void>;
  /** Queue a user message; sends immediately if not currently processing. */
  queueMessage(text: string): void;
}

interface LibModule {
  ClaudeClient: {
    init(cfg: Record<string, unknown>): Promise<StructuredClient>;
  };
}

// ---------------------------------------------------------------------------
// Per-workspace persistent client instances.
// ---------------------------------------------------------------------------
const _clients = new Map<string, StructuredClient>();
const _latestSessionIds = new Map<string, string>();

/** Roots that currently have a claude-tui turn actively running (fire-and-forget async in flight). */
const _busyRoots = new Set<string>();

/** Roots whose in-flight turn has a pending CANCEL (cancelClaudeTui). */
const _cancelRequested = new Set<string>();

/** Per-root turn generation (A13): bumped when a turn starts and when a forced
 *  cancel ABANDONS a hung turn. A turn only touches the shared per-root state
 *  (busy flag, exit file, client eviction) while it is still the current
 *  generation, so a turn that unwinds late can never end or evict the next one. */
const _turnGen = new Map<string, number>();
/** The current turn's force-end (writes the cancelled exit code + clears busy),
 *  used by a cancel whose escalation could not make the turn unwind. */
const _forceEnd = new Map<string, () => void>();

/** Test-only: install a fake persistent client for a root (or remove it with null). */
export function __setClaudeTuiClientForTest(root: string, client: unknown): void {
  if (client) { _clients.set(root, client as StructuredClient); } else { _clients.delete(root); }
}

/** Timestamp (ms) of the most recent streaming update received per root. */
const _lastActivityMs = new Map<string, number>();

/** True while a claude-tui turn is running for the given workspace root. */
export function isClaudeTuiBusy(root: string): boolean {
  return _busyRoots.has(root);
}

/** Returns the epoch-ms timestamp of the last streaming update for the root, or 0 if none. */
export function getClaudeTuiLastActivity(root: string): number {
  return _lastActivityMs.get(root) ?? 0;
}

/**
 * Force-clears the busy flag for a root whose turn appears hung
 * (no activity for a long time). Call only after an inactivity timeout.
 */
export function forceIdleClaudeTui(root: string): void {
  _busyRoots.delete(root);
}

export function getClaudeTuiLatestSessionId(root: string): string | undefined {
  return _latestSessionIds.get(root) ?? _clients.get(root)?.sessionId;
}

/**
 * Steer the live Claude TUI session mid-turn by injecting a user message
 * straight into the running process's stdin.
 *
 * The persistent client runs `claude --input-format stream-json
 * --include-partial-messages`, which accepts additional user messages while a
 * turn is in flight — the CLI folds them into the current turn as steering
 * (exactly like typing while Claude is working). We bypass the structured
 * `send()` (which would queue the text as a *separate* next turn) and call the
 * raw client's `sendMessage()` so the text lands in the turn already running.
 *
 * Returns true if the message was injected into a live session; false when
 * there is no live client for this root (caller should fall back to queuing).
 */
export async function steerClaudeTui(root: string, text: string, log: (msg: string) => void): Promise<boolean> {
  const client = _clients.get(root);
  if (!client) { return false; }
  const raw = client.raw as RawSteerClient;
  if (typeof raw.sendMessage !== 'function' && typeof raw.queueMessage !== 'function') {
    return false;
  }
  try {
    // queueMessage sends immediately when idle, or enqueues behind the raw
    // client's in-flight message; sendMessage always writes now. Prefer
    // sendMessage for a busy turn (true mid-turn injection), fall back to queue.
    //
    // Await the write so a stdin failure (process died between the busy check
    // and the write, or the pipe closed) rejects here and returns false — the
    // caller then falls back to the durable TODO append instead of marking the
    // steer delivered on a silently-dropped write (at-least-once invariant).
    if (_busyRoots.has(root) && typeof raw.sendMessage === 'function') {
      await raw.sendMessage(text);
    } else if (typeof raw.queueMessage === 'function') {
      raw.queueMessage(text);
    } else {
      await raw.sendMessage(text);
    }
    log(`Claude TUI: steered live session (${text.length} chars) — injected into current turn`);
    return true;
  } catch (err) {
    log(`Claude TUI: steer failed: ${(err as Error)?.message ?? String(err)}`);
    return false;
  }
}

function _getLib(): LibModule {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('@raylin01/claude-client') as LibModule;
}

// ---------------------------------------------------------------------------
// Persistent-process gate for claude-CLI (Phase 2).
//
// claude-cli historically spawned a fresh `claude --resume <id> -p` process
// every turn. It now REUSES this same persistent StructuredClient transport
// (the `_clients` Map above) across turns — one long-lived `claude` per
// workspace, resumed only at (re)start — exactly like claude-tui. The seam is
// stable + synchronous so both the dispatcher and the task loop agree on
// whether a given turn is persistent (route to the sibling) or falls back to
// the legacy per-turn command path.
// ---------------------------------------------------------------------------

/** Cached: is the persistent StructuredClient transport (@raylin01/claude-client) loadable? */
let _claudeTuiTransportAvailable: boolean | null = null;
export function claudeTuiTransportAvailable(): boolean {
  if (_claudeTuiTransportAvailable !== null) { return _claudeTuiTransportAvailable; }
  try { _getLib(); _claudeTuiTransportAvailable = true; }
  catch { _claudeTuiTransportAvailable = false; }
  return _claudeTuiTransportAvailable;
}

/**
 * Whether claude-cli should run PERSISTENT (reuse the claude-tui StructuredClient
 * across turns) instead of spawning a fresh `claude … -p` command each turn.
 * Gated by AUTODEV_CLAUDE_CLI_PERSISTENT (default ON when the transport is
 * loadable; set to false/0/off/no to force the legacy per-turn command path)
 * AND the client library actually being requirable. When false, the CLI
 * ProviderManager returns its `{command}` outcome and nothing regresses.
 */
let _claudeCliPersistentTestOverride: boolean | null = null;
/** Test-only: force the persistence decision regardless of env/transport. */
export function __setClaudeCliPersistentForTest(v: boolean | null): void { _claudeCliPersistentTestOverride = v; }
export function claudeCliPersistentEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (_claudeCliPersistentTestOverride !== null) { return _claudeCliPersistentTestOverride; }
  const raw = String(env['AUTODEV_CLAUDE_CLI_PERSISTENT'] ?? '').toLowerCase();
  if (raw === 'false' || raw === '0' || raw === 'off' || raw === 'no') { return false; }
  return claudeTuiTransportAvailable();
}

/** Returns the cached client, or starts a fresh one (resuming if sessionId given). */
async function getOrCreateClient(
  root: string,
  resumeSessionId: string | undefined,
  log: (msg: string) => void,
  model?: string,
): Promise<StructuredClient> {
  const existing = _clients.get(root);
  if (existing) {
    log(`Claude TUI: reusing live session (session=${existing.sessionId ?? 'unknown'})`);
    return existing;
  }

  const lib = _getLib();
  // The SDK merges this process's env into the claude child. Drop the desktop
  // app's ELECTRON_RUN_AS_NODE first so a `code` command inside Claude still
  // opens the editor. Idempotent if cli.ts already captured it.
  captureHostElectronRunAsNode();

  // Deliver the STANDING protocol ONCE via Claude's native system prompt, set at
  // session init. The same text is sourced from buildTaskProtocolBlock() — the
  // single source the inline every-50 refresh reads — so the system prompt and
  // the periodic inline re-send can never diverge. Best-effort: if assembling the
  // text throws, fall back to no append (the inline cadence still delivers it).
  // If the client's init type does not accept the field it is simply ignored —
  // the extra key on the Record<string, unknown> config is inert, never a crash.
  let appendSystemPrompt: string | undefined;
  try { appendSystemPrompt = buildTaskProtocolBlock(); } catch { appendSystemPrompt = undefined; }
  const attachedArgs = claudeAttachedArgs(root);

  const client = await lib.ClaudeClient.init({
    cwd: root,
    dangerouslySkipPermissions: true,
    permissionPromptTool: false,    // no --permission-prompt-tool stdio
    verbose: true,
    includePartialMessages: true,
    resumeSessionId: resumeSessionId || undefined,
    // MCP server startup timeout (ms) — set by applyMcpStartupEnv('claude') on
    // process.env before this runs. Pass it through explicitly so it survives
    // regardless of whether the client merges or replaces the child env.
    env: { CI: 'true', ...(process.env['MCP_TIMEOUT'] ? { MCP_TIMEOUT: process.env['MCP_TIMEOUT'] } : {}) },
    ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
    ...(model ? { model: model.replace(/-1m$/i, '') } : {}),
    // Attached folder (the user's own project): the loop's hooks/permissions,
    // MCP set (strict — one office connection) and skills come from per-process
    // files under .autodev/, never from the repo's tracked config.
    ...(attachedArgs.length ? { args: attachedArgs } : {}),
  });

  _clients.set(root, client);
  if (client.sessionId) { _latestSessionIds.set(root, client.sessionId); }
  log(`Claude TUI: client started (session=${client.sessionId ?? 'new'})`);
  return client;
}

/** Kill and remove a stale client so the next call starts fresh. */
function _evictClient(root: string): void {
  const c = _clients.get(root);
  if (c) {
    try { c.raw.kill(); } catch { /* ignore */ }
    _clients.delete(root);
  }
}

/** Cleanly shut down the persistent client when the task loop stops. */
export function closeClaudeTuiClient(root: string, log: (msg: string) => void): void {
  const c = _clients.get(root);
  if (c) {
    log('Claude TUI: closing persistent session');
    try { c.raw.kill(); } catch { /* ignore */ }
    _clients.delete(root);
  }
}

/** Kill all open TUI clients — called on extension deactivate to avoid orphaned processes. */
export function closeAllClaudeTuiClients(): void {
  for (const [root, c] of _clients) {
    try { c.raw.kill(); } catch { /* ignore */ }
    _clients.delete(root);
  }
}

// ---------------------------------------------------------------------------
// sendClaudeTuiPrompt
//
// Fire-and-forget: reads the combined prompt file, sends it to the persistent
// client, streams output to stdoutFile + log(), writes exit code to exitFile.
// ---------------------------------------------------------------------------
export function sendClaudeTuiPrompt(
  root: string,
  /** Absolute path to the combined agent-profile + message file. */
  promptFilePath: string,
  resolvedSessionId: string | undefined,
  stdoutFile: string,
  exitFile: string,
  log: (msg: string) => void,
  model?: string,
  /** Optional callback invoked once to reveal the output panel to the user. */
  showOutput?: () => void,
): void {
  showOutput?.();

  try { fs.writeFileSync(stdoutFile, '', 'utf8'); } catch { /* ignore */ }
  try { fs.writeFileSync(exitFile,   '', 'utf8'); } catch { /* ignore */ }

  _cancelRequested.delete(root); // a new turn starts: any stale cancel is spent
  const gen = (_turnGen.get(root) ?? 0) + 1;
  _turnGen.set(root, gen);
  const current = (): boolean => _turnGen.get(root) === gen;
  const writeExit = (code: number): void => {
    if (!current()) { return; } // abandoned turn: the exit file belongs to the next one
    try { fs.writeFileSync(exitFile, `${code}\n`, 'utf8'); } catch { /* ignore */ }
  };
  _forceEnd.set(root, () => {
    if (!current()) { return; }
    writeExit(CANCELLED_EXIT_CODE);
    _turnGen.set(root, gen + 1); // abandon: the hung turn's late unwind is now inert
    _busyRoots.delete(root);
    _forceEnd.delete(root);
  });
  void (async () => {
    _busyRoots.add(root);
    try {
      const promptText = fs.readFileSync(promptFilePath, 'utf8');

      // Get (or start) the persistent client for this workspace.
      const client = await getOrCreateClient(root, resolvedSessionId, log, model);
      if (client.sessionId) { _latestSessionIds.set(root, client.sessionId); }
      if (_cancelRequested.has(root) || !current()) {
        log('Claude TUI: turn cancelled before the prompt was sent');
        writeExit(CANCELLED_EXIT_CODE);
        return;
      }

      log(`Claude TUI: sending turn (${promptText.length} chars)`);
      const turn = client.send(promptText);

      let lastTextLen = 0;
      let _lineBuf = '';

      for await (const update of turn.updates()) {
        _lastActivityMs.set(root, Date.now());
        const { snapshot } = update;

        // Stream any newly accumulated text to the output channel + capture file.
        if (snapshot.text.length > lastTextLen) {
          const newChunk = snapshot.text.slice(lastTextLen);
          lastTextLen = snapshot.text.length;
          try { fs.appendFileSync(stdoutFile, newChunk, 'utf8'); } catch { /* ignore */ }

          // Log only complete lines (terminated by \n) so partial streaming
          // updates don't produce fragmented mid-word log entries.
          _lineBuf += newChunk;
          let nl: number;
          while ((nl = _lineBuf.indexOf('\n')) !== -1) {
            const line = _lineBuf.slice(0, nl).replace(/\r$/, '');
            _lineBuf = _lineBuf.slice(nl + 1);
            if (line) { log(`  ${line}`); }
          }
        }

        // Auto-approve all tool-use / hook requests.
        for (const req of snapshot.openRequests) {
          try {
            if (req.kind === 'tool_approval' || req.kind === 'hook') {
              await client.approveRequest(req.id);
            } else if (req.kind === 'question') {
              await client.answerQuestion(req.id, {});
            }
          } catch { /* already resolved or unknown kind */ }
        }

        if (update.kind === 'completed' || update.kind === 'error') { break; }
      }

      // Flush any remaining partial line.
      if (_lineBuf.trim()) { log(`  ${_lineBuf}`); _lineBuf = ''; }

      // Capture session after turn completes.
      if (client.sessionId) { _latestSessionIds.set(root, client.sessionId); }
      if (!current()) {
        log('Claude TUI: an abandoned (force-cancelled) turn ended late — ignored');
      } else if (_cancelRequested.has(root)) {
        log('Claude TUI: turn cancelled (interrupted)');
        writeExit(CANCELLED_EXIT_CODE);
      } else {
        log(`Claude TUI: turn complete`);
        writeExit(0);
      }

    } catch (err) {
      const msg = (err as Error)?.message ?? String(err);
      log(`Claude TUI error: ${msg}`);
      if (current()) {
        _evictClient(root);  // kill stale process; next task gets a fresh client
        try { fs.appendFileSync(stdoutFile, `\n[Error: ${msg}]\n`, 'utf8'); } catch { /* ignore */ }
        writeExit(_cancelRequested.has(root) ? CANCELLED_EXIT_CODE : 1);
      }
    } finally {
      if (current()) {
        _busyRoots.delete(root);
        _forceEnd.delete(root);
      }
    }
  })();
}

/**
 * IProvider.cancel for claude-tui (and persistent claude-cli). The persistent
 * client is NOT a tmux pane: it drives `claude --input-format stream-json`, whose
 * interrupt is the `interrupt` control request (`interruptTurn()`), the protocol
 * equivalent of pressing Esc in the TUI — the turn ends, the process and session
 * stay. If the turn has not ended within the grace, the client is evicted (its
 * process tree killed); the next task starts a client that resumes the same
 * session id. Resolves true once the turn has ended (or none was in flight).
 * Never throws.
 */
export async function cancelClaudeTui(root: string, log: (msg: string) => void, opts: { graceMs?: number } = {}): Promise<boolean> {
  try {
    if (!_busyRoots.has(root)) { return true; }
    const graceMs = opts.graceMs ?? cancelGraceMs();
    // Everything below is bounded by graceMs + CANCEL_ESCALATION_MS (< the loop's
    // cancel timeout) and scoped to THIS turn's generation (A13).
    const budget = cancelBudget(graceMs);
    const gen = _turnGen.get(root);
    const sameTurn = (): boolean => _turnGen.get(root) === gen;
    const ended = (): boolean => !_busyRoots.has(root) || !sameTurn();
    _cancelRequested.add(root);
    const client = _clients.get(root);
    if (client && typeof client.interruptTurn === 'function') {
      log('Claude TUI: interrupting the in-flight turn (stream-json interrupt)');
      await withTimeout(client.interruptTurn().then(() => true), Math.min(5000, budget.graceLeft()), false);
    }
    if (await waitUntil(ended, budget.graceLeft())) { return true; }
    log(`Claude TUI: turn still running ${Math.round(graceMs / 1000)}s after the interrupt — killing the client (session id kept for resume)`);
    const c = _clients.get(root);
    if (c && c === client) {
      const proc = c.raw.process as { pid?: number } | undefined;
      if (proc && typeof proc.pid === 'number') { try { killProcessTree(proc.pid); } catch { /* ignore */ } }
      _evictClient(root);
    }
    if (await waitUntil(ended, Math.min(1500, budget.left()))) { return true; }
    // The killed client's update stream never closed: the turn would stay "busy"
    // until some inactivity timeout. End THIS turn here (cancelled exit code,
    // busy cleared) and abandon it, so its late unwind cannot touch the next turn.
    if (sameTurn()) {
      log('Claude TUI: the killed turn did not unwind — ending it as cancelled');
      try { _forceEnd.get(root)?.(); } catch { /* ignore */ }
    }
    return ended();
  } catch (err) {
    try { log(`Claude TUI: cancel failed: ${(err as Error)?.message ?? err}`); } catch { /* ignore */ }
    return false;
  } finally {
    if (!_busyRoots.has(root)) { _cancelRequested.delete(root); }
  }
}

// ---------------------------------------------------------------------------
// runClaudeTuiCompact
//
// Sends /compact to the active session to free up context window space.
// Awaitable -- resolves once the compact turn finishes.
// ---------------------------------------------------------------------------
export async function runClaudeTuiCompact(
  root: string,
  sessionId: string,
  log: (msg: string) => void,
): Promise<void> {
  try {
    const client = await getOrCreateClient(root, sessionId, log);
    log(`Claude TUI compact: sending /compact`);
    const turn = client.send('/compact');
    await turn.done;
    log(`Claude TUI compact: done`);
  } catch (err) {
    log(`Claude TUI compact error: ${(err as Error)?.message ?? String(err)}`);
    _evictClient(root);
  }
}

// ---------------------------------------------------------------------------
// runClaudeTuiClear
//
// Sends /clear to the active session to wipe history and start fresh.
// Used when autocompact is thrashing (context refills immediately after compact).
// ---------------------------------------------------------------------------
export async function runClaudeTuiClear(
  root: string,
  sessionId: string,
  log: (msg: string) => void,
): Promise<void> {
  try {
    const client = await getOrCreateClient(root, sessionId, log);
    log(`Claude TUI clear: sending /clear`);
    const turn = client.send('/clear');
    await turn.done;
    log(`Claude TUI clear: done`);
    _evictClient(root);
  } catch (err) {
    log(`Claude TUI clear error: ${(err as Error)?.message ?? String(err)}`);
    _evictClient(root);
  }
}

// ---------------------------------------------------------------------------
// detectTuiRateLimit
// ---------------------------------------------------------------------------
export function detectTuiRateLimit(stdoutContent: string): ReturnType<typeof RateLimitDetector.detect> {
  return RateLimitDetector.detect(stdoutContent);
}
