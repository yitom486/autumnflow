import { describe, it, expect, vi } from "vitest";
import { act } from "react";
import { createElement as h, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { renderToString as renderHtml } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StudioHeader } from "../../src/components/universal/StudioHeader";
import { useWorkbenchStore } from "../../src/stores/useWorkbenchStore";

const renderToString = (element: Parameters<typeof renderHtml>[0]) =>
  renderHtml(h(QueryClientProvider, { client: new QueryClient(), children: element }));

describe("StudioHeader modern UI", () => {
  it("StudioHeader renders clean 52px single header with agent selector, title, and actions", () => {
    const html = renderToString(
      h(StudioHeader, {
        agents: [
          {
            id: "codex",
            name: "Codex",
            title: "Codex (OpenAI)",
            description: "Agent",
            command: "codex",
            status: { connected: true, pid: 57124, protocolVersion: 1 },
          },
        ],
        activeAgentId: "codex",
        onSelectAgent: () => {},
        onConnect: () => {},
        connecting: false,
        onOpenAuth: () => {},
        onLogout: () => {},
        authOk: true,
        sessionId: "01a0c546-de7b-72c2",
        sessionTitle: "自我介绍请求",
        usage: { used: 3420, size: 200000 },
        hasChangesCwd: true,
        supportsFork: true,
        supportsProviders: true,
        busy: false,
        isStreaming: false,
        onNewSession: () => {},
        onForkSession: () => {},
        onOpenProviders: () => {},
        onOpenChanges: () => {},
        onCloseSession: () => {},
        onDeleteSession: () => {},
        currentWorkspace: null,
        recentWorkspaces: [],
        onSelectWorkspace: () => {},
        terminalOpen: false,
        onToggleTerminal: () => {},
        onClearMessages: () => {},
      })
    );

    expect(html).toContain("AutumnFlow");
    expect(html).toContain("Codex (OpenAI)");
    expect(html).toContain("自我介绍请求");
    // pid / auth details live in the agent chip popover; the chip itself stays one line.
    expect(html).toContain('data-testid="agent-chip"');
    expect(html).not.toContain("pid 57124");
    expect(html).toContain("已认证");
    expect(html).toContain("whitespace-nowrap");
    expect(html).toContain("新会话");
    expect(html).toContain("变更");
  });

  it("new-session button never forwards the click event as a cwd", async () => {
    const onNewSession = vi.fn();
    const props = {
      agents: [
        {
          id: "opencode",
          name: "OpenCode",
          title: "OpenCode",
          description: "Agent",
          status: { connected: true, pid: 1, protocolVersion: 1 },
        },
      ],
      activeAgentId: "opencode",
      onSelectAgent: () => {},
      onConnect: () => {},
      connecting: false,
      onOpenAuth: () => {},
      onLogout: () => {},
      authOk: true,
      sessionId: "ses_dead",
      hasChangesCwd: false,
      supportsFork: false,
      supportsProviders: false,
      busy: false,
      isStreaming: false,
      onNewSession,
      onForkSession: () => {},
      onOpenProviders: () => {},
      onOpenChanges: () => {},
      onCloseSession: () => {},
      onDeleteSession: () => {},
      onClearMessages: () => {},
    } as unknown as ComponentProps<typeof StudioHeader>;

    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);
    await act(async () => {
      root.render(h(QueryClientProvider, { client: new QueryClient() }, h(StudioHeader, props)));
    });
    const button = [...el.querySelectorAll("button")].find((b) => b.textContent?.includes("新会话"));
    expect(button).toBeTruthy();
    await act(async () => {
      button!.click();
    });
    expect(onNewSession).toHaveBeenCalledTimes(1);
    // The old bug: onClick={onNewSession} passed a MouseEvent as targetCwd,
    // which crashed setWorkspace with `e.trim is not a function`.
    expect(onNewSession.mock.calls[0]).toEqual([]);
    await act(async () => root.unmount());
    el.remove();
  });

  it("shows an account balance badge when the quota has credits but no limit window", () => {
    const html = renderToString(
      h(StudioHeader, {
        agents: [
          {
            id: "deepseek",
            name: "DeepSeek",
            title: "DeepSeek Harness",
            status: {
              connected: true,
              protocolVersion: 1,
              quota: {
                runtimeId: "deepseek",
                provider: "DeepSeek",
                account: { plan: "DeepSeek Account", type: "account" },
                credits: { balance: 10.9, currency: "CNY" },
                status: "ok",
              },
            },
          },
        ],
        activeAgentId: "deepseek",
        onSelectAgent: () => {},
        onConnect: () => {},
        connecting: false,
        onOpenAuth: () => {},
        onLogout: () => {},
        authOk: true,
        sessionId: "ses_deepseek",
        hasChangesCwd: false,
        supportsFork: false,
        supportsProviders: false,
        busy: false,
        isStreaming: false,
        onNewSession: () => {},
        onForkSession: () => {},
        onOpenProviders: () => {},
        onOpenChanges: () => {},
        onCloseSession: () => {},
        onDeleteSession: () => {},
        onClearMessages: () => {},
      } as unknown as ComponentProps<typeof StudioHeader>)
    );
    // Credits-only quotas (DeepSeek Account) used to render nothing in the chip.
    // React server rendering splits adjacent text nodes with comments.
    expect(html.replace(/<!--.*?-->/g, "")).toContain("¥10.90");
  });

  it("shows a generic title instead of the raw session id when no title exists", () => {
    const html = renderToString(
      h(StudioHeader, {
        agents: [{ id: "opencode", name: "OpenCode", title: "OpenCode", status: { connected: true } }],
        activeAgentId: "opencode",
        onSelectAgent: () => {},
        onConnect: () => {},
        connecting: false,
        onOpenAuth: () => {},
        onLogout: () => {},
        authOk: true,
        sessionId: "01a0c546-de7b-72c2",
        sessionTitle: undefined,
        currentWorkspace: null,
        recentWorkspaces: [],
        onSelectWorkspace: () => {},
        terminalOpen: false,
        onToggleTerminal: () => {},
        hasChangesCwd: false,
        supportsFork: false,
        supportsProviders: false,
        busy: false,
        isStreaming: false,
        onNewSession: () => {},
        onForkSession: () => {},
        onOpenProviders: () => {},
        onOpenChanges: () => {},
        onCloseSession: () => {},
        onDeleteSession: () => {},
        onClearMessages: () => {},
      } as unknown as ComponentProps<typeof StudioHeader>)
    );
    expect(html).toContain("当前会话");
    // Visible text must not be the opaque id (it may still exist in title="...").
    expect(html).not.toMatch(/>01a0c546/);
  });

  it("locks runtime switching inside an existing conversation and allows switching on a new-session draft", async () => {
    const onSelectAgent = vi.fn();
    const onNewSession = vi.fn();
    const baseProps = {
      agents: [
        { id: "codex", name: "Codex", title: "Codex", command: "codex", status: { connected: true } },
        { id: "opencode", name: "OpenCode", title: "OpenCode", status: { connected: false } },
      ],
      activeAgentId: "codex",
      onSelectAgent,
      onConnect: () => {},
      connecting: false,
      onOpenAuth: () => {},
      onLogout: () => {},
      authOk: true,
      currentWorkspace: null,
      recentWorkspaces: [],
      onSelectWorkspace: () => {},
      terminalOpen: false,
      onToggleTerminal: () => {},
      hasChangesCwd: false,
      supportsFork: false,
      supportsProviders: false,
      busy: false,
      isStreaming: false,
      onNewSession,
      onForkSession: () => {},
      onOpenProviders: () => {},
      onOpenChanges: () => {},
      onCloseSession: () => {},
      onDeleteSession: () => {},
      onClearMessages: () => {},
    } as unknown as ComponentProps<typeof StudioHeader>;

    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);

    // 1. Inside an existing conversation -> agent switcher MUST NOT appear; locked notice + "新建会话切换" shown.
    await act(async () => {
      root.render(
        h(
          QueryClientProvider,
          { client: new QueryClient() },
          h(StudioHeader, { ...baseProps, conversationId: null, sessionId: "sess-locked" }),
        ),
      );
    });
    const chip = el.querySelector('[data-testid="agent-chip"]') as HTMLButtonElement;
    await act(async () => chip.click());
    expect(el.querySelector('[data-testid="agent-locked-notice"]')).toBeTruthy();
    const switchToOpenCodeInLocked = [...el.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "OpenCode",
    );
    expect(switchToOpenCodeInLocked).toBeUndefined();
    const newSessionBtn = [...el.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("新建会话切换"),
    ) as HTMLButtonElement | undefined;
    expect(newSessionBtn).toBeTruthy();
    await act(async () => newSessionBtn!.click());
    expect(onNewSession).toHaveBeenCalledTimes(1);

    // 2. On a new-session draft (conversationId=null, sessionId=null) -> switching agent is allowed.
    await act(async () => {
      root.render(
        h(
          QueryClientProvider,
          { client: new QueryClient() },
          h(StudioHeader, { ...baseProps, conversationId: null, sessionId: null }),
        ),
      );
    });
    const draftChip = el.querySelector('[data-testid="agent-chip"]') as HTMLButtonElement;
    await act(async () => draftChip.click());
    expect(el.querySelector('[data-testid="agent-locked-notice"]')).toBeNull();
    const openCodeBtn = [...el.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("OpenCode"),
    ) as HTMLButtonElement | undefined;
    expect(openCodeBtn).toBeTruthy();
    await act(async () => openCodeBtn!.click());
    expect(onSelectAgent).toHaveBeenCalledWith("opencode");

    await act(async () => root.unmount());
    el.remove();
  });

  it("renders a grouped workspace toolbar with a direct right-side file tree toggle", async () => {
    useWorkbenchStore.getState().setFileTreeOpen(false);
    const props = {
      agents: [{ id: "codex", name: "Codex", title: "Codex", status: { connected: true } }],
      activeAgentId: "codex",
      onSelectAgent: () => {},
      onConnect: () => {},
      connecting: false,
      onOpenAuth: () => {},
      onLogout: () => {},
      authOk: true,
      sessionId: "ses_toolbar",
      currentWorkspace: "/tmp/demo",
      recentWorkspaces: [],
      onSelectWorkspace: () => {},
      terminalOpen: false,
      onToggleTerminal: () => {},
      hasChangesCwd: true,
      supportsFork: false,
      supportsProviders: false,
      busy: false,
      isStreaming: false,
      onNewSession: () => {},
      onForkSession: () => {},
      onOpenProviders: () => {},
      onOpenChanges: () => {},
      onCloseSession: () => {},
      onDeleteSession: () => {},
      onClearMessages: () => {},
    } as unknown as ComponentProps<typeof StudioHeader>;

    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);

    await act(async () => {
      root.render(h(QueryClientProvider, { client: new QueryClient() }, h(StudioHeader, props)));
    });

    const toolbar = el.querySelector('[role="toolbar"][aria-label="工作区面板"]');
    expect(toolbar).toBeTruthy();

    const fileTreeBtn = toolbar?.querySelector('button[title*="文件树"]') as HTMLButtonElement | null;
    expect(fileTreeBtn).toBeTruthy();
    expect(fileTreeBtn?.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      fileTreeBtn!.click();
    });
    expect(useWorkbenchStore.getState().fileTreeOpen).toBe(true);
    expect(fileTreeBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(fileTreeBtn?.getAttribute("title")).toContain("收起文件树");

    await act(async () => {
      fileTreeBtn!.click();
    });
    expect(useWorkbenchStore.getState().fileTreeOpen).toBe(false);

    await act(async () => root.unmount());
    el.remove();
  });
});
