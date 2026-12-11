import { describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { distanceFromBottom, STICK_THRESHOLD_PX, useStickToBottom } from "../../src/hooks/useStickToBottom";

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
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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
      scroll = useStickToBottom();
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
});
