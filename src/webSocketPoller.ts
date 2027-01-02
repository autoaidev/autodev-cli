import { parseGitSpec, type StoredGitSpec } from './git/prFlow';
import * as net from 'net';
import * as tls from 'tls';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { VncSessionManager } from './vnc/manager';
import { RdpSessionManager } from './rdp/manager';
import { saveAttachment } from './messageBuilder';
import { shortId, isValidTaskId } from './todo';
import { TaskEnqueuer } from './core/loopControl';
import { isKnownSlashCommand } from './core/commands';
import { capOfficeText } from './pendingSteers';
import { handleFbRequest } from './fileBrowser';
import { handleGitRequest } from './git/gitRequest';
import { buildWsUpgradeRequest } from './wsHandshake';
import { authReconnectDelayMs, isAuthUpgradeStatus, noteAuthKeyRevoked } from './core/authReconnect';
import { applyPersonaToSoul, type AgentPersona } from './connect';
import { matchAgentRemovedFrame, type AgentRemovedInfo } from './core/agentRemoved';
import { readMcpUpdateFrame } from './core/pushedMcp';
import { skillFrameVersion, skillUnchangedAck } from './core/projectSkills';
import type { CredOffer } from './core/mcpCredRefs';
import { redactSecrets } from './core/redactSecrets';

// ---------------------------------------------------------------------------
// WebSocketPoller — persistent WS connection for ws:// / wss:// endpoints
// ---------------------------------------------------------------------------

export class WebSocketPoller {
  private static readonly RECONNECT_DELAY_MS = 5_000;
  private _socket: net.Socket | null = null;
  private _connected = false;
  private _buffer = Buffer.alloc(0);
  private _todoPath = '';
  private _workspaceRoot: string | undefined;
  private _presenceLockPath: string | undefined;
  private _destroyed = false;
  private _reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Delay the next _scheduleReconnect will use. Auth failures replace the fixed delay. */
  private _reconnectDelayMs = WebSocketPoller.RECONNECT_DELAY_MS;
  /** How many 401/403 upgrades this socket has seen. Reset on a successful handshake. */
  private _authFailCount = 0;
  /**
   * The upgrade we just refused was 401/403. The close that follows destroy()
   * must keep {@link _reconnectDelayMs}. A later close with no HTTP status
   * is not an auth failure and uses the fixed delay.
   */
  private _preserveAuthDelay = false;
  private _log: (msg: string) => void = () => {};

  // VNC / RDP remote-desktop sessions are managed by shared session managers so
  // the MCP-only bridge (mcp-operate) can reuse the exact same machinery.
  private readonly _vncManager = new VncSessionManager(
    (frame) => { this.sendFrame(frame); },
    (m) => this._log(m),
  );
  private readonly _rdpManager = new RdpSessionManager(
    (frame) => { this.sendFrame(frame); },
    (m) => this._log(m),
  );
  private _gitEnabled = false;
  private _fileBrowserEnabled = false;
  // WebSocket message reassembly (fragmented frames: FIN=0 start + 0x0 continuations).
  private _fragOpcode = 0;
  private _fragChunks: Buffer[] = [];
  private _onConnect: (() => void) | null = null;
  private _onTaskAppend: (() => void) | null = null;
  private _onSteer: ((text: string, onDelivered: () => void, id?: string, messageId?: string) => void) | null = null;
  private _onSteerWithdrawn: ((messageId: string) => void) | null = null;
  private _onCommand: ((cmd: string) => void) | null = null;
  private _onMcpUpdate: ((entries: Record<string, unknown>, removed?: string[], cred?: CredOffer) => void) | null = null;
  private _onSkillUpdate: ((skills: unknown[], version?: string) => void) | null = null;
  private _onSkillUnchanged: ((version: string) => void) | null = null;
  private _onSettingsUpdate: ((settings: Record<string, unknown>) => void) | null = null;
  private _onProviderLogin: ((msg: Record<string, unknown>) => void) | null = null;
  private _onExportRequest: ((agentId: string) => void) | null = null;
  private _onRestoreRequest: ((agentId: string, downloadUrl: string) => void) | null = null;
  private _onExportConfig: ((exportEnabled: boolean, exportDailyBackup: boolean, agentId: string) => void) | null = null;
  private _onAgentRemoved: ((info: AgentRemovedInfo) => void) | null = null;
  /** This agent's office id when known (settings.agentId) — agent_removed frames for another id are ignored. */
  private _selfAgentId = '';
  private _removed = false;
  private _pendingFrames: unknown[] = [];
  // Delivery dedup. In-memory set for O(1) lookup + a FIFO order list that is
  // mirrored to .autodev/seen-deliveries.json so a restart / @latest respawn
  // (which starts a fresh process) does NOT re-ingest deliveries the server
  // replays on resubscribe. Bounded so it never grows without limit.
  private _seenTaskIds = new Set<string>();
  private _seenOrder: string[] = [];
  private _seenDeliveriesFile: string | null = null;
  private static readonly MAX_SEEN_DELIVERIES = 2000;

  // Verify-and-re-append backstop for pushed tasks lives in the loop's
  // TaskEnqueuer (core/loopControl.ts — the ONE enqueue body, shared with the
  // harness). A delivered task is tracked there until its line is DURABLY present
  // in TODO.md; a grok-acp turn that clobbers TODO.md is repaired on the next
  // tick, and the task_ack (routed back through _sendTaskAck) is deferred until
  // the line is confirmed present (so the office's 45s sweep stays armed).
  // `_enqueuer` is injected by the loop; `_ownEnqueuer` is a private fallback
  // for a poller used standalone (tests / tools without a TaskLoopRunner).
  private _enqueuer: TaskEnqueuer | null = null;
  private _ownEnqueuer: TaskEnqueuer | null = null;

  // Heartbeat: send a WS Ping every 25 s and expect a Pong. If 2 pings in a
  // row come back without a pong (≈55 s), force-reconnect. Without this the
  // server's 10-min stale-connection sweep silently drops idle agents and the
  // client doesn't notice until the next manual restart.
  private static readonly PING_INTERVAL_MS = 25_000;
  private static readonly PONG_GRACE_MS    = 55_000;
  private _pingTimer: ReturnType<typeof setInterval> | null = null;
  private _lastPongAt = 0;

  constructor(
    private readonly wsUrl: string,
    private readonly apiKey: string,
    private readonly slug: string,
  ) {}

  /** Called once when the WS connection is first established (and on each reconnect). */
  setOnConnect(cb: () => void): void { this._onConnect = cb; }

