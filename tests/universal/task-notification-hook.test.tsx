import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTaskCompletionNotification } from "@/hooks/useTaskCompletionNotification";
import type { Message } from "@/lib/message-types";

const settled: Message = {
  id: "turn-turn-1",
  role: "assistant",
  content: "**完成**：已经推送。",
  timestamp: "12:00",
  turnId: "turn-1",
  turnStatus: "done",
};

function Harness(props: {
  isRunning: boolean;
  liveTurnId: string | null;
  messages: Message[];
}) {
  useTaskCompletionNotification({
    conversationId: 51,
    conversationTitle: "分析当前模型特点",
    agentName: "OpenCode",
    ...props,
  });
  return null;
}

type TaskDonePayload = {
  conversationId?: number | null;
  turnId?: string;
  title: string;
  body: string;
};

describe("useTaskCompletionNotification", () => {
  const taskDone = vi.fn(async (_payload: TaskDonePayload) => true);

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    taskDone.mockClear();
    window.autumnflow = {
      platform: "linux",
      versions: {},
      notifications: { taskDone },
    };
  });

  afterEach(() => {
    delete window.autumnflow;
    vi.unstubAllGlobals();
  });

  it("notifies once after the live turn settles and skips the next render", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<Harness isRunning={true} liveTurnId="turn-1" messages={[]} />);
    });
    expect(taskDone).not.toHaveBeenCalled();

    await act(async () => {
      root.render(<Harness isRunning={false} liveTurnId="turn-1" messages={[settled]} />);
    });
    expect(taskDone).toHaveBeenCalledTimes(1);
    const payload = taskDone.mock.calls[0]?.[0];
    expect(payload).toMatchObject({
      conversationId: 51,
      turnId: "turn-1",
      status: "done",
      title: "OpenCode · 任务完成",
    });
    expect(payload?.body).toContain("分析当前模型特点");

    await act(async () => {
      root.render(<Harness isRunning={false} liveTurnId="turn-1" messages={[settled]} />);
    });
    expect(taskDone).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
    host.remove();
  });
});
