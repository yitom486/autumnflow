import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createIncrementalComplexMarkdownScanner,
  extractOpenMermaidTail,
  getComplexMarkdownRanges,
  paceComplexMarkdown,
} from "@/lib/streaming-markdown";
import {
  SNAPSHOT_SNAP_THRESHOLD_CHARS,
  computeNextStreamPosition,
  snapToSafeCodepointEnd,
  useSmoothStreamText,
} from "@/hooks/useSmoothStreamText";
import { projectTranscriptAndLiveToMessages, coalesceBackgroundAssistantMessages } from "@/lib/durable-view-adapter";
import { ToolActivityPanel, DEFAULT_VISIBLE_TOOL_CARDS } from "@/components/assistant/ToolActivityPanel";
import type { LiveTurnState } from "../../shared/durable-types";
import type { TranscriptWindowDto } from "../../shared/contracts";
import {
  createIncrementalMarkdownPreprocessor,
  preprocessMarkdown,
} from "@/lib/markdown-preprocess";
import {
  computeAdaptiveScrollParams,
  computeAnchorScrollDelta,
  getNextFollowScrollTop,
  reportStreamPacing,
  resetStreamPacing,
  stepFollowSpring,
} from "@/lib/scroll-follow";
import { useStickToBottom } from "@/hooks/useStickToBottom";
import { AcpMarkdownText } from "@/components/assistant/AcpMarkdown";
import { useStudioStore } from "@/stores/useStudioStore";
import { AcpAssistantProvider } from "@/components/assistant/AcpAssistantProvider";
import { MessagePrimitive, ThreadPrimitive } from "@assistant-ui/react";
import type { Message } from "@/lib/message-types";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  useStudioStore.getState().resetStudio();
  resetStreamPacing();
});

describe("streaming-markdown scanner and pacing", () => {
  it("finds exact source ranges for fenced code, GFM tables, and display math", () => {
    const md = [
      "Intro paragraph.",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
      "| A | B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "$$",
      "E = mc^2",
      "$$",
      "",
      "Outro.",
    ].join("\n");

    const ranges = getComplexMarkdownRanges(md);
    expect(ranges).toHaveLength(3);
    expect(md.slice(ranges[0].start, ranges[0].end)).toBe("```ts\nconst x = 1;\n```\n");
    expect(md.slice(ranges[1].start, ranges[1].end)).toBe("| A | B |\n| --- | --- |\n| 1 | 2 |\n");
    expect(md.slice(ranges[2].start, ranges[2].end)).toBe("$$\nE = mc^2\n$$\n");
  });

  it("matches full getComplexMarkdownRanges across every character boundary and resets on contraction", () => {
    const scan = createIncrementalComplexMarkdownScanner();
    const md = [
      "Intro paragraph.",
      "",
      "```ts",
      "const a = 1;",
      "const b = 2;",
      "```",
      "",
      "| A | B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "| 3 | 4 |",
      "",
      "$$",
      "E = mc^2",
      "$$",
      "",
      "\\[",
      "x + y = z",
      "\\]",
      "",
      "> ~~~py",
      "> print('hi')",
      "> ~~~",
      "",
      "Outro line.",
    ].join("\n");

    for (let len = 0; len <= md.length; len += 1) {
      const prefix = md.slice(0, len);
      expect(scan(prefix)).toEqual(getComplexMarkdownRanges(prefix));
    }

    // Identical input returns cached ranges
    const sameRef = scan(md);
    expect(scan(md)).toBe(sameRef);

    // Contraction / rewrite falls back cleanly
    const rewritten = "Short\n\n```js\n1\n```\n";
    expect(scan(rewritten)).toEqual(getComplexMarkdownRanges(rewritten));
  });

  it("releases complex blocks dynamically on native rAF without fixed 32ms caps and respects optional budgets", () => {
    const md = "Hello\n\n```ts\nconst a = 1;\nconst b = 2;\n```";
    const ranges = getComplexMarkdownRanges(md);
    expect(ranges).toHaveLength(1);
    const { start, end } = ranges[0];

    // Before entering the fence, snap cleanly to fence start
    expect(paceComplexMarkdown(ranges, 2, start + 5, 4)).toBe(start);
    // Default dynamic pacing (0ms floor) releases immediately on the next rAF frame (e.g. 240Hz = 4ms)
    expect(paceComplexMarkdown(ranges, start, start + 8, 4)).toBe(end);
    // Optional caller-provided dynamic budget still works if backpressure is supplied
    expect(paceComplexMarkdown(ranges, start, start + 8, 5, 10)).toBe(start);
    expect(paceComplexMarkdown(ranges, start, start + 8, 10, 10)).toBe(end);
  });

  it("detects unclosed trailing mermaid fences without affecting already-closed diagrams", () => {
    expect(extractOpenMermaidTail("```mermaid\ngraph TD\n  A-->B\n```")).toBeNull();
    expect(extractOpenMermaidTail("```mermaid\ngraph TD\n  A-->B")).toBe("graph TD\n  A-->B");
    expect(
      extractOpenMermaidTail(
        "```mermaid\ngraph TD\n  A-->B\n```\n\nNext:\n```mermaid\nsequenceDiagram\n  Alice->>Bob: Hi",
      ),
    ).toBe("sequenceDiagram\n  Alice->>Bob: Hi");
    expect(extractOpenMermaidTail("```ts\nconst mermaid = true;")).toBeNull();
  });
});

