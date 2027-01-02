// ---------------------------------------------------------------------------
// Minimal `opencode serve` launcher + HTTP client.
//
// Replaces @opencode-ai/sdk, of which we used one launcher and five endpoints.
// The SDK pins "cross-spawn": "7.0.6" exactly (GHSA-ghv9-86vm-4v8m,
// GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f) and an npm `overrides` entry does
// not reach people who install autodev-cli, so the dependency had to go.
//
// On Windows `opencode` is an npm .cmd shim, which needs cmd.exe. The command
// line is a constant plus an integer port: nothing from a project, prompt or
// office ever reaches the shell. Keep it that way.
// ---------------------------------------------------------------------------

import { spawn, type ChildProcess } from 'child_process';
import { childProcessEnv } from '../../core/childEnv';
import { killProcessTree } from '../../core/killProcessTree';
import { redactThenTruncate } from '../../core/redactSecrets';

export interface TextPart { type: 'text'; text: string; }
export interface ModelSpec { providerID: string; modelID: string; }

export interface OpencodeClient {
  session: {
    create(opts: { query?: { directory?: string }; body?: { title?: string } }): Promise<{ data: { id: string } }>;
    promptAsync(opts: { path: { id: string }; body: { parts: TextPart[]; model?: ModelSpec } }): Promise<unknown>;
    abort(opts: { path: { id: string } }): Promise<unknown>;
    postSessionIdPermissionsPermissionId(opts: { path: { id: string; permissionID: string }; body?: { response: 'once' | 'always' | 'reject' } }): Promise<unknown>;
  };
  global: { event(): Promise<{ stream: AsyncGenerator<unknown> }> };
}

export interface OpencodeServer { url: string; close(): void; }

/** Server lifetime as seen by the event stream: aborted with a reason on a crash. */
const CLOSED = 'opencode server closed';

/** What to spawn for `opencode serve` on `port`. Pure, so win32 is testable anywhere. */
export function opencodeServeCommand(port: number, platform: NodeJS.Platform = process.platform): { command: string; args: string[]; shell: boolean } {
  if (!Number.isInteger(port) || port < 0 || port > 65535) { throw new Error(`invalid opencode port: ${port}`); }
  const args = ['serve', '--hostname=127.0.0.1', `--port=${port}`];
  return platform === 'win32'
    ? { command: ['opencode', ...args].join(' '), args: [], shell: true }
    : { command: 'opencode', args, shell: false };
}

/** Stop the server AND its children: the npm `opencode` is a shim around the native binary. */
function stop(proc: ChildProcess, signal: NodeJS.Signals): void {
  if (proc.pid && proc.exitCode === null && proc.signalCode === null) { killProcessTree(proc.pid, { signal }); }
}

/** Start `opencode serve` and wait for it to print its URL. */
async function startServer(port: number, timeoutMs: number, life: AbortController): Promise<OpencodeServer> {
  const { command, args, shell } = opencodeServeCommand(port);
  const proc = spawn(command, args, {
    shell,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: childProcessEnv(process.env, {
      // `{}` only when the loop did not already set the overlay. An attached
      // folder puts the skill directory on skills.paths here, because a project
      // skills.paths replaces that key from OPENCODE_CONFIG.
      OPENCODE_CONFIG_CONTENT: process.env['OPENCODE_CONFIG_CONTENT'] || '{}',
    }),
  });
  const url = await new Promise<string>((resolve, reject) => {
    let output = '';
    let ready = false;
    const timer = setTimeout(() => {
      stop(proc, 'SIGKILL');
      reject(new Error(`Timeout waiting for opencode server to start after ${timeoutMs}ms`));
    }, timeoutMs);
    // Listeners stay attached after startup so the pipes keep draining.
    proc.stdout?.on('data', (chunk: Buffer) => {
      if (ready) { return; }
      output += chunk.toString();
      const m = /^opencode server listening.*?\son\s+(https?:\/\/\S+)\s*$/m.exec(output.slice(0, output.lastIndexOf('\n') + 1));
      if (m) { ready = true; clearTimeout(timer); resolve(m[1]); }
    });
    proc.stderr?.on('data', (chunk: Buffer) => { if (!ready) { output += chunk.toString(); } });
    proc.on('error', (err) => { clearTimeout(timer); reject(err); });
    proc.on('exit', (code, signal) => {
      clearTimeout(timer);
      const err = new Error(`opencode server exited (code=${code} signal=${signal})${!ready && output.trim() ? `\n${output.trim()}` : ''}`);
      reject(err);
      life.abort(err); // no-op after close()
    });
  });
  return { url, close() { life.abort(CLOSED); stop(proc, 'SIGTERM'); } };
}