  /** Use the loop's TaskEnqueuer for user_message tasks (its verifier acks through us). */
  setEnqueuer(enqueuer: TaskEnqueuer): void {
    this._enqueuer = enqueuer;
    enqueuer.setAckSink((dbTaskId) => this._sendTaskAck(dbTaskId));
  }

  /** Called whenever a task is successfully appended to TODO.md via a WS push. */
  setOnTaskAppend(cb: () => void): void { this._onTaskAppend = cb; }

  /** Called when an instant/steer message arrives — delivered live, NOT queued to TODO.
   *  The 3rd arg is the A2A delivery id (dedup key for the durable-steer queue); the
   *  4th the office feed row id (metadata.messageId) — onDelivered already acks it, the
   *  loop only persists it so a steer delivered after a restart can still be acked. */
  setOnSteer(cb: (text: string, onDelivered: () => void, id?: string, messageId?: string) => void): void { this._onSteer = cb; }

  /** Called when the office says the model already read an instant message through
   *  check_messages / get_tasks, so the loop must drop its steer copy of it. */
  setOnSteerWithdrawn(cb: (messageId: string) => void): void { this._onSteerWithdrawn = cb; }

  /**
   * Tell the office an instant message / steer reached the model: the office stamps
   * the feed row's delivered_at (Sent → Delivered). Rides the task_ack statusUpdate
   * with metadata.messageId (an office without the field ignores it). Queued while
   * reconnecting, so an ack from a restart-drain survives a not-yet-open socket.
   */
  sendSteerAck(messageId: string): void {
    if (!messageId) { return; }
    try {
      this.sendFrame({
        statusUpdate: {
          taskId:    messageId,
          contextId: this.slug,
          status:    { state: 'TASK_STATE_WORKING' },
          metadata:  { event: 'task_ack', messageId },
        },
      });
    } catch { /* best-effort */ }
  }

  /** Mark a delivery id seen (dedup) — used by the durable-steer queue when a
   *  steered turn completes on a restart-drain that has no server ack callback. */
  markDeliverySeen(id: string): void { if (id) { this._markSeenDelivery(id); } }

  /** Called when a slash command (e.g. /restart) is received via WS push. */
  setOnCommand(cb: (cmd: string) => void): void { this._onCommand = cb; }

  /** Called when a mcp_update frame arrives — the server map, plus `removed` when the sender sent that list. */
  setOnMcpUpdate(cb: (entries: Record<string, unknown>, removed?: string[], cred?: CredOffer) => void): void { this._onMcpUpdate = cb; }

  /** Called when a skill_update frame arrives — the full skill set, plus `version` when the office sent one. */
  setOnSkillUpdate(cb: (skills: unknown[], version?: string) => void): void { this._onSkillUpdate = cb; }

  /** Called when the office answers the hello's skillVersion with "unchanged" (no skill list). */
  setOnSkillUnchanged(cb: (version: string) => void): void { this._onSkillUnchanged = cb; }

  /** Called when a settings_update frame arrives — receives the raw `settings` object (whitelisted downstream). */
  setOnSettingsUpdate(cb: (settings: Record<string, unknown>) => void): void { this._onSettingsUpdate = cb; }

  /** Called when the office starts / feeds / cancels a provider sign-in (core/providerLogin.ts). */
  setOnProviderLogin(cb: (msg: Record<string, unknown>) => void): void { this._onProviderLogin = cb; }

  /** Called when an export_request frame arrives — agent should create + upload a backup. */
  setOnExportRequest(cb: (agentId: string) => void): void { this._onExportRequest = cb; }

  /** Called when a restore_request frame arrives — agent should download + restore a backup. */
  setOnRestoreRequest(cb: (agentId: string, downloadUrl: string) => void): void { this._onRestoreRequest = cb; }

  /** Called when an export_config frame arrives — sync exportEnabled/exportDailyBackup settings. */
  setOnExportConfig(cb: (exportEnabled: boolean, exportDailyBackup: boolean, agentId: string) => void): void { this._onExportConfig = cb; }

  /**
   * Called ONCE when the office sends `agent_removed` for this agent (the
   * character was deleted). The poller has already stopped reconnecting; the
   * callback should shut the loop down. `selfAgentId` (optional) lets a frame
   * addressed to a different agent id be ignored.
   */
  setOnAgentRemoved(cb: (info: AgentRemovedInfo) => void, selfAgentId?: string): void {
    this._onAgentRemoved = cb;
    this._selfAgentId = String(selfAgentId ?? '').trim();
  }

  /** True once an agent_removed frame for this agent has been received. */
  get removed(): boolean { return this._removed; }

  /** Start the WebSocket connection (call once). */
  start(todoPath: string, log?: (msg: string) => void, workspaceRoot?: string): void {
    this._todoPath = todoPath;
    this._workspaceRoot = workspaceRoot;
    if (workspaceRoot) { this._presenceLockPath = path.join(workspaceRoot, '.autodev', 'ws-presence.lock'); }
    if (log) { this._log = log; }
    this._loadSeenDeliveries();
    this._log(`WS connecting → ${this.wsUrl} (slug: ${this.slug})`);
    this._connect();
  }

  /**
   * The `autodev start` loop owns this slug's live presence connection. Drop a
   * lock the co-located `autodev mcp-operate` bridge can see, so it auto-skips
   * its OWN presence socket even if launched without --no-socket — a second
   * socket would (last-wins) steal the slug and silently swallow instant
   * messages the loop is meant to deliver. pid+ts so a crashed loop's stale lock
   * is ignored.
   */
  private _writePresenceLock(): void {
    if (!this._presenceLockPath) { return; }
    try {
      fs.mkdirSync(path.dirname(this._presenceLockPath), { recursive: true });
      fs.writeFileSync(this._presenceLockPath, JSON.stringify({ pid: process.pid, slug: this.slug, ts: Date.now() }), 'utf8');
    } catch { /* best-effort */ }
  }
  private _clearPresenceLock(): void {
    if (!this._presenceLockPath) { return; }
    try { fs.rmSync(this._presenceLockPath, { force: true }); } catch { /* ignore */ }
  }

  /** Reload persisted delivery IDs so a restart doesn't re-ingest replayed tasks. */
  private _loadSeenDeliveries(): void {
    if (!this._workspaceRoot) { return; }
    this._seenDeliveriesFile = path.join(this._workspaceRoot, '.autodev', 'seen-deliveries.json');
    try {
      const ids = JSON.parse(fs.readFileSync(this._seenDeliveriesFile, 'utf8')) as unknown;
      if (Array.isArray(ids)) {
        for (const id of ids) {
          if (typeof id === 'string' && !this._seenTaskIds.has(id)) {
            this._seenTaskIds.add(id);
            this._seenOrder.push(id);
          }
        }
        this._log(`WS loaded ${this._seenOrder.length} seen delivery id(s) from disk`);
      }
    } catch { /* no file / bad json — start fresh */ }
  }

