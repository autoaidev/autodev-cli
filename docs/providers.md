# Providers (runners)

A provider is the AI coding CLI that `autodev` drives for each task. Provider CLIs are
**not bundled**; install the one you use and sign in to it first. `autodev providers` shows
what this machine has.

| Id | Family | How it runs | Model setting |
|---|---|---|---|
| `claude-cli` | claude | Persistent stream-json `claude` client (falls back to `claude -p` per turn) | `claudeModel` |
| `claude-tui` | claude | Persistent stream-json `claude` client, in process | `claudeModel` |
| `grok-acp` | grok | Persistent `grok agent … stdio` (ACP) | `grokModel` |
| `grok-cli` | grok | Persistent ACP if available, else headless `grok` per turn | `grokModel` |
| `grok-tui` | grok | Persistent ACP if available, else grok in a tmux pane, else headless | `grokModel` |
| `opencode-cli` | opencode | Persistent (via the SDK/ACP path), else `opencode run` per turn | `opencodeModel` |
| `opencode-sdk` | opencode | Persistent `opencode acp`, else in-process opencode server | `opencodeModel` |
| `copilot-cli` | copilot | Persistent Copilot SDK session, else `copilot -p` per turn | `copilotModel` |
| `copilot-sdk` | copilot | In-process Copilot SDK `LocalSession` | `copilotModel` |
| `dummy` | dummy | In-process fake agent for tests and demos | `dummyModel` |

## Choosing a runner and model

Runner, highest priority first:

1. `-p/--provider` on `start` / `office`
2. the agent's own provider: `provider` set in `.autodev/settings.json`, or the office
   character's provider
3. `defaultProvider` in `~/.autodev/config.json` (`autodev defaults -p …`)
4. built-in: `claude-tui` for `start`, `init` and the top-level command; `claude-cli` for
   `office` and `up`

Model:

1. `-m/--model` (ignored if the effective runner is a different family, e.g. after a
   rate-limit fallback)
2. the workspace `<family>Model` (`claudeModel`, `grokModel`, …)
3. `defaultModels[<family>]` in `~/.autodev/config.json`
4. empty: the runner's own default

The resolved model is applied in memory each turn; it is never written to
`settings.json`. `autodev office` maps bare family names from the office (`grok`,
`claude`, …) to `grok-tui`, `claude-cli`, `opencode-cli`, `copilot-cli`.

`autodev models` lists each family's catalog. Grok is fetched live from the xAI models
API with a static fallback; the rest are static lists. An empty model means the runner
picks its own default.

## Sessions

Session ids are stored per provider in `.autodev/session-state.json`.

- **`resumeSession`** controls whether the next turn continues the previous session.
  One-shot runs default to `false`. Loop agents (`autodev start`, `autodev office`) default
  to `true` unless you set the key yourself: at loop start the loop writes
  `resumeSession: true` once. `init`, `connect` (and the top-level `--connect`/`--setup-url`)
  and `office` don't add the key.
- **To run a loop stateless**, use `autodev config set resumeSession false`. That value, a
  value you write by hand in a short `settings.json` such as `{"resumeSession": false}`,
  and a `false` you set after the loop's first start are all honored.
- **Migration of older workspaces:** older versions of `init`/`connect`/`office` wrote every
  default into `settings.json`, including `resumeSession: false`. When the file looks like
  such a dump (at least 30 known keys, at least 60% of them at their default),
  `resumeSession` is `false`, and the key isn't listed in the file's `_explicit` marker,
  the loop treats the `false` as a default: it switches to `true` once and logs
  `Migrating resumeSession=false → true`. `config set` adds keys to `_explicit`, and so does
  the loop after it resolves the default; don't delete that key.
- **Grok always resumes**, whatever `resumeSession` says.
- **`resetSessionEveryNTurns`** (default `0`, off): with resume on, every N tasks the agent
  writes `SUMMARY.md`, the session id is cleared, and the profile is re-sent.

Persistent providers keep one long-lived process per workspace and send each task as a
new prompt into it. You can turn persistence off with these env vars (`false`/`0`/`off`/`no`):

| Env var | Affects |
|---|---|
| `AUTODEV_CLAUDE_CLI_PERSISTENT` | `claude-cli` |
| `AUTODEV_GROK_PERSISTENT` | all grok ids (ACP) |
| `AUTODEV_OPENCODE_ACP` | opencode ACP |
| `AUTODEV_OPENCODE_CLI_PERSISTENT` | `opencode-cli` |
| `AUTODEV_COPILOT_CLI_PERSISTENT` | `copilot-cli` |

