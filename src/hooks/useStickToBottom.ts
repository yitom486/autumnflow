import { useCallback, useEffect, useRef } from "react";
import {
  captureReadingAnchor,
  readStreamPacing,
  readingAnchorTop,
  resetStreamPacing,
  stepFollowSpring,
  type ReadingAnchor,
} from "@/lib/scroll-follow";

/** 距底部小于该值视为“在底部”（与“回到底部”按钮隐藏的状态一致）。 */
export const STICK_THRESHOLD_PX = 80;

/** 小数 DPI（125%/150%）下贴底 `scrollHeight - scrollTop - clientHeight` 可能有 ~1.5px 误差。 */
const AT_BOTTOM_TOLERANCE_PX = 2;

/** 仅对极小亚像素/边框抖动（≤ 4px）同步贴底；所有逐行增高（~22px+）与大块展开统一走二阶临界阻尼弹簧平滑上移。 */
export const DEFAULT_INSTANT_FOLLOW_THRESHOLD_PX = 4;

/** 默认会话恢复瞬时落位窗口（ms），供 `restoreTo(null, undefined, { settleMs })` 显式启用。 */
export const DEFAULT_RESTORE_SETTLE_WINDOW_MS = 600;
/** 历史消息异步水合波次（Shiki / Mermaid / KaTeX / 图片）的滑动静默续期步长（ms）。 */
export const DEFAULT_RESTORE_SETTLE_SLIDE_MS = 400;
/** 滑动落位窗口的总上限（ms），避免极慢懒加载在 600ms 后漏出整屏下滑动画。 */
export const DEFAULT_RESTORE_SETTLE_MAX_MS = 2500;

export interface RestoreToOptions {
  /**
   * 切回/重新打开已贴底会话后，允许懒加载代码块（Shiki）、公式、表格与消息切片在该窗口内（ms）
   * 同步瞬间落位到底部，避免历史长会话从顶部一路动画滚到底部。
   */
  settleMs?: number;
  /** 非流式水合波次触发时的滑动续期步长（ms，默认 min(settleMs, 400)）。 */
  slideMs?: number;
  /** 滑动落位窗口硬上限（ms，默认 max(settleMs, 2500)）。 */
  maxSettleMs?: number;
}

export interface UseStickToBottomOptions {
  /** Enable refresh-rate-independent exponential easing for large block expansions (default: true). */
  smoothFollow?: boolean;
  /** Only user-initiated scrolling may request an adjacent history page. */
  onHistoryEdge?: (direction: "before" | "after") => void;
  /** Growth deltas <= this threshold snap synchronously in ResizeObserver with zero frame lag. */
  instantThresholdPx?: number;
}

/** Dispatched on a scroll viewport before an in-chat anchor/receipt jump so stick-to-bottom yields immediately. */
export const PAUSE_STICK_TO_BOTTOM_EVENT = "af:pause-stick-to-bottom";

export function dispatchPauseStickToBottom(viewport: HTMLElement): void {
  viewport.dispatchEvent(new Event(PAUSE_STICK_TO_BOTTOM_EVENT));
}

export function distanceFromBottom(el: { scrollHeight: number; scrollTop: number; clientHeight: number }): number {
  return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
}

function nestedScrollHandles(target: EventTarget | null, viewport: HTMLElement, delta: number): boolean {
  for (let node = target instanceof Element ? target : null; node && node !== viewport; node = node.parentElement) {
    if (!(node instanceof HTMLElement) || node.scrollHeight <= node.clientHeight) continue;
    const style = getComputedStyle(node);
    if (style.overflowY !== "auto" && style.overflowY !== "scroll") continue;
    if (style.overscrollBehaviorY === "contain" || style.overscrollBehaviorY === "none") return true;
    if (delta === 0 || (delta < 0 ? node.scrollTop > 0 : distanceFromBottom(node) > 1)) return true;
  }
  return false;
}

/**
 * 流式输出跟随：用户在底部时，内容变高（ResizeObserver）就贴住底部；
 * 用户往上滚了就绝不强制滚动，直到他自己回到底部（或点“回到底部”）。
 * - 向上滚轮 / 触摸 / 方向键立即解除跟随，避免与用户“抢”滚动；
 * - 小幅逐行增高（≤ 120px）在 ResizeObserver 内同步写 scrollTop，零帧滞后无抖动；
 * - 大块内容突增（代码块 / 表格 / 图表 / 工具卡片展开，> 120px）走 `τ = 34ms`
 *   刷新率无关指数阻尼跟随，平滑过渡不生硬跳变，用户一动立刻取消缓动。
 */
