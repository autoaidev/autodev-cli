import * as fs from 'fs';
import * as path from 'path';
import { execFileSync, spawnSync } from 'child_process';

/**
 * Everything AutoDev (and the agent CLIs it drives) writes into a project that
 * must never be committed. Shared by `autodev init` and the dispatcher so both
 * produce the same .gitignore.
 */
export const PROJECT_GITIGNORE_ENTRIES: readonly string[] = [
  // AutoDev settings + runtime state
  '.autodev/',
  // Agent CLI folders: settings, sessions, hooks, local config (may hold keys)
  '.claude/', '.grok/',
  // Sensitive config files that may contain API keys or private server definitions
  '.mcp.json', 'opencode.json', '.opencode.json', 'AGENTS.md', 'CLAUDE.md', 'GROK.md',
  '.claude/settings.json', '.claude/settings.local.json',
  '.vscode/mcp.json', '.vscode/settings.json',
  '.openai.json', '.copilot-instructions.md', '.github/copilot-instructions.md',
  '.vscode/autodev.json', '.opencode/',
  // Copilot CLI hooks and MCP servers (written per workspace)
  '.github/copilot/settings.json', '.github/copilot/settings.local.json',
  // Environment files hold keys; never commit them
  '.env', '.env.local',
  // AI-managed task/state files that should not pollute the repo
  'TODO.md', 'DONE.md', 'TASKS.md', 'NOTES.md', 'SCRATCHPAD.md', 'JOURNAL.md', 'CONTRACTS.md',
  'SOUL.md', 'LESSONS.md',
  '.autodev-journal/', 'media/profile/', 'media/skills/', 'media/templates/',
  'media/AUTODEV*.md', 'media/SUBAGENT_QUICK_REF.md',
  // Test/tool artifact output dirs — junk written by QA swarms, Playwright MCP,
  // and test runners; never source. Keep conservative: only artifact dirs.
  '.playwright-mcp/', 'qa/', 'test-results/', 'playwright-report/',
];

/**
 * Append any missing `entries` to `<root>/.gitignore` in one write.
 * An entry counts as present if a line matches it with or without a leading
 * `/` or trailing `/`. Returns the entries that were added. Never throws.
 */
export function ensureProjectGitignore(
  root: string,
  entries: readonly string[] = PROJECT_GITIGNORE_ENTRIES,
): string[] {
  const gitignorePath = path.join(root, '.gitignore');
  try {
    let content = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf8') : '';
    const norm = (s: string): string => s.trim().replace(/^\//, '').replace(/\/$/, '');
    const present = new Set(content.split(/\r?\n/).map(norm).filter(Boolean));
    const missing: string[] = [];
    for (const e of entries) {
      const k = norm(e);
      if (!present.has(k)) { present.add(k); missing.push(e); }
    }
    if (missing.length === 0) { return []; }
    if (content.length > 0 && !content.endsWith('\n')) { content += '\n'; }
    fs.writeFileSync(gitignorePath, content + missing.join('\n') + '\n', 'utf8');
    return missing;
  } catch {
    return [];
  }
}

/**
 * Where a project keeps AutoDev's ignore entries (`.autodev/settings.json`
 * `gitIgnoreMode`):
 *  - 'gitignore' (default): append to `<root>/.gitignore` (historic behaviour).
 *  - 'exclude'  : append to the repo's `.git/info/exclude` instead — the folder is
 *                 the user's own project (an office character attached to it), so
 *                 their tracked .gitignore is never edited. Not a git repo → nothing.
 *  - 'off'      : touch no ignore file at all.
 */
export type GitIgnoreMode = 'gitignore' | 'exclude' | 'off';

/**
 * The list used in 'exclude' mode (an office character attached to the user's
 * own project): only what AutoDev itself creates there. In attached mode the CLI
 * keeps everything it writes under `.autodev/` (the loop's TODO/SOUL/notes, the
 * per-process provider configs, AutoDev + office skills) — it no longer creates
 * root TODO.md/SOUL.md/.mcp.json/.claude/* there — so a user's own untracked
 * TODO.md / .mcp.json is not hidden from `git status`. Exclude never hides a
 * TRACKED file. `.autodev/` is excluded even in 'off' mode (it holds secrets):
 * see core/attachedFolder.ensureAttachedIgnore.
 */
export const ATTACHED_EXCLUDE_ENTRIES: readonly string[] = ['.autodev/'];

/** Coerce a raw settings value to a mode (unknown → 'gitignore'). */
export function gitIgnoreModeOf(v: unknown): GitIgnoreMode {
  return v === 'exclude' || v === 'off' ? v : 'gitignore';
}

/** Where git keeps `root`'s exclude file, and `root`'s path inside its work tree. */
export interface GitExcludeTarget {
  /** `<git common dir>/info/exclude` (shared by every worktree of the repo). */
  file: string;
  /** `root` relative to the work-tree top, posix, with a trailing `/` ('' at the top). */
  prefix: string;
}

function gitDirFromDotGit(dir: string): string | null {
  const dotGit = path.join(dir, '.git');
  let st: fs.Stats;
  try { st = fs.statSync(dotGit); } catch { return null; }
  let gitDir: string;
  if (st.isDirectory()) {
    gitDir = dotGit;
  } else {
    let txt = '';
    try { txt = fs.readFileSync(dotGit, 'utf8'); } catch { return null; }
    const m = txt.match(/^gitdir:\s*(.+)\s*$/m);
    if (!m) { return null; }
    gitDir = path.resolve(dir, m[1].trim());
    try {
      const common = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
      if (common) { gitDir = path.resolve(gitDir, common); }
    } catch { /* not a linked worktree */ }
  }
  try { if (!fs.statSync(gitDir).isDirectory()) { return null; } } catch { return null; }
  return gitDir;
}

/** A clean env for our git calls (an inherited GIT_DIR etc. must not redirect them). */
export function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'ELECTRON_RUN_AS_NODE']) { delete env[k]; }
  return env;
}

