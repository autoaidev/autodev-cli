// ---------------------------------------------------------------------------
// npxCache — read the user's npx cache the way npm itself lays it out, so the
// MCP doctor can tell what `npx -y <spec> …` in an MCP entry will really run.
//
// npm (libnpmexec) installs every `npx <packages>` into
//   <npm cache>/_npx/<hash>/
// where <hash> = sha512(<package specs, sorted, joined by "\n">) → first 16 hex
// chars, and writes a package.json whose `dependencies` list those packages.
// If that folder looks installed, npx puts `<dir>/node_modules/.bin` first on
// PATH and runs the package's bin by NAME. When the folder is a partial install
// (no package.json in the package, no .bin link — an interrupted first start),
// the name falls through to whatever `autodev` is on PATH: the 2026-12-22
// incident ran an ancient global autodev-cli 1.6.0 that lacked --no-worker.
// ---------------------------------------------------------------------------

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/** npm's `_npx/<hash>` folder name for the packages of one npx call. */
export function npxCacheHash(packages: readonly string[]): string {
  const key = [...packages].sort((a, b) => a.localeCompare(b, 'en')).join('\n');
  return crypto.createHash('sha512').update(key).digest('hex').slice(0, 16);
}

/** `autodev-cli@latest` → `autodev-cli`; `@scope/pkg@^1` → `@scope/pkg`. */
export function npmSpecName(spec: string): string {
  const s = spec.trim();
  if (s.startsWith('@')) {
    const slash = s.indexOf('/');
    if (slash < 0) { return s; }
    const at = s.indexOf('@', slash);
    return at < 0 ? s : s.slice(0, at);
  }
  const at = s.indexOf('@');
  return at < 0 ? s : s.slice(0, at);
}

/** The part after the name: `autodev-cli@latest` → `latest`, bare → ''. */
export function npmSpecRange(spec: string): string {
  const name = npmSpecName(spec);
  return spec.trim().slice(name.length + 1);
}

export interface NpxCall {
  /** Package specs npx installs (`-p` values, else the first positional). */
  packages: string[];
  /** Arguments that belong to npx itself, up to and including the package/bin positional. */
  launcher: string[];
  /** Arguments passed to the package's bin. */
  rest: string[];
}

const NPX_BOOL_FLAGS = new Set(['-y', '--yes', '-q', '--quiet', '--no', '--no-install', '--ignore-existing', '--prefer-online', '--prefer-offline', '--offline']);

/** Split the arguments of an `npx` call. Null when it isn't a plain package call (`-c`, no package). */
export function parseNpxArgs(args: readonly string[]): NpxCall | null {
  const packages: string[] = [];
  let i = 0;
  for (; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '-c' || a === '--call' || a.startsWith('--call=')) { return null; }
    if (a === '-p' || a === '--package') { const v = args[i + 1]; if (v === undefined) { return null; } packages.push(String(v)); i++; continue; }
    if (a.startsWith('--package=')) { packages.push(a.slice('--package='.length)); continue; }
    if (a === '--') { continue; }
    if (NPX_BOOL_FLAGS.has(a) || /^--(yes|no|quiet)=/.test(a)) { continue; }
    if (a.startsWith('-')) { continue; }
    break; // first positional: the package (or, with -p, the bin name)
  }
  if (i >= args.length) { return null; }
  const positional = String(args[i]);
  if (packages.length === 0) { packages.push(positional); }
  return { packages, launcher: args.slice(0, i + 1).map(String), rest: args.slice(i + 1).map(String) };
}

export type NpxInstallState = 'ok' | 'broken';

export interface NpxInstall {
  /** Absolute `_npx/<hash>` folder. */
  dir: string;
  hash: string;
  /** `dependencies` of `<dir>/package.json` (null when that file is missing or unreadable). */
  dependencies: Record<string, string> | null;
  /** The package this record is about. */
  pkg: string;
  /** Its installed version (null when its package.json is missing). */
  version: string | null;
  state: NpxInstallState;
  /** What is missing, relative to `dir` (empty when ok). */
  missing: string[];
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch { return null; }
}

function exists(p: string): boolean { try { fs.statSync(p); return true; } catch { return false; } }

function binMap(pkgJson: Record<string, unknown>, name: string): Record<string, string> {
  const bin = pkgJson['bin'];
  if (typeof bin === 'string') { return { [name.startsWith('@') ? name.split('/')[1]! : name]: bin }; }
  if (bin && typeof bin === 'object') {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(bin as Record<string, unknown>)) { if (typeof v === 'string') { out[k] = v; } }
    return out;
  }
  return {};
}

