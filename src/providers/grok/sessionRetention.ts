// ---------------------------------------------------------------------------
// grok session retention.
//
// grok writes one directory per conversation at
//   $GROK_HOME/sessions/<encodeURIComponent(cwd)>/<sessionId>/
// (chat_history.jsonl, events.jsonl, updates.jsonl, …). A launch with no
// session flag mints a new id; poison recovery and a headless breather do that
// on purpose. Nothing used to delete the directories left behind.
//
// Only ids this CLI recorded in its own ledger (~/.autodev/grok-sessions.json,
// per HOME, so an agent with its own HOME has its own ledger) are eligible.
// Names on disk are never guessed. The session in use and the agent's current
// ids are kept, plus the newest `grokSessions.keep` (default 5) per workspace
// that are not older than `grokSessions.maxAgeDays` (default 14; 0 = no age
// limit). Run on grok start and after a recycle; `autodev cleanup` lists the
// same set and deletes only with --yes.
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { writeFileSecure } from '../../core/secureFile';
import { readUserConfig } from '../../core/providerTelemetry';
import { getSessionId } from '../../sessionState';
import type { ProviderId } from '../../providers';
import { grokHomeDir, grokSessionDirFor, grokSessionsBase } from './sessions';
import { formatBytes } from '../../cleanup';

export const GROK_SESSION_KEEP_DEFAULT = 5;
export const GROK_SESSION_MAX_AGE_DAYS_DEFAULT = 14;
const DAY_MS = 86_400_000;
/** One path segment. Rejects `..`, slashes, and anything path.join would collapse. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const GROK_PROVIDERS: readonly ProviderId[] = ['grok-cli', 'grok-tui', 'grok-acp'];

export interface GrokSessionLedgerEntry {
  id: string;
  /** Workspace the agent was running. Retention is per workspace. */
  root: string;
  /** Absolute cwd grok was given (the session directory is keyed by this). */
  cwd: string;
  createdAt: number;
}

interface LedgerFile {
  sessions: GrokSessionLedgerEntry[];
}

export interface TrackedSession {
  id: string;
  root: string;
  createdAt: number;
  /** Last activity (mtime). Newest-N and the age cap both use this. */
  activeMs: number;
}

export function grokSessionLedgerPath(home: string = os.homedir()): string {
  return path.join(home, '.autodev', 'grok-sessions.json');
}

function normRoot(p: string): string {
  try { return path.resolve(p).replace(/\/+$/, ''); } catch { return p; }
}

function num(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() ? Number(v) : NaN);
  if (!Number.isFinite(n) || n < 0) { return undefined; }
  return Math.floor(n);
}

/**
 * `grokSessions.keep` / `grokSessions.maxAgeDays`. Env wins over the user
 * config, then the defaults. A value that is not a non-negative number is
 * ignored (the default stays). `maxAgeDays` 0 means no age limit.
 */
export function resolveGrokSessionRetention(
  configObj: unknown,
  env: NodeJS.ProcessEnv = {},
): { keep: number; maxAgeDays: number } {
  let keep = GROK_SESSION_KEEP_DEFAULT;
  let maxAgeDays = GROK_SESSION_MAX_AGE_DAYS_DEFAULT;
  const raw = configObj && typeof configObj === 'object'
    ? (configObj as Record<string, unknown>)['grokSessions'] : undefined;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const g = raw as Record<string, unknown>;
    keep = num(g['keep']) ?? keep;
    maxAgeDays = num(g['maxAgeDays']) ?? maxAgeDays;
  }
  keep = num(env['AUTODEV_GROK_SESSION_KEEP']) ?? keep;
  maxAgeDays = num(env['AUTODEV_GROK_SESSION_MAX_AGE_DAYS']) ?? maxAgeDays;
  return { keep, maxAgeDays };
}

/**
 * Which id to session/load. A fresh start (poison recovery, resume stall,
 * instant-fail heal) must not pick the newest directory on disk: that is the
 * session just abandoned, and loading it mints yet another one on the next
 * failure. PURE.
 */
