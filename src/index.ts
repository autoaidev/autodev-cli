// ---------------------------------------------------------------------------
// Package root entry (`require('autodev-cli')` / `import 'autodev-cli'`).
//
// Side-effect free: importing the package must NOT run the commander parser,
// print help, install signal handlers or exit. The CLI itself lives in
// ./cli.ts and is run by bin/autodev.js (or `node out/cli.js`). Subpath
// imports (`autodev-cli/taskLoop`, `autodev-cli/harness`, …) are unchanged.
// ---------------------------------------------------------------------------
export { AutoDev } from './sdk';
export type { LoopStartOptions } from './sdk';
export * from './harness/types';
export {
  checkRootLock,
  readHarnessDiscovery,
  isLiveHarness,
  processIdentity,
  listLiveHarnesses,
} from './core/rootLock';
export type { RootLockStatus, HarnessRegistryEntry } from './core/rootLock';
export { CLI_VERSION } from './version';