## Rate limits and fallback

On a rate limit the loop either switches to `fallbackProvider` (default `opencode-cli`,
only when `fallbackProviderEnabled` is `true`) and puts the task back to todo, or pauses
until the reported reset time plus 15 minutes (5 minutes if no reset time is given). The
main provider is restored at the next task boundary.

## Provider outages

A down provider is not a rate limit and not a failed task. HTTP 5xx (including 503
Service Unavailable), "overloaded", bad gateway, connection errors and a non-auth 429
keep the task `[~]`. The loop waits and probes again. The wait starts at 5 seconds and
doubles up to a 5-minute cap. It keeps doing that until the provider answers, or until
`providerOutageMaxMinutes` (default `360`, six hours) passes. Only then the task moves
to `## Failed` with reason `provider_unavailable`. Outage waits do not spend
`maxProviderRetries`. Sign-in failures stay on the reauth path and are not retried as
outages. A task failed this way can be put back on the queue within 24 hours once the
provider is back.

## Skills

A remote `skill_update` frame is the full set of skills assigned to this agent
(`{ name, description, body }` each). The loop writes that set before it starts
the provider for the first turn, and applies a later frame without restarting.
On reconnect the files already on disk stay; the next frame replaces the whole
pushed set. A frame whose names and content already match the files this
provider loads does not rewrite them, does not reload the provider, and does
not log "skills synced" — only one debug line. An optional `version` on the
frame is remembered. The same version with the same content is skipped. A new
version with the same content is stored and still does not rewrite the files.
A changed body, or a skill that was unassigned, is applied immediately.
Each agent_online hello sends `skillVersion`: the `version` of the set on disk,
or `""` when no versioned set was applied, or the managed files, the prose fold,
the Copilot mirror or the provider changed since. An office that finds the
current version answers `{ type: 'skill_update', version, unchanged: true }`
with no `skills` list; nothing is written and the first turn starts at once.
A manifest at `.autodev/synced-skills.json` lists the slugs that
push owns, so a skill you created yourself is never overwritten or deleted.
Slugs must match `^[a-z0-9][a-z0-9-]*$`. A skill that is not loaded is reported
with a reason: `invalid slug`, `slug too long`, `duplicate slug`, `not an object`,
`description not a string`, `body not a string`, `path escapes workspace`,
`too big: description` / `body` / `count` / `total`, `write error` (with a short
cause such as `permission denied`), or `user skill exists`. A previously pushed
skill whose file could not be removed is also listed, with its `write error`.

What "loaded" means:

| Runner | Normal workspace | Attached folder (your own project) |
|---|---|---|
| Claude Code (`claude-cli`, `claude-tui`) | `.claude/skills/<slug>/SKILL.md`. Claude reads this at session start and again each run. | `.autodev/claude/.claude/skills/<slug>/SKILL.md`, passed with `--add-dir .autodev/claude`. The repo's `.claude/skills` is not written. |
| Grok (`grok-acp`, `grok-cli`, `grok-tui`) | Same `.claude/skills` tree. Grok skips project skills until the folder is trusted. The loop records that trust in the file Grok reads (`$GROK_HOME/trusted_folders.toml` when `GROK_HOME` is set, otherwise `~/.grok/trusted_folders.toml`) before the persistent agent, the headless command, and the terminal session start. Grok matches the description and reads the body when the task fits. | Not written into `.claude/skills` or `.grok/skills`, and the loop does not change your Grok trust settings. Bodies go to `.autodev/SKILLS.md`. The per-turn reminder names them and tells the model to read that file. |
| OpenCode (`opencode-cli`, `opencode-sdk`) | `.claude/skills/<slug>/SKILL.md`. OpenCode also scans `.agents/skills` and shows each description to the model, which loads the body with the skill tool. | The repo skill directories are not written. The loop adds `.autodev/claude/.claude/skills` to `skills.paths` in the private OpenCode config and in `OPENCODE_CONFIG_CONTENT` (merged last, so a project `skills.paths` cannot drop it). The list keeps the paths OpenCode would already load: the global config, then project config from the git root down to this directory (`opencode.json`, `opencode.jsonc`, and `.opencode/opencode.json` / `.jsonc`). It also writes `.autodev/SKILLS.md`. |
| Copilot (`copilot-cli`, `copilot-sdk`) | `.claude/skills/<slug>/SKILL.md`. Copilot also discovers `.github/skills` and `.agents/skills`. | The repo skill directories are not written. Bodies go to `.autodev/SKILLS.md` (named by the per-turn reminder). A per-turn `copilot` command also gets `--add-dir .autodev/copilot-skills`, whose `.github/skills` mirror is the same set. The in-process Copilot session has no `--add-dir` and uses the reminder. |
| Anything else | Does not scan `SKILL.md`. Bodies are folded into a managed `## Skills` block in `AGENTS.md`. | Same block, in `.autodev/SKILLS.md` instead of `AGENTS.md`. |

