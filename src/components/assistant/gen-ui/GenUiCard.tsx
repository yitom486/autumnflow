/**
 * Declarative Generative UI Card, Inline Streaming Block, and Wide Canvas Dialog.
 *
 * Features:
 * - 0ms local `computed` evaluation + `visibleWhen` conditional visibility + `{{expr}}` bindings
 * - `sharedScope` 0ms synchronization across cards within the same message
 * - ErrorBoundary isolation so malformed specs never break the chat thread
 * - Wide-canvas expansion dialog for dense dashboards / comparison tables
 */
import React, { Component, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, LayoutGrid, Maximize2, RotateCcw } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  GEN_UI_MAX_DEPTH,
  GEN_UI_MAX_SUBMIT_BYTES,
  normalizeGenUiChrome,
  normalizeGenUiSpec,
  type GenUiSpec,
} from "../../../../shared/gen-ui";
import {
  evaluateGenUiComputed,
  evaluateGenUiCondition,
  resolveGenUiValue,
} from "../../../../shared/gen-ui-expr";
import { parseGenUiStream } from "../../../../shared/gen-ui-stream";
import {
  PRESENT_SCHEMA_VERSION,
  presentResultId,
  type GenerativeCardAction,
  type PresentGenUi,
} from "@/lib/present-result";
import { renderGenUiElement, type GenUiRenderRuntime } from "./gen-ui-catalog";
import { useGenUiHost, useGenUiSuperseded, useSharedGenUiScope } from "./gen-ui-scope";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolvePropsDeep(
  value: unknown,
  scope: Record<string, unknown>,
  depth = 0,
  xmlEscapeKeys?: ReadonlySet<string>,
): unknown {
  if (depth > 8) return value;
  if (typeof value === "string") return resolveGenUiValue(value, scope);
  if (Array.isArray(value)) return value.map((item) => resolvePropsDeep(item, scope, depth + 1));
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (depth === 0 && typeof v === "string" && xmlEscapeKeys?.has(k)) {
        out[k] = resolveGenUiValue(v, scope, { escapeXml: true });
      } else {
        out[k] = resolvePropsDeep(v, scope, depth + 1);
      }
    }
    return out;
  }
  return value;
}

const SVG_XML_ESCAPE_KEYS = new Set(["svg", "content"]);

function collectInitialState(spec: GenUiSpec): Record<string, unknown> {
  const initial: Record<string, unknown> = { ...(spec.state ?? {}) };
  for (const [elId, el] of Object.entries(spec.elements)) {
    const p = el.props ?? {};
    const fieldId = typeof p.id === "string" && p.id.trim() ? p.id.trim() : elId;
    if (fieldId in initial) continue;
    if (p.defaultValue !== undefined) {
      initial[fieldId] = p.defaultValue;
    } else if (el.type === "Switch") {
      initial[fieldId] = false;
    } else if (el.type === "Slider") {
      initial[fieldId] = typeof p.min === "number" ? p.min : 0;
    } else if (el.type === "Checklist" && Array.isArray(p.items)) {
      const checked = p.items
        .map((it, idx) => {
          if (!isPlainRecord(it)) return null;
          return it.checked === true ? String(it.id ?? `item-${idx}`) : null;
        })
        .filter((v): v is string => v !== null);
      initial[fieldId] = checked;
    }
  }
  return initial;
}

function collectFieldLabels(spec: GenUiSpec): Map<string, string> {
  const labels = new Map<string, string>();
  for (const [elId, el] of Object.entries(spec.elements)) {
    const p = el.props ?? {};
    const fieldId = typeof p.id === "string" && p.id.trim() ? p.id.trim() : elId;
    if (typeof p.label === "string" && p.label.trim()) {
      labels.set(fieldId, p.label.trim());
    }
  }
  return labels;
}

