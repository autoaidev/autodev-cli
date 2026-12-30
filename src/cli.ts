import * as path from 'path';
import { Command } from 'commander';
import { startCommand }  from './commands/start';
import { initCommand, runInit }   from './commands/init';
import { configCommand } from './commands/config';
import { hooksCommand } from './commands/hooks';
import { statusCommand } from './commands/status';
import { sessionsCommand } from './commands/sessions';
import { resumeCommand } from './commands/resume';
import { upCommand, launchCommand } from './commands/up';
import { connectCommand } from './commands/connect';
import { tailOutputCommand } from './commands/tailOutput';
import { exportCommand } from './commands/export';
import { importCommand } from './commands/import';
import { mcpOperateCommand } from './commands/mcpOperate';
import { officeCommand } from './commands/office';
import { deprovisionCommand } from './commands/deprovision';
import { loginCommand } from './commands/login';
import { modelsCommand } from './commands/models';
import { providersCommand } from './commands/providers';
import { mcpCommand } from './commands/mcp';
import { killTreeCommand } from './commands/killTree';
import { leaderStopCommand } from './commands/leaderStop';
import { grokKeepaliveCommand } from './commands/grokKeepalive';
import { harnessCommand } from './commands/harness';
import { prCommand } from './commands/pr';
import { remoteCommand } from './commands/remote';
import { cleanupCommand } from './commands/cleanup';
import { applyWsUrl, applySetupUrl } from './connect';
import { ConfigManager } from './configManager';
import { ATTACHED_ENV } from './core/attachedFolder';
import { captureHostElectronRunAsNode } from './core/childEnv';
import { log } from './logger';

// The desktop app's node runner sets ELECTRON_RUN_AS_NODE so this process
// stays Node. Drop it before any child is started. Own-script spawns put it
// back themselves (see ownScriptEnv).
captureHostElectronRunAsNode();

// bin/autodev.js checks first, before this file is loaded. This covers
// `node out/cli.js`, which never goes through the bin. The mail parser is
// not loaded yet (it is required only when an email is parsed).
// A static require, not a path built at runtime: esbuild follows this when
// the VS Code extension bundles CLI modules. A path.join(__dirname, …) is
// invisible to the bundler.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { enforceSupportedNode } = require('../bin/node-engine.js') as { enforceSupportedNode: () => void };
enforceSupportedNode();

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { version } = require('../package.json') as { version: string };

interface RootOpts {
  ide?: string;
  provider: string;
  force?: boolean;
  // Commander: --no-extension → opts.extension === false (default true).
  extension?: boolean;
  connect?: string;
  setupUrl?: string;
  /** Commander sets this true unless `--no-resolve-host` was passed. */
  resolveHost?: boolean;
  git?: boolean;
  fileBrowser?: boolean;
  profile?: string;
}

