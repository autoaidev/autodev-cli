import * as https from 'https';
import * as http from 'http';
import * as url from 'url';
import * as crypto from 'crypto';
import { redactDeep, redactSecrets } from './core/redactSecrets';

function uuid(): string { return crypto.randomUUID(); }

/** The real task id carried as `payload.task.id` (a non-empty string), if any. */
function realTaskId(payload: Record<string, unknown>): string | undefined {
  const t = payload['task'];
  if (!t || typeof t !== 'object') { return undefined; }
  const id = (t as Record<string, unknown>)['id'];
  return typeof id === 'string' && id.trim() ? id : undefined;
}

/**
 * G12 (the A2A taskId IS the real TODO.md task id) is part of the harness engine
 * and goes away with its kill switch: AUTODEV_HARNESS_ENGINE=0|false|off|no
 * restores the pre-1.5 random per-dispatch A2A taskId. Same parsing as
 * harness/engine.ts harnessEngineEnabled() (kept local: this module is loaded by
 * light-weight callers that must not pull in the engine).
 */
function realIdsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = String(env['AUTODEV_HARNESS_ENGINE'] ?? '').trim().toLowerCase();
  return !(v === '0' || v === 'false' || v === 'off' || v === 'no');
}

// ---------------------------------------------------------------------------
// A2A WebhookClient — mirrors PHP WebhookClient.php 1-to-1
//
// Emits proper A2A StreamResponse payloads (task | statusUpdate |
// artifactUpdate | message) and tracks contextId / taskId / artifactId state
// across the loop lifetime.
// ---------------------------------------------------------------------------

export type WebhookEvent =
  | 'agent_online' | 'agent_offline' | 'agent_idle'
  | 'loop_start' | 'loop_complete'
  | 'task_start' | 'task_done' | 'task_fail' | 'task_progress' | 'task_checkin'
  | 'task_output' | 'all_tasks_done'
  | 'rate_limit' | 'reauth_required' | 'claude_output'
  // 1.10.3: the provider is DOWN (5xx / unavailable / overloaded) — the task is
  // kept and retried automatically; and the matching recovery report.
  | 'provider_unavailable' | 'provider_recovered'
  // 1.10.16: the loop paused itself after N turns without progress (reason
  // 'no_progress') and the matching resume; a fresh provider conversation (/new,
  // office agent_reset_conversation).
  | 'loop_paused' | 'loop_resumed' | 'conversation_reset';

