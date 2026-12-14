/**
 * Placement-level aggregation for the in-app operations dashboard.
 *
 * Traces remain diagnostic records. This module only derives read models and
 * never participates in Durable conversation state.
 */
import type {
  ObservabilityAgentStat,
  ObservabilityDaemonServiceView,
  ObservabilityMcpServiceView,
  ObservabilityOverview,
  ObservabilityTelemetryServiceView,
  ObservabilityThroughputBucket,
  ObservabilityTraceSummary,
} from "../../shared/observability";
import {
  type ObservabilityService,
  latencyForDurations,
  summarizeTraces,
} from "./telemetry";

const FIVE_MINUTES = 5 * 60 * 1000;
const ONE_HOUR = 60 * 60 * 1000;

export interface ObservabilityWorkSnapshot {
  activeTurns: number;
  queuedPrompts: number;
  pendingPermissions: number;
  pendingElicitations: number;
  connectedAgents: string[];
}

export interface BuildObservabilityOverviewOptions {
  service: ObservabilityService;
  windowMs?: number;
  work: ObservabilityWorkSnapshot;
  daemon: ObservabilityDaemonServiceView;
  mcp: ObservabilityMcpServiceView;
  telemetry: ObservabilityTelemetryServiceView;
}

function throughputBuckets(
  traces: readonly {
    startedMs: number;
    outcome: string;
  }[],
  windowMs: number,
  now: number,
): ObservabilityThroughputBucket[] {
  const bucketMs = windowMs <= 6 * ONE_HOUR ? FIVE_MINUTES : ONE_HOUR;
  const startMs = now - windowMs;
  const bucketCount = Math.max(1, Math.ceil(windowMs / bucketMs));
  const buckets: ObservabilityThroughputBucket[] = Array.from(
    { length: bucketCount },
    (_, index) => ({
      bucketMs: startMs + index * bucketMs,
      total: 0,
      errors: 0,
    }),
  );
  for (const trace of traces) {
    const index = Math.floor((trace.startedMs - startMs) / bucketMs);
    if (index < 0 || index >= buckets.length) continue;
    buckets[index].total += 1;
    if (trace.outcome === "error") buckets[index].errors += 1;
  }
  return buckets;
}

function agentStats(
  traces: readonly {
    agentId: string | null;
    outcome: string;
    durationMs: number;
  }[],
): ObservabilityAgentStat[] {
  const byAgent = new Map<
    string,
    { turns: number; errors: number; durations: number[] }
  >();
  for (const trace of traces) {
    const agentId = trace.agentId ?? "unknown";
    const entry = byAgent.get(agentId) ?? {
      turns: 0,
      errors: 0,
      durations: [],
    };
    entry.turns += 1;
    if (trace.outcome === "error") entry.errors += 1;
    entry.durations.push(trace.durationMs);
    byAgent.set(agentId, entry);
  }
  return [...byAgent.entries()]
    .map(([agentId, entry]) => ({
      agentId,
      turns: entry.turns,
      errors: entry.errors,
      latency: latencyForDurations(entry.durations),
    }))
    .sort((left, right) => right.turns - left.turns);
}

function toTraceSummary(
  trace: ObservabilityTraceSummary,
): ObservabilityTraceSummary {
  return {
    traceId: trace.traceId,
    startedMs: trace.startedMs,
    durationMs: trace.durationMs,
    rootName: trace.rootName,
    status: trace.status,
    outcome: trace.outcome,
    agentId: trace.agentId,
    conversationId: trace.conversationId,
    turnId: trace.turnId,
    spanCount: trace.spanCount,
    errorKind: trace.errorKind,
  };
}

export async function buildObservabilityOverview(
  options: BuildObservabilityOverviewOptions,
): Promise<ObservabilityOverview> {
  const now = Date.now();
  const windowMs = Math.min(
    Math.max(options.windowMs ?? 24 * ONE_HOUR, ONE_HOUR),
    7 * 24 * ONE_HOUR,
  );
  const { traces, truncated } = await options.service.getTurnTraceWindow(windowMs);
  const summary = summarizeTraces(traces);
  const ordered = traces
    .slice()
    .sort((left, right) => right.startedMs - left.startedMs);
  const recent: ObservabilityTraceSummary[] = ordered
    .slice(0, 12)
    .map(toTraceSummary);
  const recentErrors: ObservabilityTraceSummary[] = ordered
    .filter((trace) => trace.outcome === "error")
    .slice(0, 8)
    .map(toTraceSummary);

  return {
    generatedAt: now,
    windowMs,
    truncated,
    totals: {
      turns: summary.total,
      ok: summary.ok,
      errors: summary.errors,
      cancelled: summary.cancelled,
      interrupted: summary.interrupted,
      successRate: summary.total === 0 ? 0 : summary.ok / summary.total,
      latency: summary.latency,
      activeTurns: options.work.activeTurns,
      queuedPrompts: options.work.queuedPrompts,
      pendingApprovals: options.work.pendingPermissions,
      pendingElicitations: options.work.pendingElicitations,
      connectedAgents: options.work.connectedAgents.length,
    },
    throughput: throughputBuckets(traces, windowMs, now),
    agents: agentStats(traces),
    recent,
    recentErrors,
    services: {
      daemon: options.daemon,
      mcp: options.mcp,
      telemetry: options.telemetry,
    },
  };
}
