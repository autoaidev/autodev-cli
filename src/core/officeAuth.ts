import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';
import { redactThenTruncate, redactUrl } from './redactSecrets';

// ---------------------------------------------------------------------------
// Shared pixel-office admin-API helpers (no third-party deps): an authed GET / POST and a
// cheap green/red preflight used by both `autodev login` and `autodev office`.
// The Bearer token only ever travels in the Authorization header — it is never
// logged or put into an error message. The URL and the response body are
// redacted before they are cut into an error.
// ---------------------------------------------------------------------------

/** A non-2xx response. `status` lets callers branch on 403/404 without regexing messages. */
export class HttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'HttpError';
  }
}

/** One authed JSON request (built-in http/https, no deps). Shared by GET, POST and PATCH. */
function requestJsonAuth<T>(method: 'GET' | 'POST' | 'PATCH', url: string, token: string, body: unknown, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try { parsed = new URL(url); }
    catch { reject(new Error(`Invalid URL: ${redactUrl(url)}`)); return; }
    const lib = parsed.protocol === 'http:' ? http : https;
    const headers: Record<string, string | number> = {
      'Accept': 'application/json',
      'Authorization': `Bearer ${token}`,
      'User-Agent': 'autodev-cli',
    };
    let payload: string | undefined;
    if (method !== 'GET') {
      payload = JSON.stringify(body ?? {});
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = lib.request(url, { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const status = res.statusCode ?? 0;
        if (status >= 200 && status < 300) {
          try { resolve(JSON.parse(text) as T); }
          catch (e) { reject(new Error(`Invalid JSON from ${redactUrl(url)}: ${(e as Error).message}`)); }
        } else if (status === 401 || status === 403) {
          reject(new HttpError(`Auth failed (HTTP ${status}) — token invalid or expired. ${redactThenTruncate(text, 200)}`, status));
        } else {
          reject(new HttpError(`HTTP ${status} from ${redactUrl(url)}: ${redactThenTruncate(text, 300)}`, status));
        }
      });
    });
    req.setTimeout(timeoutMs, () => { req.destroy(new Error(`Timed out after ${timeoutMs}ms fetching ${redactUrl(url)}`)); });
    req.on('error', reject);
    if (payload !== undefined) { req.write(payload); }
    req.end();
  });
}

/** GET JSON with a `pat_` Bearer token (built-in http/https, no deps). */
export function fetchJsonAuth<T>(url: string, token: string, timeoutMs = 15_000): Promise<T> {
  return requestJsonAuth<T>('GET', url, token, undefined, timeoutMs);
}

/** POST a JSON body with a `pat_` Bearer token; resolves the parsed JSON response. Non-2xx rejects with HttpError. */
export function postJsonAuth<T>(url: string, token: string, body: unknown, timeoutMs = 15_000): Promise<T> {
  return requestJsonAuth<T>('POST', url, token, body, timeoutMs);
}

/** PATCH a JSON body with a `pat_` Bearer token; resolves the parsed JSON response. Non-2xx rejects with HttpError. */
export function patchJsonAuth<T>(url: string, token: string, body: unknown, timeoutMs = 15_000): Promise<T> {
  return requestJsonAuth<T>('PATCH', url, token, body, timeoutMs);
}

/** Count offices from the assorted shapes /api/offices can return. */
function countOffices(json: unknown): number | undefined {
  const raw = json as { data?: unknown; offices?: unknown };
  let list: unknown;
  if (Array.isArray(raw?.data)) { list = raw.data; }
  else if (Array.isArray((raw?.data as { offices?: unknown })?.offices)) { list = (raw.data as { offices: unknown[] }).offices; }
  else if (Array.isArray(raw?.offices)) { list = raw.offices; }
  else if (Array.isArray(json)) { list = json; }
  return Array.isArray(list) ? list.length : undefined;
}

/** Best-effort human identity from a /api/user-style payload. */
function pickWho(json: unknown): string | undefined {
  const u = (json as { data?: Record<string, unknown> })?.data ?? (json as Record<string, unknown>);
  if (!u || typeof u !== 'object') { return undefined; }
  const name = (u as { name?: unknown }).name;
  const email = (u as { email?: unknown }).email;
  const s = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  return s(name) ?? s(email);
}

export interface PreflightResult {
  ok: boolean;
  /** Who we're authenticated as (best-effort). */
  who?: string;
  /** Office count on success. */
  offices?: number;
  /** Human reason on failure. */
  reason?: string;
}

/**
 * Cheap authed check that the server is reachable and the token is valid.
 * The hard gate is GET /api/offices (401/403/network ⇒ not ok). The signed-in
 * identity is a best-effort GET /api/user — its absence never fails preflight.
 */
export async function preflight(baseUrl: string, token: string, timeoutMs = 12_000): Promise<PreflightResult> {
  const base = String(baseUrl ?? '').replace(/\/+$/, '');
  if (!base) { return { ok: false, reason: 'no server URL configured' }; }
  if (!token) { return { ok: false, reason: 'no token configured' }; }

  let offices: number | undefined;
  try {
    const json = await fetchJsonAuth<unknown>(`${base}/api/offices`, token, timeoutMs);
    offices = countOffices(json);
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }

  let who: string | undefined;
  try {
    who = pickWho(await fetchJsonAuth<unknown>(`${base}/api/user`, token, 8_000));
  } catch { /* identity is best-effort */ }

  return { ok: true, who, offices };
}
