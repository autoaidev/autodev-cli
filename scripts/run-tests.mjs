#!/usr/bin/env node
// Runs the smoke suite sequentially (first failure stops, like the old `&&` chain)
// with TMPDIR/TMP/TEMP pointed at ONE per-run directory that is removed at the end,
// so tests that mkdtempSync(os.tmpdir()) without cleanup can no longer leak into /tmp
// (they had piled up ~37k dirs / 3 GB). Usage: node scripts/run-tests.mjs [filter]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const TESTS = [
  "test/commandsDocs.smoke.mjs",
  "test/smoke.mjs",
  "test/cleanup.smoke.mjs",
  "test/liveNarration.smoke.mjs",
  "test/liveNarration.edge.smoke.mjs",
  "test/normalizer.parity.smoke.mjs",
  "test/providerConfig.smoke.mjs",
  "test/providers.services.smoke.mjs",
  "test/providers.dummy.smoke.mjs",
  "test/mcpOnlyOperator.smoke.mjs",
  "test/mcpOnlyConnect.smoke.mjs",
  "test/officeBridgeEdges.smoke.mjs",
  "test/mcpBackgroundWait.smoke.mjs",
  "test/officeWorkerConsent.smoke.mjs",
  "test/noWorker.smoke.mjs",
  "test/opencodeEventFilter.smoke.mjs",
  "test/copilotMcpIsolation.smoke.mjs",
  "test/grokSpawnError.smoke.mjs",
  "test/initTemplate.smoke.mjs",
  "test/settingsAliases.smoke.mjs",
  "test/settingsUpdate.smoke.mjs",
  "test/pushedMcp.smoke.mjs",
  "test/pushedMcpEnabled.smoke.mjs",
  "test/pushedMcpDockerArgs.smoke.mjs",
  "test/pushedMcpDockerEdges.smoke.mjs",
  "test/mcpCredRefs.smoke.mjs",
  "test/connectResolveHost.smoke.mjs",
  "test/setupWritesOfficeMcp.smoke.mjs",
  "test/provisionNoGlobalMcp.smoke.mjs",
  "test/deprovisionCleans.smoke.mjs",
  "test/hooksElectronSafe.smoke.mjs",
  "test/hookRuntime.smoke.mjs",
  "test/childEnv.smoke.mjs",
  "test/claudePermissions.smoke.mjs",
  "test/claudeMcpAllowList.smoke.mjs",
  "test/presenceGuard.smoke.mjs",
  "test/cliExitHardFail.smoke.mjs",
  "test/redactSecrets.smoke.mjs",
  "test/outboundRedact.smoke.mjs",
  "test/claudeUsage.smoke.mjs",
  "test/claudeTranscriptUsage.smoke.mjs",
  "test/graphStore.smoke.mjs",
  "test/programReminder.smoke.mjs",
  "test/resumedSessionReminder.smoke.mjs",
  "test/profileCadence.smoke.mjs",
  "test/programMdCaseGuard.smoke.mjs",
  "test/rebuildProfileRobust.smoke.mjs",
  "test/grokMcpParity.smoke.mjs",
  "test/cozempicHooks.smoke.mjs",
  "test/agentBackup.smoke.mjs",
  "test/persona.smoke.mjs",
  "test/personaPush.smoke.mjs",
  "test/soulUpdate.smoke.mjs",
  "test/sessionsGlobal.smoke.mjs",
  "test/resumeSessionLoopDefault.smoke.mjs",
  "test/secureFilePerms.smoke.mjs",
  "test/fileBrowserSecrets.smoke.mjs",
  "test/securityFixes.smoke.mjs",
  "test/providers.dummy.office.smoke.mjs",
  "test/mcpDetect.smoke.mjs",
  "test/mcpDoctor.smoke.mjs",
  "test/gimpPluginInstall.smoke.mjs",
  "test/mcpCatalog.smoke.mjs",
  "test/mcpCatalogMigrate.smoke.mjs",
  "test/mcpDisabledStore.smoke.mjs",
  "test/projectGitignore.smoke.mjs",
  "test/projectSkills.smoke.mjs",
  "test/mcpStartupTimeout.smoke.mjs",
  "test/autodevSkill.smoke.mjs",
  "test/liveModels.smoke.mjs",
  "test/grokTrust.smoke.mjs",
  "test/operateStatus.smoke.mjs",
  "test/taskFailStatusTruth.smoke.mjs",
  "test/strandedReconcile.smoke.mjs",
  "test/noProgressReconcile.smoke.mjs",
  "test/ackWithoutDoingPrompt.smoke.mjs",
  "test/opencodeDeltaCapture.smoke.mjs",
  "test/acpTrailingChunk.smoke.mjs",
  "test/retryBackoff.smoke.mjs",
  "test/providerOutage.smoke.mjs",
  "test/acpOutageWatchdog.smoke.mjs",
  "test/providerLogin.smoke.mjs",
  "test/reauthPauseHold.smoke.mjs",
  "test/programMdFallback.smoke.mjs",
  "test/grokAuthClassify.smoke.mjs",
  "test/grokEvents.smoke.mjs",
  "test/grokLoopForward.smoke.mjs",
  "test/grokRelaunch.smoke.mjs",
  "test/killProcessTree.smoke.mjs",
  "test/grokTuiStatelessFallback.smoke.mjs",
  "test/grokResumeProbe.smoke.mjs",
  "test/grokLatestSession.smoke.mjs",
  "test/grokSeedDir.smoke.mjs",
  "test/grokAcpSession.smoke.mjs",
  "test/grokAcpProvider.smoke.mjs",
  "test/grokAcpTurnCompletion.smoke.mjs",
  "test/acpSession.smoke.mjs",
  "test/durableSteer.smoke.mjs",
  "test/todoTaskVerifier.smoke.mjs",
  "test/grokLeader.smoke.mjs",
  "test/grokRecycle.smoke.mjs",
  "test/grokSessionRetention.smoke.mjs",
  "test/grokInstantFailHeal.smoke.mjs",
  "test/grokTracePolicy.smoke.mjs",
  "test/providerTelemetry.smoke.mjs",
  "test/deferredNotDone.smoke.mjs",
  "test/persistentCliProviders.smoke.mjs",
  "test/officeRoot.smoke.mjs",
  "test/characterFolders.smoke.mjs",
  "test/attachedFolder.smoke.mjs",
  "test/attachedFolderR3.smoke.mjs",
  "test/attachedFolderR4.smoke.mjs",
  "test/attachedFolderR5.smoke.mjs",
  "test/runnerDefaults.smoke.mjs",
  "test/configMasking.smoke.mjs",
  "test/configSetCoerce.smoke.mjs",
  "test/resumeSessionNotPersisted.smoke.mjs",
  "test/providersGrokDetect.smoke.mjs",
  "test/copilotModelAndPersistentArgs.smoke.mjs",
  "test/mcpAddBuiltin.smoke.mjs",
  "test/mcpAddPassthrough.smoke.mjs",
  "test/deprovisionPersists.smoke.mjs",
  "test/bindAndListHooks.smoke.mjs",
  "test/officeLeader.smoke.mjs",
  "test/officeSetLeader.smoke.mjs",
  "test/officeRemoval.smoke.mjs",
  "test/officeCloudSkip.smoke.mjs",
  "test/providerCancel.smoke.mjs",
  "test/acpCaps.smoke.mjs",
  "test/cancelInvariant.smoke.mjs",
  "test/loopControlEnqueue.smoke.mjs",
  "test/forcedDoneLabel.smoke.mjs",
  "test/failedSection.smoke.mjs",
  "test/grokAcpDurableSteer.smoke.mjs",
  "test/steerDeliveryAck.smoke.mjs",
  "test/steerQueueBounds.smoke.mjs",
  "test/loopGuardReset.smoke.mjs",
  "test/taskIdBackfill.smoke.mjs",
  "test/rootLock.smoke.mjs",
  "test/startTodoAndSigterm.smoke.mjs",
  "test/packageEntry.smoke.mjs",
  "test/nodeEngine.smoke.mjs",
  "test/mcpDoctorBundle.smoke.mjs",
  "test/htmlMailText.smoke.mjs",
  "test/hookBus.smoke.mjs",
  "test/harnessRing.smoke.mjs",
  "test/harnessNormalize.parity.smoke.mjs",
  "test/harnessStateMachine.smoke.mjs",
  "test/harnessRegistry.smoke.mjs",
  "test/hookSink.smoke.mjs",
  "test/hookEventsPrune.smoke.mjs",
  "test/hookScriptStamping.smoke.mjs",
  "test/hookToolOutputCap.smoke.mjs",
  "test/harnessEngine.e2e.smoke.mjs",
  "test/hookForwarderBus.smoke.mjs",
  "test/harnessFixloop.smoke.mjs",
  "test/harnessFixBus.smoke.mjs",
  "test/providerCancelScope.smoke.mjs",
  "test/harnessAuth.smoke.mjs",
  "test/harnessServe.e2e.smoke.mjs",
  "test/harnessReview.smoke.mjs",
  "test/harnessClient.e2e.smoke.mjs",
  "test/harnessCli.smoke.mjs",
  "test/harnessStdio.smoke.mjs",
  "test/rootLockFailOpen.smoke.mjs",
  "test/heldSteerLeak.smoke.mjs",
  "test/harnessClientReset.smoke.mjs",
  "test/harnessWatchTerminal.smoke.mjs",
  "test/packageTypes.smoke.mjs",
  "test/gracefulShutdown.smoke.mjs",
  "test/prFlow.smoke.mjs",
  "test/exitWhenDone.smoke.mjs",
  "test/remoteCredentials.smoke.mjs",
  "test/remoteDryRun.smoke.mjs",
  "test/remoteCancelStdin.smoke.mjs",
  "test/browserLogin.smoke.mjs",
  "test/authReconnect.smoke.mjs",
  "test/attachedOwnSession.smoke.mjs",
  "test/machineIdentity.smoke.mjs",
  "test/opencodeServeReaper.smoke.mjs",
  "test/opencodeServer.smoke.mjs",
  "test/messagesPrune.smoke.mjs",
  "test/packDomutils.smoke.mjs",
  "test/workflowStepIntake.smoke.mjs"
];

