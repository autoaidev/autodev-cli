import * as fs from 'fs';
import * as path from 'path';
import { attachedPaths, isAttachedRoot } from './core/attachedFolder';
import { hookPruneSnippet } from './core/hookEventsPrune';

// ---------------------------------------------------------------------------
// OpenCode hooks manager — installs/removes an OpenCode plugin that appends
// hook events to <workspaceRoot>/.autodev/hooks-events.jsonl in the same
// format as the Claude Code hooks, so the task loop can stream them to
// Pixel Office.
//
// The plugin is placed at <workspaceRoot>/.opencode/plugins/autodev-hooks.ts
// OpenCode discovers plugins in that directory automatically.
// ---------------------------------------------------------------------------

const PLUGIN_FILENAME = 'autodev-hooks.ts';
const PLUGIN_MARKER   = '// __autodev_opencode_hooks__';
/**
 * Plugin template revision, written on the marker line. Bump it whenever the
 * template changes: `isOpenCodeHooksInstalled()` treats an OLDER (or missing)
 * revision as stale, so the dispatcher's install-if-missing path upgrades old
 * installs — and a NEWER revision (written by another CLI copy sharing the
 * workspace) as installed, so copies never flip-flop / downgrade it.
 *   v2 — `AUTODEV_ROOT` env overrides the baked dir; `_task_id`/`_turn_id`
 *        stamped from `.autodev/current-turn.json` at write time (§4.5).
 *   v3 — ignore a current-turn.json whose writer `pid` is dead.
 *   v4 — cap the sink files (core/hookEventsPrune; checked every 200 appends
 *        or 60 s per file).
 */
export const OPENCODE_PLUGIN_VERSION = 4;
const PLUGIN_VERSION_LINE = `${PLUGIN_MARKER} v${OPENCODE_PLUGIN_VERSION}`;

function pluginDir(workspaceRoot: string): string {
  // Attached folder (the user's own project): never `.opencode/` in the repo —
  // the plugin lives in the loop's OPENCODE_CONFIG_DIR (.autodev/opencode/),
  // which only the loop's opencode processes load (set by `autodev start`).
  if (isAttachedRoot(workspaceRoot)) { return path.join(attachedPaths(workspaceRoot).opencodeDir, 'plugins'); }
  return path.join(workspaceRoot, '.opencode', 'plugins');
}

function pluginPath(workspaceRoot: string): string {
  return path.join(pluginDir(workspaceRoot), PLUGIN_FILENAME);
}

// ---------------------------------------------------------------------------
// Plugin content — TypeScript executed by OpenCode/Bun at runtime.
// The JSONL path is baked in at install time (workspace-scoped, forward
// slashes only so Bun/Windows path handling doesn't break the string).
// ---------------------------------------------------------------------------