/**
 * The repo that contains `root` — `root` may be the work-tree top OR any folder
 * inside it (a monorepo package). Asks git first (`git rev-parse
 * --git-common-dir --show-prefix`, cwd = root); without a usable git it walks up
 * to the nearest `.git` (dir, or `gitdir:` file with `commondir` for linked
 * worktrees). null = not inside a git repo. Never creates anything.
 */
export function gitExcludeTarget(root: string): GitExcludeTarget | null {
  try {
    const out = execFileSync('git', ['rev-parse', '--git-common-dir', '--show-prefix'], {
      cwd: root, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env: gitEnv(),
    });
    const lines = out.split(/\r?\n/);
    const common = (lines[0] ?? '').trim();
    if (common) {
      const gitDir = path.resolve(root, common);
      if (fs.statSync(gitDir).isDirectory()) {
        let prefix = (lines[1] ?? '').trim().replace(/\\/g, '/');
        if (prefix && !prefix.endsWith('/')) { prefix += '/'; }
        return { file: path.join(gitDir, 'info', 'exclude'), prefix };
      }
    }
  } catch { /* not a repo per git, or no usable git — fall back to the filesystem */ }
  let dir = path.resolve(root);
  for (;;) {
    const gitDir = gitDirFromDotGit(dir);
    if (gitDir) {
      let prefix = path.relative(dir, path.resolve(root)).split(path.sep).join('/');
      if (prefix) { prefix += '/'; }
      return { file: path.join(gitDir, 'info', 'exclude'), prefix };
    }
    const parent = path.dirname(dir);
    if (parent === dir) { return null; }
    dir = parent;
  }
}

/** The `info/exclude` file of the git repo containing `root`, or null outside a repo. */
export function gitExcludeFile(root: string): string | null {
  return gitExcludeTarget(root)?.file ?? null;
}

/** An exclude pattern for `entry` (relative to `root`) in the repo's info/exclude. */
function anchored(prefix: string, entry: string): string {
  return prefix ? `/${prefix}${entry.replace(/^\//, '')}` : entry;
}

/**
 * Append any missing `entries` (relative to `root`) to the containing repo's
 * `.git/info/exclude` (creating `info/` + the file when needed — both are
 * git-internal). For a folder inside the repo (a monorepo package) the entries
 * are anchored at its path (`/packages/app/.autodev/`). Returns the patterns
 * added; [] when `root` isn't in a git repo. Never throws.
 */
export function ensureGitExclude(root: string, entries: readonly string[] = ATTACHED_EXCLUDE_ENTRIES): string[] {
  const target = gitExcludeTarget(root);
  if (!target) { return []; }
  const file = target.file;
  try {
    let content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const norm = (s: string): string => s.trim().replace(/^\//, '').replace(/\/$/, '');
    const present = new Set(content.split(/\r?\n/).map(norm).filter(Boolean));
    const missing = entries.map((e) => anchored(target.prefix, e))
      .filter((e) => { const k = norm(e); if (present.has(k)) { return false; } present.add(k); return true; });
    if (missing.length === 0) { return []; }
    if (content.length > 0 && !content.endsWith('\n')) { content += '\n'; }
    if (!content) { content = '# AutoDev (kept out of git without editing .gitignore)\n'; }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content + missing.join('\n') + '\n', 'utf8');
    return missing;
  } catch {
    return [];
  }
}

