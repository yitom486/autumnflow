// @vitest-environment node

import { describe, expect, it } from "vitest";
import { buildDiagnosisPrompt } from "../../src/lib/observability-diagnosis";
import {
  EMPTY_OBSERVABILITY_TOKEN_SUMMARY,
  EMPTY_OBSERVABILITY_TOOL_SUMMARY,
  type ObservabilityOverview,
} from "../../shared/observability";

describe("buildDiagnosisPrompt", () => {
  it("sends only allowlisted aggregates and never serializes local details", () => {
    const latency = { p50Ms: 120, p95Ms: 456, maxMs: 500, futureField: "private-latency" };
    const trace = {
      traceId: "private-trace", agentId: "private-agent", conversationId: "private-conversation",
      turnId: "private-turn", rootName: "private-root", startedMs: 1,
      durationMs: 456, status: "error", outcome: "error", spanCount: 1,
      errorKind: "private-error",
    } as const;

    const tokens = {
      ...EMPTY_OBSERVABILITY_TOKEN_SUMMARY,
      turnsWithUsage: 2,
      netTokens: 156,
      totalPromptTokens: 400,
      cacheHitRate: 0.75,
      contextPeakRatio: 0.8,
      contextAvgRatio: 0.5,
      contextSessions: 2,
      snapshotOnlyAgents: ["private-agent"],
      futureField: "private-token-metadata",
    };
    const overview = {
      generatedAt: 0, windowMs: 60_000, truncated: false,
      totals: {
        turns: 3, ok: 2, errors: 1, cancelled: 0, interrupted: 0,
        successRate: 2 / 3, latency, activeTurns: 1, queuedPrompts: 0,
        pendingApprovals: 0, pendingElicitations: 0, connectedAgents: 1,
      },
      throughput: [], tokens, tools: EMPTY_OBSERVABILITY_TOOL_SUMMARY,
      agents: [{ agentId: "private-agent", turns: 3, errors: 1, latency }],
      recent: [trace], recentErrors: [trace],
      services: {
        daemon: {
          mode: "local", healthy: true, pid: 778899, uptimeMs: 123,
          activeTurns: 1, connectedAgents: 1, draining: false,
        },
        mcp: {
          mode: "stateless", protocolVersion: "2026-07-28", running: true,
          url: "http://127.0.0.1:56789/mcp", port: 56789,
          discoveries: 2, disconnects: 0, requests: 9, failures: 1,
          activeRequests: 1, lastRequestAt: null, lastDiscoveredAt: null,
          hasDiscoveredClient: true,
        },
        telemetry: {
          enabled: true, storage: "sqlite", dbPath: "/home/synthetic/telemetry.sqlite",
          droppedSpans: 4, droppedMeasurements: 2,
        },
      },
    } satisfies ObservabilityOverview;

    const prompt = buildDiagnosisPrompt(overview);
    expect(prompt).not.toContain("private-");
    const data = JSON.parse(prompt.slice(prompt.indexOf("\n\n") + 2));
    const safeLatency = { p50Ms: 120, p95Ms: 456, maxMs: 500 };
    expect(data).toEqual({
      windowMs: 60_000, truncated: false,
      totals: { ...overview.totals, latency: safeLatency },
      tokens: {
        turnsWithUsage: 2, netTokens: 156, totalPromptTokens: 400, cacheHitRate: 0.75,
        contextPeakRatio: 0.8, contextAvgRatio: 0.5, contextSessions: 2, snapshotOnlyAgentCount: 1,
      },
      agents: [{ group: 1, turns: 3, errors: 1, latency: safeLatency }],
      services: {
        daemon: { healthy: true, draining: false },
        mcp: { running: true, discoveries: 2, disconnects: 0, requests: 9, failures: 1, activeRequests: 1 },
        telemetry: { enabled: true, droppedSpans: 4, droppedMeasurements: 2 },
      },
    });
    expect(overview.services.telemetry.dbPath).toBe("/home/synthetic/telemetry.sqlite");
  });
});
