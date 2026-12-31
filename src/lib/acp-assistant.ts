import type { ThreadMessageLike } from "@assistant-ui/react";
import type { Message } from "@/lib/message-types";
import { partitionTurnContent } from "@/lib/threads";
import { preprocessMarkdown } from "@/lib/markdown-preprocess";
import { isGenerativeTool } from "@/components/assistant/generative-tool-matcher";
import { splitInterleavedGenerativeContent } from "@/components/assistant/generative-placeholders";

function toArgsRecord(value: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    out[key] = typeof entry === "string" ? entry : JSON.stringify(entry) ?? String(entry);
  }
  return out;
}

type AcpToolCallItem = NonNullable<Message["toolCalls"]>[number];
type ConvertedToolCallPart = {
  type: "tool-call";
  toolCallId: string;
  toolName: string;
  args: Record<string, string>;
  argsText: string;
  result: unknown;
  isError: boolean;
  timing?: { startedAt: number; completedAt?: number };
};

const toolCallPartCache = new WeakMap<AcpToolCallItem, ConvertedToolCallPart>();

function toToolCallPart(tc: AcpToolCallItem): ConvertedToolCallPart {
  const cached = toolCallPartCache.get(tc);
  if (cached) return cached;

  const rawName = tc.name || tc.title || "tool";
  const cleanName = rawName.replace(/^studio[-_]ui[:_./]/i, "");
  const toolName = cleanName || rawName;
  const generative = isGenerativeTool(tc);

  let stringArgs: Record<string, string>;
  let argsText: string;
  if (!generative) {
    // Regular tools are rendered by ToolActivityPanel directly from `acp.toolCalls`,
    // never from assistant-ui's tool-call part args. Avoid double JSON.stringify of
    // hundreds of large command/file payloads on every streaming delta.
    stringArgs = { kind: tc.kind ?? "", status: tc.status };
    argsText = tc.kind ? `[${tc.kind}] ${tc.title}` : tc.title;
  } else {
    let args: Record<string, unknown> = {};
    if (tc.rawInput && typeof tc.rawInput === "object") {
      args = tc.rawInput as Record<string, unknown>;
    } else if (typeof tc.rawInput === "string") {
      try {
        const parsed: unknown = JSON.parse(tc.rawInput);
        if (parsed && typeof parsed === "object") args = parsed as Record<string, unknown>;
        else args = { rawText: tc.rawInput };
      } catch {
        args = { rawText: tc.rawInput };
      }
    } else {
      args = { kind: tc.kind ?? "", status: tc.status };
    }
    stringArgs = toArgsRecord(args);
    argsText =
      typeof tc.rawInput === "string"
        ? tc.rawInput
        : tc.rawInput
          ? JSON.stringify(tc.rawInput)
          : tc.kind
            ? `[${tc.kind}] ${tc.title}`
            : tc.title;
  }

  const part: ConvertedToolCallPart = {
    type: "tool-call" as const,
    toolCallId: tc.id,
    toolName,
    args: stringArgs,
    argsText,
    // Regular tools are rendered by ToolActivityPanel directly from `acp.toolCalls`.
    // Keep their assistant-ui part result lightweight so long turns never retain duplicate
    // rawOutput/content payloads inside assistant-ui's external store cache.
    result: generative
      ? (tc.rawOutput !== undefined ? tc.rawOutput : tc.content ?? tc.status)
      : tc.status,
    isError: tc.status === "failed" || tc.status === "cancelled",
    ...(tc.startedAt ? { timing: { startedAt: tc.startedAt, ...(tc.completedAt ? { completedAt: tc.completedAt } : {}) } } : {}),
  };
  toolCallPartCache.set(tc, part);
  return part;
}

/**
 * ACP Message -> assistant-ui ThreadMessageLike.
 *
 * Mapping preserves all ACP-specific state so the custom Thread UI can
 * render it without loss:
 * - thought      -> reasoning part
 * - toolCalls[]  -> regular tool-call parts first, generative tool-call parts interleaved with text via placeholders
 * - content      -> text part(s)
 * - plan/usage/model/mode/timestamp/isStreaming -> metadata.custom
 */
export interface AcpCustomMetadata {
  plan?: Message["plan"];
  usage?: Message["usage"];
  model?: string;
  mode?: string;
  timestamp?: string;
  isStreaming?: boolean;
  statusHint?: string;
  originalRole?: Message["role"];
  startedAt?: number;
  completedAt?: number;
  thoughtTiming?: Message["thoughtTiming"];
}

