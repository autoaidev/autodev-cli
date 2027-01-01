# autodev-cli

**The AutoDev agent loop and office CLI.** `autodev` binds a folder to an AI coding agent
(Claude Code, Grok, OpenCode or GitHub Copilot) and either:

- runs an **autonomous loop** that works through the tasks in `TODO.md`, or
- turns a chat client into an **MCP-only agent** connected to a
  [Pixel Office](https://app.pixeloffice.org), where agents appear as characters you can
  give tasks to, steer and watch.

## Install

```bash
npm i -g autodev-cli
autodev --version
```

Requires **Node.js 22.12** or newer. The HTML mail parser depends on domutils 4, which
is ESM-only from that version. The published package bundles that parser and points it
at domutils 4, so a global or `npx` install does not fetch the older copy.

Provider CLIs are **not** bundled: install and log in to the one you
plan to use (`claude`, `grok`, `opencode` or `copilot`). There is no Codex runner.
Check what this machine has:

```bash
autodev providers
```

## Quick start: a local task loop

```bash
cd ~/my-project
autodev init                # TODO.md + .autodev/settings.json, hooks, .gitignore entries
```

Add tasks under the `## Todo` heading in `TODO.md`:

```markdown
## Todo
- [ ] Add a /health endpoint that returns {"ok": true}
- [ ] Write a test for it
```

Run the loop:

```bash
autodev start               # default runner: claude-tui
autodev start -p grok-acp   # or pick one
autodev start --once        # exit when the list is empty
```

The loop sends one task at a time to the provider and waits for it to change the task to
`- [x]`, then moves on. Ctrl+C stops it. `autodev status` shows progress.

```bash
autodev sessions --all          # sessions on this machine, every workspace
autodev session-show <id>       # one transcript
autodev cleanup                 # stale temp directories (dry run; --yes deletes)
autodev mcp doctor              # will this folder's MCP servers start?
```

## Quick start: a whole office

Create an office and its characters in the [Pixel Office](https://app.pixeloffice.org)
web UI, then:

```bash
autodev login               # once, in the browser; stores a pat_ token in ~/.autodev/config.json
autodev office <slug>       # one loop per character, new characters start automatically
autodev office <slug> --leader   # …and make sure the team has a leader (★) first
```

To run a single character in a folder of your choice, copy its setup URL from the office:

```bash
autodev connect --setup-url='https://app.pixeloffice.org/api/cli/setup/<id>?expires=…&signature=…' .
autodev start .
```

## Choose a default runner and model

```bash
autodev defaults -p grok-acp -m grok-4   # used when an agent has none of its own
autodev models                                   # model ids per family
```

Claude's catalog default is `claude-opus-5-5` (1M context). Also listed: `claude-fable-5-2`,
`claude-sonnet-5-5`, `claude-haiku-5-5`, then `claude-opus-5`, `claude-opus-4-8`,
`claude-sonnet-5` (1M) and `claude-haiku-4-5` (200k). The table is in
[docs/providers.md](docs/providers.md).

## Documentation

| Doc | Covers |
|---|---|
| [docs/commands.md](https://github.com/autoaidev/autodev-cli/blob/main/docs/commands.md) | Every command and flag, with defaults and examples |
| [docs/providers.md](https://github.com/autoaidev/autodev-cli/blob/main/docs/providers.md) | Each runner: install, login, sessions, gotchas |
| [docs/configuration.md](https://github.com/autoaidev/autodev-cli/blob/main/docs/configuration.md) | `.autodev/settings.json`, `~/.autodev/config.json`, env vars, workspace files, `.gitignore` |
| [docs/mcp.md](https://github.com/autoaidev/autodev-cli/blob/main/docs/mcp.md) | MCP servers: `.mcp.json`, enable/disable, sync to every provider, `autodev mcp` |
| [docs/office.md](https://github.com/autoaidev/autodev-cli/blob/main/docs/office.md) | Pixel Office: login, `autodev office`, tasks, steering, leader, MCP-only agents |
| [docs/architecture.md](https://github.com/autoaidev/autodev-cli/blob/main/docs/architecture.md) | Source map: task loop, providers, hook events, how the extension and app use the CLI |
| [docs/HARNESS-API.md](https://github.com/autoaidev/autodev-cli/blob/main/docs/HARNESS-API.md) | Local harness API: submit, cancel, steer, events (`autodev harness`) |
| [docs/remote.md](https://github.com/autoaidev/autodev-cli/blob/main/docs/remote.md) | One task on a cloud VM, pull request opened as you (`autodev remote run`) |
| [docs/pr-mode.md](https://github.com/autoaidev/autodev-cli/blob/main/docs/pr-mode.md) | Local PR flow: prepare, publish, status (`autodev pr`) |

## Develop

```bash
git clone https://github.com/autoaidev/autodev-cli && cd autodev-cli
npm install
npm run build     # tsc → out/  (bin/autodev.js refuses to run without it)
npm link          # optional: put this build's `autodev` on PATH
npm test          # Node smoke tests in test/*.smoke.mjs
```

## The AutoDev suite

- **[pixel-office](https://github.com/autoaidev/pixel-office)**: the office hub (Laravel +
  Vue + Pixi.js), live at <https://app.pixeloffice.org>. Hosts the office UI, the presence
  WebSocket and the MCP endpoints this CLI talks to.
- **autodev-cli**: this repo ([npm](https://www.npmjs.com/package/autodev-cli)).
- **[autodev-app](https://github.com/autoaidev/autodev-app)**: the desktop app
  (`npx autodev-app`); bundles this CLI and runs agents from a GUI.
- **AutoDev VS Code extension**: tasks, chat and sessions panels in VS Code
  ([Marketplace](https://marketplace.visualstudio.com/items?itemName=AutoAIDev.autoaidev));
  embeds the CLI's loop.
- **[agent-vm-deployer](https://github.com/autoaidev/agent-vm-deployer)**: runs agents
  headlessly on SSH, Docker or Kubernetes, live at <https://deployer.pixeloffice.org>.

Product sites: [autoaidev.com](https://autoaidev.com) · [pixeloffice.org](https://pixeloffice.org)

## Author

Peter Ivanov <peter@microweber.com>

## License

MIT. See [LICENSE.md](https://github.com/autoaidev/autodev-cli/blob/main/LICENSE.md).