export function buildGenUiAction(
  card: Pick<PresentGenUi, "id" | "title">,
  state: Record<string, unknown>,
  fieldLabels: Map<string, string>,
  extraPayload?: Record<string, unknown>,
  buttonLabel?: string,
): GenerativeCardAction {
  const merged = { ...state, ...(extraPayload ?? {}) };

  // Pure ActionChip follow-up prompt -> send directly as natural user follow-up
  if (
    extraPayload &&
    typeof extraPayload.prompt === "string" &&
    extraPayload.prompt.trim().length > 0 &&
    Object.keys(extraPayload).length === 1
  ) {
    const cleanPrompt = extraPayload.prompt.trim();
    return {
      type: "gen-ui",
      resultId: card.id,
      title: card.title,
      displayText: cleanPrompt,
      promptText: cleanPrompt,
      values: merged,
    };
  }

  const parts = Object.entries(merged).map(([k, v]) => {
    const label = fieldLabels.get(k) ?? k;
    const text = Array.isArray(v) ? (v.length ? v.join("、") : "（未选）") : String(v ?? "");
    return `${label}=${text}`;
  });
  const prefix = buttonLabel && buttonLabel !== "确认" ? `「${buttonLabel}」` : "";
  const displayText = parts.length > 0 ? `${prefix}${parts.join(" · ")}` : `${prefix}已确认`;

  let serialized = JSON.stringify(merged, null, 2);
  if (new TextEncoder().encode(serialized).length > GEN_UI_MAX_SUBMIT_BYTES) {
    serialized = serialized.slice(0, GEN_UI_MAX_SUBMIT_BYTES) + "\n…";
  }
  const promptText = `[交互视图提交: ${card.title}]${prefix ? ` ${prefix}` : ""}\n\`\`\`json\n${serialized}\n\`\`\``;

  return {
    type: "gen-ui",
    resultId: card.id,
    title: card.title,
    displayText,
    promptText,
    values: merged,
  };
}

class GenUiErrorBoundary extends Component<
  { children: ReactNode; fallbackTitle: string },
  { error: string | null }