export function convertAcpMessage(msg: Message): ThreadMessageLike {
  if (msg.role === "user") {
    return {
      id: msg.id,
      role: "user",
      content: [
        { type: "text", id: "body-0", text: preprocessMarkdown(msg.content || "") },
        ...(msg.images || []).filter((img) => img && typeof img.src === "string" && img.src).map((img) => ({ type: "image" as const, image: img.src })),
      ],
      metadata: {
        custom: {
          timestamp: msg.timestamp,
        } satisfies AcpCustomMetadata,
      },
    };
  }

  if (msg.role === "system") {
    return {
      id: msg.id,
      role: "system",
      content: [{ type: "text", text: msg.content || "" }],
      metadata: {
        custom: {
          timestamp: msg.timestamp,
          originalRole: "system",
        } satisfies AcpCustomMetadata,
      },
    };
  }

  // assistant
  const content: Array<
    | { type: "text"; id?: string; text: string }
    | { type: "reasoning"; id?: string; text: string; timing?: { startedAt: number; completedAt?: number } }
    | { type: "image"; image: string }
    | {
        type: "tool-call";
        toolCallId: string;
        toolName: string;
        args: Record<string, string>;
        argsText: string;
        result: unknown;
        isError: boolean;
        timing?: { startedAt: number; completedAt?: number };
      }
  > = [];

  if (msg.thought) {
    const timing = msg.thoughtTiming;
    const hasStartedAt = (
      value: Message["thoughtTiming"],
    ): value is { startedAt: number; completedAt?: number } =>
      Boolean(value && typeof value.startedAt === "number" && value.startedAt > 0);
    content.push({
      type: "reasoning",
      // 稳定 part id：assistant-ui 用 `${type}:${id}` 作为 part 的渲染/存储键。
      // 没有 id 时退化为 `${type}@${index}`，一旦前面的 part 增减（工具调用插入），
      // 正文 part 的键就会漂移，导致流式平滑状态丢失重挂。
      id: "thought",
      text: msg.thought,
      ...(hasStartedAt(timing) ? { timing } : {}),
    });
  }

  const allTools = msg.toolCalls || [];
  const regularTools = allTools.filter((tc) => !isGenerativeTool(tc));
  const generativeTools = allTools.filter((tc) => isGenerativeTool(tc));

  for (const tc of regularTools) {
    content.push(toToolCallPart(tc));
  }

  // Interleave text segments and generative UI tool calls at their inline placeholder positions.
  // 保持流式期间文本单调递增：流式生成过程中（msg.isStreaming 为 true）绝不后验切分正文与进度，
  // 否则 part.text 突然缩水会导致平滑流判定非追加并重置进度。
  let rawBodyText = msg.content || "";
  if (!msg.isStreaming) {
    const { conclusion } = partitionTurnContent(
      msg.content,
      msg.progressContent,
      allTools.length > 0
    );
    rawBodyText = conclusion || msg.content || "";
  }
  const normalizedBody = msg.isStreaming ? rawBodyText : preprocessMarkdown(rawBodyText);
  const segments = splitInterleavedGenerativeContent(normalizedBody, generativeTools);
  let hasTextPart = false;
  let textSegmentIndex = 0;
  for (const seg of segments) {
    if (seg.type === "text") {
      hasTextPart = true;
      content.push({
        type: "text",
        // 同上：正文 part 用位置稳定的 id，避免流式期间因 part 插入导致的键漂移。
        id: `body-${textSegmentIndex}`,
        text: seg.text,
      });
      textSegmentIndex += 1;
    } else {
      content.push(toToolCallPart(seg.tool as NonNullable<Message["toolCalls"]>[number]));
    }
  }
  if (!hasTextPart) {
    content.push({ type: "text", id: "body-0", text: "" });
  }

  // Agent-sent images (after text; order within a turn is text-then-images).
  for (const img of msg.images || []) {
    if (img && typeof img.src === "string" && img.src) {
      content.push({ type: "image", image: img.src });
    }
  }

  return {
    id: msg.id,
    role: "assistant",
    content,
    status: msg.isStreaming ? { type: "running" } : { type: "complete", reason: "stop" },
    metadata: {
      custom: {
        plan: msg.plan,
        usage: msg.usage,
        model: msg.model,
        mode: msg.mode,
        timestamp: msg.timestamp,
        isStreaming: msg.isStreaming,
        statusHint: msg.statusHint,
        originalRole: "assistant",
        startedAt: msg.startedAt,
        completedAt: msg.completedAt,
        thoughtTiming: msg.thoughtTiming,
      } satisfies AcpCustomMetadata,
    },
  };
}

/**
 * 逐条转换缓存（按 ACP Message 的引用身份）。
 *
 * assistant-ui 的 external store 用「源对象引用」作为转换缓存键：
 * `ThreadMessageConverter.cache` 与 `createExternalMessageConversionCache().callbackCache`
 * 都是 `WeakMap<源消息, 转换结果>`。只要某条消息的对象引用变了，即使内容一字未动，
 * 也会被重新转换成一个全新的 ThreadMessage —— 进而让该消息的全部 part 重新计算、
 * 组件树整体重渲染。
 *
 * 流式期间 `patchMessage` 只替换目标消息，其余消息引用天然稳定；这里再按引用缓存，
 * 保证「没变的消息 → 同一个 ThreadMessageLike 引用」，把每 token 的 O(整条线程) 重建
 * 收敛成 O(1)。
 */
const threadMessageCache = new WeakMap<Message, ThreadMessageLike>();

export function convertAcpMessageCached(msg: Message): ThreadMessageLike {
  const cached = threadMessageCache.get(msg);
  if (cached) return cached;
  const converted = convertAcpMessage(msg);
  threadMessageCache.set(msg, converted);
  return converted;
}

export function convertAcpMessages(messages: Message[]): ThreadMessageLike[] {
  const filtered: Message[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === "system") {
      const prev = filtered[filtered.length - 1];
      if (prev && prev.role === "system" && prev.content?.trim() === msg.content?.trim()) {
        continue; // 连续重复的系统提示直接去重折叠
      }
    }
    filtered.push(msg);
  }
  return filtered.map(convertAcpMessageCached);
}

/** Extract plain text from an assistant-ui AppendMessage (for onNew/onEdit). */
export function extractAppendText(message: {
  content: ReadonlyArray<{ type: string; text?: string }>;
}): string {
  return message.content
    .filter((p) => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text as string)
    .join("\n");
}
