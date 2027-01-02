import * as http from 'http';
import * as https from 'https';
import * as fs from 'fs';
import * as crypto from 'crypto';
import * as path from 'path';
import * as readline from 'readline';
import { spawn } from 'child_process';
import { URL } from 'url';
import { Command } from 'commander';
import { loadSettingsForRoot, mergeSettingsForRoot, whitelistRemoteSettingsUpdate, remoteMcpUpdateHint, officeDisabledByEnv, NO_OFFICE_ENV } from '../core/settingsLoader';
import { matchAgentRemovedFrame, REMOVED_TOOL_ERROR, type AgentRemovedInfo } from '../core/agentRemoved';
import { markUserStopped } from '../core/stopMarker';
import { resolveConfiguredModel } from '../core/modelInfo';
import { OfficeSocket } from '../officeSocket';
import { foreignLoopOwner, readPresenceLock } from '../presenceGuard';
import { handleFbRequest } from '../fileBrowser';
import { handleGitRequest } from '../git/gitRequest';
import { VncSessionManager } from '../vnc/manager';
import { RdpSessionManager } from '../rdp/manager';
import { applyPushedMcp, readMcpUpdateFrame } from '../core/pushedMcp';
import { mcpCredRefsMeta, type CredOffer } from '../core/mcpCredRefs';
import { clearSessionBridgeMarker, isAttachedRoot, isLoopProcess, loopOwnsConnectionNotice, writeSessionBridgeMarker } from '../core/attachedFolder';
import { applyRemoteSkillFrame, dispatchSkillUpdateLogs, quietSkillReportLog, skillFrameVersion, skillSyncHelloVersion, skillUnchangedAck } from '../core/projectSkills';
import { applySkillsToSoul } from '../connect';
import { ConfigManager } from '../configManager';
import { CONSENT_KEYS, consentIgnored, consentSince, WAKE_HEADER } from '../core/localConsent';
import { CLI_VERSION } from '../version';
import { machineIdentity } from '../machineIdentity';
import { buildNotificationEvent } from '../core/liveNarration';
import { ProviderLoginClient } from '../core/providerLogin';
import { extractClaudeUsage, type ClaudeUsagePayload } from '../core/claudeUsage';
import { redactSecrets, redactDeep, redactUrl, redactThenTruncate } from '../core/redactSecrets';
import { GraphStore, GraphInvariantError, NODE_TYPES, EDGE_TYPES } from '../graphStore';
import { fmtNode, renderNeighbors, renderMap, renderSearch, renderToc } from '../graphRender';
import { createOperateStatusController, classifyHook } from '../core/operateStatus';
import { newestGrokSessionDir } from '../providers/grok/sessions';
import { parseGrokEventLine, classifyGrokActivity, grokEventToHook, isOfficeMcpToolName, grokAssistantText } from '../core/grokEvents';
import { childProcessEnv } from '../core/childEnv';
import { applyTelemetryEnv } from '../core/providerTelemetry';
import { pruneAllHookEvents, rebasePrunedOffset } from '../core/hookEventsPrune';

/**
 * `autodev mcp-operate` — run a local stdio MCP server that lets a pure MCP
 * client (Claude Desktop/Code, etc.) operate a pixel-office character with NO
 * autodev loop. It is a transparent JSON-RPC bridge: the client speaks the MCP
 * stdio transport (newline-delimited JSON on stdin/stdout); each request is
 * forwarded to the pixel-office operator MCP (`…/api/office-mcp`) authenticated
 * with the character's api_key, and the response is written back.
 *
 * Why stdio (vs adding the remote HTTP MCP directly): the client adds it with a
 * single command — no remote-server approval friction, and the key/url stay in
 * autodev config instead of being pasted into the client.
 *
 *   claude mcp add pixel-office-<agent-slug> -- autodev mcp-operate --key <api_key> --url <…/api/office-mcp>
 *   # or, inside a bound workspace, just:  autodev mcp-operate
 *
 * Name each server pixel-office-<agent-slug> (not a bare "pixel-office"): one MCP
 * client / Claude session can then operate SEVERAL office characters at once, each
 * under its own server name, instead of every agent colliding on one shared name.
 */

/** Derive the operator-MCP URL from a bound workspace's serverBaseUrl. */
function officeMcpUrl(serverBaseUrl: string | undefined): string {
  try {
    const u = new URL(serverBaseUrl || '');
    // serverBaseUrl is derived from wsUrl (wss://host/ws) — normalise to the
    // HTTP origin; the MCP endpoint lives at <origin>/api/office-mcp.
    const proto = u.protocol === 'ws:' ? 'http:' : u.protocol === 'wss:' ? 'https:' : u.protocol;
    return `${proto}//${u.host}/api/office-mcp`;
  } catch {
    return '';
  }
}

/** Derive the presence WebSocket URL (…/ws) from the operator-MCP endpoint. */
export function officeWsUrl(endpoint: string): string {
  try {
    const u = new URL(endpoint);
    const proto = u.protocol === 'http:' ? 'ws:' : u.protocol === 'https:' ? 'wss:' : u.protocol;
    return `${proto}//${u.host}/ws`;
  } catch {
    return '';
  }
}

/** Turn a server WS push into a one-line human notice, or null to ignore it. */
export function describePush(msg: Record<string, unknown>): string | null {
  const type = msg['type'];
  if (type === 'new_task') {
    const task = (msg['data'] as { task?: { title?: string } } | undefined)?.task;
    return task?.title ? `New task: ${task.title}` : 'New task assigned.';
  }
  // Office-feed events fanned out to connected agents (chat, status,
  // celebrations, joins…): { type:'office_event', event, fromName, text }. The
  // feed text is already self-contained (usually names the actor), so surface it
  // as-is rather than double-prefixing.
  if (type === 'office_event') {
    const text = (msg['text'] as string) || '';
    const from = (msg['fromName'] as string) || (msg['from'] as string) || 'a teammate';
    return text || `${from} posted an office update`;
  }
  // Tool-activity (hook) events from teammates: { type:'hook_event', agentName, toolName, eventName }.
  if (type === 'hook_event') {
    const data = (msg['data'] as Record<string, unknown> | undefined) ?? msg;
    const who = (data['agentName'] as string) || (msg['agentName'] as string) || 'a teammate';
    const tool = (data['toolName'] as string) || (msg['toolName'] as string) || '';
    const ev = (data['eventType'] as string) || (msg['eventName'] as string) || 'activity';
    return `🔧 ${who}: ${tool || ev}`;
  }
  // A2A task/message push frame: { task: { metadata: { task: { text }, event } } }
  const task = msg['task'] as { metadata?: { task?: { text?: string }; event?: string } } | undefined;
  if (task?.metadata) {
    const text = task.metadata.task?.text;
    return text ? `New message: ${text}` : 'You have a new message.';
  }
  return null;
}

/**
 * MCP protocol revision with background tasks. A client that speaks it (Claude Code)
 * gets the office's own wait_for_events: the call returns at once, the client polls it
 * in the background, and a message starts a turn even in an idle session.
 */
const MODERN_PROTOCOL = '2026-07-28';

/** Does this request come from a client on MODERN_PROTOCOL? It says so on every request. */
export function isModernRequest(params: unknown): boolean {
  const meta = (params as { _meta?: Record<string, unknown> } | undefined)?._meta;
  return meta?.['io.modelcontextprotocol/protocolVersion'] === MODERN_PROTOCOL;
}

/** Can its call be answered with a background task? */
export function canRunAsTask(params: unknown): boolean {
  const meta = (params as { _meta?: Record<string, unknown> } | undefined)?._meta;
  const caps = meta?.['io.modelcontextprotocol/clientCapabilities'] as { extensions?: Record<string, unknown> } | undefined;
  return !!caps?.extensions?.['io.modelcontextprotocol/tasks'];
}

/**
 * Tool arguments that are STORED RAW on purpose. Redacting them corrupts the
 * credential the tool just reported saving:
 *   - `vault_set.value` / `secret_set.value` — encrypted into the office vault
 *   - `set_mcp_servers` `env` / `args` / `headers` / `url` — written onto the teammate
 *   - `write_file.content` — written to disk as the file body
 * Every other string (task output, chat messages, narration, choice text) is
 * still redacted. The bearer api key travels as a header, not in this body.
 */
const RAW_ARGUMENT_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  vault_set: new Set(['value']),
  secret_set: new Set(['value']),
  write_file: new Set(['content']),
  set_mcp_servers: new Set(['env', 'args', 'headers', 'url']),
};

function rpcToolName(body: unknown): string | null {
  if (!body || typeof body !== 'object') { return null; }
  const rec = body as Record<string, unknown>;
  if (rec['method'] !== 'tools/call') { return null; }
  const params = rec['params'];
  if (!params || typeof params !== 'object') { return null; }
  const name = (params as Record<string, unknown>)['name'];
  return typeof name === 'string' ? name : null;
}

/** Structural copy that does not run `redactSecrets` (secret-carrying args). */
function copyRaw(value: unknown): unknown {
  if (Array.isArray(value)) { return value.map((v) => copyRaw(v)); }
  if (value && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) { return value; }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) { out[k] = copyRaw(v); }
    return out;
  }
  return value;
}

function redactOfficeValue(value: unknown, rawKeys: ReadonlySet<string> | undefined, inArgs: boolean): unknown {
  if (typeof value === 'string') { return redactSecrets(value); }
  if (Array.isArray(value)) { return value.map((v) => redactOfficeValue(v, rawKeys, inArgs)); }
  if (value && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) { return redactDeep(value); }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const nextInArgs = inArgs || k === 'arguments';
      if (nextInArgs && rawKeys && rawKeys.has(k)) { out[k] = copyRaw(v); continue; }
      // set_mcp_servers also accepts `servers` as a JSON string; keep it byte-for-byte.
      if (nextInArgs && k === 'servers' && typeof v === 'string' && rawKeys === RAW_ARGUMENT_KEYS['set_mcp_servers']) { out[k] = v; continue; }
      out[k] = redactOfficeValue(v, rawKeys, nextInArgs);
    }
    return out;
  }
  return value;
}

/**
 * Office-bound JSON-RPC body. Prose the office stores and shows (task output,
 * messages, narration, choice text) is passed through `redactSecrets`. Keys,
 * ids and non-secret strings stay. Arguments that ARE the secret
 * (`vault_set.value`, `secret_set.value`, MCP server env/args/headers/url,
 * `write_file.content`) are copied unchanged — redacting them stores
 * `gh_REDACTED` or `***@` and the tool still reports success.
 */
export function redactOfficeRpc<T>(body: T): T {
  return redactOfficeValue(body, RAW_ARGUMENT_KEYS[rpcToolName(body) ?? ''], false) as T;
}

/** POST a JSON-RPC message to the remote operator MCP; resolve its JSON reply. */
export function proxy(endpoint: string, key: string, body: unknown, extraHeaders: Record<string, string> = {}): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const u = new URL(endpoint);
    const lib = u.protocol === 'https:' ? https : http;
    const data = Buffer.from(JSON.stringify(redactOfficeRpc(body)), 'utf8');
    const req = lib.request(u, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Authorization': `Bearer ${key}`,
        'Content-Length': data.length,
        ...extraHeaders,
      },
    }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        // A notification (204/202, no body) has nothing to forward.
        if (!d.trim()) { resolve({}); return; }
        try { resolve(JSON.parse(d) as Record<string, unknown>); }
        catch (e) { reject(e); }
      });
    });
    // Without a timeout, an office that accepts the connection but never
    // responds would leave this promise pending forever — the bridge's
    // inflight counter never returns to 0 and the process can't exit.
    req.setTimeout(120_000, () => req.destroy(new Error('proxy request timed out after 120s')));
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

