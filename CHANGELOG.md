# Changelog

Release notes up to 1.10.29 are in the `release:` commit messages.

## Unreleased (patch)

- A provider outage that only shows on stderr now waits like any other outage, so the task is not failed. During an xAI outage, grok-acp logs `responses API error status=503 Service Unavailable … The model did not respond` on stderr and retries inside the turn until the idle watchdog ends it. The loop now reads the stderr of a failed turn, and an ACP turn's error carries the outage line from its own stderr. Such stalls no longer count toward the 3-identical-failures rule or the retry budget, and a remote run no longer exits 2 because of them.
- Only failed turns are classified, and only stderr lines that say the model API is down count. MCP, connection and rate-limit lines don't count, and neither does a 503 that an earlier, successful turn got past.