/** Yield the JSON payload of every SSE `data:` block in a response body. */
async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { return; }
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        const data = block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
        if (!data) { continue; }
        let parsed: unknown = data;
        try { parsed = JSON.parse(data); } catch { /* keep the raw text */ }
        yield parsed;
      }
    }
  } finally {
    try { await reader.cancel(); } catch { /* already closed */ }
  }
}

/**
 * Client for a running server. `signal` is the server's lifetime: when aborted by
 * close() event streams just end; when aborted by a crash they throw its error.
 */
export function createOpencodeClient(baseUrl: string, signal: AbortSignal, retryMs = 3000): OpencodeClient {
  const base = baseUrl.replace(/\/+$/, '');
  const id = encodeURIComponent;

  async function post(path: string, body?: unknown): Promise<{ data: any }> {
    const res = await fetch(base + path, {
      method: 'POST',
      signal,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const text = await res.text();
    if (!res.ok) { throw new Error(`opencode server POST ${path}: HTTP ${res.status} ${redactThenTruncate(text, 500)}`.trim()); }
    let data: unknown = text;
    try { data = text ? JSON.parse(text) : undefined; } catch { /* keep the raw text */ }
    return { data };
  }

  async function* events(): AsyncGenerator<unknown> {
    for (let attempt = 0; !signal.aborted; attempt++) {
      try {
        const res = await fetch(`${base}/global/event`, { headers: { Accept: 'text/event-stream' }, signal });
        if (!res.ok || !res.body) { throw new Error(`opencode event stream: HTTP ${res.status}`); }
        attempt = 0;
        yield* readSse(res.body as ReadableStream<Uint8Array>);
        // The server ended the stream. If that was a crash, its exit event follows.
        await pause(250, signal);
        break;
      } catch {
        // Dropped connection: reconnect while the server is alive.
        await pause(Math.min(retryMs * 2 ** attempt, 30_000), signal);
      }
    }
    if (signal.aborted && signal.reason instanceof Error) { throw signal.reason; }
  }

  return {
    session: {
      create: ({ query, body }) => post(`/session${query?.directory ? `?directory=${id(query.directory)}` : ''}`, body),
      promptAsync: ({ path, body }) => post(`/session/${id(path.id)}/prompt_async`, body),
      abort: ({ path }) => post(`/session/${id(path.id)}/abort`),
      postSessionIdPermissionsPermissionId: ({ path, body }) =>
        post(`/session/${id(path.id)}/permissions/${id(path.permissionID)}`, body),
    },
    global: { event: async () => ({ stream: events() }) },
  };
}

/** Sleep that ends early when the server goes away. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return; }
    const done = (): void => { clearTimeout(t); signal.removeEventListener('abort', done); resolve(); };
    const t = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}

/** Start a server and return it with a client bound to it. Port 0 = opencode's pick.
 *  The SDK allowed 5s, which a cold start on a busy machine exceeds. */
export async function createOpencode(opts: { port: number; timeoutMs?: number }): Promise<{ client: OpencodeClient; server: OpencodeServer }> {
  const life = new AbortController();
  const server = await startServer(opts.port, opts.timeoutMs ?? 20_000, life);
  return { server, client: createOpencodeClient(server.url, life.signal) };
}
