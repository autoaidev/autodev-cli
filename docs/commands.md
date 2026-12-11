# Command reference

Every `autodev` command and flag, generated from the commander definitions in
`src/cli.ts` and `src/commands/*.ts` (v1.4.221). Run `autodev <command> --help` for the
same text in your terminal.

Unless noted, `[path]` is the workspace directory and defaults to the current directory.

- [Top-level shortcut](#top-level-shortcut)
- Workspace: [`init`](#autodev-init-path) · [`start`](#autodev-start-path) · [`status`](#autodev-status-path) · [`config`](#autodev-config-path) · [`tail-output`](#autodev-tail-output-path)
- Office: [`login`](#autodev-login) · [`office`](#autodev-office-slug) · [`connect`](#autodev-connect-path) · [`mcp-operate`](#autodev-mcp-operate-path) · [`deprovision`](#autodev-deprovision-path)
- Runners and models: [`providers`](#autodev-providers) · [`defaults`](#autodev-defaults) · [`models`](#autodev-models)
- MCP: [`mcp list|add|remove|resync|enable|disable|catalog|demo-key|gimp-install-plugin|detect`](#autodev-mcp)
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
| `--git` | | Set `gitEnabled=true` |
| `--file-browser` | | Set `enableFileBrowser=true` |
| `--profile <path>` | | Set `profilePath` |
| `-V, --version` | | Print the version |

```bash
autodev --setup-url='https://app.pixeloffice.org/api/cli/setup/<id>?expires=…&signature=…' --ide=vscode .
```

Init only runs when `--ide`, `--git`, `--file-browser` or `--profile` is present; `--connect`
alone just binds.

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
| `--profile <path>` | | `profilePath` |
| `--force` | | Overwrite an existing `TODO.md` and `settings.json` |

Without `--force`, an existing `settings.json` is kept and only the `--git`,
`--file-browser` and `--profile` toggles are patched in.

```bash
autodev init                           # current directory, claude-tui
autodev init ~/proj -p grok-acp        # pick the runner
autodev init . --git --file-browser
```

### `autodev start [path]`

Run the autonomous task loop: take the first `- [ ]` task under `## Todo` in `TODO.md`,
drive the provider until the task is checked off, repeat. Ctrl+C stops it.

| Flag | Default | Effect |
|---|---|---|
| `-p, --provider <provider>` | see below | Runner for this run |
| `-m, --model <model>` | see below | Model for this run (applied in memory, never saved) |
| `--todo <file>` | `TODO.md` | Task file, relative to the workspace |
| `--once` | off | Exit when the TODO drains instead of polling forever |
| `--session-name <name>` | | Display name (opencode `--title`, copilot `--name`, office) |
| `--force` | | Start even if another live loop owns this workspace |

Runner precedence: `-p` > `provider` explicitly set in `.autodev/settings.json` >
`defaultProvider` from `autodev defaults` > `claude-tui`.
Model precedence: `-m` (only for the runner's family) > the workspace `<family>Model` >
your default model for that family > the runner's own default.

Duplicate-loop guard: if `.autodev/ws-presence.lock` names another live process that
refreshed it in the last 90 seconds, `start` warns and exits 0. `--force` skips the check.
An explicit `start` also clears the `.autodev/stopped` marker.

```bash
autodev start                         # cwd, resolved runner
autodev start ~/proj -p opencode-cli -m anthropic/claude-sonnet-4-5
autodev start . --once --todo BACKLOG.md
```

### `autodev status [path]`

Summarise the task file (`todoPath`, else `TODO.md`): provider, remaining/todo/active/done
counts, in-progress tasks and the next 10 tasks. Exits 1 if the file doesn't exist.

| Flag | Effect |
|---|---|
| `--all` | Also list completed tasks |

### `autodev config [path]`

Print every setting in `.autodev/settings.json`, merged with defaults. Values whose key
contains `token`, `password` or `apikey` are masked (note: `wsUrl` embeds the office token
and is **not** masked).

```bash
autodev config                              # print all
autodev config get provider                 # one key
autodev config set provider grok-acp        # write one key
autodev config set taskTimeoutMinutes 60
autodev config set gitEnabled true          # booleans: "true" or "1"
```

- `config set <key> <value> [path]`: the key must exist in the settings schema. The value is
  coerced by the type of the default: numbers via `Number()` (no validation; a non-number
  is stored as `null`), booleans are `true` only for `true`/`1`, everything else is stored
  as a string. **Arrays and objects are not parsed** (e.g. `disabledBuiltinMcp`); edit the
  JSON file or use `autodev mcp enable/disable` instead. The success message echoes the value.
- `config get <key> [path]`: print one value.

### `autodev tail-output [path]`

Print the newest captured stdout of the provider CLI (`.autodev/output/<provider>/<id>.txt`,
found through `<provider>.latest`).

| Flag | Effect |
|---|---|
| `--raw` | Print raw bytes (no BOM stripping) |

---

## Office commands

See [office.md](office.md) for the full flow.

### `autodev login`

Authenticate to a pixel-office server and store a `pat_` token in
`~/.autodev/config.json` (mode 0600). A preflight (`GET /api/offices`) must pass before the
token is saved. The token is never printed.

| Flag | Default | Effect |
|---|---|---|
| `--url <baseUrl>` | `$AUTODEV_SERVER_URL`, else stored `baseUrl`, else `https://app.pixeloffice.org` | Server |
| `--email <email>` | prompted | Account email |
| `--password <password>` | prompted, hidden | Account password |
| `--token <pat_…>` | | Store a pasted token instead of logging in |
| `--name <name>` | `autodev-cli` | Name of the minted token |

Without a TTY, pass `--email` and `--password` (or `--token`).

```bash
autodev login
autodev login --token pat_xxxxxxxx
autodev login --url https://office.example.com --email you@example.com
```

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

Ctrl+C sends SIGINT to every loop and exits after 2 seconds; a second Ctrl+C exits
immediately (code 130).

```bash
autodev office my-team
autodev office my-team -p grok-acp --interval 30
autodev office my-team --base-dir /srv/agents/my-team --no-watch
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
| `--mcp-only` | MCP-only agent: `mcpOnly=true`, and the operator bridge is written into provider configs (no loop needed) |

Writes `wsUrl`, `serverBaseUrl`, `serverApiKey`, `webhookSlug`, `hooksEnabled=true` and
`autoStartLoop=true`, installs hooks, syncs MCP configs, and applies Claude permissions.

```bash
autodev connect --setup-url='https://app.pixeloffice.org/api/cli/setup/<id>?expires=…&signature=…' .
autodev connect --url='wss://app.pixeloffice.org/ws?token=<api_key>&endpoint=<slug>' --mcp-only .
```

### `autodev mcp-operate [path]`

Run the MCP server that operates a pixel-office character. It proxies the office
operator MCP (`<origin>/api/office-mcp`) and adds the client-side tools `wait_for_events`,
`ask_user` and the project-graph `graph_*` tools. Speaks stdio by default. Usually
launched by the `pixel-office` entry that the MCP sync writes; see [mcp.md](mcp.md#the-pixel-office-entry).

| Flag | Default | Effect |
|---|---|---|
| `--url <url>` | from the workspace binding | Operator MCP URL |
| `--key <apiKey>` | workspace `serverApiKey` | Character API key (Bearer) |
| `--http-port <port>` | | Serve Streamable HTTP at `http://<host>:<port>/mcp` instead of stdio |
| `--http-host <host>` | `127.0.0.1` | Bind address for `--http-port` |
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

A still-bound workspace re-creates the entry on its next MCP sync. To keep it off, also
run `autodev mcp disable pixel-office` (or unbind the workspace).

---

## Runners and models

### `autodev providers`

List every runner with install and sign-in status on this machine, plus your defaults.
"Signed in" is a presence check (credential file or env var), not a live login.

| Flag | Effect |
|---|---|
| `--json` | Machine-readable output (used by the desktop app; always includes `dummy`) |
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
| `list [path] [--json]` | Name, kind (`builtin`/`user`), enabled, transport, detail. `--json` prints raw entries **including headers and env** |
| `add <name> [path]` | Add a user server (flags below) |
| `remove <name> [path]` (alias `rm`) | Remove a user server. Built-ins can only be enabled/disabled |
| `resync [path]` | Re-run the sync; also migrates `blender`/`gimp` entries to the current catalog |
| `enable <name> [path]` | Enable a user server or the `pixel-office` built-in |
| `disable <name> [path]` | Disable; user entries move to `.autodev/mcp-disabled.json` with their config. The four core built-ins can't be disabled |
| `catalog [--json]` | Known servers for the app/extension picker |
| `demo-key [--json] [--server <id>]` | Fetch a free 24-hour demo key (default server `syntheticmem`). Writes nothing |
| `gimp-install-plugin [dir]` | Install the GIMP 3.x MCP plugin + client into a GIMP config dir (default: newest `3.*`) |
| `detect [path] [--json] [--enable blender\|gimp] [--gimp-client <path>]` | Detect Blender/GIMP; `--enable` writes and syncs their MCP server |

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