export function acpResumeSeed(args: {
  persisted?: string;
  resolved?: string;
  latest?: string;
  fresh?: boolean;
}): string | undefined {
  const persisted = args.persisted || undefined;
  const resolved = args.resolved || undefined;
  if (args.fresh) { return persisted || resolved; }
  return persisted || resolved || args.latest || undefined;
}

export function isSafeGrokSessionId(id: string): boolean {
  return SAFE_ID.test(id);
}

/**
 * Ids to delete. Per workspace: always keep `inUse`. Also keep the newest
 * `keep` that are not older than `maxAgeDays` (`maxAgeDays` <= 0 skips the
 * age cap). An in-use id does not consume a newest-N slot, so the current
 * session is kept even when it is older than the sessions around it.
 * PURE. `root` on each returned row is the row's own root string.
 */
export function sessionsToDrop(args: {
  sessions: readonly TrackedSession[];
  inUse: ReadonlySet<string>;
  now: number;
  keep: number;
  maxAgeDays: number;
}): Array<{ root: string; id: string }> {
  const byRoot = new Map<string, TrackedSession[]>();
  for (const s of args.sessions) {
    const k = normRoot(s.root);
    const list = byRoot.get(k) ?? [];
    list.push(s);
    byRoot.set(k, list);
  }
  const maxAgeMs = args.maxAgeDays > 0 ? args.maxAgeDays * DAY_MS : Number.POSITIVE_INFINITY;
  const keepN = Math.max(0, args.keep);
  const out: Array<{ root: string; id: string }> = [];
  for (const list of byRoot.values()) {
    const sorted = [...list].sort((a, b) => b.activeMs - a.activeMs || b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    // In-use ids are kept on their own and do not take a newest-N slot.
    const ranked = sorted.filter((s) => !args.inUse.has(s.id));
    const top = new Set(ranked.slice(0, keepN).map((s) => s.id));
    for (const s of list) {
      if (args.inUse.has(s.id)) { continue; }
      const young = args.now - s.activeMs <= maxAgeMs;
      if (top.has(s.id) && young) { continue; }
      out.push({ root: s.root, id: s.id });
    }
  }
  return out;
}

function readLedger(file: string): { ok: true; sessions: GrokSessionLedgerEntry[] } | { ok: false } {
  if (!fs.existsSync(file)) { return { ok: true, sessions: [] }; }
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    const list = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as { sessions?: unknown }).sessions : undefined;
    if (!Array.isArray(list)) { return { ok: false }; }
    const sessions: GrokSessionLedgerEntry[] = [];
    for (const row of list) {
      if (!row || typeof row !== 'object') { continue; }
      const r = row as Record<string, unknown>;
      if (typeof r['id'] !== 'string' || typeof r['root'] !== 'string' || typeof r['cwd'] !== 'string') { continue; }
      if (!isSafeGrokSessionId(r['id'])) { continue; }
      const createdAt = typeof r['createdAt'] === 'number' && Number.isFinite(r['createdAt']) ? r['createdAt'] : 0;
      sessions.push({ id: r['id'], root: r['root'], cwd: r['cwd'], createdAt });
    }
    return { ok: true, sessions };
  } catch { return { ok: false }; }
}

function writeLedger(file: string, sessions: GrokSessionLedgerEntry[]): void {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); }
  const body: LedgerFile = { sessions };
  // Write a sibling and rename it over the ledger. Every grok loop on this HOME
  // reads this file; a torn write would read as "unreadable" and stop retention.
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSecure(tmp, JSON.stringify(body, null, 2) + '\n');
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

/** Record an id this CLI just minted. Idempotent. Never throws. A ledger that
 *  cannot be parsed is left untouched (rewriting it would forget every id). */
