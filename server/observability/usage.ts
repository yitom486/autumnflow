/**
 * True-accounting token and context-watermark aggregation for the operations dashboard.
 *
 * Key accounting invariants:
 * - `usedTokens` is a context-window occupancy watermark (snapshot) and is NEVER summed
 *   across turns; it only feeds per-conversation peak/average occupancy metrics.
 * - `uncachedInputTokens`, `cachedReadTokens`, `cachedWriteTokens`, `outputTokens`, and
 *   `thoughtTokens` are separated cleanly so cache-read hits (often 90%+ of prompt volume)
 *   are never conflated with net new tokens (`uncachedInput + cachedWrite + output + thought`).
 * - Handles both exclusive `inputTokens` (e.g. Codex/OpenCode where `inputTokens` excludes
 *   `cachedReadTokens`) and inclusive `inputTokens` (where `inputTokens` includes cached reads).
 * - Deduplicates by durable `entryId` so forked conversations never double-count ancestor turns.
 * - Strict privacy boundary: consumes only numeric usage counters and metadata IDs.
 */
import type { DurableUsage } from "../../shared/durable-types";
import {
  EMPTY_OBSERVABILITY_TOKEN_SUMMARY,
  type ObservabilityAgentTokenStat,
  type ObservabilityTokenSummary,
} from "../../shared/observability";

export interface TurnUsageSample {
  /** Monotonic durable entry id used to deduplicate forked ancestry. */
  entryId: number;
  conversationId: number;
  agentId: string;
  timestampMs: number;
  usage: DurableUsage;
}

export interface NormalizedTurnUsage {
  uncachedInputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  netTokens: number;
  totalPromptTokens: number;
  hasTokenAccounting: boolean;
  contextRatio: number | null;
  costUsd: number | null;
  currency: string | null;
}

/** Agents whose ACP usage currently reflects a single-step snapshot instead of full multi-step turn totals. */
const SNAPSHOT_ONLY_AGENT_IDS = new Set(["codex"]);

