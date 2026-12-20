// ---------------------------------------------------------------------------
// opencodeSdkProvider -- long-running OpenCode session via @opencode-ai/sdk.
//
// Uses createOpencode() to start the OpenCode server in-process and keeps it
// alive per workspace root.  Each task calls session.promptAsync() and
// iterates the global event stream to collect streaming output, completing
// when session.idle fires for the active session.
//
// No terminal is spawned -- all I/O goes through the extension-host process.
// Mirrors the claude-tui provider pattern.
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as path from 'path';
import * as net from 'net';
import { execSync } from 'child_process';
import { pathToFileURL } from 'url';
import { OPENCODE_PORT_MAX, OPENCODE_PORT_MIN, procReaperAvailable, reapOpencodeServePort, sweepOrphanOpencodeServes } from './serveReaper';
import { normalizeEvent } from '../../hookEventNormalizer';
import { recordHookEvent } from '../../core/hookSink';
import { LiveNarrationStreamer, appendHookEventLine } from '../../core/liveNarration';
import { OpencodeProviderUsage } from './ProviderUsage';
import { setLatestUsage } from '../base/usageRegistry';
import {
  opencodeAcpEnabled, sendOpencodeAcpPrompt, steerOpencodeAcp, isOpencodeAcpBusy,
  getOpencodeAcpActivity, getOpencodeAcpLatestSessionId, hasOpencodeAcpSession,
  compactOpencodeAcp, forceIdleOpencodeAcp, closeOpencodeAcp, closeAllOpencodeAcp,
  steerOpencodeAcpTracked, ensureOpencodeAcpSteer, cancelOpencodeAcp,
} from './acp';
import { CANCELLED_EXIT_CODE, cancelBudget, cancelGraceMs, waitUntil, withTimeout } from '../base/cancel';
// Re-export the durable-steer primitives so the task loop can reach them through
// the same opencodeSdkProvider barrel it already uses.
export { opencodeAcpEnabled, hasOpencodeAcpSession, steerOpencodeAcpTracked, ensureOpencodeAcpSteer, withdrawOpencodeAcpSteer } from './acp';

// ---------------------------------------------------------------------------
// Minimal TypeScript interfaces for the parts of the SDK we use.
// The module is imported dynamically at runtime so we stay loosely coupled
// and avoid module-system issues with the ESM-only SDK package.
// ---------------------------------------------------------------------------

interface TextPart { type: 'text'; text: string; }
interface ModelSpec { providerID: string; modelID: string; }

interface SdkSession {
  create(opts: { query?: { directory?: string }; body?: { title?: string } }): Promise<{ data: { id: string } }>;
  promptAsync(opts: { path: { id: string }; body: { parts: TextPart[]; model?: ModelSpec } }): Promise<unknown>;
  abort(opts: { path: { id: string } }): Promise<unknown>;
  postSessionIdPermissionsPermissionId(opts: { path: { id: string; permissionID: string }; body?: { response: 'once' | 'always' | 'reject' } }): Promise<unknown>;
}

interface SdkGlobal {
  event(opts?: Record<string, unknown>): Promise<{ stream: AsyncGenerator<unknown> }>;
}

interface SdkClient {
  session: SdkSession;
  global: SdkGlobal;
}

interface SdkServer { url: string; close(): void; }

interface SdkModule {
  createOpencode(opts?: Record<string, unknown>): Promise<{ client: SdkClient; server: SdkServer }>;
}

// ---------------------------------------------------------------------------
// Per-workspace persistent state.
// ---------------------------------------------------------------------------

interface SdkState {
  client: SdkClient;
  server: SdkServer;
  sessionId: string;
}

const _state = new Map<string, SdkState>();
const _latestSessionIds = new Map<string, string>();
/** Latest log function per root — updated every dispatch so the background logger always writes to the active channel. */
const _loggers = new Map<string, (msg: string) => void>();
/** Current tool activity per root — set from tool.execute.before events, cleared on idle. */
const _activity = new Map<string, string>();

/** Roots that currently have an opencode-sdk turn actively running. */
const _busyRoots = new Set<string>();
/** Roots whose server-path turn has a pending CANCEL (cancelOpencodeSdk). */
const _cancelRequested = new Set<string>();

/** True while an opencode turn is running (ACP session OR createOpencode server). */
export function isOpencodeSdkBusy(root: string): boolean {
  return _busyRoots.has(root) || isOpencodeAcpBusy(root);
}

/** Current tool activity label for the given root (undefined = idle). */
export function getOpencodeSdkActivity(root: string): string | undefined {
  return getOpencodeAcpActivity(root) ?? _activity.get(root);
}

