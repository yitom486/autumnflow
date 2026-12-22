/**
 * Built-in 33-component semantic catalog for AutumnFlow Declarative Generative UI.
 * All visual styles use semantic Tailwind theme tokens and installed beUI/shadcn primitives.
 */
import React, { lazy, Suspense, useEffect, useId, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Info,
  RotateCw,
  Sparkles,
  XCircle,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { InlineSlider } from "@/components/motion/range-slider-inline";
import {
  Select as MotionSelect,
  SelectContent as MotionSelectContent,
  SelectItem as MotionSelectItem,
  SelectTrigger as MotionSelectTrigger,
  SelectValue as MotionSelectValue,
} from "@/components/motion/select";
import { Switch } from "@/components/motion/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/motion/tabs";
import { GenUiChartView } from "./gen-ui-charts";
import { sanitizeInlineSvg } from "./gen-ui-svg-sanitize";

const AcpMermaidDiagram = lazy(() => import("../AcpMermaidDiagram"));

export interface GenUiRenderRuntime {
  state: Record<string, unknown>;
  scope: Record<string, unknown>;
  setStateValue: (key: string, value: unknown) => void;
  resetState: () => void;
  submit: (extraPayload?: Record<string, unknown>, buttonLabel?: string) => void;
  renderChild: (id: string, depth: number) => React.ReactNode;
}

export interface GenUiElementRenderArgs {
  id: string;
  type: string;
  props: Record<string, unknown>;
  children: string[];
  depth: number;
  runtime: GenUiRenderRuntime;
}

function asStr(v: unknown, fallback = ""): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return fallback;
}

function asNum(v: unknown, fallback = 0): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function gapClass(gap: unknown): string {
  if (typeof gap === "number" && Number.isFinite(gap)) {
    if (gap <= 8) return "gap-2";
    if (gap >= 16) return "gap-4";
    return "gap-3";
  }
  if (gap === "xs" || gap === "sm") return "gap-2";
  if (gap === "lg") return "gap-4";
  return "gap-3";
}

function badgeVariant(
  tone: unknown,
): "default" | "secondary" | "destructive" | "outline" | "success" | "warning" | "neutral" {
  if (tone === "success" || tone === "good") return "success";
  if (tone === "warning" || tone === "warn") return "warning";
  if (tone === "destructive" || tone === "danger" || tone === "error") return "destructive";
  if (tone === "secondary") return "secondary";
  if (tone === "neutral") return "neutral";
  if (tone === "default" || tone === "primary") return "default";
  return "outline";
}

const FlipCardItem: React.FC<{ props: Record<string, unknown> }> = ({ props }) => {
  const [flipped, setFlipped] = useState(false);
  const front = asStr(props.front ?? props.question ?? props.title);
  const back = asStr(props.back ?? props.answer ?? props.detail);
  const hint = asStr(props.hint);
  return (
    <button
      type="button"
      onClick={() => setFlipped((prev) => !prev)}
      className="w-full rounded-xl border border-border bg-card/70 p-3.5 text-left transition-colors hover:bg-muted/40"
    >
      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span>{flipped ? "背面答案" : "正面问题"}</span>
        <span className="inline-flex items-center gap-1">
          <RotateCw className="size-3" />
          点击翻转
        </span>
      </div>
      <p className="mt-2 whitespace-pre-wrap text-sm font-medium text-foreground">
        {flipped ? back || "（无背面内容）" : front || "（无正面内容）"}
      </p>
      {!flipped && hint && <p className="mt-1.5 text-xs text-muted-foreground">{hint}</p>}
    </button>
  );
};

