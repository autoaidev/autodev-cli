// Office-pushed MCP configs may carry credential placeholders instead of secret
// values. A placeholder is an object `{"$cred":"<id>"}` (optional `$template`)
// used as an entire env value, an entire header value, or one args element.
//
// This build advertises `mcpCredRefs` on the hello frame. Resolution still runs
// only when the office sends a grant with the push, or explicitly asks for one.
// The CLI never builds or signs a grant: the token and the resolve URL are
// opaque values the office provides. Resolved secrets are substituted in memory
// and then written only by the MCP config writers that already run. They are
// registered with the runtime redaction set so logs, hook events and reports
// cannot echo them.

import { rememberSecret } from './redactSecrets';
import { entryIsOff, isRemoteMcp } from './projectMcp';
import { loadSettingsForRoot } from './settingsLoader';
import { readUserMcpCredResolveHosts } from './userConfig';

/** Compiled in. Hello frames advertise the capability only when this is true. */
export const MCP_CRED_REFS = true;

/** Spread onto an `agent_online` payload. Empty when this build has no support. */
export function mcpCredRefsMeta(): { mcpCredRefs: true } | Record<string, never> {
  return MCP_CRED_REFS ? { mcpCredRefs: true } : {};
}

/** Office route that mints a one-shot resolve grant. The CLI does not sign it. */
export const MCP_CRED_GRANT_PATH = '/api/agents/mcp-credential-grant';

// 1-19 digits, at most PHP_INT_MAX: the deployer refuses anything larger.
const CRED_ID = /^[1-9][0-9]{0,18}$/;
const MAX_CRED_ID = '9223372036854775807';
const SHORT_SECRET = 4;
const TOTAL_TIMEOUT_MS = 5000;
const MAX_BODY_CHARS = 1_048_576;
const MAX_GRANT_CHARS = 8192;
const RATE_BACKOFF_MS = [500, 1000, 2000];
const MAX_RATE_TRIES = 3;
const MAX_RETRY_WAIT_MS = 5000;

/** Failure codes the office and the resolve endpoint actually use, plus local ones. */
const REASON_CODES = new Set([
  'purpose_forbidden',
  'scope_mismatch',
  'assertion_invalid',
  'replay',
  'assertion_replayed',
  'rate_limited',
  'not_found',
  'customer_scope',
  'pixel_user_required',
  'ref_taken',
  'assertion_expired',
  'needs_owner_approval',
  'service_token_forbidden',
  'payload_too_large',
  'capability_off',
  'invalid_placeholder',
  'grant_unavailable',
]);

export interface CredOffer {
  /** `false` forces resolution off. `true` asks for a grant when the frame has none. */
  mcpCredRefs?: boolean;
  grant?: string;
  resolveUrl?: string;
  /** Set when the office sent a well-formed id list (it may be empty). */
  credentialIds?: string[];
  /** The office sent an id list that is not a list of decimal ids. */
  credentialIdsMalformed?: boolean;
  /** Seconds of remaining life, when the office sent `expires_in`. */
  expiresIn?: number;
  /** Absolute expiry in unix milliseconds, when the office sent one. */
  expiresAt?: number;
  purpose?: string;
}

export interface CredSlot {
  server: string;
  where: 'env' | 'header' | 'arg';
  key: string;
  id: string;
  template?: string;
}

export interface CredScan {
  present: boolean;
  illegal: boolean;
  /** Placeholders on servers that are not switched off. Disabled slots are not resolved. */
  slots: CredSlot[];
  /** Every server name that contained a placeholder. */
  servers: string[];
}

export type CredPrep =
  | { action: 'ready'; entries: Record<string, unknown>; shortSecrets?: number }
  | { action: 'abort'; code: string; servers: string[] };

type CredRef = { id: string; template?: string };

function finiteNumber(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) { return v; }
  if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) { return Number(v); }
  return undefined;
}

function credIdOk(s: string): boolean {
  return CRED_ID.test(s) && (s.length < MAX_CRED_ID.length || s <= MAX_CRED_ID);
}

function idString(v: unknown): string | undefined {
  if (typeof v === 'string' && credIdOk(v)) { return v; }
  if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && credIdOk(String(v))) { return String(v); }
  return undefined;
}

/** `undefined` when the field is absent. `{ok:false}` when it is present but unusable. */
function parseIdList(raw: unknown): { ok: true; ids: string[] } | { ok: false } | undefined {
  if (raw === undefined || raw === null) { return undefined; }
  if (!Array.isArray(raw)) { return { ok: false }; }
  const ids: string[] = [];
  for (const item of raw) {
    const id = idString(item);
    if (!id) { return { ok: false }; }
    if (!ids.includes(id)) { ids.push(id); }
  }
  return { ok: true, ids };
}

