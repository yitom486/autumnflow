/**
 * 顶栏网关连接点（GatewayDot）：实时反映 Chord WebSocket 链路状态，点击进网关设置页。
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { createElement as h } from "react";
import { cleanupTestRoots, createTestRoot } from "../helpers/react-root";
import { act } from "react";
import { useWorkbenchStore } from "@/stores/useWorkbenchStore";
import type { ChordLinkStatus } from "@/lib/chord-client";

const mockStatus = vi.hoisted(() => ({ current: "connected" as ChordLinkStatus }));

vi.mock("@/hooks/useChordStudio", () => ({
  useChordLinkStatus: () => mockStatus.current,
}));

const { GatewayDot, healthDotClass } = await import("@/components/universal/GatewayDot");

afterEach(async () => {
  await cleanupTestRoots();
  mockStatus.current = "connected";
  useWorkbenchStore.setState({ settingsOpen: false, settingsTab: "general" });
});

describe("healthDotClass", () => {
  it("maps ok/warn/bad/fetching", () => {
    expect(healthDotClass("ok", false)).toContain("bg-success");
    expect(healthDotClass("unauthorized", false)).toContain("bg-warning");
    expect(healthDotClass("unreachable", false)).toContain("bg-destructive");
    expect(healthDotClass(undefined, false)).toContain("animate-pulse");
    expect(healthDotClass("ok", true)).toContain("animate-pulse");
  });
});

describe("GatewayDot", () => {
  async function renderDot() {
    const { el, root } = createTestRoot();
    await act(async () => {
      root.render(h(GatewayDot, null));
    });
    return el;
  }

  it("shows connected Chord state and opens gateway settings on click", async () => {
    mockStatus.current = "connected";
    const el = await renderDot();
    const btn = el.querySelector("button");
    expect(btn).toBeTruthy();
    expect(btn?.getAttribute("title") || "").toContain("Chord 实时同步中");
    expect(el.innerHTML).toContain("bg-success");
    await act(async () => {
      btn?.click();
    });
    const st = useWorkbenchStore.getState();
    expect(st.settingsOpen).toBe(true);
    expect(st.settingsTab).toBe("gateway");
  });

  it("shows disconnected when the Chord link is down", async () => {
    mockStatus.current = "disconnected";
    const el = await renderDot();
    expect(el.querySelector("button")?.getAttribute("title") || "").toContain("网关未连接");
    expect(el.innerHTML).toContain("bg-destructive");
  });

  it("shows reconnecting with pulse indicator", async () => {
    mockStatus.current = "reconnecting";
    const el = await renderDot();
    expect(el.querySelector("button")?.getAttribute("title") || "").toContain("网关重连中");
    expect(el.innerHTML).toContain("bg-warning animate-pulse");
  });
});