function nonNegInt(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

export function normalizeTurnUsage(usage: DurableUsage): NormalizedTurnUsage {
  const cachedReadTokens = nonNegInt(usage.cachedReadTokens);
  const cachedWriteTokens = nonNegInt(usage.cachedWriteTokens);
  const rawInput = nonNegInt(usage.inputTokens);
  const promptTokens = nonNegInt(usage.promptTokens);
  const outputTokens = nonNegInt(usage.outputTokens);
  const thoughtTokens = nonNegInt(usage.thoughtTokens);
  const totalTokens = nonNegInt(usage.totalTokens);
  const usedTokens = nonNegInt(usage.usedTokens);
  const maxTokens = nonNegInt(usage.maxTokens);

  let uncachedInputTokens = 0;
  if (rawInput > 0) {
    if (cachedReadTokens > 0) {
      const exclusiveMatchesPrompt =
        promptTokens > 0 &&
        Math.abs(rawInput + cachedReadTokens + cachedWriteTokens - promptTokens) <= 1;
      const exclusiveMatchesTotal =
        totalTokens > 0 &&
        Math.abs(
          rawInput + cachedReadTokens + cachedWriteTokens + outputTokens + thoughtTokens - totalTokens,
        ) <= 1;

      if (exclusiveMatchesPrompt || exclusiveMatchesTotal) {
        uncachedInputTokens = rawInput;
      } else {
        const inclusivePrompt = promptTokens > 0 && rawInput >= cachedReadTokens && rawInput >= promptTokens;
        const exceedsTotal = totalTokens > 0 && rawInput >= cachedReadTokens && rawInput + cachedReadTokens > totalTokens;
        const exceedsUsed =
          totalTokens === 0 &&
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

  const netTokens = uncachedInputTokens + cachedWriteTokens + outputTokens + thoughtTokens;
  const totalPromptTokens = uncachedInputTokens + cachedReadTokens + cachedWriteTokens;
  const contextRatio =
    usedTokens > 0 && maxTokens > 0 ? Math.min(1.5, usedTokens / maxTokens) : null;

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

  return {
    uncachedInputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    outputTokens,
    thoughtTokens,
    netTokens,
    totalPromptTokens,
    hasTokenAccounting,
    contextRatio,
    costUsd,
    currency,
  };
}

export interface AggregatedTurnUsage {
  summary: ObservabilityTokenSummary;
  byAgent: Map<string, ObservabilityAgentTokenStat>;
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
  contextPeakRatio: number | null;
  costUsd: number;
  hasCost: boolean;
}

export function aggregateTurnUsage(
  samples: readonly TurnUsageSample[],
  windowStartMs: number,
  windowEndMs: number,
): AggregatedTurnUsage {
  if (samples.length === 0) {
    return {
      summary: { ...EMPTY_OBSERVABILITY_TOKEN_SUMMARY, snapshotOnlyAgents: [] },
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
  let netTokens = 0;
  let totalPromptTokens = 0;
  let contextPeakRatio: number | null = null;
  let totalCostUsd = 0;
  let hasCost = false;
  let currency: string | null = null;

  const latestContextByConversation = new Map<
    number,
    { timestampMs: number; entryId: number; ratio: number }
  >();
  const agents = new Map<string, AgentAccumulator>();
  const snapshotAgents = new Set<string>();

  for (const sample of samples) {
    if (sample.timestampMs < windowStartMs || sample.timestampMs > windowEndMs) continue;
    if (seenEntryIds.has(sample.entryId)) continue;
    seenEntryIds.add(sample.entryId);

    const norm = normalizeTurnUsage(sample.usage);
    if (!norm.hasTokenAccounting && norm.contextRatio === null && norm.costUsd === null) {
      continue;
    }

    const agentId = sample.agentId || "unknown";
    const acc = agents.get(agentId) ?? {
      turnsWithUsage: 0,
      uncachedInputTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      netTokens: 0,
      totalPromptTokens: 0,
      contextPeakRatio: null,
      costUsd: 0,
      hasCost: false,
    };

    if (norm.hasTokenAccounting) {
      turnsWithUsage += 1;
      uncachedInputTokens += norm.uncachedInputTokens;
      cachedReadTokens += norm.cachedReadTokens;
      cachedWriteTokens += norm.cachedWriteTokens;
      outputTokens += norm.outputTokens;
      thoughtTokens += norm.thoughtTokens;
      netTokens += norm.netTokens;
      totalPromptTokens += norm.totalPromptTokens;

      acc.turnsWithUsage += 1;
      acc.uncachedInputTokens += norm.uncachedInputTokens;
      acc.cachedReadTokens += norm.cachedReadTokens;
      acc.cachedWriteTokens += norm.cachedWriteTokens;
      acc.outputTokens += norm.outputTokens;
      acc.thoughtTokens += norm.thoughtTokens;
      acc.netTokens += norm.netTokens;
      acc.totalPromptTokens += norm.totalPromptTokens;

      if (SNAPSHOT_ONLY_AGENT_IDS.has(agentId)) {
        snapshotAgents.add(agentId);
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

  const byAgent = new Map<string, ObservabilityAgentTokenStat>();
  for (const [agentId, acc] of agents.entries()) {
    byAgent.set(agentId, {
      turnsWithUsage: acc.turnsWithUsage,
      uncachedInputTokens: acc.uncachedInputTokens,
      cachedReadTokens: acc.cachedReadTokens,
      cachedWriteTokens: acc.cachedWriteTokens,
      outputTokens: acc.outputTokens,
      thoughtTokens: acc.thoughtTokens,
      netTokens: acc.netTokens,
      cacheHitRate:
        acc.totalPromptTokens > 0 ? acc.cachedReadTokens / acc.totalPromptTokens : null,
      contextPeakRatio: acc.contextPeakRatio,
      estimatedCostUsd: acc.hasCost ? Number(acc.costUsd.toFixed(6)) : null,
      snapshotOnly: SNAPSHOT_ONLY_AGENT_IDS.has(agentId),
    });
  }

  return {
    summary: {
      turnsWithUsage,
      uncachedInputTokens,
      cachedReadTokens,
      cachedWriteTokens,
      outputTokens,
      thoughtTokens,
      netTokens,
      totalPromptTokens,
      cacheHitRate: totalPromptTokens > 0 ? cachedReadTokens / totalPromptTokens : null,
      contextPeakRatio,
      contextAvgRatio,
      contextSessions: latestContextByConversation.size,
      estimatedCostUsd: hasCost ? Number(totalCostUsd.toFixed(6)) : null,
      currency: hasCost ? (currency ?? "USD") : null,
      snapshotOnlyAgents: [...snapshotAgents].sort(),
    },
    byAgent,
  };
}
