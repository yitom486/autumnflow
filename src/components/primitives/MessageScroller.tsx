"use client";

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import { AnimatePresence, motion } from "framer-motion";
import { ArrowDown } from "lucide-react";
import {
  PreviewRail,
  type PreviewRailItem,
} from "@/components/primitives/PreviewRail";
import {
  buildPreviewRailItems,
  PREVIEW_DESCRIPTION_MAX,
  PREVIEW_LABEL_MAX,
} from "@/components/primitives/preview-items";
import { cn } from "@/lib/utils";

export interface MessageScrollerHandle {
  scrollToBottom: (behavior?: ScrollBehavior) => void;
  scrollToTop: (behavior?: ScrollBehavior) => void;
  scrollToMessage: (id: string, behavior?: ScrollBehavior) => void;
  getViewport: () => HTMLElement | null;
}

export interface MessageScrollerProps extends HTMLAttributes<HTMLDivElement> {
  children?: ReactNode;
  /** Navigation style to present alongside the viewport */
  navigation?: "none" | "rail" | "dots" | "both";
  /** Optional explicit message items for the rail. If omitted, scans [data-slot="message"] */
  items?: PreviewRailItem[];
  /** Active message ID (controlled) */
  activeId?: string;
  /** Initial active message ID */
  defaultActiveId?: string;
  /** Callback when the active message changes from scrolling */
  onActiveChange?: (id: string) => void;
  /** Callback when an item is selected on the rail */
  onItemSelect?: (item: PreviewRailItem) => void;
  /** Enable auto-stick to bottom on new messages or content growth */
  autoScroll?: boolean;
  /** Distance in px from bottom within which live output is followed */
  followThreshold?: number;
  /** Default scrolling behavior */
  scrollBehavior?: ScrollBehavior;
  /** Placement side of the rail preview popover card relative to the ticks */
  railPreviewSide?: "before" | "after";
  /** Custom renderer for the floating preview card */
  renderRailPreview?: (item: PreviewRailItem) => ReactNode;
  /** Show floating "Scroll to bottom" button when user scrolls up */
  showScrollToBottom?: boolean;
  /** Use an external viewport element (e.g. ThreadPrimitive.Viewport) */
  externalViewportRef?: React.RefObject<HTMLElement | null>;
  /** Class name for internal viewport */
  viewportClassName?: string;
  /** Class name for inner content container */
  contentClassName?: string;
  /** Class name for preview rail container */
  railClassName?: string;
  /** Filter which messages to track on the navigation rail. Defaults to 'user' */
  targetRole?: "user" | "all";
}

const MESSAGE_SCROLL_OFFSET_PX = 12;
const JUMP_DRIFT_TOLERANCE_PX = 4;
const JUMP_POST_ARRIVAL_SETTLE_MS = 220;
const JUMP_MAX_LIFETIME_MS = 1200;
const JUMP_MAX_CORRECTIONS = 6;
const USER_CANCEL_SCROLL_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);

function escapeSelectorValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, "\\$&");
}

function findMessageElement(vp: HTMLElement, id: string): HTMLElement | null {
  const escaped = escapeSelectorValue(id);
  const direct = vp.querySelector<HTMLElement>(
    `[data-slot="message"][data-message-id="${escaped}"], [data-slot="message"]#${escaped}`,
  );
  if (direct) return direct;
  for (const el of vp.querySelectorAll<HTMLElement>('[data-slot="message"]')) {
    if (el.dataset.messageId === id || el.id === id) return el;
  }
  return null;
}

function computeMessageScrollTop(vp: HTMLElement, target: HTMLElement): number {
  const vpRect = vp.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  return Math.max(0, vp.scrollTop + (targetRect.top - vpRect.top) - MESSAGE_SCROLL_OFFSET_PX);
}

function getEffectiveDesiredTop(vp: HTMLElement, desiredTop: number): number {
  const maxScrollTop = vp.scrollHeight > vp.clientHeight ? vp.scrollHeight - vp.clientHeight : null;
  return maxScrollTop !== null ? Math.min(desiredTop, maxScrollTop) : desiredTop;
}

