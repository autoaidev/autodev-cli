import { execFileSync } from 'child_process';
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

function _readManifest(root: string): string[] {
  try {
    const f = path.join(root, MANIFEST_REL);
    if (!fs.existsSync(f)) { return []; }
    const arr = JSON.parse(fs.readFileSync(f, 'utf8'));
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
}

function _writeManifest(root: string, slugs: string[]): void {
  const f = path.join(root, MANIFEST_REL);
  const dir = path.dirname(f);
  if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); }
  fs.writeFileSync(f, JSON.stringify(slugs, null, 2) + '\n', 'utf8');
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
      const dir = path.dirname(target);
      if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); }
      fs.writeFileSync(target, _composeSkillFile(s), 'utf8');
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
const SKILLS_FOLD_RE    = /\n*<!-- autodev:skills:begin -->[\s\S]*?<!-- autodev:skills:end -->\n*/;

/**
 * Fold the given skills into a managed "## Skills" block (best-effort,
 * idempotent). An empty list strips the block. Callers pass only the skills
 * that were actually installed — a skipped user skill is not folded over.
 */
export function foldSkillsIntoProfile(root: string, safeSkills: SafeSkill[]): void {
  if (!root) { return; }
  // Attached folder: never the user's AGENTS.md — a loop-only `.autodev/SKILLS.md`
  // (pointed at by the per-turn attached-folder reminder) instead.
  const target = isAttachedRoot(root) ? attachedPaths(root).skillsProse : path.join(root, 'AGENTS.md');

  let block = '';
  if (safeSkills.length > 0) {
    const parts = safeSkills.map(s => {
      const desc = s.description.replace(/[\r\n]+/g, ' ').trim();
      return `### ${s.name}\n\n${desc}\n\n${s.body.trim()}`;
    });
    block = `${SKILLS_FOLD_BEGIN}\n\n## Skills\n\n${parts.join('\n\n')}\n\n${SKILLS_FOLD_END}`;
  }

  let content = '';
  try { if (fs.existsSync(target)) { content = fs.readFileSync(target, 'utf8'); } } catch { /* treat as empty */ }

  if (SKILLS_FOLD_RE.test(content)) {
    content = content.replace(SKILLS_FOLD_RE, block ? `\n\n${block}\n` : '\n');
  } else if (block) {
    content = content ? `${content.replace(/\s+$/, '')}\n\n${block}\n` : `${block}\n`;
  } else {
    return; // nothing to add, nothing to strip
  }

  try { fs.writeFileSync(target, content, 'utf8'); } catch { /* best-effort */ }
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

export function writeAttachedOpencodeSkillPaths(root: string): void {
  if (!isAttachedRoot(root)) { return; }
  const paths = attachedOpencodeSkillPaths(root);
  const files = [
    attachedPaths(root).opencodeConfig,
    path.join(root, '.autodev', 'opencode-acp.json'),
  ];
  for (const file of files) {
    let cfg: Record<string, unknown> | null = null;
    try {
      if (!fs.existsSync(file)) { continue; }
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { continue; }
      cfg = parsed as Record<string, unknown>;
    } catch { continue; }
    const prev = cfg['skills'];
    const prevObj = prev && typeof prev === 'object' && !Array.isArray(prev) ? { ...(prev as Record<string, unknown>) } : {};
    if (paths.length === 0) {
      delete prevObj['paths'];
      if (Object.keys(prevObj).length === 0) { delete cfg['skills']; }
      else { cfg['skills'] = prevObj; }
    } else {
      cfg['skills'] = { ...prevObj, paths };
    }
    try { fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n', 'utf8'); } catch { /* best-effort */ }
  }
}

/**
 * Full-replace the Copilot `--add-dir` mirror. The directory is created by
 * this sync and holds only pushed skills, so replacing its children cannot
 * delete a user skill. No-op outside an attached folder.
 */
function _syncCopilotSkillMirror(root: string, installed: SafeSkill[]): void {
  if (!isAttachedRoot(root)) { return; }
  const base = path.join(copilotSkillMirrorRoot(root), '.github', 'skills');
  const resolved = resolveWithinRoot(root, path.relative(root, base), false);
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

/**
 * Sanitize, full-replace, and publish one remote skill frame for `provider`.
 * User-authored skills that were never pushed are not modified. A skill that
 * fails validation or cannot be written is returned in `failures` and is not
 * listed in `loaded`.
 */
export function applyRemoteSkillFrame(root: string, provider: string | undefined, skills: unknown): SkillApplyOutcome {
  // A missing or non-array payload is not a full-replace. The socket already
  // ignores those frames; refusing here keeps a bad caller from deleting the
  // skills that are already on disk.
  if (!Array.isArray(skills)) {
    return {
      written: [], removed: [], skipped: [], adopted: [], failed: [], rejected: [],
      loaded: [], failures: [],
      via: describeProviderSkillLoad(provider, root).via,
    };
  }
  const { safe, rejected } = sanitizeRemoteSkills(root, skills);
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
    via: describeProviderSkillLoad(provider, root).via,
  };
}
