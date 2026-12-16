import * as fs from 'fs';
import * as path from 'path';
import { skillsRelDir } from './core/projectSkills';

// ---------------------------------------------------------------------------
// Protocol sections — for each MCP server enabled in settings, look up
// `media/mcp/<server-name>.md` and inject its contents into the agent profile,
// wrapped in BEGIN/END markers. Toggling an MCP off cleanly removes its block
// on the next regeneration.
//
// Additionally, if `media/skills/<server-name>/SKILL.md` exists for an
// enabled MCP, it is deployed to `.claude/skills/<server-name>/SKILL.md` in
// the workspace so Claude Code loads it automatically. Skills for disabled
// MCPs are removed.
//
// To add a new protocol: drop a markdown file in `media/mcp/` named exactly
// after the MCP server (e.g. `media/mcp/zerolib-email.md`). No code changes
// required. Optionally add `media/skills/<name>/SKILL.md` for Claude skills.
// ---------------------------------------------------------------------------

const BEGIN_MARKER = '<!-- AUTODEV:mcp-protocol:';
const END_MARKER   = ':end -->';

interface SettingsLike {
  mcpServers?: Record<string, { enabled?: boolean } | undefined>;
}

function _isEnabled(s: SettingsLike | undefined, name: string): boolean {
  const entry = s?.mcpServers?.[name];
  if (!entry) return false;
  return entry.enabled !== false;
}

function _mcpDir(): string {
  return path.join(__dirname, '..', 'media', 'mcp');
}

function _skillsMediaDir(): string {
  // Resolve the skills media across the SAME contexts as profileMediaDir()
  // (profileBuilder.ts) — otherwise a bundled VS Code extension / Windows layout
  // where the media lives at a non-default relative path silently resolves to a
  // missing dir (skills never deploy) or, worse, feeds a downstream throw. Mirror
  // the 3-candidate fallback chain so media/skills resolves everywhere.
  const candidates = [
    path.join(__dirname, '..', 'media', 'skills'),
    path.join(__dirname, '..', 'node_modules', 'autodev-cli', 'media', 'skills'),
    path.join(__dirname, 'media', 'skills'),
  ];
  for (const c of candidates) { if (fs.existsSync(c)) { return c; } }
  return candidates[0];
}

/** The bundled `media/skills/<name>/SKILL.md` content, or null when there is none. */
export function bundledSkillContent(name: string): string | null {
  try { return fs.readFileSync(path.join(_skillsMediaDir(), name, 'SKILL.md'), 'utf8'); } catch { return null; }
}

/** Strip every existing `<!-- AUTODEV:mcp-protocol:*:begin -->...end -->` block. */
function _stripAllProtocolBlocks(body: string): string {
  // Greedy-safe non-greedy match across newlines
  const re = /\n*<!-- AUTODEV:mcp-protocol:[^:]+:begin -->[\s\S]*?<!-- AUTODEV:mcp-protocol:[^:]+:end -->\n*/g;
  return body.replace(re, '\n').replace(/\n{3,}/g, '\n\n');
}

/**
 * Strip any existing protocol markers from `body`, then append fresh blocks
 * from `media/mcp/<name>.md` for each MCP currently enabled in `settings`.
 */
export function applyProtocolSections(body: string, settings: SettingsLike | undefined): string {
  let out = _stripAllProtocolBlocks(body).trimEnd();

  const dir = _mcpDir();
  if (!fs.existsSync(dir)) return out + '\n';

  const enabledNames = Object.keys(settings?.mcpServers ?? {})
    .filter(name => _isEnabled(settings, name))
    .sort();

  const additions: string[] = [];
  for (const name of enabledNames) {
    const file = path.join(dir, `${name}.md`);
    if (!fs.existsSync(file)) continue;
    let content: string;
    try { content = fs.readFileSync(file, 'utf8').trim(); } catch { continue; }
    if (!content) continue;
    additions.push(
      `${BEGIN_MARKER}${name}:begin -->\n\n${content}\n\n${BEGIN_MARKER}${name}${END_MARKER}`,
    );
  }

  if (additions.length === 0) return out + '\n';
  return out + '\n\n' + additions.join('\n\n') + '\n';
}

