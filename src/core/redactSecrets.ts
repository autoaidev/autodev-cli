// Secrets anonymizer for OUTBOUND agent content.
//
// Agent-originated content (tool calls/output, bash output, file reads,
// assistant prose) is forwarded from the CLI to the pixel-office, where it is
// STORED and DISPLAYED in the office feed/chat. Secrets (API keys, tokens) can
// leak into that stream. We redact them HERE, before the content leaves the
// machine — mirroring how the tutor project redacts its trace files.
//
// Scope: this is applied ONLY to outbound content going to the office (hook
// events, assistant narration, autonomy task results / A2A replies). It is NOT
// applied to the model's actual input, local files on disk, or the api_key used
// for auth (that travels as an HTTP header, not as content).
//
// Performance: the pattern list is compiled ONCE at module load (the const
// array below) and reused for every call. `redactSecrets` runs on every
// forwarded event, so we never rebuild RegExp objects per-call.
//
// Ordering: patterns run in array order — SPECIFIC shapes before GENERIC ones
// (e.g. `sk-ant-` before the generic `sk-` key, so an Anthropic key is labelled
// as such and its remainder can't be re-matched by a broader rule).
//
// The min-length bounds in each pattern are deliberate: they stop the generic
// rules from mangling ordinary prose. Do NOT loosen them.

interface RedactPattern {
  name: string;
  re: RegExp;      // MUST carry the global flag (we call String.replace with it)
  replacement: string;
}

// NOTE on emails: the reference trace-redactor also maps plain email addresses
// (PII). We DELIBERATELY do NOT redact emails here — user emails legitimately
// appear in the office UI (character owners, teammates), and redacting them
// would mangle normal content. So no email pattern is included.

// Exact secret values learned at runtime (resolved MCP credentials). Patterns
// cannot know these shapes. Longer values are replaced first so a shorter
// secret that is a substring of a longer one cannot leave a tail behind.
// Values shorter than 4 characters are not registered: replacing them would
// eat ordinary words. Callers still must not log those.
const runtimeSecrets: string[] = [];
const runtimeSeen = new Set<string>();

/** Remember a secret so later redaction removes it from hooks, traces and reports. */
export function rememberSecret(value: string): void {
  if (typeof value !== 'string' || value.length < 4) { return; }
  if (runtimeSeen.has(value)) { return; }
  runtimeSeen.add(value);
  runtimeSecrets.push(value);
  runtimeSecrets.sort((a, b) => b.length - a.length);
}

function applyRuntimeSecrets(text: string): string {
  if (runtimeSecrets.length === 0 || !text) { return text; }
  let out = text;
  for (const secret of runtimeSecrets) {
    if (out.includes(secret)) { out = out.split(secret).join('[REDACTED]'); }
  }
  return out;
}

