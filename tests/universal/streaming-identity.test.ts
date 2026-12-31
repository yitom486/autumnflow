import { describe, it, expect } from "vitest";
import { convertAcpMessage, convertAcpMessages } from "@/lib/acp-assistant";
import { projectLiveMessage } from "@/lib/durable-view-adapter";
import {
  createIncrementalOpenMermaidTail,
  extractOpenMermaidTail,
} from "@/lib/streaming-markdown";
import {
  clearStreamdownCodeCache,
  createStreamdownCodePlugin,
} from "@/lib/streamdown-code-plugin";
import { mergeAssistantTurns } from "@/lib/threads";
import type { Message } from "@/lib/message-types";
import type { LiveTurnState } from "../../shared/durable-types";
import type { ThreadMessageLike } from "@assistant-ui/react";

function contentParts(content: ThreadMessageLike["content"]) {
  if (!Array.isArray(content)) throw new Error("expected content parts");
  return content;
}

/**
 * 流式渲染的身份稳定性约束。
 *
 * assistant-ui 的 external store 以「源消息对象引用」作为转换缓存键
 * （ThreadMessageConverter.cache / callbackCache 均为 WeakMap），
 * part 的渲染键则是 `${type}:${id}`，没有 id 时退化为 `${type}@${index}`。
 * 这两条一旦被无关的浅拷贝或 part 增删破坏，就会出现：
 * 整条线程每 token 重新转换 + 正文 part 键漂移 → useSmooth 清空重打（闪烁/跳跃）。
 */
