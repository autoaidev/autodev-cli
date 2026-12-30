// ---------------------------------------------------------------------------
// copilotSdkProvider - GitHub Copilot in-process SDK integration.
//
// Uses @github/copilot sdk/index.js (LocalSession) directly - no subprocess,
// no PTY, no hooks file watching.  Auth is read from the Windows Credential
// Manager (via keytar) or from the GITHUB_TOKEN / GH_TOKEN env var.
//
// Completion detection: session.on('session.idle', ...) fires when the agent
// finishes each turn.  The exitFile is written at that point.
//
// Multi-turn: LocalSession persists conversation history.  The same session
// object is reused for all tasks within a workspace root.
// ---------------------------------------------------------------------------

import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { captureHostElectronRunAsNode } from '../../core/childEnv';
import { normalizeEvent } from '../../hookEventNormalizer';
import { recordHookEvent } from '../../core/hookSink';
import { LiveNarrationStreamer, appendHookEventLine } from '../../core/liveNarration';
import { extractCopilotUsage } from './ProviderUsage';
import { setLatestUsage } from '../base/usageRegistry';
import type { CopilotLaunchOptions } from './cli';
import { CANCELLED_EXIT_CODE, cancelBudget, cancelGraceMs, waitUntil, withTimeout } from '../base/cancel';

// ---------------------------------------------------------------------------
// Minimal runtime types mirroring @github/copilot sdk/index.d.ts
// ---------------------------------------------------------------------------
interface SdkSessionEvent { type: string; data?: Record<string, unknown>; ephemeral?: boolean; }
type SdkEventHandler = (event: SdkSessionEvent) => void;
interface SdkLocalSession {
  on(eventType: string, handler: SdkEventHandler): () => void;
  // mode 'enqueue' (default) queues the prompt for the next turn; 'immediate'
  // injects it into the CURRENTLY-RUNNING turn (true mid-turn steering).
  send(options: { prompt: string; mode?: 'enqueue' | 'immediate' }): Promise<void>;
  dispose(): void;
  respondToPermission(requestId: string, response: { kind: string }): void;
  respondToUserInput(requestId: string, response: { kind: string; text?: string }): void;
  /** Switch model on a live session (queued if mid-turn). Optional: older SDKs lack it. */
  setSelectedModel?(model: string): Promise<void>;
  /** Abort the current turn (the SDK's own cancel; the session stays usable). */
  abort?(reason?: string): Promise<void>;
}
interface SdkCoreServices {
  featureFlagService?: unknown;
  autoModeManager?: unknown;
  telemetryService?: unknown;
}
interface SdkModule {
  LocalSession: new (coreServices: SdkCoreServices, options: unknown) => SdkLocalSession;
  createCoreServices: (opts: SdkCoreServices) => SdkCoreServices;
}
interface KeytarModule {
  findCredentials(service: string): Promise<Array<{ account: string; password: string }>>;
}

// ---------------------------------------------------------------------------
// SDK + keytar path resolution
// ---------------------------------------------------------------------------
function _copilotNpmRoot(): string {
  if (process.platform === 'win32') {
    return path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'node_modules', '@github', 'copilot');
  }
  for (const candidate of [
    '/usr/local/lib/node_modules/@github/copilot',
    '/usr/lib/node_modules/@github/copilot',
    path.join(os.homedir(), '.npm', 'node_modules', '@github', 'copilot'),
  ]) {
    if (fs.existsSync(candidate)) { return candidate; }
  }
  return '/usr/local/lib/node_modules/@github/copilot';
}

function _sdkPath(): string {
  return path.join(_copilotNpmRoot(), 'sdk', 'index.js');
}

// ---------------------------------------------------------------------------
// Persistent-process gate for copilot-CLI (Phase 2).
//
// copilot-cli historically spawned a fresh `copilot --resume=<id> -p` process
// every turn. It now REUSES this same persistent @github/copilot LocalSession
// (the `_sessions` Map below) across turns — one long-lived in-process session
// per workspace — exactly like copilot-sdk. Stable + synchronous gate so the
// dispatcher and task loop agree on persistent-vs-command per turn.
// ---------------------------------------------------------------------------