/**
 * The files AutoDev writes under an attached folder's `.autodev/` that hold a
 * secret (the agent key, MCP tokens) or per-machine state (launcher paths, hook
 * commands, session ids, event logs). These — and only these — must never be
 * tracked. Anything else a team commits under `.autodev/` on purpose (SOUL.md,
 * CONTRACTS.md, skills/…) is fine; the anchored exclude still keeps every NEW
 * file there out of git. Mirrored in the app's characterFolders.ts (parity-tested).
 */
export const ATTACHED_PRIVATE_FILES: readonly string[] = [
  'settings.json', 'office-mcp.json', 'mcp-remote.json', 'mcp-disabled.json',
  'claude-mcp.json', 'claude-settings.json', 'copilot-mcp.json',
  'opencode-acp.json', 'opencode/opencode.json', 'opencode/plugins/',
  'harness.json', 'harness.lock', 'harness/tasks.json',
  'session-state.json', 'session-bridge.json', 'leader.json',
  'current-turn.json', 'seen-deliveries.json', 'warnings.json',
  'hooks-events*.jsonl', 'pending-steers.jsonl',
];
// Entry syntax (same in the app): `dir/` = everything under it; `*` = any run of
// characters except `/` (git's :(glob) meaning); anything else is an exact path.

const reEscape = (x: string): string => x.replace(/[.+?^$()|[\]{}\\]/g, '\\$&');
const globRe = (pat: string): RegExp => new RegExp('^' + pat.split('*').map(reEscape).join('[^/]*') + '$');

/** Does `rel` (root-relative, e.g. `.autodev/settings.json`) name one of AutoDev's
 *  private files under `dir` (default `.autodev`)? Case-insensitive when asked. */
export function isAttachedPrivatePath(rel: string, icase = false, dir = '.autodev', files: readonly string[] = ATTACHED_PRIVATE_FILES): boolean {
  const norm = (x: string): string => { const y = x.replace(/\\/g, '/'); return icase ? y.toLowerCase() : y; };
  const r = norm(rel);
  return files.some((f) => {
    const pat = norm(`${dir}/${f}`);
    if (pat.endsWith('/')) { return r.startsWith(pat); }
    if (pat.includes('*')) { return globRe(pat).test(r); }
    return r === pat;
  });
}

/** Concrete paths to ask `git check-ignore` about — one per entry. */
function privateProbePaths(dir: string, files: readonly string[]): string[] {
  return files.map((f) => `${dir}/${f.endsWith('/') ? `${f}autodev-hooks.ts` : f.replace(/\*/g, '')}`);
}

/** Does git (or the filesystem) treat names case-insensitively in `root`'s repo?
 *  Then `.autodev/Settings.json` IS the file the key is written into. */
export function gitIgnoresCase(root: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32' || platform === 'darwin') { return true; }
  try {
    return execFileSync('git', ['config', '--bool', 'core.ignorecase'], {
      cwd: root, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env: gitEnv(),
    }).trim() === 'true';
  } catch { return false; }
}

/** "a, b and 2 more" for a reason sentence. */
function fewPaths(paths: string[], max = 2): string {
  if (paths.length <= max) { return paths.join(' and '); }
  return `${paths.slice(0, max).join(', ')} and ${paths.length - max} more`;
}

/**
 * Files git tracks under `<root>/<rel>/` (paths relative to `root`), or null when
 * git can't tell. Outside a repo: []. Case-insensitive repos match any case.
 */
