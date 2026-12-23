/**
 * Stateful interactive widgets (FlipCard, Accordion, Quiz, Tabs) for Declarative GenUI.
 */
import React, { useState } from "react";
import { CheckCircle2, ChevronDown, ChevronRight, RotateCw, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/motion/tabs";
import { asArray, asRecord, asStr, type GenUiRenderRuntime } from "./gen-ui-primitives";

export const FlipCardItem: React.FC<{ props: Record<string, unknown> }> = ({ props }) => {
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

export const AccordionItemView: React.FC<{ props: Record<string, unknown> }> = ({ props }) => {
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

export const QuizView: React.FC<{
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

export const GenUiTabsView: React.FC<{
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
