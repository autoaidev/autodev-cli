// ---------------------------------------------------------------------------
// prFlow — the deterministic branch / commit / push / pull-request path for an
// office task that carries a git spec (pixel-office docs/REMOTE-PR-WORKFLOW.md,
// decisions D2/D3/D10/D11/D12/D16, contracts 5.1-5.4).
//
// The CLI does the git work, never the model: the model is told not to push and
// may write `.autodev/pr/PR.md` (first line = title, rest = body). The same code
// runs on an ephemeral VM and in a local office checkout.
//
// Safety rules (enforced here, not by the caller):
//   - every git/gh call is execFile with an argument array (no shell), with
//     GIT_TERMINAL_PROMPT=0 / GH_PROMPT_DISABLED=1; tokens come from git's / gh's
//     own credential stores — never argv, never logs (error text is scrubbed);
//   - `origin` must point at github.com/<spec.repo> (the raw configured URL, not
//     an insteadOf rewrite) — we never push anywhere else;
//   - never push to `base`; force only an edit-mode rebase, leased and losing no PR commit; new branches must start with
//     `autodev/`, PR edit only on an OPEN same-repo PR; one `pull --rebase` retry
//     on a non-fast-forward push, then fail;
//   - a dirty tree (non-scaffold) refuses prepare; we never stash or reset;
//   - a public repository, or one whose visibility cannot be confirmed, gets
//     no task trailer and no agent footer. A branch the caller supplied is
//     kept verbatim. When this code chooses a branch (none was supplied) the
//     name is `autodev/<12 hex>-<title-slug>`. Private repositories keep the
//     trailer and footer. `prPublicOnly` (workspace, user config, or
//     AUTODEV_PR_PUBLIC) forces the public rules.
// ---------------------------------------------------------------------------

import { execFile } from 'child_process';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { redactSecrets } from '../core/redactSecrets';
import { writeFileSecure } from '../core/secureFile';
import { FRESH_CLONE_MARKER_REL } from '../core/projectGitignore';
import { loadSettingsForRoot } from '../core/settingsLoader';
import { loadUserConfig } from '../core/userConfig';

/** Task git spec delivered by the office (contract 5.1). */
export interface GitSpec {
  mode: 'pr';
  /** `owner/name` on github.com. */
  repo: string;
  base: string;
  /** New-work branch (must start with `autodev/`); ignored in edit mode. */
  branch?: string;
  /** Set → edit mode (follow-up on that PR's head branch). */
  prNumber?: number | null;
  draft?: boolean;
  /** Push the fresh branch right after prepare (leader feature branch). */
  pushOnPrepare?: boolean;
  officeTaskUrl?: string;
  title?: string;
  /**
   * Where a NEW branch starts. `base` (default): `origin/<base>`. `head`: the
   * current HEAD — a `--remote` run whose checkout came from the user's bundled
   * local work (WIP commit). The PR still targets `base`; ignored in edit mode
   * and when the branch already exists on origin (a restarted run continues it).
   */
  startFrom?: 'base' | 'head';
}

/** The `pr` record reported in task_done metadata (contract 5.2). */
export interface PrRecord {
  url: string;
  number: number;
  repo: string;
  branch: string;
  base: string;
  state: string;
  created: boolean;
  updated: boolean;
  headSha: string;
  commits: number;
}

/**
 * `public` means "do not publish task identifiers". Only an explicit private
 * signal produces `private`; everything else stays `public`.
 */
export type RepoExposure = 'public' | 'private';

/** What prepare recorded in `.autodev/pr/state-<taskId>.json`. */
export interface PrState {
  taskId: string;
  spec: GitSpec;
  mode: 'new' | 'edit';
  branch: string;
  base: string;
  /** Commit the branch started from at prepare (new commits are counted from here; for startFrom "head" the merge-base with origin/<base>, so bundled local commits count). */
  baseSha: string;
  startedAt: string;
  prNumber?: number | null;
  /** Branch (or detached sha) checked out before prepare — restored after publish on a local checkout. */
  prevBranch?: string | null;
  /** Prepared on a deployer fresh clone (`.autodev/fresh-clone`): stays on the PR branch. */
  fresh?: boolean;
  /** Edit mode: the PR head this run last saw on origin (prepare, then each push). A rebased push is forced only with this lease. */
  leaseSha?: string;
  /** Edit mode: commits this run itself pushed to the PR head (the only ones a later rebase may replace without a matching rewrite). */
  ownShas?: string[];
  /** Tracked scaffold paths PR mode marked skip-worktree (cleared again on restore). */
  skipWorktree?: string[];
  /** Set when publish switched a local checkout back to `prevBranch`. */
  restoredTo?: string;
  /** Filled after a successful publish. */
  pr?: PrRecord;
  publishedAt?: string;
  /**
   * Visibility decided at prepare. Publish reuses a saved `public` (that
   * direction is already the safe one) and looks again when the saved value
   * is `private` or missing. `public` includes "not confirmed private".
   */
  repoExposure?: RepoExposure;
}

export interface PublishResult { pr?: PrRecord; prError?: string }

export class PrFlowError extends Error {
  constructor(message: string) { super(message); this.name = 'PrFlowError'; }
}

export interface PrFlowOptions {
  log?: (msg: string) => void;
  /** Override the gh binary (tests); default env AUTODEV_GH_BIN, else `gh`. */
  ghBin?: string;
  /** Per git/gh call timeout (default 120s). */
  timeoutMs?: number;
}

// ── constants ───────────────────────────────────────────────────────────────

export const PR_DIR = path.join('.autodev', 'pr');
export const PR_MD = path.join(PR_DIR, 'PR.md');
export const SPECS_FILE = path.join(PR_DIR, 'specs.json');
export const FRESH_CLONE_MARKER = path.join(...FRESH_CLONE_MARKER_REL.split('/'));
export const NEW_BRANCH_PREFIX = 'autodev/';
export const DEFAULT_GIT_NAME = 'AutoDev Agent';
export const DEFAULT_GIT_EMAIL = 'autodev-agent@users.noreply.github.com';
const BODY_MAX = 4000;
const TITLE_MAX = 240;
const SPECS_MAX = 200;

/**
 * Paths AutoDev itself writes into a workspace. Changes to them are never part
 * of a PR: untracked → `.git/info/exclude`, tracked → `update-index
 * --skip-worktree`. A superset of the contract's `.autodev/`, `TODO.md`,
 * `DONE.md`: the profile builder rewrites AGENTS.md / CLAUDE.md /
 * .github/copilot-instructions.md and the agent anchors (SOUL/JOURNAL/CONTRACTS)
 * every loop start, and the provider config files / folders carry local
 * settings (sometimes keys) that must never leak into a PR.
 */
export const SCAFFOLD_PATHS: readonly string[] = [
  '.autodev/', 'TODO.md', 'DONE.md',
  'SOUL.md', 'JOURNAL.md', 'CONTRACTS.md', 'AGENTS.md', 'CLAUDE.md', 'GROK.md',
  '.autodev-journal/', '.claude/', '.grok/', '.mcp.json', 'opencode.json', '.opencode.json',
  '.github/copilot-instructions.md', '.copilot-instructions.md', '.vscode/mcp.json', '.openai.json',
  // Written AFTER prepare by the opencode dispatcher (live hook events), so it
  // must be a scaffold pattern, not just baseline dirt (seen in the first E2E).
  '.opencode/plugins/autodev-hooks.ts',
  // Copilot CLI hooks + MCP servers, written per workspace by the dispatcher
  // (VM paths and task ids). A remote run committed one into a site PR.
  '.github/copilot/settings.json', '.github/copilot/settings.local.json',
];

// ── validation ──────────────────────────────────────────────────────────────

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

/** Conservative ref-name check (git check-ref-format --branch runs at prepare too). */
export function isSafeBranchName(name: string): boolean {
  if (typeof name !== 'string' || !name || name.length > 200) { return false; }
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) { return false; }
  if (!/^[A-Za-z0-9._/-]+$/.test(name)) { return false; }
  if (name.includes('..') || name.includes('//') || name.includes('/.') || name === '@' || name === 'HEAD') { return false; }
  return true;
}

/** Validate an office `metadata.git` object strictly. Throws PrFlowError. */
export function validateGitSpec(raw: unknown): GitSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { throw new PrFlowError('git spec must be an object'); }
  const o = raw as Record<string, unknown>;
  if (o['mode'] !== undefined && o['mode'] !== 'pr') { throw new PrFlowError(`unsupported git mode "${String(o['mode'])}"`); }
  const repo = typeof o['repo'] === 'string' ? o['repo'].trim().replace(/\.git$/, '') : '';
  if (!REPO_RE.test(repo) || repo.split('/').some((p) => p === '.' || p === '..')) { throw new PrFlowError(`invalid repo "${repo}" (expected owner/name)`); }
  const base = typeof o['base'] === 'string' ? o['base'].trim() : '';
  if (!isSafeBranchName(base)) { throw new PrFlowError(`invalid base branch "${base}"`); }
  let prNumber: number | null = null;
  if (o['prNumber'] !== undefined && o['prNumber'] !== null && o['prNumber'] !== '') {
    const n = Number(o['prNumber']);
    if (!Number.isInteger(n) || n <= 0) { throw new PrFlowError(`invalid prNumber "${String(o['prNumber'])}"`); }
    prNumber = n;
  }
  const spec: GitSpec = { mode: 'pr', repo, base, prNumber };
  if (prNumber === null && o['branch'] !== undefined && o['branch'] !== null && o['branch'] !== '') {
    const b = typeof o['branch'] === 'string' ? o['branch'].trim() : '';
    if (!isSafeBranchName(b)) { throw new PrFlowError(`invalid branch "${b}"`); }
    if (!b.startsWith(NEW_BRANCH_PREFIX)) { throw new PrFlowError(`new branches must start with "${NEW_BRANCH_PREFIX}" (got "${b}")`); }
    if (b === base) { throw new PrFlowError('branch must differ from base'); }
    spec.branch = b;
  }
  if (o['draft'] !== undefined) { spec.draft = o['draft'] === true; }
  if (o['pushOnPrepare'] !== undefined) { spec.pushOnPrepare = o['pushOnPrepare'] === true; }
  if (typeof o['officeTaskUrl'] === 'string' && /^https?:\/\/\S+$/.test(o['officeTaskUrl'])) { spec.officeTaskUrl = o['officeTaskUrl'].slice(0, 500); }
  if (typeof o['title'] === 'string' && o['title'].trim()) { spec.title = o['title'].replace(/[\r\n]+/g, ' ').trim().slice(0, TITLE_MAX); }
  if (o['startFrom'] !== undefined && o['startFrom'] !== null && o['startFrom'] !== '') {
    if (o['startFrom'] !== 'base' && o['startFrom'] !== 'head') { throw new PrFlowError(`invalid startFrom "${String(o['startFrom'])}" (expected base or head)`); }
    if (prNumber === null) { spec.startFrom = o['startFrom']; }
  }
  return spec;
}