The first turn waits for the connect-time frame when skill updates are enabled
(up to 10 seconds), and for a short burst (2 seconds) when they are not, so a
frame that enables them still lands before the provider starts. After that the
turn proceeds with whatever is already on disk. A frame that arrives while
skill updates are off is kept and applied if they are turned on.

The loop reports the result to `POST /api/agent-skill-report`:

```json
{ "skills": ["loaded-slug"], "failed": [{ "name": "bad slug", "reason": "invalid slug" }], "via": "grok-skills" }
```

`skills` is exactly what loaded. `failed` is everything that did not, with a
reason. `via` is the row above (`claude-skills`, `grok-skills`, `opencode-skills`,
`copilot-skills`, `claude-add-dir`, `opencode-skill-paths`, or `skills-prose`).

## Hook events

Every provider ends up writing tool activity to `<workspace>/.autodev/hooks-events.jsonl`,
which the loop forwards to the office:

- claude: Claude Code hooks in `.claude/settings.json`, running `.autodev/scripts/hook-append.mjs`
- copilot-cli: hooks in `.github/copilot/settings.json`
- opencode-cli: plugin at `.opencode/plugins/autodev-hooks.ts`
- SDK / ACP / grok paths: written directly by the CLI

---

## Claude: `claude-cli`, `claude-tui`

- **Install:** `npm i -g @anthropic-ai/claude-code`, then run `claude` once to log in.
- **Signed in when:** `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` is set, or
  `~/.claude/.credentials.json` exists. On macOS the login lives in the Keychain, so the
  status shows "unknown".
- **claude-tui** runs one persistent `claude --input-format stream-json` client per
  workspace (via `@raylin01/claude-client`), with permissions skipped. A steer during a
  turn is written straight to its stdin.