/**
 * Unix milliseconds.
 * Values past 1e12 are already milliseconds. Values past 1e11 are also
 * milliseconds (a second-count that large is year 5138). Smaller numbers are
 * unix seconds when `smallAsSeconds` is set — `expires_at: 60` is 1970, not
 * "missing" — and are left undefined for the `expiry` field so a short TTL
 * such as 60 stays a TTL.
 */
function absoluteTime(raw: unknown, smallAsSeconds = false): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (Math.abs(raw) > 1e11) { return raw; }
    if (smallAsSeconds || raw > 1e9) { return raw * 1000; }
    return undefined;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) { return absoluteTime(Number(trimmed), smallAsSeconds); }
    const t = Date.parse(trimmed);
    if (!Number.isNaN(t)) { return t; }
  }
  return undefined;
}

/**
 * `expires_in` is seconds of life. `expires_at` is an absolute time.
 * `expiry` is whichever the office sent: a small number is seconds of life,
 * a unix timestamp or an ISO string is absolute.
 */
function parseExpiry(src: Record<string, unknown>): { expiresIn?: number; expiresAt?: number } {
  let expiresIn = finiteNumber(src['expires_in'] ?? src['expiresIn']);
  let expiresAt = absoluteTime(src['expires_at'] ?? src['expiresAt'], true);
  const expiry = src['expiry'];
  if (expiry !== undefined) {
    const asAt = absoluteTime(expiry, false);
    if (asAt !== undefined) {
      if (expiresAt === undefined) { expiresAt = asAt; }
    } else {
      const asTtl = finiteNumber(expiry);
      if (asTtl !== undefined && expiresIn === undefined) { expiresIn = asTtl; }
    }
  }
  return {
    ...(expiresIn !== undefined ? { expiresIn } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

function grantExpired(exp: { expiresIn?: number; expiresAt?: number }): boolean {
  if (typeof exp.expiresIn === 'number' && exp.expiresIn <= 0) { return true; }
  if (typeof exp.expiresAt === 'number' && exp.expiresAt <= Date.now()) { return true; }
  return false;
}

function asCredRef(v: unknown): CredRef | 'no' | 'bad' {
  if (!v || typeof v !== 'object' || Array.isArray(v)) { return 'no'; }
  const o = v as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(o, '$cred')) { return 'no'; }
  const keys = Object.keys(o);
  if (!keys.every((k) => k === '$cred' || k === '$template')) { return 'bad'; }
  const id = idString(o['$cred']);
  if (!id) { return 'bad'; }
  if (Object.prototype.hasOwnProperty.call(o, '$template')) {
    const t = o['$template'];
    if (typeof t !== 'string' || t.length < 1 || t.length > 200) { return 'bad'; }
    if (t.split('{value}').length !== 2) { return 'bad'; }
    const rest = t.split('{value}').join('');
    if (rest.includes('{') || rest.includes('}')) { return 'bad'; }
    return { id, template: t };
  }
  return { id };
}

/**
 * The config writer keeps headers on a remote entry and env/args on a stdio
 * entry. A placeholder on a field that write would drop must not be resolved:
 * the grant would be spent and the server would start without the secret.
 */
function fieldKept(entry: unknown, where: 'env' | 'header' | 'arg'): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { return false; }
  const e = entry as { url?: string; command?: string };
  if (isRemoteMcp(e)) { return where === 'header'; }
  if (typeof e.command === 'string' && e.command.length > 0) { return where === 'env' || where === 'arg'; }
  return false;
}

function legalSlot(path: string[], fromArray: boolean): 'env' | 'header' | 'arg' | null {
  if (path.length !== 2) { return null; }
  const [head, tail] = path;
  if (!fromArray && (head === 'env' || head === 'headers')
    && tail !== '__proto__' && tail !== 'constructor' && tail !== 'prototype') {
    return head === 'env' ? 'env' : 'header';
  }
  if (fromArray && head === 'args' && /^\d+$/.test(tail)) { return 'arg'; }
  return null;
}

function walkValue(
  value: unknown,
  path: string[],
  fromArray: boolean,
  server: string,
  off: boolean,
  scan: CredScan,
  slots: CredSlot[],
  servers: Set<string>,
): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      walkValue(value[i], [...path, String(i)], true, server, off, scan, slots, servers);
    }
    return;
  }
  const ref = asCredRef(value);
  if (ref === 'bad') {
    scan.present = true;
    scan.illegal = true;
    servers.add(server);
    return;
  }
  if (ref !== 'no') {
    scan.present = true;
    servers.add(server);
    const where = legalSlot(path, fromArray);
    if (!where) { scan.illegal = true; return; }
    if (!off) {
      slots.push({ server, where, key: path[1], id: ref.id, ...(ref.template ? { template: ref.template } : {}) });
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, child] of Object.entries(value as Record<string, unknown>)) {
      walkValue(child, [...path, k], false, server, off, scan, slots, servers);
    }
  }
}

