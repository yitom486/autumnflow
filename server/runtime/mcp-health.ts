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
import {
  McpConnectionHealth,
  type AcpMcpHealthMonitor,
} from "@yitom/acp-client";

export type McpHealthSnapshot = {
  discoveries: number;
  disconnects: number;
  activeClients: number;
  requests: number;
  failures: number;
  activeRequests: number;
  lastRequestAt: string | null;
  lastDiscoveredAt: string | null;
  hasDiscoveredClient: boolean;
};

/**
 * Stateless MCP has no persistent transport session. The ACP recovery layer
 * still expects a discovery monitor, so we keep one stable marker client while
 * tracking per-request health separately.
 */
export class StatelessMcpHealth implements AcpMcpHealthMonitor {
  private readonly discoveriesMonitor = new McpConnectionHealth();
  private readonly discoveryMarker = {};
  private requestCount = 0;
  private failureCount = 0;
  private activeRequestCount = 0;
  private lastRequestAtValue: string | null = null;
  private readonly listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // isolate subscriber errors from MCP traffic
      }
    }
  }

  get discoveries(): number {
    return this.discoveriesMonitor.discoveries;
  }

  get disconnects(): number {
    return this.discoveriesMonitor.disconnects;
  }

  get activeClients(): number {
    return this.discoveriesMonitor.activeClients;
  }

  get requests(): number {
    return this.requestCount;
  }

  get failures(): number {
    return this.failureCount;
  }

  get activeRequests(): number {
    return this.activeRequestCount;
  }

  get lastRequestAt(): string | null {
    return this.lastRequestAtValue;
  }

  get lastDiscoveredAt(): string | null {
    return this.discoveriesMonitor.lastDiscoveredAt;
  }

  get hasDiscoveredClient(): boolean {
    return this.discoveriesMonitor.hasDiscoveredClient;
  }

  discovered(): void {
    this.discoveriesMonitor.discovered(this.discoveryMarker);
    this.notify();
  }

  closed(): void {
    this.discoveriesMonitor.closed(this.discoveryMarker);
    this.notify();
  }

  requestStarted(): void {
    this.requestCount += 1;
    this.activeRequestCount += 1;
    this.lastRequestAtValue = new Date().toISOString();
    this.notify();
  }

  requestFailed(): void {
    this.failureCount += 1;
    this.notify();
  }

  requestFinished(): void {
    this.activeRequestCount = Math.max(0, this.activeRequestCount - 1);
    this.notify();
  }

  needsRecovery(since: number): boolean {
    return this.discoveriesMonitor.needsRecovery(since);
  }

  waitForDiscovery(
    after: number,
    signal: AbortSignal,
    timeoutMs?: number,
  ): Promise<void> {
    return this.discoveriesMonitor.waitForDiscovery(after, signal, timeoutMs);
  }
}

export const studioMcpHealth = new StatelessMcpHealth();

export function getStudioMcpHealthSnapshot(): McpHealthSnapshot {
  return {
    discoveries: studioMcpHealth.discoveries,
    disconnects: studioMcpHealth.disconnects,
    activeClients: studioMcpHealth.activeClients,
    requests: studioMcpHealth.requests,
    failures: studioMcpHealth.failures,
    activeRequests: studioMcpHealth.activeRequests,
    lastRequestAt: studioMcpHealth.lastRequestAt,
    lastDiscoveredAt: studioMcpHealth.lastDiscoveredAt,
    hasDiscoveredClient: studioMcpHealth.hasDiscoveredClient,
  };
}
