import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import { log } from '../logger';
import { redactSecrets } from '../core/redactSecrets';
import { loadUserConfig } from '../core/userConfig';
import { OFFICE_MARKER } from '../core/officeRoot';
import { installShutdownSignals, isShuttingDown, onShutdown, requestShutdown } from '../core/shutdown';
import { isSafeBranchName } from '../git/prFlow';
import { ApiError, RemoteApi, RemoteRun, TERMINAL_STATUSES } from './api';
import { GitAuthor, LocalCredentials, RemoteProvider, consentKinds, gatherLocalCredentials, localGitAuthor, providerFamily, providerLabel } from './credentials';
import { BundleResult, createRepoBundle, dirtyPaths, headOnOrigin, localHeadSha, localRepoInfo, normalizeGithubRepo } from './localRepo';
import { loadRemoteConfig, resolveRemoteAuth, saveRemoteConfig } from './remoteConfig';
import { runProc } from './proc';
import {
  REMOTE_BUNDLE_REL, REMOTE_CONFIG_MERGE_CMD, REMOTE_GH_LOGIN_CMD, REMOTE_GIT_IDENTITY_CMD, SshTarget, generateKey, isSafeHost, isSafeUser,
  remoteWriteFileCmd, sshExec, waitForSsh, writeKnownHosts,
} from './ssh';

// ---------------------------------------------------------------------------
// `autodev remote run` / `autodev start --remote` (pixel-office
// REMOTE-PR-WORKFLOW §10, Jira AUT-54): run one task on a fresh cloud VM that
// pixel-office provisions through the deployer; the agent pushes and opens the
// PR as the USER, with the user's local `gh` token and provider login, which
// this process forwards over SSH stdin once the VM is up (status
// `awaiting_client`). The VM is torn down by the normal run lifecycle.
// ---------------------------------------------------------------------------

export interface RemoteRunOptions {
  task?: string;
  taskFile?: string;
  title?: string;
  office?: string;
  repo?: string;
  base?: string;
  provider?: string;
  model?: string;
  keepVm?: boolean;
  maxMinutes?: string | number;
  yes?: boolean;
  managedCreds?: boolean;
  /** Commander `--no-local-state` → false. */
  localState?: boolean;
  json?: boolean;
  /** Resolve and print the plan only: no office call, no VM, no bundle, no writes. */
  dryRun?: boolean;
  /**
   * Control channel for apps driving the CLI: a `cancel` line on stdin cancels
   * the run, and stdin closing (the parent went away) cancels it too. Needed on
   * Windows, where a parent cannot deliver SIGINT/SIGTERM — `child.kill()` is a
   * hard TerminateProcess that never reaches the cancel handler.
   */
  cancelStdin?: boolean;
}

const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function envInt(name: string, def: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : def;
}

class UserError extends Error {}

/** Output: human lines to stdout (or stderr under --json, so stdout is one JSON object). Always redacted. */
class Out {
  constructor(private readonly json: boolean) {}
  private w(kind: 'info' | 'success' | 'warn' | 'error' | 'gray' | 'plain', msg: string): void {
    const m = redactSecrets(msg);
    if (this.json) { process.stderr.write(m + '\n'); return; }
    log[kind](m);
  }
  info(m: string): void { this.w('info', m); }
  ok(m: string): void { this.w('success', m); }
  warn(m: string): void { this.w('warn', m); }
  error(m: string): void { this.w('error', m); }
  gray(m: string): void { this.w('gray', m); }
  plain(m: string): void { this.w('plain', m); }
  result(o: Record<string, unknown>): void {
    if (this.json) { process.stdout.write(redactSecrets(JSON.stringify(o)) + '\n'); }
  }
}

