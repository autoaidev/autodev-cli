# PR mode

From 1.7.0 an office task can carry a **git spec**. The loop then does the task on its
own branch and, when the task is done, commits, pushes and opens (or updates) a GitHub
pull request. The CLI does all of the git work; the model never pushes. The design is
pixel-office `docs/REMOTE-PR-WORKFLOW.md` (decisions D2, D3, D10, D11, D12, D16 and
contracts 5.1 to 5.4). The code is `src/git/prFlow.ts`.

## The git spec (office → CLI)

The office's loop-agent task frame carries it as `metadata.git`:

```json
{"mode":"pr","repo":"owner/name","base":"main","branch":"autodev/acme/3f2a9c1d-add-health-endpoint",
 "prNumber":null,"draft":false,"pushOnPrepare":false,
 "officeTaskUrl":"https://app.example/office/acme?task=3f2a9c1d","title":"Add /health endpoint"}
```

- `prNumber` set: edit mode. The loop checks out that PR's head branch (`branch` is ignored).
- A supplied `branch` is kept verbatim, on a public repository and on a private one.
- No `branch`: the CLI chooses `autodev/<12 hex>-<title-slug>`. The hex is random,
  not derived from a task id. A later prepare of the same task reuses that name.
  See [Public repositories](#public-repositories).
- `pushOnPrepare: true`: the branch is pushed right after it is created.
- `startFrom: "head"`: a new branch starts from the current HEAD instead of `origin/<base>`.
  A `--remote` run uses this when the VM was cloned from your bundled local work
  ([remote.md](remote.md)). The PR still targets `base`. Commits are counted from the
  merge-base with `origin/<base>`, so the bundled commits count. Ignored in edit mode and
  when the branch already exists on origin.

The spec is validated strictly (repo `owner/name`, safe branch names, new branches must
start with `autodev/`) and saved in `.autodev/pr/specs.json` under the TODO task id, so it
survives a restart. An invalid spec is not dropped: the task fails with `prError`.

## What the loop does

1. **Before the first turn** (prepare): `origin` must be `github.com/<repo>` (https or ssh),
   otherwise the task fails. Scaffold changes are hidden from git (below); any other
   uncommitted change fails the task with "working tree has uncommitted changes". Nothing
   is stashed or reset. If `user.name` / `user.email` are unset, the repo gets
   `AutoDev Agent <autodev-agent@users.noreply.github.com>`. New work: fetch `base`, then
   `checkout -B <branch> origin/<base>` (an existing remote branch of that name is
   continued instead). Edit mode: `gh pr view` must say OPEN and same-repo, and the head
   must not be the repository's default branch (`gh repo view`); the head branch is checked
   out. The result, including the branch checked out before, is saved in
   `.autodev/pr/state-<task-id>.json` (0600). A retry or restart of the same task checks the
   saved branch out again (refusing non-scaffold changes) instead of assuming HEAD is on it.
2. **Every turn** gets a PR-mode block: the branch and base, "do not push or open PRs
   yourself", "write a title (first line) and a markdown body to `.autodev/pr/PR.md`", and
   "keep QA output (screenshots, review notes) under the ignored `.autodev/`; never commit
   ad-hoc `docs/` folders of screenshots".
3. **After the task is done** (agent-marked or force-marked), before `task_done`
   (publish): `git add -A` and commit, push with `-u` (never force; on a non-fast-forward,
   one `pull --rebase` and a retry), then `gh pr create` (or reuse the open PR for that
   head), or `gh pr comment` in edit mode. Title and body come from `.autodev/pr/PR.md`,
   else the spec title / task text and the final output (up to 4000 characters). On a
   private repository a footer names the agent and the task. On a public repository
   that footer and the `Office-Task` commit trailer are omitted, and title, body and
   commit messages are scrubbed of URLs on the configured host. All published text goes
   through `redactSecrets`. A local checkout then switches back to the branch it was on before
   prepare and the skip-worktree bits are cleared (only when no non-scaffold change is
   left); a deployer fresh clone stays on the PR branch.

If prepare fails, the task fails (`task_fail` with `reason: "pr_prepare_failed"` and
`prError`) and is moved to `## Failed`. A publish failure never fails the task: `task_done`
carries `prError` instead of `pr`.

### `task_done` additions

```json
"pr": {"url":"https://github.com/o/r/pull/7","number":7,"repo":"o/r","branch":"autodev/...","base":"main",
       "state":"open","created":true,"updated":false,"headSha":"abc123","commits":2},
"prError": "no changes"
```

`commits` counts the commits made since prepare. Nothing to commit and no new commits gives
`prError: "no changes"` and no PR.

## Public repositories

Visibility is read at prepare. Publish reads it again unless the saved value is
already `public` (a repository that was private at prepare and is public at
publish then follows the public rules). GitHub:
`gh api --hostname github.com repos/{owner}/{repo} --jq '{visibility:.visibility,private:.private}'`.
`--hostname github.com` keeps `GH_HOST` from sending that lookup to another host.
The repository counts as private only when `visibility` is `private`, or when
`private` is true and `visibility` is absent. `public` and `internal` are public
even if `private` is true — GitHub sets that flag on internal repositories.
A failed lookup and an empty body are public.

On a public target:

- The commit message has no `Office-Task` trailer. Commit messages already on the
  branch lose that trailer and links to the configured host before the push.
  The task id stays in the local state file the CLI reports back; it is not written to git.
- The pull request body and edit-mode comment have no agent/task footer.
- A supplied branch name is kept. When the spec has no branch, the CLI chooses
  `autodev/<12 hex>-<title-slug>`.
- Title, body, and commit text lose URLs whose host is the workspace `serverBaseUrl`
  or `wsUrl`, the user config `baseUrl`, or the task link in the git spec — including
  a subdomain of one of those hosts, and a `host/path` link with no scheme.
  A backtick or quote after a URL is left in place.

`autodev config set prPublicOnly true` forces these rules for every repository
this workspace publishes to. `autodev config set --user prPublicOnly true` does
the same for every workspace. `AUTODEV_PR_PUBLIC=1` (`true` / `yes` / `on`) forces
it for the process. The environment variable wins, then the user key, then the
workspace key.

## Safety rules

- Never pushes the base branch, never force-pushes, never pushes to a repo other than the
  spec's. The raw `remote.origin.url` must name the repo, but every fetch and push goes to
  the explicit `https://github.com/<repo>.git` (`HEAD:refs/heads/<branch>`), so editing
  `origin`'s url or pushurl mid-task cannot redirect it. A `url.*.insteadOf` /
  `pushInsteadOf` rewrite of that URL is honoured only from the global or system git
  config; one in the repository's own config refuses prepare and publish.
- Every `git` / `gh` call is `execFile` with an argument array. Tokens stay in git's and
  gh's own credential stores; error text is scrubbed of URL credentials and secrets.
- Scaffold is never committed. Scaffold is `.autodev/`, `TODO.md`, `DONE.md`, the files the
  profile builder writes (`AGENTS.md`, `CLAUDE.md`, `GROK.md`, `SOUL.md`, `JOURNAL.md`,
  `CONTRACTS.md`, `.github/copilot-instructions.md`) and provider config (`.claude/`,
  `.grok/`, `.mcp.json`, `opencode.json`, `.vscode/mcp.json`, …). Untracked scaffold goes to
  `.git/info/exclude`; tracked scaffold gets `git update-index --skip-worktree`. A tracked
  `AGENTS.md` that the task really should change is therefore not committed.
- If `.autodev/fresh-clone` exists at prepare (a deployer-made clone), everything dirty at
  that moment counts as scaffold. The marker is renamed to `fresh-clone.used`.
- On a fresh clone (either marker name) `autodev init` and the loop write AutoDev's ignore
  entries to `.git/info/exclude`, never to the repository's tracked `.gitignore`.
- A tracked scaffold edit (skip-worktree) is parked before every checkout PR mode makes —
  prepare, the `pull --rebase` fallback and the switch back after publish — and put back
  afterwards, so it never blocks them when the other side changed that file too.
- Edit mode: when a lease-forced push replaces commits that were already on the PR head and
  not made by this run (their rebased copies), the PR comment lists them (`old → new`
  SHA and subject) under **Rewritten commits**.

## `--exit-when-done` (remote-run VMs)

`autodev start --exit-when-done [--first-task-timeout <min>]` (or
`AUTODEV_EXIT_WHEN_DONE=1`) keeps polling through the initial empty drain. It exits once at
least one task reached a terminal state (done, failed or cancelled) and no open or
in-progress line and no running turn is left for 1.5 s, or when no task arrived within the
first-task timeout (default 20 minutes; `AUTODEV_FIRST_TASK_TIMEOUT_MIN`, or
`AUTODEV_FIRST_TASK_TIMEOUT_MS` for tests). It goes through the normal shutdown, so
`task_done` and the offline notice are flushed first.

Exit codes: `0` all done, `2` a task failed or was cancelled, `3` no task arrived, `1` loop
error. Before exiting it writes `.autodev/remote-result.json` (0600):

```json
{"status":"done","taskId":"3f2a9c1d","pr":{"url":"…","number":7,"…":"…"},"prError":null,
 "exitCode":0,"finishedAt":"2026-12-12T10:00:00.000Z","tasks":[{"taskId":"3f2a9c1d","status":"done","pr":{},"prError":null}]}
```

`status` is `done`, `failed`, `no_task` or `error`. `taskId`, `pr` and `prError` describe
the last task that went through PR mode (else the last finished task); `tasks` lists every
finished task.

## By hand

`autodev pr prepare|publish|status` run the same steps from a shell; see
[commands.md](commands.md#autodev-pr-preparepublishstatus-path).

```bash
autodev pr prepare --base main --branch autodev/fix-login
# … edit, optionally write .autodev/pr/PR.md …
autodev pr publish
autodev pr status
```

Not covered yet: the MCP-only agent path (`task.git` over MCP) and team sub-PRs (phase d).
