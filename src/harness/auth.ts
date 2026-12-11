// ---------------------------------------------------------------------------
// Harness server auth (docs/HARNESS-API-PLAN.md §3.2).
//
//   * Bearer token: a fresh randomBytes(32) base64url per `harness serve` start,
//     or a stable one from `--token-file` (read, or created 0600 when missing).
//     Compared in constant time (sha256 digests → timingSafeEqual, so the
//     comparison never leaks the expected length either).
//   * Host header allow-list (anti DNS-rebinding): 127.0.0.1 / localhost / [::1],
//     with or without a port. Anything else → 403.
//   * Browser Origin: a request carrying `Origin` is refused (403) unless that
//     exact origin was allowed with `--allow-origin`. Requests without Origin
//     (curl, SDKs, other programs) are allowed.
//
// Nothing here ever logs or returns the token.
// ---------------------------------------------------------------------------

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { writeFileSecure } from '../core/secureFile';

/** Token charset accepted from a --token-file (base64/base64url/hex/printable-safe). */
const TOKEN_RE = /^[A-Za-z0-9._~+/=-]{16,512}$/;

/** A fresh bearer token: 32 random bytes, base64url (43 chars). */
export function generateToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export interface TokenFileResult {
  token: string;
  /** True when the file did not exist and was created (0600) with a new token. */
  created: boolean;
  /** True when an existing file was group/other-accessible and was tightened to 0600. */
  tightened: boolean;
}

/**
 * `--token-file f`: read the token from `file` (trimmed), or create the file
 * (0600, parent dirs as needed) with a fresh token when it does not exist.
 * Throws an Error (message never contains the token) when the file exists but
 * holds no usable token.
 */
export function loadOrCreateTokenFile(file: string): TokenFileResult {
  const abs = path.resolve(file);
  let raw: string | null = null;
  try {
    // Never follow a symlink: a planted link could point the token at (or leak
    // it into) another file. lstat first, then O_NOFOLLOW where available.
    if (fs.lstatSync(abs).isSymbolicLink()) { throw new Error(`token file ${abs} is a symlink — refusing`); }
    const fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try { raw = fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === undefined) { throw e; }
    if (code !== 'ENOENT') { throw new Error(`cannot read token file ${abs}: ${code === 'ELOOP' ? 'is a symlink' : code}`); }
  }
  if (raw === null) {
    const token = generateToken();
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    // 'wx': never clobber a file created concurrently by someone else.
    const fd = fs.openSync(abs, 'wx', 0o600);
    try { fs.writeSync(fd, token + '\n'); } finally { fs.closeSync(fd); }
    try { fs.chmodSync(abs, 0o600); } catch { /* non-POSIX fs */ }
    return { token, created: true, tightened: false };
  }
  const token = raw.trim();
  if (!TOKEN_RE.test(token)) {
    throw new Error(`token file ${abs} does not contain a usable token (16-512 chars of [A-Za-z0-9._~+/=-])`);
  }
  let tightened = false;
  try {
    const st = fs.statSync(abs);
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      fs.chmodSync(abs, 0o600);
      tightened = true;
    }
  } catch { /* best effort */ }
  return { token, created: false, tightened };
}

/** Rewrite a token file (tests / rotation tooling). 0600. */
export function writeTokenFile(file: string, token: string): void {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  writeFileSecure(path.resolve(file), token + '\n');
}

function digest(s: string): Buffer {
  return crypto.createHash('sha256').update(s, 'utf8').digest();
}

/**
 * Constant-time check of an `Authorization` header against the expected token.
 * Accepts only `Bearer <token>` (scheme case-insensitive).
 */
export function bearerMatches(expected: string, header: string | string[] | undefined): boolean {
  if (!expected || typeof header !== 'string') { return false; }
  const m = /^\s*bearer\s+(\S+)\s*$/i.exec(header);
  const given = m ? m[1] : '';
  // Always run the comparison (even for a malformed header) so timing does not
  // reveal which branch was taken.
  const ok = crypto.timingSafeEqual(digest(given), digest(expected));
  return ok && !!m;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Host header allow-list: `127.0.0.1`, `localhost` or `[::1]`, optionally with
 * `:<port>`. A missing Host (HTTP/1.0) is refused too.
 */
export function hostAllowed(host: string | string[] | undefined): boolean {
  if (typeof host !== 'string' || !host) { return false; }
  const h = host.trim().toLowerCase();
  let name = h;
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    if (end < 0) { return false; }
    name = h.slice(0, end + 1);
    const rest = h.slice(end + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) { return false; }
  } else {
    const i = h.indexOf(':');
    if (i >= 0) {
      name = h.slice(0, i);
      if (!/^\d{1,5}$/.test(h.slice(i + 1))) { return false; }
    }
  }
  return LOOPBACK_HOSTS.has(name);
}

/** Normalize an origin for comparison (`scheme://host[:port]`, lowercase, no trailing slash). */
export function normalizeOrigin(o: string): string {
  return String(o).trim().replace(/\/+$/, '').toLowerCase();
}

/**
 * Origin rule: no Origin header → allowed (non-browser client). A browser
 * Origin → allowed only when it is in `allowed` (exact, normalized). The
 * literal `null` origin is never allowed.
 */
export function originAllowed(origin: string | string[] | undefined, allowed: ReadonlySet<string>): boolean {
  if (origin === undefined) { return true; }
  if (typeof origin !== 'string') { return false; }
  const o = normalizeOrigin(origin);
  if (!o || o === 'null') { return false; }
  return allowed.has(o);
}
