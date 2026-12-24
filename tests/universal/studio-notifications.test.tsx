import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useStudioNotifications, type UseStudioNotificationsOptions } from "@/hooks/useStudioNotifications";
import { useNotificationStore } from "@/stores/useNotificationStore";
import type { DesktopNotificationRequest } from "../../shared/notifications";
import type { BrowserStateSnapshot } from "../../shared/browser-types";
import type { ConversationCatalogRow } from "../../shared/durable-types";

function makeRow(overrides: Partial<ConversationCatalogRow> & { conversationId: number }): ConversationCatalogRow {
  return {
    agentId: "codex",
    externalSessionId: null,
    cwd: "/repo/demo",
    title: `会话 ${overrides.conversationId}`,
    origin: "created",
    parentConversationId: null,
    running: false,
    awaitingInteraction: false,
    queuedCount: 0,
    lastTurnStatus: null,
    createdAt: 1000,
    updatedAt: 1000,
    lastMessageAt: 1000,
    hasMessages: true,
    ...overrides,
  };
}

function makeView(overrides?: Partial<UseStudioNotificationsOptions["view"]>): UseStudioNotificationsOptions["view"] {
  return {
    agents: [
      { id: "codex", name: "codex", title: "Codex" },
      { id: "claude", name: "claude", title: "Claude" },
    ] as UseStudioNotificationsOptions["view"]["agents"],
    activeAgent: { id: "codex", name: "codex", title: "Codex" } as UseStudioNotificationsOptions["view"]["activeAgent"],
    headerSessionTitle: "你看看pse上",
    permissions: [],
    elicitations: [],
    backgroundTasks: [],
    convList: {
      catalog: {
        byId: {
          "10": makeRow({ conversationId: 10, title: "你看看pse上" }),
          "20": makeRow({ conversationId: 20, title: "montree-chat", running: true }),
        },
      },
    } as unknown as UseStudioNotificationsOptions["view"]["convList"],
    convView: {
      contentReady: true,
      meta: { planProposed: null },
    } as unknown as UseStudioNotificationsOptions["view"]["convView"],
    studioCatalog: {
      agents: [
        { id: "codex", name: "codex", title: "Codex", connectionStatus: "connected" },
      ],
    } as unknown as UseStudioNotificationsOptions["view"]["studioCatalog"],
    ...overrides,
  };
}

function Harness(props: UseStudioNotificationsOptions) {
  useStudioNotifications(props);
  return null;
}

