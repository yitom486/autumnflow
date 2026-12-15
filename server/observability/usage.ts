/**
 * True-accounting token, daily spend trend, tool activity, and context-watermark
 * aggregation for the operations dashboard.
 *
 * Key accounting invariants:
 * - `usedTokens` is a context-window occupancy watermark (snapshot) and is NEVER summed
 *   across turns; it only feeds per-conversation peak/average occupancy metrics.
 * - When `usage.turnSpend` is present (emitted by `@yitom/acp-client` >= 0.4.9 across
 *   Codex, Claude SDK/CLI, Pi, and ACP PromptResponse), it provides exact multi-step
 *   cumulative spend for the whole turn without mixing in context watermarks.
 * - `reasoningIncludedInOutput` is honored so OpenAI/Codex reasoning tokens (already
 *   inside `outputTokens`) are surfaced as a sub-metric without double-counting into
 *   `netTokens` or `totalTokens`.
 * - Deduplicates by durable `entryId` so forked conversations never double-count ancestor turns.
 * - Strict privacy boundary: consumes only numeric counters and tool metadata (name/kind/status/length).
 */
import type { DurableUsage } from "../../shared/durable-types";
import {
  EMPTY_OBSERVABILITY_TOKEN_SUMMARY,
  EMPTY_OBSERVABILITY_TOOL_SUMMARY,
  type ObservabilityAgentTokenStat,
  type ObservabilityDailyTokenPoint,
  type ObservabilityTokenSummary,
  type ObservabilityToolStat,
  type ObservabilityToolSummary,
} from "../../shared/observability";

export interface TurnToolCallSample {
  name: string;
  kind: string;
  status: string;
  outputChars: number;
}

export interface TurnUsageSample {
  /** Monotonic durable entry id used to deduplicate forked ancestry. */
  entryId: number;
  conversationId: number;
  agentId: string;
  timestampMs: number;
  usage: DurableUsage | null;
  toolCalls?: readonly TurnToolCallSample[];
}

export interface NormalizedTurnUsage {
  uncachedInputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  /** Additive thought tokens (0 when reasoning is already included in outputTokens). */
  additiveThoughtTokens: number;
  netTokens: number;
  totalPromptTokens: number;
  totalTokens: number;
  stepCount: number;
  accounting: "turn_cumulative" | "snapshot";
  hasTokenAccounting: boolean;
  contextRatio: number | null;
  costUsd: number | null;
  currency: string | null;
}

/** Legacy agents that only emitted single-step snapshots prior to `turnSpend`. */
const LEGACY_SNAPSHOT_AGENT_IDS = new Set(["codex"]);

