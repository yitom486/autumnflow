import { describe, expect, it } from "vitest";
import { buildTaskCompletionNotification } from "@/lib/task-notifications";
import type { Message } from "@/lib/message-types";

function assistant(overrides: Partial<Message>): Message {
  return {
    id: "turn-1",
    role: "assistant",
    content: "",
    timestamp: "12:00",
    turnId: "turn-1",
    ...overrides,
  };
}

describe("task completion notifications", () => {
  it("builds a done notification with agent, conversation and summary", () => {
    const payload = buildTaskCompletionNotification({
      conversationId: 51,
      conversationTitle: "分析当前模型特点",
      agentName: "OpenCode",
      message: assistant({ turnStatus: "done", content: "**完成**：已经提交并推送。" }),
    });
    expect(payload?.title).toBe("OpenCode · 任务完成");
    expect(payload?.body).toContain("分析当前模型特点");
    expect(payload?.body).toContain("完成");
    expect(payload?.turnId).toBe("turn-1");
    expect(payload?.conversationId).toBe(51);
  });

  it("uses the error message for failed turns", () => {
    const payload = buildTaskCompletionNotification({
      conversationId: 7,
      agentName: "Codex",
      message: assistant({
        turnStatus: "error",
        errorMessage: "请求超时 (300s 无活动): session/prompt",
      }),
    });
    expect(payload?.title).toBe("Codex · 任务失败");
    expect(payload?.body).toContain("请求超时");
    expect(payload?.body).toContain("会话 #7");
  });

  it("falls back to a clear body for interrupted turns without text", () => {
    const payload = buildTaskCompletionNotification({
      conversationId: null,
      message: assistant({ turnStatus: "interrupted" }),
    });
    expect(payload?.title).toContain("任务中断");
    expect(payload?.body).toContain("本轮因后台进程重启中断");
    expect(payload?.body).toContain("当前会话");
  });

  it("returns null while the turn has no terminal status", () => {
    expect(
      buildTaskCompletionNotification({
        conversationId: 1,
        message: assistant({ content: "still streaming" }),
      }),
    ).toBeNull();
  });
});
