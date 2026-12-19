import * as fs from 'fs';
import * as path from 'path';
import { updateJsonConfig, readJsonConfig } from './core/jsoncFile';
import { attachedPaths, isAttachedRoot, LOOP_ROOT_ENV } from './core/attachedFolder';
import { ensureGitExclude } from './core/projectGitignore';
import { hookPruneSnippet } from './core/hookEventsPrune';

// ---------------------------------------------------------------------------
// Hooks manager — installs/removes autodev command hooks for both:
//   - Claude Code        → <root>/.claude/settings.json   (PascalCase events)
//   - Copilot CLI        → <root>/.github/copilot/settings.json (camelCase events)
// Each hook appends its stdin JSON payload (one event) as a JSONL line to
// <workspaceRoot>/.autodev/hooks-events.jsonl (per workspace — the old shared
// ~/.autodev location was retired in v1.0.72). The task-loop polls that file every 10 s and
// forwards events via WebSocket.
//
// Hooks bodies are Node.js (not Python) — autodev already requires Node.js,
// so we drop the python3 dependency.
// ---------------------------------------------------------------------------

const AUTODEV_MARKER = '__autodev_hooks__';

// Claude Code uses PascalCase event names.
const CLAUDE_HOOK_EVENTS = [
  // Tool lifecycle
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  // Session lifecycle
  'SessionStart',
  'SessionEnd',
  'Setup',
  'Stop',
  'StopFailure',
  // Subagent / teammate
  'SubagentStart',
  'SubagentStop',
  'TeammateIdle',
  // Permissions
  'PermissionRequest',
  'PermissionDenied',
  // User prompt
  'UserPromptSubmit',
  // Tasks
  'TaskCreated',
  'TaskCompleted',
  // Context / workspace
  'CwdChanged',
  'FileChanged',
  'InstructionsLoaded',
  'ConfigChange',
  // Compaction
  'PreCompact',
  'PostCompact',
  // Elicitation
  'Elicitation',
  'ElicitationResult',
  // Worktree
  'WorktreeCreate',
  'WorktreeRemove',
  // General
  'Notification',
] as const;

// Copilot CLI uses camelCase event names. Full list per
// https://docs.github.com/en/enterprise-cloud@latest/copilot/reference/copilot-cli-reference/cli-hooks-reference
const COPILOT_HOOK_EVENTS = [
  'sessionStart',
  'sessionEnd',
  'userPromptSubmitted',
  'preToolUse',
  'postToolUse',
  'postToolUseFailure',
  'agentStop',
  'subagentStart',
  'subagentStop',
  'preCompact',
  'permissionRequest',
  'notification',
  'errorOccurred',
] as const;

/**
 * Path of the JSONL sink for a given workspace.
 *
 * Per-workspace, NOT homedir. When two VS Code instances run on the same
 * machine, they share `os.homedir()` — so a homedir-scoped sink causes both
 * pollers to see (and forward, attributed to themselves) every hook from
 * every instance. The result was hooks from `tester-1` showing up under
 * `A1` in pixel-office because A1's poller read the line first. Scoping
 * the sink to the workspace avoids the cross-talk entirely.
 */
export function hooksJsonlPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.autodev', 'hooks-events.jsonl');
}

// ---------------------------------------------------------------------------
// Hook scripts — written to <workspaceRoot>/.autodev/scripts/ once per
// workspace. Using real files avoids all shell-quoting issues (no node -e
// with embedded JSON, no PowerShell quote-stripping, no base64 tricks).
// ---------------------------------------------------------------------------

const HOOK_SCRIPTS_MARKER = '// __autodev_hooks_script__';

/**
 * Script revision, written into both generated scripts (`… v<N>` on the marker
 * line). Bump it whenever the script bodies change. Scripts are only ever
 * UPGRADED: a file on disk with a LOWER (or no) revision is rewritten, one with
 * the same or a HIGHER revision is left alone — several CLI copies (global npm,
 * the extension's vendored copy, the app bundle) share one workspace, and
 * "rewrite whenever not byte-identical" made them flip-flop (and downgrade) on
 * every start. Writes are atomic (tmp → rename) so a hook spawned mid-write
 * never runs a half-written file.
 *   v2 — stamp `_task_id` / `_turn_id` from `.autodev/current-turn.json` at
 *        WRITE time (docs/HARNESS-API-PLAN.md §4.5); never fail the hook.
 *   v3 — ignore a current-turn.json whose writer `pid` is dead (a SIGKILLed
 *        loop must not leave a stale task stamped on every later line).
 *   v4 — attached folder (`.autodev/settings.json` attachedFolder:true): drop
 *        every event not coming from a process the AutoDev loop started
 *        (AUTODEV_LOOP_ROOT = this workspace), so the user's own Claude /
 *        Copilot sessions in their project never report to the office.
 *        Non-attached workspaces: unchanged.
 *   v5 — cap the sink: after the append, prune it to its newest ~25% when it
 *        is over `hookEvents.maxSizeMb` (default 50 MB; core/hookEventsPrune).
 */