export function useStickToBottom<T extends HTMLElement = HTMLDivElement>(
  options: UseStickToBottomOptions = {},
) {
  const historyEdge = useRef(options.onHistoryEdge);
  historyEdge.current = options.onHistoryEdge;
  const smoothFollow = options.smoothFollow ?? true;
  const instantThresholdPx = options.instantThresholdPx ?? DEFAULT_INSTANT_FOLLOW_THRESHOLD_PX;
  const smoothFollowRef = useRef(smoothFollow);
  smoothFollowRef.current = smoothFollow;
  const instantThresholdPxRef = useRef(instantThresholdPx);
  instantThresholdPxRef.current = instantThresholdPx;
  const viewportRef = useRef<T | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const pinned = useRef(true);
  const lastTop = useRef(0);
  const lastScrollHeight = useRef(0);
  const lastClientHeight = useRef(0);
  const scrollbarPointerActive = useRef(false);
  /** 要放回的位置：内容还没长到那么高时先记着，长高了再放（用户一动就作废）。 */
  const pendingTop = useRef<number | null>(null);
  const readingAnchor = useRef<ReadingAnchor | undefined>(undefined);
  const followRaf = useRef<number | null>(null);
  const followLastTs = useRef<number>(0);
  const followEasedTop = useRef<number>(0);
  const followVelocity = useRef<number>(0);
  /** 恢复到贴底会话后的瞬时落位窗口（ms 时间戳），窗口内历史内容水合直接同步贴底不从顶往下滚。 */
  const restoreSettleUntilMs = useRef<number>(0);
  const restoreSettleCapUntilMs = useRef<number>(0);
  const restoreSettleSlideMs = useRef<number>(0);
  /** 面板显隐/拖拽导致视口宽度或高度变化时的瞬时重排窗口（ms），避免打开文件/终端时聊天框出现向下滑动动画。 */
  const layoutSettleUntilMs = useRef<number>(0);

  const syncAwayAttr = useCallback((el: HTMLElement) => {
    const away = !pinned.current && distanceFromBottom(el) > AT_BOTTOM_TOLERANCE_PX;
    const value = away ? "true" : "false";
    if (el.dataset.stickAway !== value) {
      el.dataset.stickAway = value;
    }
  }, []);

  const syncScrollMetrics = useCallback((el: HTMLElement) => {
    lastTop.current = el.scrollTop;
    lastScrollHeight.current = el.scrollHeight;
    lastClientHeight.current = el.clientHeight;
    syncAwayAttr(el);
  }, [syncAwayAttr]);

  const setPinned = useCallback((next: boolean) => {
    pinned.current = next;
    const el = viewportRef.current;
    if (el) {
      const value = next ? "true" : "false";
      if (el.dataset.stickPinned !== value) {
        el.dataset.stickPinned = value;
      }
      syncAwayAttr(el);
    }
  }, [syncAwayAttr]);

  const cancelFollowEase = useCallback(() => {
    if (followRaf.current !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(followRaf.current);
      followRaf.current = null;
    }
    followVelocity.current = 0;
  }, []);

  const snapToBottom = useCallback(() => {
    const el = viewportRef.current;
    if (!el || !pinned.current) return;
    cancelFollowEase();
    // 写 scrollHeight 会被浏览器夹到最大可滚动值，回读得到真实位置。
    el.scrollTop = el.scrollHeight;
    syncScrollMetrics(el);
  }, [cancelFollowEase, syncScrollMetrics]);

  const follow = useCallback(() => {
    const el = viewportRef.current;
    if (!el || !pinned.current) return;
    if (
      typeof document !== "undefined" &&
      document.activeElement instanceof HTMLIFrameElement &&
      el.contains(document.activeElement)
    ) {
      cancelFollowEase();
      return;
    }

    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    const delta = maxTop - el.scrollTop;
    const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    const inLayoutSettle = layoutSettleUntilMs.current > 0 && nowMs <= layoutSettleUntilMs.current;
    if (layoutSettleUntilMs.current > 0 && nowMs > layoutSettleUntilMs.current) {
      layoutSettleUntilMs.current = 0;
    }
    if (inLayoutSettle) {
      snapToBottom();
      return;
    }
    const inRestoreSettle = restoreSettleUntilMs.current > 0 && nowMs <= restoreSettleUntilMs.current;
    if (restoreSettleUntilMs.current > 0 && nowMs > restoreSettleUntilMs.current) {
      restoreSettleUntilMs.current = 0;
      restoreSettleCapUntilMs.current = 0;
      restoreSettleSlideMs.current = 0;
    }
    const pacingActive = readStreamPacing(nowMs).active;
    if (inRestoreSettle && (!pacingActive || delta > 120)) {
      if (!pacingActive && restoreSettleSlideMs.current > 0 && restoreSettleCapUntilMs.current > 0) {
        restoreSettleUntilMs.current = Math.min(
          restoreSettleCapUntilMs.current,
          Math.max(restoreSettleUntilMs.current, nowMs + restoreSettleSlideMs.current),
        );
      }
      snapToBottom();
      return;
    }
    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    if (
      !smoothFollowRef.current ||
      reducedMotion ||
      delta <= instantThresholdPxRef.current ||
      typeof window === "undefined" ||
      typeof window.requestAnimationFrame !== "function"
    ) {
      snapToBottom();
      return;
    }

    // Already easing toward the live bottom; the active rAF tick reads fresh maxTop.
    if (followRaf.current !== null) return;

    followLastTs.current = performance.now();
    followEasedTop.current = el.scrollTop;
    followVelocity.current = 0;
    const tick = () => {
      const node = viewportRef.current;
      if (!node || !pinned.current) {
        followRaf.current = null;
        followVelocity.current = 0;
        return;
      }
      // If the user or browser scrollIntoView moved upward before onScroll fired
      // (or onScroll synced lastTop during a simultaneous resize), yield immediately
      // instead of pulling scrollTop back down toward the bottom.
      if (node.scrollTop < Math.min(lastTop.current, followEasedTop.current) - 1.5) {
        followRaf.current = null;
        followVelocity.current = 0;
        setPinned(false);
        syncScrollMetrics(node);
        return;
      }
      const targetMax = Math.max(0, node.scrollHeight - node.clientHeight);
      const now = performance.now();
      const dt = Math.min(100, Math.max(0, now - followLastTs.current));
      followLastTs.current = now;
      // Preserve only sub-pixel fractional remainder (< 1.5px) on 1x DPI displays;
      // never overwrite a real scrollTop jump with a stale easedTop.
      const baseTop =
        followEasedTop.current > node.scrollTop && followEasedTop.current - node.scrollTop <= 1.5
          ? followEasedTop.current
          : node.scrollTop;
      const step = stepFollowSpring(
        { top: baseTop, velocity: followVelocity.current },
        targetMax,
        dt,
        { viewportHeight: node.clientHeight },
      );
      followEasedTop.current = step.top;
      followVelocity.current = step.velocity;
      node.scrollTop = step.top;

      if (step.settled || Math.abs(targetMax - step.top) <= 1.5) {
        node.scrollTop = targetMax;
        followEasedTop.current = targetMax;
        followVelocity.current = 0;
        syncScrollMetrics(node);
        followRaf.current = null;
        return;
      }
      syncScrollMetrics(node);
      followRaf.current = window.requestAnimationFrame(tick);
    };

    followRaf.current = window.requestAnimationFrame(tick);
  }, [cancelFollowEase, setPinned, snapToBottom, syncScrollMetrics]);

  const applyPending = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const anchor = readingAnchor.current;
    const content = contentRef.current;
    const target = anchor && content ? readingAnchorTop(el, content, anchor) : null;
    const top = target ?? pendingTop.current;
    if (top === null) return;
    cancelFollowEase();
    if (Math.abs(el.scrollTop - top) > 0.5) el.scrollTop = top;
    syncScrollMetrics(el);
    if (target !== null || (!anchor && Math.abs(el.scrollTop - top) < 1)) pendingTop.current = null;
  }, [cancelFollowEase, syncScrollMetrics]);

  /** 放回某个位置；null = 立即贴底。 */
  const restoreTo = useCallback(
    (top: number | null, anchor?: ReadingAnchor, restoreOptions?: RestoreToOptions) => {
      cancelFollowEase();
      resetStreamPacing();
      readingAnchor.current = top === null ? undefined : anchor;
      setPinned(top === null);
      pendingTop.current = top;
      if (top === null) {
        const settleMs = restoreOptions?.settleMs ?? 0;
        if (settleMs > 0) {
          const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
          const maxSettleMs = Math.max(settleMs, restoreOptions?.maxSettleMs ?? DEFAULT_RESTORE_SETTLE_MAX_MS);
          const slideMs = Math.min(settleMs, restoreOptions?.slideMs ?? DEFAULT_RESTORE_SETTLE_SLIDE_MS);
          restoreSettleUntilMs.current = nowMs + settleMs;
          restoreSettleCapUntilMs.current = nowMs + maxSettleMs;
          restoreSettleSlideMs.current = slideMs;
        } else {
          restoreSettleUntilMs.current = 0;
          restoreSettleCapUntilMs.current = 0;
          restoreSettleSlideMs.current = 0;
        }
        snapToBottom();
      } else {
        restoreSettleUntilMs.current = 0;
        restoreSettleCapUntilMs.current = 0;
        restoreSettleSlideMs.current = 0;
        applyPending();
      }
    },
    [cancelFollowEase, setPinned, snapToBottom, applyPending]
  );

  // Read geometry only when leaving a session or prepending a page, never
  // on every scroll event. lastTop still works for a temporarily hidden view.
  const position = useCallback((forceAnchor = false) => {
    const el = viewportRef.current;
    const content = contentRef.current;
    const liveTop = el && el.clientHeight > 0 ? el.scrollTop : lastTop.current;
    const anchor = (forceAnchor || !pinned.current) && el && content ? captureReadingAnchor(el, content) : undefined;
    return {
      top: pendingTop.current ?? liveTop,
      pinned: !forceAnchor && pinned.current,
      ...(anchor ? { anchor } : {}),
    };
  }, []);

  const pauseFollowing = useCallback(() => {
    cancelFollowEase();
    restoreSettleUntilMs.current = 0;
    restoreSettleCapUntilMs.current = 0;
    restoreSettleSlideMs.current = 0;
    setPinned(false);
    pendingTop.current = null;
    readingAnchor.current = undefined;
    if (viewportRef.current) syncScrollMetrics(viewportRef.current);
  }, [cancelFollowEase, setPinned, syncScrollMetrics]);

  const preserveReadingPosition = useCallback(() => {
    pauseFollowing();
    readingAnchor.current = position().anchor;
  }, [pauseFollowing, position]);

  useEffect(() => {
    const el = viewportRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    syncScrollMetrics(el);
    el.dataset.stickPinned = pinned.current ? "true" : "false";

    let intentUntil = 0;
    const checkEdge = (delta: number) => {
      if (delta < 0 && el.scrollTop <= 160) historyEdge.current?.("before");
      else if (delta > 0 && distanceFromBottom(el) <= 160) historyEdge.current?.("after");
      else return;
      intentUntil = 0;
    };
    const markIntent = (delta: number) => {
      intentUntil = performance.now() + 300;
      // No scroll event fires when already against an edge.
      if ((delta < 0 && el.scrollTop <= 1) || (delta > 0 && distanceFromBottom(el) <= 1)) checkEdge(delta);
    };
    const onScroll = () => {
      const delta = el.scrollTop - lastTop.current;
      const layoutChanged =
        el.scrollHeight !== lastScrollHeight.current ||
        el.clientHeight !== lastClientHeight.current;
      syncScrollMetrics(el);
      const userScrollbarMove = !layoutChanged || scrollbarPointerActive.current;
      if (Math.abs(delta) > 1 && readingAnchor.current && userScrollbarMove) pauseFollowing();
      if (pendingTop.current !== null) return;
      const remaining = distanceFromBottom(el);
      // Layout-only scroll events must not detach a pinned bottom reader
      // or reattach a paused reader near the bottom.
      if (delta < -1 && remaining > AT_BOTTOM_TOLERANCE_PX && userScrollbarMove) pauseFollowing();
      else if (delta > 0 && remaining <= AT_BOTTOM_TOLERANCE_PX) setPinned(true);
      if (scrollbarPointerActive.current || (!layoutChanged && performance.now() < intentUntil)) checkEdge(delta);
    };
    const onPointerDown = (e: PointerEvent) => {
      if (e.target !== el) {
        // Freeze active scroll easing when user clicks an interactive control inside the chat
        // so the target never slides out from under the cursor between pointerdown and click.
        if (followRaf.current !== null) cancelFollowEase();
        return;
      }
      scrollbarPointerActive.current = true;
      if (readingAnchor.current) pauseFollowing();
    };
    const onWindowBlur = () => {
      // Sandboxed preview iframes swallow pointerdown; stop any in-flight scroll ease the
      // moment focus enters an iframe inside the viewport so clicks land cleanly.
      if (
        followRaf.current !== null &&
        document.activeElement instanceof HTMLIFrameElement &&
        el.contains(document.activeElement)
      ) {
        cancelFollowEase();
      }
    };
    const onPointerUp = () => {
      scrollbarPointerActive.current = false;
    };
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || nestedScrollHandles(e.target, el, e.deltaY)) return;
      if (e.deltaY !== 0 && readingAnchor.current) pauseFollowing();
      if (e.deltaY < 0 && (el.scrollTop > 0 || pendingTop.current !== null)) pauseFollowing();
      if (e.deltaY > 0 && distanceFromBottom(el) <= AT_BOTTOM_TOLERANCE_PX) restoreTo(null);
      if (e.deltaY) markIntent(e.deltaY);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !(e.target instanceof Element) ||
          e.target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return;
      const up = ["ArrowUp", "PageUp", "Home"].includes(e.key) || (e.key === " " && e.shiftKey);
      const down = ["ArrowDown", "PageDown", "End"].includes(e.key) || (e.key === " " && !e.shiftKey);
      if (up && !nestedScrollHandles(e.target, el, -1)) {
        pauseFollowing();
        markIntent(-1);
      }
      if (down && !nestedScrollHandles(e.target, el, 1)) {
        if (distanceFromBottom(el) <= AT_BOTTOM_TOLERANCE_PX) restoreTo(null);
        else if (readingAnchor.current) pauseFollowing();
        markIntent(1);
      }
    };
    const onTouchMove = (e: TouchEvent) => {
      if (!nestedScrollHandles(e.target, el, 0)) {
        pauseFollowing();
        markIntent(0);
      }
    };
    const onDisclosure = (e: MouseEvent) => {
      if (!(e.target instanceof Element)) return;
      const control = e.target.closest('button[aria-expanded="false"], summary');
      if (!control?.closest("[data-message-id]") || control.hasAttribute("aria-haspopup")) return;
      if (control.tagName === "SUMMARY" && control.parentElement?.hasAttribute("open")) return;
      pauseFollowing();
    };

    const onPauseRequest = () => {
      pauseFollowing();
    };

    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener(PAUSE_STICK_TO_BOTTOM_EVENT, onPauseRequest);
    el.addEventListener("pointerdown", onPointerDown, { passive: true });
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("pointerup", onPointerUp, { passive: true });
    window.addEventListener("pointercancel", onPointerUp, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true });
    el.addEventListener("keydown", onKey);
    el.addEventListener("click", onDisclosure, true);
    // Dedupe on whole-pixel sizes: sub-pixel / no-op notifications (composer
    // growing, scrollbars, DPI rounding) must not trigger a scroll each time.
    // When viewport dimensions or content width change (e.g. opening a file tab,
    // toggling sidebar/filetree/terminal, or dragging a split handle), snap
    // synchronously instead of running the streaming spring ease so the chat
    // never visibly slides downward on layout reflow.
    const lastSize = new WeakMap<Element, { w: number; h: number }>();
    const ro = new ResizeObserver((entries) => {
      let changed = false;
      let layoutReflow = false;
      for (const e of entries) {
        const w = Math.round(e.contentRect.width);
        const h = Math.round(e.contentRect.height);
        const prev = lastSize.get(e.target);
        if (!prev || prev.w !== w || prev.h !== h) {
          if (prev) {
            if (e.target === el && (prev.w !== w || prev.h !== h)) layoutReflow = true;
            else if (e.target === content && prev.w !== w) layoutReflow = true;
          }
          lastSize.set(e.target, { w, h });
          changed = true;
        }
      }
      if (changed) {
        if (layoutReflow) {
          const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
          layoutSettleUntilMs.current = nowMs + 250;
        }
        applyPending();
        if (layoutReflow && pinned.current) snapToBottom();
        else follow();
        syncAwayAttr(el);
      }
    });
    ro.observe(content);
    ro.observe(el);
    return () => {
      cancelFollowEase();
      scrollbarPointerActive.current = false;
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener(PAUSE_STICK_TO_BOTTOM_EVENT, onPauseRequest);
      el.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("blur", onWindowBlur);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("keydown", onKey);
      el.removeEventListener("click", onDisclosure, true);
      ro.disconnect();
    };
  }, [follow, applyPending, pauseFollowing, restoreTo, cancelFollowEase, setPinned, syncScrollMetrics, syncAwayAttr]);

  return { viewportRef, contentRef, restoreTo, position, pauseFollowing, preserveReadingPosition, applyPending };
}