export class WebhookClient {
  private readonly contextId: string;
  private currentTaskId: string | null = null;
  /** The real (TODO.md) id of the task the last task_start announced, if it had one. */
  private currentRealTaskId: string | null = null;
  private currentArtifactId: string | null = null;
  private meta: Record<string, unknown> = {};
  private _wsSender: ((frame: unknown) => boolean) | null = null;

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    contextId?: string,
  ) {
    this.contextId = contextId ?? uuid();
  }

  setMeta(meta: Record<string, unknown>): void { this.meta = meta; }

  /** Merge keys into the meta every frame carries (e.g. gitBranch after a PR-mode checkout). */
  mergeMeta(partial: Record<string, unknown>): void { this.meta = { ...this.meta, ...partial }; }

  /**
   * Provide a WebSocket sender function. When set and connected, events will
   * be sent over the WS connection instead of HTTP POST — avoiding the
   * mismatch of POSTing to a ws:// URL.
   */
  setWsSender(sender: (frame: unknown) => boolean): void {
    this._wsSender = sender;
  }

  send(event: WebhookEvent, payload: Record<string, unknown> = {}): void {
    // Build the frame from the original payload (task ids must stay exact for
    // A2A correlation), then redact every string the office will store: task_done
    // `output` (RESULT), task_fail `error` (FAILURE, both the status text and
    // metadata), streamed task_output / claude_output, and any other text field.
    // The caller's object is not mutated — local listeners keep the raw payload.
    const merged: Record<string, unknown> = { ...this.meta, event, ...payload };
    const body = redactDeep(this.toStreamResponse(event, merged));

    // Prefer WS delivery if a sender is wired up (frames are queued if not yet connected)
    if (this._wsSender) {
      this._wsSender(body);
      return;
    }

    if (!this.baseUrl) { return; }

    // Convert ws:// → http:// and wss:// → https:// for the HTTP fallback.
    // The WS server on port 6001 also accepts HTTP POST on /webhook/{slug}.
    const httpUrl = this.baseUrl
      .replace(/^ws:\/\//, 'http://')
      .replace(/^wss:\/\//, 'https://');

    const headers: Record<string, string> = {
      'Content-Type': 'application/a2a+json',
      'User-Agent': 'AutoDev-VSCode/1.0',
    };
    if (this.apiKey) { headers['Authorization'] = `Bearer ${this.apiKey}`; }
    const p: Promise<void> = postJson(httpUrl, body, headers).catch(() => {}).finally(() => { this._inflight.delete(p); });
    this._inflight.add(p);
  }

  /** HTTP-fallback POSTs still in flight (the WS path has its own flush). */
  private readonly _inflight = new Set<Promise<void>>();

  /** Wait (bounded) for in-flight HTTP-fallback POSTs — e.g. agent_offline on shutdown. */
  async flush(timeoutMs: number): Promise<void> {
    if (!this._inflight.size) { return; }
    let t: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all([...this._inflight]),
      new Promise<void>((r) => { t = setTimeout(r, Math.max(0, timeoutMs)); t.unref?.(); }),
    ]);
    if (t) { clearTimeout(t); }
  }

  /**
   * A2A taskId of a task_done / task_fail frame. A frame about a task OTHER than
   * the one the last task_start announced (a queued cancel while another task
   * runs) gets its own id and leaves the running task's A2A id alone (A10) —
   * otherwise the running task's later frames would ride random uuids. A frame
   * about the running task (or with no id) closes it as before.
   */
  private terminalTaskId(payload: Record<string, unknown>): string {
    const real = realTaskId(payload);
    const useReal = realIdsEnabled();
    const other = !!real && !!this.currentRealTaskId && real !== this.currentRealTaskId;
    if (other) { return (useReal ? real : undefined) ?? uuid(); }
    const id = (useReal ? real : undefined) ?? this.currentTaskId ?? uuid();
    this.currentTaskId = null; this.currentRealTaskId = null; this.currentArtifactId = null;
    return id;
  }

  private toStreamResponse(event: WebhookEvent, payload: Record<string, unknown>): unknown {
    const now = new Date().toISOString();
    switch (event) {
      case 'loop_start':
        this.currentTaskId = null; this.currentRealTaskId = null; this.currentArtifactId = null;
        return { task: { id: uuid(), contextId: this.contextId,
          status: { state: 'TASK_STATE_SUBMITTED', timestamp: now }, metadata: payload } };

      case 'loop_complete':
        return { statusUpdate: { taskId: this.currentTaskId ?? uuid(),
          contextId: this.contextId,
          status: { state: 'TASK_STATE_COMPLETED', timestamp: now }, metadata: { event: 'loop_complete', ...payload } } };

      case 'agent_online':
        return this.buildMessage('autodev online', payload, now);
      case 'agent_offline':
        return this.buildMessage('autodev going offline', payload, now);
      case 'agent_idle':
        return this.buildMessage('autodev idle', payload, now);
      case 'all_tasks_done':
        // Status frame (not a chat message) so the server flips the badge to idle
        // when the loop finishes all tasks and returns to polling.
        return { statusUpdate: { taskId: this.currentTaskId ?? uuid(),
          contextId: this.contextId,
          status: { state: 'TASK_STATE_COMPLETED', timestamp: now }, metadata: { event: 'all_tasks_done', ...payload } } };

      case 'task_start': {
        // G12: the A2A taskId IS the real task id (TODO.md `[id]`), so the office
        // and the harness talk about the same task; a random one only when the
        // task has no id.
        const real = realTaskId(payload) ?? null;
        this.currentRealTaskId = real;
        this.currentTaskId = (realIdsEnabled() ? real : null) ?? uuid(); this.currentArtifactId = null;
        const taskObj = payload['task'];
        const taskText = typeof taskObj === 'string' ? taskObj
          : (taskObj && typeof taskObj === 'object' && 'text' in taskObj) ? String((taskObj as Record<string, unknown>)['text']) : '';
        return { statusUpdate: { taskId: this.currentTaskId, contextId: this.contextId,
          status: { state: 'TASK_STATE_WORKING', timestamp: now,
            message: { messageId: uuid(), role: 'ROLE_AGENT', parts: [{ text: taskText }] } },
          metadata: { event: 'task_start', ...payload } } };
      }

      case 'task_done': {
        const taskId = this.terminalTaskId(payload);
        return { task: { id: taskId, contextId: this.contextId,
          status: { state: 'TASK_STATE_COMPLETED', timestamp: now }, metadata: payload } };
      }

      case 'task_fail': {
        const taskId = this.terminalTaskId(payload);
        const errorText = typeof payload['error'] === 'string' ? payload['error'] : 'Task failed';
        return { task: { id: taskId, contextId: this.contextId,
          status: { state: 'TASK_STATE_FAILED', timestamp: now,
            message: { messageId: uuid(), role: 'ROLE_AGENT', parts: [{ text: errorText }] } },
          metadata: payload } };
      }

      case 'task_progress':
        return { statusUpdate: { taskId: this.currentTaskId ?? uuid(),
          contextId: this.contextId,
          status: { state: 'TASK_STATE_WORKING', timestamp: now }, metadata: { event: 'task_progress', ...payload } } };

      case 'task_output': {
        if (!this.currentArtifactId) { this.currentArtifactId = uuid(); }
        const chunk = typeof payload['chunk'] === 'string' ? payload['chunk']
          : typeof payload['output'] === 'string' ? payload['output'] : '';
        return { artifactUpdate: { taskId: this.currentTaskId ?? uuid(),
          contextId: this.contextId,
          artifact: { artifactId: this.currentArtifactId, parts: [{ text: chunk }] },
          append: true, lastChunk: false } };
      }

      case 'rate_limit':
      case 'provider_unavailable':
      case 'loop_paused':
        return { statusUpdate: { taskId: this.currentTaskId ?? uuid(),
          contextId: this.contextId,
          status: { state: 'TASK_STATE_STOPPED', timestamp: now },
          metadata: { event, ...payload } } };

      case 'claude_output': {
        if (!this.currentArtifactId) { this.currentArtifactId = uuid(); }
        const out = typeof payload['output'] === 'string' ? payload['output'] : '';
        return { artifactUpdate: { taskId: this.currentTaskId ?? uuid(),
          contextId: this.contextId,
          artifact: { artifactId: this.currentArtifactId, parts: [{ text: out }] },
          append: true, lastChunk: false } };
      }

      default:
        return { statusUpdate: { taskId: this.currentTaskId ?? uuid(),
          contextId: this.contextId,
          status: { state: 'TASK_STATE_WORKING', timestamp: now },
          metadata: { event, ...payload } } };
    }
  }

  private buildMessage(text: string, payload: Record<string, unknown>, _now: string): unknown {
    return { message: { messageId: uuid(), contextId: this.contextId,
      role: 'ROLE_AGENT', parts: [{ text }], metadata: payload } };
  }
}

