import { describe, expect, it } from "vitest";
import {
  buildAuthRequiredNotification,
  buildBackgroundInteractionNotification,
  buildBackgroundTaskNotification,
  buildBackgroundTurnNotification,
  buildBrowserHumanNotification,
  buildElicitationNotification,
  buildPermissionNotification,
  buildPlanProposedNotification,
  buildTaskCompletionNotification,
} from "@/lib/task-notifications";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  evaluateNotificationDelivery,
  parseDesktopNotificationRequest,
  sanitizeNotificationPreferences,
} from "../../shared/notifications";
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

  it("builds critical high-risk ops, question, elicitation, plan, browser-human, background-task, and auth notifications", () => {
    const highRisk = buildPermissionNotification({
      conversationId: 12,
      conversationTitle: "你看看pse上",
      agentName: "Codex",
      permission: {
        permissionId: "perm-ops-1",
        agentId: "codex",
        sessionId: "s-1",
        toolCall: {
          title: "ssh pse 'systemctl restart sip-gateway'",
          kind: "execute",
        },
        options: [],
        opsRisk: {
          level: "high",
          actionLabel: "远程服务变更 / 重启",
          targetHost: "pse",
          impactScope: "远端主机 pse 运行中服务",
          rollbackHint: "异常时回切",
          matchedSignals: ["systemctl restart"],
          requiresConfirmTap: true,
        },
      },
    });
    expect(highRisk.category).toBe("interaction");
    expect(highRisk.urgency).toBe("critical");
    expect(highRisk.title).toContain("高危授权");
    expect(highRisk.body).toContain("你看看pse上");
    expect(highRisk.body).toContain("pse");
    expect(highRisk.action).toEqual({ kind: "open_conversation", conversationId: 12 });

    const question = buildPermissionNotification({
      conversationId: 15,
      conversationTitle: "架构选型",
      agentName: "Claude",
      permission: {
        permissionId: "perm-q-1",
        agentId: "claude",
        sessionId: "s-2",
        kind: "question",
        toolCall: { title: "AskUserQuestion" },
        options: [],
        questions: [{ question: "你更希望使用 SQLite 还是 Postgres？", options: ["SQLite", "Postgres"] }],
      },
    });
    expect(question.title).toBe("Claude · 等待你的选择");
    expect(question.body).toContain("SQLite 还是 Postgres");

    const elic = buildElicitationNotification({
      conversationId: 16,
      conversationTitle: "登录验证",
      agentName: "OpenCode",
      elicitation: {
        elicitationId: "el-1",
        agentId: "opencode",
        sessionId: "s-3",
        message: "请输入 API Endpoint",
        schema: {
          sessionId: "s-3",
          mode: "form",
          message: "请输入 API Endpoint",
          requestedSchema: { type: "object", properties: {} },
        },
      },
    });
    expect(elic.title).toBe("OpenCode · 需要你填写信息");
    expect(elic.body).toContain("请输入 API Endpoint");

    const bgInteract = buildBackgroundInteractionNotification({
      conversationId: 22,
      conversationTitle: "simhub-MDD",
      agentName: "Codex",
      stamp: 12345,
    });
    expect(bgInteract.category).toBe("interaction");
    expect(bgInteract.action).toEqual({ kind: "open_conversation", conversationId: 22 });

    expect(
      buildBackgroundTurnNotification({
        conversationId: 22,
        conversationTitle: "simhub-MDD",
        agentName: "Codex",
        status: "cancelled",
        stamp: 99,
      }),
    ).toBeNull();
    const bgErr = buildBackgroundTurnNotification({
      conversationId: 22,
      conversationTitle: "simhub-MDD",
      agentName: "Codex",
      status: "error",
      stamp: 100,
    });
    expect(bgErr?.title).toBe("Codex · 任务失败");
    expect(bgErr?.flashFrame).toBe(true);

    const plan = buildPlanProposedNotification({
      conversationId: 30,
      conversationTitle: "通知系统改造",
      agentName: "Antigravity",
      planMarkdown: "### Step 1\n统一通知协议并接入任务栏角标",
    });
    expect(plan.title).toBe("Antigravity · 执行计划待批准");
    expect(plan.body).toContain("统一通知协议");

    const browser = buildBrowserHumanNotification({
      tabId: "btab-3",
      conversationId: 42,
      conversationTitle: "montree-chat",
      cwd: "/repo/montree-chat",
      reason: "请完成短信验证码登录",
    });
    expect(browser.category).toBe("browser_human");
    expect(browser.urgency).toBe("critical");
    expect(browser.action).toEqual({
      kind: "open_browser",
      conversationId: 42,
      tabId: "btab-3",
      cwd: "/repo/montree-chat",
    });

    const bgTask = buildBackgroundTaskNotification({
      conversationId: 42,
      conversationTitle: "montree-chat",
      task: {
        id: "t-1",
        kind: "terminal",
        title: "bun run build",
        command: "bun run build",
        status: "failed",
        startedAt: 100,
        updatedAt: 200,
        completedAt: 200,
        exitCode: 1,
        signal: null,
        summary: "type error",
        preview: null,
        notifyOnExit: true,
        canStop: false,
        terminalId: "term-1",
        childConversationId: null,
      },
    });
    expect(bgTask?.title).toBe("后台任务 · 执行失败");
    expect(bgTask?.body).toContain("exit 1");

    const auth = buildAuthRequiredNotification({ agentId: "codex", agentName: "Codex" });
    expect(auth.category).toBe("auth_required");
    expect(auth.action).toEqual({ kind: "open_auth", agentId: "codex" });
  });

  it("validates notification IPC payloads and enforces delivery preferences cleanly", () => {
    expect(parseDesktopNotificationRequest(null)).toBeNull();
    expect(parseDesktopNotificationRequest({ title: "", body: "x" })).toBeNull();
    const parsed = parseDesktopNotificationRequest({
      category: "browser_human",
      dedupeKey: "bh:1",
      title: "  需要接管  ",
      body: "请登录",
      urgency: "critical",
      allowWhenFocused: true,
      conversationId: 42,
      action: { kind: "open_browser", conversationId: 42, tabId: "btab-1", cwd: "/repo/a" },
    });
    expect(parsed).toEqual({
      category: "browser_human",
      dedupeKey: "bh:1",
      title: "需要接管",
      body: "请登录",
      urgency: "critical",
      silent: false,
      allowWhenFocused: true,
      flashFrame: true,
      conversationId: 42,
      action: { kind: "open_browser", conversationId: 42, tabId: "btab-1", cwd: "/repo/a" },
    });

    expect(sanitizeNotificationPreferences({ enabled: "bad", interactions: false })).toEqual({
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      interactions: false,
    });

    // Focused on active conversation -> suppressed
    expect(
      evaluateNotificationDelivery({
        prefs: { ...DEFAULT_NOTIFICATION_PREFERENCES },
        category: "interaction",
        windowFocused: true,
        isActiveConversation: true,
      }),
    ).toEqual({ shouldSend: false, allowWhenFocused: false });

    // Focused on a different conversation -> allowed when notifyOtherSessionsWhenFocused is true
    expect(
      evaluateNotificationDelivery({
        prefs: { ...DEFAULT_NOTIFICATION_PREFERENCES, notifyOtherSessionsWhenFocused: true },
        category: "interaction",
        windowFocused: true,
        isActiveConversation: false,
      }),
    ).toEqual({ shouldSend: true, allowWhenFocused: true });

    // Disabled category -> suppressed even when unfocused
    expect(
      evaluateNotificationDelivery({
        prefs: { ...DEFAULT_NOTIFICATION_PREFERENCES, interactions: false },
        category: "interaction",
        windowFocused: false,
        isActiveConversation: false,
      }),
    ).toEqual({ shouldSend: false, allowWhenFocused: false });
  });
});
