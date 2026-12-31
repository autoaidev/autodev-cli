import * as fs from 'fs';
import * as path from 'path';
import { Command } from 'commander';
import { log } from '../logger';
import { SETTINGS_DEFAULTS, omitDefaultedKeys } from '../core/settingsLoader';
import { writeFileSecure } from '../core/secureFile';
import { ensureProjectIgnore, projectIgnoreTarget } from '../core/projectGitignore';
import { installHooks, areHooksInstalled, repairWorkspaceHooks } from '../hooksManager';
import {
  IdeId,
  isIdeId,
  launchIde,
  isAutodevExtensionInstalled,
  installAutodevExtension,
  findBundledVsix,
} from '../launchIde';

/**
 * A brand-new agent's TODO.md.
 *
 * Two things here are load-bearing, both learned the hard way:
 *
 * 1. The heading MUST be "## Todo" — that is what appendTask() looks for
 *    (todo.ts). It used to say "## Tasks", so appendTask never found a section
 *    and created a SECOND one below, leaving every new workspace with two task
 *    lists.
 *
 * 2. There is NO example checkbox. The old template shipped
 *    "- [ ] Example task — replace with your real task", which is a real,
 *    executable task: pickNextTask() takes the first `todo` in file order, so a
 *    brand-new agent spent its FIRST LLM call doing nothing of value, and the
 *    customer's actual task ran second. The guidance below is prose for exactly
 *    this reason — the parser (/^\s*(?:-\s*)?\[\s+\]\s*(.+)$/) is whitespace-
 *    tolerant, so an example checkbox is executed even indented inside a comment.
 */
export const TODO_TEMPLATE = `# TODO

## Todo

<!-- Add one task per line as a markdown checkbox: a dash, a space, empty
     brackets, then the task text. Tasks run top to bottom. Assigning work from
     the office appends it here automatically. -->

`;

interface InitOpts {
  provider: string;
  force?: boolean;
  ide?: string;
  // Commander maps --no-foo to opts.foo === false (default true).
  launch?: boolean;
  extension?: boolean;
  hooks?: boolean;
  // Optional setting toggles (also exposed by the pixel-office Customize panel).
  git?: boolean;
  fileBrowser?: boolean;
  profile?: string;
  sessionName?: string;
}

/** profilePath is never read (deprecated) — make `--profile` take effect via customProfileRefs. */
function addProfileRef(settings: Record<string, unknown>, ref: string): void {
  const refs = Array.isArray(settings.customProfileRefs) ? settings.customProfileRefs as string[] : [];
  if (!refs.includes(ref)) { settings.customProfileRefs = [...refs, ref]; }
}

