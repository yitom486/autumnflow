import type { Message } from "@/lib/message-types";
import type { PendingElicitation, PendingPermission } from "@/lib/universal-api";
import type { BackgroundTaskItem, TurnTerminalStatus } from "../../shared/durable-types";
import type { DesktopNotificationRequest } from "../../shared/notifications";
import { analyzePermissionOpsRisk } from "../../shared/ops-risk";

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

const BG_TASK_STATUS_LABEL: Record<"completed" | "failed" | "interrupted", string> = {
  completed: "已完成",
  failed: "执行失败",
  interrupted: "已中断",
};

function summarize(text: string | null | undefined, fallback = "", maxLen = 140): string {
  const clean = (text || fallback)
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*_`~#>]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 3)}…` : clean;
}

function summarizeStatus(text: string | null | undefined, status: TaskCompletionStatus): string {
  const fallback =
    status === "interrupted"
      ? "本轮因后台进程重启中断，已保留进度。"
      : status === "cancelled"
        ? "本轮已停止。"
        : status === "error"
          ? "本轮执行失败。"
          : "";
  return summarize(text, fallback);
}

function conversationLabel(
  conversationTitle: string | null | undefined,
  conversationId: number | null | undefined,
): string {
  return (
    conversationTitle?.trim() ||
    (conversationId != null ? `会话 #${conversationId}` : "当前会话")
  );
}

function agentLabel(agentName: string | null | undefined): string {
  return agentName?.trim() || "Agent";
}

function openConversationAction(
  conversationId: number | null | undefined,
): DesktopNotificationRequest["action"] {
  return conversationId != null
    ? { kind: "open_conversation", conversationId }
    : { kind: "focus" };
}

function simpleHash(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i += 1) {
    h = ((h << 5) + h + text.charCodeAt(i)) >>> 0;
  }
  return h.toString(36);
}

