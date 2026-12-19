// ---------------------------------------------------------------------------
// hookEventsPrune — keep `hooks-events*.jsonl` from growing forever.
//
// Every reader only looks at the tail (cliExit's last 64 KB, the loop / bridge
// byte-offset tailers, the app's tail-read), but the writers append forever: one
// workspace reached 3.3 GB. When a file grows past the cap (default 50 MB) it is
// cut down to its newest ~25% of the cap, at a line boundary, and replaced
// atomically (tmp + rename).
//
//   Config (first match wins):
//     env  AUTODEV_HOOK_EVENTS_MAX_MB   number of MB; `0` / `off` / `false` disables
//     ~/.autodev/config.json  hookEvents.autoPrune  false disables
//                             hookEvents.maxSizeMb  number of MB (default 50)
//
//   Concurrency: writers append by path (O_APPEND), so after the rename they hit
//   the new file. Bytes that land in the old file while we copy are copied over
//   (before and right after the rename). A `<file>.prune.lock` (O_EXCL) keeps two
//   processes from pruning the same file at once. A `<file>.prune.json` sidecar
//   records {fromIno, toIno, cut} so a byte-offset tailer can map its old offset
//   into the new file instead of replaying or skipping.
//
// `pruneJsonlTail` and `hookEventsMaxBytes` are written as self-contained plain
// functions (all dependencies passed in, no escapes / template syntax) because
// their SOURCE is embedded into the generated hook scripts (hooksManager) and
// the opencode plugin, which run outside this package. Never throws.
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const HOOK_EVENTS_DEFAULT_MAX_MB = 50;
export const HOOK_EVENTS_MAX_ENV = 'AUTODEV_HOOK_EVENTS_MAX_MB';
/** Fraction of the cap kept after a prune. */
export const HOOK_EVENTS_KEEP_FRACTION = 0.25;

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * The effective cap in bytes (0 = pruning disabled). `env` is process.env-like;
 * `configFile` is ~/.autodev/config.json. Self-contained (embedded in scripts).
 */
export function hookEventsMaxBytes(fsMod: any, configFile: string, env: any): number {
  const MB = 1024 * 1024;
  const DEF = 50;
  const raw = env ? env['AUTODEV_HOOK_EVENTS_MAX_MB'] : undefined;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const v = raw.trim().toLowerCase();
    if (v === 'off' || v === 'false' || v === 'no' || v === 'disabled') { return 0; }
    const n = Number(v);
    if (Number.isFinite(n)) { return n <= 0 ? 0 : Math.max(1, n) * MB; }
  }
  let h: any = null;
  try {
    const c = JSON.parse(fsMod.readFileSync(configFile, 'utf8'));
    h = c && typeof c === 'object' ? c.hookEvents : null;
  } catch { h = null; }
  if (h && typeof h === 'object') {
    if (h.autoPrune === false) { return 0; }
    const n = Number(h.maxSizeMb);
    if (h.maxSizeMb !== undefined && h.maxSizeMb !== null && Number.isFinite(n)) {
      return n <= 0 ? 0 : Math.max(1, n) * MB;
    }
  }
  return DEF * MB;
}

/**
 * If `file` is over `maxBytes`, keep its newest ~`keepBytes` (whole lines only)
 * and swap it in atomically. Returns 'pruned' | 'skip' | 'locked' | 'error'.
 * Self-contained (embedded in scripts): needs only `fsMod` and global Buffer.
 */
