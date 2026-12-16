import * as fs from 'fs';
import * as path from 'path';
import { writeFileSecure } from './secureFile';
import { clearWarning, recordWarning } from './warnings';

// ---------------------------------------------------------------------------
// jsoncFile — the ONE way AutoDev reads and edits JSON config files it does not
// fully own (.mcp.json, .vscode/mcp.json, opencode.json, .claude/settings*.json,
// ~/.claude.json, .github/copilot/settings*.json, .autodev/settings.json, …).
//
// Rules (review finding B1):
//   1. READ JSONC-aware: `//` and `/* */` comments and trailing commas are
//      normal in these files (VS Code writes them; users add them).
//   2. NEVER start fresh on a file that does not parse. The old writers caught
//      the JSON.parse error and wrote `{ …just our keys… }`, silently deleting
//      every user server in a `.mcp.json` that had one `//` comment. A file that
//      exists but does not parse is REFUSED (ConfigParseError) — the caller logs
//      it and the file is left byte-for-byte as it was.
//   3. Never REWRITE a JSONC file (one with comments / trailing commas): a
//      rewrite would drop the user's comments, so a change to one is refused
//      too (ConfigJsoncError) — the user adds it by hand. Reading it is fine.
//
// Deliberately dependency-free (no jsonc-parser): the VS Code extension
// esbuild-bundles these modules, and jsonc-parser's UMD entry does not survive
// bundling (its relative requires are invisible to the bundler).
// ---------------------------------------------------------------------------

export type JsonObject = Record<string, unknown>;

export type JsonConfigRead =
  | { ok: true; exists: boolean; value: JsonObject; text: string; plainJson: boolean }
  | { ok: false; exists: true; error: string };

/** Thrown by updateJsonConfig when a config file exists but does not parse. Nothing is written. */
export class ConfigParseError extends Error {
  constructor(public readonly file: string, public readonly reason: string, message?: string) {
    super(message ?? `refusing to modify ${file}: it does not parse as JSON/JSONC (${reason}) — fix it by hand; AutoDev never overwrites a config it cannot read`);
    this.name = 'ConfigParseError';
  }
}

/** Thrown by updateJsonConfig for a change to a JSONC file (it would lose its comments). Nothing is written. */
export class ConfigJsoncError extends ConfigParseError {
  constructor(file: string) {
    super(file, 'has comments / trailing commas',
      `refusing to rewrite ${file}: it has comments or trailing commas (JSONC) that a rewrite would drop — make the change by hand (or remove the comments)`);
    this.name = 'ConfigJsoncError';
  }
}

function isPlainObject(v: unknown): v is JsonObject {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Index of the next non-whitespace, non-comment char at/after `i` (text.length when none). */
function skipTrivia(text: string, i: number): number {
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '﻿') { i++; continue; }
    if (c === '/' && text[i + 1] === '/') { while (i < n && text[i] !== '\n') { i++; } continue; }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    break;
  }
  return i;
}

/**
 * JSONC → plain JSON text: drop comments (outside strings) and trailing commas
 * before `}` / `]`. Throws on an unterminated block comment.
 */
export function stripJsonc(text: string): string {
  let out = '';
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      // Copy a string literal verbatim (escapes included).
      let j = i + 1;
      while (j < n && text[j] !== '"') { j += text[j] === '\\' ? 2 : 1; }
      out += text.slice(i, Math.min(j + 1, n));
      i = j + 1;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') { while (i < n && text[i] !== '\n') { i++; } continue; }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) { throw new Error('unterminated block comment'); }
      out += ' ';
      i = end + 2;
      continue;
    }
    if (c === ',') {
      const next = text[skipTrivia(text, i + 1)];
      if (next === '}' || next === ']') { i++; continue; } // trailing comma
    }
    out += c;
    i++;
  }
  return out;
}