describe("useStudioNotifications", () => {
  const send = vi.fn(async (_req: DesktopNotificationRequest) => true);
  const setBadge = vi.fn(async (_count: number) => {});
  let browserListener: ((snap: BrowserStateSnapshot) => void) | null = null;

  beforeEach(() => {
    send.mockClear();
    setBadge.mockClear();
    browserListener = null;
    useNotificationStore.getState().resetPrefs();
    document.title = "AutumnFlow";

    window.autumnflow = {
      platform: "linux",
      versions: {},
      notifications: { send, setBadge },
      browser: {
        getState: async () => ({
          available: true,
          mode: "electron",
          activeTabId: null,
          tabs: [],
          pausedForHuman: false,
          pauseReason: null,
          pauseTabId: null,
          pauseConversationId: null,
        }),
        setViewport: async () => {},
        open: async () => { throw new Error("unused"); },
        navigate: async () => { throw new Error("unused"); },
        selectTab: async () => { throw new Error("unused"); },
        closeTab: async () => { throw new Error("unused"); },
        setViewportPreset: async () => { throw new Error("unused"); },
        togglePopout: async () => { throw new Error("unused"); },
        resumeHuman: async () => { throw new Error("unused"); },
        getConsole: async () => { throw new Error("unused"); },
        clearConsole: async () => { throw new Error("unused"); },
        onState: (cb) => {
          browserListener = cb;
          return () => {
            browserListener = null;
          };
        },
      },
    };
  });

  afterEach(() => {
    delete window.autumnflow;
    document.body.innerHTML = "";
    document.title = "AutumnFlow";
  });

  it("dispatches notifications for permissions, background interactions, background completions, plans, browser takeover, background tasks, and auth expiry while syncing OS badge", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    // 1. Initial mount seeds baseline without spamming historical items.
    await act(async () => {
      root.render(<Harness activeConversationId={10} view={makeView()} />);
    });
    expect(send).not.toHaveBeenCalled();
    expect(setBadge).toHaveBeenLastCalledWith(0);

    // 2. Active conversation gets a high-risk permission card.
    const permNow = Date.now();
    await act(async () => {
      root.render(
        <Harness
          activeConversationId={10}
          view={makeView({
            permissions: [
              {
                permissionId: "p-high-1",
                agentId: "codex",
                sessionId: "s-10",
                createdAt: permNow,
                toolCall: { title: "ssh pse 'systemctl restart sip-gateway'", kind: "execute" },
                options: [],
                opsRisk: {
                  level: "high",
                  actionLabel: "远程服务变更 / 重启",
                  targetHost: "pse",
                  impactScope: "远端主机 pse 运行中服务",
                  rollbackHint: "异常回切",
                  matchedSignals: ["systemctl restart"],
                  requiresConfirmTap: true,
                },
              },
            ],
          })}
        />,
      );
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      category: "interaction",
      urgency: "critical",
      allowWhenFocused: false,
      conversationId: 10,
    });

    // 3. Background conversation 20 flips awaitingInteraction=true -> notifies even if window is focused on conv 10, and bumps badge to 1.
    await act(async () => {
      root.render(
        <Harness
          activeConversationId={10}
          view={makeView({
            convList: {
              catalog: {
                byId: {
                  "10": makeRow({ conversationId: 10, title: "你看看pse上" }),
                  "20": makeRow({
                    conversationId: 20,
                    title: "montree-chat",
                    running: true,
                    awaitingInteraction: true,
                    updatedAt: 2000,
                  }),
                },
              },
            } as unknown as UseStudioNotificationsOptions["view"]["convList"],
          })}
        />,
      );
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toMatchObject({
      category: "interaction",
      allowWhenFocused: true,
      conversationId: 20,
      action: { kind: "open_conversation", conversationId: 20 },
    });
    expect(setBadge).toHaveBeenLastCalledWith(1);
    expect(document.title).toContain("(1 待确认)");

    // 4. Background conversation 20 finishes its turn with error -> notifies with task_done.
    await act(async () => {
      root.render(
        <Harness
          activeConversationId={10}
          view={makeView({
            convList: {
              catalog: {
                byId: {
                  "10": makeRow({ conversationId: 10, title: "你看看pse上" }),
                  "20": makeRow({
                    conversationId: 20,
                    title: "montree-chat",
                    running: false,
                    awaitingInteraction: false,
                    lastTurnStatus: "error",
                    lastMessageAt: 3000,
                    updatedAt: 3000,
                  }),
                },
              },
            } as unknown as UseStudioNotificationsOptions["view"]["convList"],
          })}
        />,
      );
    });
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2]?.[0]).toMatchObject({
      category: "task_done",
      conversationId: 20,
      title: "Codex · 任务失败",
    });

    // 5. Execution plan proposed + agent auth expired + browser human takeover.
    await act(async () => {
      root.render(
        <Harness
          activeConversationId={10}
          view={makeView({
            convView: {
              contentReady: true,
              meta: { planProposed: "1. 重启服务\n2. 验证健康检查" },
            } as unknown as UseStudioNotificationsOptions["view"]["convView"],
            studioCatalog: {
              agents: [
                { id: "codex", name: "codex", title: "Codex", connectionStatus: "awaiting_auth" },
              ],
            } as unknown as UseStudioNotificationsOptions["view"]["studioCatalog"],
          })}
        />,
      );
    });
    expect(send.mock.calls.map((c) => c[0].title)).toEqual(
      expect.arrayContaining(["Codex · 执行计划待批准", "Codex · 需要重新登录"]),
    );

    await act(async () => {
      browserListener?.({
        available: true,
        mode: "electron",
        activeTabId: "btab-9",
        tabs: [
          {
            tabId: "btab-9",
            url: "https://example.com/login",
            title: "Login",
            loading: false,
            canGoBack: false,
            canGoForward: false,
            active: true,
            poppedOut: false,
            viewportPreset: "desktop",
            consoleErrorCount: 0,
            networkErrorCount: 0,
            agentControlled: false,
            agentActionLabel: null,
            ownerConversationId: 20,
            ownerCwd: "/repo/montree-chat",
          },
        ],
        pausedForHuman: true,
        pauseReason: "请完成 2FA 验证",
        pauseTabId: "btab-9",
        pauseConversationId: 20,
      });
    });
    const lastCall = send.mock.calls[send.mock.calls.length - 1]?.[0];
    expect(lastCall).toMatchObject({
      category: "browser_human",
      urgency: "critical",
      allowWhenFocused: true,
      action: {
        kind: "open_browser",
        conversationId: 20,
        tabId: "btab-9",
        cwd: "/repo/montree-chat",
      },
    });

    // 6. Disabling notifications immediately clears OS badge count to 0.
    await act(async () => {
      useNotificationStore.getState().setPref("enabled", false);
    });
    expect(setBadge).toHaveBeenLastCalledWith(0);

    await act(async () => root.unmount());
    host.remove();
  });
});
