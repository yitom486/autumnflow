/**
 * Shared MCP connection health monitor for AutumnFlow's built-in `studio-ui`
 * Streamable HTTP MCP server.
 *
 * Wired directly into `mcp-ui-server.ts` (`discovered()` after `tools/list`
 * succeeds, `closed()` when a client session closes or sweeps) and passed as
 * `mcpHealth` into every `AcpClientEngine.createSession()` call so `acp-client`
 * v0.4.4's `AcpMcpSessionRecovery` can detect lost MCP connections and recover
 * sessions automatically before the next turn.
 */
import { McpConnectionHealth } from "@yitom/acp-client";

export type McpHealthSnapshot = {
  discoveries: number;
  disconnects: number;
  activeClients: number;
  lastDiscoveredAt: string | null;
  hasDiscoveredClient: boolean;
};

export const studioMcpHealth = new McpConnectionHealth();

export function getStudioMcpHealthSnapshot(): McpHealthSnapshot {
  return {
    discoveries: studioMcpHealth.discoveries,
    disconnects: studioMcpHealth.disconnects,
    activeClients: studioMcpHealth.activeClients,
    lastDiscoveredAt: studioMcpHealth.lastDiscoveredAt,
    hasDiscoveredClient: studioMcpHealth.hasDiscoveredClient,
  };
}