const PATTERNS: readonly RedactPattern[] = [
  // Anthropic API keys — must run BEFORE the generic `sk-` rule.
  { name: 'anthropic_key', re: /sk-ant-[A-Za-z0-9_-]{15,}/g, replacement: 'sk-ant-REDACTED' },
  // Generic OpenAI-style `sk-…` keys.
  { name: 'openai_style_key', re: /sk-[A-Za-z0-9]{20,}/g, replacement: 'sk-REDACTED' },
  // xAI (grok) API keys.
  { name: 'xai_key', re: /xai-[A-Za-z0-9_-]{20,}/g, replacement: 'xai-REDACTED' },
  // GitHub tokens: gho_/ghp_/ghr_/ghs_/ghu_.
  { name: 'gh_token', re: /gh[oprsu]_[A-Za-z0-9]{20,}/g, replacement: 'gh_REDACTED' },
  // GitHub fine-grained PATs.
  { name: 'gh_pat', re: /github_pat_[A-Za-z0-9_]{20,}/g, replacement: 'github_pat_REDACTED' },
  // Google API keys.
  { name: 'google_api_key', re: /AIza[0-9A-Za-z_-]{25,}/g, replacement: 'AIza_REDACTED' },
  // Slack tokens: xoxb/xoxa/xoxp/xoxr/xoxs.
  { name: 'slack_token', re: /xox[baprs]-[0-9A-Za-z-]{20,}/g, replacement: 'xoxX-REDACTED' },
  // AWS access key IDs.
  { name: 'aws_access_key', re: /AKIA[0-9A-Z]{16}/g, replacement: 'AKIA_REDACTED' },
  // Stripe secret/publishable/restricted live+test keys.
  { name: 'stripe_key', re: /(?:sk|pk|rk)_(?:live|test)_[0-9A-Za-z]{20,}/g, replacement: 'stripe_REDACTED' },
  // JWTs (three base64url segments). The lookbehind stops a match from
  // starting mid-token, which keeps long dotless runs of `eyJ` linear.
  { name: 'jwt_token', re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, replacement: 'eyJ.REDACTED.JWT' },
  // `Bearer <token>` — keep the "Bearer " prefix, redact the credential.
  { name: 'bearer_token', re: /([Bb]earer\s+)[A-Za-z0-9._~+/=-]{20,}/g, replacement: '$1REDACTED_BEARER' },
  // PEM private-key blocks (RSA / EC / OPENSSH / generic).
  { name: 'private_key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, replacement: '-----REDACTED_PRIVATE_KEY-----' },
  // JSON `"password": "…"` values.
  { name: 'password_json', re: /("[Pp]ass(?:word|wd)"\s*:\s*")[^"\\]+(")/g, replacement: '$1REDACTED$2' },
  // JSON `"token"/"auth_token"/"api_token"` values.
  { name: 'token_json', re: /("(?:[Aa]uth|[Aa]pi)?_?[Tt]oken"\s*:\s*")[^"\\]{15,}(")/g, replacement: '$1REDACTED$2' },
  // Shell/env assignments whose NAME contains TOKEN, SECRET, API_KEY (or
  // APIKEY / API-KEY), PASSWORD, or PASSWD — including a bare name with nothing
  // before the keyword (`API_KEY=…`, `TOKEN=…`, `PASSWORD=…`, `SECRET=…`).
  // The prefix is optional: an earlier form required one leading [A-Z], which
  // consumed the first letter of a bare keyword so `API_KEY=` never matched.
  { name: 'env_var_secret', re: /(?<![A-Z0-9_])((?:[A-Z][A-Z0-9_]*)?(?:TOKEN|SECRET|API[_-]?KEY|PASSWORD|PASSWD)[A-Z0-9_]*\s*[:=]\s*["']?)[A-Za-z0-9/_+.=-]{15,}/g, replacement: '$1REDACTED' },
  // ── Our own pixel-office agent credential shapes ────────────────────────────
  // These are the office agent api_keys (`agt_…`) and personal access tokens
  // (`pat_…`). They authenticate a character to the office and must NEVER show
  // up in the office feed itself.
  { name: 'agt_key', re: /agt_[A-Za-z0-9]{16,}/g, replacement: 'agt_REDACTED' },
  { name: 'pat_key', re: /pat_[A-Za-z0-9]{16,}/g, replacement: 'pat_REDACTED' },
  // MineSkin (and similarly prefixed) API keys. A bare `msk_…` in a command
  // line has no env-var name for the rule above to catch.
  { name: 'msk_key', re: /msk_[A-Za-z0-9_-]{16,}/g, replacement: 'msk_REDACTED' },
];

/**
 * Redact known secret shapes from a single string. Applies every pattern in
 * order (specific before generic). Returns the string unchanged when it holds
 * no secrets. Safe on empty / non-secret prose.
 */
export function redactSecrets(text: string): string {
  if (!text) { return text; }
  // URL userinfo first, so a token used as a username or password is replaced
  // whole (`***@`) before a shape rule rewrites only the token and leaves the
  // rest of the userinfo in place.
  let out = redactUrlCredentials(text);
  out = applyRuntimeSecrets(out);
  for (const p of PATTERNS) {
    // `re` is a shared module-level RegExp with the global flag. String.replace
    // does not rely on / advance its lastIndex, so reuse is safe and allocation-
    // free (unlike RegExp.exec, which would need a lastIndex reset).
    out = out.replace(p.re, p.replacement);
  }
  return out;
}

/**
 * Redact `text` in full, THEN keep at most `max` characters.
 *
 * Cutting first drops the prefix a pattern needs: a token sliced mid-way no
 * longer matches `ghp_…`, and a PEM block sliced inside loses its BEGIN line
 * so the private-key rule never fires. Redaction is idempotent, so a later
 * pass over the shortened text is harmless.
 *
 * `tail` keeps the end and, when it cuts, prefixes `…` (the task-stdout
 * summary). The default keeps the head (complete_task, send_message, Discord).
 */
export function redactThenTruncate(text: string, max: number, end: 'head' | 'tail' = 'head'): string {
  const redacted = redactSecrets(text || '');
  const cap = max < 0 ? 0 : max;
  if (redacted.length <= cap) { return redacted; }
  if (end === 'tail') { return '…' + redacted.slice(-cap); }
  return redacted.slice(0, cap);
}

/** A JSON object literal or a null-prototype dictionary — not Date, URL, Map, … */
function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Deep-redact every STRING value inside an object/array, leaving structure and
 * KEYS intact. Hook events forwarded to the office are objects (not flat
 * strings) — their tool_input.command, tool_response, message text, etc. can
 * each carry a secret — so we walk the whole value and run `redactSecrets` on
 * every string leaf. Non-string leaves (numbers, booleans, null) pass through
 * untouched. Returns a NEW value; the input is not mutated.
 *
 * Date, URL, and any other object with `toJSON` are serialized through that
 * hook (then redacted) instead of walked with `Object.entries`. Those objects
 * have no enumerable own fields, so walking them used to turn them into `{}`
 * and drop the ISO timestamp / href that `JSON.stringify` would have emitted.
 * A URL href is also passed through `redactUrl`: stringifying it would
 * otherwise publish a userinfo password that the old `{}` had hidden.
 * A non-plain object with no enumerable fields (Map, and friends) is left
 * intact. One that has enumerable fields is copied and redacted — leaving the
 * instance itself would let `JSON.stringify` emit the raw strings.
 */
export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') {
    return redactSecrets(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((v) => redactDeep(v)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    // Buffer.toJSON() is `{type:'Buffer', data:[bytes]}`. Publishing that
    // publishes the secret. Decode and redact instead (ASCII secrets survive
    // utf8). A non-text buffer still cannot leak its raw bytes.
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
      return redactSecrets(value.toString('utf8')) as unknown as T;
    }
    const toJSON = (value as { toJSON?: () => unknown }).toJSON;
    if (typeof toJSON === 'function') {
      try {
        const json = toJSON.call(value);
        // A toJSON that returns `this` would recurse forever.
        if (json !== value) {
          const next = redactDeep(json);
          if (value instanceof URL && typeof next === 'string') {
            return redactUrl(next) as unknown as T;
          }
          return next as unknown as T;
        }
      } catch { /* fall through — keep the object rather than turning it into {} */ }
    }
    const entries = Object.entries(value as Record<string, unknown>);
    if (!isPlainObject(value) && entries.length === 0) { return value; }
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      out[k] = redactDeep(v);
    }
    return out as unknown as T;
  }
  return value;
}

// ─────────────────────────────────────────────────────────────────────────────
// Display masking for LOCAL CLI output (`autodev config`, `config get/set`,
// `login`, `mcp-operate` banners, …).
//
// `redactSecrets` above knows secret SHAPES (agt_/pat_/sk-…) and URL userinfo
// (`redactUrlCredentials`). Settings and URLs also carry secrets whose shape is
// arbitrary — the office token in `wsUrl?token=…`, `vncPassword`, a Discord bot
// token — so display code masks by KEY NAME and by URL STRUCTURE (query params,
// userinfo) as well. Userinfo goes through the same redactor as outbound text.
// Everything a command prints about configuration goes through `maskSettingValue` /
// `maskSettings` / `redactUrl`, so a new secret-bearing setting is masked by
// default as long as its name says what it is (…Token/…Key/…Secret/…Password).
// ─────────────────────────────────────────────────────────────────────────────

/** Placeholder printed in place of a masked secret value. */
export const SECRET_MASK = '***';

// A settings/env/header KEY whose value is a credential. Matched case-insensitively
// anywhere in the name (serverApiKey, discordToken, copilotGithubToken,
// vncPassword, GITHUB_PERSONAL_ACCESS_TOKEN, Authorization, …), plus any name
// ending in "key" (serverApiKey, accessKey, licenseKey).
const SECRET_KEY_RE = /token|secret|passw(?:or)?d|api[_-]?key|private[_-]?key|access[_-]?key|credential|authorization|cookie|signature|key$/i;

// URL query-param names that carry a credential even though they are too short
// or generic for SECRET_KEY_RE (`?key=`, `?sig=`, `?code=`, `?pat=`).
const SECRET_PARAM_RE = /^(?:key|pass|pwd|pw|auth|code|sig|jwt|pat|session|sid|apikey|x-amz-signature|x-amz-credential|x-amz-security-token)$/i;

/** True when a setting/env/header/param name denotes a credential value. */
export function isSecretKey(key: string): boolean {
  return !!key && SECRET_KEY_RE.test(key);
}

function isSecretParam(name: string): boolean {
  let n = name;
  try { n = decodeURIComponent(name); } catch { /* keep raw */ }
  return isSecretKey(n) || SECRET_PARAM_RE.test(n);
}

// `?name=value` / `&name=value` / `#name=value`, including percent-encoded `?` and `&`.
const URL_PARAM_RE = /([?&;#]|%3[fF]|%26)([^=&#\s?]+)=([^&#\s]*)/g;

/**
 * Stands in for the whole `user:password@` or long token-as-username.
 * The `@` stays in the marker so the host is still delimited.
 * `https://user:password@host` → `https://***@host`.
 */
export const URL_CREDENTIAL_MARKER = `${SECRET_MASK}@`;

/** A lone username this long (no colon) is treated as a token. Shorter names (`git`) stay. */
const URL_TOKEN_USER_MIN = 16;
/** Scheme names are short; capping the scan keeps a crafted string linear. */
const SCHEME_MAX = 32;
/** A quoted user or password longer than this ends the part instead of being skipped. */
const QUOTED_PART_MAX = 4096;
/** Host parse never reads more than this, so each `@` check is O(1). */
const HOST_MAX = 253;

interface UrlCredHit {
  /** First character of the userinfo (right after the scheme separator). */
  start: number;
  /** Index of the separating `@` or `%40`. */
  at: number;
  /** Index just past that separator. */
  end: number;
  /** Running userinfo facts for this separator. Avoids rescanning a long password. */
  colon: boolean;
  other: boolean;
  ulen: number;
}

function isHexChar(c: string | undefined): boolean {
  if (!c) { return false; }
  const n = c.charCodeAt(0);
  return (n >= 48 && n <= 57) || (n >= 65 && n <= 70) || (n >= 97 && n <= 102);
}

function isSchemeChar(c: string): boolean {
  const n = c.charCodeAt(0);
  return (n >= 65 && n <= 90) || (n >= 97 && n <= 122) || (n >= 48 && n <= 57) || c === '+' || c === '-' || c === '.';
}

function isWordChar(c: string): boolean {
  const n = c.charCodeAt(0);
  return (n >= 65 && n <= 90) || (n >= 97 && n <= 122) || (n >= 48 && n <= 57) || c === '_';
}

/** `%HH` at `i`, hex compared case-insensitively (`3a`, `2f`, `40`). */
function isPct(s: string, i: number, hex: string): boolean {
  return i + 2 < s.length && s[i] === '%' && (s[i + 1] + s[i + 2]).toLowerCase() === hex;
}

/** Space, slash, quote-adjacent wrappers, and JSON backslash end an authority part. Quotes are handled apart. */
function isHardStop(c: string): boolean {
  return c === '/' || c === '?' || c === '#' || c === '\\'
    || c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\0'
    || c === '<' || c === '>' || c === '`';
}

function isBoundary(s: string, j: number, n: number): boolean {
  if (j >= n) { return true; }
  const c = s[j];
  if (c === '/' || c === '?' || c === '#' || c === '\\' || c === '"' || c === "'" || c === '`'
    || c === '<' || c === '>' || c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\0'
    || c === ')' || c === ']' || c === ',' || c === ';' || c === '|' || c === '{' || c === '}') { return true; }
  if (isPct(s, j, '2f') || isPct(s, j, '3f') || isPct(s, j, '23')) { return true; }
  return false;
}

function isHostLabelChar(c: string): boolean {
  const n = c.charCodeAt(0);
  return (n >= 65 && n <= 90) || (n >= 97 && n <= 122) || (n >= 48 && n <= 57) || c === '-' || c === '_';
}

function portThenBoundary(s: string, j: number, n: number): boolean {
  if (j < n && s[j] === ':') {
    let k = j + 1;
    let digits = 0;
    while (k < n && digits < 5 && s[k] >= '0' && s[k] <= '9') { k++; digits++; }
    if (digits === 0 || (k < n && s[k] >= '0' && s[k] <= '9')) { return false; }
    j = k;
  }
  return isBoundary(s, j, n);
}

function validIpv6(s: string, i: number, n: number): boolean {
  if (s[i] !== '[') { return false; }
  let j = i + 1;
  const cap = Math.min(n, i + 48);
  let colons = 0;
  let hexRun = 0;
  while (j < cap && s[j] !== ']') {
    const c = s[j];
    if (c === ':') { colons++; hexRun = 0; j++; continue; }
    if (isHexChar(c)) {
      hexRun++;
      if (hexRun > 4) { return false; }
      j++;
      continue;
    }
    // IPv4 tail inside the brackets (`::ffff:192.0.2.1` is not required; dots are allowed).
    if (c === '.') { hexRun = 0; j++; continue; }
    return false;
  }
  if (j >= cap || s[j] !== ']' || colons < 2) { return false; }
  return portThenBoundary(s, j + 1, n);
}

/** Hostname or bracketed IPv6, optional `:port`, then a real boundary. Bounded by HOST_MAX. */
function validHostPort(s: string, i: number, n: number): boolean {
  if (i >= n) { return false; }
  if (s[i] === '[') { return validIpv6(s, i, n); }
  let j = i;
  const cap = Math.min(n, i + HOST_MAX);
  let label = 0;
  let labels = 0;
  while (j < cap) {
    const c = s[j];
    // Encoded slash, question mark, or hash ends the host the same way the raw character does.
    if (isPct(s, j, '2f') || isPct(s, j, '3f') || isPct(s, j, '23')) { break; }
    if (c === '%' && isHexChar(s[j + 1]) && isHexChar(s[j + 2])) {
      if (label === 0 || label + 1 > 63) { return false; }
      label++;
      j += 3;
      continue;
    }
    if (isHostLabelChar(c)) {
      if (label === 0 && (c === '-' || c === '_')) { return false; }
      label++;
      if (label > 63) { return false; }
      j++;
      continue;
    }
    if (c === '.') {
      if (label === 0 || s[j - 1] === '-' || s[j - 1] === '_') { return false; }
      labels++;
      label = 0;
      j++;
      continue;
    }
    break;
  }
  // A trailing dot is a real FQDN (`example.com.`). An empty label anywhere else is not.
  if (label === 0) {
    if (labels === 0 || (j < n && s[j] === '.')) { return false; }
  } else if (s[j - 1] === '-' || s[j - 1] === '_') { return false; }
  return portThenBoundary(s, j, n);
}

/**
 * One authority slash: any number of backslashes, then `/` or `%2F`.
 * `https://`, `https:\/\/`, and `https:%2F%2F` all count. Returns the index after it.
 */
function matchOneSlash(s: string, i: number): number {
  let j = i;
  while (j < s.length && s[j] === '\\') { j++; }
  if (j < s.length && s[j] === '/') { return j + 1; }
  if (isPct(s, j, '2f')) { return j + 3; }
  return -1;
}

/** Index after `://` / `:\/\/` / `:%2F%2F` / `%3A%2F%2F`, or -1. `colonAt` points at `:` or `%`. */
function matchSchemeSep(s: string, colonAt: number): number {
  let i = colonAt;
  if (i < s.length && s[i] === ':') { i++; }
  else if (isPct(s, i, '3a')) { i += 3; }
  else { return -1; }
  const a = matchOneSlash(s, i);
  if (a < 0) { return -1; }
  return matchOneSlash(s, a);
}

/**
 * If `s[open]` opens a short quoted part (`"p@ss"`, which may contain `/`),
 * return the index just past the closer. A quote that does not close inside
 * the cap is not a quoted part. The cap keeps a run of quotes linear.
 */
function skipQuotedPart(s: string, open: number): number {
  const q = s[open];
  const max = Math.min(s.length, open + 1 + QUOTED_PART_MAX);
  let i = open + 1;
  while (i < max) {
    const c = s[i];
    if (c === '\\') { i += 2; continue; }
    if (c === q) { return i + 1; }
    i++;
  }
  return -1;
}

/** `user:password` (either side may be empty, but not both) or a username of 16+ characters. */
function flagsAreCredential(colon: boolean, other: boolean, ulen: number): boolean {
  if (ulen <= 0) { return false; }
  if (colon) { return other; }
  return ulen >= URL_TOKEN_USER_MIN;
}

/**
 * Credential userinfo inside URLs. One left-to-right scan; each `@` host check
 * is capped, and a quoted part is capped, so a crafted 200 KB string stays linear.
 * The separator is the last `@` / `%40` that is followed by a valid host[:port].
 * Once that host is in hand, a quote ends the URL. Before that, a balanced
 * quoted part is one piece of the userinfo (`user:"p@ss"@host`, slash allowed).
 * No scheme → nothing (bare `user:pass@host`, `image:tag@sha256:…`, `git@github.com:owner/repo`).
 */
function findUrlCredentials(text: string): UrlCredHit[] {
  if (text.indexOf(':') < 0 && text.indexOf('%') < 0) { return []; }
  const n = text.length;
  const hits: UrlCredHit[] = [];
  let i = 0;
  while (i < n) {
    const startChar = text[i];
    const letter = (startChar >= 'A' && startChar <= 'Z') || (startChar >= 'a' && startChar <= 'z');
    if (!letter || (i > 0 && isWordChar(text[i - 1]))) { i++; continue; }
    let j = i + 1;
    const schemeCap = Math.min(n, i + SCHEME_MAX);
    while (j < schemeCap && isSchemeChar(text[j])) { j++; }
    const sepEnd = j < n ? matchSchemeSep(text, j) : -1;
    if (sepEnd < 0) { i++; continue; }

    const authStart = sepEnd;
    const ats: UrlCredHit[] = [];
    // Facts for the bytes since authStart, maintained as we walk, so each `@`
    // is O(1). Rescanning a long password at every `@` is quadratic.
    let colon = false;
    let other = false;
    let ulen = 0;
    let seenValid = false;
    let k = authStart;
    const note = (from: number, to: number): void => {
      ulen += to - from;
      let t = from;
      while (t < to) {
        if (text[t] === ':') { colon = true; t++; continue; }
        if (t + 2 < to && isPct(text, t, '3a')) { colon = true; t += 3; continue; }
        other = true;
        t++;
      }
    };
    while (k < n) {
      const c = text[k];
      if (c === '\\') {
        const n1 = text[k + 1];
        // `\/` is a JSON-escaped slash and ends the authority, same as `/`.
        // `\"` and other escapes are one character of the password.
        if (!n1 || n1 === '/') { break; }
        if (n1 === ':') { colon = true; }
        else { other = true; }
        ulen += 2;
        k += 2;
        continue;
      }
      if (isHardStop(c)) { break; }
      if (c === '"' || c === "'") {
        if (seenValid) {
          const next = text[k + 1];
          // A quote that closes the URL: JSON (`"` then `,` or `}`), a wrapper, or end.
          // A quote followed by more password text is not that closer
          // (`user:p@ss"word@host` must keep scanning to the real host).
          if (next === undefined || next === ' ' || next === '\t' || next === '\n' || next === '\r'
            || next === ',' || next === '}' || next === ']' || next === ':'
            || next === '"' || next === "'" || next === ')' || next === '>') { break; }
        } else {
          const after = skipQuotedPart(text, k);
          if (after >= 0) { note(k, after); k = after; continue; }
        }
        other = true;
        ulen++;
        k++;
        continue;
      }
      if (c === '@' || isPct(text, k, '40')) {
        const len = c === '@' ? 1 : 3;
        const hit: UrlCredHit = { start: authStart, at: k, end: k + len, colon, other, ulen };
        if (!seenValid && flagsAreCredential(colon, other, ulen) && validHostPort(text, k + len, n)) {
          seenValid = true;
        }
        ats.push(hit);
        other = true;
        ulen += len;
        k += len;
        continue;
      }
      if (c === ':') { colon = true; ulen++; k++; continue; }
      if (isPct(text, k, '3a')) { colon = true; ulen += 3; k += 3; continue; }
      other = true;
      ulen++;
      k++;
    }
    let chosen: UrlCredHit | null = null;
    for (let a = ats.length - 1; a >= 0; a--) {
      const at = ats[a];
      if (!flagsAreCredential(at.colon, at.other, at.ulen)) { continue; }
      if (!validHostPort(text, at.end, n)) { continue; }
      chosen = at;
      break;
    }
    if (!chosen) { i = sepEnd; continue; }
    hits.push(chosen);
    i = chosen.end;
  }
  return hits;
}

/**
 * Replace URL userinfo credentials in `text` with `URL_CREDENTIAL_MARKER`.
 * Shared by outbound `redactSecrets` and display `redactUrl`.
 * Idempotent: the marker is a 3-character username with no password.
 */
export function redactUrlCredentials(text: string): string {
  if (!text || typeof text !== 'string') { return text; }
  const hits = findUrlCredentials(text);
  if (hits.length === 0) { return text; }
  const parts: string[] = [];
  let last = 0;
  for (const h of hits) {
    parts.push(text.slice(last, h.start));
    parts.push(URL_CREDENTIAL_MARKER);
    last = h.end;
  }
  parts.push(text.slice(last));
  return parts.join('');
}

/** Userinfo values (no trailing `@`) that `redactUrlCredentials` would remove. Longer ones first. */
export function urlCredentialUserinfos(text: string): string[] {
  if (!text || typeof text !== 'string') { return []; }
  const found = findUrlCredentials(text).map((h) => text.slice(h.start, h.at)).filter((u) => u.length >= 4);
  found.sort((a, b) => b.length - a.length);
  return found;
}

/**
 * Mask credentials embedded in URLs inside `text`, keeping the URL readable:
 * scheme, host, path and non-secret params (e.g. `endpoint=<slug>`) survive;
 * secret query params (`token`, `api_key`, `signature`, …) become `***`, and
 * the whole userinfo (`user:password@`, or a username of 16+ characters with
 * no password) becomes `***@`. Works on a bare URL or free text containing URLs.
 * `wss://host/ws?token=abc&endpoint=me` → `wss://host/ws?token=***&endpoint=me`.
 * `https://user:password@host` → `https://***@host`.
 */
export function redactUrl(text: string): string {
  if (!text || typeof text !== 'string') { return text; }
  const out = redactUrlCredentials(text);
  return out.replace(URL_PARAM_RE, (m, sep: string, name: string, val: string) =>
    (val && isSecretParam(name)) ? `${sep}${name}=${SECRET_MASK}` : m);
}

/** Mask a CLI argv-style list: `--token X`, `--api-key=X`, `-k X` style flag values. */
function maskArgs(args: unknown[]): unknown[] {
  const out: unknown[] = [];
  let maskNext = false;
  for (const a of args) {
    if (typeof a !== 'string') { out.push(a); maskNext = false; continue; }
    if (maskNext) { out.push(a ? SECRET_MASK : a); maskNext = false; continue; }
    const m = /^(--?[A-Za-z0-9_-]+)=([\s\S]*)$/.exec(a);
    if (m && isSecretKey(m[1].replace(/^-+/, ''))) { out.push(`${m[1]}=${SECRET_MASK}`); continue; }
    if (/^--?[A-Za-z0-9_-]+$/.test(a) && isSecretKey(a.replace(/^-+/, ''))) { maskNext = true; }
    out.push(redactSecrets(redactUrl(a)));
  }
  return out;
}

function maskDeep(key: string, value: unknown, inheritSecret: boolean): unknown {
  const secret = inheritSecret || isSecretKey(key);
  if (typeof value === 'string') {
    if (secret) { return value ? SECRET_MASK : value; }
    return redactSecrets(redactUrl(value));
  }
  if (Array.isArray(value)) {
    if (!secret && key === 'args') { return maskArgs(value); }
    return value.map((v) => maskDeep(key, v, secret));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = maskDeep(k, v, secret);
    }
    return out;
  }
  return value;
}

/**
 * Masked copy of ONE setting value for display. Secret-named keys print `***`
 * (or '' when unset); other strings keep their text with URL credentials and
 * known secret shapes redacted; arrays/objects are walked recursively (so a
 * `mcpServers.<x>.env.API_TOKEN` or an `Authorization` header is masked too).
 * Numbers/booleans pass through. Returns the masked VALUE (not a string).
 */
export function maskSettingValueRaw(key: string, value: unknown): unknown {
  return maskDeep(key, value, false);
}

/** `maskSettingValueRaw` rendered for terminal output (objects/arrays as JSON). */
export function maskSettingValue(key: string, value: unknown): string {
  return formatSettingValue(maskDeep(key, value, false));
}

/** Render a (possibly masked) setting value as a single display string. */
export function formatSettingValue(value: unknown): string {
  if (typeof value === 'string') { return value; }
  if (value !== null && typeof value === 'object') { return JSON.stringify(value); }
  return String(value);
}

/** Masked deep copy of a whole settings / user-config object for display. */
export function maskSettings<T extends object>(settings: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(settings as Record<string, unknown>)) {
    out[k] = maskDeep(k, v, false);
  }
  return out as T;
}