function nonNegInt(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function localDayKey(timestampMs: number): string {
  const d = new Date(timestampMs);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function buildDayKeys(windowEndMs: number, days: number): string[] {
  const count = Math.max(1, Math.min(Math.floor(days), 31));
  const endDate = new Date(windowEndMs);
  endDate.setHours(0, 0, 0, 0);
  const keys: string[] = [];
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    const d = new Date(endDate);
    d.setDate(endDate.getDate() - offset);
    keys.push(localDayKey(d.getTime()));
  }
  return keys;
}

export function normalizeTurnUsage(
  usage: DurableUsage | null | undefined,
  agentId?: string,
): NormalizedTurnUsage {
  if (!usage) {
    return {
      uncachedInputTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      additiveThoughtTokens: 0,
      netTokens: 0,
      totalPromptTokens: 0,
      totalTokens: 0,
      stepCount: 0,
      accounting: "turn_cumulative",
      hasTokenAccounting: false,
      contextRatio: null,
      costUsd: null,
      currency: null,
    };
  }

  const usedTokens = nonNegInt(usage.usedTokens);
  const maxTokens = nonNegInt(usage.maxTokens);
  const contextRatio =
    usedTokens > 0 && maxTokens > 0 ? Math.min(1.5, usedTokens / maxTokens) : null;

  const spend = usage.turnSpend;
  if (spend) {
    const uncachedInputTokens = nonNegInt(spend.uncachedInputTokens);
    const cachedReadTokens = nonNegInt(spend.cachedReadTokens);
    const cachedWriteTokens = nonNegInt(spend.cachedWriteTokens);
    const outputTokens = nonNegInt(spend.outputTokens);
    const thoughtTokens = nonNegInt(spend.reasoningTokens);
    const additiveThoughtTokens = spend.reasoningIncludedInOutput ? 0 : thoughtTokens;
    const stepCount = nonNegInt(spend.stepCount);
    const hasTokenAccounting =
      uncachedInputTokens > 0 ||
      cachedReadTokens > 0 ||
      cachedWriteTokens > 0 ||
      outputTokens > 0 ||
      thoughtTokens > 0;
    const netTokens =
      uncachedInputTokens + cachedWriteTokens + outputTokens + additiveThoughtTokens;
    const totalPromptTokens = uncachedInputTokens + cachedReadTokens + cachedWriteTokens;
    const totalTokens = totalPromptTokens + outputTokens + additiveThoughtTokens;
    const rawCost = spend.costUsd ?? usage.costUsd;
    const costUsd =
      typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost > 0 ? rawCost : null;
    const currency =
      costUsd !== null && typeof usage.currency === "string" && usage.currency.trim().length > 0
        ? usage.currency.trim().toUpperCase()
        : costUsd !== null
          ? "USD"
          : null;

    return {
      uncachedInputTokens,
      cachedReadTokens,
      cachedWriteTokens,
      outputTokens,
      thoughtTokens,
      additiveThoughtTokens,
      netTokens,
      totalPromptTokens,
      totalTokens,
      stepCount,
      accounting: spend.accounting,
      hasTokenAccounting,
      contextRatio,
      costUsd,
      currency,
    };
  }

  // Legacy path (historical entries persisted before `turnSpend` existed).
  const cachedReadTokens = nonNegInt(usage.cachedReadTokens);
  const cachedWriteTokens = nonNegInt(usage.cachedWriteTokens);
  const rawInput = nonNegInt(usage.inputTokens);
  const promptTokens = nonNegInt(usage.promptTokens);
  const outputTokens = nonNegInt(usage.outputTokens);
  const thoughtTokens = nonNegInt(usage.thoughtTokens);
  const totalTokensRaw = nonNegInt(usage.totalTokens);

  let uncachedInputTokens = 0;
  if (rawInput > 0) {
    if (cachedReadTokens > 0) {
      const exclusiveMatchesPrompt =
        promptTokens > 0 &&
        Math.abs(rawInput + cachedReadTokens + cachedWriteTokens - promptTokens) <= 1;
      const exclusiveMatchesTotal =
        totalTokensRaw > 0 &&
        Math.abs(
          rawInput + cachedReadTokens + cachedWriteTokens + outputTokens + thoughtTokens - totalTokensRaw,
        ) <= 1;

      if (exclusiveMatchesPrompt || exclusiveMatchesTotal) {
        uncachedInputTokens = rawInput;
      } else {
        const inclusivePrompt = promptTokens > 0 && rawInput >= cachedReadTokens && rawInput >= promptTokens;
        const exceedsTotal =
          totalTokensRaw > 0 && rawInput >= cachedReadTokens && rawInput + cachedReadTokens > totalTokensRaw;
        const exceedsUsed =
          totalTokensRaw === 0 &&
          promptTokens === 0 &&
          usedTokens > 0 &&
          rawInput >= cachedReadTokens &&
          rawInput + cachedReadTokens > usedTokens;

        uncachedInputTokens =
          inclusivePrompt || exceedsTotal || exceedsUsed
            ? Math.max(0, rawInput - cachedReadTokens)
            : rawInput;
      }
    } else {
      uncachedInputTokens = rawInput;
    }
  } else if (promptTokens > 0) {
    uncachedInputTokens = Math.max(0, promptTokens - cachedReadTokens - cachedWriteTokens);
  }

  const hasTokenAccounting =
    uncachedInputTokens > 0 ||
    cachedReadTokens > 0 ||
    cachedWriteTokens > 0 ||
    outputTokens > 0 ||
    thoughtTokens > 0;

  const additiveThoughtTokens = thoughtTokens;
  const netTokens = uncachedInputTokens + cachedWriteTokens + outputTokens + additiveThoughtTokens;
  const totalPromptTokens = uncachedInputTokens + cachedReadTokens + cachedWriteTokens;
  const totalTokens = totalPromptTokens + outputTokens + additiveThoughtTokens;

  const costUsd =
    typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd) && usage.costUsd > 0
      ? usage.costUsd
      : null;
  const currency =
    costUsd !== null && typeof usage.currency === "string" && usage.currency.trim().length > 0
      ? usage.currency.trim().toUpperCase()
      : costUsd !== null
        ? "USD"
        : null;

  const accounting: "turn_cumulative" | "snapshot" =
    agentId && LEGACY_SNAPSHOT_AGENT_IDS.has(agentId) ? "snapshot" : "turn_cumulative";

  return {
    uncachedInputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    outputTokens,
    thoughtTokens,
    additiveThoughtTokens,
    netTokens,
    totalPromptTokens,
    totalTokens,
    stepCount: 0,
    accounting,
    hasTokenAccounting,
    contextRatio,
    costUsd,
    currency,
  };
}

