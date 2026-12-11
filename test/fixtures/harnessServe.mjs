// Shared helpers for the `autodev harness serve` smokes: spawn a real serve
// process (dummy provider, isolated HOME), read .autodev/harness.json, call the
// API with plain fetch / node:http, and read SSE streams.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CLI = path.join(HERE, '..', '..', 'out', 'cli.js');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function waitFor(pred, ms, what) {
  const until = Date.now() + ms;
  let last;
  while (Date.now() < until) {
    try { last = await pred(); if (last) { return last; } } catch (e) { last = e; }
    await sleep(50);
  }
  throw new Error(`timed out waiting for: ${typeof what === 'function' ? what() : what}${last instanceof Error ? ` (last error: ${last.message})` : ''}`);
}

/** A temp dir + isolated HOME. Short base path (unix socket paths are ≤ 107 bytes). */
export function makeSandbox(prefix) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return { base, home };
}

export function mkRoot(base, name, { todo = '# TODO\n\n## Todo\n\n', settings = { hooksEnabled: false } } = {}) {
  const root = path.join(base, name);
  fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
  fs.writeFileSync(path.join(root, '.autodev', 'settings.json'), JSON.stringify(settings));
  if (todo !== null) { fs.writeFileSync(path.join(root, 'TODO.md'), todo); }
  return root;
}

const children = new Set();

/** Spawn `node out/cli.js <args…>` with the sandbox HOME. */
export function runCli(args, { home, env = {} } = {}) {
  const e = { ...process.env, HOME: home ?? process.env.HOME, USERPROFILE: home ?? process.env.HOME, NO_COLOR: '1', ...env };
  for (const k of ['AUTODEV_EXIT_WITH_PARENT', 'AUTODEV_SHUTDOWN_TIMEOUT_MS', 'AUTODEV_GROK_LEADER']) { if (!(k in env)) { delete e[k]; } }
  const child = spawn(process.execPath, [CLI, ...args], { env: e, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  child.out = '';
  child.stdout.on('data', (d) => { child.out += d; });
  child.stderr.on('data', (d) => { child.out += d; });
  child.text = () => child.out.replace(/\x1b\[[0-9;]*m/g, '');
  child.exited = new Promise((r) => child.once('exit', (code, sig) => { children.delete(child); r({ code, sig }); }));
  return child;
}

/** Kill only the children THIS test spawned (never by name). */
export function killChildren() {
  for (const c of children) { try { if (c.exitCode === null) { process.kill(c.pid, 'SIGKILL'); } } catch { /* gone */ } }
  children.clear();
}

export function discoveryPath(root) { return path.join(root, '.autodev', 'harness.json'); }
export function readDiscovery(root) {
  try { return JSON.parse(fs.readFileSync(discoveryPath(root), 'utf8')); } catch { return null; }
}

/** Spawn `harness serve <root> -p dummy --no-office …` and wait for harness.json with an epoch. */
export async function startServe(root, { home, extra = [], env = {} } = {}) {
  const child = runCli(['harness', 'serve', root, '-p', 'dummy', '--no-office', ...extra], { home, env });
  const disc = await waitFor(() => {
    if (child.exitCode !== null) { throw new Error(`serve exited early:\n${child.text()}`); }
    const d = readDiscovery(root);
    return d && d.pid === child.pid && d.epoch ? d : null;
  }, 30_000, () => `harness.json for ${root}\n${child.text()}`);
  const api = client(disc);
  await waitFor(async () => (await api.get('/v1/health')).status === 200, 15_000, 'health 200');
  return { child, disc, api };
}

/** Minimal JSON client over fetch. */
export function client(disc, { token = disc.token } = {}) {
  const base = `http://127.0.0.1:${disc.port}`;
  const req = async (method, p, body, headers = {}) => {
    const h = { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers };
    if (body !== undefined) { h['Content-Type'] = 'application/json'; }
    const res = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, json, text, headers: res.headers };
  };
  return {
    base,
    token,
    get: (p, headers) => req('GET', p, undefined, headers),
    post: (p, body = {}, headers) => req('POST', p, body, headers),
  };
}

/** Raw node:http request (full control over Host / Origin / bodies / sockets). */
export function rawRequest({ port, socketPath, method = 'GET', path: p = '/', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, socketPath, method, path: p, headers, setHost: !('Host' in headers) && !('host' in headers) }, (res) => {
      let data = '';
      res.on('data', (d) => { data += d; });
      res.on('end', () => {
        let json = null;
        try { json = data ? JSON.parse(data) : null; } catch { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, text: data, json });
      });
    });
    r.on('error', reject);
    if (body !== undefined) { r.write(body); }
    r.end();
  });
}

/**
 * Open an SSE stream with fetch. Returns {events, comments, close, waitFor,
 * lastId, done}. Each event: {id, event, data (parsed)}.
 */
export async function openSse(url, { token, headers = {} } = {}) {
  const ac = new AbortController();
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, ...headers }, signal: ac.signal });
  const out = { status: res.status, events: [], comments: [], lastId: null, ended: false, error: null };
  if (res.status !== 200) {
    out.json = await res.json().catch(() => null);
    out.close = () => {};
    return out;
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  out.done = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) { break; }
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = {};
          for (const line of frame.split('\n')) {
            if (line.startsWith(':')) { out.comments.push(line.slice(1).trim()); continue; }
            const k = line.indexOf(':');
            const key = k < 0 ? line : line.slice(0, k);
            const val = k < 0 ? '' : line.slice(k + 1).replace(/^ /, '');
            if (key === 'data') { ev.data = (ev.data ? ev.data + '\n' : '') + val; } else { ev[key] = val; }
          }
          if (ev.data !== undefined) {
            try { ev.data = JSON.parse(ev.data); } catch { /* keep text */ }
            out.events.push(ev);
            if (ev.id) { out.lastId = ev.id; }
          }
        }
      }
    } catch (e) { if (e.name !== 'AbortError') { out.error = e; } }
    out.ended = true;
  })();
  out.close = () => { try { ac.abort(); } catch { /* ignore */ } };
  out.waitFor = (pred, ms, what) => waitFor(() => out.events.find(pred), ms, () => `${what}\nevents: ${out.events.map((e) => `${e.id} ${e.event}${e.data?.data?.to ? '→' + e.data.data.to : ''}`).join(', ')}`);
  return out;
}
