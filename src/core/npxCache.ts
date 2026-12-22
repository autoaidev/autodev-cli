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

/** The npm cache folder: `npm_config_cache` if set, else `npm config get cache`, else npm's default. */
export function defaultNpmCache(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): string {
  if (platform === 'win32') {
    const local = env['LOCALAPPDATA'] || path.join(home, 'AppData', 'Local');
    return path.join(local, 'npm-cache');
  }
  return path.join(home, '.npm');
}