export const HOOK_SCRIPTS_VERSION = 5;

/** Shared JS (embedded in both scripts): the size cap (core/hookEventsPrune). */
const HOOK_PRUNE_JS = hookPruneSnippet();

/**
 * Shared JS (embedded in both scripts): the attached-folder gate. Reads the raw
 * settings text (no JSON parse — a hand-edited/JSONC file must not flip it) next
 * to the JSONL sink; only an `"attachedFolder": true` workspace is gated, and
 * there only a process carrying AUTODEV_LOOP_ROOT=<this root> may write.
 */
const HOOK_LOOP_GATE_JS = `function loopAllowed(jsonlPath) {
  let txt = '';
  try { txt = fs.readFileSync(p.join(p.dirname(jsonlPath), 'settings.json'), 'utf8'); } catch { return true; }
  if (!/"attachedFolder"\\s*:\\s*true/.test(txt)) { return true; }
  const env = process.env['${LOOP_ROOT_ENV}'] || '';
  if (!env) { return false; }
  const canon = (x) => { let r = p.resolve(x); try { r = fs.realpathSync(r); } catch { } return process.platform === 'win32' ? r.toLowerCase().replace(/\\\\/g, '/') : r; };
  return canon(env) === canon(p.dirname(p.dirname(jsonlPath)));
}`;

/**
 * Shared JS (embedded in both scripts): read `<dir of jsonlPath>/current-turn.json`
 * and stamp `_task_id`/`_turn_id` on the event. The keys are ALWAYS written
 * (null between turns, or when the file is missing / corrupt) so a HookBus
 * tailing the file treats the stamp as authoritative. One small sync read —
 * no extra work on the hook's hot path beyond that.
 */
const HOOK_TURN_STAMP_JS = `function stampTurn(d, jsonlPath) {
  let task = null, turn = null;
  try {
    const t = JSON.parse(fs.readFileSync(p.join(p.dirname(jsonlPath), 'current-turn.json'), 'utf8'));
    let live = true;
    if (t && typeof t.pid === 'number' && t.pid > 0) {
      try { process.kill(t.pid, 0); } catch (e) { live = !!e && e.code === 'EPERM'; }
    }
    if (live && t && typeof t.task_id === 'string') { task = t.task_id; }
    if (live && t && typeof t.turn_id === 'string') { turn = t.turn_id; }
  } catch { }
  if (!Object.prototype.hasOwnProperty.call(d, '_task_id')) { d._task_id = task; d._turn_id = turn; }
  else if (!Object.prototype.hasOwnProperty.call(d, '_turn_id')) { d._turn_id = null; }
}`;

/** Content of hook-append.js — reads stdin JSON, optionally overrides
 *  hook/provider fields, stamps the current task/turn, then appends to the
 *  JSONL sink. Never exits non-zero (a telemetry hook must not fail the agent).
 *  Args: <jsonlPath> [injectEvent] [injectProvider] */
const HOOK_APPEND_SCRIPT = `${HOOK_SCRIPTS_MARKER} v${HOOK_SCRIPTS_VERSION}
// Reads one JSON event from stdin and appends it to <jsonlPath>.
// Args: <jsonlPath> [injectEvent] [injectProvider]
// Compatible with both CJS and ESM host packages (uses createRequire shim).
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const fs = require('fs'), p = require('path');
const [,, jsonlPath, injectEvent, injectProvider] = process.argv;
${HOOK_TURN_STAMP_JS}
${HOOK_LOOP_GATE_JS}
${HOOK_PRUNE_JS}
let s = '';
process.stdin.on('data', c => s += c).on('end', () => {
  try {
    if (!loopAllowed(jsonlPath)) { return; }
    let d;
    try { d = JSON.parse(s); } catch (e) { d = null; }
    if (!d || typeof d !== 'object' || Array.isArray(d)) { d = { _raw: s.replace(/[\\r\\n]+/g, ' ') }; }
    if (injectEvent)    { d.hook     = injectEvent; }
    if (injectProvider) { d.provider = injectProvider; }
    d.timestamp = new Date().toISOString();
    stampTurn(d, jsonlPath);
    fs.mkdirSync(p.dirname(jsonlPath), { recursive: true });
    fs.appendFileSync(jsonlPath, JSON.stringify(d) + '\\n');
    autodevPruneHookFile(fs, jsonlPath, require('os').homedir(), process.env);
  } catch { }
});
`;

