/**
 * AutumnFlow Declarative Generative UI Host Shell powered by `@yitom/genui-react`
 * & `@yitom/genui-core` (0.2.0).
 *
 * Bridges AutumnFlow's message host features cleanly onto the standalone package:
 * - 33 built-in components + 14 interactive SVG charts + AutumnFlow extensions (lazy `Heatmap` via `createLazyGenUiCatalog`, BeUI `Slider`, 48KB `SvgVisual` export, option-card `Compare`, Mermaid `Diagram`)
 * - Per-message `GenUiQueryCache` for host `tools` / `dataSource` deduplication across inline cards & Wide Canvas Dialog
 * - 0ms bidirectional `sharedScope` sync across inline cards & Wide Canvas Dialog via `@yitom/genui-react/scope`
 * - `patch_gen_ui` auto-collapse of superseded cards
 * - Auto-repair (`repairGenUiSpec`) + strict calculation diagnostics (`strictComputed`)
 * - Historical v0.3.9 truncated SVG recovery from `rawInput`
 */
import React, { useCallback, useEffect, useId, useMemo, useState, useSyncExternalStore } from "react";
import { ChevronDown, ChevronRight, LayoutGrid, Maximize2 } from "lucide-react";
import "katex/dist/katex.min.css";
import {
  GenUiCard as PackageGenUiCard,
  type GenUiDataSource,
  type GenUiSubmission,
  type GenUiTools,
  type PresentGenUi as PackagePresentGenUi,
} from "@yitom/genui-react";
import { useGenUiScope } from "@yitom/genui-react/scope";
import { cn } from "@/lib/utils";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useBrowserOcclusion } from "@/hooks/useBrowserOcclusion";
import {
  GEN_UI_MAX_SUBMIT_BYTES,
  GenUiQueryCache,
  normalizeGenUiChrome,
  normalizeGenUiSpec,
  repairAndValidateGenUiSpec,
  type GenUiSpec,
} from "../../../../shared/gen-ui";
import {
  evaluateGenUiComputed,
  hasExtendedGenUiExprSyntax,
} from "../../../../shared/gen-ui-expr";
import { parseGenUiStream } from "../../../../shared/gen-ui-stream";
import {
  PRESENT_SCHEMA_VERSION,
  presentResultId,
  type GenerativeCardAction,
  type PresentGenUi,
} from "@/lib/present-result";
import {
  AUTUMNFLOW_FRAMED_TYPES,
  AUTUMNFLOW_GEN_UI_CATALOG,
  preloadAutumnFlowGenUiExtensions,
  renderAutumnFlowMermaid,
} from "./gen-ui-autumnflow-catalog";
import {
  useGenUiHost,
  useGenUiSuperseded,
  type MessageGenUiPatchRegistry,
} from "./gen-ui-scope";

const HOST_QUERY_CACHE_TTL_MS = 30_000;
const hostQueryCaches = new WeakMap<MessageGenUiPatchRegistry, GenUiQueryCache>();

function getHostQueryCache(registry: MessageGenUiPatchRegistry): GenUiQueryCache {
  let cache = hostQueryCaches.get(registry);
  if (!cache) {
    cache = new GenUiQueryCache(HOST_QUERY_CACHE_TTL_MS, 32);
    hostQueryCaches.set(registry, cache);
    const owned = cache;
    registry.onDispose(() => {
      owned.clear();
      hostQueryCaches.delete(registry);
    });
  }
  return cache;
}

export interface GenUiCardProps {
  result: PresentGenUi;
  /** Optional id of an earlier GenUI card superseded by this `patch_gen_ui` card. */
  patchedFromId?: string;
  streaming?: boolean;
  onAction?: (action: GenerativeCardAction) => void | Promise<void>;
  /** Optional host-configured `0.2.0` read/mutation tools (auto-wired with per-message `GenUiQueryCache`). */
  tools?: GenUiTools;
  /** Optional host-only `0.2.0` reactive dataSource binding. */
  dataSource?: GenUiDataSource;
  /** Override `spec.sharedScope` (used by Wide Canvas Dialog to stay synced with inline card). */
  scopeOverride?: string;
  /** True when rendered inside the Wide Canvas Dialog (disables nested expand button). */
  inCanvas?: boolean;
  className?: string;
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

const EMPTY_RECORD: Record<string, unknown> = Object.freeze({});

function shallowEqualRecords(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!Object.is(a[k], b[k])) return false;
  }
  return true;
}

function stripKeys(
  rec: Record<string, unknown>,
  excluded: ReadonlySet<string>,
): Record<string, unknown> {
  if (excluded.size === 0) return rec;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (!excluded.has(k)) out[k] = v;
  }
  return out;
}

