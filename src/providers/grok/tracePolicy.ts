// ---------------------------------------------------------------------------
// grok session-trace UPLOAD policy (CLI 1.10.9).
//
// grok uploads a compressed copy of the WHOLE session to xAI after every step
// (`~/.grok/upload_queue`, turned on server-side: unified.jsonl
// `trace.upload.decision … source:"remote"`). For a busy team leader that was
// ~41 MB per step, gigabytes of disk per hour, a queue that never drained (the
// uploads were rejected) and a lot of memory. The archives hold the full
// conversation, code included.
//
// AutoDev turns it OFF for every grok process it starts by setting
// `GROK_TELEMETRY_TRACE_UPLOAD=false` (grok: env beats the remote switch), unless
// the user opted in:
//   • ~/.autodev/config.json `grokTraceUpload: true`
//     (`autodev config set grokTraceUpload true --user`), or
//   • env AUTODEV_GROK_TRACE_UPLOAD=on|1|true|yes.
// A GROK_TELEMETRY_TRACE_UPLOAD the user exported themselves is respected as is.
//
// The policy decision is PURE (test/grokTracePolicy.smoke.mjs); the env write
// and the queue purge are thin.
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { childProcessEnv, ELECTRON_RUN_AS_NODE } from '../../core/childEnv';

export const GROK_TRACE_ENV = 'GROK_TELEMETRY_TRACE_UPLOAD';
/** Marks a GROK_TELEMETRY_TRACE_UPLOAD value WE set (so it is not mistaken for
 *  the user's own on the next resolve / in a child autodev process). */
export const GROK_TRACE_MARK = 'AUTODEV_GROK_TRACE_INJECTED';
export const AUTODEV_TRACE_ENV = 'AUTODEV_GROK_TRACE_UPLOAD';

export type GrokTraceSource = 'grok-env' | 'autodev-env' | 'config' | 'default';
export interface GrokTracePolicy { upload: boolean; source: GrokTraceSource }

const ON = /^(1|on|true|yes|enabled?)$/i;
const OFF = /^(0|off|false|no|disabled?)$/i;

/**
 * Decide whether grok may upload session traces. PURE. Precedence:
 * the user's own GROK_TELEMETRY_TRACE_UPLOAD > AUTODEV_GROK_TRACE_UPLOAD >
 * config `grokTraceUpload` > default OFF.
 */
export function resolveGrokTracePolicy(configObj: unknown, env: NodeJS.ProcessEnv = {}): GrokTracePolicy {
  const own = String(env[GROK_TRACE_ENV] ?? '').trim();
  if (own && !env[GROK_TRACE_MARK]) { return { upload: !OFF.test(own), source: 'grok-env' }; }
  const ad = String(env[AUTODEV_TRACE_ENV] ?? '').trim();
  if (ON.test(ad)) { return { upload: true, source: 'autodev-env' }; }
  if (OFF.test(ad)) { return { upload: false, source: 'autodev-env' }; }
  const c = configObj && typeof configObj === 'object' && !Array.isArray(configObj)
    ? (configObj as Record<string, unknown>)['grokTraceUpload'] : undefined;
  if (c === true || (typeof c === 'string' && ON.test(c))) { return { upload: true, source: 'config' }; }
  if (c === false || (typeof c === 'string' && OFF.test(c))) { return { upload: false, source: 'config' }; }
  return { upload: false, source: 'default' };
}

/**
 * Apply `policy` to an env object IN PLACE (a spawn env copy, or process.env)
 * and return it. Uploads off → GROK_TELEMETRY_TRACE_UPLOAD=false (+ our mark).
 * Uploads on via the AutoDev opt-in → drop a value WE set earlier. The user's
 * own GROK_TELEMETRY_TRACE_UPLOAD is never touched.
 */
export function applyGrokTraceEnv<T extends Record<string, string | undefined>>(env: T, policy: GrokTracePolicy): T {
  if (policy.source === 'grok-env') { return env; }
  const e = env as Record<string, string | undefined>;
  if (!policy.upload) {
    e[GROK_TRACE_ENV] = 'false';
    e[GROK_TRACE_MARK] = '1';
  } else if (e[GROK_TRACE_MARK]) {
    delete e[GROK_TRACE_ENV];
    delete e[GROK_TRACE_MARK];
  }
  return env;
}

let _cache: { at: number; key: string; policy: GrokTracePolicy } | null = null;

