// .autodev/messages bound (CLI 1.10.10): temp_* keep newest 5 (and anything
// < 30 min old), MESSAGE_* keep newest 100, attachments/ and other files untouched.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pruneMessagesDir, writeCombinedFile, TEMP_COMBINED_KEEP, MESSAGE_FILES_KEEP } from '../out/core/commandHelpers.js';
import { writeMessageFile } from '../out/messageBuilder.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msgprune-'));
try {
  const dir = path.join(root, '.autodev', 'messages');
  fs.mkdirSync(path.join(dir, 'attachments', 'g1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'attachments', 'g1', 'a.png'), 'x');
  fs.writeFileSync(path.join(dir, 'notes.md'), 'keep');
  const old = (Date.now() - 2 * 3600e3) / 1000;
  for (let i = 0; i < 12; i++) {
    const f = path.join(dir, `temp_${1700000000000 + i}.md`);
    fs.writeFileSync(f, 'x'); fs.utimesSync(f, old, old);
  }
  const fresh = path.join(dir, 'temp_1600000000000.md'); fs.writeFileSync(fresh, 'young'); // oldest name, new mtime
  for (let i = 0; i < 130; i++) {
    const s = String(i).padStart(2, '0');
    fs.writeFileSync(path.join(dir, `MESSAGE_20261201_10${s.slice(-2)}${String(Math.floor(i / 100)).padStart(2, '0')}.md`), 'm');
  }
  pruneMessagesDir(root);
  const names = fs.readdirSync(dir);
  const temps = names.filter(n => n.startsWith('temp_'));
  assert.equal(temps.length, TEMP_COMBINED_KEEP + 1, 'newest 5 + the young one');
  assert.ok(temps.includes('temp_1600000000000.md'));
  assert.ok(temps.includes('temp_1700000000011.md'));
  assert.equal(names.filter(n => n.startsWith('MESSAGE_')).length, MESSAGE_FILES_KEEP);
  assert.ok(fs.existsSync(path.join(dir, 'attachments', 'g1', 'a.png')));
  assert.ok(fs.existsSync(path.join(dir, 'notes.md')));
  console.log('  ✓ prune bounds temp_/MESSAGE_ and leaves others');

  // Through the real writers: the file just written always survives.
  const msg = writeMessageFile(root, 'task body');
  assert.ok(fs.existsSync(msg));
  const combined = writeCombinedFile(root, path.join(root, 'nope.md'), msg, true);
  assert.equal(fs.readFileSync(combined, 'utf8'), 'task body');
  assert.equal(fs.readdirSync(dir).filter(n => n.startsWith('MESSAGE_')).length, MESSAGE_FILES_KEEP);
  console.log('  ✓ writers keep the current turn file and stay bounded');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
console.log('messagesPrune: 2 passed');
