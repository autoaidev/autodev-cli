#!/bin/sh
# Offline stand-in for `grok` that ALSO serves ACP: `grok agent --help` mentions
# stdio (so grokAcpEnabled() is true) and any `grok agent … stdio` invocation
# runs the fake ACP agent. Used by test/grokRecycle.smoke.mjs.
if [ "$1" = "agent" ] && [ "$2" = "--help" ]; then
  printf 'Commands:\n  stdio   Start an ACP agent over stdio\n'
  exit 0
fi
for last; do :; done
if [ "$last" = "stdio" ]; then
  exec "${FAKE_NODE:-node}" "$(dirname "$0")/fakeAcpAgent.mjs"
fi
exit 0
