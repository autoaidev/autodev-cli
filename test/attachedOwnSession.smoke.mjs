// A loop in an ATTACHED folder (the user's own project) resumes only the session it
// stored itself. The newest conversation there is the user's: it is never adopted.
// The same folder unattached keeps the fallback.
// Run: node test/attachedOwnSession.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-attsess-')));
process.env.HOME = TMP; process.env.USERPROFILE = TMP;
process.env.GROK_HOME = path.join(TMP, '.grok');
process.env.CLAUDE_CONFIG_DIR = path.join(TMP, '.claude');
delete process.env.AUTODEV_ATTACHED;
const bin = path.join(TMP, 'bin'); fs.mkdirSync(bin);
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
const argsFile = path.join(TMP, 'grok-args');
// Stand-ins: grok records how it was started and ends; opencode lists one session.
fs.writeFileSync(path.join(bin, 'grok'), `#!/bin/sh\ncase "$*" in *--help*|*--version*) exit 0;; esac\necho "$@" >> '${argsFile}'\n`, { mode: 0o755 });
process.env.AUTODEV_GROK_ACP = '0';

const USER = '11111111-1111-4111-8111-111111111111';
const OWN = '22222222-2222-4222-8222-222222222222';
const root = path.join(TMP, 'project');
fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
fs.writeFileSync(path.join(bin, 'opencode'), `#!/bin/sh\necho '[{"id":"ses_user","directory":"${root}","created":1,"updated":2}]'\n`, { mode: 0o755 });
const attach = (v) => fs.writeFileSync(path.join(root, '.autodev', 'settings.json'), JSON.stringify({ attachedFolder: v, pad: v ? '' : ' ' }));
const grokDir = (id, at) => {
  const d = path.join(process.env.GROK_HOME, 'sessions', encodeURIComponent(root), id);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'events.jsonl'), '{}\n'); fs.writeFileSync(path.join(d, 'chat_history.jsonl'), '{}\n');
  fs.utimesSync(path.join(d, 'events.jsonl'), at, at);
};
grokDir(OWN, 1000); grokDir(USER, 2000);
const claudeDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(claudeDir, { recursive: true });
fs.writeFileSync(path.join(claudeDir, `${USER}.jsonl`), '{}\n');

const { getGrokLatestSessionId } = await import('../out/providers/grok/sessions.js');
const { findLatestClaudeSession } = await import('../out/providers/claude/cli.js');
const { getLatestOpenCodeSessionId } = await import('../out/providers/opencode/cli.js');
const { sendGrokCliPrompt } = await import('../out/providers/grok/tui.js');
const { saveSessionId, getSessionId } = await import('../out/sessionState.js');
const win = process.platform === 'win32';

attach(false);
assert.equal(getGrokLatestSessionId(root), USER);
assert.equal(findLatestClaudeSession(root), USER);
if (!win) { assert.equal(await getLatestOpenCodeSessionId(root, () => {}), 'ses_user'); }
console.log('  ✓ its own folder: the newest conversation is the fallback, as before');

attach(true);
assert.equal(getGrokLatestSessionId(root), undefined);
assert.equal(findLatestClaudeSession(root), undefined);
assert.equal(await getLatestOpenCodeSessionId(root, () => {}), undefined);
console.log('  ✓ attached: no fallback to the user’s newest conversation');

if (!win) {
  const prompt = path.join(root, 'p.md'); fs.writeFileSync(prompt, 'hi');
  const run = async () => {
    fs.rmSync(argsFile, { force: true });
    sendGrokCliPrompt(root, prompt, undefined, path.join(TMP, 'out'), path.join(TMP, 'exit'), () => {}, undefined, undefined);
    // The fake grok's `echo >>` creates the file before it writes the line: wait for the newline.
    const written = () => { try { return fs.readFileSync(argsFile, 'utf8').includes('\n'); } catch { return false; } };
    for (let i = 0; i < 500 && !written(); i++) { await new Promise((r) => setTimeout(r, 20)); }
    return fs.readFileSync(argsFile, 'utf8').split('\n')[0];
  };
  const fresh = await run();
  assert.doesNotMatch(fresh, /--continue|--resume/);
  assert.match(fresh, /--session-id/);
  assert.notEqual(getSessionId(root, 'grok-cli'), USER);
  saveSessionId(root, 'grok-cli', OWN);
  const own = await run();
  assert.match(own, new RegExp(`--resume ${OWN}`));
  assert.doesNotMatch(own, /--continue/);
  console.log('  ✓ attached grok without ACP: a new session, then its own by id — never --continue');
  attach(false);
  assert.match(await run(), /--continue/);
}
fs.rmSync(TMP, { recursive: true, force: true });
console.log('attachedOwnSession smoke: ok');
process.exit(0);