describe("streaming identity stability", () => {
  const user = {
    id: "u1",
    role: "user",
    content: "你好",
    timestamp: "10:00",
  } as unknown as Message;

  const assistant = {
    id: "a1",
    role: "assistant",
    content: "第一段",
    timestamp: "10:01",
    isStreaming: true,
  } as unknown as Message;

  it("reuses the converted message for untouched sources", () => {
    const first = convertAcpMessages([user, assistant]);
    // 模拟流式分片：只有助手消息被替换成新对象
    const grown = { ...assistant, content: "第一段，第二段" } as unknown as Message;
    const second = convertAcpMessages([user, grown]);

    expect(second[0]).toBe(first[0]);
    expect(second[1]).not.toBe(first[1]);
    expect((second[1].content as Array<{ type: string; text?: string }>)[0].text).toContain("第二段");
  });

  it("keeps a stable text part id even when tool calls shift its position", () => {
    const withTool = {
      ...assistant,
      toolCalls: [{ id: "t1", title: "read a.ts", kind: "file", status: "completed" }],
    } as unknown as Message;

    const plainParts = contentParts(convertAcpMessage(assistant).content);
    const toolParts = contentParts(convertAcpMessage(withTool).content);

    const plainText = plainParts.find((p) => p.type === "text");
    const toolText = toolParts.find((p) => p.type === "text");

    expect(plainText.id).toBe("body-0");
    expect(toolText.id).toBe("body-0");
    // 位置被工具调用挤到后面，但渲染键（id）没有漂移
    expect(plainParts.indexOf(plainText)).toBe(0);
    expect(toolParts.indexOf(toolText)).toBe(1);
  });

  it("gives the reasoning part a stable id too", () => {
    const withThought = { ...assistant, thought: "想一想" } as unknown as Message;
    const parts = contentParts(convertAcpMessage(withThought).content);
    const reasoning = parts.find((p) => p.type === "reasoning");
    expect(reasoning?.id).toBe("thought");
  });

  it("mergeAssistantTurns preserves identity for untouched and no-op merges", () => {
    const base = { id: "a1", role: "assistant", content: "答", isStreaming: false } as unknown as Message;

    const kept = mergeAssistantTurns([user, base]);
    expect(kept[0]).toBe(user);
    expect(kept[1]).toBe(base);

    // 空续传（无正文/思考/工具）不应产出新对象
    const empty = { id: "a2", role: "assistant", content: "", isStreaming: false } as unknown as Message;
    const noop = mergeAssistantTurns([user, base, empty]);
    expect(noop.length).toBe(2);
    expect(noop[1]).toBe(base);

    // 真正有新内容时才产出新对象
    const more = { id: "a3", role: "assistant", content: "续", isStreaming: false } as unknown as Message;
    const grown = mergeAssistantTurns([user, base, more]);
    expect(grown[1]).not.toBe(base);
    expect(grown[1].content).toContain("续");
  });

  it("mergeAssistantTurns keeps the toolCalls array identity when the update is a no-op", () => {
    const tool = { id: "t1", title: "read", status: "completed" as const };
    const withTool = {
      id: "a4",
      role: "assistant",
      content: "答",
      toolCalls: [tool],
      isStreaming: false,
    } as unknown as Message;

    const same = {
      id: "a5",
      role: "assistant",
      content: "",
      toolCalls: [{ ...tool }],
      isStreaming: false,
    } as unknown as Message;

    const merged = mergeAssistantTurns([withTool, same]);
    expect(merged.length).toBe(1);
    expect(merged[0]).toBe(withTool);
    expect(merged[0].toolCalls).toBe(withTool.toolCalls);
  });

  it("projectLiveMessage preserves plan, images, usage, toolCalls, and thoughtTiming references across pure text deltas", () => {
    const sharedPlan: LiveTurnState["plan"] = [
      { content: "Step 1", priority: "high", status: "in_progress" },
    ];
    const sharedImages: LiveTurnState["images"] = [
      { src: "data:image/png;base64,AA", mimeType: "image/png", name: null },
    ];
    const sharedUsage: LiveTurnState["usage"] = {
      usedTokens: 1200,
      maxTokens: 128000,
      inputTokens: 1000,
      outputTokens: 200,
      totalTokens: 1200,
      thoughtTokens: null,
      cachedReadTokens: 800,
      cachedWriteTokens: null,
      promptTokens: 1000,
      costUsd: 0.01,
      currency: "USD",
    };
    const sharedThoughtTiming: LiveTurnState["thoughtTiming"] = {
      startedAt: 1000,
      completedAt: 2000,
    };
    const sharedTools: LiveTurnState["toolCalls"] = [
      {
        id: "tc-1",
        title: "Read file",
        kind: "read",
        name: "read_file",
        status: "completed",
        startedAt: 1100,
        completedAt: 1200,
        rawInput: null,
        locations: [],
        rawOutput: null,
        rawError: null,
        content: [],
        outputOverflow: null,
        exitCode: null,
        subagentId: null,
        subagentLabel: null,
      },
    ];

    const live1: LiveTurnState = {
      active: true,
      turnId: "turn-1",
      externalTurnId: null,
      submissionId: null,
      userEntryId: 1,
      status: "running",
      startedAt: 1000,
      text: "Hello",
      progressText: "",
      focusSummary: null,
      thought: "thinking...",
      thoughtTiming: sharedThoughtTiming,
      toolCalls: sharedTools,
      plan: sharedPlan,
      contentBlocks: [],
      artifacts: [],
      images: sharedImages,
      subagents: {},
      usage: sharedUsage,
      model: "gpt-test",
      mode: "code",
      statusHint: null,
      retryNotice: null,
    };
    // Simulate Chord structural sharing: only `live.text` changed
    const live2: LiveTurnState = { ...live1, text: "Hello, streaming world!" };

    const m1 = projectLiveMessage(live1);
    const m2 = projectLiveMessage(live2);
    expect(m1).not.toBeNull();
    expect(m2).not.toBeNull();
    expect(m2!.content).toBe("Hello, streaming world!");
    expect(m2!.toolCalls).toBe(m1!.toolCalls);
    expect(m2!.plan).toBe(m1!.plan);
    expect(m2!.images).toBe(m1!.images);
    expect(m2!.usage).toBe(m1!.usage);
    expect(m2!.thoughtTiming).toBe(m1!.thoughtTiming);

    const c1 = convertAcpMessage(m1!);
    const c2 = convertAcpMessage(m2!);
    const r1 = contentParts(c1.content).find((p) => p.type === "reasoning") as
      | { timing?: unknown }
      | undefined;
    const r2 = contentParts(c2.content).find((p) => p.type === "reasoning") as
      | { timing?: unknown }
      | undefined;
    expect(r2?.timing).toBe(r1?.timing);
  });

  it("createIncrementalOpenMermaidTail matches extractOpenMermaidTail on every character step and rollback", () => {
    const full = [
      "Intro paragraph.",
      "```mermaid",
      "graph TD",
      "  A --> B",
      "```",
      "Middle prose after closed diagram.",
      "```ts",
      "const mermaid = true;",
      "```",
      "```mermaid",
      "sequenceDiagram",
      "  Alice->>Bob: Hi",
      "```",
      "Final line.",
    ].join("\n");

    const incremental = createIncrementalOpenMermaidTail();
    for (let i = 0; i <= full.length; i += 1) {
      const slice = full.slice(0, i);
      expect(incremental(slice)).toBe(extractOpenMermaidTail(slice));
    }

    // Rollback (non-append) transparently resets state and stays exact
    const shorter = "```mermaid\ngraph LR\n  X --> Y";
    expect(incremental(shorter)).toBe("graph LR\n  X --> Y");
    expect(incremental("")).toBeNull();
  });

  it("streamdownCodePlugin reuses 1-slot incomplete HighlightResult reference on unchanged re-renders", async () => {
    clearStreamdownCodeCache();
    const plugin = createStreamdownCodePlugin();
    const themes = plugin.getThemes();
    const code1 = "const a = 1;\nconst b = ";

    const first = await new Promise<ReturnType<typeof plugin.highlight>>((resolve) => {
      const sync = plugin.highlight({ code: code1, language: "ts", themes, isIncomplete: true }, (res) => {
        resolve(res);
      });
      if (sync) resolve(sync);
    });
    expect(first).not.toBeNull();

    // Identical incomplete re-render returns exact same result reference synchronously
    const repeated = plugin.highlight({ code: code1, language: "ts", themes, isIncomplete: true });
    expect(repeated).toBe(first);

    // Appending intra-line characters produces updated tokens synchronously via prefix cache
    const grown = plugin.highlight({
      code: `${code1}42;`,
      language: "ts",
      themes,
      isIncomplete: true,
    });
    expect(grown).not.toBeNull();
    expect(grown).not.toBe(first);
    expect(grown!.tokens).toHaveLength(2);
  });
});
