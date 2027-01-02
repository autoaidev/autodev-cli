# Configuration

AutoDev reads configuration from three places:

| Where | Scope | Written by |
|---|---|---|
| `<workspace>/.autodev/settings.json` | one agent / workspace | `init`, `connect`, `config set`, `resume`, the office, the extension |
| `~/.autodev/config.json` | the user, all workspaces | `login`, `defaults`, the desktop app |
| environment variables | the process | you, the desktop app, `autodev office` |

Both JSON files hold secrets (office tokens), and the CLI writes them with mode 0600.
Don't commit them; `init` adds `.autodev/` to `.gitignore`.

## Workspace settings: `.autodev/settings.json`

Loaded as built-in defaults overlaid with the file. A missing or invalid file means "all
defaults". The legacy location `.vscode/autodev.json` is still read when
`.autodev/settings.json` doesn't exist, and the next write migrates it.

When `wsUrl` is set, `serverBaseUrl`, `serverApiKey` and `webhookSlug` are always derived
from it (`?token=` → `serverApiKey`, `?endpoint=` → `webhookSlug`).

Edit with `autodev config set <key> <value>` (the value is parsed by the key's type,
including arrays and objects; see [commands.md](commands.md#autodev-config-path)) or by
hand. `autodev config` prints the merged settings with secrets masked.

`config set` also adds the key to an `_explicit` list in the file. That list marks values
you chose, as opposed to defaults a tool copied into the file; the loop's `resumeSession`
default (below) reads it. Don't delete `_explicit`.

### Loop

| Key | Default | Meaning |
|---|---|---|
| `provider` | `claude-tui` | Runner id. `start` only honors it when it is explicitly in the file |
| `todoPath` | `""` | Task file; empty = `<workspace>/TODO.md` |
| `loopInterval` | `30` | Seconds to wait when there are no pending tasks (a pushed task wakes the loop early) |
| `taskTimeoutMinutes` | `30` | A task times out when `TODO.md` hasn't changed for this long |
| `retryOnTimeout` | `false` | On timeout, reset the task to `[ ]` instead of failing it |
| `autoResetPendingTasks` | `true` | Reset `[~]` tasks to `[ ]` when the loop starts |
| `maxTaskAttempts` | `3` | Turns without the task being checked off before it is force-marked done; `0` = never |
| `maxProviderRetries` | `10` | Retries (with backoff) after a provider hard failure (not an outage) |
| `providerOutageMaxMinutes` | `360` | How long to keep waiting for a provider that is down (5xx / unavailable / overloaded / connection errors) before the task fails with `provider_unavailable`; outages don't use the retry budget |
| `maxStrandRetries` | `3` | Resets of a stranded `[~]` task before it is marked blocked |
| `noProgressPauseTurns` | `6` | Pause the loop after this many turns in a row with no progress: no task closed, no new task or message, no commit, no change outside the loop's own files (`.autodev/`, `TODO.md`, `DONE.md`, `SOUL.md`, …). Reported as `loop_paused`; `/resume`, `/retry`, a new task or message, or `/new` resume it. `0` = off |
| `resumeSession` | `false` (one-shot), `true` (loop) | Continue the previous provider session each turn. Loop agents (`start`, `office`) use `true` unless you set it. See [providers.md](providers.md#sessions) |
| `resetSessionEveryNTurns` | `0` | With resume on: write `SUMMARY.md` and start a fresh session every N tasks |
| `sessionName` | `""` | Display name: opencode `--title`, copilot `--name`, shown in the office |
| `autoStartLoop` | `false` | The VS Code extension starts the loop on open. `connect` sets it to `true`. `connect --mcp-only` sets it to `false` so opening the folder does not start a loop beside the bridge. A value you set with `autodev config set autoStartLoop` after the folder is already MCP-only is left as you set it. A plain `connect` keeps a value you set, and keeps an MCP-only folder off. An attached folder stays off |
| `taskCheckInMinutes` | `20` | Minutes without provider activity during a task before the loop sends one check-in reminder; `0`, negative or invalid = 15 |
| `profilePath` | `""` | Deprecated and not read. `init --profile` still writes it, but the path takes effect through `customProfileRefs` |

### Periodic actions and profile

| Key | Default | Meaning |
|---|---|---|
| `autoCompact` / `autoCompactInterval` | `false` / `5` | Ask the agent to compact every N tasks |
| `compactEveryNTasks` | `0` | Alternative compact cadence |
| `pruneTodoEveryNTasks` | `0` | Move `[x]` tasks to `DONE.md` every N tasks |
| `journalLearnEveryNTasks` | `0` | Journal → lessons review every N tasks |
| `skillEveryNTasks` / `memoryEveryNTasks` / `summaryEveryNTasks` | `0` | Skill, memory and summary prompts every N tasks |
| `profileEveryNTasks` | `200` | Re-send the agent profile on resumed sessions every N tasks |
| `enabledProfileSections` | `[]` | Profile sections to include; empty = all |
| `customProfileRefs` | `[]` | Extra `@path` references appended to the profile (`PROGRAM.md`); `init --profile <path>` adds to it |

`0` disables an `…EveryNTasks` action.

### Workspace layout

| Key | Default | Meaning |
|---|---|---|
| `gitIgnoreMode` | `gitignore` | Where AutoDev's ignore entries go. `gitignore` appends them to `.gitignore`. `exclude` writes `.git/info/exclude` (an attached folder). `off` writes no ignore file |
| `attachedFolder` | `false` | This workspace is the user's own project an office character was attached to. AutoDev keeps what it writes under `.autodev/` and does not edit tracked files. Set by the desktop app and `autodev office` |

### Hook delivery

| Key | Default | Meaning |
|---|---|---|
| `hookForwarder` | `poll` | How hook events reach the office. `poll` tails `.autodev/hooks-events.jsonl` every 10 seconds. `bus` forwards each line as the harness [HookBus](architecture.md#hook-events) records it |

### Provider and model

| Key | Default | Meaning |
|---|---|---|
| `claudeModel`, `grokModel`, `opencodeModel`, `copilotModel`, `dummyModel` | `""` | Model per family; empty = the runner's default |
| `fallbackProvider` | `opencode-cli` | Runner to switch to on a rate limit |
| `fallbackProviderEnabled` | `false` | Enable that switch |
| `copilotGithubToken` | `""` | **Secret.** GitHub token, exported as `COPILOT_GITHUB_TOKEN` |
| `mcpStartupTimeoutSec` | `90` | MCP server startup timeout passed to providers |
| `cozempicAutoInit` | `false` | Run `cozempic init` for Claude workspaces |
| `opencodeTimeout`, `opencodeChunkTimeout` | `0`, `0` | opencode HTTP and chunk timeouts in ms; `0` = opencode's default. See below |
| `opencodeCacheEnabled` | `false` | Set `setCacheKey` in opencode's provider options. See below |

For opencode runners, the loop writes non-default values of the three `opencode…` keys into
`provider.<name>.options` (`timeout`, `chunkTimeout`, `setCacheKey`) of every provider
section already in the workspace `opencode.json`, at loop start. The VS Code sidebar does
the same when you change them. Setting a key back to `0`/`false` with the CLI does not
remove a value written earlier; edit `opencode.json` to remove it.

### Office binding

Written by `connect`, `office`, or the top-level `--connect`/`--setup-url`.

| Key | Default | Meaning |
|---|---|---|
| `wsUrl` | `""` | **Secret.** `wss://host/ws?token=<api_key>&endpoint=<slug>` |
| `serverBaseUrl` | `""` | Office origin, derived from `wsUrl` |
| `serverApiKey` | `""` | **Secret.** Character API key, derived from `wsUrl` |
| `webhookSlug` | `""` | Character slug, derived from `wsUrl` |
| `agentId` | `""` | Office agent id (set by the office) |
| `mcpOnly` | `false` | MCP-only agent (`connect --mcp-only`). Also sets `autoStartLoop` false unless you set that key yourself after |
| `exportEnabled` / `exportDailyBackup` | `false` | Allow backup upload on request / daily |

### Capabilities exposed to the office

| Key | Default | Meaning |
|---|---|---|
| `hooksEnabled` | `false` | Forward hook events (`init` and `connect` set `true`) |
| `enableFileBrowser` | `false` | Office file-browser panel |
| `gitEnabled` | `false` | Office git panel and auto-commit |
| `prPublicOnly` | `false` | PR mode treats every target of this workspace as public: no task trailer, no agent footer. A supplied branch name is kept. `autodev config set --user prPublicOnly true` sets the same for every workspace. `AUTODEV_PR_PUBLIC=1` forces it for the process (it wins over both keys). See [pr-mode.md](pr-mode.md#public-repositories) |
| `mcpUpdateEnabled` | `false` | Accept office-pushed MCP servers that run a program. Pushed `http` servers don't need it; see [mcp.md](mcp.md#servers-the-office-pushes) |
| `mcpCredResolveHosts` | `[]` | Extra hosts that may resolve `{"$cred"}` placeholders for this workspace. Empty means only this workspace's office origin, and only over `https` unless the host is loopback. `connect` does not write this key; it appends a setup origin to the user-level list of the same name. See [mcp.md](mcp.md#servers-the-office-pushes) |
| `skillUpdateEnabled` | `false` | Accept a remote `skill_update` (the full assigned skill set). See [providers](providers.md#skills). |
| `vncEnabled`, `vncHost`, `vncPort`, `vncPassword` | `false`, `""`, `5900`, `""` | VNC remote desktop (`vncPassword` is a secret) |
| `rdpEnabled`, `rdpHost`, `rdpPort`, `rdpUsername`, `rdpPassword`, `rdpDomain`, `rdpGuacWsUrl` | `false`, `""`, `3389`, … | RDP via a Guacamole WebSocket; empty `rdpGuacWsUrl` = `ws://<rdpHost>:4567` |
| `hooksScope`, `openCodeHooksEnabled` | `project`, `false` | Legacy; ignored |

The office can change only `skillUpdateEnabled`, and turn `mcpUpdateEnabled` off, remotely
(via a `settings_update` frame).

Three more are not in this file. `autodev config set` keeps them in `~/.autodev/consent.json`,
by folder, because no file in a folder may decide them; here they have no effect:

| Key | Default | Meaning |
|---|---|---|
| `sessionWake` | on once you connect your own session, else `false` | Office messages may start turns in your own session using `mcp-operate`; see [office.md](office.md#hearing-from-the-office-in-an-idle-session) |
| `officeWorker` | `false` | `mcp-operate` runs a separate headless `claude`, permissions bypassed, for office tasks; see [office.md](office.md#the-office-worker) |
| `fileBrowserSecrets` | `false` | The office file browser may read and download files that hold the agent's office key or environment secrets: `.autodev/settings*.json`, `.vscode/autodev.json`, `.env*`, and any file containing the agent key. Off, it refuses them to every request, also under another name (a symlink, a hardlink, a base64 copy of the key), and `rename` cannot move them or the `.autodev`/`.vscode` folders. It guards reading only: whoever may write `.autodev/settings.json` or `.mcp.json` can still redirect the agent. Anyone allowed to browse files can read the agent key once this is on |

### Notifications and MCP

| Key | Default | Meaning |
|---|---|---|
| `discordToken`, `discordChannelId`, `discordOwners` | `""` | Discord notifications and commands; all three are needed. `discordToken` is a secret |
| `disabledBuiltinMcp` | `[]` | Built-in MCP servers to drop. Only `pixel-office` (and optional catalog built-ins) can be disabled; the core servers are always on. Set by `mcp disable` and by `deprovision` on a bound workspace |
| `mcpServers` | `{}` | Legacy; migrated into `.mcp.json` on the next sync |

Inbound e-mail tasks are configured through the `env` of a `zerolib-email` entry in
`.mcp.json`, not through settings (`AUTODEV_EMAIL_RECEIVE_TASKS=true`,
`AUTODEV_EMAIL_ALLOWED_SENDERS`, the `MCP_EMAIL_SERVER_*` IMAP keys). It fails closed: with
no allowed senders, nothing is accepted.

## User config: `~/.autodev/config.json`

| Key | Written by | Meaning |
|---|---|---|
| `baseUrl` | `autodev login` | Pixel-office URL; default `https://app.pixeloffice.org` |
| `token` | `autodev login` | **Secret.** `pat_` personal access token used by `autodev office` |
| `defaultProvider` | `autodev defaults -p`, desktop app | Default runner |
| `defaultModels` | `autodev defaults -m`, desktop app | `{ "<family>": "<model>" }` |
| `defaultModel` | desktop app | Shorthand model for the default runner's family; `defaults -m` replaces it |
| `workspaceRoot` | desktop app | Folder where new offices are created (absolute path) |
| `workspaceLegacyRoots` | desktop app | Older roots still searched for existing offices; never used for new ones |
| `hookEvents.maxSizeMb` | `config set --user`, by hand | Cap per `hooks-events*.jsonl` file, in MB. Default `50`; `0` disables pruning |
| `hookEvents.autoPrune` | `config set --user`, by hand | `false` disables pruning. Default `true` |
| `grokRecycle.enabled` | `config set --user`, by hand | `false` turns off grok process recycling. Default `true` |
| `grokRecycle.maxRssMb` | `config set --user`, by hand | Recycle when the grok process tree uses more memory (MB). Default `1500`; `0` = no memory limit |
| `grokRecycle.maxAgeHours` | `config set --user`, by hand | Recycle a grok process older than this. Default `6`; `0` = no age limit |
| `grokRecycle.maxTurns` | `config set --user`, by hand | Recycle after this many turns. Default `150`; `0` = no turn limit |
| `grokRecycle.hardMaxMb` | `config set --user`, by hand | Hard memory cap checked **during** a turn (MB, RSS + swap). Default `max(2 × maxRssMb, 3500)`; `0` = off |
| `grokRecycle.idleStopMinutes` | `config set --user`, by hand | Stop an idle agent's grok processes after this many minutes with no turn or message; the next task starts them again and restores the session. Default `0` (off) |
| `grokTraceUpload` | `config set --user`, by hand | `true` lets grok upload session traces to xAI. Default `false` (see [Grok session traces](#grok-session-traces)) |
| `claudeTelemetry` | `config set --user`, by hand | `true` lets Claude Code send error reports, feedback and surveys. Default `false` (see [Provider telemetry](#provider-telemetry)) |
| `opencodeTelemetry` | `config set --user`, by hand | `true` lets opencode share sessions. Default `false` (see [Provider telemetry](#provider-telemetry)) |
| `claudeTranscriptDays` | `config set --user`, by hand | Days an agent's own Claude transcripts are kept. Default `30`; `0` = AutoDev removes and trims nothing (see [Provider files on disk](#provider-files-on-disk)) |
| `grokSessions.keep` | `config set --user`, by hand | Newest grok session directories to keep per workspace, besides the one in use. Default `5`; `0` = only the session in use. Only directories this CLI created (see [Provider files on disk](#provider-files-on-disk)) |
| `grokSessions.maxAgeDays` | `config set --user`, by hand | Drop those directories once nothing has written to them for this many days. Default `14`; `0` = no age limit |
| `prPublicOnly` | `config set --user` | `true` makes PR mode treat every repository as public, in every workspace. The workspace key of the same name covers one workspace. `AUTODEV_PR_PUBLIC=1` wins over both. See [pr-mode.md](pr-mode.md#public-repositories) |
| `mcpCredResolveHosts` | `connect --setup-url`, by hand | Origins allowed to resolve `{"$cred"}` placeholders, for every workspace. A signed setup payload's `credentials.resolve_origin` is appended when it is `https`, or `http` on loopback, with no path. At most 32 entries. `autodev config get --user mcpCredResolveHosts` prints the list. See [mcp.md](mcp.md#servers-the-office-pushes) |

The CLI reads `workspaceRoot` and `workspaceLegacyRoots` but never writes them. `login`
and `defaults` keep keys they don't own. `autodev config --user` prints this file with
`token` masked.

```json
{
  "baseUrl": "https://app.pixeloffice.org",
  "token": "pat_…",
  "defaultProvider": "grok-acp",
  "defaultModels": { "grok": "grok-4" },
  "workspaceRoot": "/home/me/agents",
  "workspaceLegacyRoots": ["/home/me/old-agents"]
}
```

### Grok process recycling

One grok process serves an agent for many turns (in leader mode: the leader daemon and
its keepalive). Its memory grows inside grok: a busy agent reached 3.7 GB after about 28
hours. So after each turn, never during one, AutoDev checks it. When the process tree uses
more than `grokRecycle.maxRssMb` (default 1500 MB), is older than `grokRecycle.maxAgeHours`
(6), or has served `grokRecycle.maxTurns` turns (150), AutoDev stops it. The next turn
starts a new process and loads the same session, so the agent keeps its context. Each
recycle is logged and posted to the office feed. Memory is RSS **plus swap** of the whole
process tree (a bloated grok sits largely in swap): read from `/proc` on Linux; on macOS
one `ps` call gives RSS only; on Windows it is not measured, so only age and turns apply.
The office status line shows the memory as "RAM 1.2 GB" (amber from 80% of the limit, red
above it); hook events carry it as `usage.rssMb` (RSS + swap) and `usage.swapMb`.

A single long turn can grow far past the limit before it ends. So while a turn runs,
AutoDev also checks every 15 s against a hard cap, `grokRecycle.hardMaxMb` (default
`max(2 × maxRssMb, 3500)` MB; `0` turns it off). Above it, the turn is cancelled
(ACP `session/cancel`; grok is killed if it does not stop within the grace), grok is
restarted, the session is loaded again and the agent gets a short "continue where you
left off" prompt. All of this is one turn for the loop. If the cap is hit 4 times in one
turn, the turn fails and the loop retries the task. Only the persistent ACP path
(`grok-acp`, and `grok-cli`/`grok-tui` when they run over ACP) has the hard cap.

Stopping grok (recycle, restart, `autodev leader-stop`) sends SIGTERM to the process tree
and SIGKILL to whatever is still running 8 s later (`AUTODEV_GROK_KILL_GRACE_MS`, `0` =
SIGKILL at once). Shutdown of the loop itself kills its grok processes at once.

```bash
autodev config set grokRecycle.maxRssMb 2500 --user
autodev config set grokRecycle.enabled false --user   # never recycle
export AUTODEV_GROK_RECYCLE=off                       # per process
```

```bash
autodev config set grokRecycle.hardMaxMb 6000 --user   # mid-turn cap; 0 = off
export AUTODEV_GROK_RECYCLE_HARD_MB=0                  # per process
```

An agent that sits idle still holds its grok processes (in leader mode: the leader, the
keepalive and its client, about 350 MB). `grokRecycle.idleStopMinutes` (default `0`, off)
stops them after that many minutes with no turn and no message, the same way a recycle
does; the session id is kept, so the next task starts grok again and loads the session.
Never while a turn or a queued message is running. Each stop is logged and posted to the
office feed.

```bash
autodev config set grokRecycle.idleStopMinutes 60 --user   # 0 = off (default)
export AUTODEV_GROK_IDLE_STOP_MIN=60                       # per process
```

In leader mode each agent keeps at most one loop client and the keepalive's client on its
leader. After every turn (at most once a minute, `AUTODEV_GROK_SWEEP_MS`) AutoDev closes
any other client of the agent's own leader socket, such as one left by a loop that was
killed. Linux only; processes of other users and other agents are never touched.

An office `restart_agent` (or a `/restart` message) also recycles the grok process: at
once if the agent is idle. During a persistent-ACP turn the turn is interrupted first,
then grok is restarted and the task continues, as with the hard cap. On the tmux and
headless paths it happens when the current turn ends.

### Grok session traces

grok can upload a compressed copy of the whole session to xAI after every step. xAI can
turn this on from their side. The copy holds the full conversation, including your code.
For a busy agent it was about 40 MB per step, and the files pile up in
`~/.grok/upload_queue`.

AutoDev turns it off for every grok process it starts (ACP, leader daemon, keepalive,
leader clients, tmux, headless) by setting `GROK_TELEMETRY_TRACE_UPLOAD=false`. When it
is off, AutoDev also deletes the files in `~/.grok/upload_queue` (`$GROK_HOME` if set) when
a grok agent starts. Only regular files in that folder are deleted. A leader daemon started
by an older AutoDev is restarted once so that it gets the setting. The loop log says which
way it is set at the first grok turn.

To share traces with xAI:

```bash
autodev config set grokTraceUpload true --user   # ~/.autodev/config.json
export AUTODEV_GROK_TRACE_UPLOAD=on              # per process
```

A `GROK_TELEMETRY_TRACE_UPLOAD` that you export yourself is passed to grok unchanged and
wins over both. grok's own `[telemetry] trace_upload` in `~/.grok/config.toml` applies only
to grok processes AutoDev does not start.

### Provider telemetry

Privacy: what you and an agent write still goes to the model provider, because that is how
the agent works. AutoDev turns off the extra reporting around it, for the processes it
starts. It does not edit the tools' own config files, so a `claude` or `opencode` you start
yourself is unaffected. Terminals opened in the desktop app count as started by AutoDev.

| Tool | Set by AutoDev | Effect |
|------|----------------|--------|
| Claude Code | `DISABLE_ERROR_REPORTING=1` | No error reports |
| Claude Code | `DISABLE_FEEDBACK_COMMAND=1` | No `/feedback`, `/bug` and `/share`, which send the conversation |
| Claude Code | `CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1` | No session surveys |
| opencode | `OPENCODE_DISABLE_SHARE=1` | Sessions are never uploaded to a share link, even with `share: "auto"` |
| grok | `GROK_TELEMETRY_TRACE_UPLOAD=false` | See [Grok session traces](#grok-session-traces) |

opencode has no usage analytics, and its OpenTelemetry export stays off unless you configure
it. AutoDev has no Codex provider. It sets nothing for Copilot.

Claude Code's basic usage events (`DISABLE_TELEMETRY`) stay on. Turning them off also stops
feature-flag fetching: [Remote Control](https://code.claude.com/docs/en/remote-control) then
no longer connects by default, and is unavailable on Claude Code before 2.1.283 or when your
organization requires Trusted Devices. Those events do not include code, file paths or
commands. To turn them off anyway, export `DISABLE_TELEMETRY=1` yourself. AutoDev does not use
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, which blocks Remote Control and stops updates.

```bash
autodev config set claudeTelemetry true --user     # ~/.autodev/config.json
autodev config set opencodeTelemetry true --user
export AUTODEV_CLAUDE_TELEMETRY=on                 # per process; also AUTODEV_OPENCODE_TELEMETRY
```

Restart the agent afterwards. AutoDev never changes one of these variables if you export it
yourself. To keep one Claude Code report on, export its variable empty
(`export DISABLE_ERROR_REPORTING=`): Claude Code treats any other value, even `0`, as off.

### Provider files on disk

- **Old Claude transcripts.** Once a day per agent, AutoDev deletes that agent's transcripts
  in `~/.claude/projects/<folder>/` that nothing has written to for `claudeTranscriptDays`
  (30), with their subagent files. If you set a longer `cleanupPeriodDays` in Claude Code,
  that applies. Only conversations of a headless Claude started in the agent's folder count.
  Conversations from a terminal or VS Code, the agent's current session and `memory/` are
  kept, and nothing is deleted in an attached folder or when a Claude settings file can't be
  read. Claude Code's own cleanup covers the rest.
- **Long Claude sessions.** AutoDev sets `CLAUDE_CODE_TRANSCRIPT_LOCAL_GC=1`. After a
  compaction, Claude Code then removes the older history from a transcript over 5 MB.
  Resuming restores the same conversation, but the removed part can no longer be read.
- **opencode.** Tool outputs older than 7 days are deleted, opencode's own limit. AutoDev
  does not prune `opencode.db`, which also holds your own sessions; use
  `opencode session delete <id>`.

`autodev config set claudeTranscriptDays 0 --user` turns off both Claude rules.

- **Grok session history.** grok writes one directory per conversation under
  `$GROK_HOME/sessions/<encoded cwd>/<session id>/` (default `~/.grok`), including
  `chat_history.jsonl`, `events.jsonl` and `updates.jsonl`. An agent with its own
  `HOME` has its own tree. AutoDev records the ids it mints in
  `~/.autodev/grok-sessions.json` and, on grok start and after a recycle, deletes
  only those: the session in use is always kept, plus the newest `grokSessions.keep`
  (default 5) per workspace that are younger than `grokSessions.maxAgeDays`
  (default 14). A directory grok created on its own is never touched.
  `autodev cleanup` lists the same set with sizes, and deletes it with `--yes`.
  The same command removes files in `~/.grok/downloads` other than the binary
  `~/.grok/bin/grok` points at. If that link cannot be resolved, no binary is removed.

```bash
autodev config set grokSessions.keep 5 --user
autodev config set grokSessions.maxAgeDays 14 --user   # 0 = no age limit
autodev cleanup                                         # dry run
autodev cleanup --yes
```

### Hook event log size

`hooks-events.jsonl` (and `hooks-events-<id>.jsonl`) in `.autodev/` and in `~/.autodev/`
only ever get appended to. Readers only look at the end, so AutoDev caps them: when a file
is over `hookEvents.maxSizeMb` (default 50 MB), it is cut down to its newest ~25% of the
cap. The cut is at a line boundary and the file is replaced in one step (temp file +
rename), so readers never see a half line. Writers check the size every 500 appends or
60 s; the generated hook scripts check after each event; `autodev start` and
`autodev mcp-operate` check every file once at startup. `autodev hooks prune` does it now.

To turn it off, use any of these:

```bash
autodev config set hookEvents.autoPrune false --user   # or edit ~/.autodev/config.json
autodev config set hookEvents.maxSizeMb 0 --user
export AUTODEV_HOOK_EVENTS_MAX_MB=off                  # per process; 0 also disables
```

`AUTODEV_HOOK_EVENTS_MAX_MB=<n>` overrides the config file (the minimum cap is 1 MB). A
prune leaves `<file>.prune.json` next to the file, so the loop and the `mcp-operate`
bridge can carry on reading where they were.

### Office root resolution

`autodev office <slug>` picks the folder for the office in this order:

1. `--base-dir <dir>`: used as-is.
2. An existing office: the first `<root>/<slug>` that contains the marker file
   `.autodev-office`, searching the current root (`AUTODEV_WORKSPACE_ROOT`, else
   `workspaceRoot`), then `workspaceRoot` if the env var overrode it, then each
   `workspaceLegacyRoots` entry.
3. An existing `~/.autodev/offices/<slug>`.
4. A new office at `<current root>/<slug>`, or `~/.autodev/offices/<slug>` when no root is
   set.

Roots must be absolute; relative values are ignored with a warning. A new office is never
created if its root folder is missing ("is the drive connected?"), and a non-empty folder
without the marker is refused.

## Environment variables

### Office and login

| Var | Meaning |
|---|---|
| `AUTODEV_SERVER_URL` | Default `--url` for `login` and `office` |
| `AUTODEV_OFFICE_TOKEN`, `AUTODEV_PAT` | Default `--token` for `office` |
| `AUTODEV_WORKSPACE_ROOT` | Office root; overrides `workspaceRoot` (absolute path) |

### Loop

| Var | Default | Meaning |
|---|---|---|
| `AUTODEV_EXIT_WITH_PARENT` | unset | Exit when the parent process dies (set by `office` and the desktop app) |
| `AUTODEV_SHUTDOWN_TIMEOUT_MS` | `3000` | Budget for the graceful shutdown on Ctrl+C / SIGTERM / office removal (offline notice, provider sessions closed) before the process exits anyway |
| `AUTODEV_MAX_NOPROGRESS_TURNS` | `3` | Consecutive turns with no checkbox change and no project file change (the loop's own files don't count) before the task is flagged blocked (never marked done) |
| `AUTODEV_NO_PROGRESS_PAUSE_TURNS` | `6` | Overrides `noProgressPauseTurns` (turns without progress before the whole loop pauses); `0` = off |
| `AUTODEV_STEER_TTL_MIN` | `120` | Queued instant messages (`.autodev/pending-steers.jsonl`) older than this many minutes are dropped; `0` = no age limit |
| `AUTODEV_DEBUG` | unset | Print the IDE launch command |
| `AUTODEV_HOOK_EVENTS_MAX_MB` | `50` | Cap per `hooks-events*.jsonl` file in MB; overrides `hookEvents` in config.json. `0` or `off` disables pruning |

### Persistent sessions and ACP

| Var | Default | Meaning |
|---|---|---|
| `AUTODEV_CLAUDE_CLI_PERSISTENT`, `AUTODEV_GROK_PERSISTENT`, `AUTODEV_OPENCODE_ACP`, `AUTODEV_OPENCODE_CLI_PERSISTENT`, `AUTODEV_COPILOT_CLI_PERSISTENT` | on when supported | `false`/`0`/`off`/`no` falls back to a process per turn |
| `AUTODEV_ACP_IDLE_MS` | 15 min | ACP idle watchdog per turn; `≤0` disables (older names: `AUTODEV_ACP_MAX_RUN_MS`, `GROK_MAX_RUN_MS`) |
| `AUTODEV_ACP_ABS_MAX_MS` | `0` (off) | Hard cap per ACP turn |
| `AUTODEV_ACP_RESUME_FIRST_ACTIVITY_MS` | 90 s | First-activity deadline after resuming a session |
| `AUTODEV_ACP_REQUEST_TIMEOUT_MS` | 120 s | ACP control-request timeout |
| `AUTODEV_ACP_TRAILING_CHUNK_MS` | 600 ms | Grace period for late output at turn end |

### Grok

| Var | Default | Meaning |
|---|---|---|
| `GROK_HOME` | `~/.grok` | Grok data dir (sessions, `auth.json`, `bin/grok`) |
| `GROK_BIN` | `$GROK_HOME/bin/grok`, else `~/.grok/bin/grok`, else `grok` on PATH | Grok binary. When set, it wins over all of those. `autodev providers` uses the same order |
| `TMUX_BIN` | `tmux` | tmux binary for `grok-tui` |
| `XAI_API_KEY`, `GROK_API_KEY` | | API-key auth (otherwise grok's cached login) |
| `GROK_MCP_STARTUP_TIMEOUT_SECS` | from `mcpStartupTimeoutSec` | Kept if you already set it |
| `AUTODEV_GROK_LEADER` | off | `1`/`true`/`on`/`yes` enables the always-warm leader daemon |
| `AUTODEV_GROK_LEADER_SOCKET_MS`, `AUTODEV_GROK_LEADER_KEEPALIVE_MS` | 30 s, 120 s | Leader startup timeouts. After a failed start the loop uses the non-leader path and tries the leader again 10 minutes later |
| `AUTODEV_GROK_RECYCLE` | on | `off`/`0` disables grok process recycling; overrides `grokRecycle.enabled` |
| `AUTODEV_GROK_RECYCLE_RSS_MB`, `AUTODEV_GROK_RECYCLE_AGE_H`, `AUTODEV_GROK_RECYCLE_TURNS` | 1500, 6, 150 | Recycle limits; override `grokRecycle.*`. `0` disables one limit |
| `AUTODEV_GROK_IDLE_STOP_MIN` | 0 | Stop an idle agent's grok after this many minutes; overrides `grokRecycle.idleStopMinutes`. `0` = off |
| `AUTODEV_GROK_SWEEP_MS` | 60000 | Minimum gap between the turn-end sweeps for leftover grok leader clients |
| `GROK_TMUX_LAUNCH_SPACING_MS` | 10 s | Minimum gap between tmux grok launches |
| `AUTODEV_GROK_MAX_RUN_MS` | 20 min | Max headless turn length |
| `AUTODEV_GROK_RESUME_MAX_FAILS` | `3` | Failed resumes before one breather turn (a tracked one-turn session id, not the stored one) |
| `AUTODEV_GROK_SESSION_KEEP` | `5` | Newest grok session directories to keep per workspace, besides the one in use. Overrides `grokSessions.keep`. `0` = in-use only |
| `AUTODEV_GROK_SESSION_MAX_AGE_DAYS` | `14` | Drop CLI-created grok sessions older than this. Overrides `grokSessions.maxAgeDays`. `0` = no age limit |
| `AUTODEV_GROK_RESUME_PROBE_MS` | 90 s | First-token deadline for a resumed headless turn |
| `AUTODEV_GROK_TUI_*_MS`, `AUTODEV_GROK_TUI_STABLE_POLLS` | see `src/providers/grok/tui.ts` | tmux turn-end detection tuning |

### Claude, Copilot, misc

| Var | Meaning |
|---|---|
| `CLAUDE_CONFIG_DIR` | Claude data dir (default `~/.claude`), used to find transcripts |
| `MCP_TIMEOUT` | Claude MCP startup timeout (ms); set from `mcpStartupTimeoutSec` unless already set |
| `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` | Count as "signed in" for Claude |
| `COPILOT_GITHUB_TOKEN`, `GITHUB_COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN` | Copilot auth, in that order after `copilotGithubToken` |
| `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `GIMP3_DIRECTORY` | opencode auth location; GIMP config discovery |

### Set by the CLI for child processes

- `AUTODEV_EXIT_WITH_PARENT=1` for each `office` loop
- `ELECTRON_RUN_AS_NODE=1` on the grok keepalive and on an office re-exec of this
  CLI (so they stay Node processes when the CLI runs inside Electron). It is
  stripped from every other child — providers, MCP servers, tool shells, and
  verify commands — so a `code` or `electron` command those children run still
  opens the editor. The grok tmux pane unsets it on launch as well, because
  that pane inherits the tmux server's environment.
  Hook commands do **not** use it — see [Hook runtimes](#hook-runtimes)
- `MCP_TIMEOUT` / `GROK_MCP_STARTUP_TIMEOUT_SECS` from `mcpStartupTimeoutSec`
- `OPENCODE_CONFIG=<workspace>/.autodev/opencode-acp.json` for opencode ACP
- `COPILOT_GITHUB_TOKEN` (and `GH_TOKEN` if unset) from `copilotGithubToken`

## Files in a workspace

`TODO.md` (and `DONE.md`, `SUMMARY.md`) live at the workspace root. Tasks go under a
`## Todo` heading as `- [ ] task` lines; `[~]` means in progress and `[x]` means done.
Office-delivered tasks carry the office id: `- [ ] [<id>] text`.

A turn that ends with its task still `[~]` means the agent says work remains. The task is
not reported done: it is sent again after the other pending tasks, up to 10 times, and is
then closed as an unverified forced done. With a `CONTROL.md` verify gate, the gate
handles it as before.

When `TODO.md` holds more than 60 completed `[x]` lines, the loop moves all but the newest
50 to `DONE.md` between turns, while no provider turn is running (`AUTODEV_TODO_KEEP_DONE`
sets the number kept; `0` turns it off). `(failed: …)` lines stay. An archived line keeps at
most about 4 KB. A task line written from an office task or message keeps at most about
2,000 characters, followed by `… (full text in the office)`.

Under `.autodev/`:

| Path | Purpose |
|---|---|
| `settings.json` | Workspace settings |
| `session-state.json` | Provider session ids, keyed by provider |
| `hooks-events.jsonl` | Hook event stream that the loop forwards to the office; capped at 50 MB by default ([Hook event log size](#hook-event-log-size)) |
| `scripts/hook-append.mjs` | Script the Claude/Copilot hooks run |
| `pending-steers.jsonl` | Steers accepted but not yet confirmed delivered; replayed after a restart |
| `seen-deliveries.json` | Office delivery ids already handled (dedup across restarts) |
| `ws-presence.lock` | `{pid, slug, ts}` of the loop holding the office socket; duplicate-loop guard |
| `mcp-operate.lock` | Newest `mcp-operate` bridge for this workspace |
| `hook-forwarder.lock` | The loop owns hook forwarding, so a bridge doesn't double-send |
| `stopped` | "Stay stopped" marker written by the app's Stop; `office` skips the character, `start` clears it |
| `mcp-disabled.json` | Disabled user MCP servers, with their config |
| `copilot-mcp.json` | Per-workspace Copilot MCP config |
| `opencode-acp.json` | Merged opencode config for ACP |
| `synced-skills.json` | Slugs a remote skill sync owns. A later full replace deletes only these. Files live in `.claude/skills/`, or `.autodev/claude/.claude/skills/` in an attached folder. |
| `skill-sync-state.json` | Hash of the skill set last applied, the office `version` when one was sent, and a fingerprint of the files written. A reconnect with the same set does not rewrite skill files; the hello reports that `version` while the files still match. |
| `pushed-mcp.json` | Names of MCP servers written by an office push (no urls or credentials); removed when empty |
| `PROGRAM.md`, `profile/` | Agent profile sent to the provider |
| `MESSAGE.md`, `messages/` | Per-turn message files and attachments |
| `output/<provider>/` | Captured provider stdout (last 100 per provider); see `tail-output` |
| `graph/graph.jsonl` | Project graph (durable per-project memory for agents) |
| `JOURNAL.md`, `journals/` | Agent journal |
| `CONTROL.md` | Optional verify gate: commands that must pass before a task counts as done |
| `leader.json`, `grok-leader.sock` | Grok leader daemon state |
| `loop-state.json`, `.profile-turns` | Periodic-action counters |

The workspace also gets provider files that AutoDev manages: `.mcp.json`,
`.vscode/mcp.json`, `opencode.json`, `.grok/config.toml`, `.claude/settings.json`,
`.github/copilot/settings.json`, `.opencode/plugins/autodev-hooks.ts`. See [mcp.md](mcp.md).

## What `autodev init` creates

1. The directory, if missing.
2. `TODO.md` with a `## Todo` heading and no example task (a stray `- [ ]` line would be
   run as a real task). Kept unless `--force`.
3. `.autodev/settings.json`: all defaults plus `provider`, `hooksEnabled: true`, values
   from a legacy `.vscode/autodev.json`, and the `--git`/`--file-browser`/`--profile`/
   `--session-name` flags. `resumeSession` is left out (unless the legacy file had it),
   so the loop's default applies.
4. Claude hooks in `.claude/settings.json` and Copilot hooks in
   `.github/copilot/settings.json` (unless `--no-hooks`). The command runs
   Node.js. If no Node.js runtime can be found, the hooks are not written.
5. Missing `.gitignore` entries (below).
6. With `--ide`: the VS Code extension and the IDE launch.

## Hook runtimes

Claude and Copilot run each hook command on every tool event. The command has
to be a real `node` / `nodejs` binary (absolute path). AutoDev never writes an
editor or Electron binary there — VS Code (`code`, `code-insiders`, `Code.exe`,
`Code - Insiders`, `/usr/share/code/code`, `….app/Contents/MacOS/Electron`),
Cursor, Windsurf, VSCodium, the AutoDev desktop app, or `electron`.

`ELECTRON_RUN_AS_NODE=1` is not used for hooks. Windows shells have no
`VAR=val cmd` prefix, so a fallback used to launch the editor on every event,
and a packaged app can ignore that variable anyway. When the current process is
not itself Node, AutoDev looks for `node` on `PATH` and then in the usual
install locations: `/opt/homebrew/bin/node`, `/usr/local/bin/node`, the newest
`~/.nvm/versions/node/*/bin/node`, `~/.volta/bin/node`, `~/.fnm`,
`~/.asdf/shims/node`, `/usr/bin/node`, and on Windows
`%ProgramFiles%\nodejs\node.exe`, `%LOCALAPPDATA%\Programs\nodejs`, and
nvm-windows (`%NVM_SYMLINK%`). A candidate is used only after `node --version`
succeeds (short timeout, result cached) and it is not an Electron binary.
If none of those is a real Node, hooks are not installed and a one-line
warning is returned to the caller.

On `autodev connect`, `autodev start`, the task loop, an attached folder, an
office spawn, and `autodev status`, AutoDev rewrites only its own commands
(the ones that run `hook-append.mjs` or `hook-event.mjs`) in:

- `.claude/settings.json` and `.claude/settings.local.json`
- `.github/copilot/settings.json` and `.github/copilot/settings.local.json`
- `.autodev/claude-settings.json` (the loop's settings in an attached folder)

in place, to a real node path. Other hooks and other keys are left alone. The
original file is copied to `<file>.autodev-hooks.bak` before a rewrite. If the
file changed since that backup, the backup is refreshed first so it still
matches what was on disk. A file that is not valid JSON is never written. If no node runtime
exists, those AutoDev commands are removed instead of being pointed at an app.

`autodev hooks doctor [path...]` lists workspaces that still have a bad runtime.
`autodev hooks doctor --fix` performs the same rewrite. `autodev mcp doctor`
reports the same problem and points at that command.

## `.gitignore` entries

`init` and every provider dispatch append any of these that are missing to
`<workspace>/.gitignore`, in one write. An entry counts as present with or without a
leading or trailing `/`.

```gitignore
.autodev/
.claude/
.grok/
.mcp.json
opencode.json
.opencode.json
AGENTS.md
CLAUDE.md
GROK.md
.claude/settings.json
.claude/settings.local.json
.vscode/mcp.json
.vscode/settings.json
.openai.json
.copilot-instructions.md
TODO.md
DONE.md
TASKS.md
NOTES.md
SCRATCHPAD.md
JOURNAL.md
CONTRACTS.md
.autodev-journal/
media/profile/
media/skills/
media/templates/
media/AUTODEV*.md
media/SUBAGENT_QUICK_REF.md
.playwright-mcp/
qa/
test-results/
playwright-report/
```

Files git already tracks are unaffected by `.gitignore`. If you want git to pick up a new
file matching one of these (for example a committed `AGENTS.md`), don't delete the entry:
the dispatcher will append it again. Leave it and add a negation after it:

```gitignore
AGENTS.md
!AGENTS.md
```
