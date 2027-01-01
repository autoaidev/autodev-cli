import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveWithinRoot } from './pathSafe';
import { attachedPaths, isAttachedRoot } from './attachedFolder';
import { readJsonConfig } from './jsoncFile';
import { clearWarning, recordWarning } from './warnings';

// ---------------------------------------------------------------------------
// projectSkills — receive side of the "Skills management" feature.
//
// pixel-office pushes an agent's FULL effective Claude Code Agent Skill set over
// the WS channel (`skill_update` frame). This module validates that untrusted
// payload and writes each skill to `<root>/.claude/skills/<slug>/SKILL.md` so a
// running Claude Code agent picks it up live (Claude re-reads skills each run —
// no restart needed).
//
// Two safety layers, mirroring projectMcp:
//   1. sanitizeRemoteSkills — strict validation: slug shape (^[a-z0-9][a-z0-9-]*$),
//      string description/body, per-file body cap, total count + total bytes caps,
//      and resolveWithinRoot path containment (defeats ../ traversal AND symlink
//      escape). Rejected entries are reported, not written.
//   2. saveProjectSkills — FULL-REPLACE write. A manifest at
//      `.autodev/synced-skills.json` records the slugs THIS sync owns, so a
//      full-replace only removes skills we previously wrote — never the
//      CLI-bundled skills (from applyAllSkills / media/skills) or user hand-made
//      ones.
//
// Claude Code, Grok, OpenCode and Copilot all discover `.claude/skills/<slug>/SKILL.md`
// in a normal workspace (Grok only after the workspace is trusted, which the
// loop does before the first Grok turn). An attached folder must not receive
// those files in the repo's own skill dirs: Claude is pointed at
// `.autodev/claude` with `--add-dir`, OpenCode gets that directory on
// `skills.paths` in its per-process config, and every other runner gets the
// bodies in `.autodev/SKILLS.md` plus a per-turn pointer. Copilot's per-turn
// CLI also receives `--add-dir` for a mirror under `.autodev/copilot-skills`.
// ---------------------------------------------------------------------------

export interface RemoteSkill {
  /** Skill slug — the directory name under .claude/skills/. */
  name: string;
  /** One-line description (goes into SKILL.md frontmatter). */
  description: string;
  /** Instructions markdown WITHOUT frontmatter. */
  body: string;
}

export type SafeSkill = RemoteSkill;

export interface RejectedSkill { name: string; reason: string; }

/** A skill that was not loaded, with a stable reason (no file contents). */
export interface SkillFailure { name: string; reason: string; }

export interface SkillApplyOutcome {
  written: string[];
  removed: string[];
  skipped: string[];
  adopted: string[];
  /** Write failures. A previously synced skill that fails to rewrite stays owned. */
  failed: SkillFailure[];
  rejected: SkillFailure[];
  /** Slugs now loadable by the active provider. */
  loaded: string[];
  /** Rejected + skipped + write failures, in that order. */
  failures: SkillFailure[];
  /** How the active provider loads the skills. See describeProviderSkillLoad. */
  via: string;
  /**
   * True when this frame's names and content already match the provider's
   * on-disk skills. Nothing was written and the provider must not be reloaded.
   */
  unchanged: boolean;
}

/**
 * How long the loop waits, on its first turn only, for the connect-time
 * `skill_update` frame. The frame is the full assigned set; writing it before
 * the provider process starts is what makes that process discover the skills.
 * A later frame still applies. The wait is not repeated after a reconnect.
 */
export const INITIAL_SKILL_FRAME_WAIT_MS = 10_000;

// A skill slug is a plain directory name: lowercase alnum + hyphen only. No
// separators, no dots — this alone rejects "../evil", "a/b", ".hidden", etc.
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

// Caps — the whole point of the sanitizer. Keep them strict.
const MAX_SKILLS       = 100;              // total number of skills per sync
const MAX_NAME_LEN     = 64;               // slug length
const MAX_DESC_BYTES   = 4 * 1024;         // 4 KB per description
const MAX_BODY_BYTES   = 64 * 1024;        // 64 KB per body
const MAX_TOTAL_BYTES  = 4 * 1024 * 1024;  // 4 MB across all skills

const SKILLS_REL_DIR   = path.posix.join('.claude', 'skills');
const MANIFEST_REL     = path.join('.autodev', 'synced-skills.json');
/** Content hash + optional office version for the set last applied. Not a skill list. */
const SKILL_SYNC_STATE_REL = path.join('.autodev', 'skill-sync-state.json');

/**
 * Workspace-relative (posix) skills dir: `.claude/skills`, or — in an attached
 * folder (the user's own project) — `.autodev/claude/.claude/skills`, handed to
 * the loop's claude with `--add-dir .autodev/claude` so office/AutoDev skills
 * never land in (or shadow) the user's own `.claude/skills/`.
 */
export function skillsRelDir(root: string): string {
  return isAttachedRoot(root) ? path.posix.join('.autodev', 'claude', SKILLS_REL_DIR) : SKILLS_REL_DIR;
}

const NATIVE_SKILL_PROVIDERS = new Set([
  'claude-cli', 'claude-tui',
  'grok-acp', 'grok-cli', 'grok-tui',
  'opencode-cli', 'opencode-sdk',
  'copilot-cli', 'copilot-sdk',
]);

/**
 * True when `provider` will read the SKILL.md files `saveProjectSkills` writes,
 * so folding the same bodies into AGENTS.md would load them twice.
 *
 * Pass `root` when you have it. In an attached folder the files live under
 * `.autodev/claude/.claude/skills`, which only Claude is pointed at (`--add-dir`).
 * Grok, OpenCode and Copilot scan the repo's own skill directories, and those
 * are not written in an attached folder.
 */
export function providerConsumesSkills(provider: string | undefined, root?: string): boolean {
  if (!provider || !NATIVE_SKILL_PROVIDERS.has(provider)) { return false; }
  if (root && isAttachedRoot(root)) {
    return provider === 'claude-cli' || provider === 'claude-tui';
  }
  return true;
}

export interface ProviderSkillLoad {
  /** Short token reported with the applied set. */
  via: string;
  /** What "loaded" means for this provider. */
  detail: string;
}