/** Cached: is the @github/copilot SDK entry present on disk (LocalSession loadable)? */
let _copilotSdkTransportAvailable: boolean | null = null;
export function copilotSdkTransportAvailable(): boolean {
  if (_copilotSdkTransportAvailable !== null) { return _copilotSdkTransportAvailable; }
  try { _copilotSdkTransportAvailable = fs.existsSync(_sdkPath()); }
  catch { _copilotSdkTransportAvailable = false; }
  return _copilotSdkTransportAvailable;
}

/**
 * Whether copilot-cli should run PERSISTENT (reuse the copilot-sdk LocalSession
 * across turns) instead of spawning a fresh `copilot … -p` command each turn.
 * Gated by AUTODEV_COPILOT_CLI_PERSISTENT (default ON when the SDK is installed;
 * set to false/0/off/no to force the legacy per-turn command path) AND the SDK
 * entry existing on disk. When false the CLI ProviderManager returns its
 * `{command}` outcome and nothing regresses.
 */
let _copilotCliPersistentTestOverride: boolean | null = null;
/** Test-only: force the persistence decision regardless of env/transport. */
export function __setCopilotCliPersistentForTest(v: boolean | null): void { _copilotCliPersistentTestOverride = v; }
export function copilotCliPersistentEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (_copilotCliPersistentTestOverride !== null) { return _copilotCliPersistentTestOverride; }
  const raw = String(env['AUTODEV_COPILOT_CLI_PERSISTENT'] ?? '').toLowerCase();
  if (raw === 'false' || raw === '0' || raw === 'off' || raw === 'no') { return false; }
  return copilotSdkTransportAvailable();
}

function _keytarPath(): string | null {
  const p = path.join(_copilotNpmRoot(), 'prebuilds', process.platform + '-' + process.arch, 'keytar.node');
  return fs.existsSync(p) ? p : null;
}

// ---------------------------------------------------------------------------
// Auth loading (cached after first successful load)
// ---------------------------------------------------------------------------
interface AuthInfo {
  type: 'gh-cli';
  host: string;
  login: string;
  token: string;
  copilotUser?: unknown;
}

let _authCache: AuthInfo | undefined;
let _authLoadingPromise: Promise<AuthInfo | undefined> | null = null;

async function _fetchCopilotUser(token: string): Promise<unknown> {
  const res = await fetch('https://api.github.com/copilot_internal/user', {
    headers: { 'Authorization': 'token ' + token, 'User-Agent': 'GitHubCopilotCLI/1.0' },
  });
  if (!res.ok) { throw new Error('HTTP ' + res.status); }
  return res.json();
}

// Settings-derived token set by the extension before each send.
let _settingsToken: string | undefined;
export function setCopilotSettingsToken(token: string | undefined): void {
  _settingsToken = token || undefined;
}

async function _loadAuth(): Promise<AuthInfo | undefined> {
  const envToken =
    _settingsToken ||
    process.env['COPILOT_GITHUB_TOKEN'] ||
    process.env['GITHUB_COPILOT_GITHUB_TOKEN'] ||
    process.env['GH_TOKEN'] ||
    process.env['GITHUB_TOKEN'];

  if (envToken) {
    const copilotUser = await _fetchCopilotUser(envToken).catch(() => undefined);
    return { type: 'gh-cli', host: 'https://github.com', login: 'unknown', token: envToken, copilotUser };
  }

  const kp = _keytarPath();
  if (kp) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const keytar = require(kp) as KeytarModule;
      const creds = await keytar.findCredentials('copilot-cli');
      if (creds.length > 0) {
        const { account, password: token } = creds[0];
        const loginMatch = account.match(/:([^:]+)$/);
        const login = loginMatch ? loginMatch[1] : 'unknown';
        const copilotUser = await _fetchCopilotUser(token).catch(() => undefined);
        return { type: 'gh-cli', host: 'https://github.com', login, token, copilotUser };
      }
    } catch { /* keytar unavailable */ }
  }

  return undefined;
}

function _getAuth(): Promise<AuthInfo | undefined> {
  if (_authCache) { return Promise.resolve(_authCache); }
  if (!_authLoadingPromise) {
    _authLoadingPromise = _loadAuth().then(a => {
      _authCache = a;
      _authLoadingPromise = null;
      return a;
    });
  }
  return _authLoadingPromise;
}

export function clearCopilotAuthCache(): void {
  _authCache = undefined;
  _authLoadingPromise = null;
}

/** Expose the npm root path so callers can run `npm rebuild` there. */
export function copilotNpmRoot(): string {
  return _copilotNpmRoot();
}

