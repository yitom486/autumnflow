// @vitest-environment node

import { describe, expect, it, vi } from "vitest";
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
    expect("spans" in overview.recent[0]).toBe(false);
    expect("eventCount" in overview.recent[0]).toBe(false);
    expect(overview.recentErrors).toHaveLength(1);
    expect("spans" in overview.recentErrors[0]).toBe(false);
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

  it("counts cancelled, interrupted and unknown outcomes and derives latency deterministically", async () => {
    const traces = [
      trace(0, "ok", "codex"),
      trace(1, "error", "claude"),
      trace(2, "cancelled", "codex"),
      trace(3, "interrupted", "claude"),
      trace(4, "unknown", "codex"),
    ];
    const service = {
      getTurnTraceWindow: async () => ({ traces, truncated: false }),
    } as unknown as ObservabilityService;

    const overview = await buildObservabilityOverview({
      service,
      windowMs: 24 * 60 * 60 * 1000,
      work: {
        activeTurns: 0,
        queuedPrompts: 0,
        pendingPermissions: 0,
        pendingElicitations: 0,
        connectedAgents: [],
      },
      daemon: {
        mode: "local",
        healthy: true,
        pid: null,
        uptimeMs: 0,
        activeTurns: 0,
        connectedAgents: 0,
        draining: false,
      },
      mcp: {
        mode: "stateless",
        protocolVersion: "2026-07-28",
        running: false,
        url: null,
        port: null,
        discoveries: 0,
        disconnects: 0,
        requests: 0,
        failures: 0,
        activeRequests: 0,
        lastRequestAt: null,
        lastDiscoveredAt: null,
        hasDiscoveredClient: false,
      },
      telemetry: {
        enabled: true,
        storage: "sqlite",
        dbPath: null,
        droppedSpans: 0,
        droppedMeasurements: 0,
      },
    });

    expect(overview.totals).toMatchObject({
      turns: 5,
      ok: 1,
      errors: 2,
      cancelled: 1,
      interrupted: 1,
      successRate: 0.2,
      latency: { p50Ms: 2000, p95Ms: 2000, maxMs: 2000 },
    });
    expect(overview.recentErrors.map((entry) => entry.outcome)).toEqual([
      "error",
    ]);
    expect(overview.agents).toEqual([
      expect.objectContaining({ agentId: "codex", turns: 3, errors: 0 }),
      expect.objectContaining({ agentId: "claude", turns: 2, errors: 1 }),
    ]);
  });

  it("returns a stable empty overview", async () => {
    const service = {
      getTurnTraceWindow: async () => ({ traces: [], truncated: false }),
    } as unknown as ObservabilityService;

    const overview = await buildObservabilityOverview({
      service,
      windowMs: 60 * 60 * 1000,
      work: {
        activeTurns: 0,
        queuedPrompts: 0,
        pendingPermissions: 0,
        pendingElicitations: 0,
        connectedAgents: [],
      },
      daemon: {
        mode: "local",
        healthy: true,
        pid: null,
        uptimeMs: 0,
        activeTurns: 0,
        connectedAgents: 0,
        draining: false,
      },
      mcp: {
        mode: "stateless",
        protocolVersion: "2026-07-28",
        running: false,
        url: null,
        port: null,
        discoveries: 0,
        disconnects: 0,
        requests: 0,
        failures: 0,
        activeRequests: 0,
        lastRequestAt: null,
        lastDiscoveredAt: null,
        hasDiscoveredClient: false,
      },
      telemetry: {
        enabled: true,
        storage: "sqlite",
        dbPath: null,
        droppedSpans: 0,
        droppedMeasurements: 0,
      },
    });

    expect(overview.totals).toMatchObject({
      turns: 0,
      ok: 0,
      errors: 0,
      cancelled: 0,
      interrupted: 0,
      successRate: 0,
      latency: { p50Ms: 0, p95Ms: 0, maxMs: 0 },
    });
    expect(overview.throughput).toHaveLength(12);
    expect(overview.agents).toEqual([]);
    expect(overview.recent).toEqual([]);
    expect(overview.recentErrors).toEqual([]);
  });

  it("places traces in five-minute buckets and ignores traces outside the window", async () => {
    // Fixed wall-clock inside [12:00, 12:05) so clock-aligned 5m buckets are deterministic
    const now = Date.UTC(2026, 11, 14, 12, 4, 0);
    const traceAt = (
      traceId: string,
      offsetMs: number,
      outcome: ObservabilityOutcome,
    ): ObservabilityTraceView => ({
      ...trace(0, outcome, "codex"),
      traceId,
      startedMs: now - offsetMs,
      endedMs: now - offsetMs + 1_000,
      durationMs: 1_000,
    });
    const traces = [
      traceAt("one-minute", 60_000, "ok"),
      traceAt("seven-minutes", 7 * 60_000, "error"),
      traceAt("outside", 61 * 60_000, "ok"),
    ];
    const service = {
      getTurnTraceWindow: async () => ({ traces, truncated: false }),
    } as unknown as ObservabilityService;

    const overview = await buildObservabilityOverview({
      service,
      windowMs: 60 * 60 * 1000,
      now,
      work: {
        activeTurns: 0,
        queuedPrompts: 0,
        pendingPermissions: 0,
        pendingElicitations: 0,
        connectedAgents: [],
      },
      daemon: {
        mode: "local",
        healthy: true,
        pid: null,
        uptimeMs: 0,
        activeTurns: 0,
        connectedAgents: 0,
        draining: false,
      },
      mcp: {
        mode: "stateless",
        protocolVersion: "2026-07-28",
        running: false,
        url: null,
        port: null,
        discoveries: 0,
        disconnects: 0,
        requests: 0,
        failures: 0,
        activeRequests: 0,
        lastRequestAt: null,
        lastDiscoveredAt: null,
        hasDiscoveredClient: false,
      },
      telemetry: {
        enabled: true,
        storage: "sqlite",
        dbPath: null,
        droppedSpans: 0,
        droppedMeasurements: 0,
      },
    });

    expect(overview.throughput).toHaveLength(12);
    expect(overview.throughput[11]).toMatchObject({ total: 1, errors: 0 });
    expect(overview.throughput[10]).toMatchObject({ total: 1, errors: 1 });
    expect(overview.throughput.reduce((sum, bucket) => sum + bucket.total, 0)).toBe(2);
  });

  it("keeps clock-aligned bucket timestamps stable across polls and uses 6h buckets for 7d", async () => {
    const service = {
      getTurnTraceWindow: async () => ({ traces: [] as ObservabilityTraceView[], truncated: false }),
    } as unknown as ObservabilityService;
    const base = {
      service,
      work: {
        activeTurns: 0,
        queuedPrompts: 0,
        pendingPermissions: 0,
        pendingElicitations: 0,
        connectedAgents: [],
      },
      daemon: {
        mode: "local" as const,
        healthy: true,
        pid: null,
        uptimeMs: 0,
        activeTurns: 0,
        connectedAgents: 0,
        draining: false,
      },
      mcp: {
        mode: "stateless" as const,
        protocolVersion: "2026-07-28",
        running: false,
        url: null,
        port: null,
        discoveries: 0,
        disconnects: 0,
        requests: 0,
        failures: 0,
        activeRequests: 0,
        lastRequestAt: null,
        lastDiscoveredAt: null,
        hasDiscoveredClient: false,
      },
      telemetry: {
        enabled: true,
        storage: "sqlite" as const,
        dbPath: null,
        droppedSpans: 0,
        droppedMeasurements: 0,
      },
    };

    const poll1 = await buildObservabilityOverview({
      ...base,
      windowMs: 24 * 60 * 60 * 1000,
      now: Date.UTC(2026, 11, 14, 12, 10, 5),
    });
    const poll2 = await buildObservabilityOverview({
      ...base,
      windowMs: 24 * 60 * 60 * 1000,
      now: Date.UTC(2026, 11, 14, 12, 10, 20),
    });
    expect(poll1.throughput.map((b) => b.bucketMs)).toEqual(
      poll2.throughput.map((b) => b.bucketMs),
    );

    const sevenDay = await buildObservabilityOverview({
      ...base,
      windowMs: 7 * 24 * 60 * 60 * 1000,
      now: Date.UTC(2026, 11, 14, 12, 10, 5),
    });
    expect(sevenDay.throughput).toHaveLength(28);
  });

  it("merges token usage samples into overview.tokens and per-agent stats", async () => {
    const now = Date.UTC(2026, 11, 14, 12, 0, 0);
    const service = {
      getTurnTraceWindow: async () => ({
        traces: [trace(0, "ok", "opencode")],
        truncated: false,
      }),
    } as unknown as ObservabilityService;

    const overview = await buildObservabilityOverview({
      service,
      windowMs: 24 * 60 * 60 * 1000,
      now,
      usageSamples: [
        {
          entryId: 10,
          conversationId: 1,
          agentId: "opencode",
          timestampMs: now - 60_000,
          usage: {
            usedTokens: 200_000,
            maxTokens: 1_000_000,
            inputTokens: 10_000,
            outputTokens: 2_000,
            thoughtTokens: 3_000,
            totalTokens: 115_000,
            cachedReadTokens: 100_000,
            cachedWriteTokens: 0,
            costUsd: 0.12,
            currency: "USD",
          },
        },
        {
          entryId: 11,
          conversationId: 2,
          agentId: "codex",
          timestampMs: now - 30_000,
          usage: {
            usedTokens: 129_200,
            maxTokens: 258_400,
            promptTokens: 81_210,
            inputTokens: 457,
            outputTokens: 143,
            cachedReadTokens: 80_753,
            cachedWriteTokens: 0,
            costUsd: null,
            currency: null,
          },
        },
      ],
      work: {
        activeTurns: 0,
        queuedPrompts: 0,
        pendingPermissions: 0,
        pendingElicitations: 0,
        connectedAgents: [],
      },
      daemon: {
        mode: "local",
        healthy: true,
        pid: null,
        uptimeMs: 0,
        activeTurns: 0,
        connectedAgents: 0,
        draining: false,
      },
      mcp: {
        mode: "stateless",
        protocolVersion: "2026-07-28",
        running: false,
        url: null,
        port: null,
        discoveries: 0,
        disconnects: 0,
        requests: 0,
        failures: 0,
        activeRequests: 0,
        lastRequestAt: null,
        lastDiscoveredAt: null,
        hasDiscoveredClient: false,
      },
      telemetry: {
        enabled: true,
        storage: "sqlite",
        dbPath: null,
        droppedSpans: 0,
        droppedMeasurements: 0,
      },
    });

    expect(overview.tokens).toMatchObject({
      turnsWithUsage: 2,
      uncachedInputTokens: 10_457,
      cachedReadTokens: 180_753,
      outputTokens: 2_143,
      thoughtTokens: 3_000,
      netTokens: 15_600,
      contextSessions: 2,
      estimatedCostUsd: 0.12,
      currency: "USD",
      snapshotOnlyAgents: ["codex"],
    });
    expect(overview.tokens.contextPeakRatio).toBeCloseTo(0.5);
    expect(overview.tokens.contextAvgRatio).toBeCloseTo(0.35);
    expect(overview.agents.find((a) => a.agentId === "opencode")?.tokens?.netTokens).toBe(15_000);
    expect(overview.agents.find((a) => a.agentId === "codex")?.tokens).toMatchObject({
      netTokens: 600,
      snapshotOnly: true,
    });
  });

  it("clamps the requested window to one hour through seven days", async () => {
    const getTurnTraceWindow = vi.fn(async () => ({
      traces: [] as ObservabilityTraceView[],
      truncated: false,
    }));
    const service = {
      getTurnTraceWindow,
    } as unknown as ObservabilityService;
    const options = {
      service,
      work: {
        activeTurns: 0,
        queuedPrompts: 0,
        pendingPermissions: 0,
        pendingElicitations: 0,
        connectedAgents: [],
      },
      daemon: {
        mode: "local" as const,
        healthy: true,
        pid: null,
        uptimeMs: 0,
        activeTurns: 0,
        connectedAgents: 0,
        draining: false,
      },
      mcp: {
        mode: "stateless" as const,
        protocolVersion: "2026-07-28",
        running: false,
        url: null,
        port: null,
        discoveries: 0,
        disconnects: 0,
        requests: 0,
        failures: 0,
        activeRequests: 0,
        lastRequestAt: null,
        lastDiscoveredAt: null,
        hasDiscoveredClient: false,
      },
      telemetry: {
        enabled: true,
        storage: "sqlite" as const,
        dbPath: null,
        droppedSpans: 0,
        droppedMeasurements: 0,
      },
    };

    await buildObservabilityOverview({ ...options, windowMs: 1 });
    expect(getTurnTraceWindow).toHaveBeenLastCalledWith(60 * 60 * 1000);
    await buildObservabilityOverview({ ...options, windowMs: 31 * 24 * 60 * 60 * 1000 });
    expect(getTurnTraceWindow).toHaveBeenLastCalledWith(30 * 24 * 60 * 60 * 1000);
  });
});