export function getOpencodeSdkLatestSessionId(root: string): string | undefined {
  return getOpencodeAcpLatestSessionId(root) ?? _latestSessionIds.get(root) ?? _state.get(root)?.sessionId;
}

/**
 * Steer the live OpenCode SDK session MID-TURN. Unlike opencode-cli / grok /
 * copilot-cli (one-shot subprocesses), the SDK keeps a persistent in-process
 * server + session, so a new prompt sent to the live session while it's busy is
 * picked up by the running turn (opencode interrupts and continues with the added
 * message, keeping the conversation context). Returns true only when there's a
 * live/busy session to inject into; false otherwise so the caller falls back to
 * the durable TODO queue (at-least-once delivery preserved).
 */
export async function steerOpencodeSdk(root: string, text: string, log: (msg: string) => void): Promise<boolean> {
  // Native-ACP path: a queued session/prompt to the live opencode acp process.
  if (hasOpencodeAcpSession(root)) { return steerOpencodeAcp(root, text, log); }
  const st = _state.get(root);
  if (!st || !_busyRoots.has(root)) { return false; }
  try {
    await st.client.session.promptAsync({ path: { id: st.sessionId }, body: { parts: [{ type: 'text', text }] } });
    log('OpenCode SDK: steered mid-turn — injected into live session ' + st.sessionId);
    return true;
  } catch (e) {
    log('OpenCode SDK: mid-turn steer failed: ' + ((e as Error)?.message ?? String(e)));
    return false;
  }
}

// ---------------------------------------------------------------------------
// Lazy SDK loader — uses dynamic import() so esbuild resolves the ESM-only
// package using its "import" export condition at bundle time.
// ---------------------------------------------------------------------------

let _sdkCache: SdkModule | null = null;

// Walk up from __dirname to find @opencode-ai/sdk/dist/index.js.
// We import by absolute path to bypass the exports map resolution entirely —
// bare specifier import('@opencode-ai/sdk') uses CJS resolution in a CJS bundle
// and fails because the package only defines an "import" condition (no "require").
function _findSdkEntryPath(): string {
  let dir = __dirname;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const candidate = path.join(dir, 'node_modules', '@opencode-ai', 'sdk', 'dist', 'index.js');
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error('@opencode-ai/sdk not found in any node_modules above ' + __dirname);
    }
    dir = parent;
  }
}

// ---------------------------------------------------------------------------
// Persistent-process gate for opencode-CLI (Phase 2).
//
// opencode-cli historically spawned a fresh `opencode run -s <id>` process
// every turn. It now REUSES this same persistent in-process createOpencode
// server + session (the `_state` Map above) across turns — one long-lived
// server per workspace, resuming the SAME session id (never minting a new
// session per turn; see memory opencode-session-explosion) — exactly like
// opencode-sdk. Stable + synchronous gate so the dispatcher and task loop
// agree on persistent-vs-command per turn.
// ---------------------------------------------------------------------------

/** Cached: is the @opencode-ai/sdk entry resolvable from a node_modules above us? */
let _opencodeSdkTransportAvailable: boolean | null = null;
export function opencodeSdkTransportAvailable(): boolean {
  if (_opencodeSdkTransportAvailable !== null) { return _opencodeSdkTransportAvailable; }
  try { _findSdkEntryPath(); _opencodeSdkTransportAvailable = true; }
  catch { _opencodeSdkTransportAvailable = false; }
  return _opencodeSdkTransportAvailable;
}

/**
 * Whether opencode-cli should run PERSISTENT (reuse the opencode-sdk server +
 * session across turns) instead of spawning a fresh `opencode run` command each
 * turn. Gated by AUTODEV_OPENCODE_CLI_PERSISTENT (default ON when the SDK is
 * resolvable; set to false/0/off/no to force the legacy per-turn command path)
 * AND the SDK entry being resolvable. When false the CLI ProviderManager returns
 * its `{command}` outcome and nothing regresses.
 */
let _opencodeCliPersistentTestOverride: boolean | null = null;
/** Test-only: force the persistence decision regardless of env/transport. */
export function __setOpencodeCliPersistentForTest(v: boolean | null): void { _opencodeCliPersistentTestOverride = v; }
export function opencodeCliPersistentEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (_opencodeCliPersistentTestOverride !== null) { return _opencodeCliPersistentTestOverride; }
  const raw = String(env['AUTODEV_OPENCODE_CLI_PERSISTENT'] ?? '').toLowerCase();
  if (raw === 'false' || raw === '0' || raw === 'off' || raw === 'no') { return false; }
  return opencodeSdkTransportAvailable();
}

// Use new Function() to prevent esbuild from transforming import(path) to require(path).
// require() cannot load ESM files; a native ESM import() is required.
const _dynamicImport = new Function('p', 'return import(p)') as (p: string) => Promise<unknown>;

