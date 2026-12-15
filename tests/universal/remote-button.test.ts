/**
 * 底部状态栏远程角标（RemoteButton + StatusBar）：三态标签、菜单、WSL 菜单项。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { act, createElement as h } from "react";
import { cleanupTestRoots, createTestRoot, waitForText } from "../helpers/react-root";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StatusBar } from "@/components/universal/StatusBar";
import { useStudioStore } from "@/stores/useStudioStore";
import { useWorkbenchStore } from "@/stores/useWorkbenchStore";
import { setGatewayBase } from "@/lib/gateway-auth";

const realFetch = globalThis.fetch;

function fetchMock() {
  globalThis.fetch = (async (input: unknown) => {
    const u = String(input);
    if (u.includes("/workspace/wsl-distros")) return Response.json({ ok: true, distros: ["Ubuntu", "Debian"] });
    return Response.json({ ok: false, error: "unexpected" }, { status: 404 });
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  fetchMock();
  setGatewayBase("");
  useStudioStore.setState({ currentWorkspace: null, recentWorkspaces: [] });
  useWorkbenchStore.setState({ settingsOpen: false });
});

afterEach(async () => {
  await cleanupTestRoots();
  globalThis.fetch = realFetch;
  setGatewayBase("");
  useStudioStore.setState({ currentWorkspace: null, recentWorkspaces: [] });
  useWorkbenchStore.setState({ settingsOpen: false });
});

async function renderBar() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const { el, root } = createTestRoot();
  await act(async () => {
    root.render(h(QueryClientProvider, { client: qc }, h(StatusBar, null)));
  });
  return el;
}

function cornerButton(el: HTMLElement): HTMLButtonElement | null {
  return Array.from(el.querySelectorAll("button")).find((b) =>
    (b.getAttribute("aria-label") || "").startsWith("当前环境")
  ) as HTMLButtonElement || null;
}

async function openMenu(el: HTMLElement, expected = "WSL: Ubuntu") {
  await act(async () => cornerButton(el)!.click());
  await waitForText(el.querySelector<HTMLElement>('[role="menu"]')!, expected);
}

describe("StatusBar remote corner", () => {
  it("shows 本机 locally, opens a menu with WSL distros", async () => {
    const el = await renderBar();
    expect(cornerButton(el)?.textContent).toContain("本机");
    await openMenu(el);
    const menu = el.querySelector('[role="menu"]');
    expect(menu?.textContent).toContain("本机");
    expect(menu?.textContent).toContain("WSL: Ubuntu");
    expect(menu?.textContent).toContain("WSL: Debian");
    expect(menu?.textContent).toContain("远端网关");
  });

  it("shows WSL: <distro> when the workspace is inside WSL", async () => {
    useStudioStore.setState({ currentWorkspace: "\\\\wsl$\\Ubuntu\\home\\u\\proj" });
    const el = await renderBar();
    expect(cornerButton(el)?.textContent).toContain("WSL: Ubuntu");
  });

  it("shows the remote host when a custom base is set", async () => {
    setGatewayBase("http://127.0.0.1:4004");
    const el = await renderBar();
    expect(cornerButton(el)?.textContent).toContain("127.0.0.1:4004");
  });

  it("recent WSL workspaces appear under their distro", async () => {
    useStudioStore.setState({
      currentWorkspace: "D:\\r",
      recentWorkspaces: [{ path: "\\\\wsl$\\Ubuntu\\home\\u\\proj", name: "proj", lastOpened: 1 }],
    });
    const el = await renderBar();
    await openMenu(el);
    expect(el.querySelector('[role="menu"]')?.textContent).toContain("proj");
  });

  it("shows the real server error instead of a vague hint", async () => {
    globalThis.fetch = (async () =>
      Response.json({ ok: false, error: "本机未安装 WSL：请在管理员 PowerShell 跑 wsl --install" }, { status: 500 })) as unknown as typeof fetch;
    const el = await renderBar();
    await openMenu(el, "wsl --install");
  });

  it("opens workspace picker modal with distro when WSL folder button is clicked", async () => {
    const el = await renderBar();
    await openMenu(el);
    const wslFolderBtn = Array.from(el.querySelectorAll('[role="menuitem"]')).find((b) =>
      (b.getAttribute("aria-label") || "").includes("选择工作区目录 WSL: Ubuntu")
    ) as HTMLButtonElement | undefined;
    expect(wslFolderBtn).toBeTruthy();
    await act(async () => {
      wslFolderBtn?.click();
    });
    expect(useWorkbenchStore.getState().workspacePickerOpen).toBe(true);
    expect(useWorkbenchStore.getState().workspacePickerDistro).toBe("Ubuntu");
  });
});