export function rememberGrokSession(
  entry: { id: string; root: string; cwd?: string; createdAt?: number },
  opts: { ledgerFile?: string; now?: number } = {},
): void {
  try {
    if (!isSafeGrokSessionId(entry.id) || !entry.root) { return; }
    const file = opts.ledgerFile ?? grokSessionLedgerPath();
    const cur = readLedger(file);
    if (!cur.ok) { return; }
    const root = normRoot(entry.root);
    if (cur.sessions.some((s) => s.id === entry.id && normRoot(s.root) === root)) { return; }
    cur.sessions.push({
      id: entry.id,
      root,
      cwd: normRoot(entry.cwd || entry.root),
      createdAt: entry.createdAt ?? opts.now ?? Date.now(),
    });
    writeLedger(file, cur.sessions);
  } catch { /* best effort */ }
}

function activeMs(dir: string, fallback: number): number | null {
  let best = -1;
  for (const name of ['events.jsonl', 'chat_history.jsonl', '']) {
    try {
      const st = fs.lstatSync(name ? path.join(dir, name) : dir);
      if (st.isSymbolicLink()) { return null; }
      if (st.mtimeMs > best) { best = st.mtimeMs; }
    } catch { /* missing file */ }
  }
  return best >= 0 ? best : fallback;
}

export interface SessionDisk {
  id: string;
  root: string;
  cwd: string;
  dir: string;
  createdAt: number;
  activeMs: number;
  bytes: number;
}

const SIZE_MAX_DEPTH = 8;
const SIZE_MAX_ENTRIES = 20_000;

/** Byte size of a directory, not following symlinks. Stops at a depth / entry cap. */
export function dirBytes(dir: string, depth = 0, budget: { n: number } = { n: 0 }): number {
  if (depth > SIZE_MAX_DEPTH || budget.n > SIZE_MAX_ENTRIES) { return 0; }
  let n = 0;
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    if (budget.n > SIZE_MAX_ENTRIES) { break; }
    budget.n++;
    const p = path.join(dir, name);
    let st: fs.Stats;
    try { st = fs.lstatSync(p); } catch { continue; }
    if (st.isSymbolicLink()) { continue; }
    if (st.isDirectory()) { n += dirBytes(p, depth + 1, budget); }
    else if (st.isFile()) { n += st.size; }
  }
  return n;
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function sessionDirForEntry(entry: GrokSessionLedgerEntry): string | null {
  if (!isSafeGrokSessionId(entry.id)) { return null; }
  const cwd = normRoot(entry.cwd || entry.root);
  return grokSessionDirFor(cwd, entry.id);
}

/** True when `dir` is a real directory whose realpath stays inside its parent. */
function guardedDir(dir: string): { ok: true; realParent: string } | { ok: false } {
  let st: fs.Stats;
  try { st = fs.lstatSync(dir); } catch { return { ok: false }; }
  if (st.isSymbolicLink() || !st.isDirectory()) { return { ok: false }; }
  let real: string;
  let realParent: string;
  try {
    real = fs.realpathSync(dir);
    realParent = fs.realpathSync(path.dirname(dir));
  } catch { return { ok: false }; }
  if (!isInside(realParent, real)) { return { ok: false }; }
  return { ok: true, realParent };
}

function pathBusy(dir: string, busy: readonly string[]): boolean {
  if (!busy.length) { return false; }
  let real = dir;
  try { real = fs.realpathSync(dir); } catch { /* use the spelling we have */ }
  for (const b of busy) {
    if (!b) { continue; }
    if (b === dir || b === real || isInside(dir, b) || isInside(real, b)) { return true; }
  }
  return false;
}

function currentIds(roots: readonly string[], extra: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const id of extra) { if (id) { out.add(id); } }
  for (const root of roots) {
    for (const provider of GROK_PROVIDERS) {
      try {
        const id = getSessionId(root, provider);
        if (id) { out.add(id); }
      } catch { /* unreadable workspace */ }
    }
  }
  return out;
}

export interface GrokRetentionResult {
  dryRun: boolean;
  /** Ledger could not be parsed: nothing was deleted. */
  ledgerUnreadable: boolean;
  kept: number;
  removed: number;
  removedBytes: number;
  /** Would be removed when dryRun (same rows `removed` counts after --yes). */
  eligible: number;
  eligibleBytes: number;
  skippedForeign: number;
  skippedForeignBytes: number;
  skippedInUse: number;
  skippedUnsafe: number;
  sessions: Array<{ id: string; root: string; bytes: number; action: 'keep' | 'remove'; ageDays: number }>;
  errors: string[];
}

