/**
 * Semantic theme-aware Chart renderer for declarative GenUI.
 * Uses installed beUI `@beui/bar-chart` and `@beui/donut-chart` for bar/stacked/horizontal/pie/donut,
 * plus a crisp semantic SVG polyline/area chart for `line` and `area`.
 */
import React, { useMemo, useState } from "react";
import {
  BarChart,
  BarChartLegend,
  BarChartPlot,
  BarChartTooltip,
  type BarChartSeries,
} from "@/components/charts/bar-chart";
import {
  DonutChart,
  DonutChartCenter,
  DonutChartLegend,
  DonutChartPlot,
  type DonutSegment,
} from "@/components/charts/donut-chart";

const SEMANTIC_PALETTE = [
  "hsl(var(--primary))",
  "hsl(var(--signal))",
  "hsl(var(--success))",
  "hsl(var(--warning))",
  "hsl(var(--destructive))",
  "hsl(var(--muted-foreground))",
] as const;

function pickSeriesColor(index: number): string {
  return SEMANTIC_PALETTE[index % SEMANTIC_PALETTE.length]!;
}

function asNum(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

function formatCompact(v: number): string {
  if (!Number.isFinite(v)) return "0";
  const abs = Math.abs(v);
  if (abs >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (abs >= 10_000) return `${(v / 1_000).toFixed(1)}K`;
  if (Number.isInteger(v)) return v.toLocaleString("en-US");
  return v.toFixed(1);
}

interface NormalizedChartInput {
  chartType: "bar" | "stackedBar" | "horizontalBar" | "donut" | "pie" | "line" | "area";
  title?: string;
  categories: string[];
  series: BarChartSeries[];
  segments: DonutSegment[];
}

function normalizeChartProps(props: Record<string, unknown>): NormalizedChartInput {
  const rawType = String(props.chartType ?? props.type ?? "bar").trim();
  const chartType: NormalizedChartInput["chartType"] =
    rawType === "stackedBar" ||
    rawType === "horizontalBar" ||
    rawType === "donut" ||
    rawType === "pie" ||
    rawType === "line" ||
    rawType === "area"
      ? rawType
      : "bar";

  const title = typeof props.title === "string" && props.title.trim() ? props.title.trim() : undefined;

  // Support `{ categories, series }` OR flat `{ data: [{ label/name, value, ... }] }`
  const rawCategories = Array.isArray(props.categories)
    ? props.categories.map((c) => String(c))
    : Array.isArray(props.labels)
      ? props.labels.map((c) => String(c))
      : [];

  const rawSeries = Array.isArray(props.series) ? props.series : [];
  const rawData = Array.isArray(props.data) ? props.data : [];

  let categories: string[] = [...rawCategories];
  const series: BarChartSeries[] = [];
  const segments: DonutSegment[] = [];

  if (rawSeries.length > 0) {
    rawSeries.forEach((item, idx) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return;
      const rec = item as Record<string, unknown>;
      const vals = Array.isArray(rec.values)
        ? rec.values.map(asNum)
        : Array.isArray(rec.data)
          ? rec.data.map(asNum)
          : [];
      const name = String(rec.name ?? rec.label ?? `系列 ${idx + 1}`);
      series.push({
        id: String(rec.id ?? `series-${idx}`),
        name,
        color: pickSeriesColor(idx),
        values: vals,
      });
    });
    if (categories.length === 0 && series[0]) {
      categories = series[0].values.map((_, i) => `#${i + 1}`);
    }
    if (series[0]) {
      categories.forEach((cat, idx) => {
        const value = Math.max(0, series[0]!.values[idx] ?? 0);
        if (value > 0) {
          segments.push({
            id: `seg-${idx}`,
            name: cat,
            value,
            color: pickSeriesColor(idx),
          });
        }
      });
    }
  } else if (rawData.length > 0) {
    const vals: number[] = [];
    rawData.forEach((row, idx) => {
      if (!row || typeof row !== "object" || Array.isArray(row)) return;
      const rec = row as Record<string, unknown>;
      const label = String(rec.label ?? rec.name ?? rec.x ?? rec.category ?? `#${idx + 1}`);
      const value = asNum(rec.value ?? rec.y ?? rec.count ?? rec.amount);
      categories.push(label);
      vals.push(value);
      if (value > 0) {
        segments.push({
          id: `seg-${idx}`,
          name: label,
          value,
          color: pickSeriesColor(idx),
        });
      }
    });
    series.push({
      id: "value",
      name: title ?? "数值",
      color: pickSeriesColor(0),
      values: vals,
    });
  }

  return { chartType, title, categories, series, segments };
}

const SemanticLineChart: React.FC<{
  categories: string[];
  series: BarChartSeries[];
  area?: boolean;
  title?: string;
}> = ({ categories, series, area, title }) => {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const width = 560;
  const height = 180;
  const pad = { top: 16, right: 16, bottom: 26, left: 42 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const allValues = series.flatMap((s) => s.values.filter((v): v is number => typeof v === "number"));
  const minVal = Math.min(0, ...allValues);
  const maxVal = Math.max(1, ...allValues);
  const range = Math.max(1e-6, maxVal - minVal);
  const count = Math.max(1, categories.length);

  const xAt = (i: number) => pad.left + (count === 1 ? plotW / 2 : (i / (count - 1)) * plotW);
  const yAt = (v: number) => pad.top + plotH - ((v - minVal) / range) * plotH;
  const baseY = yAt(Math.max(0, minVal));

  const ticks = [minVal, minVal + range / 2, maxVal];
  const labelStep = Math.max(1, Math.ceil(categories.length / 6));

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (count === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width) return;
    const svgX = ((e.clientX - rect.left) / rect.width) * width;
    const ratio = count === 1 ? 0 : (svgX - pad.left) / plotW;
    const idx = Math.max(0, Math.min(count - 1, Math.round(ratio * (count - 1))));
    setHoverIdx(idx);
  };

  const activeX = hoverIdx !== null ? xAt(hoverIdx) : null;

  return (
    <div className="relative space-y-2">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={title ?? "趋势图"}
        className="w-full overflow-visible"
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setHoverIdx(null)}
      >
        {ticks.map((t, idx) => {
          const y = yAt(t);
          return (
            <g key={idx}>
              <line
                x1={pad.left}
                x2={width - pad.right}
                y1={y}
                y2={y}
                stroke="hsl(var(--border))"
                strokeDasharray="3 3"
              />
              <text
                x={pad.left - 6}
                y={y + 3}
                textAnchor="end"
                fontSize={10}
                fill="hsl(var(--muted-foreground))"
              >
                {formatCompact(t)}
              </text>
            </g>
          );
        })}

        {activeX !== null && (
          <line
            x1={activeX}
            x2={activeX}
            y1={pad.top}
            y2={pad.top + plotH}
            stroke="hsl(var(--primary) / 0.45)"
            strokeWidth={1}
            strokeDasharray="2 2"
          />
        )}

        {series.map((s) => {
          const pts = s.values
            .map((v, i) => (typeof v === "number" ? { x: xAt(i), y: yAt(v), v, i } : null))
            .filter((p): p is { x: number; y: number; v: number; i: number } => p !== null);
          if (pts.length === 0) return null;
          const linePath = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
          const areaPath =
            area && pts.length > 1
              ? `${linePath} L${pts[pts.length - 1]!.x.toFixed(1)},${baseY.toFixed(1)} L${pts[0]!.x.toFixed(1)},${baseY.toFixed(1)} Z`
              : null;

          return (
            <g key={s.id}>
              {areaPath && <path d={areaPath} fill={s.color} fillOpacity={0.14} />}
              <path d={linePath} fill="none" stroke={s.color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
              {pts.map((p) => {
                const isActive = hoverIdx === p.i;
                return (
                  <circle
                    key={p.i}
                    cx={p.x}
                    cy={p.y}
                    r={isActive ? 4.5 : 2.8}
                    fill={s.color}
                    stroke={isActive ? "hsl(var(--background))" : undefined}
                    strokeWidth={isActive ? 1.5 : 0}
                  >
                    <title>{`${s.name} · ${categories[p.i] ?? ""}: ${formatCompact(p.v)}`}</title>
                  </circle>
                );
              })}
            </g>
          );
        })}

        {categories.map((cat, i) => {
          if (i % labelStep !== 0 && i !== categories.length - 1) return null;
          return (
            <text
              key={i}
              x={xAt(i)}
              y={height - 6}
              textAnchor="middle"
              fontSize={10}
              fill={hoverIdx === i ? "hsl(var(--foreground))" : "hsl(var(--muted-foreground))"}
              fontWeight={hoverIdx === i ? 600 : 400}
            >
              {cat.length > 12 ? `${cat.slice(0, 11)}…` : cat}
            </text>
          );
        })}
      </svg>

      {hoverIdx !== null && (
        <div
          data-slot="line-chart-tooltip"
          className="pointer-events-none absolute right-2 top-1 z-10 rounded-lg border border-border/80 bg-popover/95 px-2.5 py-1.5 text-[11px] text-popover-foreground shadow-sm backdrop-blur-xs"
        >
          <p className="mb-1 font-medium text-foreground">{categories[hoverIdx] ?? `#${hoverIdx + 1}`}</p>
          <div className="space-y-0.5">
            {series.map((s) => {
              const v = s.values[hoverIdx];
              if (typeof v !== "number") return null;
              return (
                <div key={s.id} className="flex items-center justify-between gap-3 font-mono tabular-nums">
                  <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                    <span className="size-1.5 rounded-full" style={{ backgroundColor: s.color }} />
                    {s.name}
                  </span>
                  <span className="font-medium text-foreground">{formatCompact(v)}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {series.length > 1 && (
        <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
          {series.map((s) => (
            <span key={s.id} className="inline-flex items-center gap-1.5">
              <span className="size-2 rounded-full" style={{ backgroundColor: s.color }} />
              {s.name}
            </span>
          ))}
        </div>
      )}
    </div>
  );
};

export const GenUiChartView: React.FC<{ props: Record<string, unknown> }> = ({ props }) => {
  const model = useMemo(() => normalizeChartProps(props), [props]);

  if (model.categories.length === 0 || model.series.length === 0) {
    return (
      <div className="rounded-lg border border-border/60 bg-muted/30 px-3 py-5 text-center text-xs text-muted-foreground">
        暂无图表数据
      </div>
    );
  }

  return (
    <div className="space-y-2 rounded-xl border border-border/60 bg-card/60 p-3">
      {model.title && <p className="text-xs font-medium text-foreground">{model.title}</p>}
      {model.chartType === "donut" || model.chartType === "pie" ? (
        model.segments.length === 0 ? (
          <p className="py-4 text-center text-xs text-muted-foreground">暂无正值分布数据</p>
        ) : (
          <DonutChart
            segments={model.segments}
            thickness={model.chartType === "pie" ? 42 : 20}
            gap={3}
            label={model.title ?? "占比分布"}
            formatValue={formatCompact}
            labels={{ total: "总计" }}
          >
            <div className="grid items-center gap-3 sm:grid-cols-[minmax(0,11rem)_1fr]">
              <DonutChartPlot className="max-w-44">
                <DonutChartCenter totalLabel="合计" />
              </DonutChartPlot>
              <DonutChartLegend className="space-y-0.5" />
            </div>
          </DonutChart>
        )
      ) : model.chartType === "line" || model.chartType === "area" ? (
        <SemanticLineChart
          categories={model.categories}
          series={model.series}
          area={model.chartType === "area"}
          title={model.title}
        />
      ) : (
        <BarChart
          series={model.series}
          categories={model.categories}
          layout={model.chartType === "stackedBar" ? "stacked" : "grouped"}
          orientation={model.chartType === "horizontalBar" ? "horizontal" : "vertical"}
          label={model.title ?? "柱状图"}
          formatValue={formatCompact}
          formatTick={formatCompact}
          labels={{ noData: "暂无图表数据", total: "合计" }}
        >
          <BarChartPlot
            height={
              model.chartType === "horizontalBar"
                ? Math.max(140, Math.min(340, model.categories.length * 34))
                : 190
            }
          />
          <BarChartTooltip />
          {model.series.length > 1 && <BarChartLegend />}
        </BarChart>
      )}
    </div>
  );
};