  /** Record a delivery id as processed (in-memory + persisted, bounded FIFO). */
  private _markSeenDelivery(taskId: string): void {
    if (this._seenTaskIds.has(taskId)) { return; }
    this._seenTaskIds.add(taskId);
    this._seenOrder.push(taskId);
    while (this._seenOrder.length > WebSocketPoller.MAX_SEEN_DELIVERIES) {
      const oldest = this._seenOrder.shift();
      if (oldest) { this._seenTaskIds.delete(oldest); }
    }
    if (!this._seenDeliveriesFile) { return; }
    try {
      fs.mkdirSync(path.dirname(this._seenDeliveriesFile), { recursive: true });
      fs.writeFileSync(this._seenDeliveriesFile, JSON.stringify(this._seenOrder), 'utf8');
    } catch { /* best-effort persistence */ }
  }

  /**
   * The enqueue body for user_message tasks: the injected loop TaskEnqueuer, or
   * (standalone poller) a lazily-built private one wired to this poller's TODO
   * path, wake callback and deferred ack.
   */
  private _queue(): TaskEnqueuer {
    if (this._enqueuer) { return this._enqueuer; }
    if (!this._ownEnqueuer) {
      this._ownEnqueuer = new TaskEnqueuer({
        getTodoPath: () => this._todoPath,
        onWake: () => this._onTaskAppend?.(),
        log: (m) => this._log(m),
        getWorkspaceRoot: () => this._workspaceRoot,
      });
      this._ownEnqueuer.setAckSink((dbTaskId) => this._sendTaskAck(dbTaskId));
    }
    return this._ownEnqueuer;
  }

  /** Tear down the connection permanently. */
  destroy(): void {
    this._destroyed = true;
    this._stopHeartbeat();
    this._ownEnqueuer?.stop();
    this._enqueuer?.setAckSink(null); // the loop's enqueuer outlives this socket
    this._vncManager.stopAll();
    this._rdpManager.stopAll();
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    this._closeSocket();
    // Release the duplicate-loop guard lock if it is ours, so a restart (or the
    // MCP bridge) never has to wait out a lock left by a loop that exited cleanly.
    try {
      if (this._presenceLockPath && fs.existsSync(this._presenceLockPath)) {
        const lock = JSON.parse(fs.readFileSync(this._presenceLockPath, 'utf8')) as { pid?: number };
        if (lock?.pid === process.pid) { this._clearPresenceLock(); }
      }
    } catch { /* unreadable lock → leave it; the guard ignores stale/dead-pid locks */ }
  }

