import { ProviderId } from '../../providers';
import { ProviderKind, Logger, DispatchRequest, DispatchOutcome } from '../base/contract';
import { ProviderManager } from '../base/ProviderManager';
import { teeCommand, withExitFile } from '../../core/commandHelpers';
import { applyMcpStartupEnv } from '../../core/mcpStartupTimeout';
import { announceTelemetry } from '../../core/providerTelemetry';
import { boundProviderDisk } from '../../core/providerDiskPrune';
import { ClaudeProviderEvents } from './ProviderEvents';
import { ClaudeProviderModels } from './ProviderModels';
import { ClaudeProviderSessions } from './ProviderSessions';
import { ClaudeCliProviderState, ClaudeTuiProviderState } from './ProviderState';
import { ClaudeProviderNormalizer } from './ProviderNormalizer';
import { ClaudeProviderUsage } from './ProviderUsage';
import { buildClaudeCliCommand, probeClaudeSession } from './cli';
import { sendClaudeTuiPrompt, claudeCliPersistentEnabled, cancelClaudeTui } from './tui';

// Test seam: the persistent-sibling sender claude-cli routes to when persistent.
// Swappable so a unit test can assert the routing (args + `{}` outcome) without
// spawning a real `claude` process. Defaults to the real claude-tui sender.
type ClaudeTuiSender = typeof sendClaudeTuiPrompt;
let _claudeCliPersistentSender: ClaudeTuiSender = sendClaudeTuiPrompt;
export function __setClaudeCliSenderForTest(fn: ClaudeTuiSender | null): void {
  _claudeCliPersistentSender = fn ?? sendClaudeTuiPrompt;
}

export class ClaudeCliProvider extends ProviderManager {
  readonly id: ProviderId = 'claude-cli';
  readonly label = 'Claude CLI';
  readonly kind: ProviderKind = 'cli';
  readonly family = 'claude';
  readonly events = new ClaudeProviderEvents();
  readonly models = new ClaudeProviderModels();
  readonly sessions = new ClaudeProviderSessions();
  readonly state = new ClaudeCliProviderState();
  readonly normalizer = new ClaudeProviderNormalizer('claude-cli');
  readonly usage = new ClaudeProviderUsage();

  override resolveSession(root: string, log: Logger) { return probeClaudeSession(root, log); }

  async dispatch(req: DispatchRequest, ctx?: { log: Logger; showOutput?: () => void }): Promise<DispatchOutcome> {
    // Give slow MCP servers time to start (claude default is 30s). The launcher
    // spawns the CLI inheriting process.env, so setting it here propagates. The
    // persistent StructuredClient path passes MCP_TIMEOUT through explicitly too.
    applyMcpStartupEnv('claude', req.settings);
    // Telemetry off unless opted in + transcript bounds; set on process.env, which
    // both the persistent client and the per-turn shell command inherit.
    const note = ctx?.log ?? (() => {});
    announceTelemetry('claude', note);
    boundProviderDisk('claude', req.root, note, req.resolvedSessionId);

    // PERSISTENT path (Phase 2): reuse the claude-tui StructuredClient across
    // turns — one long-lived `claude` per workspace, resumed only at (re)start.
    // Falls back to the per-turn command below when the gate is off or the
    // transport is unavailable, so nothing regresses.
    if (claudeCliPersistentEnabled()) {
      _claudeCliPersistentSender(
        req.root, req.combinedFile, req.resolvedSessionId,
        req.stdoutFile, req.exitFile,
        ctx?.log ?? (() => {}), req.settings.claudeModel || undefined, ctx?.showOutput,
      );
      return {};
    }

    let cmd = buildClaudeCliCommand(
      req.agentProfileFile, req.messageFile, req.resolvedSessionId,
      req.includeProfile, req.settings.claudeModel || undefined, req.root,
    );
    cmd = teeCommand(cmd, req.stdoutFile);
    return { command: withExitFile(cmd, req.exitFile) };
  }

  /** Persistent path: interrupt the shared claude-tui client. Per-turn path:
   *  false → the loop kills the launched process tree (launcher.killActive). */
  async cancel(root: string, log: Logger): Promise<boolean> {
    return claudeCliPersistentEnabled() ? cancelClaudeTui(root, log) : false;
  }
}

export class ClaudeTuiProvider extends ProviderManager {
  readonly id: ProviderId = 'claude-tui';
  readonly label = 'Claude TUI';
  readonly kind: ProviderKind = 'tui';
  readonly family = 'claude';
  readonly events = new ClaudeProviderEvents();
  readonly models = new ClaudeProviderModels();
  readonly sessions = new ClaudeProviderSessions();
  readonly state = new ClaudeTuiProviderState();
  readonly normalizer = new ClaudeProviderNormalizer('claude-tui');
  readonly usage = new ClaudeProviderUsage();

  async dispatch(req: DispatchRequest, ctx: { log: Logger; showOutput?: () => void }): Promise<DispatchOutcome> {
    // MCP server startup grace for the persistent Claude client (default 30s is
    // too short for slow servers e.g. the Blender Lab client). Set on process.env
    // (only if unset) so the SDK client's spawned claude inherits it.
    applyMcpStartupEnv('claude', req.settings);
    // Telemetry off unless opted in + transcript bounds; set on process.env, which
    // both the persistent client and the per-turn shell command inherit.
    const note = ctx?.log ?? (() => {});
    announceTelemetry('claude', note);
    boundProviderDisk('claude', req.root, note, req.resolvedSessionId);
    sendClaudeTuiPrompt(req.root, req.combinedFile, req.resolvedSessionId,
      req.stdoutFile, req.exitFile, ctx.log, req.settings.claudeModel || undefined, ctx.showOutput);
    return {};
  }

  /** stream-json `interrupt` (the Esc of the Claude TUI); the session stays. */
  async cancel(root: string, log: Logger): Promise<boolean> {
    return cancelClaudeTui(root, log);
  }
}
