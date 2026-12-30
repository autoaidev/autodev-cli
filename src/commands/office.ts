import * as fs from 'fs';
import * as path from 'path';
import { URL } from 'url';
import { spawn, ChildProcess } from 'child_process';
import { Command } from 'commander';
import { log } from '../logger';
import { applyWsUrl } from '../connect';
import { fetchJsonAuth, preflight, HttpError } from '../core/officeAuth';
import { applyLeaderFlag, setOfficeLeader } from '../core/officeLeader';
import { DEFAULT_BASE_URL, loadUserConfig } from '../core/userConfig';
import { isUserStopped } from '../core/stopMarker';
import { parseRosterResponse, planRosterChanges, type RosterAgent } from '../core/officeRoster';
import { prepareOfficeDir, resolveOfficeLocation, safeSeg } from '../core/officeRoot';
import { characterFolderEntry, characterFolderMode, characterFoldersPath, readCharacterFoldersStrict, type CharacterFolderEntry } from '../core/characterFolders';
import { ATTACHED_ENV, ensureAttachedIgnoreConfirmed } from '../core/attachedFolder';
import { loadSettingsForRoot, mergeSettingsForRoot } from '../core/settingsLoader';
import { redactSecrets, redactUrl } from '../core/redactSecrets';
import { modelKeyForProvider, resolveRunnerProvider, runnerDefaultsFromConfig } from '../core/runnerDefaults';
import { installShutdownSignals, onShutdown, shutdownTimeoutMs } from '../core/shutdown';
import { ownScriptEnv } from '../core/childEnv';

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
// just come online with no extra command — and stops the loop of any character
// that was REMOVED from the office (e.g. by the team leader's remove_agent tool).
// Ctrl-C stops every spawned loop.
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