export function pruneJsonlTail(fsMod: any, file: string, maxBytes: number, keepBytes: number): string {
  if (!(maxBytes > 0)) { return 'skip'; }
  let st0: any;
  try { st0 = fsMod.statSync(file); } catch { return 'skip'; }
  if (st0.size <= maxBytes) { return 'skip'; }
  const lock = file + '.prune.lock';
  let lfd = -1;
  try { lfd = fsMod.openSync(lock, 'wx'); } catch {
    try { if (Date.now() - fsMod.statSync(lock).mtimeMs > 120000) { fsMod.unlinkSync(lock); } } catch { }
    return 'locked';
  }
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.prune.tmp';
  let fd = -1;
  let out = -1;
  let renamed = false;
  const copyRange = (from: number, to: number, write: (b: any) => void): void => {
    const CH = 1024 * 1024;
    let pos = from;
    while (pos < to) {
      const b = Buffer.alloc(Math.min(CH, to - pos));
      const n = fsMod.readSync(fd, b, 0, b.length, pos);
      if (n <= 0) { break; }
      write(b.subarray(0, n));
      pos += n;
    }
  };
  try {
    fd = fsMod.openSync(file, 'r');
    const st = fsMod.fstatSync(fd);
    if (st.size <= maxBytes) { return 'skip'; } // another process already pruned
    const keep = Math.max(0, Math.min(Math.floor(keepBytes), st.size));
    const start = st.size - keep;
    const buf = Buffer.alloc(keep);
    let got = 0;
    while (got < keep) {
      const n = fsMod.readSync(fd, buf, got, keep - got, start + got);
      if (n <= 0) { break; }
      got += n;
    }
    let cutIdx = 0;
    if (start > 0) {
      const prev = Buffer.alloc(1);
      fsMod.readSync(fd, prev, 0, 1, start - 1);
      if (prev[0] !== 0x0a) {
        const nl = buf.indexOf(0x0a);
        cutIdx = nl === -1 ? got : nl + 1;
      }
    }
    const cut = start + cutIdx;
    out = fsMod.openSync(tmp, 'w', st.mode & 0o777);
    if (got > cutIdx) { fsMod.writeSync(out, buf, cutIdx, got - cutIdx); }
    // Catch up with lines appended while we were copying.
    let pos = start + got;
    for (let i = 0; i < 5; i++) {
      const sz = fsMod.fstatSync(fd).size;
      if (sz <= pos) { break; }
      copyRange(pos, sz, (b) => { fsMod.writeSync(out, b); });
      pos = sz;
    }
    fsMod.closeSync(out); out = -1;
    fsMod.renameSync(tmp, file);
    renamed = true;
    // Lines that hit the old inode between the last check and the rename.
    const late = fsMod.fstatSync(fd).size;
    if (late > pos) { copyRange(pos, late, (b) => { fsMod.appendFileSync(file, b); }); }
    try {
      const ni = fsMod.statSync(file).ino;
      fsMod.writeFileSync(file + '.prune.json', JSON.stringify({ fromIno: st.ino, toIno: ni, cut, at: Date.now() }));
    } catch { }
    return 'pruned';
  } catch {
    return 'error';
  } finally {
    if (out !== -1) { try { fsMod.closeSync(out); } catch { } }
    if (!renamed) { try { fsMod.unlinkSync(tmp); } catch { } }
    if (fd !== -1) { try { fsMod.closeSync(fd); } catch { } }
    try { fsMod.closeSync(lfd); } catch { }
    try { fsMod.unlinkSync(lock); } catch { }
  }
}

/* eslint-enable @typescript-eslint/no-explicit-any */

/**
 * JS source for embedding into a generated script: defines
 * `hookEventsMaxBytes(fs, configFile, env)` and `pruneJsonlTail(fs, file, max, keep)`
 * plus `autodevPruneHookFile(fs, file, home, env)` (stat-first, cheap when small).
 * The opencode plugin (TypeScript run by Bun, untyped) can use it as-is.
 */
export function hookPruneSnippet(): string {
  return [
    hookEventsMaxBytes.toString(),
    pruneJsonlTail.toString(),
    'function autodevPruneHookFile(fsMod, file, home, env) {',
    '  try {',
    '    const sz = fsMod.statSync(file).size;',
    '    if (sz <= 1048576) { return; }',
    "    const max = hookEventsMaxBytes(fsMod, (home || '.') + '/.autodev/config.json', env);",
    '    if (max > 0 && sz > max) { pruneJsonlTail(fsMod, file, max, Math.floor(max * ' + HOOK_EVENTS_KEEP_FRACTION + ')); }',
    '  } catch { }',
    '}',
  ].join('\n');
}

// ── In-process API ─────────────────────────────────────────────────────────

let _capCache: { at: number; bytes: number; env: string | undefined } | null = null;