export function gitTrackedUnder(root: string, rel = '.autodev'): string[] | null {
  if (!gitExcludeTarget(root)) { return []; }
  try {
    const spec = gitIgnoresCase(root) ? `:(icase)${rel}` : rel;
    const out = execFileSync('git', ['ls-files', '-z', '--', spec], {
      cwd: root, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env: gitEnv(),
    });
    return out.split('\0').map((x) => x.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

/** Files a team commits under `<root>/.autodev/` on purpose (SOUL.md, skills/…):
 *  tracked and NOT one of AutoDev's private files. [] outside a repo / unknown. */
export function teamTrackedAutodevFiles(root: string): string[] {
  const t = gitTrackedUnder(root, '.autodev');
  if (!t || !t.length) { return []; }
  const icase = gitIgnoresCase(root);
  return t.filter((p) => !isAttachedPrivatePath(p, icase));
}

/** "a, b and 2 more" (for prose). */
export function fewFiles(paths: string[], max = 2): string { return fewPaths(paths, max); }

/**
 * Are AutoDev's private files in `<root>/<rel>/` (`files`, default
 * ATTACHED_PRIVATE_FILES) certainly invisible to git? true outside a repo.
 * Inside one: none of them may be tracked (`git ls-files`, any case when git or
 * the disk ignores case), and each must be ignored (`git check-ignore
 * --no-index`). Other tracked files under `<rel>/` don't matter. Without a
 * usable git binary the exclude file must carry the anchored pattern. Used to
 * fail CLOSED before a secret is written there.
 */
export function gitConfirmsIgnored(root: string, rel = '.autodev', files: readonly string[] = ATTACHED_PRIVATE_FILES): { ok: true; repo: boolean } | { ok: false; reason: string } {
  const target = gitExcludeTarget(root);
  if (!target) { return { ok: true, repo: false }; }
  const dir = rel.replace(/\/$/, '');
  const tracked = gitTrackedUnder(root, dir);
  if (tracked) {
    const icase = gitIgnoresCase(root);
    const priv = tracked.filter((p) => isAttachedPrivatePath(p, icase, dir, files));
    if (priv.length) {
      return { ok: false, reason: `git tracks ${fewPaths(priv)} in this repo (untrack with: git rm --cached -- ${priv.join(' ')})` };
    }
    const probes = privateProbePaths(dir, files);
    // Prints the paths that ARE ignored; exit 1 = none of them (no -z: only valid with --stdin).
    const r = spawnSync('git', ['check-ignore', '--no-index', '--', ...probes], { cwd: root, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env: gitEnv() });
    if (r.status === 0 || r.status === 1) {
      const ignored = new Set(String(r.stdout ?? '').split(/\r?\n/).map((x) => x.trim().toLowerCase()).filter(Boolean));
      const visible = probes.filter((p) => !ignored.has(p.toLowerCase()));
      if (!visible.length) { return { ok: true, repo: true }; }
      return { ok: false, reason: `${fewPaths(visible)} ${visible.length === 1 ? 'is' : 'are'} not ignored by git (could not add ${dir}/ to ${target.file})` };
    }
  }
  // No usable git — fall back to the exclude file.
  try {
    const want = anchored(target.prefix, `${dir}/`).replace(/^\//, '').replace(/\/$/, '');
    const lines = fs.readFileSync(target.file, 'utf8').split(/\r?\n/).map((l) => l.trim().replace(/^\//, '').replace(/\/$/, ''));
    if (lines.includes(want)) { return { ok: true, repo: true }; }
  } catch { /* unreadable */ }
  return { ok: false, reason: `could not confirm that ${rel}/ is excluded from git (${target.file})` };
}

/**
 * The deployer's fresh-clone marker (prFlow FRESH_CLONE_MARKER): written into a
 * workspace it just cloned, BEFORE `autodev init`. PR mode renames it to
 * `<marker>.used` at prepare, so either name means "a deployer clone".
 */
export const FRESH_CLONE_MARKER_REL = '.autodev/fresh-clone';

/** Is `root` a deployer fresh clone (marker present, consumed or not)? */
export function isFreshCloneRoot(root: string): boolean {
  const m = path.join(root, ...FRESH_CLONE_MARKER_REL.split('/'));
  return fs.existsSync(m) || fs.existsSync(m + '.used');
}

/**
 * Keep AutoDev's files out of git the way this project asked (see GitIgnoreMode).
 * A deployer fresh clone is someone's repository checked out to open PRs from:
 * the default ('gitignore') goes to `.git/info/exclude` there instead, so the
 * repo's tracked .gitignore is never edited (an edited tracked file can block
 * checkouts / rebases and must never reach a PR).
 */
export function ensureProjectIgnore(root: string, mode: GitIgnoreMode): string[] {
  const target = projectIgnoreTarget(root, mode);
  if (target === 'off') { return []; }
  if (mode === 'exclude') { return ensureGitExclude(root); }
  if (target === 'exclude') { return ensureGitExclude(root, PROJECT_GITIGNORE_ENTRIES); }
  return ensureProjectGitignore(root);
}

/** Which file ensureProjectIgnore writes for `root` / `mode` (for log lines). */
export function projectIgnoreTarget(root: string, mode: GitIgnoreMode): 'gitignore' | 'exclude' | 'off' {
  if (mode === 'off') { return 'off'; }
  if (mode === 'exclude') { return 'exclude'; }
  return isFreshCloneRoot(root) && gitExcludeTarget(root) ? 'exclude' : 'gitignore';
}