/**
 * Per-provider meaning of "loaded". The files are always the sanitized
 * SKILL.md set; this says which mechanism actually puts them in front of the
 * model.
 */
export function describeProviderSkillLoad(provider: string | undefined, root?: string): ProviderSkillLoad {
  const attached = !!root && isAttachedRoot(root);
  const id = provider || 'unknown';
  if (id === 'claude-cli' || id === 'claude-tui') {
    return attached
      ? { via: 'claude-add-dir', detail: 'Claude Code loads SKILL.md from .autodev/claude/.claude/skills because the loop passes --add-dir .autodev/claude. Loaded means those files exist before the Claude process starts.' }
      : { via: 'claude-skills', detail: 'Claude Code loads SKILL.md from .claude/skills when the session starts and re-reads that directory each run. Loaded means the file exists before the Claude process starts.' };
  }
  if (id.startsWith('grok')) {
    return attached
      ? { via: 'skills-prose', detail: 'Grok loads project skills from .claude/skills, .grok/skills, .agents/skills and .cursor/skills only in a trusted folder. An attached folder is not given those files and is not added to Grok\'s trust store, so the bodies are written to .autodev/SKILLS.md and the per-turn reminder names them. Loaded means that file and the reminder are in place before the first turn.' }
      : { via: 'grok-skills', detail: 'Grok scans .claude/skills (Claude-compatible skills) when the workspace is trusted. The loop records that trust in the file Grok reads ($GROK_HOME/trusted_folders.toml when GROK_HOME is set, otherwise ~/.grok/trusted_folders.toml) before the persistent agent, the headless command, and the terminal session. Loaded means the SKILL.md exists before the Grok process starts; Grok matches the description and reads the body when the task fits.' };
  }
  if (id.startsWith('opencode')) {
    return attached
      ? { via: 'opencode-skill-paths', detail: 'OpenCode discovers SKILL.md under the repo .claude/skills and .agents/skills, which are not written in an attached folder. A project skills.paths replaces the same key from OPENCODE_CONFIG, so the loop puts .autodev/claude/.claude/skills on skills.paths in OPENCODE_CONFIG_CONTENT (the last merge). That list starts from the paths OpenCode would already load (global config, then project config from the git root down through opencode.json, opencode.jsonc, and .opencode/opencode.json / .jsonc), unless OPENCODE_CONFIG_CONTENT already set skills.paths, which is kept instead. The skills are also listed in .autodev/SKILLS.md. Loaded means that content is in the environment before the OpenCode process starts.' }
      : { via: 'opencode-skills', detail: 'OpenCode discovers SKILL.md under .claude/skills and .agents/skills and shows each description to the model, which loads the body with the skill tool. Loaded means the file exists before the OpenCode process starts.' };
  }
  if (id.startsWith('copilot')) {
    return attached
      ? { via: 'skills-prose', detail: 'Copilot discovers project skills in .github/skills, .claude/skills and .agents/skills. Those repo directories are not written in an attached folder. The bodies are in .autodev/SKILLS.md (named by the per-turn reminder). A per-turn `copilot` command also gets --add-dir for a mirror at .autodev/copilot-skills/.github/skills; the in-process Copilot session does not, and uses the reminder. Loaded means the reminder and the mirror exist before the first turn.' }
      : { via: 'copilot-skills', detail: 'Copilot discovers project skills in .claude/skills, .github/skills and .agents/skills. Loaded means the SKILL.md exists under .claude/skills before the Copilot process starts.' };
  }
  return {
    via: 'skills-prose',
    detail: 'This runner does not scan SKILL.md. The installed bodies are folded into a managed Skills section (AGENTS.md, or .autodev/SKILLS.md in an attached folder) that the prompt points at. Loaded means that section is on disk before the first turn.',
  };
}

/**
 * Resolve when `seen` settles, or after `timeoutMs`, whichever is first.
 * Used to hold the first provider turn until the connect-time skill frame
 * has been observed. `seen` rejecting is treated the same as resolving.
 */
export function waitForInitialSkillFrame(seen: Promise<void>, timeoutMs = INITIAL_SKILL_FRAME_WAIT_MS): Promise<'frame' | 'timeout'> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v: 'frame' | 'timeout'): void => {
      if (settled) { return; }
      settled = true;
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    seen.then(() => finish('frame'), () => finish('frame'));
  });
}

/**
 * Validate an untrusted `skills` array (from a `skill_update` frame) down to the
 * subset that is safe to write. Enforces slug shape, string types, per-file and
 * aggregate size caps, a total count cap, and workspace path containment.
 * Returns the accepted list (in order) plus the rejected entries with reasons.
 * Callers must still gate the whole path behind an opt-in (skillUpdateEnabled).
 */
export function sanitizeRemoteSkills(
  root: string,
  skills: unknown,
): { safe: SafeSkill[]; rejected: RejectedSkill[] } {
  const safe: SafeSkill[] = [];
  const rejected: RejectedSkill[] = [];
  if (!Array.isArray(skills)) { return { safe, rejected }; }

  const seen = new Set<string>();
  let totalBytes = 0;

  for (const raw of skills) {
    const entry = raw as Partial<RemoteSkill> | undefined;
    const rawName = typeof entry?.name === 'string' ? entry.name.trim() : '';
    const label = rawName || '(unnamed)';

    if (!entry || typeof entry !== 'object') { rejected.push({ name: label, reason: 'not an object' }); continue; }
    if (!SKILL_NAME_RE.test(rawName)) { rejected.push({ name: label, reason: 'invalid slug' }); continue; }
    if (rawName.length > MAX_NAME_LEN) { rejected.push({ name: label, reason: 'slug too long' }); continue; }
    if (seen.has(rawName)) { rejected.push({ name: rawName, reason: 'duplicate slug' }); continue; }
    if (typeof entry.description !== 'string') { rejected.push({ name: rawName, reason: 'description not a string' }); continue; }
    if (typeof entry.body !== 'string') { rejected.push({ name: rawName, reason: 'body not a string' }); continue; }

    const descBytes = Buffer.byteLength(entry.description, 'utf8');
    const bodyBytes = Buffer.byteLength(entry.body, 'utf8');
    if (descBytes > MAX_DESC_BYTES) { rejected.push({ name: rawName, reason: 'too big: description' }); continue; }
    if (bodyBytes > MAX_BODY_BYTES) { rejected.push({ name: rawName, reason: 'too big: body' }); continue; }

    // Path-safety: the composed target must resolve INSIDE the workspace, even
    // after symlink resolution. (The slug regex already blocks ../ and /, this
    // is belt-and-suspenders + symlink defence.)
    const target = resolveWithinRoot(root, path.posix.join(skillsRelDir(root), rawName, 'SKILL.md'), false);
    if (!target) { rejected.push({ name: rawName, reason: 'path escapes workspace' }); continue; }

    if (safe.length >= MAX_SKILLS) { rejected.push({ name: rawName, reason: 'too big: count' }); continue; }
    if (totalBytes + descBytes + bodyBytes > MAX_TOTAL_BYTES) { rejected.push({ name: rawName, reason: 'too big: total' }); continue; }

    totalBytes += descBytes + bodyBytes;
    seen.add(rawName);
    safe.push({ name: rawName, description: entry.description, body: entry.body });
  }

  return { safe, rejected };
}

