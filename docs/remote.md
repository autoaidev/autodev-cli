# Remote runs (`--remote`)

`autodev remote run` (or `autodev start --remote`) runs one task on a fresh cloud VM. Pixel
Office provisions the VM through the deployer. The agent pushes and opens the pull request
**as you**, with your local `gh` login and your local provider login. Afterwards the VM is
torn down. The design is pixel-office `docs/REMOTE-PR-WORKFLOW.md` §10 (Jira AUT-54).

```bash
autodev login --url https://app.pixeloffice.org      # once
autodev remote run --office acme --task "Add a /health endpoint"
autodev start --remote --task-file task.md --yes --json
```

## What happens

1. **Office, repo, base.** The office is `--office`, else `defaultOffice` in
   `~/.autodev/remote.json`, else the workspace's office. Without any of these, the command
   lists your offices and stops. The first `--office` you pass becomes the default. The repo
   is `origin` (github.com, https or ssh) unless you pass `--repo`. The base is `--base`, else
   the current branch's upstream, else origin's default branch.
2. **Local work.** A bundle is used if the checkout has non-scaffold uncommitted changes, or
   if no `origin/*` branch contains HEAD. The bundle is HEAD plus a WIP commit of those
   changes (`WIP: local changes (autodev --remote)`). The WIP commit is built in a temporary
   index copied from `.git/index`. Your index, working tree and branches are not changed.
   AutoDev scaffold (`.autodev/`, `TODO.md`, `AGENTS.md`, provider config, …) is left out.
   The commit only exists under `refs/autodev-remote/start` while `git bundle create` runs,
   and the ref is then deleted. The run gets `repo_source:"bundle"` and
   `start_from_head:true`, so the task's PR branch starts from your work. The PR still
   targets the base. `--no-local-state` skips all of this, and the VM clones from GitHub.
3. **What gets forwarded.** The command prints the list, then asks `y/N` the first time for
   each kind. Consent is saved in `remote.json` `consent`. `--yes` skips the question. Without
   a terminal and without saved consent, it refuses.
   - GitHub: the token from `gh auth token`. The prompt names your login.
   - Claude `~/.claude/.credentials.json`, Grok `~/.grok/auth.json`, or opencode
     `~/.local/share/opencode/auth.json` (plus `~/.config/opencode/opencode.json`).
     Copilot logins are not forwarded.
   - `defaultProvider`, `defaultModel` and `defaultModels` from `~/.autodev/config.json`.
     Your default model carries over as a default, not as `-m`. Nothing else from that
     file is sent.

   - Git author: your git identity (`git config user.name` / `user.email`, as resolved in
     the checkout), else `AutoDev Agent <autodev-agent@users.noreply.github.com>`. It
     replaces the VM image's built-in global identity, so the agent's commits carry your
     name. This is always set, including with `--managed-creds`, and needs no consent.

   If a login is missing locally, the run uses the connection saved in Pixel Office and
   says so. `--managed-creds` uses only those.
4. **Key.** `ssh-keygen` creates an ed25519 key for this run in a 0700 temp dir. Only the
   public key goes to the office. The temp dir is deleted when the command ends, including
   on errors and Ctrl-C.
5. **Run.** `POST /api/offices/{slug}/remote-tasks` with `credential_mode:"local"`. The
   command polls every 3 s and prints each status change.
6. **Hand-over.** At `awaiting_client`, the command writes a `known_hosts` file from the
   run's `client.hostKeys` and connects with `StrictHostKeyChecking=yes`,
   `IdentitiesOnly=yes` and `BatchMode=yes` as `headless@<ip>`. It retries for about a
   minute while sshd starts. Every secret goes over the SSH channel's **stdin**, never in
   argv:
   - `gh auth login --with-token && gh auth setup-git`;
   - `umask 077; … cat >` for each provider file (0600);
   - a small `node -e` merge for the config keys;
   - `git config --global user.name/user.email`, with the values read from stdin;
   - the bundle goes to `~/.autodev-remote/repo.bundle`.

   Then `POST …/client-ready {repo_source, bundle_ref?, forwarded}`. If a login can't be
   installed, `forwarded` reports `false` for it and the server falls back to the saved
   connection. If SSH can't connect or the bundle upload fails, the run is cancelled.
7. **Result.** The command polls until `done` (or `kept` with `--keep-vm`) and prints the
   PR URL. Exit `0` when the outcome is `succeeded` and there is a PR, else `1`.
   `--json` prints one object: `{runId, office, status, outcome, branch, pullRequest,
   error, exitCode}`.

`--dry-run` stops after the plan. It makes no office call, creates no VM, writes no
bundle and saves nothing, then exits 0. `--dry-run --json` prints `{office, repo, base,
provider, model, localState:{mode:'bundle'|'github', summary}, forward:{github:{login}|null,
provider:{label, file}|null, gitAuthor:{name, email, source}, defaults}, notes,
consentNeeded}` for the desktop app's confirm dialog. With no login or office, it reports
that in `notes` and still exits 0. It reads your `gh` login, which asks GitHub for your
username.

For the app, `autodev login --token-stdin` / `--password-stdin` keep secrets out of argv.
`autodev login --status --json` returns `{loggedIn, url, defaultOffice}`.

Ctrl-C or SIGTERM sends `POST …/cancel` once, removes the temp dir, and exits 130 / 143
through the shared shutdown path (`core/shutdown.ts`).

Apps should pass `--cancel-stdin` and keep stdin open. Then:

- A `cancel` line on stdin cancels the run, the same as Ctrl-C (exit 130).
- stdin closing while the run is live (the app quit or crashed) cancels it too (exit 143), so no VM is left running until its hard limit.

Windows needs this channel: there, a parent can't send SIGINT/SIGTERM, and `child.kill()` kills the CLI before it can cancel.

A cancel that arrives while the office is still creating the run waits for the run id and then cancels that run. A cancel that arrives before then means no run is created.

## Security

- Tokens and login files are never logged, put in argv, or sent to the office API. Server
  error text goes through `redactSecrets`.
- `remote.json` and every temp file are 0600. The temp dir is 0700 and is deleted when
  the command ends.
- The VM host key is pinned from the office's report. With no usable host key, the command
  does not connect.

## Files

`src/remote/run.ts` (flow), `api.ts` (office client), `localRepo.ts` (repo / bundle),
`credentials.ts` (what is forwarded), `ssh.ts` (key, known_hosts, remote commands),
`remoteConfig.ts` (`remote.json`). Command: `src/commands/remote.ts`. PR side:
`startFrom:"head"` in the git spec ([pr-mode.md](pr-mode.md)).
