import JSON5 from "json5";
import { lazy, Suspense } from "react";
import type { ToolCallMessagePartComponent } from "@assistant-ui/react";
import {
  DecisionCard,
  ChecklistCard,
  MetricsCard,
  PromptFormCard,
} from "./GenerativeCards";
import type { ReactArtifactCardProps } from "./ReactArtifactCard";
import { Loader } from "@/components/motion/loader";
import { Skeleton } from "@/components/ui/skeleton";
import type {
  EditorialDiagramCardProps,
  DiagramType,
  AccentColor,
} from "./EditorialDiagramCard";
import { HelpCircle, SlidersHorizontal, ListChecks, BarChart3, TriangleAlert, Sparkles } from "lucide-react";
import type { GenerativeCardAction } from "@/lib/present-result";
import {
  normalizeGenerativeToolName,
  resolveGenerativeToolName,
  isGenerativeTool,
} from "./generative-tool-matcher";

const GenUiToolCardLazy = lazy(() =>
  import("./gen-ui/GenUiCard").then((m) => ({ default: m.GenUiToolCard })),
);

export type { GenerativeCardAction };
export {
  normalizeGenerativeToolName,
  resolveGenerativeToolName,
  isGenerativeTool,
};

type JsonRecord = Record<string, unknown>;