/** Parse JSON/JSONC text. `{ ok:false }` when it does not parse or its top level is not an object. */
export function parseJsonConfigText(text: string): { ok: true; value: JsonObject; plainJson: boolean } | { ok: false; error: string } {
  const body = text.replace(/^﻿/, '');
  if (!body.trim()) { return { ok: true, value: {}, plainJson: true }; }
  let plainJson = true;
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    plainJson = false;
    try { v = JSON.parse(stripJsonc(body)); }
    catch (e) { return { ok: false, error: (e as Error).message }; }
  }
  if (!isPlainObject(v)) { return { ok: false, error: 'top-level value is not an object' }; }
  return { ok: true, value: v, plainJson };
}

/** Read a JSON/JSONC config. Missing file → `{ ok:true, exists:false, value:{} }`. */
export function readJsonConfig(file: string): JsonConfigRead {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') { return { ok: true, exists: false, value: {}, text: '', plainJson: true }; }
    return { ok: false, exists: true, error: (e as Error).message };
  }
  const r = parseJsonConfigText(text);
  if (!r.ok) { return { ok: false, exists: true, error: r.error }; }
  return { ok: true, exists: true, value: r.value, text, plainJson: r.plainJson };
}

/** Structural equality that ignores object key order (arrays are ordered). */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) { return true; }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) { return false; }
    return a.every((x, i) => jsonEqual(x, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    if (ka.length !== kb.length) { return false; }
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && jsonEqual(a[k], b[k]));
  }
  return false;
}

export interface UpdateJsonOptions {
  /** Write owner-only (0600) — for files that can carry credentials. */
  secure?: boolean;
  /** End the serialised file with a newline (default true). */
  trailingNewline?: boolean;
  /**
   * Workspace whose `.autodev/warnings.json` should record a refusal (code
   * `config-unparseable`, cleared again once a write of this file succeeds), so
   * the user SEES that AutoDev left their file alone — not just a log line.
   */
  warnRoot?: string;
}

/** Plain-words message for a refused config (used in .autodev/warnings.json). */
export function refusalMessage(err: unknown, file: string): string {
  if (err instanceof ConfigJsoncError) {
    return `${file} has comments or trailing commas, so AutoDev did not change it (rewriting it would delete your comments). AutoDev's settings are missing from that file until you add them by hand or remove the comments.`;
  }
  if (err instanceof ConfigParseError) {
    return `AutoDev could not read ${file} (it is not valid JSON: ${err.reason}) and left it untouched. Fix the file and AutoDev will update it again.`;
  }
  return `AutoDev could not update ${file}: ${(err as Error)?.message ?? String(err)}`;
}

/**
 * Read → mutate → write a JSON config. Returns 'written' | 'unchanged'.
 *  - file exists but does not parse      → throws ConfigParseError, writes nothing;
 *  - JSONC file whose value would change → throws ConfigJsoncError, writes nothing;
 *  - value unchanged                     → 'unchanged', writes nothing;
 *  - missing file                        → created (parent dirs too).
 * `mutate` gets a deep copy; returning `false` aborts with no write.
 */
export function updateJsonConfig(
  file: string,
  mutate: (cfg: JsonObject) => void | false,
  opts: UpdateJsonOptions = {},
): 'written' | 'unchanged' {
  const refuse = (e: ConfigParseError): never => {
    if (opts.warnRoot) { recordWarning(opts.warnRoot, 'config-unparseable', file, refusalMessage(e, file)); }
    throw e;
  };
  const ok = (v: 'written' | 'unchanged'): 'written' | 'unchanged' => {
    if (opts.warnRoot) { clearWarning(opts.warnRoot, 'config-unparseable', file); }
    return v;
  };
  const r = readJsonConfig(file);
  if (!r.ok) { return refuse(new ConfigParseError(file, r.error)); }
  const next = JSON.parse(JSON.stringify(r.value)) as JsonObject;
  if (mutate(next) === false) { return ok('unchanged'); }
  if (r.exists && jsonEqual(r.value, next)) { return ok('unchanged'); }
  if (r.exists && !r.plainJson) { return refuse(new ConfigJsoncError(file)); }
  const out = JSON.stringify(next, null, 2) + (opts.trailingNewline === false ? '' : '\n');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (opts.secure) { writeFileSecure(file, out); } else { fs.writeFileSync(file, out, 'utf8'); }
  return ok('written');
}