export interface ApplyGrokRetentionOpts {
  /** Only this workspace. Omit to cover every workspace in the ledger. */
  root?: string;
  ledgerFile?: string;
  now?: number;
  keep?: number;
  maxAgeDays?: number;
  /** Delete. Default false. */
  yes?: boolean;
  /** Live session ids (the ACP / tmux session), added to the current ids. */
  inUse?: readonly string[];
  /** Absolute paths a live process has open. A session dir covering one is in use. */
  busyPaths?: readonly string[];
  /** When keep / maxAgeDays are omitted, read them from here (or the user config). */
  config?: unknown;
  /** Include a foreign-session count. Costs a scan of the grok sessions tree. */
  countForeign?: boolean;
  /** Fill in byte sizes (cleanup). The start/recycle path skips this. */
  withSizes?: boolean;
}

/**
 * Apply retention. Never throws. Never deletes a directory that is not in the
 * ledger, a symlink, or a path that does not stay inside the grok sessions tree.
 */
export function applyGrokSessionRetention(opts: ApplyGrokRetentionOpts = {}): GrokRetentionResult {
  const now = opts.now ?? Date.now();
  const yes = opts.yes === true;
  const limits = (opts.keep !== undefined && opts.maxAgeDays !== undefined)
    ? { keep: opts.keep, maxAgeDays: opts.maxAgeDays }
    : resolveGrokSessionRetention(opts.config === undefined ? readUserConfig() : opts.config, process.env);
  const keep = opts.keep ?? limits.keep;
  const maxAgeDays = opts.maxAgeDays ?? limits.maxAgeDays;
  const file = opts.ledgerFile ?? grokSessionLedgerPath();
  const result: GrokRetentionResult = {
    dryRun: !yes, ledgerUnreadable: false, kept: 0, removed: 0, removedBytes: 0,
    eligible: 0, eligibleBytes: 0, skippedForeign: 0, skippedForeignBytes: 0,
    skippedInUse: 0, skippedUnsafe: 0, sessions: [], errors: [],
  };
  const ledger = readLedger(file);
  if (!ledger.ok) {
    result.ledgerUnreadable = true;
    result.errors.push(`cannot read ${file}; nothing deleted`);
    return result;
  }
  const wantRoot = opts.root ? normRoot(opts.root) : '';
  const mine = ledger.sessions.filter((s) => !wantRoot || normRoot(s.root) === wantRoot);
  const inUse = currentIds(
    [...new Set(mine.map((s) => s.root))],
    opts.inUse ?? [],
  );
  const tracked: TrackedSession[] = [];
  const present: GrokSessionLedgerEntry[] = [];
  const gone = new Set<GrokSessionLedgerEntry>();
  for (const entry of mine) {
    const dir = sessionDirForEntry(entry);
    if (!dir) { result.skippedUnsafe++; continue; }
    let st: fs.Stats;
    try { st = fs.lstatSync(dir); } catch { gone.add(entry); continue; }
    if (st.isSymbolicLink() || !st.isDirectory()) { result.skippedUnsafe++; present.push(entry); continue; }
    const guard = guardedDir(dir);
    if (!guard.ok) { result.skippedUnsafe++; present.push(entry); continue; }
    const ms = activeMs(dir, entry.createdAt);
    if (ms === null) { result.skippedUnsafe++; present.push(entry); continue; }
    if (pathBusy(dir, opts.busyPaths ?? [])) { inUse.add(entry.id); result.skippedInUse++; }
    tracked.push({ id: entry.id, root: entry.root, createdAt: entry.createdAt, activeMs: ms });
    present.push(entry);
  }
  const dropping = new Set(sessionsToDrop({
    sessions: tracked, inUse, now, keep, maxAgeDays,
  }).map((d) => `${normRoot(d.root)}\0${d.id}`));
  const sizeOf = (dir: string): number => (opts.withSizes ? dirBytes(dir) : 0);
  for (const entry of present) {
    const dir = sessionDirForEntry(entry);
    if (!dir) { continue; }
    const key = `${normRoot(entry.root)}\0${entry.id}`;
    const drop = dropping.has(key);
    const rowMs = tracked.find((t) => t.id === entry.id && normRoot(t.root) === normRoot(entry.root))?.activeMs ?? entry.createdAt;
    const bytes = drop || opts.withSizes ? sizeOf(dir) : 0;
    const ageDays = Math.max(0, Math.floor((now - rowMs) / DAY_MS));
    result.sessions.push({ id: entry.id, root: entry.root, bytes, action: drop ? 'remove' : 'keep', ageDays });
    if (!drop) { result.kept++; continue; }
    result.eligible++;
    result.eligibleBytes += bytes;
    if (!yes) { continue; }
    try {
      const again = guardedDir(dir);
      if (!again.ok) { result.skippedUnsafe++; result.errors.push(`${dir}: not a real session directory`); continue; }
      fs.rmSync(dir, { recursive: true, force: false });
      result.removed++;
      result.removedBytes += bytes;
      gone.add(entry);
    } catch (err) {
      result.errors.push(`${dir}: ${(err as Error).message}`);
    }
  }
  if (opts.countForeign) {
    const owned = new Set(ledger.sessions.map((s) => s.id));
    try {
      const base = grokSessionsBase();
      for (const enc of fs.readdirSync(base)) {
        const workspace = path.join(base, enc);
        let wst: fs.Stats;
        try { wst = fs.lstatSync(workspace); } catch { continue; }
        if (!wst.isDirectory() || wst.isSymbolicLink()) { continue; }
        for (const id of fs.readdirSync(workspace)) {
          if (owned.has(id) || !isSafeGrokSessionId(id)) { continue; }
          const dir = path.join(workspace, id);
          let st: fs.Stats;
          try { st = fs.lstatSync(dir); } catch { continue; }
          if (!st.isDirectory() || st.isSymbolicLink()) { continue; }
          result.skippedForeign++;
          if (opts.withSizes) { result.skippedForeignBytes += dirBytes(dir); }
        }
      }
    } catch { /* no sessions tree */ }
  }
  // Drop ledger rows whose directory is gone (deleted here, or already absent).
  // Rows for other workspaces stay. A failed delete stays in the ledger.
  // A dry run (`autodev cleanup` without --yes) changes nothing on disk.
  if (yes && gone.size) {
    const next = ledger.sessions.filter((s) => !gone.has(s));
    if (next.length !== ledger.sessions.length) {
      try { writeLedger(file, next); } catch (err) { result.errors.push(`ledger: ${(err as Error).message}`); }
    }
  }
  return result;
}

