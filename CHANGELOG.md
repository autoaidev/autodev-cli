# Changelog

## Unreleased

- Hook commands never run an editor or Electron binary. If no Node.js runtime
  can be found, AutoDev does not install the hooks and logs a one-line warning
  instead of writing the app path. On connect, start, the task loop, an
  attached folder, an office spawn, and status, AutoDev rewrites only its own
  hook commands that do not run node (or removes them when no node exists).
  Other hooks are left alone. `autodev hooks doctor` lists the bad commands;
  `autodev hooks doctor --fix` repairs them. `autodev mcp doctor` reports the
  same problem. `ELECTRON_RUN_AS_NODE` is not used for hooks: Windows has no
  `VAR=val cmd` prefix, and a packaged app can ignore the variable and still
  open a window.
