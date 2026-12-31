/**
 * AutumnFlow extension catalog layered cleanly over `@yitom/genui-react`'s
 * `DEFAULT_GEN_UI_CATALOG` (33 built-in components + 14 native SVG charts).
 *
 * Keeps AutumnFlow's domain-specific strengths:
 * - `Heatmap`: 2D numeric matrix heatmap with diverging/sequential scales
 * - `Slider`: BeUI `InlineSlider` (`role="slider"`)
 * - `SvgVisual`: 48 KiB sanitized SVG + extended XML-safe interpolation + Copy/Export SVG
 * - `Compare`: supports BOTH AutumnFlow option cards (`metrics`/`pros`/`cons`) and `@yitom/genui-react` columns/rows
 * - `Chart`: bridges legacy `{ categories, series }` specs into `@yitom/genui-react`'s 14 interactive SVG charts
 * - `renderAutumnFlowMermaid`: lazy Mermaid diagram renderer slot for `Diagram`
 */
import React, { Suspense, lazy } from "react";
import { Check, XCircle } from "lucide-react";
import {
  DEFAULT_GEN_UI_CATALOG,
  createLazyGenUiCatalog,
  type GenUiCatalog,
  type GenUiComponentProps,
} from "@yitom/genui-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { InlineSlider } from "@/components/motion/range-slider-inline";
import {
  AUTUMNFLOW_GEN_UI_LIBRARY,
  type AutumnFlowGenUiExtensionName,
  type GenUiSpec,
} from "../../../../shared/gen-ui";
import { resolveGenUiValue } from "../../../../shared/gen-ui-expr";
import { asArray, asNum, asRecord, asStr } from "./gen-ui-primitives";
import { SvgVisualView } from "./gen-ui-visuals";

const AcpMermaidDiagram = lazy(() => import("../AcpMermaidDiagram"));

export function renderAutumnFlowMermaid(source: string): React.ReactNode {
  if (!source.trim()) return null;
  return (
    <Suspense
      fallback={
        <div className="rounded-xl border border-border/60 bg-muted/30 px-3 py-4 text-xs text-muted-foreground">
          图表加载中…
        </div>
      }
    >
      <AcpMermaidDiagram code={source} />
    </Suspense>
  );
}

function resolveStr(
  raw: unknown,
  scope: Record<string, unknown>,
  fallback = "",
): string {
  if (typeof raw === "string") {
    return asStr(resolveGenUiValue(raw, scope), fallback);
  }
  return asStr(raw, fallback);
}

const lazyExtensionCatalog = createLazyGenUiCatalog(AUTUMNFLOW_GEN_UI_LIBRARY, {
  Heatmap: () => import("./gen-ui-heatmap"),
});

/** Preload a registered lazy AutumnFlow GenUI extension chunk (deduplicated by `@yitom/genui-react` 0.2.0). */
export function preloadAutumnFlowGenUiComponent(
  name: AutumnFlowGenUiExtensionName,
): Promise<void> {
  return lazyExtensionCatalog.preload(name);
}

function isAutumnFlowExtensionName(name: string): name is AutumnFlowGenUiExtensionName {
  return Object.hasOwn(AUTUMNFLOW_GEN_UI_LIBRARY.definitions, name);
}

/** Eagerly warm up any lazy host extension components referenced by `spec`. */
export function preloadAutumnFlowGenUiExtensions(spec: GenUiSpec): void {
  const seen = new Set<string>();
  for (const el of Object.values(spec.elements)) {
    if (seen.has(el.type)) continue;
    if (isAutumnFlowExtensionName(el.type)) {
      seen.add(el.type);
      void lazyExtensionCatalog.preload(el.type).catch(() => {});
    }
  }
}

const AutumnFlowSliderComp: React.FC<GenUiComponentProps> = ({ id, props, runtime }) => {
  const fieldId = asStr(props.id, id);
  const label = resolveStr(props.label, runtime.resolvedState);
  const min = asNum(props.min, 0);
  const max = asNum(props.max, 100);
  const step = asNum(props.step, 1);
  const unit = asStr(props.unit);
  const val = asNum(runtime.state[fieldId] ?? props.defaultValue, min);
  const needsHeader = label.length > 12;

  if (needsHeader) {
    return (
      <div className="space-y-1 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-muted-foreground">{label}</span>
          <span className="font-mono text-xs font-medium tabular-nums text-foreground">
            {val}
            {unit}
          </span>
        </div>
        <InlineSlider
          label=""
          aria-label={label}
          min={min}
          max={max}
          step={step}
          value={val}
          disabled={Boolean(runtime.streaming)}
          onValueChange={(next) => runtime.setField(fieldId, next)}
          format={(v) => `${v}${unit}`}
          showTicks
          className="w-full"
        />
      </div>
    );
  }

  return (
    <InlineSlider
      label={label || fieldId}
      aria-label={label || fieldId}
      min={min}
      max={max}
      step={step}
      value={val}
      disabled={Boolean(runtime.streaming)}
      onValueChange={(next) => runtime.setField(fieldId, next)}
      format={(v) => `${v}${unit}`}
      showTicks
      className="w-full"
    />
  );
};