/** 生成式工具参数来自模型输出，先收窄成对象再按键读取。 */
function asRecord(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function readText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function readFirstText(...values: unknown[]): string | undefined {
  for (const value of values) {
    const text = readText(value);
    if (text) return text;
  }
  return undefined;
}

function readBoolean(value: unknown): boolean {
  return value === true;
}

export interface AcpGenerativeTool {
  id?: string;
  status?: string;
  rawError?: unknown;
  rawOutput?: unknown;
  rawInput?: unknown;
  [key: string]: unknown;
}


function pickArray(...values: unknown[]): unknown[] {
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

function asTheme(value: unknown): "light" | "dark" | "system" {
  return value === "light" || value === "dark" || value === "system" ? value : "system";
}

const ACCENTS = ["emerald", "blue", "indigo", "violet", "amber", "rose", "cyan"] as const;
function asAccent(value: unknown): AccentColor {
  return typeof value === "string" && (ACCENTS as readonly string[]).includes(value)
    ? (value as AccentColor)
    : "emerald";
}

const LazyReactArtifactCard = lazy(() =>
  import("./ReactArtifactCard").then((module) => ({ default: module.ReactArtifactCard })),
);

function ReactArtifactCard(props: ReactArtifactCardProps) {
  return (
    <Suspense fallback={<div role="status" className="my-3 text-xs text-muted-foreground">沙箱加载中…</div>}>
      <LazyReactArtifactCard {...props} />
    </Suspense>
  );
}

const LazyEditorialDiagramCard = lazy(() =>
  import("./EditorialDiagramCard").then((module) => ({ default: module.EditorialDiagramCard })),
);

function EditorialDiagramCard(props: EditorialDiagramCardProps) {
  return (
    <Suspense fallback={<div role="status" className="my-3 text-xs text-muted-foreground">图表加载中…</div>}>
      <LazyEditorialDiagramCard {...props} />
    </Suspense>
  );
}

/**
 * 现代 assistant-ui 生成式 UI 组件白名单注册表（符合 GenerativeUIComponentRegistry 规范）
 * 供 MessagePrimitive.GenerativeUI 或 MessagePrimitive.Parts components.GenerativeUI 使用
 * @see https://www.assistant-ui.com/docs/tools/generative-ui
 */
export const studioGenerativeUIComponents = {
  DecisionCard,
  ChecklistCard,
  MetricsCard,
  PromptFormCard,
  ReactArtifactCard,
  EditorialDiagramCard,
};

/**
 * 现代 @assistant-ui/react 规范的 ToolCall 渲染器字典
 * 替代已废弃的 makeAssistantToolUI，直接挂载到 MessagePrimitive.Parts 的 tools.by_name
 * @see https://www.assistant-ui.com/docs/migrations/toolkit-tools
 */
export const studioToolRenderers: Record<string, ToolCallMessagePartComponent<Record<string, unknown>, unknown>> = {
  show_interactive_card: ({ args: incoming, addResult }) => {
    const args = unwrapInput(incoming);
    const title = readFirstText(args.title) ?? "交互卡片";
    const description = readText(args.description);
    const cardType = cardKind(args);
    const rawData = args.data;
    const data = asRecord(rawData);

    if (cardType === "decision") {
      const options = normalizeDecisionOptions(
        pickArray(
          rawData,
          data?.options,
          data?.choices,
          data?.items,
          data?.solutions,
          data?.plans,
          data?.candidates,
          args.options,
          args.choices,
          args.items,
        ),
      );
      return (
        <DecisionCard
          title={title}
          description={description}
          options={options}
          onSelect={(choiceId) => {
            addResult({ status: "selected", choiceId });
          }}
        />
      );
    }

    if (cardType === "checklist") {
      const items = normalizeChecklistItems(
        pickArray(rawData, data?.items, data?.tasks, data?.steps, data?.checklist, args.items),
      );
      return <ChecklistCard title={title} description={description} items={items} />;
    }

    if (cardType === "metrics") {
      const metrics = normalizeMetrics(pickArray(rawData, data?.metrics, data?.stats, data?.items, args.metrics));
      return <MetricsCard title={title} description={description} metrics={metrics} />;
    }

    if (cardType === "form") {
      const fields = normalizeFields(
        pickArray(rawData, data?.fields, data?.inputs, data?.items, data?.questions, args.fields, args.inputs),
      );
      return (
        <PromptFormCard
          title={title}
          description={description}
          fields={fields}
          onSubmit={(formValues) => {
            addResult({ status: "submitted", values: formValues });
          }}
        />
      );
    }

    return null;
  },

  render_react_sandbox: ({ args: incoming }) => {
    const args = unwrapInput(incoming);
    const code = readText(args.code);
    if (!code) return null;
    return (
      <ReactArtifactCard
        code={code}
        template={args.template === "html" ? "html" : "react"}
        title={readFirstText(args.title) ?? "React 原型预览"}
        description={readText(args.description)}
      />
    );
  },

  prompt_form: ({ args: incoming, addResult }) => {
    const args = unwrapInput(incoming);
    const title = readFirstText(args.title) ?? "输入表单";
    const description = readText(args.description);
    const submitLabel = readText(args.submitLabel);
    const data = asRecord(args.data);
    const fields = normalizeFields(pickArray(args.fields, data?.fields, data?.inputs, data?.items, args.data));
    return (
      <PromptFormCard
        title={title}
        description={description}
        submitLabel={submitLabel}
        fields={fields}
        onSubmit={(formValues) => {
          addResult({ status: "submitted", values: formValues });
        }}
      />
    );
  },

  render_editorial_diagram: ({ args: incoming }) => {
    const args = unwrapInput(incoming);
    const title = readText(args.title);
    if (!title) return null;
    return (
      <EditorialDiagramCard
        title={title}
        diagramType={inferDiagramType(args)}
        description={readText(args.description)}
        theme={asTheme(args.theme)}
        accent={asAccent(args.accent)}
        data={asRecord(args.data) ?? args}
      />
    );
  },
};

/**
 * 兼容性保留导出，避免废弃注册带来的 runtime context 警告
 */
export const StudioGenerativeToolUIs: React.FC = () => null;

/**
 * 图表类型推断（纯函数，可测）：显式 diagramType 优先；缺失时按 data 形状推断，
 * 避免“一律 architecture”把流程图画错。兜底仍是 architecture（保持旧行为）。
 * 优先级：milestones → timeline；xAxis/yAxis → quadrant；participants/messages →
 * sequence；layers → architecture；steps/nodes → flowchart。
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

function cardKind(args: JsonRecord) {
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
function unwrapInput(input: JsonRecord) {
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

const GenerativeSkeleton: React.FC<{
  title: string;
  hint: string;
  kind?: "diagram" | "card" | "form" | "sandbox";
}> = ({ title, hint, kind = "card" }) => {
  return (
    <div
      data-testid="generative-inline-placeholder"
      data-placeholder-kind={kind}
      className="my-3 rounded-xl border border-line bg-surface/80 p-4 select-none shadow-xs"
    >
      <div className="flex items-center gap-2.5 text-xs font-medium text-ink">
        <Loader variant="ascii-braille" size={14} className="text-primary font-bold shrink-0" />
        <span className="font-semibold">{title}</span>
        <span className="text-[11px] text-ink-3">({hint})</span>
      </div>
      {kind === "diagram" ? (
        <div className="mt-3.5 flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/50 p-3">
          <Skeleton className="h-10 w-1/4 rounded-md" />
          <div className="h-px flex-1 bg-border/80" />
          <Skeleton className="h-10 w-1/4 rounded-md" />
          <div className="h-px flex-1 bg-border/80" />
          <Skeleton className="h-10 w-1/4 rounded-md" />
        </div>
      ) : (
        <div className="mt-3 space-y-2">
          <Skeleton className="h-3.5 w-2/3 rounded" />
          <Skeleton className="h-9 w-full rounded-lg" />
          <Skeleton className="h-9 w-full rounded-lg" />
        </div>
      )}
    </div>
  );
};


function hasDiagramContent(type: DiagramType, data: JsonRecord): boolean {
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

function extractToolErrorDetail(tool: AcpGenerativeTool): string {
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

/**
 * 独立直接渲染组件：脱离 assistant-ui 内部深层 tool context 依赖，
 * 直接从 ACP 消息的 toolCalls 渲染富交互卡片。
 */
export const AcpGenerativeToolCard: React.FC<{
  tool: AcpGenerativeTool;
  storageKey?:string;
  onAction?: (action: GenerativeCardAction) => void | Promise<void>;
}> = ({ tool, onAction, storageKey }) => {
  const normName = resolveGenerativeToolName(tool);
  const args = extractToolArgs(tool);
  const status = typeof tool.status === "string" ? tool.status : "";
  const toolId = typeof tool.id === "string" ? tool.id : undefined;
  const isPending = status === "pending" || status === "running" || status === "in_progress";

  if (normName && (status === "failed" || status === "cancelled")) {
    const detail = extractToolErrorDetail(tool);
    const titleHint = readFirstText(args.title);
    return (
      <div
        role="status"
        className="my-3 rounded-lg border border-border/70 bg-muted/25 px-3.5 py-2.5 text-xs text-muted-foreground"
      >
        <p className="font-medium text-foreground/85">
          {status === "cancelled"
            ? `工具调用已取消${titleHint ? `（${titleHint}）` : ""}，未生成可展示的内容。`
            : `工具调用未成功${titleHint ? `（${titleHint}）` : ""}，未生成可展示的内容。`}
        </p>
        {detail ? (
          <p className="mt-1.5 whitespace-pre-wrap break-words font-mono text-[11px] text-muted-foreground">
            {detail.slice(0, 2000)}
          </p>
        ) : (
          <p className="mt-1 text-[11px] text-muted-foreground/80">
            可能是等待 MCP 审批超时或本轮被中断导致。
          </p>
        )}
      </div>
    );
  }

  if (normName === "codemode_presentations") {
    const rawOut = asRecord(tool.rawOutput);
    const structured = asRecord(rawOut?.structuredContent) ?? rawOut;
    const rawPres = Array.isArray(structured?.presentations) ? structured.presentations : [];
    const callsCount = Array.isArray(structured?.calls) ? structured.calls.length : rawPres.length;
    const durationMs = typeof structured?.durationMs === "number" ? structured.durationMs : null;

    const validItems = rawPres
      .map((entry) => asRecord(entry))
      .filter((entry): entry is JsonRecord => Boolean(entry && typeof entry.toolName === "string"));

    if (validItems.length === 0) return null;

    return (
      <div className="my-3 space-y-2.5" data-testid="codemode-presentations">
        <div className="inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-muted/40 px-2.5 py-0.5 text-[11px] text-muted-foreground">
          <Sparkles className="size-3 text-primary" />
          <span className="font-medium text-foreground/85">Code Mode</span>
          <span>·</span>
          <span className="tabular-nums">{callsCount} 次工具调用</span>
          {durationMs !== null && (
            <>
              <span>·</span>
              <span className="tabular-nums">{Math.round(durationMs)}ms</span>
            </>
          )}
        </div>
        {validItems.map((item, idx) => {
          const innerName = String(item.toolName);
          const syntheticTool: AcpGenerativeTool = {
            id: `${toolId ?? "codemode"}-pres-${idx}`,
            name: innerName,
            title: innerName,
            status: "completed",
            rawInput: asRecord(item.args) ?? {},
            rawOutput: item.structuredContent
              ? { structuredContent: item.structuredContent }
              : undefined,
          };
          return (
            <AcpGenerativeToolCard
              key={syntheticTool.id}
              tool={syntheticTool}
              onAction={onAction}
            />
          );
        })}
      </div>
    );
  }

  if (normName === "present_gen_ui" || normName === "patch_gen_ui") {
    const rawOutEnvelope = safeEvalObject(tool.rawOutput);
    const rawOut = safeEvalObject(rawOutEnvelope?.result) ?? rawOutEnvelope;
    const structured = safeEvalObject(rawOut?.structuredContent ?? rawOut?.structured_content) ?? rawOut;
    const rawInParsed = safeEvalObject(tool.rawInput);
    const rawInputArgs = rawInParsed ? unwrapInput(rawInParsed) : null;

    const hasStructuredSpec =
      Boolean(structured && (structured.spec !== undefined || structured.elements !== undefined));
    const hasRawInputSpec =
      Boolean(rawInputArgs && (rawInputArgs.spec !== undefined || rawInputArgs.elements !== undefined));

    // Historical v0.3.9 persisted `present_gen_ui` tool outputs had SvgVisual/CodeBlock props
    // silently truncated at 8,000 chars in `rawOutput.structuredContent`, while `rawInput`
    // preserved the full original spec. Recover from `rawInputArgs` whenever it is richer.
    let candidate: Record<string, unknown> = hasStructuredSpec ? structured! : args;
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

    const title = readFirstText(candidate.title, args.title) ?? "交互视图";

    return (
      <Suspense fallback={<GenerativeSkeleton title={title} hint="正在加载声明式交互视图…" />}>
        <GenUiToolCardLazy
          rawCandidate={candidate}
          fallbackTitle={title}
          fallbackId={readText(args.id)}
          fallbackSummary={readText(args.summary)}
          fallbackChrome={args.chrome}
          fallbackSubmitLabel={readText(args.submitLabel)}
          isPending={isPending}
          onAction={
            onAction
              ? async (act) => {
                  await onAction({
                    ...act,
                    toolCallId: toolId,
                  });
                }
              : undefined
          }
        />
      </Suspense>
    );
  }

  if (normName === "show_interactive_card") {
    const title = readFirstText(args.title) ?? "交互卡片";
    const cardType = cardKind(args);
    const description = readText(args.description);

    if (!cardType)
      return isPending ? (
        <GenerativeSkeleton title={title} hint="正在接收卡片数据…" />
      ) : (
        <p role="status" className="my-2 text-xs text-muted-foreground">
          {title} · 未收到完整卡片数据
        </p>
      );
    // 健壮拆包：支持 data 为对象、数组、或嵌套 JSON 字符串
    let rawData: unknown = args.data !== undefined ? args.data : args;
    if (typeof rawData === "string") {
      try { rawData = JSON5.parse(rawData); } catch { /* invalid payload, show the typed fallback */ }
    }
    const data = asRecord(rawData) ?? {};

    if (cardType === "decision") {
      const options = normalizeDecisionOptions(
        pickArray(rawData, data.options, data.choices, data.items, data.solutions, data.plans, data.candidates, args.options, args.choices, args.items),
      );
      if (options.length === 0 && isPending) {
        return <GenerativeSkeleton title={title} hint="正在生成方案决策卡片…" />;
      }
      if (options.length === 0) {
        return (
          <div
            role="status"
            data-card-error="decision-missing-options"
            className="my-2 flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-[11px] text-warning"
          >
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
            <div className="min-w-0">
              <div className="font-medium">「{title}」缺少可选项，交互卡片已忽略</div>
              <div className="mt-0.5 text-warning/90">
                请让智能体重新发起带选项的请求，或直接在下方输入框回复。
              </div>
            </div>
          </div>
        );
      }
      return (
        <div className="my-2.5">
          <DecisionCard
            title={title}
            description={description}
            options={options}
            onSelect={async (choiceId, opt) => {
              await onAction?.({
                type: "decision",
                resultId: readText(args.id) ?? toolId,
                title,
                choiceId,
                choiceLabel: opt?.label,
                toolCallId: toolId,
              });
            }}
          />
        </div>
      );
    }

    if (cardType === "checklist") {
      const items = normalizeChecklistItems(
        pickArray(rawData, data.items, data.tasks, data.steps, data.checklist, args.items),
      );
      if (items.length === 0 && isPending) {
        return <GenerativeSkeleton title={title} hint="正在生成检查清单…" />;
      }
      if (items.length === 0) {
        return (
          <div className="my-2.5 w-full rounded-xl border border-border bg-card/70 p-4 text-xs text-foreground">
            <div className="flex items-center gap-2 font-medium mb-1">
              <ListChecks className="w-4 h-4 text-primary shrink-0" />
              <span>{title}</span>
            </div>
            {description && <p className="text-muted-foreground mb-2 leading-relaxed">{description}</p>}
            <p className="text-muted-foreground/70 italic text-[11px]">（暂无检查清单项）</p>
          </div>
        );
      }
      return (
        <div className="my-2.5">
          <ChecklistCard
            key={storageKey}
            storageKey={storageKey}
            title={title}
            description={description}
            items={items}
          />
        </div>
      );
    }

    if (cardType === "metrics") {
      const metrics = normalizeMetrics(
        pickArray(rawData, data.metrics, data.stats, data.items, args.metrics),
      );
      if (metrics.length === 0 && isPending) {
        return <GenerativeSkeleton title={title} hint="正在生成指标看板…" />;
      }
      if (metrics.length === 0) {
        return (
          <div className="my-2.5 w-full rounded-xl border border-border bg-card/70 p-4 text-xs text-foreground">
            <div className="flex items-center gap-2 font-medium mb-1">
              <BarChart3 className="w-4 h-4 text-primary shrink-0" />
              <span>{title}</span>
            </div>
            {description && <p className="text-muted-foreground mb-2 leading-relaxed">{description}</p>}
            <p className="text-muted-foreground/70 italic text-[11px]">（暂无统计指标数据）</p>
          </div>
        );
      }
      return (
        <div className="my-2.5">
          <MetricsCard title={title} description={description} metrics={metrics} />
        </div>
      );
    }

    if (cardType === "form") {
      const fields = normalizeFields(
        pickArray(rawData, data.fields, data.inputs, data.items, data.questions, args.fields, args.inputs),
      );
      if (fields.length === 0 && isPending) {
        return <GenerativeSkeleton title={title} hint="正在构建交互表单…" />;
      }
      if (fields.length === 0) {
        return (
          <div className="my-2.5 w-full rounded-xl border border-border bg-card/70 p-4 text-xs text-foreground">
            <div className="flex items-center gap-2 font-medium mb-1">
              <SlidersHorizontal className="w-4 h-4 text-primary shrink-0" />
              <span>{title}</span>
            </div>
            {description && <p className="text-muted-foreground mb-2 leading-relaxed">{description}</p>}
            <p className="text-muted-foreground/70 italic text-[11px]">（智能体暂未提供表单字段定义）</p>
          </div>
        );
      }
      return (
        <div className="my-2.5">
          <PromptFormCard
            title={title}
            description={description}
            fields={fields}
            onSubmit={async (formValues) => {
              await onAction?.({
                type: "form",
                resultId: readText(args.id) ?? toolId,
                title,
                values: formValues,
                toolCallId: toolId,
              });
            }}
          />
        </div>
      );
    }
  }

  if (normName === "render_editorial_diagram") {
    const title = readFirstText(args.title) ?? "系统流程架构";
    const diagramType = inferDiagramType(args);
    const nestedData = asRecord(args.data);
    const data = nestedData && Object.keys(nestedData).length > 0 ? nestedData : args;

    if (!hasDiagramContent(diagramType, data) && isPending) {
      return <GenerativeSkeleton title="架构时序图表" hint="正在生成出版级矢量图表…" kind="diagram" />;
    }
    if (!hasDiagramContent(diagramType, data)) {
      return <div role="status" className="my-3 rounded-lg border border-line p-4 text-sm text-ink-3">图表数据缺失或格式不受支持，无法绘制。请检查工具参数与返回结果后重试。</div>;
    }

    return (
      <div className="my-3">
        <EditorialDiagramCard
          title={title}
          diagramType={diagramType}
          description={readText(args.description)}
          theme={asTheme(args.theme)}
          accent={asAccent(args.accent)}
          data={data}
        />
      </div>
    );
  }

  if (normName === "render_react_sandbox") {
    const code = readText(args.code);
    if (!code) {
      if (isPending) return <GenerativeSkeleton title={readFirstText(args.title) ?? "动态组件原型"} hint="正在加载沙箱组件…" kind="sandbox" />;
      return null;
    }
    return (
      <div className="my-3">
        <ReactArtifactCard
          code={code}
          template={args.template === "html" ? "html" : "react"}
          title={readFirstText(args.title) ?? "动态组件原型"}
          description={readText(args.description)}
        />
      </div>
    );
  }

  if (normName === "prompt_form") {
    let rawFields: unknown = args.fields ?? asRecord(args.data)?.fields ?? args.data;
    if (typeof rawFields === "string") {
      rawFields = safeEvalObject(rawFields) ?? rawFields;
    }
    const fieldData = asRecord(rawFields);
    const fields = normalizeFields(
      pickArray(rawFields, fieldData?.fields, fieldData?.inputs, fieldData?.items),
    );

    if (fields.length === 0 && isPending) {
      return <GenerativeSkeleton title={readFirstText(args.title) ?? "配置填报"} hint="正在准备人机表单…" kind="form" />;
    }
    if (fields.length === 0) {
      const title = readFirstText(args.title) ?? "配置填报";
      const description = readText(args.description);
      return (
        <div className="my-2.5 rounded-xl border border-border bg-card/70 p-4 text-xs text-foreground max-w-xl">
          <div className="flex items-center gap-2 font-medium mb-1">
            <SlidersHorizontal className="w-4 h-4 text-primary shrink-0" />
            <span>{title}</span>
          </div>
          {description && <p className="text-muted-foreground mb-2 leading-relaxed">{description}</p>}
          <p className="text-muted-foreground/70 italic text-[11px]">（智能体暂未提供表单字段定义）</p>
        </div>
      );
    }
    const title = readFirstText(args.title) ?? "配置填报";
    return (
      <div className="my-2.5">
        <PromptFormCard
          title={title}
          description={readText(args.description)}
          submitLabel={readText(args.submitLabel)}
          fields={fields}
          onSubmit={async (formValues) => {
            await onAction?.({
              type: "form",
              resultId: readText(args.id) ?? toolId,
              title,
              values: formValues,
              toolCallId: toolId,
            });
          }}
        />
      </div>
    );
  }

  return null;
};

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

export function makeGenerativeToolPlaceholder(toolCallId: string): string {
  return `<!--acp-tool:${toolCallId}-->`;
}

export function hasGenerativeToolPlaceholder(text: string | undefined, toolCallId?: string): boolean {
  if (!text) return false;
  if (!toolCallId) {
    return /<!--acp-tool:[^>]+-->|::acp-tool\[[^\]]+\]::/.test(text);
  }
  return text.includes(`<!--acp-tool:${toolCallId}-->`) || text.includes(`::acp-tool[${toolCallId}]::`);
}

export function appendGenerativeToolPlaceholder(text: string | undefined, toolCallId: string): string {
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
  generativeTools: AcpGenerativeTool[] | undefined
): InterleavedContentSegment[] {
  const tools = Array.isArray(generativeTools) ? generativeTools.filter((tc) => isGenerativeTool(tc)) : [];
  const rawText = text ?? "";

  if (tools.length === 0) {
    const cleaned = stripGenerativeToolPlaceholders(rawText);
    return cleaned ? [{ type: "text", text: cleaned }] : [];
  }

  const toolByKey = new Map<string, AcpGenerativeTool>();
  for (const tc of tools) {
    if (tc?.id) toolByKey.set(String(tc.id), tc);
    const args = extractToolArgs(tc);
    if (args?.id) toolByKey.set(String(args.id), tc);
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


