// @vitest-environment node

import { describe, expect, it } from "vitest";
import { buildObservabilityOverview } from "../../server/observability/overview";
import type { ObservabilityService } from "../../server/observability/telemetry";
import type {
  ObservabilityOutcome,
  ObservabilityTraceView,
} from "../../shared/observability";

function trace(
  index: number,
  outcome: ObservabilityOutcome,
  agentId: string,
): ObservabilityTraceView {
  const startedMs = Date.now() - index * 60_000;
  const durationMs = outcome === "ok" ? 1_000 : 2_000;
  return {
    traceId: `trace-${index}`,
    startedMs,
    endedMs: startedMs + durationMs,
    durationMs,
    rootName: "autumnflow.turn",
    status: outcome === "error" ? "error" : "ok",
    outcome,
    agentId,
    conversationId: String(index + 1),
    turnId: `turn-${index}`,
    spanCount: 2,
    eventCount: 1,
    errorKind: outcome === "error" ? "TEST_FAILURE" : null,
    spans: [],
  };
}

describe("observability overview", () => {
  it("aggregates the full window and keeps errors outside the recent 12", async () => {
    const traces = [
      trace(0, "ok", "codex"),
      ...Array.from({ length: 11 }, (_, index) =>
        trace(index + 1, "ok", index < 6 ? "codex" : "claude"),
      ),
      trace(12, "ok", "claude"),
      trace(13, "error", "claude"),
    ];
    const service = {
      getTurnTraceWindow: async () => ({ traces, truncated: true }),
    } as unknown as ObservabilityService;

    const overview = await buildObservabilityOverview({
      service,
      windowMs: 24 * 60 * 60 * 1000,
      work: {
        activeTurns: 2,
        queuedPrompts: 7,
        pendingPermissions: 1,
        pendingElicitations: 3,
        connectedAgents: ["codex", "claude"],
      },
      daemon: {
        mode: "local",
        healthy: true,
        pid: 123,
        uptimeMs: 5_000,
        activeTurns: 2,
        connectedAgents: 2,
        draining: false,
      },
      mcp: {
        mode: "stateless",
        protocolVersion: "2026-07-28",
        running: true,
        url: "http://127.0.0.1:25920/mcp",
        port: 25920,
        discoveries: 4,
        disconnects: 0,
        requests: 20,
        failures: 1,
        activeRequests: 0,
        lastRequestAt: new Date().toISOString(),
        lastDiscoveredAt: new Date().toISOString(),
        hasDiscoveredClient: true,
      },
      telemetry: {
        enabled: true,
        storage: "sqlite",
        dbPath: "/tmp/observability.sqlite",
        droppedSpans: 0,
        droppedMeasurements: 0,
      },
    });

    expect(overview.truncated).toBe(true);
    expect(overview.totals).toMatchObject({
      turns: 14,
      ok: 13,
      errors: 1,
      activeTurns: 2,
      queuedPrompts: 7,
      pendingApprovals: 1,
      pendingElicitations: 3,
      connectedAgents: 2,
    });
    expect(overview.totals.successRate).toBeCloseTo(13 / 14);
    expect(overview.recent).toHaveLength(12);
    expect(overview.recentErrors).toHaveLength(1);
    expect(overview.recentErrors[0]).toMatchObject({
      traceId: "trace-13",
      errorKind: "TEST_FAILURE",
    });
    expect(overview.agents[0]).toMatchObject({
      agentId: "codex",
      turns: 7,
      errors: 0,
    });
  });
});
