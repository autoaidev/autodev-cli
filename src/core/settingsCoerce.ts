// ---------------------------------------------------------------------------
// settingsCoerce — turn the string a user types on the command line
// (`autodev config set <key> <value>`) into the value the settings schema
// expects, based on the TYPE of that key's default in SETTINGS_DEFAULTS.
//
// Pure (no fs, no process.exit) so it is unit-testable; the command maps an
// `{ ok: false }` result to an error + exit code.
//
//   number  → Number(value); empty / NaN / ±Infinity is rejected
//   boolean → true/false, 1/0, yes/no, on/off (case-insensitive); else rejected
//   array   → JSON array `["a","b"]`, or comma-separated `a,b` (items trimmed,
//             empty items dropped); `[]` or an empty value clears the list
//   object  → JSON object; `{}` or an empty value clears it
//   string  → stored verbatim
//   unknown (no default) → parsed as JSON when it looks like a JSON object or
//             array, else stored verbatim
// ---------------------------------------------------------------------------

export type CoerceResult =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

const TRUE_WORDS = new Set(['true', '1', 'yes', 'on']);
const FALSE_WORDS = new Set(['false', '0', 'no', 'off']);

function parseJson(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try { return { ok: true, value: JSON.parse(text) }; }
  catch (e) { return { ok: false, error: `invalid JSON (${(e as Error).message})` }; }
}

/** Trim string items and drop empty ones; other item types pass through. */
function cleanList(items: unknown[]): unknown[] {
  const out: unknown[] = [];
  for (const it of items) {
    if (typeof it === 'string') {
      const t = it.trim();
      if (t) { out.push(t); }
    } else if (it !== null && it !== undefined) {
      out.push(it);
    }
  }
  return out;
}

/**
 * Coerce a raw CLI string to the type of `defaultValue` (the schema default for
 * the key being set). Never throws.
 */
export function coerceSettingValue(raw: string, defaultValue: unknown): CoerceResult {
  const value = raw ?? '';
  const t = value.trim();

  if (typeof defaultValue === 'number') {
    if (t === '') { return { ok: false, error: 'expected a number, got an empty value' }; }
    const n = Number(t);
    if (!Number.isFinite(n)) { return { ok: false, error: `expected a number, got "${value}"` }; }
    return { ok: true, value: n };
  }

  if (typeof defaultValue === 'boolean') {
    const l = t.toLowerCase();
    if (TRUE_WORDS.has(l)) { return { ok: true, value: true }; }
    if (FALSE_WORDS.has(l)) { return { ok: true, value: false }; }
    return { ok: false, error: `expected a boolean (true/false, 1/0, yes/no, on/off), got "${value}"` };
  }

  if (Array.isArray(defaultValue)) {
    if (t === '' || t === '[]') { return { ok: true, value: [] }; }
    if (t.startsWith('[')) {
      const p = parseJson(t);
      if (!p.ok) { return { ok: false, error: `expected a JSON array or comma-separated list: ${p.error}` }; }
      if (!Array.isArray(p.value)) { return { ok: false, error: 'expected a JSON array or comma-separated list' }; }
      return { ok: true, value: cleanList(p.value) };
    }
    return { ok: true, value: cleanList(t.split(',')) };
  }

  if (defaultValue !== null && typeof defaultValue === 'object') {
    if (t === '' || t === '{}') { return { ok: true, value: {} }; }
    const p = parseJson(t);
    if (!p.ok) { return { ok: false, error: `expected a JSON object: ${p.error}` }; }
    if (!p.value || typeof p.value !== 'object' || Array.isArray(p.value)) {
      return { ok: false, error: 'expected a JSON object' };
    }
    return { ok: true, value: p.value };
  }

  if (typeof defaultValue === 'string') { return { ok: true, value }; }

  // No schema type (unknown key): parse JSON-looking input, else keep the string.
  if (t.startsWith('{') || t.startsWith('[')) {
    const p = parseJson(t);
    if (p.ok) { return { ok: true, value: p.value }; }
  }
  return { ok: true, value };
}
