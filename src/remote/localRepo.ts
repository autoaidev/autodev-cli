import * as fs from 'fs';
import * as path from 'path';
import { DEFAULT_GIT_EMAIL, DEFAULT_GIT_NAME, SCAFFOLD_PATHS, githubRepoFromUrl, isScaffoldPath, isSafeBranchName } from '../git/prFlow';
import { redactThenTruncate } from '../core/redactSecrets';
import { runProc, ProcResult } from './proc';

// ---------------------------------------------------------------------------
// The user's local checkout, read-only: which GitHub repo / base branch a
// remote run targets, whether local work must travel with it, and the bundle.
//
// Bundle rule (pixel-office REMOTE-PR-WORKFLOW §10 step 5): a non-scaffold
// dirty tree OR a HEAD that no origin branch contains → bundle mode. The WIP
// commit is built in a TEMPORARY index (copied from .git/index), so the user's
// index, worktree and branches are never touched; the commit lives only under
// refs/autodev-remote/start until the bundle is written, then the ref is removed.
// ---------------------------------------------------------------------------

export const BUNDLE_REF = 'refs/autodev-remote/start';
export const WIP_MESSAGE = 'WIP: local changes (autodev --remote)';

const GIT_ENV = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' });

function git(cwd: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}, timeoutMs = 120_000): Promise<ProcResult> {
  return runProc('git', args, { cwd, env: { ...GIT_ENV(), ...extraEnv }, timeoutMs });
}

async function gitOk(cwd: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}, timeoutMs?: number): Promise<string> {
  const r = await git(cwd, args, extraEnv, timeoutMs);
  if (r.code !== 0) { throw new Error(`git ${args[0]} failed: ${redactThenTruncate((r.stderr || r.stdout).trim(), 400)}`); }
  return r.stdout;
}

/** `owner/name`, `https://github.com/owner/name(.git)` or `git@github.com:owner/name.git` → `https://github.com/owner/name`. */
export function normalizeGithubRepo(input: string): string | null {
  const s = String(input || '').trim();
  const short = s.match(/^([\w.-]+)\/([\w.-]+?)(?:\.git)?$/);
  const repo = short && !s.includes(':') ? `${short[1]}/${short[2]}` : githubRepoFromUrl(s);
  if (!repo || repo.split('/').some((p) => p === '.' || p === '..')) { return null; }
  return `https://github.com/${repo}`;
}

export interface LocalRepoInfo {
  top: string;
  /** https://github.com/owner/name from origin, or null. */
  repoUrl: string | null;
  /** Current branch, or null when detached. */
  branch: string | null;
  /** The current branch's upstream branch name (without the remote), or null. */
  upstream: string | null;
  /** origin's default branch (refs/remotes/origin/HEAD), or null. */
  originHead: string | null;
  hasCommits: boolean;
}

