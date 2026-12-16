import * as fs from 'fs';
import * as path from 'path';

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

/**
 * The `info/exclude` file of the git repo whose work tree is `root`, or null when
 * `root` has no `.git`. Handles a `.git` FILE (worktree / submodule: `gitdir: …`,
 * with `commondir` for linked worktrees). Never creates anything.
 */
export function gitExcludeFile(root: string): string | null {
  const dotGit = path.join(root, '.git');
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
    gitDir = path.resolve(root, m[1].trim());
    try {
      const common = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
      if (common) { gitDir = path.resolve(gitDir, common); }
    } catch { /* not a linked worktree */ }
  }
  try { if (!fs.statSync(gitDir).isDirectory()) { return null; } } catch { return null; }
  return path.join(gitDir, 'info', 'exclude');
}

/**
 * Append any missing `entries` to the repo's `.git/info/exclude` (creating
 * `info/` + the file when needed — both are git-internal). Returns the entries
 * added; [] when `root` isn't a git repo. Never throws.
 */
export function ensureGitExclude(root: string, entries: readonly string[] = ATTACHED_EXCLUDE_ENTRIES): string[] {
  const file = gitExcludeFile(root);
  if (!file) { return []; }
  try {
    let content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const norm = (s: string): string => s.trim().replace(/^\//, '').replace(/\/$/, '');
    const present = new Set(content.split(/\r?\n/).map(norm).filter(Boolean));
    const missing = entries.filter((e) => { const k = norm(e); if (present.has(k)) { return false; } present.add(k); return true; });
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

/** Keep AutoDev's files out of git the way this project asked (see GitIgnoreMode). */
export function ensureProjectIgnore(root: string, mode: GitIgnoreMode): string[] {
  if (mode === 'off') { return []; }
  if (mode === 'exclude') { return ensureGitExclude(root); }
  return ensureProjectGitignore(root);
}