/** Compose the on-disk SKILL.md (frontmatter + body). Description newlines are
 *  collapsed to keep the YAML frontmatter valid. */
function _composeSkillFile(s: SafeSkill): string {
  const desc = s.description.replace(/[\r\n]+/g, ' ').trim();
  const body = s.body.replace(/\s+$/, '');
  return `---\nname: ${s.name}\ndescription: ${desc}\n---\n\n${body}\n`;
}

function _normText(t: string): string {
  return t.replace(/\r\n/g, '\n');
}

/**
 * Stable sha256 of a skill set. Only names and content (description + body)
 * participate. Order does not. A frame-level office version is not part of
 * this hash — callers compare that separately.
 */
export function hashSkillSet(skills: readonly { name: string; description: string; body: string }[]): string {
  const rows = skills.map((s) => ({
    name: s.name,
    description: s.description.replace(/[\r\n]+/g, ' ').trim(),
    body: s.body.replace(/\r\n/g, '\n').replace(/\s+$/, ''),
  })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

/** Office `version` on a skill_update frame: a short string, or a finite number. */
export function normalizeSkillVersion(version: unknown): string | undefined {
  if (typeof version === 'string') {
    const trimmed = version.trim();
    if (!trimmed || trimmed.length > 256) { return undefined; }
    return trimmed;
  }
  if (typeof version === 'number' && Number.isFinite(version)) { return String(version); }
  return undefined;
}

/** Read `version` from a skill_update frame object. Absent when the office omits it. */
export function skillFrameVersion(frame: unknown): string | undefined {
  if (!frame || typeof frame !== 'object') { return undefined; }
  return normalizeSkillVersion((frame as Record<string, unknown>)['version']);
}

/**
 * The office `version` of the skill set this workspace has on disk, for the
 * `skillVersion` field of the agent_online hello. Empty when there is none, or
 * when the files, the prose fold, the Copilot mirror or the provider's load
 * path changed since that set was applied. An office that gets the current
 * version back answers with a small `unchanged` frame instead of the full set.
 * The key is always sent, so the office can tell "nothing on disk" from an
 * older CLI that does not report one.
 */
export function skillSyncHelloVersion(root: string | null | undefined, provider: string | undefined): string {
  if (!root) { return ''; }
  try {
    const state = _readSkillSyncState(root);
    if (!state || !state.version || !state.disk) { return ''; }
    if (state.via !== describeProviderSkillLoad(provider, root).via) { return ''; }
    return state.disk === _diskFingerprint(root) ? state.version : '';
  } catch { return ''; }
}

/**
 * A `skill_update` frame that says the set on disk is current: `unchanged: true`
 * and no `skills` list. Returns its version ('' when absent), or undefined for
 * any other frame. An older office never sends it.
 */
export function skillUnchangedAck(frame: unknown): string | undefined {
  if (!frame || typeof frame !== 'object') { return undefined; }
  const rec = frame as Record<string, unknown>;
  if (rec['type'] !== 'skill_update' || rec['unchanged'] !== true || Array.isArray(rec['skills'])) { return undefined; }
  return normalizeSkillVersion(rec['version']) ?? '';
}

/** One quiet debug line when a skill frame matches disk. Not a "skills synced" event. */
export function unchangedSkillUpdateDebug(via: string): string {
  return `[skill_update] unchanged — skipped write (${via})`;
}

interface SkillPartition {
  install: SafeSkill[];
  skipped: string[];
  remove: string[];
}

function _bundledSkill(slug: string): string | null {
  try { return (require('../protocolSections') as typeof import('../protocolSections')).bundledSkillContent(slug); } catch { return null; }
}

function _fileMatchesSkillOrBundle(cur: string | null, skill: SafeSkill): boolean {
  if (cur === null) { return false; }
  const bundled = _bundledSkill(skill.name);
  return _normText(cur) === _normText(_composeSkillFile(skill))
    || (bundled !== null && _normText(cur) === _normText(bundled));
}

/**
 * Split a sanitized frame the same way `saveProjectSkills` will: skills we
 * would install (including an identical file we do not own yet), user skills
 * we must not touch, and manifest slugs that would be removed.
 */
function _partitionSkills(root: string, safe: SafeSkill[]): SkillPartition {
  const prev = _readManifest(root);
  const owned = new Set(prev);
  const install: SafeSkill[] = [];
  const skipped: string[] = [];
  const relDir = skillsRelDir(root);
  for (const s of safe) {
    const target = resolveWithinRoot(root, path.posix.join(relDir, s.name, 'SKILL.md'), false);
    if (!target) { continue; }
    if (!owned.has(s.name) && fs.existsSync(path.dirname(target))) {
      let cur: string | null = null;
      try { cur = fs.readFileSync(target, 'utf8'); } catch { cur = null; }
      if (_fileMatchesSkillOrBundle(cur, s)) { install.push(s); }
      else { skipped.push(s.name); }
      continue;
    }
    install.push(s);
  }
  const next = new Set(install.map((s) => s.name));
  const remove = prev.filter((slug) => !next.has(slug) && SKILL_NAME_RE.test(slug));
  return { install, skipped, remove };
}

/** True when every managed SKILL.md is already the file `saveProjectSkills` would write. */
function _managedContentMatches(root: string, install: readonly SafeSkill[]): boolean {
  const prev = _readManifest(root);
  const wanted = new Map(install.map((s) => [s.name, s]));
  if (prev.length !== wanted.size) { return false; }
  const relDir = skillsRelDir(root);
  for (const slug of prev) {
    const skill = wanted.get(slug);
    if (!skill || !SKILL_NAME_RE.test(slug)) { return false; }
    const target = resolveWithinRoot(root, path.posix.join(relDir, slug, 'SKILL.md'), false);
    if (!target || !fs.existsSync(target)) { return false; }
    let text: string;
    try { text = fs.readFileSync(target, 'utf8'); } catch { return false; }
    // Same comparison the writer uses. A hash of parsed fields would treat a
    // trailing space on the description line as equal and leave it forever.
    if (_normText(text) !== _normText(_composeSkillFile(skill))) { return false; }
  }
  return true;
}

/**
 * `hash`: the applied payload. `version`: the office's id for that set, when
 * it sent one. `via` and `disk`: how the provider loads skills, and a
 * fingerprint of the managed files at the time of the write, so a hello can
 * tell whether the set on disk is still the one `version` names.
 */
interface SkillSyncState { hash: string; version?: string; via?: string; disk?: string; }

function _readSkillSyncState(root: string): SkillSyncState | null {
  try {
    const f = path.join(root, SKILL_SYNC_STATE_REL);
    if (!fs.existsSync(f)) { return null; }
    const parsed = JSON.parse(fs.readFileSync(f, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { return null; }
    const rec = parsed as Record<string, unknown>;
    const hash = rec['hash'];
    if (typeof hash !== 'string' || !hash) { return null; }
    const state: SkillSyncState = { hash };
    const version = normalizeSkillVersion(rec['version']);
    if (version !== undefined) { state.version = version; }
    if (typeof rec['via'] === 'string') { state.via = rec['via']; }
    if (typeof rec['disk'] === 'string') { state.disk = rec['disk']; }
    return state;
  } catch { return null; }
}

/** The managed SKILL.md files, the prose fold and the Copilot mirror, as they are on disk now. */
function _diskFingerprint(root: string): string {
  const relDir = skillsRelDir(root);
  const files = [..._readManifest(root)].sort().map((slug) => {
    const target = SKILL_NAME_RE.test(slug) ? resolveWithinRoot(root, path.posix.join(relDir, slug, 'SKILL.md'), false) : null;
    let text: string | null = null;
    try { if (target && fs.existsSync(target)) { text = _normText(fs.readFileSync(target, 'utf8')); } } catch { text = null; }
    return [slug, text];
  });
  const mirror: [string, string[], string | null][] = [];
  const mirrorDir = _copilotMirrorDir(root);
  if (mirrorDir && fs.existsSync(mirrorDir)) {
    let names: string[] = [];
    try { names = fs.readdirSync(mirrorDir).sort(); } catch { names = []; }
    for (const name of names) {
      let kids: string[] = [];
      try { kids = fs.readdirSync(path.join(mirrorDir, name)).sort(); } catch { kids = []; }
      let text: string | null = null;
      try { text = _normText(fs.readFileSync(path.join(mirrorDir, name, 'SKILL.md'), 'utf8')); } catch { text = null; }
      mirror.push([name, kids, text]);
    }
  }
  const body = JSON.stringify({
    files,
    prose: _existingFoldBlock(_readText(_proseTarget(root))),
    mirror,
    opencode: _opencodePathsCurrent(root),
  });
  return crypto.createHash('sha256').update(body).digest('hex');
}

function _writeSkillSyncState(root: string, provider: string | undefined, state: { hash: string; version?: string }): void {
  const body = JSON.stringify({
    hash: state.hash,
    ...(state.version !== undefined ? { version: state.version } : {}),
    via: describeProviderSkillLoad(provider, root).via,
    disk: _diskFingerprint(root),
  }, null, 2) + '\n';
  const f = path.join(root, SKILL_SYNC_STATE_REL);
  try {
    if (fs.existsSync(f) && fs.readFileSync(f, 'utf8') === body) { return; }
  } catch { /* rewrite */ }
  const dir = path.dirname(f);
  if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); }
  fs.writeFileSync(f, body, 'utf8');
}

function _payloadHash(contentHash: string, skipped: readonly string[], rejected: readonly RejectedSkill[]): string {
  const body = JSON.stringify({
    contentHash,
    skipped: [...skipped].sort(),
    // Name alone is not unique: several rejects share "(unnamed)". Sort by
    // reason too, so the same rejects in a different order stay one payload.
    rejected: rejected.map((r) => ({ name: r.name, reason: r.reason })).sort((a, b) => {
      if (a.name !== b.name) { return a.name < b.name ? -1 : 1; }
      if (a.reason !== b.reason) { return a.reason < b.reason ? -1 : 1; }
      return 0;
    }),
  });
  return crypto.createHash('sha256').update(body).digest('hex');
}

function _readManifest(root: string): string[] {
  try {
    const f = path.join(root, MANIFEST_REL);
    if (!fs.existsSync(f)) { return []; }
    const arr = JSON.parse(fs.readFileSync(f, 'utf8'));
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
}

function _writeManifest(root: string, slugs: string[]): void {
  const body = JSON.stringify(slugs, null, 2) + '\n';
  const f = path.join(root, MANIFEST_REL);
  try {
    if (fs.existsSync(f) && fs.readFileSync(f, 'utf8') === body) { return; }
  } catch { /* rewrite */ }
  const dir = path.dirname(f);
  if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); }
  fs.writeFileSync(f, body, 'utf8');
}

/**
 * Write the supplied (already-sanitized) skills to `<root>/.claude/skills/<slug>/SKILL.md`
 * as a FULL REPLACE: every previously-synced skill (tracked in the manifest) that
 * is NOT in the new set is removed, and its now-empty dir pruned. Skills we did
 * not write (CLI-bundled via applyAllSkills, or user hand-made) are never touched.
 * Returns the slugs written and removed.
 */
export function saveProjectSkills(
  root: string,
  safeSkills: SafeSkill[],
): { written: string[]; removed: string[]; skipped: string[]; adopted: string[]; failed: SkillFailure[] } {
  const prev = _readManifest(root);
  const owned = new Set(prev);
  const nextSet = new Set(safeSkills.map(s => s.name));
  const written: string[] = [];
  const removed: string[] = [];
  const skipped: string[] = [];
  const adopted: string[] = [];
  const failed: SkillFailure[] = [];
  // A rewrite that throws must not drop ownership: the file is still ours, and
  // the next full-replace has to be able to update or remove it. Forgetting it
  // would make the next sync treat the leftover as a user skill and skip it.
  const keepOwned: string[] = [];
  const relDir = skillsRelDir(root);
  // Lazy: protocolSections imports this module.
  const bundled = (slug: string): string | null => {
    try { return (require('../protocolSections') as typeof import('../protocolSections')).bundledSkillContent(slug); } catch { return null; }
  };

  // Write / overwrite each safe skill.
  for (const s of safeSkills) {
    const target = resolveWithinRoot(root, path.posix.join(relDir, s.name, 'SKILL.md'), false);
    if (!target) { continue; } // defensive — sanitizer already validated
    // M8: never overwrite a skill AutoDev did not write — a slug that already
    // exists on disk and is not in our manifest is the user's (or the bundled
    // set's) own; skip it.
    if (!owned.has(s.name) && fs.existsSync(path.dirname(target))) {
      // …unless it is byte-for-byte the office's version or a bundled skill's
      // (e.g. written by an older CLI before the manifest existed): adopt it and
      // keep syncing. Anything else is the user's — skip it and tell them.
      let cur: string | null = null;
      try { cur = fs.readFileSync(target, 'utf8'); } catch { cur = null; }
      const norm = (t: string | null): string | null => (t === null ? null : t.replace(/\r\n/g, '\n'));
      if (cur !== null && (norm(cur) === norm(_composeSkillFile(s)) || (bundled(s.name) !== null && norm(cur) === norm(bundled(s.name))))) {
        adopted.push(s.name);
      } else {
        skipped.push(s.name);
        recordWarning(root, 'skill-skipped', target,
          `The office skill "${s.name}" was not installed: a different skill with that name already exists at ${target}, and AutoDev never overwrites your skills. Rename or remove yours to receive the office version.`);
        continue;
      }
    }
    try {
      const next = _composeSkillFile(s);
      let existing: string | null = null;
      try {
        if (fs.existsSync(target)) { existing = fs.readFileSync(target, 'utf8'); }
      } catch { existing = null; }
      // Same bytes already on disk: do not rewrite. A rewrite bumps mtime and
      // makes the provider reload a skill that did not change.
      if (existing === null || _normText(existing) !== _normText(next)) {
        const dir = path.dirname(target);
        if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); }
        fs.writeFileSync(target, next, 'utf8');
      }
      written.push(s.name);
      clearWarning(root, 'skill-skipped', target);
    } catch (err) {
      failed.push({ name: s.name, reason: _writeErrorReason(err) });
      if (owned.has(s.name)) { keepOwned.push(s.name); }
    }
  }

  // Remove previously-synced skills that are gone from the new set — but ONLY
  // ones we own (in the manifest), never bundled or hand-made skills.
  for (const slug of prev) {
    if (nextSet.has(slug)) { continue; }
    if (!SKILL_NAME_RE.test(slug)) { continue; } // defensive
    const target = resolveWithinRoot(root, path.posix.join(relDir, slug, 'SKILL.md'), false);
    if (!target) { continue; }
    try {
      if (fs.existsSync(target)) { fs.unlinkSync(target); }
      const dir = path.dirname(target);
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) { fs.rmdirSync(dir); }
      removed.push(slug);
    } catch (err) {
      // Forgetting a slug whose file we could not remove makes the next sync
      // treat the leftover as a user skill and refuse to update or delete it.
      failed.push({ name: slug, reason: _writeErrorReason(err) });
      keepOwned.push(slug);
    }
  }

  _writeManifest(root, [...written, ...keepOwned]);
  return { written, removed, skipped, adopted, failed };
}

