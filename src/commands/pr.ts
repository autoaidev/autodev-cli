import * as fs from 'fs';
import * as path from 'path';
import { Command } from 'commander';
import {
  GitSpec, PrFlowError, loadPrState, originRepo, preparePrBranch, prStatus, publishPr, scrub, validateGitSpec,
} from '../git/prFlow';

/**
 * `autodev pr prepare|publish|status` — thin JSON wrappers over src/git/prFlow.ts
 * (pixel-office docs/REMOTE-PR-WORKFLOW.md 5.4). The loop runs the same code for
 * an office task that carries a git spec; these let a human / script drive it.
 * Output is one JSON object on stdout; failures print `{"error": …}` (prepare /
 * status) or `{"prError": …}` (publish) and exit 1.
 */

const DEFAULT_TASK_ID = 'manual';

function out(o: unknown): void { process.stdout.write(JSON.stringify(o, null, 2) + '\n'); }

function fail(key: 'error' | 'prError', e: unknown): never {
  const msg = e instanceof PrFlowError ? e.message : (e as Error)?.message ?? String(e);
  out({ [key]: scrub(msg) });
  process.exit(1);
}

async function resolveRepo(cwd: string, repo?: string): Promise<string> {
  if (repo) { return repo; }
  const r = await originRepo(cwd);
  if (!r) { throw new PrFlowError('origin is not a github.com repository — pass --repo owner/name'); }
  return r;
}

function taskIdOf(v?: string): string { return (v && v.trim()) || DEFAULT_TASK_ID; }

export function prCommand(program: Command): void {
  const pr = program
    .command('pr')
    .description('PR mode: prepare a task branch, publish (commit + push + open/update PR), PR status — JSON output');

  pr.command('prepare [path]')
    .description('Check out the task branch (new work from origin/<base>, or an open PR\'s head with --pr)')
    .requiredOption('--base <branch>', 'Base branch the PR targets')
    .option('--branch <name>', 'New branch name (must start with autodev/; default autodev/<task-id>-<slug>, or autodev/<suffix>-<title> on a public repo)')
    .option('--pr <number>', 'Edit mode: check out this open, same-repo PR\'s head branch')
    .option('--push', 'Push the branch right away (e.g. a leader feature branch)')
    .option('--repo <owner/name>', 'GitHub repo (default: from origin)')
    .option('--title <title>', 'Title (used for the default branch slug and the PR title)')
    .option('--draft', 'Open the PR as a draft when published')
    .option('--task-id <id>', `State key (.autodev/pr/state-<id>.json; default "${DEFAULT_TASK_ID}")`)
    .action(async (p: string | undefined, o: { base: string; branch?: string; pr?: string; push?: boolean; repo?: string; title?: string; draft?: boolean; taskId?: string }) => {
      const cwd = p ? path.resolve(p) : process.cwd();
      try {
        const spec = validateGitSpec({
          mode: 'pr', repo: await resolveRepo(cwd, o.repo), base: o.base,
          ...(o.pr ? { prNumber: o.pr } : o.branch ? { branch: o.branch } : {}),
          pushOnPrepare: !!o.push, draft: !!o.draft, ...(o.title ? { title: o.title } : {}),
        });
        const taskId = taskIdOf(o.taskId);
        const st = await preparePrBranch(cwd, spec, { taskId, taskTitle: o.title ?? '', log: (m) => process.stderr.write(m + '\n') });
        out(st);
      } catch (e) { fail('error', e); }
    });

  pr.command('publish [path]')
    .description('Commit the work, push the branch and open (or update) the PR; prints the pr record')
    .option('--title <title>', 'PR title (default: .autodev/pr/PR.md first line, else the prepared title)')
    .option('--body-file <file>', 'PR body / follow-up comment (default: .autodev/pr/PR.md body)')
    .option('--draft', 'Open as a draft')
    .option('--base <branch>', 'Base branch (default: from the prepared state)')
    .option('--repo <owner/name>', 'GitHub repo (default: prepared state, else origin)')
    .option('--task-id <id>', `State key (default "${DEFAULT_TASK_ID}")`)
    .action(async (p: string | undefined, o: { title?: string; bodyFile?: string; draft?: boolean; base?: string; repo?: string; taskId?: string }) => {
      const cwd = p ? path.resolve(p) : process.cwd();
      const taskId = taskIdOf(o.taskId);
      try {
        const st = loadPrState(cwd, taskId);
        let spec: GitSpec;
        if (st) {
          spec = { ...st.spec, ...(o.draft ? { draft: true } : {}) };
        } else {
          if (!o.base) { throw new PrFlowError(`no prepared state for task "${taskId}" — run \`autodev pr prepare\` first or pass --base`); }
          spec = validateGitSpec({ mode: 'pr', repo: await resolveRepo(cwd, o.repo), base: o.base, draft: !!o.draft });
        }
        const body = o.bodyFile ? fs.readFileSync(path.resolve(o.bodyFile), 'utf8') : undefined;
        const res = await publishPr(cwd, spec, {
          taskId, taskTitle: o.title ?? spec.title ?? '', title: o.title, body,
        }, { log: (m) => process.stderr.write(m + '\n') });
        if (res.prError) { out(res); process.exit(1); }
        out(res.pr);
      } catch (e) { fail('prError', e); }
    });

  pr.command('status [path]')
    .description('`gh pr view` as JSON (the current branch\'s PR, or --pr <n>)')
    .option('--pr <number>', 'PR number')
    .option('--repo <owner/name>', 'GitHub repo (default: from origin)')
    .action(async (p: string | undefined, o: { pr?: string; repo?: string }) => {
      const cwd = p ? path.resolve(p) : process.cwd();
      try {
        const n = o.pr ? Number(o.pr) : null;
        if (o.pr && (!Number.isInteger(n) || (n as number) <= 0)) { throw new PrFlowError(`invalid --pr "${o.pr}"`); }
        out(await prStatus(cwd, await resolveRepo(cwd, o.repo), n));
      } catch (e) { fail('error', e); }
    });
}