const filter = process.argv[2];
const tests = filter ? TESTS.filter(t => t.includes(filter)) : TESTS;
const runTmp = fs.mkdtempSync(path.join(os.tmpdir(), "autodev-cli-test-"));
const env = { ...process.env, TMPDIR: runTmp, TMP: runTmp, TEMP: runTmp };
// Node prints a stderr warning when both NO_COLOR and FORCE_COLOR are set, and
// several smokes assert on stdout+stderr. Children set NO_COLOR; drop an
// inherited FORCE_COLOR so the suite is deterministic in either environment.
delete env.FORCE_COLOR;
let code = 0;
// Remove this run's temp directory without following a symlink a test left
// behind (unlink the link itself; rm a real child). Direct children go first
// so a leftover that is still busy is reported, then the directory itself.
const countEntries = (dir) => { try { return fs.readdirSync(dir).length; } catch { return 0; } };
const sweep = (dir) => {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const p = path.join(dir, name);
    let st;
    try { st = fs.lstatSync(p); } catch { continue; }
    try {
      if (st.isSymbolicLink()) { fs.unlinkSync(p); }
      else { fs.rmSync(p, { recursive: true, force: true }); }
    } catch { /* best-effort */ }
  }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
};
process.on("SIGINT", () => { sweep(runTmp); process.exit(130); });
process.on("SIGTERM", () => { sweep(runTmp); process.exit(143); });
let tmpBefore = 0;
let tmpAfter = 0;
try {
  for (const t of tests) {
    const r = spawnSync(process.execPath, [t], { cwd: repo, env, stdio: "inherit" });
    if (r.status !== 0) { code = r.status ?? 1; console.error(`\n✗ ${t} failed (exit ${r.status ?? r.signal})`); break; }
  }
} finally {
  tmpBefore = countEntries(runTmp);
  sweep(runTmp);
  tmpAfter = countEntries(runTmp);
}
console.log(`test tmp leftovers: ${tmpBefore} before cleanup, ${tmpAfter} after`);
if (code === 0) { console.log(`\n✓ all ${tests.length} test file(s) passed`); }
process.exit(code);