export interface AggregatedTurnUsage {
  summary: ObservabilityTokenSummary;
  tools: ObservabilityToolSummary;
  byAgent: Map<string, ObservabilityAgentTokenStat>;
}

export interface AggregateTurnUsageOptions {
  /** Number of trailing local calendar days to include in `summary.daily` (default 14). */
  dailyDays?: number;
}

interface AgentAccumulator {
  turnsWithUsage: number;
  uncachedInputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  netTokens: number;
  totalPromptTokens: number;
  totalTokens: number;
  stepCount: number;
  contextPeakRatio: number | null;
  costUsd: number;
  hasCost: boolean;
  hasCumulativeTurn: boolean;
  hasSnapshotTurn: boolean;
}

interface DailyAccumulator {
  day: string;
  turns: number;
  uncachedInputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  additiveThoughtTokens: number;
  netTokens: number;
  totalTokens: number;
  costUsd: number;
  hasCost: boolean;
}

interface ToolAccumulator {
  name: string;
  kind: string;
  calls: number;
  failures: number;
  outputChars: number;
}

export function aggregateTurnUsage(
  samples: readonly TurnUsageSample[],
  windowStartMs: number,
  windowEndMs: number,
  options: AggregateTurnUsageOptions = {},
): AggregatedTurnUsage {
  const dailyDays = options.dailyDays ?? 14;
  const dayKeys = buildDayKeys(windowEndMs, dailyDays);
  const dailyMap = new Map<string, DailyAccumulator>(
    dayKeys.map((day) => [
      day,
      {
        day,
        turns: 0,
        uncachedInputTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        outputTokens: 0,
        thoughtTokens: 0,
        additiveThoughtTokens: 0,
        netTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        hasCost: false,
      },
    ]),
  );

  if (samples.length === 0) {
    return {
      summary: {
        ...EMPTY_OBSERVABILITY_TOKEN_SUMMARY,
        snapshotOnlyAgents: [],
        daily: dayKeys.map((day) => ({
          day,
          turns: 0,
          uncachedInputTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          outputTokens: 0,
          thoughtTokens: 0,
          additiveThoughtTokens: 0,
          netTokens: 0,
          totalTokens: 0,
          estimatedCostUsd: null,
        })),
      },
      tools: { ...EMPTY_OBSERVABILITY_TOOL_SUMMARY, topTools: [] },
      byAgent: new Map(),
    };
  }

  const seenEntryIds = new Set<number>();
  let turnsWithUsage = 0;
  let uncachedInputTokens = 0;
  let cachedReadTokens = 0;
  let cachedWriteTokens = 0;
  let outputTokens = 0;
  let thoughtTokens = 0;
  let additiveThoughtTokens = 0;
  let netTokens = 0;
  let totalPromptTokens = 0;
  let totalTokens = 0;
  let stepCount = 0;
  let contextPeakRatio: number | null = null;
  let totalCostUsd = 0;
  let hasCost = false;
  let currency: string | null = null;

  // Tool activity metrics (scoped to [windowStartMs, windowEndMs]).
  let totalToolCalls = 0;
  let succeededToolCalls = 0;
  let failedToolCalls = 0;
  let settledTurnCount = 0;
  let toolTurns = 0;
  let chatOnlyTurns = 0;
  let toolTurnsWithUsage = 0;
  let chatOnlyTurnsWithUsage = 0;
  let toolTurnsNetSum = 0;
  let chatOnlyTurnsNetSum = 0;
  let toolTurnsTotalSum = 0;
  let chatOnlyTurnsTotalSum = 0;
  const toolStats = new Map<string, ToolAccumulator>();

  const latestContextByConversation = new Map<
    number,
    { timestampMs: number; entryId: number; ratio: number }
  >();
  const agents = new Map<string, AgentAccumulator>();

  for (const sample of samples) {
    if (sample.timestampMs > windowEndMs) continue;
    if (seenEntryIds.has(sample.entryId)) continue;
    seenEntryIds.add(sample.entryId);

    const agentId = sample.agentId || "unknown";
    const norm = normalizeTurnUsage(sample.usage, agentId);

    // Populate daily series across the full daily bucket range (even when active window is shorter).
    if (norm.hasTokenAccounting) {
      const dayBucket = dailyMap.get(localDayKey(sample.timestampMs));
      if (dayBucket) {
        dayBucket.turns += 1;
        dayBucket.uncachedInputTokens += norm.uncachedInputTokens;
        dayBucket.cachedReadTokens += norm.cachedReadTokens;
        dayBucket.cachedWriteTokens += norm.cachedWriteTokens;
        dayBucket.outputTokens += norm.outputTokens;
        dayBucket.thoughtTokens += norm.thoughtTokens;
        dayBucket.additiveThoughtTokens += norm.additiveThoughtTokens;
        dayBucket.netTokens += norm.netTokens;
        dayBucket.totalTokens += norm.totalTokens;
        if (norm.costUsd !== null) {
          dayBucket.costUsd += norm.costUsd;
          dayBucket.hasCost = true;
        }
      }
    }

    if (sample.timestampMs < windowStartMs) continue;

    // Tool call accounting for settled turns in the active window.
    const calls = sample.toolCalls ?? [];
    if (calls.length > 0 || norm.hasTokenAccounting) {
      settledTurnCount += 1;
      if (calls.length > 0) {
        toolTurns += 1;
        if (norm.hasTokenAccounting) {
          toolTurnsWithUsage += 1;
          toolTurnsNetSum += norm.netTokens;
          toolTurnsTotalSum += norm.totalTokens;
        }
        for (const call of calls) {
          totalToolCalls += 1;
          const isFailed = call.status === "failed" || call.status === "error";
          if (isFailed) failedToolCalls += 1;
          else succeededToolCalls += 1;

          const name = (call.name || call.kind || "tool").trim() || "tool";
          const kind = (call.kind || "other").trim() || "other";
          const key = `${kind}:${name}`;
          const prev = toolStats.get(key) ?? {
            name,
            kind,
            calls: 0,
            failures: 0,
            outputChars: 0,
          };
          prev.calls += 1;
          if (isFailed) prev.failures += 1;
          prev.outputChars += nonNegInt(call.outputChars);
          toolStats.set(key, prev);
        }
      } else {
        chatOnlyTurns += 1;
        if (norm.hasTokenAccounting) {
          chatOnlyTurnsWithUsage += 1;
          chatOnlyTurnsNetSum += norm.netTokens;
          chatOnlyTurnsTotalSum += norm.totalTokens;
        }
      }
    }

    if (!norm.hasTokenAccounting && norm.contextRatio === null && norm.costUsd === null) {
      continue;
    }

    const acc = agents.get(agentId) ?? {
      turnsWithUsage: 0,
      uncachedInputTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      netTokens: 0,
      totalPromptTokens: 0,
      totalTokens: 0,
      stepCount: 0,
      contextPeakRatio: null,
      costUsd: 0,
      hasCost: false,
      hasCumulativeTurn: false,
      hasSnapshotTurn: false,
    };

    if (norm.hasTokenAccounting) {
      turnsWithUsage += 1;
      uncachedInputTokens += norm.uncachedInputTokens;
      cachedReadTokens += norm.cachedReadTokens;
      cachedWriteTokens += norm.cachedWriteTokens;
      outputTokens += norm.outputTokens;
      thoughtTokens += norm.thoughtTokens;
      additiveThoughtTokens += norm.additiveThoughtTokens;
      netTokens += norm.netTokens;
      totalPromptTokens += norm.totalPromptTokens;
      totalTokens += norm.totalTokens;
      stepCount += norm.stepCount;

      acc.turnsWithUsage += 1;
      acc.uncachedInputTokens += norm.uncachedInputTokens;
      acc.cachedReadTokens += norm.cachedReadTokens;
      acc.cachedWriteTokens += norm.cachedWriteTokens;
      acc.outputTokens += norm.outputTokens;
      acc.thoughtTokens += norm.thoughtTokens;
      acc.netTokens += norm.netTokens;
      acc.totalPromptTokens += norm.totalPromptTokens;
      acc.totalTokens += norm.totalTokens;
      acc.stepCount += norm.stepCount;
      if (norm.accounting === "snapshot") {
        acc.hasSnapshotTurn = true;
      } else {
        acc.hasCumulativeTurn = true;
      }
    }

    if (norm.contextRatio !== null) {
      contextPeakRatio =
        contextPeakRatio === null ? norm.contextRatio : Math.max(contextPeakRatio, norm.contextRatio);
      acc.contextPeakRatio =
        acc.contextPeakRatio === null
          ? norm.contextRatio
          : Math.max(acc.contextPeakRatio, norm.contextRatio);

      const prev = latestContextByConversation.get(sample.conversationId);
      if (
        !prev ||
        sample.timestampMs > prev.timestampMs ||
        (sample.timestampMs === prev.timestampMs && sample.entryId > prev.entryId)
      ) {
        latestContextByConversation.set(sample.conversationId, {
          timestampMs: sample.timestampMs,
          entryId: sample.entryId,
          ratio: norm.contextRatio,
        });
      }
    }

    if (norm.costUsd !== null) {
      totalCostUsd += norm.costUsd;
      hasCost = true;
      currency ??= norm.currency;
      acc.costUsd += norm.costUsd;
      acc.hasCost = true;
    }

    agents.set(agentId, acc);
  }

  let contextAvgRatio: number | null = null;
  if (latestContextByConversation.size > 0) {
    let ratioSum = 0;
    for (const item of latestContextByConversation.values()) {
      ratioSum += item.ratio;
    }
    contextAvgRatio = ratioSum / latestContextByConversation.size;
  }

  const snapshotAgents: string[] = [];
  const byAgent = new Map<string, ObservabilityAgentTokenStat>();
  for (const [agentId, acc] of agents.entries()) {
    const snapshotOnly = acc.hasSnapshotTurn && !acc.hasCumulativeTurn;
    if (snapshotOnly) snapshotAgents.push(agentId);
    byAgent.set(agentId, {
      turnsWithUsage: acc.turnsWithUsage,
      uncachedInputTokens: acc.uncachedInputTokens,
      cachedReadTokens: acc.cachedReadTokens,
      cachedWriteTokens: acc.cachedWriteTokens,
      outputTokens: acc.outputTokens,
      thoughtTokens: acc.thoughtTokens,
      netTokens: acc.netTokens,
      totalTokens: acc.totalTokens,
      stepCount: acc.stepCount,
      cacheHitRate:
        acc.totalPromptTokens > 0 ? acc.cachedReadTokens / acc.totalPromptTokens : null,
      contextPeakRatio: acc.contextPeakRatio,
      estimatedCostUsd: acc.hasCost ? Number(acc.costUsd.toFixed(6)) : null,
      snapshotOnly,
    });
  }

  const daily: ObservabilityDailyTokenPoint[] = dayKeys.map((day) => {
    const b = dailyMap.get(day)!;
    return {
      day: b.day,
      turns: b.turns,
      uncachedInputTokens: b.uncachedInputTokens,
      cachedReadTokens: b.cachedReadTokens,
      cachedWriteTokens: b.cachedWriteTokens,
      outputTokens: b.outputTokens,
      thoughtTokens: b.thoughtTokens,
      additiveThoughtTokens: b.additiveThoughtTokens,
      netTokens: b.netTokens,
      totalTokens: b.totalTokens,
      estimatedCostUsd: b.hasCost ? Number(b.costUsd.toFixed(6)) : null,
    };
  });

  const topTools: ObservabilityToolStat[] = [...toolStats.values()]
    .sort((a, b) => b.calls - a.calls || b.outputChars - a.outputChars)
    .slice(0, 8);

  const tools: ObservabilityToolSummary = {
    totalCalls: totalToolCalls,
    succeededCalls: succeededToolCalls,
    failedCalls: failedToolCalls,
    avgCallsPerTurn: settledTurnCount > 0 ? Number((totalToolCalls / settledTurnCount).toFixed(2)) : 0,
    toolTurns,
    chatOnlyTurns,
    toolTurnsAvgNetTokens:
      toolTurnsWithUsage > 0 ? Math.round(toolTurnsNetSum / toolTurnsWithUsage) : null,
    chatOnlyTurnsAvgNetTokens:
      chatOnlyTurnsWithUsage > 0 ? Math.round(chatOnlyTurnsNetSum / chatOnlyTurnsWithUsage) : null,
    toolTurnsAvgTotalTokens:
      toolTurnsWithUsage > 0 ? Math.round(toolTurnsTotalSum / toolTurnsWithUsage) : null,
    chatOnlyTurnsAvgTotalTokens:
      chatOnlyTurnsWithUsage > 0 ? Math.round(chatOnlyTurnsTotalSum / chatOnlyTurnsWithUsage) : null,
    topTools,
  };

  return {
    summary: {
      turnsWithUsage,
      uncachedInputTokens,
      cachedReadTokens,
      cachedWriteTokens,
      outputTokens,
      thoughtTokens,
      additiveThoughtTokens,
      netTokens,
      totalPromptTokens,
      totalTokens,
      stepCount,
      cacheHitRate: totalPromptTokens > 0 ? cachedReadTokens / totalPromptTokens : null,
      contextPeakRatio,
      contextAvgRatio,
      contextSessions: latestContextByConversation.size,
      estimatedCostUsd: hasCost ? Number(totalCostUsd.toFixed(6)) : null,
      currency: hasCost ? (currency ?? "USD") : null,
      snapshotOnlyAgents: snapshotAgents.sort(),
      daily,
    },
    tools,
    byAgent,
  };
}