/**
 * Is `<dir>` a complete install of `pkg`? Checks what npx needs to run it: the
 * package's package.json, every bin target, the `.bin` links, and that each
 * runtime dependency is present (hoisted or nested). For autodev-cli also the
 * compiled `out/cli.js` its bin loads.
 */
export function inspectNpxInstall(dir: string, pkg: string, platform: NodeJS.Platform = process.platform): NpxInstall {
  const top = readJson(path.join(dir, 'package.json'));
  const deps = top && top['dependencies'] && typeof top['dependencies'] === 'object'
    ? Object.fromEntries(Object.entries(top['dependencies'] as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
    : null;
  const missing: string[] = [];
  const rel = (...p: string[]): string => path.join(...p).split(path.sep).join('/');
  const pkgDir = path.join(dir, 'node_modules', pkg);
  const pj = readJson(path.join(pkgDir, 'package.json'));
  if (!top) { missing.push('package.json'); }
  if (!exists(pkgDir)) {
    missing.push(rel('node_modules', pkg));
  } else if (!pj) {
    missing.push(rel('node_modules', pkg, 'package.json'));
  }
  let version: string | null = null;
  if (pj) {
    version = typeof pj['version'] === 'string' ? pj['version'] : null;
    for (const [binName, target] of Object.entries(binMap(pj, pkg))) {
      if (!exists(path.join(pkgDir, target))) { missing.push(rel('node_modules', pkg, target)); }
      const link = path.join(dir, 'node_modules', '.bin', platform === 'win32' ? `${binName}.cmd` : binName);
      if (!exists(link)) { missing.push(rel('node_modules', '.bin', path.basename(link))); }
    }
    const rdeps = pj['dependencies'] && typeof pj['dependencies'] === 'object' ? Object.keys(pj['dependencies'] as object) : [];
    for (const d of rdeps) {
      if (!exists(path.join(dir, 'node_modules', d, 'package.json')) && !exists(path.join(pkgDir, 'node_modules', d, 'package.json'))) {
        missing.push(rel('node_modules', d));
      }
    }
    if (pkg === 'autodev-cli' && !exists(path.join(pkgDir, 'out', 'cli.js'))) { missing.push(rel('node_modules', pkg, 'out', 'cli.js')); }
  } else if (pkg === 'autodev-cli') {
    // Without its package.json we can't read the bin map; name what npx would look for.
    const link = platform === 'win32' ? 'autodev.cmd' : 'autodev';
    if (!exists(path.join(dir, 'node_modules', '.bin', link))) { missing.push(rel('node_modules', '.bin', link)); }
  }
  return {
    dir, hash: path.basename(dir), dependencies: deps, pkg, version,
    state: missing.length ? 'broken' : 'ok', missing,
  };
}

/**
 * Every `_npx/<hash>` install that holds `pkg`: folders whose package.json lists
 * it, plus `extraHashes` (folders npx would use for the specs at hand) that exist
 * even when their package.json is gone.
 */
export function listNpxInstalls(npmCache: string, pkg: string, extraHashes: readonly string[] = [], platform: NodeJS.Platform = process.platform): NpxInstall[] {
  const root = path.join(npmCache, '_npx');
  let names: string[] = [];
  try { names = fs.readdirSync(root); } catch { return []; }
  const wanted = new Set(extraHashes);
  const out: NpxInstall[] = [];
  for (const name of names.sort()) {
    const dir = path.join(root, name);
    try { if (!fs.lstatSync(dir).isDirectory()) { continue; } } catch { continue; }
    const top = readJson(path.join(dir, 'package.json'));
    const deps = top?.['dependencies'];
    const lists = !!deps && typeof deps === 'object' && Object.prototype.hasOwnProperty.call(deps, pkg);
    if (!lists && !wanted.has(name)) { continue; }
    out.push(inspectNpxInstall(dir, pkg, platform));
  }
  return out;
}

/**
 * May the doctor delete this install? Only an INCOMPLETE autodev-cli install that is
 * a real folder directly inside `<npmCache>/_npx/`, and whose package.json lists
 * nothing but autodev-cli (or is missing, for a folder npx would use for an
 * autodev-cli spec — `knownHashes`). Never a symlink, never anything else.
 */
export function isRemovableAutodevInstall(install: NpxInstall, npmCache: string, knownHashes: readonly string[] = []): boolean {
  if (install.pkg !== 'autodev-cli' || install.state !== 'broken') { return false; }
  try {
    const st = fs.lstatSync(install.dir);
    if (!st.isDirectory() || st.isSymbolicLink()) { return false; }
    const parent = fs.realpathSync(path.dirname(install.dir));
    if (parent !== fs.realpathSync(path.join(npmCache, '_npx'))) { return false; }
    if (path.basename(install.dir) !== install.hash || !/^[0-9a-f]{16}$/.test(install.hash)) { return false; }
  } catch { return false; }
  if (install.dependencies === null) { return knownHashes.includes(install.hash); }
  const names = Object.keys(install.dependencies);
  return names.length === 1 && names[0] === 'autodev-cli';
}

/**
 * A plain registry spec of autodev-cli — `autodev-cli`, `autodev-cli@latest`,
 * `autodev-cli@1.10.20`, `autodev-cli@^1.9` — the only npx form AutoDev writes.
 * Not a git / tarball / file / alias spec (those can carry anything, credentials too).
 */
export function isRegistryAutodevSpec(spec: string): boolean {
  if (npmSpecName(spec) !== 'autodev-cli') { return false; }
  const range = npmSpecRange(spec);
  return range === '' || /^[A-Za-z0-9.^~<>=*| -]+$/.test(range);
}

/** How long an incomplete install counts as "npx is still writing it". */
export const INSTALL_BUSY_MS = 10 * 60_000;

/** The newest mtime in an `_npx/<hash>` folder (the folder, its package files, two levels of node_modules; capped). */
export function newestMtime(dir: string, cap = 600): number {
  let newest = 0;
  let n = 0;
  const look = (p: string): fs.Stats | null => {
    if (n++ > cap) { return null; }
    try { const st = fs.lstatSync(p); if (st.mtimeMs > newest) { newest = st.mtimeMs; } return st; } catch { return null; }
  };
  look(dir);
  look(path.join(dir, 'package.json'));
  look(path.join(dir, 'package-lock.json'));
  const nm = path.join(dir, 'node_modules');
  if (!look(nm)?.isDirectory()) { return newest; }
  look(path.join(nm, '.package-lock.json'));
  let names: string[] = [];
  try { names = fs.readdirSync(nm); } catch { return newest; }
  for (const name of names) {
    if (n > cap) { break; }
    const p = path.join(nm, name);
    const st = look(p);
    if (!st?.isDirectory()) { continue; }
    let inner: string[] = [];
    try { inner = fs.readdirSync(p); } catch { continue; }
    for (const i of inner.slice(0, 40)) { if (n > cap) { break; } look(path.join(p, i)); }
  }
  return newest;
}

/**
 * Live processes that use `dir` (Linux /proc: cwd, argv or an open file inside it) —
 * an npx still installing there, or a server started from it. Other systems: [].
 */
export function processesUsing(dir: string, procRoot = '/proc', platform: NodeJS.Platform = process.platform): number[] {
  if (platform !== 'linux') { return []; }
  let real = dir;
  try { real = fs.realpathSync(dir); } catch { /* as given */ }
  const inside = (p: string): boolean => p === real || p.startsWith(real + path.sep) || p === dir || p.startsWith(dir + path.sep);
  const out: number[] = [];
  let pids: string[] = [];
  try { pids = fs.readdirSync(procRoot).filter((d) => /^\d+$/.test(d)); } catch { return []; }
  for (const pid of pids) {
    if (Number(pid) === process.pid) { continue; }
    const base = path.join(procRoot, pid);
    let argv: string[] = [];
    try { argv = fs.readFileSync(path.join(base, 'cmdline'), 'utf8').split('\0').filter(Boolean); } catch { continue; }
    if (argv.some((a) => a.includes(real) || a.includes(dir))) { out.push(Number(pid)); continue; }
    try { if (inside(fs.readlinkSync(path.join(base, 'cwd')))) { out.push(Number(pid)); continue; } } catch { /* not ours to read */ }
    // Open files only for npm/npx themselves (an installing npm holds files there).
    if (!argv.some((a) => /(^|[\\/])(npm|npx)(\.cmd|\.exe)?$|npm-cli\.js|npx-cli\.js/.test(a))) { continue; }
    let fds: string[] = [];
    try { fds = fs.readdirSync(path.join(base, 'fd')); } catch { continue; }
    for (const fd of fds.slice(0, 400)) {
      try { if (inside(fs.readlinkSync(path.join(base, 'fd', fd)))) { out.push(Number(pid)); break; } } catch { /* closed */ }
    }
  }
  return out;
}

export interface InstallActivity {
  /** Newest change inside the install (ms since epoch; 0 = unknown). */
  changedAt: number;
  /** Changed within INSTALL_BUSY_MS, or a live process uses it. */
  busy: boolean;
  pids: number[];
}

/** Is npx (or something) still working in this install? */
export function installActivity(dir: string, now = Date.now(), platform: NodeJS.Platform = process.platform): InstallActivity {
  const changedAt = newestMtime(dir);
  if (changedAt > 0 && now - changedAt < INSTALL_BUSY_MS) { return { changedAt, busy: true, pids: [] }; }
  const pids = processesUsing(dir, '/proc', platform);
  return { changedAt, busy: pids.length > 0, pids };
}

/** The npm cache folder: `npm_config_cache` if set, else `npm config get cache`, else npm's default. */
export function defaultNpmCache(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): string {
  if (platform === 'win32') {
    const local = env['LOCALAPPDATA'] || path.join(home, 'AppData', 'Local');
    return path.join(local, 'npm-cache');
  }
  return path.join(home, '.npm');
}

/** An npm config value from the environment (`npm_config_<key>`, any case), or undefined. */
function npmEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const want = `npm_config_${key}`.toLowerCase();
  for (const [k, v] of Object.entries(env)) { if (k.toLowerCase() === want && v) { return v; } }
  return undefined;
}

/** `key = value` from an npmrc (ini) file; `${VAR}` and a leading `~/` expanded. Null when unset/unreadable. */
export function npmrcValue(file: string, key: string, env: NodeJS.ProcessEnv, home: string): string | null {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  let found: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';') || line.startsWith('[')) { continue; }
    const eq = line.indexOf('=');
    if (eq <= 0 || line.slice(0, eq).trim() !== key) { continue; }
    let v = line.slice(eq + 1).trim();
    if (/^(["']).*\1$/.test(v)) { v = v.slice(1, -1); }
    v = v.replace(/\$\{([^}]+)\}/g, (_m, name: string) => env[name] ?? '');
    if (v.startsWith('~/') || v === '~') { v = path.join(home, v.slice(1)); }
    found = v; // the last one wins, as in npm
  }
  if (found === null || found === '') { return null; }
  return path.isAbsolute(found) ? found : path.resolve(path.dirname(file), found);
}