/** Non-throwing validateGitSpec. */
export function parseGitSpec(raw: unknown): { spec?: GitSpec; error?: string } {
  try { return { spec: validateGitSpec(raw) }; } catch (e) { return { error: (e as Error).message }; }
}

function titleSlug(title: string, max = 40): string {
  return String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/g, '');
}

/** Task id as it would appear in {@link defaultBranchName}. */
function taskIdToken(taskId: string): string {
  return String(taskId || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

/** Ids to look for: the branch-safe form, and the raw id when it uses `_` or `.`. */
function idNeedles(taskId: string): string[] {
  const norm = taskIdToken(taskId);
  const raw = String(taskId || '').toLowerCase().trim().slice(0, 80);
  const out: string[] = [];
  for (const id of [norm, raw]) {
    if (id.length >= 2 && !out.includes(id)) { out.push(id); }
  }
  return out;
}

/** True when `text` contains the task id as its own token (not inside a longer word). */
function containsIdToken(text: string, taskId: string): boolean {
  const hay = String(text || '');
  for (const id of idNeedles(taskId)) {
    const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|[^a-z0-9])${esc}(?![a-z0-9])`, 'i').test(hay)) { return true; }
  }
  return false;
}

/** `autodev/<taskId>-<slug≤40>` (private repos; the caller normally sends its own name). */
export function defaultBranchName(taskId: string, title: string): string {
  const slug = titleSlug(title);
  const id = taskIdToken(taskId) || 'task';
  return `${NEW_BRANCH_PREFIX}${id}${slug ? `-${slug}` : ''}`;
}

/**
 * Name chosen when the caller did not supply a branch: `autodev/<12 hex>-<title slug>`.
 * The suffix is random (not derived from a task id). A task id is removed from the title slug.
 */
export function publicBranchName(title: string, taskId = ''): string {
  const banned = taskIdToken(taskId);
  let slug = titleSlug(title);
  if (containsIdToken(slug, taskId)) {
    const esc = banned.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    slug = slug.replace(new RegExp(`(?:^|-)${esc}(?=-|$)`, 'ig'), '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '');
  }
  let tail = randomBytes(6).toString('hex');
  for (let i = 0; i < 6 && banned.length >= 4 && banned.length <= tail.length && tail.includes(banned); i++) {
    tail = randomBytes(6).toString('hex');
  }
  let name = `${NEW_BRANCH_PREFIX}${tail}${slug ? `-${slug}` : ''}`;
  if (name.length > 200) { name = name.slice(0, 200).replace(/[./-]+$/g, ''); }
  return name;
}

/**
 * A supplied branch leaks when it has an extra path segment (the usual
 * `<prefix>/<slug>/<id>-<title>` shape) or it contains the task id as its own
 * token. A single segment such as `autodev/fix-login` does not.
 */
export function branchLeaksIdentity(branch: string, taskId: string): boolean {
  if (!branch.startsWith(NEW_BRANCH_PREFIX)) { return true; }
  const rest = branch.slice(NEW_BRANCH_PREFIX.length);
  if (rest.includes('/')) { return true; }
  return containsIdToken(rest, taskId);
}

/** Parse a github.com remote URL → `owner/name` (lowercased), or null. */
export function githubRepoFromUrl(url: string): string | null {
  const u = String(url || '').trim();
  const m = u.match(/^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com(?::\d+)?\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

function urlTokenRe(): RegExp {
  // Backticks and quotes close a markdown code span or a quoted URL. Leaving
  // them out of the match keeps the closer when the URL itself is replaced.
  // `)` / `]` stay inside the match (they occur in real paths) and peelTrail
  // puts a trailing one back.
  // A markdown link `[text](url)` ends its text at `](`: stop there too.
  return /(?:https?|wss?):\/\/(?:(?!(?:https?|wss?):\/\/|\]\()[^\s<>"'`])+/gi;
}

function peelTrail(raw: string): { url: string; trail: string } {
  let url = raw;
  let trail = '';
  while (url.length > 0 && /[)\]}"'`.,;:!?*_~]$/.test(url)) {
    trail = url.slice(-1) + trail;
    url = url.slice(0, -1);
  }
  return { url, trail };
}

/** Hostname of a URL token. A slash inside userinfo makes `new URL` throw; recover the host after the last `@`. */
function hostnameOfUrl(url: string): string {
  try { return new URL(url).hostname.toLowerCase(); } catch { /* loose parse */ }
  let rest = url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const at = rest.lastIndexOf('@');
  if (at >= 0) { rest = rest.slice(at + 1); }
  const cut = rest.search(/[/?#]/);
  let host = (cut === -1 ? rest : rest.slice(0, cut)).replace(/:\d+$/, '');
  if (host.startsWith('[') && host.endsWith(']')) { host = host.slice(1, -1); }
  host = host.toLowerCase();
  if (!host || !/^[a-z0-9.-]+$/.test(host)) { return ''; }
  return host;
}

/** Replace `scheme://user:password@host` with `scheme://***@host`. Valid URLs use the parser so an `@` in the path is left alone. */
function maskUrlUserinfo(text: string): string {
  return text.replace(urlTokenRe(), (raw) => {
    const { url, trail } = peelTrail(raw);
    try {
      const u = new URL(url);
      if (!u.username && !u.password) { return raw; }
      const pathAndMore = `${u.pathname}${u.search}${u.hash}`;
      const tail = pathAndMore === '/' && !/[/?#]$/.test(url) ? '' : pathAndMore;
      return `${u.protocol}//***@${u.host}${tail}${trail}`;
    } catch { /* not a URL the parser accepts */ }
    const m = url.match(/^([a-z][a-z0-9+.-]*:\/\/)([\s\S]+)$/i);
    if (!m) { return raw; }
    const at = m[2].lastIndexOf('@');
    if (at <= 0) { return raw; }
    const after = m[2].slice(at + 1);
    const host = hostnameOfUrl(`${m[1]}${after}`);
    if (!host || !host.includes('.')) { return raw; }
    return `${m[1]}***@${after}${trail}`;
  });
}

/** Strip credentials from URLs and redact secrets from text that may reach logs or a pull request. */
export function scrub(text: string, officeHosts?: readonly string[]): string {
  // Userinfo is masked first so a later host match still sees `https://***@host/...`.
  const base = redactSecrets(maskUrlUserinfo(String(text ?? '')));
  return officeHosts?.length ? stripOfficeHostUrls(base, officeHosts) : base;
}

function officeHostSet(hosts: readonly string[]): Set<string> {
  const set = new Set<string>();
  for (const h of hosts) {
    const host = h.toLowerCase().replace(/\.$/, '');
    if (host && !GITHUB_HOSTS.has(host)) { set.add(host); }
  }
  return set;
}

/** Exact host, or a subdomain of one (`api.example` matches `example`). */
function hostIsOffice(host: string, set: Set<string>): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (!h) { return false; }
  if (set.has(h)) { return true; }
  for (const office of set) {
    if (office && h.endsWith(`.${office}`)) { return true; }
  }
  return false;
}

/** Drop http(s) and ws(s) URLs whose hostname is a configured office host or a subdomain of one. */
function stripOfficeHostUrls(text: string, hosts: readonly string[]): string {
  const set = officeHostSet(hosts);
  if (!set.size) { return text; }
  const withoutScheme = text.replace(urlTokenRe(), (raw) => {
    const { url, trail } = peelTrail(raw);
    const host = hostnameOfUrl(url);
    if (!host || !hostIsOffice(host, set)) { return raw; }
    return '[redacted]' + trail;
  });
  return stripSchemeLessOfficeLinks(withoutScheme, set);
}

/**
 * `host/path` and `//host/path` with no scheme. A bare hostname (no path or
 * query) is left alone so a mention of the host in prose stays.
 */
function stripSchemeLessOfficeLinks(text: string, set: Set<string>): string {
  const hosts = [...set].sort((a, b) => b.length - a.length);
  if (!hosts.length) { return text; }
  const alt = hosts.map((h) => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const re = new RegExp(
    `(^|[\\s(\\[<'"\`=*_~])((?://)?(?:[^\\s@/<>'"\`]+@)?(?:[a-z0-9-]+\\.)*(?:${alt}))(?::\\d+)?([/?](?:(?!\\]\\()[^\\s])*)`,
    'gi',
  );
  return text.replace(re, (full, pre: string, hostpart: string, tail: string) => {
    let host = hostpart.startsWith('//') ? hostpart.slice(2) : hostpart;
    const at = host.lastIndexOf('@');
    if (at >= 0) { host = host.slice(at + 1); }
    if (!hostIsOffice(host, set)) { return full; }
    const peeled = peelTrail(tail);
    if (!peeled.url.startsWith('/') && !peeled.url.startsWith('?')) { return full; }
    return `${pre}[redacted]${peeled.trail}`;
  });
}

const GITHUB_HOSTS = new Set(['github.com', 'www.github.com', 'gist.github.com']);

function hostnameOf(raw: string | undefined): string {
  const s = String(raw || '').trim();
  if (!s) { return ''; }
  try {
    const u = new URL(s);
    if (!/^(https?|wss?):$/.test(u.protocol)) { return ''; }
    return u.hostname.toLowerCase();
  } catch { return ''; }
}

/**
 * Hosts whose URLs must not appear in a public pull request: the workspace
 * binding, the user login URL, and this task's own link. GitHub hosts are
 * never treated as one of these — stripping them would eat ordinary PR links.
 */
export function officeHostsFor(cwd: string, officeTaskUrl?: string): string[] {
  const out = new Set<string>();
  const add = (raw: string | undefined): void => {
    const host = hostnameOf(raw);
    if (!host || GITHUB_HOSTS.has(host)) { return; }
    out.add(host);
  };
  try {
    const settings = loadSettingsForRoot(cwd);
    add(settings.serverBaseUrl);
    add(settings.wsUrl);
  } catch { /* unreadable settings */ }
  try { add(loadUserConfig().baseUrl); } catch { /* no user config */ }
  add(officeTaskUrl);
  return [...out];
}

const PR_PUBLIC_ENV = 'AUTODEV_PR_PUBLIC';

/**
 * True when public-repository rules are forced for every target.
 * Precedence: `AUTODEV_PR_PUBLIC`, then the user config (`autodev config set --user prPublicOnly`),
 * then the workspace setting.
 */
export function prPublicOnlyEnabled(cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const v = String(env[PR_PUBLIC_ENV] ?? '').trim().toLowerCase();
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') { return true; }
  try { if (loadUserConfig().prPublicOnly === true) { return true; } } catch { /* unreadable user config */ }
  try { return loadSettingsForRoot(cwd).prPublicOnly === true; } catch { return false; }
}

/** Commit-message text with office links and `Office-Task` lines removed. */
export function scrubCommitMessage(message: string, officeHosts?: readonly string[]): string {
  const stripped = scrub(message, officeHosts).replace(/^[ \t]*Office-Task:[^\n]*(?:\n|$)/gim, '');
  const norm = normalizeCommitMessage(stripped);
  return norm.trim() ? norm : 'AutoDev changes\n';
}

function normalizeCommitMessage(message: string): string {
  return message.replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\s+$/, '') + '\n';
}

function commitMessageChanged(message: string, officeHosts?: readonly string[]): boolean {
  return normalizeCommitMessage(scrub(message, officeHosts).replace(/^[ \t]*Office-Task:[^\n]*(?:\n|$)/gim, '')) !== normalizeCommitMessage(message);
}

/**
 * Text for a commit made on a public PR branch (the verify-gate auto-commit
 * included). Unchanged when this task is not being published under the public rules.
 */
export function publicCommitMessage(cwd: string, taskId: string | undefined, message: string): string {
  if (!prPublicOnlyEnabled(cwd)) {
    const saved = taskId ? loadPrState(cwd, taskId)?.repoExposure : undefined;
    if (saved !== 'public') { return message; }
  }
  const spec = taskId ? loadPrState(cwd, taskId)?.spec : undefined;
  return scrubCommitMessage(message, officeHostsFor(cwd, spec?.officeTaskUrl));
}

/**
 * Fail safe. Private only when the payload says so.
 * `visibility` of `public` or `internal` is public even when `private` is true —
 * GitHub sets that flag on internal repositories, which a whole enterprise can
 * read. A failed lookup or an empty body is public.
 */
export function repoExposureFrom(payloadText: string, ok: boolean): RepoExposure {
  if (!ok || !explicitPrivate(payloadText)) { return 'public'; }
  return 'private';
}

function explicitPrivate(payloadText: string): boolean {
  const text = String(payloadText || '').trim();
  if (!text) { return false; }
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const o = JSON.parse(text) as Record<string, unknown>;
      if (!o || typeof o !== 'object' || Array.isArray(o)) { return false; }
      const vis = typeof o['visibility'] === 'string' ? o['visibility'].toLowerCase() : '';
      if (vis === 'public' || vis === 'internal') { return false; }
      if (vis === 'private') { return true; }
      return o['private'] === true;
    } catch { return false; }
  }
  const bare = text.replace(/^"+|"+$/g, '').trim().toLowerCase();
  return bare === 'private' || bare === 'true';
}