/** Walk a pushed server map. No `$cred` object → `{present:false}` and the caller stays synchronous. */
export function credPlaceholderScan(entries: Record<string, unknown>): CredScan {
  const scan: CredScan = { present: false, illegal: false, slots: [], servers: [] };
  const slots: CredSlot[] = [];
  const servers = new Set<string>();
  for (const [name, raw] of Object.entries(entries || {})) {
    if (!raw || typeof raw !== 'object') { continue; }
    const off = entryIsOff(raw as { enabled?: unknown });
    walkValue(raw, [], false, name, off, scan, slots, servers);
  }
  scan.slots = slots;
  scan.servers = [...servers];
  return scan;
}

function nestedGrant(msg: Record<string, unknown>): Record<string, unknown> | null {
  for (const key of ['credential_grant', 'credentialGrant']) {
    const nest = msg[key];
    if (nest && typeof nest === 'object' && !Array.isArray(nest)) { return nest as Record<string, unknown>; }
  }
  return null;
}

function pick(top: Record<string, unknown>, nest: Record<string, unknown> | null, key: string): unknown {
  if (Object.prototype.hasOwnProperty.call(top, key)) { return top[key]; }
  if (nest && Object.prototype.hasOwnProperty.call(nest, key)) { return nest[key]; }
  return undefined;
}

/** Fields the office may send next to `mcpServers`. Absent when the frame carries none of them. */
export function parseCredOffer(msg: Record<string, unknown>): CredOffer | undefined {
  const nest = nestedGrant(msg);
  const grant = pick(msg, nest, 'grant');
  const resolveUrl = pick(msg, nest, 'resolve_url') ?? pick(msg, nest, 'resolveUrl');
  const idsRaw = pick(msg, nest, 'credential_ids') ?? pick(msg, nest, 'credentialIds');
  const flag = pick(msg, nest, 'mcpCredRefs');
  const purpose = pick(msg, nest, 'purpose');
  const expSrc: Record<string, unknown> = {};
  for (const key of ['expires_in', 'expiresIn', 'expires_at', 'expiresAt', 'expiry']) {
    const v = pick(msg, nest, key);
    if (v !== undefined) { expSrc[key] = v; }
  }
  const hasExp = Object.keys(expSrc).length > 0;
  const touched = grant !== undefined || resolveUrl !== undefined || idsRaw !== undefined
    || flag !== undefined || purpose !== undefined || hasExp || nest !== null;
  if (!touched) { return undefined; }

  const ids = parseIdList(idsRaw);
  const exp = parseExpiry(expSrc);
  const offer: CredOffer = { ...exp };
  if (flag === true || flag === false) { offer.mcpCredRefs = flag; }
  if (typeof grant === 'string') { offer.grant = grant; }
  if (typeof resolveUrl === 'string') { offer.resolveUrl = resolveUrl; }
  if (ids && ids.ok) { offer.credentialIds = ids.ids; }
  if (ids && !ids.ok) { offer.credentialIdsMalformed = true; }
  if (typeof purpose === 'string') { offer.purpose = purpose; }
  return offer;
}

/** Where a resolve POST may go. The default is the office origin and nothing else. */
export interface ResolveUrlPolicy {
  /** `http(s)://host[:port]` of the office connection, or null when this workspace is unbound. */
  officeOrigin: string | null;
  /**
   * Extra hosts from the workspace `mcpCredResolveHosts` list and the user-level
   * list in `~/.autodev/config.json`. A hostname, `host:port`, or an origin.
   * This does not relax the `https` rule.
   */
  allowHosts: readonly string[];
}

/**
 * 127.0.0.0/8. Dotted quad, or the two-group hex form a URL parser stores for
 * an IPv4-mapped address (`::ffff:7f00:1` is 127.0.0.1). Other mapped
 * addresses are not loopback.
 */
function ipv4Loopback(v4: string): boolean {
  const dotted = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4);
  if (dotted) {
    const parts = [dotted[1], dotted[2], dotted[3], dotted[4]].map((x) => Number(x));
    if (parts.some((n) => n > 255)) { return false; }
    return parts[0] === 127;
  }
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v4);
  if (!hex) { return false; }
  const hi = Number.parseInt(hex[1], 16);
  return (hi >> 8) === 127;
}

/**
 * Loopback is the only host that may use plain `http`: 127.0.0.0/8, `::1`,
 * and `localhost`, including IPv4-mapped `::ffff:127.x.x.x`.
 */
