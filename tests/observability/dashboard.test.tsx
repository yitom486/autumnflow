// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ObservabilityOverview,
  ObservabilityTraceSummary,
  ObservabilityTraceView,
} from "../../shared/observability";

const apiMocks = vi.hoisted(() => ({
  getObservabilityOverview: vi.fn<(windowMs: number) => Promise<ObservabilityOverview>>(),
  getObservabilityTraces: vi.fn<() => Promise<ObservabilityTraceSummary[]>>(),
  getObservabilityTrace: vi.fn<(traceId: string) => Promise<ObservabilityTraceView>>(),
}));

vi.mock("@/lib/observability-api", () => ({
  getObservabilityOverview: apiMocks.getObservabilityOverview,
  getObservabilityTraces: apiMocks.getObservabilityTraces,
  getObservabilityTrace: apiMocks.getObservabilityTrace,
}));

import { ObservabilityDashboard } from "../../src/components/universal/ObservabilityDashboard";

function sampleOverview(): ObservabilityOverview {
  const now = Date.UTC(2026, 11, 14, 12, 0, 0);
  return {
    generatedAt: now,
    windowMs: 24 * 60 * 60 * 1000,
    truncated: false,
    totals: {
      turns: 12,
      ok: 11,
      errors: 1,
      cancelled: 0,
      interrupted: 0,
      successRate: 11 / 12,
      latency: { p50Ms: 2_500, p95Ms: 12_000, maxMs: 25_000 },
      activeTurns: 1,
      queuedPrompts: 0,
      pendingApprovals: 0,
      pendingElicitations: 0,
      connectedAgents: 2,
    },
    throughput: [
      { bucketMs: now - 2 * 3_600_000, total: 4, errors: 0 },
      { bucketMs: now - 3_600_000, total: 5, errors: 1 },
      { bucketMs: now, total: 3, errors: 0 },
    ],
    tokens: {
      turnsWithUsage: 10,
      uncachedInputTokens: 48_000,
      cachedReadTokens: 1_200_000,
      cachedWriteTokens: 2_000,
      outputTokens: 12_000,
      thoughtTokens: 8_000,
      additiveThoughtTokens: 8_000,
      netTokens: 70_000,
      totalPromptTokens: 1_250_000,
      totalTokens: 1_270_000,
      stepCount: 24,
      cacheHitRate: 1_200_000 / 1_250_000,
      contextPeakRatio: 0.84,
      contextAvgRatio: 0.42,
      contextSessions: 3,
      estimatedCostUsd: 0.35,
      currency: "USD",
      snapshotOnlyAgents: ["codex"],
      daily: [
        {
          day: "2026-12-13",
          turns: 4,
          uncachedInputTokens: 18_000,
          cachedReadTokens: 400_000,
          cachedWriteTokens: 1_000,
          outputTokens: 4_000,
          thoughtTokens: 2_000,
          additiveThoughtTokens: 2_000,
          netTokens: 25_000,
          totalTokens: 425_000,
          estimatedCostUsd: 0.12,
        },
        {
          day: "2026-12-14",
          turns: 6,
          uncachedInputTokens: 30_000,
          cachedReadTokens: 800_000,
          cachedWriteTokens: 1_000,
          outputTokens: 8_000,
          thoughtTokens: 6_000,
          additiveThoughtTokens: 6_000,
          netTokens: 45_000,
          totalTokens: 845_000,
          estimatedCostUsd: 0.23,
        },
      ],
    },
    tools: {
      totalCalls: 18,
      succeededCalls: 17,
      failedCalls: 1,
      avgCallsPerTurn: 1.8,
      toolTurns: 7,
      chatOnlyTurns: 3,
      toolTurnsAvgNetTokens: 9_000,
      chatOnlyTurnsAvgNetTokens: 2_333,
      toolTurnsAvgTotalTokens: 165_000,
      chatOnlyTurnsAvgTotalTokens: 38_000,
      topTools: [
        { name: "read_file", kind: "read", calls: 11, failures: 0, outputChars: 34_000 },
        { name: "bash", kind: "execute", calls: 7, failures: 1, outputChars: 9_500 },
      ],
    },
    agents: [
      {
        agentId: "opencode",
        turns: 8,
        errors: 0,
        latency: { p50Ms: 2_000, p95Ms: 10_000, maxMs: 15_000 },
        tokens: {
          turnsWithUsage: 8,
          uncachedInputTokens: 45_000,
          cachedReadTokens: 1_100_000,
          cachedWriteTokens: 2_000,
          outputTokens: 11_000,
          thoughtTokens: 8_000,
          netTokens: 66_000,
          totalTokens: 1_166_000,
          stepCount: 20,
          cacheHitRate: 1_100_000 / 1_147_000,
          contextPeakRatio: 0.84,
          estimatedCostUsd: 0.35,
          snapshotOnly: false,
        },
      },
      {
        agentId: "codex",
        turns: 4,
        errors: 1,
        latency: { p50Ms: 4_000, p95Ms: 12_000, maxMs: 25_000 },
        tokens: {
          turnsWithUsage: 2,
          uncachedInputTokens: 3_000,
          cachedReadTokens: 100_000,
          cachedWriteTokens: 0,
          outputTokens: 1_000,
          thoughtTokens: 0,
          netTokens: 4_000,
          totalTokens: 104_000,
          stepCount: 4,
          cacheHitRate: 100_000 / 103_000,
          contextPeakRatio: 0.51,
          estimatedCostUsd: null,
          snapshotOnly: true,
        },
      },
    ],
    recent: [
      {
        traceId: "trace-abcdef123456",
        startedMs: now - 30_000,
        durationMs: 4_200,
        rootName: "autumnflow.turn",
        status: "ok",
        outcome: "ok",
        agentId: "opencode",
        conversationId: "1",
        turnId: "turn-1",
        spanCount: 3,
        errorKind: null,
      },
    ],
    recentErrors: [
      {
        traceId: "trace-err999999999",
        startedMs: now - 120_000,
        durationMs: 8_500,
        rootName: "autumnflow.turn",
        status: "error",
        outcome: "error",
        agentId: "codex",
        conversationId: "2",
        turnId: "turn-2",
        spanCount: 2,
        errorKind: "SESSION_TIMEOUT",
      },
    ],
    services: {
      daemon: {
        mode: "local",
        healthy: true,
        pid: 4242,
        uptimeMs: 120_000,
        activeTurns: 1,
        connectedAgents: 2,
        draining: false,
      },
      mcp: {
        mode: "stateless",
        protocolVersion: "2026-07-28",
        running: true,
        url: "http://127.0.0.1:25920/mcp",
        port: 25920,
        discoveries: 2,
        disconnects: 0,
        requests: 8,
        failures: 0,
        activeRequests: 0,
        lastRequestAt: new Date(now).toISOString(),
        lastDiscoveredAt: new Date(now).toISOString(),
        hasDiscoveredClient: true,
      },
      telemetry: {
        enabled: true,
        storage: "sqlite",
        dbPath: "/tmp/observability.sqlite",
        droppedSpans: 0,
        droppedMeasurements: 0,
      },
    },
  };
}

