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
| `pixel-office` | `autodev mcp-operate . [capability flags]` | yes |

`memory` runs without `MEMORY_FILE_PATH`, so it uses its default `memory.jsonl` inside the
installed package directory.

### The `pixel-office` entry

When the workspace is bound to an office (`serverBaseUrl` and `serverApiKey` set), the sync
adds:

```json
"pixel-office": { "command": "autodev", "args": ["mcp-operate", ".", "--git", "--file-browser"] }
```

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
| runs a `command`, or contains something a client fills in from this computer (`${VAR}`, `$(…)`, `{env:…}`, `{file:…}`) | Only after `autodev config set mcpUpdateEnabled true`. The pushed set then replaces all your user entries. |
| has a `headersHelper`, uses a shell, or runs AutoDev itself (except the office's own Jira bridge) | Never |

In an attached folder (your own project) they go to `.autodev/mcp-remote.json` for the AutoDev
loop only; `.mcp.json` is never changed. `mcp-operate` writes `.mcp.json` only in a workspace
AutoDev is bound to, and not when git tracks that file, unless `mcpUpdateEnabled` is on.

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
