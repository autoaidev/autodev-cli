# MCP servers

AutoDev keeps one list of MCP servers per workspace and writes it into every provider's
config, so Claude, Grok, OpenCode, Copilot and VS Code all see the same tools.

## Source of truth: `.mcp.json`

`<workspace>/.mcp.json` (Claude Code's project format) is the canonical list. The CLI is
the owner: edit it with `autodev mcp …` (or by hand, then `autodev mcp resync`).

```jsonc
{
  "mcpServers": {
    "fs": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/srv/data"],
      "env": {},
      "alwaysLoad": true,
      "_meta": { "managedBy": "autoaidev", "name": "fs", "kind": "user" }
    },
    "tracker": {
      "type": "http",                       // or "sse"
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

- An entry with a non-empty `url` is remote (`type` defaults to `http`); otherwise it is
  stdio (`command`, `args`, `env`).
- `_meta.kind` marks an entry as `user` or `builtin`. Entries without it count as user
  entries. The CLI adds `_meta` and `alwaysLoad: true` to everything it writes.
- The file is written with mode 0600.

## Built-in servers

| Name | Command | Can disable? |
|---|---|---|
| `memory` | `npx -y @modelcontextprotocol/server-memory` | no |
| `playwright` | `npx -y @playwright/mcp@latest` | no |
| `sequential-thinking` | `npx -y @modelcontextprotocol/server-sequential-thinking` | no |
| `computer-use-mcp` | `npx -y computer-use-mcp` | no |
| `pixel-office` | `autodev mcp-operate . [capability flags]`, or `npx -y autodev-cli@latest mcp-operate <folder> [flags]` when `autodev` is not a real install on PATH | yes |

`memory` runs without `MEMORY_FILE_PATH`, so it uses its default `memory.jsonl` inside the
installed package directory.

### The `pixel-office` entry

When the workspace is bound to an office (`serverBaseUrl` and `serverApiKey` set), the sync
adds:

```json
"pixel-office": { "command": "autodev", "args": ["mcp-operate", ".", "--git", "--file-browser"] }
```

That bare `autodev` is written only when `autodev` resolves on PATH to a real install:
a global `npm install -g`, or the desktop app's `~/.autodev/bin/autodev` shim. An
`npx` cache copy does not count — it is on PATH only while the `npx` command is
running, and neither does one in a project's `node_modules/.bin` (npm puts that on
PATH only during `npm exec`, `npx <bin>` or an npm script). Otherwise the sync writes the same form the desktop app uses:

```json
"pixel-office": { "command": "npx", "args": ["-y", "autodev-cli@latest", "mcp-operate", "/path/to/folder", "--git"] }
```

On Windows the entry is `"command": "cmd", "args": ["/c", "npx", "-y", …]`, the form
the desktop app writes; the arguments are not pre-quoted (clients quote argv). When git
tracks `.mcp.json`, the path argument stays `.` so no local path lands in a shared file.
A later sync replaces a bare `autodev` entry this CLI wrote earlier, but never in a
`.mcp.json` that git tracks. Your own
`pixel-office` entry (tagged `kind: "user"`, or with its own `--url` / `--key` /
env) is left alone. `connect` prints one line, `Office bridge command: …`, naming
the form it wrote.

The capability flags come from settings: `enableFileBrowser` → `--file-browser`,
`gitEnabled` → `--git`, `vncEnabled` → `--vnc`, `rdpEnabled` → `--rdp`,
`mcpUpdateEnabled` → `--mcp-update`, `skillUpdateEnabled` → `--skill-update`.

It is a stdio entry, not a remote (`http`/`url`) server. The entry contains no key and no
URL. The bridge reads both from `.autodev/settings.json` at runtime, so the office key is
never copied into a provider config. Loop agents and MCP-only agents get the same entry.
At runtime the bridge opens its own presence socket only when no live `autodev start` loop
owns the slug; see [office.md](office.md#mcp-only-agents).

To turn it off: `autodev mcp disable pixel-office` (sets `disabledBuiltinMcp:
["pixel-office"]`). `autodev deprovision` sets the same opt-out on a bound workspace. It is
cleared by `autodev mcp enable pixel-office`, or by an explicit bind (`autodev connect`,
or the top-level `--connect`/`--setup-url`) to a different `wsUrl`. Re-connecting with the
same URL and `autodev office` leave it in place.

You can't `mcp add` a server under a built-in name (the four core names, `pixel-office`, or
any entry tagged `builtin`): the command exits 1, because the sync would drop or overwrite
such an entry.

### Tools on the office bridge

`autodev mcp-operate` is the `pixel-office` server. It proxies the office operator MCP
and adds tools of its own. Outbound text is passed through `redactSecrets` before it
leaves the machine.

The office owns the rest. The bridge passes the office's own `tools/list` through
unchanged, so the set is whatever `/api/office-mcp` offers, for example `whoami`,
`get_tasks`, `start_task`, `complete_task`, `report_activity`, `post_message`,
`set_status`, `check_messages`, `send_message`, `list_agents`, `get_room`,
`get_events`, `assign_task`, `create_choice_request`, `get_choice_answer`, and the
[workflow tools](#workflow-tools) below. The same six workflow tools are also on the
A2A MCP surface (`/api/mcp/a2a`).

The bridge adds these itself:

| Tool | What it does |
|---|---|
| `wait_for_events` | Block until office activity arrives (steers, messages, tasks, status). `timeout_seconds` defaults to 25 and caps at 55. Buffered events return immediately. On a client that can run MCP calls as background tasks, the office's own `wait_for_events` is used instead and the call is proxied |
| `ask_user` | Ask the user a question, or a multi-step wizard (`title` plus `steps`), and block for the answer. Options are strings or `{label, description}`. `allow_other` allows free text. `multi_select` allows several choices. If the result says "Still waiting…", call `ask_user` again with the same `request_id`. Handled on the bridge; the office stores the question |
| `graph_add_node`, `graph_add_edge`, `graph_query`, `graph_map`, `graph_search`, `graph_neighbors`, `graph_toc`, `graph_rollup`, `graph_pin`, `graph_supersede`, `graph_stats` | The project graph under `.autodev/graph/`. Structured facts shared across sessions, separate from prose memory. Handled on the bridge, not proxied |

`ask_user` with `steps` is the launch-style wizard: each step has its own question and
options, and the office chat collects the answers. See
[office.md](office.md#mcp-only-agents) for how a chat client becomes the character.
`autodev mcp doctor` (below) checks that the server entries themselves can start.

### Workflow tools

These six tools live on the office MCP server. The bridge proxies them as they are.
How a released step becomes a `TODO.md` line is in [office.md](office.md#workflows).

Every agent in the office can call the four read tools. They see that office's
workflows only: not another office, not an archived workflow, and not a personal or
organization library copy. A workflow from anywhere else is refused with
`Refused: that workflow is not in your office.` A run from anywhere else is refused
with `Refused: that run is not in your office.` `list_workflows` and `get_workflow`
report every role a step names (`roles`, `role`, `agent`, `agent_name`, `team_name`,
and `leader`).

| Tool | Arguments | Result |
|---|---|---|
| `list_workflows` | `query` (optional string). Matched against name, slug, or description | `{ok, workflows: [{id, slug, name, steps, roles, inputs}]}`, at most 50. `steps` is the step count. `inputs` entries are `{name, type, required, description}` |
| `get_workflow` | `workflow` (required). Id or slug in this office | `{ok, workflow}` with the summary, `description`, `stepList` (`key`, `name`, `role`, `dependsOn`), and the Markdown `headings`. `role` is the step's role names joined with commas |
| `workflow_runs` | `status` (optional): `running`, `needs_attention`, `completed`, `failed`, `cancelled`. `limit` (optional integer, 1–50, default 20) | `{ok, runs: [{run, steps}]}`. Each step has `stepKey`, `name`, `status`, `lane`, `assignee` |
| `workflow_run` | `run` (required). Run id in this office | `{ok, run, steps}`. The run adds `inputs`. Each step adds `cycle`, `seq`, `attempt`, `role`, `agentId`, `taskId`, redacted `output` (at most 2000 characters), and `error` (at most 500) |

`start_workflow` and `control_workflow_run` are listed only for the office leader or a
co-leader, and the office checks that again on every call. Turning off team
management does not hide them. The owner has to have approved the agent. An
unapproved leader still sees both tools. The call returns JSON-RPC `-32602` with the
message `The office owner has to approve this agent before it can use office secrets.`
and `data.reason` `needs_owner_approval`. Any other agent gets a normal tool result,
`{ok: false, errors: ["Refused: only this office's team leader or a co-leader can start or control a workflow."]}`.

| Tool | Arguments | Result |
|---|---|---|
| `start_workflow` | `workflow` (required, id or slug). `inputs` (optional object, at most 64 KB as JSON). `role_map` (optional object: role name → an agent slug, an id, or a list of either, all in this office; a list fans that role out; the caller may name itself; at most 100 entries, 16 KB as JSON, and 100 agent refs in all). `idempotency_key` (optional string, at most 120 characters) | `{ok, runId, reused, skipped, errors, unmappedRoles}`. `errors` is a list of strings (a file error `{path, message}` becomes `path: message`). `skipped: true` means a concurrency rule declined another run. `reused: true` means this idempotency key already had a run of this workflow |
| `control_workflow_run` | `run` (required). `action` (required): `cancel`, `retry_step`, or `skip_step`. `step` (step key, required for `retry_step` and `skip_step`) | The `workflow_run` payload, plus `ok`. A step that cannot be retried or skipped has `ok: false` and `errors`. Cancelling a run that has already completed or failed returns `ok: false` with `That run has already finished.`, and the run keeps its outcome. Cancelling a run that is already cancelled returns `ok: true` |

The idempotency key is per workflow. The office stores it as that workflow's key, so
the same key on another workflow starts that workflow instead of returning the first
run, and an agent's key never matches a run started from the office UI. A key longer
than 120 characters (counted in bytes) is refused with JSON-RPC `-32602`. A key that
is empty or only spaces is the same as no key.

An oversized `role_map` (more than 100 entries, more than 16 KB as JSON, or more than
100 agent refs) is refused with JSON-RPC `-32602` (`role_map is too large.`), and so
are `inputs` over 64 KB as JSON (`inputs are too large.`). These checks run before the
office looks up the workflow, so such a call spends no throttle slot.

Starts are limited to 10 a minute for that agent (the office's default). The limit is
checked only after the workflow is in this office and `role_map` resolves. A bad
argument, a workflow that is not in this office, or an agent id or slug that is not in
this office is refused before that and does not spend a slot. An agent of another
office and an agent that does not exist get the same refusal,
`Refused: role_map names an agent that is not in your office.` Repeating an existing
idempotency key does not spend one either. A start that is counted and then does not create a run (the workflow rejects
the inputs, a role is unmapped, or a concurrency rule skips it) is refunded.

`get_tasks` and `start_task` (office MCP) add `workflow: {runId, name, stepKey, step,
of, outputKeys}` to a task that is a step. `agent_tasks` (office MCP and the A2A MCP)
appends a `Workflow steps` section with one `• <task id> workflow: {…}` line per step.
`step` and `of` are that step's N of M. `outputKeys` are the `output_schema` property
names, plus `output_key` when the step sets one. Finish the step with `complete_task`
and the result it asks for. The office MCP instructions say the next step then starts
on its own. See [office.md](office.md#how-a-step-arrives).

## Enabling and disabling

- **User servers:** `autodev mcp disable <name>` moves the entry, credentials included, to
  `.autodev/mcp-disabled.json` (mode 0600, deleted when empty). `enable` moves it back.
  Disabled entries aren't left in `.mcp.json` because Claude and Grok read that file
  directly and ignore an `enabled: false` flag.
- **Built-ins:** toggled through the `disabledBuiltinMcp` setting. Only `pixel-office`
  (and optional catalog built-ins) can be disabled; the four core servers are always on,
  and listing one there has no effect. A disabled built-in is absent from `.mcp.json`, so
  `mcp list` doesn't show it.

## Servers the office pushes

The office can give a character MCP servers (an `mcp_update`), for example its memory:

| Pushed entry | Accepted |
|---|---|
| plain `http`/`sse` | Always. It starts no program here. Your own entry of the same name stays as it is. |
| `enabled: false` (also `"false"` or `0`) | Not written, and its key is not stored. If AutoDev previously wrote that server for the office, it is removed from `.mcp.json` and from every provider config the sync writes. A server you added yourself is left as it is. |
| runs a `command`, or contains something a client fills in from this computer (`${VAR}`, `$(…)`, `{env:…}`, `{file:…}`) | Only after `autodev config set mcpUpdateEnabled true`. An older push with that opt-in replaces your user entries. A push that includes `removed` does not: it only adds, updates, and unloads the names it lists. |
| has a `headersHelper`, uses a shell, or runs AutoDev itself (except the office's own Jira bridge) | Never |

A push may include `removed`, the office servers to unload. Servers in `mcpServers` are
added or updated. A server the push does not mention stays, including one whose new body
this CLI refuses. An empty `mcpServers` together with `removed` unloads those names; it
is not "no change". Only a server AutoDev wrote for the office is removed (the names are
recorded in `.autodev/pushed-mcp.json`, names only). A server you added under the same
name is left as it is, in `.mcp.json` and in every other provider file. A push that
includes `removed` never replaces your own servers, even when `mcpUpdateEnabled` is on.

A push with no `removed` list — what an older office sends — does not treat an empty
server map as a removal: that push changes nothing, as before. A non-empty push from
that older sender still replaces the previous remote office set.

Turning a pushed server off and later sending it again without `enabled: false` writes it
once more. A server you switched off yourself stays off until you enable it.

A pushed value may be a credential reference instead of the secret: an object
`{"$cred":"<id>"}` used as an entire env value, an entire header value, or one
`args` element. An optional `"$template"` string contains `{value}` once, for
example `"Bearer {value}"`. A reference has to sit on a field the config writer
keeps: a header on a remote server, or an env value or args element on a stdio
server. Anything else is refused and nothing is written. This CLI resolves a
kept reference only when it was built with
that support and the office sends a grant and a resolve URL with the push (or
asks the CLI to fetch a grant). The CLI does not create or sign the grant. The
secret is written only into the MCP config files this CLI already writes, with
the same permissions as any other pushed server, and is registered for redaction
so logs, hook events and the MCP report do not repeat it. If the office does
not send a grant, or resolution fails, that push is not written: the placeholder
is never stored as text, the named servers are not started, and the report
carries the status code only. `removed` on a push that contains a placeholder
is applied in that same write, and only after resolution succeeds. A push that
does not use `$cred` is unchanged, including `removed` and `enabled: false`.

The resolve URL must be `https`, unless its host is loopback (`127.0.0.0/8`, `::1`, or `localhost`). It must also be the same origin as this workspace's office connection (`serverBaseUrl`, with `ws`/`wss` read as `http`/`https`), or a host in `mcpCredResolveHosts`. That list is empty until you set it, so the default is the office origin only. A hosted office resolves credentials on the deployer, which is not the office host: add the deployer with `autodev config set mcpCredResolveHosts deploy.example.com`. An entry is a hostname (`deploy.example.com`), a host and port (`deploy.example.com:8443`), or an origin (`https://deploy.example.com`). Several hosts are separated by commas. A hostname with no port allows any port; a port allows only that port. The list does not relax the `https` rule. A push cannot add a host — `settings_update` does not accept this key. A resolve URL that fails either check is not contacted, and that push is not written.

The same check also reads a user-level list, `mcpCredResolveHosts` in `~/.autodev/config.json`, for every workspace on this machine. `autodev connect --setup-url` (and the top-level `--setup-url`) records one entry from the setup payload when it includes `credentials.resolve_origin`. The value has to be an origin: `https://host`, `https://host:port`, or `http://` only for a loopback host. A path, query, fragment, or userinfo is refused, and so is plain `http` to any other host. The connect still succeeds. A refused or capped value is not stored. The stored form always includes the port (`https://host` is kept as `https://host:443`, and `http://127.0.0.1` as `http://127.0.0.1:80`) so that origin is the only port that is trusted. The same origin is not added twice. The list stops at 32 entries; connect does not drop older ones to make room. `autodev connect --no-resolve-host` (and `--no-resolve-host` with the top-level `--setup-url`) skips the field. `autodev config get --user mcpCredResolveHosts` prints the list, or `[]` when it is empty. A direct `--url` bind has no setup payload, so it does not add a host. An office push cannot add one either. When an origin is added, the log line is the code `mcp_cred_resolve_host_added` and does not include the origin.

Pushes for one workspace run one at a time, including a push with no placeholder. A push that is still resolving when a newer push for that workspace is accepted is not written.

A placeholder is resolved only for a server this push will actually store. Servers that fail the safety checks, servers that run a program while `mcpUpdateEnabled` is off, and servers the bridge will not write, do not spend the grant. Those servers are not written, and the rest of the push is applied as usual.

In an attached folder (your own project) they go to `.autodev/mcp-remote.json` for the AutoDev
loop only; `.mcp.json` is never changed. `mcp-operate` adds servers to `.mcp.json` only in a
workspace AutoDev is bound to, and not when git tracks that file, unless `mcpUpdateEnabled`
is on. It can still remove a server it already wrote.

## The sync (fan-out)

`syncProjectMcpServers` runs after every `autodev mcp add/rm/enable/disable/resync/detect
--enable`, on `connect` (and the top-level `--connect`/`--setup-url`), and at loop startup
when the workspace is office-bound. It also runs when the office pushes servers
([below](#servers-the-office-pushes)). `init` does not sync. An unbound workspace gets provider files
only after its first `autodev mcp` command.

The effective set is the enabled built-ins plus the enabled user entries. A user entry with
the same name as a core built-in is dropped. The sync writes:

| Target | Key | Shape |
|---|---|---|
| `.mcp.json` | `mcpServers` | Canonical form (Claude Code reads it directly) |
| `.vscode/mcp.json` | `servers` | stdio `{command, args, env}`; remote `{type, url, headers}` |
| `opencode.json` | `mcp` | stdio `{type: "local", command: [cmd, …args], environment, enabled, timeout}`; remote `{type: "remote", url, headers, enabled, timeout}`; also `experimental.mcp_timeout` |
| `.autodev/copilot-mcp.json` | `mcpServers` | Regenerated each time; passed to Copilot with `--additional-mcp-config` |
| `.grok/config.toml` | `[mcp_servers.<name>]` | `command`/`args`/`env` or `url`/`headers`, plus `enabled` and `startup_timeout_sec` |

In each file only AutoDev-managed names are added, updated or removed; servers you added
there yourself are left alone. All targets are written 0600. Timeouts come from
`mcpStartupTimeoutSec` (default 90 seconds).

Servers are never added to the global `~/.copilot/mcp-config.json`. Managed names are pruned
from it when it exists, because several agents on one machine would overwrite each other's
entries there (remote entries can carry bearer tokens).

### Claude gates

Claude Code only loads project MCP servers that have been approved, and only calls tools
that are allowed. On every sync AutoDev:

- sets `projects["<workspace>"].enabledMcpjsonServers` in `~/.claude.json` to the effective
  names (plus any non-managed names already there);
- adds `mcp__<name>` to `permissions.allow` in `<workspace>/.claude/settings.json` for each
  effective server, removes rules for managed servers that are no longer enabled, and
  removes a bare `"*"`;
- removes stale `mcpServers` blocks from `.claude/settings.json` and
  `.claude/settings.local.json`.

`connect` additionally updates the user-level `~/.claude/settings.json` (bypass
permissions mode, allow rules for the core servers and `pixel-office`) and marks the
workspace trusted in `~/.claude.json`.

Note that the sync therefore touches two global files: `~/.claude.json` (only
`projects["<workspace>"].enabledMcpjsonServers`, which `claude -p` needs to load project
`.mcp.json` servers non-interactively) and, prune only, `~/.copilot/mcp-config.json`. The
trust flag (`hasTrustDialogAccepted`) is written by `connect`, not by the sync.

## Commands

```bash
autodev mcp list                     # name, kind, enabled, transport, detail
autodev mcp list --json              # entries as JSON, secrets masked
autodev mcp list --json --reveal     # entries as JSON, raw values (headers, env, tokens)

# stdio
autodev mcp add fs --command npx --arg=-y --arg @modelcontextprotocol/server-filesystem --arg /srv/data
autodev mcp add db --command uvx --arg mcp-server-sqlite --env DB_PATH=/srv/app.db

# remote
autodev mcp add tracker --url https://mcp.example.com/mcp --header "Authorization=Bearer <token>"
autodev mcp add events --url https://mcp.example.com/sse --sse

# known catalog server (SyntheticMem memory)
autodev mcp add syntheticmem --key agt_xxxxxxxx
autodev mcp add syntheticmem --demo-key   # free key, expires after ~24 h

autodev mcp disable fs
autodev mcp enable fs
autodev mcp rm fs
autodev mcp resync
autodev mcp catalog --json
```

Notes on `mcp add`:

- `--command` and `--url` are mutually exclusive. Options for the other mode (e.g. `--sse`
  with `--command`) are ignored silently.
- Malformed `KEY=VALUE` pairs are skipped with a warning. The URL scheme and the command
  are not validated.
- Remote headers and stdio env values are copied into every provider file listed above.
  Treat those files as secrets (they are 0600 and gitignored by `init`).
- `--header` / `--env` values are visible in `ps` while the command runs. A program that
  adds a secret-bearing server should call the library entry instead:
  `require('autodev-cli/mcp-secrets').addProjectMcpServer(workspace, name, server)` (or
  `addProjectMcpServerFromSpec({ workspace, name, server })`). It does what `mcp add` does —
  refuses built-in names, saves to `.mcp.json`, checks the entry was stored, syncs every
  provider — and throws `McpSecretsError` with a message that never contains the values.
  `MCP_SECRETS_API` (currently `1`) changes only on a breaking change.

### Creative apps (Blender, GIMP)

```bash
autodev mcp detect                    # is Blender / GIMP installed?
autodev mcp detect --enable blender   # adds blender = uvx … blender-mcp
autodev mcp detect --enable gimp      # installs the GIMP plugin + client, adds gimp = uv run …
autodev mcp gimp-install-plugin       # just install the GIMP 3.x plugin files
```

- Blender needs `uvx`. In Blender, enable the **MCP from Blender Lab** add-on (Edit →
  Preferences → Add-ons; host `localhost`, port 9876) and keep Blender open. Don't use the
  community `blender-mcp` PyPI package or its add-on: it shares the name and port but speaks
  an incompatible protocol. The first start takes about 90 seconds.
- GIMP needs GIMP 3.x and `uv`. The plugin goes into the newest `3.*` GIMP config dir
  (`~/.config/GIMP/3.x` on Linux, `%APPDATA%\GIMP\3.x` on Windows,
  `~/Library/Application Support/GIMP/3.x` on macOS), or into `[dir]` if given. Pass
  `--gimp-client <path>` to point the entry at your own client. The plugin doesn't start
  on its own: in GIMP, run **Tools → MCP → Start MCP Server** (or **Filters → Development →
  Start MCP Server**) and keep the "GIMP MCP Server" window open; it listens on
  `127.0.0.1:9877`. Do this once per GIMP session.
- `mcp resync` re-points any entry named `blender` or `gimp` at the current catalog
  command, so don't reuse those names for other servers.

### `autodev mcp demo-key`

`autodev mcp demo-key [--server syntheticmem] [--json]` fetches an ephemeral key (rate
limit: 5 per hour per IP) and prints it masked; `--json` prints `{key, mcp_url, ttl_hours}`.
It writes no config; use `mcp add syntheticmem --demo-key` to fetch and store in one step.

## Checking that the servers start: `autodev mcp doctor`

```bash
autodev mcp doctor                      # this folder
autodev mcp doctor ~/code/app           # another folder
autodev mcp doctor --json               # the report as JSON (what the app and the extension show)
autodev mcp doctor --no-version-probe   # start no process: read the npx cache, npm config files, PATH and logs only
autodev mcp doctor --repair             # delete broken autodev-cli installs in your npx cache, then check again
autodev mcp doctor --probe-third-party  # also start each other npx server once (runs their code)
```

It reads every stdio entry from the files the sync writes (`.mcp.json`, `.vscode/mcp.json`,
`opencode.json`, `.autodev/copilot-mcp.json`, `.grok/config.toml`, in an attached folder
`.autodev/office-mcp.json`, `.autodev/claude-mcp.json` and `.autodev/opencode/opencode.json`)
plus `.cursor/mcp.json`, `mcp.servers` in `.vscode/settings.json` and
`.github/copilot/settings*.json`. An entry that appears in several files is listed once. For
each AutoDev and npx entry it reports `ok`, `warn` or `error` with the reason and a fix:

- **What `npx -y autodev-cli@<spec>` really runs.** npx installs into
  `<npm cache>/_npx/<hash>/` (usually `~/.npm`). When that folder
  is a partial install, for example after an interrupted first start, npx doesn't notice:
  it runs whichever `autodev` is on PATH instead, often an old global install. The doctor
  reads the folder, names what is missing and what npx would run instead. A folder that
  changed in the last 10 minutes, or that a live process uses, is one npx may still be
  writing: that is a warning, not an error.
- **An older `autodev` on PATH**, which npx falls back to, with its version and the exact
  command to update (`sudo npm i -g autodev-cli@latest` when the global folder isn't yours)
  or remove it (`npm rm -g autodev-cli`).
- **The CLI version the entry's `mcp-operate` arguments need:**

  | Argument | First published version |
  |---|---|
  | `mcp-operate`, `--url`, `--key` | 1.4.16 |
  | `--no-socket` | 1.4.17 |
  | `--file-browser`, `--git`, `--vnc`, `--rdp`, `--mcp-update` | 1.4.50 |
  | `--http-port`, `--http-host`, `--skill-update` | 1.4.93 |
  | `--no-worker` | 1.9.2 |

  An older CLI stops with `error: unknown option '<arg>'`.
- **`node` and `npx` on PATH** (Node.js 22.12 or newer).
- **What Claude Code logged.** It reads Claude Code's MCP logs for sessions started in the
  folder (`~/.cache/claude-cli-nodejs/<folder>/mcp-logs-<server>/`, the newest few files
  per server from the last seven days) and reports `CONNECT_TIMEOUT`s from the last three,
  for example "Claude Code gave “memory” 30s to start and it didn't answer in time … The
  machine was busy or npx was slow."

### What it runs

Nothing from the folder's config, except the launchers AutoDev itself writes, and never
anything that resolves inside the folder:

- AutoDev entries are only these forms: `npx [-y] autodev-cli[@<registry version, range or
  tag>]` (also behind `cmd /c`), a bare `autodev` on PATH, the app's
  `~/.autodev/bin/autodev`, the bin of an autodev-cli package by absolute path, or
  `node <autodev-cli>/bin/autodev.js` / `node <autodev-cli>/out/cli.js` (by real path; no
  other module of the package). An entry that only mentions AutoDev (`./x.sh autodev-cli`,
  `npx some-pkg autodev-cli`, a git or tarball spec) is counted under `skipped.notOurs` /
  treated as a third-party npx server, and never run.
- By default it runs AutoDev's CLI with `--version` to see it really starts, and times
  that, and asks PATH's `node` for its version. For an npx entry that is npx's installed
  copy, run with `node` directly: only the package's own CLI script (its `bin`, else
  `out/cli.js`), by real path, inside the package and outside the folder. The doctor never
  runs npx for an AutoDev entry, so it can't start a download (or leave a half-finished one).
- `--no-version-probe` starts no process at all: node's version is reported only when it is
  the runtime of the doctor itself, everything else is read from files.
- npm's cache is read from npm's own config, never by running npm and never from the
  folder's `.npmrc`: `npm_config_cache`, else `cache=` in your `~/.npmrc`
  (`npm_config_userconfig`), npm's global npmrc and its builtin npmrc, else npm's default.
  A folder whose `.npmrc` sets `cache=` gets a warning (npx run from that folder uses it,
  the doctor doesn't follow it); a cache that resolves inside the folder is not checked and
  never repaired.
- `--probe-third-party` also starts each other npx server once and times its MCP
  `initialize`. That runs their code, and npm writes their arguments into its own logs
  (`<npm cache>/_logs/`), as it does whenever an editor starts them. A first download gets
  up to 3 minutes and is stopped with SIGTERM before SIGKILL; a folder left half-written by
  the doctor's own probe is reported as "still downloading", not as broken (it can stay
  behind as a partial npx folder; the next start or the repair deals with it). `mcp-operate` is
  never started: a second office bridge takes the folder's office connection over from the
  running one for good.

Probes run from an empty temporary folder (so a `node_modules/autodev-cli` in the project
can't answer for them; one older than the entry needs is reported separately), each with a
timeout (`--timeout`, default 30 s) and the whole check with a deadline (`--deadline`,
default 120 s). Every probe's process tree is killed when it ends, when the doctor exits or
is interrupted (SIGINT/SIGTERM/SIGHUP), and by `killMcpDoctorProbes()` for library callers.

### Repair

`--repair` deletes only `_npx/<hash>` folders that are incomplete autodev-cli installs: real
folders directly inside the npx cache whose `package.json` lists nothing but autodev-cli. It
leaves alone any folder that changed in the last 10 minutes or that a live process uses
(Linux: its cwd, arguments or open files), and lists those as "try again later". A folder is
renamed aside before it is deleted, so a concurrent npx never sees it half-deleted. npx
downloads a fresh copy on the next start. It never touches a global install and never edits
an MCP config.

Nothing secret is printed. Commands are shown with `--key ***`, package specs and every
other string in the report have URL credentials and token shapes masked, env values are
passed to the probes but never shown, and anything a probe prints is scrubbed. The doctor
doesn't see the editor's environment: it uses the PATH of the shell that runs it, which can
differ from the PATH VS Code starts servers with.

Programs use the library entry:

```js
const { runMcpDoctor, repairMcpDoctor, formatMcpDoctorReport, killMcpDoctorProbes } = require('autodev-cli/mcp-doctor');
const report = await runMcpDoctor('/path/to/folder', { versionProbe: false }); // read-only
// report.status: 'ok' | 'warn' | 'error'; report.entries[].findings[]: { status, reason, fix?, command?, repairable? }
// on your own shutdown: killMcpDoctorProbes()
```

`MCP_DOCTOR_API` (currently `1`) changes only on a breaking change to the exports or the
report shape.

### Claude Code's MCP start timeout

Claude Code waits 30 seconds for each MCP server to start. When many npx servers start at
once (every MCP client in a window starts its own copies) on a busy machine, they can take
longer, and Claude Code shows them stuck on "Connecting…". Raise the limit with
`MCP_TIMEOUT` (milliseconds). Claude Code reads it from your user settings or from the
environment, not from a project's `.claude/settings.json` or `.claude/settings.local.json`
(checked with Claude Code 2.1.351 and 2.1.353), so set it once for your user, in
`~/.claude/settings.json`:

```json
{ "env": { "MCP_TIMEOUT": "120000" } }
```

Reload the VS Code window afterwards. In VS Code you can also use the user setting
`claudeCode.environmentVariables`. The doctor shows which timeout applies and warns about a
project file that sets `MCP_TIMEOUT` without effect. The Claude Code that AutoDev starts for
a loop already gets `MCP_TIMEOUT` from `mcpStartupTimeoutSec` (90 s by default), unless you
set your own.

## Removing the office server everywhere

`autodev deprovision [path]` removes `pixel-office*` servers and `mcp__pixel-office…`
allow rules from the global Claude/Copilot configs and from the workspace's provider
files. `--dry-run` shows what would change; `--no-workspace` limits it to global files.
On a workspace that is still bound to an office it also sets `disabledBuiltinMcp:
["pixel-office"]`, so the next sync doesn't recreate the entry; the binding itself is kept.
Undo with `autodev mcp enable pixel-office`, or an explicit bind (`autodev connect
--url`/`--setup-url`, or the top-level `--connect`/`--setup-url`) to a different `wsUrl`.
Re-connecting with the same URL, and `autodev office` (which re-binds on every launch),
don't clear the opt-out.