export const GenUiCard: React.FC<GenUiCardProps> = ({
  result,
  patchedFromId,
  streaming = false,
  onAction,
  tools,
  dataSource,
  scopeOverride,
  inCanvas = false,
  className,
}) => {
  const host = useGenUiHost();
  const packageScopeStore = useGenUiScope();
  const instanceId = useId();
  const effectiveOnAction = onAction ?? host.onGenerativeAction;
  const [showSuperseded, setShowSuperseded] = useState(false);

  // Eagerly preload any lazy host extension components (`0.2.0` createLazyGenUiCatalog) referenced in this spec.
  useEffect(() => {
    preloadAutumnFlowGenUiExtensions(result.spec);
  }, [result.spec]);

  // Attach host-owned per-message `GenUiQueryCache` when caller supplies `tools` without a custom cache.
  const effectiveTools = useMemo<GenUiTools | undefined>(() => {
    if (!tools) return undefined;
    if (tools.queryCache) return tools;
    return { ...tools, queryCache: getHostQueryCache(host.scopeStore) };
  }, [host.scopeStore, tools]);

  // Register `patch_gen_ui` replacement so earlier instances of the same card id collapse cleanly.
  useEffect(() => {
    if (inCanvas || !patchedFromId) return;
    return host.scopeStore.registerPatchInstance(patchedFromId, instanceId);
  }, [host.scopeStore, inCanvas, patchedFromId, instanceId]);

  const isSuperseded = useGenUiSuperseded(result.id, instanceId, inCanvas);

  const elementCount = Object.keys(result.spec.elements).length;
  const canExpand = !inCanvas && elementCount >= 3;

  // Bind a deterministic card-level sharedScope when expandable so Wide Canvas Dialog
  // and inline card remain 0ms bidirectionally synchronized via `@yitom/genui-react/scope`.
  const effectiveScope =
    scopeOverride ??
    result.spec.sharedScope ??
    (canExpand ? `af_card:${result.id}` : undefined);

  // Detect AutumnFlow extended computed syntax (`**`, `===`, `??`, `Math.*`, `pct()`, `at()`, `pick()`, etc.)
  // beyond `@yitom/genui-core/expression`, so legacy/math-heavy specs evaluate with 0ms reactivity
  // while standard specs run natively through `@yitom/genui-react` with `strictComputed` diagnostics.
  const usesExtendedComputed = useMemo(
    () =>
      Boolean(
        result.spec.computed &&
          Object.values(result.spec.computed).some(hasExtendedGenUiExprSyntax),
      ),
    [result.spec.computed],
  );
  const extendedComputedKeySet = useMemo(
    () =>
      usesExtendedComputed && result.spec.computed
        ? new Set(Object.keys(result.spec.computed))
        : new Set<string>(),
    [usesExtendedComputed, result.spec.computed],
  );
  const [liveInputState, setLiveInputState] = useState<Record<string, unknown>>({});

  const subscribePackageScope = useCallback(
    (onStoreChange: () => void) =>
      usesExtendedComputed && packageScopeStore && effectiveScope
        ? packageScopeStore.subscribe(effectiveScope, onStoreChange)
        : () => {},
    [usesExtendedComputed, packageScopeStore, effectiveScope],
  );
  const getPackageScopeSnapshot = useCallback(
    () =>
      usesExtendedComputed && packageScopeStore && effectiveScope
        ? packageScopeStore.getSnapshot(effectiveScope)
        : EMPTY_RECORD,
    [usesExtendedComputed, packageScopeStore, effectiveScope],
  );
  const sharedScopeSnapshot = useSyncExternalStore(
    subscribePackageScope,
    getPackageScopeSnapshot,
    getPackageScopeSnapshot,
  );

  const handleStateChange = useCallback(
    (nextState: Record<string, unknown>) => {
      if (!usesExtendedComputed) return;
      const filtered = stripKeys(nextState, extendedComputedKeySet);
      setLiveInputState((prev) => (shallowEqualRecords(prev, filtered) ? prev : filtered));
    },
    [usesExtendedComputed, extendedComputedKeySet],
  );

  const extendedComputedValues = useMemo(() => {
    if (!usesExtendedComputed || !result.spec.computed) return null;
    const baseInputs: Record<string, unknown> = {
      ...(result.spec.state ?? {}),
      ...liveInputState,
      ...stripKeys(sharedScopeSnapshot, extendedComputedKeySet),
    };
    const evaluated = evaluateGenUiComputed(baseInputs, result.spec.computed);
    const out: Record<string, unknown> = {};
    for (const key of extendedComputedKeySet) {
      if (key in evaluated) out[key] = evaluated[key];
    }
    return out;
  }, [
    usesExtendedComputed,
    result.spec.computed,
    result.spec.state,
    liveInputState,
    sharedScopeSnapshot,
    extendedComputedKeySet,
  ]);

  const scopedResult = useMemo<PackagePresentGenUi>(() => {
    let nextSpec: GenUiSpec = result.spec;
    if (effectiveScope && nextSpec.sharedScope !== effectiveScope) {
      nextSpec = { ...nextSpec, sharedScope: effectiveScope };
    }
    if (extendedComputedValues) {
      const { computed: _omitted, ...rest } = nextSpec;
      nextSpec = {
        ...rest,
        state: { ...(nextSpec.state ?? {}), ...extendedComputedValues },
      };
    }
    return {
      schemaVersion: PRESENT_SCHEMA_VERSION,
      kind: "gen-ui",
      id: result.id,
      title: result.title,
      ...(result.summary ? { summary: result.summary } : {}),
      ...(result.chrome ? { chrome: result.chrome } : {}),
      ...(result.submitLabel ? { submitLabel: result.submitLabel } : {}),
      spec: nextSpec,
    };
  }, [effectiveScope, extendedComputedValues, result]);

  const handleSubmit = useCallback(
    async (submission: GenUiSubmission) => {
      if (!effectiveOnAction) return;
      const cleanState = usesExtendedComputed
        ? stripKeys(submission.state, extendedComputedKeySet)
        : submission.state;
      const action = buildGenUiAction(
        result,
        cleanState,
        submission.fieldLabels,
        submission.extraPayload,
        submission.buttonLabel,
      );
      await effectiveOnAction(action);
    },
    [effectiveOnAction, extendedComputedKeySet, result, usesExtendedComputed],
  );

  const handleCustomAction = useCallback(
    (actionName: string, payload?: Record<string, unknown>) => {
      if (!effectiveOnAction) return;
      const action = buildGenUiAction(result, {}, new Map(), payload, actionName);
      void effectiveOnAction(action);
    },
    [effectiveOnAction, result],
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
          className="inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground cursor-pointer"
        >
          <ChevronRight className="size-3" />
          <span>查看旧版</span>
        </button>
      </div>
    );
  }

  const renderHeaderActions =
    isSuperseded || canExpand
      ? () => (
          <>
            {isSuperseded && (
              <button
                type="button"
                onClick={() => setShowSuperseded(false)}
                className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground cursor-pointer"
              >
                <ChevronDown className="size-3" />
                <span>收起旧版</span>
              </button>
            )}
            {canExpand && (
              <button
                type="button"
                onClick={() =>
                  host.openCanvas({
                    card: result,
                    scopeOverride: effectiveScope,
                    tools,
                    dataSource,
                    onAction: effectiveOnAction,
                  })
                }
                title="在宽画布中展开"
                className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground cursor-pointer"
              >
                <Maximize2 className="size-3.5" />
              </button>
            )}
          </>
        )
      : undefined;

  return (
    <div data-gen-ui-card={result.id} className={cn("my-2.5 min-w-0", className)}>
      <PackageGenUiCard
        result={scopedResult}
        streaming={streaming}
        strictComputed={!usesExtendedComputed}
        onStateChange={usesExtendedComputed ? handleStateChange : undefined}
        catalog={AUTUMNFLOW_GEN_UI_CATALOG}
        framedTypes={AUTUMNFLOW_FRAMED_TYPES}
        renderMermaid={renderAutumnFlowMermaid}
        tools={effectiveTools}
        dataSource={dataSource}
        zoomable={false}
        renderHeaderActions={renderHeaderActions}
        onSubmit={effectiveOnAction ? handleSubmit : undefined}
        onAction={effectiveOnAction ? handleCustomAction : undefined}
      />
    </div>
  );
};

/** Lazy entry point for MCP `present_gen_ui` / `patch_gen_ui` tool payloads so GenUI stays out of the initial JS bundle. */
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
  const normalized = useMemo(() => {
    const res = normalizeGenUiSpec(parsedSpec);
    if (!res.ok) return res;
    const { spec } = repairAndValidateGenUiSpec(res.value);
    return { ...res, value: spec };
  }, [parsedSpec]);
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

/** Renders a fenced ```gen-ui block progressively as JSONL or complete JSON arrives, with auto-repair on close. */
export const GenUiInlineCard: React.FC<{
  raw: string;
  streaming?: boolean;
  className?: string;
}> = ({ raw, streaming = false, className }) => {
  const parsed = useMemo(() => {
    const res = parseGenUiStream(raw, { closed: !streaming });
    if (!res.spec || streaming) return res;
    const { spec } = repairAndValidateGenUiSpec(res.spec);
    return spec === res.spec ? res : { ...res, spec };
  }, [raw, streaming]);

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
  useBrowserOcclusion(Boolean(activeCanvas));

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
              tools={activeCanvas.tools}
              dataSource={activeCanvas.dataSource}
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
