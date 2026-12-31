// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GenUiCard,
  GenUiInlineCard,
  GenUiCanvasDialog,
  GenUiToolCard,
} from "../../src/components/assistant/gen-ui/GenUiCard";
import { preloadAutumnFlowGenUiComponent } from "../../src/components/assistant/gen-ui/gen-ui-autumnflow-catalog";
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

  it("renders >11KB SvgVisual with XML-special interpolated text and bare ampersands without truncation", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    const cells = Array.from({ length: 110 }, (_, i) => {
      const x = (i % 11) * 45;
      const y = Math.floor(i / 11) * 28;
      return `<rect x="${x}" y="${y}" width="40" height="24" fill="#df8619" opacity="{{clamp(k/10,0,1)}}" rx="3"/><text x="${x + 20}" y="${y + 16}" text-anchor="middle">{{label}}</text>`;
    }).join("");
    const largeSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 520 300"><text x="10" y="14">R & D</text>${cells}</svg>`;
    expect(largeSvg.length).toBeGreaterThan(11_000);

    await act(async () => {
      root.render(
        <GenUiHostProvider messageId="m-svg">
          <GenUiToolCard
            rawCandidate={{
              title: "从余弦图案拼回 16 个残差值",
              spec: {
                root: "main",
                state: { k: 2, label: "x < 10 & y > 0" },
                elements: {
                  main: { type: "Stack", props: { gap: 10 }, children: ["plot"] },
                  plot: { type: "SvgVisual", props: { title: "4 × 4 残差重建", svg: largeSvg } },
                },
              },
            }}
            fallbackTitle="矢量图"
            isPending={false}
          />
        </GenUiHostProvider>,
      );
    });

    expect(host.textContent).not.toContain("矢量图已拦截");
    const svgEl = host.querySelector('[data-slot="gen-ui-svg-canvas"] svg');
    expect(svgEl).not.toBeNull();
    expect(svgEl!.querySelectorAll("rect").length).toBe(110);
    expect(svgEl!.textContent).toContain("R & D");
    expect(svgEl!.textContent).toContain("x < 10 & y > 0");

    await act(async () => {
      root.unmount();
    });
  });

  it("preserves user interaction state across parent re-renders with identical initial spec and renders Compare metrics", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    const makeCard = (): PresentGenUi => ({
      schemaVersion: PRESENT_SCHEMA_VERSION,
      id: "present-gen-ui-stable",
      kind: "gen-ui",
      title: "稳定性验证",
      spec: {
        root: "main",
        state: { cache: false },
        computed: { status: "cache ? '已开启' : '未开启'" },
        elements: {
          main: { type: "Stack", children: ["sw", "m", "cmp"] },
          sw: { type: "Switch", props: { id: "cache", label: "缓存开关" } },
          m: { type: "Metric", props: { label: "状态", value: "{{status}}" } },
          cmp: {
            type: "Compare",
            props: {
              items: [
                {
                  title: "方案 A",
                  recommended: true,
                  metrics: [
                    { label: "P99", value: "12ms" },
                    { label: "内存", value: "48MB" },
                  ],
                  pros: ["低延迟"],
                },
                {
                  title: "方案 B",
                  metrics: { P99: "45ms", 内存: "120MB" },
                },
              ],
            },
          },
        },
      },
    });

    await act(async () => {
      root.render(
        <GenUiHostProvider messageId="m-stable">
          <GenUiCard result={makeCard()} />
        </GenUiHostProvider>,
      );
    });

    expect(host.textContent).toContain("未开启");
    expect(host.textContent).toContain("12ms");
    expect(host.textContent).toContain("48MB");
    expect(host.textContent).toContain("45ms");

    const switchBtn = host.querySelector('button[role="switch"]') as HTMLButtonElement | null;
    expect(switchBtn).not.toBeNull();
    await act(async () => {
      switchBtn!.click();
    });
    expect(host.textContent).toContain("已开启");

    // Re-render parent with a brand-new `result` object having the same id + initial state
    await act(async () => {
      root.render(
        <GenUiHostProvider messageId="m-stable">
          <GenUiCard result={makeCard()} />
        </GenUiHostProvider>,
      );
    });
    expect(host.textContent).toContain("已开启");

    await act(async () => {
      root.unmount();
    });
  });

  it("renders Heatmap, BeUI InlineSlider, SvgVisual export actions, bidirectional canvas sync, and patch_gen_ui collapse", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    const card: PresentGenUi = {
      schemaVersion: PRESENT_SCHEMA_VERSION,
      id: "present-gen-ui-upgraded",
      kind: "gen-ui",
      title: "DCT 残差热力图",
      spec: {
        root: "main",
        state: { k: 2, active: false },
        computed: { label: "active ? '实时开启' : '实时关闭'" },
        elements: {
          main: { type: "Stack", children: ["sl", "sw", "m", "hm", "svg"] },
          sl: { type: "Slider", props: { id: "k", label: "保留系数", min: 0, max: 15, step: 1 } },
          sw: { type: "Switch", props: { id: "active", label: "联动开关" } },
          m: { type: "Metric", props: { label: "状态", value: "{{label}}" } },
          hm: {
            type: "Heatmap",
            props: {
              title: "4×4 残差",
              values: [
                [1, 2, 3, 12],
                [2, 1, 0, 23],
                [3, 0, -5, -18],
                [3, 0, -7, -20],
              ],
            },
          },
          svg: {
            type: "SvgVisual",
            props: {
              title: "矢量示意",
              svg: '<svg viewBox="0 0 100 40"><rect width="100" height="40" fill="hsl(var(--primary))" /></svg>',
            },
          },
        },
      },
    };

    await act(async () => {
      root.render(
        <GenUiHostProvider messageId="m-upgraded">
          <GenUiCard result={card} />
          <GenUiCanvasDialog />
        </GenUiHostProvider>,
      );
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    // Heatmap + InlineSlider + SvgVisual copy/export buttons
    expect(host.querySelector('[data-slot="gen-ui-heatmap"]')).not.toBeNull();
    expect(host.textContent).toContain("-20");
    expect(host.textContent).toContain("23");
    expect(host.querySelector('[role="slider"]')).not.toBeNull();
    expect(host.querySelector('button[title="复制 SVG 源码"]')).not.toBeNull();
    expect(host.querySelector('button[title="导出 SVG 文件"]')).not.toBeNull();

    // Open Wide Canvas Dialog -> toggle switch inside dialog -> inline card updates in 0ms
    const expandBtn = host.querySelector('button[title="在宽画布中展开"]') as HTMLButtonElement | null;
    expect(expandBtn).not.toBeNull();
    await act(async () => {
      expandBtn!.click();
    });
    const dialog = document.body.querySelector('[data-slot="dialog-content"]');
    expect(dialog).not.toBeNull();
    const dialogSwitch = dialog!.querySelector('button[role="switch"]') as HTMLButtonElement | null;
    expect(dialogSwitch).not.toBeNull();
    await act(async () => {
      dialogSwitch!.click();
    });
    expect(host.textContent).toContain("实时开启");

    // Mount a patch_gen_ui card targeting the same id -> earlier card auto-collapses
    await act(async () => {
      root.render(
        <GenUiHostProvider messageId="m-patch">
          <GenUiCard result={card} />
          <GenUiCard
            result={{ ...card, title: "DCT 残差热力图（已更新）" }}
            patchedFromId={card.id}
          />
        </GenUiHostProvider>,
      );
    });
    expect(host.querySelector(`[data-gen-ui-superseded="${card.id}"]`)).not.toBeNull();
    expect(host.textContent).toContain("已由下方增量更新替换");
    expect(host.textContent).toContain("DCT 残差热力图（已更新）");

    await act(async () => {
      root.unmount();
    });
  });

  it("recovers historical v0.3.9 truncated present_gen_ui rawOutput SVG from intact rawInput", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    const cells = Array.from({ length: 110 }, (_, i) => {
      const x = (i % 11) * 45;
      const y = Math.floor(i / 11) * 28;
      return `<rect x="${x}" y="${y}" width="40" height="24" fill="#df8619" rx="3"/><text x="${x + 20}" y="${y + 16}">${i}</text>`;
    }).join("");
    const fullSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 520 300">${cells}</svg>`;
    const truncatedSvg = fullSvg.slice(0, 8000);
    expect(fullSvg.length).toBeGreaterThan(10_000);

    await act(async () => {
      root.render(
        <GenUiHostProvider messageId="m-legacy">
          <AcpGenerativeToolCard
            tool={{
              id: "call-legacy-svg",
              name: "mcp__studio-ui__present_gen_ui",
              status: "completed",
              rawInput: {
                type: "mcpToolCall",
                server: "studio-ui",
                tool: "present_gen_ui",
                arguments: {
                  title: "从余弦图案拼回 16 个残差值",
                  spec: {
                    root: "plot",
                    elements: {
                      plot: { type: "SvgVisual", props: { title: "4 × 4 残差重建", svg: fullSvg } },
                    },
                  },
                },
              },
              rawOutput: {
                structuredContent: {
                  schemaVersion: 1,
                  id: "present-gen-ui-legacy",
                  kind: "gen-ui",
                  title: "从余弦图案拼回 16 个残差值",
                  spec: {
                    root: "plot",
                    elements: {
                      plot: {
                        type: "SvgVisual",
                        props: { title: "4 × 4 残差重建", svg: truncatedSvg },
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

    expect(host.textContent).not.toContain("矢量图已拦截");
    const svgEl = host.querySelector('[data-slot="gen-ui-svg-canvas"] svg');
    expect(svgEl).not.toBeNull();
    expect(svgEl!.querySelectorAll("rect").length).toBe(110);

    await act(async () => {
      root.unmount();
    });
  });

  it("supports @yitom/genui-react 0.1.9 dynamic Chart.chartType switching, Tabs inline content, strictComputed diagnostics, and AutumnFlow extended computed math", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    const dynamicChartCard: PresentGenUi = {
      schemaVersion: PRESENT_SCHEMA_VERSION,
      id: "present-gen-ui-019-dynamic",
      kind: "gen-ui",
      title: "0.1.9 动态图表与内联标签页",
      spec: {
        root: "main",
        state: { view: "bar" },
        elements: {
          main: { type: "Stack", children: ["mode", "chart", "tabs"] },
          mode: {
            type: "Segmented",
            props: {
              id: "view",
              label: "图型切换",
              options: [
                { value: "bar", label: "柱状图" },
                { value: "radar", label: "雷达图" },
                { value: "donut", label: "环形图" },
              ],
            },
          },
          chart: {
            type: "Chart",
            props: {
              chartType: "{{view}}",
              title: "性能指标",
              xKey: "name",
              yKey: "score",
              data: [
                { name: "吞吐", score: 88 },
                { name: "延迟", score: 92 },
                { name: "稳定", score: 96 },
              ],
            },
          },
          tabs: {
            type: "Tabs",
            props: {
              items: [
                { id: "overview", label: "概览", content: "内联概览内容" },
                { id: "notes", label: "备注", content: "内联备注详情" },
              ],
            },
          },
        },
      },
    };

    const strictErrorCard: PresentGenUi = {
      schemaVersion: PRESENT_SCHEMA_VERSION,
      id: "present-gen-ui-019-strict",
      kind: "gen-ui",
      title: "除零诊断测试",
      spec: {
        root: "m",
        state: { divisor: 0 },
        computed: { ratio: "100 / divisor" },
        elements: {
          m: { type: "Metric", props: { label: "比值", value: "{{ratio}}" } },
        },
      },
    };

    const extendedMathCard: PresentGenUi = {
      schemaVersion: PRESENT_SCHEMA_VERSION,
      id: "present-gen-ui-019-math",
      kind: "gen-ui",
      title: "色深模拟器",
      spec: {
        root: "stack",
        state: { bits: 8 },
        computed: {
          levels: "2**bits",
          depthRatio: "pct(bits, 16, 0)",
          logCheck: "Math.log2(levels)",
        },
        elements: {
          stack: { type: "Stack", children: ["seg", "m1", "m2"] },
          seg: {
            type: "Segmented",
            props: { id: "bits", label: "位深", options: ["8", "10"] },
          },
          m1: { type: "Metric", props: { label: "灰阶数", value: "{{levels}} 级" } },
          m2: { type: "Metric", props: { label: "占比与对数", value: "{{depthRatio}} / {{logCheck}}" } },
        },
      },
    };

    await act(async () => {
      root.render(
        <GenUiHostProvider messageId="m-019">
          <GenUiCard result={dynamicChartCard} />
          <GenUiCard result={strictErrorCard} />
          <GenUiCard result={extendedMathCard} />
        </GenUiHostProvider>,
      );
    });

    // 1. Dynamic Chart starts as bar chart & Tabs inline content renders
    expect(host.querySelector('[data-slot="bar-chart"] svg')).not.toBeNull();
    expect(host.textContent).toContain("内联概览内容");

    // Switch chart type to radar via Segmented
    const radarBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "雷达图",
    );
    expect(radarBtn).toBeDefined();
    await act(async () => {
      radarBtn!.click();
    });
    expect(host.querySelector('[data-slot="gen-ui-chart"] svg')).not.toBeNull();

    // Switch Tabs to second inline tab
    const notesTab = Array.from(host.querySelectorAll('[role="tab"]')).find((t) =>
      t.textContent?.includes("备注"),
    ) as HTMLElement | undefined;
    expect(notesTab).toBeDefined();
    await act(async () => {
      notesTab!.click();
    });
    expect(host.textContent).toContain("内联备注详情");

    // 2. strictComputed surfaces division-by-zero diagnostic clearly
    expect(host.textContent).toContain("除数或取模的基数为零");

    // 3. Extended math (`2**bits`, `pct()`, `Math.log2()`) evaluates at 0ms & updates on click
    expect(host.textContent).toContain("256 级");
    expect(host.textContent).toContain("50% / 8");
    const tenBitBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "10",
    );
    expect(tenBitBtn).toBeDefined();
    await act(async () => {
      tenBitBtn!.click();
    });
    expect(host.textContent).toContain("1024 级");
    expect(host.textContent).toContain("63% / 10");

    await act(async () => {
      root.unmount();
    });
  });

  it("supports @yitom/genui-react 0.2.0 extension preload, shared reads for the same card and cache isolation between different card IDs", async () => {
    await preloadAutumnFlowGenUiComponent("Heatmap");

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const fetchStats = vi.fn(async ({ buttonId }: { buttonId: string }) => {
      await pending;
      return { summary: buttonId === "cache-a" ? "42 nodes" : "17 nodes" };
    });
    const tools = { queries: { fetchStats } };
    const dataSource = {
      toolName: "fetchStats",
      resultKey: "stats",
      args: { region: "hk" },
    };

    const makeCard = (id: string, title: string): PresentGenUi => ({
      schemaVersion: PRESENT_SCHEMA_VERSION,
      id,
      kind: "gen-ui",
      title,
      spec: {
        root: "stack",
        elements: {
          stack: { type: "Stack", children: ["label", "m"] },
          label: { type: "Text", props: { content: title } },
          m: { type: "Metric", props: { label: "在线节点", value: "{{stats.summary}}" } },
        },
      },
    });

    await act(async () => {
      root.render(
        <GenUiHostProvider messageId="m-020-cache">
          <GenUiCard result={makeCard("cache-a", "节点看板 A")} tools={tools} dataSource={dataSource} />
          <GenUiCard result={makeCard("cache-a", "节点看板 A 副本")} tools={tools} dataSource={dataSource} />
          <GenUiCard result={makeCard("cache-b", "节点看板 B")} tools={tools} dataSource={dataSource} />
          <GenUiCanvasDialog />
        </GenUiHostProvider>,
      );
    });
    await act(async () => {
      finish();
      await pending;
    });

    expect(fetchStats.mock.calls.map(([request]) => request.buttonId).sort()).toEqual(["cache-a", "cache-b"]);
    const cards = host.querySelectorAll("[data-gen-ui-card]");
    expect(cards).toHaveLength(3);
    expect(cards[0]!.textContent).toContain("42 nodes");
    expect(cards[1]!.textContent).toContain("42 nodes");
    expect(cards[2]!.textContent).toContain("17 nodes");

    // Expanding card A into Wide Canvas Dialog forwards tools/dataSource and reuses the host GenUiQueryCache (0 extra calls).
    const expandBtn = cards[0]!.querySelector('button[title="在宽画布中展开"]') as HTMLButtonElement | null;
    expect(expandBtn).not.toBeNull();
    await act(async () => {
      expandBtn!.click();
    });
    const dialog = document.body.querySelector('[data-slot="dialog-content"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain("42 nodes");
    expect(fetchStats).toHaveBeenCalledTimes(2);

    await act(async () => {
      root.unmount();
    });
  });
});