- **claude-cli** uses the same persistent client by default. With
  `AUTODEV_CLAUDE_CLI_PERSISTENT=0` (or if the client library can't load) it runs one
  `claude --dangerously-skip-permissions [--resume <id>] [--model M] -p …` per turn.
- **Sessions:** the client's session id is stored after every turn. Transcripts are
  located under `~/.claude/projects/` (or `$CLAUDE_CONFIG_DIR/projects/`).
- **Model:** `claudeModel`. The catalog default is `claude-opus-5-5`. A `-1m` suffix is
  stripped. Short aliases `opus`, `sonnet` and `haiku` still pass through; the context
  gauge treats them as the current family (1M).

  | Id | Label | Context |
  |---|---|---|
  | `claude-fable-5-2` | Fable 5.2 | 1M |
  | `claude-opus-5-5` | Opus 5.5 | 1M |
  | `claude-sonnet-5-5` | Sonnet 5.5 | 1M |
  | `claude-haiku-5-5` | Haiku 5.5 | 1M |
  | `claude-opus-5` | Opus 5 | 1M |
  | `claude-opus-4-8` | Opus 4.8 | 1M |
  | `claude-sonnet-5` | Sonnet 5 | 1M |
  | `claude-haiku-4-5` | Haiku 4.5 | 200k |

  Ids from an older picker (`claude-opus-4-1`, `claude-opus-4`, `claude-sonnet-4-5`,
  `claude-sonnet-4-1`, `claude-sonnet-4`, `claude-haiku-4`) are not listed. A value
  already saved is still sent to Claude and still shown by its name.
- **Telemetry:** error reports, feedback and surveys are off; basic usage events stay on
  because Remote Control relies on them. The agent's transcripts are bounded. See
  [configuration](configuration.md#provider-telemetry).

## Grok: `grok-acp`, `grok-cli`, `grok-tui`

- **Install:** the `grok` CLI. The binary is resolved in this order: `GROK_BIN`, then
  `$GROK_HOME/bin/grok`, then `~/.grok/bin/grok`, then `grok` on `PATH`. The runner and
  `autodev providers` use the same order. Log in with `grok login`.
- **Signed in when:** `XAI_API_KEY` or `GROK_API_KEY` is set, or `$GROK_HOME/auth.json`
  (default `~/.grok/auth.json`) exists.
- **Persistent ACP** (default for all three ids when `grok agent --help` mentions `stdio`):
  one `grok agent --always-approve [-m M] --no-leader stdio` per workspace. AutoDev
  authenticates with the API key when one is in the environment, otherwise with grok's
  cached token. If ACP fails to start (other than an auth failure), the turn falls back to
  the headless path.
- **Headless fallback** (`grok-cli`): `grok --always-approve --cwd <root> --continue
  --prompt-file <f> --output-format streaming-json`. After 3 failed resumes in a row one
  turn uses its own `--session-id` and does not replace the stored resume id. That id is
  recorded so retention can drop the directory. A launch with no session flag is not used:
  grok would mint an untracked directory.
- **tmux fallback** (`grok-tui`): grok runs in a tmux pane launched with
  `env -u TMUX -u TMUX_PANE TERM=xterm-256color`. Launches are serialized and spaced
  10 seconds apart (`GROK_TMUX_LAUNCH_SPACING_MS`).
- **Sessions:** always resumed: the stored id first, else the newest session on disk under
  `$GROK_HOME/sessions/<encoded cwd>/` (default `~/.grok`). If a resumed session shows no
  activity, the turn retries once on a fresh session. Poison recovery, a resume stall and
  the instant-failure heal do not pick that newest directory back up: it is the one just
  cleared. In an attached folder only the stored one: the newest there is the user's own.
  Directories this CLI created are capped (`grokSessions.keep` / `maxAgeDays`, default
  the current session plus the newest 5 younger than 14 days). Sessions grok created on
  its own are left in place. See [configuration](configuration.md#provider-files-on-disk).
- **Leader mode** (opt-in, `AUTODEV_GROK_LEADER=1`): a per-workspace grok leader daemon
  plus a keepalive client hold the session warm across loop restarts. Pids are in
  `.autodev/leader.json`; reap with `autodev leader-stop <root>`. If the leader can't start
  (e.g. on Windows) the loop continues without it and tries the leader again after 10
  minutes (on Windows, where there is no socket transport, not again in that run).
- **Recycling:** between turns the grok process (or leader + keepalive) is restarted when it
  passes `grokRecycle.maxRssMb` (1500 MB, RSS + swap), `maxAgeHours` (6) or `maxTurns`
  (150); the next turn loads the same session. During an ACP turn a hard cap,
  `grokRecycle.hardMaxMb` (default `max(2 × maxRssMb, 3500)`), interrupts the turn,
  restarts grok and continues the task. Opt-in `grokRecycle.idleStopMinutes` stops an
  idle agent's grok processes and starts them again on the next task. After each turn,
  leftover clients of the agent's own leader are closed (at most the loop's client and the
  keepalive's stay). See [configuration](configuration.md#grok-process-recycling).
- **Session traces:** off. AutoDev sets `GROK_TELEMETRY_TRACE_UPLOAD=false` for every grok
  it starts and clears `~/.grok/upload_queue`, because the uploads contain the full
  conversation, code included. Opt in with `autodev config set grokTraceUpload true --user`
  or `AUTODEV_GROK_TRACE_UPLOAD=on`. See
  [configuration](configuration.md#grok-session-traces).
  Leader clients left behind by an earlier loop are closed when a new client starts.
- **Model:** `grokModel`; empty means no `-m`, so the account default applies.

Gotchas:

- **Expired login:** grok auth failures are reported as `reauth_required` and are not
  retried. Run `grok login` again.
- **Nested tmux:** without the `env -u TMUX …` prefix, grok started inside tmux exits
  cleanly after about 11 seconds. AutoDev adds it; do the same if you launch grok yourself
  from a tmux session.
- **MCP timeout:** grok ignores `startup_timeout_sec` in its `config.toml`; only the
  `GROK_MCP_STARTUP_TIMEOUT_SECS` env var works. AutoDev sets it from
  `mcpStartupTimeoutSec` (default 90) unless you already set it.

## OpenCode: `opencode-cli`, `opencode-sdk`

- **Install:** `opencode` on `PATH`. Log in with `opencode auth login`.
- **Signed in when:** `$XDG_DATA_HOME/opencode/auth.json` (default
  `~/.local/share/opencode/auth.json`) exists; otherwise "unknown", because opencode can
  run keyless against local models.
- **opencode-sdk** runs one persistent `opencode acp` per workspace when available
  (`AUTODEV_OPENCODE_ACP`). The model goes into a merged `.autodev/opencode-acp.json`
  passed as `OPENCODE_CONFIG`. Otherwise it starts an in-process opencode server on the
  first free port in 4096–4200.
- **opencode-cli** routes to the same persistent path by default. With
  `AUTODEV_OPENCODE_CLI_PERSISTENT=0` it runs `opencode run [-s <id>] [--model M]
  [--title N] …` per turn, with a 30-second cooldown between process starts. It never uses
  `--continue`, because that is global rather than per workspace.
- **Sessions:** the id comes from hook events, else `opencode session list` filtered by
  workspace path.
- **Model:** `opencodeModel` in `provider/model` form, e.g. `anthropic/claude-sonnet-4-5`.
- **Sharing:** off (`OPENCODE_DISABLE_SHARE=1`). Opt in with
  `autodev config set opencodeTelemetry true --user`. See
  [configuration](configuration.md#provider-telemetry).

Gotchas:

- Free `opencode/*` models return empty output over raw ACP.
- An `[ERROR]` line on stdout with exit code 0 is treated as a failed turn.
- On the per-turn path with `resumeSession` off, every turn creates a new opencode session,
  which bloats `opencode.db`. Loops resume by default; only an explicit
  `resumeSession: false` brings this back.
- `opencodeTimeout`, `opencodeChunkTimeout` and `opencodeCacheEnabled` are written into the
  workspace `opencode.json` at loop start when set to a non-default value (see
  [configuration.md](configuration.md#provider-and-model)).

## Copilot: `copilot-cli`, `copilot-sdk`

- **Install:** `npm i -g @github/copilot`, then run `copilot` to log in.
- **Signed in when:** `COPILOT_GITHUB_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN` is set;
  otherwise "unknown" (the login is in the OS keychain). You can also set
  `copilotGithubToken` in workspace settings; it is exported as `COPILOT_GITHUB_TOKEN`.
- **copilot-cli** uses a persistent SDK session by default. With
  `AUTODEV_COPILOT_CLI_PERSISTENT=0` it runs `copilot --autopilot --yolo --allow-all … -p …`
  per turn, passing `--model`, `--name` and the per-workspace MCP config with
  `--additional-mcp-config @.autodev/copilot-mcp.json`.
- **copilot-sdk** loads `@github/copilot/sdk` from the global npm root and runs a
  `LocalSession` in process.
- **Model, name and MCP on every path:** the persistent `copilot-cli` session and
  `copilot-sdk` get the same three things as the per-turn command: `copilotModel` as the
  model, `sessionName` as the session name, and the servers in `.autodev/copilot-mcp.json`
  as the session's MCP servers.

Gotchas:

- A persistent session (`copilot-cli` persistent, `copilot-sdk`) reads
  `.autodev/copilot-mcp.json` once, when the session is created; MCP changes apply to the
  next new session. Only the per-workspace servers are passed, not the global
  `~/.copilot/mcp-config.json`.
- `sessionName` applies only when a new session is created. A changed `copilotModel` is
  applied to the running session (`setSelectedModel`) on the next turn; clearing it keeps
  the current model.
- `copilot-sdk` keeps history in memory only; a restart starts a fresh conversation.
- A free Copilot plan answers "No model available", which is treated as a hard failure.

## `dummy`

An in-process fake agent with no binary and no login. It understands a few commands
(hello, list, read, write, bash, todo, complete, lifecycle), emits deterministic hook
events, and stores sessions in `.autodev/dummy/sessions/`. It is hidden from
`autodev providers` unless you pass `--all`.

## Codex

There is no Codex runner. `-p` accepts only the ids in the table at the top of this
page, and `autodev providers` does not list Codex. A provider id that merely starts
with `codex` is labeled "Codex" in an outage message; that does not launch the Codex
CLI, and there is no `codexModel` setting. Use Claude, Grok, OpenCode or Copilot.