function buildPluginContent(workspaceRoot: string): string {
  // Bake in the workspace-scoped JSONL dir with forward slashes so the
  // plugin always writes to the right place regardless of the process cwd.
  const autodevDir = JSON.stringify(
    path.join(workspaceRoot, '.autodev').replace(/\\/g, '/'),
  );
  return `${PLUGIN_VERSION_LINE}
// AutoDev hooks plugin for OpenCode — auto-generated, do not edit.
// Streams tool/session events to Pixel Office via <workspaceRoot>/.autodev/
import { appendFileSync, mkdirSync, existsSync, readFileSync } from 'fs';
import * as PRUNE_FS from 'fs';
import { join } from 'path';

// Workspace dir: AUTODEV_ROOT (set by the autodev process that launched
// opencode) wins; otherwise the dir baked in at install time (workspace-scoped,
// always forward slashes).
const BAKED_AUTODEV_DIR: string = ${autodevDir};
const ENV_ROOT: string = (typeof process !== 'undefined' && process.env && process.env.AUTODEV_ROOT) || '';
const AUTODEV_DIR: string = ENV_ROOT ? join(ENV_ROOT, '.autodev').replace(/\\\\/g, '/') : BAKED_AUTODEV_DIR;
// Workspace sink (the file the task loop / HookBus tails and that session-ID
// discovery reads); per-session files for state tracking
const GLOBAL_JSONL = join(AUTODEV_DIR, 'hooks-events.jsonl');
const CURRENT_TURN = join(AUTODEV_DIR, 'current-turn.json');

// Task correlation (§4.5): read at WRITE time; keys always present, null
// between turns or when the file is missing / unreadable.
function stampTurn(ev: Record<string, unknown>): void {
  let task: string | null = null, turn: string | null = null;
  try {
    const t = JSON.parse(readFileSync(CURRENT_TURN, 'utf8'));
    // A file left by a dead (SIGKILLed) loop names a task that is not running.
    let live = true;
    if (t && typeof t.pid === 'number' && t.pid > 0) {
      try { process.kill(t.pid, 0); } catch (e) { live = !!e && (e as { code?: string }).code === 'EPERM'; }
    }
    if (live && t && typeof t.task_id === 'string') { task = t.task_id; }
    if (live && t && typeof t.turn_id === 'string') { turn = t.turn_id; }
  } catch { }
  ev['_task_id'] = task;
  ev['_turn_id'] = turn;
}

function sessionJsonlPath(sessionId: string | null): string | null {
  if (!sessionId) { return null; }
  // Replace chars that are unsafe in filenames but keep the ID readable
  const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return join(AUTODEV_DIR, \`hooks-events-\${safe}.jsonl\`);
}

// High-frequency / large-payload events we intentionally skip in the generic catch-all
// (tool events have dedicated hooks; these are too noisy or already handled explicitly)
const SKIP_EVENTS = new Set([
  'message.part.delta',
  'message.part.removed',
  'message.part.updated', // replaced by session.next.text.ended (simpler, same data)
  // NB: 'message.updated' is intentionally NOT skipped — it's the ONLY v1/legacy
  // bus event that carries per-turn token usage (info.tokens) to the file plugin.
  // opencode-cli's plugin 'event' hook receives the v1 bus, which does NOT emit
  // the v2 session.next.step.ended event the token snapshot used to rely on. It's
  // handled explicitly below (assistant-completed → StepEnded) and never falls to
  // the generic catch-all, so it stays non-noisy.
  'message.removed',
  'session.diff',
  // Explicit named hooks — don't double-log
  'tool.execute.before',
  'tool.execute.after',
  'permission.asked',
  'permission.replied',
  'tui.prompt.append',
  'tui.command.execute',
  'tui.toast.show',
  'command.executed',
  'file.edited',
  // session.next.* lifecycle markers with no payload — skip the noisy ones
  'session.next.step.started',
  'session.next.reasoning.started',
  'session.next.text.started',
  'session.next.tool.input.started',
  'session.next.tool.input.ended',
  'session.next.tool.called',
  'session.next.tool.success',
  // session.next.tool.failed is NOT skipped — captures error message for failed tool calls

  // opencode's internal registry/bookkeeping bus. These say nothing about what
  // the AGENT is doing — they're the editor wiring itself up — but they are by
  // far the loudest thing on the bus: one 30-minute opencode turn shipped 405
  // plugin.added + 188 catalog.updated + 466 session.updated to the office,
  // versus 379 actual agent messages. The office has no allowlist (unmapped
  // names pass through verbatim), so every one of them cost a WS frame, a
  // hook_events row, and a line in the user's chat timeline. Drop them here, at
  // the source, rather than paying to ship and store noise we then hide.
  'plugin.added',
  'catalog.updated',
  'integration.updated',
  'reference.updated',
  'file.watcher.updated',  // FS-watcher churn, not agent activity
  'session.updated',       // status ping; the office tracks status itself
  'session.status',
]);

const SESSION_MAP: Record<string, string> = {
  'session.created':    'SessionStart',
  'session.idle':       'Stop',
  'session.error':      'StopFailure',
  'session.deleted':    'SessionEnd',
  'session.compacted':  'PostCompact',
  // NB: session.updated/session.status, file.watcher.updated and the
  // plugin/catalog/integration/reference registry events are in SKIP_EVENTS —
  // deliberately no mapping here, so nothing looks reachable that isn't.
  'message.removed':    'MessageRemoved',
  'todo.updated':       'TaskCreated',
  'command.executed':   'CommandExecuted',
  'file.edited':        'FileEdited',
  'permission.asked':   'PermissionAsked',
  'permission.replied': 'PermissionReplied',
  'server.connected':   'ServerConnected',
  'lsp.updated':        'LspUpdated',
  'installation.updated': 'InstallationUpdated',
  'tui.prompt.append':  'TuiPromptAppend',
  'tui.command.execute':'TuiCommandExecute',
  'tui.toast.show':     'TuiToastShow',
  // session.next.* meaningful events
  'session.next.prompted':       'UserMessage',
  'session.next.step.ended':     'StepEnded',
  'session.next.model.switched': 'ModelSwitched',
  'session.next.agent.switched': 'AgentSwitched',
  'session.next.reasoning.ended':'Reasoning',
};

// Size cap (core/hookEventsPrune), checked every 200 appends or 60 s per file.
${hookPruneSnippet()}
const pruneSeen: Record<string, { n: number; at: number }> = {};
function maybePrune(file: string): void {
  const t = pruneSeen[file] || (pruneSeen[file] = { n: 0, at: 0 });
  t.n++;
  const now = Date.now();
  if (t.n < 200 && now - t.at < 60000) { return; }
  t.n = 0; t.at = now;
  const env = (typeof process !== 'undefined' && process.env) || {};
  autodevPruneHookFile(PRUNE_FS, file, env.HOME || env.USERPROFILE || '', env);
}

function appendEvent(ev: Record<string, unknown>): void {
  try {
    if (!existsSync(AUTODEV_DIR)) { mkdirSync(AUTODEV_DIR, { recursive: true }); }
    ev['timestamp'] = new Date().toISOString();
    stampTurn(ev);
    const line = JSON.stringify(ev) + '\\n';
    // Always write to global file (used for session-ID discovery)
    appendFileSync(GLOBAL_JSONL, line, 'utf8');
    maybePrune(GLOBAL_JSONL);
    // Also write to per-session file when we know the session ID
    const sid = typeof ev['session_id'] === 'string' ? ev['session_id'] as string : null;
    const perFile = sessionJsonlPath(sid);
    if (perFile) { appendFileSync(perFile, line, 'utf8'); maybePrune(perFile); }
  } catch { }
}

// Helper to extract session ID from various event shapes
function extractSessionId(input: any): string | null {
  return input?.sessionID ?? input?.session_id ?? input?.properties?.sessionID ?? null;
}

// Accumulated assistant text per session.
// session.next.text.ended fires once per step with the complete generated text.
// Multi-step sessions accumulate across steps and flush as AgentMessage on session.idle.
const sessionText = new Map<string, string>();

// Assistant message IDs we've already emitted a token snapshot for. message.updated
// fires repeatedly as the assistant message streams AND a few times after it
// completes; dedupe on messageID so we ship exactly one StepEnded per turn.
const emittedUsage = new Set<string>();

export const AutodevHooksPlugin = async () => ({
  // -------------------------------------------------------------------------
  // Tool lifecycle — explicit named hooks (these do NOT fire via generic 'event')
  // -------------------------------------------------------------------------
  'tool.execute.before': async (input: any, output?: any) => {
    appendEvent({
      hook_event_name: 'PreToolUse',
      provider:        'opencode',
      tool_name:       input?.tool ?? 'unknown',
      tool_input:      output?.args ?? input?.args ?? null,
      session_id:      extractSessionId(input),
    });
  },

  'tool.execute.after': async (input: any, output?: any) => {
    const rawOut = output?.output ?? output?.result ?? output?.text;
    const outText = typeof rawOut === 'string' ? rawOut.slice(0, 400) : null;
    appendEvent({
      hook_event_name: 'PostToolUse',
      provider:        'opencode',
      tool_name:       input?.tool ?? 'unknown',
      tool_input:      input?.args ?? null,
      tool_output:     outText != null ? { title: output?.title ?? null, text: outText } : null,
      session_id:      extractSessionId(input),
    });
  },

  // -------------------------------------------------------------------------
  // Permission hooks — explicit so we always capture even if generic 'event'
  // doesn't fire for them. Critical for detecting blocked/waiting states.
  // -------------------------------------------------------------------------
  'permission.asked': async (input: any, output?: any) => {
    appendEvent({
      hook_event_name: 'PermissionAsked',
      provider:        'opencode',
      session_id:      extractSessionId(input),
      tool_name:       input?.tool ?? null,
      tool_input:      input?.args ?? null,
      message:         input?.message ?? input?.description ?? null,
    });
  },

  'permission.replied': async (input: any, output?: any) => {
    appendEvent({
      hook_event_name: 'PermissionReplied',
      provider:        'opencode',
      session_id:      extractSessionId(input),
      tool_name:       input?.tool ?? null,
      granted:         input?.granted ?? output?.granted ?? null,
    });
  },

  // -------------------------------------------------------------------------
  // TUI events — explicit named hooks
  // -------------------------------------------------------------------------
  'tui.prompt.append': async (input: any) => {
    appendEvent({
      hook_event_name: 'TuiPromptAppend',
      provider:        'opencode',
      session_id:      extractSessionId(input),
      message:         input?.text ?? null,
    });
  },

  'tui.command.execute': async (input: any) => {
    appendEvent({
      hook_event_name: 'TuiCommandExecute',
      provider:        'opencode',
      session_id:      extractSessionId(input),
      message:         input?.command ?? input?.name ?? null,
    });
  },

  'tui.toast.show': async (input: any) => {
    appendEvent({
      hook_event_name: 'TuiToastShow',
      provider:        'opencode',
      session_id:      extractSessionId(input),
      message:         input?.message ?? input?.text ?? null,
    });
  },

  // -------------------------------------------------------------------------
  // Command + file events — explicit named hooks
  // -------------------------------------------------------------------------
  'command.executed': async (input: any) => {
    appendEvent({
      hook_event_name: 'CommandExecuted',
      provider:        'opencode',
      session_id:      extractSessionId(input),
      message:         input?.command ?? input?.name ?? null,
    });
  },

  'file.edited': async (input: any) => {
    appendEvent({
      hook_event_name: 'FileEdited',
      provider:        'opencode',
      session_id:      extractSessionId(input),
      message:         input?.file ?? input?.path ?? null,
    });
  },

  // -------------------------------------------------------------------------
  // Generic catch-all for remaining events (session/message/todo/lsp/server…)
  // SKIP_EVENTS excludes high-noise events and events already handled above.
  // message.part.updated (type:'text') is handled here to accumulate the AI's
  // response text; it's flushed as a single AgentMessage on session.idle.
  // -------------------------------------------------------------------------
  'event': async (ctx: any) => {
    const evt   = ctx?.event ?? ctx ?? {};
    const t: string = evt?.type ?? '';

    if (!t || SKIP_EVENTS.has(t)) { return; }

    const props     = evt?.properties ?? {};
    const sessionId = props?.sessionID ?? props?.id ?? null;
    const errMsg    = props?.error?.message ?? null;

    // --- message.updated: per-turn token usage (v1/legacy bus — the ONLY token
    // source the opencode-cli file plugin actually receives). The assistant
    // Message carries { tokens: { input, output, reasoning, cache }, cost,
    // modelID, finish }. Emit ONE StepEnded per completed assistant turn (deduped
    // by message id) in the same shape the server's HookEventNormalizer::
    // extractUsage consumes, so tokens/context populate the office progress bar.
    if (t === 'message.updated') {
      const info = props?.info ?? null;
      const mid  = info?.id ?? null;
      // Only assistant messages carry usage; wait for completion so tokens are
      // final, and only emit once per message id.
      if (info?.role === 'assistant' && info?.tokens && info?.time?.completed && mid && !emittedUsage.has(mid)) {
        const tk = info.tokens;
        const hasTokens = (tk.input || tk.output || tk.reasoning) ? true : false;
        if (hasTokens) {
          emittedUsage.add(mid);
          if (emittedUsage.size > 500) { emittedUsage.clear(); emittedUsage.add(mid); }
          appendEvent({
            hook_event_name: 'StepEnded',
            provider:        'opencode',
            session_id:      info?.sessionID ?? sessionId,
            message:         info?.finish ?? null,
            tokens:          tk,
            cost:            info?.cost ?? null,
          });
        }
      }
      return; // never fall through to the generic catch-all
    }

    // --- session.next.text.ended: accumulate assistant response text per session ---
    // Fires once per step with the complete generated text. Flushed on session.idle.
    if (t === 'session.next.text.ended') {
      const text = props?.text ?? null;
      if (sessionId && typeof text === 'string' && text.trim()) {
        const prev = sessionText.get(sessionId) ?? '';
        sessionText.set(sessionId, prev ? prev + '\\n\\n' + text : text);
      }
      return; // never emit directly — flushed as AgentMessage on session.idle
    }

    // --- session.next.prompted: the user's prompt text sent to the model ---
    if (t === 'session.next.prompted') {
      const promptText = props?.prompt?.text ?? null;
      appendEvent({
        hook_event_name: 'UserMessage',
        provider:        'opencode',
        session_id:      sessionId,
        message:         typeof promptText === 'string' ? promptText.slice(0, 2000) : null,
      });
      return;
    }

    // --- session.idle: flush accumulated assistant text as AgentMessage ---
    if (t === 'session.idle' && sessionId && sessionText.has(sessionId)) {
      const text = sessionText.get(sessionId)!;
      sessionText.delete(sessionId);
      if (text.trim()) {
        appendEvent({
          hook_event_name: 'AgentMessage',
          provider:        'opencode',
          session_id:      sessionId,
          message:         text.slice(0, 3000),
        });
      }
    }

    // --- session.next.step.ended: token usage + cost ---
    if (t === 'session.next.step.ended') {
      const tokens = props?.tokens ?? null;
      const cost   = props?.cost   ?? null;
      appendEvent({
        hook_event_name: 'StepEnded',
        provider:        'opencode',
        session_id:      sessionId,
        message:         props?.finish ?? null,
        tokens:          tokens,
        cost:            cost,
      });
      return;
    }

    // Generic catch-all — extract message from known session.next.* fields
    const agentName  = props?.agent ?? null;
    const modelId    = props?.model?.id ?? props?.model?.modelID ?? null;
    const reasonText = props?.text ?? null; // session.next.reasoning.ended
    const promptText = props?.prompt?.text ?? null; // fallback
    const message    = errMsg
      ?? reasonText
      ?? promptText
      ?? (agentName && modelId ? \`\${agentName} (\${modelId})\`
         : agentName ? agentName
         : modelId  ? modelId
         : null);

    appendEvent({
      hook_event_name: SESSION_MAP[t] ?? t,
      provider:        'opencode',
      session_id:      sessionId,
      message:         message,
    });
  },
});
`;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Template revision on a plugin's first line: `v<N>` (unversioned marker = 1),
 *  or null when the line is not our marker. */
export function openCodePluginRevision(content: string): number | null {
  const m = /^\/\/ __autodev_opencode_hooks__(?: v(\d+))?\s*$/.exec(content.split('\n', 1)[0] ?? '');
  if (!m) { return null; }
  return m[1] ? Number.parseInt(m[1], 10) : 1;
}

export function isOpenCodeHooksInstalled(workspaceRoot: string): boolean {
  try {
    const content = fs.readFileSync(pluginPath(workspaceRoot), 'utf8');
    // Check both the marker AND that the dir is workspace-scoped (not a stale install).
    // An OLDER template revision is stale → reinstall; the same or a NEWER one
    // (another CLI copy's) counts as installed — never downgraded.
    const expectedDir = path.join(workspaceRoot, '.autodev').replace(/\\/g, '/');
    const rev = openCodePluginRevision(content);
    if (rev === null || rev < OPENCODE_PLUGIN_VERSION || !content.includes(expectedDir)) { return false; }
    // Same revision but different content (hand edit / un-bumped dev build) →
    // repair; a newer revision is another copy's and is left alone.
    return rev > OPENCODE_PLUGIN_VERSION || content === buildPluginContent(workspaceRoot);
  } catch {
    return false;
  }
}

/** Install the plugin — atomically (tmp → rename: opencode never loads a
 *  half-written file), and never over a NEWER revision for the same workspace. */
export function installOpenCodeHooks(workspaceRoot: string): void {
  const dir = pluginDir(workspaceRoot);
  fs.mkdirSync(dir, { recursive: true });
  const file = pluginPath(workspaceRoot);
  try {
    const cur = fs.readFileSync(file, 'utf8');
    const rev = openCodePluginRevision(cur);
    const expectedDir = path.join(workspaceRoot, '.autodev').replace(/\\/g, '/');
    if (rev !== null && rev > OPENCODE_PLUGIN_VERSION && cur.includes(expectedDir)) { return; }
  } catch { /* missing → install */ }
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmp, buildPluginContent(workspaceRoot), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/**
 * Return true if an opencode process is actively writing to the hooks JSONL.
 * Prefers the per-session file when sessionId is known; falls back to the global file.
 */
export function isOpenCodeCliActive(workspaceRoot: string, windowMs = 90_000, sessionId?: string): boolean {
  const safeId = sessionId ? sessionId.replace(/[^a-zA-Z0-9_-]/g, '_') : undefined;
  const perFile = safeId ? path.join(workspaceRoot, '.autodev', `hooks-events-${safeId}.jsonl`) : undefined;
  const jsonlFile = (perFile && fs.existsSync(perFile))
    ? perFile
    : path.join(workspaceRoot, '.autodev', 'hooks-events.jsonl');
  try {
    const stat = fs.statSync(jsonlFile);
    if (Date.now() - stat.mtimeMs > windowMs) { return false; } // stale file
    const lines = fs.readFileSync(jsonlFile, 'utf8').split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const ev = JSON.parse(lines[i]);
        if (ev.provider !== 'opencode') { continue; }
        // If reading global file, filter to the requested session
        if (!perFile && sessionId && ev.session_id && ev.session_id !== sessionId) { continue; }
        const name: string = ev.hook_event_name ?? '';
        if (name === 'Stop' || name === 'StopFailure' || name === 'SessionEnd' || name === 'server.instance.disposed') { return false; }
        return true;
      } catch { continue; }
    }
    return false;
  } catch { return false; }
}

