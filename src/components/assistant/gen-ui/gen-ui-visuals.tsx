/**
 * Rich visual, code, math, tree, SVG, and heatmap renderers for Declarative GenUI.
 */
import React, { useEffect, useId, useMemo, useState } from "react";
import { Check, Copy, Download } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { sanitizeInlineSvg } from "./gen-ui-svg-sanitize";
import { asArray, asNum, asRecord, asStr } from "./gen-ui-primitives";

export const CodeBlockView: React.FC<{ props: Record<string, unknown> }> = ({ props }) => {
  const [copied, setCopied] = useState(false);
  const code = asStr(props.code ?? props.content);
  const language = asStr(props.language ?? props.lang, "text");
  const title = asStr(props.title);
  return (
    <div className="overflow-hidden rounded-xl border border-border/70 bg-muted/40">
      <div className="flex items-center justify-between border-b border-border/60 bg-background/60 px-3 py-1.5 text-[11px] text-muted-foreground">
        <span className="font-mono">{title || language}</span>
        <button
          type="button"
          onClick={() => {
            navigator.clipboard?.writeText(code).catch(() => {});
            setCopied(true);
            setTimeout(() => setCopied(false), 1400);
          }}
          className="inline-flex items-center gap-1 hover:text-foreground"
        >
          {copied ? <Check className="size-3 text-success" /> : <Copy className="size-3" />}
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      <pre className="max-h-72 overflow-auto p-3 font-mono text-xs leading-relaxed text-foreground">
        <code>{code}</code>
      </pre>
    </div>
  );
};

export const TreeNodeList: React.FC<{ nodes: unknown[]; depth?: number }> = ({ nodes, depth = 0 }) => {
  if (nodes.length === 0 || depth > 8) return null;
  return (
    <ul className={cn("space-y-1", depth > 0 && "ml-4 border-l border-border/60 pl-3")}>
      {nodes.map((raw, idx) => {
        const rec = asRecord(raw);
        if (!rec) {
          return (
            <li key={idx} className="text-xs text-foreground">
              {String(raw)}
            </li>
          );
        }
        const label = asStr(rec.label ?? rec.name ?? rec.title, `节点 ${idx + 1}`);
        const detail = asStr(rec.detail ?? rec.description);
        const badge = asStr(rec.badge);
        const sub = asArray(rec.children);
        return (
          <li key={idx} className="space-y-1">
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="size-1.5 rounded-full bg-primary/70" />
              <span className="font-medium text-foreground">{label}</span>
              {badge && (
                <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
                  {badge}
                </Badge>
              )}
              {detail && <span className="text-muted-foreground">{detail}</span>}
            </div>
            {sub.length > 0 && <TreeNodeList nodes={sub} depth={depth + 1} />}
          </li>
        );
      })}
    </ul>
  );
};

type KatexRenderToString = (
  tex: string,
  options?: {
    displayMode?: boolean;
    throwOnError?: boolean;
    strict?: boolean;
    trust?: boolean;
  },
) => string;

let cachedKatexRender: KatexRenderToString | null = null;
let inflightKatexLoad: Promise<KatexRenderToString | null> | null = null;

function loadKatexRenderer(): Promise<KatexRenderToString | null> {
  if (cachedKatexRender) return Promise.resolve(cachedKatexRender);
  if (!inflightKatexLoad) {
    inflightKatexLoad = Promise.all([
      import("katex"),
      import("katex/dist/katex.min.css"),
    ])
      .then(([mod]) => {
        const render =
          typeof mod.default?.renderToString === "function"
            ? mod.default.renderToString
            : typeof mod.renderToString === "function"
              ? mod.renderToString
              : null;
        cachedKatexRender = render;
        return render;
      })
      .catch(() => null);
  }
  return inflightKatexLoad;
}