function extractTextSnippet(el: Element, maxLen = PREVIEW_DESCRIPTION_MAX): string {
  const bubble = el.querySelector('[data-slot="message-bubble-content"]') ||
    el.querySelector('[data-slot="message-content"]') || el.querySelector("p") || el;
  // Prefer message content over rendered tool labels, usage counters and timestamps.
  const bodyParts = el.getAttribute("data-from") === "assistant" ? el.querySelectorAll(".acp-preview-body") : [];
  let raw = bodyParts.length ? Array.from(bodyParts, part => part.textContent || "").join(" ") :
    el.getAttribute("data-preview-text") ?? bubble.textContent ?? "";
  raw = raw.replace(/^(?:\s*<acp-compat-context\b[^>]*>[\s\S]*?<\/acp-compat-context>\s*)+/i, "");
  raw = raw.replace(/^\s*You are a subagent spawned by another session\.\s*/, "");
  raw = raw.replace(/\s+/g, " ").trim();
  return raw.length > maxLen ? raw.slice(0, maxLen) + "…" : raw;
}

export const MessageScroller = forwardRef<MessageScrollerHandle, MessageScrollerProps>(
  function MessageScroller(
    {
      children,
      navigation = "rail",
      items: controlledItems,
      activeId: propActiveId,
      defaultActiveId,
      onActiveChange,
      onItemSelect,
      autoScroll = true,
      followThreshold = 80,
      scrollBehavior = "smooth",
      railPreviewSide = "before",
      renderRailPreview,
      showScrollToBottom = true,
      externalViewportRef,
      viewportClassName,
      contentClassName,
      railClassName,
      targetRole = "user",
      className,
      ...restProps
    },
    ref,
  ) {
    const internalViewportRef = useRef<HTMLDivElement | null>(null);
    const contentRef = useRef<HTMLDivElement | null>(null);

    const getViewport = useCallback((): HTMLElement | null => {
      return externalViewportRef?.current ?? internalViewportRef.current;
    }, [externalViewportRef]);

    const [scannedItems, setScannedItems] = useState<PreviewRailItem[]>([]);
    const [internalActiveId, setInternalActiveId] = useState<string>(
      defaultActiveId ?? "",
    );
    const [isAtBottom, setIsAtBottom] = useState(true);

    const activeId = propActiveId !== undefined ? propActiveId : internalActiveId;
    const activeIdRef = useRef(activeId);
    activeIdRef.current = activeId;
    const onActiveChangeRef = useRef(onActiveChange);
    onActiveChangeRef.current = onActiveChange;
    const railItems = controlledItems ?? scannedItems;
    const trackedMessagesRef = useRef<HTMLElement[]>([]);
    const snippetCacheRef = useRef<WeakMap<HTMLElement, { previewAttr: string | null; text: string; saturated: boolean }>>(
      new WeakMap(),
    );
    const jumpCleanupRef = useRef<(() => void) | null>(null);
    const jumpingToIdRef = useRef<string | null>(null);
    const updateActiveMessageRef = useRef<((recordTimestamp?: boolean) => void) | null>(null);

    useEffect(() => {
      return () => {
        jumpCleanupRef.current?.();
      };
    }, []);

    // Scroll helpers
    const scrollToBottom = useCallback(
      (behavior: ScrollBehavior = scrollBehavior) => {
        jumpCleanupRef.current?.();
        const vp = getViewport();
        if (!vp) return;
        vp.scrollTo({
          top: vp.scrollHeight,
          behavior,
        });
      },
      [getViewport, scrollBehavior],
    );

    const scrollToTop = useCallback(
      (behavior: ScrollBehavior = scrollBehavior) => {
        jumpCleanupRef.current?.();
        const vp = getViewport();
        if (!vp) return;
        vp.scrollTo({
          top: 0,
          behavior,
        });
      },
      [getViewport, scrollBehavior],
    );

    const scrollToMessage = useCallback(
      (id: string, behavior: ScrollBehavior = scrollBehavior) => {
        jumpCleanupRef.current?.();
        const vp = getViewport();
        if (!vp) return;
        const target = findMessageElement(vp, id);
        if (!target) return;

        // Scroll ONLY the message viewport; Element.scrollIntoView() can also scroll
        // outer overflow-hidden layout shells and clip top headers out of view.
        const initialTop = computeMessageScrollTop(vp, target);
        const alreadyAtTarget =
          vp.scrollHeight > vp.clientHeight &&
          Math.abs(vp.scrollTop - getEffectiveDesiredTop(vp, initialTop)) <= 1;
        vp.scrollTo({ top: initialTop, behavior });

        jumpingToIdRef.current = id;
        let active = true;
        let lastSentTop = initialTop;
        let lastScrollHeight = vp.scrollHeight;
        let corrections = 0;
        let arrived = behavior === "instant" || alreadyAtTarget;
        let settleTimer: number | null = null;
        let hardTimer: number | null = null;
        let ro: ResizeObserver | null = null;

        const clearTimers = () => {
          if (settleTimer !== null) {
            window.clearTimeout(settleTimer);
            settleTimer = null;
          }
          if (hardTimer !== null) {
            window.clearTimeout(hardTimer);
            hardTimer = null;
          }
        };

        const cleanup = () => {
          if (!active) return;
          active = false;
          if (jumpingToIdRef.current === id) {
            jumpingToIdRef.current = null;
          }
          clearTimers();
          ro?.disconnect();
          ro = null;
          vp.removeEventListener("scrollend", onScrollEnd);
          vp.removeEventListener("wheel", onUserCancel);
          vp.removeEventListener("touchstart", onUserCancel);
          vp.removeEventListener("pointerdown", onUserCancel);
          vp.removeEventListener("keydown", onKeyCancel);
          if (jumpCleanupRef.current === cleanup) {
            jumpCleanupRef.current = null;
          }
        };

        // Re-align if async content above target (e.g. lazy diagrams, Shiki blocks, images)
        // expands while scrolling or right after arrival. Immediately aborted on user input.
        const realign = (instant: boolean) => {
          if (!active || !target.isConnected || corrections >= JUMP_MAX_CORRECTIONS) return;
          const desiredTop = computeMessageScrollTop(vp, target);
          if (instant) {
            const effectiveDesired = getEffectiveDesiredTop(vp, desiredTop);
            if (Math.abs(vp.scrollTop - effectiveDesired) <= JUMP_DRIFT_TOLERANCE_PX) return;
            corrections += 1;
            lastSentTop = desiredTop;
            vp.scrollTo({ top: desiredTop, behavior: "instant" });
            return;
          }
          if (Math.abs(desiredTop - lastSentTop) <= JUMP_DRIFT_TOLERANCE_PX) return;
          corrections += 1;
          lastSentTop = desiredTop;
          vp.scrollTo({ top: desiredTop, behavior });
        };

        const schedulePostArrivalFinish = () => {
          if (!active) return;
          if (settleTimer !== null) window.clearTimeout(settleTimer);
          settleTimer = window.setTimeout(() => {
            settleTimer = null;
            realign(true);
            cleanup();
          }, JUMP_POST_ARRIVAL_SETTLE_MS);
        };

        const onScrollEnd = () => {
          if (!active) return;
          arrived = true;
          realign(true);
          schedulePostArrivalFinish();
        };

        const onUserCancel = () => {
          cleanup();
        };

        const onKeyCancel = (event: KeyboardEvent) => {
          if (USER_CANCEL_SCROLL_KEYS.has(event.key)) {
            cleanup();
          }
        };

        vp.addEventListener("scrollend", onScrollEnd, { passive: true });
        vp.addEventListener("wheel", onUserCancel, { passive: true });
        vp.addEventListener("touchstart", onUserCancel, { passive: true });
        vp.addEventListener("pointerdown", onUserCancel, { passive: true });
        vp.addEventListener("keydown", onKeyCancel);

        if (typeof ResizeObserver === "function") {
          const observedNode =
            vp.firstElementChild instanceof HTMLElement ? vp.firstElementChild : vp;
          ro = new ResizeObserver(() => {
            if (!active) return;
            const currentHeight = vp.scrollHeight;
            if (currentHeight === lastScrollHeight) return;
            lastScrollHeight = currentHeight;
            realign(arrived);
            if (arrived) schedulePostArrivalFinish();
          });
          ro.observe(observedNode);
        }

        if (arrived) {
          schedulePostArrivalFinish();
        }
        hardTimer = window.setTimeout(() => {
          hardTimer = null;
          if (arrived) realign(true);
          cleanup();
        }, JUMP_MAX_LIFETIME_MS);

        jumpCleanupRef.current = cleanup;
      },
      [getViewport, scrollBehavior],
    );

    useImperativeHandle(
      ref,
      () => ({
        scrollToBottom,
        scrollToTop,
        scrollToMessage,
        getViewport,
      }),
      [scrollToBottom, scrollToTop, scrollToMessage, getViewport],
    );

    // Auto-scan DOM messages if controlled items are not passed
    useEffect(() => {
      if (controlledItems) return;

      const vp = getViewport();
      if (!vp) return;

      const dirtyMessages = new Set<HTMLElement>();
      let needsFullScan = true;

      const refreshTrackedTargets = (allMessages: HTMLElement[]) => {
        trackedMessagesRef.current =
          targetRole === "user"
            ? allMessages.filter((el) => el.dataset.from === "user")
            : allMessages;
      };

      const readCachedSnippet = (el: HTMLElement, forceRecompute: boolean): string => {
        const previewAttr = el.getAttribute("data-preview-text");
        const cached = snippetCacheRef.current.get(el);
        if (cached && !forceRecompute && cached.previewAttr === previewAttr) {
          return cached.text;
        }
        // Once a streaming assistant reply without an explicit data-preview-text already
        // fills the preview description cap, later tokens at the end cannot change the
        // leading snippet — skip re-reading multi-kilobyte textContent on every chunk.
        if (
          cached &&
          cached.saturated &&
          cached.previewAttr === previewAttr &&
          el.dataset.from === "assistant" &&
          previewAttr === null
        ) {
          return cached.text;
        }
        const text = extractTextSnippet(el, PREVIEW_DESCRIPTION_MAX);
        snippetCacheRef.current.set(el, {
          previewAttr,
          text,
          saturated: text.length >= PREVIEW_DESCRIPTION_MAX,
        });
        return text;
      };

      const scan = () => {
        const allMessages = Array.from(vp.querySelectorAll<HTMLElement>('[data-slot="message"]'));
        refreshTrackedTargets(allMessages);
        const full = needsFullScan;
        needsFullScan = false;

        const messages = allMessages.map((el, index) => ({
          id: el.dataset.messageId || el.id || `msg-${index}`,
          from: el.dataset.from || "unknown",
          text: readCachedSnippet(el, full || dirtyMessages.has(el)),
        }));
        dirtyMessages.clear();

        const found = buildPreviewRailItems(messages, targetRole).map((item) => {
          // Labels stay short: the rail renders one truncated line, and a full
          // transcript makes a screen-reader label unreadable.
          if (item.label.length <= PREVIEW_LABEL_MAX) return item;
          const label = `${item.label.slice(0, PREVIEW_LABEL_MAX)}…`;
          return { ...item, label, ariaLabel: label };
        });

        setScannedItems((prev) => {
          if (
            prev.length === found.length &&
            prev.every(
              (p, idx) =>
                p.id === found[idx]?.id &&
                p.label === found[idx]?.label &&
                p.description === found[idx]?.description,
            )
          ) {
            return prev;
          }
          return found;
        });

        // If the conversation switched mid-jump and the target id disappeared from the
        // viewport, release the jump lock immediately instead of waiting for the timeout.
        if (
          jumpingToIdRef.current !== null &&
          !found.some((item) => item.id === jumpingToIdRef.current)
        ) {
          jumpCleanupRef.current?.();
        }

        // After a session switch, if activeId still points at a message from the previous
        // session, sync it to the new session's currently visible message without consuming
        // the scroll throttle window.
        if (
          found.length > 0 &&
          jumpingToIdRef.current === null &&
          activeIdRef.current !== "" &&
          !found.some((item) => item.id === activeIdRef.current)
        ) {
          if (syncActiveRaf !== null) cancelAnimationFrame(syncActiveRaf);
          syncActiveRaf = requestAnimationFrame(() => {
            syncActiveRaf = null;
            updateActiveMessageRef.current?.(false);
          });
        }
      };

      let syncActiveRaf: number | null = null;
      scan();

      // Structural changes (a message appears, or its explicit preview text
      // is rewritten) must show up quickly; raw streamed characters only
      // change the text nodes, and rescanning the whole conversation for
      // every chunk is what made long chats stutter.
      const STRUCTURAL_DELAY = 150;
      const TEXT_DELAY = 600;
      let timer: number | null = null;
      let dueAt = 0;
      const scheduleScan = (delay: number) => {
        const now = Date.now();
        const targetDue = now + delay;
        if (timer !== null) {
          if (dueAt > 0 && dueAt <= targetDue) return;
          window.clearTimeout(timer);
          timer = null;
        }
        dueAt = targetDue;
        timer = window.setTimeout(() => {
          timer = null;
          dueAt = 0;
          scan();
        }, Math.max(0, dueAt - now));
      };

      const observer = new MutationObserver((records) => {
        let structural = false;
        let hasRelevantMutation = false;

        for (const record of records) {
          const targetEl =
            record.target instanceof Element
              ? record.target
              : record.target.parentElement;
          const msgEl = targetEl?.closest<HTMLElement>('[data-slot="message"]') ?? null;

          if (record.type === "attributes") {
            structural = true;
            hasRelevantMutation = true;
            if (msgEl) dirtyMessages.add(msgEl);
            else needsFullScan = true;
            continue;
          }

          if (record.type === "childList") {
            if (!msgEl) {
              // Message added/removed at list level
              structural = true;
              hasRelevantMutation = true;
              needsFullScan = true;
            } else {
              const cached = snippetCacheRef.current.get(msgEl);
              if (
                cached &&
                cached.saturated &&
                msgEl.dataset.from === "assistant" &&
                msgEl.getAttribute("data-preview-text") === null
              ) {
                continue;
              }
              dirtyMessages.add(msgEl);
              hasRelevantMutation = true;
            }
            continue;
          }

          // characterData mutation inside a message
          if (msgEl) {
            const cached = snippetCacheRef.current.get(msgEl);
            if (
              cached &&
              cached.saturated &&
              msgEl.dataset.from === "assistant" &&
              msgEl.getAttribute("data-preview-text") === null
            ) {
              continue;
            }
            dirtyMessages.add(msgEl);
            hasRelevantMutation = true;
          }
        }

        if (hasRelevantMutation) {
          scheduleScan(structural ? STRUCTURAL_DELAY : TEXT_DELAY);
        }
      });

      observer.observe(vp, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["data-preview-text"],
      });
      return () => {
        observer.disconnect();
        if (timer !== null) window.clearTimeout(timer);
        if (syncActiveRaf !== null) cancelAnimationFrame(syncActiveRaf);
      };
    }, [controlledItems, getViewport, targetRole]);

    // Active message tracking and stick-to-bottom detection on scroll:
    // - Never tears down/re-attaches scroll listener when activeId changes (uses refs)
    // - Throttles active-rail tracking (120ms) and binary-searches cached message nodes
    //   instead of calling O(N) getBoundingClientRect() on every 60-240fps scroll frame.
    useEffect(() => {
      const vp = getViewport();
      if (!vp) return;

      const needAtBottomTracking = autoScroll || showScrollToBottom;
      let rafId: number | null = null;
      let activeTimer: number | null = null;
      let lastActiveMeasureAt = 0;
      const ACTIVE_TRACK_INTERVAL_MS = 120;

      const updateActiveMessage = (recordTimestamp = true) => {
        if (jumpingToIdRef.current !== null) return;
        if (recordTimestamp) {
          lastActiveMeasureAt = performance.now();
        }
        let messageEls = trackedMessagesRef.current;
        if (messageEls.length === 0 || !messageEls[0]?.isConnected) {
          const selector =
            targetRole === "user"
              ? '[data-slot="message"][data-from="user"]'
              : '[data-slot="message"]';
          messageEls = Array.from(vp.querySelectorAll<HTMLElement>(selector));
          trackedMessagesRef.current = messageEls;
        }
        const n = messageEls.length;
        if (n === 0) return;

        const vpTop = vp.getBoundingClientRect().top;
        // Binary search for the first message whose top >= vpTop (O(log N) layout reads)
        let lo = 0;
        let hi = n - 1;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (messageEls[mid].getBoundingClientRect().top < vpTop) {
            lo = mid + 1;
          } else {
            hi = mid;
          }
        }

        let closestEl = messageEls[lo];
        let minDiff = Math.abs(closestEl.getBoundingClientRect().top - vpTop);
        if (lo > 0) {
          const prevEl = messageEls[lo - 1];
          const prevDiff = Math.abs(prevEl.getBoundingClientRect().top - vpTop);
          if (prevDiff < minDiff) {
            minDiff = prevDiff;
            closestEl = prevEl;
          }
        }

        const closestId = closestEl.dataset.messageId || closestEl.id || "";
        if (closestId && closestId !== activeIdRef.current) {
          setInternalActiveId(closestId);
          onActiveChangeRef.current?.(closestId);
        }
      };

      const handleScroll = () => {
        if (needAtBottomTracking && rafId === null) {
          rafId = requestAnimationFrame(() => {
            rafId = null;
            const distance = Math.max(
              0,
              vp.scrollHeight - vp.scrollTop - vp.clientHeight,
            );
            const atBottom = distance <= followThreshold;
            setIsAtBottom((prev) => (prev === atBottom ? prev : atBottom));
          });
        }

        if (navigation === "none") return;
        const elapsed = performance.now() - lastActiveMeasureAt;
        if (elapsed >= ACTIVE_TRACK_INTERVAL_MS) {
          if (activeTimer !== null) {
            window.clearTimeout(activeTimer);
            activeTimer = null;
          }
          updateActiveMessage();
        } else if (activeTimer === null) {
          activeTimer = window.setTimeout(() => {
            activeTimer = null;
            updateActiveMessage();
          }, ACTIVE_TRACK_INTERVAL_MS - elapsed);
        }
      };

      updateActiveMessageRef.current = updateActiveMessage;
      vp.addEventListener("scroll", handleScroll, { passive: true });
      return () => {
        if (updateActiveMessageRef.current === updateActiveMessage) {
          updateActiveMessageRef.current = null;
        }
        vp.removeEventListener("scroll", handleScroll);
        if (rafId !== null) cancelAnimationFrame(rafId);
        if (activeTimer !== null) window.clearTimeout(activeTimer);
      };
    }, [getViewport, followThreshold, autoScroll, showScrollToBottom, navigation, targetRole]);

    // Stick-to-bottom on resize if autoScroll is enabled
    useEffect(() => {
      if (!autoScroll) return;
      const vp = getViewport();
      if (!vp) return;

      const ro = new ResizeObserver(() => {
        if (isAtBottom) {
          vp.scrollTop = vp.scrollHeight;
        }
      });

      ro.observe(vp);
      const content = contentRef.current;
      if (content) ro.observe(content);

      return () => ro.disconnect();
    }, [autoScroll, isAtBottom, getViewport]);

    const handleItemSelect = useCallback(
      (item: PreviewRailItem) => {
        // Cancel stick-to-bottom / restore windows before measuring and jumping.
        onItemSelect?.(item);
        setInternalActiveId(item.id);
        onActiveChange?.(item.id);
        scrollToMessage(item.id, scrollBehavior);
      },
      [scrollToMessage, scrollBehavior, onItemSelect, onActiveChange],
    );

    const showRail =
      (navigation === "rail" || navigation === "both") && railItems.length >= 1;

    const renderInternalViewport = !externalViewportRef;

    return (
      <div
        data-slot="message-scroller"
        className={cn("relative flex-1 flex flex-col min-h-0", className)}
        {...restProps}
      >
        {renderInternalViewport ? (
          <div
            ref={internalViewportRef}
            data-slot="message-scroller-viewport"
            className={cn(
              "flex-1 overflow-y-auto [scrollbar-gutter:stable] p-4 md:p-6",
              viewportClassName,
            )}
          >
            <div
              ref={contentRef}
              data-slot="message-scroller-content"
              className={cn("space-y-6", contentClassName)}
            >
              {children}
            </div>
          </div>
        ) : (
          children
        )}

        {/* Preview Rail Tick Navigation */}
        {showRail && (
          <aside
            data-slot="message-scroller-rail"
            className={cn(
              "pointer-events-auto absolute right-1.5 top-1/2 -translate-y-1/2 z-30 flex max-h-[calc(100%-24px)] items-center select-none",
              railClassName,
            )}
          >
            <PreviewRail
              items={railItems}
              activeId={activeId}
              onActiveChange={setInternalActiveId}
              onItemSelect={handleItemSelect}
              previewSide={railPreviewSide}
              renderPreview={renderRailPreview}
            />
          </aside>
        )}

        {/* Reader-Aware Floating Scroll to Bottom Button */}
        {showScrollToBottom && (
          <AnimatePresence>
            {!isAtBottom && (
              <motion.div
                initial={{ opacity: 0, scale: 0.85, y: 10 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.85, y: 10 }}
                transition={{ duration: 0.18, ease: "easeOut" }}
                className="absolute bottom-4 left-1/2 -translate-x-1/2 z-20 pointer-events-auto"
              >
                <button
                  type="button"
                  onClick={() => scrollToBottom("smooth")}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-border/80 bg-card/95 backdrop-blur-md text-xs font-medium text-foreground shadow-lg hover:bg-accent hover:border-primary/40 transition-colors"
                  title="回到底部"
                >
                  <ArrowDown className="w-3.5 h-3.5 text-primary animate-bounce" />
                  <span>回到底部</span>
                </button>
              </motion.div>
            )}
          </AnimatePresence>
        )}
      </div>
    );
  },
);

MessageScroller.displayName = "MessageScroller";