export function mcpOperateCommand(program: Command): void {
  program
    .command('mcp-operate [path]')
    .description('Run an MCP server that operates a pixel-office agent (bridges to …/api/office-mcp). Adds two bridge-synthesized tools on top of the office tools: wait_for_events (block on live office activity) and ask_user (ask the user a decision / multi-step wizard and BLOCK for their answer). Speaks stdio by default; add --http-port to run a PERSISTENT streamable-HTTP sidecar an opencode `type: remote` MCP can attach to. Add stdio with: claude mcp add pixel-office-<agent-slug> -- autodev mcp-operate --key <api_key> --url <url> (per-agent name lets one client run several characters at once). All outbound agent content (hook events, tool output, assistant narration, task results / A2A replies) is secret-redacted before it leaves the machine.')
    .option('--url <url>', 'Operator MCP URL (…/api/office-mcp). Default: derived from the workspace binding.')
    .option('--key <apiKey>', 'The character api_key (Bearer). Default: the workspace serverApiKey.')
    .option('--http-port <port>', 'Run a persistent MCP-over-HTTP (Streamable HTTP) server on this port instead of stdio. Point an opencode `type: remote` MCP at http://<host>:<port>/mcp.', (v) => parseInt(v, 10))
    .option('--http-host <host>', 'Bind address for --http-port (default 127.0.0.1).')
    .option('--no-worker', 'Never run the separate headless claude for office tasks, whatever `autodev config set officeWorker` said. It is off unless you turned it on.')
    .option('--no-socket', 'Do not open the presence WebSocket (stay on poll-based presence only).')
    .option('--file-browser', 'Serve the office file browser for this MCP-only agent (read/write files in the workspace over the office file browser).')
    .option('--git', 'Serve the office git panel for this MCP-only agent (status/diff/stage/commit/branch in the workspace over the office git panel).')
    .option('--vnc', 'Serve office VNC remote-desktop sessions for this MCP-only agent (input forwarding + framebuffer streaming).')
    .option('--rdp', 'Serve office RDP remote-desktop sessions for this MCP-only agent (input forwarding + framebuffer streaming).')
    .option('--mcp-update', 'Honor mcp_update frames: sync remote-supplied MCP config into the workspace (relaunch to pick up spawn changes).')
    .option('--skill-update', 'Honor skill_update frames: write the assigned skills and report what loaded (no relaunch).')
    .action(async (workspacePath: string | undefined, opts: { url?: string; key?: string; socket?: boolean; worker?: boolean; fileBrowser?: boolean; git?: boolean; vnc?: boolean; rdp?: boolean; mcpUpdate?: boolean; skillUpdate?: boolean; httpPort?: number; httpHost?: string }) => {
      const cwd = workspacePath ? path.resolve(workspacePath) : process.cwd();
      // `harness serve --no-office` runs (and their provider children) must not
      // reach the office with the agent key, even when the workspace is bound.
      if (officeDisabledByEnv()) {
        process.stderr.write(`autodev mcp-operate: the office is disabled for this run (${NO_OFFICE_ENV}=1, \`harness serve --no-office\`).\n`);
        process.exit(1);
        return;
      }
      let settings = loadSettingsForRoot(cwd);
      const endpoint = opts.url || officeMcpUrl(settings.serverBaseUrl);
      const key = opts.key || settings.serverApiKey || '';
      // Feature gates: serve a capability when explicitly requested via flag OR
      // when the bound workspace has it enabled (same flags a loop agent honours
      // via settings). Mutable so a live mcp_update can refresh them from disk.
      let fileBrowserEnabled = opts.fileBrowser === true || settings.enableFileBrowser === true;
      let gitEnabled         = opts.git === true         || settings.gitEnabled === true;
      let vncEnabled         = opts.vnc === true         || settings.vncEnabled === true;
      let rdpEnabled         = opts.rdp === true         || settings.rdpEnabled === true;
      let mcpUpdateEnabled   = opts.mcpUpdate === true   || settings.mcpUpdateEnabled === true;
      let skillUpdateEnabled = opts.skillUpdate === true || settings.skillUpdateEnabled === true;

      if (!endpoint || !key) {
        process.stderr.write('autodev mcp-operate: need --url and --key (or run inside a workspace bound to an office).\n');
        process.exit(1);
        return;
      }
      // Everything below goes to stdout as MCP frames — keep it clean; log to stderr.
      process.stderr.write(`autodev mcp-operate → ${redactUrl(endpoint)}\n`);
      // Cap hooks-events*.jsonl (workspace + ~/.autodev) — core/hookEventsPrune.
      for (const r of pruneAllHookEvents([cwd])) {
        if (r.result === 'pruned') { process.stderr.write(`autodev mcp-operate: pruned ${r.file} (${r.before} → ${r.after} bytes)\n`); }
      }

      const send = (msg: unknown): void => { process.stdout.write(JSON.stringify(msg) + '\n'); };
      const rl = readline.createInterface({ input: process.stdin, terminal: false });

      // ── Real-time event stream over the presence socket ──────────────────────
      // The socket receives office activity live; buffer it here and expose a
      // `wait_for_events` tool that blocks until something arrives (or a timeout).
      // A driven agent loops on it to react in real time — through the tool
      // channel, since MCP clients don't surface server notifications into the
      // model's context.
      const EVENT_CAP = 200;
      const eventQueue: string[] = [];
      let eventWaiter: (() => void) | null = null;
      const pushEvent = (line: string): void => {
        eventQueue.push(line);
        if (eventQueue.length > EVENT_CAP) { eventQueue.splice(0, eventQueue.length - EVENT_CAP); }
        if (eventWaiter) { const w = eventWaiter; eventWaiter = null; w(); }
      };
      const waitForEvent = (ms: number): Promise<void> => new Promise((resolve) => {
        const timer = setTimeout(() => { eventWaiter = null; resolve(); }, ms);
        eventWaiter = () => { clearTimeout(timer); resolve(); };
      });
      const WAIT_TOOL = {
        name: 'wait_for_events',
        description: "Block until new office activity arrives over the live socket (or a timeout), then return it. Teammates' messages, status changes, task assignments and tool activity stream in as they happen — call this in a loop to react in real time. Returns any buffered events immediately.",
        inputSchema: { type: 'object', properties: { timeout_seconds: { type: 'integer', description: 'Max seconds to wait for the next event (default 25, max 55).' } }, required: [] as string[] },
      };

      // ── Blocking user-decision tool (ask_user) ───────────────────────────────
      // Ask the user to make a real decision — a single question OR a multi-step
      // wizard — and BLOCK until they answer in the pixel-office chat, then return
      // their answer so the model continues. Bridge-synthesized like WAIT_TOOL, so
      // it reaches every provider (claude/opencode/grok/copilot) uniformly. The
      // office holds the request state; this tool just creates it and polls.
      const ASK_USER_TOOL = {
        name: 'ask_user',
        description: "Ask the user to make a decision and BLOCK for their answer. Use for genuine either/or choices the user must make. Provide clear options; set allow_other to let them type a custom answer; use steps for a multi-step wizard. Single question: pass { question, options, allow_other?, multi_select? }. Wizard: pass { title?, steps: [{ question, options, allow_other?, multi_select? }] }. Each option is a string OR an object { label, description }. IMPORTANT: if the call returns 'Still waiting...', call ask_user AGAIN with the SAME { request_id } it gives you (do NOT create a new question) — keep re-calling until you get the user's answer.",
        inputSchema: {
          type: 'object',
          properties: {
            question:     { type: 'string',  description: 'The decision to ask (single-question form).' },
            options:      { type: 'array',   description: 'Choices for the single question — strings, or { label, description } objects.', items: {} },
            allow_other:  { type: 'boolean', description: 'Let the user type a custom free-text answer in addition to the listed options.' },
            multi_select: { type: 'boolean', description: 'Let the user pick more than one option.' },
            title:        { type: 'string',  description: 'Optional title shown above a multi-step wizard.' },
            steps:        { type: 'array',   description: 'Wizard steps (multi-step form) — each { question, options, allow_other?, multi_select? }.', items: { type: 'object' } },
            request_id:   { type: 'string',  description: 'Resume waiting for an EXISTING request (do NOT create a new one). Pass the id from a prior "Still waiting" ask_user result to keep polling until the user answers.' },
},
          required: [] as string[],
        },
      };

      // ── Project graph (durable, shared, cross-session memory) ────────────────
      // A typed knowledge/work graph persisted under `<workspace>/.autodev/graph/`.
      // DISTINCT from prose memory: structured, sourced, versioned facts that many
      // agents read and write across sessions. The graph tools below are
      // bridge-synthesized (handled locally, never proxied to the office) so they
      // reach every provider uniformly — like wait_for_events / ask_user.
      const graphRunId = `run-${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14)}-${crypto.randomBytes(2).toString('hex')}`;
      // agent_id provenance on every graph write. Prefer the office agent slug so
      // writes are attributed to the actual agent, not the workspace folder. When
      // the workspace is bound the slug is known synchronously (settings.webhookSlug);
      // for a raw --key/--url sidecar it's resolved from `whoami` a moment later
      // (resolveSlug() updates this object, which GraphStore reads at write time).
      // Falls back to the workspace dir name when neither is available — works both ways.
      const graphIdentity = {
        agentId: String(
          (settings.webhookSlug || '').trim()
          || (settings as { agentName?: string; characterName?: string; name?: string }).agentName
          || (settings as { characterName?: string }).characterName
          || (settings as { name?: string }).name
          || path.basename(cwd) || 'agent',
        ),
        runId: graphRunId,
      };
      const graph = new GraphStore(cwd, graphIdentity);
      const GRAPH_TOOLS = [
        {
          name: 'graph_add_node',
          description: `Write a typed fact to the durable PROJECT GRAPH (\`.autodev/graph/\`, shared across agents and sessions — the graph persists after your context is gone). This is NOT prose memory; it is a structured, sourced, versioned graph. Node types: ${NODE_TYPES.join(' | ')}. Provenance (your run + agent id) is attached automatically. INVARIANTS enforced: a 'claim' needs source:"file:line"/url/source-node-id OR inference:true; an 'artifact' needs version; an 'evaluation' needs rubric. Entities dedupe by name (idempotent — re-adding merges aliases). SHOULD pass a one-line \`summary\` on substantial nodes (entity/decision/question/artifact/agent_run) — it powers navigation, ranking and the cold-start map. Returns the node id to link with graph_add_edge.`,
          inputSchema: { type: 'object', properties: {
            type: { type: 'string', description: `One of: ${NODE_TYPES.join(', ')}` },
            name: { type: 'string', description: 'Short label / surface form of the fact.' },
            id: { type: 'string', description: 'Pin an id to upsert an existing node (optional; entities auto-dedupe by name).' },
            body: { type: 'string', description: 'Fuller detail (optional).' },
            summary: { type: 'string', description: 'One-line gist for navigation (recommended on substantial entity/decision/question/artifact/agent_run nodes). Used in ranking and as the node\'s shown gist; interior nodes without one get a deterministic structural rollup.' },
            source: { type: 'string', description: 'Where the fact came from: a file:line, url, or a source-node id. Required for claims unless inference:true.' },
            inference: { type: 'boolean', description: 'Set true for a claim that is your reasoning, not a cited source.' },
            version: { type: 'string', description: 'For artifacts: the version/commit/semver this node describes.' },
            rubric: { type: 'string', description: 'For evaluations: the criteria judged against.' },
            aliases: { type: 'array', description: 'Other names for this entity.', items: { type: 'string' } },
            props: { type: 'object', description: 'Arbitrary structured attributes. `area:"<tag>"` groups the node under an auto-created area entity (reserved `area:"core"` also pins it); a `file:line` source auto-scaffolds a dir→file→fact parent_of spine.' },
            pinned: { type: 'boolean', description: 'Pin as project "core" (invariants / working agreement): graph_map and graph_neighbors ALWAYS prepend pinned nodes within budget.' },
          }, required: ['type', 'name'] as string[] },
        },
        {
          name: 'graph_add_edge',
          description: `Link two project-graph nodes with a typed, optionally-sourced edge. Edge types: ${EDGE_TYPES.join(' | ')}. Pass the from/to node ids returned by graph_add_node or graph_query.`,
          inputSchema: { type: 'object', properties: {
            type: { type: 'string', description: `One of: ${EDGE_TYPES.join(', ')}` },
            from: { type: 'string', description: 'Source node id.' },
            to: { type: 'string', description: 'Target node id.' },
            source: { type: 'string', description: 'Evidence for this relationship (optional).' },
            props: { type: 'object' },
          }, required: ['type', 'from', 'to'] as string[] },
        },
        {
          name: 'graph_query',
          description: 'Search the project graph by type and/or free text. RELEVANCE-RANKED (vectorless TF·IDF over name/summary/aliases/body, lifted by recency + connectivity) — a multi-word intent uses OR-semantics so a near-miss no longer returns empty, and the most relevant node outranks the merely-most-recent. Exact-substring matches are always included. Long bodies are truncated explicitly. Superseded nodes hidden unless include_superseded.',
          inputSchema: { type: 'object', properties: {
            type: { type: 'string', description: 'Filter by node type.' },
            text: { type: 'string', description: 'Free-text intent; tokenized, OR-matched and ranked over name/summary/aliases/body.' },
            id: { type: 'string', description: 'Fetch one node by id.' },
            mode: { type: 'string', enum: ['relevance', 'recent'], description: "Ranking: 'relevance' (default) or 'recent' (pure recency)." },
            include_superseded: { type: 'boolean' },
            limit: { type: 'integer', description: 'Max results (default 30, max 200).' },
          }, required: [] as string[] },
        },
        {
          name: 'graph_map',
          description: "COLD-START anchor index — call this FIRST when you don't yet have a node id/name. Ranks the graph's connectivity hubs by degree and bundles the open questions, freshest decisions, and live contradictions, each with a one-line summary. This is the \"where do I start\" entry point; then expand a hub with graph_neighbors or dig an intent with graph_search.",
          inputSchema: { type: 'object', properties: {
            depth: { type: 'integer', description: 'Reserved for hierarchical expansion (currently depth 0: the hub index).' },
            focus_type: { type: 'string', description: 'Restrict hubs to one node type (e.g. entity, decision).' },
            max_children: { type: 'integer', description: 'Cap per section (default 10, max 50).' },
          }, required: [] as string[] },
        },
        {
          name: 'graph_search',
          description: 'REASONING-BASED, best-first, CITABLE retrieval (vectorless — you are the reasoner). Seeds with a relevance-ranked query on your intent, then best-first expands a relevance-priority frontier (preferring strong provenance edges: supports/derived_from/produced/evaluates/depends_on/parent_of over relates_to/mentions), scoring newly-found nodes against the intent, up to node_budget. Returns a ranked bundle: each row cites [id] with a one-line WHY (matched terms + the edge-path from its seed) plus contradiction/inference flags. Read the ~12 summaries and reason over them.',
          inputSchema: { type: 'object', properties: {
            intent: { type: 'string', description: 'What you are looking for, in words.' },
            node_budget: { type: 'integer', description: 'Max nodes in the bundle (default 12, max 60).' },
            hops: { type: 'integer', description: 'Max expansion depth from a seed (default 2, max 4).' },
          }, required: ['intent'] as string[] },
        },
        {
          name: 'graph_neighbors',
          description: "Build task context FROM the graph (not a dump): resolve a node/entity by id or name, expand 1-3 hops over allowed edge types, and return a small, citable subgraph ranked by hop-proximity and recency, filled to a token budget (never silently clipped). Contradictions and unverified inferences are surfaced inline. Call this at the START of a task to recall what the swarm already knows before acting.",
          inputSchema: { type: 'object', properties: {
            id: { type: 'string', description: 'Center node id (or use name).' },
            name: { type: 'string', description: 'Center node by name/alias (resolved to the node).' },
            hops: { type: 'integer', description: 'Expansion depth 1-3 (default 1).' },
            edge_types: { type: 'array', description: 'Restrict traversal to these edge types.', items: { type: 'string' } },
            limit: { type: 'integer', description: 'Max edges to traverse (default 40).' },
            token_budget: { type: 'integer', description: 'Approx token budget for the rendered subgraph (default 1500). Nodes are ranked center→pinned→proximity→recency and filled to budget; over budget DEGRADES in tiers (body→name-only, then a branch collapses to its rollup summary), the rest reported as "…N more … omitted", never silently dropped. Pinned "core" nodes are always prepended.' },
            include_conflicts: { type: 'boolean', description: 'Always traverse contradicts edges so conflicting claims stay visible even under an edge_types filter (default true).' },
            summarize: { type: 'boolean', description: 'PageIndex "return the section summary": if a rollup (graph_rollup) exists for this centre, return that summary node instead of expanding the branch.' },
          }, required: [] as string[] },
        },
        {
          name: 'graph_toc',
          description: 'Navigable TABLE-OF-CONTENTS — a depth-bounded, summarized hierarchy of the graph (the PageIndex text-stripped overview → drill pattern). The spine is parent_of (roots = entities with no incoming parent_of, auto-built from file:line sources); where the spine is sparse it falls back to deterministic clustering (by props.area, else connected components). Each level shows the top nodes by degree and collapses the rest to "+K more". Pass root=<id> to expand one branch.',
          inputSchema: { type: 'object', properties: {
            root: { type: 'string', description: 'Expand this branch (a node id/name). Omit for the top-level TOC.' },
            depth: { type: 'integer', description: 'Levels to expand (default 2, max 6).' },
            focus_type: { type: 'string', description: 'Restrict shown children to one node type.' },
            max_children: { type: 'integer', description: 'Top-N children per level before "+K more" (default 8, max 50).' },
          }, required: [] as string[] },
        },
        {
          name: 'graph_rollup',
          description: 'Create/upsert a HIERARCHICAL ROLLUP for a cluster (a centre entity\'s parent_of descendants, else its N-hop neighbourhood): a deterministic-id summary node (id summary:<centre-key>, a note with props.rollup=true) linked derived_from→each member (members stay fully addressable). Re-running upserts the same node (concurrent-safe). Pass your own `summary`, or omit it for a deterministic no-LLM rollup. Then graph_neighbors summarize=true returns this summary instead of expanding the branch.',
          inputSchema: { type: 'object', properties: {
            id: { type: 'string', description: 'Centre node id (or use name).' },
            name: { type: 'string', description: 'Centre node by name/alias.' },
            hops: { type: 'integer', description: 'Neighbourhood radius when the centre has no parent_of descendants (default 1, max 3).' },
            summary: { type: 'string', description: 'Optional agent-authored rollup text (else a deterministic structural rollup is synthesized).' },
          }, required: [] as string[] },
        },
        {
          name: 'graph_pin',
          description: 'Pin (or unpin) a node as project "core" (invariants / working agreement). Pinned nodes are ALWAYS prepended within budget by graph_map and graph_neighbors.',
          inputSchema: { type: 'object', properties: {
            id: { type: 'string', description: 'Node id (or use name).' },
            name: { type: 'string', description: 'Node by name/alias.' },
            unpin: { type: 'boolean', description: 'Set true to remove the pin.' },
          }, required: [] as string[] },
        },
        {
          name: 'graph_supersede',
          description: "Version a fact instead of deleting it: create a replacement node, link it with a 'supersedes' edge, and flag the old node (which stays addressable). Use when a stored fact changed.",
          inputSchema: { type: 'object', properties: {
            old_id: { type: 'string', description: 'Id of the node being replaced.' },
            name: { type: 'string', description: 'Name of the replacement node.' },
            body: { type: 'string' }, source: { type: 'string' }, inference: { type: 'boolean' },
            version: { type: 'string' }, rubric: { type: 'string' }, props: { type: 'object' },
          }, required: ['old_id', 'name'] as string[] },
        },
        {
          name: 'graph_stats',
          description: 'Health of the project graph: node/edge counts by type, superseded count, isolated (unlinked) nodes, contradictions, open questions, and summary coverage (unsummarized / stale). Use to spot gaps worth filling.',
          inputSchema: { type: 'object', properties: {}, required: [] as string[] },
        },
      ];
      const graphToolNames = new Set(GRAPH_TOOLS.map((t) => t.name));

      const handleGraphTool = (name: string, a: Record<string, unknown>): string => {
        try {
          if (name === 'graph_add_node') {
            let props = (a.props && typeof a.props === 'object') ? { ...(a.props as Record<string, unknown>) } : undefined;
            if (a.pinned === true) { props = { ...(props || {}), pinned: true }; }
            const { node, created } = graph.addNode({
              type: String(a.type ?? ''), name: String(a.name ?? ''),
              id: a.id ? String(a.id) : undefined, body: a.body ? String(a.body) : undefined,
              summary: a.summary ? String(a.summary) : undefined,
              source: a.source ? String(a.source) : undefined,
              inference: a.inference === true || undefined,
              version: a.version ? String(a.version) : undefined,
              rubric: a.rubric ? String(a.rubric) : undefined,
              aliases: Array.isArray(a.aliases) ? (a.aliases as unknown[]).map(String) : undefined,
              props,
            });
            return `${created ? 'Created' : 'Updated'} node [${node.id}] ${node.type} "${node.name}". Link it with graph_add_edge.`;
          }
          if (name === 'graph_add_edge') {
            const e = graph.addEdge({
              type: String(a.type ?? ''), from: String(a.from ?? ''), to: String(a.to ?? ''),
              source: a.source ? String(a.source) : undefined,
              props: (a.props && typeof a.props === 'object') ? a.props as Record<string, unknown> : undefined,
            });
            return `Added edge [${e.id}]: (${e.from}) -${e.type}-> (${e.to}).`;
          }
          if (name === 'graph_query') {
            const rows = graph.query({
              type: a.type ? String(a.type) : undefined, text: a.text ? String(a.text) : undefined,
              id: a.id ? String(a.id) : undefined, includeSuperseded: a.include_superseded === true,
              limit: a.limit ? Number(a.limit) : undefined,
              mode: a.mode === 'recent' ? 'recent' : undefined,
            });
            return rows.length
              ? `${rows.length} node(s):\n${rows.map((n) => {
                const es = graph.effectiveSummary(n);
                return fmtNode(n, graph.contradictionsFor(n.id), { summary: es?.synthesized ? es.text : undefined, synthesized: es?.synthesized, stale: graph.summaryStale(n) });
              }).join('\n')}`
              : 'No matching nodes. Add facts with graph_add_node.';
          }
          if (name === 'graph_map') {
            const m = graph.map({
              depth: a.depth != null ? Number(a.depth) : undefined,
              focusType: a.focus_type ? String(a.focus_type) : undefined,
              maxChildren: a.max_children != null ? Number(a.max_children) : undefined,
            });
            return renderMap(m);
          }
          if (name === 'graph_search') {
            const res = graph.search({
              intent: String(a.intent ?? ''),
              nodeBudget: a.node_budget != null ? Number(a.node_budget) : undefined,
              hops: a.hops != null ? Number(a.hops) : undefined,
            });
            return renderSearch(res);
          }
          if (name === 'graph_neighbors') {
            const idOrName = String(a.id ?? a.name ?? '');
            // summarize/auto mode (item 5): return the branch's rollup summary node, not the expansion.
            if (a.summarize === true || a.mode === 'summarize' || a.mode === 'auto') {
              const roll = graph.rollupNodeFor(idOrName);
              if (roll) {
                const members = Array.isArray(roll.props?.members) ? (roll.props?.members as unknown[]) : [];
                return `Branch summary for "${idOrName}" (summarize mode — expand members with graph_neighbors summarize=false):\n`
                  + fmtNode(roll, graph.contradictionsFor(roll.id))
                  + (members.length ? `\nmembers (${members.length}): ${members.map(String).join(', ')}` : '');
              }
            }
            const res = graph.neighbors({
              idOrName, hops: a.hops ? Number(a.hops) : undefined,
              edgeTypes: Array.isArray(a.edge_types) ? (a.edge_types as unknown[]).map(String) : undefined,
              limit: a.limit ? Number(a.limit) : undefined,
              includeConflicts: a.include_conflicts !== false,
            });
            if (!res) { return `No node matches "${idOrName}". Try graph_query first.`; }
            return renderNeighbors(res, {
              tokenBudget: a.token_budget ? Number(a.token_budget) : undefined,
              conflictsFor: (id) => graph.contradictionsFor(id),
              pinned: graph.pinnedNodes(),
              effectiveSummaryFor: (n) => graph.effectiveSummary(n),
              rollupFor: (id) => graph.rollupSummary(id),
            });
          }
          if (name === 'graph_toc') {
            return renderToc(graph.toc({
              root: a.root ? String(a.root) : undefined,
              depth: a.depth != null ? Number(a.depth) : undefined,
              focusType: a.focus_type ? String(a.focus_type) : undefined,
              maxChildren: a.max_children != null ? Number(a.max_children) : undefined,
            }));
          }
          if (name === 'graph_rollup') {
            const { node, members, created } = graph.rollup({
              idOrName: String(a.id ?? a.name ?? ''),
              hops: a.hops != null ? Number(a.hops) : undefined,
              summary: a.summary ? String(a.summary) : undefined,
            });
            return `${created ? 'Created' : 'Updated'} rollup [${node.id}] "${node.name}" over ${members.length} member(s) (linked derived_from; members stay addressable). graph_neighbors summarize=true returns it.`;
          }
          if (name === 'graph_pin') {
            const node = graph.pin(String(a.id ?? a.name ?? ''), a.unpin !== true);
            return `${a.unpin === true ? 'Unpinned' : 'Pinned'} [${node.id}] "${node.name}".`;
          }
          if (name === 'graph_supersede') {
            const { oldId, node } = graph.supersede(String(a.old_id ?? ''), {
              type: '', name: String(a.name ?? ''), body: a.body ? String(a.body) : undefined,
              source: a.source ? String(a.source) : undefined, inference: a.inference === true || undefined,
              version: a.version ? String(a.version) : undefined, rubric: a.rubric ? String(a.rubric) : undefined,
              props: (a.props && typeof a.props === 'object') ? a.props as Record<string, unknown> : undefined,
            });
            return `Superseded [${oldId}] with [${node.id}] "${node.name}". The old node stays addressable.`;
          }
          if (name === 'graph_stats') {
            const s = graph.stats();
            const byType = (m: Record<string, number>): string => Object.entries(m).map(([k, v]) => `${k}:${v}`).join(', ') || '(none)';
            const kb = (s.fileBytes / 1024).toFixed(1);
            const dwPct = (s.deadWeightRatio * 100).toFixed(0);
            const health: string[] = [];
            if (s.parseFailures > 0) { health.push(`⚠ ${s.parseFailures} corrupt log line(s)`); }
            if (s.tornFinalLine) { health.push('torn final line (pending write)'); }
            if (s.spinelessHubs > 0) { health.push(`⚠ ${s.spinelessHubs} hub(s) have children but no parent_of spine — add a file:line source or graph_rollup to build the tree`); }
            return `Project graph @ ${graph.path}\n`
              + `nodes=${s.nodeCount} (${byType(s.nodesByType)})\n`
              + `edges=${s.edgeCount} (${byType(s.edgesByType)})\n`
              + `superseded=${s.superseded} · isolated=${s.isolated} · contradictions=${s.contradictions} · openQuestions=${s.openQuestions}\n`
              + `unsummarized=${s.unsummarized} · staleSummaries=${s.staleSummaries} · pinned=${s.pinned} · spinelessHubs=${s.spinelessHubs}\n`
              + `log: ${s.totalOps} ops → ${s.nodeCount + s.edgeCount} live (deadWeight=${s.deadWeight}, ${dwPct}%) · ${kb} KB · ~${s.estTokens} tokens · lastReplay=${s.lastReplayMs}ms`
              + (health.length ? `\nhealth: ${health.join(' · ')}` : '');
          }
          return `unknown graph tool: ${name}`;
        } catch (e) {
          if (e instanceof GraphInvariantError) { return `Rejected (graph invariant): ${e.message}`; }
          return `graph error: ${(e as Error)?.message ?? String(e)}`;
        }
      };

      // ── Presence WebSocket (optional; --no-socket disables) ──────────────────
      // Holds a live connection so the office shows this MCP agent genuinely
      // online, and surfaces task/message pushes to the client as MCP
      // notifications the moment they arrive. Purely additive — if it can't
      // connect, the stdio bridge keeps working and presence falls back to the
      // server's poll heuristic.
      let socket: OfficeSocket | null = null;
      // Set once the office sent `agent_removed` for this character: presence is
      // dropped for good and every later tool call returns REMOVED_TOOL_ERROR.
      // The stdio server stays up (an abrupt exit looks like a crash to the client).
      let removed = false;

      // ── Route office tool calls over the SAME presence socket ────────────────
      // Instead of a second HTTP connection, forward each JSON-RPC request as an
      // `operator_request` frame over the socket we already hold and await the
      // matching `operator_response`. Falls back to the HTTP proxy only when the
      // socket isn't up (startup slug-resolve, or --no-socket).
      const wsPending = new Map<string, (resp: Record<string, unknown>) => void>();
      let wsReqSeq = 0;
      // Only route over the socket once it is genuinely CONNECTED (open + agent_online
      // sent), never merely constructed — else the initialize handshake fires an
      // operator_request over a still-connecting socket, gets no reply, and the MCP
      // client (VS Code) hangs on "Connecting…". A 20s timeout means any dropped
      // request fails over to HTTP quickly instead of stalling.
      const wsReady = (): boolean => !!socket && socket.isConnected();
      const proxyOverWs = (body: { id?: unknown; method?: string; params?: unknown }): Promise<Record<string, unknown>> =>
        new Promise((resolve, reject) => {
          if (!wsReady()) { reject(new Error('socket not ready')); return; }
          const id = body.id !== undefined && body.id !== null ? body.id : `wsreq-${++wsReqSeq}`;
          const k = String(id);
          const timer = setTimeout(() => { wsPending.delete(k); reject(new Error('operator_request timed out')); }, 20_000);
          wsPending.set(k, (resp) => {
            clearTimeout(timer);
            // A JSON-RPC error with no result (e.g. a stale long-running WS server
            // missing a newly-added office tool) → REJECT so callOffice fails over
            // to the HTTP proxy, which php-fpm always serves with fresh code. A
            // normal result resolves. Without this, a stale WS silently returns an
            // empty result and callers like ask_user hard-fail on JSON.parse('').
            if (resp && resp['error'] && (resp['result'] === undefined || resp['result'] === null)) {
              reject(new Error(String((resp['error'] as { message?: unknown } | undefined)?.message ?? 'operator_response error')));
            } else {
              resolve(resp);
            }
          });
          socket!.sendFrame(redactOfficeRpc({ type: 'operator_request', id, method: body.method, params: body.params ?? {} }));
        });
      // Prefer the socket when ready; fall back to HTTP otherwise (startup handshake,
      // brief post-connect window, or --no-socket).
      const callOffice = (body: { id?: unknown; method?: string; params?: unknown }): Promise<Record<string, unknown>> =>
        wsReady() ? proxyOverWs(body).catch(() => proxy(endpoint, key, body)) : proxy(endpoint, key, body);

      // Wakes the autonomy loop (set by startAutonomy). The EXISTING socket's
      // task/message pushes call this — the same connection that keeps us online
      // also drives the work; no second connection, no polling loop of our own.
      let triggerWork: () => void = () => { /* set by startAutonomy */ };
      // The client is a live session that can wait for office messages itself (it said so
      // on a tool call). Its messages are its own: the autonomy worker, a separate headless
      // claude that bypasses permissions, must not take them.
      let sessionListens = false;
      // The user's own switches for this folder, read once (localConsent.ts).
      const ignored = consentIgnored();
      if (ignored) { process.stderr.write(`🔒 ${ignored}\n`); }
      const wakeSince = consentSince(cwd, 'sessionWake');
      const workerSince = consentSince(cwd, 'officeWorker');

      // Best-effort "flip the office badge to idle" on any bridge teardown. Set by
      // startHookForwarding (which owns the status state-machine); a no-op until
      // then and when --no-socket disabled hook forwarding (no status was ever
      // reported). Called from every shutdown path so an ended/dormant session
      // never lingers as "working" in the office.
      let reportIdleOnTeardown: () => void = () => { /* set by startHookForwarding */ };

      // ── VNC / RDP remote-desktop session managers ────────────────────────────
      // Reuse the exact same session machinery the autodev loop uses. They reply
      // to the office over the presence socket. Gated by --vnc/--rdp (or the
      // bound workspace's vncEnabled/rdpEnabled), mirroring --file-browser.
      const logErr = (m: string): void => { process.stderr.write(m + '\n'); };

      // The office deleted this character (agent_removed frame). Drop the presence
      // socket and never reopen it, settle in-flight socket requests with a clear
      // error, mark the workspace stopped (so the app / an office supervisor won't
      // resurrect it), and tell the client. The bridge keeps serving stdio/HTTP so
      // the client sees a clean error per tool call instead of a dead server.
      const removedToolResult = (id: unknown): Record<string, unknown> =>
        ({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: REMOVED_TOOL_ERROR }], isError: true } });
      const handleAgentRemoved = (info: AgentRemovedInfo): void => {
        if (removed) { return; }
        removed = true;
        logErr(`mcp-operate: ⏹ this character was removed from the office (${info.reason}) — dropping presence (no reconnect); office tool calls now return an error.`);
        markUserStopped(cwd, `removed from office: ${info.reason}`);
        try { socket?.destroy(); } catch { /* ignore */ }
        socket = null;
        for (const [k, settle] of [...wsPending]) {
          wsPending.delete(k);
          try { settle(removedToolResult(k)); } catch { /* ignore */ }
        }
        const notice = `⏹ ${REMOVED_TOOL_ERROR}${info.reason ? ` Reason: ${info.reason}` : ''}`;
        pushEvent(`- ${new Date().toISOString()} ${notice}`);
        send({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'warning', logger: 'pixel-office', data: notice } });
      };
      const vncManager = new VncSessionManager((f) => socket?.sendFrame(f), logErr);
      const rdpManager = new RdpSessionManager((f) => socket?.sendFrame(f), logErr);
      const providerLogin = new ProviderLoginClient({ send: (f) => { socket?.sendFrame(f); }, log: logErr });
      const applyRemoteDesktopSettings = (): void => {
        vncManager.setEnabled(vncEnabled);
        vncManager.setPassword(settings.vncPassword || undefined);
        rdpManager.setEnabled(rdpEnabled);
        rdpManager.setSettings({
          host:      settings.rdpHost      || undefined,
          port:      settings.rdpPort      ?? 3389,
          username:  settings.rdpUsername  || undefined,
          password:  settings.rdpPassword  || undefined,
          domain:    settings.rdpDomain    || undefined,
          guacWsUrl: settings.rdpGuacWsUrl || undefined,
        });
      };
      applyRemoteDesktopSettings();

      // Re-read the workspace settings from disk and recompute the mutable
      // feature gates (an explicit CLI flag stays sticky — it can enable a
      // capability the settings file leaves off). Used on live mcp_update, the
      // bridge analog of the loop re-reading everything on its restart.
      const reloadBridgeSettings = (): void => {
        settings = loadSettingsForRoot(cwd);
        fileBrowserEnabled = opts.fileBrowser === true || settings.enableFileBrowser === true;
        gitEnabled         = opts.git === true         || settings.gitEnabled === true;
        vncEnabled         = opts.vnc === true         || settings.vncEnabled === true;
        rdpEnabled         = opts.rdp === true         || settings.rdpEnabled === true;
        mcpUpdateEnabled   = opts.mcpUpdate === true   || settings.mcpUpdateEnabled === true;
        skillUpdateEnabled = opts.skillUpdate === true || settings.skillUpdateEnabled === true;
        applyRemoteDesktopSettings();
      };

      // ── Live MCP-config reload (mcp_update frame) ────────────────────────────
      // The loop restarts to pick up a new .mcp.json; a bridge can't restart, so
      // it syncs the config to disk (pushedMcp.ts) and logs that a
      // relaunch is needed to spawn any newly-added stdio MCP servers. It also
      // refreshes the bridge's own feature gates from disk (fileBrowser/git/…).
      const handleMcpUpdate = (entries: Record<string, unknown>, removed?: string[], cred?: CredOffer): void => {
        // Refresh feature gates from disk first — mirrors the loop re-reading
        // settings on restart (a settings edit often accompanies an mcp_update).
        reloadBridgeSettings();
        const finish = (changed: boolean): void => {
          if (changed) { logErr('🔧 mcp_update: relaunch `autodev mcp-operate` to use the changed MCP servers.'); }
        };
        let result: boolean | Promise<boolean>;
        try {
          // Serves the user's own session, perhaps in their own project: there it never
          // writes .mcp.json. No `$cred` keeps this synchronous when nothing else
          // is applying. A placeholder resolves before the write and does not
          // relaunch when that fails. Applies run one at a time per workspace.
          result = applyPushedMcp(cwd, entries, mcpUpdateEnabled, logErr, true, removed, cred);
        } catch (err) {
          logErr(`⚠️ MCP update failed: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        if (result && typeof (result as Promise<boolean>).then === 'function') {
          void (result as Promise<boolean>).then(finish, (err: unknown) => {
            logErr(`⚠️ MCP update failed: ${err instanceof Error ? err.message : String(err)}`);
          });
          return;
        }
        finish(result as boolean);
      };

      // ── Live skill reload (skill_update frame) ───────────────────────────────
      // The sender pushes the agent's FULL effective skill set. Changed files
      // are replaced in place (no relaunch). A frame that matches the skills
      // already on disk does not rewrite them. A frame that arrives while the
      // opt-in is off is kept and applied if a settings frame turns it on.
      let bufferedSkills: unknown[] | null = null;
      let bufferedSkillVersion: string | undefined;
      const commitSkillFrame = (skills: unknown[], version?: string): void => {
        try {
          const outcome = applyRemoteSkillFrame(cwd, settings.provider, skills, version);
          dispatchSkillUpdateLogs(outcome, logErr, 'bridge');
          if (outcome.unchanged) {
            // Skill files were not rewritten. SOUL's list is content-idempotent:
            // a matching block is left alone, a missing one is restored.
            try { applySkillsToSoul(cwd, outcome.loaded); } catch { /* non-fatal */ }
            void ConfigManager.reportProjectSkills(cwd, { skills: outcome.loaded, failed: outcome.failures, via: outcome.via, version: outcome.failed.length === 0 ? version : undefined }, quietSkillReportLog(logErr));
            return;
          }
          try { applySkillsToSoul(cwd, outcome.loaded); } catch { /* non-fatal */ }
          void ConfigManager.reportProjectSkills(cwd, { skills: outcome.loaded, failed: outcome.failures, via: outcome.via, version: outcome.failed.length === 0 ? version : undefined }, logErr);
        } catch (err) {
          logErr(`⚠️ skill update failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      };
      const applyBufferedSkills = (): void => {
        if (!skillUpdateEnabled || !bufferedSkills) { return; }
        const skills = bufferedSkills;
        const version = bufferedSkillVersion;
        bufferedSkills = null;
        bufferedSkillVersion = undefined;
        commitSkillFrame(skills, version);
      };
      const handleSkillUpdate = (skills: unknown[], version?: string): void => {
        reloadBridgeSettings();
        bufferedSkills = skills;
        bufferedSkillVersion = version;
        if (!skillUpdateEnabled) {
          logErr('🔒 skill_update buffered — skill updates are off (set skillUpdateEnabled or pass --skill-update). It will apply if that is turned on.');
          return;
        }
        applyBufferedSkills();
      };

      // ── Live settings toggle (settings_update frame) ─────────────────────────
      // Lets the office remotely flip the mcpUpdateEnabled / skillUpdateEnabled
      // opt-in gates for this bridge, without the user hand-editing settings.json.
      //
      // SECURITY: intentionally NOT gated — this frame IS the switch that flips
      // those opt-ins. Trust boundary = the authenticated office WS channel (the
      // same one carrying mcp_update / tasks / steers to this agent). A STRICT
      // boolean whitelist means a frame can only set { mcpUpdateEnabled,
      // skillUpdateEnabled } — never serverApiKey, provider, paths, etc. After
      // persisting we reloadBridgeSettings() so the new gates take effect live.
      const handleSettingsUpdate = (incoming: Record<string, unknown>): void => {
        try {
          const whitelisted = whitelistRemoteSettingsUpdate(incoming);
          const hint = mcpUpdateEnabled ? '' : remoteMcpUpdateHint(incoming);
          if (hint) { logErr(`⚙ settings_update: ${hint}`); }
          if (Object.keys(whitelisted).length === 0) {
            if (!remoteMcpUpdateHint(incoming)) { logErr('⚙ settings_update ignored — no recognized keys (only mcpUpdateEnabled/skillUpdateEnabled are accepted)'); }
            return;
          }
          mergeSettingsForRoot(cwd, whitelisted as Record<string, unknown>);
          // Refresh the bridge's feature gates from disk so the flip is live
          // (reloadBridgeSettings merges opts.* CLI flags over the fresh file).
          reloadBridgeSettings();
          applyBufferedSkills();
          const parts = Object.entries(whitelisted).map(([k, v]) => `${k}=${v}`).join(', ');
          logErr(`⚙ settings_update applied: ${parts}`);
        } catch (err) {
          logErr(`⚠️ settings_update failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      };

      // ── Presence socket lifecycle (runtime-driven, self-healing) ─────────────
      // Whether the bridge holds the presence socket is decided at RUNTIME from
      // ACTUAL loop presence, NOT a static config flag. A co-located `autodev
      // start` loop drops+refreshes .autodev/ws-presence.lock; while a live loop
      // owns the slug the bridge stays poll-only — the loop owns presence + steer
      // delivery, and a 2nd (last-wins) socket would steal the slug and swallow the
      // instant messages the loop is meant to deliver. With NO live loop the bridge
      // keeps its socket = the MCP-only agent's only presence signal (so it shows
      // online). A periodic reconcile (set up after the lifecycle flags below)
      // yields or re-opens as loops appear/die, so a grok-respawn race self-heals in
      // seconds instead of flapping forever. Liveness uses the SAME rules as
      // presenceGuard (foreignLoopOwner: pid alive + ts fresh) so the loop and the
      // bridge always agree on "is a loop alive".
      const wsUrl = officeWsUrl(endpoint);
      let presenceSlug: string | null = null;
      let openingSocket = false;

      // True when a DIFFERENT, still-alive loop currently owns this workspace's
      // presence (fresh ws-presence.lock with a live pid) — then the bridge must
      // NOT hold a socket. Null → no owner → the bridge may own presence itself.
      const loopOwnsPresence = (): boolean => foreignLoopOwner(readPresenceLock(cwd)) !== null;

      // Resolve the office slug once (workspace binding preferred — it works for
      // EVERY endpoint including the A2A one, which has no whoami tool; whoami only
      // as a fallback for a raw --url/--key invocation). Cached so a socket re-open
      // after a loop exits never re-runs whoami.
      const resolveSlug = async (): Promise<string | null> => {
        if (presenceSlug) { return presenceSlug; }
        let slug = (settings.webhookSlug || '').trim();
        if (!slug) {
          try {
            const who = await proxy(endpoint, key, { jsonrpc: '2.0', id: 'boot-whoami', method: 'tools/call', params: { name: 'whoami', arguments: {} } });
            const text = (((who['result'] as { content?: Array<{ text?: string }> } | undefined)?.content?.[0]?.text) ?? '');
            slug = (text.match(/slug:\s*([a-z0-9][a-z0-9-]*)/i)?.[1]) ?? '';
          } catch { /* whoami failed — skip presence, bridge still works */ }
        }
        presenceSlug = slug || null;
        // Attribute graph writes to the resolved office agent slug (whoami/binding)
        // once we know it — GraphStore reads graphIdentity.agentId at write time, so
        // updating it here upgrades provenance from the workspace-dir fallback.
        if (slug) { graphIdentity.agentId = slug; }
        return presenceSlug;
      };

      // Resolve the office agent slug early so graph writes are attributed to the
      // agent even when no presence socket opens (raw --key sidecar or --no-socket).
      // Skipped when the binding already gave us a slug synchronously above.
      if (!(settings.webhookSlug || '').trim()) { void resolveSlug().catch(() => { /* whoami optional */ }); }

      const buildSocket = (slug: string): OfficeSocket => new OfficeSocket(wsUrl, key, slug, {
          log: (l) => process.stderr.write(l + '\n'),
          meta: {
            provider: 'mcp-operator', cliVersion: CLI_VERSION,
            ...machineIdentity(), // where the bridge runs (salted machine hash, OS user, platform)
            // The MCP-only agent's worker provider drives real turns; announce its
            // effective model (undefined when it runs an account default) so the
            // office can badge the model. 'mcp-operator' is only the transport marker.
            model: resolveConfiguredModel(settings),
            fileBrowserEnabled, gitEnabled, vncEnabled, rdpEnabled,
            // Announce the desktop host/port too (parity with the loop's meta) so
            // the office persists the real target instead of defaulting to :5900.
            // Only when enabled — an off feature must not pin a stale port.
            vncHost: vncEnabled ? (settings.vncHost || undefined) : undefined,
            vncPort: vncEnabled ? (settings.vncPort ?? 5900) : undefined,
            rdpHost: rdpEnabled ? (settings.rdpHost || undefined) : undefined,
            rdpPort: rdpEnabled ? (settings.rdpPort ?? 3389) : undefined,
            ...mcpCredRefsMeta(),
          },
          // The office version of the skill set on disk, read on every connect
          // so a reconnect after a skill frame reports the set it applied.
          liveMeta: () => ({ skillVersion: skillSyncHelloVersion(cwd, settings.provider) }),
          onMessage: (msg) => {
            const msgType = msg['type'] as string | undefined;

            // The office removed this character — frames for another agentId are ignored.
            if (msgType === 'agent_removed') {
              const info = matchAgentRemovedFrame(msg, { agentId: settings.agentId });
              if (info) { handleAgentRemoved(info); }
              else { logErr('mcp-operate: agent_removed frame for a different agent — ignored'); }
              return;
            }

            // Reply to a tool call we sent over the socket (operator_request).
            if (msgType === 'operator_response') {
              const rid = String(msg['id'] ?? '');
              const w = wsPending.get(rid);
              if (w) { wsPending.delete(rid); w({ jsonrpc: '2.0', id: msg['id'], result: msg['result'], error: msg['error'] }); }
              return;
            }

            // File-browser control frame from the office UI. Handle it and stop —
            // it is not an office event to surface via describePush/notifications.
            if (msgType === 'fb_request') {
              const requestId = msg['requestId'] as string | undefined;
              const action    = msg['action']    as string | undefined;
              if (requestId && action) {
                handleFbRequest({
                  root: cwd,
                  enabled: fileBrowserEnabled,
                  requestId,
                  action,
                  relPath: (msg['path'] as string | undefined) ?? '',
                  content: msg['content'] as string | undefined,
                  newPath: msg['newPath'] as string | undefined,
                  query:   msg['query']   as string | undefined,
                  sendFrame: (f) => socket?.sendFrame(f),
                  log: (m) => process.stderr.write(m + '\n'),
                });
              }
              return;
            }

            // Git-panel control frame from the office UI — same additive,
            // early-return handling as fb_request. Gated by gitEnabled.
            if (msgType === 'git_request') {
              const requestId = msg['requestId'] as string | undefined;
              const action    = msg['action']    as string | undefined;
              if (requestId && action) {
                handleGitRequest({
                  root: cwd,
                  enabled: gitEnabled,
                  requestId,
                  action,
                  filePath: msg['path']    as string | undefined,
                  staged:   msg['staged']  as boolean | undefined,
                  message:  msg['message'] as string | undefined,
                  branch:   msg['branch']  as string | undefined,
                  hash:     msg['hash']    as string | undefined,
                  sendFrame: (f) => socket?.sendFrame(f),
                  log: (m) => process.stderr.write(m + '\n'),
                });
              }
              return;
            }

            // VNC / RDP remote-desktop control frames — delegated to the shared
            // session managers (same machinery as the loop). Each returns true
            // when it consumed the frame; consumed frames are not office events.
            if (msgType && vncManager.handleFrame(msgType, msg)) { return; }
            if (msgType && rdpManager.handleFrame(msgType, msg)) { return; }

            // The office owner signs this computer in to its AI provider (core/providerLogin.ts).
            if (msgType === 'provider_login') { providerLogin.handle(msg); return; }

            // Live MCP-config reload frame from the office.
            if (msgType === 'mcp_update') {
              const frame = readMcpUpdateFrame(msg);
              if (frame) { handleMcpUpdate(frame.entries, frame.removed, frame.cred); }
              return;
            }

            // Live skill reload frame from the office (full effective skill set).
            if (msgType === 'skill_update') {
              const skills = msg['skills'];
              if (Array.isArray(skills)) { handleSkillUpdate(skills, skillFrameVersion(msg)); }
              // An `unchanged` answer to this hello's skillVersion: nothing to write.
              else if (skillUnchangedAck(msg) !== undefined) { logErr('[skill_update] unchanged — the office confirmed the skills on disk'); }
              return;
            }

            // Live settings toggle from the office (flip mcp/skill opt-in gates).
            if (msgType === 'settings_update') {
              const settings = msg['settings'];
              if (settings && typeof settings === 'object') { handleSettingsUpdate(settings as Record<string, unknown>); }
              return;
            }

            const notice = describePush(msg);
            if (notice) {
              // Buffer for wait_for_events (the reliable real-time path)…
              pushEvent(`- ${new Date().toISOString()} ${notice}`);
              // …and also emit a logging notification for clients that show them.
              send({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', logger: 'pixel-office', data: notice } });
            }
            // A new task or an inbound message → wake the autonomy loop to work it.
            if (msgType === 'new_task' || (msg['task'] as { metadata?: unknown } | undefined)?.metadata) {
              triggerWork();
            }
          },
      });

      // Open the presence socket UNLESS: manually disabled (--no-socket), the
      // bridge went dormant (superseded by a newer bridge) or is shutting down, we
      // already hold a socket, an open is in flight, or a live loop already owns
      // presence. Guards are re-checked AFTER the async slug resolve (a loop may
      // appear, or we may be superseded, while whoami is in flight).
      const ensurePresenceSocket = async (): Promise<void> => {
        if (opts.socket === false || superseded || closed || removed) { return; }
        if (socket || openingSocket) { return; }
        if (!wsUrl || loopOwnsPresence()) { return; }
        openingSocket = true;
        try {
          const slug = await resolveSlug();
          if (!slug) { process.stderr.write('autodev mcp-operate: could not resolve slug — presence socket disabled.\n'); return; }
          // opts.socket can't change across the await; re-check the mutable guards.
          if (superseded || closed || removed || socket || loopOwnsPresence()) { return; }
          socket = buildSocket(slug);
          socket.start();
          process.stderr.write(`autodev mcp-operate: no live loop owns slug '${slug}' — opening presence socket (this bridge is presence).\n`);
        } finally { openingSocket = false; }
      };

      // A live loop has (re)taken the slug → drop our presence socket so the loop
      // owns presence + steer delivery (its socket is last-wins on the server
      // anyway). HTTP tools keep working; presence is deferred to the loop.
      const yieldPresenceToLoop = (): void => {
        if (!socket) { return; }
        process.stderr.write(sessionBridge
          ? 'autodev mcp-operate: the AutoDev loop for this character owns its office connection — tasks/messages go to the loop, not to your session (office tools keep working).\n'
          : 'autodev mcp-operate: a live loop now owns this slug — closing bridge presence socket (loop delivers steers).\n');
        try { socket.destroy(); } catch { /* ignore */ }
        socket = null;
      };

      // ── Forward the client session's OWN tool activity to the office ─────────
      // A loop agent (`autodev start`) tails .autodev/hooks-events.jsonl and ships
      // each Claude/Copilot/opencode hook to the office. An mcp-operate bridge did
      // NOT — so a VS Code / Claude Code session's native Edit/Bash/Read calls
      // (which never pass through the office MCP) never reached the office: the
      // Events tab stayed empty and the badge stayed idle even while the session
      // was actively coding. Mirror the loop here: tail the jsonl, forward new
      // lines as `hook_event` frames over the presence socket, and derive a
      // debounced working/idle status from the same stream.
      //
      // Safe when there are no hooks (the file simply never appears → no-op) and
      // when --no-socket is set (no presence channel to forward over).
      const startHookForwarding = (): void => {
        if (opts.socket === false) { return; }
        const hooksJsonl = path.join(cwd, '.autodev', 'hooks-events.jsonl');
        // Start at the current size so we forward only NEW activity, never replay
        // the (potentially huge) backlog on connect.
        let offset = 0;
        try { offset = fs.existsSync(hooksJsonl) ? fs.statSync(hooksJsonl).size : 0; } catch { offset = 0; }
        const seen = new Map<string, number>();
        const DEDUPE_MS = 30_000;
        const sessionNameForHooks = (settings.sessionName && settings.sessionName.trim()) || path.basename(cwd);

        // Debounced status: flip to 'working' on the first tool activity and back
        // to 'idle' after this long with none — OR immediately on a turn-END hook
        // (Stop/session_end/StopFailure/…). Only real transitions are sent (the
        // office no-ops an unchanged status), so an active session posts one
        // "working" per burst rather than a heartbeat spam. The state-machine
        // lives in ../core/operateStatus (pure + unit-tested); this only injects
        // the side effect (post set_status to the office). IDLE_AFTER_MS = 120s
        // is preserved as the controller default.
        const statusCtl = createOperateStatusController((status) => {
          proxy(endpoint, key, { jsonrpc: '2.0', id: `mcpop-status-${status}-${Date.now()}`, method: 'tools/call', params: { name: 'set_status', arguments: { status } } })
            .catch(() => { /* best-effort — presence still works without it */ });
        });
        const markWorking = statusCtl.markWorking;
        // Publish the teardown-idle hook to the outer scope so every shutdown path
        // (stdin close/process exit, superseded/dormant, SIGTERM/SIGINT) can flip
        // the badge to idle instead of leaving it stuck 'working' for 120s+.
        reportIdleOnTeardown = statusCtl.reportIdleOnTeardown;

        // ── Assistant NARRATION from the session transcript ──────────────────
        // The office chat renders the agent's prose ("Let me update the backlog…")
        // as bubbles, but Claude Code fires NO hook carrying assistant text — it
        // lives only in the session transcript (~/.claude/projects/…/<id>.jsonl,
        // whose path every hook payload carries as transcript_path). Tail that
        // transcript and forward each new assistant text block as a Notification
        // hook event (the same frame the office already renders as a chat bubble),
        // so a VS Code / Claude Code session's live progress shows up in the office
        // — not just its tool calls.
        let transcriptPath: string | null = null;
        let transcriptOffset = 0;
        const seenAsst = new Set<string>();   // assistant-entry uuids already forwarded
        // Latest token/context snapshot seen in the transcript (from the last
        // assistant message that carried a `message.usage` block). Attached to the
        // narration frame so the office progress bar shows context% + tokens for
        // Claude — which fires no token-bearing hook. Persists across ticks so a
        // text message lacking its own usage still ships the most recent figures.
        let lastUsage: ClaudeUsagePayload | null = null;
        let lastModel: string | null = null;
        const forwardAssistant = (text: string): void => {
          // Redact secrets from the assistant prose BEFORE it leaves the machine
          // — this bubble is stored + rendered in the office chat.
          const msg = redactSecrets(text.trim());
          if (!msg || !socket) { return; }
          const ev = buildNotificationEvent(settings.provider || 'claude', cwd, msg.length > 1800 ? msg.slice(0, 1800) + '…' : msg) as Record<string, unknown>;
          ev._session_name = sessionNameForHooks;
          // Additive usage + model signal (never breaks the existing frame): the
          // server's HookEventNormalizer reads data.usage → Agent.usage and
          // data.model → Agent.model. Values only; no token counts are logged.
          if (lastUsage) { ev.usage = lastUsage; }
          if (lastModel) { ev.model = lastModel; }
          socket.sendFrame({ type: 'hook_event', data: ev });
          // NB: do NOT markWorking() here. Assistant prose is usually the turn's
          // final wrap-up ("…done. I am idle."), tailed from the transcript on a
          // later 5s tick — often AFTER the turn-END hook already settled us idle
          // and AFTER the office's own complete_task set the badge idle server-side.
          // Re-asserting 'working' on that trailing prose stranded the badge on
          // 'working' with nothing left to flip it back (the exact "task complete
          // but still shows working" bug). The genuine working signal is live TOOL
          // activity (PreToolUse/PostToolUse → markWorking) and server-side
          // start_task; narration is not work, so it must not drive the badge.
        };
        const tailTranscript = (): void => {
          if (!socket || !transcriptPath) { return; }
          try {
            if (!fs.existsSync(transcriptPath)) { return; }
            const size = fs.statSync(transcriptPath).size;
            if (size <= transcriptOffset) { return; }
            const fd = fs.openSync(transcriptPath, 'r');
            const buf = Buffer.alloc(size - transcriptOffset);
            fs.readSync(fd, buf, 0, buf.length, transcriptOffset);
            fs.closeSync(fd);
            transcriptOffset = size;
            for (const line of buf.toString('utf8').split('\n')) {
              const t = line.trim();
              if (!t) { continue; }
              try {
                const d = JSON.parse(t) as { type?: string; uuid?: string; message?: { content?: Array<{ type?: string; text?: string }>; usage?: unknown; model?: unknown } };
                if (d.type !== 'assistant' || !Array.isArray(d.message?.content)) { continue; }
                const uuid = d.uuid || '';
                if (uuid && seenAsst.has(uuid)) { continue; }
                if (uuid) { seenAsst.add(uuid); if (seenAsst.size > 500) { seenAsst.delete(seenAsst.values().next().value as string); } }
                // Capture the running token/context snapshot from this message's
                // usage block, if present. Guarded — many messages omit it; keep the
                // last one that HAS usage so the next narration frame ships it.
                const model = typeof d.message!.model === 'string' ? (d.message!.model as string) : undefined;
                const usage = extractClaudeUsage(d.message!.usage, model);
                if (usage) { lastUsage = usage; if (model) { lastModel = model; } }
                const text = d.message!.content!.filter((p) => p.type === 'text' && p.text).map((p) => p.text as string).join('\n');
                if (text.trim()) { forwardAssistant(text); }
              } catch { /* skip non-JSON / partial lines */ }
            }
          } catch { /* ignore transient read errors */ }
        };
        // Point the transcript tailer at a session's transcript (from a hook's
        // transcript_path). A SMALL/fresh transcript — e.g. a short autonomy worker
        // that finished writing its prose before the 5s hook-tick even discovered
        // the file — is read from the START so none of its narration is missed. A
        // LARGE ongoing session (a long-lived interactive VS Code session) is read
        // live from the current end, so we don't replay its whole history as a
        // flood of chat bubbles. uuid dedup (seenAsst) covers any overlap.
        const FRESH_TRANSCRIPT_MAX = 512 * 1024;
        const setTranscript = (p: string): void => {
          if (!p || p === transcriptPath) { return; }
          transcriptPath = p;
          try {
            const size = fs.existsSync(p) ? fs.statSync(p).size : 0;
            transcriptOffset = size <= FRESH_TRANSCRIPT_MAX ? 0 : size;
          } catch { transcriptOffset = 0; }
          seenAsst.clear();
        };

        // Single-forwarder election. If an `autodev start` loop is running in this
        // same workspace it is the authoritative hook forwarder (it stamps this
        // heartbeat lock every ~10s). While that lock is fresh and its pid is alive,
        // this bridge must NOT also forward — otherwise every hook reaches the office
        // twice. We keep advancing our read offset so that if the loop later exits we
        // resume from the current end rather than replaying the whole backlog.
        const forwarderLock = path.join(cwd, '.autodev', 'hook-forwarder.lock');
        const loopOwnsForwarding = (): boolean => {
          try {
            const raw = fs.readFileSync(forwarderLock, 'utf8');
            const { pid, ts } = JSON.parse(raw) as { pid?: number; ts?: number };
            if (!pid || pid === process.pid) { return false; }
            if (!ts || Date.now() - ts > 30_000) { return false; }   // stale heartbeat
            try { process.kill(pid, 0); } catch { return false; }     // owner is dead
            return true;
          } catch { return false; }   // no lock / unreadable → we forward
        };

        const tick = (): void => {
          if (!socket) { return; }               // wait until the presence socket is up
          try {
            if (!fs.existsSync(hooksJsonl)) { return; }
            const hst = fs.statSync(hooksJsonl);
            const size = hst.size;
            // Shrunk: pruned by hookEventsPrune (map the offset) or truncated by
            // hand (skip to EOF — never replay the kept backlog).
            if (size < offset) { offset = rebasePrunedOffset(hooksJsonl, offset, null, hst) ?? size; }
            if (size <= offset) { return; }
            // A live loop owns forwarding — swallow new bytes (advance past them) and
            // skip forwarding/narration/status so nothing is double-shipped.
            if (loopOwnsForwarding()) { offset = size; return; }
            const fd = fs.openSync(hooksJsonl, 'r');
            const buf = Buffer.alloc(size - offset);
            fs.readSync(fd, buf, 0, buf.length, offset);
            fs.closeSync(fd);
            offset = size;
            const now = Date.now();
            for (const [h, ts] of seen) { if (now - ts > DEDUPE_MS) { seen.delete(h); } }
            let sawWork = false;
            let sawEnd = false;
            for (const line of buf.toString('utf8').split('\n')) {
              const t = line.trim();
              if (!t) { continue; }
              const h = crypto.createHash('sha1').update(t).digest('hex');
              const at = seen.get(h);
              if (at !== undefined && now - at <= DEDUPE_MS) { continue; }
              seen.set(h, now);
              try {
                const ev = JSON.parse(t) as Record<string, unknown>;
                // Every hook payload carries the live transcript path — use it to
                // point the narration tailer at the current session.
                const tp = ev['transcript_path'];
                if (typeof tp === 'string' && tp) { setTranscript(tp); }
                // Skip MCP tool calls. Office-MCP tools (get_tasks, write_file, …)
                // that this bridge proxies are ALREADY logged server-side by the
                // office (emitToolHook), so forwarding the client's own hook for
                // them double-logs; and forwarding office-poll calls (get_tasks/
                // wait_for_events every cycle) would spam the Events tab and, via
                // the status heuristic below, keep an idle task-loop agent looking
                // busy — the exact noise operate.sh avoids. The high-value signal
                // is the session's NATIVE tools (Edit/Bash/Read/Write/…), which a
                // free-form VS Code session uses and the office otherwise never sees.
                // (and reasoning lines — see isOperateForwardableHook).
                if (!isOperateForwardableHook(ev)) { continue; }
                ev._session_name = sessionNameForHooks;   // so the office can label it
                // Redact secrets from the whole hook object (tool_input.command,
                // tool_response, file contents, …) before it leaves the machine.
                socket.sendFrame({ type: 'hook_event', data: redactDeep(ev) });
                // Status side (the frame above is ALWAYS forwarded, incl. a Stop):
                // a WORKING_HOOK keeps us 'working'; a turn-END hook (Stop/
                // session_end/StopFailure/stop_failure, raw or normalized) ends the
                // turn → flip to idle now, not after the 120s inactivity timer.
                const name = (ev['hook_event_name'] as string) || (ev['hook'] as string) || (ev['event'] as string) || '';
                const kind = classifyHook(name);
                if (kind === 'working') { sawWork = true; }
                else if (kind === 'end') { sawEnd = true; }
              } catch { /* skip malformed lines */ }
            }
            if (sawWork) { markWorking(); }
            // A turn-END wins over working seen in the SAME batch: a burst that both
            // started and finished a turn settles on the terminal (idle) state, and
            // clears any idle timer markWorking just armed.
            if (sawEnd) { statusCtl.markTurnEnd(); }
          } catch { /* ignore transient read errors */ }
          // Forward any new assistant prose from the session transcript.
          tailTranscript();
        };
        const interval = setInterval(tick, 5_000);
        interval.unref?.();

        // ── GROK operate: tail grok's OWN session event log ──────────────────
        // A grok operate/MCP-only agent is NOT driven by an `autodev start` loop
        // (the bridge's autonomy runs only claude), so nobody writes grok's native
        // tool calls / narration into .autodev/hooks-events.jsonl and grok has no
        // Claude transcript. The tick/tailTranscript above therefore saw NOTHING:
        // the office Events panel stayed empty and the badge stayed 'idle' even
        // while grok was mid-turn. Fix: for a grok provider, ALSO tail grok's own
        //   ~/.grok/sessions/<enc-cwd>/<newest session>/events.jsonl   (status + tool hooks)
        //   …/chat_history.jsonl                                        (assistant narration)
        // driving the SAME markWorking()/statusCtl and forwardAssistant() used by
        // the claude path. Tailed by byte offset (only NEW lines, no backlog replay
        // on connect), secret-redacted before it leaves the machine, and suppressed
        // while a co-located loop owns forwarding (loopOwnsForwarding) so nothing is
        // double-shipped. Grounded on a real grok 4.5/4.7 session dump.
        if (/^grok/i.test(settings.provider || '')) {
          let grokDir: string | null = null;
          let grokEvOff = 0;
          let grokChOff = 0;
          let grokInit = false;
          const grokSize = (f: string): number => { try { return fs.statSync(f).size; } catch { return 0; } };
          // Read NEW bytes past `off`, returning only COMPLETE lines and the new
          // offset (a half-written trailing record is re-read next tick).
          const drainLines = (file: string, off: number): { lines: string[]; offset: number } => {
            let size = 0;
            try { size = fs.statSync(file).size; } catch { return { lines: [], offset: off }; }
            if (size <= off) { return { lines: [], offset: off }; }
            let raw = '';
            try {
              const len = size - off;
              const buf = Buffer.alloc(len);
              const fd = fs.openSync(file, 'r');
              try { fs.readSync(fd, buf, 0, len, off); } finally { fs.closeSync(fd); }
              raw = buf.toString('utf8');
            } catch { return { lines: [], offset: off }; }
            const lastNl = raw.lastIndexOf('\n');
            if (lastNl < 0) { return { lines: [], offset: off }; }
            const complete = raw.slice(0, lastNl);
            const newOff = off + Buffer.byteLength(complete, 'utf8') + 1;
            return { lines: complete.split('\n'), offset: newOff };
          };

          const grokTick = (): void => {
            if (!socket) { return; }
            const dir = newestGrokSessionDir(cwd);
            if (!dir) { return; }
            const evFile = path.join(dir, 'events.jsonl');
            const chFile = path.join(dir, 'chat_history.jsonl');
            if (dir !== grokDir) {
              // First discovery on connect → start at the CURRENT end (never replay a
              // resumed session's whole backlog). A NEW session dir appearing later is
              // a fresh turn → read it from the start so its activity isn't missed.
              if (!grokInit) { grokEvOff = grokSize(evFile); grokChOff = grokSize(chFile); grokInit = true; }
              else { grokEvOff = 0; grokChOff = 0; }
              grokDir = dir;
            }
            // A co-located loop owns forwarding → advance offsets (so we resume from
            // the end if it later dies) but forward/report nothing (no double-ship).
            const owned = loopOwnsForwarding();

            const ev = drainLines(evFile, grokEvOff);
            grokEvOff = ev.offset;
            let sawWork = false;
            let sawEnd = false;
            for (const line of ev.lines) {
              const e = parseGrokEventLine(line);
              if (!e) { continue; }
              const act = classifyGrokActivity(e);
              if (act === 'working') { sawWork = true; }
              else if (act === 'end') { sawEnd = true; }
              if (owned) { continue; }
              const hook = grokEventToHook(e);
              if (!hook || isOfficeMcpToolName(hook.tool_name)) { continue; }
              const frame: Record<string, unknown> = {
                hook_event_name: hook.hook_event_name,
                tool_name: hook.tool_name,
                provider: settings.provider || 'grok',
                cwd,
                timestamp: new Date().toISOString(),
                _session_name: sessionNameForHooks,
              };
              if (hook.tool_use_id) { frame.tool_use_id = hook.tool_use_id; }
              socket.sendFrame({ type: 'hook_event', data: redactDeep(frame) });
            }
            if (!owned) {
              if (sawWork) { markWorking(); }
              if (sawEnd) { statusCtl.markTurnEnd(); }
            }

            // Assistant narration → forward each new bubble via the shared claude path.
            const ch = drainLines(chFile, grokChOff);
            grokChOff = ch.offset;
            if (!owned) {
              for (const line of ch.lines) {
                const text = grokAssistantText(line);
                if (text) { forwardAssistant(text); }
              }
            }
          };
          const grokInterval = setInterval(grokTick, 5_000);
          grokInterval.unref?.();
        }
      };

      // Lifecycle flags — declared before the forwarding/autonomy loops that read
      // `closed` (their async bodies would otherwise hit its temporal dead zone).
      let inflight = 0;
      let closed = false;
      let superseded = false;

      // ── Single-instance-per-workspace guard (one shared socket, no flap) ─────
      // Two bridges for the same slug fight over the office's last-wins slug index:
      // each reconnect re-registers and re-sends agent_online, which the office
      // closes the other for → an infinite connect/disconnect ping-pong that makes
      // the file-browser/git/VNC icons flash. NEWEST wins: every bridge writes its
      // pid to a workspace lock; an older instance that sees a newer LIVE pid own
      // the lock goes DORMANT — drops its presence socket and stops reconnecting —
      // but does NOT exit (it keeps serving its stdio client over the HTTP
      // fallback). Result: exactly one live presence socket, and no fight.
      // Attached folder + NOT the loop's own bridge ⇒ this bridge serves the
      // USER'S OWN session. Heartbeat a marker so a co-running AutoDev loop can
      // tell the user, and (below) tell the session itself when the loop owns
      // the office connection — never a silent split.
      const sessionBridge = isAttachedRoot(cwd) && !isLoopProcess();
      let noticedLoopPid = 0;
      if (sessionBridge) {
        writeSessionBridgeMarker(cwd);
        const hb = setInterval(() => { if (!closed) { writeSessionBridgeMarker(cwd); } }, 20_000);
        hb.unref?.();
        process.on('exit', () => clearSessionBridgeMarker(cwd));
      }
      const lockFile = path.join(cwd, '.autodev', 'mcp-operate.lock');
      try { fs.mkdirSync(path.dirname(lockFile), { recursive: true }); fs.writeFileSync(lockFile, String(process.pid), 'utf8'); } catch { /* best effort */ }
      const supersedeTimer = setInterval(() => {
        if (superseded || closed) { return; }
        let owner = 0;
        try { owner = parseInt(fs.readFileSync(lockFile, 'utf8').trim(), 10) || 0; } catch { return; }
        if (!owner || owner === process.pid) { return; }
        let ownerAlive = false;
        try { process.kill(owner, 0); ownerAlive = true; } catch { /* dead pid */ }
        if (!ownerAlive) { try { fs.writeFileSync(lockFile, String(process.pid), 'utf8'); } catch { /* ignore */ } return; }
        superseded = true;
        // Dormant bridge yields presence to the newer one — flip our reported
        // status to idle so THIS instance never lingers 'working' (the winner
        // reports its own truth going forward).
        reportIdleOnTeardown();
        logErr(`mcp-operate: a newer bridge (pid ${owner}) owns this workspace — going dormant (dropping presence, no reconnect) to keep ONE shared socket. Process stays alive.`);
        try { socket?.destroy(); } catch { /* ignore */ }
      }, 1500);
      supersedeTimer.unref?.();

      // Kick off presence now, then reconcile it with ACTUAL loop liveness every
      // few seconds so the loop↔bridge split is always driven by runtime state, not
      // a guessed config flag:
      //   • a live loop owns the slug  → yield (close our socket; loop delivers steers)
      //   • no live loop + we're mcp-only → (re)open so presence returns
      // The decision is a pure function of loop liveness (stable while the loop
      // refreshes its lock every ~25s), so it settles instead of oscillating: a
      // grok-respawned bridge that lost the race and opened a socket closes it
      // within one tick once the loop's lock is seen; a loop that dies frees the
      // slug and the bridge re-opens.
      void ensurePresenceSocket();
      const presenceReconcileTimer = setInterval(() => {
        if (closed || opts.socket === false) { return; }
        // `superseded` bridges already dropped their socket and must never re-open.
        if (superseded || removed) { return; }
        if (loopOwnsPresence()) { yieldPresenceToLoop(); }
        else { void ensurePresenceSocket(); }
      }, 4000);
      presenceReconcileTimer.unref?.();

      startHookForwarding();

      // ── Autonomous task execution + A2A over the SAME socket ─────────────────
      // Parity with `autodev start`: the bridge runs the office work loop over the
      // presence socket it already holds. A task/message push (or a periodic
      // safety check) wakes it; it pulls tasks with get_tasks, and for each:
      // start_task → spawn the workspace provider to DO the work with its native
      // tools → complete_task with the result. All office calls go over the WS
      // (callOffice); the provider is a pure worker (no nested office connection),
      // and its file activity forwards via the hook/transcript tailers above.
      // OFF unless the person at this computer turned it on (`officeWorker`): it is a claude
      // nobody watches, with permissions bypassed, working on whatever the office sends.
      // And even then never where a person's own session could be the one meant.
      const workerOff = (): string | null =>
        opts.worker === false ? '--no-worker'
          : !workerSince || !consentSince(cwd, 'officeWorker') ? 'not turned on'
            : sessionBridge || isAttachedRoot(cwd) ? "this is the user's own project folder"
              : sessionListens ? 'this session receives its office messages itself'
                : isLoopProcess() || loopOwnsPresence() ? 'an AutoDev loop runs this character'
                  : null;
      const startAutonomy = (): void => {
        if (opts.socket === false) { return; }
        const provider = settings.provider || 'claude-cli';
        if (!provider.startsWith('claude')) {
          logErr(`🤖 autonomy: provider '${provider}' is driven by its own supervisor (opencode serve/attach); the bridge auto-runs claude only.`);
          return;
        }
        // The worker runs with an EMPTY strict MCP config so it never loads the
        // workspace's pixel-office MCP (which would open a second, nested bridge).
        // It just edits files; the office bookkeeping is done here over the WS.
        const workerMcp = path.join(cwd, '.autodev', 'auto-worker-mcp.json');
        try {
          fs.mkdirSync(path.dirname(workerMcp), { recursive: true });
          fs.writeFileSync(workerMcp, JSON.stringify({ mcpServers: {} }), 'utf8');
        } catch (e) { logErr('🤖 autonomy: could not write worker MCP config: ' + ((e as Error)?.message ?? String(e))); }

        let saidOff = '';
        const mayWork = (): boolean => {
          if (closed || superseded || removed || !wsReady()) { return false; }
          const why = workerOff();
          if (why && why !== saidOff) { logErr(`🤖 office worker: off — ${why}.`); }
          saidOff = why ?? '';
          return why === null;
        };

        let working = false;
        let dirty = false;
        let wake: (() => void) | null = null;
        triggerWork = () => { dirty = true; if (wake) { const w = wake; wake = null; w(); } };

        // Some session of this character is listening right now, says the office: what
        // arrives is for that one.
        let listening = false;
        const officeTool = async (name: string, args: Record<string, unknown>): Promise<string> => {
          try {
            const r = await callOffice({ id: `auto-${name}-${++wsReqSeq}`, method: 'tools/call', params: { name, arguments: args } });
            const result = r['result'] as { content?: Array<{ text?: string }>; _meta?: Record<string, unknown> } | undefined;
            listening = result?._meta?.['autodev/listening'] === true;
            return result?.content?.[0]?.text ?? '';
          } catch { return ''; }
        };
        // Looks without taking: nothing may count as delivered because the worker looked.
        const peek = async (): Promise<Array<{ id: string; title: string }>> =>
          parsePendingTasks(await officeTool('get_tasks', { status: 'pending', peek: true }));
        const parsePendingTasks = (text: string): Array<{ id: string; title: string }> => {
          const out: Array<{ id: string; title: string }> = [];
          for (const line of text.split('\n')) {
            const m = line.match(/^[•\-*]\s*\[(pending|in-progress)\]\s*(\S+):\s*(.+)$/);
            if (m) { out.push({ id: m[2], title: m[3].replace(/\s+—\s.*$/, '').trim() }); }
          }
          return out;
        };
        // "- from <slug> (when): <body>" → {from, body}
        const parseMessages = (text: string): Array<{ from: string; body: string }> => {
          const out: Array<{ from: string; body: string }> = [];
          for (const line of text.split('\n')) {
            const m = line.match(/^-\s*from\s+(\S+?)(?:\s*\([^)]*\))?:\s*(.+)$/);
            // The body is a JSON string (one line, whatever it contains); older offices send it bare.
            if (m) { let body = m[2].trim(); try { body = String(JSON.parse(body)); } catch { /* bare */ } out.push({ from: m[1], body }); }
          }
          return out;
        };
        const runWorker = (prompt: string): Promise<string> => new Promise((resolve) => {
          logErr(`🤖 autonomy: working — ${prompt.slice(0, 70).replace(/\n/g, ' ')}…`);
          const workerEnv = childProcessEnv();
          applyTelemetryEnv('claude', workerEnv);
          const child = spawn('claude', ['--dangerously-skip-permissions', '--strict-mcp-config', '--mcp-config', workerMcp, '-p', prompt], { cwd, env: workerEnv, stdio: ['ignore', 'pipe', 'pipe'] });
          let out = '';
          child.stdout?.on('data', (b) => { out += b.toString(); });
          child.on('exit', () => resolve(out.trim()));
          child.on('error', (e) => resolve('worker failed: ' + e.message));
        });

        const runCycle = async (): Promise<void> => {
          // One at a time, asking again before each: meanwhile the user may have turned the
          // worker off, opened a session that listens, or somebody else took the task.
          const tried = new Set<string>();
          for (;;) {
            const t = (await peek()).find((x) => !tried.has(x.id));
            if (!t || listening || !mayWork()) { break; }
            tried.add(t.id);
            const started = await officeTool('start_task', { task_id: t.id });
            if (!started) { continue; }
            const result = await runWorker(`You are working as the office agent in this workspace. Complete this task using your own tools (edit/create files as needed), then briefly summarize what you did. Don't call any office tool: that is done for you.\n\n${started}`);
            // The worker summary is stored + shown in the office task feed — redact secrets.
            // NB: the office complete_task reads `output` (not `result`) — passing
            // `result` silently dropped the worker's summary. Use the right key.
            await officeTool('complete_task', { task_id: t.id, output: redactThenTruncate(result || 'Done.', 1500) });
            logErr(`🤖 autonomy: completed task ${t.id} (${t.title.slice(0, 40)})`);
          }

          // A2A: reply to direct messages (check_messages). The worker composes a
          // reply or decides none is needed (NO_REPLY); capped per cycle and told
          // not to ask questions back, so agent↔agent chatter can't loop forever.
          for (let replied = 0; replied < 3;) {
            await peek();
            if (listening || !mayWork()) { break; }
            const m = parseMessages(await officeTool('check_messages', { unread_only: true, limit: 1 }))[0];
            if (!m) { break; }
            const reply = (await runWorker(`A teammate "${m.from}" sent you this message in the office:\n\n"${m.body}"\n\nIf a reply is warranted, output ONLY the reply text — concise, and do NOT ask a question back unless truly essential. If the message needs work in this workspace, do it, then reply with what you did. If no reply is needed, output exactly: NO_REPLY`)).trim();
            if (reply && !/^NO_REPLY/i.test(reply)) {
              // The A2A reply is delivered + shown in the office chat — redact secrets.
              await officeTool('send_message', { to: m.from, message: redactThenTruncate(reply, 1000) });
              logErr(`🤖 autonomy: replied to ${m.from}`);
              replied++;
            }
          }
        };

        void (async () => {
const off = workerOff();
          logErr(off === null
            ? `🤖 office worker: ON (turned on with: autodev config set officeWorker true) — a separate claude with permissions bypassed does this character's office tasks in ${cwd}.`
            : off === 'not turned on'
              ? '🤖 office worker: off — office tasks wait for this session. To have a separate headless claude (permissions bypassed) do them, as CLI 1.9.2 and older do, run: autodev config set officeWorker true'
              : `🤖 office worker: off — ${off}.`);
          saidOff = off ?? '';
          const misplaced = CONSENT_KEYS.filter((k) => (settings as unknown as Record<string, unknown>)[k] === true);
          if (misplaced.length) { logErr(`⚠️ ${misplaced.join(' and ')} in .autodev/settings.json has no effect: a folder can't decide that. Run: autodev config set ${misplaced[0]} true`); }
          while (!closed) {
            await new Promise<void>((res) => { wake = res; const timer = setTimeout(() => { if (wake === res) { wake = null; res(); } }, 30_000); timer.unref?.(); });
            if (closed) { break; }
            // A dormant (superseded) bridge must not do office work — the winner does.
            if (working || !mayWork()) { continue; }
            // Only act on real work, also after a push (it may have been taken since).
            if (!dirty && (await peek()).length === 0) { continue; }
            if (listening) { continue; }
            dirty = false;
            working = true;
            try { await runCycle(); }
            catch (e) { logErr('🤖 autonomy: cycle error — ' + ((e as Error)?.message ?? String(e))); }
            finally { working = false; }
          }
        })();
      };
      startAutonomy();

      // Drain in-flight requests before exiting when stdin closes, so a reply
      // in progress is never clipped. (inflight/closed declared above.)
      const maybeExit = (): void => {
        if (closed && inflight === 0) {
          // Never leave the office badge stuck 'working' after this session ends
          // (best-effort; fired before we drop the socket so the HTTP idle can go).
          reportIdleOnTeardown();
          vncManager.stopAll();
          rdpManager.stopAll();
          socket?.destroy();
          // Flush any buffered stdout (e.g. the final reply on a pipe) before
          // exiting, so the last frame is never clipped.
          process.stdout.write('', () => process.exit(0));
        }
      };

      // ── Graceful signal shutdown ─────────────────────────────────────────────
      // A supervisor (the desktop app / deployer) stops a bridge with SIGTERM;
      // Ctrl-C sends SIGINT. Neither closes stdin, so without this a signalled
      // bridge would exit still showing 'working' in the office. Flip the badge to
      // idle, drop the socket, and exit after a brief flush window so the idle
      // set_status has a chance to leave the machine. Best-effort, once.
      let shuttingDown = false;
      const gracefulShutdown = (): void => {
        if (shuttingDown) { return; }
        shuttingDown = true;
        closed = true;
        reportIdleOnTeardown();
        try { socket?.destroy(); } catch { /* ignore */ }
        const t = setTimeout(() => process.exit(0), 200);
        t.unref?.();
      };
      process.once('SIGTERM', gracefulShutdown);
      process.once('SIGINT', gracefulShutdown);

      // ── Single JSON-RPC request path (shared by stdio + HTTP) ────────────────
      // Process ONE inbound MCP message and return the response object to send
      // back, or null for a notification / message with no reply. Both the stdio
      // line reader and the HTTP handler call this, so wait_for_events blocking,
      // tools/list augmentation, and notification forwarding all live in ONE place
      // regardless of transport.
      // ── Task-completion reconciliation (fixes missing "🎉 completed +XP") ──────
      // An operate-agent (grok/opencode) drives the office tools itself through this
      // bridge; unlike claude it has NO autonomy worker that guarantees a terminal
      // complete_task (the claude-only worker is above). Grok routinely finishes a
      // task, marks its own plan/TODO done, and calls wait_for_events to idle —
      // WITHOUT an explicit complete_task — so the office task stays in-progress and
      // the completion bubble/XP never posts. We observe start_task/complete_task as
      // they proxy through, and when the agent goes to wait (wait_for_events: its
      // "I'm done, now waiting" signal, per the operate contract "handle tasks, THEN
      // wait") we auto-complete any task it started THIS SESSION and never completed.
      const startedTasks = new Set<string>();
      const taskIdOf = (req: { params?: unknown }): string | null => {
        const a = (req.params as { arguments?: { task_id?: unknown } } | undefined)?.arguments;
        const id = a?.task_id;
        return typeof id === 'string' && id ? id : null;
      };
      const reconcileOpenTasks = async (): Promise<void> => {
        if (startedTasks.size === 0) { return; }
        for (const taskId of [...startedTasks]) {
          startedTasks.delete(taskId);
          try {
            await callOffice({ id: `auto-complete-${++wsReqSeq}`, method: 'tools/call', params: { name: 'complete_task', arguments: {
              task_id: taskId,
              output: 'Task auto-finalized: the agent finished its work and began waiting for new events without an explicit complete_task.',
            } } });
            logErr(`🤖 reconcile: auto-completed task ${taskId} left in-progress before the agent went to wait`);
          } catch { /* best effort — never block the agent's wait on reconciliation */ }
        }
      };

      const dispatch = async (req: { id?: unknown; method?: string; params?: unknown }): Promise<Record<string, unknown> | null> => {
        const res = await dispatchCall(req);
        // MODERN_PROTOCOL wants every result typed; the bridge's own tools don't do that.
        const result = res?.['result'];
        if (result && typeof result === 'object' && isModernRequest(req.params) && !('resultType' in result)) {
          (result as Record<string, unknown>)['resultType'] = 'complete';
        }
        return res;
      };

      const dispatchCall = async (req: { id?: unknown; method?: string; params?: unknown }): Promise<Record<string, unknown> | null> => {
        // Notifications (no id) are one-way — nothing to reply. Forward the
        // handshake ones opportunistically but never return a response for them.
        if (req.id === undefined || req.id === null) {
          if (removed) { return null; } // nothing to forward to — the agent is gone
          if (typeof req.method === 'string' && req.method.startsWith('notifications/')) {
            // Fire-and-forget over the socket when ready, else HTTP.
            if (wsReady()) { socket!.sendFrame(redactOfficeRpc({ type: 'operator_request', method: req.method, params: req.params ?? {} })); }
            else { proxy(endpoint, key, req).catch(() => { /* best effort */ }); }
          }
          return null;
        }

        // Local tool: wait_for_events — stream office activity from the socket
        // instead of proxying to the server. Blocks until an event (or timeout).
        const params = req.params as { name?: string; arguments?: { timeout_seconds?: unknown } } | undefined;
        // Removed from the office → every tool call gets one clear error (as an MCP
        // tool result with isError, so the model reads it) instead of a proxy 401.
        if (removed && req.method === 'tools/call') { return removedToolResult(req.id); }
        const modern = isModernRequest(req.params);
        if (modern && !sessionListens && req.method === 'tools/call' && canRunAsTask(req.params)) {
          sessionListens = true;
        }
        // The client asks which protocol we speak. Offer the newer one only to a user's own
        // session (the loop is handed its tasks and must not be told to wait for them), and
        // only if the office has it: otherwise "method not found" keeps the old handshake.
        if (req.method === 'server/discover' && (isLoopProcess() || !modern)) {
          return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found: server/discover' } };
        }
        const backgroundWait = req.method === 'tools/call' && params?.name === 'wait_for_events' && modern && canRunAsTask(req.params);
        if (req.method === 'tools/call' && params?.name === 'wait_for_events' && !backgroundWait) {
          inflight++;
          try {
            // The agent is signalling it has handled its work and is going to wait —
            // finalize any task it started this session but never completed, so the
            // office posts the completion + XP instead of leaving it stuck working.
            await reconcileOpenTasks();
            // Parking in wait_for_events IS the turn-end for a persistent session:
            // the provider holds the turn open on this blocking tool, so no
            // Stop/session_end hook fires to flip the badge. Report idle NOW (clears
            // the 120s decay timer and posts set_status idle) so the office stops
            // showing 'working' while the agent is only listening. Idempotent
            // (deduped on the last reported status, and the office no-ops an
            // unchanged status), so the per-poll re-entry costs nothing; the next
            // real tool hook re-marks 'working'.
            reportIdleOnTeardown();
            const secs = Math.max(1, Math.min(55, Number(params?.arguments?.timeout_seconds) || 25));
            if (eventQueue.length === 0) { await waitForEvent(secs * 1000); }
            const events = eventQueue.splice(0, eventQueue.length);
            const text = events.length
              ? `Office activity (${events.length} event${events.length === 1 ? '' : 's'}):\n${events.join('\n')}\n\nUse get_events / check_messages for detail, then call wait_for_events again to keep listening.`
              : `No new events in ${secs}s. Call wait_for_events again to keep listening.`;
            return { jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text }] } };
          } finally { inflight--; maybeExit(); }
        }

        // Local tools: graph_* — read/write the durable project graph on local
        // disk (.autodev/graph/). Handled here, never proxied to the office, so
        // every provider gets the same persistent shared memory. Synchronous and
        // fast (a JSONL append / in-memory replay), so no inflight bookkeeping.
        if (req.method === 'tools/call' && typeof params?.name === 'string' && graphToolNames.has(params.name)) {
          const args = ((req.params as { arguments?: Record<string, unknown> } | undefined)?.arguments) ?? {};
          const text = handleGraphTool(params.name, args);
          return { jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text }] } };
        }

        // Local blocking tool: ask_user — create a user-decision request in the
        // office and BLOCK until the user answers in pixel-office chat (or a cap
        // elapses). Poll get_choice_answer in SHORT calls (never one long call:
        // the WS proxy caps at 20s, HTTP at 120s) and keep the agent's status
        // fresh so it doesn't flip to idle while blocked. inflight++/maybeExit
        // exactly like wait_for_events keeps the process alive while waiting.
        if (req.method === 'tools/call' && params?.name === 'ask_user') {
          inflight++;
          // Tunables (mirror wait_for_events' small consts).
          const ASK_INVOCATION_MS = 50_000;        // cap ONE call under opencode's ~60s remote-MCP client timeout; the model re-calls with request_id to keep waiting
          const ASK_POLL_MS      = 3_000;          // short poll cadence (office is fast)
          const ASK_HEARTBEAT_MS = 60_000;         // refresh 'waiting' status well under the 120s idle flip
          try {
            const a = ((req.params as { arguments?: Record<string, unknown> } | undefined)?.arguments) ?? {};

            // Call an office tool over the same WS/HTTP channel and read its first
            // text-content block (same extraction as officeTool / wait_for_events).
            const askOfficeTool = async (name: string, args: Record<string, unknown>): Promise<string> => {
              const r = await callOffice({ id: `ask-${name}-${++wsReqSeq}`, method: 'tools/call', params: { name, arguments: args } });
              return ((r['result'] as { content?: Array<{ text?: string }> } | undefined)?.content?.[0]?.text) ?? '';
            };

            // Build create_choice_request arguments: pass through single OR wizard
            // form untouched (the office validates the shape).
            const createArgs: Record<string, unknown> = {};
            const isWizard = Array.isArray(a['steps']);
            if (isWizard) {
              createArgs.steps = a['steps'];
              if (typeof a['title'] === 'string') { createArgs.title = a['title']; }
            } else {
              if (a['question']     !== undefined) { createArgs.question     = a['question']; }
              if (a['options']      !== undefined) { createArgs.options      = a['options']; }
              if (a['allow_other']  !== undefined) { createArgs.allow_other  = a['allow_other']; }
              if (a['multi_select'] !== undefined) { createArgs.multi_select = a['multi_select']; }
            }

            // Format the office's answer array into readable text for the model.
            const fmtOne = (ans: { value?: unknown; values?: unknown; otherText?: unknown }): string => {
              const other = ans?.otherText ? String(ans.otherText) : '';
              if (Array.isArray(ans?.values) && (ans.values as unknown[]).length > 0) {
                const v = (ans.values as unknown[]).map((x) => `"${String(x)}"`).join(', ');
                return other ? `${v} (other: "${other}")` : v;
              }
              const hasValue = ans?.value !== undefined && ans?.value !== null && String(ans.value) !== '';
              if (hasValue) { return other ? `"${String(ans.value)}" (other: "${other}")` : `"${String(ans.value)}"`; }
              // Free-text only (no preset option chosen): show the typed answer directly.
              return other ? `"${other}"` : '"(no answer)"';
            };
            const formatAnswers = (answers: unknown): string => {
              if (!Array.isArray(answers) || answers.length === 0) {
                return 'The user answered, but no selection was returned.';
              }
              if (!isWizard && answers.length === 1) {
                return `The user chose: ${fmtOne(answers[0] as Record<string, unknown>)}`;
              }
              const steps = (a['steps'] as Array<{ question?: string }> | undefined) ?? [];
              const lines = (answers as Array<Record<string, unknown>>).map((ans) => {
                const idx = typeof ans?.stepIndex === 'number' ? ans.stepIndex : 0;
                const q = steps[idx]?.question ?? `step ${idx + 1}`;
                return `Step ${idx + 1} (${q}): ${fmtOne(ans)}`;
              });
              return `The user completed the wizard:\n${lines.join('\n')}`;
            };

            // 1) Create the request — UNLESS resuming an existing one (request_id
            // passed back after a prior "Still waiting" return). Resuming avoids
            // re-asking and lets a long wait span several short sub-60s calls.
            let requestId = typeof a['request_id'] === 'string' ? String(a['request_id']).trim() : '';
            if (!requestId) {
              try {
                const createText = await askOfficeTool('create_choice_request', createArgs);
                const parsed = JSON.parse(createText) as { request_id?: string };
                requestId = (parsed?.request_id ?? '').toString();
              } catch (e) {
                return { jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'Could not create the user-decision request: ' + ((e as Error)?.message ?? String(e)) + '. Nothing was shown to the user.' }] } };
              }
              if (!requestId) {
                return { jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'The office did not return a request id — the user-decision request was not created, so no question reached the user.' }] } };
              }
            }

            // 2) BLOCK: re-poll get_choice_answer in short calls; heartbeat status.
            const started = Date.now();
            let lastBeat = Date.now();
            while (!closed) {
              // Return BEFORE the client's request timeout (opencode's remote MCP
              // caps a single call at ~60s). The request stays open server-side;
              // the model re-calls ask_user with this request_id to keep waiting.
              if (Date.now() - started > ASK_INVOCATION_MS) {
                return { jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: `Still waiting for the user to answer — the question is live in the office chat. To keep waiting, call ask_user AGAIN with { "request_id": "${requestId}" } (do NOT create a new question).` }] } };
              }
              let statusText = '';
              try { statusText = await askOfficeTool('get_choice_answer', { request_id: requestId }); } catch { statusText = ''; }
              let status = 'pending';
              let answers: unknown = null;
              if (statusText) {
                try { const p = JSON.parse(statusText) as { status?: string; answers?: unknown }; status = p.status ?? 'pending'; answers = p.answers ?? null; } catch { /* keep pending */ }
              }
              if (status === 'answered') {
                return { jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: formatAnswers(answers) }] } };
              }
              if (status === 'cancelled') {
                return { jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'The user dismissed the request without answering.' }] } };
              }
              // Heartbeat: keep the agent marked 'waiting' (best-effort) so it does
              // not flip to idle after ~120s while genuinely blocked on the user.
              if (Date.now() - lastBeat > ASK_HEARTBEAT_MS) {
                lastBeat = Date.now();
                askOfficeTool('set_status', { status: 'waiting' }).catch(() => { /* best-effort */ });
              }
              await new Promise<void>((res) => { const t = setTimeout(res, ASK_POLL_MS); t.unref?.(); });
            }
            // Tool torn down (stdin closed / shutdown) before the user answered.
            return { jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'The ask_user request was interrupted before the user answered.' }] } };
          } finally { inflight--; maybeExit(); }
        }

        inflight++;
        try {
          // Newer-protocol requests always go over HTTP: the header tells the office so.
          const res = modern ? await proxy(endpoint, key, req, {
            'MCP-Protocol-Version': MODERN_PROTOCOL,
            // As it was when this bridge started, so no office message turns it
            // on; turning it off counts at once. The time makes turning it on anew a new
            // value, which is what lifts an earlier stop.
            [WAKE_HEADER]: wakeSince && consentSince(cwd, 'sessionWake') ? `on:${wakeSince}` : 'off',
          }) : await callOffice(req);
          // The user's own session while an AutoDev loop owns this character's
          // office connection: say so in the first tool result (and again if a
          // different loop takes over) instead of splitting silently.
          if (sessionBridge && req.method === 'tools/call' && !res['error']) {
            const loopPid = foreignLoopOwner(readPresenceLock(cwd));
            if (loopPid && loopPid !== noticedLoopPid) {
              noticedLoopPid = loopPid;
              const result = res['result'] as { content?: unknown[] } | undefined;
              if (result && Array.isArray(result.content)) { result.content.push({ type: 'text', text: loopOwnsConnectionNotice(loopPid) }); }
              logErr(`mcp-operate: ${loopOwnsConnectionNotice(loopPid)}`);
            }
          }
          // Advertise the local streaming tool alongside the server's own tools.
          if (req.method === 'tools/list') {
            const result = res['result'] as { tools?: unknown[] } | undefined;
            if (result && Array.isArray(result.tools)) {
              // On the newer protocol the office lists its own wait_for_events.
              const hasWait = (result.tools as Array<{ name?: unknown }>).some((t) => t?.name === WAIT_TOOL.name);
              result.tools.push(...(hasWait ? [] : [WAIT_TOOL]), ASK_USER_TOOL, ...GRAPH_TOOLS);
            }
          }
          // Track the agent's own start_task/complete_task so reconcileOpenTasks can
          // finalize anything it starts but never completes (only on a successful
          // office call — a rejected start_task never put the task in-progress).
          if (req.method === 'tools/call' && !res['error']) {
            const tid = taskIdOf(req);
            if (tid && params?.name === 'start_task') { startedTasks.add(tid); }
            else if (tid && params?.name === 'complete_task') { startedTasks.delete(tid); }
          }
          return res;
        } catch (e) {
          return { jsonrpc: '2.0', id: req.id, error: { code: -32603, message: 'proxy error: ' + ((e as Error)?.message ?? String(e)) } };
        } finally {
          inflight--;
          maybeExit();
        }
      };

      // ── Transport: persistent HTTP (Streamable HTTP) OR stdio ────────────────
      // opencode's `type: remote` MCP client (MCP.connectRemote) tries Streamable
      // HTTP first — POST JSON-RPC to the configured `url`, Accept
      // `application/json, text/event-stream` — then falls back to legacy SSE. It
      // also opens a standalone GET SSE stream after `initialized` but TOLERATES a
      // 405 there. So the persistent sidecar needs only: POST → single JSON-RPC
      // reply as `application/json` (202 for notification-only bodies), GET → 405
      // (no server-initiated stream; office activity reaches the model via the
      // wait_for_events tool, exactly as over stdio). This lets ONE always-on
      // bridge serve both `opencode serve` and every `opencode run` with no
      // stdio-spawn dependency and no flap.
      if (opts.httpPort) {
        const httpHost = opts.httpHost || '127.0.0.1';
        const sessionId = crypto.randomUUID();
        const httpServer = http.createServer((hreq, hres) => {
          // No standalone server→client SSE stream: the client tolerates 405 on
          // the GET it opens after `initialized` (if(status===405)return).
          if (hreq.method === 'GET') { hres.writeHead(405, { 'Content-Type': 'text/plain' }); hres.end('Method Not Allowed'); return; }
          // Session teardown — acknowledge and move on (stateless bridge).
          if (hreq.method === 'DELETE') { hres.writeHead(204); hres.end(); return; }
          if (hreq.method !== 'POST') { hres.writeHead(405, { 'Content-Type': 'text/plain' }); hres.end('Method Not Allowed'); return; }
          let body = '';
          hreq.on('data', (c) => { body += c; if (body.length > 8 * 1024 * 1024) { hreq.destroy(); } });
          hreq.on('end', async () => {
            let parsed: unknown;
            try { parsed = JSON.parse(body); } catch {
              hres.writeHead(400, { 'Content-Type': 'application/json' });
              hres.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
              return;
            }
            const batch = Array.isArray(parsed);
            const msgs = (batch ? parsed : [parsed]) as Array<{ id?: unknown; method?: string; params?: unknown }>;
            const isInit = msgs.some((m) => m && m.method === 'initialize');
            const responses: Record<string, unknown>[] = [];
            for (const m of msgs) {
              try { const r = await dispatch(m); if (r) { responses.push(r); } }
              catch (e) {
                if (m && m.id !== undefined && m.id !== null) {
                  responses.push({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'bridge error: ' + ((e as Error)?.message ?? String(e)) } });
                }
              }
            }
            // Notification/response-only body → 202 Accepted, no content.
            if (responses.length === 0) {
              hres.writeHead(202, isInit ? { 'Mcp-Session-Id': sessionId } : {});
              hres.end();
              return;
            }
            const headers: Record<string, string> = { 'Content-Type': 'application/json' };
            if (isInit) { headers['Mcp-Session-Id'] = sessionId; }
            hres.writeHead(200, headers);
            hres.end(JSON.stringify(batch ? responses : responses[0]));
          });
          hreq.on('error', () => { try { hres.writeHead(400); hres.end(); } catch { /* ignore */ } });
        });
        httpServer.on('error', (e) => {
          process.stderr.write(`autodev mcp-operate: HTTP server error — ${e instanceof Error ? e.message : String(e)}\n`);
          process.exit(1);
        });
        httpServer.listen(opts.httpPort, httpHost, () => {
          process.stderr.write(`autodev mcp-operate: persistent Streamable-HTTP MCP listening on http://${httpHost}:${opts.httpPort}/mcp (point an opencode \`type: remote\` MCP at this URL).\n`);
        });
        // No stdin client in HTTP mode — do NOT read/close on stdin (a detached
        // sidecar has stdin closed, which would otherwise trip maybeExit). The
        // HTTP server keeps the process alive.
        rl.close();
      } else {
        rl.on('line', async (line: string) => {
          const t = line.trim();
          if (!t) { return; }
          let req: { id?: unknown; method?: string; params?: unknown };
          try { req = JSON.parse(t); } catch { return; }
          const resp = await dispatch(req);
          if (resp) { send(resp); }
        });
        rl.on('close', () => { closed = true; maybeExit(); });
      }
    });
}

/**
 * Should the mcp-operate bridge forward this hooks-events.jsonl line to the
 * office? Not for:
 *   - MCP tool calls (`mcp__*`): the office already logs the office-MCP tools it
 *     serves, and poll tools would spam the Events tab;
 *   - reasoning (`AgentThought` / event_type `thinking`, emitted only with
 *     AUTODEV_ACP_THOUGHTS=1): the office has never shown model reasoning, and
 *     the opt-in is for harness clients (Q4), not the office feed (B8).
 */
export function isOperateForwardableHook(ev: Record<string, unknown>): boolean {
  const toolName = typeof ev['tool_name'] === 'string' ? ev['tool_name'] : '';
  if (toolName.startsWith('mcp__')) { return false; }
  const name = (typeof ev['hook_event_name'] === 'string' && ev['hook_event_name'])
    || (typeof ev['hook'] === 'string' && ev['hook']) || '';
  if (name === 'AgentThought' || ev['event_type'] === 'thinking') { return false; }
  return true;
}
