import {
  EMPTY_OBSERVABILITY_TOKEN_SUMMARY,
  type ObservabilityLatency,
  type ObservabilityOverview,
} from "../../shared/observability";

function latencySummary({ p50Ms, p95Ms, maxMs }: ObservabilityLatency) {
  return { p50Ms, p95Ms, maxMs };
}

export function buildDiagnosisPrompt(overview: ObservabilityOverview): string {
  const { totals, tokens = EMPTY_OBSERVABILITY_TOKEN_SUMMARY, services } = overview;
  const { daemon, mcp, telemetry } = services;
  // Local dashboard records are richer than the data sent to an Agent.
  // Select individual fields so new dashboard fields stay local by default.
  const payload = {
    windowMs: overview.windowMs,
    truncated: overview.truncated,
    totals: {
      turns: totals.turns,
      ok: totals.ok,
      errors: totals.errors,
      cancelled: totals.cancelled,
      interrupted: totals.interrupted,
      successRate: totals.successRate,
      latency: latencySummary(totals.latency),
      activeTurns: totals.activeTurns,
      queuedPrompts: totals.queuedPrompts,
      pendingApprovals: totals.pendingApprovals,
      pendingElicitations: totals.pendingElicitations,
      connectedAgents: totals.connectedAgents,
    },
    tokens: {
      turnsWithUsage: tokens.turnsWithUsage,
      netTokens: tokens.netTokens,
      totalPromptTokens: tokens.totalPromptTokens,
      cacheHitRate: tokens.cacheHitRate,
      contextPeakRatio: tokens.contextPeakRatio,
      contextAvgRatio: tokens.contextAvgRatio,
      contextSessions: tokens.contextSessions,
      snapshotOnlyAgentCount: tokens.snapshotOnlyAgents.length,
    },
    // Anonymous groups preserve failure concentration without sending Agent IDs.
    agents: overview.agents.slice(0, 8).map(({ turns, errors, latency }, index) => ({
      group: index + 1,
      turns,
      errors,
      latency: latencySummary(latency),
    })),
    services: {
      daemon: {
        healthy: daemon.healthy,
        draining: daemon.draining,
      },
      mcp: {
        running: mcp.running,
        discoveries: mcp.discoveries,
        disconnects: mcp.disconnects,
        requests: mcp.requests,
        failures: mcp.failures,
        activeRequests: mcp.activeRequests,
      },
      telemetry: {
        enabled: telemetry.enabled,
        droppedSpans: telemetry.droppedSpans,
        droppedMeasurements: telemetry.droppedMeasurements,
      },
    },
  };

  return [
    "你是 AutumnFlow 的 SRE 诊断助手。请基于下面的聚合遥测做一次运维诊断。",
    "仅依据健康状态、聚合指标和匿名分组作答。请分四段给出结论、关键证据、风险和下一步动作。",
    "关注失败集中度、P95 延迟、Token 净消耗、缓存命中率、上下文占用率、MCP 服务健康和遥测丢弃情况。",
    "若有 Agent 仅上报单步快照，Token 统计可能不完整。缺少证据时请说明，不要猜测。",
    "",
    JSON.stringify(payload, null, 2),
  ].join("\n");
}
