// file browser secrets smoke — the office file browser must not hand out the files
// that hold this agent's office key or the project's .env secrets, whoever asks:
// with the key, anyone can act as the agent in the office (and read its vault).
//
//   - read/download refuse .autodev/settings*.json, .vscode/autodev.json, .env*,
//     and any file holding the agent key (a copy, .mcp.json, a symlink to one);
//   - case and Windows trailing-dot tricks are folded; a symlink is judged by its target;
//   - rename can't turn a protected file into a readable name, or the reverse;
//   - list/search/write are unchanged, ordinary files are served as before;
//   - only the person at this computer can lift it, per folder, in ~/.autodev/consent.json
//     (autodev config set fileBrowserSecrets true); the office can't write that file.
// Key values are never printed. Run: node test/fileBrowserSecrets.smoke.mjs (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TMPROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-fbsec-'));
const FAKE_HOME = path.join(TMPROOT, 'home');
fs.mkdirSync(FAKE_HOME, { recursive: true });
// consent.json lives under HOME: never the real one.
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'out');
const imp = (p) => import(path.join(OUT, p));
const { handleFbRequest } = await imp('fileBrowser.js');
const { setConsent, consentFile, CONSENT_KEYS } = await imp('core/localConsent.js');
const { isProtectedPath, touchesGuardedPath, holdsAgentKey, base64Forms, resetGuardCache, SECRETS_REFUSED, RENAME_REFUSED } = await imp('core/fileBrowserGuard.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
const write = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };

// Fake keys, assembled so no contiguous key shape sits in the source.
const KEY = 'agt' + '_' + 'Qm4T'.repeat(10);
const OTHER = 'agt' + '_' + 'Lp8W'.repeat(10);

