import React from "react";
import { Check, Copy, FileDiff, Wrench } from "lucide-react";
import { cn } from "@/lib/utils";
import { useStudioStore } from "@/stores/useStudioStore";
import {
  type WidgetTool,
  type WidgetKey,
  isToolActive,
  fmtElapsed,
} from "./tool-widget-utils";

export type { WidgetTool, WidgetKey };

/**
 * 真实耗时：完成后静态，运行中每 500ms 跳一次。
 */
export const LiveElapsed: React.FC<{ startedAt?: number; completedAt?: number }> = ({
  startedAt,
  completedAt,
}) => {
  const [, setTick] = React.useState(0);
  const live = startedAt != null && completedAt == null;
  React.useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setTick((n) => n + 1), 500);
    return () => clearInterval(t);
  }, [live, startedAt]);
  if (startedAt == null) return null;
  const ms = (completedAt ?? Date.now()) - startedAt;
  return (
    <span className="font-mono text-[10px] text-muted-foreground/80 tabular-nums">
      {fmtElapsed(ms)}
    </span>
  );
};

export function StatusDot({ status }: { status: WidgetTool["status"] }) {
  const active = isToolActive(status);
  return (
    <span
      className={cn(
        "w-2 h-2 rounded-full shrink-0",
        active
          ? "bg-warning animate-pulse"
          : status === "completed"
            ? "bg-success"
            : status === "cancelled"
              ? "bg-muted-foreground"
              : "bg-destructive",
      )}
    />
  );
}

export const CopyTextBtn: React.FC<{ text: string; title?: string }> = ({ text, title }) => {
  const [copied, setCopied] = React.useState(false);
  if (!text) return null;
  return (
    <button
      type="button"
      onClick={() => {
        navigator.clipboard.writeText(text).catch(() => {});
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
      className="flex items-center gap-1 hover:text-foreground transition-colors shrink-0"
      title={title || "复制"}
    >
      {copied ? <Check className="w-3 h-3 text-success" /> : <Copy className="w-3 h-3" />}
      {copied ? "已复制" : "复制"}
    </button>
  );
};

export const DiffButton: React.FC<{ file: string | null }> = ({ file }) => {
  const onOpenDiff = useStudioStore((s) => s.setGitChangesOpen);
  if (!file) return null;
  return (
    <button
      type="button"
      onClick={() => onOpenDiff(true, file)}
      className="flex items-center gap-1 px-1.5 py-0.5 rounded-chip bg-field border border-line hover:bg-hover-2 text-ink-2 text-[10px] font-sans transition-colors shrink-0 cursor-pointer"
      title={`在 Git 审查中查看 ${file}`}
    >
      <FileDiff className="w-3 h-3 text-accent" />
      <span>Diff</span>
    </button>
  );
};

export function WidgetFallbackIcon() {
  return <Wrench className="w-3.5 h-3.5 text-primary shrink-0" />;
}
