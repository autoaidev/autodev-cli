// ---------------------------------------------------------------------------
// hookToolOutputCap — keep native-hook tool results small in the LOCAL log.
//
// Claude Code and grok hand every PostToolUse hook the whole tool result
// (`tool_response` / `toolResult`, up to 128 KiB for grok), and the generated
// hook script used to append it to `.autodev/hooks-events.jsonl` as is. Most of
// that file was tool output, single lines reached hundreds of KB, and readers
// that look at the last 64 KB (cliExit) could miss the StopFailure record that
// follows. The full output is already in the provider's own transcript.
//
// A tool-result field whose JSON is over `limit` bytes (default 2 KB) is cut:
//   - a string becomes `{ text, truncated: true, bytes, sha256 }`
//     (the same `{ text }` shape the CLI's own tool_output uses);
//   - an object keeps its keys, with its string leaves cut to a shared budget,
//     plus `_truncated: { bytes, sha256 }`;
//   - an array becomes `{ text: <head of its JSON>, truncated: true, bytes, sha256 }`.
// `bytes` and `sha256` describe the whole original value (the string itself,
// or JSON.stringify of an object / array).
//
// A cut never ends inside a token: the kept text stops before the run of
// non-whitespace characters that crosses the limit, so a secret straddling the
// cut is dropped whole, never half-kept (the office forwarder redacts the line
// after this, and a half secret would not match its patterns).
//
// `capHookToolOutputs` is written as a self-contained plain function (all
// dependencies passed in, no template syntax) because its SOURCE is embedded
// into the generated hook scripts (hooksManager), which run outside this
// package. Never throws.
// ---------------------------------------------------------------------------

export const HOOK_TOOL_OUTPUT_LIMIT = 2048;
/** Top-level keys that carry a tool RESULT (Claude snake_case, grok camelCase). */
export const HOOK_TOOL_OUTPUT_KEYS: readonly string[] = ['tool_response', 'tool_output', 'toolResult', 'toolOutput'];

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Cap the tool-result fields of one hook payload in place. `cryptoMod` is
 * node's `crypto`. Returns the number of fields cut. Self-contained (embedded
 * in scripts): needs only `cryptoMod` and global Buffer.
 */
export function capHookToolOutputs(d: any, cryptoMod: any, limit: number): number {
  const KEYS = ['tool_response', 'tool_output', 'toolResult', 'toolOutput'];
  const LIM = limit > 0 ? limit : 2048;
  const MAX_ITEMS = 20;
  const MAX_KEYS = 50;
  const MAX_DEPTH = 8;
  const isWs = (c: string): boolean => c === ' ' || c === '\n' || c === '\r' || c === '\t' || c === '\f' || c === '\v';
  // Longest prefix of `s` within `max` UTF-8 bytes that does not end inside a
  // non-whitespace run which continues past the cut.
  const head = (s: string, max: number): string => {
    if (max <= 0) { return ''; }
    if (Buffer.byteLength(s, 'utf8') <= max) { return s; }
    let n = 0; let i = 0;
    while (i < s.length) {
      const cp = s.codePointAt(i) as number;
      const w = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
      if (n + w > max) { break; }
      n += w; i += cp > 0xffff ? 2 : 1;
    }
    if (i >= s.length || isWs(s[i])) { return s.slice(0, i); }
    let j = i;
    while (j > 0 && !isWs(s[j - 1])) { j--; }
    return s.slice(0, j);
  };
  const digest = (s: string): string => {
    try { return cryptoMod.createHash('sha256').update(s, 'utf8').digest('hex'); } catch { return ''; }
  };
  let cut = 0;
  for (const k of KEYS) {
    if (!d || typeof d !== 'object' || !Object.prototype.hasOwnProperty.call(d, k)) { continue; }
    const v = d[k];
    if (v === null || v === undefined) { continue; }
    let full: string;
    if (typeof v === 'string') { full = v; }
    else if (typeof v === 'object') {
      if (v.truncated === true && typeof v.sha256 === 'string') { continue; }
      if (v._truncated && typeof v._truncated === 'object') { continue; }
      try { full = JSON.stringify(v); } catch { continue; }
      if (typeof full !== 'string') { continue; }
    } else { continue; }
    const bytes = Buffer.byteLength(full, 'utf8');
    if (bytes <= LIM) { continue; }
    const sha256 = digest(full);
    if (typeof v === 'string' || Array.isArray(v)) {
      d[k] = { text: head(full, LIM), truncated: true, bytes, sha256 };
      cut++;
      continue;
    }
    let budget = LIM;
    const walk = (x: any, depth: number): any => {
      if (typeof x === 'string') {
        const h = head(x, budget);
        budget -= Buffer.byteLength(h, 'utf8');
        return h;
      }
      if (x === null || typeof x !== 'object') { return x; }
      if (depth >= MAX_DEPTH) { return Array.isArray(x) ? [] : {}; }
      if (Array.isArray(x)) {
        const out: any[] = [];
        for (let i = 0; i < x.length && i < MAX_ITEMS; i++) {
          if (budget <= 0 && i > 0) { break; }
          out.push(walk(x[i], depth + 1));
        }
        return out;
      }
      const out: any = {};
      let n = 0;
      for (const key of Object.keys(x)) {
        if (n++ >= MAX_KEYS) { break; }
        out[key] = walk(x[key], depth + 1);
      }
      return out;
    };
    const capped = walk(v, 0);
    capped._truncated = { bytes, sha256 };
    d[k] = capped;
    cut++;
  }
  return cut;
}

/* eslint-enable @typescript-eslint/no-explicit-any */

/**
 * JS source for embedding into a generated script: defines
 * `capHookToolOutputs(d, crypto, limit)` and
 * `autodevCapToolOutputs(d, crypto)` (the default limit).
 */
export function hookToolOutputCapSnippet(): string {
  return [
    capHookToolOutputs.toString(),
    'function autodevCapToolOutputs(d, cryptoMod) {',
    '  try { capHookToolOutputs(d, cryptoMod, ' + HOOK_TOOL_OUTPUT_LIMIT + '); } catch { }',
    '}',
  ].join('\n');
}
