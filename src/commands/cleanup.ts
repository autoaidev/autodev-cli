import { Command } from 'commander';
import { log } from '../logger';
import { collectInUsePaths, formatCleanupReport, parseOlderThan, runCleanup } from '../cleanup';
import { formatGrokCleanupReport, runGrokCleanup } from '../providers/grok/sessionRetention';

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
    .description('List or delete stale AutoDev temp directories, grok session history, and old grok binaries (dry run unless --yes)')
    .option('--older-than <duration>', 'Only AutoDev temp directories at least this old (24h, 30m, 2d, 0s)', '24h')
    .option('--yes', 'Delete the matching temp directories, grok session history, and old grok binaries')
    .action((opts: { olderThan: string; yes?: boolean }) => {
      const olderThanMs = parseOlderThan(opts.olderThan);
      if (olderThanMs === null) {
        log.error(`cleanup: invalid --older-than "${opts.olderThan}" (expected a duration like 24h, 30m, 2d, or 0s)`);
        process.exit(1);
      }
      const result = runCleanup({ olderThanMs, yes: opts.yes === true });
      process.stdout.write(formatCleanupReport(result));
      const grok = runGrokCleanup({
        yes: opts.yes === true,
        inUsePaths: process.platform === 'linux' ? collectInUsePaths('/proc') : [],
      });
      process.stdout.write(formatGrokCleanupReport(grok));
      if (result.errors.length > 0 || grok.errors.length > 0) { process.exitCode = 1; }
    });
}