export interface NpmCacheResolution {
  cache: string;
  /** Where it came from: an explicit option, the environment, an npmrc file, or npm's default. */
  source: 'option' | 'env' | 'user-npmrc' | 'global-npmrc' | 'builtin-npmrc' | 'default';
  file?: string;
}

/**
 * npm's cache folder WITHOUT running npm, and without the folder's own .npmrc
 * (a repository must not choose where the doctor looks): `npm_config_cache`, then
 * `cache=` in the user npmrc (`npm_config_userconfig` or ~/.npmrc), the global npmrc
 * (`npm_config_globalconfig` or `<prefix>/etc/npmrc`) and npm's builtin npmrc, else
 * npm's default. `nodeBin`/`npxBin` (PATH's) locate the prefix and npm itself.
 */
export function resolveNpmCache(o: { env: NodeJS.ProcessEnv; platform: NodeJS.Platform; home: string; nodeBin?: string | null; npxBin?: string | null; given?: string }): NpmCacheResolution {
  if (o.given) { return { cache: o.given, source: 'option' }; }
  const fromEnv = npmEnv(o.env, 'cache');
  if (fromEnv) { return { cache: path.resolve(fromEnv.replace(/^~(?=$|[\\/])/, o.home)), source: 'env' }; }
  const user = npmEnv(o.env, 'userconfig') ?? path.join(o.home, '.npmrc');
  const u = npmrcValue(user, 'cache', o.env, o.home);
  if (u) { return { cache: u, source: 'user-npmrc', file: user }; }
  const real = (p: string): string => { try { return fs.realpathSync(p); } catch { return p; } };
  let prefix = npmEnv(o.env, 'prefix');
  if (!prefix && o.nodeBin) {
    const nodeDir = path.dirname(real(o.nodeBin));
    prefix = o.platform === 'win32' ? nodeDir : path.dirname(nodeDir);
  }
  const global = npmEnv(o.env, 'globalconfig') ?? (prefix ? path.join(prefix, 'etc', 'npmrc') : null);
  if (global) {
    const g = npmrcValue(global, 'cache', o.env, o.home);
    if (g) { return { cache: g, source: 'global-npmrc', file: global }; }
  }
  if (o.npxBin) {
    // <npm>/bin/npx-cli.js → <npm>/npmrc
    const builtin = path.join(path.dirname(path.dirname(real(o.npxBin))), 'npmrc');
    const b = npmrcValue(builtin, 'cache', o.env, o.home);
    if (b) { return { cache: b, source: 'builtin-npmrc', file: builtin }; }
  }
  return { cache: defaultNpmCache(o.env, o.platform, o.home), source: 'default' };
}
