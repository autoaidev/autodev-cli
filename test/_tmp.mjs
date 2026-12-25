// Shared temp directories for the smoke suite.
//
// makeTmp(prefix) is mkdtempSync(path.join(os.tmpdir(), prefix)) plus removal:
//   - process exit (sync, so process.exit and a normal end both clean up)
//   - removeTmp(), which withTmp() calls from a finally block
//
// The exit hook is the one that matters for this suite: the smokes are plain
// scripts, and process.exit() does not run a caller's finally. withTmp() is
// the explicit finally/after path when a test wants the directory gone before
// the process ends.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tracked = new Set();
let hooked = false;

function removeAll() {
  const list = [...tracked].reverse();
  tracked.clear();
  for (const dir of list) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}

function hook() {
  if (hooked) { return; }
  hooked = true;
  process.on('exit', removeAll);
}

/** Remember `target` (a directory or a file path) and delete it when this process exits. */
export function trackTmp(target) {
  hook();
  tracked.add(target);
  return target;
}

/** Drop one tracked path now. Used from finally blocks. */
export function removeTmp(target) {
  tracked.delete(target);
  try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* best-effort */ }
}

/**
 * Create a temp directory under os.tmpdir() and register it for removal on
 * process exit. `prefix` is passed through unchanged (include the trailing
 * dash yourself, same as mkdtempSync).
 */
export function makeTmp(prefix) {
  hook();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tracked.add(dir);
  return dir;
}

/**
 * Create a temp directory, run `fn(dir)`, and always remove it — from a
 * finally block when `fn` is sync or rejects, and when the returned promise
 * settles. The process-exit hook is the backstop if `fn` calls process.exit
 * (that path skips finally).
 */
export async function withTmp(prefix, fn) {
  const dir = makeTmp(prefix);
  try {
    return await fn(dir);
  } finally {
    removeTmp(dir);
  }
}