// ---------------------------------------------------------------------------
// Discord — bot REST API (preferred) and plain webhook URL (fallback)
// ---------------------------------------------------------------------------

export interface DiscordEmbed {
  title?: string;
  description?: string;
  color?: number;
  footer?: { text: string };
}

/**
 * Discord body for a loop notification. Task RESULT / FAILURE text is the same
 * prose the office frame carries, so it is redacted before it leaves the machine.
 * The bot token / webhook URL are transport credentials and are not part of `content`.
 */
export function discordPayload(content: string, embed?: DiscordEmbed): Record<string, unknown> {
  const body: Record<string, unknown> = { content: redactSecrets(content) };
  if (embed) { body.embeds = [redactDeep(embed)]; }
  return body;
}

/**
 * Send a message via the Discord bot REST API.
 * Uses `Authorization: Bot {token}` targeting a specific channel.
 * Fire-and-forget. Content goes through `discordPayload` first.
 */
export function sendDiscordBotMessage(
  botToken: string,
  channelId: string,
  content: string,
): void {
  if (!botToken || !channelId) { return; }

  const apiUrl = `https://discord.com/api/v10/channels/${channelId}/messages`;
  const safe = String(discordPayload(content).content ?? '');
  const MAX_LEN = 1900;
  const chunks = safe.length <= MAX_LEN
    ? [safe]
    : chunkString(safe, MAX_LEN);

  for (let i = 0; i < chunks.length; i++) {
    const text = i === 0 ? chunks[i] : `(continued) ${chunks[i]}`;
    const headers: Record<string, string> = {
      'Authorization': `Bot ${botToken}`,
      'Content-Type': 'application/json',
      'User-Agent': 'AutoDev-VSCode/1.0',
    };
    postJson(apiUrl, { content: text }, headers).catch(_err => {
      // Discord failures are non-fatal
    });
  }
}

/** POST a message to a plain Discord webhook URL. Fire-and-forget. */
export function sendDiscordWebhook(webhookUrl: string, content: string, embed?: DiscordEmbed): void {
  if (!webhookUrl) { return; }

  postJson(webhookUrl, discordPayload(content, embed), {
    'Content-Type': 'application/json',
    'User-Agent': 'AutoDev-VSCode/1.0',
  }).catch(_err => {
    // Discord failures are non-fatal
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function chunkString(str: string, size: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < str.length; i += size) {
    chunks.push(str.slice(i, i + size));
  }
  return chunks;
}

function postJson(rawUrl: string, body: unknown, headers: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const parsed = url.parse(rawUrl);
    const json = JSON.stringify(body);
    const allHeaders = {
      ...headers,
      'Content-Length': String(Buffer.byteLength(json)),
    };

    const options: http.RequestOptions = {
      hostname: parsed.hostname ?? '',
      port: parsed.port,
      path: parsed.path ?? '/',
      method: 'POST',
      headers: allHeaders,
    };

    const transport = rawUrl.startsWith('https') ? https : http;
    const req = transport.request(options, res => {
      res.resume(); // drain response
      if (res.statusCode && res.statusCode >= 400) {
        reject(new Error(`Webhook responded with HTTP ${res.statusCode}`));
      } else {
        resolve();
      }
    });

    req.on('error', reject);
    req.setTimeout(10_000, () => { req.destroy(new Error('Webhook request timed out')); });
    req.write(json);
    req.end();
  });
}
