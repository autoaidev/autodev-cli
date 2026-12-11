import { Command } from 'commander';
import { runHarnessServe, type HarnessServeOptions } from '../harness/serve';
import { runHarnessStdio, type HarnessStdioOptions } from '../harness/stdio';
import { registerHarnessClientCommands } from './harnessClient';

// ---------------------------------------------------------------------------
// `autodev harness …` — the harness API (docs/HARNESS-API-PLAN.md §3.1).
//   serve  (P2) — run the task loop with the HTTP + SSE harness server attached.
//   stdio  (P3) — the same loop driven by JSON-RPC 2.0 over stdin/stdout (embedding).
//   submit / get / ls / cancel / steer / answer / watch — P3 thin clients.
// ---------------------------------------------------------------------------

function collect(value: string, prev: string[] = []): string[] {
  return [...prev, value];
}

export function harnessCommand(program: Command): void {
  const harness = program
    .command('harness')
    .description('Drive and watch an agent through the local harness API (HTTP + SSE, or JSON-RPC over stdio)');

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

  harness
    .command('stdio [path]')
    .description('Run the task loop (same as `start`) driven by newline-delimited JSON-RPC 2.0 on stdin/stdout (for embedding; logs go to stderr)')
    .option('-p, --provider <provider>', 'AI provider (same resolution as `autodev start`)')
    .option('-m, --model <model>', 'Model for this run (same resolution as `autodev start`)')
    .option('--no-office', 'Ignore any office binding in .autodev/settings.json for this run')
    .action(async (workspacePath: string | undefined, opts: HarnessStdioOptions) => {
      await runHarnessStdio(workspacePath, opts);
    });

  registerHarnessClientCommands(harness);
}