export const GenUiMathView: React.FC<{ props: Record<string, unknown> }> = ({ props }) => {
  const formula = asStr(props.formula ?? props.expression ?? props.content).trim();
  const displayMode = props.inline !== true;
  const [renderFn, setRenderFn] = useState<KatexRenderToString | null>(() => cachedKatexRender);

  useEffect(() => {
    if (renderFn || !formula) return;
    let active = true;
    void loadKatexRenderer().then((loaded) => {
      if (active && loaded) setRenderFn(() => loaded);
    });
    return () => {
      active = false;
    };
  }, [renderFn, formula]);

  const renderedHtml = useMemo(() => {
    if (!formula || !renderFn) return null;
    try {
      return renderFn(formula, {
        displayMode,
        throwOnError: false,
        strict: false,
        trust: false,
      });
    } catch {
      return null;
    }
  }, [formula, renderFn, displayMode]);

  if (renderedHtml) {
    return (
      <div
        className="overflow-x-auto rounded-xl border border-border/60 bg-muted/40 px-3 py-2.5 text-center text-sm text-foreground"
        dangerouslySetInnerHTML={{ __html: renderedHtml }}
      />
    );
  }

  return (
    <div className="overflow-x-auto rounded-xl border border-border/60 bg-muted/40 px-3 py-2.5 text-center font-mono text-sm text-foreground">
      {formula}
    </div>
  );
};

export const SvgVisualView: React.FC<{ props: Record<string, unknown> }> = ({ props }) => {
  const reactId = useId();
  const [copied, setCopied] = useState(false);
  const rawSvg = asStr(props.svg ?? props.content);
  const title = asStr(props.title);
  const caption = asStr(props.caption);
  const maxHeight = Math.max(64, Math.min(640, asNum(props.maxHeight, 360)));

  const sanitized = useMemo(
    () => sanitizeInlineSvg(rawSvg, { idPrefix: `gsvg${reactId}` }),
    [rawSvg, reactId],
  );

  if (!sanitized.ok) {
    return (
      <div className="rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
        矢量图已拦截：{sanitized.reason}
      </div>
    );
  }

  const handleCopy = () => {
    navigator.clipboard?.writeText(sanitized.svg).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  const handleDownload = () => {
    const blob = new Blob([sanitized.svg], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const safeName = (title || "visual").replace(/[^\p{L}\p{N}_-]+/gu, "_").slice(0, 48) || "visual";
    a.href = url;
    a.download = `${safeName}.svg`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <figure className="space-y-1.5 rounded-xl border border-border/60 bg-card/60 p-3">
      <div className="flex items-center justify-between gap-2">
        {title ? (
          <figcaption className="truncate text-xs font-medium text-foreground">{title}</figcaption>
        ) : (
          <span />
        )}
        <div className="flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
          <button
            type="button"
            onClick={handleCopy}
            title="复制 SVG 源码"
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 transition-colors hover:bg-muted hover:text-foreground"
          >
            {copied ? <Check className="size-3 text-success" /> : <Copy className="size-3" />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
          <button
            type="button"
            onClick={handleDownload}
            title="导出 SVG 文件"
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 transition-colors hover:bg-muted hover:text-foreground"
          >
            <Download className="size-3" />
            <span>导出</span>
          </button>
        </div>
      </div>
      <div
        data-slot="gen-ui-svg-canvas"
        className="flex w-full items-center justify-center overflow-hidden [&_svg]:max-h-full [&_svg]:w-full"
        style={{ maxHeight }}
        dangerouslySetInnerHTML={{ __html: sanitized.svg }}
      />
      {caption && <p className="text-[11px] text-muted-foreground">{caption}</p>}
    </figure>
  );
};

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
  const cols =
    explicitCols > 0
      ? explicitCols
      : Math.max(1, Math.round(Math.sqrt(flat.length)));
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
        backgroundColor: v >= 0 ? `hsl(var(--warning) / ${alpha})` : `hsl(var(--signal) / ${alpha})`,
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
