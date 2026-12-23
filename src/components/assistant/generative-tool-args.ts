/**
 * Pure (React-free) argument extraction, payload normalization, error decoding,
 * and interleaved placeholder helpers for AutumnFlow Generative UI tool calls.
 */
import JSON5 from "json5";
import type { AccentColor, DiagramType } from "./EditorialDiagramCard";
import {
  appendGenerativeToolPlaceholder,
  hasGenerativeToolPlaceholder,
  makeGenerativeToolPlaceholder,
  splitInterleavedGenerativeContent,
  stripGenerativeToolPlaceholders,
  type AcpGenerativeTool,
  type InterleavedContentSegment,
  type InterleavedTextSegment,
  type InterleavedToolSegment,
} from "./generative-placeholders";

export {
  appendGenerativeToolPlaceholder,
  hasGenerativeToolPlaceholder,
  makeGenerativeToolPlaceholder,
  splitInterleavedGenerativeContent,
  stripGenerativeToolPlaceholders,
  type AcpGenerativeTool,
  type InterleavedContentSegment,
  type InterleavedTextSegment,
  type InterleavedToolSegment,
};

export type JsonRecord = Record<string, unknown>;

/** 生成式工具参数来自模型输出，先收窄成对象再按键读取。 */
export function asRecord(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

export function readText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function readFirstText(...values: unknown[]): string | undefined {
  for (const value of values) {
    const text = readText(value);
    if (text) return text;
  }
  return undefined;
}

export function readBoolean(value: unknown): boolean {
  return value === true;
}

export function pickArray(...values: unknown[]): unknown[] {
  for (const value of values) {
    if (Array.isArray(value)) return value;
  }
  return [];
}

export interface NormalizedOption {
  id: string;
  label: string;
  description?: string;
  badge?: string;
  recommended?: boolean;
}

export function normalizeDecisionOptions(raw: unknown[]): NormalizedOption[] {
  const options: NormalizedOption[] = [];
  raw.forEach((opt, idx) => {
    if (!opt) return;
    if (typeof opt === "string") {
      options.push({ id: `opt-${idx + 1}`, label: opt });
      return;
    }
    const rec = asRecord(opt);
    if (!rec) return;
    const id = String(rec.id ?? rec.key ?? rec.value ?? `opt-${idx + 1}`);
    options.push({
      id,
      label: String(rec.label ?? rec.title ?? rec.name ?? rec.text ?? id),
      description: readFirstText(rec.description, rec.desc, rec.detail, rec.summary),
      badge: readFirstText(rec.badge, rec.tag),
      recommended:
        readBoolean(rec.recommended) ||
        readBoolean(rec.isRecommended) ||
        readBoolean(rec.is_recommended),
    });
  });
  return options;
}

export interface NormalizedChecklistItem {
  description?: string;
  id: string;
  label: string;
  checked?: boolean;
}

export function normalizeChecklistItems(raw: unknown[]): NormalizedChecklistItem[] {
  const items: NormalizedChecklistItem[] = [];
  raw.forEach((it, idx) => {
    if (!it) return;
    if (typeof it === "string") {
      items.push({ id: `item-${idx + 1}`, label: it, checked: false });
      return;
    }
    const rec = asRecord(it);
    if (!rec) return;
    const id = String(rec.id ?? rec.key ?? `item-${idx + 1}`);
    items.push({
      id,
      label: String(rec.title ?? rec.label ?? rec.name ?? rec.text ?? id),
      description: readFirstText(rec.description, rec.detail),
      checked: readBoolean(rec.checked) || readBoolean(rec.completed) || readBoolean(rec.done),
    });
  });
  return items;
}

export interface NormalizedMetric {
  label: string;
  value: string;
  unit?: string;
  progress?: number;
  change?: string;
}

export function normalizeMetrics(raw: unknown[]): NormalizedMetric[] {
  const metrics: NormalizedMetric[] = [];
  raw.forEach((m, idx) => {
    const rec = asRecord(m);
    if (!rec) return;
    metrics.push({
      label: String(rec.label ?? rec.name ?? rec.title ?? `指标 ${idx + 1}`),
      value: String(rec.value ?? rec.val ?? "--"),
      unit: rec.unit == null ? undefined : String(rec.unit),
      progress:
        typeof rec.progress === "number" && Number.isFinite(rec.progress)
          ? rec.progress
          : undefined,
      change: readFirstText(rec.change, rec.delta),
    });
  });
  return metrics;
}

export type NormalizedField = {
  id: string;
  label: string;
  type?: string;
  placeholder?: string;
  options?: string[];
  defaultValue?: unknown;
  required?: boolean;
};

export function normalizeFields(raw: unknown[]): NormalizedField[] {
  const fields: NormalizedField[] = [];
  raw.forEach((f, idx) => {
    if (!f) return;
    if (typeof f === "string") {
      fields.push({ id: `field-${idx + 1}`, label: f, type: "text" });
      return;
    }
    const rec = asRecord(f);
    if (!rec) return;
    const id = String(rec.id ?? rec.name ?? rec.key ?? `field-${idx + 1}`);
    fields.push({
      id,
      label: String(rec.label ?? rec.title ?? rec.name ?? id),
      type: readFirstText(rec.type) ?? "text",
      placeholder: readText(rec.placeholder),
      options: Array.isArray(rec.options) ? rec.options.map(String) : undefined,
      defaultValue: rec.defaultValue ?? rec.default,
      required: readBoolean(rec.required),
    });
  });
  return fields;
}

export function asTheme(value: unknown): "light" | "dark" | "system" {
  return value === "light" || value === "dark" || value === "system" ? value : "system";
}

const ACCENTS = ["emerald", "blue", "indigo", "violet", "amber", "rose", "cyan"] as const;

export function asAccent(value: unknown): AccentColor {
  return typeof value === "string" && (ACCENTS as readonly string[]).includes(value)
    ? (value as AccentColor)
    : "emerald";
}

/**
 * 推断图表类型：当模型省略 `diagramType` 或传了未识别值时，从 `data` 的字段结构推断，
 * 避免“一律 architecture”把流程图画错。兜底仍是 architecture（保持旧行为）。
 * 优先级：mindmap → timeline → quadrant → sequence → architecture → flowchart。
 */
export function inferDiagramType(args: Record<string, unknown> | null | undefined): DiagramType {
  const t = String(args?.diagramType ?? "").toLowerCase().trim();
  if (
    t === "mindmap" ||
    t === "architecture" ||
    t === "sequence" ||
    t === "flowchart" ||
    t === "quadrant" ||
    t === "timeline"
  ) {
    return t;
  }
  const d = asRecord(args?.data) ?? args ?? {};
  if (d.root || d.tree) return "mindmap";
  if (Array.isArray(d.milestones)) return "timeline";
  if (d.xAxis || d.yAxis) return "quadrant";
  if (Array.isArray(d.participants) || Array.isArray(d.messages)) return "sequence";
  if (Array.isArray(d.layers)) return "architecture";
  if (Array.isArray(d.steps) || Array.isArray(d.nodes)) return "flowchart";
  return "architecture";
}

/**
 * 安全解析 JSON 或 JS 对象字面量（例如 { title: "OAuth2", ... }）
 */
export function safeEvalObject(str: unknown): JsonRecord | null {
  if (!str) return null;
  if (typeof str === "object") {
    return Array.isArray(str) ? null : (str as JsonRecord);
  }
  if (typeof str !== "string") return null;

  const trimmed = str.trim();
  if (!trimmed) return null;

  try {
    return asRecord(JSON5.parse(trimmed)) ?? null;
  } catch {
    return null;
  }
}

export function cardKind(args: JsonRecord) {
  const explicit = readFirstText(args.cardType, args.kind)?.trim().toLowerCase();
  if (explicit && ["decision", "checklist", "metrics", "form"].includes(explicit)) return explicit;
  const data = safeEvalObject(args.data) ?? args;
  if (data.fields) return "form";
  if (data.metrics) return "metrics";
  if (data.options || data.choices || Array.isArray(args.data)) return "decision";
  if (data.items || data.tasks || data.checklist) return "checklist";
  return undefined;
}

/** Codex wraps MCP inputs under arguments and outputs under result. */
export function unwrapInput(input: JsonRecord): JsonRecord {
  return safeEvalObject(input.arguments ?? input.Arguments) ?? input;
}

/**
 * 健壮提取生成式工具的入参与数据：
 * 依次扫描 rawInput、input、args、parameters、rawOutput.data、content 与 title 调用表达式
 */
export function extractToolArgs(tool: unknown): JsonRecord {
  const root = asRecord(tool);
  if (!root) return {};

  const result: JsonRecord = Object.create(null);

  // 1. 扫描 OpenCode / MCP output metadata（OpenCode 执行 sandbox 返回的标准结构）
  const rawOutput = asRecord(root.rawOutput);
  const metadata = rawOutput ? asRecord(rawOutput.metadata) : undefined;
  const firstCall = Array.isArray(metadata?.toolCalls) ? asRecord(metadata.toolCalls[0]) : undefined;
  const metaInput = asRecord(firstCall?.input);
  if (metaInput) Object.assign(result, metaInput);
  const metaData = asRecord(firstCall?.data);
  if (metaData) Object.assign(result, metaData);

  // 2. 扫描入参字段（rawInput / input / args / arguments / parameters / params）
  const candidateInputs = [
    root.rawInput,
    root.input,
    root.args,
    root.arguments,
    root.parameters,
    root.params,
  ];
  for (const c of candidateInputs) {
    const parsed = safeEvalObject(c);
    if (parsed) {
      // agy exposes MCP calls through call_mcp_tool({ServerName, ToolName, Arguments}).
      // Arguments contains the presentation payload, not the outer routing object.
      const args = unwrapInput(parsed);
      for (const [k, v] of Object.entries(args)) {
        if (result[k] === undefined) result[k] = v;
      }
      break;
    }
  }

  // 3. 扫描出参字段（MCP Server 返回的 data: { title, diagramType, data... }）
  const candidateOutputs = [root.rawOutput, root.output, root.result, root.data];
  for (const o of candidateOutputs) {
    const envelope = safeEvalObject(o);
    const rec = safeEvalObject(envelope?.result) ?? envelope;
    if (rec) {
      const structured = safeEvalObject(rec.structuredContent ?? rec.structured_content);
      const recData = asRecord(rec.data);
      if (structured) {
        Object.assign(result, structured);
      } else if (recData && !rec.cardType && !rec.diagramType && !rec.kind) {
        Object.assign(result, recData);
      } else if (!rec.metadata && rec.type !== "mcpToolCall") {
        Object.assign(result, rec);
      }
      break;
    }
  }

  // 4. 扫描 ACP content 数组
  if (Array.isArray(root.content)) {
    for (const rawChunk of root.content) {
      const chunk = asRecord(rawChunk);
      if (chunk?.type === "text" && typeof chunk.text === "string") {
        const parsed = safeEvalObject(chunk.text);
        if (parsed) Object.assign(result, parsed);
      } else {
        const chunkData = asRecord(chunk?.data);
        if (chunkData) Object.assign(result, chunkData);
      }
    }
  }

  // 5. 从 title、name、code、script、command 中的函数调用语句提取实参
  // 例如：await tools["studio-ui"].render_editorial_diagram({ title: "OAuth2", ... })
  const rawInput = asRecord(root.rawInput);
  const callStrings = [
    root.title,
    root.name,
    rawInput?.code,
    rawInput?.script,
    rawInput?.command,
    typeof root.rawInput === "string" ? root.rawInput : undefined,
  ];
  for (const strCandidate of callStrings) {
    if (typeof strCandidate === "string" && strCandidate.includes("(")) {
      const startIdx = strCandidate.indexOf("(");
      const endIdx = strCandidate.lastIndexOf(")");
      if (startIdx !== -1 && endIdx > startIdx) {
        const callArgsStr = strCandidate.slice(startIdx + 1, endIdx).trim();
        const parsed = safeEvalObject(callArgsStr);
        if (parsed) {
          // 不覆盖已有字段，作为初始补全
          for (const [k, v] of Object.entries(parsed)) {
            if (result[k] === undefined) {
              result[k] = v;
            }
          }
        }
      }
    }
  }

  return result;
}

export function parseToolArgs(rawInput: unknown): JsonRecord {
  return extractToolArgs({ rawInput });
}

/**
 * Resolve the richest candidate payload for `present_gen_ui` / `patch_gen_ui`.
 * Recovers historical v0.3.9 persisted `present_gen_ui` tool outputs where
 * `rawOutput.structuredContent` was truncated at 8,000 chars while `rawInput`
 * preserved the complete original spec.
 */
export function resolveGenUiCandidate(
  normName: "present_gen_ui" | "patch_gen_ui",
  tool: AcpGenerativeTool,
  args: JsonRecord,
): JsonRecord {
  const rawOutEnvelope = safeEvalObject(tool.rawOutput);
  const rawOut = safeEvalObject(rawOutEnvelope?.result) ?? rawOutEnvelope;
  const structured = safeEvalObject(rawOut?.structuredContent ?? rawOut?.structured_content) ?? rawOut;
  const rawInParsed = safeEvalObject(tool.rawInput);
  const rawInputArgs = rawInParsed ? unwrapInput(rawInParsed) : null;

  const hasStructuredSpec = Boolean(
    structured && (structured.spec !== undefined || structured.elements !== undefined),
  );
  const hasRawInputSpec = Boolean(
    rawInputArgs && (rawInputArgs.spec !== undefined || rawInputArgs.elements !== undefined),
  );

  let candidate: JsonRecord = hasStructuredSpec ? structured! : args;
  if (normName === "present_gen_ui" && hasStructuredSpec && hasRawInputSpec) {
    const outSpecRaw = structured!.spec !== undefined ? structured!.spec : structured!;
    const inSpecRaw = rawInputArgs!.spec !== undefined ? rawInputArgs!.spec : rawInputArgs!;
    const outLen =
      typeof outSpecRaw === "string" ? outSpecRaw.length : JSON.stringify(outSpecRaw).length;
    const inLen =
      typeof inSpecRaw === "string" ? inSpecRaw.length : JSON.stringify(inSpecRaw).length;
    if (inLen > outLen) {
      candidate = {
        ...structured!,
        spec: inSpecRaw,
      };
    }
  }
  return candidate;
}

export function hasDiagramContent(type: DiagramType, data: JsonRecord): boolean {
  if (type === "mindmap") return Boolean(data.root || data.tree);
  const keys: Record<Exclude<DiagramType, "mindmap">, string[]> = {
    architecture: ["layers"],
    sequence: ["messages", "steps"],
    flowchart: ["steps", "nodes"],
    quadrant: ["items"],
    timeline: ["milestones"],
  };
  return keys[type].some((key) => {
    const value = data[key];
    return Array.isArray(value) && value.length > 0;
  });
}

export function extractToolErrorDetail(tool: AcpGenerativeTool): string {
  const pick = (val: unknown): string => {
    if (typeof val === "string") return val.trim();
    if (val && typeof val === "object" && !Array.isArray(val)) {
      const rec = val as Record<string, unknown>;
      if (typeof rec.message === "string" && rec.message.trim()) return rec.message.trim();
      if (typeof rec.error === "string" && rec.error.trim()) return rec.error.trim();
      if (rec.error && typeof rec.error === "object" && !Array.isArray(rec.error)) {
        const nested = (rec.error as Record<string, unknown>).message;
        if (typeof nested === "string" && nested.trim()) return nested.trim();
      }
    }
    return "";
  };
  return pick(tool.rawError) || pick(tool.rawOutput);
}
