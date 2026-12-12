import type { ObservabilityLatency, ObservabilityOverview } from "../../shared/observability";

function latencySummary({ p50Ms, p95Ms, maxMs }: ObservabilityLatency) {
  return { p50Ms, p95Ms, maxMs };
}

export function buildDiagnosisPrompt(overview: ObservabilityOverview): string {
  const { totals, services: { daemon, mcp, telemetry } } = overview;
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
    "只提供健康状态和聚合指标，不含提示词正文、工具输出正文、文件路径或原始标识；不要臆造未提供的证据。",
    "请严格按四段输出：结论、关键证据、风险、下一步动作。",
    "优先判断：失败是否集中、P95 是否异常、MCP stateless 是否健康、是否存在遥测丢弃。",
    "",
    JSON.stringify(payload, null, 2),
  ].join("\n");
}