/** Clear the cached SDK dynamic import so the next call to _getSdk() re-imports it. */
export function clearCopilotSdkCache(): void {
  _sdkPromise = null;
}

// ---------------------------------------------------------------------------
// SDK module loading (cached after first import)
// ---------------------------------------------------------------------------
let _sdkPromise: Promise<SdkModule> | null = null;

function _getSdk(): Promise<SdkModule> {
  if (!_sdkPromise) {
    const p = _sdkPath();
    const url = p.startsWith('/') ? 'file://' + p : 'file:///' + p.replace(/\\/g, '/');
    // Use Function() wrapper to prevent esbuild from transforming import() â†’ require().
    // require() does not support file:// URLs; real dynamic import() does.
    _sdkPromise = ((Function('u', 'return import(u)')(url)) as Promise<SdkModule>).catch(e => {
      _sdkPromise = null;
      throw new Error('Failed to load Copilot SDK from ' + p + ': ' + (e?.message ?? e));
    });
  }
  return _sdkPromise;
}

// ---------------------------------------------------------------------------
// Per-workspace state
// ---------------------------------------------------------------------------
interface CopilotSdkState {
  session:    SdkLocalSession;
  stdoutFile: string | null;
  exitFile:   string | null;
  log:        ((msg: string) => void) | null;
  offIdle:    (() => void) | null;
  deltasSeen: boolean;
  /** Set when session.error fires — next idle should dispose & fail the task */
  sessionErrored: boolean;
  /** Coalesces streamed assistant text into live `Notification` hook events. */
  narrator:   LiveNarrationStreamer | null;
  /** Model the session was created with / last switched to ('' = SDK default). */
  model:      string;
}

const _sessions  = new Map<string, CopilotSdkState>();
const _busyRoots = new Set<string>();
/** Roots whose in-flight turn has a pending CANCEL (cancelCopilotSdk). */
const _cancelRequested = new Set<string>();
/** The active turn's completion helper per root (set while a turn runs), so a
 *  cancel whose abort never yields session.idle can still end the turn. */
const _completers = new Map<string, (reason: string, exitCode?: number) => void>();
/** Per-root turn generation (A13): a cancel's escalation acts only on the turn it
 *  was started for, never on the next one. */
const _turnGen = new Map<string, number>();

/** Test-only: inject a fake SDK module + auth (or reset with null) so the turn and
 *  cancel paths run offline. */
export function __setCopilotSdkForTest(fake: { sdk: unknown; auth: unknown } | null): void {
  if (fake) {
    _sdkPromise = Promise.resolve(fake.sdk as SdkModule);
    _authCache = fake.auth as AuthInfo;
  } else {
    _sdkPromise = null;
    _authCache = undefined;
  }
}

// ---------------------------------------------------------------------------
// Public interface (same shape as the old PTY-based provider)
// ---------------------------------------------------------------------------

export function isCopilotSdkBusy(root: string): boolean {
  return _busyRoots.has(root);
}

export function getLatestCopilotSdkSessionId(root: string): string | undefined {
  return _sessions.has(root) ? 'copilot-sdk:' + path.basename(root) : undefined;
}

/**
 * Steer the live Copilot SDK session MID-TURN. Unlike copilot-cli (a one-shot
 * subprocess), the SDK holds a persistent LocalSession whose send() accepts
 * mode:'immediate' — the message is injected into the CURRENTLY-RUNNING turn
 * (the model's next call includes it) instead of the default 'enqueue' which
 * waits for the next turn. Returns true only if there's a live/busy session to
 * inject into; false otherwise, so the caller falls back to the durable TODO
 * queue (at-least-once delivery preserved).
 */
export async function steerCopilotSdk(root: string, text: string, log: (msg: string) => void): Promise<boolean> {
  const state = _sessions.get(root);
  if (!state || !_busyRoots.has(root)) { return false; }
  try {
    await state.session.send({ prompt: text, mode: 'immediate' });
    log('Copilot SDK: steered mid-turn (' + text.length + ' chars) — injected into current turn');
    return true;
  } catch (e) {
    log('Copilot SDK: mid-turn steer failed: ' + ((e as Error)?.message ?? String(e)));
    return false;
  }
}

export function readCopilotSdkOutputSince(stdoutFile: string, fromByte: number): string {
  try {
    const raw = fs.readFileSync(stdoutFile, 'utf8');
    return fromByte > 0 ? raw.slice(fromByte) : raw;
  } catch { return ''; }
}

