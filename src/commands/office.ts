import * as fs from 'fs';
import * as path from 'path';
import { URL } from 'url';
import { spawn, ChildProcess } from 'child_process';
import { Command } from 'commander';
import { log } from '../logger';
import { applyWsUrl } from '../connect';
import { fetchJsonAuth, preflight } from '../core/officeAuth';
import { applyLeaderFlag } from '../core/officeLeader';
import { DEFAULT_BASE_URL, loadUserConfig } from '../core/userConfig';
import { isUserStopped } from '../core/stopMarker';
import { prepareOfficeDir, resolveOfficeLocation, safeSeg } from '../core/officeRoot';
import { mergeSettingsForRoot } from '../core/settingsLoader';
import { redactSecrets, redactUrl } from '../core/redactSecrets';
import { modelKeyForProvider, resolveRunnerProvider, runnerDefaultsFromConfig } from '../core/runnerDefaults';

// ---------------------------------------------------------------------------
// `autodev office <slug>` — run a WHOLE office with one command.
//
// A non-technical user creates an office (with N characters) in the pixel-office
// web UI, then runs `autodev office <slug>` here. This THIN orchestration layer:
//   1. lists the office's characters via the pixel-office HTTP API,
//   2. for each character, fetches its per-agent credentials and binds a
//      dedicated workspace with the EXISTING single-agent machinery
//      (`applyWsUrl`, the same code path `autodev connect --url` uses), then
//   3. spawns the EXISTING `autodev start` loop as a child process per
//      character (the loop is a blocking singleton — one loop = one process).
//
// A lightweight watcher re-lists the office every N seconds and auto-starts any
// NEW character that appears later in the web — so agents created after launch
// just come online with no extra command. Ctrl-C stops every spawned loop.
//
// No new binding/loop logic is invented here; this is pure orchestration over
// existing pieces.
// ---------------------------------------------------------------------------

// Office rows store a provider FAMILY name ('grok'/'claude') OR a full variant.
// `autodev start -p` needs a VALID id — the bare family is rejected ("Unknown
// provider"), so normalise it. Mirrors toAutodevProvider in the desktop app
// (autodev-app/src/main/pixelOffice.ts).
const VALID_PROVIDERS = new Set([
  'claude-cli', 'claude-tui', 'copilot-cli', 'copilot-sdk',
  'opencode-cli', 'opencode-sdk', 'grok-cli', 'grok-tui', 'grok-acp',
  'dummy',
]);

// Returns '' for an empty/absent provider so the caller can fall through to the
// user's default runner (core/runnerDefaults) before the built-in claude-cli.
export function toAutodevProvider(provider?: string): string {
  const p = String(provider ?? '').trim();
  if (!p) { return ''; }
  if (VALID_PROVIDERS.has(p)) { return p; }
  const l = p.toLowerCase();
  if (l.startsWith('dummy'))    { return 'dummy'; }
  if (l.startsWith('grok'))     { return 'grok-tui'; }
  if (l.startsWith('claude'))   { return 'claude-cli'; }
  if (l.startsWith('opencode')) { return 'opencode-cli'; }
  if (l.startsWith('copilot'))  { return 'copilot-cli'; }
  return 'claude-cli';
}

interface RosterAgent {
  id: string;
  slug: string;
  name: string;
  isConnected: boolean;
  provider?: string;
  model?: string;
  /** Server-flagged team leader (GET /agents rows carry `isLeader`). */
  isLeader?: boolean;
}

interface CredentialsData {
  wsUrl?: string;
  slug?: string;
  apiKey?: string;
}

/** Normalise the /agents roster response (data[] | data.agents[] | agents[] | bare array). */
function normalizeRoster(json: unknown): RosterAgent[] {
  const raw = json as { data?: unknown; agents?: unknown };
  let list: unknown = [];
  if (Array.isArray(raw?.data)) { list = raw.data; }
  else if (Array.isArray((raw?.data as { agents?: unknown })?.agents)) { list = (raw.data as { agents: unknown[] }).agents; }
  else if (Array.isArray(raw?.agents)) { list = raw.agents; }
  else if (Array.isArray(json)) { list = json; }
  return (list as Record<string, unknown>[]).map((a) => ({
    id: String(a.id),
    slug: String(a.slug ?? a.id),
    name: String(a.name ?? a.slug ?? a.id),
    isConnected: Boolean(a.isConnected ?? (a as { online?: unknown }).online),
    provider: a.provider != null ? String(a.provider) : undefined,
    model: typeof a.model === 'string' && a.model.trim() ? a.model.trim() : undefined,
    // undefined when the server doesn't send the flag at all (older pixel-office),
    // so the ★ can fall back to the leader id the leader step reported.
    isLeader: typeof a.isLeader === 'boolean' ? a.isLeader
      : typeof a.is_leader === 'boolean' ? a.is_leader : undefined,
  }));
}

