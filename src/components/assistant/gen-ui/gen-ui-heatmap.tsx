/**
 * Lazy-loaded AutumnFlow `Heatmap` GenUI extension component registered via
 * `@yitom/genui-react@0.2.0` `createLazyGenUiCatalog`.
 */
import React, { useMemo, useState } from "react";
import type { GenUiRenderers } from "@yitom/genui-react";
import { cn } from "@/lib/utils";
import type { AUTUMNFLOW_GEN_UI_DEFINITIONS } from "../../../../shared/gen-ui";
import { resolveGenUiValue } from "../../../../shared/gen-ui-expr";
import { asArray, asNum, asRecord, asStr } from "./gen-ui-primitives";

function resolveDeepWithExtendedExpr(
  value: unknown,
  scope: Record<string, unknown>,
  depth = 0,
): unknown {
  if (depth > 8) return value;
  if (typeof value === "string") {
    return resolveGenUiValue(value, scope);
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveDeepWithExtendedExpr(item, scope, depth + 1));
  }
  const rec = asRecord(value);
  if (rec) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      out[k] = resolveDeepWithExtendedExpr(v, scope, depth + 1);
    }
    return out;
  }
  return value;
}

function normalizeHeatmapMatrix(props: Record<string, unknown>): number[][] {
  const raw = props.values ?? props.matrix ?? props.data;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  if (Array.isArray(raw[0])) {
    return raw
      .filter((row): row is unknown[] => Array.isArray(row))
      .map((row) => row.map((cell) => asNum(cell, 0)));
  }
  const flat = raw.map((cell) => asNum(cell, 0));
  const explicitCols = Math.round(asNum(props.columns ?? props.cols, 0));
  const cols = explicitCols > 0 ? explicitCols : Math.max(1, Math.round(Math.sqrt(flat.length)));
  const rows: number[][] = [];
  for (let i = 0; i < flat.length; i += cols) {
    rows.push(flat.slice(i, i + cols));
  }
  return rows;
}