function sampleTraceDetail(): ObservabilityTraceView {
  const now = Date.UTC(2026, 11, 14, 12, 0, 0);
  return {
    traceId: "trace-abcdef123456",
    startedMs: now - 30_000,
    endedMs: now - 25_800,
    durationMs: 4_200,
    rootName: "autumnflow.turn",
    status: "ok",
    outcome: "ok",
    agentId: "opencode",
    conversationId: "1",
    turnId: "turn-1",
    spanCount: 2,
    eventCount: 0,
    errorKind: null,
    spans: [
      {
        id: "span-root",
        name: "autumnflow.turn",
        startedMs: now - 30_000,
        endedMs: now - 25_800,
        durationMs: 4_200,
        status: "ok",
        attributes: {},
        events: [],
      },
      {
        id: "span-tool",
        parentId: "span-root",
        name: "tool.read_file",
        startedMs: now - 29_000,
        endedMs: now - 28_000,
        durationMs: 1_000,
        status: "ok",
        attributes: {},
        events: [],
      },
    ],
  };
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
}

describe("ObservabilityDashboard", () => {
  beforeEach(() => {
    apiMocks.getObservabilityOverview.mockReset().mockResolvedValue(sampleOverview());
    apiMocks.getObservabilityTraces.mockReset().mockResolvedValue(sampleOverview().recent);
    apiMocks.getObservabilityTrace.mockReset().mockResolvedValue(sampleTraceDetail());

    if (typeof globalThis.ResizeObserver === "undefined") {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }
    if (typeof globalThis.IntersectionObserver === "undefined") {
      globalThis.IntersectionObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof IntersectionObserver;
    }
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("renders beUI charts, token accounting, pause toggle, and lazy trace explorer", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const onDiagnose = vi.fn();

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ObservabilityDashboard isOpen onClose={() => {}} onDiagnose={onDiagnose} />
        </QueryClientProvider>,
      );
    });
    await flush();

    // Overview tab renders without triggering redundant traces polling
    expect(apiMocks.getObservabilityOverview).toHaveBeenCalledTimes(1);
    expect(apiMocks.getObservabilityTraces).not.toHaveBeenCalled();

    const text = document.body.textContent ?? "";
    expect(text).toContain("AI 原生运维看板");
    expect(text).toContain("净消耗 Token");
    expect(text).toContain("70.0K");
    expect(text).toContain("96.0%");
    expect(text).toContain("Token 核算与上下文水位");
    expect(text).toContain("每日 Token 消耗分析");
    expect(text).toContain("工具调用与轮次构成");
    expect(text).toContain("read_file");
    expect(text).toContain("吞吐与健康走势");
    expect(text).toContain("84.0% / 42.0%");
    expect(text).toContain("快照");
    expect(document.querySelector('[data-slot="bar-chart"]')).not.toBeNull();
    expect(document.querySelector('[data-slot="status-bar"]')).not.toBeNull();

    // Toggle auto-refresh pause
    const pauseBtn = Array.from(document.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("暂停"),
    );
    expect(pauseBtn).toBeDefined();
    await act(async () => {
      pauseBtn!.click();
    });
    expect(document.body.textContent).toContain("自动刷新已暂停");

    // Trigger AI diagnosis and verify tokens summary is included
    const diagnoseBtn = Array.from(document.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("让 AI 诊断"),
    );
    expect(diagnoseBtn).toBeDefined();
    await act(async () => {
      diagnoseBtn!.click();
    });
    expect(onDiagnose).toHaveBeenCalledTimes(1);
    const prompt = onDiagnose.mock.calls[0][0] as string;
    expect(prompt).toContain('"netTokens": 70000');
    expect(prompt).toContain('"snapshotOnlyAgentCount": 1');
    expect(prompt).not.toMatch(/codex|opencode|trace-abcdef|trace-err|SESSION_TIMEOUT|127\.0\.0\.1|25920|4242|observability\.sqlite/);

    // Switch to Trace & Services tab: traces query now fires on demand
    const traceTab = Array.from(document.querySelectorAll('[role="tab"]')).find((el) =>
      el.textContent?.includes("Trace 与服务"),
    ) as HTMLButtonElement | undefined;
    expect(traceTab).toBeDefined();
    await act(async () => {
      traceTab!.click();
    });
    await flush();

    expect(apiMocks.getObservabilityTraces).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("无状态 Streamable HTTP");

    // Select trace item to load waterfall
    const traceItem = Array.from(document.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("trace-abcdef"),
    );
    expect(traceItem).toBeDefined();
    await act(async () => {
      traceItem!.click();
    });
    await flush();

    expect(apiMocks.getObservabilityTrace).toHaveBeenCalledWith("trace-abcdef123456");
    expect(document.body.textContent).toContain("tool.read_file");

    await act(async () => {
      root.unmount();
    });
    queryClient.clear();
  });
});