// ── process helpers ─────────────────────────────────────────────────────────

interface RunResult { stdout: string; stderr: string; code: number }

function run(bin: string, args: string[], cwd: string, timeoutMs: number, extraEnv?: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1',
      GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true',
      ...extraEnv,
    };
    delete env['ELECTRON_RUN_AS_NODE'];
    execFile(bin, args, { cwd, env, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { code?: number | string }) | null;
      let code = 0;
      if (e) { code = typeof e.code === 'number' ? e.code : 127; if (e.code === 'ENOENT') { stderr = `${bin}: command not found`; } }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), code });
    });
  });
}

class Ctx {
  readonly log: (m: string) => void;
  readonly gh: string;
  readonly timeoutMs: number;
  /** Explicit https URL of the spec repo — every fetch / push goes here, never via `origin` config. */
  remote = '';
  /** Visibility for this call. Prepare stores it; publish reuses a saved `public`. */
  exposure: RepoExposure | undefined;
  constructor(readonly cwd: string, opts: PrFlowOptions = {}) {
    this.log = opts.log ?? (() => {});
    this.gh = opts.ghBin || process.env['AUTODEV_GH_BIN'] || 'gh';
    this.timeoutMs = opts.timeoutMs ?? 120_000;
  }
  git(args: string[], extraEnv?: NodeJS.ProcessEnv): Promise<RunResult> { return run('git', args, this.cwd, this.timeoutMs, extraEnv); }
  async gitOk(args: string[], what: string): Promise<string> {
    const r = await this.git(args);
    if (r.code !== 0) { throw new PrFlowError(`${what} failed: ${scrub((r.stderr || r.stdout).trim()).slice(0, 600)}`); }
    return r.stdout;
  }
  ghRun(args: string[]): Promise<RunResult> { return run(this.gh, args, this.cwd, this.timeoutMs); }
  async ghOk(args: string[], what: string): Promise<string> {
    const r = await this.ghRun(args);
    if (r.code !== 0) { throw new PrFlowError(`${what} failed: ${scrub((r.stderr || r.stdout).trim()).slice(0, 600)}`); }
    return r.stdout;
  }
}

function tmpFile(content: string): { file: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-pr-'));
  const file = path.join(dir, 'body.md');
  writeFileSecure(file, content);
  return { file, cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } } };
}

// ── persisted state ─────────────────────────────────────────────────────────

function safeTaskId(taskId: string): string { return String(taskId || 'manual').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'manual'; }

export function prStatePath(root: string, taskId: string): string { return path.join(root, PR_DIR, `state-${safeTaskId(taskId)}.json`); }

export function loadPrState(root: string, taskId: string): PrState | null {
  try { return JSON.parse(fs.readFileSync(prStatePath(root, taskId), 'utf8')) as PrState; } catch { return null; }
}

export function savePrState(root: string, st: PrState): void {
  fs.mkdirSync(path.join(root, PR_DIR), { recursive: true });
  writeFileSecure(prStatePath(root, st.taskId), JSON.stringify(st, null, 2) + '\n');
}

/** A persisted per-task entry: a validated spec, or the reason the office spec was rejected. */
export type StoredGitSpec = GitSpec | { invalid: string };

function readSpecs(root: string): Record<string, StoredGitSpec> {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(root, SPECS_FILE), 'utf8'));
    return o && typeof o === 'object' && !Array.isArray(o) ? o as Record<string, StoredGitSpec> : {};
  } catch { return {}; }
}

/**
 * Persist a task's git spec (keyed by the TODO task id) — survives restarts.
 * `{invalid}` records an office spec that failed validation: the loop then fails
 * that task with `prError` instead of running it outside PR mode.
 */
export function saveTaskGitSpec(root: string, taskId: string, spec: StoredGitSpec): void {
  const all = readSpecs(root);
  delete all[taskId];
  all[taskId] = spec;
  const keys = Object.keys(all);
  for (const k of keys.slice(0, Math.max(0, keys.length - SPECS_MAX))) { delete all[k]; }
  fs.mkdirSync(path.join(root, PR_DIR), { recursive: true });
  writeFileSecure(path.join(root, SPECS_FILE), JSON.stringify(all, null, 2) + '\n');
}

/** The task's persisted git entry: `{spec}`, `{error}` (rejected / corrupt), or null (not a PR task). */
export function loadTaskGitEntry(root: string, taskId: string | undefined): { spec?: GitSpec; error?: string } | null {
  if (!taskId) { return null; }
  const s = readSpecs(root)[taskId];
  if (!s) { return null; }
  if (typeof (s as { invalid?: unknown }).invalid === 'string') { return { error: `invalid git spec: ${(s as { invalid: string }).invalid}` }; }
  const p = parseGitSpec(s);
  return p.spec ? { spec: p.spec } : { error: `invalid git spec: ${p.error}` };
}

export function loadTaskGitSpec(root: string, taskId: string | undefined): GitSpec | null {
  return loadTaskGitEntry(root, taskId)?.spec ?? null;
}

export function removeTaskGitSpec(root: string, taskId: string): void {
  const all = readSpecs(root);
  if (!(taskId in all)) { return; }
  delete all[taskId];
  try { writeFileSecure(path.join(root, SPECS_FILE), JSON.stringify(all, null, 2) + '\n'); } catch { /* best effort */ }
}

// ── scaffold / dirty-tree handling (D10) ────────────────────────────────────

interface StatusEntry { xy: string; path: string }

async function statusEntries(c: Ctx): Promise<StatusEntry[]> {
  const out = await c.gitOk(['status', '--porcelain=v1', '-z', '--untracked-files=normal'], 'git status');
  const parts = out.split('\0');
  const res: StatusEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p || p.length < 4) { continue; }
    const xy = p.slice(0, 2);
    res.push({ xy, path: p.slice(3) });
    if (xy[0] === 'R' || xy[0] === 'C') { i++; } // rename/copy: next entry is the source path
  }
  return res;
}