/**
 * Return true if the most recent opencode session exited cleanly (Stop event present).
 * Prefers the per-session file when sessionId is known.
 */
export function openCodeExitedCleanly(workspaceRoot: string, sessionId?: string): boolean {
  const safeId = sessionId ? sessionId.replace(/[^a-zA-Z0-9_-]/g, '_') : undefined;
  const perFile = safeId ? path.join(workspaceRoot, '.autodev', `hooks-events-${safeId}.jsonl`) : undefined;
  const jsonlFile = (perFile && fs.existsSync(perFile))
    ? perFile
    : path.join(workspaceRoot, '.autodev', 'hooks-events.jsonl');
  try {
    const lines = fs.readFileSync(jsonlFile, 'utf8').split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const ev = JSON.parse(lines[i]);
        if (ev.provider !== 'opencode') { continue; }
        if (!perFile && sessionId && ev.session_id && ev.session_id !== sessionId) { continue; }
        const name: string = ev.hook_event_name ?? '';
        if (name === 'Stop' || name === 'StopFailure' || name === 'SessionEnd' || name === 'server.instance.disposed') { return true; }
        return false;
      } catch { continue; }
    }
  } catch { /* file absent */ }
  return false;
}

/**
 * Read the workspace-scoped hooks-events.jsonl and return the session ID from
 * the most recent OpenCode session event.
 * Returns undefined if the file is absent or no session event has been seen yet.
 *
 * @param notBefore  Only consider events with a timestamp >= this ISO string or
 *                   epoch-ms number.  Pass the task-start time to avoid picking
 *                   up stale/foreign sessions from before this dispatch.
 */