function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1') { return true; }
  if (h.startsWith('::ffff:')) { return ipv4Loopback(h.slice('::ffff:'.length)); }
  return ipv4Loopback(h);
}

/**
 * True when `t` is only `scheme://host[:port][/]`. Checked on the raw text
 * because the URL parser collapses `/foo/..` to `/`, drops a bare `?` or `#`,
 * and ignores an empty userinfo. Those are still not origins.
 */
function rawIsOriginOnly(t: string): boolean {
  if (/[?#\\@]/.test(t)) { return false; }
  const scheme = t.indexOf('://');
  if (scheme < 0) { return false; }
  let rest = t.slice(scheme + 3);
  if (rest.startsWith('[')) {
    const end = rest.indexOf(']');
    if (end < 0) { return false; }
    rest = rest.slice(end + 1);
  } else {
    const slash = rest.indexOf('/');
    rest = slash < 0 ? '' : rest.slice(slash);
  }
  if (rest.startsWith(':')) {
    const slash = rest.indexOf('/');
    const port = slash < 0 ? rest.slice(1) : rest.slice(1, slash);
    if (!/^\d+$/.test(port)) { return false; }
    rest = slash < 0 ? '' : rest.slice(slash);
  }
  return rest === '' || rest === '/';
}

/**
 * Canonical `scheme://host:port` for a credential-resolve origin, or null.
 * `https` is accepted from any host. `http` is accepted only for loopback.
 * A path, query, fragment, or userinfo is refused — nothing is stripped.
 * The default port is written out (`443` / `80`). The allowlist treats a
 * missing port as every port, and an origin is one port.
 */
export function canonicalCredResolveOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string') { return null; }
  const t = raw.trim();
  if (!t || t.length > 2048 || /[\s\0*]/.test(t)) { return null; }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) { return null; }
  if (!rawIsOriginOnly(t)) { return null; }
  let u: URL;
  try { u = new URL(t); } catch { return null; }
  if (u.username || u.password) { return null; }
  if (u.search || u.hash) { return null; }
  if (u.pathname !== '' && u.pathname !== '/') { return null; }
  const loopback = isLoopbackHostname(u.hostname);
  if (u.protocol === 'https:') { /* encrypted */ }
  else if (u.protocol === 'http:' && loopback) { /* local dev only */ }
  else { return null; }
  if (!u.hostname || u.hostname === '.' || u.hostname === '[]') { return null; }
  // `host` already brackets an IPv6 name. Some runtimes also put the brackets
  // on `hostname`, so do not add a second pair. A missing port is the scheme
  // default; write it out so the allowlist does not treat it as every port.
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  const host = u.port ? u.host : `${u.host}:${port}`;
  return `${u.protocol}//${host}`;
}

interface AllowHost { host: string; port: string }

/** `''` port means any port. An explicit `:443` stays `443` even though URL collapses it. */
function explicitPort(raw: string): string {
  const tail = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split('/')[0]?.split('?')[0]?.split('#')[0] ?? '';
  const m = tail.startsWith('[') ? /^\[.*\]:(\d+)$/.exec(tail) : /:(\d+)$/.exec(tail);
  return m ? m[1] : '';
}

function parseAllowHost(entry: string): AllowHost | null {
  const t = entry.trim();
  if (!t || t.length > 2048 || /[\s\0*]/.test(t)) { return null; }
  let u: URL;
  try {
    u = /^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? new URL(t) : new URL(`https://${t}`);
  } catch { return null; }
  if (u.username || u.password) { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') { return null; }
  if (!u.hostname) { return null; }
  return { host: u.hostname.toLowerCase(), port: explicitPort(t) };
}

function portsMatch(url: URL, want: string): boolean {
  if (want === '') { return true; }
  if (url.port === want) { return true; }
  if (want === '443' && url.protocol === 'https:' && url.port === '') { return true; }
  if (want === '80' && url.protocol === 'http:' && url.port === '') { return true; }
  return false;
}

function hostAllowlisted(url: URL, allowHosts: readonly string[]): boolean {
  const host = url.hostname.toLowerCase();
  for (const entry of allowHosts) {
    if (typeof entry !== 'string') { continue; }
    const parsed = parseAllowHost(entry);
    if (!parsed || parsed.host !== host) { continue; }
    if (portsMatch(url, parsed.port)) { return true; }
  }
  return false;
}

function sameOrigin(url: URL, officeOrigin: string | null): boolean {
  if (!officeOrigin) { return false; }
  let o: URL;
  try { o = new URL(officeOrigin); } catch { return false; }
  return o.protocol === url.protocol && o.host === url.host;
}

/**
 * A resolve URL the CLI will POST the grant to.
 * `https` is required unless the host is loopback. The host must be the office
 * connection's origin, or a host in `allowHosts`. Anything else is refused
 * before a request is made, so a pushed frame cannot send the grant elsewhere.
 */
export function acceptedResolveUrl(raw: string | undefined, policy: ResolveUrlPolicy): string | null {
  if (typeof raw !== 'string' || raw.length < 1 || raw.length > 2048) { return null; }
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.username || u.password) { return null; }
  const loopback = isLoopbackHostname(u.hostname);
  if (u.protocol === 'https:') { /* encrypted */ }
  else if (u.protocol === 'http:' && loopback) { /* local dev only */ }
  else { return null; }
  if (!sameOrigin(u, policy.officeOrigin) && !hostAllowlisted(u, policy.allowHosts)) { return null; }
  return u.toString();
}

