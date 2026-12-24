import * as fs from 'fs';
import * as path from 'path';
import { Command } from 'commander';
import { log } from '../logger';
import { applyWsUrl, applySetupUrl } from '../connect';
import { ConfigManager } from '../configManager';
import { writeFileSecure } from '../core/secureFile';
import { assertSettingsWritable, readRawSettings } from '../core/settingsLoader';
import { consentDecided, inAiSession, personAtTerminal, setConsent, wakeConnectLine, wakeOnConnect } from '../core/localConsent';

/**
 * `autoStartLoop` for `connect --mcp-only`.
 * The first mcp-only bind forces it off, so opening the folder does not start
 * a loop beside the bridge. A value the user set themselves AFTER that
 * (`autodev config set autoStartLoop`, recorded in `_explicit`, and only once
 * `mcpOnly` is already true) is left alone. When this forces the value off, the
 * caller drops the marker, so a later bind does not keep a stale choice.
 * An attached folder is not decided here:
 * the caller forces it off (opening that folder must not start a loop).
 */
export function mcpOnlyAutoStartLoop(before: Record<string, unknown>): { autoStartLoop: boolean; keptUserChoice: boolean } {
  const marker = before['_explicit'];
  const explicit = Array.isArray(marker) && marker.includes('autoStartLoop');
  if (before['mcpOnly'] === true && explicit && typeof before['autoStartLoop'] === 'boolean') {
    return { autoStartLoop: before['autoStartLoop'] as boolean, keptUserChoice: true };
  }
  return { autoStartLoop: false, keptUserChoice: false };
}

interface ConnectOpts {
  url?: string;
  setupUrl?: string;
  sessionName?: string;
  fileBrowser?: boolean;
  mcpOnly?: boolean;
  sessionWake?: boolean;
  /** Commander sets this true unless `--no-resolve-host` was passed. */
  resolveHost?: boolean;
}

