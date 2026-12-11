# Architecture

A map of the `autodev-cli` source for contributors. Every path below is real; start here,
then read the file. For usage see the [README](../README.md) and the other docs in this
folder.

## Big picture

`autodev` binds a workspace folder to a **pixel-office character** and runs it one of two
ways:

- **Loop agent** (`autodev start`, or many at once via `autodev office`): a long-lived
  process that reads `TODO.md`, drives a provider through each task, and reports presence
  and activity over the office WebSocket.
- **MCP-only agent** (`autodev connect --mcp-only` → `autodev mcp-operate`): no loop; a
  stdio (or HTTP) MCP bridge that turns a chat client into a live office agent.

Both share the provider layer, settings, the MCP fan-out and the office wiring.

## Entry and command wiring

| Path | Role |
|---|---|
| `bin/autodev.js` | Launch shim. Exits 1 unless `out/cli.js` exists, so run `npm run build` when working from source |
| `src/cli.ts` | Builds the commander program: the top-level connect + init + launch action and all subcommands |
| `src/commands/` | One file per command: `init`, `start`, `up` (+ `launch`), `connect`, `config`, `status`, `sessions` (+ `session-show`), `resume`, `export`, `import`, `mcpOperate`, `office`, `login`, `providers` (+ `defaults`), `models`, `mcp`, `deprovision`, `tailOutput`, and the hidden `killTree`, `leaderStop`, `grokKeepalive` |
| `src/sdk/index.ts` | Programmatic entry: `AutoDev.loop.start({cwd, provider, once, log})` with Node adapters |
| `src/core/adapters.ts` | `IFileWatcher` / `IProcessLauncher` interfaces and their Node implementations; the VS Code extension supplies its own |

## The task loop

`src/taskLoop.ts` (~4.1k lines) is the engine. One iteration of `_runLoop`:

1. **Housekeeping.** Restore the main provider after a rate-limit fallback; drain buffered
   steers into `TODO.md`; replay durable steers from `.autodev/pending-steers.jsonl`.
2. **Pick.** Parse `TODO.md` (`src/todo.ts`) and take the first `[ ]` task under `## Todo`.
   With none, emit `all_tasks_done` / `agent_idle` once and sleep `loopInterval`; a pushed
   task wakes it early.
3. **Attempt budget.** Past `maxTaskAttempts` the task is force-marked done. With a
   `.autodev/CONTROL.md` verify gate the budget grows by its fix rounds.
4. **Build the message.** `src/prompt.ts` → `src/messageBuilder.ts` writes
   `.autodev/messages/MESSAGE_<ts>.md`. The profile (`.autodev/PROGRAM.md`, built by
   `src/profileBuilder.ts`) is included on fresh sessions and every `profileEveryNTasks`
   on resumed ones.
5. **Dispatch.** `src/dispatcher.ts` `sendPromptToAi` resolves the session id, writes the
   combined profile + message file, and calls the provider strategy. The strategy either
   returns a shell command (run by the process launcher, stdout teed to
   `.autodev/output/<provider>/`) or drives a persistent session in process.
6. **Wait.** `_waitForTaskCompletion` watches `TODO.md` for the task to become `[x]` and
   scans output for rate-limit, context-length and auth errors. When the provider exits,
   `cliExit.ts` decides between done, retry with backoff, rate-limit pause, give up, or a
   reminder turn. No `TODO.md` change for `taskTimeoutMinutes` is a timeout.
7. **Verify** (optional). With a `CONTROL.md` `verify` command: run it, keep the change on
   green, send a fix turn on red, reset to the pre-task commit when the budget runs out.
8. **Report and repeat.** Send `task_done` with the output and run due periodic actions
   (`src/periodicActions.ts`: compact, skills, memory, summary, prune TODO, journal).
   `reauth_required` and rate limits pause the loop.

Related: `src/todoWriteManager.ts` (idempotent append by task id), `src/todoTaskVerifier.ts`
(the delayed `task_ack`), `src/rateLimit.ts`, `src/sessionState.ts`
(`.autodev/session-state.json`), `src/core/controlSpec.ts`, `src/journal.ts`.

## Providers

Ten provider ids across five families (`claude`, `grok`, `opencode`, `copilot`, `dummy`).
See [providers.md](providers.md) for behaviour.

- `src/providers.ts`: ids and labels.
- `src/providers/base/`: the contract, registry and service bases (`ProviderEvents`,
  `ProviderModels`, `ProviderSessions`, `ProviderState`, `ProviderNormalizer`,
  `ProviderUsage`, `ProviderManager`).