/** Office origin (`ws`/`wss` read as `http`/`https`), or null when the binding is not a URL. */
function officeHttpOrigin(serverBaseUrl: string | undefined): string | null {
  try {
    const u = new URL(serverBaseUrl || '');
    const proto = u.protocol === 'ws:' ? 'http:' : u.protocol === 'wss:' ? 'https:' : u.protocol;
    if ((proto !== 'http:' && proto !== 'https:') || !u.host) { return null; }
    return `${proto}//${u.host}`;
  } catch { return null; }
}

function resolveUrlPolicy(root: string): ResolveUrlPolicy {
  const user = readUserMcpCredResolveHosts();
  try {
    const s = loadSettingsForRoot(root);
    const allow = Array.isArray(s.mcpCredResolveHosts)
      ? s.mcpCredResolveHosts.filter((h): h is string => typeof h === 'string')
      : [];
    return { officeOrigin: officeHttpOrigin(s.serverBaseUrl), allowHosts: [...allow, ...user] };
  } catch {
    return { officeOrigin: null, allowHosts: user };
  }
}

function httpResolveUrl(raw: string | undefined, root: string): string | null {
  return acceptedResolveUrl(raw, resolveUrlPolicy(root));
}

function usableGrant(grant: string | undefined): grant is string {
  return typeof grant === 'string' && grant.length > 0 && grant.length <= MAX_GRANT_CHARS && !/[\r\n\0]/.test(grant);
}

function knownReason(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') { return undefined; }
  const o = body as Record<string, unknown>;
  for (const key of ['reason', 'error', 'code']) {
    const v = o[key];
    if (typeof v === 'string' && REASON_CODES.has(v)) { return v; }
  }
  return undefined;
}

function codeForStatus(status: number, body: unknown): string {
  const known = knownReason(body);
  if (known) { return known; }
  if (status === 429) { return 'rate_limited'; }
  // A 404 without a reason is the route itself (flag off, wrong URL), not a missing credential.
  if (status === 404) { return 'resolve_unavailable'; }
  if (status === 401) { return 'assertion_invalid'; }
  if (status === 403) { return 'purpose_forbidden'; }
  if (status === 409) { return 'replay'; }
  if (status === 422) { return 'scope_mismatch'; }
  if (status === 413) { return 'payload_too_large'; }
  return 'grant_unavailable';
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) { return Promise.resolve(); }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryWait(header: string | null, attempt: number): number {
  if (header && /^\d+$/.test(header.trim())) {
    return Math.min(Number(header.trim()) * 1000, MAX_RETRY_WAIT_MS);
  }
  return RATE_BACKOFF_MS[Math.min(attempt, RATE_BACKOFF_MS.length - 1)];
}

type HttpResult =
  | { kind: 'network' }
  | { kind: 'timeout' }
  | { kind: 'closed' }
  | { kind: 'http'; status: number; body: unknown; retryAfter: string | null };

/**
 * These codes mean the TCP connection was never established, so the grant
 * cannot have been sent. Anything else — a reset, a timeout, a missing code —
 * may mean the server already consumed the single-use grant.
 */
const PRE_CONNECT_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function errorCodes(err: unknown, out: string[], seen: Set<unknown>): void {
  if (!err || typeof err !== 'object' || seen.has(err)) { return; }
  seen.add(err);
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && code.length > 0) { out.push(code); }
  const nested = (err as { errors?: unknown }).errors;
  if (Array.isArray(nested)) {
    for (const item of nested) { errorCodes(item, out, seen); }
  }
  errorCodes((err as { cause?: unknown }).cause, out, seen);
}

/** True only when every reported code proves the connection was never made. */
function preConnectFailure(err: unknown): boolean {
  const codes: string[] = [];
  errorCodes(err, codes, new Set());
  return codes.length > 0 && codes.every((c) => PRE_CONNECT_CODES.has(c));
}