async function _getSdk(): Promise<SdkModule> {
  if (!_sdkCache) {
    const sdkPath = _findSdkEntryPath();
    // pathToFileURL handles Windows drive-letter paths (e.g. H:\...) which
    // Node's ESM loader rejects as unknown URL schemes unless converted to file://
    const sdkUrl = pathToFileURL(sdkPath).href;
    _sdkCache = (await _dynamicImport(sdkUrl)) as unknown as SdkModule;
  }
  return _sdkCache;
}

// ---------------------------------------------------------------------------
// Free-port finder — tries ports starting at BASE_PORT, increments until one
// is not bound, so multiple VS Code instances on the same machine each get
// their own port.
// ---------------------------------------------------------------------------

const BASE_PORT = OPENCODE_PORT_MIN;
const MAX_PORT  = OPENCODE_PORT_MAX;

function isFree(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => { srv.close(() => resolve(true)); });
    srv.listen(port, '127.0.0.1');
  });
}

async function findFreePort(): Promise<number> {
  for (let p = BASE_PORT; p <= MAX_PORT; p++) {
    if (await isFree(p)) { return p; }
  }
  return 0; // let the OS pick if everything in range is busy
}

/** Returns the cached state for this root, or starts a fresh server + session. */
async function getOrCreate(
  root: string,
  resumeSessionId: string | undefined,
  log: (msg: string) => void,
): Promise<SdkState> {
  const existing = _state.get(root);
  if (existing) {
    _loggers.set(root, log); // refresh in case output channel changed
    log(`OpenCode SDK: reusing live session (session=${existing.sessionId})`);
    return existing;
  }

  log('OpenCode SDK: starting server…');
  // Before binding a new port, reap serves orphaned to init by a dead host
  // (each holds ~400 MB forever). Serves with a live parent are left alone.
  if (procReaperAvailable()) { try { sweepOrphanOpencodeServes({ log }); } catch { /* best-effort */ } }
  const sdk = await _getSdk();
  const port = await findFreePort();
  log(`OpenCode SDK: using port ${port}`);
  const { client, server } = await sdk.createOpencode(port ? { port } : {});
  log(`OpenCode SDK: server ready at ${server.url}`);

  let sessionId: string;
  if (resumeSessionId) {
    sessionId = resumeSessionId;
    log(`OpenCode SDK: resuming session ${sessionId}`);
  } else {
    const res = await client.session.create({ query: { directory: root } });
    sessionId = res.data.id;
    log(`OpenCode SDK: created session ${sessionId}`);
  }

  const st: SdkState = { client, server, sessionId };
  _state.set(root, st);
  _latestSessionIds.set(root, sessionId);
  // Start the persistent background event logger for this root.
  void _startEventLogger(root, client);
  return st;
}

// ---------------------------------------------------------------------------
// Background event logger — one persistent SSE connection per workspace root.
// Logs all events (except message.part.updated which is streamed as text)
// to the VS Code output channel via the stored logger for that root.
// ---------------------------------------------------------------------------

// Noisy / high-frequency / no-payload events that are NOT forwarded to
// pixel-office. Mirrors the skip set of the opencode-cli hooks plugin so the
// SDK and CLI provider emit the same event stream. `message.part.delta` is
// handled explicitly below (buffered into assistant text), not skipped here.
const _SKIP_LOG = new Set([
  'message.part.updated', 'message.part.removed', 'message.updated', 'message.removed',
  'session.diff', 'sync', 'server.heartbeat',
  'session.next.step.started', 'session.next.reasoning.started', 'session.next.text.started',
  'session.next.tool.input.started', 'session.next.tool.input.ended',
  'session.next.tool.called', 'session.next.tool.success',
]);

/** Accumulated assistant text per root — flushed to the output channel on session.idle. */
const _textBuffer = new Map<string, string>();

/** Packs opencode `message.updated` token blocks into the compact usage snapshot
 *  the start hook forwarder attaches (via the shared usage registry). */
const _opencodeUsage = new OpencodeProviderUsage();

/**
 * Per-root live-narration streamer: coalesces the SDK's streamed text deltas into
 * periodic `Notification` hook events so the assistant's message shows up in the
 * pixel-office chat LIVE, instead of only at session.idle (turn boundary).
 */
const _narrators = new Map<string, LiveNarrationStreamer>();

/** Get (or lazily create) the live-narration streamer for a root. */
function _getNarrator(root: string): LiveNarrationStreamer {
  let n = _narrators.get(root);
  if (!n) {
    n = new LiveNarrationStreamer('opencode-sdk', root, ev => appendHookEventLine(root, ev));
    _narrators.set(root, n);
  }
  return n;
}