> {
  state: { error: string | null } = { error: null };

  static getDerivedStateFromError(error: unknown): { error: string } {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  render() {
    if (this.state.error) {
      return (
        <div
          role="alert"
          className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-xs text-destructive"
        >
          {this.props.fallbackTitle} 渲染异常：{this.state.error}
        </div>
      );
    }
    return this.props.children;
  }
}

export interface GenUiCardProps {
  result: PresentGenUi;
  onAction?: (action: GenerativeCardAction) => void | Promise<void>;
  /** Hide expand-to-canvas button when already rendered inside the wide canvas dialog. */
  inCanvas?: boolean;
  /** Optional ID of an earlier GenUI card superseded by this `patch_gen_ui` card. */
  patchedFromId?: string;
  /** Internal scope key forwarded when expanding a card into the wide canvas dialog. */
  scopeOverride?: string;
  streaming?: boolean;
  className?: string;
}

export const GenUiCard: React.FC<GenUiCardProps> = ({
  result,
  onAction,
  inCanvas = false,
  patchedFromId,
  scopeOverride,
  streaming = false,
  className,
}) => {
  const host = useGenUiHost();
  const instanceId = useId();
  const effectiveOnAction = onAction ?? host.onGenerativeAction;
  const initial = useMemo(() => collectInitialState(result.spec), [result.spec]);
  const fieldLabels = useMemo(() => collectFieldLabels(result.spec), [result.spec]);

  // Register patch_gen_ui cards so earlier snapshots of the same card collapse automatically.
  useEffect(() => {
    if (inCanvas || !patchedFromId) return;
    return host.scopeStore.registerPatchInstance(patchedFromId, instanceId);
  }, [host.scopeStore, inCanvas, patchedFromId, instanceId]);

  const isSuperseded = useGenUiSuperseded(result.id, instanceId, inCanvas);
  const [showSuperseded, setShowSuperseded] = useState(false);

  const initialKey = useMemo(() => {
    try {
      return `${result.id}::${JSON.stringify(initial)}`;
    } catch {
      return result.id;
    }
  }, [result.id, initial]);

  // Use an implicit per-card scope key when `sharedScope` is omitted so the inline card
  // and its Wide Canvas dialog synchronize state bidirectionally in 0ms without colliding
  // across distinct `patch_gen_ui` state revisions.
  const effectiveScope = scopeOverride ?? result.spec.sharedScope ?? `__card__:${initialKey}`;
  const { sharedState, seedShared, patchShared } = useSharedGenUiScope(effectiveScope);
  const [localState, setLocalState] = useState<Record<string, unknown>>(initial);
  const appliedInitialKeyRef = useRef<string>(initialKey);

  useEffect(() => {
    if (appliedInitialKeyRef.current !== initialKey) {
      appliedInitialKeyRef.current = initialKey;
      setLocalState(initial);
    }
    seedShared(initial);
  }, [initialKey, initial, seedShared]);

  const mergedState = useMemo(
    () => ({ ...localState, ...sharedState }),
    [localState, sharedState],
  );

  const scope = useMemo(
    () => evaluateGenUiComputed(mergedState, result.spec.computed),
    [mergedState, result.spec.computed],
  );

  const setStateValue = useCallback(
    (key: string, value: unknown) => {
      setLocalState((prev) => ({ ...prev, [key]: value }));
      patchShared({ [key]: value });
    },
    [patchShared],
  );

  const resetState = useCallback(() => {
    setLocalState(initial);
    patchShared(initial);
  }, [initial, patchShared]);

  const submit = useCallback(
    (extraPayload?: Record<string, unknown>, buttonLabel?: string) => {
      if (!effectiveOnAction) return;
      const action = buildGenUiAction(result, scope, fieldLabels, extraPayload, buttonLabel);
      void effectiveOnAction(action);
    },
    [effectiveOnAction, result, scope, fieldLabels],
  );

  const renderNode = useCallback(
    (id: string, depth: number): React.ReactNode => {
      if (depth > GEN_UI_MAX_DEPTH) return null;
      const el = result.spec.elements[id];
      if (!el) return null;
      if (!evaluateGenUiCondition(el.visibleWhen, scope)) return null;

      const resolvedProps = el.props
        ? (resolvePropsDeep(
            el.props,
            scope,
            0,
            el.type === "SvgVisual" ? SVG_XML_ESCAPE_KEYS : undefined,
          ) as Record<string, unknown>)
        : {};
      const runtime: GenUiRenderRuntime = {
        state: mergedState,
        scope,
        setStateValue,
        resetState,
        submit,
        renderChild: renderNode,
      };
      return (
        <React.Fragment key={id}>
          {renderGenUiElement({
            id,
            type: el.type,
            props: resolvedProps,
            children: el.children ?? [],
            depth,
            runtime,
          })}
        </React.Fragment>
      );
    },
    [result.spec.elements, scope, mergedState, setStateValue, resetState, submit],
  );

  const chrome = result.chrome ?? "card";
  const hasStateControls = Object.keys(initial).length > 0;
  const elementCount = Object.keys(result.spec.elements).length;
  const canExpand = !inCanvas && elementCount >= 3;

  const content = (
    <GenUiErrorBoundary fallbackTitle={result.title}>
      <div className="min-w-0 space-y-3">
        {renderNode(result.spec.root, 0)}
        {result.submitLabel && (
          <div className="flex justify-end pt-1">
            <Button size="sm" onClick={() => submit(undefined, result.submitLabel)}>
              {result.submitLabel}
            </Button>
          </div>
        )}
      </div>
    </GenUiErrorBoundary>
  );

  if (isSuperseded && !showSuperseded) {
    return (
      <div
        data-gen-ui-superseded={result.id}
        className={cn(
          "my-1.5 flex items-center justify-between gap-2 rounded-lg border border-border/50 bg-muted/25 px-3 py-1.5 text-xs text-muted-foreground",
          className,
        )}
      >
        <span className="flex min-w-0 items-center gap-1.5 truncate">
          <LayoutGrid className="size-3 shrink-0 text-muted-foreground/80" />
          <span className="truncate font-medium text-foreground/80">{result.title}</span>
          <span className="shrink-0 text-[11px]">· 已由下方增量更新替换</span>
        </span>
        <button
          type="button"
          onClick={() => setShowSuperseded(true)}
          className="inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <ChevronRight className="size-3" />
          <span>查看旧版</span>
        </button>
      </div>
    );
  }

  if (chrome === "bare") {
    return (
      <div data-gen-ui-card={result.id} className={cn("my-2 min-w-0", className)}>
        {content}
      </div>
    );
  }

  return (
    <section
      data-gen-ui-card={result.id}
      aria-label={result.title}
      className={cn(
        "my-2.5 min-w-0 overflow-hidden rounded-xl border border-border/80 bg-card/85 shadow-xs",
        chrome === "minimal" && "border-border/50 bg-card/50 shadow-none",
        className,
      )}
    >
      <header className="flex items-start justify-between gap-2 border-b border-border/60 bg-muted/25 px-3.5 py-2.5">
        <div className="flex min-w-0 items-start gap-2">
          <LayoutGrid className="mt-0.5 size-3.5 shrink-0 text-primary" />
          <div className="min-w-0">
            <h3 className="truncate text-xs font-semibold text-foreground">{result.title}</h3>
            {result.summary && (
              <p className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                {result.summary}
              </p>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {isSuperseded && (
            <button
              type="button"
              onClick={() => setShowSuperseded(false)}
              className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <ChevronDown className="size-3" />
              <span>收起旧版</span>
            </button>
          )}
          {streaming && (
            <span className="rounded-full bg-primary/15 px-2 py-0.5 text-[10px] text-primary">
              生成中…
            </span>
          )}
          {hasStateControls && (
            <button
              type="button"
              onClick={resetState}
              title="重置控件状态"
              className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <RotateCcw className="size-3.5" />
            </button>
          )}
          {canExpand && (
            <button
              type="button"
              onClick={() =>
                host.openCanvas({
                  card: result,
                  scopeOverride: effectiveScope,
                  onAction: effectiveOnAction,
                })
              }
              title="在宽画布中展开"
              className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <Maximize2 className="size-3.5" />
            </button>
          )}
        </div>
      </header>
      <div className="p-3.5">{content}</div>
    </section>
  );
};

/** Lazy entry point for MCP `present_gen_ui` / `patch_gen_ui` tool payloads so `shared/gen-ui` stays out of the initial JS bundle. */
export const GenUiToolCard: React.FC<{
  rawCandidate: Record<string, unknown>;
  fallbackTitle: string;
  fallbackId?: string;
  fallbackSummary?: string;
  fallbackChrome?: unknown;
  fallbackSubmitLabel?: string;
  isPending: boolean;
  onAction?: (action: GenerativeCardAction) => void | Promise<void>;
}> = ({
  rawCandidate,
  fallbackTitle,
  fallbackId,
  fallbackSummary,
  fallbackChrome,
  fallbackSubmitLabel,
  isPending,
  onAction,
}) => {
  const rawSpecField = rawCandidate.spec !== undefined ? rawCandidate.spec : rawCandidate;
  let parsedSpec: unknown = rawSpecField;
  if (typeof parsedSpec === "string") {
    try {
      parsedSpec = JSON.parse(parsedSpec);
    } catch {
      // leave for forgiving diagnostic
    }
  }
  const normalized = useMemo(() => normalizeGenUiSpec(parsedSpec), [parsedSpec]);
  const title =
    (typeof rawCandidate.title === "string" && rawCandidate.title.trim()) || fallbackTitle;

  if (!normalized.ok) {
    if (isPending) {
      return (
        <div
          role="status"
          className="my-2 rounded-xl border border-border bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground"
        >
          正在构建声明式交互视图（{title}）…
        </div>
      );
    }
    return (
      <div
        role="status"
        className="my-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-[11px] text-warning"
      >
        <div className="font-medium">「{title}」GenUI 规格无法渲染</div>
        <div className="mt-0.5 text-warning/90">{normalized.error}</div>
      </div>
    );
  }

  const envelope: PresentGenUi = {
    schemaVersion: PRESENT_SCHEMA_VERSION,
    id:
      (typeof rawCandidate.id === "string" && rawCandidate.id.trim()) ||
      fallbackId ||
      presentResultId("gen-ui", JSON.stringify({ title, spec: normalized.value })),
    kind: "gen-ui",
    title,
    summary:
      (typeof rawCandidate.summary === "string" && rawCandidate.summary.trim()) ||
      (typeof rawCandidate.description === "string" && rawCandidate.description.trim()) ||
      fallbackSummary,
    chrome: normalizeGenUiChrome(rawCandidate.chrome ?? fallbackChrome),
    submitLabel:
      (typeof rawCandidate.submitLabel === "string" && rawCandidate.submitLabel.trim()) ||
      fallbackSubmitLabel,
    spec: normalized.value,
  };

  const patchedFromId =
    typeof rawCandidate.patchedFromId === "string" && rawCandidate.patchedFromId.trim()
      ? rawCandidate.patchedFromId.trim()
      : undefined;

  return (
    <GenUiCard
      result={envelope}
      patchedFromId={patchedFromId}
      streaming={isPending}
      onAction={onAction}
    />
  );
};

/** Renders a fenced ```gen-ui block progressively as JSONL or complete JSON arrives. */
export const GenUiInlineCard: React.FC<{
  raw: string;
  streaming?: boolean;
  className?: string;
}> = ({ raw, streaming = false, className }) => {
  const parsed = useMemo(() => parseGenUiStream(raw, { closed: !streaming }), [raw, streaming]);

  if (!parsed.spec) {
    if (streaming && !parsed.failed) {
      return (
        <div
          role="status"
          data-gen-ui-streaming=""
          className="my-2 flex items-center gap-2 rounded-xl border border-border bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground"
        >
          <LayoutGrid className="size-3.5 animate-pulse text-primary" />
          <span>交互视图流式构建中…</span>
        </div>
      );
    }
    return (
      <div
        role="status"
        className="my-2 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning"
      >
        声明式 GenUI 块无法解析
        {parsed.diagnostics[0]?.message ? `：${parsed.diagnostics[0].message}` : "。"}
      </div>
    );
  }

  const envelope: PresentGenUi = {
    schemaVersion: PRESENT_SCHEMA_VERSION,
    id: presentResultId("gen-ui", JSON.stringify({ title: parsed.title, root: parsed.spec.root })),
    kind: "gen-ui",
    title: parsed.title,
    summary: parsed.summary,
    chrome: parsed.chrome,
    submitLabel: parsed.submitLabel,
    spec: parsed.spec,
  };

  return <GenUiCard result={envelope} streaming={streaming} className={className} />;
};

/** Wide-canvas dialog for inspecting dense GenUI dashboards without leaving the thread. */
export const GenUiCanvasDialog: React.FC = () => {
  const { activeCanvas, closeCanvas } = useGenUiHost();
  return (
    <Dialog
      open={Boolean(activeCanvas)}
      onOpenChange={(open) => {
        if (!open) closeCanvas();
      }}
    >
      <DialogContent
        overlayClassName="backdrop-blur-none bg-background/70"
        className="flex max-h-[88vh] max-w-[min(980px,calc(100vw-32px))] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(980px,calc(100vw-32px))]"
      >
        <DialogHeader className="shrink-0 border-b border-border px-5 py-3.5 pr-12">
          <DialogTitle className="flex items-center gap-2 text-sm">
            <LayoutGrid className="size-4 text-primary" />
            {activeCanvas?.card.title ?? "交互视图画布"}
          </DialogTitle>
          {activeCanvas?.card.summary && (
            <DialogDescription className="text-xs">
              {activeCanvas.card.summary}
            </DialogDescription>
          )}
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto bg-muted/15 p-5">
          {activeCanvas && (
            <GenUiCard
              result={{ ...activeCanvas.card, chrome: "bare" }}
              scopeOverride={activeCanvas.scopeOverride}
              onAction={activeCanvas.onAction}
              inCanvas
              className="my-0"
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};