function _writeErrorReason(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'EACCES' || code === 'EPERM') { return 'write error: permission denied'; }
  if (code === 'ENOSPC') { return 'write error: no space'; }
  if (code === 'EROFS') { return 'write error: read-only filesystem'; }
  if (code === 'EISDIR' || code === 'ENOTDIR') { return 'write error: not a file'; }
  return 'write error';
}

// ---------------------------------------------------------------------------
// Prose fold — runners that do not scan the directory we wrote. Idempotent:
// replaces a marker block, never appends forever. An empty list removes it.
// Attached folders get `.autodev/SKILLS.md` (the user's AGENTS.md is never
// edited). Native runners should pass an empty list so a stale block from an
// earlier runner is removed instead of loaded twice.
// ---------------------------------------------------------------------------

const SKILLS_FOLD_BEGIN = '<!-- autodev:skills:begin -->';
const SKILLS_FOLD_END   = '<!-- autodev:skills:end -->';

/** A skill body must not be able to close the managed block early. */
function _escapeFoldMarkers(text: string): string {
  return text
    .split(SKILLS_FOLD_BEGIN).join('<!-- autodev:skills:begin-escaped -->')
    .split(SKILLS_FOLD_END).join('<!-- autodev:skills:end-escaped -->');
}

/** First begin marker through the last end marker, so a nested end cannot split the block. */
function _foldSpan(content: string): { start: number; end: number } | null {
  const start = content.indexOf(SKILLS_FOLD_BEGIN);
  if (start < 0) { return null; }
  const endMark = content.lastIndexOf(SKILLS_FOLD_END);
  if (endMark < start) { return null; }
  return { start, end: endMark + SKILLS_FOLD_END.length };
}