export function isScaffoldPath(p: string, extra: readonly string[] = []): boolean {
  const n = p.replace(/\\/g, '/').replace(/^\.\//, '');
  for (const s of [...SCAFFOLD_PATHS, ...extra]) {
    if (s.endsWith('/')) { if (n === s.slice(0, -1) || n.startsWith(s)) { return true; } }
    else if (n === s) { return true; }
  }
  return false;
}

async function appendExclude(c: Ctx, patterns: string[]): Promise<void> {
  if (!patterns.length) { return; }
  const rel = (await c.gitOk(['rev-parse', '--git-path', 'info/exclude'], 'git rev-parse')).trim();
  const file = path.resolve(c.cwd, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let cur = '';
  try { cur = fs.readFileSync(file, 'utf8'); } catch { /* new */ }
  const have = new Set(cur.split(/\r?\n/).map((l) => l.trim()));
  const add = patterns.filter((p) => !have.has(p));
  if (!add.length) { return; }
  const head = cur && !cur.endsWith('\n') ? '\n' : '';
  fs.appendFileSync(file, `${head}${cur.includes('# autodev scaffold') ? '' : '# autodev scaffold (never committed by PR mode)\n'}${add.join('\n')}\n`);
}

/** Root-anchored, glob-escaped exclude pattern for a repo-relative path. */
function excludePattern(p: string): string {
  return '/' + p.replace(/\\/g, '/').replace(/^\/+/, '').replace(/([*?[\]!#\\])/g, '\\$1');
}

/**
 * Make scaffold changes invisible to `git add -A`: untracked → info/exclude,
 * tracked & changed → skip-worktree (a staged scaffold change is unstaged
 * first, content untouched). `all` treats every dirty path as scaffold (the
 * fresh-clone marker). Returns the non-scaffold dirty paths.
 */
async function hideScaffold(c: Ctx, all: boolean): Promise<{ dirty: string[]; skipped: string[] }> {
  const entries = await statusEntries(c);
  const exclude = SCAFFOLD_PATHS.map((s) => excludePattern(s));
  const skip: string[] = [];
  const unstage: string[] = [];
  const dirty: string[] = [];
  for (const e of entries) {
    if (e.xy === '!!') { continue; }
    let scaffold = all || isScaffoldPath(e.path);
    if (!scaffold && e.xy === '??' && e.path.endsWith('/')) {
      // A collapsed untracked directory (e.g. `.github/` holding only the
      // generated copilot-instructions.md): scaffold iff every file in it is.
      const inner = (await c.git(['ls-files', '-z', '--others', '--exclude-standard', '--', e.path])).stdout.split('\0').filter(Boolean);
      if (inner.length && inner.every((f) => isScaffoldPath(f))) {
        for (const f of inner) { exclude.push(excludePattern(f)); }
        continue;
      }
    }
    if (!scaffold) { dirty.push(e.path); continue; }
    if (e.xy === '??') { exclude.push(excludePattern(e.path)); continue; }
    if (e.xy[0] === 'A') { unstage.push(e.path); exclude.push(excludePattern(e.path)); continue; } // newly added → back to untracked + excluded
    if (e.xy[0] !== ' ' ) { unstage.push(e.path); }
    skip.push(e.path);
  }
  await appendExclude(c, exclude);
  if (unstage.length) { await c.gitOk(['reset', '-q', '--', ...unstage], 'git reset (unstage scaffold)'); }
  // A path deleted from the index by the unstage is now untracked; skip-worktree only applies to index entries.
  const tracked = skip.length ? (await c.git(['ls-files', '-z', '--', ...skip])).stdout.split('\0').filter(Boolean) : [];
  if (tracked.length) { await c.gitOk(['update-index', '--skip-worktree', '--', ...tracked], 'git update-index --skip-worktree'); }
  return { dirty, skipped: tracked };
}

function dirtyError(dirty: string[]): PrFlowError {
  return new PrFlowError(`working tree has uncommitted changes (${dirty.slice(0, 5).join(', ')}${dirty.length > 5 ? ', …' : ''}) — commit or discard them first; PR mode never stashes or resets your work`);
}

// ── repo checks ─────────────────────────────────────────────────────────────

async function assertRepoAndOrigin(c: Ctx, spec: GitSpec): Promise<void> {
  const top = await c.git(['rev-parse', '--show-toplevel']);
  if (top.code !== 0) { throw new PrFlowError(`${c.cwd} is not a git repository`); }
  // The RAW configured URL (not `remote get-url`, which applies insteadOf rewrites).
  const url = (await c.git(['config', '--get', 'remote.origin.url'])).stdout.trim();
  if (!url) { throw new PrFlowError('this repository has no "origin" remote'); }
  const got = githubRepoFromUrl(url);
  if (!got) { throw new PrFlowError(`origin is not a github.com repository (${scrub(url)}) — refusing to push`); }
  if (got !== spec.repo.toLowerCase()) { throw new PrFlowError(`origin points at ${got}, not ${spec.repo} — refusing to push to a different repository`); }
  // Every fetch / push targets this explicit URL (never `origin`, whose url /
  // pushurl the agent could edit between prepare and publish). A url.*.insteadOf
  // / pushInsteadOf rewrite of it is only honoured from the global / system
  // config; one in the repository's own config (writable from the workspace) refuses.
  const target = `https://github.com/${spec.repo}.git`;
  const rw = await c.git(['config', '--show-scope', '--includes', '--get-regexp', '^url\\..*\\.(insteadof|pushinsteadof)$']);
  for (const line of rw.stdout.split('\n')) {
    const m = line.match(/^(\S+)\t(\S+) (.*)$/);
    if (!m) { continue; }
    const [, scope, , from] = m;
    if (scope === 'global' || scope === 'system') { continue; }
    if (from && target.toLowerCase().startsWith(from.trim().toLowerCase())) {
      throw new PrFlowError(`the repository config rewrites ${scrub(from.trim())} (url.*.insteadOf / pushInsteadOf, ${scope} scope) — refusing to push`);
    }
  }
  c.remote = target;
}

async function ensureIdentity(c: Ctx): Promise<void> {
  const name = (await c.git(['config', '--get', 'user.name'])).stdout.trim();
  const email = (await c.git(['config', '--get', 'user.email'])).stdout.trim();
  if (!name) { await c.gitOk(['config', '--local', 'user.name', DEFAULT_GIT_NAME], 'git config user.name'); }
  if (!email) { await c.gitOk(['config', '--local', 'user.email', DEFAULT_GIT_EMAIL], 'git config user.email'); }
}

async function checkRefFormat(c: Ctx, name: string): Promise<void> {
  if (!isSafeBranchName(name)) { throw new PrFlowError(`invalid branch name "${name}"`); }
  const r = await c.git(['check-ref-format', '--branch', name]);
  if (r.code !== 0) { throw new PrFlowError(`invalid branch name "${name}"`); }
}

async function currentBranch(c: Ctx): Promise<string> {
  return (await c.gitOk(['rev-parse', '--abbrev-ref', 'HEAD'], 'git rev-parse')).trim();
}

async function fetchBranch(c: Ctx, name: string): Promise<boolean> {
  const r = await c.git(['fetch', '--quiet', '--no-tags', c.remote, `+refs/heads/${name}:refs/remotes/origin/${name}`]);
  return r.code === 0;
}

async function remoteHas(c: Ctx, name: string): Promise<boolean> {
  const r = await c.git(['ls-remote', '--heads', c.remote, `refs/heads/${name}`]);
  if (r.code !== 0) { throw new PrFlowError(`git ls-remote failed: ${scrub(r.stderr.trim()).slice(0, 400)}`); }
  return r.stdout.trim().length > 0;
}

async function localHas(c: Ctx, name: string): Promise<boolean> {
  return (await c.git(['show-ref', '--verify', '--quiet', `refs/heads/${name}`])).code === 0;
}

/**
 * A tracked scaffold file the CLI edited (e.g. `.gitignore` with its credential
 * entries) is skip-worktree. If the target commit changes that file too, git
 * refuses the checkout ("local changes would be overwritten"). Park the CLI's
 * edit (restore the file to HEAD) before the checkout; restoreScaffoldEdits
 * puts it back afterwards.
 */
type ParkedEdit = { file: string; content: string; added: string[]; ignoreFile: boolean };

// Only the root .gitignore: its patterns keep their meaning in .git/info/exclude.
const isIgnoreFile = (file: string): boolean => file === '.gitignore';
const splitLines = (t: string): string[] => t.split('\n').map((l) => l.replace(/\r$/, ''));

async function parkScaffoldEdits(c: Ctx, scaffold: readonly string[], targets: readonly string[], parked: ParkedEdit[]): Promise<void> {
  for (const file of scaffold) {
    let differs = false;
    for (const t of targets) {
      if ((await c.git(['diff', '--quiet', 'HEAD', t, '--', file])).code !== 0) { differs = true; break; }
    }
    if (!differs) { continue; }
    const abs = path.join(c.cwd, file);
    let content: string;
    try { content = fs.readFileSync(abs, 'utf8'); } catch { continue; }
    const headVer = await c.git(['show', `HEAD:${file}`]);
    const headLines = new Set(headVer.code === 0 ? splitLines(headVer.stdout) : []);
    const added = splitLines(content).filter((l) => l.trim() !== '' && !headLines.has(l));
    parked.push({ file, content, added, ignoreFile: isIgnoreFile(file) });
    await c.gitOk(['update-index', '--no-skip-worktree', '--', file], 'git update-index --no-skip-worktree');
    await c.gitOk(['checkout', '--quiet', 'HEAD', '--', file], `git checkout HEAD -- ${file}`);
  }
}

/**
 * Put the CLI's edits back after a checkout. An ignore file gets the CLI's
 * added lines appended to the target's version. Any other scaffold file gets
 * the CLI's full saved copy back (line-merging a TODO.md would misplace tasks).
 * Both stay skip-worktree, so PR mode never commits them. When the target does
 * not track the file, nothing is recreated: an ignore file's lines go to
 * .git/info/exclude and other content is written back only as untracked
 * scaffold (already excluded).
 */
async function restoreScaffoldEdits(c: Ctx, parked: readonly ParkedEdit[]): Promise<void> {
  for (const p of parked) {
    try {
      const abs = path.join(c.cwd, p.file);
      const tracked = (await c.git(['ls-files', '--error-unmatch', '--', p.file])).code === 0;
      if (!tracked) {
        if (p.ignoreFile) { await appendExclude(c, p.added); }
        else { await appendExclude(c, [excludePattern(p.file)]); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, p.content); }
        continue;
      }
      let next: string;
      if (p.ignoreFile) {
        let cur = '';
        try { cur = fs.readFileSync(abs, 'utf8'); } catch { cur = ''; }
        const have = new Set(splitLines(cur));
        const missing = p.added.filter((l) => !have.has(l));
        if (!missing.length) { continue; }
        next = (cur && !cur.endsWith('\n') ? cur + '\n' : cur) + missing.join('\n') + '\n';
      } else {
        next = p.content;
      }
      fs.writeFileSync(abs, next);
      await c.gitOk(['update-index', '--skip-worktree', '--', p.file], 'git update-index --skip-worktree');
    } catch (e) {
      c.log(`⚠ could not restore the CLI's edit to ${p.file}: ${scrub(String((e as Error)?.message ?? e)).slice(0, 200)}`);
    }
  }
}

async function checkoutBranch(c: Ctx, branch: string, from: string, remoteExists: boolean, scaffold: readonly string[] = []): Promise<void> {
  const targets = (await localHas(c, branch))
    ? [branch, ...(remoteExists ? [`refs/remotes/origin/${branch}`] : [])]
    : [from];
  const parked: ParkedEdit[] = [];
  try {
    if (scaffold.length) { await parkScaffoldEdits(c, scaffold, targets, parked); }
    await checkoutBranchRaw(c, branch, from, remoteExists);
  } finally {
    await restoreScaffoldEdits(c, parked);
  }
}

/** Check out `branch`: keep an existing local branch (fast-forward to origin), else create it from `from`. */
async function checkoutBranchRaw(c: Ctx, branch: string, from: string, remoteExists: boolean): Promise<void> {
  if (await localHas(c, branch)) {
    await c.gitOk(['checkout', '--quiet', branch, '--'], `git checkout ${branch}`);
    if (remoteExists) {
      const ff = await c.git(['merge', '--ff-only', '--quiet', `refs/remotes/origin/${branch}`]);
      if (ff.code !== 0) { c.log(`⚠ local ${branch} could not fast-forward to origin — working from the local head`); }
    }
    return;
  }
  await c.gitOk(['checkout', '--quiet', '-B', branch, from, '--'], `git checkout -B ${branch}`);
}

interface PrView { number: number; url: string; state: string; headRefName?: string; baseRefName?: string; isCrossRepository?: boolean; headRefOid?: string }

function parseJson<T>(s: string, what: string): T {
  try { return JSON.parse(s) as T; } catch { throw new PrFlowError(`${what}: unexpected output from gh`); }
}

/**
 * Visibility for this task. The force-public switch wins. Prepare reuses a
 * saved value. Publish reuses a saved `public` and asks again otherwise
 * (a repo that became public between prepare and publish must not keep the
 * trailer). Any failed lookup is public.
 */
async function resolveRepoExposure(c: Ctx, spec: GitSpec, prior: PrState | null, when: 'prepare' | 'publish'): Promise<RepoExposure> {
  if (prPublicOnlyEnabled(c.cwd)) { c.exposure = 'public'; return 'public'; }
  if (c.exposure === 'public') { return 'public'; }
  const saved = c.exposure ?? prior?.repoExposure;
  const known = saved === 'public' || saved === 'private' ? saved : undefined;
  if (known === 'public' || (when === 'prepare' && known)) {
    c.exposure = known;
    return known;
  }
  const decided = await queryGithubExposure(c, spec);
  c.exposure = decided;
  return decided;
}

/**
 * `gh api --hostname github.com repos/{owner}/{repo}`.
 * `--hostname` pins the lookup to github.com. `GH_HOST` would otherwise send
 * it to a different host, and a same-named private repo there would make a
 * public github.com repository look private. The push target is always
 * `https://github.com/<repo>.git` (assertRepoAndOrigin refuses anything else).
 */
async function queryGithubExposure(c: Ctx, spec: GitSpec): Promise<RepoExposure> {
  const r = await c.ghRun(['api', '--hostname', 'github.com', `repos/${spec.repo}`, '--jq', '{visibility:.visibility,private:.private}']);
  if (r.code !== 0) {
    c.log('ℹ repository visibility unknown — treating as public');
    return repoExposureFrom('', false);
  }
  return repoExposureFrom(r.stdout, true);
}

/**
 * The office's branch is the contract: keep it verbatim. A name is chosen
 * here only when the spec has none, and then it is the neutral form. A later
 * prepare of the same task reuses the name already recorded for it.
 */
function chooseNewBranch(spec: GitSpec, taskId: string, taskTitle: string | undefined, prior: PrState | null): string {
  if (spec.branch) { return spec.branch; }
  if (prior?.branch && isSafeBranchName(prior.branch) && prior.branch.startsWith(NEW_BRANCH_PREFIX)) { return prior.branch; }
  return publicBranchName(spec.title || taskTitle || '', taskId);
}

// ── prepare ─────────────────────────────────────────────────────────────────

/**
 * Put the checkout on the task's branch (contract 5.4 "prepare"). Throws
 * PrFlowError with a clear reason; nothing is stashed or reset.
 */
export async function preparePrBranch(
  cwd: string,
  spec: GitSpec,
  opts: PrFlowOptions & { taskId: string; taskTitle?: string },
): Promise<PrState> {
  spec = validateGitSpec(spec);
  const c = new Ctx(cwd, opts);
  await assertRepoAndOrigin(c, spec);
  await checkRefFormat(c, spec.base);

  // D10: scaffold is invisible; anything else dirty refuses.
  const freshMarker = path.join(cwd, FRESH_CLONE_MARKER);
  const fresh = fs.existsSync(freshMarker);
  const { dirty, skipped } = await hideScaffold(c, fresh);
  if (dirty.length) { throw dirtyError(dirty); }
  const before = await currentBranch(c);
  const prevBranch = before === 'HEAD' ? (await c.gitOk(['rev-parse', 'HEAD'], 'git rev-parse HEAD')).trim() : before;
  if (fresh) { try { fs.renameSync(freshMarker, freshMarker + '.used'); } catch { /* ignore */ } }
  await ensureIdentity(c);
  // A stale PR.md from an earlier task must not title this one.
  try { fs.rmSync(path.join(cwd, PR_MD), { force: true }); } catch { /* ignore */ }

  const prior = loadPrState(cwd, opts.taskId);
  const exposure = await resolveRepoExposure(c, spec, prior, 'prepare');

  let mode: 'new' | 'edit' = 'new';
  let branch: string;
  let base = spec.base;
  let startSha = '';
  if (spec.prNumber) {
    mode = 'edit';
    const out = await c.ghOk(['pr', 'view', String(spec.prNumber), '--repo', spec.repo, '--json', 'headRefName,baseRefName,state,isCrossRepository,url'], `gh pr view ${spec.prNumber}`);
    const v = parseJson<PrView>(out, 'gh pr view');
    if (String(v.state).toUpperCase() !== 'OPEN') { throw new PrFlowError(`PR #${spec.prNumber} is ${String(v.state).toLowerCase()} — only an open PR can be edited`); }
    if (v.isCrossRepository) { throw new PrFlowError(`PR #${spec.prNumber} comes from a fork — only same-repository PRs can be edited`); }
    branch = String(v.headRefName ?? '');
    base = String(v.baseRefName ?? spec.base) || spec.base;
    await checkRefFormat(c, branch);
    if (branch === base || branch === spec.base) { throw new PrFlowError(`PR #${spec.prNumber} head "${branch}" is the base branch — refusing`); }
    // Never push to the repository's default branch (a PR from it into another branch).
    const repoView = parseJson<{ defaultBranchRef?: { name?: string } }>(
      await c.ghOk(['repo', 'view', spec.repo, '--json', 'defaultBranchRef'], `gh repo view ${spec.repo}`), 'gh repo view');
    const defBranch = String(repoView.defaultBranchRef?.name ?? '');
    if (!defBranch) { throw new PrFlowError(`could not determine the default branch of ${spec.repo}`); }
    if (branch === defBranch) { throw new PrFlowError(`PR #${spec.prNumber} head "${branch}" is the repository's default branch — refusing to push to it`); }
    if (!(await fetchBranch(c, branch))) { throw new PrFlowError(`could not fetch the PR head branch "${branch}" from origin`); }
    await checkoutBranch(c, branch, `refs/remotes/origin/${branch}`, true, skipped);
  } else {
    branch = chooseNewBranch(spec, opts.taskId, opts.taskTitle, prior);
    if (!branch.startsWith(NEW_BRANCH_PREFIX)) { throw new PrFlowError(`new branches must start with "${NEW_BRANCH_PREFIX}"`); }
    await checkRefFormat(c, branch);
    if (branch === base) { throw new PrFlowError('branch must differ from base'); }
    if (!(await fetchBranch(c, base))) { throw new PrFlowError(`could not fetch base branch "${base}" from origin`); }
    // Continue an existing remote branch (a restarted run) instead of diverging from it.
    const remote = await remoteHas(c, branch);
    if (remote && !(await fetchBranch(c, branch))) { throw new PrFlowError(`could not fetch "${branch}" from origin`); }
    // startFrom "head": branch off the current HEAD (the bundled local work), not origin/<base>.
    const fromHead = spec.startFrom === 'head' && !remote;
    if (fromHead) {
      const sha = (await c.gitOk(['rev-parse', '--verify', 'HEAD^{commit}'], 'git rev-parse HEAD')).trim();
      await checkoutBranch(c, branch, sha, false, skipped);
      // Count the bundled commits too: they are part of this PR, so "no changes"
      // only applies when nothing differs from the base at all.
      const mb = await c.git(['merge-base', `refs/remotes/origin/${base}`, 'HEAD']);
      startSha = mb.code === 0 && mb.stdout.trim() ? mb.stdout.trim() : '';
    } else {
      await checkoutBranch(c, branch, remote ? `refs/remotes/origin/${branch}` : `refs/remotes/origin/${base}`, remote, skipped);
    }
  }
  const head = (await c.gitOk(['rev-parse', 'HEAD'], 'git rev-parse HEAD')).trim();
  const st: PrState = {
    taskId: opts.taskId, spec, mode, branch, base, baseSha: startSha || head, ...(mode === 'edit' ? { leaseSha: head } : {}),
    startedAt: new Date().toISOString(), prNumber: spec.prNumber ?? null,
    prevBranch: prevBranch && prevBranch !== branch ? prevBranch : null, fresh, skipWorktree: skipped,
    repoExposure: exposure,
  };
  if (spec.pushOnPrepare) {
    if (branch === base) { throw new PrFlowError('refusing to push the base branch'); }
    await pushBranch(c, branch, base);
  }
  savePrState(cwd, st);
  c.log(`🌿 PR mode: on branch ${branch} (base ${base}${mode === 'edit' ? `, editing PR #${spec.prNumber}` : ''})`);
  return st;
}

/**
 * Re-enter a task's prepared branch (a retry / loop restart). Already on it →
 * nothing to do (dirt there is the task's own work). Otherwise switch to it,
 * refusing non-scaffold dirt, and verify HEAD. Throws PrFlowError.
 */
export async function resumePrBranch(cwd: string, st: PrState, opts: PrFlowOptions = {}): Promise<PrState> {
  const c = new Ctx(cwd, opts);
  await assertRepoAndOrigin(c, st.spec);
  await checkRefFormat(c, st.branch);
  if (await currentBranch(c) === st.branch) { return st; }
  const { dirty, skipped } = await hideScaffold(c, false);
  if (dirty.length) { throw dirtyError(dirty); }
  if (!(await localHas(c, st.branch))) { throw new PrFlowError(`the prepared branch "${st.branch}" no longer exists locally`); }
  await c.gitOk(['checkout', '--quiet', st.branch, '--'], `git checkout ${st.branch}`);
  const now = await currentBranch(c);
  if (now !== st.branch) { throw new PrFlowError(`could not switch to "${st.branch}" (on "${now}")`); }
  const next: PrState = { ...st, skipWorktree: [...new Set([...(st.skipWorktree ?? []), ...skipped])] };
  delete next.restoredTo;
  savePrState(cwd, next);
  c.log(`🌿 PR mode: back on branch ${st.branch}`);
  return next;
}

// ── publish ─────────────────────────────────────────────────────────────────

/**
 * Push the task branch. Returns the commits this push put on the remote that
 * this run made (HEAD minus the remote head it replaced, minus the base and
 * minus anything pulled in): PR mode may later rewrite only those.
 */
/** A commit on the PR head that was not this run's own and that a rebase replaced (old sha → its rewrite). */
export interface RewrittenCommit { old: string; new: string; subject: string }

interface PushOutcome {
  /** Commits this push put on the remote that this run made (see pushBranch). */
  own: string[];
  /** Commits by others on the PR head that this (forced) push replaced with their rebased copies. */
  rewritten: RewrittenCommit[];
}

async function pushBranch(c: Ctx, branch: string, base: string, lease?: { sha?: string; own?: ReadonlySet<string> }, scaffold: readonly string[] = []): Promise<PushOutcome> {
  if (!c.remote) { throw new PrFlowError('internal: push target not verified'); }
  // Explicit URL + HEAD refspec: `origin` url / pushurl edits cannot redirect it.
  if (await currentBranch(c) !== branch) { throw new PrFlowError(`refusing to push: HEAD is not on "${branch}"`); }
  const ownSince = async (...exclude: string[]): Promise<string[]> => {
    const ex = exclude.filter((x) => x && /^[0-9a-f]{7,64}$|^refs\//i.test(x));
    // No boundary (ls-remote / FETCH_HEAD failed): claim nothing — never the whole PR.
    if (!ex.length) { return []; }
    const baseRef = `refs/remotes/origin/${base}`;
    const hasBase = (await c.git(['rev-parse', '--verify', '--quiet', baseRef])).code === 0;
    const r = await c.git(['rev-list', 'HEAD', '--not', ...ex, ...(hasBase ? [baseRef] : [])]);
    return r.code === 0 ? r.stdout.split('\n').map((x) => x.trim()).filter(Boolean) : [];
  };
  const before = (await c.git(['ls-remote', c.remote, `refs/heads/${branch}`])).stdout.trim().split(/\s+/)[0] ?? '';
  const args = ['push', '--quiet', c.remote, `HEAD:refs/heads/${branch}`];
  let r = await c.git(args);
  if (r.code === 0) { await trackPushed(c, branch); return { own: await ownSince(before), rewritten: [] }; }
  const nonFf = /non-fast-forward|\[rejected\]|fetch first|updates were rejected/i.test(r.stderr);
  if (!nonFf) { throw new PrFlowError(`git push failed: ${scrub(r.stderr.trim()).slice(0, 600)}`); }
  // Edit mode: the agent may have rebased the PR head onto a newer base (as a
  // review brief often asks). A plain push is then rejected, and pull --rebase
  // replays every commit and usually conflicts. Force only with a lease pinned
  // to the PR head this run last saw, so a push by anyone since is never lost.
  let leaseSha = lease?.sha && /^[0-9a-f]{7,64}$/i.test(lease.sha) ? lease.sha : undefined;
  const rewrittenSigs = new Set<string>();
  const sig = '%ae%x1f%ad%x1f%s';
  if (leaseSha) {
    // Never drop a commit that is not this run's own. `git cherry` lists the
    // commits on the leased head whose change is not in HEAD. Identity is not
    // evidence (remote VMs commit under the owner's email). A lost commit may
    // be replaced only if this run pushed it (recorded in PrState.ownShas), or
    // if HEAD still holds its rewrite (same author, raw author date and
    // subject — what a rebase keeps). Anything else: refuse the force.
    const cherry = await c.git(['cherry', 'HEAD', leaseSha]);
    const lost = cherry.code === 0 ? cherry.stdout.split('\n').filter((l) => l.startsWith('+ ')).map((l) => l.slice(2).trim()).filter(Boolean) : null;
    const headSigs = new Set((await c.git(['log', '--date=raw', `--format=${sig}`, '-n', '2000', 'HEAD'])).stdout.split('\n').filter(Boolean));
    const dropped: string[] = [];
    for (const sha of lost ?? []) {
      if (lease?.own?.has(sha)) { continue; }
      const s1 = (await c.git(['log', '-1', '--date=raw', `--format=${sig}`, sha]));
      if (s1.code !== 0 || !s1.stdout.trim() || !headSigs.has(s1.stdout.trim())) { dropped.push(sha.slice(0, 7)); }
      else { rewrittenSigs.add(s1.stdout.trim()); }
    }
    if (lost === null || dropped.length) {
      c.log(`↻ not forcing: ${lost === null ? 'the PR head could not be compared' : `${dropped.length} commit(s) on the PR head would be dropped (${dropped.slice(0, 5).join(', ')})`} — falling back to pull --rebase`);
      leaseSha = undefined;
    } else if (lost.length) {
      c.log(`↻ the rebase rewrites ${lost.length} commit(s) already on the PR head (${lost.slice(0, 5).map((x) => x.slice(0, 7)).join(', ')}); none is dropped`);
    }
  }
  if (leaseSha) {
    const lp = await c.git(['push', '--quiet', `--force-with-lease=refs/heads/${branch}:${leaseSha}`, c.remote, `HEAD:refs/heads/${branch}`]);
    if (lp.code === 0) {
      c.log('↻ push rejected (branch was rebased) — pushed with --force-with-lease on the PR head');
      await trackPushed(c, branch);
      // A rebased copy of someone else's commit is still theirs: never record it
      // as this run's own. Every commit on the leased head that is not already
      // ours counts (a clean rebase is patch-equal, so cherry alone misses it).
      const baseRef = `refs/remotes/origin/${base}`;
      const hasBaseRef = (await c.git(['rev-parse', '--verify', '--quiet', baseRef])).code === 0;
      const prior = await c.git(['rev-list', leaseSha, ...(hasBaseRef ? ['--not', baseRef] : [])]);
      if (prior.code !== 0) { return { own: [], rewritten: [] }; }   // cannot tell ours from theirs: claim nothing
      const othersSig = new Map<string, string>();
      for (const sha of prior.stdout.split('\n').map((x) => x.trim()).filter(Boolean)) {
        if (lease?.own?.has(sha)) { continue; }
        const sp = (await c.git(['log', '-1', '--date=raw', `--format=${sig}`, sha])).stdout.trim();
        if (sp) { rewrittenSigs.add(sp); othersSig.set(sha, sp); }
      }
      const own: string[] = [];
      const newBySig = new Map<string, string>();
      for (const sha of await ownSince(leaseSha)) {
        const s2 = (await c.git(['log', '-1', '--date=raw', `--format=${sig}`, sha])).stdout.trim();
        if (!rewrittenSigs.has(s2)) { own.push(sha); } else if (!newBySig.has(s2)) { newBySig.set(s2, sha); }
      }
      // Others' commits the force replaced: on the old head, no longer in HEAD,
      // with a rebased copy (same signature) in HEAD. Listed for reviewers.
      const rewritten: RewrittenCommit[] = [];
      for (const [sha, sp] of othersSig) {
        const replacement = newBySig.get(sp);
        if (!replacement || (await c.git(['merge-base', '--is-ancestor', sha, 'HEAD'])).code === 0) { continue; }
        rewritten.push({ old: sha, new: replacement, subject: sp.split('\x1f')[2] ?? '' });
      }
      return { own, rewritten };
    }
    c.log('↻ lease push refused (the PR head moved) — falling back to pull --rebase');
  }
  c.log('↻ push rejected (non-fast-forward) — one pull --rebase, then retry');
  // A tracked scaffold edit (skip-worktree, e.g. the CLI's .gitignore lines)
  // blocks the rebase's checkout when the remote head changed that file too:
  // park it against the remote head first, like checkoutBranch does.
  const parked: ParkedEdit[] = [];
  let pull: RunResult;
  try {
    if (scaffold.length && await fetchBranch(c, branch)) { await parkScaffoldEdits(c, scaffold, [`refs/remotes/origin/${branch}`], parked); }
    pull = await c.git(['pull', '--quiet', '--rebase', '--no-autostash', c.remote, branch]);
    if (pull.code !== 0) { await c.git(['rebase', '--abort']); }
  } finally {
    await restoreScaffoldEdits(c, parked);
  }
  if (pull.code !== 0) {
    throw new PrFlowError(`push rejected and pull --rebase failed: ${scrub((pull.stderr || pull.stdout).trim()).slice(0, 600)}`);
  }
  const upstream = (await c.git(['rev-parse', '--verify', '--quiet', 'FETCH_HEAD'])).stdout.trim();
  r = await c.git(args);
  if (r.code !== 0) { throw new PrFlowError(`git push failed after rebase: ${scrub(r.stderr.trim()).slice(0, 600)}`); }
  await trackPushed(c, branch);
  return { own: await ownSince(upstream), rewritten: [] };
}

/** Record the push like `push -u origin` would (best effort; local refs only). */
async function trackPushed(c: Ctx, branch: string): Promise<void> {
  await c.git(['update-ref', `refs/remotes/origin/${branch}`, 'HEAD']);
  await c.git(['config', '--local', `branch.${branch}.remote`, 'origin']);
  await c.git(['config', '--local', `branch.${branch}.merge`, `refs/heads/${branch}`]);
}

/** Read `.autodev/pr/PR.md`: first non-empty line = title (leading #'s stripped), rest = body. */
export function readPrMd(root: string): { title: string; body: string } | null {
  let raw = '';
  try { raw = fs.readFileSync(path.join(root, PR_MD), 'utf8'); } catch { return null; }
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const i = lines.findIndex((l) => l.trim());
  if (i < 0) { return null; }
  const title = lines[i].replace(/^#+\s*/, '').replace(/^title:\s*/i, '').trim();
  const body = lines.slice(i + 1).join('\n').trim();
  return title ? { title, body } : null;
}

/** PR-comment section listing others' commits a rebase replaced ('' when none). */
export function rewrittenSection(list: readonly RewrittenCommit[]): string {
  if (!list.length) { return ''; }
  // Other people's subjects go in a code span: an `@name` or `#123` there must
  // not ping anyone or cross-link an issue from the CLI's comment.
  const shown = list.slice(0, 20).map((r) => `- ${r.old.slice(0, 7)} → ${r.new.slice(0, 7)} \`${truncate(r.subject.replace(/[\r\n]+/g, ' ').replace(/`/g, "'"), 120)}\``);
  const more = list.length > shown.length ? `\n- … and ${list.length - shown.length} more` : '';
  return `**Rewritten commits** — this push rebased ${list.length} commit(s) that were already on the PR head and not made by this run (same author, date and subject; new SHA). Please check them:\n${shown.join('\n')}${more}\n\n`;
}

function truncate(s: string, n: number): string { return s.length > n ? s.slice(0, n - 1) + '…' : s; }

function firstLine(s: string): string { return String(s || '').split('\n')[0].trim(); }

function stateLabel(s: string | undefined): string { return String(s || 'open').toLowerCase(); }

export interface PublishContext {
  taskId: string;
  taskTitle: string;
  finalOutput?: string;
  agentName?: string;
  /** Override the title / body (`autodev pr publish --title / --body-file`). */
  title?: string;
  body?: string;
}

/**
 * Commit, push and open (or update) the PR for a prepared task. Never throws:
 * returns `{pr}` or `{prError}` (D12: `prError:"no changes"` when there is
 * nothing to publish). Never pushes the base branch. Force-pushes only in edit mode, only with a
 * lease on the PR head this run saw, and only when no commit that was on that head would be dropped.
 */
export async function publishPr(cwd: string, specIn: GitSpec, ctx: PublishContext, opts: PrFlowOptions = {}): Promise<PublishResult> {
  let res: PublishResult;
  try {
    res = { pr: await publishPrOrThrow(cwd, specIn, ctx, opts) };
  } catch (e) {
    const msg = e instanceof PrFlowError ? e.message : `unexpected error: ${(e as Error)?.message ?? String(e)}`;
    res = { prError: scrub(msg) };
  }
  try { await restoreCheckout(cwd, ctx.taskId, opts); }
  catch (e) { (opts.log ?? (() => {}))(`⚠ PR mode: could not switch back after publish: ${scrub((e as Error).message)}`); }
  return res;
}

/**
 * A LOCAL checkout (not a deployer fresh clone) goes back to the branch it was
 * on before prepare, and the skip-worktree bits PR mode set are cleared — only
 * when it is still on the task branch with no non-scaffold changes left (never
 * carries or discards the agent's uncommitted work).
 */
async function restoreCheckout(cwd: string, taskId: string, opts: PrFlowOptions): Promise<void> {
  const st = loadPrState(cwd, taskId);
  if (!st || st.fresh || !st.prevBranch || st.restoredTo) { return; }
  const c = new Ctx(cwd, opts);
  if (await currentBranch(c) !== st.branch) { return; }
  const { dirty, skipped } = await hideScaffold(c, false);
  const skip = [...new Set([...(st.skipWorktree ?? []), ...skipped])];
  if (dirty.length) { savePrState(cwd, { ...st, skipWorktree: skip }); return; }
  // Park tracked scaffold edits the previous branch changes too (else checkout refuses).
  const parked: ParkedEdit[] = [];
  try {
    if (skip.length) { await parkScaffoldEdits(c, skip, [st.prevBranch], parked); }
    await c.gitOk(['checkout', '--quiet', st.prevBranch, '--'], `git checkout ${st.prevBranch}`);
  } finally {
    await restoreScaffoldEdits(c, parked);
  }
  const tracked = skip.length ? (await c.git(['ls-files', '-z', '--', ...skip])).stdout.split('\0').filter(Boolean) : [];
  if (tracked.length) { await c.git(['update-index', '--no-skip-worktree', '--', ...tracked]); }
  savePrState(cwd, { ...st, skipWorktree: [], restoredTo: st.prevBranch });
  c.log(`↩ PR mode: switched back to ${st.prevBranch}`);
}

interface CommitMeta {
  sha: string;
  parents: string[];
  an: string; ae: string; ad: string;
  cn: string; ce: string; cd: string;
  body: string;
}

async function readCommitMeta(c: Ctx, sha: string): Promise<CommitMeta | null> {
  const meta = await c.git(['log', '-1', '--format=%P%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI', sha]);
  const body = await c.git(['log', '-1', '--format=%B', sha]);
  if (meta.code !== 0 || body.code !== 0) { return null; }
  const parts = meta.stdout.replace(/\n$/, '').split('\0');
  if (parts.length < 7) { return null; }
  const [parents, an, ae, ad, cn, ce, cd] = parts;
  const text = body.stdout.endsWith('\n') ? body.stdout : `${body.stdout}\n`;
  return { sha, parents: parents.split(/\s+/).filter(Boolean), an, ae, ad, cn, ce, cd: cd.replace(/\n$/, ''), body: text };
}

/**
 * Rewrite commit messages in `boundary..HEAD` that still contain an office
 * link or an `Office-Task` line. Only a straight line of single-parent commits
 * is rewritten, and only from the first message that actually changes, so
 * commits already on the remote keep their ids when they are already clean.
 * Trees are copied; author and committer identity are kept. The index and
 * worktree are left as they were (`reset --soft`).
 */
async function rewriteLeakingCommitMessages(c: Ctx, boundary: string, hosts: readonly string[]): Promise<void> {
  const boundarySha = (await c.git(['rev-parse', '--verify', '--quiet', `${boundary}^{commit}`])).stdout.trim();
  if (!/^[0-9a-f]{7,64}$/i.test(boundarySha)) { return; }
  if ((await c.git(['merge-base', '--is-ancestor', boundarySha, 'HEAD'])).code !== 0) { return; }
  const listed = await c.git(['rev-list', '--reverse', `${boundarySha}..HEAD`]);
  if (listed.code !== 0) { return; }
  const shas = listed.stdout.split('\n').map((s) => s.trim()).filter((s) => /^[0-9a-f]{7,64}$/i.test(s));
  if (!shas.length) { return; }
  const infos: CommitMeta[] = [];
  for (const sha of shas) {
    const info = await readCommitMeta(c, sha);
    if (!info) { return; }
    infos.push(info);
  }
  let expect = boundarySha;
  for (const info of infos) {
    if (info.parents.length !== 1 || info.parents[0] !== expect) { return; }
    expect = info.sha;
  }
  if (!infos.some((info) => commitMessageChanged(info.body, hosts))) { return; }
  const oldHead = (await c.git(['rev-parse', 'HEAD'])).stdout.trim();
  let parent = boundarySha;
  let head = boundarySha;
  let started = false;
  let scrubbed = 0;
  for (const info of infos) {
    const dirty = commitMessageChanged(info.body, hosts);
    if (!started && !dirty) { parent = info.sha; head = info.sha; continue; }
    started = true;
    if (dirty) { scrubbed++; }
    const msg = dirty ? scrubCommitMessage(info.body, hosts) : info.body;
    const tree = (await c.git(['rev-parse', `${info.sha}^{tree}`])).stdout.trim();
    if (!/^[0-9a-f]{7,64}$/i.test(tree)) { throw new PrFlowError('could not rewrite a commit message: missing tree'); }
    const file = tmpFile(msg.endsWith('\n') ? msg : `${msg}\n`);
    const env: NodeJS.ProcessEnv = {};
    if (info.an) { env['GIT_AUTHOR_NAME'] = info.an; }
    if (info.ae) { env['GIT_AUTHOR_EMAIL'] = info.ae; }
    if (info.ad) { env['GIT_AUTHOR_DATE'] = info.ad; }
    if (info.cn) { env['GIT_COMMITTER_NAME'] = info.cn; }
    if (info.ce) { env['GIT_COMMITTER_EMAIL'] = info.ce; }
    if (info.cd) { env['GIT_COMMITTER_DATE'] = info.cd; }
    let created: RunResult;
    try { created = await c.git(['commit-tree', tree, '-p', parent, '-F', file.file], env); }
    finally { file.cleanup(); }
    if (created.code !== 0 || !/^[0-9a-f]{7,64}$/i.test(created.stdout.trim())) {
      throw new PrFlowError(`could not rewrite a commit message: ${scrub(created.stderr.trim()).slice(0, 400)}`);
    }
    head = created.stdout.trim();
    parent = head;
  }
  if (head === oldHead) { return; }
  await c.gitOk(['reset', '--soft', head], 'git reset --soft');
  if (scrubbed) { c.log(`✎ scrubbed ${scrubbed} commit message(s) before the public push`); }
}

async function publishPrOrThrow(cwd: string, specIn: GitSpec, ctx: PublishContext, opts: PrFlowOptions): Promise<PrRecord> {
  const spec = validateGitSpec(specIn);
  const c = new Ctx(cwd, opts);
  await assertRepoAndOrigin(c, spec);
  const st = loadPrState(cwd, ctx.taskId);
  const mode: 'new' | 'edit' = st?.mode ?? (spec.prNumber ? 'edit' : 'new');
  const base = st?.base ?? spec.base;
  const branch = await currentBranch(c);
  // D11: never publish from (or push to) the base branch.
  if (branch === base || branch === spec.base || branch === 'HEAD') { throw new PrFlowError(`refusing to publish: the checkout is on "${branch}" (the base branch / detached HEAD), not a task branch`); }
  if (st && st.branch !== branch) { throw new PrFlowError(`refusing to publish: expected branch "${st.branch}" but the checkout is on "${branch}"`); }
  if (mode === 'new' && !branch.startsWith(NEW_BRANCH_PREFIX)) { throw new PrFlowError(`refusing to publish: "${branch}" does not start with "${NEW_BRANCH_PREFIX}"`); }
  await checkRefFormat(c, branch);
  await ensureIdentity(c);

  // Commit whatever the agent left (scaffold hidden first).
  const { skipped } = await hideScaffold(c, false);
  if (st && skipped.length) { savePrState(cwd, { ...st, skipWorktree: [...new Set([...(st.skipWorktree ?? []), ...skipped])] }); }
  const md = readPrMd(cwd);
  const exposure = await resolveRepoExposure(c, spec, st, 'publish');
  if (st && st.repoExposure !== exposure) {
    const cur = loadPrState(cwd, ctx.taskId);
    if (cur) { savePrState(cwd, { ...cur, repoExposure: exposure }); }
  }
  const redactOffice = exposure === 'public';
  const hosts = redactOffice ? officeHostsFor(cwd, spec.officeTaskUrl) : [];
  const clean = (s: string): string => {
    const out = scrub(s, hosts);
    return redactOffice ? out.replace(/^[ \t]*Office-Task:[^\n]*(?:\n|$)/gim, '') : out;
  };
  // The agent's own commits are already on the branch. Rewrite their messages
  // before staging the publish commit, so a public push does not carry them.
  if (redactOffice && st?.baseSha) { await rewriteLeakingCommitMessages(c, st.baseSha, hosts); }
  const title = truncate(clean(ctx.title || md?.title || spec.title || firstLine(ctx.taskTitle) || 'AutoDev changes'), TITLE_MAX).replace(/[\r\n]+/g, ' ').trim() || 'AutoDev changes';
  await c.gitOk(['add', '-A'], 'git add');
  const staged = await c.git(['diff', '--cached', '--quiet']);
  if (staged.code === 1) {
    const committed = truncate(clean(md?.body || ctx.finalOutput || ''), 1500);
    const trailer = redactOffice ? '' : `\n\nOffice-Task: ${ctx.taskId}\n`;
    const msg = `${title}\n\n${committed}${trailer}`.replace(/\n{3,}/g, '\n\n');
    const t = tmpFile(msg.endsWith('\n') ? msg : `${msg}\n`);
    try { await c.gitOk(['commit', '--quiet', '--no-verify', '-F', t.file], 'git commit'); } finally { t.cleanup(); }
  } else if (staged.code !== 0) {
    throw new PrFlowError(`git diff --cached failed: ${scrub(staged.stderr.trim()).slice(0, 400)}`);
  }

  // D12: no new commits since prepare (or vs the base) → nothing to publish.
  let from = st?.baseSha;
  if (!from) {
    if (mode === 'new' && await fetchBranch(c, base)) { from = `refs/remotes/origin/${base}`; }
    else if (mode === 'edit' && await fetchBranch(c, branch)) { from = `refs/remotes/origin/${branch}`; }
  }
  const countOut = from ? await c.git(['rev-list', '--count', `${from}..HEAD`]) : { code: 1, stdout: '', stderr: '' };
  const commits = countOut.code === 0 ? Number(countOut.stdout.trim()) || 0 : 0;
  if (commits === 0) { throw new PrFlowError('no changes'); }

  const scaffold = [...new Set([...(st?.skipWorktree ?? []), ...skipped])];
  const pushed = await pushBranch(c, branch, base, mode === 'edit' ? { sha: st?.leaseSha ?? st?.baseSha, own: new Set(st?.ownShas ?? []) } : undefined, scaffold);
  const headSha = (await c.gitOk(['rev-parse', 'HEAD'], 'git rev-parse HEAD')).trim();
  if (st && mode === 'edit') {
    const cur = loadPrState(cwd, ctx.taskId);
    if (cur) { savePrState(cwd, { ...cur, leaseSha: headSha, ownShas: [...new Set([...(cur.ownShas ?? []), ...pushed.own])].slice(-500) }); }
  }

  // Private repositories keep the footer. Public and unknown ones omit it entirely.
  const footer = redactOffice
    ? ''
    : `---\nOpened by AutoDev agent ${ctx.agentName ? scrub(ctx.agentName) : 'agent'} for office task ${spec.officeTaskUrl || ctx.taskId}`;
  let created = false;
  let updated = false;
  let ref: string;
  if (mode === 'edit') {
    const n = st?.prNumber ?? spec.prNumber;
    if (!n) { throw new PrFlowError('edit mode without a PR number'); }
    const summary = truncate(clean(ctx.body || md?.body || md?.title || ctx.finalOutput || ''), BODY_MAX);
    const comment = `**Follow-up: ${title}**\n\n${summary || '(no summary)'}\n\nPushed ${commits} commit(s) to \`${branch}\` (now at ${headSha.slice(0, 7)}).\n\n${rewrittenSection(pushed.rewritten)}${footer ? `${footer}\n` : ''}`;
    const t = tmpFile(clean(comment));
    try { await c.ghOk(['pr', 'comment', String(n), '--repo', spec.repo, '--body-file', t.file], `gh pr comment ${n}`); } finally { t.cleanup(); }
    updated = true;
    ref = String(n);
  } else {
    const listed = await c.ghOk(['pr', 'list', '--repo', spec.repo, '--head', branch, '--state', 'open', '--json', 'number,url,state'], 'gh pr list');
    const existing = parseJson<PrView[]>(listed || '[]', 'gh pr list');
    if (Array.isArray(existing) && existing.length && existing[0]?.number) {
      updated = true;
      ref = String(existing[0].number);
    } else {
      const summary = truncate(clean(ctx.body || md?.body || ctx.finalOutput || ''), BODY_MAX);
      const body = footer
        ? `${summary || '_No description._'}\n\n${footer}\n`
        : `${summary || '_No description._'}\n`;
      const t = tmpFile(clean(body));
      const args = ['pr', 'create', '--repo', spec.repo, '--base', base, '--head', branch, '--title', title, '--body-file', t.file];
      if (spec.draft) { args.push('--draft'); }
      let out = '';
      try { out = await c.ghOk(args, 'gh pr create'); } finally { t.cleanup(); }
      created = true;
      const m = out.match(/\/pull\/(\d+)/);
      ref = m ? m[1] : branch;
    }
  }
  const viewOut = await c.ghOk(['pr', 'view', ref, '--repo', spec.repo, '--json', 'number,url,state,headRefOid'], 'gh pr view');
  const v = parseJson<PrView>(viewOut, 'gh pr view');
  const pr: PrRecord = {
    url: String(v.url ?? ''), number: Number(v.number) || 0, repo: spec.repo, branch, base,
    state: stateLabel(v.state), created, updated, headSha: String(v.headRefOid || headSha), commits,
  };
  // Keep PR.md for the record, out of the way of the next task.
  try { fs.renameSync(path.join(cwd, PR_MD), path.join(cwd, PR_DIR, `PR-${safeTaskId(ctx.taskId)}.md`)); } catch { /* none */ }
  const latest = loadPrState(cwd, ctx.taskId);
  if (latest) { savePrState(cwd, { ...latest, pr, publishedAt: new Date().toISOString() }); }
  c.log(`🔀 PR ${created ? 'opened' : 'updated'}: ${pr.url}`);
  return pr;
}

/** `autodev pr status`: `gh pr view` for a number, or for the current branch. */
export async function prStatus(cwd: string, repo: string | null, prNumber: number | null, opts: PrFlowOptions = {}): Promise<Record<string, unknown>> {
  const c = new Ctx(cwd, opts);
  const args = ['pr', 'view'];
  if (prNumber) { args.push(String(prNumber)); }
  if (repo) { args.push('--repo', repo); }
  args.push('--json', 'number,url,state,isDraft,title,headRefName,baseRefName,headRefOid,mergedAt,updatedAt');
  return parseJson<Record<string, unknown>>(await c.ghOk(args, 'gh pr view'), 'gh pr view');
}

/** The github repo (`owner/name`) of this checkout's origin, or null. */
export async function originRepo(cwd: string): Promise<string | null> {
  const r = await run('git', ['config', '--get', 'remote.origin.url'], cwd, 15_000);
  return r.code === 0 ? githubRepoFromUrl(r.stdout.trim()) : null;
}

/** The PR-mode block folded into each turn prompt of a git-spec task. */
export function prModePromptBlock(st: Pick<PrState, 'branch' | 'base' | 'mode' | 'prNumber' | 'repoExposure'>): string {
  const edit = st.mode === 'edit';
  return [
    '## PR mode (this task is delivered as a GitHub pull request)',
    `- You are on branch \`${st.branch}\` (base \`${st.base}\`)${edit ? `, a follow-up on PR #${st.prNumber}` : ''}. Stay on it.`,
    '- Do NOT `git push`, create branches, or open/edit PRs yourself — the harness commits, pushes and opens the PR when you mark the task done. Commit messages are optional.',
    `- Before finishing, write \`${PR_MD.replace(/\\/g, '/')}\`: first line = PR title, the rest = a markdown body (what changed, why, how to test).`,
    edit ? '- This is a follow-up on an existing PR: summarize what changed in THIS follow-up in that file (it becomes a PR comment).' : '',
    st.repoExposure === 'public' ? '- This repository is public. Do not put internal URLs or task identifiers in commit messages, the PR title, or the body.' : '',
    '- Do not commit secrets, `.autodev/`, `TODO.md` or other scaffold files.',
    '- Keep QA output (screenshots, review notes, test logs) out of the repo: write it under `.autodev/` (e.g. `.autodev/qa/`), which is ignored. Never commit ad-hoc `docs/` (or other) folders of screenshots.',
  ].filter(Boolean).join('\n');
}
