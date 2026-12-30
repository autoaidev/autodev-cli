import * as fs from 'fs';
import * as path from 'path';
import { Command } from 'commander';
import { log } from '../logger';
import { pruneAllHookEvents, resolveHookEventsMaxBytes, HOOK_EVENTS_MAX_ENV } from '../core/hookEventsPrune';
import { repairWorkspaceHookRuntimes } from '../core/hookRuntime';

const mb = (b: number): string => `${(b / 1048576).toFixed(1)} MB`;

/** `autodev hooks` — prune the event log, and doctor hook commands that do not run node. */
export function hooksCommand(program: Command): void {
  const cmd = program.command('hooks').description('Hook event log and hook-command runtime (.autodev/hooks-events*.jsonl, Claude and Copilot settings)');
  cmd
    .command('prune [path]')
    .description('Prune hooks-events*.jsonl in the workspace and ~/.autodev to the configured cap now')
    .option('--max-mb <n>', 'Use this cap (MB) instead of the configured one')
    .option('--no-global', 'Skip ~/.autodev/hooks-events*.jsonl')
    .action((workspacePath: string | undefined, opts: { maxMb?: string; global?: boolean }) => {
      const cwd = workspacePath ? path.resolve(workspacePath) : process.cwd();
      let max = resolveHookEventsMaxBytes();
      if (opts.maxMb !== undefined) {
        const n = Number(opts.maxMb);
        if (!Number.isFinite(n) || n <= 0) { log.error('--max-mb must be a positive number'); process.exitCode = 1; return; }
        max = Math.max(1, n) * 1048576;
      }
      if (max <= 0) {
        log.warn(`Auto-prune is disabled (hookEvents.autoPrune=false, hookEvents.maxSizeMb=0 or ${HOOK_EVENTS_MAX_ENV}=off). Pass --max-mb <n> to prune anyway.`);
        return;
      }
      const res = pruneAllHookEvents([cwd], { includeGlobal: opts.global !== false, maxBytes: max });
      if (!res.length) { log.info('No hooks-events*.jsonl files found.'); return; }
      for (const r of res) {
        const what = r.result === 'pruned' ? `pruned ${mb(r.before)} → ${mb(r.after)}` : r.result === 'skip' ? `${mb(r.before)} (under ${mb(max)})` : r.result;
        log.plain(`  ${r.file}: ${what}`);
      }
    });

  cmd
    .command('doctor [paths...]')
    .description('List AutoDev hook commands that do not run node (an editor, Electron, or other app binary). --fix rewrites only those commands to node, or removes them when no node runtime exists. Other hooks, other keys, and unparseable files are left as they are')
    .option('--fix', 'Rewrite or remove the bad AutoDev hook commands')
    .action((paths: string[] | undefined, opts: { fix?: boolean }) => {
      const roots = (paths && paths.length > 0 ? paths : [process.cwd()]).map((p) => path.resolve(p));
      let problems = 0;
      for (const root of roots) {
        let dir = false;
        try { dir = fs.statSync(root).isDirectory(); } catch { dir = false; }
        if (!dir) {
          log.error(`Not a workspace directory: ${root}`);
          problems++;
          continue;
        }
        const rep = repairWorkspaceHookRuntimes(root, { fix: opts.fix === true });
        log.plain(`hooks doctor — ${root}`);
        const rows = rep.files.filter((f) => f.bad > 0 || f.rewritten > 0 || f.removed > 0 || (f.unparseable && f.mentionsHooks));
        if (!rows.length) {
          log.plain('  no AutoDev hook commands run a non-node program.');
          continue;
        }
        for (const f of rows) {
          const rel = path.relative(root, f.file) || f.file;
          if (f.unparseable) {
            problems++;
            log.warn(`  ${rel}: not valid JSON, left untouched`);
            continue;
          }
          const via = f.runtimes.length ? f.runtimes.join(', ') : 'a non-node program';
          if (opts.fix) {
            if (f.rewritten > 0) {
              log.plain(`  ${rel}: rewrote ${f.rewritten} command(s)${f.backup ? ` (backup ${path.basename(f.backup)})` : ''}`);
            }
            if (f.removed > 0) {
              log.warn(`  ${rel}: removed ${f.removed} command(s) — no Node.js runtime (${via})`);
            }
            if (f.rewritten === 0 && f.removed === 0 && f.bad > 0) {
              problems++;
              log.warn(`  ${rel}: ${f.bad} command(s) still run ${via}`);
            }
          } else if (f.bad > 0) {
            problems++;
            log.warn(`  ${rel}: ${f.bad} command(s) run ${via}`);
          }
        }
        if (rep.warning) { log.warn(`  ${rep.warning}`); }
      }
      if (!opts.fix && problems > 0) { log.plain('Run `autodev hooks doctor --fix` to repair them.'); }
      process.exitCode = problems > 0 ? 1 : 0;
    });
}