// ---------------------------------------------------------------------------
// Skill deployment — copy media/skills/<name>/SKILL.md to
// <root>/.claude/skills/<name>/SKILL.md when the MCP is enabled, and remove
// it when the MCP is disabled or no longer present.
// ---------------------------------------------------------------------------

/**
 * Copy ALL skills from media/skills/ to root/.claude/skills/.
 * This ensures all general skills (not just MCP-related ones) are available to Claude.
 * Does nothing if root is falsy.
 */
export function applyAllSkills(root: string): void {
  if (!root) { return; }

  const skillsMedia = _skillsMediaDir();
  if (!fs.existsSync(skillsMedia)) { return; }

  const skillNames = fs.readdirSync(skillsMedia).filter(n => {
    try { return fs.statSync(path.join(skillsMedia, n)).isDirectory(); } catch { return false; }
  });

  for (const name of skillNames) {
    const srcSkill = path.join(skillsMedia, name, 'SKILL.md');
    if (!fs.existsSync(srcSkill)) { continue; }

    const destDir  = path.join(root, skillsRelDir(root), name);
    const destSkill = path.join(destDir, 'SKILL.md');

    // Always deploy the skill file. mkdir is INSIDE the try — a corrupt/unexpected
    // layout (e.g. a file where a dir is expected on Windows) must never throw out
    // of skill deployment and block the profile rebuild.
    try {
      if (!fs.existsSync(destDir)) {
        fs.mkdirSync(destDir, { recursive: true });
      }
      const src = fs.readFileSync(srcSkill, 'utf8');
      fs.writeFileSync(destSkill, src, 'utf8');
    } catch { /* ignore write errors */ }
  }
}

/**
 * For every MCP that has a corresponding `media/skills/<name>/SKILL.md`:
 *   - If the MCP is enabled, copy the skill file to `<root>/.claude/skills/<name>/SKILL.md`.
 *   - If the MCP is disabled (or absent), delete `<root>/.claude/skills/<name>/SKILL.md`
 *     if it was previously deployed by autodev.
 *
 * Does nothing if `root` is falsy.
 */
export function applyMcpSkills(root: string, settings: SettingsLike | undefined): void {
  if (!root) { return; }

  const skillsMedia = _skillsMediaDir();
  if (!fs.existsSync(skillsMedia)) { return; }

  const mcpNames = fs.readdirSync(skillsMedia).filter(n => {
    try { return fs.statSync(path.join(skillsMedia, n)).isDirectory(); } catch { return false; }
  });

  // Only skills whose name is an ACTUAL MCP server key in settings are MCP-gated.
  // A general bundled skill (e.g. the master `autodev` router, or contracts) never
  // appears in settings.mcpServers — it is owned by applyAllSkills and must NEVER
  // be removed here. Without this scope, applyMcpSkills would delete every
  // non-MCP skill applyAllSkills just deployed (it did — that wiped `autodev`).
  const mcpServerNames = new Set(Object.keys(settings?.mcpServers ?? {}));

  for (const name of mcpNames) {
    if (!mcpServerNames.has(name)) { continue; } // general skill — not MCP-managed
    const srcSkill = path.join(skillsMedia, name, 'SKILL.md');
    if (!fs.existsSync(srcSkill)) { continue; }

    const destDir  = path.join(root, skillsRelDir(root), name);
    const destSkill = path.join(destDir, 'SKILL.md');

    if (_isEnabled(settings, name)) {
      // Deploy the skill file. mkdir is INSIDE the try so an unexpected layout can
      // never throw out of here and block the profile rebuild.
      try {
        if (!fs.existsSync(destDir)) {
          fs.mkdirSync(destDir, { recursive: true });
        }
        const src = fs.readFileSync(srcSkill, 'utf8');
        fs.writeFileSync(destSkill, src, 'utf8');
      } catch { /* ignore write errors */ }
    } else {
      // Remove the previously deployed skill file
      try {
        if (fs.existsSync(destSkill)) { fs.unlinkSync(destSkill); }
        // Remove the skill directory if it is now empty
        if (fs.existsSync(destDir) && fs.readdirSync(destDir).length === 0) {
          fs.rmdirSync(destDir);
        }
      } catch { /* ignore */ }
    }
  }
}
