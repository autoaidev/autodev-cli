import * as path from 'path';
import { Command } from 'commander';
import { log } from '../logger';
import { pruneAllHookEvents, resolveHookEventsMaxBytes, HOOK_EVENTS_MAX_ENV } from '../core/hookEventsPrune';

const mb = (b: number): string => `${(b / 1048576).toFixed(1)} MB`;

/** `autodev hooks prune [path]` — cap hooks-events*.jsonl now (core/hookEventsPrune). */
export function hooksCommand(program: Command): void {
  const cmd = program.command('hooks').description('Hook event log maintenance (.autodev/hooks-events*.jsonl)');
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
}