// ---------------------------------------------------------------------------
// JSONL sink — normalizes raw SDK events to the unified hook schema and
// appends them to <root>/.autodev/hooks-events.jsonl for the WS poller.
// ---------------------------------------------------------------------------

/**
 * Extract streamed assistant TEXT from an opencode SDK event, handling BOTH wire
 * shapes: opencode ≤1.13 streams it as `message.part.updated` with the text on
 * `properties.delta`; opencode 1.14.22 streams it as `message.part.delta` with
 * `properties.field === 'text'` and the text on `properties.delta`. Returns ''
 * for any other event type or a non-text delta field. Single source of truth for
 * BOTH the background narrator (_startEventLogger) and the fallback prompt loop
 * (_sendOpencodeSdkServerPrompt), so the two can never drift again — the drift is
 * exactly what returned EMPTY stdout on the AUTODEV_OPENCODE_ACP=0 fallback path.
 */
export function extractOpencodeDeltaText(
  type: string | undefined,
  props: Record<string, unknown> | undefined,
): string {
  if (type === 'message.part.updated') {
    return (props?.delta as string | undefined) ?? '';
  }
  if (type === 'message.part.delta') {
    if ((props?.field as string | undefined) !== 'text') { return ''; }
    return (props?.delta as string | undefined) ?? '';
  }
  return '';
}

function _appendHookEvent(root: string, rawEv: Record<string, unknown>): void {
  try {
    const normalized = normalizeEvent('opencode-sdk', rawEv);
    if (!normalized) { return; }
    // One ingest point (§4.5): HookBus when present, else legacy append + stamp.
    recordHookEvent(root, normalized as unknown as Record<string, unknown>);
  } catch { /* ignore — non-critical */ }
}

