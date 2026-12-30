# Changelog

## Unreleased

### Fixed

- Grok session history no longer grows without a bound. A headless breather turn launched `grok` with no session flag, and grok minted a new untracked session directory every time. Those directories were never deleted. The breather now uses a tracked one-turn session id and does not replace the stored resume id. Sessions this CLI created are kept to the one in use plus the newest 5 per workspace that are younger than 14 days (`grokSessions.keep`, `grokSessions.maxAgeDays`, or `AUTODEV_GROK_SESSION_KEEP` / `AUTODEV_GROK_SESSION_MAX_AGE_DAYS`). Sessions grok created on its own are left alone. `autodev cleanup` lists that history with sizes, and old binaries in `~/.grok/downloads` other than the one `~/.grok/bin/grok` points at, and deletes them with `--yes`.
