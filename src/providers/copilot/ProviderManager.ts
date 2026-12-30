import * as path from 'path';
import { ProviderId } from '../../providers';
import { ProviderKind, Logger, DispatchRequest, DispatchOutcome } from '../base/contract';
import { ProviderManager } from '../base/ProviderManager';
import { teeCommand, withExitFile, wrapWithSyntheticHooks } from '../../core/commandHelpers';
import { CopilotProviderEvents } from './ProviderEvents';
import { CopilotProviderModels } from './ProviderModels';
import { CopilotProviderSessions } from './ProviderSessions';
import { CopilotCliProviderState, CopilotSdkProviderState } from './ProviderState';
import { CopilotProviderNormalizer } from './ProviderNormalizer';
import { CopilotProviderUsage } from './ProviderUsage';
import { buildCopilotCliCommand, copilotLaunchOptions, probeCopilotSession } from './cli';
import { sendCopilotSdkPrompt, setCopilotSettingsToken, copilotCliPersistentEnabled, cancelCopilotSdk } from './sdk';

// Test seam: the persistent-sibling sender copilot-cli routes to when persistent.
// Swappable so a unit test can assert the routing without loading the SDK.
type CopilotSdkSender = typeof sendCopilotSdkPrompt;
let _copilotCliPersistentSender: CopilotSdkSender = sendCopilotSdkPrompt;
export function __setCopilotCliSenderForTest(fn: CopilotSdkSender | null): void {
  _copilotCliPersistentSender = fn ?? sendCopilotSdkPrompt;
}
// Same seam for copilot-sdk, so a test can assert what it hands the SDK session.
let _copilotSdkSender: CopilotSdkSender = sendCopilotSdkPrompt;
export function __setCopilotSdkSenderForTest(fn: CopilotSdkSender | null): void {
  _copilotSdkSender = fn ?? sendCopilotSdkPrompt;
}

export class CopilotCliProvider extends ProviderManager {
  readonly id: ProviderId = 'copilot-cli';
  readonly label = 'Copilot CLI';
  readonly kind: ProviderKind = 'cli';
  readonly family = 'copilot';
  readonly events = new CopilotProviderEvents('copilot-cli');
  readonly models = new CopilotProviderModels();
  readonly sessions = new CopilotProviderSessions();
  readonly state = new CopilotCliProviderState();
  readonly normalizer = new CopilotProviderNormalizer('copilot-cli');
  readonly usage = new CopilotProviderUsage();

  override resolveSession(root: string, log: Logger) { return probeCopilotSession(root, log); }

  async dispatch(req: DispatchRequest, ctx?: { log: Logger; showOutput?: () => void }): Promise<DispatchOutcome> {
    if (req.settings.copilotGithubToken) {
      process.env['COPILOT_GITHUB_TOKEN'] = req.settings.copilotGithubToken;
      if (! process.env['GH_TOKEN']) { process.env['GH_TOKEN'] = req.settings.copilotGithubToken; }
    }

    // Model / session name / per-workspace MCP config — the SAME for both paths.
    const launch = copilotLaunchOptions(req.root, req.settings);

    // PERSISTENT path (Phase 2): reuse the copilot-sdk LocalSession across turns
    // — one long-lived in-process session per workspace. Falls back to the
    // per-turn command below when the gate is off or the SDK is unavailable.
    if (copilotCliPersistentEnabled()) {
      setCopilotSettingsToken(req.settings.copilotGithubToken || undefined);
      _copilotCliPersistentSender(
        req.root, req.combinedFile, req.resolvedSessionId,
        req.stdoutFile, req.exitFile, ctx?.log ?? (() => {}), ctx?.showOutput, launch,
      );
      return {};
    }

    let cmd = buildCopilotCliCommand(req.combinedFile, req.resolvedSessionId, launch.model, launch.sessionName, launch.mcpConfigFile, launch.disableMcpServers, launch.addDirs);
    cmd = teeCommand(cmd, req.stdoutFile);
    if (req.settings.hooksEnabled) {
      cmd = wrapWithSyntheticHooks(cmd, 'copilot-cli', req.root, path.basename(req.root));
    }
    return { command: withExitFile(cmd, req.exitFile) };
  }

  /** Persistent path: abort the shared copilot-sdk session's turn. Per-turn path:
   *  false → the loop kills the launched process tree (launcher.killActive). */
  async cancel(root: string, log: Logger): Promise<boolean> {
    return copilotCliPersistentEnabled() ? cancelCopilotSdk(root, log) : false;
  }
}

export class CopilotSdkProvider extends ProviderManager {
  readonly id: ProviderId = 'copilot-sdk';
  readonly label = 'Copilot SDK';
  readonly kind: ProviderKind = 'sdk';
  readonly family = 'copilot';
  readonly events = new CopilotProviderEvents('copilot-sdk');
  readonly models = new CopilotProviderModels();
  readonly sessions = new CopilotProviderSessions();
  readonly state = new CopilotSdkProviderState();
  readonly normalizer = new CopilotProviderNormalizer('copilot-sdk');
  readonly usage = new CopilotProviderUsage();

  async dispatch(req: DispatchRequest, ctx: { log: Logger; showOutput?: () => void }): Promise<DispatchOutcome> {
    setCopilotSettingsToken(req.settings.copilotGithubToken || undefined);
    _copilotSdkSender(req.root, req.combinedFile, req.resolvedSessionId,
      req.stdoutFile, req.exitFile, ctx.log, ctx.showOutput,
      copilotLaunchOptions(req.root, req.settings));
    return {};
  }

  /** The SDK's LocalSession.abort() for the current turn; the session stays. */
  async cancel(root: string, log: Logger): Promise<boolean> {
    return cancelCopilotSdk(root, log);
  }
}
