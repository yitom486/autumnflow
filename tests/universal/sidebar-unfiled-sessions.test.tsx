import { beforeAll, describe, expect, it, vi } from "vitest";
import React, { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { Sidebar, type SessionItem } from "@/components/universal/Sidebar";
import { isPosixEnvironment } from "@/stores/useStudioStore";

describe("Sidebar workspace grouping", () => {
  beforeAll(() => {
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

  it("renders sessions without a cwd in the unfiled bucket, not in the current project", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    const projectPath = isPosixEnvironment()
      ? "/work/new-project"
      : "C:\\work\\new-project";

    const sessions: SessionItem[] = [
      {
        sessionId: "ses-current",
        title: "正常会话",
        cwd: projectPath,
        updatedAt: "2025-01-01T00:00:00Z",
      },
      {
        sessionId: "ses-orphan",
        title: "孤儿会话",
        cwd: undefined,
        updatedAt: "2026-01-01T00:00:00Z",
      },
      { sessionId: "a", title: "早期会话", cwd: projectPath.replace("new-project", "alpha"), updatedAt: "2026-02-01T00:00:00Z" },
      { sessionId: "z1", title: "旧会话", cwd: projectPath.replace("new-project", "zeta"), updatedAt: "2025-02-01T00:00:00Z" },
      { sessionId: "z2", title: "最近会话", cwd: projectPath.replace("new-project", "zeta"), updatedAt: "2026-03-01T00:00:00Z" },
    ];

    await act(async () => {
      root.render(
        h(Sidebar, {
          agents: [],
          activeAgentId: "codex",
          onSelectAgent: vi.fn(),
          onConnectAgent: vi.fn(),
          connectingId: null,
          authOk: {},
          sessions,
          sessionsLoading: false,
          activeSessionId: null,
          onRefreshSessions: vi.fn(),
          onNewSession: vi.fn(),
          onOpenSession: vi.fn(),
          onForkSession: vi.fn(),
          onDeleteSession: vi.fn(),
          supportsFork: false,
          supportsList: true,
          onOpenProviders: vi.fn(),
          supportsProviders: false,
          onManageCustom: vi.fn(),
          currentWorkspace: projectPath,
        }),
      );
    });

    const rows = Array.from(container.querySelectorAll('[role="treeitem"]')).map(
      (element) => element.textContent ?? "",
    );
    const projectIndex = rows.findIndex((text) => text.includes("new-project"));
    const currentIndex = rows.findIndex((text) => text.includes("正常会话"));
    const unfiledIndex = rows.findIndex((text) => text.includes("未归档"));
    const orphanIndex = rows.findIndex((text) => text.includes("孤儿会话"));

    expect(projectIndex).toBeGreaterThanOrEqual(0);
    expect(currentIndex).toBeGreaterThan(projectIndex);
    const recent = rows.findIndex((text) => text.includes("最近会话"));
    const old = rows.findIndex((text) => text.includes("旧会话"));
    const earlier = rows.findIndex((text) => text.includes("早期会话"));
    // Projects sort by real latest activity without jumping `currentWorkspace` to the top;
    // unfiled ("未归档") always stays at the bottom.
    expect(recent).toBeLessThan(old);
    expect(old).toBeLessThan(earlier);
    expect(earlier).toBeLessThan(projectIndex);
    expect(unfiledIndex).toBeGreaterThan(currentIndex);
    expect(orphanIndex).toBeGreaterThan(unfiledIndex);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("keeps projects and sessions stable on click/metadata refresh, and promotes only when lastMessageAt advances", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    const isPosix = isPosixEnvironment();
    const curPath = isPosix ? "/work/current" : "C:\\work\\current";
    const alphaPath = isPosix ? "/work/alpha" : "C:\\work\\alpha";
    const betaPath = isPosix ? "/work/beta" : "C:\\work\\beta";

    const renderSidebar = async (sessions: SessionItem[], currentWorkspace = curPath) => {
      await act(async () => {
        root.render(
          h(Sidebar, {
            agents: [],
            activeAgentId: "codex",
            onSelectAgent: vi.fn(),
            onConnectAgent: vi.fn(),
            connectingId: null,
            authOk: {},
            sessions,
            sessionsLoading: false,
            activeSessionId: null,
            onRefreshSessions: vi.fn(),
            onNewSession: vi.fn(),
            onOpenSession: vi.fn(),
            onForkSession: vi.fn(),
            onDeleteSession: vi.fn(),
            supportsFork: false,
            supportsList: true,
            onOpenProviders: vi.fn(),
            supportsProviders: false,
            onManageCustom: vi.fn(),
            currentWorkspace,
          }),
        );
      });
    };

    try {
      const initial: SessionItem[] = [
        {
          conversationId: 1,
          sessionId: "1",
          title: "老任务 A",
          cwd: alphaPath,
          createdAt: "2026-01-01T10:00:00Z",
          updatedAt: "2026-01-01T10:05:00Z",
          lastMessageAt: "2026-01-01T10:00:00Z",
        },
        {
          conversationId: 2,
          sessionId: "2",
          title: "新任务 B",
          cwd: alphaPath,
          createdAt: "2026-01-01T12:00:00Z",
          updatedAt: "2026-01-01T12:00:00Z",
          lastMessageAt: "2026-01-01T12:00:00Z",
        },
        {
          conversationId: 3,
          sessionId: "3",
          title: "Beta 老任务",
          cwd: betaPath,
          createdAt: "2026-01-01T11:00:00Z",
          updatedAt: "2026-01-01T11:00:00Z",
          lastMessageAt: "2026-01-01T11:00:00Z",
        },
      ];

      await renderSidebar(initial);

      const getOrder = () =>
        Array.from(container.querySelectorAll('[role="treeitem"]')).map(
          (element) => element.textContent ?? "",
        );

      const rowsBefore = getOrder();
      expect(rowsBefore.findIndex((t) => t.includes("新任务 B"))).toBeLessThan(
        rowsBefore.findIndex((t) => t.includes("老任务 A")),
      );
      expect(rowsBefore.findIndex((t) => t.includes("alpha"))).toBeLessThan(
        rowsBefore.findIndex((t) => t.includes("beta")),
      );

      // Clicking a session in beta switches currentWorkspace to beta and refreshes updatedAt:
      // neither beta nor the clicked older session should jump to the top.
      await renderSidebar(
        [
          {
            ...initial[0],
            updatedAt: "2026-01-01T15:00:00Z",
            running: true,
          },
          initial[1],
          {
            ...initial[2],
            updatedAt: "2026-01-01T16:00:00Z",
            running: true,
          },
        ],
        betaPath,
      );

      const rowsAfterClick = getOrder();
      expect(rowsAfterClick.findIndex((t) => t.includes("新任务 B"))).toBeLessThan(
        rowsAfterClick.findIndex((t) => t.includes("老任务 A")),
      );
      expect(rowsAfterClick.findIndex((t) => t.includes("alpha"))).toBeLessThan(
        rowsAfterClick.findIndex((t) => t.includes("beta")),
      );

      // Sending a real new message in 老任务 A updates lastMessageAt -> promotes it above 新任务 B.
      await renderSidebar(
        [
          {
            ...initial[0],
            lastMessageAt: "2026-01-01T17:00:00Z",
            updatedAt: "2026-01-01T17:00:00Z",
          },
          initial[1],
          initial[2],
        ],
        betaPath,
      );

      const rowsAfterMessage = getOrder();
      expect(rowsAfterMessage.findIndex((t) => t.includes("老任务 A"))).toBeLessThan(
        rowsAfterMessage.findIndex((t) => t.includes("新任务 B")),
      );
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});