/** Effective cap in bytes for this process (config read at most every 60 s). */
export function resolveHookEventsMaxBytes(now = Date.now()): number {
  const envRaw = process.env[HOOK_EVENTS_MAX_ENV];
  if (_capCache && _capCache.env === envRaw && now - _capCache.at < 60_000) { return _capCache.bytes; }
  const bytes = hookEventsMaxBytes(fs, path.join(os.homedir(), '.autodev', 'config.json'), process.env);
  _capCache = { at: now, bytes, env: envRaw };
  return bytes;
}

/** Drop the cached cap (tests; after `config set --user`). */
export function resetHookEventsPruneCache(): void { _capCache = null; _throttle.clear(); }

/** Prune `file` now if it is over the configured cap. */
export function pruneHookEventsFile(file: string, maxBytes = resolveHookEventsMaxBytes()): string {
  try {
    return pruneJsonlTail(fs, file, maxBytes, Math.floor(maxBytes * HOOK_EVENTS_KEEP_FRACTION));
  } catch { return 'error'; }
}

const THROTTLE_APPENDS = 500;
const THROTTLE_MS = 60_000;
const _throttle = new Map<string, { n: number; at: number }>();

/**
 * Call after an append. Stats the file at most once per 500 appends or 60 s
 * (per file, per process); prunes only when over the cap. Never throws.
 */
export function maybePruneHookEvents(file: string, now = Date.now()): void {
  try {
    let t = _throttle.get(file);
    if (!t) { t = { n: 0, at: 0 }; _throttle.set(file, t); }
    t.n++;
    if (t.n < THROTTLE_APPENDS && now - t.at < THROTTLE_MS) { return; }
    t.n = 0; t.at = now;
    const max = resolveHookEventsMaxBytes(now);
    if (max <= 0) { return; }
    const sz = fs.statSync(file).size;
    if (sz > max) { pruneHookEventsFile(file, max); }
  } catch { /* ENOENT / races: next check retries */ }
}

/** Every `hooks-events*.jsonl` directly in `dir`. */
export function listHookEventsFiles(dir: string): string[] {
  try {
    return fs.readdirSync(dir)
      .filter((n) => /^hooks-events.*\.jsonl$/.test(n))
      .map((n) => path.join(dir, n));
  } catch { return []; }
}

export interface PruneAllResult { file: string; before: number; after: number; result: string }

/**
 * Prune the workspace (`<root>/.autodev/`) and global (`~/.autodev/`)
 * hooks-events files once — run at loop / mcp-operate startup so files written
 * by external hook scripts are capped too.
 */
export function pruneAllHookEvents(roots: Array<string | undefined>, opts: { includeGlobal?: boolean; maxBytes?: number } = {}): PruneAllResult[] {
  const max = opts.maxBytes ?? resolveHookEventsMaxBytes();
  const dirs = new Set<string>();
  for (const r of roots) { if (r) { dirs.add(path.resolve(r, '.autodev')); } }
  if (opts.includeGlobal !== false) { dirs.add(path.join(os.homedir(), '.autodev')); }
  const out: PruneAllResult[] = [];
  for (const d of dirs) {
    for (const f of listHookEventsFiles(d)) {
      let before = 0;
      try { before = fs.statSync(f).size; } catch { continue; }
      const result = max > 0 ? pruneHookEventsFile(f, max) : 'skip';
      let after = before;
      try { after = fs.statSync(f).size; } catch { /* gone */ }
      out.push({ file: f, before, after, result });
    }
  }
  return out;
}

/**
 * A byte-offset tailer saw `file` shrink or change inode. If our prune did it,
 * map the old offset into the new file; otherwise null (caller decides).
 */
export function rebasePrunedOffset(file: string, prevOffset: number, prevIno: number | null, st: { ino: number; size: number }): number | null {
  try {
    const s = JSON.parse(fs.readFileSync(file + '.prune.json', 'utf8'));
    if (!s || s.toIno !== st.ino) { return null; }
    if (prevIno !== null && s.fromIno !== prevIno) { return null; }
    if (typeof s.cut !== 'number' || prevOffset < s.cut) { return null; }
    return Math.min(prevOffset - s.cut, st.size);
  } catch { return null; }
}
