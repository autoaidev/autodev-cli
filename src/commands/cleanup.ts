import { Command } from 'commander';
import { log } from '../logger';
import { formatCleanupReport, parseOlderThan, runCleanup } from '../cleanup';

/**
 * `autodev cleanup` — list (default) or delete stale AutoDev temp directories.
 *
 * Dry run unless `--yes`. There is no top-level `doctor` command (`autodev mcp
 * doctor` checks MCP servers and is a different tool), so this is not also
 * exposed as `doctor --clean`.
 */
export function cleanupCommand(program: Command): void {
  program
    .command('cleanup')
    .description('List or delete stale AutoDev temp directories (dry run unless --yes)')
    .option('--older-than <duration>', 'Only directories at least this old (24h, 30m, 2d, 0s)', '24h')
    .option('--yes', 'Delete the matching directories')
    .action((opts: { olderThan: string; yes?: boolean }) => {
      const olderThanMs = parseOlderThan(opts.olderThan);
      if (olderThanMs === null) {
        log.error(`cleanup: invalid --older-than "${opts.olderThan}" (expected a duration like 24h, 30m, 2d, or 0s)`);
        process.exit(1);
      }
      const result = runCleanup({ olderThanMs, yes: opts.yes === true });
      process.stdout.write(formatCleanupReport(result));
      if (result.errors.length > 0) { process.exitCode = 1; }
    });
}