async function postJson(url: string, headers: Record<string, string>, body: unknown): Promise<HttpResult> {
  const f = globalThis.fetch;
  if (typeof f !== 'function') { return { kind: 'closed' }; }
  let res: Response;
  try {
    res = await f(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(TOTAL_TIMEOUT_MS),
    });
  } catch (err) {
    // A refused connect or a DNS failure never put the grant on the wire.
    // A reset after the request was written must not be retried: the server
    // may already have consumed the single-use grant.
    if (preConnectFailure(err)) { return { kind: 'network' }; }
    const name = err && typeof err === 'object' && 'name' in err ? String((err as { name: unknown }).name) : '';
    const message = err instanceof Error ? err.message : '';
    if (name === 'TimeoutError' || name === 'AbortError' || /redirect/i.test(message)) { return { kind: 'timeout' }; }
    return { kind: 'closed' };
  }
  const retryAfter = typeof res.headers?.get === 'function' ? res.headers.get('retry-after') : null;
  let parsed: unknown = null;
  try {
    const text = await res.text();
    if (text.length > MAX_BODY_CHARS) { parsed = null; }
    else if (text.length > 0) {
      try { parsed = JSON.parse(text) as unknown; } catch { parsed = null; }
    }
  } catch { parsed = null; }
  return { kind: 'http', status: res.status, body: parsed, retryAfter };
}

/**
 * Retry only `rate_limited` (the grant is not consumed) and one failure that
 * proves no connection was made. A response, a timeout, or a socket error
 * after the request may have been sent is final: a grant is single-use.
 */
async function postWithRetry(url: string, headers: Record<string, string>, body: unknown): Promise<HttpResult> {
  let networkRetried = false;
  let rateTries = 0;
  for (;;) {
    const res = await postJson(url, headers, body);
    if (res.kind === 'network') {
      if (!networkRetried) {
        networkRetried = true;
        await sleep(50);
        continue;
      }
      return res;
    }
    if (res.kind !== 'http') { return res; }
    if (res.status === 429) {
      if (rateTries < MAX_RATE_TRIES) {
        const wait = retryWait(res.retryAfter, rateTries);
        rateTries += 1;
        await sleep(wait);
        continue;
      }
      return res;
    }
    return res;
  }
}

function officeBinding(root: string): { origin: string; key: string } | null {
  let key = '';
  let origin: string | null = null;
  try {
    const s = loadSettingsForRoot(root);
    key = s.serverApiKey || '';
    origin = officeHttpOrigin(s.serverBaseUrl);
  } catch { return null; }
  if (!origin || !key || /[\r\n\0]/.test(key)) { return null; }
  return { origin, key };
}

interface ResolvedGrant {
  grant: string;
  resolveUrl: string;
  credentialIds?: string[];
  expiresIn?: number;
  expiresAt?: number;
}

function readGrantPayload(body: unknown): ResolvedGrant | 'bad' | null {
  if (!body || typeof body !== 'object') { return null; }
  const o = body as Record<string, unknown>;
  if (knownReason(o) && typeof o['grant'] !== 'string') { return 'bad'; }
  const grant = o['grant'];
  const resolveUrl = typeof o['resolve_url'] === 'string' ? o['resolve_url']
    : typeof o['resolveUrl'] === 'string' ? o['resolveUrl'] : '';
  if (typeof grant !== 'string' || !resolveUrl) { return null; }
  const ids = parseIdList(o['credential_ids'] ?? o['credentialIds']);
  if (ids && !ids.ok) { return 'bad'; }
  const exp = parseExpiry(o);
  const purpose = o['purpose'];
  if (typeof purpose === 'string' && purpose !== 'mcp_resolve') { return 'bad'; }
  return {
    grant,
    resolveUrl,
    ...(ids && ids.ok ? { credentialIds: ids.ids } : {}),
    ...exp,
  };
}

async function fetchGrant(root: string): Promise<{ ok: true; grant: ResolvedGrant } | { ok: false; code: string }> {
  const binding = officeBinding(root);
  if (!binding) { return { ok: false, code: 'grant_unavailable' }; }
  const res = await postWithRetry(`${binding.origin}${MCP_CRED_GRANT_PATH}`, {
    Authorization: `Bearer ${binding.key}`,
  }, {});
  if (res.kind !== 'http') { return { ok: false, code: 'grant_unavailable' }; }
  if (res.status !== 200) { return { ok: false, code: codeForStatus(res.status, res.body) }; }
  const parsed = readGrantPayload(res.body);
  if (parsed === 'bad') {
    const reason = knownReason(res.body);
    if (reason === 'purpose_forbidden' || (res.body && typeof res.body === 'object' && (res.body as { purpose?: unknown }).purpose && (res.body as { purpose?: unknown }).purpose !== 'mcp_resolve')) {
      return { ok: false, code: 'purpose_forbidden' };
    }
    return { ok: false, code: reason && reason !== 'rate_limited' ? reason : 'grant_unavailable' };
  }
  if (!parsed) { return { ok: false, code: 'grant_unavailable' }; }
  if (grantExpired(parsed)) { return { ok: false, code: 'assertion_expired' }; }
  return { ok: true, grant: parsed };
}