/** The policy from the real ~/.autodev/config.json + process.env (cached 60 s). */
export function currentGrokTracePolicy(now = Date.now()): GrokTracePolicy {
  const env = process.env;
  const key = [env[GROK_TRACE_ENV] ?? '', env[GROK_TRACE_MARK] ?? '', env[AUTODEV_TRACE_ENV] ?? ''].join('|');
  if (_cache && _cache.key === key && now - _cache.at < 60_000) { return _cache.policy; }
  let cfg: unknown = null;
  try { cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.autodev', 'config.json'), 'utf8')); } catch { cfg = null; }
  const policy = resolveGrokTracePolicy(cfg, env);
  _cache = { at: now, key, policy };
  return policy;
}

/** Drop the cached policy (tests). */
export function resetGrokTracePolicyCache(): void { _cache = null; }

/**
 * Set the policy on process.env so EVERY grok process started from here on (ACP
 * stdio, leader daemon, keepalive, leader clients, headless grok, tmux grok-tui)
 * inherits it. Idempotent; returns the policy.
 */
export function applyGrokTracePolicyToProcess(): GrokTracePolicy {
  const policy = currentGrokTracePolicy();
  applyGrokTraceEnv(process.env as Record<string, string | undefined>, policy);
  return policy;
}

/** Spawn env for a grok child: `base` (default process.env) with the policy applied. */
export function grokSpawnEnv(extra: Record<string, string | undefined> = {}, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // The keepalive passes ELECTRON_RUN_AS_NODE so an Electron host runs that
  // script as Node. Every other grok child (the leader, headless grok) must
  // not inherit it — a `code` command inside the agent would open as Node.
  const keepElectron = Object.prototype.hasOwnProperty.call(extra, ELECTRON_RUN_AS_NODE);
  const env = childProcessEnv(base, extra, { keepElectronRunAsNode: keepElectron });
  applyGrokTraceEnv(env, currentGrokTracePolicy());
  return env;
}

/** The one loop-start line. PURE. */
export function grokTraceStartupLine(policy: GrokTracePolicy): string {
  if (policy.upload) {
    const why = policy.source === 'grok-env' ? `${GROK_TRACE_ENV} is set` : policy.source === 'config' ? 'grokTraceUpload is true in ~/.autodev/config.json' : `${AUTODEV_TRACE_ENV} is on`;
    return `grok: session traces MAY be uploaded to xAI (${why}) — they contain the full conversation, including code`;
  }
  if (policy.source === 'grok-env') { return `grok: session traces are not uploaded to xAI (${GROK_TRACE_ENV} is set to off)`; }
  return 'grok: session traces are not uploaded to xAI. To share them, run `autodev config set grokTraceUpload true --user` (or set AUTODEV_GROK_TRACE_UPLOAD=on)';
}

/** grok's upload queue dir (honors GROK_HOME). */
export function grokUploadQueueDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  const gh = String(env['GROK_HOME'] ?? '').trim();
  return path.join(gh || path.join(home, '.grok'), 'upload_queue');
}

/**
 * Delete the REGULAR files directly inside the upload queue dir (never
 * sub-directories, never symlinks, never anything outside it). Returns what was
 * removed. Never throws.
 */
export function purgeGrokUploadQueue(dir: string = grokUploadQueueDir()): { files: number; bytes: number } {
  const out = { files: 0, bytes: 0 };
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const name of names) {
    const p = path.join(dir, name);
    try {
      const st = fs.lstatSync(p);
      if (!st.isFile()) { continue; }
      fs.unlinkSync(p);
      out.files++; out.bytes += st.size;
    } catch { /* vanished / not ours */ }
  }
  return out;
}

let _announced = false;

/**
 * Once per process, at the first grok turn (the loop start for a grok agent):
 * apply the policy to process.env, log the one line, and — uploads off — purge
 * the stale queue. Safe to call on every dispatch.
 */
export function announceGrokTracePolicy(log: (m: string) => void): GrokTracePolicy {
  const policy = applyGrokTracePolicyToProcess();
  if (_announced) { return policy; }
  _announced = true;
  try { log(grokTraceStartupLine(policy)); } catch { /* ignore */ }
  if (!policy.upload) {
    const r = purgeGrokUploadQueue();
    if (r.files) { try { log(`grok: removed ${r.files} queued trace upload(s) (${(r.bytes / 1048576).toFixed(1)} MB) from ${grokUploadQueueDir()}`); } catch { /* ignore */ } }
  }
  return policy;
}

/** Test seam. */
export function __resetGrokTraceAnnounceForTest(): void { _announced = false; }

/**
 * Linux: does process `pid` run with trace upload off (its /proc environ has
 * GROK_TELEMETRY_TRACE_UPLOAD=false/0/off)? null when it cannot be read (other
 * OS, other user, gone). Used to restart a leader started before 1.10.9.
 */
export function processHasTraceUploadOff(pid: number): boolean | null {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 1) { return null; }
  try {
    const raw = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
    for (const kv of raw.split('\0')) {
      if (kv.startsWith(`${GROK_TRACE_ENV}=`)) { return OFF.test(kv.slice(GROK_TRACE_ENV.length + 1).trim()); }
    }
    return false;
  } catch { return null; }
}
