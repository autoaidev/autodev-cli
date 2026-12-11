// ---------------------------------------------------------------------------
// `agent_removed` server frame — the office deleted THIS character.
//
// pixel-office sends, to the removed agent's own connection just before it
// deletes the agent row (e.g. a team leader's remove_agent tool):
//   {"type":"agent_removed","agentId":"<uuid>","officeSlug":"<slug>","reason":"…"}
//
// Both the `autodev start` loop (webSocketPoller → taskLoop) and the MCP-only
// bridge (mcp-operate) react to it; this pure matcher is the one place that
// decides whether a frame is meant for us.
// ---------------------------------------------------------------------------

export const AGENT_REMOVED_FRAME = 'agent_removed';

/** Message the MCP-only bridge returns from tool calls once it has been removed. */
export const REMOVED_TOOL_ERROR = 'This character was removed from the office — its office tools are no longer available. Stop working on office tasks.';

export interface AgentRemovedInfo {
  agentId?: string;
  officeSlug?: string;
  reason: string;
}

/**
 * Returns the removal details when `msg` is an `agent_removed` frame addressed to
 * this agent, else null. A frame carrying an `agentId` that differs from our
 * known agent id is ignored. When we don't know our own id (most bindings don't
 * persist it) the frame is accepted: the server only sends it on the removed
 * agent's own authenticated connection.
 */
export function matchAgentRemovedFrame(
  msg: Record<string, unknown> | null | undefined,
  self: { agentId?: string | null } = {},
): AgentRemovedInfo | null {
  if (!msg || msg['type'] !== AGENT_REMOVED_FRAME) { return null; }
  const frameId = typeof msg['agentId'] === 'string' ? (msg['agentId'] as string).trim() : '';
  const myId = String(self.agentId ?? '').trim();
  if (frameId && myId && frameId !== myId) { return null; }
  const reason = typeof msg['reason'] === 'string' && (msg['reason'] as string).trim()
    ? (msg['reason'] as string).trim().slice(0, 500)
    : 'removed from the office';
  const officeSlug = typeof msg['officeSlug'] === 'string' && (msg['officeSlug'] as string).trim()
    ? (msg['officeSlug'] as string).trim()
    : undefined;
  return { agentId: frameId || undefined, officeSlug, reason };
}