/**
 * Fold the given skills into a managed "## Skills" block (best-effort,
 * idempotent). An empty list strips the block. Callers pass only the skills
 * that were actually installed — a skipped user skill is not folded over.
 */
function _skillsFoldBlock(safeSkills: readonly SafeSkill[]): string {
  if (safeSkills.length === 0) { return ''; }
  const parts = [...safeSkills].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map(s => {
    const desc = _escapeFoldMarkers(s.description.replace(/[\r\n]+/g, ' ').trim());
    const body = _escapeFoldMarkers(s.body.trim());
    return `### ${s.name}\n\n${desc}\n\n${body}`;
  });
  return `${SKILLS_FOLD_BEGIN}\n\n## Skills\n\n${parts.join('\n\n')}\n\n${SKILLS_FOLD_END}`;
}

function _proseTarget(root: string): string {
  return isAttachedRoot(root) ? attachedPaths(root).skillsProse : path.join(root, 'AGENTS.md');
}

function _existingFoldBlock(content: string): string {
  const span = _foldSpan(content);
  return span ? content.slice(span.start, span.end) : '';
}

function _readText(file: string): string {
  try { if (fs.existsSync(file)) { return fs.readFileSync(file, 'utf8'); } } catch { /* empty */ }
  return '';
}

/** True when the managed skills block is already the one `foldSkillsIntoProfile` would write. */
function _proseCurrent(root: string, safeSkills: readonly SafeSkill[]): boolean {
  return _existingFoldBlock(_readText(_proseTarget(root))) === _skillsFoldBlock(safeSkills);
}