const program = new Command()
  .name('autodev')
  .description('AutoAIDev — autonomous AI task loop with optional IDE launcher and pixel-office connect')
  .version(version)
  // Without this, the program-level --ide / --setup-url / --connect options
  // greedily eat the same option names from subcommands. With it, anything
  // after a subcommand name is parsed against that subcommand only.
  .enablePositionalOptions()
  // Top-level shortcuts. Any combination is valid:
  //   autodev --ide=vscode .
  //   autodev --setup-url=https://… .
  //   autodev --setup-url=https://… --ide=cursor .
  //   autodev --connect=wss://host?token=…&endpoint=… .
  .option('--ide <ide>', 'Init and launch the workspace in an IDE (vscode | cursor)')
  .option('-p, --provider <provider>', 'Default AI provider', 'claude-tui')
  .option('--force', 'Overwrite existing files (with --ide)')
  .option('--no-extension', 'Skip auto-installing the autoaidev extension (with --ide)')
  .option('--connect <wsurl>', 'Bind the workspace to a ws:// / wss:// URL with ?token=&endpoint=')
  .option('--setup-url <url>', 'Bind the workspace using a signed pixel-office setup URL')
  .option('--no-resolve-host', 'With --setup-url, do not add credentials.resolve_origin to the user allowlist')
  .option('--git', 'Enable git auto-commit')
  .option('--file-browser', 'Enable file browser tab')
  .option('--profile <path>', 'Reference this profile file from PROGRAM.md (adds it to customProfileRefs)')
  .argument('[path]', 'Workspace path (default: cwd)')
  .action(async (maybePath: string | undefined, opts: RootOpts) => {
    const cwd = maybePath ? path.resolve(maybePath) : process.cwd();
    const didSomething = !!(opts.ide || opts.connect || opts.setupUrl);
    if (!didSomething) { program.help(); return; }

    // Order matters: bind credentials FIRST so when the extension activates
    // on IDE launch, it reads the up-to-date wsUrl + autoStartLoop flag and
    // can auto-connect immediately. Otherwise the extension activates with
    // stale settings and the user has to reload the window.
    // `--git` / `--file-browser` are saved by init, after the bind. Hold the
    // bridge line until that save, then sync once so the flags are on the entry.
    const deferBridgeLine = !!(opts.connect || opts.setupUrl) && !!(opts.git || opts.fileBrowser);
    try {
      const bindOpts = { reenableOfficeMcp: true, quietBridgeLine: deferBridgeLine, resolveHost: opts.resolveHost !== false };
      if (opts.setupUrl) { await applySetupUrl(cwd, opts.setupUrl, bindOpts); }
      else if (opts.connect) { applyWsUrl(cwd, opts.connect, bindOpts); }
    } catch (err) {
      log.error((err as Error).message);
      process.exit(1);
    }

    if (opts.ide || opts.git || opts.fileBrowser || opts.profile) {
      runInit(maybePath, {
        ide: opts.ide,
        provider: opts.provider,
        force: opts.force,
        extension: opts.extension,
        git: opts.git,
        fileBrowser: opts.fileBrowser,
        profile: opts.profile,
      });
    }
    if (deferBridgeLine) {
      let bridgeLine: string | undefined;
      ConfigManager.syncProjectMcpServers(cwd, (m) => {
        if (m.startsWith('Office bridge command:')) { bridgeLine = m; return; }
        log.gray(`  ${m}`);
      });
      if (bridgeLine) { log.plain(bridgeLine); }
    }
  });

startCommand(program);
initCommand(program);
upCommand(program);
launchCommand(program);
connectCommand(program);
tailOutputCommand(program);
configCommand(program);
hooksCommand(program);
statusCommand(program);
sessionsCommand(program);
resumeCommand(program);
exportCommand(program);
importCommand(program);
mcpOperateCommand(program);
officeCommand(program);
deprovisionCommand(program);
loginCommand(program);
modelsCommand(program);
providersCommand(program);
mcpCommand(program);
killTreeCommand(program);
leaderStopCommand(program);
grokKeepaliveCommand(program);
harnessCommand(program);
prCommand(program);
remoteCommand(program);
cleanupCommand(program);

// AUTODEV_ATTACHED is a RUNTIME marker for an attached loop and everything it
// spawns (`autodev start`, its harness host, the mcp-operate bridges its
// providers start). Every other command — `autodev office`, `connect`, the
// root --connect/--setup-url bind, config writers — drops an inherited value
// at startup, so it can never be persisted into some folder's settings.json.
{
  const RUNTIME_COMMANDS = new Set(['start', 'mcp-operate', 'harness']);
  const sub = process.argv.slice(2).find((a) => !a.startsWith('-'));
  if (!sub || !RUNTIME_COMMANDS.has(sub)) { delete process.env[ATTACHED_ENV]; }
}

program.parseAsync(process.argv).catch((err: unknown) => {
  console.error((err as Error).message);
  process.exit(1);
});
