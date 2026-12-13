import { Command } from 'commander';
import { log } from '../logger';
import * as fs from 'fs';
import { updateUserConfig, userConfigPath } from '../core/userConfig';
import { RemoteRunOptions, runRemoteCommand } from '../remote/run';
import { deleteRemoteConfig } from '../remote/remoteConfig';

/**
 * The task / run flags shared by `autodev remote run` and `autodev start --remote`.
 * `-p` / `-m` are not added here: `start` already has them.
 */
export function addRemoteRunOptions(cmd: Command, { withProviderModel }: { withProviderModel: boolean }): Command {
  cmd
    .option('--task <text>', 'The task for the remote agent')
    .option('--task-file <file>', 'Read the task from a file')
    .option('--title <title>', 'Title for the task / pull request')
    .option('--office <slug>', 'Pixel Office office that owns the run (remembered as your default)')
    .option('--repo <url>', 'GitHub repo (https://github.com/<owner>/<name>; default: this checkout\'s origin)')
    .option('--base <branch>', 'PR base branch (default: the current branch\'s upstream, else the repo default branch)');
  if (withProviderModel) {
    cmd
      .option('-p, --provider <provider>', 'claude | grok | opencode | copilot (default: your `autodev defaults` runner, else claude)')
      .option('-m, --model <model>', 'Model for the VM agent (default: your local default model, copied to the VM)');
  }
  return cmd
    .option('--keep-vm', 'Keep the VM after the task (destroy it from Pixel Office later)')
    .option('--max-minutes <n>', 'Hard time limit for the run')
    .option('--yes', 'Forward your local logins without asking')
    .option('--managed-creds', 'Do not forward local logins; use your Pixel Office saved connections')
    .option('--no-local-state', 'Ignore local uncommitted / unpushed work; the VM clones from GitHub')
    .option('--json', 'Print one final JSON object on stdout (progress goes to stderr)')
    .option('--cancel-stdin', 'For apps: a "cancel" line on stdin (or stdin closing) cancels the run — works on Windows, where signals cannot be sent')
    .option('--dry-run', 'Show what would run and be forwarded (office, repo, base, local state, logins) — no office call, no VM; with --json for the app');
}

export function remoteCommand(program: Command): void {
  const remote = program
    .command('remote')
    .description('Run a task on a fresh cloud VM (via Pixel Office) and get a pull request opened as you');

  addRemoteRunOptions(
    remote.command('run [path]')
      .description('Run one task remotely: your gh token + provider login are forwarded over SSH, the PR is opened as you, the VM is torn down after'),
    { withProviderModel: true },
  ).action(async (p: string | undefined, o: RemoteRunOptions) => { await runRemoteCommand(p, o); });

  program
    .command('logout')
    .description('Forget the Pixel Office login (~/.autodev/remote.json and the token in ~/.autodev/config.json)')
    .action(() => {
      const removed = deleteRemoteConfig();
      if (fs.existsSync(userConfigPath())) { updateUserConfig({ token: undefined }); }
      log.success(removed ? '✓ logged out (removed ~/.autodev/remote.json)' : '✓ logged out');
    });
}
