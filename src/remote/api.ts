import * as http from 'http';
import * as https from 'https';
import { redactSecrets, redactThenTruncate } from '../core/redactSecrets';

// ---------------------------------------------------------------------------
// pixel-office remote-task API (REMOTE-PR-WORKFLOW §5.6 + §10), Bearer `pat_`.
// The token only travels in the Authorization header; every error message is
// redacted before it can reach a terminal.
// ---------------------------------------------------------------------------

export interface RemoteClientInfo { ip: string; user: string; hostKeys: string[]; deadline?: string | null }

export interface RemoteRun {
  id: number;
  status: string;
  outcome?: string | null;
  branch?: string | null;
  credentialMode?: string;
  client?: RemoteClientInfo | null;
  pullRequest?: { url?: string; number?: number; [k: string]: unknown } | null;
  error?: string | null;
  expiresAt?: string | null;
  [k: string]: unknown;
}

export const TERMINAL_STATUSES = ['done', 'kept'];

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly errors?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface OfficeSummary { slug: string; name: string; role?: string }

export class RemoteApi {
  constructor(readonly base: string, private readonly token: string) {
    this.base = base.replace(/\/+$/, '');
  }

  private request<T>(method: 'GET' | 'POST', p: string, body?: unknown, timeoutMs = 20_000): Promise<T> {
    const url = `${this.base}${p}`;
    return new Promise((resolve, reject) => {
      let parsed: URL;
      try { parsed = new URL(url); } catch { reject(new ApiError(`invalid server URL ${redactSecrets(this.base)}`, 0)); return; }
      const lib = parsed.protocol === 'http:' ? http : https;
      const headers: Record<string, string | number> = {
        Accept: 'application/json', Authorization: `Bearer ${this.token}`, 'User-Agent': 'autodev-cli',
      };
      let payload: string | undefined;
      if (method === 'POST') {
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
          let json: unknown;
          try { json = text ? JSON.parse(text) : {}; } catch { json = undefined; }
          if (status >= 200 && status < 300 && json !== undefined) { resolve(json as T); return; }
          const j = (json ?? {}) as { message?: unknown; error?: unknown; errors?: unknown };
          const rawMsg = typeof j.message === 'string' ? j.message : typeof j.error === 'string' ? j.error : text;
          const msg = redactThenTruncate(rawMsg, 300);
          const errors = j.errors && typeof j.errors === 'object' ? redactDeepStrings(j.errors as Record<string, unknown>) : undefined;
          const hint = status === 401 ? ' — run `autodev login` again' : '';
          reject(new ApiError(`HTTP ${status}: ${msg || 'request failed'}${hint}`, status, errors));
        });
      });
      req.setTimeout(timeoutMs, () => req.destroy(new Error(`timed out after ${timeoutMs}ms`)));
      req.on('error', (e) => reject(new ApiError(redactSecrets(`${method} ${p}: ${e.message}`), 0)));
      if (payload !== undefined) { req.write(payload); }
      req.end();
    });
  }

  async listOffices(): Promise<OfficeSummary[]> {
    const j = await this.request<{ data?: { offices?: unknown[] } | unknown[]; offices?: unknown[] }>('GET', '/api/offices');
    const raw = Array.isArray((j.data as { offices?: unknown[] })?.offices) ? (j.data as { offices: unknown[] }).offices
      : Array.isArray(j.data) ? j.data as unknown[] : Array.isArray(j.offices) ? j.offices : [];
    return raw.map((o) => o as Record<string, unknown>)
      .filter((o) => typeof o['slug'] === 'string')
      .map((o) => ({ slug: String(o['slug']), name: String(o['name'] ?? o['slug']), role: typeof o['role'] === 'string' ? o['role'] : undefined }));
  }

  private runPath(slug: string, id?: number, suffix = ''): string {
    const s = `/api/offices/${encodeURIComponent(slug)}/remote-tasks`;
    return id === undefined ? s : `${s}/${encodeURIComponent(String(id))}${suffix}`;
  }

  async createRun(slug: string, body: Record<string, unknown>): Promise<RemoteRun> {
    return pickRun(await this.request<unknown>('POST', this.runPath(slug), body, 60_000));
  }

  async getRun(slug: string, id: number): Promise<RemoteRun> {
    return pickRun(await this.request<unknown>('GET', this.runPath(slug, id)));
  }

  async clientReady(slug: string, id: number, body: Record<string, unknown>): Promise<RemoteRun> {
    return pickRun(await this.request<unknown>('POST', this.runPath(slug, id, '/client-ready'), body, 60_000));
  }

  async cancel(slug: string, id: number, timeoutMs = 10_000): Promise<RemoteRun> {
    return pickRun(await this.request<unknown>('POST', this.runPath(slug, id, '/cancel'), {}, timeoutMs));
  }
}

function pickRun(j: unknown): RemoteRun {
  const o = j as { run?: unknown; data?: { run?: unknown } };
  const r = (o?.run ?? o?.data?.run) as RemoteRun | undefined;
  if (!r || typeof r !== 'object' || typeof r.status !== 'string') { throw new ApiError('unexpected response from the office (no run)', 0); }
  return r;
}

function redactDeepStrings(o: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(redactSecrets(JSON.stringify(o))) as Record<string, unknown>;
}
