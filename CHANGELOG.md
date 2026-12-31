# Changelog

Release notes up to 1.10.29 are in the `release:` commit messages.

## Unreleased

- Buffered instant messages are matched by message id. A second message that uses the same words is queued and acknowledged on its own. A second frame of the same message id is still ignored.
- Editing an instant message that is still buffered replaces it. The model receives the edited text, the acknowledgement uses the new message id, and the log says the message was replaced while buffered. A message the model already read is unchanged.
- The dummy provider marks the TODO line it was given when its turn finishes, including a timed sleep. A finished test turn is not followed by a reminder to mark that line.

## 1.10.30 (2026-12-30)

- Skills that the office assigns to an agent now load before its first turn. The CLI reports which skills loaded and why any did not. Only skills the office pushed are replaced or removed. A skill of your own with the same name is kept, and is reported as not loaded with the reason `user skill exists`. `docs/providers.md` explains what "loaded" means for each provider.
- A provider outage that only shows on stderr now waits like any other outage, so the task is not failed. During an xAI outage, grok-acp logs `responses API error status=503 Service Unavailable … The model did not respond` on stderr and retries inside the turn until the idle watchdog ends it. The loop now reads the stderr of a failed turn, and an ACP turn's error carries the outage line from its own stderr. Such stalls no longer count toward the 3-identical-failures rule or the retry budget, and a remote run no longer exits 2 because of them.
- Only failed turns are classified, and only stderr lines that say the model API is down count. MCP, connection and rate-limit lines don't count, and neither does a 503 that an earlier, successful turn got past.
- Grok session history no longer grows without a bound. A headless breather turn launched `grok` with no session flag, and grok minted a new untracked session directory every time. Those directories were never deleted. The breather now uses a tracked one-turn session id and does not replace the stored resume id. Sessions this CLI created are kept to the one in use plus the newest 5 per workspace that are younger than 14 days (`grokSessions.keep`, `grokSessions.maxAgeDays`, or `AUTODEV_GROK_SESSION_KEEP` / `AUTODEV_GROK_SESSION_MAX_AGE_DAYS`). Sessions grok created on its own are left alone. `autodev cleanup` lists that history with sizes, and old binaries in `~/.grok/downloads` other than the one `~/.grok/bin/grok` points at, and deletes them with `--yes`.
- Hook commands never run an editor or Electron binary. If no Node.js runtime can be found, AutoDev does not install the hooks and logs a one-line warning instead of writing the app path. On connect, start, the task loop, an attached folder, an office spawn, and status, AutoDev rewrites only its own hook commands that do not run node (or removes them when no node exists). Other hooks are left alone. `autodev hooks doctor` lists the bad commands; `autodev hooks doctor --fix` repairs them. `autodev mcp doctor` reports the same problem. `ELECTRON_RUN_AS_NODE` is not used for hooks: Windows has no `VAR=val cmd` prefix, and a packaged app can ignore the variable and still open a window.
- Development only: the `minimatch` override used by the coverage tool moves to 11.0.25 or later (a CPU denial-of-service advisory). The published package does not include it.
