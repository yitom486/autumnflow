/**
 * Placement-level aggregation for the in-app operations dashboard.
 *
 * Traces remain diagnostic records. This module only derives read models and
 * never participates in Durable conversation state.
 */
import {
  type ObservabilityAgentStat,
  type ObservabilityAgentTokenStat,
  type ObservabilityDaemonServiceView,
  type ObservabilityMcpServiceView,
  type ObservabilityOverview,
  type ObservabilityTelemetryServiceView,
  type ObservabilityThroughputBucket,
  type ObservabilityTraceSummary,
} from "../../shared/observability";
import {
  type ObservabilityService,
  latencyForDurations,
  summarizeTraces,
} from "./telemetry";
import { aggregateTurnUsage, type TurnUsageSample } from "./usage";

const FIVE_MINUTES = 5 * 60 * 1000;
const ONE_HOUR = 60 * 60 * 1000;
const SIX_HOURS = 6 * ONE_HOUR;
const ONE_DAY = 24 * ONE_HOUR;
const SEVEN_DAYS = 7 * ONE_DAY;
const THIRTY_DAYS = 30 * ONE_DAY;

export function clampObservabilityWindowMs(windowMs?: number): number {
  return Math.min(Math.max(windowMs ?? 24 * ONE_HOUR, ONE_HOUR), THIRTY_DAYS);
}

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
  /** Optional wall-clock override for deterministic tests and aligned bucket boundaries. */
  now?: number;
  /** Optional privacy-safe numeric token usage samples from Durable settled turns. */
  usageSamples?: readonly TurnUsageSample[];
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
  const bucketMs =
    windowMs <= SIX_HOURS
      ? FIVE_MINUTES
      : windowMs <= ONE_DAY
        ? ONE_HOUR
        : windowMs <= SEVEN_DAYS
          ? SIX_HOURS
          : ONE_DAY;
  const bucketCount = Math.max(1, Math.ceil(windowMs / bucketMs));
  // Align bucket starts to clean clock boundaries so polling every 15s never
  // shifts bar labels or forces full chart re-mounts.
  const currentBucketStart = Math.floor(now / bucketMs) * bucketMs;
  const startMs = currentBucketStart - (bucketCount - 1) * bucketMs;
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
  tokensByAgent: ReadonlyMap<string, ObservabilityAgentTokenStat>,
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
  for (const agentId of tokensByAgent.keys()) {
    if (!byAgent.has(agentId)) {
      byAgent.set(agentId, { turns: 0, errors: 0, durations: [] });
    }
  }
  return [...byAgent.entries()]
    .map(([agentId, entry]) => {
      const tokens = tokensByAgent.get(agentId);
      return {
        agentId,
        turns: entry.turns,
        errors: entry.errors,
        latency: latencyForDurations(entry.durations),
        ...(tokens ? { tokens } : {}),
      };
    })
    .sort(
      (left, right) =>
        right.turns - left.turns ||
        (right.tokens?.netTokens ?? 0) - (left.tokens?.netTokens ?? 0),
    );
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
  const now = options.now ?? Date.now();
  const windowMs = clampObservabilityWindowMs(options.windowMs);
  const { traces, truncated } = await options.service.getTurnTraceWindow(windowMs);
  const summary = summarizeTraces(traces);
  const dailyDays = windowMs > 14 * ONE_DAY ? 30 : 14;
  const tokenAggregation = aggregateTurnUsage(
    options.usageSamples ?? [],
    now - windowMs,
    now,
    { dailyDays },
  );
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
    tokens: tokenAggregation.summary,
    tools: tokenAggregation.tools,
    agents: agentStats(traces, tokenAggregation.byAgent),
    recent,
    recentErrors,
    services: {
      daemon: options.daemon,
      mcp: options.mcp,
      telemetry: options.telemetry,
    },
  };
}