export function connectCommand(program: Command): void {
  program
    .command('connect [path]')
    .description('Bind this workspace to a pixel-office WebSocket endpoint')
    .option('--url <wsurl>', 'Full ws://… or wss://… URL (with ?token=&endpoint=)')
    .option('--setup-url <url>', 'Signed pixel-office setup URL — credentials are fetched from it')
    .option('--session-name <name>', 'Session display name (opencode --title, copilot --name, shown in pixel-office)')
    .option('--file-browser', 'Enable the file browser for this agent (sets enableFileBrowser=true)')
    .option('--mcp-only', 'MCP-only agent (no autodev loop): wire the office OPERATOR MCP (autodev mcp-operate) into the provider config so a pure-MCP client — e.g. opencode/Kimi — is a first-class online office agent with tasks + A2A')
    .option('--session-wake', 'Office messages may start turns in your own session in this folder. With --mcp-only in a terminal this is on unless you turned it off before')
    .option('--no-session-wake', 'Office messages wait until your session checks the office; remembered for this folder')
    .option('--no-resolve-host', 'Do not add credentials.resolve_origin from the setup payload to the user allowlist')
    .action(async (workspacePath: string | undefined, opts: ConnectOpts) => {
      const cwd = workspacePath ? path.resolve(workspacePath) : process.cwd();
      // Snapshot before the bind rewrites settings. `connect` itself sets
      // autoStartLoop=true; only a choice the user recorded after a previous
      // mcp-only connect counts as theirs.
      const beforeSettings = readRawSettings(cwd);
      const decidedBefore = consentDecided(cwd, 'sessionWake');
      const tty = !!process.stdin.isTTY && !!process.stdout.isTTY;
      const aiSession = inAiSession();
      // `--no-resolve-host` before the subcommand is parsed by the root program
      // (`enablePositionalOptions`). Either place skips the allowlist write.
      const skipResolveHost = opts.resolveHost === false
        || (program.opts() as { resolveHost?: boolean }).resolveHost === false;
      try {
        // Capability flags are written onto the bridge from settings. Save those
        // settings before the line is printed, or `--file-browser` would be
        // missing from the entry the client actually spawns.
        const deferBridgeLine = opts.mcpOnly === true || opts.fileBrowser === true;
        const bindOpts = { reenableOfficeMcp: true, quietBridgeLine: deferBridgeLine };
        if (opts.setupUrl) {
          await applySetupUrl(cwd, opts.setupUrl, { ...bindOpts, resolveHost: !skipResolveHost });
        } else if (opts.url) {
          applyWsUrl(cwd, opts.url, bindOpts);
        } else {
          log.error('Pass either --setup-url=<url> or --url=<wsurl>.');
          process.exit(1);
        }
        // Persist extra settings into the same file the bind just wrote, so
        // providers + pixel-office pick them up.
        let loopChoice: { autoStartLoop: boolean; keptUserChoice: boolean } | undefined;
        if (opts.sessionName || opts.fileBrowser || opts.mcpOnly) {
          const sp = path.join(cwd, '.autodev', 'settings.json');
          assertSettingsWritable(cwd);
          const cur = fs.existsSync(sp) ? JSON.parse(fs.readFileSync(sp, 'utf8')) : {};
          if (opts.sessionName) { cur.sessionName = opts.sessionName; log.gray(`  session name: ${opts.sessionName}`); }
          if (opts.fileBrowser) { cur.enableFileBrowser = true; log.gray('  file browser: enabled'); }
          if (opts.mcpOnly) {
            // Attached folders never auto-start a loop, even if a previous
            // `config set` asked for one. Everywhere else, keep a choice the
            // user recorded after this folder was already MCP-only.
            const attached = cur.attachedFolder === true;
            loopChoice = attached
              ? { autoStartLoop: false, keptUserChoice: false }
              : mcpOnlyAutoStartLoop(beforeSettings);
            cur.mcpOnly = true;
            cur.autoStartLoop = loopChoice.autoStartLoop;
            if (loopChoice.keptUserChoice) {
              // The bind dropped this marker because it wrote autoStartLoop.
              // The value we kept is the user's, so the next reconnect can see it.
              const marker = Array.isArray(cur._explicit) ? [...cur._explicit] : [];
              if (!marker.includes('autoStartLoop')) { marker.push('autoStartLoop'); }
              cur._explicit = marker;
            } else if (Array.isArray(cur._explicit)) {
              // Forced off: an earlier choice (from before the folder was MCP-only)
              // no longer stands, so the next bind must not keep it as the user's.
              const marker = (cur._explicit as unknown[]).filter((k) => k !== 'autoStartLoop');
              if (marker.length) { cur._explicit = marker; } else { delete cur._explicit; }
            }
            log.gray('  mode: MCP-only (operator MCP wired for a no-loop client)');
            log.gray(loopChoice.keptUserChoice
              ? `  autoStartLoop: left as you set it (${String(loopChoice.autoStartLoop)})`
              : '  autoStartLoop: off (opening this folder will not start a loop)');
          }
          // Defense-in-depth: this file holds the serverApiKey/ws token the bind
          // wrote, so write it 0600 (writeFileSecure) rather than a default-umask
          // writeFileSync that would create a world-readable new file.
          writeFileSecure(sp, JSON.stringify(cur, null, 2) + '\n');
        }
        // An MCP-only client never runs `autodev start`, so the task loop's
        // config sync never fires — wire the operator MCP into the provider
        // config files (opencode.json, .mcp.json, …) here so the client is a
        // ready office agent the moment `connect` returns.
        let bridgeLine: string | undefined;
        if (deferBridgeLine) {
          ConfigManager.syncProjectMcpServers(cwd, (m) => {
            if (m.startsWith('Office bridge command:')) { bridgeLine = m; return; }
            log.gray(`  ${m}`);
          });
        }
        const wake = wakeOnConnect({ flag: opts.sessionWake, ownSession: opts.mcpOnly === true, atTerminal: personAtTerminal(), decided: decidedBefore });
        if (wake !== null) {
          setConsent(cwd, 'sessionWake', wake);
          if (wake) {
            log.warn('Office messages may start work in your session in this folder, with that session\'s permissions and without asking you first. If it bypasses permissions, whatever a message asks for can run here with nobody approving it.');
            log.gray('  It counts once the session (re)connects. To turn it off: autodev config set sessionWake false');
          } else { log.gray('  Office messages wait until your session checks the office.'); }
        }
        if (bridgeLine && !opts.mcpOnly) { log.plain(bridgeLine); }
        if (opts.mcpOnly) {
          if (bridgeLine) { log.plain(bridgeLine); }
          log.plain(wakeConnectLine({
            flag: opts.sessionWake,
            ownSession: true,
            tty,
            inAiSession: aiSession,
            decided: decidedBefore,
          }));
        }
      } catch (err) {
        log.error((err as Error).message);
        process.exit(1);
      }
    });
}
