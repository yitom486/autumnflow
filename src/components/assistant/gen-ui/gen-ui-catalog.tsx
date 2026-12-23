/**
 * Built-in 34-component semantic catalog dispatcher for AutumnFlow Declarative Generative UI.
 * All visual styles use semantic Tailwind theme tokens and installed beUI/shadcn primitives.
 */
import React, { lazy, Suspense } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Info,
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
import { GenUiChartView } from "./gen-ui-charts";
import {
  asArray,
  asNum,
  asRecord,
  asStr,
  badgeVariant,
  gapClass,
  type GenUiElementRenderArgs,
  type GenUiRenderRuntime,
} from "./gen-ui-primitives";
import {
  AccordionItemView,
  FlipCardItem,
  GenUiTabsView,
  QuizView,
} from "./gen-ui-interactive";
import {
  CodeBlockView,
  GenUiMathView,
  HeatmapView,
  SvgVisualView,
  TreeNodeList,
} from "./gen-ui-visuals";

export type { GenUiElementRenderArgs, GenUiRenderRuntime };

const AcpMermaidDiagram = lazy(() => import("../AcpMermaidDiagram"));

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