const AutumnFlowSvgVisualComp: React.FC<GenUiComponentProps> = ({ props, runtime }) => {
  const scope = runtime.resolvedState;
  const resolvedProps: Record<string, unknown> = {
    ...props,
    ...(typeof props.svg === "string"
      ? { svg: resolveGenUiValue(props.svg, scope, { escapeXml: true }) }
      : {}),
    ...(typeof props.content === "string"
      ? { content: resolveGenUiValue(props.content, scope, { escapeXml: true }) }
      : {}),
    ...(typeof props.title === "string" ? { title: resolveGenUiValue(props.title, scope) } : {}),
    ...(typeof props.caption === "string"
      ? { caption: resolveGenUiValue(props.caption, scope) }
      : {}),
  };
  return <SvgVisualView props={resolvedProps} />;
};

const DefaultCompareComp = DEFAULT_GEN_UI_CATALOG.Compare;

const AutumnFlowCompareComp: React.FC<GenUiComponentProps> = (componentProps) => {
  const { props, runtime } = componentProps;
  const items = asArray(props.items);
  const isOptionCardShape =
    items.length > 0 &&
    !Array.isArray(props.columns) &&
    items.some((raw) => {
      const rec = asRecord(raw);
      return Boolean(
        rec &&
          ("metrics" in rec ||
            "pros" in rec ||
            "cons" in rec ||
            "recommended" in rec ||
            ("title" in rec && !("left" in rec) && !("right" in rec))),
      );
    });

  if (!isOptionCardShape && DefaultCompareComp) {
    return <DefaultCompareComp {...componentProps} />;
  }

  const scope = runtime.resolvedState;
  return (
    <div className="grid gap-2.5 sm:grid-cols-2" data-testid="gen-ui-compare">
      {items.map((raw, idx) => {
        const rec = asRecord(raw);
        if (!rec) return null;
        const title = resolveStr(rec.title ?? rec.name, scope, `方案 ${idx + 1}`);
        const subtitle = resolveStr(rec.subtitle ?? rec.description, scope);
        const badge = resolveStr(rec.badge, scope);
        const pros = asArray(rec.pros).map((p) => resolveStr(p, scope));
        const cons = asArray(rec.cons).map((c) => resolveStr(c, scope));
        const metricEntries: Array<{ label: string; value: string }> = Array.isArray(rec.metrics)
          ? rec.metrics
              .map((m) => {
                const mRec = asRecord(m);
                if (!mRec) return null;
                const mLabel = resolveStr(mRec.label ?? mRec.key ?? mRec.name, scope);
                const mValue = resolveStr(mRec.value, scope);
                return mLabel || mValue ? { label: mLabel, value: mValue } : null;
              })
              .filter((m): m is { label: string; value: string } => m !== null)
          : asRecord(rec.metrics)
            ? Object.entries(asRecord(rec.metrics)!).map(([k, v]) => ({
                label: k,
                value: resolveStr(v, scope),
              }))
            : [];
        return (
          <div
            key={idx}
            className={cn(
              "space-y-2 rounded-xl border bg-card/70 p-3",
              rec.recommended ? "border-primary/60 ring-1 ring-primary/20" : "border-border/70",
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">{title}</span>
              {Boolean(badge || rec.recommended) && (
                <Badge variant={rec.recommended ? "default" : "outline"} className="text-[10px]">
                  {badge || "推荐"}
                </Badge>
              )}
            </div>
            {subtitle && <p className="text-[11px] text-muted-foreground">{subtitle}</p>}
            {metricEntries.length > 0 && (
              <dl className="grid grid-cols-2 gap-1.5 rounded-lg border border-border/50 bg-muted/30 p-2">
                {metricEntries.map((m, i) => (
                  <div key={i} className="min-w-0">
                    <dt className="truncate text-[10px] text-muted-foreground">{m.label}</dt>
                    <dd className="truncate font-mono text-xs font-medium tabular-nums text-foreground">
                      {m.value}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
            {pros.length > 0 && (
              <ul className="space-y-1 text-[11px] text-foreground/90">
                {pros.map((p, i) => (
                  <li key={i} className="flex items-start gap-1.5">
                    <Check className="mt-0.5 size-3 shrink-0 text-success" />
                    <span>{p}</span>
                  </li>
                ))}
              </ul>
            )}
            {cons.length > 0 && (
              <ul className="space-y-1 text-[11px] text-muted-foreground">
                {cons.map((c, i) => (
                  <li key={i} className="flex items-start gap-1.5">
                    <XCircle className="mt-0.5 size-3 shrink-0 text-destructive" />
                    <span>{c}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        );
      })}
    </div>
  );
};

const DefaultChartComp = DEFAULT_GEN_UI_CATALOG.Chart;
const DefaultTabsComp = DEFAULT_GEN_UI_CATALOG.Tabs;

/**
 * Bridges AutumnFlow's legacy `Tabs` shape (`props.items` and inline `content`
 * strings) onto `@yitom/genui-react`'s accessible `TabsComp` (`props.tabs` + `childNodes`).
 */
const AutumnFlowTabsComp: React.FC<GenUiComponentProps> = (componentProps) => {
  const { props, childNodes, runtime } = componentProps;
  const rawList = Array.isArray(props.tabs)
    ? props.tabs
    : Array.isArray(props.items)
      ? props.items
      : [];

  if (rawList.length === 0) {
    return DefaultTabsComp ? <DefaultTabsComp {...componentProps} /> : null;
  }

  const scope = runtime.resolvedState;
  const normalizedTabs = rawList.map((item, idx) => {
    if (typeof item === "string") {
      return { id: String(idx), label: resolveStr(item, scope, `标签 ${idx + 1}`), content: "" };
    }
    const rec = asRecord(item);
    return {
      id: asStr(rec?.id ?? rec?.value, String(idx)),
      label: resolveStr(rec?.label ?? rec?.title, scope, `标签 ${idx + 1}`),
      content: resolveStr(rec?.content ?? rec?.body, scope),
    };
  });

  const existingChildren = Array.isArray(childNodes) ? childNodes : [];
  const hasInlineContent = normalizedTabs.some((t, idx) => !existingChildren[idx] && t.content);
  const effectiveChildren = hasInlineContent
    ? normalizedTabs.map((t, idx) => {
        const existing = existingChildren[idx];
        if (existing !== undefined && existing !== null) return existing;
        return t.content ? (
          <div
            key={`inline-${t.id}`}
            className="rounded-lg border border-border/50 bg-card/50 px-3 py-2.5 text-xs leading-relaxed whitespace-pre-wrap text-foreground/90"
          >
            {t.content}
          </div>
        ) : null;
      })
    : childNodes;

  const adaptedProps = Array.isArray(props.tabs)
    ? props
    : { ...props, tabs: normalizedTabs.map(({ id, label }) => ({ id, label })) };

  return DefaultTabsComp ? (
    <DefaultTabsComp
      {...componentProps}
      props={adaptedProps}
      childNodes={effectiveChildren}
    />
  ) : null;
};

/**
 * Bridges AutumnFlow's legacy `{ categories, series: [{ name, data: number[] }] }`
 * format into `@yitom/genui-react`'s row-array format while preserving all 14
 * interactive SVG chart types and dynamic `chartType` / `data` expressions.
 */
const AutumnFlowChartComp: React.FC<GenUiComponentProps> = (componentProps) => {
  const { props, runtime } = componentProps;
  const resolvedType = resolveStr(
    props.chartType ?? props.kind ?? props.type,
    runtime.resolvedState,
    "bar",
  ).toLowerCase();
  const dataSlot = resolvedType.includes("bar") ? "bar-chart" : "gen-ui-chart";

  let adaptedProps = props;
  if (
    !Array.isArray(props.data) &&
    typeof props.data !== "string" &&
    Array.isArray(props.categories) &&
    Array.isArray(props.series)
  ) {
    const categories = props.categories.map((c) => String(c));
    const seriesList = props.series
      .map((s, idx) => {
        const rec = asRecord(s);
        if (!rec) return null;
        const name = asStr(rec.name ?? rec.label, `系列 ${idx + 1}`);
        const key = asStr(rec.key, `s${idx}`);
        const values = Array.isArray(rec.data) ? rec.data : [];
        return { key, label: name, values };
      })
      .filter(
        (s): s is { key: string; label: string; values: unknown[] } => s !== null,
      );

    if (categories.length > 0 && seriesList.length > 0) {
      const rows = categories.map((label, rowIdx) => {
        const row: Record<string, unknown> = { label };
        for (const s of seriesList) {
          row[s.key] = asNum(s.values[rowIdx], 0);
        }
        return row;
      });
      adaptedProps = {
        ...props,
        xKey: "label",
        data: rows,
        series: seriesList.map((s) => ({ key: s.key, label: s.label })),
      };
    }
  }

  return (
    <div data-slot={dataSlot} className="min-w-0">
      {DefaultChartComp ? <DefaultChartComp {...componentProps} props={adaptedProps} /> : null}
    </div>
  );
};

export const AUTUMNFLOW_GEN_UI_CATALOG: GenUiCatalog = {
  ...DEFAULT_GEN_UI_CATALOG,
  ...lazyExtensionCatalog.catalog,
  Slider: AutumnFlowSliderComp,
  SvgVisual: AutumnFlowSvgVisualComp,
  Compare: AutumnFlowCompareComp,
  Chart: AutumnFlowChartComp,
  Tabs: AutumnFlowTabsComp,
};

export const AUTUMNFLOW_FRAMED_TYPES: ReadonlySet<string> = new Set(["Heatmap"]);
