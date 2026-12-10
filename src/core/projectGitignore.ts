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