// ---------------------------------------------------------------------------
// LocalSession options — the in-process equivalent of the per-turn command's
// `--model`, `--name` and `--additional-mcp-config @<file>` (see cli.ts
// copilotLaunchOptions / buildCopilotCliCommand). Field names are the SDK's own
// SessionOptions (@github/copilot sdk/index.d.ts): `model`, `name` (from
// Partial<SessionMetadata>), `mcpServers` + `envValueMode`.
// ---------------------------------------------------------------------------

/**
 * Read the per-workspace MCP file (`{ mcpServers: {...} }`, the shape copilot's
 * `--additional-mcp-config` takes and configManager writes). Returns undefined
 * when absent/unreadable/malformed — the session then starts with no extra MCP.
 */
export function readCopilotMcpServers(
  file: string | undefined,
  readFile: (p: string) => string = (p) => fs.readFileSync(p, 'utf8'),
): Record<string, unknown> | undefined {
  if (!file) { return undefined; }
  try {
    const json = JSON.parse(readFile(file)) as { mcpServers?: unknown };
    const srv = json && typeof json === 'object' ? json.mcpServers : undefined;
    if (srv && typeof srv === 'object' && !Array.isArray(srv) && Object.keys(srv).length > 0) {
      return srv as Record<string, unknown>;
    }
  } catch { /* missing / malformed → no extra MCP */ }
  return undefined;
}

/** Build the `new LocalSession(core, options)` options for a workspace. */
export function buildCopilotSessionOptions(
  root: string,
  authInfo: unknown,
  launch: CopilotLaunchOptions = {},
  readFile?: (p: string) => string,
): Record<string, unknown> {
  const opts: Record<string, unknown> = {
    authInfo,
    workingDirectory: root,
    runningInInteractiveMode: false,
    askUserDisabled: true,
    // Pass permissionRequestHandler in the constructor options so it is stored as
    // this.permissionRequestHandler on the session. The agent loop checks it BEFORE
    // routing through the PermissionService (which has a path-manager check that
    // returns "user-not-available" / denied when permissionRequestEventsEnabled=false).
    // This is the only reliable way to auto-approve all tool permissions in headless mode.
    permissionRequestHandler: async (_req: unknown) => ({ kind: 'approved' as const }),
  };
  if (launch.model) { opts['model'] = launch.model; }
  if (launch.sessionName) { opts['name'] = launch.sessionName; }
  const mcpServers = readCopilotMcpServers(launch.mcpConfigFile, readFile);
  if (mcpServers) {
    opts['mcpServers'] = mcpServers;
    // The file's env values are literals (configManager writes them) — the copilot
    // CLI itself runs its sessions in 'direct' mode for the same reason.
    opts['envValueMode'] = 'direct';
  }
  return opts;
}

// ---------------------------------------------------------------------------
// sendCopilotSdkPrompt - fire-and-forget entry point
// ---------------------------------------------------------------------------

export function sendCopilotSdkPrompt(
  root: string,
  promptFilePath: string,
  _resolvedSessionId: string | undefined,
  stdoutFile: string,
  exitFile: string,
  log: (msg: string) => void,
  showOutput?: () => void,
  launch: CopilotLaunchOptions = {},
): void {
  showOutput?.();
  try { fs.writeFileSync(stdoutFile, '', 'utf8'); } catch { /* ignore */ }
  try { fs.writeFileSync(exitFile,   '', 'utf8'); } catch { /* ignore */ }

  _cancelRequested.delete(root); // a new turn starts: any stale cancel is spent
  _turnGen.set(root, (_turnGen.get(root) ?? 0) + 1);
  _busyRoots.add(root);

  _sendAsync(root, promptFilePath, stdoutFile, exitFile, log, launch).catch(e => {
    log('Copilot SDK error: ' + (e?.message ?? String(e)));
    _busyRoots.delete(root);
    try { fs.writeFileSync(exitFile, '1\n', 'utf8'); } catch { /* ignore */ }
  });
}

// ---------------------------------------------------------------------------
// Core async implementation
// ---------------------------------------------------------------------------

