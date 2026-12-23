/**
 * Zero-dependency placeholder helpers for interleaving Generative UI tool calls
 * with assistant markdown text without pulling JSON5 or card renderers into the
 * initial bundle.
 */
import { isGenerativeTool } from "./generative-tool-matcher";

export interface AcpGenerativeTool {
  id?: string;
  status?: string;
  rawError?: unknown;
  rawOutput?: unknown;
  rawInput?: unknown;
  [key: string]: unknown;
}

export interface InterleavedTextSegment {
  type: "text";
  text: string;
}

export interface InterleavedToolSegment {
  type: "generative-tool";
  toolCallId: string;
  tool: AcpGenerativeTool;
}

export type InterleavedContentSegment = InterleavedTextSegment | InterleavedToolSegment;

const GENERATIVE_PLACEHOLDER_REGEX = /<!--acp-tool:([^>]+)-->|::acp-tool\[([^\]]+)\]::/g;

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // ignore non-strict JSON; full JSON5 extraction runs inside lazy toolkit
      }
    }
  }
  return undefined;
}

function readAliasId(tc: AcpGenerativeTool): string | undefined {
  const candidates = [tc.rawOutput, tc.output, tc.result, tc.rawInput, tc.input, tc.args];
  for (const raw of candidates) {
    const obj = asPlainObject(raw);
    if (!obj) continue;
    const nested =
      asPlainObject(obj.structuredContent) ??
      asPlainObject(obj.structured_content) ??
      asPlainObject(obj.arguments) ??
      asPlainObject(obj.Arguments) ??
      asPlainObject(obj.result) ??
      asPlainObject(obj.data) ??
      obj;
    if (nested && (typeof nested.id === "string" || typeof nested.id === "number")) {
      const id = String(nested.id).trim();
      if (id) return id;
    }
    if (typeof obj.id === "string" || typeof obj.id === "number") {
      const id = String(obj.id).trim();
      if (id) return id;
    }
  }
  return undefined;
}

export function makeGenerativeToolPlaceholder(toolCallId: string): string {
  return `<!--acp-tool:${toolCallId}-->`;
}

export function hasGenerativeToolPlaceholder(
  text: string | undefined,
  toolCallId?: string,
): boolean {
  if (!text) return false;
  if (!toolCallId) {
    return /<!--acp-tool:[^>]+-->|::acp-tool\[[^\]]+\]::/.test(text);
  }
  return (
    text.includes(`<!--acp-tool:${toolCallId}-->`) ||
    text.includes(`::acp-tool[${toolCallId}]::`)
  );
}

export function appendGenerativeToolPlaceholder(
  text: string | undefined,
  toolCallId: string,
): string {
  const base = text ?? "";
  if (!toolCallId || hasGenerativeToolPlaceholder(base, toolCallId)) return base;
  const marker = makeGenerativeToolPlaceholder(toolCallId);
  if (!base.trim()) return `${marker}\n\n`;
  const sep = base.endsWith("\n\n") ? "" : base.endsWith("\n") ? "\n" : "\n\n";
  return `${base}${sep}${marker}\n\n`;
}

export function stripGenerativeToolPlaceholders(text: string | undefined): string {
  if (!text) return "";
  return text
    .replace(/<!--acp-tool:[^>]+-->|::acp-tool\[[^\]]+\]::/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * 将正文（含内联 `<!--acp-tool:ID-->` 占位符）与生成式工具卡片按流式出现顺序拆分为交错序列。
 * - 若正文内存在占位符，卡片精确挂载在对应段落之间；
 * - 若存在未匹配占位符的生成式工具（例如历史持久化消息或直接构造的测试消息），自动保序挂载在开头，保证 100% 向后兼容。
 */
export function splitInterleavedGenerativeContent(
  text: string | undefined,
  generativeTools: AcpGenerativeTool[] | undefined,
): InterleavedContentSegment[] {
  const tools = Array.isArray(generativeTools)
    ? generativeTools.filter((tc) => isGenerativeTool(tc))
    : [];
  const rawText = text ?? "";

  if (tools.length === 0) {
    const cleaned = stripGenerativeToolPlaceholders(rawText);
    return cleaned ? [{ type: "text", text: cleaned }] : [];
  }

  const toolByKey = new Map<string, AcpGenerativeTool>();
  for (const tc of tools) {
    if (tc?.id) toolByKey.set(String(tc.id), tc);
    const aliasId = readAliasId(tc);
    if (aliasId) toolByKey.set(aliasId, tc);
  }

  const placedToolIds = new Set<string>();
  const bodySegments: InterleavedContentSegment[] = [];
  let lastIndex = 0;

  GENERATIVE_PLACEHOLDER_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = GENERATIVE_PLACEHOLDER_REGEX.exec(rawText)) !== null) {
    const before = rawText.slice(lastIndex, match.index).trim();
    if (before) {
      bodySegments.push({ type: "text", text: before });
    }
    const rawKey = (match[1] || match[2] || "").trim();
    const matchedTool = toolByKey.get(rawKey);
    if (matchedTool) {
      const canonicalId = String(matchedTool.id || rawKey);
      if (!placedToolIds.has(canonicalId)) {
        placedToolIds.add(canonicalId);
        bodySegments.push({
          type: "generative-tool",
          toolCallId: canonicalId,
          tool: matchedTool,
        });
      }
    }
    lastIndex = match.index + match[0].length;
  }

  const tail = rawText.slice(lastIndex).trim();
  if (tail) {
    bodySegments.push({ type: "text", text: tail });
  }

  const unplacedSegments: InterleavedToolSegment[] = [];
  for (const tc of tools) {
    const canonicalId = String(tc?.id || "");
    if (!placedToolIds.has(canonicalId)) {
      placedToolIds.add(canonicalId);
      unplacedSegments.push({
        type: "generative-tool",
        toolCallId: canonicalId,
        tool: tc,
      });
    }
  }

  return [...unplacedSegments, ...bodySegments];
}