/** Office slug from the workspace: settings `officeSlug`, or the enclosing office folder (OFFICE_MARKER). */
export function workspaceOfficeSlug(cwd: string): string | null {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(cwd, '.autodev', 'settings.json'), 'utf8')) as Record<string, unknown>;
    if (typeof s['officeSlug'] === 'string' && SLUG_RE.test(s['officeSlug'])) { return s['officeSlug']; }
  } catch { /* unbound */ }
  let dir = path.resolve(cwd);
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, OFFICE_MARKER))) {
      const b = path.basename(dir);
      return SLUG_RE.test(b) ? b : null;
    }
    const up = path.dirname(dir);
    if (up === dir) { break; }
    dir = up;
  }
  return null;
}

function askYesNo(question: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: !!process.stdin.isTTY });
    let done = false;
    const end = (v: boolean): void => { if (!done) { done = true; rl.close(); resolve(v); } };
    rl.on('SIGINT', () => end(false));
    rl.on('close', () => end(false));
    rl.question(question, (a) => end(/^y(es)?$/i.test(a.trim())));
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class RemoteSession {
  private readonly out: Out;
  private tmp = '';
  private api: RemoteApi | null = null;
  private slug = '';
  runId: number | null = null;
  finished = false;
  private cancelSent = false;
  private lastRun: RemoteRun | null = null;
  /** The in-flight createRun, so a cancel that lands before the id is known still cancels it. */
  private creating: Promise<RemoteRun | null> | null = null;

  constructor(private readonly cwd: string, private readonly opts: RemoteRunOptions) {
    this.out = new Out(!!opts.json);
  }

  cleanup(): void {
    if (this.tmp) { try { fs.rmSync(this.tmp, { recursive: true, force: true }); } catch { /* ignore */ } this.tmp = ''; }
  }

  /** POST cancel exactly once (Ctrl-C, SIGTERM, or a client-side failure after the run exists). */
  async cancelOnce(timeoutMs = 2_500): Promise<void> {
    if (!this.api || this.runId === null || this.finished || this.cancelSent) { return; }
    this.cancelSent = true;
    try {
      await this.api.cancel(this.slug, this.runId, timeoutMs);
      this.out.warn(`✗ Cancelled remote run #${this.runId} — the VM will be torn down.`);
    } catch (e) {
      this.out.warn(`⚠ Could not cancel run #${this.runId}: ${(e as Error).message} — cancel it in Pixel Office.`);
    }
  }

  /** Called from the shutdown path on SIGINT/SIGTERM (or a stdin `cancel`). */
  async onSignal(reason: string, remainingMs = 3_000): Promise<void> {
    if (this.finished) { return; }
    if (this.runId === null && this.creating) {
      // Cancelled while the office was creating the run: wait for its id, then cancel it.
      const r = await this.creating;
      if (r && this.runId === null) { this.runId = r.id; }
    }
    if (this.runId === null) { return; }
    await this.cancelOnce(Math.max(1_000, Math.min(8_000, remainingMs - 500)));
    this.finished = true;
    this.out.result({ runId: this.runId, office: this.slug, status: 'cancelled', outcome: 'cancelled', pullRequest: null, error: `interrupted (${reason})`, exitCode: reason === 'SIGTERM' ? 143 : 130 });
  }

  async run(): Promise<number> {
    const o = this.opts;
    const out = this.out;

    const dry = !!o.dryRun;
    const notes: string[] = [];

    // ── task + auth ──────────────────────────────────────────────────────────
    let task = (o.task ?? '').trim();
    if (!task && o.taskFile) {
      try { task = fs.readFileSync(path.resolve(o.taskFile), 'utf8').trim(); }
      catch (e) { throw new UserError(`cannot read --task-file: ${(e as Error).message}`); }
    }
    if (!task && !dry) { throw new UserError('a task is required: --task "<text>" or --task-file <file>'); }
    const auth = resolveRemoteAuth();
    if (!auth) {
      if (!dry) { throw new UserError('not logged in to Pixel Office — run `autodev login --url <pixel-office url>` first'); }
      notes.push('not logged in to Pixel Office — run `autodev login` first');
    }
    // --dry-run never talks to the office: no API client at all.
    const api = auth && !dry ? new RemoteApi(auth.url, auth.token) : null;
    this.api = api;
    const rc = loadRemoteConfig();

    // ── repo / base / provider ───────────────────────────────────────────────
    const info = await localRepoInfo(this.cwd);
    let repoUrl: string | null = null;
    if (o.repo) {
      repoUrl = normalizeGithubRepo(o.repo);
      if (!repoUrl) { throw new UserError(`--repo must be a github.com repository (got "${o.repo}")`); }
    } else {
      repoUrl = info?.repoUrl ?? null;
      if (!repoUrl) { throw new UserError(info ? 'origin is not a github.com repository — pass --repo https://github.com/<owner>/<name>' : `${this.cwd} is not a git checkout — pass --repo https://github.com/<owner>/<name>`); }
    }
    const sameRepo = !!info?.repoUrl && info.repoUrl.toLowerCase() === repoUrl.toLowerCase();
    let base = (o.base ?? '').trim();
    if (!base && sameRepo) { base = info?.upstream || info?.originHead || ''; }
    if (!base) { base = await ghDefaultBranch(repoUrl) || 'main'; }
    if (!isSafeBranchName(base)) { throw new UserError(`invalid base branch "${base}"`); }

    let provider: RemoteProvider;
    if (o.provider) {
      const f = providerFamily(o.provider);
      if (!f) { throw new UserError(`unsupported provider "${o.provider}" for a remote run (claude | grok | opencode | copilot)`); }
      provider = f;
    } else {
      provider = providerFamily(loadUserConfig().defaultProvider) ?? 'claude';
    }
    let maxMinutes: number | undefined;
    if (o.maxMinutes !== undefined && o.maxMinutes !== '') {
      maxMinutes = Number(o.maxMinutes);
      if (!Number.isInteger(maxMinutes) || maxMinutes <= 0) { throw new UserError('--max-minutes must be a positive whole number'); }
    }

    // ── office ───────────────────────────────────────────────────────────────
    const slug = (o.office ?? '').trim() || rc.defaultOffice || workspaceOfficeSlug(this.cwd) || '';
    if (slug && !SLUG_RE.test(slug)) { throw new UserError(`invalid office slug "${slug}"`); }
    if (!slug && dry) {
      notes.push('no office chosen — pass --office <slug>');
    } else if (!slug) {
      let list = '';
      try {
        const offices = await api!.listOffices();
        list = offices.length ? offices.map((x) => `  ${x.slug}  (${x.name}${x.role && x.role !== 'owner' ? `, ${x.role}` : ''})`).join('\n') : '  (none — create one in Pixel Office first)';
      } catch (e) { list = `  (could not list your offices: ${(e as Error).message})`; }
      throw new UserError(`no office chosen — pass --office <slug> (remembered as your default). Your offices:\n${list}`);
    }
    this.slug = slug;
    if (!dry && o.office && !rc.defaultOffice) { saveRemoteConfig({ defaultOffice: slug }); }

    // ── local state ──────────────────────────────────────────────────────────
    let useBundle = false;
    let dirty: string[] = [];
    if (o.localState !== false && info && sameRepo && info.hasCommits) {
      dirty = await dirtyPaths(info.top);
      useBundle = dirty.length > 0 || !(await headOnOrigin(info.top));
    }
    const headSha = useBundle && info ? await localHeadSha(info.top) : '';
    const localSummary = useBundle
      ? `your local checkout: HEAD ${headSha.slice(0, 7)}${dirty.length ? ` + ${dirty.length} uncommitted file(s) as a WIP commit` : ' (unpushed commits)'} — the PR branch starts from it; your working tree is not touched`
      : `cloned from GitHub (${base})${o.localState === false ? ' — --no-local-state' : ''}`;

    // ── credentials + git author + consent ───────────────────────────────────
    // The forwarded access token must outlive the whole run (server default 60 min) + slack.
    const creds = await gatherLocalCredentials(provider, { managed: !!o.managedCreds, minValidMinutes: (maxMinutes ?? 60) + 10 });
    const gitAuthor = await localGitAuthor(info?.top ?? this.cwd);
    const consentNeeded = consentKinds(creds).filter((k) => !(rc.consent ?? {})[k]);

    if (dry) {
      const first = creds.providerFiles[0];
      const plan = {
        office: slug || null, repo: repoUrl, base, provider, model: o.model ?? null,
        localState: { mode: useBundle ? 'bundle' : 'github', summary: localSummary },
        forward: {
          github: creds.github ? { login: creds.github.login } : null,
          provider: first ? { label: providerLabel(provider), file: `~/${first.remote}` } : null,
          gitAuthor: { name: gitAuthor.name, email: gitAuthor.email, source: gitAuthor.source },
          defaults: creds.defaults,
        },
        notes: [...notes, ...creds.notes],
        consentNeeded,
      };
      if (o.json) { out.result(plan); return 0; }
      for (const n of notes) { out.warn(`⚠ ${n}`); }
    }

    out.info(`Remote run → office ${slug || '(none)'} · ${repoUrl} (base ${base}) · ${providerLabel(provider)}${o.model ? ` · model ${o.model}` : ''}`);
    out.plain(`  Repo: ${localSummary}`);
    this.describeForwarding(creds, gitAuthor);
    if (dry) { out.ok('✓ Dry run — nothing was sent and no VM was created.'); return 0; }
    if (!(await this.consent(creds, rc.consent ?? {}))) { return 1; }
    const api2 = api!;

    // ── temp dir, bundle, key ────────────────────────────────────────────────
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-remote-'));
    fs.chmodSync(this.tmp, 0o700);
    let bundle: BundleResult | null = null;
    if (useBundle && info) {
      bundle = await createRepoBundle(info.top, this.tmp);
      out.gray(`  bundled ${bundle.sha.slice(0, 7)}${bundle.wip ? ' (WIP commit of your local changes)' : ''}`);
    }
    const { key, pub } = await generateKey(this.tmp);

    // ── create the run ───────────────────────────────────────────────────────
    const body: Record<string, unknown> = {
      repo: repoUrl, base_branch: base, task, provider,
      credential_mode: 'local', ssh_public_key: pub,
      repo_source: bundle ? 'bundle' : 'github', start_from_head: !!bundle,
      forward: { github: !!creds.github, provider: creds.providerFiles.length > 0 },
    };
    if (o.title) { body['title'] = o.title; }
    if (o.model) { body['model'] = o.model; }
    if (o.keepVm) { body['keep_vm'] = true; }
    if (maxMinutes) { body['max_minutes'] = maxMinutes; }
    let run: RemoteRun;
    // A cancel that landed while we were planning/bundling: never create the run.
    if (isShuttingDown()) { throw new UserError('cancelled before the run was created — no VM was requested'); }
    const creating = api2.createRun(slug, body);
    this.creating = creating.then((r) => r, () => null);
    try { run = await creating; }
    catch (e) {
      if (e instanceof ApiError && e.errors) {
        const lines = Object.entries(e.errors).map(([k, v]) => `  ${k}: ${Array.isArray(v) ? v.join(' ') : String(v)}`);
        throw new UserError(`the office refused the run (${e.message})\n${lines.join('\n')}`);
      }
      throw e;
    }
    this.runId = run.id;
    out.ok(`✓ Remote run #${run.id} created`);

    // ── follow it ────────────────────────────────────────────────────────────
    const pollMs = envInt('AUTODEV_REMOTE_POLL_MS', 3_000);
    let lastStatus = '';
    let delivered = false;
    let errors = 0;
    try {
      for (;;) {
        this.lastRun = run;
        if (run.status !== lastStatus) {
          lastStatus = run.status;
          out.plain(`  · ${run.status}${run.branch ? ` (${run.branch})` : ''}`);
        }
        if (TERMINAL_STATUSES.includes(run.status)) { break; }
        if (run.status === 'awaiting_client' && run.client && !delivered) {
          delivered = true;
          run = await this.deliver(run, key, creds, bundle, gitAuthor);
          continue;
        }
        await sleep(pollMs);
        try { run = await api2.getRun(slug, run.id); errors = 0; }
        catch (e) {
          if (e instanceof ApiError && [401, 403, 404].includes(e.status)) { throw e; }
          if (++errors >= 20) { throw e; }
          if (errors === 1) { out.warn(`⚠ ${(e as Error).message} — retrying`); }
        }
      }
    } catch (e) {
      await this.cancelOnce(10_000);
      throw e;
    }
    this.finished = true;

    const prUrl = typeof run.pullRequest?.url === 'string' ? run.pullRequest.url : null;
    const success = run.outcome === 'succeeded' && !!prUrl;
    if (prUrl) { out.ok(`✓ Pull request: ${prUrl}`); }
    if (!success) {
      out.error(`✗ Remote run #${run.id} ${run.outcome ?? run.status}${run.error ? `: ${run.error}` : prUrl ? '' : ' — no pull request was opened'}`);
    } else {
      out.ok(`✓ Remote run #${run.id} succeeded${run.status === 'kept' ? ' (VM kept)' : ''}`);
    }
    const code = success ? 0 : 1;
    out.result({ runId: run.id, office: slug, status: run.status, outcome: run.outcome ?? null, branch: run.branch ?? null, pullRequest: run.pullRequest ?? null, error: run.error ?? null, exitCode: code });
    return code;
  }

  private describeForwarding(creds: LocalCredentials, author: GitAuthor): void {
    const lines: string[] = [];
    if (creds.github) { lines.push(`GitHub token from \`gh\` → push and open the PR as ${creds.github.login ? `@${creds.github.login}` : 'your GitHub user'}`); }
    for (const f of creds.providerFiles) { lines.push(`${providerLabel(creds.provider)} login file ~/${f.remote}`); }
    if (creds.defaults) { lines.push(`your default runner/model from ~/.autodev/config.json (${Object.keys(creds.defaults).join(', ')})`); }
    lines.push(`Git author: ${author.name} <${author.email}>${author.source === 'default' ? ' (no local git identity — AutoDev default)' : ''}`);
    if (lines.length) {
      this.out.plain('  Forwarded to the VM over SSH only (never stored by Pixel Office; deleted with the VM):');
      for (const l of lines) { this.out.plain(`    • ${l}`); }
    }
    for (const n of creds.notes) { this.out.warn(`  ⚠ ${n}`); }
  }

  /** y/N the first time per credential kind; --yes skips; non-TTY without consent refuses. */
  private async consent(creds: LocalCredentials, given: Record<string, boolean>): Promise<boolean> {
    const missing = consentKinds(creds).filter((k) => !given[k]);
    if (!missing.length || this.opts.yes) { return true; }
    // With --cancel-stdin, stdin is the app's control channel — never a y/N prompt.
    const interactive = !this.opts.cancelStdin && (!!process.stdin.isTTY && (!!process.stderr.isTTY || !!process.stdout.isTTY)) || process.env['AUTODEV_REMOTE_PROMPT_STDIN'] === '1';
    if (!interactive) {
      this.out.error(`✗ Forwarding your ${missing.join(' + ')} login to a remote VM needs your OK once — run this in a terminal, or pass --yes (or --managed-creds to use your Pixel Office saved connections).`);
      return false;
    }
    const ok = await askYesNo(`Forward your ${missing.join(' + ')} login to the VM for this run? [y/N] `);
    if (!ok) { this.out.warn('Aborted — nothing was sent and no VM was created.'); return false; }
    const next = { ...given };
    for (const k of missing) { next[k] = true; }
    saveRemoteConfig({ consent: next });
    return true;
  }

  /** SSH in, forward the logins + bundle over stdin, then POST client-ready. */
  private async deliver(run: RemoteRun, key: string, creds: LocalCredentials, bundle: BundleResult | null, author: GitAuthor): Promise<RemoteRun> {
    const out = this.out;
    const c = run.client!;
    const user = c.user || 'headless';
    if (!isSafeHost(c.ip) || !isSafeUser(user)) { throw new Error('the office reported an invalid SSH target for the VM'); }
    const knownHosts = writeKnownHosts(this.tmp, c.ip, c.hostKeys);
    const t: SshTarget = { ip: c.ip, user, key, knownHosts };
    out.info(`→ Connecting to the VM (${user}@${c.ip}) …`);
    const probe = await waitForSsh(t, {
      attempts: envInt('AUTODEV_REMOTE_SSH_ATTEMPTS', 12),
      delayMs: envInt('AUTODEV_REMOTE_SSH_DELAY_MS', 5_000),
      isCancelled: () => this.cancelSent,
    });
    if (probe.code !== 0) { throw new Error(`could not reach the VM over SSH: ${redactSecrets(probe.stderr.trim()).slice(0, 300) || `exit ${probe.code}`}`); }

    const forwarded = { github: false, provider: false };
    if (creds.github) {
      const r = await sshExec(t, REMOTE_GH_LOGIN_CMD, { input: `${creds.github.token}\n`, timeoutMs: 60_000 });
      if (r.code === 0) { forwarded.github = true; out.plain('  ✓ GitHub login forwarded'); }
      else { out.warn(`  ⚠ GitHub login on the VM failed (${redactSecrets(r.stderr.trim()).slice(0, 200)}) — using your Pixel Office saved GitHub connection`); }
    }
    if (creds.providerFiles.length) {
      let all = true;
      for (const f of creds.providerFiles) {
        let data: Buffer;
        try { data = f.content ?? fs.readFileSync(f.local); } catch { all = false; break; }
        const r = await sshExec(t, remoteWriteFileCmd(f.remote), { input: data, timeoutMs: 60_000 });
        if (r.code !== 0) { all = false; out.warn(`  ⚠ copying ~/${f.remote} failed (${redactSecrets(r.stderr.trim()).slice(0, 200)})`); break; }
      }
      forwarded.provider = all;
      if (all) { out.plain(`  ✓ ${providerLabel(creds.provider)} login forwarded`); }
      else { out.warn(`  ⚠ using your Pixel Office saved ${providerLabel(creds.provider)} connection instead`); }
    }
    if (creds.defaults) {
      const r = await sshExec(t, REMOTE_CONFIG_MERGE_CMD, { input: JSON.stringify(creds.defaults), timeoutMs: 60_000 });
      if (r.code !== 0) { out.warn(`  ⚠ could not copy your default runner/model (${redactSecrets(r.stderr.trim()).slice(0, 200)})`); }
    }
    // Always replace the image's baked-in global identity: the agent's commits carry the user's author.
    {
      const r = await sshExec(t, REMOTE_GIT_IDENTITY_CMD, { input: `${author.name}\n${author.email}\n`, timeoutMs: 60_000 });
      if (r.code === 0) { out.plain(`  ✓ Git author set: ${author.name} <${author.email}>`); }
      else { out.warn(`  ⚠ could not set the git author on the VM (${redactSecrets(r.stderr.trim()).slice(0, 200)})`); }
    }
    if (bundle) {
      const size = fs.statSync(bundle.file).size;
      out.plain(`  ↑ uploading your local checkout (${(size / 1024 / 1024).toFixed(1)} MB)`);
      const r = await sshExec(t, remoteWriteFileCmd(REMOTE_BUNDLE_REL), { inputFile: bundle.file, timeoutMs: 30 * 60_000 });
      if (r.code !== 0) { throw new Error(`uploading the repo bundle failed: ${redactSecrets(r.stderr.trim()).slice(0, 300)}`); }
    }
    const readyBody: Record<string, unknown> = { repo_source: bundle ? 'bundle' : 'github', forwarded };
    if (bundle) { readyBody['bundle_ref'] = bundle.ref; }
    const next = await this.api!.clientReady(this.slug, run.id, readyBody);
    out.ok('✓ VM ready — the agent is starting');
    return next;
  }
}

