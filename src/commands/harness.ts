import { Command } from 'commander';
import { runHarnessServe, type HarnessServeOptions } from '../harness/serve';
import { registerHarnessClientCommands } from './harnessClient';

// ---------------------------------------------------------------------------
// `autodev harness …` — the harness API (docs/HARNESS-API-PLAN.md §3.1).
//   serve  (P2) — run the task loop with the HTTP + SSE harness server attached.
//   stdio / submit / get / ls / cancel / steer / answer / watch — P3.
// ---------------------------------------------------------------------------

function collect(value: string, prev: string[] = []): string[] {
  return [...prev, value];
}

export function harnessCommand(program: Command): void {
  const harness = program
    .command('harness')
    .description('Drive and watch an agent through the local harness API (HTTP + SSE)');

  harness
    .command('serve [path]')
    .description('Run the task loop (same as `start`) with the harness HTTP/SSE server on 127.0.0.1')
    .option('-p, --provider <provider>', 'AI provider (same resolution as `autodev start`)')
    .option('-m, --model <model>', 'Model for this run (same resolution as `autodev start`)')
    .option('--port <port>', 'TCP port on 127.0.0.1 (default 0 = random; written to .autodev/harness.json)')
    .option('--socket', 'Serve on .autodev/harness.sock (0600); TCP too only when --port is given')
    .option('--no-office', 'Ignore any office binding in .autodev/settings.json for this run')
    .option('--token-file <file>', 'Stable bearer token: read from <file>, or create it (0600) when missing')
    .option('--allow-origin <origin>', 'Allow this browser Origin (repeatable; default: browser origins are refused)', collect, [] as string[])
    .action(async (workspacePath: string | undefined, opts: HarnessServeOptions) => {
      await runHarnessServe(workspacePath, opts);
    });

  registerHarnessClientCommands(harness);
}