const root = path.join(TMPROOT, 'ws');
write(path.join(root, '.autodev', 'settings.json'), JSON.stringify({ serverApiKey: KEY, provider: 'dummy' }, null, 2));
write(path.join(root, '.autodev', 'settings.local.json'), '{}');
write(path.join(root, '.autodev', 'MEMORY.md'), '# memory\nnothing secret\n');
write(path.join(root, '.vscode', 'autodev.json'), '{}');
write(path.join(root, '.env'), 'APP_NAME=demo\nDB_PASSWORD=hunter2hunter2\n');
write(path.join(root, '.env.local'), 'X=1\n');
write(path.join(root, 'config', '.ENV'), 'Y=1\n');
write(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { office: { type: 'http', url: 'https://office.test/api/office-mcp', headers: { Authorization: `Bearer ${KEY}` } } } }));
write(path.join(root, 'backup', 'old-settings.txt'), `copied: ${KEY}\n`);
write(path.join(root, 'nested', 'team.json'), JSON.stringify({ teammate: OTHER }));
write(path.join(root, 'README.md'), '# hello\n');
write(path.join(root, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
fs.symlinkSync(path.join(root, '.env'), path.join(root, 'notes.txt'));

const fb = (action, relPath, extra = {}) => {
  let r;
  handleFbRequest({ root, enabled: true, requestId: 'r', action, relPath, sendFrame: (f) => { r = f; }, ...extra });
  return r;
};
const refused = (r) => r.ok === false && r.error === SECRETS_REFUSED;
const renameRefused = (r) => r.ok === false && r.error === RENAME_REFUSED;
const leaks = (r) => JSON.stringify(r).includes(KEY) || JSON.stringify(r).includes(OTHER) || JSON.stringify(r).includes('hunter2')
  || (typeof r.base64 === 'string' && (Buffer.from(r.base64, 'base64').toString('latin1').includes(KEY) || Buffer.from(r.base64, 'base64').toString('latin1').includes('hunter2')));

try {
  await ok('key files and .env are not served (read and download)', async () => {
    for (const p of ['.autodev/settings.json', '.autodev/settings.local.json', '.vscode/autodev.json', '.env', '.env.local', 'config/.ENV']) {
      for (const action of ['read', 'download']) {
        const r = fb(action, p);
        assert.ok(refused(r), `${action} ${p}: ${r.error}`);
        assert.ok(!leaks(r), `${action} ${p} leaked`);
      }
    }
  });

  await ok('a file holding the agent key, or any office agent key, is not served', async () => {
    for (const p of ['.mcp.json', 'backup/old-settings.txt', 'nested/team.json']) {
      for (const action of ['read', 'download']) {
        const r = fb(action, p);
        assert.ok(refused(r), `${action} ${p}: ${r.error}`);
        assert.ok(!leaks(r), `${action} ${p} leaked`);
      }
    }
  });

  await ok('a symlink is judged by its target', async () => {
    assert.ok(refused(fb('read', 'notes.txt')));
    assert.ok(refused(fb('download', 'notes.txt')));
  });

  await ok('case and trailing-dot spellings are folded', async () => {
    assert.strictEqual(isProtectedPath('.AUTODEV/Settings.json'), true);
    assert.strictEqual(isProtectedPath('.autodev\\settings.json'), true);
    assert.strictEqual(isProtectedPath('.env.'), true);
    assert.strictEqual(isProtectedPath('./.env'), true);
    assert.strictEqual(isProtectedPath('sub/.Env.production'), true);
    for (const p of ['README.md', '.autodev/MEMORY.md', 'src/env.ts', 'settings.json', '.vscode/settings.json', 'environment.md']) {
      assert.strictEqual(isProtectedPath(p), false, p);
    }
    assert.strictEqual(holdsAgentKey(Buffer.from(`x ${KEY} y`)), true);
    assert.strictEqual(holdsAgentKey(Buffer.from('agt_short')), false);
    assert.strictEqual(holdsAgentKey(Buffer.from('hello'), 'Zz9'.repeat(8)), false);
    assert.strictEqual(holdsAgentKey(Buffer.from(`k=${'Zz9'.repeat(8)}`), 'Zz9'.repeat(8)), true, 'this agent\'s own key in any shape');
  });

  await ok('ordinary files, listing and search are unchanged', async () => {
    assert.deepStrictEqual([fb('read', 'README.md').ok, fb('read', 'README.md').content], [true, '# hello\n']);
    assert.strictEqual(fb('read', '.autodev/MEMORY.md').ok, true, 'the rest of .autodev stays browsable');
    const png = fb('download', 'logo.png');
    assert.strictEqual(png.ok, true);
    assert.deepStrictEqual([...Buffer.from(png.base64, 'base64')], [0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]);
    const names = fb('list', '').entries.map((e) => e.name);
    for (const n of ['.autodev', '.env', '.mcp.json', 'README.md']) { assert.ok(names.includes(n), n); }
    assert.ok(fb('list', '.autodev').entries.some((e) => e.name === 'settings.json'));
    assert.ok(fb('search', '', { query: 'env' }).results.some((e) => e.name === '.env'));
  });

  await ok('rename cannot move a protected file to a readable name, or back', async () => {
    assert.ok(renameRefused(fb('rename', '.env', { newPath: 'plain.txt' })));
    assert.ok(renameRefused(fb('rename', 'notes.txt', { newPath: 'plain.txt' })), 'a symlink to .env');
    assert.ok(fs.existsSync(path.join(root, '.env')));
    write(path.join(root, 'draft.txt'), 'x');
    assert.ok(renameRefused(fb('rename', 'draft.txt', { newPath: '.env.draft' })));
    assert.strictEqual(fb('rename', 'draft.txt', { newPath: 'draft2.txt' }).ok, true);
  });

  await ok('renaming a guarded folder, or anything in, into or holding one, is refused', async () => {
    // The round-1 bypass: rename the parent, then read cfgdir/settings.local.json.
    assert.ok(renameRefused(fb('rename', '.autodev', { newPath: 'cfgdir' })));
    assert.ok(renameRefused(fb('rename', '.vscode', { newPath: 'vsdir' })));
    assert.ok(renameRefused(fb('rename', '.AUTODEV', { newPath: 'cfg2' })), 'case-folded');
    assert.ok(fs.existsSync(path.join(root, '.autodev', 'settings.local.json')) && !fs.existsSync(path.join(root, 'cfgdir')));
    assert.ok(renameRefused(fb('rename', '.autodev/MEMORY.md', { newPath: 'mem.md' })), 'out of .autodev');
    assert.ok(renameRefused(fb('rename', 'README.md', { newPath: '.autodev/readme.md' })), 'into .autodev');
    write(path.join(root, 'proj', 'sub', '.env'), 'S=1\n');
    write(path.join(root, 'nest', 'deep', '.autodev', 'settings.local.json'), '{}');
    assert.ok(renameRefused(fb('rename', 'proj', { newPath: 'proj2' })), 'a folder holding .env');
    assert.ok(renameRefused(fb('rename', 'nest', { newPath: 'nest2' })), 'a folder holding .autodev');
    write(path.join(root, 'plain', 'a.txt'), 'a');
    assert.strictEqual(fb('rename', 'plain', { newPath: 'plain2' }).ok, true, 'an ordinary folder still moves');
  });

  await ok('a hardlink is judged by identity (device + inode)', async () => {
    fs.linkSync(path.join(root, '.env'), path.join(root, 'hard.txt'));
    fs.linkSync(path.join(root, '.autodev', 'settings.local.json'), path.join(root, 'local.txt'));
    fs.linkSync(path.join(root, 'README.md'), path.join(root, 'readme-link.md'));
    fs.mkdirSync(path.join(root, 'h'));
    fs.linkSync(path.join(root, '.env'), path.join(root, 'h', 'x.txt'));
    resetGuardCache();
    for (const p of ['hard.txt', 'local.txt', 'h/x.txt']) {
      assert.ok(refused(fb('read', p)), `read ${p}`);
      assert.ok(refused(fb('download', p)), `download ${p}`);
      assert.ok(!leaks(fb('read', p)));
    }
    assert.ok(renameRefused(fb('rename', 'hard.txt', { newPath: 'plain-hard.txt' })));
    assert.ok(renameRefused(fb('rename', 'h', { newPath: 'h2' })), 'a folder holding a hardlink of .env');
    assert.deepStrictEqual([fb('read', 'readme-link.md').ok, fb('read', 'readme-link.md').content], [true, '# hello\n'], 'a hardlink of an ordinary file is served');
  });

  await ok('a base64 copy of the agent key is not served', async () => {
    for (const [i, pre] of ['', 'x', 'xy'].entries()) {
      const std = Buffer.from(`${pre}${KEY}tail`).toString('base64');
      write(path.join(root, `b64-${i}.txt`), `blob: ${std}\n`);
      write(path.join(root, `b64url-${i}.txt`), `blob: ${std.replace(/\+/g, '-').replace(/\//g, '_')}\n`);
      for (const f of [`b64-${i}.txt`, `b64url-${i}.txt`]) {
        assert.ok(refused(fb('read', f)), f);
        assert.ok(refused(fb('download', f)), f);
      }
    }
    assert.strictEqual(base64Forms(KEY).length >= 3, true);
    assert.strictEqual(holdsAgentKey(Buffer.from(Buffer.from('unrelated text here').toString('base64')), KEY), false);
  });

  await ok('Unicode and Windows short names (best effort)', async () => {
    assert.strictEqual(isProtectedPath('\uFF0Eenv'), true, 'fullwidth .env');
    assert.strictEqual(touchesGuardedPath('\uFF0Eautodev/x'), true);
    assert.strictEqual(isProtectedPath('AUTODE~1/SETTIN~1.JSO', 'win32'), true);
    assert.strictEqual(touchesGuardedPath('PROJEC~1', 'win32'), true);
    assert.strictEqual(isProtectedPath('backup~1.txt', 'linux'), false, 'only on Windows');
  });

  await ok('writes are unchanged (the office may still write settings it cannot read)', async () => {
    assert.strictEqual(fb('write', 'new.txt', { content: 'hi' }).ok, true);
    assert.strictEqual(fb('write', '.env.example', { content: 'A=' }).ok, true);
  });

  await ok('only the person at this computer can allow it, per folder; off counts at once', async () => {
    assert.ok(CONSENT_KEYS.includes('fileBrowserSecrets'));
    // The office's own means cannot turn it on: settings.json says nothing, and the
    // consent file is refused to the file browser.
    write(path.join(root, '.autodev', 'settings.json'), JSON.stringify({ serverApiKey: KEY, fileBrowserSecrets: true }));
    assert.ok(refused(fb('read', '.env')), 'a folder cannot decide it');
    const consent = JSON.stringify({ folders: { [fs.realpathSync(root)]: { fileBrowserSecrets: new Date().toISOString() } } });
    const asHome = (action, relPath, extra = {}) => { let r; handleFbRequest({ root: FAKE_HOME, enabled: true, requestId: 'h', action, relPath, sendFrame: (f) => { r = f; }, ...extra }); return r; };
    assert.strictEqual(asHome('write', '.autodev/consent.json', { content: consent }).ok, false);
    assert.ok(!fs.existsSync(consentFile()));
    assert.ok(refused(fb('read', '.env')));

    setConsent(root, 'fileBrowserSecrets', true);
    assert.strictEqual(fb('read', '.env').ok, true);
    assert.strictEqual(fb('download', '.mcp.json').ok, true);
    assert.strictEqual(fb('rename', 'notes.txt', { newPath: 'notes2.txt' }).ok, true);

    // Another folder is not covered by this folder's decision.
    const other = path.join(TMPROOT, 'other');
    write(path.join(other, '.env'), 'Z=1\n');
    let r; handleFbRequest({ root: other, enabled: true, requestId: 'o', action: 'read', relPath: '.env', sendFrame: (f) => { r = f; } });
    assert.ok(refused(r));

    setConsent(root, 'fileBrowserSecrets', false);
    assert.ok(refused(fb('read', '.env')), 'off counts on the next request');
  });
} finally {
  fs.rmSync(TMPROOT, { recursive: true, force: true });
}
console.log(`file browser secrets smoke: ${pass} passed`);