export function foldSkillsIntoProfile(root: string, safeSkills: SafeSkill[]): void {
  if (!root) { return; }
  // Attached folder: never the user's AGENTS.md — a loop-only `.autodev/SKILLS.md`
  // (pointed at by the per-turn attached-folder reminder) instead.
  const target = _proseTarget(root);
  const block = _skillsFoldBlock(safeSkills);
  const content = _readText(target);
  // The block is already present (or both are absent). Do not rewrite: a
  // reconnect must not touch AGENTS.md / SKILLS.md when the skills did not change.
  if (_existingFoldBlock(content) === block) { return; }

  const span = _foldSpan(content);
  let next: string;
  if (span) {
    // Through the LAST end marker, so a previous body that contained the
    // marker cannot leave a second copy of the block behind.
    const replacement = block ? `\n\n${block}\n` : '\n';
    next = content.slice(0, span.start) + replacement + content.slice(span.end);
  } else if (block) {
    next = content ? `${content.replace(/\s+$/, '')}\n\n${block}\n` : `${block}\n`;
  } else {
    return; // nothing to add, nothing to strip
  }
  if (!next.endsWith('\n')) { next += '\n'; }
  if (next === content) { return; }

  try { fs.writeFileSync(target, next, 'utf8'); } catch { /* best-effort */ }
}

/** Directory Copilot's `--add-dir` reads for `.github/skills` in an attached folder. */
export function copilotSkillMirrorRoot(root: string): string {
  return path.join(root, '.autodev', 'copilot-skills');
}

/**
 * Skill directory OpenCode should add via `skills.paths` in an attached folder:
 * the same tree Claude's `--add-dir` sees. Empty when there is nothing to load
 * or the folder is not attached (OpenCode already scans `.claude/skills`).
 */
export function attachedOpencodeSkillPaths(root: string): string[] {
  if (!isAttachedRoot(root)) { return []; }
  const dir = path.join(attachedPaths(root).claudeAddDir, '.claude', 'skills');
  try {
    if (!fs.statSync(dir).isDirectory()) { return []; }
    if (fs.readdirSync(dir).length === 0) { return []; }
  } catch { return []; }
  return [dir];
}

/**
 * Point the loop's private OpenCode config at the attached skill tree.
 * Never touches the repo's `opencode.json`. Missing config files are left
 * for the MCP sync to create; that sync includes the same paths.
 */
/**
 * `skills.paths` from one OpenCode config file.
 * `null` when the file does not set the key (the previous layer stands).
 * An array, possibly empty, when it does (that layer replaces the previous one).
 */
function opencodeSkillPathsInFile(file: string): string[] | null {
  const read = readJsonConfig(file);
  if (!read.ok || !read.exists) { return null; }
  const skills = read.value['skills'];
  if (!skills || typeof skills !== 'object' || Array.isArray(skills)) { return null; }
  if (!Object.prototype.hasOwnProperty.call(skills, 'paths')) { return null; }
  const listed = (skills as Record<string, unknown>)['paths'];
  if (!Array.isArray(listed)) { return null; }
  const out: string[] = [];
  for (const entry of listed) {
    if (typeof entry !== 'string') { continue; }
    const trimmed = entry.trim();
    if (trimmed && !out.includes(trimmed)) { out.push(trimmed); }
  }
  return out;
}

/** Later files replace `skills.paths`. This is the order OpenCode applies inside one directory. */
const OPENCODE_CONFIG_RELS = [
  'opencode.json',
  'opencode.jsonc',
  path.join('.opencode', 'opencode.json'),
  path.join('.opencode', 'opencode.jsonc'),
];

function applyOpencodeDir(dir: string, paths: string[]): string[] {
  let next = paths;
  for (const rel of OPENCODE_CONFIG_RELS) {
    const got = opencodeSkillPathsInFile(path.join(dir, rel));
    // An empty list is a real replacement. Only a missing key leaves the previous list.
    if (got !== null) { next = got; }
  }
  return next;
}

/**
 * Directories OpenCode reads for project config, outermost first.
 * Inside a git worktree that stops at the worktree root. Otherwise it walks
 * parents, which is what OpenCode does when there is no worktree.
 */
function opencodeProjectDirs(cwd: string): string[] {
  const start = path.resolve(cwd);
  let top: string | null = null;
  try {
    const env = { ...process.env } as NodeJS.ProcessEnv;
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    const out = execFileSync('git', ['-C', start, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'], env,
    }).trim();
    if (out) { top = path.resolve(out); }
  } catch { /* not a worktree, or git is missing */ }
  const dirs: string[] = [];
  let cur = start;
  for (let i = 0; i < 64; i++) {
    dirs.push(cur);
    if (top && cur === top) { break; }
    const parent = path.dirname(cur);
    if (parent === cur) { break; }
    cur = parent;
  }
  dirs.reverse();
  return dirs;
}

/**
 * The `skills.paths` list OpenCode would use before our overlay: global config,
 * then each project file from the worktree root down to `root`. A file that
 * sets the key replaces the list. Read-only.
 */
