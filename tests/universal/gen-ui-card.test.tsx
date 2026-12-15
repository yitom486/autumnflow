// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GenUiCard, GenUiInlineCard, GenUiCanvasDialog } from "../../src/components/assistant/gen-ui/GenUiCard";
import { GenUiHostProvider } from "../../src/components/assistant/gen-ui/gen-ui-scope";
import { sanitizeInlineSvg } from "../../src/components/assistant/gen-ui/gen-ui-svg-sanitize";
import { AcpGenerativeToolCard } from "../../src/components/assistant/toolkit";
import { PRESENT_SCHEMA_VERSION, type PresentGenUi } from "../../src/lib/present-result";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Declarative GenUI rendering & interactions", () => {
  beforeEach(() => {
    if (typeof globalThis.ResizeObserver === "undefined") {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }
    if (typeof globalThis.IntersectionObserver === "undefined") {
      globalThis.IntersectionObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof IntersectionObserver;
    }
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("evaluates 0ms computed formulas on Slider/Switch change and submits ActionChips", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const onAction = vi.fn();

    const card: PresentGenUi = {
      schemaVersion: PRESENT_SCHEMA_VERSION,
      id: "present-gen-ui-calc",
      kind: "gen-ui",
      title: "并发估算器",
      summary: "拖动滑块即时重算",
      spec: {
        root: "main",
        state: { workers: 2, cache: false },
        computed: { qps: "workers * (cache ? 200 : 50)" },
        elements: {
          main: { type: "Stack", children: ["slider", "sw", "metric", "notice", "chips"] },
          slider: {
            type: "Slider",
            props: { id: "workers", label: "Worker 数量", min: 1, max: 10, step: 1 },
          },
          sw: {
            type: "Switch",
            props: { id: "cache", label: "开启缓存" },
          },
          metric: {
            type: "Metric",
            props: { label: "预估吞吐", value: "{{qps}} req/s" },
          },
          notice: {
            type: "Callout",
            visibleWhen: "cache == true",
            props: { title: "缓存已激活", content: "吞吐提升 4 倍", tone: "success" },
          },
          chips: {
            type: "ActionChips",
            props: {
              items: [{ label: "生成压测命令", prompt: "按 {{qps}} req/s 生成压测脚本" }],
            },
          },
        },
      },
    };

    await act(async () => {
      root.render(
        <GenUiHostProvider messageId="m-1" onGenerativeAction={onAction}>
          <GenUiCard result={card} />
          <GenUiCanvasDialog />
        </GenUiHostProvider>,
      );
    });

    expect(host.textContent).toContain("100 req/s");
    expect(host.textContent).not.toContain("缓存已激活");

    // Toggle Switch -> 0ms local recompute without network
    const switchBtn = host.querySelector('button[role="switch"]') as HTMLButtonElement | null;
    expect(switchBtn).not.toBeNull();
    await act(async () => {
      switchBtn!.click();
    });

    expect(host.textContent).toContain("400 req/s");
    expect(host.textContent).toContain("缓存已激活");

    // Click ActionChip -> emits clean natural follow-up prompt with interpolated computed value
    const chipBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("生成压测命令"),
    );
    expect(chipBtn).toBeDefined();
    await act(async () => {
      chipBtn!.click();
    });

    expect(onAction).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "gen-ui",
        promptText: "按 400 req/s 生成压测脚本",
      }),
    );

    // Open wide canvas dialog
    const expandBtn = host.querySelector('button[title="在宽画布中展开"]') as HTMLButtonElement | null;
    expect(expandBtn).not.toBeNull();
    await act(async () => {
      expandBtn!.click();
    });
    expect(document.body.querySelector('[data-slot="dialog-content"]')).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it("synchronizes sharedScope state in 0ms across inline GenUiInlineCard blocks", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    const cardA = JSON.stringify({
      title: "控制卡",
      spec: {
        sharedScope: "budget",
        root: "s",
        state: { tier: "pro" },
        elements: {
          s: {
            type: "Segmented",
            props: { id: "tier", label: "档位", options: ["free", "pro", "enterprise"] },
          },
        },
      },
    });
    const cardB = JSON.stringify({
      title: "联动展示卡",
      spec: {
        sharedScope: "budget",
        root: "m",
        elements: {
          m: { type: "Metric", props: { label: "当前档位", value: "{{tier}}" } },
        },
      },
    });

    await act(async () => {
      root.render(
        <GenUiHostProvider messageId="m-2">
          <GenUiInlineCard raw={cardA} />
          <GenUiInlineCard raw={cardB} />
        </GenUiHostProvider>,
      );
    });

    expect(host.textContent).toContain("当前档位");
    expect(host.textContent).toContain("pro");

    const entBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "enterprise",
    );
    expect(entBtn).toBeDefined();
    await act(async () => {
      entBtn!.click();
    });

    // Card B updates immediately via sharedScope
    const cards = host.querySelectorAll("[data-gen-ui-card]");
    expect(cards).toHaveLength(2);
    expect(cards[1]!.textContent).toContain("enterprise");

    await act(async () => {
      root.unmount();
    });
  });

  it("sanitizes inline SvgVisual by stripping scripts/events and mapping semantic tokens", () => {
    const dirty = `<svg viewBox="0 0 200 80" onclick="alert(1)">
      <script>alert('xss')</script>
      <rect x="4" y="4" width="192" height="72" fill="var(--primary)" onmouseover="evil()" />
      <text x="100" y="44" fill="var(--foreground)">Safe Node</text>
    </svg>`;
    const clean = sanitizeInlineSvg(dirty, { idPrefix: "test" });
    expect(clean.ok).toBe(true);
    if (!clean.ok) return;
    expect(clean.svg).not.toContain("<script");
    expect(clean.svg).not.toContain("onclick");
    expect(clean.svg).not.toContain("onmouseover");
    expect(clean.svg).toContain("hsl(var(--primary))");
    expect(clean.svg).toContain("Safe Node");
  });

  it("renders present_gen_ui and patch_gen_ui tool calls through AcpGenerativeToolCard", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <GenUiHostProvider messageId="m-3">
          <AcpGenerativeToolCard
            tool={{
              id: "call-gen-1",
              name: "mcp__studio-ui__present_gen_ui",
              status: "completed",
              rawOutput: {
                structuredContent: {
                  schemaVersion: 1,
                  id: "present-gen-ui-tool",
                  kind: "gen-ui",
                  title: "MCP 工具卡片",
                  spec: {
                    root: "chart1",
                    elements: {
                      chart1: {
                        type: "Chart",
                        props: {
                          chartType: "bar",
                          title: "耗时对比",
                          data: [
                            { label: "旧版", value: 120 },
                            { label: "新版", value: 35 },
                          ],
                        },
                      },
                    },
                  },
                },
              },
            }}
          />
        </GenUiHostProvider>,
      );
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(host.textContent).toContain("MCP 工具卡片");
    expect(host.textContent).toContain("耗时对比");
    expect(host.querySelector('[data-slot="bar-chart"]')).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
  });
});
