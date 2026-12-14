// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import {
  BackgroundTasksBar,
  type BackgroundTasksBarProps,
} from "../../src/components/universal/BackgroundTasksBar";
import type { BackgroundTaskItem } from "../../shared/durable-types";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeTask(overrides: Partial<BackgroundTaskItem> = {}): BackgroundTaskItem {
  const now = Date.now();
  return {
    id: "terminal:term_1",
    kind: "terminal",
    title: "gh-ci watch 49224317676",
    command: "gh-ci watch 49224317676",
    status: "running",
    startedAt: now - 5000,
    updatedAt: now,
    completedAt: null,
    exitCode: null,
    signal: null,
    summary: null,
    preview: null,
    notifyOnExit: false,
    canStop: true,
    terminalId: "term_1",
    childConversationId: null,
    ...overrides,
  };
}

async function renderBar(props: Partial<BackgroundTasksBarProps> = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const onToggleNotify = vi.fn();
  const onStopTask = vi.fn();
  const onDismissTask = vi.fn();
  const onSendResultToAgent = vi.fn();
  const onInspectTerminal = vi.fn().mockResolvedValue({ output: "CI running...\nAll checks green" });
  const merged: BackgroundTasksBarProps = {
    tasks: [],
    onToggleNotify,
    onStopTask,
    onDismissTask,
    onSendResultToAgent,
    onInspectTerminal,
    ...props,
  };
  await act(async () => {
    root.render(React.createElement(BackgroundTasksBar, merged));
  });
  return {
    host,
    root,
    onToggleNotify,
    onStopTask,
    onDismissTask,
    onSendResultToAgent,
    onInspectTerminal,
  };
}

describe("BackgroundTasksBar", () => {
  it("renders nothing when there are no background tasks", async () => {
    const view = await renderBar({ tasks: [] });
    try {
      expect(view.host.querySelector('[data-testid="background-tasks-bar"]')).toBeNull();
    } finally {
      await act(async () => view.root.unmount());
      view.host.remove();
    }
  });

  it("shows running task count, expands details, toggles auto-wakeup, inspects terminal logs, and stops tasks", async () => {
    const tasks = [
      makeTask({ id: "terminal:term_1", title: "bun test", notifyOnExit: false }),
      makeTask({
        id: "subagent:worker-1",
        kind: "subagent",
        title: "代码审计子代理",
        command: null,
        canStop: false,
        terminalId: null,
        notifyOnExit: true,
      }),
    ];
    const view = await renderBar({ tasks });
    try {
      expect(view.host.textContent).toContain("2 个后台任务运行中");
      expect(view.host.textContent).toContain("自动唤醒 1");

      const toggleBtn = view.host.querySelector('button[aria-expanded="false"]') as HTMLButtonElement;
      expect(toggleBtn).toBeTruthy();
      await act(async () => toggleBtn.click());

      // Toggle auto-wakeup on terminal task
      const wakeupBtn = Array.from(view.host.querySelectorAll("button")).find(
        (b) => (b.textContent || "").trim() === "完成后唤醒",
      );
      expect(wakeupBtn).toBeTruthy();
      await act(async () => wakeupBtn!.click());
      expect(view.onToggleNotify).toHaveBeenCalledWith("terminal:term_1", true);

      // Inspect terminal output
      const logBtn = Array.from(view.host.querySelectorAll("button")).find(
        (b) => (b.textContent || "").trim() === "输出",
      );
      expect(logBtn).toBeTruthy();
      await act(async () => logBtn!.click());
      expect(view.onInspectTerminal).toHaveBeenCalledWith("term_1");
      expect(view.host.textContent).toContain("All checks green");

      // Stop terminal task
      const stopBtn = view.host.querySelector(
        'button[aria-label="终止后台任务: bun test"]',
      ) as HTMLButtonElement;
      expect(stopBtn).toBeTruthy();
      await act(async () => stopBtn.click());
      expect(view.onStopTask).toHaveBeenCalledWith("terminal:term_1");
    } finally {
      await act(async () => view.root.unmount());
      view.host.remove();
    }
  });

  it("allows reporting finished task results to Agent and clearing finished tasks", async () => {
    const doneTask = makeTask({
      id: "terminal:term_done",
      status: "completed",
      exitCode: 0,
      completedAt: Date.now(),
      canStop: false,
      summary: "命令执行完成 (exit 0)",
      preview: "build ok",
    });
    const view = await renderBar({ tasks: [doneTask] });
    try {
      expect(view.host.textContent).toContain("1 个后台任务已完成");

      const toggleBtn = view.host.querySelector('button[aria-expanded="false"]') as HTMLButtonElement;
      await act(async () => toggleBtn.click());

      const sendBtn = Array.from(view.host.querySelectorAll("button")).find(
        (b) => (b.textContent || "").trim() === "汇报给 Agent",
      );
      expect(sendBtn).toBeTruthy();
      await act(async () => sendBtn!.click());
      expect(view.onSendResultToAgent).toHaveBeenCalledWith(doneTask);

      const clearBtn = Array.from(view.host.querySelectorAll("button")).find(
        (b) => (b.textContent || "").trim() === "清空",
      );
      expect(clearBtn).toBeTruthy();
      await act(async () => clearBtn!.click());
      expect(view.onDismissTask).toHaveBeenCalledWith("*");
    } finally {
      await act(async () => view.root.unmount());
      view.host.remove();
    }
  });

  it("displays interrupted background tasks after reboot with a one-click resume action", async () => {
    const interruptedTask = makeTask({
      id: "terminal:term_crash",
      status: "interrupted",
      completedAt: Date.now(),
      canStop: false,
      summary: "因宿主进程重启或关机中断",
    });
    const view = await renderBar({ tasks: [interruptedTask] });
    try {
      expect(view.host.textContent).toContain("1 个后台任务因重启中断");

      const toggleBtn = view.host.querySelector('button[aria-expanded="false"]') as HTMLButtonElement;
      await act(async () => toggleBtn.click());

      expect(view.host.textContent).toContain("已中断");
      const resumeBtn = Array.from(view.host.querySelectorAll("button")).find(
        (b) => (b.textContent || "").trim() === "继续执行",
      );
      expect(resumeBtn).toBeTruthy();
      await act(async () => resumeBtn!.click());
      expect(view.onSendResultToAgent).toHaveBeenCalledWith(interruptedTask);
    } finally {
      await act(async () => view.root.unmount());
      view.host.remove();
    }
  });
});