function extractFirstQuestionPrompt(
  permission: PendingPermission,
  tool: Record<string, unknown> | null,
): string | null {
  const rawInput =
    tool?.rawInput && typeof tool.rawInput === "object" && !Array.isArray(tool.rawInput)
      ? (tool.rawInput as Record<string, unknown>)
      : null;
  const rawList =
    Array.isArray(permission.questions) && permission.questions.length > 0
      ? permission.questions
      : Array.isArray(rawInput?.questions) && rawInput.questions.length > 0
        ? rawInput.questions
        : null;
  if (!rawList) return null;
  for (const item of rawList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const prompt =
      (typeof rec.question === "string" && rec.question.trim()) ||
      (typeof rec.prompt === "string" && rec.prompt.trim()) ||
      (typeof rec.title === "string" && rec.title.trim()) ||
      "";
    if (prompt) return prompt;
  }
  return null;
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
  const conversation = conversationLabel(input.conversationTitle, input.conversationId);
  const agent = agentLabel(input.agentName);
  const summary = summarizeStatus(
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

/**
 * Build a notification for a newly arrived permission card, high-risk ops
 * confirmation, or multi-choice / structured question card.
 */
export function buildPermissionNotification(input: {
  conversationId: number | null;
  conversationTitle?: string | null;
  agentName?: string | null;
  permission: PendingPermission;
}): DesktopNotificationRequest {
  const { permission } = input;
  const conversation = conversationLabel(input.conversationTitle, input.conversationId);
  const agent = agentLabel(input.agentName);
  const tool =
    permission.toolCall && typeof permission.toolCall === "object" && !Array.isArray(permission.toolCall)
      ? (permission.toolCall as Record<string, unknown>)
      : null;
  const toolTitle =
    (typeof tool?.title === "string" && tool.title.trim()) ||
    (typeof tool?.name === "string" && tool.name.trim()) ||
    (typeof tool?.toolCallId === "string" && tool.toolCallId.trim()) ||
    permission.permissionId;
  const firstQuestion = extractFirstQuestionPrompt(permission, tool);
  const isQuestion = permission.kind === "question" || Boolean(firstQuestion);
  const opsRisk =
    permission.opsRisk ??
    analyzePermissionOpsRisk({
      title: toolTitle,
      kind: typeof tool?.kind === "string" ? tool.kind : null,
      requestKind: isQuestion ? "question" : "permission",
      rawInput: tool?.rawInput ?? tool,
      locations: Array.isArray(tool?.locations) ? tool.locations : null,
      securityWarning: permission.securityWarning ?? null,
    });

  const isHighRisk = opsRisk?.level === "high";
  const hasSecurityWarning = Boolean(
    permission.securityWarning?.title || permission.securityWarning?.message,
  );

  let title: string;
  let detail: string;
  let urgency: DesktopNotificationRequest["urgency"] = "normal";

  if (isHighRisk && opsRisk) {
    title = `⚠️ 高危授权 · ${agent}`;
    urgency = "critical";
    const hostSuffix = opsRisk.targetHost ? ` (${opsRisk.targetHost})` : "";
    detail = summarize(`${opsRisk.actionLabel}${hostSuffix}：${toolTitle}`);
  } else if (hasSecurityWarning) {
    title = `⚠️ 安全授权 · ${agent}`;
    urgency = "critical";
    detail = summarize(
      permission.securityWarning?.title || permission.securityWarning?.message || toolTitle,
    );
  } else if (isQuestion) {
    title = `${agent} · 等待你的选择`;
    detail = summarize(firstQuestion || toolTitle, "有新的提问需要你选择后继续。");
  } else {
    title = `${agent} · 需要授权确认`;
    detail = summarize(toolTitle, "智能体请求执行工具，等待你的批准。");
  }

  return {
    category: "interaction",
    dedupeKey: `perm:${input.conversationId ?? "draft"}:${permission.permissionId}`,
    title,
    body: `${conversation}\n${detail}`,
    urgency,
    flashFrame: true,
    conversationId: input.conversationId,
    action: openConversationAction(input.conversationId),
  };
}

/**
 * Build a notification for an ACP Elicitation form / URL auth request.
 */
export function buildElicitationNotification(input: {
  conversationId: number | null;
  conversationTitle?: string | null;
  agentName?: string | null;
  elicitation: PendingElicitation;
}): DesktopNotificationRequest {
  const { elicitation } = input;
  const conversation = conversationLabel(input.conversationTitle, input.conversationId);
  const agent = agentLabel(input.agentName);
  const isUrlMode =
    elicitation.schema &&
    typeof elicitation.schema === "object" &&
    "mode" in elicitation.schema &&
    elicitation.schema.mode === "url";
  const detail = summarize(
    elicitation.message,
    isUrlMode ? "需要你在外部页面完成验证后继续。" : "需要你填写表单信息后继续。",
  );

  return {
    category: "interaction",
    dedupeKey: `elic:${input.conversationId ?? "draft"}:${elicitation.elicitationId}`,
    title: isUrlMode ? `${agent} · 需要完成验证` : `${agent} · 需要你填写信息`,
    body: `${conversation}\n${detail}`,
    urgency: "normal",
    flashFrame: true,
    conversationId: input.conversationId,
    action: openConversationAction(input.conversationId),
  };
}

/**
 * Build a notification when a non-active (background) conversation transitions
 * into `awaitingInteraction: true` in the global ConversationCatalog.
 */
export function buildBackgroundInteractionNotification(input: {
  conversationId: number;
  conversationTitle?: string | null;
  agentName?: string | null;
  stamp: number;
}): DesktopNotificationRequest {
  const conversation = conversationLabel(input.conversationTitle, input.conversationId);
  const agent = agentLabel(input.agentName);
  return {
    category: "interaction",
    dedupeKey: `bg-interact:${input.conversationId}:${input.stamp}`,
    title: `${agent} · 等待你的确认`,
    body: `${conversation}\n后台会话有待处理的权限审批或提问，点击立即查看。`,
    urgency: "normal",
    flashFrame: true,
    conversationId: input.conversationId,
    action: { kind: "open_conversation", conversationId: input.conversationId },
  };
}

/**
 * Build a notification when a non-active (background) conversation finishes
 * running in the global ConversationCatalog.
 */
export function buildBackgroundTurnNotification(input: {
  conversationId: number;
  conversationTitle?: string | null;
  agentName?: string | null;
  status: TurnTerminalStatus | null | undefined;
  stamp: number;
}): DesktopNotificationRequest | null {
  const status: TurnTerminalStatus = input.status ?? "done";
  if (status === "cancelled") return null;
  const conversation = conversationLabel(input.conversationTitle, input.conversationId);
  const agent = agentLabel(input.agentName);
  const fallbackBody =
    status === "error"
      ? "后台会话本轮执行失败，点击查看详情。"
      : status === "interrupted"
        ? "后台会话因进程中断暂停，点击查看或继续。"
        : "后台会话本轮已完成，点击查看结果。";
  return {
    category: "task_done",
    dedupeKey: `bg-turn:${input.conversationId}:${status}:${input.stamp}`,
    title: `${agent} · ${STATUS_LABEL[status]}`,
    body: `${conversation}\n${fallbackBody}`,
    urgency: status === "error" ? "normal" : "low",
    flashFrame: status === "error" || status === "interrupted",
    conversationId: input.conversationId,
    action: { kind: "open_conversation", conversationId: input.conversationId },
  };
}

/**
 * Build a notification when an agent proposes an execution plan awaiting approval.
 */
export function buildPlanProposedNotification(input: {
  conversationId: number | null;
  conversationTitle?: string | null;
  agentName?: string | null;
  planMarkdown: string;
}): DesktopNotificationRequest {
  const conversation = conversationLabel(input.conversationTitle, input.conversationId);
  const agent = agentLabel(input.agentName);
  const preview = summarize(input.planMarkdown, "执行计划已生成，等待你批准后继续执行。");
  return {
    category: "interaction",
    dedupeKey: `plan:${input.conversationId ?? "draft"}:${simpleHash(input.planMarkdown)}`,
    title: `${agent} · 执行计划待批准`,
    body: `${conversation}\n${preview}`,
    urgency: "normal",
    flashFrame: true,
    conversationId: input.conversationId,
    action: openConversationAction(input.conversationId),
  };
}

/**
 * Build a notification when built-in browser automation pauses for human login/2FA/CAPTCHA.
 */
export function buildBrowserHumanNotification(input: {
  tabId: string;
  conversationId: number | null;
  conversationTitle?: string | null;
  cwd?: string | null;
  reason?: string | null;
}): DesktopNotificationRequest {
  const conversation =
    input.conversationTitle?.trim() ||
    (input.conversationId != null ? `会话 #${input.conversationId}` : null);
  const detail = summarize(input.reason, "请直接在内置浏览器中完成登录、验证或确认操作。");
  return {
    category: "browser_human",
    dedupeKey: `browser-human:${input.tabId}:${detail}`,
    title: "内置浏览器 · 需要人工接管",
    body: conversation ? `${conversation}\n${detail}` : detail,
    urgency: "critical",
    flashFrame: true,
    conversationId: input.conversationId,
    action: {
      kind: "open_browser",
      conversationId: input.conversationId,
      tabId: input.tabId,
      cwd: input.cwd ?? null,
    },
  };
}

/**
 * Build a notification when a background terminal or subagent task finishes/fails/interrupts.
 */
export function buildBackgroundTaskNotification(input: {
  conversationId: number | null;
  conversationTitle?: string | null;
  task: BackgroundTaskItem;
}): DesktopNotificationRequest | null {
  const { task } = input;
  if (task.status !== "completed" && task.status !== "failed" && task.status !== "interrupted") {
    return null;
  }
  const conversation = conversationLabel(input.conversationTitle, input.conversationId);
  const exitSuffix =
    typeof task.exitCode === "number" && task.exitCode !== 0 ? ` (exit ${task.exitCode})` : "";
  const detail = summarize(
    `${task.title}${exitSuffix}${task.summary ? ` · ${task.summary}` : ""}`,
  );
  return {
    category: "background_task",
    dedupeKey: `bg-task:${input.conversationId ?? "draft"}:${task.id}:${task.status}:${task.completedAt ?? task.updatedAt}`,
    title: `后台任务 · ${BG_TASK_STATUS_LABEL[task.status]}`,
    body: `${conversation}\n${detail}`,
    urgency: task.status === "failed" || task.status === "interrupted" ? "normal" : "low",
    flashFrame: task.status === "failed" || task.status === "interrupted",
    conversationId: input.conversationId,
    action: openConversationAction(input.conversationId),
  };
}

/**
 * Build a notification when an agent runtime requires re-authentication (`awaiting_auth`).
 */
export function buildAuthRequiredNotification(input: {
  agentId: string;
  agentName?: string | null;
}): DesktopNotificationRequest {
  const agent = agentLabel(input.agentName ?? input.agentId);
  return {
    category: "auth_required",
    dedupeKey: `auth:${input.agentId}`,
    title: `${agent} · 需要重新登录`,
    body: "认证已过期或需要完成登录验证，点击打开认证面板。",
    urgency: "normal",
    flashFrame: true,
    conversationId: null,
    action: { kind: "open_auth", agentId: input.agentId },
  };
}
