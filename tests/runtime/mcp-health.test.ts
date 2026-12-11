// @vitest-environment node
import { describe, expect, it } from "vitest";
import { StatelessMcpHealth } from "../../server/runtime/mcp-health";

describe("stateless MCP health", () => {
  it("tracks requests, failures, timestamps and balanced active requests", () => {
    const health = new StatelessMcpHealth();

    expect(health.requests).toBe(0);
    expect(health.failures).toBe(0);
    expect(health.activeRequests).toBe(0);
    expect(health.lastRequestAt).toBeNull();

    health.requestStarted();
    health.requestStarted();
    expect(health.requests).toBe(2);
    expect(health.activeRequests).toBe(2);
    expect(Number.isFinite(Date.parse(health.lastRequestAt!))).toBe(true);

    health.requestFailed();
    expect(health.failures).toBe(1);

    health.requestFinished();
    expect(health.activeRequests).toBe(1);
    health.requestFinished();
    expect(health.activeRequests).toBe(0);
    health.requestFinished();
    expect(health.activeRequests).toBe(0);
  });

  it("keeps discovery and disconnect recovery markers independent", async () => {
    const health = new StatelessMcpHealth();
    const discoveryBaseline = health.discoveries;
    expect(health.hasDiscoveredClient).toBe(false);
    expect(health.activeClients).toBe(0);

    const waiting = health.waitForDiscovery(
      discoveryBaseline,
      new AbortController().signal,
      1_000,
    );
    health.discovered();
    await expect(waiting).resolves.toBeUndefined();

    expect(health.discoveries).toBe(1);
    expect(health.activeClients).toBe(1);
    expect(health.hasDiscoveredClient).toBe(true);
    expect(Number.isFinite(Date.parse(health.lastDiscoveredAt!))).toBe(true);
    expect(health.needsRecovery(0)).toBe(false);

    health.closed();
    expect(health.disconnects).toBe(1);
    expect(health.activeClients).toBe(0);
    expect(health.hasDiscoveredClient).toBe(false);
    expect(health.needsRecovery(0)).toBe(true);
  });
});
