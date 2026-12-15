// @vitest-environment node

import { describe, expect, it } from "vitest";
import {
  aggregateTurnUsage,
  normalizeTurnUsage,
  type TurnUsageSample,
} from "../../server/observability/usage";
import { AutumnFlowDurableKernel } from "../../server/durable/kernel";
import type { DurableUsage } from "../../shared/durable-types";

function makeUsage(overrides: Partial<DurableUsage> = {}): DurableUsage {
  return {
    usedTokens: null,
    maxTokens: null,
    inputTokens: null,
    outputTokens: null,
    cachedReadTokens: null,
    cachedWriteTokens: null,
    costUsd: null,
    currency: null,
    ...overrides,
  };
}

describe("observability token usage accounting", () => {
  it("normalizes exclusive Codex and OpenCode usage without double counting", () => {
    const codex = normalizeTurnUsage(
      makeUsage({
        usedTokens: 84_334,
        maxTokens: 258_400,
        promptTokens: 81_210,
        inputTokens: 457,
        outputTokens: 312,
        cachedReadTokens: 80_753,
      }),
    );
    expect(codex.uncachedInputTokens).toBe(457);
    expect(codex.cachedReadTokens).toBe(80_753);
    expect(codex.netTokens).toBe(769);
    expect(codex.totalPromptTokens).toBe(81_210);
    expect(codex.contextRatio).toBeCloseTo(84_334 / 258_400);

    const opencode = normalizeTurnUsage(
      makeUsage({
        usedTokens: 838_398,
        maxTokens: 1_000_000,
        inputTokens: 48_343,
        cachedReadTokens: 13_785_088,
        outputTokens: 4_243,
        thoughtTokens: 17_944,
        totalTokens: 13_855_618,
      }),
    );
    expect(opencode.uncachedInputTokens).toBe(48_343);
    expect(opencode.cachedReadTokens).toBe(13_785_088);
    expect(opencode.outputTokens).toBe(4_243);
    expect(opencode.thoughtTokens).toBe(17_944);
    expect(opencode.netTokens).toBe(48_343 + 4_243 + 17_944);
    expect(opencode.contextRatio).toBeCloseTo(0.838398);
  });

  it("subtracts cachedReadTokens when a provider reports inclusive inputTokens", () => {
    const inclusive = normalizeTurnUsage(
      makeUsage({
        inputTokens: 100_000,
        cachedReadTokens: 92_000,
        outputTokens: 1_500,
        totalTokens: 101_500,
      }),
    );
    expect(inclusive.uncachedInputTokens).toBe(8_000);
    expect(inclusive.cachedReadTokens).toBe(92_000);
    expect(inclusive.netTokens).toBe(9_500);
    expect(inclusive.totalPromptTokens).toBe(100_000);
  });

  it("never sums usedTokens context watermarks into netTokens and tracks peak/avg per conversation", () => {
    const now = Date.UTC(2026, 11, 14, 12, 0, 0);
    const samples: TurnUsageSample[] = [
      // Turn 1 of conv 1: watermark only (no input/output breakdown)
      {
        entryId: 1,
        conversationId: 1,
        agentId: "claude",
        timestampMs: now - 120_000,
        usage: makeUsage({ usedTokens: 160_000, maxTokens: 200_000 }),
      },
      // Turn 2 of conv 1: post-compaction lower latest watermark
      {
        entryId: 2,
        conversationId: 1,
        agentId: "claude",
        timestampMs: now - 60_000,
        usage: makeUsage({
          usedTokens: 40_000,
          maxTokens: 200_000,
          inputTokens: 1_200,
          outputTokens: 300,
          cachedReadTokens: 8_800,
          cachedWriteTokens: 500,
        }),
      },
      // Duplicate entryId from a forked conversation: must be deduplicated
      {
        entryId: 2,
        conversationId: 99,
        agentId: "claude",
        timestampMs: now - 60_000,
        usage: makeUsage({
          usedTokens: 40_000,
          maxTokens: 200_000,
          inputTokens: 1_200,
          outputTokens: 300,
          cachedReadTokens: 8_800,
          cachedWriteTokens: 500,
        }),
      },
      // Conv 2: latest watermark 60%
      {
        entryId: 3,
        conversationId: 2,
        agentId: "codex",
        timestampMs: now - 30_000,
        usage: makeUsage({
          usedTokens: 60_000,
          maxTokens: 100_000,
          promptTokens: 10_000,
          inputTokens: 500,
          cachedReadTokens: 9_500,
          outputTokens: 200,
        }),
      },
      // Outside window: must be ignored
      {
        entryId: 4,
        conversationId: 3,
        agentId: "opencode",
        timestampMs: now - 10 * 60_000,
        usage: makeUsage({ inputTokens: 999_999, outputTokens: 999_999 }),
      },
    ];

    const { summary, byAgent } = aggregateTurnUsage(samples, now - 5 * 60_000, now);
    expect(summary.turnsWithUsage).toBe(2); // Turn 1 had watermark only
    expect(summary.uncachedInputTokens).toBe(1_700);
    expect(summary.cachedReadTokens).toBe(18_300);
    expect(summary.cachedWriteTokens).toBe(500);
    expect(summary.outputTokens).toBe(500);
    expect(summary.netTokens).toBe(2_700);
    // Peak across all turns was 160k / 200k = 0.8
    expect(summary.contextPeakRatio).toBeCloseTo(0.8);
    // Latest per conversation: conv 1 = 0.2, conv 2 = 0.6 -> avg = 0.4
    expect(summary.contextAvgRatio).toBeCloseTo(0.4);
    expect(summary.contextSessions).toBe(2);
    expect(summary.snapshotOnlyAgents).toEqual(["codex"]);
    expect(byAgent.get("claude")?.contextPeakRatio).toBeCloseTo(0.8);
    expect(byAgent.get("codex")?.snapshotOnly).toBe(true);
  });

  it("reads deduplicated turn usage samples from DurableKernel without double-counting forks", async () => {
    let clock = Date.UTC(2026, 11, 14, 12, 0, 0);
    const kernel = await AutumnFlowDurableKernel.open({
      dbPath: ":memory:",
      now: () => clock,
    });
    try {
      const { conversationId: parentId } = await kernel.createConversation({
        agentId: "opencode",
        cwd: "/tmp/test-repo",
        title: "Parent",
      });
      const started = await kernel.beginTurn(parentId, {
        text: "secret prompt that must never leak into usage samples",
        blocks: [{ type: "text", text: "secret prompt that must never leak into usage samples" }],
      });
      clock += 2_000;
      await kernel.settleTurn(parentId, {
        turnId: started.turnId,
        status: "done",
        finalUsage: makeUsage({
          usedTokens: 50_000,
          maxTokens: 200_000,
          inputTokens: 1_000,
          cachedReadTokens: 9_000,
          outputTokens: 500,
        }),
      });

      const windowEntries = await kernel.readEntriesWindow(parentId);
      const turnEntry = windowEntries.entries.find((e) => e.kind === "af.turn");
      expect(turnEntry).toBeDefined();

      // Fork from the settled turn; ancestor turn must NOT be counted twice
      clock += 1_000;
      const { conversationId: forkedId } = await kernel.forkConversation(parentId, {
        atEntryId: turnEntry!.id,
        title: "Forked",
      });
      clock += 1_000;
      const forkTurn = await kernel.beginTurn(forkedId, {
        text: "second secret prompt",
        blocks: [{ type: "text", text: "second secret prompt" }],
      });
      clock += 2_000;
      await kernel.settleTurn(forkedId, {
        turnId: forkTurn.turnId,
        status: "done",
        finalUsage: makeUsage({
          usedTokens: 80_000,
          maxTokens: 200_000,
          inputTokens: 2_000,
          cachedReadTokens: 18_000,
          outputTokens: 700,
        }),
      });

      const samples = await kernel.readTurnUsageSamples(clock - 60_000);
      expect(samples).toHaveLength(2);
      expect(JSON.stringify(samples)).not.toContain("secret prompt");

      const aggregated = aggregateTurnUsage(samples, clock - 60_000, clock);
      expect(aggregated.summary.turnsWithUsage).toBe(2);
      expect(aggregated.summary.uncachedInputTokens).toBe(3_000);
      expect(aggregated.summary.cachedReadTokens).toBe(27_000);
      expect(aggregated.summary.outputTokens).toBe(1_200);
      expect(aggregated.summary.netTokens).toBe(4_200);
      expect(aggregated.summary.contextPeakRatio).toBeCloseTo(0.4);
    } finally {
      await kernel.close();
    }
  });

  it("uses cumulative turnSpend without double-counting reasoningIncludedInOutput, builds daily trend, and summarizes tool calls", () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const now = new Date(2026, 11, 16, 12, 0, 0).getTime();
    const samples: TurnUsageSample[] = [
      // Yesterday: chat-only turn (should appear in daily trend, outside 24h window if 36h ago)
      {
        entryId: 10,
        conversationId: 1,
        agentId: "claude",
        timestampMs: now - 36 * 60 * 60 * 1000,
        usage: makeUsage({
          usedTokens: 20_000,
          maxTokens: 200_000,
          turnSpend: {
            uncachedInputTokens: 2_000,
            cachedReadTokens: 18_000,
            cachedWriteTokens: 500,
            outputTokens: 600,
            reasoningTokens: 0,
            reasoningIncludedInOutput: true,
            stepCount: 1,
            costUsd: 0.03,
            accounting: "turn_cumulative",
          },
        }),
        toolCalls: [],
      },
      // Today: multi-step Codex tool turn with reasoning included inside output
      {
        entryId: 11,
        conversationId: 2,
        agentId: "codex",
        timestampMs: now - 60_000,
        usage: makeUsage({
          usedTokens: 120_000,
          maxTokens: 258_400,
          turnSpend: {
            uncachedInputTokens: 15_000,
            cachedReadTokens: 1_200_000,
            cachedWriteTokens: 0,
            outputTokens: 8_000,
            reasoningTokens: 5_000,
            reasoningIncludedInOutput: true,
            stepCount: 12,
            accounting: "turn_cumulative",
          },
        }),
        toolCalls: [
          { name: "bash", kind: "execute", status: "completed", outputChars: 4200 },
          { name: "bash", kind: "execute", status: "failed", outputChars: 800 },
          { name: "read_file", kind: "read", status: "completed", outputChars: 12000 },
        ],
      },
      // Today: chat-only turn
      {
        entryId: 12,
        conversationId: 2,
        agentId: "codex",
        timestampMs: now - 30_000,
        usage: makeUsage({
          usedTokens: 125_000,
          maxTokens: 258_400,
          turnSpend: {
            uncachedInputTokens: 1_000,
            cachedReadTokens: 120_000,
            cachedWriteTokens: 0,
            outputTokens: 500,
            reasoningTokens: 200,
            reasoningIncludedInOutput: true,
            stepCount: 1,
            accounting: "turn_cumulative",
          },
        }),
        toolCalls: [],
      },
    ];

    const { summary, tools, byAgent } = aggregateTurnUsage(samples, now - dayMs, now, { dailyDays: 7 });
    // Reasoning is already inside outputTokens (8000 + 500 = 8500), so netTokens = 16000 + 8500 = 24500 (NOT +5200).
    expect(summary.uncachedInputTokens).toBe(16_000);
    expect(summary.cachedReadTokens).toBe(1_320_000);
    expect(summary.outputTokens).toBe(8_500);
    expect(summary.thoughtTokens).toBe(5_200);
    expect(summary.additiveThoughtTokens).toBe(0);
    expect(summary.netTokens).toBe(24_500);
    expect(summary.totalTokens).toBe(1_344_500);
    expect(summary.stepCount).toBe(13);
    // Cumulative Codex turns are no longer flagged as snapshot-only!
    expect(summary.snapshotOnlyAgents).toEqual([]);
    expect(byAgent.get("codex")?.snapshotOnly).toBe(false);

    // Daily trend covers 7 days and includes the 36h-old Claude turn in its calendar day bucket.
    expect(summary.daily).toHaveLength(7);
    const nonEmptyDays = summary.daily.filter((d) => d.turns > 0);
    expect(nonEmptyDays).toHaveLength(2);
    expect(nonEmptyDays.reduce((s, d) => s + d.netTokens, 0)).toBe(24_500 + 3_100);

    // Tool stats summarize calls, failures, top tools, and tool vs chat turn averages.
    expect(tools.totalCalls).toBe(3);
    expect(tools.succeededCalls).toBe(2);
    expect(tools.failedCalls).toBe(1);
    expect(tools.toolTurns).toBe(1);
    expect(tools.chatOnlyTurns).toBe(1);
    expect(tools.toolTurnsAvgNetTokens).toBe(23_000);
    expect(tools.chatOnlyTurnsAvgNetTokens).toBe(1_500);
    expect(tools.topTools[0]).toMatchObject({ name: "bash", calls: 2, failures: 1 });
  });
});
