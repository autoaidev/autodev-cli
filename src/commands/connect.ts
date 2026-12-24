import * as fs from 'fs';
import * as path from 'path';
import { Command } from 'commander';
import { log } from '../logger';
import { applyWsUrl, applySetupUrl } from '../connect';
import { ConfigManager } from '../configManager';
import { writeFileSecure } from '../core/secureFile';
import { assertSettingsWritable } from '../core/settingsLoader';
import { consentDecided, personAtTerminal, setConsent, wakeOnConnect } from '../core/localConsent';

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
      // `--no-resolve-host` before the subcommand is parsed by the root program
      // (`enablePositionalOptions`). Either place skips the allowlist write.
      const skipResolveHost = opts.resolveHost === false
        || (program.opts() as { resolveHost?: boolean }).resolveHost === false;
      try {
        if (opts.setupUrl) {
          await applySetupUrl(cwd, opts.setupUrl, { reenableOfficeMcp: true, resolveHost: !skipResolveHost });
        } else if (opts.url) {
          applyWsUrl(cwd, opts.url, { reenableOfficeMcp: true });
        } else {
          log.error('Pass either --setup-url=<url> or --url=<wsurl>.');
          process.exit(1);
        }
        // Persist extra settings into the same file the bind just wrote, so
        // providers + pixel-office pick them up.
        if (opts.sessionName || opts.fileBrowser || opts.mcpOnly) {
          const sp = path.join(cwd, '.autodev', 'settings.json');
          assertSettingsWritable(cwd);
          const cur = fs.existsSync(sp) ? JSON.parse(fs.readFileSync(sp, 'utf8')) : {};
          if (opts.sessionName) { cur.sessionName = opts.sessionName; log.gray(`  session name: ${opts.sessionName}`); }
          if (opts.fileBrowser) { cur.enableFileBrowser = true; log.gray('  file browser: enabled'); }
          if (opts.mcpOnly) { cur.mcpOnly = true; log.gray('  mode: MCP-only (operator MCP wired for a no-loop client)'); }
          // Defense-in-depth: this file holds the serverApiKey/ws token the bind
          // wrote, so write it 0600 (writeFileSecure) rather than a default-umask
          // writeFileSync that would create a world-readable new file.
          writeFileSecure(sp, JSON.stringify(cur, null, 2) + '\n');
        }
        // An MCP-only client never runs `autodev start`, so the task loop's
        // config sync never fires — wire the operator MCP into the provider
        // config files (opencode.json, .mcp.json, …) here so the client is a
        // ready office agent the moment `connect` returns.
        if (opts.mcpOnly) {
          ConfigManager.syncProjectMcpServers(cwd, (m) => log.gray(`  ${m}`));
        }
        const wake = wakeOnConnect({ flag: opts.sessionWake, ownSession: opts.mcpOnly === true, atTerminal: personAtTerminal(), decided: consentDecided(cwd, 'sessionWake') });
        if (wake !== null) {
          setConsent(cwd, 'sessionWake', wake);
          if (wake) {
            log.warn('Office messages may start work in your session in this folder, with that session\'s permissions and without asking you first. If it bypasses permissions, whatever a message asks for can run here with nobody approving it.');
            log.gray('  It counts once the session (re)connects. To turn it off: autodev config set sessionWake false');
          } else { log.gray('  Office messages wait until your session checks the office.'); }
        }
      } catch (err) {
        log.error((err as Error).message);
        process.exit(1);
      }
    });
}