/** Content of hook-event.js — reads a payload from a temp JSON file, stamps
 *  the current task/turn, appends it to the JSONL sink, then deletes the temp
 *  file. Args: <jsonlPath> <payloadFile> */
const HOOK_EVENT_SCRIPT = `${HOOK_SCRIPTS_MARKER} v${HOOK_SCRIPTS_VERSION}
// Reads a synthetic event payload from <payloadFile>, appends to <jsonlPath>,
// then deletes the temp payload file.
// Args: <jsonlPath> <payloadFile>
// Compatible with both CJS and ESM host packages (uses createRequire shim).
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const fs = require('fs'), p = require('path');
const [,, jsonlPath, payloadFile] = process.argv;
${HOOK_TURN_STAMP_JS}
${HOOK_LOOP_GATE_JS}
${HOOK_PRUNE_JS}
try {
  if (!loopAllowed(jsonlPath)) { throw 0; }
  const d = JSON.parse(fs.readFileSync(payloadFile, 'utf8'));
  d.timestamp = new Date().toISOString();
  stampTurn(d, jsonlPath);
  fs.mkdirSync(p.dirname(jsonlPath), { recursive: true });
  fs.appendFileSync(jsonlPath, JSON.stringify(d) + '\\n');
  autodevPruneHookFile(fs, jsonlPath, require('os').homedir(), process.env);
} catch { } finally {
  try { fs.unlinkSync(payloadFile); } catch { }
}
`;

/** Test seam: the exact generated script bodies. */
export function hookScriptBodies(): { append: string; event: string } {
  return { append: HOOK_APPEND_SCRIPT, event: HOOK_EVENT_SCRIPT };
}

function hookScriptsDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.autodev', 'scripts');
}

const HOOK_SCRIPT_REVISION_RE = /^\/\/ __autodev_hooks_script__(?: v(\d+))?\s*$/;

/**
 * Revision of a generated hook script on disk: its `v<N>` (an unversioned
 * marker = 1), or null when the file is missing / not one of ours.
 */
export function hookScriptRevisionOnDisk(file: string): number | null {
  let head: string;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(128);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      head = buf.subarray(0, n).toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return null; }
  const m = HOOK_SCRIPT_REVISION_RE.exec(head.split('\n', 1)[0] ?? '');
  if (!m) { return null; }
  return m[1] ? Number.parseInt(m[1], 10) : 1;
}

/** Atomic text write (tmp in the same dir → rename): readers see old or new, never half. */
function writeFileAtomic(file: string, body: string): void {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/**
 * Does `file` need (re)writing with `body`? Missing / not ours / an OLDER
 * revision → yes; the SAME revision with different content (hand-edited,
 * truncated, or a dev build that did not bump the revision) → yes, repair it;
 * a NEWER revision (another CLI copy's) → never (no downgrade).
 */
function hookScriptNeedsWrite(file: string, body: string): boolean {
  const rev = hookScriptRevisionOnDisk(file);
  if (rev === null || rev < HOOK_SCRIPTS_VERSION) { return true; }
  if (rev > HOOK_SCRIPTS_VERSION) { return false; }
  try { return fs.readFileSync(file, 'utf8') !== body; } catch { return true; }
}

/** Write the two hook script files to .autodev/scripts/ — UPGRADE-only: a file
 *  is (atomically) written when it is missing, not ours, or carries an older
 *  revision; the same or a newer revision is left untouched (never downgrade).
 *  Safe to call on every install — idempotent and fast. Returns true when
 *  something was written. */
function ensureHookScripts(workspaceRoot: string): boolean {
  const dir = hookScriptsDir(workspaceRoot);
  fs.mkdirSync(dir, { recursive: true });
  let wrote = false;
  for (const [name, body] of [['hook-append.mjs', HOOK_APPEND_SCRIPT], ['hook-event.mjs', HOOK_EVENT_SCRIPT]] as const) {
    const file = path.join(dir, name);
    if (!hookScriptNeedsWrite(file, body)) { continue; }
    writeFileAtomic(file, body);
    wrote = true;
  }
  return wrote;
}

/**
 * Upgrade `.autodev/scripts/hook-*.mjs` when they are missing or carry an
 * OLDER revision than this CLI's HOOK_SCRIPTS_VERSION (never downgrades a newer
 * one written by another CLI copy). Called by the `are*HooksInstalled` checks
 * when the settings entries are current — the settings commands embed only the
 * script PATH, so without this an existing install would keep running the old
 * script body forever. Returns true when something was rewritten. Never throws.
 */
export function refreshHookScriptsIfStale(workspaceRoot: string): boolean {
  try {
    const dir = hookScriptsDir(workspaceRoot);
    if (!hookScriptNeedsWrite(path.join(dir, 'hook-append.mjs'), HOOK_APPEND_SCRIPT)
      && !hookScriptNeedsWrite(path.join(dir, 'hook-event.mjs'), HOOK_EVENT_SCRIPT)) { return false; }
    return ensureHookScripts(workspaceRoot);
  } catch { return false; }
}

/** Quote a file path for use in a shell command (handles spaces).  Uses
 *  forward slashes so the path works in both bash and PowerShell on Windows. */
function shellQuotePath(p_: string): string {
  return `"${p_.replace(/\\/g, '/')}"`;
}

/** Look for a real `node` executable on PATH (absolute path). Returns null if
 *  none is found. Used only when process.execPath is NOT a plain node binary
 *  (i.e. we're running inside an Electron host — see hookNodeBinary). */
function resolveNodeOnPath(): string | null {
  const isWin = process.platform === 'win32';
  const names = isWin ? ['node.exe', 'node.cmd', 'node'] : ['node'];
  const dirs = (process.env.PATH ?? '').split(isWin ? ';' : ':').filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const full = path.join(dir, name);
      try { if (fs.existsSync(full)) { return full; } } catch { /* ignore */ }
    }
  }
  return null;
}

