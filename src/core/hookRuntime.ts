import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Hook commands must run a real Node binary. An editor or Electron app
 * (VS Code's `code`, Cursor, the AutoDev desktop app, …) opens a window on
 * every tool event instead of executing the script.
 *
 * `ELECTRON_RUN_AS_NODE=1` is not used. It is not a safe fallback:
 *   - Windows shells do not accept a `VAR=val cmd` prefix, so the old code
 *     wrote the bare app path and every event launched the host.
 *   - Packaged Electron apps can disable the RunAsNode fuse, and the env var
 *     is then ignored — the app window still opens.
 * A missing hook is safer than a hook that steals focus. When no node runtime
 * can be resolved, callers install nothing and repair deletes the bad entries.
 */

/** Set by the desktop app: no real node exists, do not install hooks. */
export const SKIP_HOOKS_ENV = 'AUTODEV_SKIP_HOOKS';
/** Set by the desktop app: the absolute node binary hook commands should name. */
export const HOOK_NODE_ENV = 'AUTODEV_HOOK_NODE';

export const NO_SAFE_NODE_WARNING =
  'AutoDev hooks not installed: no Node.js runtime found (refusing to run an editor or app binary).';

/** Scripts that mark a command as one AutoDev installed. */
export const HOOK_SCRIPT_MARKERS = ['hook-append.mjs', 'hook-event.mjs'] as const;

/**
 * Workspace files that can hold AutoDev hook commands.
 * The attached-folder loop stores Claude hooks in `.autodev/claude-settings.json`.
 */
export const HOOK_CONFIG_REL_PATHS = [
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.github/copilot/settings.json',
  '.github/copilot/settings.local.json',
  '.autodev/claude-settings.json',
] as const;

const EDITOR_BASENAMES = new Set([
  'code', 'code.exe',
  'code-insiders', 'code-insiders.exe',
  'code - insiders', 'code - insiders.exe',
  'cursor', 'cursor.exe',
  'windsurf', 'windsurf.exe',
  'codium', 'codium.exe',
  'vscodium', 'vscodium.exe',
  'electron', 'electron.exe',
  'autodev-app', 'autodev-app.exe',
  'autodev.exe',
]);

export interface RuntimeCheckOpts {
  /** Resolve a path the way `fs.realpath` would. Return null when it cannot. */
  realpath?: (p: string) => string | null;
}

export interface HookFileReport {
  file: string;
  /** AutoDev commands whose runtime is not node, counted before any edit. */
  bad: number;
  rewritten: number;
  removed: number;
  unparseable: boolean;
  /** File text mentions an AutoDev hook script (even if it does not parse). */
  mentionsHooks: boolean;
  runtimes: string[];
  backup?: string;
}

export interface HookRepairReport {
  files: HookFileReport[];
  /** Set when a bad command was seen and no safe node runtime is available. */
  warning?: string;
}

export interface RepairHooksOpts {
  /**
   * Write the repair. Default true.
   * `false` only reports (hooks doctor without `--fix`).
   */
  fix?: boolean;
  /**
   * Node binary to bake in. Pass `null` to force the "no node" path.
   * Omit to resolve one from this process.
   */
  nodeBin?: string | null;
  realpath?: (p: string) => string | null;
}

/** Quote a path for a hook command. Forward slashes, double quotes. */
export function quoteHookPath(p: string): string {
  return `"${p.replace(/\\/g, '/')}"`;
}

/** True when the file name is `node` / `nodejs`, optional `.exe` or `.cmd`. */
export function isNodeBasename(exe: string): boolean {
  return /^node(js)?(\.exe|\.cmd)?$/i.test(path.posix.basename(normalizeSlashes(exe)));
}

function normalizeSlashes(p: string): string {
  return p.replace(/\\/g, '/');
}

function basenameOf(exe: string): string {
  const norm = normalizeSlashes(exe);
  const base = norm.split('/').pop() ?? norm;
  return base.toLowerCase();
}

/**
 * True when this path is an editor, an Electron binary, or the AutoDev
 * desktop app — by basename and by well-known path shapes. Not a comparison
 * with `process.execPath`.
 */
export function isEditorOrAppBinary(exe: string): boolean {
  const norm = normalizeSlashes(exe.trim());
  if (!norm) { return false; }
  const base = basenameOf(norm);
  if (EDITOR_BASENAMES.has(base)) { return true; }
  // Linux packages: /usr/share/code/code and code-insiders.
  if (/\/usr\/share\/code\/code(-insiders)?$/i.test(norm)) { return true; }
  // macOS app bundles: …/App.app/Contents/MacOS/Electron (and Code, Cursor, …).
  if (/\/contents\/macos\/electron$/i.test(norm)) { return true; }
  if (/\/contents\/macos\/(code|code - insiders|cursor|windsurf|vscodium|codium|autodev|autodev-app)$/i.test(norm)) { return true; }
  // AutoDev desktop app (product binary), not the `autodev` CLI script.
  if (/autodev\.app\/contents\/macos\//i.test(norm)) { return true; }
  if (/\/autodev-app\/(?:.*\/)?autodev-app(\.exe)?$/i.test(norm)) { return true; }
  if (/\/autodev\/autodev\.exe$/i.test(norm)) { return true; }
  return false;
}

function defaultRealpath(p: string): string | null {
  try {
    if (!fs.existsSync(p)) { return null; }
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * True when a hook must not invoke this program.
 * A node basename is safe unless it is an editor path, or `realpath` lands on one
 * (a `node` symlink to the VS Code binary). Every other runtime is unsafe.
 */
export function isUnsafeHookRuntime(exe: string, opts?: RuntimeCheckOpts): boolean {
  const cleaned = stripSurroundingQuotes(exe.trim());
  if (!cleaned) { return true; }
  const resolve = opts?.realpath ?? defaultRealpath;
  const real = resolve(cleaned);
  const candidates = real && real !== cleaned ? [cleaned, real] : [cleaned];
  // Editor basename or path shape, including a `node` symlink whose real file
  // is an editor. A versioned node (`node-22`) is not an editor, so it stays.
  if (candidates.some((p) => isEditorOrAppBinary(p))) { return true; }
  // bash, python, the AutoDev CLI, and any other program are not a node runtime.
  return !isNodeBasename(cleaned);
}

/**
 * True when a hook command runs one of AutoDev's generated scripts, i.e. the
 * script path sits under a workspace's `.autodev/scripts/`. A user's own hook
 * that happens to be named `hook-event.mjs` (run with bun, deno, a shell …) is
 * not ours and must never be rewritten or removed.
 */
export function isAutodevHookCommand(command: string): boolean {
  const norm = normalizeSlashes(command);
  return HOOK_SCRIPT_MARKERS.some((m) => norm.includes(`.autodev/scripts/${m}`));
}

/** Loose text check for an unparseable file: does it mention a hook script at all? */
function mentionsHookScript(text: string): boolean {
  return HOOK_SCRIPT_MARKERS.some((m) => text.includes(m));
}

/** First program token of a hook command, after leading `KEY=VAL` assignments. */
export function hookCommandRuntime(command: string): string | null {
  const { rest } = splitLeadingEnv(command.trim());
  return firstToken(rest);
}

/**
 * Replace the program token with `nodeBin` and drop a leading
 * `ELECTRON_RUN_AS_NODE` assignment. Other env prefixes are kept.
 */
export function rewriteHookRuntime(command: string, nodeBin: string): string {
  let s = command.trim();
  const kept: string[] = [];
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(s)) {
    const consumed = consumeEnvAssignment(s);
    const key = consumed.raw.slice(0, consumed.raw.indexOf('='));
    if (key !== 'ELECTRON_RUN_AS_NODE') { kept.push(consumed.raw); }
    s = consumed.rest.trimStart();
  }
  const n = tokenLength(s);
  const next = quoteHookPath(nodeBin) + s.slice(n);
  return kept.length ? `${kept.join(' ')} ${next}` : next;
}

/**
 * A node runtime safe to bake into a hook command, or null.
 * Never returns an editor / Electron / app binary.
 */
export interface NodeSearchOpts {
  /** Home directory for nvm, volta, fnm, and asdf. Default: HOME / USERPROFILE. */
  home?: string;
  platform?: NodeJS.Platform;
  /**
   * Prefix in front of `/usr`, `/usr/local`, and `/opt`.
   * Default is the real filesystem root. Tests point this at a temp directory.
   */
  systemRoot?: string;
}

export function resolveSafeNodeBinary(
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
  electron: string | undefined = process.versions?.electron,
  search?: NodeSearchOpts,
): string | null {
  // The desktop app sets AUTODEV_SKIP_HOOKS=1 when it found no real node, and
  // AUTODEV_HOOK_NODE when it did. Honour both before guessing from PATH.
  if (env[SKIP_HOOKS_ENV] === '1') { return null; }
  const pinned = String(env[HOOK_NODE_ENV] ?? '').trim();
  if (pinned && path.isAbsolute(pinned) && isNodeBasename(pinned) && fs.existsSync(pinned) && !isUnsafeHookRuntime(pinned)) {
    if (verifyNodeBinary(pinned)) { return pinned; }
  }
  if (!electron && isNodeBasename(execPath) && !isUnsafeHookRuntime(execPath)) { return execPath; }
  const fromPath = resolveNodeOnPath(env, search);
  if (fromPath && !isUnsafeHookRuntime(fromPath)) { return fromPath; }
  return null;
}

export function hookConfigPaths(workspaceRoot: string): string[] {
  return HOOK_CONFIG_REL_PATHS.map((rel) => path.join(workspaceRoot, rel));
}

/**
 * Scan (and, when `fix` is not false, rewrite) AutoDev hook commands whose
 * runtime is not node. Other keys and non-AutoDev hooks are left alone.
 * An unparseable file is never written. Before a rewrite, the current file
 * is copied to `<file>.autodev-hooks.bak`. The backup is refreshed when the
 * file has changed since that copy, so a later repair does not keep a stale
 * original that is missing the user's edits.
 */
export function repairWorkspaceHookRuntimes(workspaceRoot: string, opts: RepairHooksOpts = {}): HookRepairReport {
  const fix = opts.fix !== false;
  const nodeBin = opts && Object.prototype.hasOwnProperty.call(opts, 'nodeBin')
    ? (opts.nodeBin ?? null)
    : resolveSafeNodeBinary();
  const checkOpts: RuntimeCheckOpts | undefined = opts.realpath ? { realpath: opts.realpath } : undefined;
  const files: HookFileReport[] = [];
  let sawBadWithoutNode = false;
  for (const file of hookConfigPaths(workspaceRoot)) {
    let raw: string;
    try {
      if (!fs.existsSync(file)) { continue; }
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const report = repairHookConfigText(raw, nodeBin, checkOpts);
    const row: HookFileReport = {
      file,
      bad: report.bad,
      rewritten: 0,
      removed: 0,
      unparseable: report.unparseable,
      mentionsHooks: report.mentionsHooks,
      runtimes: report.runtimes,
    };
    if (report.bad > 0 && !nodeBin) { sawBadWithoutNode = true; }
    if (fix && report.changed && report.text !== null) {
      try {
        const bak = backupOnce(file);
        fs.writeFileSync(file, report.text, 'utf8');
        row.rewritten = report.rewritten;
        row.removed = report.removed;
        if (bak) { row.backup = bak; }
      } catch {
        // Leave the report as "seen but not written" — the caller still warns.
        row.rewritten = 0;
        row.removed = 0;
      }
    }
    if (row.bad > 0 || row.unparseable && row.mentionsHooks || row.rewritten > 0 || row.removed > 0) {
      files.push(row);
    }
  }
  const warning = sawBadWithoutNode ? NO_SAFE_NODE_WARNING : undefined;
  return { files, ...(warning ? { warning } : {}) };
}

interface TextRepair {
  text: string | null;
  changed: boolean;
  bad: number;
  rewritten: number;
  removed: number;
  unparseable: boolean;
  mentionsHooks: boolean;
  runtimes: string[];
}

/** Pure: repair one JSON document. `text` is null when nothing should be written. */
export function repairHookConfigText(raw: string, nodeBin: string | null, opts?: RuntimeCheckOpts): TextRepair {
  const mentionsHooks = mentionsHookScript(raw);
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch {
    return { text: null, changed: false, bad: 0, rewritten: 0, removed: 0, unparseable: true, mentionsHooks, runtimes: [] };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { text: null, changed: false, bad: 0, rewritten: 0, removed: 0, unparseable: true, mentionsHooks, runtimes: [] };
  }
  const clone = JSON.parse(JSON.stringify(parsed)) as Record<string, unknown>;
  const replacements: Array<{ from: string; to: string }> = [];
  const runtimes: string[] = [];
  let bad = 0;
  let removed = 0;
  const remember = (runtime: string): void => {
    bad++;
    if (!runtimes.includes(runtime)) { runtimes.push(runtime); }
  };
  transformHooks(clone, (cmd, apply) => {
    const runtime = hookCommandRuntime(cmd);
    if (!runtime || !isUnsafeHookRuntime(runtime, opts)) { return; }
    remember(runtime);
    if (nodeBin) {
      const next = rewriteHookRuntime(cmd, nodeBin);
      replacements.push({ from: cmd, to: next });
      apply({ kind: 'rewrite', command: next });
    } else {
      removed++;
      apply({ kind: 'remove' });
    }
  });
  if (bad === 0) {
    return { text: null, changed: false, bad: 0, rewritten: 0, removed: 0, unparseable: false, mentionsHooks, runtimes };
  }
  if (removed === 0 && replacements.length > 0) {
    const surgical = applySurgical(raw, replacements);
    if (surgical !== null) {
      return {
        text: surgical, changed: surgical !== raw, bad, rewritten: replacements.length, removed: 0,
        unparseable: false, mentionsHooks, runtimes,
      };
    }
  }
  const text = stringifyLike(clone, raw);
  return {
    text, changed: text !== raw, bad, rewritten: replacements.length, removed,
    unparseable: false, mentionsHooks, runtimes,
  };
}

type HookEdit = { kind: 'rewrite'; command: string } | { kind: 'remove' };

/**
 * Visit every AutoDev hook command. `apply` rewrites or removes that command
 * only — user hooks and every other key stay.
 */
function transformHooks(cfg: Record<string, unknown>, visit: (cmd: string, apply: (edit: HookEdit) => void) => void): void {
  const hooks = cfg['hooks'];
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) { return; }
  const events = hooks as Record<string, unknown>;
  for (const ev of Object.keys(events)) {
    const groups = events[ev];
    if (!Array.isArray(groups)) { continue; }
    for (let gi = groups.length - 1; gi >= 0; gi--) {
      const group = groups[gi];
      if (!group || typeof group !== 'object' || Array.isArray(group)) { continue; }
      const g = group as Record<string, unknown>;
      if (Array.isArray(g['hooks'])) {
        transformClaudeGroup(g, groups, gi, visit);
      } else {
        transformCopilotEntry(g, groups, gi, visit);
      }
    }
    const left = events[ev];
    if (Array.isArray(left) && left.length === 0) { delete events[ev]; }
  }
  if (Object.keys(events).length === 0) { delete cfg['hooks']; }
}

function transformClaudeGroup(
  g: Record<string, unknown>,
  groups: unknown[],
  gi: number,
  visit: (cmd: string, apply: (edit: HookEdit) => void) => void,
): void {
  const hooks = g['hooks'];
  if (!Array.isArray(hooks)) { return; }
  const commands = hooks
    .map((h) => (h && typeof h === 'object' ? (h as Record<string, unknown>)['command'] : undefined))
    .filter((c): c is string => typeof c === 'string');
  const ours = g['__autodev_hooks__'] === true || commands.some(isAutodevHookCommand);
  if (!ours) { return; }
  for (let hi = hooks.length - 1; hi >= 0; hi--) {
    const hook = hooks[hi];
    if (!hook || typeof hook !== 'object') { continue; }
    const cmd = (hook as Record<string, unknown>)['command'];
    if (typeof cmd !== 'string' || !isAutodevHookCommand(cmd)) { continue; }
    visit(cmd, (edit) => {
      if (edit.kind === 'rewrite') { (hook as Record<string, unknown>)['command'] = edit.command; }
      else { hooks.splice(hi, 1); }
    });
  }
  if (hooks.length === 0) { groups.splice(gi, 1); }
}

function transformCopilotEntry(
  g: Record<string, unknown>,
  groups: unknown[],
  gi: number,
  visit: (cmd: string, apply: (edit: HookEdit) => void) => void,
): void {
  const fields = ['bash', 'powershell'] as const;
  const ours = fields.some((f) => typeof g[f] === 'string' && isAutodevHookCommand(g[f] as string));
  if (!ours) { return; }
  let removedField = false;
  for (const field of fields) {
    const cmd = g[field];
    if (typeof cmd !== 'string' || !isAutodevHookCommand(cmd)) { continue; }
    visit(cmd, (edit) => {
      if (edit.kind === 'rewrite') { g[field] = edit.command; }
      else { delete g[field]; removedField = true; }
    });
  }
  const still = fields.some((f) => typeof g[f] === 'string' && g[f]);
  if (removedField && !still) { groups.splice(gi, 1); }
}

function applySurgical(raw: string, replacements: Array<{ from: string; to: string }>): string | null {
  let next = raw;
  const replaced = new Set<string>();
  for (const r of replacements) {
    if (r.from === r.to) { continue; }
    const encFrom = JSON.stringify(r.from);
    const encTo = JSON.stringify(r.to);
    if (!next.includes(encFrom)) {
      // An earlier identical command already replaced every copy.
      if (replaced.has(r.from)) { continue; }
      return null;
    }
    next = next.split(encFrom).join(encTo);
    replaced.add(r.from);
  }
  return next;
}

function detectIndent(body: string): string | number {
  const m = body.match(/\n([ \t]+)"/);
  if (!m) { return 2; }
  return m[1].length <= 10 ? m[1] : 2;
}

function stringifyLike(value: unknown, raw: string): string {
  const bom = raw.charCodeAt(0) === 0xfeff ? '\uFEFF' : '';
  const body = bom ? raw.slice(1) : raw;
  const crlf = body.includes('\r\n');
  let out = JSON.stringify(value, null, detectIndent(body));
  if (crlf) { out = out.replace(/\n/g, '\r\n'); }
  const wantsNl = body.endsWith('\n');
  if (wantsNl && !out.endsWith('\n')) { out += crlf ? '\r\n' : '\n'; }
  return bom + out;
}

function backupOnce(file: string): string | null {
  const bak = `${file}.autodev-hooks.bak`;
  try {
    if (fs.existsSync(bak)) {
      const cur = fs.readFileSync(file);
      const prev = fs.readFileSync(bak);
      // Unchanged since the last backup — leave that copy alone.
      if (cur.equals(prev)) { return bak; }
    }
    // Missing, or the settings file was edited after the last backup.
    fs.copyFileSync(file, bak);
    return bak;
  } catch {
    return null;
  }
}

/** How long a `--version` probe may run before the candidate is rejected. */
const NODE_PROBE_TIMEOUT_MS = 2000;

/**
 * A probe that timed out is retried after this long. A cold start (antivirus
 * scanning node.exe, a loaded machine) can miss the timeout once; caching that
 * as "not node" for the life of the process would leave hooks uninstalled, or
 * remove AutoDev's own hook commands as if no node existed.
 */
const NODE_PROBE_TIMEOUT_RETRY_MS = 60_000;

const nodeProbeCache = new Map<string, { ok: boolean; retryAt?: number }>();

/** Drop cached `--version` results. Tests use this between fixtures. */
export function clearNodeProbeCache(): void {
  nodeProbeCache.clear();
}

/**
 * Absolute paths that may be a Node binary: PATH, then the usual install
 * locations (Homebrew, nvm, Volta, fnm, asdf, the system package, and on
 * Windows the installer and nvm-windows). Missing paths are included; the
 * caller skips what is not there. Order is the search order.
 */
export function nodeCandidatePaths(env: NodeJS.ProcessEnv, opts: NodeSearchOpts = {}): string[] {
  const platform = opts.platform ?? process.platform;
  const isWin = platform === 'win32';
  const home = opts.home || env['HOME'] || env['USERPROFILE'] || os.homedir();
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (p: string | null | undefined): void => {
    if (!p) { return; }
    const key = p.replace(/\\/g, '/').toLowerCase();
    if (seen.has(key)) { return; }
    seen.add(key);
    out.push(p);
  };

  const pathKey = isWin ? (env.Path ?? env.PATH ?? '') : (env.PATH ?? env.Path ?? '');
  const names = isWin ? ['node.exe', 'node.cmd', 'node'] : ['node'];
  for (const dir of String(pathKey).split(isWin ? ';' : ':').filter(Boolean)) {
    for (const name of names) { add(path.join(dir, name)); }
  }

  if (!isWin) {
    add(unixBin(opts.systemRoot, 'opt/homebrew/bin/node'));
    add(unixBin(opts.systemRoot, 'usr/local/bin/node'));
  }

  const nvmRoots = [env['NVM_DIR'], path.join(home, '.nvm')].filter((p): p is string => !!p && p.trim() !== '');
  for (const root of nvmRoots) {
    for (const bin of versionedNodeBins(path.join(root, 'versions', 'node'), path.join('bin', 'node'))) { add(bin); }
  }

  add(path.join(env['VOLTA_HOME'] || path.join(home, '.volta'), 'bin', 'node'));

  const fnmRoots = [env['FNM_DIR'], path.join(home, '.fnm')].filter((p): p is string => !!p && p.trim() !== '');
  for (const root of fnmRoots) {
    add(path.join(root, 'aliases', 'default', 'bin', 'node'));
    for (const bin of versionedNodeBins(path.join(root, 'node-versions'), path.join('installation', 'bin', 'node'))) { add(bin); }
  }

  const asdf = env['ASDF_DATA_DIR'] || env['ASDF_DIR'] || path.join(home, '.asdf');
  add(path.join(asdf, 'shims', 'node'));

  if (!isWin) { add(unixBin(opts.systemRoot, 'usr/bin/node')); }

  if (isWin) {
    const win = path.win32;
    const pf = env['ProgramFiles'] || env['PROGRAMFILES'];
    if (pf) { add(win.join(pf, 'nodejs', 'node.exe')); }
    const local = env['LOCALAPPDATA'];
    if (local) { add(win.join(local, 'Programs', 'nodejs', 'node.exe')); }
    const link = env['NVM_SYMLINK'];
    if (link) {
      add(/node\.exe$/i.test(link) ? link : win.join(link, 'node.exe'));
    }
  }
  return out;
}

function unixBin(systemRoot: string | undefined, rel: string): string {
  const clean = rel.replace(/^\/+/, '');
  if (!systemRoot) { return '/' + clean; }
  return path.posix.join(systemRoot, clean);
}

function versionParts(name: string): [number, number, number] | null {
  const m = /v?(\d+)\.(\d+)\.(\d+)/.exec(name);
  if (!m) { return null; }
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** Existing `binRel` files under version directories, newest version first. */
function versionedNodeBins(root: string, binRel: string): string[] {
  let names: string[];
  try { names = fs.readdirSync(root); } catch { return []; }
  return names
    .filter((n) => versionParts(n) !== null)
    .sort((a, b) => {
      const A = versionParts(a)!;
      const B = versionParts(b)!;
      for (let i = 0; i < 3; i++) { if (A[i] !== B[i]) { return B[i] - A[i]; } }
      return 0;
    })
    .map((n) => path.join(root, n, binRel));
}

/**
 * True when `bin` is a real Node binary: `--version` prints vX.Y.Z within a
 * short timeout, and it is not Electron (`process.versions.electron`, asked
 * with ELECTRON_RUN_AS_NODE=1 so an Electron binary answers instead of opening
 * a window). Results are cached for this process; a timeout is retried later.
 */
export function verifyNodeBinary(bin: string): boolean {
  let key = bin;
  try {
    const st = fs.statSync(bin);
    if (!st.isFile()) { return false; }
    key = `${bin}\0${st.mtimeMs}\0${st.size}`;
  } catch {
    return false;
  }
  const hit = nodeProbeCache.get(key);
  if (hit !== undefined && (hit.retryAt === undefined || Date.now() < hit.retryAt)) { return hit.ok; }
  const res = probeNodeBinary(bin);
  nodeProbeCache.set(key, res.timedOut ? { ok: false, retryAt: Date.now() + NODE_PROBE_TIMEOUT_RETRY_MS } : { ok: res.ok });
  return res.ok;
}

function probeNodeBinary(bin: string): { ok: boolean; timedOut: boolean } {
  if (isEditorOrAppBinary(bin) || isUnsafeHookRuntime(bin)) { return { ok: false, timedOut: false }; }
  const base: NodeJS.ProcessEnv = { ...process.env };
  delete base['ELECTRON_RUN_AS_NODE'];
  const shell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
  // shell: true joins the command line unquoted; a path with spaces would split.
  const cmd = shell ? `"${bin}"` : bin;
  const run = (args: string[], env: NodeJS.ProcessEnv) => spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: NODE_PROBE_TIMEOUT_MS,
    // SIGTERM can be ignored, and spawnSync then waits for the child forever.
    killSignal: 'SIGKILL',
    env,
    windowsHide: true,
    shell,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const timedOut = (r: ReturnType<typeof run>): boolean => (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
  const version = run(['--version'], base);
  if (timedOut(version)) { return { ok: false, timedOut: true }; }
  if (version.error || version.status !== 0) { return { ok: false, timedOut: false }; }
  const out = String(version.stdout || '').trim();
  // Electron's own --version also prints vX.Y.Z, so this alone is not proof.
  if (!/^v\d+\.\d+\.\d+/.test(out)) { return { ok: false, timedOut: false }; }
  // Identity check WITH ELECTRON_RUN_AS_NODE=1: real node ignores it, and an
  // Electron binary then runs the expression as node and names itself. Without
  // the flag an Electron binary would treat `-p` as app arguments, open a
  // window, and be rejected only when the timeout kills it.
  // A hang here, right after a quick --version, is how an app that ignores the
  // flag behaves: remembered as "not node", so it is not opened again later.
  const id = run(['-p', 'process.versions.electron||""'], { ...base, ELECTRON_RUN_AS_NODE: '1' });
  if (id.error || id.status !== 0) { return { ok: false, timedOut: false }; }
  const ev = String(id.stdout || '').trim().replace(/^['"]|['"]$/g, '');
  if (ev && ev !== 'undefined' && ev !== 'null') { return { ok: false, timedOut: false }; }
  return { ok: true, timedOut: false };
}

function resolveNodeOnPath(env: NodeJS.ProcessEnv, search?: NodeSearchOpts): string | null {
  for (const full of nodeCandidatePaths(env, search)) {
    try {
      if (!fs.existsSync(full)) { continue; }
    } catch { continue; }
    if (!isNodeBasename(full) || isUnsafeHookRuntime(full)) { continue; }
    if (verifyNodeBinary(full)) { return full; }
  }
  return null;
}

function stripSurroundingQuotes(s: string): string {
  if (s.length >= 2) {
    const q = s[0];
    if ((q === '"' || q === "'") && s[s.length - 1] === q) { return s.slice(1, -1); }
  }
  return s;
}

function splitLeadingEnv(command: string): { rest: string } {
  let s = command.trimStart();
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(s)) {
    s = consumeEnvAssignment(s).rest.trimStart();
  }
  return { rest: s };
}

function consumeEnvAssignment(s: string): { raw: string; rest: string } {
  const eq = s.indexOf('=');
  let i = eq + 1;
  if (s[i] === '"' || s[i] === "'") {
    const q = s[i];
    i++;
    while (i < s.length && s[i] !== q) {
      if (s[i] === '\\') { i += 2; } else { i++; }
    }
    if (s[i] === q) { i++; }
  } else {
    while (i < s.length && !/\s/.test(s[i])) { i++; }
  }
  return { raw: s.slice(0, i), rest: s.slice(i) };
}

function firstToken(s: string): string | null {
  if (!s) { return null; }
  if (s[0] === '"' || s[0] === "'") {
    const q = s[0];
    let i = 1;
    let out = '';
    while (i < s.length && s[i] !== q) {
      // Windows paths keep their backslashes ("C:\\Program Files\\nodejs\\node.exe").
      if (s[i] === '\\' && (s[i + 1] === q || s[i + 1] === '\\')) { out += s[i + 1]; i += 2; continue; }
      out += s[i];
      i++;
    }
    return out || null;
  }
  const m = /^\S+/.exec(s);
  return m ? m[0] : null;
}

function tokenLength(s: string): number {
  if (!s) { return 0; }
  if (s[0] === '"' || s[0] === "'") {
    const q = s[0];
    let i = 1;
    while (i < s.length && s[i] !== q) {
      if (s[i] === '\\' && (s[i + 1] === q || s[i + 1] === '\\')) { i += 2; } else { i++; }
    }
    return s[i] === q ? i + 1 : s.length;
  }
  const m = /^\S+/.exec(s);
  return m ? m[0].length : 0;
}
