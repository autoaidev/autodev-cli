import { spawn } from 'child_process';
import * as fs from 'fs';
import { childProcessEnv } from '../core/childEnv';

// Minimal process runner for the remote flow: argv array (never a shell on this
// side), optional stdin (string / Buffer / a file streamed in), captured output.
// Secrets only ever travel in `input` — callers must never put them in `args`.

export interface ProcResult { code: number; stdout: string; stderr: string }

export interface ProcOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Written to stdin, then stdin is closed. */
  input?: string | Buffer;
  /** A file streamed to stdin (large: the repo bundle). */
  inputFile?: string;
  timeoutMs?: number;
}

export function runProc(bin: string, args: string[], opts: ProcOptions = {}): Promise<ProcResult> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, {
        cwd: opts.cwd, env: childProcessEnv(opts.env ?? process.env), windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ code: 127, stdout: '', stderr: `${bin}: ${(e as Error).message}` });
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let done = false;
    const finish = (r: ProcResult): void => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      finish({ code: 124, stdout: Buffer.concat(out).toString('utf8'), stderr: `${bin}: timed out` });
    }, opts.timeoutMs ?? 120_000);
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    child.on('error', (e: NodeJS.ErrnoException) => {
      finish({ code: 127, stdout: '', stderr: e.code === 'ENOENT' ? `${bin}: command not found` : `${bin}: ${e.message}` });
    });
    child.on('close', (code) => finish({ code: code ?? 1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
    child.stdin.on('error', () => { /* the child exited before reading stdin — reported via its exit code */ });
    if (opts.inputFile) {
      const rs = fs.createReadStream(opts.inputFile);
      rs.on('error', () => { try { child.stdin.end(); } catch { /* ignore */ } });
      rs.pipe(child.stdin);
    } else {
      child.stdin.end(opts.input ?? '');
    }
  });
}