const AccordionItemView: React.FC<{ props: Record<string, unknown> }> = ({ props }) => {
  const items = asArray(props.items);
  const [openIdx, setOpenIdx] = useState<number | null>(
    typeof props.defaultOpenIndex === "number" ? props.defaultOpenIndex : 0,
  );
  if (items.length === 0) return null;
  return (
    <div className="divide-y divide-border/70 rounded-xl border border-border/70 bg-card/60">
      {items.map((raw, idx) => {
        const rec = asRecord(raw);
        const title = asStr(rec?.title ?? rec?.label ?? `条目 ${idx + 1}`);
        const content = asStr(rec?.content ?? rec?.body ?? rec?.description);
        const isOpen = openIdx === idx;
        return (
          <div key={idx}>
            <button
              type="button"
              onClick={() => setOpenIdx(isOpen ? null : idx)}
              aria-expanded={isOpen}
              className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-xs font-medium text-foreground hover:bg-muted/40"
            >
              <span>{title}</span>
              {isOpen ? (
                <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
              )}
            </button>
            {isOpen && (
              <div className="px-3 pb-3 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
                {content}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};

const CodeBlockView: React.FC<{ props: Record<string, unknown> }> = ({ props }) => {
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

const QuizView: React.FC<{
  id: string;
  props: Record<string, unknown>;
  runtime: GenUiRenderRuntime;
}> = ({ id, props, runtime }) => {
  const fieldId = asStr(props.id, id);
  const question = asStr(props.question ?? props.title);
  const options = asArray(props.options).map((o, idx) => {
    const rec = asRecord(o);
    if (rec) {
      return {
        value: asStr(rec.value ?? rec.id ?? rec.label, String(idx)),
        label: asStr(rec.label ?? rec.text ?? rec.value, `选项 ${idx + 1}`),
      };
    }
    return { value: String(o), label: String(o) };
  });
  const answer = props.answer !== undefined ? String(props.answer) : undefined;
  const explanation = asStr(props.explanation);
  const picked = runtime.state[fieldId] !== undefined ? String(runtime.state[fieldId]) : null;
  const isCorrect = picked !== null && answer !== undefined && picked === answer;

  return (
    <div className="space-y-2.5 rounded-xl border border-border/70 bg-card/70 p-3.5">
      {question && <p className="text-sm font-medium text-foreground">{question}</p>}
      <div className="space-y-1.5">
        {options.map((opt) => {
          const selected = picked === opt.value;
          const showResult = picked !== null && answer !== undefined;
          const rightChoice = showResult && opt.value === answer;
          const wrongPick = showResult && selected && opt.value !== answer;
          return (
            <button
              key={opt.value}
              type="button"
              onClick={() => runtime.setStateValue(fieldId, opt.value)}
              className={cn(
                "flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-xs transition-colors",
                selected ? "border-primary bg-primary/10 text-foreground" : "border-border/70 bg-background/50 hover:bg-muted/50",
                rightChoice && "border-success bg-success/10 text-foreground",
                wrongPick && "border-destructive bg-destructive/10 text-destructive",
              )}
            >
              <span>{opt.label}</span>
              {rightChoice && <CheckCircle2 className="size-3.5 shrink-0 text-success" />}
              {wrongPick && <XCircle className="size-3.5 shrink-0 text-destructive" />}
            </button>
          );
        })}
      </div>
      {picked !== null && answer !== undefined && (
        <div
          className={cn(
            "rounded-lg px-2.5 py-2 text-xs",
            isCorrect ? "bg-success/10 text-success" : "bg-warning/10 text-warning",
          )}
        >
          <span className="font-medium">{isCorrect ? "回答正确" : `正确答案：${answer}`}</span>
          {explanation && <p className="mt-1 text-foreground/85">{explanation}</p>}
        </div>
      )}
    </div>
  );
};

const TreeNodeList: React.FC<{ nodes: unknown[]; depth?: number }> = ({ nodes, depth = 0 }) => {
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

const GenUiMathView: React.FC<{ props: Record<string, unknown> }> = ({ props }) => {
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

const SvgVisualView: React.FC<{ props: Record<string, unknown> }> = ({ props }) => {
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

const HeatmapView: React.FC<{ props: Record<string, unknown> }> = ({ props }) => {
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

const GenUiTabsView: React.FC<{
  id: string;
  props: Record<string, unknown>;
  children: string[];
  depth: number;
  runtime: GenUiRenderRuntime;
}> = ({ id, props, children, depth, runtime }) => {
  const items = asArray(props.items)
    .map((raw, idx) => {
      const rec = asRecord(raw);
      if (!rec) return null;
      return {
        value: asStr(rec.id ?? rec.value, `tab-${idx}`),
        label: asStr(rec.label ?? rec.title, `标签 ${idx + 1}`),
        content: asStr(rec.content ?? rec.body),
        childId: asStr(rec.childId ?? rec.child),
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  const tabsList =
    items.length > 0
      ? items
      : children.map((childId, idx) => ({
          value: childId,
          label: `视图 ${idx + 1}`,
          content: "",
          childId,
        }));

  const stateKey = asStr(props.id, id);
  const defaultTab = asStr(props.defaultValue, tabsList[0]?.value ?? "");
  const [localTab, setLocalTab] = useState(defaultTab);
  const activeTab =
    typeof runtime.state[stateKey] === "string" &&
    tabsList.some((t) => t.value === runtime.state[stateKey])
      ? String(runtime.state[stateKey])
      : tabsList.some((t) => t.value === localTab)
        ? localTab
        : (tabsList[0]?.value ?? "");

  if (tabsList.length === 0) return null;

  return (
    <Tabs
      value={activeTab}
      onValueChange={(next) => {
        setLocalTab(next);
        if (props.id) runtime.setStateValue(stateKey, next);
      }}
      variant="segment"
      className="space-y-2.5"
    >
      <TabsList className="border border-border/70 bg-muted/40 p-0.5">
        {tabsList.map((tab) => (
          <TabsTrigger key={tab.value} value={tab.value} className="px-2.5 py-1 text-xs">
            {tab.label}
          </TabsTrigger>
        ))}
      </TabsList>
      {tabsList.map((tab, idx) => (
        <TabsContent key={tab.value} value={tab.value} className="mt-0">
          {tab.childId ? (
            runtime.renderChild(tab.childId, depth + 1)
          ) : children[idx] ? (
            runtime.renderChild(children[idx]!, depth + 1)
          ) : (
            <p className="whitespace-pre-wrap text-xs leading-relaxed text-foreground/90">
              {tab.content}
            </p>
          )}
        </TabsContent>
      ))}
    </Tabs>
  );
};

export function renderGenUiElement(args: GenUiElementRenderArgs): React.ReactNode {
  const { id, type, props, children, depth, runtime } = args;

  const renderChildren = () => children.map((cid) => runtime.renderChild(cid, depth + 1));

  switch (type) {
    case "Stack": {
      const horizontal = props.direction === "horizontal" || props.direction === "row";
      return (
        <div
          className={cn(
            "flex min-w-0",
            horizontal ? "flex-wrap items-center" : "flex-col",
            gapClass(props.gap),
          )}
        >
          {renderChildren()}
        </div>
      );
    }

    case "Grid": {
      const cols = Math.max(1, Math.min(4, Math.round(asNum(props.columns, 2))));
      const colClass =
        cols === 1
          ? "grid-cols-1"
          : cols === 2
            ? "grid-cols-1 sm:grid-cols-2"
            : cols === 3
              ? "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3"
              : "grid-cols-1 sm:grid-cols-2 lg:grid-cols-4";
      return <div className={cn("grid min-w-0", colClass, gapClass(props.gap))}>{renderChildren()}</div>;
    }

    case "Card": {
      const title = asStr(props.title);
      const description = asStr(props.description ?? props.summary);
      return (
        <Card size="sm" className="min-w-0 gap-2 py-3">
          {(title || description) && (
            <CardHeader className="pb-0">
              {title && <CardTitle className="text-xs font-semibold">{title}</CardTitle>}
              {description && <CardDescription className="text-[11px]">{description}</CardDescription>}
            </CardHeader>
          )}
          <CardContent className="space-y-2">{renderChildren()}</CardContent>
        </Card>
      );
    }

    case "Tabs":
      return (
        <GenUiTabsView
          id={id}
          props={props}
          children={children}
          depth={depth}
          runtime={runtime}
        />
      );

    case "Accordion":
      return <AccordionItemView props={props} />;

    case "Stepper": {
      const steps = asArray(props.steps ?? props.items);
      return (
        <ol className="space-y-2">
          {steps.map((raw, idx) => {
            const rec = asRecord(raw);
            const title = asStr(rec?.title ?? rec?.label, `步骤 ${idx + 1}`);
            const desc = asStr(rec?.description ?? rec?.detail);
            const status = asStr(rec?.status, "pending");
            return (
              <li key={idx} className="flex items-start gap-2.5 text-xs">
                <span
                  className={cn(
                    "mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border font-mono text-[10px]",
                    status === "done" || status === "completed"
                      ? "border-success bg-success/15 text-success"
                      : status === "active" || status === "in_progress"
                        ? "border-primary bg-primary/15 text-primary"
                        : "border-border bg-muted text-muted-foreground",
                  )}
                >
                  {status === "done" || status === "completed" ? (
                    <Check className="size-3" />
                  ) : (
                    idx + 1
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-foreground">{title}</p>
                  {desc && <p className="mt-0.5 text-[11px] text-muted-foreground">{desc}</p>}
                </div>
              </li>
            );
          })}
        </ol>
      );
    }

    case "Separator":
      return <hr className="border-t border-border/70" />;

    case "Text": {
      const content = asStr(props.content ?? props.text ?? props.value);
      const variant = asStr(props.variant, "body");
      return (
        <p
          className={cn(
            "whitespace-pre-wrap break-words",
            variant === "title" && "text-sm font-semibold text-foreground",
            variant === "subtitle" && "text-xs font-medium text-foreground/90",
            variant === "muted" && "text-[11px] text-muted-foreground",
            variant === "code" && "rounded-md bg-muted/60 px-2 py-1 font-mono text-xs text-foreground",
            variant === "body" && "text-xs leading-relaxed text-foreground/90",
          )}
        >
          {content}
        </p>
      );
    }

    case "Badge": {
      const text = asStr(props.text ?? props.label ?? props.value);
      return <Badge variant={badgeVariant(props.tone ?? props.variant)}>{text}</Badge>;
    }

    case "Callout": {
      const title = asStr(props.title);
      const content = asStr(props.content ?? props.text ?? props.description);
      const tone = asStr(props.tone ?? props.variant, "info");
      const Icon =
        tone === "success"
          ? CheckCircle2
          : tone === "warning"
            ? AlertTriangle
            : tone === "destructive" || tone === "error"
              ? XCircle
              : Info;
      return (
        <div
          className={cn(
            "flex items-start gap-2.5 rounded-xl border px-3 py-2.5 text-xs",
            tone === "success" && "border-success/35 bg-success/10 text-foreground",
            tone === "warning" && "border-warning/35 bg-warning/10 text-foreground",
            (tone === "destructive" || tone === "error") &&
              "border-destructive/35 bg-destructive/10 text-destructive",
            tone !== "success" &&
              tone !== "warning" &&
              tone !== "destructive" &&
              tone !== "error" &&
              "border-border bg-muted/40 text-foreground",
          )}
        >
          <Icon className="mt-0.5 size-4 shrink-0" />
          <div className="min-w-0 flex-1 space-y-0.5">
            {title && <p className="font-medium">{title}</p>}
            {content && <p className="leading-relaxed opacity-90">{content}</p>}
            {children.length > 0 && <div className="pt-1">{renderChildren()}</div>}
          </div>
        </div>
      );
    }

    case "Progress": {
      const label = asStr(props.label ?? props.title);
      const max = Math.max(1e-6, asNum(props.max, 100));
      const val = Math.max(0, Math.min(max, asNum(props.value, 0)));
      const pct = Math.round((val / max) * 100);
      return (
        <div className="space-y-1">
          <div className="flex items-center justify-between text-xs">
            <span className="text-muted-foreground">{label}</span>
            <span className="font-mono text-[11px] tabular-nums text-foreground">
              {asStr(props.displayValue, `${pct}%`)}
            </span>
          </div>
          <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-primary transition-[width] duration-200"
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>
      );
    }

    case "Metric": {
      const label = asStr(props.label ?? props.title);
      const value = asStr(props.value);
      const delta = asStr(props.delta ?? props.change);
      const hint = asStr(props.hint ?? props.description);
      const tone = asStr(props.tone);
      return (
        <div className="rounded-xl border border-border/70 bg-muted/30 px-3 py-2.5">
          <p className="text-[11px] text-muted-foreground">{label}</p>
          <div className="mt-1 flex min-w-0 items-baseline gap-2">
            <span
              className={cn(
                "min-w-0 break-all text-lg font-semibold tracking-tight tabular-nums text-foreground",
                tone === "success" && "text-success",
                tone === "warning" && "text-warning",
                tone === "destructive" && "text-destructive",
              )}
            >
              {value}
            </span>
            {delta && (
              <Badge variant={badgeVariant(tone)} className="h-4 px-1.5 text-[10px]">
                {delta}
              </Badge>
            )}
          </div>
          {hint && <p className="mt-1 truncate text-[11px] text-muted-foreground">{hint}</p>}
        </div>
      );
    }

    case "KeyValue": {
      const items = asArray(props.items);
      return (
        <dl className="divide-y divide-border/50 rounded-xl border border-border/60 bg-card/60 px-3 py-1">
          {items.map((raw, idx) => {
            const rec = asRecord(raw);
            if (!rec) return null;
            return (
              <div key={idx} className="flex items-start justify-between gap-3 py-1.5 text-xs">
                <dt className="shrink-0 text-muted-foreground">
                  {asStr(rec.key ?? rec.label ?? rec.name)}
                </dt>
                <dd className="min-w-0 text-right font-mono text-foreground">
                  {asStr(rec.value)}
                </dd>
              </div>
            );
          })}
        </dl>
      );
    }

    case "FlipCard":
      return <FlipCardItem props={props} />;

    case "Math":
      return <GenUiMathView props={props} />;

    case "Compare": {
      const items = asArray(props.items);
      return (
        <div className="grid gap-2.5 sm:grid-cols-2">
          {items.map((raw, idx) => {
            const rec = asRecord(raw);
            if (!rec) return null;
            const title = asStr(rec.title ?? rec.name, `方案 ${idx + 1}`);
            const subtitle = asStr(rec.subtitle ?? rec.description);
            const badge = asStr(rec.badge);
            const pros = asArray(rec.pros).map((p) => String(p));
            const cons = asArray(rec.cons).map((c) => String(c));
            const metricEntries: Array<{ label: string; value: string }> = Array.isArray(rec.metrics)
              ? rec.metrics
                  .map((m) => {
                    const mRec = asRecord(m);
                    if (!mRec) return null;
                    const mLabel = asStr(mRec.label ?? mRec.key ?? mRec.name);
                    const mValue = asStr(mRec.value);
                    return mLabel || mValue ? { label: mLabel, value: mValue } : null;
                  })
                  .filter((m): m is { label: string; value: string } => m !== null)
              : asRecord(rec.metrics)
                ? Object.entries(asRecord(rec.metrics)!).map(([k, v]) => ({
                    label: k,
                    value: asStr(v),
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
                        <XCircle className="mt-0.5 size-3 shrink-0 text-destructive/80" />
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
    }

    case "Matrix":
    case "Table": {
      const columns = asArray(props.columns).map((col, idx) => {
        const rec = asRecord(col);
        return rec
          ? { key: asStr(rec.key ?? rec.id ?? rec.label, String(idx)), label: asStr(rec.label ?? rec.title ?? rec.key) }
          : { key: String(col), label: String(col) };
      });
      const rows = asArray(props.rows ?? props.data);
      return (
        <div className="overflow-x-auto rounded-xl border border-border/70 bg-card/60">
          <table className="w-full border-collapse text-left text-xs">
            {columns.length > 0 && (
              <thead className="border-b border-border/70 bg-muted/40">
                <tr>
                  {columns.map((col) => (
                    <th key={col.key} className="px-3 py-2 font-medium text-muted-foreground">
                      {col.label}
                    </th>
                  ))}
                </tr>
              </thead>
            )}
            <tbody className="divide-y divide-border/50">
              {rows.map((row, rIdx) => {
                if (Array.isArray(row)) {
                  return (
                    <tr key={rIdx} className="hover:bg-muted/30">
                      {row.map((cell, cIdx) => (
                        <td key={cIdx} className="px-3 py-2 text-foreground/90 tabular-nums">
                          {asStr(cell)}
                        </td>
                      ))}
                    </tr>
                  );
                }
                const rec = asRecord(row);
                if (!rec) return null;
                return (
                  <tr key={rIdx} className="hover:bg-muted/30">
                    {columns.map((col) => (
                      <td key={col.key} className="px-3 py-2 text-foreground/90 tabular-nums">
                        {asStr(rec[col.key] ?? rec[col.label])}
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      );
    }

    case "Chart":
      return <GenUiChartView props={props} />;

    case "Diagram": {
      const code = asStr(props.code ?? props.mermaid ?? props.content);
      if (!code.trim()) return null;
      return (
        <Suspense
          fallback={
            <div className="rounded-xl border border-border/60 bg-muted/30 px-3 py-4 text-xs text-muted-foreground">
              图表加载中…
            </div>
          }
        >
          <AcpMermaidDiagram code={code} />
        </Suspense>
      );
    }

    case "Timeline": {
      const items = asArray(props.items);
      return (
        <ol className="relative space-y-3 border-l border-border/70 pl-4">
          {items.map((raw, idx) => {
            const rec = asRecord(raw);
            if (!rec) return null;
            const time = asStr(rec.time ?? rec.date);
            const title = asStr(rec.title ?? rec.label, `事件 ${idx + 1}`);
            const desc = asStr(rec.description ?? rec.detail);
            const status = asStr(rec.status);
            return (
              <li key={idx} className="relative text-xs">
                <span
                  className={cn(
                    "absolute -left-[21px] top-1 size-2.5 rounded-full border-2 border-background bg-primary",
                    status === "success" || status === "done" ? "bg-success" : "",
                    status === "warning" ? "bg-warning" : "",
                    status === "error" || status === "destructive" ? "bg-destructive" : "",
                  )}
                />
                {time && <p className="font-mono text-[10px] text-muted-foreground">{time}</p>}
                <p className="font-medium text-foreground">{title}</p>
                {desc && <p className="mt-0.5 text-[11px] text-muted-foreground">{desc}</p>}
              </li>
            );
          })}
        </ol>
      );
    }

    case "Tree":
      return (
        <div className="rounded-xl border border-border/60 bg-card/60 p-3">
          <TreeNodeList nodes={asArray(props.nodes ?? props.items)} />
        </div>
      );

    case "CodeBlock":
      return <CodeBlockView props={props} />;

    case "SvgVisual":
      return <SvgVisualView props={props} />;

    case "Heatmap":
      return <HeatmapView props={props} />;

    case "Select": {
      const fieldId = asStr(props.id, id);
      const label = asStr(props.label);
      const placeholder = asStr(props.placeholder, "请选择");
      const options = asArray(props.options).map((o) => {
        const rec = asRecord(o);
        return rec
          ? { value: asStr(rec.value ?? rec.id ?? rec.label), label: asStr(rec.label ?? rec.value) }
          : { value: String(o), label: String(o) };
      });
      const current = asStr(runtime.state[fieldId] ?? props.defaultValue ?? options[0]?.value);
      return (
        <div className="space-y-1 text-xs">
          {label && <p className="font-medium text-muted-foreground">{label}</p>}
          <MotionSelect
            value={current}
            onValueChange={(next) => runtime.setStateValue(fieldId, next)}
          >
            <MotionSelectTrigger className="h-8 w-full text-xs">
              <MotionSelectValue placeholder={placeholder} />
            </MotionSelectTrigger>
            <MotionSelectContent>
              {options.map((opt) => (
                <MotionSelectItem key={opt.value} value={opt.value} className="text-xs">
                  {opt.label}
                </MotionSelectItem>
              ))}
            </MotionSelectContent>
          </MotionSelect>
        </div>
      );
    }

    case "Segmented": {
      const fieldId = asStr(props.id, id);
      const label = asStr(props.label);
      const options = asArray(props.options).map((o) => {
        const rec = asRecord(o);
        return rec
          ? { value: asStr(rec.value ?? rec.id ?? rec.label), label: asStr(rec.label ?? rec.value) }
          : { value: String(o), label: String(o) };
      });
      const current = asStr(runtime.state[fieldId] ?? props.defaultValue ?? options[0]?.value);
      return (
        <div className="space-y-1.5 text-xs">
          {label && <p className="font-medium text-muted-foreground">{label}</p>}
          <div className="inline-flex flex-wrap gap-1 rounded-lg border border-border bg-muted/40 p-0.5">
            {options.map((opt) => (
              <button
                key={opt.value}
                type="button"
                aria-pressed={current === opt.value}
                onClick={() => runtime.setStateValue(fieldId, opt.value)}
                className={cn(
                  "rounded-md px-2.5 py-1 text-xs transition-colors",
                  current === opt.value
                    ? "bg-primary font-medium text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      );
    }

    case "Switch": {
      const fieldId = asStr(props.id, id);
      const label = asStr(props.label ?? props.title, fieldId);
      const checked = Boolean(runtime.state[fieldId] ?? props.defaultValue ?? false);
      return (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-border/60 bg-card/50 px-3 py-2">
          <span className="text-xs font-medium text-foreground">{label}</span>
          <Switch
            checked={checked}
            onCheckedChange={(next) => runtime.setStateValue(fieldId, next)}
            ariaLabel={label}
          />
        </div>
      );
    }

    case "Slider": {
      const fieldId = asStr(props.id, id);
      const label = asStr(props.label ?? props.title, fieldId);
      const min = asNum(props.min, 0);
      const max = asNum(props.max, 100);
      const step = Math.max(1e-4, asNum(props.step, 1));
      const unit = asStr(props.unit);
      const current = asNum(runtime.state[fieldId] ?? props.defaultValue, min);
      const longLabel = label.length > 10;
      return longLabel ? (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-medium text-foreground">{label}</span>
          </div>
          <InlineSlider
            label=""
            aria-label={label}
            min={min}
            max={max}
            step={step}
            value={current}
            onValueChange={(next) => runtime.setStateValue(fieldId, next)}
            format={(v) => `${v}${unit}`}
            showTicks
            className="w-full"
          />
        </div>
      ) : (
        <InlineSlider
          label={label}
          min={min}
          max={max}
          step={step}
          value={current}
          onValueChange={(next) => runtime.setStateValue(fieldId, next)}
          format={(v) => `${v}${unit}`}
          showTicks
          className="w-full"
        />
      );
    }

    case "Input": {
      const fieldId = asStr(props.id, id);
      const label = asStr(props.label);
      const placeholder = asStr(props.placeholder);
      const inputType = props.inputType === "number" ? "number" : "text";
      const val = asStr(runtime.state[fieldId] ?? props.defaultValue);
      return (
        <label className="block space-y-1 text-xs">
          {label && <span className="font-medium text-muted-foreground">{label}</span>}
          <Input
            type={inputType}
            value={val}
            placeholder={placeholder}
            onChange={(e) =>
              runtime.setStateValue(
                fieldId,
                inputType === "number" ? Number(e.target.value) : e.target.value,
              )
            }
            className="h-8 text-xs"
          />
        </label>
      );
    }

    case "Checklist": {
      const fieldId = asStr(props.id, id);
      const items = asArray(props.items).map((raw, idx) => {
        const rec = asRecord(raw);
        if (rec) {
          return {
            id: asStr(rec.id ?? rec.key, `item-${idx}`),
            label: asStr(rec.label ?? rec.title ?? rec.text, `条目 ${idx + 1}`),
            description: asStr(rec.description),
          };
        }
        return { id: `item-${idx}`, label: String(raw), description: "" };
      });
      const selected = new Set(
        Array.isArray(runtime.state[fieldId])
          ? (runtime.state[fieldId] as unknown[]).map(String)
          : [],
      );
      const toggle = (itemId: string) => {
        const next = new Set(selected);
        if (next.has(itemId)) next.delete(itemId);
        else next.add(itemId);
        runtime.setStateValue(fieldId, [...next]);
      };
      return (
        <div className="space-y-1.5">
          {items.map((item) => {
            const checked = selected.has(item.id);
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => toggle(item.id)}
                className={cn(
                  "flex w-full items-start gap-2.5 rounded-lg border px-3 py-2 text-left text-xs transition-colors",
                  checked ? "border-primary/40 bg-primary/5" : "border-border/60 bg-card/50 hover:bg-muted/40",
                )}
              >
                <span
                  className={cn(
                    "mt-0.5 grid size-4 shrink-0 place-items-center rounded border",
                    checked
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-background",
                  )}
                >
                  {checked && <Check className="size-3" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className={cn("block font-medium", checked && "line-through text-muted-foreground")}>
                    {item.label}
                  </span>
                  {item.description && (
                    <span className="mt-0.5 block text-[11px] text-muted-foreground">
                      {item.description}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      );
    }

    case "Quiz":
      return <QuizView id={id} props={props} runtime={runtime} />;

    case "Button": {
      const label = asStr(props.label ?? props.text, "确认");
      const action = asStr(props.action, "submit");
      const variant = props.variant === "outline" || props.variant === "secondary" || props.variant === "ghost"
        ? props.variant
        : "default";
      return (
        <Button
          size="sm"
          variant={variant}
          onClick={() => {
            if (action === "reset") {
              runtime.resetState();
              return;
            }
            if (action === "set" && asRecord(props.payload)) {
              for (const [k, v] of Object.entries(props.payload as Record<string, unknown>)) {
                runtime.setStateValue(k, v);
              }
              return;
            }
            runtime.submit(asRecord(props.payload) ?? undefined, label);
          }}
        >
          {label}
        </Button>
      );
    }

    case "ActionChips": {
      const items = asArray(props.items);
      if (items.length === 0) return null;
      return (
        <div className="flex flex-wrap gap-1.5">
          {items.map((raw, idx) => {
            const rec = asRecord(raw);
            const label = rec ? asStr(rec.label ?? rec.text ?? rec.prompt) : String(raw);
            const prompt = rec ? asStr(rec.prompt ?? rec.value ?? rec.label) : String(raw);
            if (!label) return null;
            return (
              <button
                key={idx}
                type="button"
                onClick={() => runtime.submit({ prompt }, label)}
                className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-xs text-foreground transition-colors hover:border-primary/60 hover:bg-primary/10"
              >
                <Sparkles className="size-3 text-primary" />
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      );
    }

    default: {
      return (
        <div className="rounded-lg border border-border/60 bg-muted/30 px-2.5 py-2 text-xs text-muted-foreground">
          <span className="font-mono text-[11px] text-foreground">{type}</span>
          {children.length > 0 && <div className="mt-2 space-y-2">{renderChildren()}</div>}
        </div>
      );
    }
  }
}
