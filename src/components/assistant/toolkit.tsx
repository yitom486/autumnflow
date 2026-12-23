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
import type { EditorialDiagramCardProps } from "./EditorialDiagramCard";
import { HelpCircle, SlidersHorizontal, ListChecks, BarChart3, TriangleAlert, Sparkles } from "lucide-react";
import type { GenerativeCardAction } from "@/lib/present-result";
import {
  normalizeGenerativeToolName,
  resolveGenerativeToolName,
  isGenerativeTool,
} from "./generative-tool-matcher";
import {
  asAccent,
  asRecord,
  asTheme,
  cardKind,
  extractToolArgs,
  extractToolErrorDetail,
  hasDiagramContent,
  inferDiagramType,
  normalizeChecklistItems,
  normalizeDecisionOptions,
  normalizeFields,
  normalizeMetrics,
  parseToolArgs,
  pickArray,
  readFirstText,
  readText,
  resolveGenUiCandidate,
  safeEvalObject,
  unwrapInput,
  makeGenerativeToolPlaceholder,
  hasGenerativeToolPlaceholder,
  appendGenerativeToolPlaceholder,
  stripGenerativeToolPlaceholders,
  splitInterleavedGenerativeContent,
  type AcpGenerativeTool,
  type InterleavedContentSegment,
  type InterleavedTextSegment,
  type InterleavedToolSegment,
  type JsonRecord,
  type NormalizedChecklistItem,
  type NormalizedField,
  type NormalizedMetric,
  type NormalizedOption,
} from "./generative-tool-args";

const GenUiToolCardLazy = lazy(() =>
  import("./gen-ui/GenUiCard").then((m) => ({ default: m.GenUiToolCard })),
);

export type {
  AcpGenerativeTool,
  GenerativeCardAction,
  InterleavedContentSegment,
  InterleavedTextSegment,
  InterleavedToolSegment,
  NormalizedChecklistItem,
  NormalizedField,
  NormalizedMetric,
  NormalizedOption,
};
export {
  normalizeGenerativeToolName,
  resolveGenerativeToolName,
  isGenerativeTool,
  normalizeDecisionOptions,
  normalizeChecklistItems,
  normalizeMetrics,
  normalizeFields,
  inferDiagramType,
  safeEvalObject,
  extractToolArgs,
  parseToolArgs,
  makeGenerativeToolPlaceholder,
  hasGenerativeToolPlaceholder,
  appendGenerativeToolPlaceholder,
  stripGenerativeToolPlaceholders,
  splitInterleavedGenerativeContent,
};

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
    const candidate = resolveGenUiCandidate(normName, tool, args);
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