/** origin's default branch via `gh repo view` (best effort), else ''. */
async function ghDefaultBranch(repoUrl: string): Promise<string> {
  const m = repoUrl.match(/github\.com\/([\w.-]+\/[\w.-]+)$/);
  if (!m) { return ''; }
  const r = await runProc('gh', ['repo', 'view', m[1], '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name'], {
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' }, timeoutMs: 15_000,
  });
  const b = r.code === 0 ? r.stdout.trim() : '';
  return isSafeBranchName(b) ? b : '';
}

/**
 * Entry point for both commands. Owns the process: signals go through
 * core/shutdown (Ctrl-C → POST cancel once → clean up → exit 130).
 */
export async function runRemoteCommand(workspacePath: string | undefined, opts: RemoteRunOptions): Promise<void> {
  const cwd = workspacePath ? path.resolve(workspacePath) : process.cwd();
  const sess = new RemoteSession(cwd, opts);
  // Cancelling needs room for an in-flight create + the cancel POST; the
  // generic 3s budget is too tight (AUTODEV_SHUTDOWN_TIMEOUT_MS still wins).
  installShutdownSignals(process.env['AUTODEV_SHUTDOWN_TIMEOUT_MS'] ? {} : { timeoutMs: REMOTE_SHUTDOWN_MS });
  onShutdown('remote-run: cancel', (reason, remainingMs) => sess.onSignal(reason, remainingMs));
  onShutdown('remote-run: cleanup', () => sess.cleanup());
  process.on('exit', () => sess.cleanup());
  const stopStdin = opts.cancelStdin ? watchStdinCancel(sess) : () => { /* no control channel */ };
  let code = 1;
  try {
    code = await sess.run();
  } catch (e) {
    const msg = redactSecrets((e as Error)?.message ?? String(e));
    if (opts.json) {
      process.stderr.write(`✗ ${msg}\n`);
      process.stdout.write(JSON.stringify({ runId: sess.runId, status: 'error', outcome: null, pullRequest: null, error: msg, exitCode: 1 }) + '\n');
    } else {
      log.error(`✗ ${msg}`);
    }
    code = 1;
  }
  sess.finished = true;
  stopStdin();
  await requestShutdown('remote run finished', code);
}

const REMOTE_SHUTDOWN_MS = 12_000;

/**
 * `--cancel-stdin`: a `cancel` line → graceful cancel (exit 130); stdin EOF while
 * the run is live → the parent is gone, cancel too (exit 143) so no VM is left
 * running until its hard limit. Works the same on every OS.
 */
export function watchStdinCancel(sess: { finished: boolean }, input: NodeJS.ReadableStream = process.stdin): () => void {
  let stopped = false;
  const rl = readline.createInterface({ input, terminal: false });
  rl.on('line', (line) => {
    if (stopped || sess.finished) { return; }
    if (line.trim().toLowerCase() === 'cancel') { void requestShutdown('cancel requested', 130); }
  });
  rl.on('close', () => {
    if (stopped || sess.finished) { return; }
    // The parent is gone, so its stdout/stderr pipes may be too: an EPIPE on a
    // progress line must not crash us before the cancel POST goes out.
    for (const s of [process.stdout, process.stderr]) { s.on('error', () => { /* reader gone */ }); }
    void requestShutdown('SIGTERM', 143);
  });
  return () => {
    if (stopped) { return; }
    stopped = true;
    rl.close();
    try { (input as NodeJS.ReadStream).destroy?.(); } catch { /* ignore */ }
  };
}