export function getOpenCodeSessionIdFromHooks(workspaceRoot: string, notBefore?: string | number): string | undefined {
  const jsonlFile = path.join(workspaceRoot, '.autodev', 'hooks-events.jsonl');
  const cutoff = notBefore
    ? (typeof notBefore === 'number' ? new Date(notBefore).toISOString() : notBefore)
    : undefined;
  try {
    const lines = fs.readFileSync(jsonlFile, 'utf8').split('\n').filter(Boolean);
    // Walk backwards — most recent event first
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const ev = JSON.parse(lines[i]);
        if (ev.provider !== 'opencode') { continue; }
        if (cutoff && ev.timestamp && ev.timestamp < cutoff) { break; } // events are chronological
        const sid: string | undefined = ev.session_id ?? undefined;
        if (sid) { return sid; }
      } catch { /* malformed line */ }
    }
  } catch { /* file absent */ }
  return undefined;
}

export function uninstallOpenCodeHooks(workspaceRoot: string): void {
  const p = pluginPath(workspaceRoot);
  if (!fs.existsSync(p)) { return; }
  try {
    const content = fs.readFileSync(p, 'utf8');
    if (content.includes(PLUGIN_MARKER)) {
      fs.unlinkSync(p);
    }
  } catch { /* ignore */ }
}
