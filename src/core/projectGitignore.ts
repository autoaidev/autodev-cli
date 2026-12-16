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
  '.openai.json', '.copilot-instructions.md',
  // AI-managed task/state files that should not pollute the repo
  'TODO.md', 'DONE.md', 'TASKS.md', 'NOTES.md', 'SCRATCHPAD.md', 'JOURNAL.md', 'CONTRACTS.md',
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
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) { delete env[k]; }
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
 * Is `<root>/<rel>` (a folder) certainly invisible to git? true outside a repo.
 * Inside one: nothing under it may be tracked (`git ls-files`), and a file in it
 * must be ignored (`git check-ignore --no-index`). Without a usable git binary
 * the exclude file must carry the anchored pattern. Used to fail CLOSED before
 * a secret is written there.
 */
export function gitConfirmsIgnored(root: string, rel = '.autodev'): { ok: true; repo: boolean } | { ok: false; reason: string } {
  const target = gitExcludeTarget(root);
  if (!target) { return { ok: true, repo: false }; }
  const probe = `${rel.replace(/\/$/, '')}/settings.json`;
  try {
    const tracked = execFileSync('git', ['ls-files', '-z', '--', rel], {
      cwd: root, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env: gitEnv(),
    });
    if (tracked.replace(/\0/g, '').trim()) { return { ok: false, reason: `git tracks files under ${rel}/ in this repo` }; }
    const r = spawnSync('git', ['check-ignore', '-q', '--no-index', '--', probe], { cwd: root, timeout: 5000, stdio: 'ignore', env: gitEnv() });
    if (r.status === 0) { return { ok: true, repo: true }; }
    if (r.status === 1) { return { ok: false, reason: `${rel}/ is not ignored by git (could not add it to ${target.file})` }; }
  } catch { /* no usable git — fall back to the exclude file */ }
  try {
    const want = anchored(target.prefix, `${rel.replace(/\/$/, '')}/`).replace(/^\//, '').replace(/\/$/, '');
    const lines = fs.readFileSync(target.file, 'utf8').split(/\r?\n/).map((l) => l.trim().replace(/^\//, '').replace(/\/$/, ''));
    if (lines.includes(want)) { return { ok: true, repo: true }; }
  } catch { /* unreadable */ }
  return { ok: false, reason: `could not confirm that ${rel}/ is excluded from git (${target.file})` };
}

/** Keep AutoDev's files out of git the way this project asked (see GitIgnoreMode). */
export function ensureProjectIgnore(root: string, mode: GitIgnoreMode): string[] {
  if (mode === 'off') { return []; }
  if (mode === 'exclude') { return ensureGitExclude(root); }
  return ensureProjectGitignore(root);
}
