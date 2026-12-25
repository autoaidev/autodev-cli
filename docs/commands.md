# Command reference

Every `autodev` command and flag, generated from the commander definitions in
`src/cli.ts` and `src/commands/*.ts` (v1.4.221). Run `autodev <command> --help` for the
same text in your terminal.

Unless noted, `[path]` is the workspace directory and defaults to the current directory.

- [Top-level shortcut](#top-level-shortcut)
- Workspace: [`init`](#autodev-init-path) · [`start`](#autodev-start-path) · [`pr`](#autodev-pr-preparepublishstatus-path) · [`status`](#autodev-status-path) · [`config`](#autodev-config-path) · [`tail-output`](#autodev-tail-output-path) · [`cleanup`](#autodev-cleanup)
- Office: [`login`](#autodev-login) · [`office`](#autodev-office-slug) · [`connect`](#autodev-connect-path) · [`mcp-operate`](#autodev-mcp-operate-path) · [`deprovision`](#autodev-deprovision-path)
- Runners and models: [`providers`](#autodev-providers) · [`defaults`](#autodev-defaults) · [`models`](#autodev-models)
- MCP: [`mcp list|add|remove|resync|enable|disable|catalog|demo-key|gimp-install-plugin|detect|doctor`](#autodev-mcp)
- Sessions: [`sessions`](#autodev-sessions-path) · [`session-show`](#autodev-session-show-id) · [`resume`](#autodev-resume-sessionid-path)
- Backup: [`export`](#autodev-export-path) · [`import`](#autodev-import-zipfile-destpath)
- IDE: [`up`](#autodev-up-path) · [`launch`](#autodev-launch-path)
- [Internal (hidden) commands](#internal-hidden-commands)

Provider ids accepted by `-p/--provider` are `claude-cli`, `claude-tui`, `copilot-cli`,
`copilot-sdk`, `opencode-cli`, `opencode-sdk`, `grok-cli`, `grok-tui`, `grok-acp`, and the
test runner `dummy`. See [providers.md](providers.md).

---

## Top-level shortcut

```
autodev [options] [path]
```

Without a subcommand, `autodev` combines connect + init + IDE launch. It does nothing
(prints help) unless at least one of `--ide`, `--connect` or `--setup-url` is given.
Credentials are bound first so the VS Code extension sees them when it activates.

| Flag | Default | Effect |
|---|---|---|
| `--ide <ide>` | | Init the workspace and launch it in `vscode` or `cursor` |
| `-p, --provider <provider>` | `claude-tui` | Provider written by the implied `init` |
| `--force` | | Overwrite existing files (with `--ide`) |
| `--no-extension` | | Don't auto-install the AutoAIDev extension (with `--ide`) |
| `--connect <wsurl>` | | Bind to a `ws://`/`wss://` URL with `?token=&endpoint=` (same as `connect --url`) |
| `--setup-url <url>` | | Bind using a signed pixel-office setup URL (same as `connect --setup-url`) |
| `--no-resolve-host` | | With `--setup-url`, do not add `credentials.resolve_origin` to the user allowlist |
| `--git` | | Set `gitEnabled=true` |
| `--file-browser` | | Set `enableFileBrowser=true` |
| `--profile <path>` | | Add the path to `customProfileRefs` (same as `init --profile`) |
| `-V, --version` | | Print the version |

```bash
autodev --setup-url='https://app.pixeloffice.org/api/cli/setup/<id>?expires=…&signature=…' --ide=vscode .
```

Init only runs when `--ide`, `--git`, `--file-browser` or `--profile` is present; `--connect`
alone just binds. Binding with `--connect` or `--setup-url` also clears a `pixel-office`
opt-out left by `autodev deprovision` or `mcp disable pixel-office`, like `autodev connect`.

---

## Workspace commands

### `autodev init [path]`

Scaffold a workspace. Creates the directory if needed, writes `TODO.md` (a `## Todo`
heading and a comment, no example task), writes `.autodev/settings.json`, installs
Claude and Copilot hooks, and appends AutoDev's entries to `.gitignore`. See
[configuration.md](configuration.md#what-autodev-init-creates).

| Flag | Default | Effect |
|---|---|---|
| `-p, --provider <provider>` | `claude-tui` | `provider` written to settings |
| `--ide <ide>` | | Install the extension and launch `vscode` or `cursor` afterwards |
| `--no-launch` | | With `--ide`: install the extension but don't open the IDE |
| `--no-extension` | | With `--ide`: skip installing the extension |
| `--no-hooks` | | Don't install agent hooks |
| `--session-name <name>` | | `sessionName` (opencode `--title`, copilot `--name`, shown in the office) |
| `--git` | | `gitEnabled=true` |
| `--file-browser` | | `enableFileBrowser=true` |
| `--profile <path>` | | Reference this file from `PROGRAM.md`: adds it to `customProfileRefs`, resolved against the current directory (also writes the deprecated `profilePath`) |
| `--force` | | Overwrite an existing `TODO.md` and `settings.json` |

Without `--force`, an existing `settings.json` is kept and only the `--git`,
`--file-browser` and `--profile` toggles are patched in. `init` doesn't add
`resumeSession`, so a loop started later resumes its session by default.

```bash
autodev init                           # current directory, claude-tui
autodev init ~/proj -p grok-acp        # pick the runner
autodev init . --git --file-browser
```

### `autodev start [path]`

Run the autonomous task loop: take the first `- [ ]` task under `## Todo` in `TODO.md`,
drive the provider until the task is checked off, repeat. Ctrl+C (or SIGTERM) stops it
gracefully: the loop stops, persistent provider sessions close, steers waiting for the next
turn are written to `TODO.md`, and the office gets the offline notice, all within
`AUTODEV_SHUTDOWN_TIMEOUT_MS` (default 3 s). It then exits with code 130 (SIGINT) or
143 (SIGTERM). A second Ctrl+C exits immediately. Being removed from the office runs
the same shutdown and exits 0.

| Flag | Default | Effect |
|---|---|---|
| `-p, --provider <provider>` | see below | Runner for this run |
| `-m, --model <model>` | see below | Model for this run (applied in memory, never saved) |
| `--todo <file>` | `TODO.md` | Task file, relative to the workspace |
| `--once` | off | Exit when the TODO drains instead of polling forever |
| `--exit-when-done` | off | Remote-run mode (1.7.0): keep polling through the initial empty drain; exit once ≥1 task reached a terminal state and nothing is pending, writing `.autodev/remote-result.json`. Env `AUTODEV_EXIT_WHEN_DONE=1`. Overrides `--once` |
| `--first-task-timeout <min>` | `20` | With `--exit-when-done`: exit 3 when no task arrived within this many minutes (fractional allowed). Env `AUTODEV_FIRST_TASK_TIMEOUT_MIN` (or `AUTODEV_FIRST_TASK_TIMEOUT_MS`) |
| `--session-name <name>` | | Display name (opencode `--title`, copilot `--name`, office) |
| `--force` | | Start even if another live loop owns this workspace (no wait, no refusal) |
| `--remote` | | Run one task on a cloud VM instead of the local loop; takes the [`remote run`](#autodev-remote-run-path) task flags (`--task`, `--office`, `--yes`, …) |

Runner precedence: `-p` > `provider` explicitly set in `.autodev/settings.json` >
`defaultProvider` from `autodev defaults` > `claude-tui`.
Model precedence: `-m` (only for the runner's family) > the workspace `<family>Model` >
your default model for that family > the runner's own default.

Duplicate-loop guards (`--force` skips both):

- Office presence: if `.autodev/ws-presence.lock` names another live process that
  refreshed it in the last 90 seconds, `start` warns and exits 0.
- Root lock (1.6.0): `start` claims `.autodev/harness.lock`, the lock `harness serve` and
  `harness stdio` also take, so one CLI loop runs per workspace even without an office.
  If another live loop or harness holds it, `start` waits up to
  `AUTODEV_SHUTDOWN_TIMEOUT_MS` + 1.5 s (4.5 s by default) for it to exit, then prints
  `… already owns this workspace` and exits **75** (`EX_TEMPFAIL`, "already running").
  A lock whose holder died, is a zombie, has a recycled pid, or stopped refreshing the
  file (30 s on Windows/macOS, 2 min on Linux) is stale and taken over automatically.
- The lock fails open: on a filesystem without hard links it uses an exclusive create
  instead, and any unexpected lock error only warns; the loop then runs without the lock.
- To recover from a lock you know is stale: `autodev start --force`, or delete
  `.autodev/harness.lock`. `AUTODEV_ROOT_LOCK=0` turns the root lock off entirely.
- Not covered: the VS Code extension's in-process loop does not take the root lock, so
  it can still run beside a CLI loop on the same workspace.

Exit codes: 0 normal end (`--once`, office removal, office duplicate), 75 another loop owns
the workspace, 130 SIGINT, 143 SIGTERM, 1 error. With `--exit-when-done`: 0 all tasks done,
2 a task failed or was cancelled, 3 no task arrived in time (see [pr-mode.md](pr-mode.md)).
An explicit `start` also clears the `.autodev/stopped` marker.

Details: [HARNESS-API.md §11](HARNESS-API.md#11-behaviour-changes-in-160).

```bash
autodev start                         # cwd, resolved runner
autodev start ~/proj -p opencode-cli -m anthropic/claude-sonnet-4-5
autodev start . --once --todo BACKLOG.md
autodev start . -p grok-acp --exit-when-done --first-task-timeout 10   # ephemeral remote-run VM
```

### `autodev pr prepare|publish|status [path]`

PR mode by hand (1.7.0). The loop runs the same code (`src/git/prFlow.ts`) for an office
task that carries a git spec; see [pr-mode.md](pr-mode.md). Each prints one JSON object on
stdout and exits 1 with `{"error": …}` (or `{"prError": …}` for publish) on failure.
`--task-id <id>` keys the state file `.autodev/pr/state-<id>.json` (default `manual`);
`--repo <owner/name>` defaults to the github.com repo of `origin`.

| Subcommand | Flags | Effect |
|---|---|---|
| `prepare` | `--base <b>` (required), `--branch <autodev/…>` or `--pr <n>`, `--push`, `--title`, `--draft` | Check out a new `autodev/…` branch from `origin/<base>`, or an open same-repo PR's head. A `--branch` name is kept as given; without one the branch is `autodev/<12 hex>-<title-slug>`. Refuses a dirty tree (scaffold excepted) and an origin that is not the repo. Prints the prepared state |
| `publish` | `--title`, `--body-file <file>`, `--draft`, `--base` (no prepared state) | Commit, push (no force; one `pull --rebase` on non-fast-forward), open the PR or reuse the open one; in edit mode comment on the PR. Prints the `pr` record, or `{"prError":"no changes"}` |
| `status` | `--pr <n>` | `gh pr view --json …` for that PR or the current branch |

### `autodev status [path]`

Summarise the task file (`todoPath`, else `TODO.md`): provider, remaining/todo/active/done
counts, in-progress tasks and the next 10 tasks. Exits 1 if the file doesn't exist.

| Flag | Effect |
|---|---|
| `--all` | Also list completed tasks |

### `autodev config [path]`

Print every setting in `.autodev/settings.json`, merged with defaults, with secrets
masked as `***`:

- any value whose key names a credential (contains `token`, `secret`, `password`,
  `apikey`, `credential`, `authorization`, …, or ends in `key`), e.g. `serverApiKey`,
  `discordToken`, `vncPassword`, `copilotGithubToken`;
- credentials inside URLs: secret query parameters (`?token=`, `api_key`, `signature`, …)
  and `user:pass@` userinfo. `wsUrl` stays readable:
  `wss://host/ws?token=***&endpoint=<slug>`;
- the same, nested, inside objects and arrays such as `mcpServers` (`env`, `headers`,
  `--token`-style `args`).

| Flag | Effect |
|---|---|
| `--user` | Print the user config (`~/.autodev/config.json`) instead, masked the same way |

```bash
autodev config                              # print all (masked)
autodev config --user                       # ~/.autodev/config.json (masked)
autodev config get provider                 # one key
autodev config get wsUrl --reveal           # print the raw value
autodev config get --user mcpCredResolveHosts   # user allowlist, [] when empty
autodev config set provider grok-acp        # write one key
autodev config set taskTimeoutMinutes 60
autodev config set gitEnabled yes           # true/false, 1/0, yes/no, on/off
autodev config set customProfileRefs docs/style.md,docs/api.md   # ["docs/style.md","docs/api.md"]
autodev config set hookEvents.maxSizeMb 100 --user   # ~/.autodev/config.json
autodev config set hookEvents.autoPrune off --user   # never prune hook logs
autodev config set grokRecycle.maxRssMb 2500 --user  # recycle grok above 2.5 GB
autodev config set grokTraceUpload true --user       # let grok upload session traces to xAI
autodev config set claudeTelemetry true --user       # let claude send error reports and feedback
```

- `config set <key> <value> --user`: write a key in `~/.autodev/config.json` instead.
  Keys: `hookEvents.maxSizeMb` (number, `0` disables pruning), `hookEvents.autoPrune`
  (boolean), `grokRecycle.enabled` (boolean), `grokRecycle.maxRssMb` /
  `grokRecycle.maxAgeHours` / `grokRecycle.maxTurns` / `grokRecycle.hardMaxMb` (numbers,
  `0` disables that limit), `grokTraceUpload`, `claudeTelemetry`, `opencodeTelemetry`
  (booleans, default `false`) and `claudeTranscriptDays` (number, default `30`, `0` keeps
  them all). Other keys in the file are kept.

- `config set <key> <value> [path]`: the key must exist in the settings schema; an unknown
  key exits 1. The value is parsed by the type of the key's default:
  - number: rejected if empty, `NaN` or infinite;
  - boolean: `true`/`false`, `1`/`0`, `yes`/`no`, `on`/`off`, any case; anything else is
    rejected;
  - array: a JSON array (`'["a","b"]'`) or a comma-separated list (items trimmed, empty
    items dropped); `[]` or an empty value clears it;
  - object: a JSON object; `{}` or an empty value clears it;
  - string: stored as typed, except `provider` and `fallbackProvider`, which must be a
    known provider id (`fallbackProvider` may be empty to disable it).

  A rejected value prints an error, exits 1 and leaves the file untouched. On success the
  key is added to the file's `_explicit` list (it marks the value as your choice; see
  [configuration.md](configuration.md#workspace-settings-autodevsettingsjson)), a
  deprecated key prints a warning, and the confirmation masks secret values.
- `config get <key> [path] [--reveal]`: print one value, masked like the listing.
  `--reveal` prints it unmasked. Objects and arrays print as JSON.
  `--user` reads the key from `~/.autodev/config.json` instead. `mcpCredResolveHosts`
  prints `[]` when it has not been set.

### `autodev hooks prune [path]`

Prune `.autodev/hooks-events*.jsonl` in the workspace and `~/.autodev/hooks-events*.jsonl`
now, to the configured cap (see [configuration.md](configuration.md#hook-event-log-size)).
Prints each file's size before and after.

- `--max-mb <n>`: use this cap instead (works even when auto-prune is disabled).
- `--no-global`: skip `~/.autodev`.

### `autodev tail-output [path]`

Print the newest captured stdout of the provider CLI (`.autodev/output/<provider>/<id>.txt`,
found through `<provider>.latest`).

| Flag | Effect |
|---|---|
| `--raw` | Print raw bytes (no BOM stripping) |

### `autodev cleanup`

List stale AutoDev temp directories in the system temp folder, or delete them
with `--yes`. The default is a dry run: one line per prefix with the directory
count and total size, then a short summary. With `--yes` the table lists only
directories that were actually removed.

Exit 0 when the scan and any deletes succeed. Exit 1 when `--older-than` is
not a duration, when the temp directory cannot be read, when `TMPDIR` is
refused, or when a delete fails.

`TMPDIR` must be an absolute path and must not be `/`, your home directory, or
any directory that contains your home directory. A relative `TMPDIR` is refused
before anything is listed.

Only direct children of the temp directory are considered, and only the exact
names AutoDev creates:

| Name | Where it comes from |
|---|---|
| `autodev-pr-` + 6 letters or digits | pull-request body files |
| `autodev-mcp-doctor-` + 6 letters or digits | `autodev mcp doctor` |
| `autodev-remote-` + 6 letters or digits | `autodev remote run` |
| `autodev-remote-task-` + 6 letters or digits | the desktop app, one directory per task |
| `autodev-harness-` + 16 lowercase hex digits | harness socket directory |

`mkdtemp` adds those 6 characters. Anything else is left alone, including a
checkout named `autodev-cli`, a folder named `autodev-backup`, and names that
only start with `autodev-`. The grok leader socket (`autodev-grok-<hash>.sock`)
is a file, not a directory, and is not removed. Test leftovers whose names do
not match the table (`graph-smoke-*`, `persona-smoke-*`, `grok-*`, `fixloop-*`,
`mcp-*`, and similar) are not cleaned by this command; sweep those by hand.

Symlinks are never followed. A matching symlink is left in place. A symlink
inside a removed directory is unlinked as a link; the file it points at stays.
Before each child is removed, the parent is stat'ed again: if its device, inode,
or real path changed, or the real path is no longer inside the temp directory,
the delete stops with an error. On Linux the unlink and rmdir calls use the
directory file descriptor opened for the walk, so a parent path replaced after
that check is not followed. On other platforms the last step is still a path
call, so a swap after the check can be followed; the next check stops the rest
of the delete. A same-user program can still replace a name inside a directory
it can write, in the gap between the check and the system call; that call
removes the name and does not follow a link. Directories another user owns,
and directories other users can write, are skipped, and that check runs again
during the delete. A directory that is too deep, too wide, on another device,
owned by someone else, or outside the temp directory is skipped the same way.
The report names that reason on the `unsafe` skip. Windows reports a synthetic
permission mode, so the other-write check is not applied there.

A directory is removed only when the current user owns it and its newest
modification time, among the directory itself and its direct children, is at
least `--older-than` old (default `24h`: `30m`, `2d`, `0s` also work). Files
deeper than those two levels do not refresh the age. On Linux a directory that
is the working directory of a live process, or that has a file or Unix socket
open from one, is skipped. The check reads `/proc` (cwd, open files, and
`net/unix` for socket paths) and compares those paths with the directory's
canonical path, so a temp directory reached through a symlink is still
protected. If `/proc` cannot be read, cleanup prints a warning and uses age
only. macOS and Windows have no equivalent check and rely on age only.

`autodev mcp doctor` checks that MCP servers start. It is a different command;
cleanup is not part of it.

| Flag | Default | Effect |
|---|---|---|
| `--older-than <duration>` | `24h` | Minimum age (`Ns`, `Nm`, `Nh`, `Nd`) |
| `--yes` | off | Delete the matches. Without it, nothing is removed |

```bash
autodev cleanup                 # dry run
autodev cleanup --older-than 2d
autodev cleanup --yes           # delete matches older than 24h
```

---

## Office commands

See [office.md](office.md) for the full flow.

### `autodev login`

Authenticate to a pixel-office server and store a `pat_` token in
`~/.autodev/config.json` (used by `autodev office`) and `~/.autodev/remote.json` (used by
`autodev remote run`), both mode 0600. A preflight (`GET /api/offices`) must pass before the
token is saved. The token is never printed.

| Flag | Default | Effect |
|---|---|---|
| `--url <baseUrl>` | `$AUTODEV_SERVER_URL`, else this workspace's office binding (`.autodev/settings.json` `serverBaseUrl`), else the last login, else `https://app.pixeloffice.org` | Server |
| `--email <email>` | prompted | Account email |
| `--password <password>` | prompted, hidden | Account password |
| `--token <pat_…>` | | Store a pasted token instead of logging in |
| `--name <name>` | `autodev-cli <hostname>` | Name of the minted token |
| `--token-stdin` | | Read the token from stdin (keeps it out of argv) |
| `--password-stdin` | | Read the password from stdin; needs `--email` |
| `--status` | | Show whether you are logged in, plus the URL and default office. Never prints the token |
| `--json` | | One JSON object: `{loggedIn, url, defaultOffice}` for `--status`, `{loggedIn, url, who, offices}` after a login, `{loggedIn:false, error}` on failure |

Without a TTY, pass `--email` and `--password` (or `--token`).

```bash
autodev login
autodev login --token pat_xxxxxxxx
echo "$PAT" | autodev login --token-stdin --json
autodev login --url https://office.example.com --email you@example.com
```

### `autodev logout`

Delete `~/.autodev/remote.json` and remove the token from `~/.autodev/config.json`.

### `autodev remote run [path]`

Run one task on a fresh cloud VM that Pixel Office provisions. The agent opens the PR as
you, with your local `gh` login and provider login, and the VM is torn down afterwards.
`autodev start --remote` takes the same task flags and does the same thing. Details:
[remote.md](remote.md).

| Flag | Default | Effect |
|---|---|---|
| `--task <text>` / `--task-file <f>` | required | The task |
| `--title <title>` | | Task / PR title |
| `--office <slug>` | `remote.json` `defaultOffice`, else the workspace's office | Office that owns the run. The first one you pass is remembered |
| `--repo <url>` | this checkout's `origin` | GitHub repo |
| `--base <branch>` | the current branch's upstream, else origin's default branch | PR base |
| `-p, --provider <p>` | your default runner's family, else `claude` | `claude`, `grok`, `opencode` or `copilot` |
| `-m, --model <m>` | not sent | Model. Without it, the VM uses your local default runner/model, which is copied over |
| `--keep-vm` | | Keep the VM after the task |
| `--max-minutes <n>` | server default | Time limit |
| `--yes` | | Forward local logins without asking |
| `--managed-creds` | | Forward nothing; use the connections saved in Pixel Office |
| `--no-local-state` | | Ignore uncommitted / unpushed work; the VM clones from GitHub |
| `--json` | | Print one final JSON object on stdout; progress goes to stderr |
| `--dry-run` | | Resolve and print the plan only: office, repo, base, provider, local-state mode and what would be forwarded. No office call, no VM, no bundle, no writes; exits 0. With `--json`: `{office, repo, base, provider, model, localState:{mode, summary}, forward:{github, provider, gitAuthor, defaults}, notes, consentNeeded}` |

Exit codes: `0` the run succeeded and a PR was opened, `1` anything else, `130` / `143`
interrupted (the run is cancelled first).

### `autodev office <slug>`

Run a whole office: create a workspace per character, bind it, start one `autodev start`
child per character, and keep polling for new characters.

| Flag | Default | Effect |
|---|---|---|
| `--url <baseUrl>` | `$AUTODEV_SERVER_URL`, else `autodev login` config | Server |
| `--token <token>` | `$AUTODEV_OFFICE_TOKEN`, `$AUTODEV_PAT`, else login config | `pat_` token |
| `--base-dir <dir>` | `$AUTODEV_WORKSPACE_ROOT/<slug>`, else config `workspaceRoot/<slug>`, else `~/.autodev/offices/<slug>` | Office folder |
| `-p, --provider <provider>` | each character's provider, else `defaultProvider`, else `claude-cli` | Force one runner for all |
| `-m, --model <model>` | each character's model, else your default, else the runner's | Force one model for all |
| `--interval <seconds>` | `15` | Poll interval for new characters; `0` disables the watcher |
| `--no-watch` | | Don't watch for new characters after the first launch |
| `--leader` | | Before spawning, make sure the office has a team leader: an existing one is kept, else the server picks the best-suited character or adds a dedicated **Lead** (which is then started like the rest). Remembered on the office. Owner-only |
| `--no-leader` | | Don't add a team leader. An existing leader is kept (change or clear it with `--set-leader` / `--clear-leader`, the web UI or the app) |
| `--set-leader <agent>` | | Make this character the team leader and **exit** (no workspace, no loops). `<agent>` is a name, slug or id, case-insensitive; a name two characters share is refused with the list. Owner-only. Exit `1` on any failure, or when someone else changed the leader first |
| `--clear-leader` | | Remove the team leader and exit. Also turns the office's "include a team leader" preference off, so the next plain `autodev office <slug>` doesn't add a new one. Owner-only |

With neither `--leader` nor `--no-leader`, the office's saved preference decides: a leader
is ensured only when the office has `withLeader` set to true, otherwise nothing happens.
The leader step never stops the launch; a failure (not the owner, an older server) prints a
warning and the office runs without one. The leader is marked with `★` in the output.
`--set-leader` / `--clear-leader` change the leader at any time; they can't be combined with
each other or with the launch-only flags (`-p`, `-m`, `--base-dir`, `--interval`,
`--no-watch`, `--leader` / `--no-leader`), which are refused rather than ignored. Running loops are not restarted; the server
tells the old and the new leader. See [office.md](office.md#the-leader-agent).

Ctrl+C sends SIGINT to every loop, waits for each one's graceful shutdown (loops
still running after `AUTODEV_SHUTDOWN_TIMEOUT_MS` + 2 s are killed), then exits; a second
Ctrl+C exits immediately (code 130).

```bash
autodev office my-team
autodev office my-team -p grok-acp --interval 30
autodev office my-team --base-dir /srv/agents/my-team --no-watch
autodev office my-team --leader
autodev office my-team --set-leader ada      # Ada leads from now on
autodev office my-team --clear-leader        # no leader
```

### `autodev connect [path]`

Bind the workspace to one pixel-office character. One of `--url` or `--setup-url` is
required.

| Flag | Effect |
|---|---|
| `--url <wsurl>` | `wss://host/ws?token=<api_key>&endpoint=<slug>` |
| `--setup-url <url>` | Signed setup URL from the office UI; credentials are fetched from it |
| `--session-name <name>` | `sessionName` |
| `--file-browser` | `enableFileBrowser=true` |
| `--mcp-only` | MCP-only agent: `mcpOnly=true`, `autoStartLoop=false` (unless you set `autoStartLoop` yourself after an earlier `--mcp-only`), and the operator bridge is written into provider configs (no loop needed). Prints which bridge command was written, and whether automatic wake was turned on |
| `--session-wake` / `--no-session-wake` | Office messages may / may not start turns in your own session here. With `--mcp-only` in a terminal it is on unless you turned it off before; see [office.md](office.md#hearing-from-the-office-in-an-idle-session) |
| `--no-resolve-host` | Do not add `credentials.resolve_origin` from a `--setup-url` payload to the user allowlist. Without the flag, a valid origin is appended. See [mcp.md](mcp.md#servers-the-office-pushes) |

Writes `wsUrl`, `serverBaseUrl`, `serverApiKey`, `webhookSlug`, `hooksEnabled=true` and
`autoStartLoop=true`, installs hooks, syncs MCP configs, and applies Claude permissions.
`--mcp-only` writes `mcpOnly=true` and `autoStartLoop=false` instead, so the VS Code
extension does not start a loop next to the bridge. If you then run
`autodev config set autoStartLoop true` (or `false`), a later `connect --mcp-only`
leaves that value, and so does a plain `connect`. A plain `connect` on a folder that
is already MCP-only keeps the loop off. An attached folder stays off. The bridge command is `autodev mcp-operate .` when `autodev` is a
real install on PATH (a global install or the desktop app's `~/.autodev/bin/autodev`
shim), and `npx -y autodev-cli@latest mcp-operate <folder>` otherwise (`cmd /c npx …` on
Windows). One line names which form was written. At the end, `--mcp-only` also says
whether automatic wake is on; if it is not, the line says why: not a real terminal,
running inside an AI session, or you declined it.
It doesn't add `resumeSession`, so a loop started later resumes by default. If
`disabledBuiltinMcp` contains `pixel-office` (from `autodev deprovision` or
`mcp disable pixel-office`), `connect` removes it, so the office MCP server comes back.

```bash
autodev connect --setup-url='https://app.pixeloffice.org/api/cli/setup/<id>?expires=…&signature=…' .
autodev connect --url='wss://app.pixeloffice.org/ws?token=<api_key>&endpoint=<slug>' --mcp-only .
```

### `autodev mcp-operate [path]`

Run the MCP server that operates a pixel-office character. It proxies the office
operator MCP (`<origin>/api/office-mcp`) and adds the client-side tools `wait_for_events`,
`ask_user` and the project-graph `graph_*` tools. Speaks stdio by default. Usually
launched by the `pixel-office` entry that the MCP sync writes; see [mcp.md](mcp.md#the-pixel-office-entry).
In Claude Code `wait_for_events` can wait in the background and wake the session, if you turn that on; see
[office.md](office.md#hearing-from-the-office-in-an-idle-session).

| Flag | Default | Effect |
|---|---|---|
| `--url <url>` | from the workspace binding | Operator MCP URL |
| `--key <apiKey>` | workspace `serverApiKey` | Character API key (Bearer) |
| `--http-port <port>` | | Serve Streamable HTTP at `http://<host>:<port>/mcp` instead of stdio |
| `--http-host <host>` | `127.0.0.1` | Bind address for `--http-port` |
| `--no-worker` | | Never run the [office worker](office.md#the-office-worker), whatever `officeWorker` says |
| `--no-socket` | | Don't open the presence WebSocket (poll-only presence) |
| `--file-browser` | | Serve the office file browser |
| `--git` | | Serve the office git panel |
| `--vnc` | | Serve VNC remote-desktop sessions |
| `--rdp` | | Serve RDP remote-desktop sessions |
| `--mcp-update` | | Honor `mcp_update` frames (write office-supplied MCP config) |
| `--skill-update` | | Honor `skill_update` frames (write `.claude/skills/<slug>/SKILL.md`) |

Each capability also turns on when the matching workspace setting is true
(`enableFileBrowser`, `gitEnabled`, `vncEnabled`, `rdpEnabled`, `mcpUpdateEnabled`,
`skillUpdateEnabled`).

```bash
autodev mcp-operate .     # inside a bound workspace
claude mcp add pixel-office-<agent-slug> -- autodev mcp-operate --key <api_key> --url https://app.pixeloffice.org/api/office-mcp
autodev mcp-operate . --http-port 7801     # for an opencode `type: remote` MCP
```

### `autodev deprovision [path]`

Remove the `pixel-office` / `pixel-office-*` MCP servers and `mcp__pixel-office…`
permission rules from global configs (`~/.claude.json`, `~/.claude/settings.json`,
`~/.copilot/mcp-config.json`) and from the workspace (`.mcp.json`, `.vscode/mcp.json`,
`opencode.json`, `.autodev/copilot-mcp.json`, `.claude/settings*.json`, `.grok/config.toml`).

| Flag | Effect |
|---|---|
| `--dry-run` | Report what would change, write nothing |
| `--no-workspace` | Only clean the global layers |

On a workspace that is still bound to an office (and without `--no-workspace`), it also
adds `pixel-office` to `disabledBuiltinMcp`, so the next MCP sync doesn't re-create the
entry. The binding (`wsUrl`) is kept, so the loop, hooks and presence keep working. To undo,
run `autodev mcp enable pixel-office`. An explicit bind with `autodev connect`
(`--url`/`--setup-url`) or the top-level `--connect`/`--setup-url` also clears it, but only
when it binds a *different* `wsUrl`; re-running `connect` with the same URL (for example a
container that connects on every start) keeps the opt-out. `autodev office` re-binds on
every launch and never clears it.

---

## Runners and models

### `autodev providers`

List every runner with install and sign-in status on this machine, plus your defaults.
"Signed in" is a presence check (credential file or env var), not a live login. The
resolved binary path is printed under each installed runner. Grok is found the same way
the runner finds it: `GROK_BIN`, then `$GROK_HOME/bin/grok`, then `~/.grok/bin/grok`, then
`grok` on `PATH`; it counts as signed in with `$GROK_HOME/auth.json` (default `~/.grok`).

| Flag | Effect |
|---|---|
| `--json` | Machine-readable output (used by the desktop app; always includes `dummy`). Each row has a `binPath` field (`""` when not found) |
| `--all` | Include internal test runners (`dummy`) |

### `autodev defaults`

Show or set the global default runner and model in `~/.autodev/config.json`
(`defaultProvider`, `defaultModels.<family>`). These apply only when an agent has no runner
or model of its own and are never written into a workspace.

| Flag | Effect |
|---|---|
| `-p, --provider <id>` | Default runner; `""` clears it |
| `-m, --model <id>` | Default model for the default runner's family; `""` = the runner's own default. Requires a default runner |
| `--clear` | Remove the default runner and all default models |
| `--json` | Print the resulting defaults as JSON |

```bash
autodev defaults                                # show
autodev defaults -p grok-acp -m grok-4  # set both
autodev defaults -m ""                          # back to the runner's own model
autodev defaults --clear
```

### `autodev models`

List the model catalog per provider family (id, label, context window). Grok queries the
xAI models API live and falls back to a static list; other families use a static list.

| Flag | Effect |
|---|---|
| `--json` | JSON output (the shape the app consumes) |

---

## `autodev mcp`

Manage the workspace's MCP servers. `.mcp.json` is the source of truth; every change is
synced to all provider configs. Details in [mcp.md](mcp.md).

| Subcommand | Effect |
|---|---|
| `list [path] [--json] [--reveal]` | Name, kind (`builtin`/`user`), enabled, transport, detail. Secret URL parameters and `--token`-style args are masked. `--json` prints the entries with secret `env`/`headers` values, URL credentials and args masked; add `--reveal` (with `--json`) for raw values |
| `add <name> [path]` | Add a user server (flags below). Built-in names are refused |
| `remove <name> [path]` (alias `rm`) | Remove a user server. Built-ins can only be enabled/disabled |
| `resync [path]` | Re-run the sync; also migrates `blender`/`gimp` entries to the current catalog |
| `enable <name> [path]` | Enable a user server or the `pixel-office` built-in |
| `disable <name> [path]` | Disable; user entries move to `.autodev/mcp-disabled.json` with their config. The four core built-ins can't be disabled |
| `catalog [--json]` | Known servers for the app/extension picker |
| `demo-key [--json] [--server <id>]` | Fetch a free 24-hour demo key (default server `syntheticmem`). Writes nothing |
| `gimp-install-plugin [dir]` | Install the GIMP 3.x MCP plugin + client into a GIMP config dir (default: newest `3.*`). It doesn't start the plugin; see [mcp.md](mcp.md#creative-apps-blender-gimp) |
| `detect [path] [--json] [--enable blender\|gimp] [--gimp-client <path>]` | Detect Blender/GIMP; `--enable` writes and syncs their MCP server |
| `doctor [path] [--json] [--repair] [--timeout <sec>] [--deadline <sec>] [--no-version-probe] [--probe-third-party]` | Check that the AutoDev and npx MCP entries will start: what npx really runs (an incomplete npx copy, an old global `autodev`), the CLI version their `mcp-operate` arguments need, node/npx, Claude Code's connect timeouts. Runs only AutoDev's own CLI and PATH's `node` (`--version`), never anything from the folder; `--no-version-probe` starts no process, `--probe-third-party` also starts other npx servers. npm's cache comes from npm's config files, not the folder's `.npmrc`. `--repair` deletes only idle, incomplete autodev-cli installs in your npx cache. Exit 1 when something is broken; see [mcp.md](mcp.md#checking-that-the-servers-start-autodev-mcp-doctor) |

`mcp add` flags:

| Flag | Default | Effect |
|---|---|---|
| `--command <c>` | | stdio launcher (`npx`, `uvx`, `python`, …) |
| `--arg <a>` | `[]` | stdio argument, repeatable. Use `--arg=-y` for values starting with `-` |
| `--env <kv>` | `[]` | stdio `KEY=VALUE`, repeatable |
| `--url <u>` | | Remote endpoint |
| `--header <kv>` | `[]` | Remote header `KEY=VALUE`, repeatable |
| `--sse` | http | Remote transport is SSE |
| `--key <k>` | | Bearer key for a known remote catalog server |
| `--demo-key` | | Fetch an ephemeral key for a known remote catalog server |

`--command` and `--url` are mutually exclusive. With neither, `<name>` must be a remote
catalog id (currently `syntheticmem`) and `--key` or `--demo-key` is required.

`mcp add` refuses a built-in name (`memory`, `playwright`, `sequential-thinking`,
`computer-use-mcp`, `pixel-office`, or any entry tagged `builtin` in `.mcp.json`) and exits 1.
The core servers are always on, so add yours under a different name. For `pixel-office`, use
`autodev mcp enable pixel-office` / `disable pixel-office`.

```bash
autodev mcp add fs --command npx --arg=-y --arg @modelcontextprotocol/server-filesystem --arg /srv/data
autodev mcp add tracker --url https://mcp.example.com/mcp --header "Authorization=Bearer <token>"
autodev mcp add events --url https://mcp.example.com/sse --sse
autodev mcp add syntheticmem --key agt_xxxxxxxx
autodev mcp disable fs
autodev mcp detect --enable blender
```

---

## Sessions

### `autodev sessions [path]`

List provider sessions for the workspace (id, name, last updated).

| Flag | Effect |
|---|---|
| `--json` | JSON output |
| `--all` | All workspaces on this machine (ignores `[path]`); includes provider and cwd |
| `-p, --provider <provider>` | Only `claude`, `opencode`, `grok` or `copilot` |

### `autodev session-show <id>`

Print a session transcript as a normalized message list.

| Flag | Default | Effect |
|---|---|---|
| `-p, --provider <provider>` | | Family: `claude`, `grok`, `opencode`, `copilot` |
| `--json` | | JSON output |
| `--file <file>` | | Explicit transcript file (claude), skips the id lookup |
| `--cwd <cwd>` | | Workspace hint (grok), speeds up lookup |
| `--limit <n>` | `400` | Maximum messages |

```bash
autodev sessions --all -p grok --json
autodev session-show 3f2c… -p claude --limit 50
```

### `autodev resume <sessionId> [path]`

Set `resumeSession=true`, set `provider`, and store the session id in
`.autodev/session-state.json` so the next `start` resumes it.

| Flag | Default | Effect |
|---|---|---|
| `-p, --provider <provider>` | the workspace `provider` | Provider id to resume under (e.g. `claude-cli`) |

---

## Backup

### `autodev export [path]`

Write an agent backup ZIP: workspace state plus portable provider session traces.

| Flag | Default | Effect |
|---|---|---|
| `-o, --output <file>` | `<workspace>/agent.zip` | Destination |

### `autodev import <zipFile> [destPath]`

Restore a backup ZIP into `destPath` (default: cwd) and rewrite session traces for the new
location.

| Flag | Effect |
|---|---|
| `--ide <ide>` | Open the restored workspace in `vscode` or `cursor` |
| `--no-extension` | With `--ide`: don't install the extension |

---

## IDE launchers

### `autodev up [path]`

`init` and launch in an IDE.

| Flag | Default | Effect |
|---|---|---|
| `--ide <ide>` | | `vscode` or `cursor` |
| `-p, --provider <provider>` | `claude-cli` | Provider written by init (note: differs from `init`'s `claude-tui`) |
| `--no-extension` | | Skip installing the extension |
| `--force` | | Overwrite existing files |

### `autodev launch [path]`

Open an existing workspace in an IDE without init.

| Flag | Effect |
|---|---|
| `--ide <ide>` | `vscode` or `cursor` |
| `--no-extension` | Skip installing the extension |

---

## Internal (hidden) commands

Not shown in `--help`; used by the desktop app and the loop.

| Command | Purpose |
|---|---|
| `kill-tree <pid>` | Force-kill a process tree (cross-platform, best effort) |
| `leader-stop <root>` | Reap the grok leader daemon for a workspace (pids in `.autodev/leader.json`) |
| `grok-keepalive --socket <path> --cwd <path> --sid-file <path> --bin <path> [--seed <id>]` | Hold a grok leader session warm; spawned detached by the loop |