interface CredentialsData {
  wsUrl?: string;
  slug?: string;
  apiKey?: string;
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

/** Flags that only matter when the office is STARTED (as typed on the command line). */
const LAUNCH_ONLY_FLAGS: Array<[string, string]> = [
  ['provider', '-p/--provider'], ['model', '-m/--model'], ['baseDir', '--base-dir'],
  ['interval', '--interval'], ['watch', '--no-watch'], ['leader', '--leader/--no-leader'],
];

/** Which launch-only flags the user passed (commander's value source is 'cli'). */
export function launchOnlyFlagsGiven(sourceOf: (name: string) => string | undefined): string[] {
  return LAUNCH_ONLY_FLAGS.filter(([name]) => sourceOf(name) === 'cli').map(([, flag]) => flag);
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
    // Change the leader at any time, then exit (nothing is spawned). Owner-only.
    .option('--set-leader <agent>', 'Make this character the team leader (name, slug or id; case-insensitive) and exit')
    .option('--clear-leader', 'Remove the team leader (the office then has none) and exit')
    .action(async (slug: string, opts: {
      url?: string; token?: string; baseDir?: string; provider?: string; model?: string; interval: string; watch: boolean;
      leader?: boolean; setLeader?: string; clearLeader?: boolean;
    }, cmd: Command) => {
      // The supervisor serves attached AND default characters — AUTODEV_ATTACHED
      // is only ever set per attached child (below), never process-wide here.
      delete process.env[ATTACHED_ENV];
      // Flags (and their env defaults) win; otherwise fall back to the stored
      // `autodev login` config (~/.autodev/config.json), then the prod default URL.
      const stored = loadUserConfig();
      const base = String(opts.url ?? stored.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
      const token = String(opts.token ?? stored.token ?? '');
      if (!token) {
        log.error('Not logged in. Run `autodev login` first, or pass --token=<pat_…> (and --url).');
        process.exit(1);
      }

      // --set-leader / --clear-leader: change the leader and exit — no workspace,
      // no loops. Running loops are not restarted (the server tells them).
      if (opts.setLeader !== undefined || opts.clearLeader) {
        if (opts.setLeader !== undefined && opts.clearLeader) {
          log.error('Use either --set-leader <agent> or --clear-leader, not both.');
          process.exit(1);
        }
        // Launch-only flags mean nothing here — refuse them rather than silently
        // ignore them (the user may think the office is being started).
        const launchOnly = launchOnlyFlagsGiven((name) => cmd.getOptionValueSource(name));
        if (launchOnly.length) {
          log.error(`${launchOnly.join(', ')} ${launchOnly.length === 1 ? 'applies' : 'apply'} when starting the office; --set-leader / --clear-leader only change the leader and exit. Run them separately.`);
          process.exit(1);
        }
        if (opts.setLeader !== undefined && !opts.setLeader.trim()) {
          log.error('--set-leader needs a character name, slug or id.');
          process.exit(1);
        }
        const r = await setOfficeLeader({
          base, token, slug, target: opts.clearLeader ? null : String(opts.setLeader),
          log: { success: (m) => log.success(m), warn: (m) => log.warn(m), gray: (m) => log.gray(m), error: (m) => log.error(m) },
        });
        process.exit(r.code);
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
      const children = new Map<string, { child: ChildProcess; name: string; dir: string; attachedPath: string | null }>();
      // Loops stopped because their PLACEMENT changed, still shutting down. They
      // count as running for the plan, so the new placement starts only after
      // the old loop has gone (never two loops on one slug at once).
      const draining = new Map<string, ChildProcess>();
      // Reserved WHILE a character's async bind is in flight (before it lands in
      // `children`). The watcher's setInterval does not await the prior poll, so a
      // slow creds fetch could let the next poll see children.has()===false and
      // spawn a SECOND loop in the same workspace. `starting` is the synchronous
      // reservation that closes that TOCTOU window.
      // id → name, so a removal that lands mid-bind can be logged by name.
      const starting = new Map<string, string>();
      // In-flight starts whose character vanished from the roster: startAgent
      // checks this after its async bind and bails before spawning.
      const cancelledStarts = new Set<string>();
      // Children we stopped because their character was removed (quiet exit log,
      // SIGKILL escalation timer cleared on exit).
      const removedChildren = new WeakSet<ChildProcess>();
      const REMOVE_KILL_GRACE_MS = 10_000;
      let notedEmptyRoster = false;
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

      // A character's workspace: the folder the user attached it to in the app
      // (~/.autodev/character-folders.json, by agent id), else <office>/<slug>.
      // Read STRICTLY each time (the app edits it live). A file that exists but
      // does not parse means we can't tell which characters are attached to one
      // of the user's folders — those are refused, never placed in the default
      // folder (matches the app).
      type Placement = { kind: 'corrupt'; error: string } | { kind: 'attached'; entry: CharacterFolderEntry } | { kind: 'default' };
      const placementFor = (a: RosterAgent): Placement => {
        const r = readCharacterFoldersStrict();
        if (!r.ok) { return { kind: 'corrupt', error: r.error }; }
        const entry = characterFolderEntry(r.data, slug, a.id, a.slug);
        return entry ? { kind: 'attached', entry } : { kind: 'default' };
      };
      const workspaceFor = (a: RosterAgent): string => {
        const p = placementFor(a);
        return p.kind === 'attached' ? p.entry.path : path.join(root, safeSeg(a.slug));
      };
      const isDir = (p: string): boolean => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
      // Logged once per character (the watcher re-tries every poll).
      const notedSkip = new Map<string, string>();
      // Characters the server refused credentials for with 409 (cloud teammates).
      const cloudIds = new Set<string>();
      const skipOnce = (a: RosterAgent, key: string, msg: string, level: 'error' | 'gray' = 'error'): void => {
        if (notedSkip.get(a.id) === key) { return; }
        notedSkip.set(a.id, key);
        if (level === 'error') { log.error(msg); } else { log.gray(msg); }
      };

      // Characters whose bind was REFUSED (bind error, or attached settings.json
      // that can't be updated), keyed by their settings file's size+mtime: no
      // credential refetch / retry every poll — only once that file changes.
      const refusedBind = new Map<string, string>();
      const settingsKey = (d: string): string => {
        try { const st = fs.statSync(path.join(d, '.autodev', 'settings.json')); return `${st.size}:${st.mtimeMs}`; }
        catch { return 'none'; }
      };
      const refuse = (a: RosterAgent, d: string, msg: string): void => {
        const key = settingsKey(d);
        refusedBind.set(a.id, key);
        skipOnce(a, `bind:${key}`, msg);
      };

      const startAgent = async (a: RosterAgent): Promise<void> => {
        if (children.has(a.id) || starting.has(a.id)) return; // already running / in flight
        starting.set(a.id, a.name);
        cancelledStarts.delete(a.id);
        try {
          const placement = placementFor(a);
          if (placement.kind === 'corrupt') {
            skipOnce(a, 'corrupt', `  ${a.name}: not started — ${characterFoldersPath()} can't be read (${placement.error}), so AutoDev can't tell whether this character works in one of your folders. Fix or remove that file (the AutoDev app rewrites it).`);
            return;
          }
          const attached = placement.kind === 'attached' ? placement.entry : null;
          const dir = attached?.path ?? path.join(root, safeSeg(a.slug));
          if (attached && characterFolderMode(attached) === 'session') {
            // The user's OWN session in that folder IS this character (its
            // .mcp.json bridge) — no loop, and never a default-folder fallback.
            skipOnce(a, 'session', `  • ${a.name} is operated by your own session in ${dir} — no loop started`, 'gray');
            return;
          }
          if (attached) {
            // The user's own folder (chosen in the app): never create it, never
            // move it — a missing one is reported, not recreated.
            if (!isDir(dir)) {
              log.error(`  ${a.name}: its folder ${dir} doesn't exist any more — choose another folder (or reset to the default) in the AutoDev app.`);
              return;
            }
            // FAIL CLOSED: `.autodev/` (about to hold the agent key) must be
            // provably invisible to git — also for a folder inside a parent repo.
            const ex = ensureAttachedIgnoreConfirmed(dir, attached.gitExclude === false ? 'off' : 'exclude');
            if (!ex.ok) {
              skipOnce(a, 'exclude', `  ${a.name}: not started — ${ex.reason}. AutoDev won't put the agent key in ${dir}/.autodev/ until git ignores it.`);
              return;
            }
          } else {
            // Sandbox-escape guard: the workspace must stay under root.
            const resolved = path.resolve(dir);
            if (resolved !== root && !resolved.startsWith(root + path.sep)) {
              log.error(`  ${a.name}: refused workspace path outside base dir (${resolved})`);
              return;
            }
          }
          // Runner precedence: -p > the character's own provider > the user's
          // default runner (~/.autodev/config.json, set by the app or
          // `autodev defaults`) > built-in claude-cli. Matches the app's spawnOffice.
          // Refused before and its settings file is unchanged → nothing new to try.
          if (refusedBind.has(a.id)) {
            if (refusedBind.get(a.id) === settingsKey(dir)) { return; }
            refusedBind.delete(a.id); // changed → retry once
          }
          const provider = resolveRunnerProvider({
            flag: toAutodevProvider(opts.provider),
            agent: toAutodevProvider(a.provider),
            user: runnerDefaultsFromConfig(loadUserConfig()).provider,
            builtIn: 'claude-cli',
          }).provider;
          try {
            if (!attached) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); }
            // Fetch this character's credentials → ready-made wsUrl (token+endpoint).
            let credsRes: { success?: boolean; data?: CredentialsData; error?: string };
            try {
              credsRes = await fetchJsonAuth<{ success?: boolean; data?: CredentialsData; error?: string }>(
                `${base}/api/offices/${encodeURIComponent(slug)}/agents/${encodeURIComponent(a.id)}/credentials`,
                token,
              );
            } catch (err) {
              // 409 = the server refuses local credentials: a cloud teammate on its own VM.
              if (err instanceof HttpError && err.status === 409) {
                cloudIds.add(a.id);
                skipOnce(a, 'cloud', `  • skipping ${a.name}: runs on a cloud VM`, 'gray');
                return;
              }
              throw err;
            }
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
            if (attached) {
              // Attached to the user's own project → LOW-FOOTPRINT mode, marked
              // BEFORE the bind so every step below honours it (same keys the app
              // writes): .autodev/ goes into .git/info/exclude FIRST (it is about
              // to hold the agent key) whatever gitIgnoreMode says; .gitignore is
              // never edited; no auto-start of a loop by the extension (M6).
              const mode = attached.gitExclude === false ? 'off' : 'exclude';
              mergeSettingsForRoot(dir, { attachedFolder: true, gitIgnoreMode: mode, autoStartLoop: false });
              // FAIL CLOSED: the merge refuses (and swallows) a JSONC / unparseable
              // settings.json. Without attached mode ON DISK, the bind below would
              // run in normal mode in the user's folder — skip with no writes.
              if (loadSettingsForRoot(dir).attachedFolder !== true) {
                refuse(a, dir, `  ${a.name}: not started — ${path.join(dir, '.autodev', 'settings.json')} couldn't be updated (it has comments or doesn't parse), so AutoDev can't mark the folder as attached. Fix or remove that file; nothing else was written.`);
                return;
              }
            }
            // Bind the workspace with the EXISTING single-agent machinery: writes
            // .autodev/settings.json, installs hooks, wires the office MCP server.
            // In an attached folder all of that stays under .autodev/ (per-process
            // provider config); otherwise it also grants MCP permissions and marks
            // the workspace Claude-trusted.
            applyWsUrl(dir, wsUrl, attached ? { attached: true } : {});
            // The character's own model (set in the office) is a per-agent setting:
            // persist it under the runner's model key, exactly like the app's
            // spawnOffice writeModel. Empty → left alone, so the child `start` falls
            // back to the user's default model, then the runner's own.
            const mKey = modelKeyForProvider(provider);
            if (mKey && a.model) { mergeSettingsForRoot(dir, { [mKey]: a.model }); }
          } catch (err) {
            // Logged ONCE per character; retried only after its settings file changes.
            refuse(a, dir, `  ${a.name}: bind failed — ${(err as Error).message}`);
            return;
          }
          refusedBind.delete(a.id);

          // Removed from the office while we were binding → don't spawn it.
          if (cancelledStarts.has(a.id) || stopping) {
            if (!stopping) { log.warn(`  ⏹ ${a.name} was removed from the office — cancelled its start.`); }
            return;
          }

          // Spawn the EXISTING start loop as its own process (blocking singleton).
          // AUTODEV_EXIT_WITH_PARENT=1 ⇒ the child reaps itself if we die.
          const startArgs = [cliJs, 'start', dir, '-p', provider];
          if (opts.model && opts.model.trim()) { startArgs.push('--model', opts.model.trim()); }
          const childBase: NodeJS.ProcessEnv = { ...process.env };
          delete childBase[ATTACHED_ENV];
          const child = spawn(process.execPath, startArgs, {
            // AUTODEV_ATTACHED=1: the child (and its provider processes / bridges)
            // treat the folder as attached even if settings.json goes missing.
            // ownScriptEnv puts ELECTRON_RUN_AS_NODE back only for this CLI
            // re-exec, so an Electron host still runs `start` as Node.
            env: ownScriptEnv(childBase, { AUTODEV_EXIT_WITH_PARENT: '1', ...(attached ? { [ATTACHED_ENV]: '1' } : {}) }),
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          children.set(a.id, { child, name: a.name, dir, attachedPath: attached ? attached.path : null });
          log.success(`  ▶ ${star(a)}${a.name} (${provider}) → ${dir}${attached ? ' (its own folder)' : ''}`);
          pipePrefixed(child.stdout, a.name, (line) => log.plain(line));
          pipePrefixed(child.stderr, a.name, (line) => log.gray(line));
          child.on('exit', (code, sig) => {
            // Only drop OUR entry (a stale exit must never evict a newer child).
            if (children.get(a.id)?.child === child) { children.delete(a.id); }
            if (stopping || removedChildren.has(child)) { return; }
            if (isUserStopped(dir)) {
              // e.g. the loop got `agent_removed` and marked itself stopped.
              log.warn(`  ⏹ ${a.name} loop exited (${sig ?? code}) and its workspace is marked stopped — not restarting.`);
            } else {
              log.warn(`  ⏹ ${a.name} loop exited (${sig ?? code}). It will be re-started on the next poll if still offline.`);
            }
          });
          child.on('error', (e) => {
            if (children.get(a.id)?.child === child) { children.delete(a.id); }
            log.error(`  ${a.name}: failed to spawn loop — ${e.message}`);
          });
        } finally {
          // Release the reservation: from here `children` (or its absence on failure)
          // is the source of truth again.
          starting.delete(a.id);
          cancelledStarts.delete(a.id);
        }
      };

      // A character disappeared from a TRUSTED roster → stop its loop. SIGINT via
      // the ChildProcess handle (by PID — never a name/pattern kill) so the loop
      // shuts down gracefully and reaps its provider; SIGKILL if it is still alive
      // after the grace period. The workspace folder is left untouched.
      const stopLoop = (id: string, why: string, drain = false): void => {
        const entry = children.get(id);
        if (entry) {
          const { child, name } = entry;
          children.delete(id);
          removedChildren.add(child);
          if (drain) {
            draining.set(id, child);
            child.once('exit', () => { if (draining.get(id) === child) { draining.delete(id); } });
          }
          log.warn(`  ⏹ ${name} ${why}`);
          try { child.kill('SIGINT'); } catch { /* already gone */ }
          const t = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              log.warn(`  ⏹ ${name} did not exit within ${REMOVE_KILL_GRACE_MS / 1000}s — killing it.`);
              try { child.kill('SIGKILL'); } catch { /* ignore */ }
            }
          }, REMOVE_KILL_GRACE_MS);
          t.unref?.();
          child.once('exit', () => clearTimeout(t));
          return;
        }
        if (starting.has(id)) { cancelledStarts.add(id); } // startAgent logs + bails
      };
      const stopRemoved = (id: string): void => { stopLoop(id, 'was removed from the office — stopped its loop'); };

      // The app changed WHERE a running character works (~/.autodev/
      // character-folders.json, re-read every poll): switched to "your own
      // session", attached to another folder, detached, or newly attached. Stop
      // its loop (by handle, SIGKILL after the grace) — the folder is left
      // untouched. A later poll starts it per the NEW placement exactly like a
      // fresh character: session mode → no loop; detached → its default folder;
      // another folder → there. An unreadable mapping changes nothing for
      // running loops (we can't tell what the user meant).
      const reconcilePlacements = (roster: RosterAgent[]): void => {
        const byId = new Map(roster.map((a) => [a.id, a]));
        for (const [id, entry] of [...children]) {
          const a = byId.get(id);
          if (!a) { continue; } // removals are handled by the plan
          const p = placementFor(a);
          if (p.kind === 'corrupt') { continue; }
          const now = p.kind === 'attached' ? p.entry : null;
          const same = (x: string | null, y: string | null): boolean => (x === null || y === null) ? x === y : path.resolve(x) === path.resolve(y);
          if (now && characterFolderMode(now) === 'session') {
            stopLoop(id, `is now operated by your own session in ${now.path} — stopped its loop (folder left as is)`, true);
          } else if (!same(entry.attachedPath, now ? now.path : null)) {
            const why = !now
              ? `was detached from ${entry.attachedPath} — stopped its loop there (folder left as is); it continues in its default folder`
              : entry.attachedPath
                ? `moved from ${entry.attachedPath} to ${now.path} — stopped its loop (old folder left as is); it restarts in the new folder`
                : `was attached to ${now.path} — stopped its loop in the default folder; it restarts in that folder`;
            stopLoop(id, why, true);
          }
        }
      };

      const poll = async (initial = false): Promise<void> => {
        if (stopping) { return; }
        let roster: RosterAgent[] | null;
        try {
          const json = await fetchJsonAuth<unknown>(`${base}/api/offices/${encodeURIComponent(slug)}/agents`, token);
          roster = parseRosterResponse(json);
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
        // Never act (start OR stop) on a response we can't trust.
        if (!roster) {
          log.warn('Roster response was malformed — skipping this poll (will retry).');
          return;
        }
        if (stopping) { return; }

        reconcilePlacements(roster);
        const plan = planRosterChanges(roster, [...children.keys(), ...starting.keys(), ...draining.keys()], {
          isStopped: (a) => isUserStopped(workspaceFor(a)),
          isCloud: (a) => cloudIds.has(a.id),
        });

        // ── Removals ──
        if (plan.suspiciousEmpty) {
          if (!notedEmptyRoster) {
            log.warn('  ⚠ The office roster came back EMPTY while loops are running — not stopping anything on it (will re-check).');
            notedEmptyRoster = true;
          }
        } else {
          notedEmptyRoster = false;
        }
        for (const id of plan.stop) { stopRemoved(id); }

        // ── Skips (logged once each) ──
        for (const a of plan.cloud) {             // runs on its own VM — never start it here
          skipOnce(a, 'cloud', `  • skipping ${star(a)}${a.name}: runs on a cloud VM`, 'gray');
        }
        const online = new Set(plan.onlineElsewhere.map((a) => a.id));
        for (const a of plan.onlineElsewhere) {   // online elsewhere — don't flap its WS
          if (!notedOnline.has(a.id)) {
            log.gray(`  • ${star(a)}${a.name} already online elsewhere — skipping.`);
            notedOnline.add(a.id);
          }
        }
        for (const id of [...notedOnline]) { if (!online.has(id)) { notedOnline.delete(id); } }
        // Honor a user Stop: while the workspace carries a `.autodev/stopped`
        // marker (written by the desktop app's Stop, or by a loop the office
        // removed), do NOT respawn it — otherwise the watcher resurrects a
        // deliberately-stopped agent ~15s later. Cleared only by an explicit start.
        const stoppedIds = new Set(plan.userStopped.map((a) => a.id));
        for (const a of plan.userStopped) {
          if (!notedStopped.has(a.id)) {
            log.gray(`  • ${star(a)}${a.name} was stopped by the user — not restarting (start it to resume).`);
            notedStopped.add(a.id);
          }
        }
        for (const id of [...notedStopped]) { if (!stoppedIds.has(id)) { notedStopped.delete(id); } }

        // ── Additions ──
        for (const a of plan.start) {
          if (stopping) { return; }
          await startAgent(a);
        }
      };

      // Graceful shutdown (core/shutdown.ts): SIGINT every spawned loop BY PID so
      // each runs its own graceful teardown (offline notice + provider close),
      // wait for them to exit within the budget, then exit 130/143. Children
      // still alive at the end are SIGKILLed so none is left orphaned. A second
      // Ctrl+C force-exits immediately.
      installShutdownSignals({
        timeoutMs: shutdownTimeoutMs() + 2000, // each child has shutdownTimeoutMs() of its own
        log: (m) => log.gray(m),
      });
      onShutdown('office loops', async (_reason, remainingMs) => {
        stopping = true;
        const live = [...children.values()];
        log.warn(`\n⏹  Stopping ${live.length} office loop(s)…`);
        for (const { child } of live) {
          try { child.kill('SIGINT'); } catch { /* ignore */ }
        }
        const exited = (c: ChildProcess): Promise<void> => (c.exitCode !== null || c.signalCode !== null)
          ? Promise.resolve()
          : new Promise((r) => c.once('exit', () => r()));
        await Promise.race([
          Promise.all(live.map(({ child }) => exited(child))),
          new Promise((r) => setTimeout(r, Math.max(0, remainingMs - 250)).unref?.()),
        ]);
        for (const { child, name } of live) {
          if (child.exitCode === null && child.signalCode === null) {
            log.warn(`  ⏹ ${name} did not exit in time — killing it.`);
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
          }
        }
      });

      await poll(true);
      if (children.size === 0 && !watch) {
        log.warn('No characters started. Nothing to run.');
        process.exit(0);
      }
      log.gray(watch ? 'Press Ctrl+C to stop all loops. Watching for new characters…\n' : 'Press Ctrl+C to stop all loops.\n');

      if (watch) {
        // NOT unref'd: this timer is what keeps the watcher alive when every
        // child has exited (e.g. all stopped by a placement change / removal and
        // about to be restarted) — a pending promise alone does not hold the
        // event loop open. Shutdown exits via the signal handlers.
        setInterval(() => { void poll(); }, intervalSec * 1000);
        await new Promise<never>(() => { /* runs until SIGINT */ });
      } else {
        // No watcher: stay alive while children run so SIGINT can reap them.
        await new Promise<never>(() => { /* runs until SIGINT */ });
      }
    });
}