function parseSecretMap(body: unknown): Map<string, string> | null {
  if (!body || typeof body !== 'object') { return null; }
  const rows = (body as Record<string, unknown>)['credentials'];
  if (!Array.isArray(rows)) { return null; }
  // Contract shape only: {"credentials":[{"id":"42","secret":"…"}]}.
  const map = new Map<string, string>();
  for (const row of rows) {
    if (!row || typeof row !== 'object') { return null; }
    const r = row as Record<string, unknown>;
    const id = idString(r['id']);
    const secret = r['secret'];
    if (!id || typeof secret !== 'string') { return null; }
    if (!map.has(id)) { map.set(id, secret); }
  }
  return map;
}

function rememberAll(values: Iterable<string>): void {
  for (const v of values) { rememberSecret(v); }
}

function applyTemplate(template: string, secret: string): string {
  const at = template.indexOf('{value}');
  return template.slice(0, at) + secret + template.slice(at + '{value}'.length);
}

function stripEntryPlaceholders(raw: unknown): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return; }
  const entry = raw as Record<string, unknown>;
  for (const bag of ['env', 'headers']) {
    const o = entry[bag];
    if (!o || typeof o !== 'object' || Array.isArray(o)) { continue; }
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      if (asCredRef(v) !== 'no') { delete (o as Record<string, unknown>)[k]; }
    }
  }
  if (Array.isArray(entry['args'])) {
    entry['args'] = (entry['args'] as unknown[]).filter((item) => asCredRef(item) === 'no');
  }
}

function stripDisabled(entries: Record<string, unknown>): void {
  for (const raw of Object.values(entries)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { continue; }
    if (!entryIsOff(raw as { enabled?: unknown })) { continue; }
    stripEntryPlaceholders(raw);
  }
}

/** A stand-in secret for the safety gates. It is plain text, so it is not expanded. */
const PREVIEW_SECRET = 'cred-preview';

function placeText(entries: Record<string, unknown>, slot: CredSlot, text: string): void {
  const raw = entries[slot.server];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return; }
  const entry = raw as Record<string, unknown>;
  if (slot.where === 'arg') {
    const args = entry['args'];
    if (Array.isArray(args)) { args[Number(slot.key)] = text; }
    return;
  }
  const bagName = slot.where === 'env' ? 'env' : 'headers';
  const bag = entry[bagName];
  if (bag && typeof bag === 'object' && !Array.isArray(bag)) {
    (bag as Record<string, unknown>)[slot.key] = text;
  }
}

/**
 * Clone `entries` into the shape the writer sees after a real resolve, without
 * contacting the resolve host. Kept placeholders become a plain stand-in so the
 * safety gates judge the post-substitution entry. Placeholders on a switched-off
 * server are removed, as a real resolve does, so that server follows the off
 * path instead of being held for a non-string header. The stand-in is not a
 * secret and is not registered for redaction. It is never what gets stored:
 * a server that will actually be written still goes through resolve.
 */
export function previewCredEntries(entries: Record<string, unknown>): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(entries)) as Record<string, unknown>;
  const scan = credPlaceholderScan(clone);
  for (const slot of scan.slots) {
    placeText(clone, slot, slot.template ? applyTemplate(slot.template, PREVIEW_SECRET) : PREVIEW_SECRET);
  }
  stripDisabled(clone);
  return clone;
}

function substitute(entries: Record<string, unknown>, slots: CredSlot[], values: Map<string, string>): void {
  for (const slot of slots) {
    const secret = values.get(slot.id);
    if (typeof secret !== 'string') { continue; }
    const text = slot.template ? applyTemplate(slot.template, secret) : secret;
    rememberSecret(secret);
    if (text !== secret) { rememberSecret(text); }
    placeText(entries, slot, text);
  }
}

function abort(scan: CredScan, code: string): CredPrep {
  return { action: 'abort', code, servers: scan.servers };
}

/**
 * Resolve every active placeholder, or refuse the frame.
 * `ready` entries are a clone safe to hand to the existing writer.
 * `abort` means write nothing — the previous files stay as they are.
 */
