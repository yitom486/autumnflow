import React from "react";
import { FileDiff } from "lucide-react";
import { useStudioStore } from "@/stores/useStudioStore";
import {
  type WidgetTool,
  type WidgetKey,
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
    const tick = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      setTick((n) => n + 1);
    };
    const t = setInterval(tick, 500);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [live, startedAt]);
  if (startedAt == null) return null;
  const ms = (completedAt ?? Date.now()) - startedAt;
  return (
    <span className="font-mono text-[10px] text-muted-foreground/80 tabular-nums">
      {fmtElapsed(ms)}
    </span>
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