async function _sendAsync(
  root: string,
  promptFilePath: string,
  stdoutFile: string,
  exitFile: string,
  log: (msg: string) => void,
  launch: CopilotLaunchOptions,
): Promise<void> {
  let promptText: string;
  try {
    promptText = fs.readFileSync(promptFilePath, 'utf8');
  } catch (e) {
    throw new Error('Cannot read prompt file ' + promptFilePath + ': ' + (e as Error).message);
  }

  const [authInfo, sdk] = await Promise.all([_getAuth(), _getSdk()]);
  if (!authInfo) {
    throw new Error(
      'No GitHub Copilot credentials found. ' +
      'Set the GITHUB_TOKEN env var or run copilot auth login.',
    );
  }

  let state = _sessions.get(root);
  if (!state) {
    // The SDK may spawn a helper with this process's env. Drop the desktop
    // app's ELECTRON_RUN_AS_NODE first. Idempotent if cli.ts already captured it.
    captureHostElectronRunAsNode();
    log('Copilot SDK: creating LocalSession for ' + path.basename(root));
    // SDK v1.0.48+ constructor is (coreServices, options) — two args.
    // Passing everything as one arg puts authInfo in the coreServices slot
    // where it is ignored, so this.authInfo is never set â†’ session.error.
    const coreServices = sdk.createCoreServices ? sdk.createCoreServices({}) : {};
    const sessionOptions = buildCopilotSessionOptions(root, authInfo, launch);
    log('Copilot SDK: session options — model=' + (launch.model || '(default)')
      + (launch.sessionName ? ', name set' : '')
      + (sessionOptions['mcpServers'] ? ', per-workspace MCP (' + Object.keys(sessionOptions['mcpServers'] as object).length + ' servers)' : ''));
    const session = new sdk.LocalSession(coreServices, sessionOptions);

    state = { session, stdoutFile: null, exitFile: null, log: null, offIdle: null, deltasSeen: false, sessionErrored: false, narrator: null, model: launch.model ?? '' };
    _sessions.set(root, state);

    // Wire up output streaming to stdoutFile (registered once per session)
    const localState = state;
    const hooksJsonlDir = path.join(root, '.autodev');
    const hooksJsonlPath = path.join(hooksJsonlDir, 'hooks-events.jsonl');
    log('Copilot SDK: hooks-events.jsonl â†’ ' + hooksJsonlPath);
    session.on('*', (ev: SdkSessionEvent) => {
      // Auto-approve all permission requests (yolo / allow-all mode)
      if (ev.type === 'permission.requested' && ev.data?.['requestId']) {
        try { session.respondToPermission(ev.data['requestId'] as string, { kind: 'approved' }); } catch { /* ignore */ }
      }
      // Auto-respond to user_input requests
      if (ev.type === 'user_input.requested' && ev.data?.['requestId']) {
        try { session.respondToUserInput(ev.data['requestId'] as string, { kind: 'accept', text: '' }); } catch { /* ignore */ }
      }
      // Copilot SDK events (assistant.message, telemetry) carry token counts on
      // ev.data; remember the latest as this root's usage for the start hook
      // forwarder. Guarded — extractCopilotUsage returns null when no tokens.
      setLatestUsage(root, extractCopilotUsage(ev.data));
      if (!ev.ephemeral) {
        const d = ev.data ?? {};
        const toolName = (d['toolName'] ?? d['name']) as string | undefined;
        const extra = (ev.type === 'tool.execution_start' || ev.type === 'tool.execution_complete')
          ? ' [' + (toolName ?? '?') + ']'
          : '';
        localState.log?.('Copilot SDK [event]: ' + ev.type + extra);
        // Track session errors so the next idle disposes the broken session
        if (ev.type === 'session.error') {
          localState.sessionErrored = true;
          localState.log?.('Copilot SDK: session.error — will dispose session on next idle');
        }
        // Skip the final full-text AgentMessage when we already streamed the same
        // text live via delta-driven Notification events (below) — otherwise the
        // chat shows the whole message a second time as one big trailing bubble.
        const isStreamedAssistantMessage = ev.type === 'assistant.message' && localState.deltasSeen;
        if (!isStreamedAssistantMessage) {
          // One ingest point (§4.5): normalize, then HookBus when present, else
          // the legacy append + `_task_id`/`_turn_id` stamp.
          const hookEv = normalizeEvent('copilot-sdk', ev as unknown as Record<string, unknown>);
          if (hookEv && !recordHookEvent(root, hookEv as unknown as Record<string, unknown>)) {
            localState.log?.('Copilot SDK [hooks write error]: ' + hooksJsonlPath);
          }
        }
      }
      if (!localState.stdoutFile) { return; }
      if (ev.type === 'assistant.turn_start') {
        localState.deltasSeen = false;
      } else if (ev.type === 'assistant.message_delta') {
        const chunk = ev.data?.['deltaContent'] as string | undefined;
        if (chunk) {
          localState.deltasSeen = true;
          try { fs.appendFileSync(localState.stdoutFile, chunk, 'utf8'); } catch { /* ignore */ }
          // Stream the assistant's text to the chat live (coalesced Notifications).
          localState.narrator?.push(chunk);
        }
      } else if (ev.type === 'assistant.message' && !localState.deltasSeen) {
        const content = ev.data?.['content'] as string | undefined;
        if (content) {
          try { fs.appendFileSync(localState.stdoutFile, content + '\n', 'utf8'); } catch { /* ignore */ }
        }
      }
    });
  }

  // The model setting changed since this session was created → switch the live
  // session instead of silently running on the old one. (An emptied setting keeps
  // the current model: there is no "SDK default" to switch back to.)
  if (launch.model && launch.model !== state.model && typeof state.session.setSelectedModel === 'function') {
    try {
      await state.session.setSelectedModel(launch.model);
      log('Copilot SDK: switched model ' + (state.model || '(default)') + ' → ' + launch.model);
      state.model = launch.model;
    } catch (e) {
      log('Copilot SDK: model switch failed: ' + ((e as Error)?.message ?? String(e)));
    }
  }

  // Detach any leftover idle handler from a previous task
  state.offIdle?.();
  state.offIdle    = null;
  state.deltasSeen = false;

  // Reset per-task error flag
  state.sessionErrored = false;

  state.stdoutFile = stdoutFile;
  state.exitFile   = exitFile;
  state.log        = log;
  // Fresh per-task narrator: streams this turn's assistant text to the chat live.
  state.narrator?.dispose();
  state.narrator = new LiveNarrationStreamer('copilot-sdk', root, ev => appendHookEventLine(root, ev));

  // Completion helper — safe to call multiple times (no-ops after first call)
  let completionFired = false;
  let offIdleHandle: (() => void) | null = null;
  let offTaskComplete: (() => void) | null = null;
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

  const _complete = (reason: string, exitCode = 0) => {
    if (completionFired) { return; }
    completionFired = true;
    if (_completers.get(root) === _complete) { _completers.delete(root); }
    if (_cancelRequested.has(root)) { exitCode = CANCELLED_EXIT_CODE; reason = `cancelled (${reason})`; }
    offIdleHandle?.();   offIdleHandle = null;
    offTaskComplete?.(); offTaskComplete = null;
    if (timeoutHandle !== null) { clearTimeout(timeoutHandle); timeoutHandle = null; }
    // Flush any assistant text still buffered so the turn's final words reach the chat.
    state!.narrator?.flush();
    state!.narrator = null;
    log('Copilot SDK: task complete (' + reason + ')');
    const ef = state!.exitFile;
    state!.exitFile   = null;
    state!.stdoutFile = null;
    state!.log        = null;
    _busyRoots.delete(root);
    if (ef) { try { fs.writeFileSync(ef, exitCode + '\n', 'utf8'); } catch { /* ignore */ } }
  };

  // 3-minute timeout: dispose the stuck session so the next task gets a fresh one
  timeoutHandle = setTimeout(() => {
    log('Copilot SDK: timeout (3min) — disposing stuck session');
    completionFired = true;
    offIdleHandle?.();   offIdleHandle = null;
    offTaskComplete?.(); offTaskComplete = null;
    state!.narrator?.flush();
    state!.narrator = null;
    // Dispose the session (it's stuck on a tool execution — can't recover)
    const s = _sessions.get(root);
    if (s) {
      try { s.session.dispose(); } catch { /* ignore */ }
      _sessions.delete(root);
    }
    _busyRoots.delete(root);
    const ef = state!.exitFile;
    state!.exitFile = null; state!.stdoutFile = null; state!.log = null;
    if (ef) { try { fs.writeFileSync(ef, '1\n', 'utf8'); } catch { /* ignore */ } }
  }, 3 * 60 * 1000);

  // session.idle fires when the agent finishes a turn
  offIdleHandle = state.session.on('session.idle', () => {
    if (state!.sessionErrored) {
      log('Copilot SDK: session.idle after error — disposing broken session');
      // Dispose so the next task creates a fresh session
      const s = _sessions.get(root);
      if (s) {
        try { s.session.dispose(); } catch { /* ignore */ }
        _sessions.delete(root);
      }
      _complete('session.error', 1);
    } else {
      log('Copilot SDK: session.idle fired');
      _complete('session.idle');
    }
  });
  // session.task_complete is an additional completion signal
  offTaskComplete = state.session.on('session.task_complete', () => {
    log('Copilot SDK: session.task_complete fired');
    _complete('session.task_complete');
  });
  state.offIdle = () => { completionFired = true; offIdleHandle?.(); offIdleHandle = null; offTaskComplete?.(); offTaskComplete = null; };

  _completers.set(root, _complete);
  if (_cancelRequested.has(root)) { _complete('before the prompt was sent'); return; }
  log('Copilot SDK: sending prompt (' + promptText.length + ' chars)');
  await state.session.send({ prompt: promptText });
  // send() resolves when the prompt is submitted, not when the agent finishes.
  // Do NOT call _complete here — the session is still executing. Wait for
  // session.idle (or the 3-minute timeout) so the loop doesn't proceed while
  // the agent is still making tool calls and editing TODO.md.
  log('Copilot SDK: send() resolved — waiting for session.idle');
}