/** Prefix every line of a child's output with the character name. */
function pipePrefixed(stream: NodeJS.ReadableStream | null, name: string, sink: (line: string) => void): void {
  if (!stream) { return; }
  let buf = '';
  stream.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      sink(`[${name}] ${buf.slice(0, nl)}`);
      buf = buf.slice(nl + 1);
    }
  });
  stream.on('end', () => { if (buf.trim()) { sink(`[${name}] ${buf}`); } });
}

export function officeCommand(program: Command): void {
  program
    .command('office <slug>')
    .description('Run a WHOLE pixel-office: bind + start every character, and auto-start new ones as they appear')
    .option('--url <baseUrl>', 'Pixel-office base URL (e.g. https://app.pixeloffice.org)', process.env.AUTODEV_SERVER_URL)
    .option('--token <token>', 'Personal-access token (pat_…) minted by the office owner', process.env.AUTODEV_OFFICE_TOKEN ?? process.env.AUTODEV_PAT)
    .option('--base-dir <dir>', 'Office folder for per-character workspaces (default: $AUTODEV_WORKSPACE_ROOT/<slug>, else config workspaceRoot/<slug>, else ~/.autodev/offices/<slug>)')
    .option('-p, --provider <provider>', 'Force this provider for every character (default: each agent\'s configured provider, else your `autodev defaults` runner, else claude-cli)')
    .option('-m, --model <model>', 'Force this model for every character (default: each agent\'s model, else your `autodev defaults` model, else the runner\'s own)')
    .option('--interval <seconds>', 'Watcher poll interval for new characters (default 15; 0 disables the watcher)', '15')
    .option('--no-watch', 'Do not keep watching for new characters after the initial launch')
    // Both defined → commander leaves opts.leader UNDEFINED unless one is passed,
    // so "no flag" can fall through to the office's stored preference.
    .option('--leader', 'Ensure the office has a team leader before spawning: keeps an existing one, else the server picks the best-suited agent or adds a dedicated Lead')
    .option('--no-leader', 'Don\'t add a team leader (an existing one is kept)')
    .action(async (slug: string, opts: {
      url?: string; token?: string; baseDir?: string; provider?: string; model?: string; interval: string; watch: boolean;
      leader?: boolean;
    }) => {
      // Flags (and their env defaults) win; otherwise fall back to the stored
      // `autodev login` config (~/.autodev/config.json), then the prod default URL.
      const stored = loadUserConfig();
      const base = String(opts.url ?? stored.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
      const token = String(opts.token ?? stored.token ?? '');
      if (!token) {
        log.error('Not logged in. Run `autodev login` first, or pass --token=<pat_…> (and --url).');
        process.exit(1);
      }

      const loc = resolveOfficeLocation(slug, {
        baseDir: opts.baseDir,
        config: stored,
        warn: (m) => log.warn(m),
      });
      const prepared = prepareOfficeDir(loc);
      if (!prepared.ok) {
        log.error(prepared.error);
        process.exit(1);
      }
      const root = loc.dir;

      // Only an explicit 0 disables the watcher; a malformed value warns and falls
      // back to the default cadence rather than silently turning polling off.
      let intervalSec = 15;
      if (opts.interval !== undefined) {
        const n = parseInt(opts.interval, 10);
        if (Number.isNaN(n)) { log.warn(`Invalid --interval '${opts.interval}' — using ${intervalSec}s.`); }
        else { intervalSec = Math.max(0, n); }
      }
      const watch = opts.watch && intervalSec > 0;

      // Locate the compiled CLI entry so children reliably run THIS build's
      // `autodev start` even when `autodev` is not on PATH (dev/source runs).
      // This file compiles to out/commands/office.js → cli.js is one level up.
      const cliJs = path.join(__dirname, '..', 'cli.js');

      log.section('🏢 AutoAIDev — Run the whole office');
      log.info(`Office    : ${slug}`);
      log.info(`Server    : ${redactUrl(base)}`);
      log.info(`Workspaces: ${root}`);
      log.info(watch ? `Watcher   : every ${intervalSec}s (auto-starts new characters)` : 'Watcher   : off');
      log.plain('');

      // Preflight: confirm the server is reachable and the token is valid before
      // spawning any loops. Green ✓ on success, red ✗ + non-zero exit otherwise.
      const pf = await preflight(base, token);
      if (!pf.ok) {
        log.error(`✗ ${pf.reason} — run \`autodev login\``);
        process.exit(1);
      }
      const who = pf.who ? `as ${pf.who} ` : '';
      const nOffices = typeof pf.offices === 'number' ? `· ${pf.offices} office${pf.offices === 1 ? '' : 's'}` : '';
      log.success(`✓ connected ${who}${nOffices}`.trim());

      // Team leader (optional) — BEFORE the first roster fetch, so a Lead the
      // server creates here is listed and spawned like every other character.
      // Never aborts the launch; an existing leader is always kept.
      const leaderStep = await applyLeaderFlag({
        base, token, slug, flag: opts.leader,
        log: { success: (m) => log.success(m), warn: (m) => log.warn(m), gray: (m) => log.gray(m) },
      });
      // The roster's own `isLeader` wins (it follows leader changes made in the web
      // while we watch); the id from the leader step is only a fallback for an
      // older server whose rows carry no flag.
      const leaderId = leaderStep.leaderAgentId;
      const star = (a: RosterAgent): string => ((a.isLeader ?? (leaderId !== null && a.id === leaderId)) ? '★ ' : '');
      log.plain('');

      // agentId → running child loop. Presence in this map means "we started it";
      // it gates both duplicate spawns and the block-if-already-running check.
      const children = new Map<string, { child: ChildProcess; name: string }>();
      // Reserved WHILE a character's async bind is in flight (before it lands in
      // `children`). The watcher's setInterval does not await the prior poll, so a
      // slow creds fetch could let the next poll see children.has()===false and
      // spawn a SECOND loop in the same workspace. `starting` is the synchronous
      // reservation that closes that TOCTOU window.
      const starting = new Set<string>();
      const notedOnline = new Set<string>();
      // Characters the user explicitly STOPPED (a `.autodev/stopped` marker in
      // their workspace). We must not respawn these — logged once each to avoid
      // spamming the watcher output every poll.
      const notedStopped = new Set<string>();
      let stopping = false;

      // Never send the agent token to a host the user didn't point us at. Mirrors
      // the app's safeWsUrl: force the ws host to the trusted --url base, require
      // wss for any non-local host (no plaintext token off-box). A malicious office
      // response therefore can't redirect the token-bearing presence socket.
      const safeWsUrl = (rawWs: string): string | null => {
        let ws: URL, b: URL;
        try { ws = new URL(rawWs); b = new URL(base); } catch { return null; }
        if (ws.protocol !== 'ws:' && ws.protocol !== 'wss:') return null;
        if (ws.host !== b.host) ws.host = b.host;   // pin to the trusted base host
        const isLocal = ws.hostname === 'localhost' || ws.hostname === '127.0.0.1' || ws.hostname === '::1';
        if (ws.protocol === 'ws:' && (!isLocal || b.protocol === 'https:')) ws.protocol = 'wss:';
        return ws.toString();
      };

      const startAgent = async (a: RosterAgent): Promise<void> => {
        if (children.has(a.id) || starting.has(a.id)) return; // already running / in flight
        starting.add(a.id);
        try {
          const dir = path.join(root, safeSeg(a.slug));
          // Sandbox-escape guard: the workspace must stay under root.
          const resolved = path.resolve(dir);
          if (resolved !== root && !resolved.startsWith(root + path.sep)) {
            log.error(`  ${a.name}: refused workspace path outside base dir (${resolved})`);
            return;
          }
          // Runner precedence: -p > the character's own provider > the user's
          // default runner (~/.autodev/config.json, set by the app or
          // `autodev defaults`) > built-in claude-cli. Matches the app's spawnOffice.
          const provider = resolveRunnerProvider({
            flag: toAutodevProvider(opts.provider),
            agent: toAutodevProvider(a.provider),
            user: runnerDefaultsFromConfig(loadUserConfig()).provider,
            builtIn: 'claude-cli',
          }).provider;
          try {
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
            // Fetch this character's credentials → ready-made wsUrl (token+endpoint).
            const credsRes = await fetchJsonAuth<{ success?: boolean; data?: CredentialsData; error?: string }>(
              `${base}/api/offices/${encodeURIComponent(slug)}/agents/${encodeURIComponent(a.id)}/credentials`,
              token,
            );
            const rawWs = credsRes?.data?.wsUrl;
            if (!credsRes?.success || !rawWs) {
              log.error(`  ${a.name}: no credentials (${credsRes?.error ?? 'missing wsUrl'})`);
              return;
            }
            const wsUrl = safeWsUrl(rawWs);
            if (!wsUrl) {
              log.error(`  ${a.name}: refused unsafe wsUrl (not ws/wss)`);
              return;
            }
            // Bind the workspace with the EXISTING single-agent machinery: writes
            // .autodev/settings.json, installs hooks, wires the office MCP server,
            // grants MCP permissions AND marks the workspace Claude-trusted.
            applyWsUrl(dir, wsUrl);
            // The character's own model (set in the office) is a per-agent setting:
            // persist it under the runner's model key, exactly like the app's
            // spawnOffice writeModel. Empty → left alone, so the child `start` falls
            // back to the user's default model, then the runner's own.
            const mKey = modelKeyForProvider(provider);
            if (mKey && a.model) { mergeSettingsForRoot(dir, { [mKey]: a.model }); }
          } catch (err) {
            log.error(`  ${a.name}: bind failed — ${(err as Error).message}`);
            return;
          }

          // Spawn the EXISTING start loop as its own process (blocking singleton).
          // AUTODEV_EXIT_WITH_PARENT=1 ⇒ the child reaps itself if we die.
          const startArgs = [cliJs, 'start', dir, '-p', provider];
          if (opts.model && opts.model.trim()) { startArgs.push('--model', opts.model.trim()); }
          const child = spawn(process.execPath, startArgs, {
            env: { ...process.env, AUTODEV_EXIT_WITH_PARENT: '1' },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          children.set(a.id, { child, name: a.name });
          log.success(`  ▶ ${star(a)}${a.name} (${provider}) → ${dir}`);
          pipePrefixed(child.stdout, a.name, (line) => log.plain(line));
          pipePrefixed(child.stderr, a.name, (line) => log.gray(line));
          child.on('exit', (code, sig) => {
            children.delete(a.id);
            if (!stopping) {
              log.warn(`  ⏹ ${a.name} loop exited (${sig ?? code}). It will be re-started on the next poll if still offline.`);
            }
          });
          child.on('error', (e) => {
            children.delete(a.id);
            log.error(`  ${a.name}: failed to spawn loop — ${e.message}`);
          });
        } finally {
          // Release the reservation: from here `children` (or its absence on failure)
          // is the source of truth again.
          starting.delete(a.id);
        }
      };

      const poll = async (initial = false): Promise<void> => {
        if (stopping) { return; }
        let roster: RosterAgent[];
        try {
          const json = await fetchJsonAuth<unknown>(`${base}/api/offices/${encodeURIComponent(slug)}/agents`, token);
          roster = normalizeRoster(json);
        } catch (err) {
          const msg = (err as Error).message;
          // A bad/expired token is permanent — fail loudly on the FIRST fetch rather
          // than reporting a clean exit (no-watch) or retrying a dead credential forever.
          if (initial && /HTTP 40[13]|Auth failed|Unauthor|Forbidden/i.test(msg)) {
            log.error(`${redactSecrets(redactUrl(msg))}\nCheck --token (or AUTODEV_OFFICE_TOKEN) and --url.`);
            process.exit(1);
          }
          log.warn(`Roster fetch failed (will retry): ${redactSecrets(redactUrl(msg))}`);
          return;
        }
        for (const a of roster) {
          if (children.has(a.id) || starting.has(a.id)) { continue; } // running / in flight
          if (a.isConnected) {                           // online elsewhere — don't flap its WS
            if (!notedOnline.has(a.id)) {
              log.gray(`  • ${star(a)}${a.name} already online elsewhere — skipping.`);
              notedOnline.add(a.id);
            }
            continue;
          }
          notedOnline.delete(a.id);
          // Honor a user Stop: while the workspace carries a `.autodev/stopped`
          // marker (written by the desktop app's Stop), do NOT respawn it —
          // otherwise the watcher resurrects a deliberately-stopped agent ~15s
          // later. Cleared only by an explicit start.
          const dir = path.join(root, safeSeg(a.slug));
          if (isUserStopped(dir)) {
            if (!notedStopped.has(a.id)) {
              log.gray(`  • ${star(a)}${a.name} was stopped by the user — not restarting (start it to resume).`);
              notedStopped.add(a.id);
            }
            continue;
          }
          notedStopped.delete(a.id);
          await startAgent(a);
        }
      };

      // Graceful shutdown: SIGINT stops every spawned loop, then exits.
      const shutdown = (): void => {
        if (stopping) { process.exit(130); }
        stopping = true;
        log.warn(`\n⏹  Stopping ${children.size} office loop(s)…`);
        for (const { child } of children.values()) {
          try { child.kill('SIGINT'); } catch { /* ignore */ }
        }
        setTimeout(() => process.exit(0), 2000).unref();
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);

      await poll(true);
      if (children.size === 0 && !watch) {
        log.warn('No characters started. Nothing to run.');
        process.exit(0);
      }
      log.gray(watch ? 'Press Ctrl+C to stop all loops. Watching for new characters…\n' : 'Press Ctrl+C to stop all loops.\n');

      if (watch) {
        const timer = setInterval(() => { void poll(); }, intervalSec * 1000);
        timer.unref?.();
        // Keep the process alive even if every child temporarily exits.
        await new Promise<never>(() => { /* runs until SIGINT */ });
      } else {
        // No watcher: stay alive while children run so SIGINT can reap them.
        await new Promise<never>(() => { /* runs until SIGINT */ });
      }
    });
}
