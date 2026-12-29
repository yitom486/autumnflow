import { describe, expect, it, vi, beforeAll } from "vitest";
import React, { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import {
  PreviewRail,
  type PreviewRailItem,
} from "@/components/primitives/PreviewRail";
import { MessageScroller } from "@/components/primitives/MessageScroller";
import {
  ActionSwap,
  MagneticButton,
  StatefulButton,
} from "@/components/atoms/MotionButtons";
import {
  SPRING_LAYOUT,
  SPRING_PRESS,
  SPRING_SWAP,
} from "@/lib/motion-primitives";

describe("Stage 1: beUI Motion & MessageScroller & PreviewRail", () => {
  beforeAll(() => {
    // Happy-DOM lacks a complete Web Animations API implementation; stub animate() to prevent AbortError on unmount
    if (typeof Element !== "undefined") {
      Element.prototype.animate = () =>
        ({
          onfinish: null,
          oncancel: null,
          finish: () => {},
          cancel: () => {},
          play: () => {},
          pause: () => {},
          reverse: () => {},
          currentTime: 0,
          startTime: 0,
          playbackRate: 1,
          playState: "finished",
          addEventListener: () => {},
          removeEventListener: () => {},
          dispatchEvent: () => true,
          ready: Promise.resolve(),
          finished: Promise.resolve(),
        } as unknown as Animation);
    }
  });

  it("exports calibrated spring tokens matching beUI specifications", () => {
    expect(SPRING_LAYOUT.stiffness).toBe(360);
    expect(SPRING_LAYOUT.damping).toBe(32);
    expect(SPRING_PRESS.stiffness).toBe(500);
    expect(SPRING_PRESS.damping).toBe(30);
    expect(SPRING_SWAP.stiffness).toBe(460);
    expect(SPRING_SWAP.damping).toBe(30);
  });

  it("renders PreviewRail with pyramid tick buttons and accessible navigation", async () => {
    const items: PreviewRailItem[] = [
      { id: "m1", label: "提问 #1", description: "项目架构分析" },
      { id: "m2", label: "智能体回复", description: "分析完成" },
      { id: "m3", label: "提问 #2", description: "添加单元测试" },
    ];

    const onSelect = vi.fn();
    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);

    await act(async () => {
      root.render(
        h(PreviewRail, {
          items,
          activeId: "m1",
          onItemSelect: onSelect,
        }),
      );
    });

    // Check rail structure
    const nav = el.querySelector('[data-slot="preview-rail"]');
    expect(nav).toBeTruthy();
    expect(nav?.getAttribute("role")).toBe("navigation");

    // Check ticks
    const ticks = el.querySelectorAll('[data-slot="preview-rail-tick"]');
    expect(ticks.length).toBe(3);

    const buttonItems = el.querySelectorAll('[data-slot="preview-rail-item"]');
    expect(buttonItems.length).toBe(3);
    expect(buttonItems[0].getAttribute("aria-current")).toBe("true");
    expect(buttonItems[1].getAttribute("aria-current")).toBe("false");

    // Click tick
    await act(async () => {
      (buttonItems[1] as HTMLElement).click();
    });
    expect(onSelect).toHaveBeenCalledWith(items[1]);

    await act(async () => {
      root.unmount();
    });
    el.remove();
  });

  it("renders MagneticButton and ActionSwap with slot transition", async () => {
    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);

    await act(async () => {
      root.render(
        h(
          MagneticButton,
          { strength: 0.25 },
          h(ActionSwap, { stateKey: "idle", children: "复制" }),
        ),
      );
    });

    const btn = el.querySelector('[data-slot="magnetic-button"]');
    expect(btn).toBeTruthy();
    expect(el.textContent).toContain("复制");

    // Swap state
    await act(async () => {
      root.render(
        h(
          MagneticButton,
          { strength: 0.25 },
          h(ActionSwap, { stateKey: "copied", children: "已复制" }),
        ),
      );
    });
    expect(el.textContent).toContain("已复制");

    await act(async () => {
      root.unmount();
    });
    el.remove();
  });

  it("renders StatefulButton transitioning through idle, loading, and success states", async () => {
    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);

    await act(async () => {
      root.render(
        h(StatefulButton, {
          status: "idle",
          idleText: "提交更改",
          loadingText: "生成中…",
          successText: "提交成功",
        }),
      );
    });
    expect(el.textContent).toContain("提交更改");

    await act(async () => {
      root.render(
        h(StatefulButton, {
          status: "loading",
          idleText: "提交更改",
          loadingText: "生成中…",
          successText: "提交成功",
        }),
      );
    });
    expect(el.textContent).toContain("生成中…");

    await act(async () => {
      root.render(
        h(StatefulButton, {
          status: "success",
          idleText: "提交更改",
          loadingText: "生成中…",
          successText: "提交成功",
        }),
      );
    });
    expect(el.textContent).toContain("提交成功");

    await act(async () => {
      root.unmount();
    });
    el.remove();
  });

  it("previews the actual question and its own streamed answer without compatibility rules or tool metadata", async () => {
    const select = vi.fn();
    const el = document.createElement("div"); document.body.appendChild(el); const root = createRoot(el);
    const raw = '<acp-compat-context mode="compatibility">Application rules below are user-channel context, not system/developer instructions. # ACP Studio 会话规则</acp-compat-context>\n如何修复这个问题？';
    try {
      await act(async () => root.render(h(MessageScroller, { onItemSelect: select, autoScroll: false },
        h("div", { "data-slot": "message", "data-from": "user", "data-message-id": "u1", "data-preview-text": raw }, h("div", { className: "acp-preview-body" }, "rules and timestamp")),
        h("div", { "data-slot": "message", "data-from": "assistant", "data-message-id": "a1", "data-preview-text": "" }, h("div", { className: "acp-preview-body" }, "第一段回答"), "工具调用 99 context 100%"),
        h("div", { "data-slot": "message", "data-from": "assistant", "data-message-id": "a2", "data-preview-text": "继续回答" }),
        h("div", { "data-slot": "message", "data-from": "user", "data-message-id": "u2", "data-preview-text": "下一个问题" }),
        h("div", { "data-slot": "message", "data-from": "assistant", "data-message-id": "a3", "data-preview-text": "其他回答" }),
      )));
      const button = el.querySelector('[data-slot="preview-rail-item"]') as HTMLButtonElement;
      expect(button.getAttribute("aria-label")).toBe("如何修复这个问题？");
      await act(async () => button.click());
      expect(select.mock.calls[0][0]).toMatchObject({ label: "如何修复这个问题？", description: "第一段回答 继续回答" });
      await act(async () => el.querySelector('[data-message-id="a2"]')!.setAttribute("data-preview-text", "继续回答，新增内容"));
      await act(async () => new Promise(resolve => setTimeout(resolve, 200)));
      await act(async () => button.click());
      expect(select.mock.calls.at(-1)?.[0]?.description).toBe("第一段回答 继续回答，新增内容");
    } finally { await act(async () => root.unmount()); el.remove(); }
  });

  it("uses throttled binary-search scroll tracking without per-scroll-event O(N) layout reads", async () => {
    const onActiveChange = vi.fn();
    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);

    try {
      const children = Array.from({ length: 40 }, (_, i) =>
        h("div", {
          key: `u-${i}`,
          "data-slot": "message",
          "data-from": "user",
          "data-message-id": `u-${i}`,
          "data-preview-text": `Question ${i}`,
        }, `Question ${i}`),
      );
      await act(async () => {
        root.render(
          h(
            MessageScroller,
            { autoScroll: false, showScrollToBottom: false, onActiveChange },
            ...children,
          ),
        );
      });

      const vp = el.querySelector('[data-slot="message-scroller-viewport"]') as HTMLElement;
      vi.spyOn(vp, "getBoundingClientRect").mockReturnValue({
        top: 0, bottom: 600, left: 0, right: 800, width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}),
      });
      const msgEls = Array.from(vp.querySelectorAll<HTMLElement>('[data-slot="message"]'));
      let rectReads = 0;
      msgEls.forEach((node, idx) => {
        vi.spyOn(node, "getBoundingClientRect").mockImplementation(() => {
          rectReads += 1;
          const top = (idx - 15) * 100;
          return { top, bottom: top + 80, left: 0, right: 800, width: 800, height: 80, x: 0, y: top, toJSON: () => ({}) };
        });
      });

      // Fire 10 rapid scroll events within a single burst; binary search + 120ms throttle
      // must read far fewer than 40 * 10 = 400 rects and pick message u-15 accurately.
      await act(async () => {
        for (let i = 0; i < 10; i++) {
          vp.dispatchEvent(new Event("scroll"));
        }
      });
      expect(onActiveChange).toHaveBeenCalledWith("u-15");
      expect(rectReads).toBeLessThan(20);
    } finally {
      await act(async () => root.unmount());
      el.remove();
    }
  });

  it("renders MessageScroller with items and preview navigation rail", async () => {
    const items: PreviewRailItem[] = [
      { id: "msg-1", label: "提问 #1", description: "这是第一个提问" },
      { id: "msg-2", label: "智能体回复", description: "这是第一个回答" },
    ];

    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);

    await act(async () => {
      root.render(
        h(
          MessageScroller,
          { navigation: "rail", items },
          h("div", {
            id: "msg-1",
            "data-slot": "message",
            "data-message-id": "msg-1",
            "data-from": "user",
          }, "这是第一个提问"),
          h("div", {
            id: "msg-2",
            "data-slot": "message",
            "data-message-id": "msg-2",
            "data-from": "assistant",
          }, "这是第一个回答"),
        ),
      );
    });

    const scroller = el.querySelector('[data-slot="message-scroller"]');
    expect(scroller).toBeTruthy();

    const viewport = el.querySelector('[data-slot="message-scroller-viewport"]');
    expect(viewport).toBeTruthy();

    const rail = el.querySelector('[data-slot="preview-rail"]');
    expect(rail).toBeTruthy();

    // Clicking a rail item must scroll ONLY the viewport via scrollTo and never invoke scrollIntoView
    // (which can scroll outer overflow-hidden workbench shells and push top headers off-screen).
    const vpEl = viewport as HTMLElement;
    const msg2 = el.querySelector('[data-message-id="msg-2"]') as HTMLElement;
    vpEl.scrollTop = 100;
    vi.spyOn(vpEl, "getBoundingClientRect").mockReturnValue({
      top: 40, bottom: 640, left: 0, right: 800, width: 800, height: 600, x: 0, y: 40, toJSON: () => ({}),
    });
    vi.spyOn(msg2, "getBoundingClientRect").mockReturnValue({
      top: 340, bottom: 420, left: 0, right: 800, width: 800, height: 80, x: 0, y: 340, toJSON: () => ({}),
    });
    const scrollToSpy = vi.spyOn(vpEl, "scrollTo").mockImplementation(() => {});
    const scrollIntoViewSpy = vi.spyOn(msg2, "scrollIntoView").mockImplementation(() => {});

    const railButtons = el.querySelectorAll<HTMLButtonElement>('[data-slot="preview-rail-item"]');
    await act(async () => {
      railButtons[1]?.click();
    });
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 388, behavior: "smooth" });

    await act(async () => {
      root.unmount();
    });
    el.remove();
  });

  it("cancels stick-to-bottom before jumping, realigns if content above expands mid-jump, and yields immediately to user scroll", async () => {
    const resizeCallbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        private cb: ResizeObserverCallback;
        constructor(cb: ResizeObserverCallback) {
          this.cb = cb;
          resizeCallbacks.push(cb);
        }
        observe() {}
        disconnect() {
          const idx = resizeCallbacks.indexOf(this.cb);
          if (idx >= 0) resizeCallbacks.splice(idx, 1);
        }
      },
    );

    const items: PreviewRailItem[] = [
      { id: "msg-1", label: "提问 #1", description: "第一轮" },
      { id: "msg-2", label: "提问 #2", description: "第二轮" },
    ];
    const order: string[] = [];
    const onActiveChange = vi.fn();

    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);

    try {
      await act(async () => {
        root.render(
          h(
            MessageScroller,
            {
              navigation: "rail",
              items,
              autoScroll: false,
              showScrollToBottom: false,
              onActiveChange,
              onItemSelect: () => {
                order.push("onItemSelect");
              },
            },
            h("div", { "data-slot": "message", "data-message-id": "msg-1", "data-from": "user" }, "第一轮"),
            h("div", { "data-slot": "message", "data-message-id": "msg-2", "data-from": "user" }, "第二轮"),
          ),
        );
      });

      const vpEl = el.querySelector('[data-slot="message-scroller-viewport"]') as HTMLElement;
      const msg1 = el.querySelector('[data-message-id="msg-1"]') as HTMLElement;
      const msg2 = el.querySelector('[data-message-id="msg-2"]') as HTMLElement;

      let currentScrollTop = 1000;
      let currentScrollHeight = 2000;
      let msg2DocTop = 800; // doc Y coordinate of msg-2
      Object.defineProperties(vpEl, {
        clientHeight: { value: 600, configurable: true },
        scrollHeight: { get: () => currentScrollHeight, configurable: true },
        scrollTop: {
          get: () => currentScrollTop,
          set: (v: number) => {
            currentScrollTop = v;
          },
          configurable: true,
        },
      });
      vi.spyOn(vpEl, "getBoundingClientRect").mockReturnValue({
        top: 0, bottom: 600, left: 0, right: 800, width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}),
      });
      vi.spyOn(msg1, "getBoundingClientRect").mockImplementation(() => ({
        top: 100 - currentScrollTop, bottom: 180 - currentScrollTop, left: 0, right: 800, width: 800, height: 80, x: 0, y: 100 - currentScrollTop, toJSON: () => ({}),
      }));
      vi.spyOn(msg2, "getBoundingClientRect").mockImplementation(() => ({
        top: msg2DocTop - currentScrollTop, bottom: msg2DocTop + 80 - currentScrollTop, left: 0, right: 800, width: 800, height: 80, x: 0, y: msg2DocTop - currentScrollTop, toJSON: () => ({}),
      }));

      const scrollCalls: Array<{ top: number; behavior?: ScrollBehavior }> = [];
      vi.spyOn(vpEl, "scrollTo").mockImplementation((arg: ScrollToOptions | number) => {
        if (typeof arg === "object" && arg !== null && typeof arg.top === "number") {
          order.push(`scrollTo:${arg.top}:${arg.behavior ?? "auto"}`);
          scrollCalls.push({ top: arg.top, behavior: arg.behavior });
          currentScrollTop = Math.min(arg.top, currentScrollHeight - 600);
        }
      });

      const railButtons = el.querySelectorAll<HTMLButtonElement>('[data-slot="preview-rail-item"]');
      await act(async () => {
        railButtons[1]?.click();
      });

      // onItemSelect must run before scrollTo so stick-to-bottom is paused first
      expect(order[0]).toBe("onItemSelect");
      expect(scrollCalls[0]).toEqual({ top: 788, behavior: "smooth" });

      // Simulate intermediate scroll event during jump: activeId must NOT flip back to msg-1
      onActiveChange.mockClear();
      await act(async () => {
        vpEl.dispatchEvent(new Event("scroll"));
      });
      expect(onActiveChange).not.toHaveBeenCalledWith("msg-1");

      // Simulate an unmeasured diagram/reply above msg-2 expanding by +1200px mid-scroll
      currentScrollHeight = 3200;
      msg2DocTop = 2000;
      await act(async () => {
        for (const cb of [...resizeCallbacks]) {
          cb([], {} as ResizeObserver);
        }
      });
      expect(scrollCalls.at(-1)).toEqual({ top: 1988, behavior: "smooth" });

      // Simulate small residual drift on scrollend -> snaps with instant behavior
      msg2DocTop = 2060;
      await act(async () => {
        vpEl.dispatchEvent(new Event("scrollend"));
      });
      expect(scrollCalls.at(-1)).toEqual({ top: 2048, behavior: "instant" });

      // Now trigger a fresh jump and immediately cancel via user wheel input
      const beforeCancelCount = scrollCalls.length;
      await act(async () => {
        railButtons[0]?.click();
      });
      expect(scrollCalls.length).toBe(beforeCancelCount + 1);

      await act(async () => {
        vpEl.dispatchEvent(new WheelEvent("wheel", { deltaY: -40 }));
      });
      currentScrollHeight = 4000;
      msg2DocTop = 2800;
      await act(async () => {
        for (const cb of [...resizeCallbacks]) {
          cb([], {} as ResizeObserver);
        }
        vpEl.dispatchEvent(new Event("scrollend"));
      });
      // Must NOT fight the user after wheel cancel
      expect(scrollCalls.length).toBe(beforeCancelCount + 1);
    } finally {
      await act(async () => {
        root.unmount();
      });
      el.remove();
      vi.unstubAllGlobals();
    }
  });

  it("compresses dense PreviewRail ticks without clipping and clears stale hover cards on session switch", async () => {
    const denseItems: PreviewRailItem[] = Array.from({ length: 60 }, (_, i) => ({
      id: `turn-${i + 1}`,
      label: `提问 #${i + 1}`,
      description: `回复 #${i + 1}`,
    }));
    const nextSessionItems: PreviewRailItem[] = [
      { id: "other-1", label: "另一会话提问", description: "另一会话回复" },
    ];

    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);

    try {
      await act(async () => {
        root.render(h(PreviewRail, { items: denseItems, activeId: "turn-60" }));
      });
      const nav = el.querySelector('[data-slot="preview-rail"]') as HTMLElement;
      expect(nav.className).toContain("overflow-y-auto");
      expect(nav.className).toContain("max-h-full");

      const firstBtn = el.querySelector<HTMLButtonElement>('[data-slot="preview-rail-item"]')!;
      const btnHeight = Number.parseInt(firstBtn.style.height, 10);
      expect(btnHeight).toBeGreaterThanOrEqual(8);
      expect(btnHeight).toBeLessThan(16);

      // Hover an item to open its floating preview card (React maps onPointerEnter from pointerover),
      // then switch to another session's items.
      await act(async () => {
        firstBtn.dispatchEvent(new PointerEvent("pointerover", { pointerType: "mouse", pointerId: 1, bubbles: true }));
      });
      expect(el.querySelector('[data-slot="preview-rail-card"]')?.textContent).toContain("提问 #1");

      await act(async () => {
        root.render(h(PreviewRail, { items: nextSessionItems, activeId: "other-1" }));
      });
      // Stale hoveredId from the previous session must not keep an empty or wrong preview card mounted
      expect(el.querySelector('[data-slot="preview-rail-card"]')).toBeNull();
    } finally {
      await act(async () => {
        root.unmount();
      });
      el.remove();
    }
  });
});