export async function prepareCredEntries(
  root: string,
  entries: Record<string, unknown>,
  offer: CredOffer | undefined,
  scan: CredScan,
): Promise<CredPrep> {
  // A build without this support must not interpret placeholders or write them.
  if (!MCP_CRED_REFS) { return abort(scan, 'capability_off'); }
  if (scan.illegal) { return abort(scan, 'invalid_placeholder'); }

  const clone = JSON.parse(JSON.stringify(entries)) as Record<string, unknown>;
  // Switched-off servers are not resolved and must not keep a placeholder object.
  // A frame whose only placeholders are on those servers follows today's off / removed path.
  if (scan.slots.length === 0) {
    stripDisabled(clone);
    return { action: 'ready', entries: clone };
  }
  if (offer?.purpose && offer.purpose !== 'mcp_resolve') { return abort(scan, 'purpose_forbidden'); }
  if (offer?.credentialIdsMalformed) { return abort(scan, 'scope_mismatch'); }

  if (!offer || offer.mcpCredRefs === false) { return abort(scan, 'capability_off'); }

  // Refuse before any HTTP call. The writer would drop the secret and the
  // server would start without it.
  if (scan.slots.some((s) => !fieldKept(entries[s.server], s.where))) {
    return abort(scan, 'invalid_placeholder');
  }

  let grant = offer.grant;
  let resolveUrl = offer.resolveUrl;
  // The list on the frame is the scope for this push. A grant minted later
  // must not replace it: an id the frame left out stays out.
  const frameIds = offer.credentialIds;
  if (frameIds && scan.slots.some((s) => !frameIds.includes(s.id))) {
    return abort(scan, 'scope_mismatch');
  }
  let supplied = frameIds;
  const grantPresent = typeof grant === 'string' && grant.length > 0;
  const urlPresent = typeof resolveUrl === 'string' && resolveUrl.length > 0;
  const grantOk = usableGrant(grant);
  let resolvedUrl = httpResolveUrl(resolveUrl, root);

  if (grantPresent && !grantOk) { return abort(scan, 'grant_unavailable'); }
  // Its own code: on a hosted office this usually means `mcpCredResolveHosts` is not set.
  if (urlPresent && !resolvedUrl) { return abort(scan, 'resolve_url_refused'); }

  if (grantOk && resolvedUrl) {
    if (grantExpired(offer)) { return abort(scan, 'assertion_expired'); }
  } else if (offer.mcpCredRefs === true) {
    const fetched = await fetchGrant(root);
    if (!fetched.ok) { return abort(scan, fetched.code); }
    grant = fetched.grant.grant;
    resolveUrl = fetched.grant.resolveUrl;
    resolvedUrl = httpResolveUrl(resolveUrl, root);
    const mintedIds = fetched.grant.credentialIds;
    if (mintedIds && scan.slots.some((s) => !mintedIds.includes(s.id))) {
      return abort(scan, 'scope_mismatch');
    }
    if (!supplied && mintedIds) { supplied = mintedIds; }
    if (!usableGrant(grant)) { return abort(scan, 'grant_unavailable'); }
    if (!resolvedUrl) { return abort(scan, 'resolve_url_refused'); }
  } else {
    return abort(scan, 'capability_off');
  }

  const idList = supplied;
  if (idList) {
    if (scan.slots.some((s) => !idList.includes(s.id))) { return abort(scan, 'scope_mismatch'); }
  }
  // Ask only for ids this push will substitute. The frame list is a scope
  // check (handled above), not a request to fetch every id it names.
  const needed = new Set(scan.slots.map((s) => s.id));
  const ids = idList && idList.length ? idList.filter((id) => needed.has(id)) : [...needed];
  if (scan.slots.some((s) => !ids.includes(s.id))) { return abort(scan, 'scope_mismatch'); }
  if (!usableGrant(grant) || !resolvedUrl) { return abort(scan, 'grant_unavailable'); }

  const res = await postWithRetry(resolvedUrl, { Authorization: `Bearer ${grant}` }, { credential_ids: ids });
  if (res.kind !== 'http') { return abort(scan, 'grant_unavailable'); }
  if (res.status !== 200) { return abort(scan, codeForStatus(res.status, res.body)); }

  const reason = knownReason(res.body);
  const values = parseSecretMap(res.body);
  if (!values) { return abort(scan, reason ?? 'assertion_invalid'); }
  rememberAll(values.values());
  for (const slot of scan.slots) {
    if (!values.has(slot.id)) { return abort(scan, 'not_found'); }
  }
  stripDisabled(clone);
  substitute(clone, scan.slots, values);
  const used = new Set(scan.slots.map((s) => s.id));
  const shortSecrets = [...used].filter((id) => (values.get(id) ?? '').length < SHORT_SECRET).length;
  return { action: 'ready', entries: clone, ...(shortSecrets ? { shortSecrets } : {}) };
}
