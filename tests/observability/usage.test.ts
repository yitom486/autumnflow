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
});