  /**
   * Called by the poller loop — always returns false because the WebSocket
   * connection is event-driven; tasks are appended directly in _onFrame().
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  pollAndAppend(_todoPath: string, _workspaceRoot?: string): Promise<boolean> {
    return Promise.resolve(false);
  }

  // ─── private ─────────────────────────────────────────────────────────────

  private _connect(): void {
    if (this._destroyed) { return; }
    // The previous attempt's close may have been detached before it could
    // consume this. A new handshake starts clean: only a 401/403 on THIS
    // socket may keep the auth delay across its own close.
    this._preserveAuthDelay = false;

    const parsed = new URL(this.wsUrl);
    const isSecure = parsed.protocol === 'wss:';
    // On Windows, Node.js may resolve 'localhost' to ::1 (IPv6) but the WS server
    // only binds to 0.0.0.0 (IPv4). Force 127.0.0.1 to avoid the mismatch.
    const rawHost = parsed.hostname;
    const host = (rawHost === 'localhost' || rawHost === '::1') ? '127.0.0.1' : rawHost;
    const port = parsed.port ? parseInt(parsed.port, 10) : (isSecure ? 443 : 80);

    // Build WebSocket upgrade path: preserve any existing path, append query params
    const basePath = parsed.pathname || '/';
    const qs = new URLSearchParams({ token: this.apiKey, endpoint: this.slug }).toString();
    const upgradePath = `${basePath}?${qs}`;

    const key = crypto.randomBytes(16).toString('base64');

    // Send the agent key BOTH as the ?token= query param (in upgradePath, for old
    // pixel-office) AND as an X-Agent-Key header (preferred; keeps it out of URLs).
    const handshake = buildWsUpgradeRequest({
      upgradePath, host, port, secWebSocketKey: key, agentKey: this.apiKey,
    });

    const sock: net.Socket = isSecure
      ? tls.connect({ host, port, servername: host })
      : net.createConnection({ host, port });

    // For plain TCP, 'connect' is the ready signal.
    // For TLS, 'secureConnect' fires after the TLS handshake; we skip the
    // plain 'connect' event to avoid writing the HTTP upgrade too early.
    if (isSecure) {
      (sock as tls.TLSSocket).once('secureConnect', () => {
        sock.write(handshake);
      });
    } else {
      sock.once('connect', () => {
        sock.write(handshake);
      });
    }

    let headersDone = false;
    let headerBuf = '';

    sock.on('data', (chunk: Buffer) => {
      if (!headersDone) {
        headerBuf += chunk.toString('binary');
        const sep = headerBuf.indexOf('\r\n\r\n');
        if (sep === -1) { return; }

        if (!headerBuf.includes('101 Switching Protocols')) {
          const statusLine = headerBuf.split('\r\n')[0] ?? '(no response)';
          // AUTH-RECONNECT: 401/403 (revoked or rotated key) backs off 3s→60s.
          // Any other reject keeps the fixed delay. The revoked-key line is once per process.
          if (isAuthUpgradeStatus(statusLine)) {
            this._reconnectDelayMs = authReconnectDelayMs(this._authFailCount);
            this._authFailCount += 1;
            this._preserveAuthDelay = true;
            noteAuthKeyRevoked((line) => this._log(line));
          } else {
            this._reconnectDelayMs = WebSocketPoller.RECONNECT_DELAY_MS;
            this._preserveAuthDelay = false;
          }
          this._log(`WS upgrade rejected by ${host}:${port}: "${statusLine}" — reconnecting in ${this._reconnectDelayMs}ms`);
          sock.destroy();
          this._scheduleReconnect();
          return;
        }

        headersDone = true;
        this._connected = true;
        this._authFailCount = 0;
        this._reconnectDelayMs = WebSocketPoller.RECONNECT_DELAY_MS;
        this._preserveAuthDelay = false;

        this._log(`WS connected → ${host}:${port} (slug: ${this.slug})`);
        this._writePresenceLock();

        // Flush any frames queued before the connection was established
        const pending = this._pendingFrames.splice(0);
        for (const frame of pending) {
          this._sendTextFrame(JSON.stringify(frame));
        }

        // Notify listener so caller can resend agent_online on reconnect
        if (this._onConnect) { this._onConnect(); }

        // Subscribe to the deliveries channel so the server pushes webhook events
        this._sendTextFrame(JSON.stringify({ type: 'subscribe', data: { channels: ['deliveries'] } }));

        // Start the WS-level keepalive (server drops idle conns after ~10 min)
        this._startHeartbeat();

        // Any bytes after the headers belong to the first WS frame
        const remaining = Buffer.from(headerBuf.slice(sep + 4), 'binary');
        if (remaining.length > 0) {
          this._buffer = remaining;
          this._processBuffer();
        }
        return;
      }

      this._buffer = Buffer.concat([this._buffer, chunk]);
      this._processBuffer();
    });

    sock.on('error', (err) => {
      this._log(`WS error (${host}:${port}): ${err.message} — reconnecting in ${WebSocketPoller.RECONNECT_DELAY_MS}ms`);
      this._connected = false;
      // A transport error is not an auth refusal.
      this._preserveAuthDelay = false;
      this._reconnectDelayMs = WebSocketPoller.RECONNECT_DELAY_MS;
      this._scheduleReconnect();
    });

    sock.on('close', () => {
      if (this._preserveAuthDelay) {
        // This close is the 401/403 socket we just destroyed. Keep that delay.
        this._preserveAuthDelay = false;
      } else {
        if (this._connected) {
          this._log(`WS disconnected from ${host}:${port} — reconnecting`);
        }
        // Live drop, or a handshake that ended with no HTTP status: fixed delay.
        this._reconnectDelayMs = WebSocketPoller.RECONNECT_DELAY_MS;
      }
      this._connected = false;
      this._scheduleReconnect();
    });

    this._socket = sock;
  }

  private _closeSocket(): void {
    const sock = this._socket;
    if (!sock) { return; }
    this._socket = null;
    this._connected = false;
    // Detach the reconnect listeners — this is a deliberate close.
    sock.removeAllListeners('data');
    sock.removeAllListeners('close');
    sock.removeAllListeners('error');
    sock.on('error', () => { /* closing anyway */ });
    try {
      // Send WebSocket close frame (opcode 0x8, masked, zero-length payload)
      const mask = crypto.randomBytes(4);
      sock.write(Buffer.from([0x88, 0x80, mask[0], mask[1], mask[2], mask[3]]));
    } catch { /* ignore */ }
    // end() (not destroy()) so frames written just before — the agent_offline
    // notice on shutdown — are flushed to the kernel before the socket goes away.
    // destroy() discarded anything still buffered. Bounded: a peer that never
    // drains can't keep the process alive.
    this._closing = new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => { if (done) { return; } done = true; clearTimeout(t); try { sock.destroy(); } catch { /* ignore */ } resolve(); };
      const t = setTimeout(finish, WebSocketPoller.CLOSE_FLUSH_MS);
      t.unref?.();
      sock.once('close', finish);
      try { sock.end(finish); } catch { finish(); }
    });
  }

  /** Max time a deliberate close waits for queued frames to flush. */
  private static readonly CLOSE_FLUSH_MS = 1500;
  private _closing: Promise<void> | null = null;

  /** Resolves once a deliberate close has flushed and released the socket. */
  whenClosed(): Promise<void> {
    return this._closing ?? Promise.resolve();
  }

  private _scheduleReconnect(): void {
    this._stopHeartbeat();
    this._vncManager.stopAll();
    this._rdpManager.stopAll();
    if (this._destroyed) { return; }
    // If a reconnect is already scheduled, don't schedule another.
    if (this._reconnectTimer) { return; }

    // Detach and destroy the old socket so its stale event listeners (close/error)
    // can't trigger another _scheduleReconnect() call after we've already queued one.
    const oldSocket = this._socket;
    this._socket = null;
    this._connected = false;
    this._buffer = Buffer.alloc(0);
    if (oldSocket) {
      oldSocket.removeAllListeners('data');
      oldSocket.removeAllListeners('close');
      oldSocket.removeAllListeners('error');
      oldSocket.destroy();
    }

    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._connect();
    }, this._reconnectDelayMs);
  }

  /** Parse and consume complete WebSocket frames from _buffer. */
  private _processBuffer(): void {
    while (true) {
      const frame = this._parseFrame();
      if (!frame) { break; }
      this._onFrame(frame.fin, frame.opcode, frame.payload);
    }
  }

  private _parseFrame(): { fin: boolean; opcode: number; payload: Buffer } | null {
    if (this._buffer.length < 2) { return null; }

    const byte1 = this._buffer[0];
    const byte2 = this._buffer[1];
    const fin = (byte1 & 0x80) !== 0;
    const opcode = byte1 & 0x0f;
    const isMasked = (byte2 & 0x80) !== 0;
    let payloadLen = byte2 & 0x7f;
    let offset = 2;

    if (payloadLen === 126) {
      if (this._buffer.length < offset + 2) { return null; }
      payloadLen = this._buffer.readUInt16BE(offset);
      offset += 2;
    } else if (payloadLen === 127) {
      if (this._buffer.length < offset + 8) { return null; }
      // Use only the lower 32 bits (messages won't be >4 GB)
      payloadLen = this._buffer.readUInt32BE(offset + 4);
      offset += 8;
    }

    const maskBytes = isMasked ? 4 : 0;
    if (this._buffer.length < offset + maskBytes + payloadLen) { return null; }

    const mask = isMasked ? this._buffer.slice(offset, offset + 4) : null;
    offset += maskBytes;

    let payload = this._buffer.slice(offset, offset + payloadLen);
    if (mask) {
      payload = Buffer.from(payload);
      for (let i = 0; i < payload.length; i++) {
        payload[i] ^= mask[i % 4];
      }
    }

    // Consume frame from buffer
    this._buffer = this._buffer.slice(offset + payloadLen);

    return { fin, opcode, payload };
  }

  private _onFrame(fin: boolean, opcode: number, payload: Buffer): void {
    // Any inbound frame — data (task/user_message/steer/vnc_input/rdp) as well as
    // control (ping/pong) — is proof the connection is alive. Refresh liveness
    // here so a connection actively receiving traffic is never force-reconnected
    // by the heartbeat sweep just because protocol pongs lapsed (e.g. under heavy
    // VNC/RDP streaming, or a server that doesn't echo protocol pings), which
    // would tear down live screen-share sessions.
    this._lastPongAt = Date.now();
    // Control frames (never fragmented) — handle immediately; they may be
    // interleaved between data fragments.
    if (opcode === 0x9) {
      // Ping from server — reply with pong + treat as proof of life
      this._sendPong(payload);
      this._lastPongAt = Date.now();
      return;
    }
    if (opcode === 0xa) {
      // Pong from server (reply to one of our pings) — heartbeat alive
      this._lastPongAt = Date.now();
      return;
    }
    if (opcode === 0x8) {
      // Close — reconnect
      this._connected = false;
      this._scheduleReconnect();
      return;
    }

    // Data frames: reassemble fragmented messages (FIN=0 start + 0x0 continuations).
    let full: Buffer;
    if (opcode === 0x0) {
      if (!this._fragChunks.length) { return; } // stray continuation — ignore
      this._fragChunks.push(payload);
      if (!fin) { return; }
      opcode = this._fragOpcode;
      full = Buffer.concat(this._fragChunks);
      this._fragChunks = [];
    } else if (!fin) {
      // First fragment of a new message — start accumulating.
      this._fragOpcode = opcode;
      this._fragChunks = [payload];
      return;
    } else {
      full = payload; // unfragmented single frame
    }

    if (opcode !== 0x1) { return; } // only text frames carry our JSON

    let msg: Record<string, unknown>;
    try { msg = JSON.parse(full.toString('utf8')); }
    catch (err) { this._log(`WS frame JSON parse failed: ${err}`); return; }

    const msgType = msg['type'] as string | undefined;

    // Server app-level heartbeat: reply with a JSON pong so the server's
    // liveness sweep counts this (primary, task-carrying) connection as alive,
    // mirroring OfficeSocket. Without this the workhorse connection can be swept
    // as stale even while the WS-protocol ping/pong keeps flowing.
    if (msgType === 'ping') {
      this._sendTextFrame(JSON.stringify({ type: 'pong' }));
      this._lastPongAt = Date.now();
      return;
    }

    // Isolate all downstream frame dispatch: a single throwing frame (malformed
    // payload, ENOSPC/EACCES while saving an attachment, a containment-guard
    // throw) must never propagate out of the socket 'data' handler and crash the
    // whole agent process. Log and drop the frame instead of going offline.
    try {

    // ── Character removed from the office ────────────────────────────────────
    // The server deletes this agent right after sending this. Stop reconnecting
    // for good (a reconnect would only fail auth forever) and let the loop shut
    // itself down. Frames for a different agentId are ignored.
    if (msgType === 'agent_removed') {
      const info = matchAgentRemovedFrame(msg, { agentId: this._selfAgentId });
      if (!info) {
        this._log('WS agent_removed frame for a different agent — ignored');
        return;
      }
      if (this._removed) { return; }
      this._removed = true;
      this._log(`WS agent_removed — this character was removed from the office (${info.reason}); not reconnecting.`);
      try { this._onAgentRemoved?.(info); }
      finally {
        this.destroy();
        this._buffer = Buffer.alloc(0); // drop any frames queued behind it
      }
      return;
    }

    // ── Instant message already read via the office MCP ──────────────────────
    if (msgType === 'steer_withdrawn') {
      const id = msg['messageId'];
      if (typeof id === 'string' && id) { this._onSteerWithdrawn?.(id); }
      return;
    }

    // ── VNC frames from pixel-office ─────────────────────────────────────────

    // ── Restart from pixel-office (restart_agent for a non-deployer agent) ────
    // Same as an office `/restart` command: restart the loop and recycle the
    // provider process (grok) at a turn boundary. Ignored by CLIs < 1.10.7.

    if (msgType === 'agent_restart') {
      this._log('WS agent_restart — restarting the loop at the next turn boundary');
      this._onCommand?.('/restart');
      return;
    }

    // ── Fresh conversation from pixel-office (1.10.16) ───────────────────────
    // Same as `/new`: a running turn is cancelled, the provider session is
    // forgotten and its process closed, queued steers are dropped; the next turn
    // starts a brand-new conversation. The office sends it only to CLI ≥ 1.10.16.
    if (msgType === 'agent_reset_conversation') {
      this._log('WS agent_reset_conversation — starting a fresh conversation');
      this._onCommand?.('/new');
      return;
    }

    // ── MCP update from pixel-office ─────────────────────────────────────────

    if (msgType === 'mcp_update') {
      const frame = readMcpUpdateFrame(msg);
      if (frame) { this._onMcpUpdate?.(frame.entries, frame.removed, frame.cred); }
      return;
    }

    // ── Skill update from pixel-office ───────────────────────────────────────

    if (msgType === 'skill_update') {
      const skills = msg['skills'];
      if (Array.isArray(skills)) {
        this._onSkillUpdate?.(skills, skillFrameVersion(msg));
      } else {
        const ack = skillUnchangedAck(msg);
        if (ack !== undefined) { this._onSkillUnchanged?.(ack); }
      }
      return;
    }

    // ── Settings update from pixel-office ────────────────────────────────────
    // Lets the office remotely flip the mcpUpdateEnabled / skillUpdateEnabled
    // opt-in gates. Deliberately ungated (it IS the switch for those gates);
    // the handler applies a strict boolean whitelist. See _handleSettingsUpdate.

    if (msgType === 'settings_update') {
      const settings = msg['settings'];
      if (settings && typeof settings === 'object') {
        this._onSettingsUpdate?.(settings as Record<string, unknown>);
      }
      return;
    }

    if (msgType === 'provider_login') {
      this._onProviderLogin?.(msg); // never logged: it can carry a sign-in code
      return;
    }

    // ── Export / restore requests from pixel-office ───────────────────────────

    if (msgType === 'export_request') {
      const agentId = msg['agentId'] as string | undefined;
      if (agentId) { this._onExportRequest?.(agentId); }
      return;
    }

    if (msgType === 'restore_request') {
      const agentId     = msg['agentId']     as string | undefined;
      const downloadUrl = msg['downloadUrl'] as string | undefined;
      if (agentId && downloadUrl) { this._onRestoreRequest?.(agentId, downloadUrl); }
      return;
    }

    if (msgType === 'export_config') {
      const exportEnabled     = !!(msg['exportEnabled'] as boolean | undefined);
      const exportDailyBackup = !!(msg['exportDailyBackup'] as boolean | undefined);
      const agentId           = (msg['agentId'] as string | undefined) ?? '';
      this._onExportConfig?.(exportEnabled, exportDailyBackup, agentId);
      return;
    }

    // ── File browser requests from server ─────────────────────────────────────

    if (msgType === 'fb_request') {
      const requestId = msg['requestId'] as string | undefined;
      const action    = msg['action']    as string | undefined;
      const relPath   = (msg['path']    as string | undefined) ?? '';
      const content   = msg['content']  as string | undefined;
      const newPath   = msg['newPath']  as string | undefined;
      const query     = msg['query']    as string | undefined;
      if (requestId && action) {
        this._handleFbRequest(requestId, action, relPath, content, newPath, query);
      }
      return;
    }

    if (msgType === 'git_request') {
      const requestId = msg['requestId'] as string | undefined;
      const action    = msg['action']    as string | undefined;
      if (requestId && action) {
        this._handleGitRequest(
          requestId,
          action,
          msg['path']    as string | undefined,
          msg['staged']  as boolean | undefined,
          msg['message'] as string | undefined,
          msg['branch']  as string | undefined,
          msg['hash']    as string | undefined,
        );
      }
      return;
    }

    // ── VNC / RDP remote-desktop frames from pixel-office ────────────────────
    // Delegated to shared session managers (same machinery the mcp-operate
    // bridge uses). Each returns true if it consumed the frame.
    if (msgType && this._vncManager.handleFrame(msgType, msg)) { return; }
    if (msgType && this._rdpManager.handleFrame(msgType, msg)) { return; }

    // ── A2A task frame ────────────────────────────────────────────────────────

    // A2A task frame: { task: { id, contextId, status: { state }, metadata: { event, task, parts } } }
    if (msg['task']) {
      const t = msg['task'] as Record<string, unknown>;
      const state = (t['status'] as Record<string, unknown> | undefined)?.['state'] as string | undefined;
      if (state !== 'TASK_STATE_SUBMITTED') { return; }

      // Deduplicate by task ID so the same delivery isn't re-processed on reconnect,
      // but a new task with identical text is still accepted.
      const taskId = t['id'] as string | undefined;
      const meta = (t['metadata'] as Record<string, unknown> | undefined) ?? {};
      if (taskId && this._seenTaskIds.has(taskId)) {
        this._log(`WS task already processed (id=${taskId}), skipping`);
        // Already queued locally, but the office is still re-delivering it (faded).
        // If the verify poller is still tracking this task it has DELIBERATELY not
        // acked yet (waiting for the TODO.md line to be durably present past a
        // grok clobber) — do NOT short-circuit that ack here; the poller owns it.
        // Otherwise our earlier ack never landed, so re-ack to stop the sweep.
        // Idempotent server-side; only for real DB tasks (metadata.taskId present).
        if (meta['event'] === 'user_message' && typeof meta['taskId'] === 'string') {
          const dbId = meta['taskId'] as string;
          if (!(this._enqueuer ?? this._ownEnqueuer)?.isTracking(dbId)) { this._sendTaskAck(dbId); }
        }
        return;
      }
      // NOTE: the delivery is marked seen only AFTER it has been durably handled
      // (TODO append resolved / steer or command dispatched) — see below. Marking
      // it here at parse time meant a transient append failure permanently
      // dropped the user's message because the server's reconnect replay was
      // then skipped by the dedup check above.

      // ── Instant / steer message ────────────────────────────────────────────
      // Delivered live to the running turn (mid-turn injection), NOT appended to
      // TODO. Same A2A task-frame shape as a user_message but event='steer'.
      if (meta['event'] === 'steer' || meta['event'] === 'instant') {
        // Persona push (pixel-office AgentController::assignPersonality live delivery):
        // the frame carries a STRUCTURED persona in metadata.persona alongside the
        // steer text. Write it into SOUL.md DETERMINISTICALLY here instead of trusting
        // the model to self-edit from the steer text (unreliable, esp. grok-acp). The
        // steer text is still delivered below as an immediate same-turn nudge; the SOUL
        // write is the durable layer. The per-turn SOUL content-hash reminder
        // (messageBuilder.soulUpdatedReminder) hashes SOUL.md from disk against
        // .autodev/.soul-seen every turn, so it notices this external write on the next
        // turn and tells the model to re-read it — we deliberately DON'T touch the
        // marker here. applyPersonaToSoul is idempotent (replaces an existing block, a
        // general/empty persona removes it), so there's no double-apply. Fully guarded:
        // a missing/malformed persona or a write failure must never break steer handling.
        if (meta['source'] === 'persona' && meta['persona'] && this._workspaceRoot) {
          try {
            const persona = meta['persona'] as AgentPersona;
            const wrote = applyPersonaToSoul(this._workspaceRoot, persona);
            this._log(`WS persona push → SOUL.md ${wrote ? 'updated' : 'unchanged'} (${persona?.label ?? persona?.id ?? 'persona'})`);
          } catch (err) {
            this._log(`WS persona push failed to write SOUL.md: ${err}`);
          }
        }
        const steerObj = meta['task'] as Record<string, unknown> | undefined;
        let steerText = typeof steerObj?.['text'] === 'string' ? steerObj['text'] as string : '';
        // A steer can carry the same A2A file parts a user_message does (pasted /
        // attached files sent as ⚡ Instant). Save any file parts into the agent's
        // workspace and fold their [attachment: <path>] refs into the steer text —
        // mirroring the user_message branch below — so the agent (grok TODO append
        // or a mid-turn injection) actually sees the file instead of it being
        // silently dropped. Group attachments under the A2A delivery id.
        const steerParts = meta['parts'] as Array<Record<string, unknown>> | undefined;
        const steerAttRefs: string[] = [];
        const steerTextParts: string[] = [];
        if (steerParts) {
          for (const part of steerParts) {
            if (part['kind'] === 'text') {
              const pt = (part['text'] as string | undefined) ?? '';
              if (pt) { steerTextParts.push(pt); }
            } else if (part['kind'] === 'file' && this._workspaceRoot) {
              const file = part['file'] as Record<string, unknown> | undefined;
              if (file) {
                const name = (file['name'] as string | undefined) ?? 'attachment';
                const bytesB64 = file['bytes'] as string | undefined;
                if (bytesB64) {
                  try {
                    const buf = Buffer.from(bytesB64, 'base64');
                    steerAttRefs.push(saveAttachment(this._workspaceRoot, name, buf, taskId));
                  } catch (err) {
                    this._log(`WS steer failed to save attachment "${name}": ${err}`);
                  }
                } else if (typeof file['uri'] === 'string') {
                  steerAttRefs.push(file['uri'] as string);
                }
              }
            }
          }
        }
        if (!steerText && steerTextParts.length > 0) { steerText = steerTextParts.join(' '); }
        steerText = steerText.replace(/\r\n|\r|\n/g, ' ').trim();
        if (steerAttRefs.length > 0) {
          steerText = (steerText + ' ' + steerAttRefs.map(p => `[attachment: ${p}]`).join(' ')).trim();
        }
        if (!steerText) { return; }
        this._log(`WS steer received: "${steerText}"${steerAttRefs.length > 0 ? ` (+${steerAttRefs.length} attachment(s))` : ''}`);
        // At-least-once (mirror the user_message path below): mark the delivery
        // seen only AFTER the steer is durably handled — mid-turn injection or a
        // successful TODO append. On failure we leave it unseen so the server's
        // reconnect replay re-delivers it instead of silently dropping it.
        // Office 1.x+ names the feed row to stamp delivered. onDelivered fires when
        // the steer is handed over: fed into the running turn (claude-tui, persistent
        // claude-cli / copilot-cli, copilot-sdk, opencode-sdk, grok-tui), when the
        // steered ACP turn completes (grok / opencode ACP), or — for providers that
        // only take steers at the next turn boundary (one-shot claude-cli,
        // copilot-cli, …) — when it is queued for that boundary, i.e. "delivered to
        // its queue", not yet read by the model. Absent on older offices → no ack.
        const messageId = typeof meta['messageId'] === 'string' && meta['messageId'] ? meta['messageId'] as string : undefined;
        this._onSteer?.(steerText, () => {
          if (taskId) { this._markSeenDelivery(taskId); }
          if (messageId) { this.sendSteerAck(messageId); }
        }, taskId, messageId);
        return;
      }

      if (meta['event'] !== 'user_message') { return; }
      // The DB task id (distinct from the random A2A delivery id `taskId`). Used to
      // ACK arrival back to the office so it stops re-delivering and un-fades the
      // task. Absent on very old server frames — then we simply can't ack.
      const dbTaskId = typeof meta['taskId'] === 'string' ? meta['taskId'] as string : undefined;
      const taskObj = meta['task'] as Record<string, unknown> | undefined;
      let taskText = typeof taskObj?.['text'] === 'string' ? taskObj['text'] : '';

      // Handle A2A parts — extract text parts and save file parts as attachments.
      // ADOPT the server's DB task id when the frame carries one: the office has
      // ALREADY created a durable Task row (A2A / scheduled / human post) and
      // pushed us its id. If we mint our own id here, we work the task under a
      // DIFFERENT id, the server's row is never claimed (stuck 'pending') and our
      // completion creates a SECOND row — the duplicate "Task assigned" pair the
      // office shows. Reusing dbTaskId makes our TODO task == the server's task,
      // so task_start/done update that one row. Only mint an id when the frame has
      // none (older server). Attachments still share this id as their prefix.
      const wsTaskId = (dbTaskId && isValidTaskId(dbTaskId)) ? dbTaskId : shortId();
      const rawParts = meta['parts'] as Array<Record<string, unknown>> | undefined;
      const textParts: string[] = [];
      const attRefs: string[] = [];
      if (rawParts) {
        for (const part of rawParts) {
          if (part['kind'] === 'text') {
            const t = (part['text'] as string | undefined) ?? '';
            if (t) { textParts.push(t); }
          } else if (part['kind'] === 'file' && this._workspaceRoot) {
            const file = part['file'] as Record<string, unknown> | undefined;
            if (file) {
              const name = (file['name'] as string | undefined) ?? 'attachment';
              const bytesB64 = file['bytes'] as string | undefined;
              if (bytesB64) {
                const buf = Buffer.from(bytesB64, 'base64');
                const rel = saveAttachment(this._workspaceRoot, name, buf, wsTaskId);
                attRefs.push(rel);
              } else if (typeof file['uri'] === 'string') {
                attRefs.push(file['uri'] as string);
              }
            }
          }
        }
      }

      // Use parts text only as fallback when task.text is absent
      if (!taskText && textParts.length > 0) { taskText = textParts.join(' '); }
      if (!taskText) { return; }
      // Collapse newlines so the entire message becomes a single TODO.md line
      taskText = taskText.replace(/\r\n|\r|\n/g, ' ').trim();
      // One TODO.md line per office task, capped (1.10.16): a 25 KB line is read by
      // the agent every turn; the office keeps the whole message.
      const lineText = capOfficeText(taskText);
      const fullText = attRefs.length > 0
        ? lineText + ' ' + attRefs.map(p => `[attachment: ${p}]`).join(' ')
        : lineText;

      const shownTask = redactSecrets(taskText);
      this._log(`WS task received: "${shownTask.slice(0, 300)}${shownTask.length > 300 ? '…' : ''}"${attRefs.length > 0 ? ` (+${attRefs.length} attachment(s))` : ''}`);

      // Divert ONLY exact known control commands (/restart, /clear, /retry, …).
      // Any other slash-prefixed text ("/login is broken", "/etc/nginx ...") is
      // an ordinary task and must still be queued — never silently discarded.
      if (isKnownSlashCommand(fullText)) {
        if (taskId) { this._markSeenDelivery(taskId); }
        if (dbTaskId) { this._sendTaskAck(dbTaskId); }
        this._onCommand?.(fullText);
        return;
      }

      if (!this._todoPath) { this._log('WS failed to append task to TODO.md: todoPath is empty'); return; }
      // LoopControl.enqueue body (core/loopControl.ts TaskEnqueuer): append the
      // task immediately so the loop can pick it up now — idempotently by id, and
      // WITHOUT acking — register it with the verify poller and wake the loop. A
      // grok-acp turn may clobber this line; the verifier repairs the clobber on
      // its next tick and only sends task_ack (via _sendTaskAck) once the line is
      // DURABLY present. Until then the office's 45s redelivery sweep stays armed
      // as a backstop, so a CLI crash before the line is durable still gets the
      // task re-pushed.
      // PR mode (docs: pixel-office REMOTE-PR-WORKFLOW.md 5.1): an office task may
      // carry `metadata.git`. Validated strictly here; an invalid spec is still
      // enqueued (marked invalid) so the loop reports it as failed with prError
      // instead of silently working outside PR mode.
      let git: StoredGitSpec | undefined;
      if (meta['git'] !== undefined && meta['git'] !== null) {
        const parsed = parseGitSpec(meta['git']);
        git = parsed.spec ?? { invalid: parsed.error ?? 'invalid git spec' };
        this._log(parsed.spec
          ? `WS task carries a git spec: ${parsed.spec.repo} base=${parsed.spec.base}${parsed.spec.prNumber ? ` pr=#${parsed.spec.prNumber}` : ''}`
          : `WS task git spec rejected: ${parsed.error}`);
      }
      this._queue().enqueue(fullText, { id: wsTaskId, source: 'office', dbTaskId, ...(git ? { git } : {}) })
        .then(() => {
          // At-least-once: only record the delivery as seen AFTER the durable
          // TODO append succeeds. On failure we leave it unseen so the server's
          // reconnect replay re-delivers it instead of dropping it.
          if (taskId) { this._markSeenDelivery(taskId); }
        })
        .catch(err => { this._log(`WS failed to append task to TODO.md: ${err}`); });
    }

    } catch (err) {
      // A bad frame must never take down the socket/process — see the try above.
      this._log(`WS frame dispatch failed (type=${msgType ?? 'unknown'}): ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    }
  }

  /** Handle a file-browser request from the server (originated by the browser UI). */
  private _handleFbRequest(requestId: string, action: string, relPath: string, content?: string, newPath?: string, query?: string): void {
    handleFbRequest({
      root: this._workspaceRoot ?? null,
      enabled: this._fileBrowserEnabled,
      requestId,
      action,
      relPath,
      content,
      newPath,
      query,
      sendFrame: (frame) => { this.sendFrame(frame); },
      log: (m) => this._log(m),
    });
  }

  /** Handle a git-panel request from the server (originated by the browser UI). */
  private _handleGitRequest(
    requestId: string,
    action: string,
    filePath?: string,
    staged?: boolean,
    message?: string,
    branch?: string,
    hash?: string,
  ): void {
    handleGitRequest({
      root: this._workspaceRoot ?? null,
      enabled: this._gitEnabled,
      requestId,
      action,
      filePath,
      staged,
      message,
      branch,
      hash,
      sendFrame: (frame) => { this.sendFrame(frame); },
      log: (m) => this._log(m),
    });
  }

  /** Update the VNC password used for incoming vnc_session requests. */
  setVncPassword(password?: string): void {
    this._vncManager.setPassword(password);
  }

  setGitEnabled(enabled: boolean): void {
    this._gitEnabled = enabled;
  }

  setFileBrowserEnabled(enabled: boolean): void {
    this._fileBrowserEnabled = enabled;
  }

  setVncEnabled(enabled: boolean): void {
    this._vncManager.setEnabled(enabled);
  }

  setRdpEnabled(enabled: boolean): void {
    this._rdpManager.setEnabled(enabled);
  }

  setRdpSettings(s: { host?: string; port?: number; username?: string; password?: string; domain?: string; guacWsUrl?: string }): void {
    this._rdpManager.setSettings(s);
  }

  /**
   * Send a JSON payload to the server over the WebSocket connection.
   * Queues the frame if not yet connected — always returns true (accepted).
   */
  private static readonly MAX_PENDING_FRAMES = 200;

  sendFrame(payload: unknown): boolean {
    if (!this._connected || !this._socket) {
      // Cap the queue to prevent unbounded growth during a long reconnect loop.
      if (this._pendingFrames.length >= WebSocketPoller.MAX_PENDING_FRAMES) {
        this._pendingFrames.shift(); // drop oldest frame
      }
      this._pendingFrames.push(payload);
      return true;  // accepted into queue
    }
    this._sendTextFrame(JSON.stringify(payload));
    return true;
  }

  /**
   * Confirm to the office that a pushed task ARRIVED in this agent's TODO queue.
   * Sent as an A2A statusUpdate (event=task_ack) so the server stamps delivered_at,
   * stops the redelivery sweep, and un-fades the task. Best-effort/idempotent.
   */
  private _sendTaskAck(dbTaskId: string): void {
    try {
      this._sendTextFrame(JSON.stringify({
        statusUpdate: {
          taskId:    dbTaskId,
          contextId: this.slug,
          status:    { state: 'TASK_STATE_WORKING' },
          metadata:  { event: 'task_ack', taskId: dbTaskId },
        },
      }));
    } catch { /* best-effort — the sweep will retry until an ack lands */ }
  }

  /** Send a masked WebSocket text frame. */
  private _sendTextFrame(text: string): void {
    if (!this._socket) { return; }

    const data = Buffer.from(text, 'utf8');
    const len = data.length;
    const mask = crypto.randomBytes(4);
    let header: Buffer;
    if (len <= 125) {
      header = Buffer.alloc(6);
      header[0] = 0x81;
      header[1] = len | 0x80;
      mask.copy(header, 2);
    } else if (len <= 65535) {
      header = Buffer.alloc(8);
      header[0] = 0x81;
      header[1] = 126 | 0x80;
      header.writeUInt16BE(len, 2);
      mask.copy(header, 4);
    } else {
      header = Buffer.alloc(14);
      header[0] = 0x81;
      header[1] = 127 | 0x80;
      header.writeBigUInt64BE(BigInt(len), 2);
      mask.copy(header, 10);
    }
    const masked = Buffer.from(data);
    for (let i = 0; i < masked.length; i++) { masked[i] ^= mask[i % 4]; }
    this._socket.write(Buffer.concat([header, masked]));
  }

  private _sendPong(payload: Buffer): void {
    if (!this._socket) { return; }
    const mask = crypto.randomBytes(4);
    const len = payload.length;
    const header = Buffer.alloc(2 + 4);
    header[0] = 0x8a; // FIN + pong opcode
    header[1] = (len & 0x7f) | 0x80; // masked, length (assumes len <= 125)
    mask.copy(header, 2);
    const maskedPayload = Buffer.from(payload);
    for (let i = 0; i < maskedPayload.length; i++) { maskedPayload[i] ^= mask[i % 4]; }
    this._socket.write(Buffer.concat([header, maskedPayload]));
  }

  /** Send a zero-payload Ping frame. Server's WS server replies with Pong. */
  private _sendPing(): void {
    if (!this._socket || !this._connected) { return; }
    try {
      // FIN + opcode 0x9 (ping), masked, zero-length payload
      const mask = crypto.randomBytes(4);
      this._socket.write(Buffer.from([0x89, 0x80, mask[0], mask[1], mask[2], mask[3]]));
    } catch { /* socket may be dead — close handler will reconnect */ }
  }

  /** Start the heartbeat. Cleared automatically on close/destroy/reconnect. */
  private _startHeartbeat(): void {
    this._stopHeartbeat();
    this._lastPongAt = Date.now();
    this._pingTimer = setInterval(() => {
      // If the server hasn't responded in PONG_GRACE_MS, the link is dead
      // even though TCP still thinks we're connected (proxy/NAT timeout).
      const silence = Date.now() - this._lastPongAt;
      if (silence > WebSocketPoller.PONG_GRACE_MS) {
        this._log(`WS heartbeat timeout (no pong for ${Math.round(silence/1000)}s) — forcing reconnect`);
        this._connected = false;
        this._scheduleReconnect();
        return;
      }
      this._writePresenceLock(); // refresh ts so the bridge sees a live owner
      this._sendPing();
    }, WebSocketPoller.PING_INTERVAL_MS);
  }

  private _stopHeartbeat(): void {
    if (this._pingTimer) { clearInterval(this._pingTimer); this._pingTimer = null; }
  }
}