export function runInit(workspacePath: string | undefined, opts: InitOpts): void {
  const cwd = workspacePath ? path.resolve(workspacePath) : process.cwd();
  if (!fs.existsSync(cwd)) {
    fs.mkdirSync(cwd, { recursive: true });
    log.info(`Created workspace directory: ${cwd}`);
  }

  log.section('🛠  AutoAIDev — Init');
  log.info(`Workspace: ${cwd}`);

  // Create TODO.md
  const todoPath = path.join(cwd, 'TODO.md');
  if (fs.existsSync(todoPath) && !opts.force) {
    log.warn(`TODO.md already exists (use --force to overwrite)`);
  } else {
    fs.writeFileSync(todoPath, TODO_TEMPLATE, 'utf8');
    log.success(`Created ${todoPath}`);
  }

  // Create .autodev/settings.json (canonical path; legacy .vscode/autodev.json
  // is still read transparently for back-compat).
  const autodevDir = path.join(cwd, '.autodev');
  const configPath = path.join(autodevDir, 'settings.json');
  const legacyConfig = path.join(cwd, '.vscode', 'autodev.json');
  const settingsExists = fs.existsSync(configPath);
  if (settingsExists && !opts.force) {
    log.warn(`.autodev/settings.json already exists (use --force to overwrite)`);
    // Even when not overwriting, patch in any explicit customization toggles.
    if (opts.git === true || opts.fileBrowser === true || opts.profile) {
      try {
        const cur = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
        if (opts.git === true)         { cur.gitEnabled = true; }
        if (opts.fileBrowser === true) { cur.enableFileBrowser = true; }
        if (opts.profile)              { cur.profilePath = opts.profile; addProfileRef(cur, path.resolve(process.cwd(), opts.profile)); }
        writeFileSecure(configPath, JSON.stringify(cur, null, 2));
        log.gray(`Patched ${configPath} with customization toggles`);
      } catch { /* ignore */ }
    }
  } else {
    if (!fs.existsSync(autodevDir)) { fs.mkdirSync(autodevDir, { recursive: true }); }
    let settings: Record<string, unknown> = {
      ...SETTINGS_DEFAULTS,
      provider: opts.provider,
      // hooks default ON for new workspaces — without them, pixel-office never
      // sees tool_start/tool_end/etc. and the office UI looks empty.
      hooksEnabled: true,
      hooksScope: 'project',
    };
    // If a legacy file exists, port its values forward so users keep their config.
    let legacy: Record<string, unknown> | undefined;
    if (fs.existsSync(legacyConfig)) {
      try {
        legacy = JSON.parse(fs.readFileSync(legacyConfig, 'utf8')) as Record<string, unknown>;
        settings = { ...settings, ...legacy };
        log.gray(`Imported config from legacy ${legacyConfig}`);
      } catch { /* ignore parse errors */ }
    }
    // Apply customization toggles last so they win over legacy values.
    if (opts.git === true)         { settings.gitEnabled = true; }
    if (opts.fileBrowser === true) { settings.enableFileBrowser = true; }
    if (opts.profile)              { settings.profilePath = opts.profile; addProfileRef(settings, path.resolve(process.cwd(), opts.profile)); }
    if (opts.sessionName)          { settings.sessionName = opts.sessionName; }
    // Never persist a defaulted resumeSession:false — on disk it looks explicit
    // and blocks the loop's resumeSession=true default (opencode.db explosion).
    omitDefaultedKeys(settings, legacy);
    writeFileSecure(configPath, JSON.stringify(settings, null, 2));
    log.success(`Created ${configPath}`);
  }

  // Install Claude/Copilot hook scripts so pixel-office sees per-tool events
  // for this workspace. Skipped with --no-hooks, or if already installed.
  if (opts.hooks !== false) {
    try {
      try { repairWorkspaceHooks(cwd); } catch (e) { log.warn(`Hooks repair skipped: ${(e as Error).message}`); }
      if (!areHooksInstalled('project', cwd)) {
        const installed = installHooks('project', cwd);
        if (installed.installed) {
          log.success('Installed agent hooks (Claude + Copilot) under .claude/.github/copilot');
        }
      } else {
        log.gray('Agent hooks already installed.');
      }
    } catch (err) {
      log.warn(`Hooks install skipped: ${(err as Error).message}`);
    }
  }

  // Keep AutoDev state, agent CLI folders (.claude/, .grok/) and secret-bearing
  // config out of git.
  // A deployer fresh clone keeps them in .git/info/exclude (the repo's tracked
  // .gitignore is never edited there — see ensureProjectIgnore).
  const toExclude = projectIgnoreTarget(cwd, 'gitignore') === 'exclude';
  const added = ensureProjectIgnore(cwd, 'gitignore');
  if (added.length > 0) {
    log.success(`Added ${added.length} entr${added.length === 1 ? 'y' : 'ies'} to ${toExclude ? '.git/info/exclude' : '.gitignore'} (${added.join(', ')})`);
  }

  // Optional IDE launch
  if (opts.ide) {
    if (!isIdeId(opts.ide)) {
      log.error(`Unknown --ide value "${opts.ide}". Valid: vscode | cursor`);
      process.exit(1);
    }
    const ide: IdeId = opts.ide;

    if (opts.extension !== false && !isAutodevExtensionInstalled(ide)) {
      const vsix = findBundledVsix();
      installAutodevExtension(ide, vsix ?? undefined);
    }

    if (opts.launch !== false) {
      launchIde(ide, cwd);
    }
  }

  log.plain('');
  log.success('Done! Edit TODO.md then run:');
  log.info(`  autodev start ${workspacePath ?? '.'}`);
}

export function initCommand(program: Command): void {
  program
    .command('init [path]')
    .description('Initialise a workspace: create TODO.md and .autodev/settings.json')
    .option('-p, --provider <provider>', 'Default AI provider', 'claude-tui')
    .option('--ide <ide>', 'Launch IDE after init: vscode | cursor')
    .option('--no-launch', 'Do not actually launch the IDE (only install extension)')
    .option('--no-extension', 'Skip auto-installing the autoaidev extension')
    .option('--no-hooks', 'Skip auto-installing agent hooks')
    .option('--session-name <name>', 'Session display name (opencode --title, copilot --name, shown in pixel-office)')
    .option('--git', 'Enable git auto-commit (sets gitEnabled=true)')
    .option('--file-browser', 'Enable file browser tab (sets enableFileBrowser=true)')
    .option('--profile <path>', 'Reference this profile file from PROGRAM.md (adds it to customProfileRefs)')
    .option('--force', 'Overwrite existing files')
    .action((workspacePath: string | undefined, opts: InitOpts) => {
      runInit(workspacePath, opts);
    });
}
