import { useCallback, useEffect, useRef } from "react";

/** 距底部小于该值视为“在底部”（与“回到底部”按钮隐藏的状态一致）。 */
export const STICK_THRESHOLD_PX = 80;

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
 * - 跟随在 ResizeObserver 回调里同步写 scrollTop：RO 在布局之后、绘制之前触发，
 *   这一帧就能把底部贴住。若改成再排一个 rAF，内容已经长高但滚动还没跟上，
 *   必然出现一帧“底部被顶上去再弹回来”的抖动。
 * - 不用 smooth 行为：连续的平滑动画互相打断才是抖动的来源，平滑感来自内容本身逐步增长。
 */
export function useStickToBottom<T extends HTMLElement = HTMLDivElement>() {
  const viewportRef = useRef<T | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const pinned = useRef(true);
  const lastTop = useRef(0);
  /** 要放回的位置：内容还没长到那么高时先记着，长高了再放（用户一动就作废）。 */
  const pendingTop = useRef<number | null>(null);

  const follow = useCallback(() => {
    const el = viewportRef.current;
    if (!el || !pinned.current) return;
    // 写 scrollHeight 会被浏览器夹到最大可滚动值，回读得到真实位置。
    el.scrollTop = el.scrollHeight;
    lastTop.current = el.scrollTop;
  }, []);

  const applyPending = useCallback(() => {
    const el = viewportRef.current;
    const top = pendingTop.current;
    if (!el || top === null) return;
    el.scrollTop = top;
    lastTop.current = el.scrollTop;
    if (Math.abs(el.scrollTop - top) < 1) pendingTop.current = null;
  }, []);

  /** 放回某个位置；null = 贴底。 */
  const restoreTo = useCallback(
    (top: number | null) => {
      pinned.current = top === null;
      pendingTop.current = top;
      if (top === null) follow();
      else applyPending();
    },
    [follow, applyPending]
  );

  /** 现在的位置（还没放到位的，按要放的位置算）。 */
  const position = useCallback(
    () => ({ top: pendingTop.current ?? lastTop.current, pinned: pinned.current }),
    []
  );

  const pauseFollowing = useCallback(() => {
    pinned.current = false;
    pendingTop.current = null;
    if (viewportRef.current) lastTop.current = viewportRef.current.scrollTop;
  }, []);

  useEffect(() => {
    const el = viewportRef.current;
    const content = contentRef.current;
    if (!el || !content) return;

    const onScroll = () => {
      const delta = el.scrollTop - lastTop.current;
      lastTop.current = el.scrollTop;
      if (pendingTop.current !== null) return;
      const remaining = distanceFromBottom(el);
      // Layout-only scroll events must not reattach a paused reader near the bottom.
      if (delta < -1 && remaining > 1) pauseFollowing();
      else if (delta > 0 && remaining <= 1) pinned.current = true;
    };
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || nestedScrollHandles(e.target, el, e.deltaY)) return;
      if (e.deltaY < 0 && (el.scrollTop > 0 || pendingTop.current !== null)) pauseFollowing();
      if (e.deltaY > 0 && distanceFromBottom(el) <= 1) restoreTo(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !(e.target instanceof Element) ||
          e.target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return;
      const up = ["ArrowUp", "PageUp", "Home"].includes(e.key) || (e.key === " " && e.shiftKey);
      const down = ["ArrowDown", "PageDown", "End"].includes(e.key);
      if (up && !nestedScrollHandles(e.target, el, -1)) pauseFollowing();
      if (down && !nestedScrollHandles(e.target, el, 1) && distanceFromBottom(el) <= 1) restoreTo(null);
    };
    const onTouchMove = (e: TouchEvent) => {
      if (!nestedScrollHandles(e.target, el, 0)) pauseFollowing();
    };
    const onDisclosure = (e: MouseEvent) => {
      if (!(e.target instanceof Element)) return;
      const control = e.target.closest('button[aria-expanded="false"], summary');
      if (!control?.closest("[data-message-id]") || control.hasAttribute("aria-haspopup")) return;
      if (control.tagName === "SUMMARY" && control.parentElement?.hasAttribute("open")) return;
      pauseFollowing();
    };

    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true });
    el.addEventListener("keydown", onKey);
    el.addEventListener("click", onDisclosure, true);
    // Dedupe on whole-pixel sizes: sub-pixel / no-op notifications (composer
    // growing, scrollbars, DPI rounding) must not trigger a scroll each time.
    const lastSize = new WeakMap<Element, string>();
    const ro = new ResizeObserver((entries) => {
      let changed = false;
      for (const e of entries) {
        const k = `${Math.round(e.contentRect.width)}x${Math.round(e.contentRect.height)}`;
        if (lastSize.get(e.target) !== k) {
          lastSize.set(e.target, k);
          changed = true;
        }
      }
      if (changed) {
        applyPending();
        follow();
      }
    });
    ro.observe(content);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("keydown", onKey);
      el.removeEventListener("click", onDisclosure, true);
      ro.disconnect();
    };
  }, [follow, applyPending, pauseFollowing, restoreTo]);

  return { viewportRef, contentRef, restoreTo, position, pauseFollowing };
}
