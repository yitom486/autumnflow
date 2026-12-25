import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Brain, ChevronDown } from "lucide-react";
import { useScrollLock } from "@assistant-ui/react";
import {
  CollapsibleContent,
  CollapsibleRoot,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { AcpStandaloneMarkdown } from "@/components/assistant/AcpMarkdown";
import { fmtElapsed } from "@/components/assistant/tool-widget-utils";
import { useSmoothStreamText } from "@/hooks/useSmoothStreamText";
import { cn } from "@/lib/utils";

const ANIMATION_DURATION = 200;
/**
 * During live thinking inside the fixed `max-h-60` preview viewport, parsing a
 * 200KB+ reasoning trace on every delta causes massive GC churn. Keep live
 * preview bounded to a clean trailing slice; full text is available on demand.
 */
const LIVE_THOUGHT_PREVIEW_MAX_CHARS = 16 * 1024;
const SETTLED_THOUGHT_DEFAULT_MAX_CHARS = 48 * 1024;

function sliceThoughtTail(thought: string, maxChars: number): { text: string; truncatedChars: number } {
  if (thought.length <= maxChars) return { text: thought, truncatedChars: 0 };
  const rawStart = thought.length - maxChars;
  // Advance to the next newline boundary so Markdown blocks stay clean.
  const newlineAt = thought.indexOf("\n", rawStart);
  const start = newlineAt !== -1 && newlineAt - rawStart < 512 ? newlineAt + 1 : rawStart;
  return { text: thought.slice(start), truncatedChars: start };
}

export interface ReasoningPanelProps {
  messageId: string;
  thought: string;
  thoughtTiming?: { startedAt?: number; completedAt?: number } | null;
  /** True while this turn is actively streaming thought tokens (before settled). */
  isThinkingLive: boolean;
  /** Optional persisted manual disclosure choice (`undefined` = follow automatic live/collapse). */
  userOpen?: boolean;
  onUserOpenChange?: (open: boolean) => void;
  className?: string;
}

const ReasoningFade: React.FC<{ side: "top" | "bottom" }> = ({ side }) => (
  <div
    aria-hidden="true"
    data-slot="reasoning-fade"
    className={cn(
      "pointer-events-none absolute inset-x-0 z-10 h-6",
      side === "top"
        ? "top-0 bg-[linear-gradient(to_bottom,var(--color-card),transparent)]"
        : "bottom-0 bg-[linear-gradient(to_top,var(--color-card),transparent)]",
    )}
  />
);

/**
 * Dedicated 120fps Reasoning Panel (separated cleanly from Tool Calls):
 * - Top 2px GPU-composited `.af-shimmer-bar` sweep while thinking is live.
 * - Auto-expands during live thinking with bottom-pinned `ResizeObserver` scroll
 *   (immediately yields when user scrolls up) and smoothly auto-collapses once done
 *   unless the user explicitly toggled it.
 * - Uses `@base-ui/react/collapsible` + `useScrollLock` for zero-jank 200ms height transitions.
 */
export const ReasoningPanel: React.FC<ReasoningPanelProps> = memo(
  ({
    messageId,
    thought,
    thoughtTiming,
    isThinkingLive,
    userOpen,
    onUserOpenChange,
    className,
  }) => {
    const collapsibleRef = useRef<HTMLDivElement>(null);
    const scrollRef = useRef<HTMLDivElement>(null);
    const contentRef = useRef<HTMLDivElement>(null);
    const lockScroll = useScrollLock(collapsibleRef, ANIMATION_DURATION);

    const [localUserOpen, setLocalUserOpen] = useState<boolean | undefined>(undefined);
    const [showFullThought, setShowFullThought] = useState(false);
    const effectiveUserOpen = userOpen !== undefined ? userOpen : localUserOpen;
    const isOpen = effectiveUserOpen ?? isThinkingLive;
    const isPreview = isThinkingLive && isOpen;

    const { text: boundedThought, truncatedChars } = useMemo(() => {
      if (!isOpen) return { text: "", truncatedChars: 0 };
      if (showFullThought) return { text: thought, truncatedChars: 0 };
      const limit = isThinkingLive
        ? LIVE_THOUGHT_PREVIEW_MAX_CHARS
        : SETTLED_THOUGHT_DEFAULT_MAX_CHARS;
      return sliceThoughtTail(thought, limit);
    }, [isOpen, showFullThought, isThinkingLive, thought]);

    const smoothThought = useSmoothStreamText(boundedThought, isThinkingLive && isOpen);

    // Live elapsed timer while thinking is actively streaming
    const [liveElapsedMs, setLiveElapsedMs] = useState<number>(() =>
      thoughtTiming?.startedAt ? Math.max(0, Date.now() - thoughtTiming.startedAt) : 0,
    );

    useEffect(() => {
      if (!isThinkingLive || !thoughtTiming?.startedAt) return;
      const start = thoughtTiming.startedAt;
      const tick = () => {
        if (typeof document !== "undefined" && document.hidden) return;
        setLiveElapsedMs(Math.max(0, Date.now() - start));
      };
      tick();
      const timer = setInterval(tick, 200);
      document.addEventListener("visibilitychange", tick);
      return () => {
        clearInterval(timer);
        document.removeEventListener("visibilitychange", tick);
      };
    }, [isThinkingLive, thoughtTiming?.startedAt]);

    const settledMs =
      thoughtTiming?.startedAt != null && thoughtTiming.completedAt != null
        ? Math.max(0, thoughtTiming.completedAt - thoughtTiming.startedAt)
        : null;

    const handleOpenChange = useCallback(
      (nextOpen: boolean) => {
        lockScroll();
        setLocalUserOpen(nextOpen);
        onUserOpenChange?.(nextOpen);
      },
      [lockScroll, onUserOpenChange],
    );

    // Bottom-pinned ResizeObserver preview during live thinking (pauses if user scrolls up)
    useEffect(() => {
      if (!isPreview) return;
      const scrollEl = scrollRef.current;
      const contentEl = contentRef.current;
      if (!scrollEl || !contentEl) return;

      let pinned = true;
      let lastScrollTop = scrollEl.scrollTop;
      let lastScrollHeight = scrollEl.scrollHeight;

      const isAtBottom = () =>
        Math.abs(scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight) <= 2 ||
        scrollEl.scrollHeight <= scrollEl.clientHeight;

      const pin = () => {
        if (!pinned) return;
        scrollEl.scrollTop = scrollEl.scrollHeight;
      };

      const onScroll = () => {
        if (isAtBottom()) {
          pinned = true;
        } else if (
          scrollEl.scrollTop < lastScrollTop &&
          scrollEl.scrollHeight === lastScrollHeight
        ) {
          pinned = false;
        }
        lastScrollTop = scrollEl.scrollTop;
        lastScrollHeight = scrollEl.scrollHeight;
      };

      pin();
      scrollEl.addEventListener("scroll", onScroll, { passive: true });
      const observer =
        typeof ResizeObserver !== "undefined" ? new ResizeObserver(pin) : null;
      observer?.observe(contentEl);
      return () => {
        scrollEl.removeEventListener("scroll", onScroll);
        observer?.disconnect();
      };
    }, [isPreview]);

    const displayDuration = isThinkingLive
      ? liveElapsedMs > 0
        ? fmtElapsed(liveElapsedMs)
        : null
      : settledMs != null
        ? fmtElapsed(settledMs)
        : null;

    return (
      <CollapsibleRoot
        ref={collapsibleRef}
        data-slot="reasoning-root"
        data-streaming={isThinkingLive ? "true" : undefined}
        open={isOpen}
        onOpenChange={handleOpenChange}
        className={cn(
          "group/reasoning-root relative w-full overflow-hidden rounded-xl border border-border/80 bg-card/70 transition-colors",
          className,
        )}
        style={{ "--animation-duration": `${ANIMATION_DURATION}ms` } as React.CSSProperties}
      >
        {isThinkingLive && (
          <div
            aria-hidden="true"
            className="af-shimmer-bar pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-signal/15"
          />
        )}

        <CollapsibleTrigger
          data-slot="reasoning-trigger"
          className="group/trigger flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-muted-foreground transition-colors hover:text-foreground active:scale-[0.995] cursor-pointer outline-none"
        >
          <Brain
            data-slot="reasoning-trigger-icon"
            className={cn(
              "size-3.5 shrink-0",
              isThinkingLive
                ? "text-signal animate-pulse motion-reduce:animate-none"
                : "text-muted-foreground",
            )}
          />
          <span
            data-slot="reasoning-trigger-label"
            className={cn(
              "min-w-0 font-medium leading-normal",
              isThinkingLive
                ? "shimmer shimmer-speed-140 text-foreground motion-reduce:animate-none"
                : "text-foreground/90",
            )}
          >
            {isThinkingLive ? "正在思考…" : "思考过程"}
          </span>
          <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
            {thought.length} 字
            {displayDuration ? ` · 用时 ${displayDuration}` : ""}
          </span>
          <ChevronDown
            data-slot="reasoning-trigger-chevron"
            className="ml-auto w-4 size-3.5 shrink-0 -rotate-90 text-muted-foreground transition-transform duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] group-aria-expanded/trigger:rotate-0 motion-reduce:transition-none"
          />
        </CollapsibleTrigger>

        <CollapsibleContent
          data-slot="reasoning-content"
          className={cn(
            "relative overflow-hidden outline-none",
            "group/collapsible-content ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:animate-none",
            "data-closed:animate-collapsible-up",
            "data-open:animate-collapsible-down",
            "data-closed:pointer-events-none",
          )}
        >
          {isOpen && (
            <div className="relative border-t border-border/60">
              {isPreview && <ReasoningFade side="top" />}
              <div
                ref={scrollRef}
                data-reasoning-trace={messageId}
                className="relative z-0 max-h-60 overflow-y-auto overscroll-contain px-3.5 py-2.5 select-text"
              >
                {truncatedChars > 0 && (
                  <div className="mb-2 flex items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/40 px-2.5 py-1 text-[11px] text-muted-foreground">
                    <span>
                      已省略前 {truncatedChars.toLocaleString()} 字，当前仅渲染尾部思考内容以保持流畅
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowFullThought(true)}
                      className="shrink-0 font-medium text-foreground hover:text-primary transition-colors cursor-pointer"
                    >
                      展开全部
                    </button>
                  </div>
                )}
                <div
                  ref={contentRef}
                  className="border-l-2 border-signal/35 pl-3 text-[12.5px] leading-relaxed text-muted-foreground break-words"
                >
                  <AcpStandaloneMarkdown
                    content={smoothThought}
                    className="text-[12.5px] text-muted-foreground"
                  />
                </div>
              </div>
              {isPreview && <ReasoningFade side="bottom" />}
            </div>
          )}
        </CollapsibleContent>
      </CollapsibleRoot>
    );
  },
);

ReasoningPanel.displayName = "ReasoningPanel";
