// ---------------------------------------------------------------------------
// noShell — spawn a command without asking a shell to parse it.
//
// `spawn(cmd, args, { shell: true })` concatenates argv and hands it to
// `/bin/sh -c` or `cmd.exe`. A package name or MCP arg that arrived from a
// repo's `.mcp.json` (or an office frame) can then run whatever it likes.
// Every probe in this file keeps `shell: false`. On Windows a `.cmd` / `.bat`
// shim cannot be CreateProcess'd, so it is launched as `cmd.exe /d /s /c`
// with each argument quoted. `/d` skips AutoRun, `/s` strips exactly one
// outer quote pair. `%` is doubled so cmd does not expand variables, and
// embedded quotes are doubled. Newlines and NULs cannot be quoted safely
// and are rejected.
// ---------------------------------------------------------------------------

export interface SpawnSpec {
  command: string;
  args: string[];
  shell: false;
  /** Set when `args` are already quoted for cmd.exe and Node must not re-quote. */
  windowsVerbatimArguments?: true;
}

const NUL_OR_NEWLINE = /[\0\r\n]/;

/** One argv element quoted for `cmd.exe /d /s /c`. */
export function quoteCmdArg(arg: string): string {
  if (typeof arg !== 'string' || NUL_OR_NEWLINE.test(arg)) {
    throw new Error('refusing a command argument with NUL or newline');
  }
  return `"${arg.replace(/%/g, '%%').replace(/"/g, '""')}"`;
}

/**
 * `cmd.exe /d /s /c "<quoted argv>"`. The extra quotes around the whole
 * command are what `/s` strips; what remains is one quoted token per argument.
 */
export function cmdExeInvocation(argv: readonly string[]): SpawnSpec {
  if (argv.length === 0 || argv.some((a) => typeof a !== 'string' || a.length === 0)) {
    throw new Error('refusing an empty command');
  }
  const line = `"${argv.map(quoteCmdArg).join(' ')}"`;
  return {
    command: 'cmd.exe',
    args: ['/d', '/s', '/c', line],
    shell: false,
    windowsVerbatimArguments: true,
  };
}

/**
 * How to spawn `argv` with no shell. On Windows, extensionless commands and
 * `.cmd` / `.bat` shims go through {@link cmdExeInvocation}. `.exe` / `.com`
 * and every non-Windows command are spawned directly.
 */
export function spawnSpec(argv: readonly string[], platform: NodeJS.Platform): SpawnSpec {
  const [cmd, ...args] = argv;
  if (!cmd) { throw new Error('refusing an empty command'); }
  if (platform === 'win32' && !/\.(exe|com)$/i.test(cmd)) {
    return cmdExeInvocation(argv);
  }
  if (args.some((a) => typeof a !== 'string' || NUL_OR_NEWLINE.test(a)) || NUL_OR_NEWLINE.test(cmd)) {
    throw new Error('refusing a command argument with NUL or newline');
  }
  return { command: cmd, args: [...args], shell: false };
}