function discoveredOpencodeSkillPaths(root: string): string[] {
  const xdg = (process.env['XDG_CONFIG_HOME'] ?? '').trim();
  const globalDir = path.join(xdg || path.join(os.homedir(), '.config'), 'opencode');
  let paths: string[] = [];
  for (const name of ['opencode.json', 'opencode.jsonc']) {
    const got = opencodeSkillPathsInFile(path.join(globalDir, name));
    if (got) { paths = got; }
  }
  for (const dir of opencodeProjectDirs(root)) {
    paths = applyOpencodeDir(dir, paths);
  }
  return paths;
}

/**
 * JSON for `OPENCODE_CONFIG_CONTENT` in an attached folder.
 * That variable is merged last and replaces `skills.paths`, so a project
 * `skills.paths` would otherwise drop the directory this sync writes.
 * The returned list keeps the project's paths and appends ours.
 * Undefined when the folder is not attached.
 */
export function attachedOpencodeConfigContent(root: string, existing?: string): string | undefined {
  if (!isAttachedRoot(root)) { return undefined; }
  let base: Record<string, unknown> = {};
  const raw = (existing ?? '').trim();
  if (raw && raw !== '{}') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        base = { ...(parsed as Record<string, unknown>) };
      }
    } catch { /* a broken overlay is replaced with just the skill path */ }
  }
  const ours = path.resolve(path.join(attachedPaths(root).claudeAddDir, '.claude', 'skills'));
  const prev = base['skills'];
  const prevObj = prev && typeof prev === 'object' && !Array.isArray(prev)
    ? { ...(prev as Record<string, unknown>) }
    : {};
  // An overlay that already sets skills.paths is the last layer and replaces
  // the project list. Otherwise start from the paths OpenCode would have used.
  const overlayPaths = prevObj['paths'];
  const prevPaths = (raw !== '' && raw !== '{}' && Array.isArray(overlayPaths))
    ? overlayPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    : discoveredOpencodeSkillPaths(root);
  const paths: string[] = [];
  for (const entry of [...prevPaths, ours]) {
    if (!paths.includes(entry)) { paths.push(entry); }
  }
  prevObj['paths'] = paths;
  base['skills'] = prevObj;
  return JSON.stringify(base);
}

function _opencodeSkillConfigFiles(root: string): string[] {
  return [
    attachedPaths(root).opencodeConfig,
    path.join(root, '.autodev', 'opencode-acp.json'),
  ];
}

/** Exact next text of one OpenCode config, or null when that file is left alone. */
function _nextOpencodeSkillConfig(file: string, paths: string[]): string | null {
  let cfg: Record<string, unknown> | null = null;
  try {
    if (!fs.existsSync(file)) { return null; }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { return null; }
    cfg = parsed as Record<string, unknown>;
  } catch { return null; }
  const prev = cfg['skills'];
  const prevObj = prev && typeof prev === 'object' && !Array.isArray(prev) ? { ...(prev as Record<string, unknown>) } : {};
  if (paths.length === 0) {
    delete prevObj['paths'];
    if (Object.keys(prevObj).length === 0) { delete cfg['skills']; }
    else { cfg['skills'] = prevObj; }
  } else {
    cfg['skills'] = { ...prevObj, paths };
  }
  return JSON.stringify(cfg, null, 2) + '\n';
}

function _opencodePathsCurrent(root: string): boolean {
  if (!isAttachedRoot(root)) { return true; }
  const paths = attachedOpencodeSkillPaths(root);
  for (const file of _opencodeSkillConfigFiles(root)) {
    const next = _nextOpencodeSkillConfig(file, paths);
    if (next === null) { continue; }
    if (_readText(file) !== next) { return false; }
  }
  return true;
}

export function writeAttachedOpencodeSkillPaths(root: string): void {
  if (!isAttachedRoot(root)) { return; }
  const paths = attachedOpencodeSkillPaths(root);
  for (const file of _opencodeSkillConfigFiles(root)) {
    const next = _nextOpencodeSkillConfig(file, paths);
    if (next === null || _readText(file) === next) { continue; }
    try { fs.writeFileSync(file, next, 'utf8'); } catch { /* best-effort */ }
  }
}

/**
 * Full-replace the Copilot `--add-dir` mirror. The directory is created by
 * this sync and holds only pushed skills, so replacing its children cannot
 * delete a user skill. No-op outside an attached folder.
 */
function _copilotMirrorDir(root: string): string | null {
  if (!isAttachedRoot(root)) { return null; }
  const base = path.join(copilotSkillMirrorRoot(root), '.github', 'skills');
  return resolveWithinRoot(root, path.relative(root, base), false);
}

/** True when the Copilot `--add-dir` mirror already holds exactly `installed`. */
function _copilotMirrorCurrent(root: string, installed: readonly SafeSkill[]): boolean {
  const resolved = _copilotMirrorDir(root);
  if (!resolved) { return true; }
  const wanted = installed.filter((s) => SKILL_NAME_RE.test(s.name));
  const exists = fs.existsSync(resolved);
  if (wanted.length === 0) { return !exists; }
  if (!exists) { return false; }
  let names: string[] = [];
  try { names = fs.readdirSync(resolved); }
  catch { return false; }
  const wantedNames = new Set(wanted.map((s) => s.name));
  // A real replace deletes dotfiles and extra files. Treat them as drift so
  // one apply wipes the tree, then later identical frames do not rewrite it.
  if (names.length !== wanted.length || names.some((n) => !wantedNames.has(n))) { return false; }
  for (const s of wanted) {
    const dir = path.join(resolved, s.name);
    let kids: string[] = [];
    try { kids = fs.readdirSync(dir); } catch { return false; }
    if (kids.length !== 1 || kids[0] !== 'SKILL.md') { return false; }
    let text = '';
    try { text = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'); } catch { return false; }
    if (_normText(text) !== _normText(_composeSkillFile(s))) { return false; }
  }
  return true;
}

function _syncCopilotSkillMirror(root: string, installed: SafeSkill[]): void {
  if (_copilotMirrorCurrent(root, installed)) { return; }
  const resolved = _copilotMirrorDir(root);
  if (!resolved) { return; }
  try {
    if (fs.existsSync(resolved)) { fs.rmSync(resolved, { recursive: true, force: true }); }
  } catch { /* rewrite what we can */ }
  if (installed.length === 0) { return; }
  for (const s of installed) {
    if (!SKILL_NAME_RE.test(s.name)) { continue; }
    const target = resolveWithinRoot(root, path.posix.join('.autodev', 'copilot-skills', '.github', 'skills', s.name, 'SKILL.md'), false);
    if (!target) { continue; }
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, _composeSkillFile(s), 'utf8');
    } catch { /* the prose fold still carries the body */ }
  }
}