export async function localRepoInfo(cwd: string): Promise<LocalRepoInfo | null> {
  const top = await git(cwd, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) { return null; }
  const root = top.stdout.trim();
  const url = (await git(root, ['remote', 'get-url', 'origin'])).stdout.trim();
  const repoUrl = url ? normalizeGithubRepo(url) : null;
  const hasCommits = (await git(root, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'])).code === 0;
  const b = (await git(root, ['symbolic-ref', '-q', '--short', 'HEAD'])).stdout.trim();
  let upstream: string | null = null;
  if (b) {
    const merge = (await git(root, ['config', '--get', `branch.${b}.merge`])).stdout.trim();
    const m = merge.match(/^refs\/heads\/(.+)$/);
    if (m && isSafeBranchName(m[1])) { upstream = m[1]; }
  }
  const oh = (await git(root, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'])).stdout.trim();
  const originHead = oh.startsWith('origin/') && isSafeBranchName(oh.slice(7)) ? oh.slice(7) : null;
  return { top: root, repoUrl, branch: b || null, upstream, originHead, hasCommits };
}

/** HEAD's commit sha, or ''. */
export async function localHeadSha(top: string): Promise<string> {
  const r = await git(top, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
  return r.code === 0 ? r.stdout.trim() : '';
}

/** Non-scaffold paths that differ from HEAD (tracked changes + untracked files). */
export async function dirtyPaths(top: string): Promise<string[]> {
  const out = await gitOk(top, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const parts = out.split('\0');
  const res: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p || p.length < 4) { continue; }
    const xy = p.slice(0, 2);
    if (xy[0] === 'R' || xy[0] === 'C') { i++; }
    if (xy === '!!') { continue; }
    const file = p.slice(3);
    if (!isScaffoldPath(file)) { res.push(file); }
  }
  return res;
}

/** True when some origin remote-tracking branch contains HEAD (the work is already on GitHub). */
export async function headOnOrigin(top: string): Promise<boolean> {
  const r = await git(top, ['branch', '-r', '--contains', 'HEAD', '--format=%(refname)']);
  if (r.code !== 0) { return false; }
  return r.stdout.split('\n').some((l) => l.trim().startsWith('refs/remotes/origin/') && !l.trim().endsWith('/HEAD'));
}

export interface BundleResult {
  file: string;
  ref: string;
  sha: string;
  /** A WIP commit was made for uncommitted changes. */
  wip: boolean;
}

/** Pathspecs that keep AutoDev scaffold out of the WIP commit. */
export function scaffoldExcludes(): string[] {
  return SCAFFOLD_PATHS.map((s) => `:(exclude,top,literal)${s.replace(/\/$/, '')}`);
}

/**
 * Build `<dir>/repo.bundle` holding BUNDLE_REF = HEAD plus a WIP commit of the
 * uncommitted non-scaffold changes (when any). Never writes the user's index,
 * worktree or branches; the temp ref is deleted before returning.
 */
export async function createRepoBundle(top: string, dir: string): Promise<BundleResult> {
  const head = (await gitOk(top, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  const realIndex = path.resolve(top, (await gitOk(top, ['rev-parse', '--git-path', 'index'])).trim());
  const tmpIndex = path.join(dir, 'index');
  if (fs.existsSync(realIndex)) { fs.copyFileSync(realIndex, tmpIndex); }
  fs.chmodSync(dir, 0o700);
  const env = { GIT_INDEX_FILE: tmpIndex };
  let sha = head;
  let wip = false;
  try {
    if (!fs.existsSync(tmpIndex)) { await gitOk(top, ['read-tree', head], env); }
    await gitOk(top, ['add', '-A', '--', '.', ...scaffoldExcludes()], env, 600_000);
    // A scaffold path already staged in the user's index must not ride along either.
    const staged = (await gitOk(top, ['diff', '--cached', '--name-only', '-z', head], env)).split('\0').filter(Boolean);
    const scaffold = staged.filter((p) => isScaffoldPath(p));
    if (scaffold.length) { await gitOk(top, ['reset', '-q', head, '--', ...scaffold.map((p) => `:(top,literal)${p}`)], env); }
    const tree = (await gitOk(top, ['write-tree'], env)).trim();
    const headTree = (await gitOk(top, ['rev-parse', `${head}^{tree}`])).trim();
    if (tree !== headTree) {
      const name = (await git(top, ['config', '--get', 'user.name'])).stdout.trim();
      const email = (await git(top, ['config', '--get', 'user.email'])).stdout.trim();
      const idEnv: NodeJS.ProcessEnv = {};
      if (!name) { idEnv['GIT_AUTHOR_NAME'] = DEFAULT_GIT_NAME; idEnv['GIT_COMMITTER_NAME'] = DEFAULT_GIT_NAME; }
      if (!email) { idEnv['GIT_AUTHOR_EMAIL'] = DEFAULT_GIT_EMAIL; idEnv['GIT_COMMITTER_EMAIL'] = DEFAULT_GIT_EMAIL; }
      sha = (await gitOk(top, ['commit-tree', '--no-gpg-sign', tree, '-p', head, '-m', WIP_MESSAGE], idEnv)).trim();
      wip = true;
    }
  } finally {
    try { fs.rmSync(tmpIndex, { force: true }); } catch { /* ignore */ }
  }
  const file = path.join(dir, 'repo.bundle');
  await gitOk(top, ['update-ref', '--no-deref', BUNDLE_REF, sha]);
  try {
    await gitOk(top, ['bundle', 'create', '--quiet', file, BUNDLE_REF], {}, 600_000);
  } finally {
    await git(top, ['update-ref', '-d', BUNDLE_REF]);
  }
  try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
  return { file, ref: BUNDLE_REF, sha, wip };
}
