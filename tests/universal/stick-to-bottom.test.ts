import { describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  dispatchPauseStickToBottom,
  distanceFromBottom,
  STICK_THRESHOLD_PX,
  useStickToBottom,
} from "../../src/hooks/useStickToBottom";

describe("stick to bottom", () => {
  it("measures distance from bottom and never goes negative", () => {
    expect(distanceFromBottom({ scrollHeight: 1000, scrollTop: 600, clientHeight: 400 })).toBe(0);
    expect(distanceFromBottom({ scrollHeight: 1000, scrollTop: 500, clientHeight: 400 })).toBe(100);
    expect(distanceFromBottom({ scrollHeight: 1000, scrollTop: 700, clientHeight: 400 })).toBe(0);
  });
  it("uses an ~80px threshold", () => {
    expect(STICK_THRESHOLD_PX).toBe(80);
  });

  it("preserves a reader's position through growth and resumes on an explicit jump", async () => {
    let observeResize = () => {};
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) {
        observeResize = () => callback([{
          target: viewport.firstElementChild!,
          contentRect: { width: 400, height: scrollHeight },
        } as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      observe() {}
      disconnect() {}
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    let scrollHeight = 1000;
    let scrollTop = 0;
    let viewport: HTMLDivElement;
    let scroll!: ReturnType<typeof useStickToBottom>;
    function Harness() {
      scroll = useStickToBottom({ smoothFollow: false });
      return createElement("div", { ref: scroll.viewportRef },
        createElement("div", { ref: scroll.contentRef, "data-message-id": "m1" },
          createElement("button", { "aria-expanded": "false" }, "展开工具"),
          createElement("pre", { style: { overflowY: "auto" } }, "工具输出")));
    }

    try {
      await act(async () => root.render(createElement(Harness)));
      viewport = scroll.viewportRef.current as HTMLDivElement;
      Object.defineProperties(viewport, {
        clientHeight: { value: 400 },
        scrollHeight: { get: () => scrollHeight },
        scrollTop: { get: () => scrollTop, set: (top: number) => { scrollTop = Math.min(top, scrollHeight - 400); } },
      });
      scroll.restoreTo(null);
      expect(scrollTop).toBe(600);

      const output = viewport.querySelector("pre")!;
      Object.defineProperties(output, {
        clientHeight: { value: 100 }, scrollHeight: { value: 500 }, scrollTop: { value: 50 },
      });
      output.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -20 }));
      scrollHeight = 1100;
      observeResize();
      expect(scrollTop).toBe(700);

      viewport.querySelector("button")!.click();
      viewport.dispatchEvent(new Event("scroll"));
      scrollHeight = 1200;
      observeResize();
      expect(scrollTop).toBe(700);
      expect(scroll.position()).toEqual({ top: 700, pinned: false });

      scroll.restoreTo(null);
      scrollHeight = 1300;
      observeResize();
      expect(scroll.position()).toEqual({ top: 900, pinned: true });

      scroll.restoreTo(1000);
      viewport.dispatchEvent(new Event("scroll"));
      scrollHeight = 1600;
      observeResize();
      expect(scroll.position()).toEqual({ top: 1000, pinned: false });
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("preserves active reading anchors across layout-driven scroll events and keeps streaming pinned through clamping and fractional DPI", async () => {
    let observeResize = () => {};
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) {
        observeResize = () => callback([{
          target: viewport.firstElementChild!,
          contentRect: { width: 400, height: scrollHeight },
        } as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      observe() {}
      disconnect() {}
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    let scrollHeight = 2000;
    let scrollTop = 0;
    let blockTop = 650;
    let viewport!: HTMLDivElement;
    let blockEl!: HTMLParagraphElement;
    let msgEl!: HTMLDivElement;
    let scroll!: ReturnType<typeof useStickToBottom>;
    function Harness() {
      scroll = useStickToBottom({ smoothFollow: false });
      return createElement("div", { ref: scroll.viewportRef },
        createElement("div", { ref: scroll.contentRef },
          createElement("div", { "data-slot": "message", "data-message-id": "m1" },
            createElement("div", { "data-slot": "message-body" },
              createElement("p", null, "Anchored paragraph")))));
    }

    try {
      await act(async () => root.render(createElement(Harness)));
      viewport = scroll.viewportRef.current as HTMLDivElement;
      msgEl = viewport.querySelector('[data-message-id="m1"]') as HTMLDivElement;
      blockEl = viewport.querySelector("p") as HTMLParagraphElement;
      Object.defineProperties(viewport, {
        clientHeight: { configurable: true, value: 400 },
        scrollHeight: { configurable: true, get: () => scrollHeight },
        scrollTop: {
          configurable: true,
          get: () => scrollTop,
          set: (top: number) => {
            scrollTop = Math.min(Math.max(0, top), Math.max(0, scrollHeight - 400));
          },
        },
      });
      viewport.getBoundingClientRect = () =>
        ({ top: 100, bottom: 500, height: 400, left: 0, right: 400, width: 400, x: 0, y: 100, toJSON: () => ({}) }) as DOMRect;
      msgEl.getBoundingClientRect = () =>
        ({ top: 100 - scrollTop, bottom: 2000 - scrollTop, height: 1900, left: 0, right: 400, width: 400, x: 0, y: 100 - scrollTop, toJSON: () => ({}) }) as DOMRect;
      blockEl.getBoundingClientRect = () => {
        const top = 100 + blockTop - scrollTop;
        return { top, bottom: top + 40, height: 40, left: 0, right: 400, width: 400, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      };

      // Restore to an anchored paragraph. While async blocks settle above it,
      // scrollHeight grows and a browser-initiated scroll event fires: readingAnchor
      // must survive so ResizeObserver can re-align to the shifted paragraph.
      scroll.restoreTo(650, {
        messageId: "m1",
        offset: 0,
        block: { index: 0, tag: "P", offset: 0, scope: "body" },
      });
      expect(scrollTop).toBe(650);

      blockTop = 820;
      scrollHeight = 2300;
      scrollTop = 620;
      viewport.dispatchEvent(new Event("scroll"));
      observeResize();
      expect(scrollTop).toBe(820);

      // position() reads live scrollTop when viewport has non-zero clientHeight.
      scrollTop = 500;
      expect(scroll.position().top).toBe(500);

      // Pinned bottom viewport must stay pinned if content briefly shrinks (clamping
      // scrollTop down) and grows before the async scroll event arrives.
      scroll.restoreTo(null);
      expect(scroll.position().pinned).toBe(true);
      expect(scrollTop).toBe(1900);
      scrollTop = 1850;
      scrollHeight = 2320;
      viewport.dispatchEvent(new Event("scroll"));
      expect(scroll.position().pinned).toBe(true);

      // Fractional DPI scaling can leave 1.5px remaining at max scrollTop;
      // scrolling down into that range must still re-pin.
      scroll.pauseFollowing();
      scrollTop = 1000;
      viewport.dispatchEvent(new Event("scroll"));
      expect(scroll.position().pinned).toBe(false);
      scrollTop = scrollHeight - 400 - 1.5;
      viewport.dispatchEvent(new Event("scroll"));
      expect(scroll.position().pinned).toBe(true);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("snaps synchronously without downward spring animation when opening an editor pane narrows viewport width", async () => {
    let roCallback: ResizeObserverCallback | null = null;
    const observed: Element[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: ResizeObserverCallback) {
          roCallback = cb;
        }
        observe(target: Element) {
          observed.push(target);
        }
        disconnect() {}
      },
    );
    const rafSpy = vi.fn(() => 1);
    vi.stubGlobal("requestAnimationFrame", rafSpy);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    let scroll!: ReturnType<typeof useStickToBottom>;
    function Harness() {
      scroll = useStickToBottom({ smoothFollow: true });
      return createElement(
        "div",
        { ref: scroll.viewportRef },
        createElement("div", { ref: scroll.contentRef }, "content"),
      );
    }

    try {
      await act(async () => root.render(createElement(Harness)));
      const viewport = scroll.viewportRef.current as HTMLDivElement;
      const content = scroll.contentRef.current as HTMLDivElement;
      let scrollHeight = 2000;
      let scrollTop = 1600;
      Object.defineProperties(viewport, {
        clientHeight: { configurable: true, value: 400 },
        scrollHeight: { configurable: true, get: () => scrollHeight },
        scrollTop: {
          configurable: true,
          get: () => scrollTop,
          set: (top: number) => {
            scrollTop = Math.min(Math.max(0, top), Math.max(0, scrollHeight - 400));
          },
        },
      });

      const emitResize = (vpW: number, vpH: number, contentW: number, contentH: number) => {
        roCallback?.(
          [
            { target: viewport, contentRect: { width: vpW, height: vpH } } as unknown as ResizeObserverEntry,
            { target: content, contentRect: { width: contentW, height: contentH } } as unknown as ResizeObserverEntry,
          ],
          {} as ResizeObserver,
        );
      };

      // Initial measurement at wide layout (no editor pane open)
      emitResize(1100, 400, 1100, 2000);
      rafSpy.mockClear();

      // Opening a file narrows the chat column to 500px -> paragraphs re-wrap -> scrollHeight jumps +1500px
      scrollHeight = 3500;
      emitResize(500, 400, 500, 3500);

      // Must snap synchronously to bottom without launching a rAF spring animation
      expect(scrollTop).toBe(3100);
      expect(rafSpy).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("pauses following on dispatchPauseStickToBottom and keeps data-stick-away synced as single source of truth", async () => {
    const roHolder: { cb: ResizeObserverCallback | null } = { cb: null };
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) {
        roHolder.cb = callback;
      }
      observe() {}
      disconnect() {}
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    let scroll!: ReturnType<typeof useStickToBottom>;
    function Harness() {
      scroll = useStickToBottom({ smoothFollow: false });
      return createElement(
        "div",
        { ref: scroll.viewportRef },
        createElement("div", { ref: scroll.contentRef }, "content"),
      );
    }

    try {
      await act(async () => root.render(createElement(Harness)));
      const viewport = scroll.viewportRef.current as HTMLDivElement;
      const content = scroll.contentRef.current as HTMLDivElement;
      let scrollHeight = 2000;
      let scrollTop = 1600;
      Object.defineProperties(viewport, {
        clientHeight: { configurable: true, value: 400 },
        scrollHeight: { configurable: true, get: () => scrollHeight },
        scrollTop: {
          configurable: true,
          get: () => scrollTop,
          set: (top: number) => {
            scrollTop = Math.min(Math.max(0, top), Math.max(0, scrollHeight - 400));
          },
        },
      });

      scroll.restoreTo(null);
      expect(viewport.dataset.stickPinned).toBe("true");
      expect(viewport.dataset.stickAway).toBe("false");

      // Programmatic anchor / steer jump dispatches pause event before scrolling upward
      dispatchPauseStickToBottom(viewport);
      expect(viewport.dataset.stickPinned).toBe("false");
      // Still at bottom (distance = 0): away must stay false so button does not flash on non-scrollable chats
      expect(viewport.dataset.stickAway).toBe("false");

      // Scroll moves upward to target message; subsequent streaming growth must NOT yank back to bottom
      scrollTop = 500;
      viewport.dispatchEvent(new Event("scroll"));
      expect(viewport.dataset.stickAway).toBe("true");

      scrollHeight = 2400;
      roHolder.cb?.(
        [{ target: content, contentRect: { width: 800, height: 2400 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      expect(scrollTop).toBe(500);
      expect(viewport.dataset.stickAway).toBe("true");

      // Clicking "跳到最新" restores bottom and hides button immediately
      scroll.restoreTo(null);
      expect(scrollTop).toBe(2000);
      expect(viewport.dataset.stickPinned).toBe("true");
      expect(viewport.dataset.stickAway).toBe("false");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });
});