async function _startEventLogger(root: string, client: SdkClient): Promise<void> {
  try {
    const evResult = await client.global.event();
    for await (const raw of evResult.stream) {
      // Stop if this client is no longer the active one (eviction / close).
      if (_state.get(root)?.client !== client) { break; }
      const logger = _loggers.get(root);
      if (!logger) { break; }

      const ev = raw as Record<string, unknown>;
      const payload = (ev?.payload ?? ev) as Record<string, unknown>;
      const type = payload?.type as string | undefined;
      const props = payload?.properties as Record<string, unknown> | undefined;

      // message.updated carries the assistant message's running token counts
      // (info.tokens). It's skip-logged (not forwarded as its own hook), so pull
      // the usage out HERE, before the skip check, and remember it as this root's
      // latest usage for the start hook forwarder. Guarded: no tokens ⇒ no-op.
      if (type === 'message.updated') {
        const info = (props?.info ?? props) as Record<string, unknown> | undefined;
        const tokens = (info?.tokens ?? info) as unknown;
        const model = typeof info?.modelID === 'string' ? (info.modelID as string) : undefined;
        setLatestUsage(root, _opencodeUsage.extract(tokens, model), model);
      }

      if (!type || _SKIP_LOG.has(type)) { continue; }

      // --- Stream text deltas into a per-root buffer ---
      // message.part.updated is skip-logged above; opencode 1.14.22 streams text
      // as message.part.delta(field:'text'). Uses the SAME extractor as the
      // fallback prompt loop so the two can never diverge on the wire shape.
      if (type === 'message.part.delta') {
        const delta = extractOpencodeDeltaText(type, props);
        if (delta) {
          _textBuffer.set(root, (_textBuffer.get(root) ?? '') + delta);
          // Stream this delta to the chat live (coalesced Notification events).
          _getNarrator(root).push(delta);
        }
        continue;
      }

      const st = _state.get(root);

      // --- Permission auto-approval ---
      if (type === 'permission.updated') {
        const perm = props as Record<string, unknown> | undefined;
        const permId = perm?.id as string | undefined;
        const permSid = perm?.sessionID as string | undefined;
        const permTitle = perm?.title as string | undefined;
        if (permId && permSid && st) {
          logger(`[OC] permission.updated — auto-approving: ${permTitle ?? permId}`);
          try {
            await st.client.session.postSessionIdPermissionsPermissionId({
              path: { id: permSid, permissionID: permId },
              body: { response: 'always' },
            });
            logger(`[OC] permission approved (always): ${permTitle ?? permId}`);
          } catch (e) {
            logger(`[OC] permission approval failed: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        _appendHookEvent(root, {
          type:       'permission.updated',
          payload:    { type: 'permission.updated', properties: { id: permId, sessionID: permSid, title: permTitle } },
        });
        continue; // already logged above
      }

      // --- Activity tracking + JSONL hook events ---
      if (type === 'tool.execute.before') {
        const toolName = (props?.toolID ?? props?.name ?? props?.tool) as string | undefined;
        if (toolName) {
          _activity.set(root, `${toolName}`);
          logger(`[OC] ▶ tool: ${toolName}`);
        }
        _appendHookEvent(root, { payload: { type: 'tool.execute.before', properties: props ?? {} } });
        continue;
      }
      if (type === 'tool.execute.after') {
        const toolName = (props?.toolID ?? props?.name ?? props?.tool) as string | undefined;
        _activity.delete(root);
        logger(`[OC] ✓ tool done: ${toolName ?? '?'}`);
        const rawOut = props?.output ?? props?.result ?? props?.text;
        const outText = typeof rawOut === 'string' ? rawOut.slice(0, 400) : null;
        _appendHookEvent(root, { payload: { type: 'tool.execute.after', properties: props ?? {} } });
        continue;
      }

      // --- Session status / retry ---
      if (type === 'session.status') {
        const status = props as Record<string, unknown> | undefined;
        const statusType = status?.type as string | undefined;
        if (statusType === 'retry') {
          logger(`[OC] ↻ retry (attempt ${status?.attempt ?? '?'}): ${status?.message ?? ''}`);
        } else {
          logger(`[OC] session.status: ${statusType ?? JSON.stringify(status)}`);
        }
        _appendHookEvent(root, { payload: { type: 'session.status', properties: props ?? {} } });
        continue;
      }

      // --- Session compacted ---
      if (type === 'session.compacted') {
        logger(`[OC] 🗜 session compacted`);
        _appendHookEvent(root, { payload: { type: 'session.compacted', properties: props ?? {} } });
        continue;
      }

      // --- Session idle: flush buffered assistant text + clear activity ---
      // Emit session.idle EXACTLY ONCE per turn (pixel-office keys turn-end on
      // it). Attach the assistant text when present so the server can render the
      // full message in the same event.
      if (type === 'session.idle') {
        _activity.delete(root);
        const text = _textBuffer.get(root);
        _textBuffer.delete(root);
        // Flush the trailing streamed text so the turn's final words reach the chat.
        // The assistant message was already streamed live as Notification events,
        // so emit a PLAIN session.idle (→ Stop) here WITHOUT _assistantText —
        // re-attaching the full text would duplicate it as one big trailing bubble.
        _narrators.get(root)?.flush();
        if (text?.trim()) {
          logger(`[OC] ── Assistant ──────────────────────────`);
          for (const line of text.split('\n')) { logger(line); }
          logger(`[OC] ────────────────────────────────────────`);
        } else {
          logger(`[OC] session.idle`);
        }
        _appendHookEvent(root, { payload: { type: 'session.idle', properties: props ?? {} } });
        continue;
      }

      // --- Default: log + forward every non-noisy event to the JSONL sink so
      // pixel-office receives the full event stream (parity with the opencode-cli
      // hooks plugin). Previously only session.error was forwarded here, so
      // lifecycle/file/message events from the SDK never reached the server. ---
      const propsStr = props ? JSON.stringify(props) : '{}';
      logger(`[OC] ${type} ${propsStr}`);
      _appendHookEvent(root, { payload: { type, properties: props ?? {} } });
    }
  } catch { /* server closed or client evicted — exit silently */ }
}

/** Kill and remove a stale server so the next call starts fresh. */
function _evictClient(root: string): void {
  const s = _state.get(root);
  if (s) {
    const port = _serverPortFromUrl(s.server.url);
    try { s.server.close(); } catch { /* ignore */ }
    // close() is a single SIGTERM — make sure the serve really dies (SIGTERM →
    // SIGKILL after grace) instead of orphaning to init on these error paths.
    _reapOpencodeServerPort(port, _loggers.get(root) ?? (() => { /* no channel */ }));
    _state.delete(root);
    _loggers.delete(root);
    _textBuffer.delete(root);
    _narrators.get(root)?.dispose();
    _narrators.delete(root);
  }
}

// ---------------------------------------------------------------------------
// sendOpencodeSdkPrompt
//
// Fire-and-forget: reads the combined prompt file, dispatches it to the
// persistent SDK session, streams output to stdoutFile + log(), writes the
// exit code to exitFile once session.idle fires.
// ---------------------------------------------------------------------------

/**
 * Router: prefer native `opencode acp` (persistent AcpSession) when enabled;
 * otherwise use the createOpencode in-process server. On ACP startup failure the
 * ACP layer transparently falls back to the server path (onAcpUnavailable), so
 * nothing regresses. Both paths are "SDK-like" to the task loop (persistent,
 * turn-end via isOpencodeSdkBusy) so no loop change is needed.
 */
export function sendOpencodeSdkPrompt(
  root: string,
  promptFilePath: string,
  resumeSessionId: string | undefined,
  stdoutFile: string,
  exitFile: string,
  log: (msg: string) => void,
  model?: string,
  showOutput?: () => void,
): void {
  if (opencodeAcpEnabled()) {
    sendOpencodeAcpPrompt(
      root, promptFilePath, resumeSessionId, stdoutFile, exitFile, log, model, showOutput,
      () => _sendOpencodeSdkServerPrompt(root, promptFilePath, resumeSessionId, stdoutFile, exitFile, log, model, showOutput),
    );
    return;
  }
  _sendOpencodeSdkServerPrompt(root, promptFilePath, resumeSessionId, stdoutFile, exitFile, log, model, showOutput);
}

function _sendOpencodeSdkServerPrompt(
  root: string,
  /** Absolute path to the combined agent-profile + message file. */
  promptFilePath: string,
  resumeSessionId: string | undefined,
  stdoutFile: string,
  exitFile: string,
  log: (msg: string) => void,
  /** Optional model string "providerID/modelID" */
  model?: string,
  /** Optional callback invoked once to reveal the output panel to the user. */
  showOutput?: () => void,
): void {
  showOutput?.();

  // Keep the background event logger pointed at the freshest log function.
  _loggers.set(root, log);

  try { fs.writeFileSync(stdoutFile, '', 'utf8'); } catch { /* ignore */ }
  try { fs.writeFileSync(exitFile,   '', 'utf8'); } catch { /* ignore */ }

  _cancelRequested.delete(root); // a new turn starts: any stale cancel is spent
  void (async () => {
    _busyRoots.add(root);
    try {
      const promptText = fs.readFileSync(promptFilePath, 'utf8');
      const { client, sessionId } = await getOrCreate(root, resumeSessionId, log);
      if (_cancelRequested.has(root)) {
        log('OpenCode SDK: turn cancelled before the prompt was sent');
        try { fs.writeFileSync(exitFile, `${CANCELLED_EXIT_CODE}\n`, 'utf8'); } catch { /* ignore */ }
        return;
      }

      // Parse optional model "providerID/modelID"
      let modelSpec: ModelSpec | undefined;
      if (model) {
        const slash = model.indexOf('/');
        if (slash > 0) {
          modelSpec = { providerID: model.slice(0, slash), modelID: model.slice(slash + 1) };
        }
      }

      log(`OpenCode SDK: sending prompt to session ${sessionId} (${promptText.length} chars)`);

      // Subscribe to events BEFORE sending the prompt so we don't miss early events.
      const evResult = await client.global.event();
      const evStream = evResult.stream;

      // Fire-and-forget prompt — response arrives via event stream.
      const promptPromise = client.session.promptAsync({
        path: { id: sessionId },
        body: {
          parts: [{ type: 'text', text: promptText }],
          ...(modelSpec ? { model: modelSpec } : {}),
        },
      });

      // Drain the event stream until session.idle for this session.
      const deadline = Date.now() + 30 * 60_000; // 30-minute safety cap
      let _lineBuf = '';

      for await (const raw of evStream) {
        if (Date.now() > deadline) {
          log('OpenCode SDK: ⚠ 30-minute deadline exceeded — stopping event stream');
          break;
        }

        // GlobalEvent shape: { directory: string; payload: Event }
        const ev = raw as Record<string, unknown>;
        const payload = (ev?.payload ?? ev) as Record<string, unknown>;
        const type = payload?.type as string | undefined;
        const props = payload?.properties as Record<string, unknown> | undefined;

        if (type === 'message.part.updated' || type === 'message.part.delta') {
          // Handle BOTH opencode wire shapes (see extractOpencodeDeltaText) so the
          // fallback path (AUTODEV_OPENCODE_ACP=0) never returns empty stdout —
          // opencode 1.14.22 emits message.part.delta(field:'text'), not the older
          // message.part.updated, and reading only the latter drained a blank turn.
          const delta = extractOpencodeDeltaText(type, props);
          if (delta) {
            try { fs.appendFileSync(stdoutFile, delta, 'utf8'); } catch { /* ignore */ }
            _lineBuf += delta;
            let nl: number;
            while ((nl = _lineBuf.indexOf('\n')) !== -1) {
              const line = _lineBuf.slice(0, nl).replace(/\r$/, '');
              _lineBuf = _lineBuf.slice(nl + 1);
              if (line) { log(`  ${line}`); }
            }
          }
        } else if (type === 'session.idle') {
          // Accept the event if its sessionID matches ours, OR if the event
          // doesn't carry a sessionID at all (some SDK versions omit it on
          // single-session servers — safe to assume it's ours).
          const idleSid = (props?.sessionID ?? props?.id) as string | undefined;
          if (!idleSid || idleSid === sessionId) {
            log('OpenCode SDK: session.idle — turn complete');
            break;
          }
        } else if (type === 'session.error') {
          const sid = props?.sessionID as string | undefined;
          if (!sid || sid === sessionId) {
            const errObj = props?.error as Record<string, unknown> | undefined;
            const errMsg = String(errObj?.message ?? errObj ?? 'unknown error');
            log(`OpenCode SDK: session.error — ${errMsg}`);
            try { fs.appendFileSync(stdoutFile, `\n[ERROR] ${errMsg}\n`, 'utf8'); } catch { /* ignore */ }
            break;
          }
        } else if (type === 'server.instance.disposed') {
          // Server is shutting down — abort the wait and evict the stale client
          // so the next dispatch starts a fresh server instance.
          log('OpenCode SDK: server.instance.disposed — aborting wait');
          _evictClient(root);
          try { fs.appendFileSync(stdoutFile, `\n[server disposed]\n`, 'utf8'); } catch { /* ignore */ }
          break;
        }
      }

      // Flush any remaining partial line.
      if (_lineBuf.trim()) { log(`  ${_lineBuf}`); }

      // Await the promptAsync call (should have resolved long ago).
      try { await promptPromise; } catch { /* errors surfaced via session.error event */ }

      _latestSessionIds.set(root, sessionId);
      if (_cancelRequested.has(root)) {
        log('OpenCode SDK: turn cancelled (session aborted)');
        try { fs.writeFileSync(exitFile, `${CANCELLED_EXIT_CODE}\n`, 'utf8'); } catch { /* ignore */ }
      } else {
        log('OpenCode SDK: prompt complete');
        try { fs.writeFileSync(exitFile, '0\n', 'utf8'); } catch { /* ignore */ }
      }

    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`OpenCode SDK: error — ${msg}`);
      try { fs.appendFileSync(stdoutFile, `\n[ERROR] ${msg}\n`, 'utf8'); } catch { /* ignore */ }
      const code = _cancelRequested.has(root) ? CANCELLED_EXIT_CODE : 1;
      try { fs.writeFileSync(exitFile, `${code}\n`, 'utf8'); } catch { /* ignore */ }
      // Evict the stale state so the next call starts fresh.
      _evictClient(root);
    } finally {
      _busyRoots.delete(root);
      _activity.delete(root);
    }
  })();
}

/**
 * IProvider.cancel for opencode-sdk (and persistent opencode-cli). The native ACP
 * path delegates to cancelOpencodeAcp. The createOpencode server path uses the
 * SDK's own abort (`client.session.abort`), then waits for session.idle to end
 * the turn; if it has not ended within the grace, the server is evicted (its
 * event stream closes, the turn unwinds) and the next turn starts a fresh server
 * that resumes the same session id. Never throws.
 */
export async function cancelOpencodeSdk(root: string, log: (msg: string) => void, opts: { graceMs?: number } = {}): Promise<boolean> {
  try {
    if (hasOpencodeAcpSession(root) || isOpencodeAcpBusy(root)) {
      const ok = await cancelOpencodeAcp(root, log, opts);
      if (!_busyRoots.has(root)) { return ok; }
    }
    if (!_busyRoots.has(root)) { return true; }
    const graceMs = opts.graceMs ?? cancelGraceMs();
    const budget = cancelBudget(graceMs); // whole cancel < the loop's cancel timeout (A13)
    _cancelRequested.add(root);
    const st = _state.get(root);
    if (st) {
      log(`OpenCode SDK: aborting the in-flight turn (session ${st.sessionId})`);
      await withTimeout(st.client.session.abort({ path: { id: st.sessionId } }).then(() => true), Math.min(5000, budget.graceLeft()), false);
    }
    if (await waitUntil(() => !_busyRoots.has(root), budget.graceLeft())) { return true; }
    log(`OpenCode SDK: turn still running ${Math.round(graceMs / 1000)}s after abort — evicting the server`);
    if (!st || _state.get(root) === st) { _evictClient(root); } // never a server started for a later turn
    return await waitUntil(() => !_busyRoots.has(root), budget.left(1000));
  } catch (err) {
    try { log(`OpenCode SDK: cancel failed: ${(err as Error)?.message ?? err}`); } catch { /* ignore */ }
    return false;
  } finally {
    if (!_busyRoots.has(root)) { _cancelRequested.delete(root); }
  }
}

// ---------------------------------------------------------------------------
// Compact (summarise) the active session to free context window space.
// ---------------------------------------------------------------------------

export function runOpencodeSdkCompact(
  root: string,
  log: (msg: string) => void,
): Promise<void> {
  if (hasOpencodeAcpSession(root)) { return compactOpencodeAcp(root, log); }
  return new Promise((resolve) => {
    const s = _state.get(root);
    if (!s) { resolve(); return; }
    const { client, sessionId } = s;
    log(`OpenCode SDK: requesting /compact for session ${sessionId}`);
    client.session.promptAsync({
      path: { id: sessionId },
      body: { parts: [{ type: 'text', text: '/compact' }] },
    }).then(() => resolve()).catch(() => resolve());
  });
}

// ---------------------------------------------------------------------------
// Shutdown — cleanly close the server when the task loop stops.
// ---------------------------------------------------------------------------

/** Parse the TCP port out of the SDK server URL (e.g. http://127.0.0.1:4096). */
function _serverPortFromUrl(url: string | undefined): number | null {
  if (!url) { return null; }
  try { const p = Number(new URL(url).port); return Number.isFinite(p) && p > 0 ? p : null; }
  catch { return null; }
}

/**
 * Belt-and-suspenders reaper for the `opencode serve` child the SDK spawns on the
 * createOpencode (fallback) path. The SDK's `server.close()` only sends a single
 * SIGTERM to the direct child (see @opencode-ai/sdk process.stop); a serve
 * process that ignores SIGTERM — or whose grandchildren reparent to init — is
 * left ORPHANED holding the port. We locate whatever is still bound to the
 * server's port and force-kill it (tree-kill on Windows). Best-effort and fully
 * guarded: a missing `lsof`, a permission error, or an already-dead process is
 * swallowed. Called AFTER server.close() so a clean SIGTERM shutdown is tried
 * first and this only mops up survivors.
 */
function _reapOpencodeServerPort(port: number | null, log: (msg: string) => void): void {
  if (!port) { return; }
  try {
    let pids: number[] = [];
    if (process.platform === 'win32') {
      let out = '';
      try { out = execSync(`netstat -ano -p tcp | findstr :${port}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { out = ''; }
      pids = [...new Set(out.split('\n').map(l => Number(l.trim().split(/\s+/).pop())).filter(n => Number.isFinite(n) && n > 0))];
      for (const pid of pids) { try { execSync(`taskkill /pid ${pid} /T /F`, { stdio: 'ignore' }); } catch { /* ignore */ } }
    } else if (procReaperAvailable()) {
      // Linux: /proc-based, same-uid, parent-checked, SIGTERM → SIGKILL after grace.
      reapOpencodeServePort(port, { log });
      return;
    } else {
      let out = '';
      try { out = execSync(`lsof -ti tcp:${port} -sTCP:LISTEN 2>/dev/null || true`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { out = ''; }
      pids = [...new Set(out.split('\n').map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n > 0 && n !== process.pid))];
      for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ } }
    }
    if (pids.length) { log(`OpenCode SDK: reaped orphaned serve process(es) on port ${port}: ${pids.join(', ')}`); }
  } catch { /* best-effort — never throw from teardown */ }
}

export function closeOpencodeSdkClient(root: string, log: (msg: string) => void): void {
  closeOpencodeAcp(root, log);
  const s = _state.get(root);
  if (s) {
    log('OpenCode SDK: closing persistent session + server');
    const port = _serverPortFromUrl(s.server.url);
    try { s.server.close(); } catch { /* ignore */ }
    _reapOpencodeServerPort(port, log);
    _state.delete(root);
    _loggers.delete(root);
    _activity.delete(root);
    _textBuffer.delete(root);
    _narrators.get(root)?.dispose();
    _narrators.delete(root);
  }
}

/**
 * Force-clear the busy flag for a root — used by the task loop when it detects
 * via hooks-events.jsonl that the server was disposed while the SDK async was
 * still running (i.e. the for-await loop never received the disposed event).
 */
export function forceIdleOpencodeSdk(root: string): void {
  _busyRoots.delete(root);
  _activity.delete(root);
  forceIdleOpencodeAcp(root);
  _evictClient(root);
}

/** Close all open SDK servers — called on extension deactivate to avoid orphaned processes. */
export function closeAllOpencodeSdkClients(): void {
  closeAllOpencodeAcp();
  for (const [root, s] of _state) {
    const port = _serverPortFromUrl(s.server.url);
    try { s.server.close(); } catch { /* ignore */ }
    _reapOpencodeServerPort(port, () => { /* no channel on deactivate */ });
    _state.delete(root);
    _loggers.delete(root);
    _activity.delete(root);
    _textBuffer.delete(root);
    _narrators.get(root)?.dispose();
    _narrators.delete(root);
    _busyRoots.delete(root);
  }
}