const _prunedAt = new Map<string, number>();

/**
 * Retention for one workspace. At most once an hour unless `force` (a recycle
 * passes force). Never throws. Skips the byte walk — this runs on the turn path.
 */
export function pruneGrokSessionsForRoot(
  root: string,
  opts: { force?: boolean; inUse?: readonly string[]; now?: number; ledgerFile?: string; keep?: number; maxAgeDays?: number } = {},
): GrokRetentionResult {
  const now = opts.now ?? Date.now();
  const key = normRoot(root);
  const last = _prunedAt.get(key) ?? 0;
  if (!opts.force && now - last < 60 * 60 * 1000) {
    return {
      dryRun: false, ledgerUnreadable: false, kept: 0, removed: 0, removedBytes: 0,
      eligible: 0, eligibleBytes: 0, skippedForeign: 0, skippedForeignBytes: 0,
      skippedInUse: 0, skippedUnsafe: 0, sessions: [], errors: [],
    };
  }
  _prunedAt.set(key, now);
  return applyGrokSessionRetention({
    root, yes: true, inUse: opts.inUse, now, ledgerFile: opts.ledgerFile,
    keep: opts.keep, maxAgeDays: opts.maxAgeDays, withSizes: false,
  });
}

/** Test hook. */
export function resetGrokSessionPruneThrottle(): void { _prunedAt.clear(); }

