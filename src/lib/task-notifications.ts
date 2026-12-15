import type { Message } from "@/lib/message-types";

export type TaskCompletionStatus = NonNullable<Message["turnStatus"]>;

export interface TaskCompletionNotification {
  conversationId: number | null;
  turnId: string;
  status: TaskCompletionStatus;
  title: string;
  body: string;
}

const STATUS_LABEL: Record<TaskCompletionStatus, string> = {
  done: "任务完成",
  error: "任务失败",
  cancelled: "任务已停止",
  interrupted: "任务中断",
};

function summarize(text: string | null | undefined, status: TaskCompletionStatus): string {
  const fallback =
    status === "interrupted"
      ? "本轮因后台进程重启中断，已保留进度。"
      : status === "cancelled"
        ? "本轮已停止。"
        : status === "error"
          ? "本轮执行失败。"
          : "";
  const clean = (text || fallback)
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*_`~#>]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > 140 ? `${clean.slice(0, 137)}…` : clean;
}

/**
 * Build the native desktop notification for a settled assistant turn.
 * Returns null when the message has no terminal status (still streaming).
 */
export function buildTaskCompletionNotification(input: {
  conversationId: number | null;
  conversationTitle?: string | null;
  agentName?: string | null;
  message: Message;
}): TaskCompletionNotification | null {
  const status = input.message.turnStatus;
  if (!status) return null;
  const conversation =
    input.conversationTitle?.trim() ||
    (input.conversationId != null ? `会话 #${input.conversationId}` : "当前会话");
  const agent = input.agentName?.trim() || "Agent";
  const summary = summarize(
    status === "error"
      ? input.message.errorMessage || input.message.content
      : input.message.content,
    status,
  );
  return {
    conversationId: input.conversationId,
    turnId: input.message.turnId ?? input.message.id,
    status,
    title: `${agent} · ${STATUS_LABEL[status]}`,
    body: summary ? `${conversation}\n${summary}` : conversation,
  };
}