describe("smooth stream math and surrogate safety", () => {
  it("advances at the same physical speed across 60Hz and 240Hz frame intervals", () => {
    const start = 0;
    const target = 200;

    // 4 frames at 60Hz (~64ms)
    let pos60 = start;
    for (let i = 0; i < 4; i++) {
      pos60 = computeNextStreamPosition(pos60, target, 16);
    }

    // 16 frames at 240Hz (~64ms)
    let pos240 = start;
    for (let i = 0; i < 16; i++) {
      pos240 = computeNextStreamPosition(pos240, target, 4);
    }

    expect(Math.abs(pos60 - pos240)).toBeLessThan(0.001);
  });

  it("never splits UTF-16 surrogate pairs (emoji)", () => {
    const text = "ok 🚀 done";
    const emojiStart = text.indexOf("🚀");
    // Slicing mid-surrogate at emojiStart + 1 must advance to emojiStart + 2
    expect(snapToSafeCodepointEnd(text, emojiStart + 1)).toBe(emojiStart + 2);
    expect(text.slice(0, snapToSafeCodepointEnd(text, emojiStart + 1))).toBe("ok 🚀");
  });

  it("initializes without replaying and eases appended text over rAF", async () => {
    let rafQueue: Array<(ts: number) => void> = [];
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    let rendered = "";
    function Harness({ text, running }: { text: string; running: boolean }) {
      rendered = useSmoothStreamText(text, running, { forceEnable: true });
      return <div data-out>{rendered}</div>;
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    // Mount mid-stream -> must show full initial text immediately (zero replay!)
    await act(async () => {
      root.render(<Harness text="Existing prefix" running={true} />);
    });
    expect(rendered).toBe("Existing prefix");

    // Append 80 characters -> should advance smoothly, not jump instantaneously on first frame
    const grown = "Existing prefix " + "a".repeat(80);
    await act(async () => {
      root.render(<Harness text={grown} running={true} />);
    });
    expect(rendered).toBe("Existing prefix");
    expect(rafQueue.length).toBeGreaterThan(0);

    // Tick 4ms frame (240Hz display) -> commits immediately without an artificial 16ms cap
    await act(async () => {
      now += 4;
      const cb = rafQueue.shift()!;
      cb(now);
    });
    const afterFirst4ms = rendered.length;
    expect(afterFirst4ms).toBeGreaterThan("Existing prefix".length);
    expect(afterFirst4ms).toBeLessThan(grown.length);

    // Next 4ms frame -> advances again immediately at native 240Hz cadence
    await act(async () => {
      now += 4;
      const cb = rafQueue.shift()!;
      cb(now);
    });
    expect(rendered.length).toBeGreaterThan(afterFirst4ms);
    expect(rendered.length).toBeLessThan(grown.length);

    // Turn finishes with remaining buffer -> smoothly drains over 90ms instead of popping in 1 frame
    await act(async () => {
      root.render(<Harness text={grown} running={false} />);
    });
    expect(rendered.length).toBeLessThan(grown.length);
    expect(rafQueue.length).toBeGreaterThan(0);

    // Advance 45ms -> halfway drained
    await act(async () => {
      now += 45;
      const cb = rafQueue.shift()!;
      cb(now);
    });
    expect(rendered.length).toBeGreaterThan(afterFirst4ms);
    expect(rendered.length).toBeLessThan(grown.length);

    // Advance past 90ms -> finishes cleanly at full text and disarms
    await act(async () => {
      now += 60;
      const cb = rafQueue.shift()!;
      cb(now);
    });
    expect(rendered).toBe(grown);
    expect(rafQueue).toHaveLength(0);

    await act(async () => root.unmount());
    host.remove();
  });
});

describe("incremental markdown preprocessor", () => {
  it("matches full preprocessMarkdown output across incremental chunks and resets on contraction", () => {
    const inc = createIncrementalMarkdownPreprocessor();
    const fullDoc = [
      "第一段 **强调 **文本。",
      "",
      "```ts",
      "const k = 1;",
      "```",
      "",
      "| Col1 | Col2 |",
      "| --- | --- |",
      "| a | b",
    ].join("\n");

    let acc = "";
    for (let i = 0; i < fullDoc.length; i += 7) {
      acc = fullDoc.slice(0, i + 7);
      expect(inc(acc)).toBe(preprocessMarkdown(acc));
    }

    // Contraction at turn end (e.g., partitionTurnContent)
    const contracted = "### 总结\n完成。";
    expect(inc(contracted)).toBe(preprocessMarkdown(contracted));
  });
});

describe("AcpMarkdown streaming Mermaid placeholder", () => {
  it("renders calm streaming placeholder while Mermaid fence is unclosed, then mounts diagram once closed", async () => {
    useStudioStore.getState().setActiveConversationId(1, { sessionId: "mmd-stream" });

    const components = { Text: AcpMarkdownText, Reasoning: () => null, tools: { Fallback: () => null } };
    const MessageView = () => <MessagePrimitive.Parts components={components} />;

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    const streamingMsg: Message = {
      id: "m-mmd",
      role: "assistant",
      content: "架构如下：\n\n```mermaid\ngraph TD\n  A --> B",
      isStreaming: true,
      timestamp: "18:00",
    };

    await act(async () => {
      root.render(
        <AcpAssistantProvider messages={[streamingMsg]} isRunning={true} onSend={() => {}} onStop={() => {}}>
          <ThreadPrimitive.Messages components={{ AssistantMessage: MessageView, UserMessage: () => null }} />
        </AcpAssistantProvider>,
      );
    });

    expect(host.querySelector("[data-mermaid-streaming]")).toBeTruthy();
    expect(host.querySelector("[data-mermaid-block]")).toBeNull();

    // Closing the fence transitions cleanly to the real Mermaid block
    const closedMsg: Message = {
      ...streamingMsg,
      content: "架构如下：\n\n```mermaid\ngraph TD\n  A --> B\n```\n",
    };
    await act(async () => {
      root.render(
        <AcpAssistantProvider messages={[closedMsg]} isRunning={true} onSend={() => {}} onStop={() => {}}>
          <ThreadPrimitive.Messages components={{ AssistantMessage: MessageView, UserMessage: () => null }} />
        </AcpAssistantProvider>,
      );
    });

    expect(host.querySelector("[data-mermaid-streaming]")).toBeNull();
    expect(host.querySelector("[data-mermaid-block]")).toBeTruthy();

    await act(async () => root.unmount());
    host.remove();
  });
});

describe("refresh-rate-independent scroll-follow & damped stick-to-bottom", () => {
  it("produces identical scroll progression at 60Hz and 240Hz and computes anchor delta", () => {
    let top60 = 0;
    for (let i = 0; i < 4; i++) top60 = getNextFollowScrollTop(top60, 500, 16);

    let top240 = 0;
    for (let i = 0; i < 16; i++) top240 = getNextFollowScrollTop(top240, 500, 4);

    expect(Math.abs(top60 - top240)).toBeLessThan(0.01);
    expect(getNextFollowScrollTop(499.5, 500, 16)).toBe(500);
    expect(computeAnchorScrollDelta(120, 480)).toBe(360);
  });

  it("eases large block expansions smoothly and stops immediately when user pauses following", async () => {
    let observeResize = () => {};
    let rafQueue: Array<(ts: number) => void> = [];
    let now = 2000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {
      rafQueue = [];
    });
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: ResizeObserverCallback) {
        observeResize = () =>
          cb(
            [{ target: viewport.firstElementChild!, contentRect: { width: 400, height: scrollHeight } } as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          );
      }
      observe() {}
      disconnect() {}
    });

    let scrollHeight = 1000;
    let scrollTop = 600;
    let viewport!: HTMLDivElement;
    let scroll!: ReturnType<typeof useStickToBottom>;

    function Harness() {
      scroll = useStickToBottom({ smoothFollow: true, instantThresholdPx: 120 });
      return (
        <div ref={scroll.viewportRef as React.RefObject<HTMLDivElement>}>
          <div ref={scroll.contentRef} data-message-id="m1" />
        </div>
      );
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => root.render(<Harness />));
      viewport = scroll.viewportRef.current as HTMLDivElement;
      Object.defineProperties(viewport, {
        clientHeight: { value: 400 },
        scrollHeight: { get: () => scrollHeight },
        scrollTop: {
          get: () => scrollTop,
          set: (v: number) => {
            scrollTop = Math.min(v, scrollHeight - 400);
          },
        },
      });
      scroll.restoreTo(null);
      expect(scrollTop).toBe(600);

      // Large expansion (+400px > 120px threshold) -> enters damped rAF ease
      scrollHeight = 1400;
      observeResize();
      expect(rafQueue.length).toBeGreaterThan(0);

      now += 16;
      rafQueue.shift()!(now);
      expect(scrollTop).toBeGreaterThan(600);
      expect(scrollTop).toBeLessThan(1000);

      // User scrolls up -> immediately cancels easing and preserves reader position
      const frozenTop = scrollTop;
      scroll.pauseFollowing();
      expect(rafQueue).toHaveLength(0);
      expect(scrollTop).toBe(frozenTop);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("terminates rAF easing on 1x-DPI integer scrollTop floor and yields on upward scrollIntoView", async () => {
    let observeResize = () => {};
    let rafQueue: Array<(ts: number) => void> = [];
    let now = 5000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {
      rafQueue = [];
    });
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: ResizeObserverCallback) {
        observeResize = () =>
          cb(
            [{ target: viewport.firstElementChild!, contentRect: { width: 400, height: scrollHeight } } as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          );
      }
      observe() {}
      disconnect() {}
    });

    let scrollHeight = 1000;
    let scrollTop = 600;
    let viewport!: HTMLDivElement;
    let scroll!: ReturnType<typeof useStickToBottom>;

    function Harness() {
      scroll = useStickToBottom({ smoothFollow: true, instantThresholdPx: 120 });
      return (
        <div ref={scroll.viewportRef as React.RefObject<HTMLDivElement>}>
          <div ref={scroll.contentRef} data-message-id="m1" />
        </div>
      );
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => root.render(<Harness />));
      viewport = scroll.viewportRef.current as HTMLDivElement;
      Object.defineProperties(viewport, {
        clientHeight: { value: 400 },
        scrollHeight: { get: () => scrollHeight },
        scrollTop: {
          get: () => scrollTop,
          set: (v: number) => {
            // Simulate 1x-DPI Chromium integer-flooring of scrollTop.
            scrollTop = Math.floor(Math.min(v, scrollHeight - 400));
          },
        },
      });
      scroll.restoreTo(null);
      expect(scrollTop).toBe(600);

      // Large expansion triggers rAF easing; must snap & terminate cleanly without spinning forever.
      scrollHeight = 1400;
      observeResize();
      let frames = 0;
      while (rafQueue.length > 0 && frames < 40) {
        now += 16;
        rafQueue.shift()!(now);
        frames++;
      }
      expect(rafQueue).toHaveLength(0);
      expect(scrollTop).toBe(1000);
      expect(frames).toBeLessThan(20);

      // Start another large expansion, then simulate browser scrollIntoView jumping upward before onScroll fires.
      scrollHeight = 1800;
      observeResize();
      expect(rafQueue.length).toBeGreaterThan(0);
      now += 16;
      rafQueue.shift()!(now);
      expect(scrollTop).toBeGreaterThan(1000);

      scrollTop = 120;
      now += 16;
      rafQueue.shift()!(now);
      expect(rafQueue).toHaveLength(0);
      expect(scrollTop).toBe(120);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("smoothly eases single-line wraps (24px) by default instead of stepping abruptly", async () => {
    let observeResize = () => {};
    let rafQueue: Array<(ts: number) => void> = [];
    let now = 8000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {
      rafQueue = [];
    });
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: ResizeObserverCallback) {
        observeResize = () =>
          cb(
            [{ target: viewport.firstElementChild!, contentRect: { width: 400, height: scrollHeight } } as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          );
      }
      observe() {}
      disconnect() {}
    });

    let scrollHeight = 1000;
    let scrollTop = 600;
    let viewport!: HTMLDivElement;
    let scroll!: ReturnType<typeof useStickToBottom>;

    function Harness() {
      scroll = useStickToBottom();
      return (
        <div ref={scroll.viewportRef as React.RefObject<HTMLDivElement>}>
          <div ref={scroll.contentRef} data-message-id="m1" />
        </div>
      );
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => root.render(<Harness />));
      viewport = scroll.viewportRef.current as HTMLDivElement;
      Object.defineProperties(viewport, {
        clientHeight: { value: 400 },
        scrollHeight: { get: () => scrollHeight },
        scrollTop: {
          get: () => scrollTop,
          set: (v: number) => {
            scrollTop = Math.min(v, scrollHeight - 400);
          },
        },
      });
      scroll.restoreTo(null);
      expect(scrollTop).toBe(600);

      // Single wrapped line (+24px) must ease smoothly across multiple frames instead of jumping in 1 frame
      scrollHeight = 1024;
      observeResize();
      expect(scrollTop).toBe(600);
      expect(viewport.dataset.stickPinned).toBe("true");
      expect(rafQueue.length).toBeGreaterThan(0);

      now += 16;
      rafQueue.shift()!(now);
      expect(scrollTop).toBeGreaterThan(600);
      expect(scrollTop).toBeLessThan(624);
      expect(viewport.dataset.stickPinned).toBe("true");

      let frames = 1;
      while (rafQueue.length > 0 && frames < 20) {
        now += 16;
        rafQueue.shift()!(now);
        frames++;
      }
      expect(scrollTop).toBe(624);
      expect(frames).toBeGreaterThanOrEqual(4);
      expect(viewport.dataset.stickPinned).toBe("true");

      // User wheels upward -> immediately detaches and exposes Jump-to-latest
      viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }));
      expect(viewport.dataset.stickPinned).toBe("false");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("adapts 2nd-order spring scroll speed to slow vs fast streaming pacing with soft velocity cap and 60Hz/240Hz parity", () => {
    const slowPacing = { active: true, visualRate: 55, backlogWeight: 15 };
    const fastPacing = { active: true, visualRate: 420, backlogWeight: 180 };

    // 1. Slow streaming uses a gentler spring and lower comfort speed ceiling than fast streaming
    const slowParams = computeAdaptiveScrollParams(48, 700, slowPacing);
    const fastParams = computeAdaptiveScrollParams(48, 700, fastPacing);
    expect(slowParams.omega).toBeLessThan(fastParams.omega);
    expect(slowParams.maxSpeedPxPerSec).toBeLessThan(fastParams.maxSpeedPxPerSec);

    // 2. Over 64ms on a 48px jump, slow streaming glides measurably slower than fast streaming
    let slowState = { top: 0, velocity: 0 };
    let fastState = { top: 0, velocity: 0 };
    for (let i = 0; i < 4; i++) {
      slowState = stepFollowSpring(slowState, 48, 16, { viewportHeight: 700, pacing: slowPacing });
      fastState = stepFollowSpring(fastState, 48, 16, { viewportHeight: 700, pacing: fastPacing });
    }
    expect(slowState.top).toBeGreaterThan(0);
    expect(slowState.top).toBeLessThan(fastState.top);
    expect(fastState.top).toBeLessThanOrEqual(48);

    // 3. Soft velocity cap clamps medium jumps during slow reading, and elastically lifts on huge >1-screen dumps
    const capped = stepFollowSpring({ top: 0, velocity: 0 }, 400, 16, { viewportHeight: 700, pacing: slowPacing });
    expect(capped.velocity).toBeLessThanOrEqual(slowParams.maxSpeedPxPerSec + 0.01);
    const hugeParams = computeAdaptiveScrollParams(1400, 700, slowPacing);
    expect(hugeParams.maxSpeedPxPerSec).toBeGreaterThan(slowParams.maxSpeedPxPerSec * 3);

    // 4. Refresh-rate independence: 60Hz (4 × 16ms) matches 240Hz (16 × 4ms)
    let s60 = { top: 0, velocity: 0 };
    for (let i = 0; i < 4; i++) {
      s60 = stepFollowSpring(s60, 80, 16, { viewportHeight: 700, pacing: slowPacing });
    }
    let s240 = { top: 0, velocity: 0 };
    for (let i = 0; i < 16; i++) {
      s240 = stepFollowSpring(s240, 80, 4, { viewportHeight: 700, pacing: slowPacing });
    }
    expect(Math.abs(s60.top - s240.top)).toBeLessThan(0.05);
  });

  it("snaps synchronously without top-to-bottom spring animation when reopening a bottom-pinned session", async () => {
    let now = 2000;
    const rafQueue: Array<(ts: number) => void> = [];
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    let resizeCb: ResizeObserverCallback | null = null;
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCb = cb;
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    let scrollTop = 0;
    let scrollHeight = 500;
    const clientHeight = 500;
    let viewportEl: HTMLDivElement | null = null;
    let contentEl: HTMLDivElement | null = null;
    let restoreFn: ((top: number | null, anchor?: undefined, opts?: { settleMs?: number }) => void) | null = null;

    function Harness() {
      const { viewportRef, contentRef, restoreTo } = useStickToBottom<HTMLDivElement>();
      restoreFn = restoreTo;
      return (
        <div
          ref={(el) => {
            viewportRef.current = el;
            viewportEl = el;
          }}
        >
          <div
            ref={(el) => {
              contentRef.current = el;
              contentEl = el;
            }}
          />
        </div>
      );
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<Harness />);
      });
      const viewport = viewportEl!;
      const content = contentEl!;
      Object.defineProperty(viewport, "scrollTop", {
        get: () => scrollTop,
        set: (v: number) => {
          scrollTop = Math.max(0, Math.min(v, Math.max(0, scrollHeight - clientHeight)));
        },
        configurable: true,
      });
      Object.defineProperty(viewport, "scrollHeight", { get: () => scrollHeight, configurable: true });
      Object.defineProperty(viewport, "clientHeight", { get: () => clientHeight, configurable: true });

      // Reopen bottom-pinned conversation (`restoreTo(null, undefined, { settleMs: 600 })` before lazy markdown/Shiki expands)
      restoreFn!(null, undefined, { settleMs: 600 });
      expect(scrollTop).toBe(0);

      // Wave 1 (50ms): historical messages mount -> 2500px; must snap instantly (zero rAF animation!)
      now += 50;
      scrollHeight = 2500;
      resizeCb!(
        [{ target: content, contentRect: { width: 600, height: 2500 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      expect(scrollTop).toBe(2000);
      expect(rafQueue).toHaveLength(0);

      // Wave 2 (150ms): lazy Shiki code blocks expand -> 4200px; still snaps instantly
      now += 150;
      scrollHeight = 4200;
      resizeCb!(
        [{ target: content, contentRect: { width: 600, height: 4200 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      expect(scrollTop).toBe(3700);
      expect(rafQueue).toHaveLength(0);

      // After settle window (> 600ms), normal live growth resumes smooth 2nd-order spring
      now += 650;
      scrollHeight = 4236;
      resizeCb!(
        [{ target: content, contentRect: { width: 600, height: 4236 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      expect(scrollTop).toBe(3700);
      expect(rafQueue.length).toBeGreaterThan(0);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("extends sliding restore settle window across multi-wave hydration (>600ms) and resets stale stream pacing on session switch", async () => {
    let now = 3000;
    const rafQueue: Array<(ts: number) => void> = [];
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    let resizeCb: ResizeObserverCallback | null = null;
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCb = cb;
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    let scrollTop = 0;
    let scrollHeight = 500;
    const clientHeight = 500;
    let viewportEl: HTMLDivElement | null = null;
    let contentEl: HTMLDivElement | null = null;
    let restoreFn: ((top: number | null, anchor?: undefined, opts?: { settleMs?: number }) => void) | null = null;

    function Harness({ smoothFollow }: { smoothFollow: boolean }) {
      const { viewportRef, contentRef, restoreTo } = useStickToBottom<HTMLDivElement>({ smoothFollow });
      restoreFn = restoreTo;
      return (
        <div ref={(el) => { viewportRef.current = el; viewportEl = el; }}>
          <div ref={(el) => { contentRef.current = el; contentEl = el; }} />
        </div>
      );
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => root.render(<Harness smoothFollow={true} />));
      const viewport = viewportEl!;
      const content = contentEl!;
      Object.defineProperty(viewport, "scrollTop", {
        get: () => scrollTop,
        set: (v: number) => {
          scrollTop = Math.max(0, Math.min(v, Math.max(0, scrollHeight - clientHeight)));
        },
        configurable: true,
      });
      Object.defineProperty(viewport, "scrollHeight", { get: () => scrollHeight, configurable: true });
      Object.defineProperty(viewport, "clientHeight", { get: () => clientHeight, configurable: true });

      // Simulate stale streaming pacing leaked from a departing session.
      reportStreamPacing({ active: true, visualRate: 240, backlogWeight: 90 }, now);
      restoreFn!(null, undefined, { settleMs: 600 });

      // Five hydration waves spread across 1350ms (well past the initial 600ms window):
      // every wave snaps synchronously with zero spring rAF animation.
      for (const [dt, nextHeight] of [
        [100, 1800],
        [300, 2600],
        [300, 3400],
        [320, 4100],
        [330, 4800],
      ] as const) {
        now += dt;
        scrollHeight = nextHeight;
        resizeCb!(
          [{ target: content, contentRect: { width: 600, height: nextHeight } } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        );
        expect(scrollTop).toBe(nextHeight - clientHeight);
        expect(rafQueue).toHaveLength(0);
      }

      // During silent waiting (`smoothFollow: false`), even a late expansion after the settle
      // window expires snaps synchronously without launching any rAF spring animation.
      await act(async () => root.render(<Harness smoothFollow={false} />));
      now += 2000;
      scrollHeight = 5200;
      resizeCb!(
        [{ target: content, contentRect: { width: 600, height: 5200 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      expect(scrollTop).toBe(4700);
      expect(rafQueue).toHaveLength(0);

      // Once live token output begins (`smoothFollow: true`), ResizeObserver still works
      // without remounting and smoothly glides with the spring.
      await act(async () => root.render(<Harness smoothFollow={true} />));
      now += 50;
      scrollHeight = 5248;
      resizeCb!(
        [{ target: content, contentRect: { width: 600, height: 5248 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      expect(rafQueue.length).toBeGreaterThan(0);
    } finally {
      resetStreamPacing();
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});

describe("snapshot-vs-delta streaming, projection ref stability, and tool card windowing", () => {
  it("snaps immediately on large snapshot jumps instead of replaying existing text", async () => {
    let rafQueue: Array<(ts: number) => void> = [];
    vi.spyOn(performance, "now").mockImplementation(() => 1000);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    let rendered = "";
    function Harness({ text, running }: { text: string; running: boolean }) {
      rendered = useSmoothStreamText(text, running, { forceEnable: true });
      return <div>{rendered}</div>;
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<Harness text="" running={true} />);
    });
    expect(rendered).toBe("");

    // Sudden large snapshot hydration (>= SNAPSHOT_SNAP_THRESHOLD_CHARS) must display immediately
    const snapshot = "S".repeat(SNAPSHOT_SNAP_THRESHOLD_CHARS + 200);
    await act(async () => {
      root.render(<Harness text={snapshot} running={true} />);
    });
    expect(rendered).toBe(snapshot);
    expect(rafQueue).toHaveLength(0);

    await act(async () => root.unmount());
    host.remove();
  });

  it("renders mounted streaming text without opacity-0 Streamdown word replay spans", async () => {
    useStudioStore.getState().setActiveConversationId(1, { sessionId: "no-replay" });
    const components = { Text: AcpMarkdownText, Reasoning: () => null, tools: { Fallback: () => null } };
    const MessageView = () => <MessagePrimitive.Parts components={components} />;

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    const existing = "这是切换会话前已经生成的长段存量文本，切回时应当立刻可见，而不是从头淡入。";
    const msg: Message = {
      id: "live-turn-1",
      role: "assistant",
      content: existing,
      isStreaming: true,
      timestamp: "00:30",
    };

    await act(async () => {
      root.render(
        <AcpAssistantProvider messages={[msg]} isRunning={true} onSend={() => {}} onStop={() => {}}>
          <ThreadPrimitive.Messages components={{ AssistantMessage: MessageView, UserMessage: () => null }} />
        </AcpAssistantProvider>,
      );
    });

    expect(host.textContent).toContain(existing);
    expect(host.querySelector("[data-sd-animate]")).toBeNull();

    await act(async () => root.unmount());
    host.remove();
  });

  it("preserves identical Message and untouched toolCall references across live streaming deltas", () => {
    const transcript: TranscriptWindowDto = {
      entries: [
        {
          id: 1,
          conversationId: 1,
          kind: "af.user",
          data: {
            requestId: null,
            externalMessageId: null,
            text: "hello",
            displayText: "hello",
            blocks: [],
            images: [],
            createdAt: 1000,
          },
        },
      ],
      hasEarlier: false,
      oldestEntryId: 1,
    };

    const tool0 = {
      id: "tc-0",
      title: "read a.ts",
      kind: "read",
      name: "read_file",
      status: "completed" as const,
      startedAt: 1000,
      completedAt: 1100,
      rawInput: { path: "a.ts" },
      locations: [],
      rawOutput: "content-a",
      rawError: null,
      content: [],
      outputOverflow: null,
      exitCode: null,
      subagentId: null,
      subagentLabel: null,
    };

    const live1: LiveTurnState = {
      active: true,
      turnId: "t1",
      externalTurnId: null,
      submissionId: 1,
      userEntryId: 1,
      status: "running",
      startedAt: 1000,
      text: "hi",
      progressText: "",
      thought: "",
      thoughtTiming: null,
      statusHint: null,
      toolCalls: [tool0],
      plan: [],
      contentBlocks: [],
      artifacts: [],
      images: [],
      usage: null,
      model: null,
      mode: null,
      subagents: {},
    };

    const live2: LiveTurnState = {
      ...live1,
      text: "hi there",
      // Structural sharing: toolCalls array is unchanged during pure text delta
    };

    const live3: LiveTurnState = {
      ...live2,
      toolCalls: [tool0, { ...tool0, id: "tc-1", title: "read b.ts" }],
    };

    const m1 = projectTranscriptAndLiveToMessages(transcript, live1);
    const m2 = projectTranscriptAndLiveToMessages(transcript, live2);
    const m3 = projectTranscriptAndLiveToMessages(transcript, live3);

    // The live and settled projections share one stable assistant message id;
    // otherwise assistant-ui keeps the old live message as a sibling branch
    // and every reply shows a phantom "1 / 2" BranchPicker.
    expect(m1[1].id).toBe("turn-t1");
    const settledTranscript: TranscriptWindowDto = {
      entries: [
        transcript.entries[0],
        {
          id: 2,
          conversationId: 1,
          kind: "af.turn",
          data: {
            turnId: "t1",
            externalTurnId: null,
            userEntryId: 1,
            status: "done",
            stopReason: "end_turn",
            errorMessage: null,
            errorKind: null,
            errorNextAction: null,
            text: "hi",
            progressText: null,
            thought: null,
            thoughtTiming: null,
            toolCalls: [],
            plan: [],
            contentBlocks: [],
            artifacts: [],
            images: [],
            usage: null,
            model: null,
            mode: null,
            startedAt: 1000,
            completedAt: 2000,
          },
        },
      ],
      hasEarlier: false,
      oldestEntryId: 1,
    };
    expect(projectTranscriptAndLiveToMessages(settledTranscript, undefined)[1].id).toBe(m1[1].id);

    // Background turns append to the preceding assistant bubble instead of
    // creating a trail of tiny tool/thought-only cards.
    const backgroundTranscript: TranscriptWindowDto = {
      entries: [
        ...settledTranscript.entries,
        {
          id: 3,
          conversationId: 1,
          kind: "af.turn",
          data: {
            turnId: "bg-1",
            externalTurnId: null,
            userEntryId: null,
            status: "done",
            stopReason: "background",
            errorMessage: null,
            errorKind: null,
            errorNextAction: null,
            text: "后台任务完成。",
            progressText: null,
            thought: "后台思考",
            thoughtTiming: null,
            toolCalls: [tool0],
            plan: [],
            contentBlocks: [],
            artifacts: [],
            images: [],
            usage: null,
            model: null,
            mode: null,
            startedAt: 2100,
            completedAt: 2200,
          },
        },
      ],
      hasEarlier: false,
      oldestEntryId: 1,
    };
    const coalesced = projectTranscriptAndLiveToMessages(backgroundTranscript, undefined);
    expect(coalesced).toHaveLength(2);
    expect(coalesced[1].id).toBe("turn-t1");
    expect(coalesced[1].entryId).toBe(3);
    expect(coalesced[1].content).toContain("hi");
    expect(coalesced[1].content).toContain("后台任务完成。");
    expect(coalesced[1].thought).toContain("后台思考");
    expect(coalesced[1].toolCalls?.[0]?.id).toBe("tc-0");

    // Historical message keeps exact same object identity across every live tick
    expect(m2[0]).toBe(m1[0]);
    expect(m3[0]).toBe(m1[0]);
    // Unchanged toolCalls list keeps exact array reference during pure text streaming
    expect(m2[1].toolCalls).toBe(m1[1].toolCalls);
    // Untouched tool item keeps exact object identity when a new tool is appended
    expect(m3[1].toolCalls![0]).toBe(m1[1].toolCalls![0]);
  });

  it("keeps a failed main turn's terminal state when a late background fragment is folded in", () => {
    const main: Message = {
      id: "turn-main",
      role: "assistant",
      entryId: 202,
      turnId: "main",
      turnStatus: "error",
      stopReason: "error",
      errorMessage: "请求超时 (300s 无活动): session/prompt",
      content: "",
      thought: "长思考",
      timestamp: "12:00",
      toolCalls: [],
    };
    const late: Message = {
      ...main,
      id: "turn-bg",
      entryId: 203,
      turnId: "bg",
      turnStatus: "done",
      stopReason: "background",
      errorMessage: null,
      content: "**执行失败**：请求超时 (300s 无活动): session/prompt",
      thought: "",
      toolCalls: [{ id: "tc-late", title: "gh run watch", status: "failed" }],
    };

    const merged = coalesceBackgroundAssistantMessages([main, late]);
    expect(merged).toHaveLength(1);
    expect(merged[0].id).toBe("turn-main");
    expect(merged[0].entryId).toBe(203);
    expect(merged[0].turnStatus).toBe("error");
    expect(merged[0].stopReason).toBe("error");
    expect(merged[0].errorMessage).toContain("请求超时");
    expect(merged[0].content).toContain("执行失败");
    expect(merged[0].toolCalls?.[0]?.id).toBe("tc-late");
  });

  it("hides internal auto-resume prompts from the chat transcript", () => {
    const transcript: TranscriptWindowDto = {
      entries: [
        {
          id: 1,
          conversationId: 1,
          kind: "af.user",
          data: {
            requestId: "auto-resume-1-turn-x",
            externalMessageId: null,
            text: "内部自动恢复提示",
            displayText: "继续执行（崩溃重启后自动恢复）",
            blocks: [],
            images: [],
            createdAt: 1000,
          },
        },
        {
          id: 2,
          conversationId: 1,
          kind: "af.turn",
          data: {
            turnId: "turn-resumed",
            externalTurnId: null,
            userEntryId: 1,
            status: "done",
            stopReason: "end_turn",
            errorMessage: null,
            errorKind: null,
            errorNextAction: null,
            text: "自动恢复完成。",
            progressText: null,
            thought: null,
            thoughtTiming: null,
            toolCalls: [],
            plan: [],
            contentBlocks: [],
            artifacts: [],
            images: [],
            usage: null,
            model: null,
            mode: null,
            startedAt: 1100,
            completedAt: 1200,
          },
        },
      ],
      hasEarlier: false,
      oldestEntryId: 1,
    };

    const messages = projectTranscriptAndLiveToMessages(transcript, undefined);
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe("assistant");
    expect(messages[0].content).toContain("自动恢复完成");
  });

  it("windows ToolActivityPanel to the latest cards by default and expands earlier ones on demand", async () => {
    const total = DEFAULT_VISIBLE_TOOL_CARDS + 12;
    const tools = Array.from({ length: total }, (_, i) => ({
      id: `tc-${i}`,
      title: `Tool ${i}`,
      kind: "read",
      status: "completed" as const,
    }));
    const states = tools.map(() => "completed" as const);

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <ToolActivityPanel
          messageId="m-win"
          tools={tools}
          toolStates={states}
          toolSummary={`已完成 ${total}`}
          running={true}
          liveLabel="正在执行工具…"
        />,
      );
    });

    expect(host.querySelectorAll('[data-slot="af-tool-card"]')).toHaveLength(DEFAULT_VISIBLE_TOOL_CARDS);
    const showEarlierBtn = host.querySelector('[data-slot="tool-group-show-earlier"]') as HTMLButtonElement;
    expect(showEarlierBtn).toBeTruthy();
    expect(showEarlierBtn.textContent).toContain("12");

    await act(async () => {
      showEarlierBtn.click();
    });
    expect(host.querySelectorAll('[data-slot="af-tool-card"]')).toHaveLength(total);

    await act(async () => root.unmount());
    host.remove();
  });
});
