import { beforeAll, describe, expect, it, vi } from "vitest";
import React, { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { Sidebar, type SessionItem } from "@/components/universal/Sidebar";
import { isPosixEnvironment } from "@/stores/useStudioStore";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
        updatedAt: new Date().toISOString(),
      },
      {
        sessionId: "ses-orphan",
        title: "孤儿会话",
        cwd: undefined,
        updatedAt: new Date().toISOString(),
      },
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
    expect(unfiledIndex).toBeGreaterThan(currentIndex);
    expect(orphanIndex).toBeGreaterThan(unfiledIndex);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});