// --- old grok binaries -------------------------------------------------------

export interface GrokBinaryPlan {
  /** realpath of ~/.grok/bin/grok, or null when that link cannot be resolved. */
  current: string | null;
  remove: Array<{ name: string; full: string; bytes: number }>;
  /** Downloads that are not the current binary but were not safe to name (links). */
  skipped: number;
}

/**
 * Files in `<grokHome>/downloads` other than the one `<grokHome>/bin/grok`
 * points at. When the link cannot be resolved, nothing is eligible (the
 * current binary must not be guessed). Symlinks are skipped, not followed.
 */
export function planOldGrokBinaries(grokHome: string): GrokBinaryPlan {
  const plan: GrokBinaryPlan = { current: null, remove: [], skipped: 0 };
  const link = path.join(grokHome, 'bin', 'grok');
  let currentStat: fs.Stats | null = null;
  try {
    const st = fs.lstatSync(link);
    if (!st.isSymbolicLink() && !st.isFile()) { return plan; }
    plan.current = fs.realpathSync(link);
    currentStat = fs.statSync(link);
  } catch { return plan; }
  // Every other launcher in bin/ (grok also links `agent`, `gork`) and an
  // explicit GROK_BIN may point at a different download; keep those too.
  const pinned = new Set<string>(plan.current ? [plan.current] : []);
  const pinnedInodes = new Set<string>(currentStat ? [`${currentStat.dev}:${currentStat.ino}`] : []);
  const pin = (p: string): void => {
    try {
      pinned.add(fs.realpathSync(p));
      const st = fs.statSync(p);
      pinnedInodes.add(`${st.dev}:${st.ino}`);
    } catch { /* dangling */ }
  };
  try { for (const n of fs.readdirSync(path.join(grokHome, 'bin'))) { pin(path.join(grokHome, 'bin', n)); } } catch { /* no bin dir */ }
  if (process.env['GROK_BIN']) { pin(process.env['GROK_BIN']); }
  const downloads = path.join(grokHome, 'downloads');
  let names: string[];
  try { names = fs.readdirSync(downloads); } catch { return plan; }
  for (const name of names) {
    if (name === '.' || name === '..') { continue; }
    const full = path.join(downloads, name);
    let st: fs.Stats;
    try { st = fs.lstatSync(full); } catch { continue; }
    if (st.isSymbolicLink()) { plan.skipped++; continue; }
    if (!st.isFile()) { continue; }
    let real = full;
    try { real = fs.realpathSync(full); } catch { plan.skipped++; continue; }
    const sameFile = pinned.has(real) || pinnedInodes.has(`${st.dev}:${st.ino}`);
    if (sameFile) { continue; }
    // Stay inside downloads after realpath (a hard link is the same inode and
    // already kept; a bind-mounted file whose realpath escapes is skipped).
    let realDownloads = downloads;
    try { realDownloads = fs.realpathSync(downloads); } catch { /* use the spelling */ }
    if (!isInside(realDownloads, real) && real !== plan.current) { plan.skipped++; continue; }
    plan.remove.push({ name, full, bytes: st.size });
  }
  return plan;
}

export interface GrokCleanupReport {
  dryRun: boolean;
  sessions: GrokRetentionResult;
  binaries: GrokBinaryPlan;
  binariesRemoved: number;
  binariesRemovedBytes: number;
  errors: string[];
}