export const HeatmapView: React.FC<{ props: Record<string, unknown> }> = ({ props }) => {
  const [hovered, setHovered] = useState<{ r: number; c: number; v: number } | null>(null);
  const title = asStr(props.title);
  const caption = asStr(props.caption);
  const showValues = props.showValues !== false;
  const precision =
    typeof props.precision === "number" && Number.isFinite(props.precision)
      ? Math.max(0, Math.min(4, Math.trunc(props.precision)))
      : null;

  const matrix = useMemo(() => normalizeHeatmapMatrix(props), [props]);
  const colCount = useMemo(
    () => matrix.reduce((acc, row) => Math.max(acc, row.length), 0),
    [matrix],
  );
  const rowLabels = asArray(props.rowLabels).map((x) => asStr(x));
  const colLabels = asArray(props.colLabels).map((x) => asStr(x));

  const stats = useMemo(() => {
    let minVal = Infinity;
    let maxVal = -Infinity;
    for (const row of matrix) {
      for (const v of row) {
        if (v < minVal) minVal = v;
        if (v > maxVal) maxVal = v;
      }
    }
    if (!Number.isFinite(minVal)) minVal = 0;
    if (!Number.isFinite(maxVal)) maxVal = 1;
    const hasNegative = minVal < 0;
    const rawScale = asStr(props.scale);
    const scale: "diverging" | "sequential" =
      rawScale === "sequential" || rawScale === "diverging"
        ? rawScale
        : hasNegative
          ? "diverging"
          : "sequential";
    const explicitMin = typeof props.min === "number" && Number.isFinite(props.min) ? props.min : null;
    const explicitMax = typeof props.max === "number" && Number.isFinite(props.max) ? props.max : null;
    const min = explicitMin ?? minVal;
    const max = explicitMax ?? maxVal;
    const maxAbs = Math.max(1e-6, Math.abs(min), Math.abs(max));
    const span = Math.max(1e-6, max - min);
    return { scale, min, max, maxAbs, span };
  }, [matrix, props.scale, props.min, props.max]);

  if (matrix.length === 0 || colCount === 0) {
    return (
      <div className="rounded-xl border border-border/60 bg-muted/30 px-3 py-4 text-center text-xs text-muted-foreground">
        暂无热力图矩阵数据
      </div>
    );
  }

  const formatCell = (v: number): string => {
    if (precision !== null) return v.toFixed(precision);
    if (Number.isInteger(v)) return String(v);
    return String(Math.round(v * 10) / 10);
  };

  const cellStyle = (v: number): React.CSSProperties => {
    if (stats.scale === "diverging") {
      const ratio = Math.min(1, Math.abs(v) / stats.maxAbs);
      if (ratio < 0.015) {
        return { backgroundColor: "hsl(var(--muted) / 0.55)" };
      }
      const alpha = (0.14 + ratio * 0.72).toFixed(3);
      return {
        backgroundColor:
          v >= 0 ? `hsl(var(--warning) / ${alpha})` : `hsl(var(--signal) / ${alpha})`,
      };
    }
    const ratio = Math.max(0, Math.min(1, (v - stats.min) / stats.span));
    const alpha = (0.1 + ratio * 0.78).toFixed(3);
    return { backgroundColor: `hsl(var(--primary) / ${alpha})` };
  };

  const hasRowLabels = rowLabels.length > 0;
  const dense = colCount > 6;

  return (
    <figure
      data-slot="gen-ui-heatmap"
      className="space-y-2 rounded-xl border border-border/60 bg-card/60 p-3"
    >
      <div className="flex items-center justify-between gap-2">
        {title ? (
          <figcaption className="truncate text-xs font-medium text-foreground">{title}</figcaption>
        ) : (
          <span className="text-[11px] text-muted-foreground">
            {matrix.length} × {colCount} 矩阵
          </span>
        )}
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
          {hovered
            ? `${rowLabels[hovered.r] || `R${hovered.r}`}, ${colLabels[hovered.c] || `C${hovered.c}`} = ${formatCell(hovered.v)}`
            : stats.scale === "diverging"
              ? `±${formatCell(stats.maxAbs)}`
              : `${formatCell(stats.min)} ～ ${formatCell(stats.max)}`}
        </span>
      </div>

      <div className="overflow-x-auto">
        <div
          className="grid gap-1"
          style={{
            gridTemplateColumns: hasRowLabels
              ? `auto repeat(${colCount}, minmax(${dense ? "2rem" : "2.75rem"}, 1fr))`
              : `repeat(${colCount}, minmax(${dense ? "2rem" : "2.75rem"}, 1fr))`,
          }}
        >
          {colLabels.length > 0 && (
            <>
              {hasRowLabels && <div />}
              {Array.from({ length: colCount }, (_, c) => (
                <div
                  key={`col-${c}`}
                  className="truncate pb-0.5 text-center font-mono text-[10px] text-muted-foreground"
                >
                  {colLabels[c] ?? c}
                </div>
              ))}
            </>
          )}
          {matrix.map((row, r) => (
            <React.Fragment key={`row-${r}`}>
              {hasRowLabels && (
                <div className="flex items-center pr-1.5 font-mono text-[10px] text-muted-foreground">
                  {rowLabels[r] ?? r}
                </div>
              )}
              {Array.from({ length: colCount }, (_, c) => {
                const v = row[c] ?? 0;
                const isActive = hovered?.r === r && hovered?.c === c;
                return (
                  <div
                    key={`cell-${r}-${c}`}
                    style={cellStyle(v)}
                    onMouseEnter={() => setHovered({ r, c, v })}
                    onMouseLeave={() => setHovered(null)}
                    title={`(${r}, ${c}): ${v}`}
                    className={cn(
                      "flex items-center justify-center rounded-md border border-border/35 font-mono tabular-nums text-foreground transition-shadow",
                      dense ? "h-8 text-[10px]" : "h-11 text-xs font-medium",
                      isActive && "ring-1 ring-foreground/60",
                    )}
                  >
                    {showValues ? formatCell(v) : ""}
                  </div>
                );
              })}
            </React.Fragment>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-muted-foreground">
        {stats.scale === "diverging" ? (
          <div className="inline-flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <span className="size-2.5 rounded-xs bg-signal/75" />
              负值
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="size-2.5 rounded-xs bg-muted" />
              接近 0
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="size-2.5 rounded-xs bg-warning/75" />
              正值
            </span>
          </div>
        ) : (
          <div className="inline-flex items-center gap-2">
            <span>{formatCell(stats.min)}</span>
            <span className="h-2 w-16 rounded-full bg-gradient-to-r from-primary/15 to-primary/90" />
            <span>{formatCell(stats.max)}</span>
          </div>
        )}
        {caption && <span className="text-[11px]">{caption}</span>}
      </div>
    </figure>
  );
};

const AutumnFlowHeatmapExtension: GenUiRenderers<typeof AUTUMNFLOW_GEN_UI_DEFINITIONS>["Heatmap"] = ({
  props,
  runtime,
}) => {
  const resolved = asRecord(resolveDeepWithExtendedExpr(props, runtime.resolvedState)) ?? props;
  return <HeatmapView props={resolved} />;
};

export default AutumnFlowHeatmapExtension;
