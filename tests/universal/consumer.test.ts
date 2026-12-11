import { describe, it, expect } from "vitest";
import {
  pickUsageExtras,
  mergePromptUsage,
  parseModelId,
  findConfigOption,
  configCurrentValue,
  flattenConfigOptions,
} from "../../src/lib/universal-api";
import { contextUsage, promptUsage, displayedPromptUsage } from "../fixtures/usage-sample";

describe("config option & model catalog helpers", () => {
  it("parses catalog model ids and maps config roles (both id and configId)", () => {
    expect(parseModelId("gpt-5.6-luna[xhigh]")).toEqual({ model: "gpt-5.6-luna", effort: "xhigh" });
    expect(parseModelId("plain-model")).toEqual({ model: "plain-model" });
    const opts = [
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "agent", options: [] },
      { id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-5.6-luna", options: [] },
      {
        id: "reasoning_effort",
        name: "Reasoning",
        category: "thought_level",
        type: "select",
        currentValue: "xhigh",
        options: [],
      },
    ];
    expect(findConfigOption(opts, "model")?.id).toBe("model");
    expect(findConfigOption(opts, "thinking")?.id).toBe("reasoning_effort");
    expect(findConfigOption(opts, "permission")?.id).toBe("mode");
    expect(configCurrentValue(opts[0])).toBe("agent");
    expect(configCurrentValue({ id: "x", name: "x", type: "select", currentValue: { value: "v" } })).toBe("v");
    expect(configCurrentValue({ id: "arr", name: "arr", type: "select", currentValue: ["a", "b"] })).toBe('["a","b"]');

    const configIdOnly = [
      { id: "", configId: "model", name: "Model", type: "select", currentValue: "claude-sonnet-4" },
      { id: "", configId: "reasoning_effort", name: "Effort", type: "select", currentValue: "high" },
    ];
    expect(findConfigOption(configIdOnly, "model")?.configId).toBe("model");
    expect(findConfigOption(configIdOnly, "thinking")?.configId).toBe("reasoning_effort");

    // DeepSeek grouped options
    const deepSeekGroups = [
      {
        group: "deepseek-official",
        name: "DeepSeek",
        options: [
          { value: '["deepseek-official","deepseek-flash"]', name: "DeepSeek-V41-Flash" },
          { value: '["deepseek-official","deepseek-v4-pro"]', name: "DeepSeek-V4-Pro" },
        ],
      },
    ];
    const flat = flattenConfigOptions(deepSeekGroups);
    expect(flat).toHaveLength(2);
    expect(flat[0]).toEqual({
      value: '["deepseek-official","deepseek-flash"]',
      name: "DeepSeek-V41-Flash",
      group: "DeepSeek",
      description: undefined,
    });
    expect(flat[1].value).toBe('["deepseek-official","deepseek-v4-pro"]');
  });
});

describe("usage extras", () => {
  it("preserves context and session cost when merging cumulative prompt tokens", () => {
    const previous = { ...contextUsage, costScope: "session" as const };
    const merged = mergePromptUsage(previous, { usage: promptUsage });
    expect(merged).toMatchObject({ ...previous, ...displayedPromptUsage });
    expect(mergePromptUsage(merged, { usage: promptUsage })).toEqual(merged);
  });

  it("does not invent context occupation when only prompt totals are provided", () => {
    expect(mergePromptUsage(null, { usage: promptUsage })).toMatchObject({
      used: 0,
      size: 0,
      totalTokens: 8094326,
    });
  });

  it("prefers the agent-computed cache hit rate and prompt total", () => {
    const extras = pickUsageExtras({
      used: 140000,
      size: 1048576,
      _meta: {
        inputTokens: 70000,
        cachedTokens: 70000,
        promptTokens: 140000,
        cacheHitRate: 0.5,
        totalTokens: 74000,
      },
    });
    expect(extras.cacheHitRate).toBe(0.5);
    expect(extras.promptTokens).toBe(140000);
    expect(extras.cachedTokens).toBe(70000);
  });

  it("clamps a nonsense cache rate instead of rendering 1338%", () => {
    const extras = pickUsageExtras({ used: 10, size: 100, _meta: { cacheHitRate: 13.385 } });
    expect(extras.cacheHitRate).toBe(1);
  });
});