/** Basename looks like a genuine Node runtime (node / nodejs, optional .exe). */
function isNodeBasename(exe: string): boolean {
  return /^node(js)?(\.exe)?$/i.test(path.basename(exe));
}

/**
 * Absolute path to a real Node runtime to bake into a hook command.
 *
 * `process.execPath` is normally the node binary — but when the CLI's
 * hooksManager runs inside an Electron host (the VS Code extension, whose
 * extension host IS Electron), execPath is the `code`/electron binary. Baking
 * THAT into a hook command is the "constantly opens VS Code" bug: Claude/Copilot
 * run the hook command on every tool event, and an Electron binary invoked with a
 * script argument OPENS A VS CODE WINDOW instead of executing the script — it only
 * behaves as node when ELECTRON_RUN_AS_NODE=1 is set. So:
 *   - real node execPath        → use it (an absolute path, always resolvable).
 *   - Electron execPath         → resolve a genuine `node` on PATH (also absolute,
 *                                 so the hook's own minimal PATH is irrelevant).
 * Only if no real node is found do we fall back to execPath, which nodeExec()
 * then forces into node mode via ELECTRON_RUN_AS_NODE=1.
 */
function hookNodeBinary(): string {
  const exe = process.execPath;
  if (isNodeBasename(exe) && !process.versions.electron) { return exe; }
  return resolveNodeOnPath() ?? exe;
}

/** Use a real Node runtime for hook subprocesses.
 * Copilot hook subprocesses can have a minimal PATH (especially on headless
 * hosts), so we bake an ABSOLUTE node path rather than relying on bare `node`.
 * When only an Electron binary is available (no node on PATH), force it to act
 * as node so the hook never spawns an editor window. */
function nodeExec(): string {
  const bin = hookNodeBinary();
  const quoted = shellQuotePath(bin);
  // If the only runtime we could bake is the Electron binary itself, it must run
  // with ELECTRON_RUN_AS_NODE=1 or every hook event opens VS Code.
  const isElectronFallback = bin === process.execPath && (!!process.versions.electron || !isNodeBasename(bin));
  if (!isElectronFallback) { return quoted; }
  // POSIX shells accept a `VAR=val cmd` prefix. On the (rare) Windows case where
  // node is unresolvable under Electron, emit the bare path — node.exe is almost
  // always on PATH there, so this branch effectively never runs.
  return process.platform === 'win32' ? quoted : `ELECTRON_RUN_AS_NODE=1 ${quoted}`;
}

/** Shell command for Claude Code — Claude already includes hook_event_name in
 *  the stdin payload, so we don't need to inject anything. */
function claudeHookCommand(workspaceRoot: string): string {
  const script  = path.join(hookScriptsDir(workspaceRoot), 'hook-append.mjs');
  const jsonl   = hooksJsonlPath(workspaceRoot);
  return `${nodeExec()} ${shellQuotePath(script)} ${shellQuotePath(jsonl)}`;
}

/** Shell command for one Copilot CLI event — Copilot doesn't include the
 *  event name in stdin, so we pass it as an argument. */
function copilotHookCommand(eventName: string, workspaceRoot: string): string {
  const script  = path.join(hookScriptsDir(workspaceRoot), 'hook-append.mjs');
  const jsonl   = hooksJsonlPath(workspaceRoot);
  return `${nodeExec()} ${shellQuotePath(script)} ${shellQuotePath(jsonl)} ${JSON.stringify(eventName)} "copilot-cli"`;
}