export function runGrokCleanup(opts: {
  yes?: boolean;
  homeDir?: string;
  grokHome?: string;
  now?: number;
  ledgerFile?: string;
  inUsePaths?: readonly string[];
  config?: unknown;
} = {}): GrokCleanupReport {
  const home = opts.homeDir ?? os.homedir();
  const grokHome = opts.grokHome ?? (process.env['GROK_HOME'] || path.join(home, '.grok'));
  const yes = opts.yes === true;
  const prev = process.env['GROK_HOME'];
  process.env['GROK_HOME'] = grokHome;
  let sessions: GrokRetentionResult;
  try {
    sessions = applyGrokSessionRetention({
      yes,
      now: opts.now,
      ledgerFile: opts.ledgerFile ?? grokSessionLedgerPath(home),
      busyPaths: opts.inUsePaths,
      config: opts.config,
      countForeign: true,
      withSizes: true,
    });
  } finally {
    if (prev === undefined) { delete process.env['GROK_HOME']; }
    else { process.env['GROK_HOME'] = prev; }
  }
  const binaries = planOldGrokBinaries(grokHome);
  const report: GrokCleanupReport = {
    dryRun: !yes, sessions, binaries, binariesRemoved: 0, binariesRemovedBytes: 0, errors: [...sessions.errors],
  };
  if (!yes) { return report; }
  for (const bin of binaries.remove) {
    try {
      const st = fs.lstatSync(bin.full);
      if (st.isSymbolicLink() || !st.isFile()) { report.errors.push(`${bin.full}: not a file`); continue; }
      fs.unlinkSync(bin.full);
      report.binariesRemoved++;
      report.binariesRemovedBytes += bin.bytes;
    } catch (err) {
      report.errors.push(`${bin.full}: ${(err as Error).message}`);
    }
  }
  return report;
}

export function formatGrokCleanupReport(r: GrokCleanupReport): string {
  const lines: string[] = ['grok sessions:'];
  const listed = r.sessions.sessions;
  if (r.sessions.ledgerUnreadable) {
    lines.push('  ledger unreadable; nothing deleted');
  } else if (listed.length === 0 && r.sessions.skippedForeign === 0) {
    lines.push('  no CLI-created session history');
  } else {
    for (const s of listed) {
      lines.push(`  ${s.action.padEnd(6)} ${s.id}  ${formatBytes(s.bytes)}  ${s.ageDays}d`);
    }
    if (r.sessions.skippedForeign) {
      lines.push(`  left ${r.sessions.skippedForeign} session director${r.sessions.skippedForeign === 1 ? 'y' : 'ies'} not created by this CLI (${formatBytes(r.sessions.skippedForeignBytes)})`);
    }
  }
  if (r.dryRun) {
    lines.push(`  ${r.sessions.eligible} session director${r.sessions.eligible === 1 ? 'y' : 'ies'}, ${formatBytes(r.sessions.eligibleBytes)}. Re-run with --yes to delete.`);
  } else if (r.sessions.removed || r.sessions.eligible) {
    lines.push(`  removed ${r.sessions.removed} session director${r.sessions.removed === 1 ? 'y' : 'ies'}, ${formatBytes(r.sessions.removedBytes)}.`);
  }
  lines.push('grok binaries:');
  if (!r.binaries.current) {
    lines.push('  current binary is not resolved; nothing deleted');
  } else if (r.binaries.remove.length === 0) {
    lines.push('  no old binaries');
  } else {
    for (const b of r.binaries.remove) {
      lines.push(`  ${r.dryRun ? 'remove' : 'removed'} ${b.name}  ${formatBytes(b.bytes)}`);
    }
    if (r.dryRun) {
      const bytes = r.binaries.remove.reduce((n, b) => n + b.bytes, 0);
      lines.push(`  ${r.binaries.remove.length} old binar${r.binaries.remove.length === 1 ? 'y' : 'ies'}, ${formatBytes(bytes)}. Re-run with --yes to delete.`);
    } else {
      lines.push(`  removed ${r.binariesRemoved} old binar${r.binariesRemoved === 1 ? 'y' : 'ies'}, ${formatBytes(r.binariesRemovedBytes)}.`);
    }
  }
  for (const e of r.errors) { lines.push(`  error: ${e}`); }
  return lines.join('\n') + '\n';
}

/** grok sessions root, re-exported for callers that already import retention. */
export { grokHomeDir, grokSessionsBase };