function _derivedCurrent(root: string, provider: string | undefined, install: readonly SafeSkill[]): boolean {
  const prose = providerConsumesSkills(provider, root) ? [] : install;
  return _proseCurrent(root, prose) && _copilotMirrorCurrent(root, install) && _opencodePathsCurrent(root);
}

/**
 * True when applying this frame would not change the provider's on-disk skills.
 * A matching office `version` is remembered. A different version with the same
 * names and content updates that record and still skips the write. Real content
 * changes, including removals, return false so the caller applies them.
 */
function _frameAlreadyApplied(
  root: string,
  provider: string | undefined,
  preview: SkillPartition,
  rejected: readonly RejectedSkill[],
  version: string | undefined,
): boolean {
  if (preview.remove.length > 0) { return false; }
  if (!_managedContentMatches(root, preview.install)) { return false; }
  if (!_derivedCurrent(root, provider, preview.install)) { return false; }
  const payload = _payloadHash(hashSkillSet(preview.install), preview.skipped, rejected);
  const stored = _readSkillSyncState(root);
  if (!stored) {
    // Files already match, but this process has not recorded the set. Failures
    // still need one real apply so the warning and the office report happen.
    if (preview.skipped.length > 0 || rejected.length > 0) { return false; }
    _writeSkillSyncState(root, provider, { hash: payload, version });
    return true;
  }
  if (stored.hash !== payload) { return false; }
  // Same content. Record a new office version, and refresh via/disk so the
  // next hello reports this set (an idempotent write when nothing moved).
  _writeSkillSyncState(root, provider, { hash: payload, version: version ?? stored.version });
  return true;
}

function _emptySkillOutcome(via: string): SkillApplyOutcome {
  return {
    written: [], removed: [], skipped: [], adopted: [], failed: [], rejected: [],
    loaded: [], failures: [], via, unchanged: false,
  };
}

/**
 * User-visible lines for one applied frame. An unchanged frame contributes
 * nothing here — callers log {@link unchangedSkillUpdateDebug} instead.
 */
export function dispatchSkillUpdateLogs(
  outcome: SkillApplyOutcome,
  log: (m: string) => void,
  style: 'loop' | 'bridge' = 'loop',
): void {
  if (outcome.unchanged) {
    log(unchangedSkillUpdateDebug(outcome.via));
    return;
  }
  log('🧩 skill_update received — validating and writing skills…');
  if (outcome.adopted.length) {
    log(`🧩 adopted ${outcome.adopted.length} existing skill(s) identical to the pushed version: ${outcome.adopted.join(', ')}`);
  }
  if (outcome.failures.length) {
    log(`⚠️ skill_update: ${outcome.failures.length} not loaded: ${outcome.failures.map(r => `${r.name} (${r.reason})`).join(', ')}`);
  }
  const tail = style === 'loop' ? '. On disk before the next provider turn.' : '.';
  log(`✅ skills synced — loaded ${outcome.loaded.length}, removed ${outcome.removed.length} (${outcome.via})${tail}`);
}

/** Log callback that drops the success line of a skill report. Failures still pass. */
export function quietSkillReportLog(log: (m: string) => void): (m: string) => void {
  return (m) => {
    if (m.startsWith('Skills: reported')) { return; }
    log(m);
  };
}

/**
 * Sanitize, full-replace, and publish one remote skill frame for `provider`.
 * User-authored skills that were never pushed are not modified. A skill that
 * fails validation or cannot be written is returned in `failures` and is not
 * listed in `loaded`.
 *
 * `version`, when the office sends one, is stored with the applied set. The
 * same names and content — with or without that version — do not rewrite files.
 * A changed body or a skill that left the set is written immediately.
 */
export function applyRemoteSkillFrame(
  root: string,
  provider: string | undefined,
  skills: unknown,
  version?: unknown,
): SkillApplyOutcome {
  const via = describeProviderSkillLoad(provider, root).via;
  const versionNorm = normalizeSkillVersion(version);
  // A missing or non-array payload is not a full-replace. The socket already
  // ignores those frames; refusing here keeps a bad caller from deleting the
  // skills that are already on disk.
  if (!Array.isArray(skills)) { return _emptySkillOutcome(via); }
  const { safe, rejected } = sanitizeRemoteSkills(root, skills);
  const preview = _partitionSkills(root, safe);
  if (_frameAlreadyApplied(root, provider, preview, rejected, versionNorm)) {
    const skipped: SkillFailure[] = preview.skipped.map((name) => ({ name, reason: 'user skill exists' }));
    return {
      written: [],
      removed: [],
      skipped: preview.skipped,
      adopted: [],
      failed: [],
      rejected,
      loaded: preview.install.map((s) => s.name),
      failures: [...rejected, ...skipped],
      via,
      unchanged: true,
    };
  }
  const saved = saveProjectSkills(root, safe);
  const installedNames = new Set(saved.written);
  const installed = safe.filter((s) => installedNames.has(s.name));
  if (providerConsumesSkills(provider, root)) {
    foldSkillsIntoProfile(root, []);
  } else {
    foldSkillsIntoProfile(root, installed);
  }
  _syncCopilotSkillMirror(root, installed);
  writeAttachedOpencodeSkillPaths(root);
  if (saved.failed.length === 0 && _managedContentMatches(root, installed) && _derivedCurrent(root, provider, installed)) {
    _writeSkillSyncState(root, provider, {
      hash: _payloadHash(hashSkillSet(installed), saved.skipped, rejected),
      version: versionNorm,
    });
  }
  const skipped: SkillFailure[] = saved.skipped.map((name) => ({
    name,
    reason: 'user skill exists',
  }));
  const failures = [...rejected, ...skipped, ...saved.failed];
  return {
    written: saved.written,
    removed: saved.removed,
    skipped: saved.skipped,
    adopted: saved.adopted,
    failed: saved.failed,
    rejected,
    loaded: saved.written,
    failures,
    via,
    unchanged: false,
  };
}