/** Same command as copilotHookCommand but uses Windows-native path separators
 *  so that PowerShell can execute it without WSL path translation issues.
 *  On Windows, copilot runs "bash" hooks via WSL which cannot resolve h:/...
 *  paths; the "powershell" field runs natively and handles them correctly. */
function copilotPowershellHookCommand(eventName: string, workspaceRoot: string): string {
  // PowerShell handles forward-slash quoted paths fine — same command string.
  return copilotHookCommand(eventName, workspaceRoot);
}

/** Returns a shell command that synthesises a hook event with no stdin payload.
 *  Writes the payload to a small temp JSON file in .autodev/scripts/ so that
 *  no shell quoting of JSON is required (avoids PowerShell stripping quotes).
 *  `workspaceRoot` controls which workspace's JSONL sink the hook writes to. */
export function getManualHookCmd(provider: string, hookEvent: string, workspaceRoot: string, sessionName?: string): string {
  ensureHookScripts(workspaceRoot);
  const payload = { hook: hookEvent, provider, _session_name: sessionName ?? '' };
  // Write payload to a temp file — avoids any shell quoting of JSON
  const scriptsDir = hookScriptsDir(workspaceRoot);
  fs.mkdirSync(scriptsDir, { recursive: true });
  const payloadFile = path.join(scriptsDir, `evt-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(payloadFile, JSON.stringify(payload), 'utf8');
  const script = path.join(scriptsDir, 'hook-event.mjs');
  const jsonl  = hooksJsonlPath(workspaceRoot);
  return `${nodeExec()} ${shellQuotePath(script)} ${shellQuotePath(jsonl)} ${shellQuotePath(payloadFile)}`;
}

// ---------------------------------------------------------------------------
// Claude Code hooks  (.claude/settings.json)
// ---------------------------------------------------------------------------

function claudeSettingsPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.claude', 'settings.json');
}

/** JSONC-aware READ (unparseable/missing → {}). Never write its result back — use updateJsonConfig, which refuses an unparseable file. */
function readJson(filePath: string): any {
  const r = readJsonConfig(filePath);
  return r.ok ? r.value : {};
}

/** Hook events that were once registered by autodev but have since been removed from Claude Code. */
const OBSOLETE_HOOK_EVENTS = ['PostToolBatch', 'UserPromptExpansion'] as const;

/** Remove autodev entries for any obsolete or unrecognised hook events from a hooks object in-place. */
function purgeObsoleteHooks(hooks: Record<string, any[]>): void {
  for (const ev of OBSOLETE_HOOK_EVENTS) {
    if (!hooks[ev]) { continue; }
    hooks[ev] = hooks[ev].filter((g: any) => !g[AUTODEV_MARKER]);
    if (hooks[ev].length === 0) { delete hooks[ev]; }
  }
}

/**
 * True if the entry's command writes to *this* workspace's JSONL sink.
 * Legacy entries from <= v1.0.71 wrote to `os.homedir()/.autodev/...` (shared
 * across every VS Code instance on the host) — we treat those as not
 * installed so the install flow naturally migrates them on next call.
 */
function isCurrentClaudeEntry(group: any, workspaceRoot: string): boolean {
  if (!group || group[AUTODEV_MARKER] !== true) return false;
  const cmd = group.hooks?.[0]?.command;
  if (typeof cmd !== 'string') return false;
  const expectedSink = hooksJsonlPath(workspaceRoot).replace(/\\/g, '/');
  const expectedNode = hookNodeBinary().replace(/\\/g, '/');
  // Also require the .mjs extension so legacy .js installs are re-migrated.
  // Match on the resolved node binary (not raw execPath): an entry baked with the
  // Electron binary is thus seen as stale and re-installed with a real node path.
  return cmd.includes(JSON.stringify(expectedSink))
    && cmd.includes('hook-append.mjs')
    && cmd.includes(expectedNode);
}

export function areClaudeHooksInstalled(workspaceRoot: string): boolean {
  const filePath = claudeSettingsPath(workspaceRoot);
  const raw = readJson(filePath);
  const hooks = raw?.hooks ?? {};

  // Silently clean up obsolete entries whenever we check
  const hadObsolete = OBSOLETE_HOOK_EVENTS.some(ev => (hooks[ev] ?? []).some((g: any) => g[AUTODEV_MARKER]));
  if (hadObsolete && raw?.hooks) {
    try {
      updateJsonConfig(filePath, (cfg: any) => {
        if (!cfg.hooks) { return false; }
        purgeObsoleteHooks(cfg.hooks);
        if (Object.keys(cfg.hooks).length === 0) { delete cfg.hooks; }
      }, { trailingNewline: false });
    } catch { /* unparseable / unwritable — leave it */ }
  }

  // Collect every autodev-marked group across all events
  const allAutodev = CLAUDE_HOOK_EVENTS.flatMap(ev =>
    ((hooks[ev] ?? []) as any[]).filter(g => g[AUTODEV_MARKER] === true)
  );
  if (allAutodev.length === 0) return false;
  // Treat as "not installed" if ANY autodev entry is stale (legacy
  // homedir-pointing form, or any other shape) so the migration step
  // re-runs and overwrites the lot with the current per-workspace form.
  const current = allAutodev.every(g => isCurrentClaudeEntry(g, workspaceRoot));
  // Entries are current → make sure the scripts they run are too.
  if (current) { refreshHookScriptsIfStale(workspaceRoot); }
  return current;
}

/** Put AutoDev's hook groups (one per Claude event) into a settings object's `hooks`. */
function addClaudeHookGroups(cfg: any, workspaceRoot: string): void {
  const hooks = cfg.hooks ?? {};
  purgeObsoleteHooks(hooks);
  const claudeCmd = claudeHookCommand(workspaceRoot);
  for (const ev of CLAUDE_HOOK_EVENTS) {
    const groups = ((hooks[ev] ?? []) as any[]).filter(g => !g[AUTODEV_MARKER]);
    groups.push({
      [AUTODEV_MARKER]: true,
      matcher: '',
      hooks: [{ type: 'command', command: claudeCmd }],
    });
    hooks[ev] = groups;
  }
  cfg.hooks = hooks;
}

/** Remove AutoDev's hook groups from a settings object. Returns false when there were none. */
function removeClaudeHookGroups(cfg: any): boolean {
  if (!cfg.hooks) { return false; }
  const had = JSON.stringify(cfg.hooks).includes(AUTODEV_MARKER);
  purgeObsoleteHooks(cfg.hooks);
  for (const ev of CLAUDE_HOOK_EVENTS) {
    if (!cfg.hooks[ev]) { continue; }
    cfg.hooks[ev] = (cfg.hooks[ev] as any[]).filter(g => !g[AUTODEV_MARKER]);
    if (cfg.hooks[ev].length === 0) { delete cfg.hooks[ev]; }
  }
  if (Object.keys(cfg.hooks).length === 0) { delete cfg.hooks; }
  return had;
}

export function installClaudeHooks(workspaceRoot: string): void {
  // Attached folder: never the tracked .claude/settings.json (whoever calls).
  if (isAttachedRoot(workspaceRoot)) { installAttachedHooks(workspaceRoot); return; }
  ensureHookScripts(workspaceRoot);
  // JSONC-aware; refuses (throws ConfigParseError) an unparseable settings.json
  // instead of replacing it with just our hooks.
  updateJsonConfig(claudeSettingsPath(workspaceRoot), (cfg) => { addClaudeHookGroups(cfg, workspaceRoot); }, { trailingNewline: false, warnRoot: workspaceRoot });
}

export function uninstallClaudeHooks(workspaceRoot: string): void {
  const filePath = claudeSettingsPath(workspaceRoot);
  if (!fs.existsSync(filePath)) { return; }
  updateJsonConfig(filePath, (cfg) => (removeClaudeHookGroups(cfg) ? undefined : false), { trailingNewline: false });
}

// ---------------------------------------------------------------------------
// Copilot CLI hooks  (.github/copilot/settings.json)
//
// Copilot CLI loads repo settings from `.github/copilot/settings.json` and
// `.github/copilot/settings.local.json`. The `hooks` field there has the
// shape:
//   { "<eventName>": [ { type, bash, powershell?, cwd?, timeoutSec? }, ... ] }
// Copilot doesn't support a per-entry "marker" field like Claude does (it
// validates each command strictly), so we identify our own entries by
// inspecting the `bash` command for our HOOK_COMMAND fingerprint.
// ---------------------------------------------------------------------------

function copilotSettingsPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.github', 'copilot', 'settings.json');
}

/**
 * True if the entry was installed by autodev (matches our HOOK_COMMAND, in
 * either the legacy homedir form or the per-workspace form). The legacy
 * command built the path via `p.join(h,".autodev","hooks-events.jsonl")` —
 * separate strings, no slash between them — so a literal `.autodev/...`
 * substring check would miss it. We match on the basename instead, which
 * appears in both forms (legacy as a separate quoted string, current as
 * part of the JSON-stringified absolute path).
 */
function isAutodevCopilotEntry(entry: any): boolean {
  const cmd = entry?.bash ?? entry?.powershell ?? '';
  return typeof cmd === 'string'
    && cmd.includes('hooks-events.jsonl')
    && cmd.includes('.autodev');
}

/** True if the entry's bash/powershell command writes to *this* workspace's JSONL sink. */
function isCurrentCopilotEntry(entry: any, workspaceRoot: string): boolean {
  if (!isAutodevCopilotEntry(entry)) return false;
  const expectedSink = hooksJsonlPath(workspaceRoot).replace(/\\/g, '/');
  const expectedNode = hookNodeBinary().replace(/\\/g, '/');
  const cmd = entry?.bash ?? entry?.powershell ?? '';
  // Also require the .mjs extension so legacy .js installs are re-migrated.
  // Also require the powershell field (added in v1.0.218) so Windows installs
  // without it are treated as stale and re-installed with both fields.
  return typeof cmd === 'string'
    && cmd.includes(JSON.stringify(expectedSink))
    && cmd.includes('hook-append.mjs')
    && cmd.includes(expectedNode)
    && typeof entry?.powershell === 'string';
}

export function areCopilotHooksInstalled(workspaceRoot: string): boolean {
  const filePath = copilotSettingsPath(workspaceRoot);
  const raw = readJson(filePath);
  const hooks = raw?.hooks ?? {};
  const allAutodev = COPILOT_HOOK_EVENTS.flatMap(ev =>
    ((hooks[ev] ?? []) as any[]).filter(isAutodevCopilotEntry)
  );
  if (allAutodev.length === 0) return false;
  // Same migration trigger as Claude: any stale entry → reinstall.
  const current = allAutodev.every(e => isCurrentCopilotEntry(e, workspaceRoot));
  if (current) { refreshHookScriptsIfStale(workspaceRoot); }
  return current;
}

/** Put AutoDev's Copilot hook entries into a settings object's `hooks`. */
function addCopilotHookEntries(cfg: any, workspaceRoot: string): void {
  const hooks = cfg.hooks ?? {};
  for (const ev of COPILOT_HOOK_EVENTS) {
    const existing = ((hooks[ev] ?? []) as any[]).filter(e => !isAutodevCopilotEntry(e));
    existing.push({
      type: 'command',
      // bash: used by copilot on Linux/macOS (and by Git Bash on Windows)
      bash: copilotHookCommand(ev, workspaceRoot),
      // powershell: used by copilot on Windows — WSL bash cannot resolve
      // Windows drive-letter paths (h:/...) so we supply a native PS command.
      powershell: copilotPowershellHookCommand(ev, workspaceRoot),
      timeoutSec: 30,
    });
    hooks[ev] = existing;
  }
  cfg.hooks = hooks;
}

function removeCopilotHookEntries(cfg: any): boolean {
  if (!cfg.hooks) { return false; }
  let had = false;
  for (const ev of COPILOT_HOOK_EVENTS) {
    if (!cfg.hooks[ev]) { continue; }
    const kept = (cfg.hooks[ev] as any[]).filter(e => !isAutodevCopilotEntry(e));
    if (kept.length !== cfg.hooks[ev].length) { had = true; }
    cfg.hooks[ev] = kept;
    if (cfg.hooks[ev].length === 0) { delete cfg.hooks[ev]; }
  }
  if (Object.keys(cfg.hooks).length === 0) { delete cfg.hooks; }
  return had;
}

export function installCopilotHooks(workspaceRoot: string): void {
  // Attached folder: never the tracked .github/copilot/settings.json.
  if (isAttachedRoot(workspaceRoot)) { installAttachedHooks(workspaceRoot, { copilot: true }); return; }
  ensureHookScripts(workspaceRoot);
  updateJsonConfig(copilotSettingsPath(workspaceRoot), (cfg) => { addCopilotHookEntries(cfg, workspaceRoot); }, { trailingNewline: false, warnRoot: workspaceRoot });
}

export function uninstallCopilotHooks(workspaceRoot: string): void {
  const filePath = copilotSettingsPath(workspaceRoot);
  if (!fs.existsSync(filePath)) { return; }
  updateJsonConfig(filePath, (cfg) => (removeCopilotHookEntries(cfg) ? undefined : false), { trailingNewline: false });
}

// ---------------------------------------------------------------------------
// Attached folder (the user's own project) — hooks for the LOOP's processes only
//
//   Claude : hooks go into `.autodev/claude-settings.json`, handed to the loop's
//            claude with `--settings` — the tracked .claude/settings.json and
//            .claude/settings.local.json are never written.
//   Copilot: Copilot has no per-process settings flag, so (only when the loop
//            runs a copilot provider) the hooks go into the LOCAL, git-excluded
//            `.github/copilot/settings.local.json`, never the tracked
//            settings.json. The user's own copilot sessions also load that
//            file, but the v4 hook script drops every event not carrying
//            AUTODEV_LOOP_ROOT, so they never report to the office.
// Any AutoDev hook entries an older CLI left in the TRACKED settings files of
// an attached folder are removed (only when present — otherwise untouched).
// ---------------------------------------------------------------------------

const COPILOT_LOCAL_SETTINGS_REL = '.github/copilot/settings.local.json';

export function installAttachedHooks(workspaceRoot: string, opts: { copilot?: boolean } = {}): void {
  ensureHookScripts(workspaceRoot);
  updateJsonConfig(attachedPaths(workspaceRoot).claudeSettings, (cfg) => { addClaudeHookGroups(cfg, workspaceRoot); }, { secure: true });
  if (opts.copilot) {
    ensureGitExclude(workspaceRoot, [COPILOT_LOCAL_SETTINGS_REL]);
    updateJsonConfig(path.join(workspaceRoot, COPILOT_LOCAL_SETTINGS_REL), (cfg) => { addCopilotHookEntries(cfg, workspaceRoot); }, { trailingNewline: false });
  }
  // Clean up a previous (pre-low-footprint) install in the tracked files.
  for (const [file, remove] of [
    [claudeSettingsPath(workspaceRoot), removeClaudeHookGroups],
    [copilotSettingsPath(workspaceRoot), removeCopilotHookEntries],
  ] as const) {
    if (!fs.existsSync(file)) { continue; }
    try { updateJsonConfig(file, (cfg) => (remove(cfg) ? undefined : false), { trailingNewline: false }); } catch { /* leave it */ }
  }
}

export function areAttachedHooksInstalled(workspaceRoot: string, opts: { copilot?: boolean } = {}): boolean {
  const raw = readJson(attachedPaths(workspaceRoot).claudeSettings);
  const groups = CLAUDE_HOOK_EVENTS.flatMap(ev => ((raw?.hooks?.[ev] ?? []) as any[]).filter(g => g[AUTODEV_MARKER] === true));
  if (groups.length === 0 || !groups.every(g => isCurrentClaudeEntry(g, workspaceRoot))) { return false; }
  if (opts.copilot) {
    const c = readJson(path.join(workspaceRoot, COPILOT_LOCAL_SETTINGS_REL));
    const entries = COPILOT_HOOK_EVENTS.flatMap(ev => ((c?.hooks?.[ev] ?? []) as any[]).filter(isAutodevCopilotEntry));
    if (entries.length === 0 || !entries.every(e => isCurrentCopilotEntry(e, workspaceRoot))) { return false; }
  }
  // Tracked files must carry no AutoDev hooks in an attached folder.
  if (JSON.stringify(readJson(claudeSettingsPath(workspaceRoot))?.hooks ?? {}).includes(AUTODEV_MARKER)) { return false; }
  refreshHookScriptsIfStale(workspaceRoot);
  return true;
}

// ---------------------------------------------------------------------------
// Combined helpers — install/uninstall both Claude + Copilot in one call so
// the user doesn't have to think about which provider they're running.
// ---------------------------------------------------------------------------

export function installHooks(scope: 'project' | 'global', workspaceRoot: string): void {
  // Scope arg kept for backwards compatibility — always project now.
  void scope;
  if (isAttachedRoot(workspaceRoot)) { installAttachedHooks(workspaceRoot); return; }
  installClaudeHooks(workspaceRoot);
  installCopilotHooks(workspaceRoot);
}

export function uninstallHooks(scope: 'project' | 'global', workspaceRoot: string): void {
  void scope;
  if (isAttachedRoot(workspaceRoot)) {
    const f = attachedPaths(workspaceRoot).claudeSettings;
    if (fs.existsSync(f)) { try { updateJsonConfig(f, (cfg) => (removeClaudeHookGroups(cfg) ? undefined : false), { secure: true }); } catch { /* ignore */ } }
    const c = path.join(workspaceRoot, COPILOT_LOCAL_SETTINGS_REL);
    if (fs.existsSync(c)) { try { updateJsonConfig(c, (cfg) => (removeCopilotHookEntries(cfg) ? undefined : false), { trailingNewline: false }); } catch { /* ignore */ } }
  }
  uninstallClaudeHooks(workspaceRoot);
  uninstallCopilotHooks(workspaceRoot);
}

export function areHooksInstalled(scope: 'project' | 'global', workspaceRoot: string): boolean {
  void scope;
  if (isAttachedRoot(workspaceRoot)) { return areAttachedHooksInstalled(workspaceRoot); }
  // Either side counts as "installed" — the UI shows a single combined state.
  return areClaudeHooksInstalled(workspaceRoot) || areCopilotHooksInstalled(workspaceRoot);
}
