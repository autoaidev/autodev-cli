// Offline smoke — `autodev config set` coerces the CLI string by the settings
// schema (type of SETTINGS_DEFAULTS[key]): numbers, booleans, arrays (JSON or
// comma list), objects (JSON). Pure parser in src/core/settingsCoerce.ts plus an
// end-to-end run of the real CLI against a temp workspace.
//
// Run: node test/configSetCoerce.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const { coerceSettingValue } = await import('../out/core/settingsCoerce.js');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, '..', 'bin', 'autodev.js');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };
const val = (raw, def) => {
  const r = coerceSettingValue(raw, def);
  assert.ok(r.ok, `expected ok for ${JSON.stringify(raw)}: ${r.error}`);
  return r.value;
};
const err = (raw, def) => {
  const r = coerceSettingValue(raw, def);
  assert.ok(!r.ok, `expected error for ${JSON.stringify(raw)}`);
  return r.error;
};

// ── arrays ────────────────────────────────────────────────────────────────────
ok('array: comma list, trimmed, empty items dropped', () => {
  assert.deepStrictEqual(val('memory,gimp', []), ['memory', 'gimp']);
  assert.deepStrictEqual(val(' memory , ,gimp, ', []), ['memory', 'gimp']);
  assert.deepStrictEqual(val('memory', []), ['memory']);
});
ok('array: JSON array', () => {
  assert.deepStrictEqual(val('["a","b"]', []), ['a', 'b']);
  assert.deepStrictEqual(val('[" a ", ""]', []), ['a']);
});
ok('array: [] or empty clears', () => {
  assert.deepStrictEqual(val('[]', []), []);
  assert.deepStrictEqual(val('', []), []);
});
ok('array: malformed JSON / non-array JSON rejected', () => {
  assert.match(err('["a",', []), /JSON array/);
});

// ── numbers ───────────────────────────────────────────────────────────────────
ok('number: parsed', () => {
  assert.strictEqual(val('60', 30), 60);
  assert.strictEqual(val(' 1.5 ', 30), 1.5);
  assert.strictEqual(val('0', 30), 0);
});
ok('number: NaN / empty / Infinity rejected with a clear error', () => {
  assert.match(err('abc', 30), /expected a number, got "abc"/);
  assert.match(err('', 30), /expected a number/);
  assert.match(err('Infinity', 30), /expected a number/);
});

// ── booleans ──────────────────────────────────────────────────────────────────
ok('boolean: true/1/yes/on and false/0/no/off (any case)', () => {
  for (const t of ['true', '1', 'yes', 'on', 'TRUE', 'On']) { assert.strictEqual(val(t, false), true, t); }
  for (const f of ['false', '0', 'no', 'off', 'False', 'OFF']) { assert.strictEqual(val(f, true), false, f); }
});
ok('boolean: anything else rejected', () => {
  assert.match(err('maybe', false), /expected a boolean/);
});

// ── objects / strings / unknown ──────────────────────────────────────────────
ok('object: JSON object; {} / empty clears; non-object rejected', () => {
  assert.deepStrictEqual(val('{"x":{"command":"y"}}', {}), { x: { command: 'y' } });
  assert.deepStrictEqual(val('{}', {}), {});
  assert.deepStrictEqual(val('', {}), {});
  assert.match(err('[1]', {}), /JSON object/);
  assert.match(err('nope', {}), /JSON object/);
});
ok('string: stored verbatim', () => {
  assert.strictEqual(val('grok-acp', 'claude-tui'), 'grok-acp');
  assert.strictEqual(val('a,b', ''), 'a,b');
});
ok('unknown key (no default): JSON-looking parsed, else string', () => {
  assert.deepStrictEqual(val('["a"]', undefined), ['a']);
  assert.deepStrictEqual(val('{"a":1}', undefined), { a: 1 });
  assert.strictEqual(val('plain', undefined), 'plain');
  assert.strictEqual(val('[not json', undefined), '[not json');
});

// ── end to end ────────────────────────────────────────────────────────────────
const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-cfgset-')));
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-cfgset-home-')));
const env = { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1' };
const run = (...args) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: ws, env, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
};
const saved = () => JSON.parse(fs.readFileSync(path.join(ws, '.autodev', 'settings.json'), 'utf8'));

ok('`config set disabledBuiltinMcp memory,gimp` writes a real JSON array', () => {
  const r = run('config', 'set', 'disabledBuiltinMcp', 'memory,gimp');
  assert.strictEqual(r.code, 0, r.out);
  assert.deepStrictEqual(saved().disabledBuiltinMcp, ['memory', 'gimp']);
});
ok('`config set disabledBuiltinMcp \'["pixel-office"]\'` (JSON) and `[]` clears', () => {
  assert.strictEqual(run('config', 'set', 'disabledBuiltinMcp', '["pixel-office"]').code, 0);
  assert.deepStrictEqual(saved().disabledBuiltinMcp, ['pixel-office']);
  assert.strictEqual(run('config', 'set', 'disabledBuiltinMcp', '[]').code, 0);
  assert.deepStrictEqual(saved().disabledBuiltinMcp, []);
});
ok('`config set taskTimeoutMinutes 60` / `gitEnabled yes` coerce', () => {
  assert.strictEqual(run('config', 'set', 'taskTimeoutMinutes', '60').code, 0);
  assert.strictEqual(run('config', 'set', 'gitEnabled', 'yes').code, 0);
  const s = saved();
  assert.strictEqual(s.taskTimeoutMinutes, 60);
  assert.strictEqual(s.gitEnabled, true);
});
ok('`config set taskTimeoutMinutes abc` fails and leaves the file unchanged', () => {
  const before = fs.readFileSync(path.join(ws, '.autodev', 'settings.json'), 'utf8');
  const r = run('config', 'set', 'taskTimeoutMinutes', 'abc');
  assert.notStrictEqual(r.code, 0);
  assert.match(r.out, /expected a number/);
  assert.strictEqual(fs.readFileSync(path.join(ws, '.autodev', 'settings.json'), 'utf8'), before);
});
ok('`config get disabledBuiltinMcp` prints JSON', () => {
  run('config', 'set', 'disabledBuiltinMcp', 'memory,gimp');
  const r = run('config', 'get', 'disabledBuiltinMcp');
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.out.trim(), '["memory","gimp"]');
});
ok('unknown key still rejected', () => {
  const r = run('config', 'set', 'noSuchKey', '1');
  assert.notStrictEqual(r.code, 0);
  assert.match(r.out, /Unknown key/);
});

fs.rmSync(ws, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\nconfigSetCoerce: ${pass} checks passed`);