/**
 * IProvider.cancel for copilot-sdk (and persistent copilot-cli): the SDK's own
 * `LocalSession.abort()` for the current turn, then wait for session.idle to end
 * it. If the turn has not ended within the grace, end it here (the session is
 * kept — the next prompt goes to the same session). Resolves true once the turn
 * has ended (or none was in flight). Never throws.
 */
export async function cancelCopilotSdk(root: string, log: (msg: string) => void, opts: { graceMs?: number } = {}): Promise<boolean> {
  try {
    if (!_busyRoots.has(root)) { return true; }
    const graceMs = opts.graceMs ?? cancelGraceMs();
    // Bounded by graceMs + CANCEL_ESCALATION_MS (< the loop's cancel timeout) and
    // scoped to THIS turn (A13).
    const budget = cancelBudget(graceMs);
    const gen = _turnGen.get(root);
    const ended = (): boolean => !_busyRoots.has(root) || _turnGen.get(root) !== gen;
    _cancelRequested.add(root);
    const st = _sessions.get(root);
    if (st && typeof st.session.abort === 'function') {
      log('Copilot SDK: aborting the in-flight turn');
      await withTimeout(st.session.abort('cancelled').then(() => true), Math.min(5000, budget.graceLeft()), false);
    }
    if (await waitUntil(ended, budget.graceLeft())) { return true; }
    log(`Copilot SDK: no session.idle ${Math.round(graceMs / 1000)}s after abort — ending the turn and disposing the session`);
    // The session is STILL mid-turn: keeping it would let that turn's late
    // session.idle complete the NEXT turn early. End this turn (cancelled exit
    // code) and dispose the session; the next task creates a fresh one.
    const completer = _completers.get(root);
    if (completer) { // the prompt was (being) sent: this session is mid-turn
      completer('abort-timeout');
      const cur = _sessions.get(root);
      if (cur) {
        cur.offIdle?.();
        cur.narrator?.dispose();
        try { cur.session.dispose(); } catch { /* ignore */ }
        _sessions.delete(root);
      }
    }
    return await waitUntil(ended, Math.min(1000, budget.left(250)));
  } catch (err) {
    try { log(`Copilot SDK: cancel failed: ${(err as Error)?.message ?? err}`); } catch { /* ignore */ }
    return false;
  } finally {
    if (!_busyRoots.has(root)) { _cancelRequested.delete(root); }
  }
}

// ---------------------------------------------------------------------------
// Close helpers
// ---------------------------------------------------------------------------

export function closeCopilotSdkSession(root: string, log: (msg: string) => void): void {
  const s = _sessions.get(root);
  if (s) {
    log('Copilot SDK: disposing session');
    s.offIdle?.();
    s.narrator?.dispose();
    try { s.session.dispose(); } catch { /* ignore */ }
    _sessions.delete(root);
    _busyRoots.delete(root);
  }
}

export function closeAllCopilotSdkSessions(): void {
  for (const [root, s] of _sessions) {
    s.offIdle?.();
    s.narrator?.dispose();
    try { s.session.dispose(); } catch { /* ignore */ }
    _sessions.delete(root);
  }
  _busyRoots.clear();
}