- `src/providers/{claude,grok,opencode,copilot,dummy}/`: one folder per family.
- `src/providers/acp/AcpSession.ts`: the shared ACP client used by grok and opencode.
- `src/core/runnerDefaults.ts`: runner/model precedence and the per-turn model overlay.
- `src/core/providerStatus.ts`: install / sign-in detection for `autodev providers`. Grok's
  binary and data dir come from `resolveGrokBin` / `grokHomeDir` in `src/core/binDetect.ts`,
  the same resolver the grok runner uses.

### Persistent provider sessions

Every family keeps **one long-lived process (or in-process client) per workspace** and
sends each task as a new prompt into it, instead of spawning the CLI per turn:

| Family | Persistent backend | Registry |
|---|---|---|
| grok | `grok agent stdio` over ACP (`GrokAcpSession`) | `Map<root, GrokAcpSession>` in `grok/tui.ts` |
| opencode | `opencode acp` (`AcpSession`), else in-process SDK server | `opencode/acp.ts`, `opencode/sdk.ts` |
| claude | `@raylin01/claude-client` stream-json client | `claude/tui.ts` |
| copilot | Copilot SDK `LocalSession` | `copilot/sdk.ts` |

ACP sessions do `initialize`, then `session/new` or `session/load`, then one
`session/prompt` per turn. A prompt sent mid-turn is queued, which is how steers reach a
running agent. Each family has an env switch back to the per-turn process (listed in
[configuration.md](configuration.md#persistent-sessions-and-acp)). `AutoDev.loop.stop()`
closes all of them. The optional grok **leader** daemon (`grok/leader.ts`,
`grok/keepalive.ts`) keeps a grok session alive across loop restarts.

## Hook events

Tool activity from every provider ends up in `<workspace>/.autodev/hooks-events.jsonl`:

- **Claude:** hooks for every Claude Code event in `.claude/settings.json` run
  `.autodev/scripts/hook-append.mjs`, which appends the hook's stdin JSON
  (`src/hooksManager.ts`).
- **Copilot CLI:** hooks in `.github/copilot/settings.json`.
- **OpenCode CLI:** a plugin at `.opencode/plugins/autodev-hooks.ts`
  (`src/openCodeHooksManager.ts`).
- **Per-turn command providers:** synthetic `SessionStart`/`SessionEnd`, plus stdout turned
  into `Notification` events by `src/core/liveNarration.ts`.
- **SDK, ACP and grok paths:** written directly through `appendHookEvent`.

`src/providers/base/ProviderNormalizer.ts` (re-exported by `src/hookEventNormalizer.ts`)
maps every source onto one schema: `hook_event_name`, `event_type`, `provider`,
`tool_name`, `tool_input`, `tool_output`, `success`, `session_id`, `message`, `timestamp`.

Every 10 seconds the loop reads new lines (starting from the file size at startup, so a
restart doesn't replay), drops duplicates seen in the last 30 seconds, redacts secrets
(`src/core/redactSecrets.ts`), and sends `hook_event` frames over the WebSocket. The loop
claims `.autodev/hook-forwarder.lock` so a co-located `mcp-operate` bridge doesn't forward
the same events again.

## Office connection

- `src/webSocketPoller.ts`, `src/wsHandshake.ts`: a dependency-free WebSocket client.
  Handles deliveries, steers, `mcp_update` / `skill_update` / `settings_update`,
  `agent_removed` (`src/core/agentRemoved.ts`),
  export/restore, file-browser, git and VNC/RDP frames; dedups deliveries, sends
  `task_ack`, and refreshes `.autodev/ws-presence.lock`.
- `src/webhook.ts`, `src/webhookPoller.ts`: outbound `task_start` / `task_done` / … events.
- `src/connect.ts`, `src/commands/connect.ts`: `applyWsUrl` / `applySetupUrl` binding.
- `src/commands/office.ts`, `src/core/officeRoster.ts` (roster parse + start/stop plan), `src/core/officeRoot.ts`, `src/core/officeAuth.ts`,
  `src/core/userConfig.ts`: `autodev office` / `login`, the office root and the preflight.
- `src/pendingSteers.ts`, `src/presenceGuard.ts`, `src/core/stopMarker.ts`: durable steers,
  the duplicate-loop guard, the "stay stopped" marker.
- `src/commands/mcpOperate.ts` (~1.7k lines): the operator MCP bridge (proxy,
  `wait_for_events`, `ask_user`, `graph_*`, activity forwarding, presence, single-instance
  lock). `src/officeSocket.ts` is its presence socket.

## Config and MCP

- `src/core/settingsLoader.ts`: settings schema and `SETTINGS_DEFAULTS`
  (`.autodev/settings.json`, legacy `.vscode/autodev.json`), `DEPRECATED_SETTINGS`, and the
  `_explicit` marker helpers (`hasExplicitUserSetting`, `isDefaultsDump`,
  `omitDefaultedKeys`) behind the loop's `resumeSession` default.
- `src/core/settingsCoerce.ts`: typed parsing of `autodev config set` values.
- `src/core/userConfig.ts`: `~/.autodev/config.json`.
- `src/core/projectMcp.ts`, `src/configManager.ts`, `src/mcpManager.ts`: `.mcp.json`, the
  disabled side store and the fan-out to every provider ([mcp.md](mcp.md)).
- `src/core/mcpCatalog.ts`, `src/core/mcpCatalogMigrate.ts`, `src/core/binDetect.ts`,
  `src/core/gimpPluginInstall.ts`: the MCP catalog and creative-app detection.
- `src/core/projectSkills.ts`: office-pushed Claude Code skills.
- `src/core/projectGitignore.ts`: the `.gitignore` entries.

## Supporting subsystems

| Area | Paths |
|---|---|
| Interactive panels | `src/git/`, `src/vnc/`, `src/rdp/`, `src/fileBrowser.ts` |
| Backup / move | `src/agentBackup/`, `src/commands/export.ts`, `src/commands/import.ts` |
| Project graph | `src/graphStore.ts`, `src/graphRender.ts`: append-only typed nodes/edges in `.autodev/graph/graph.jsonl`, exposed as `graph_*` tools |
| Secret redaction | `src/core/redactSecrets.ts`: `redactSecrets` for everything sent to the office; `maskSettingValue` / `maskSettings` / `redactUrl` for local output (`config`, `mcp list`, `login`, `office`, `connect`, the `mcp-operate` banner) |
| Notifications / inbound | `src/discordGateway.ts`, `src/discordPoller.ts`, `src/emailPoller.ts` |
| Usage | `src/core/claudeUsage.ts`, `src/providers/base/ProviderUsage.ts` |
| Sessions | `src/sessions.ts`, `src/sessionsGlobal.ts` |

## How the other AutoDev apps use the CLI

`package.json` exports `.` → `out/cli.js` and `./*` → `out/*.js`, so any compiled module
can be imported as `autodev-cli/<path>`.

- **VS Code extension: in process.** It depends on `autodev-cli` (a local `file:` link at
  build time), maps `autodev-cli/*` to `out/*`, and bundles it with esbuild. It imports the
  loop runner, `sendPromptToAi`, `applySetupUrl`/`applyWsUrl`, hooks, config, todo,
  providers and backup modules, and runs the loop with its own `VsProcessLauncher` and
  `VsFileWatcher`. It never shells out to `autodev`. It copies the CLI's `media/profile`
  files at build time, so changing them requires an extension rebuild.
- **Desktop app: subprocess.** It pins an exact `autodev-cli` version, bundles it, and
  resolves `bin/autodev.js` (override with `AUTODEV_CLI_JS`). Loops run as
  `node autodev.js start <path> -p <provider>` with `AUTODEV_EXIT_WITH_PARENT=1` (plus
  `AUTODEV_GROK_LEADER=1` for grok and `AUTODEV_WORKSPACE_ROOT`). Data comes from the JSON
  modes: `sessions --all --json`, `session-show --json`, `providers --json`,
  `models --json`, `mcp catalog|list|detect --json`, plus `mcp add/remove`, `export`,
  `leader-stop`, `init`, `status` and `connect --setup-url`. The app binds office
  workspaces itself and spawns `start`; it doesn't call `autodev office`.

Keep the `--json` shapes of those commands stable; the app parses them.

## Build and test

```bash
npm install
npm run build     # tsc -p ./ → out/
npm run dev       # tsc --watch
npm test          # chained Node smoke tests (test/*.smoke.mjs)
```

Each smoke test runs on its own: `node test/<name>.smoke.mjs`. Most import from `out/`, so
build first. A few smoke tests exist but aren't in the `npm test` chain in
`package.json`.

## Gotchas

- `bin/autodev.js` refuses to run without `out/`.
- `TODO.md` must have a `## Todo` heading; the scaffold ships no example task, because a
  stray `[ ]` line is a real task.
- Built-in runner differs by entry point: `start`, `init` and the SDK default to
  `claude-tui`; `office` and `up` default to `claude-cli`.
- Loop agents and MCP-only agents get the identical `pixel-office` MCP entry. The bridge
  decides at runtime whether to open a presence socket (not while a live loop owns
  `.autodev/ws-presence.lock`).
- The office API key is read from settings at runtime and never written into a provider
  config.
