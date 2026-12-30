import { describe, it, expect, afterEach, vi } from "vitest";
import { createElement as h, type ComponentProps } from "react";
import { cleanupTestRoots, createTestRoot } from "../helpers/react-root";
import { act } from "react";
import { AcpAssistantProvider } from "@/components/assistant/AcpAssistantProvider";
import { AcpComposer } from "@/components/assistant/AcpComposer";
import { AssistantChatView } from "@/components/assistant/AssistantChatView";
import { sessionOf, useStudioStore } from "@/stores/useStudioStore";
import { captureReadingAnchor, readingAnchorTop } from "@/lib/scroll-follow";
import { convertAcpMessage } from "@/lib/acp-assistant";
import * as threadsMod from "@/lib/threads";
import type { Message } from "@/lib/message-types";
import type { PendingElicitation, PendingPermission } from "@/lib/universal-api";

afterEach(async () => {
  await cleanupTestRoots();
  document.body.innerHTML = "";
  useStudioStore.getState().resetStudio();
});

const composerProps = {
  onSendAttachmentOnly: () => {},
  onClear: () => {},
  isStreaming: false,
  commands: [{ name: "status", description: "查看状态" }],
  supportImage: true,
  attachments: [],
  setAttachments: () => {},
  agentTitle: "Codex",
  configOptions: null,
  connected: true,
  fallbackModels: null,
  fallbackCurrentModel: "",
};

async function mountView(opts: {
  activeConversationId?: number;
  messages?: Message[];
  isRunning?: boolean;
  pendingPermissions?: PendingPermission[];
  pendingElicitations?: PendingElicitation[];
  chatProps?: Record<string, unknown>;
  composer?: Record<string, unknown>;
}) {
  const messages = opts.messages ?? [];
  const isRunning = opts.isRunning ?? false;
  const { el, root, unmount } = createTestRoot();
  const render = (next?: Partial<typeof opts>) => {
    const merged = { ...opts, ...next };
    const msgs = merged.messages ?? [];
    const running = merged.isRunning ?? false;
    return act(async () => {
      // The app switches the active session and binds its loading state in the same render.
      if (next?.activeConversationId != null) useStudioStore.getState().setActiveConversationId(next.activeConversationId);
      root.render(
        h(AcpAssistantProvider, {
          messages: msgs,
          isRunning: running,
          onSend: () => {},
          onStop: () => {},
          children: merged.composer
            ? h(AcpComposer, { ...composerProps, ...merged.composer } as unknown as ComponentProps<typeof AcpComposer>)
            : h(AssistantChatView, {
                messages: msgs,
                pendingPermissions: merged.pendingPermissions ?? [],
                pendingElicitations: merged.pendingElicitations ?? [],
                agentName: "Codex",
                onSelectSuggestion: () => {},
                ...(merged.chatProps ?? {}),
              } as unknown as ComponentProps<typeof AssistantChatView>),
        }),
      );
    });
  };
  await render();
  return { el, unmount, rerender: render };
}

describe("assistant-ui ACP thread (client smoke)", () => {
  it("renders user text, thought, tool call, plan and Diff", async () => {
    const { el } = await mountView({
      messages: [
        { id: "u1", role: "user", content: "你好", timestamp: "03:14" },
        {
          id: "a1",
          role: "assistant",
          content: "你好！我是 Codex。\n\n```ts\nconsole.log(1);\n```\n",
          thought: "正在思考",
          thoughtTiming: { startedAt: 500, completedAt: 4500 },
          toolCalls: [
            {
              id: "t1",
              title: "read src/App.tsx",
              kind: "file",
              status: "completed",
              startedAt: 1000,
              completedAt: 4400,
            },
          ],
          plan: [{ content: "分析", status: "completed" }],
          timestamp: "03:15",
          startedAt: 100,
          completedAt: 5200,
          usage: { used: 39001, size: 258400 },
        },
      ],
    });
    const html = el.innerHTML;
    expect(html).toContain("你好");
    expect(html).toContain("Codex");
    expect(html).toContain("思考过程");
    expect(html).toContain("执行计划");
    expect(html).toContain("复制");
    expect(html).toContain("03:14");
    expect(html).toContain("编辑后重发");
    expect(html).toContain("用时 5.1s");
    expect(html).toContain("用时 4.0s");
    expect(html).toContain("context 39,001/258,400");
    expect(html).toContain("15.1%");
    const usageBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("context"),
    );
    expect(usageBtn).toBeTruthy();
    await act(async () => {
      usageBtn!.click();
    });
    expect(el.innerHTML).toContain("窗口总量");
    expect(el.innerHTML).toContain("219,399");
    expect(el.innerHTML).toContain("agent 未提供");
    expect(html).toContain("工作记录");
    expect(html).toContain("成功 1");
    expect(html).not.toContain("read src/App.tsx");
    const groupBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("工作记录"),
    );
    expect(groupBtn).toBeTruthy();
    await act(async () => {
      groupBtn!.click();
    });
    expect(el.innerHTML).toContain("src/App.tsx");
    expect(el.innerHTML).toContain("Diff");
    expect(el.innerHTML).toContain("3.4s");
  });

  it("renders ACP composer with placeholder, send and model fallback", async () => {
    const { el } = await mountView({ composer: {} });
    const html = el.innerHTML;
    expect(html).toContain("@ 引用文件");
    expect(html).toContain("发送");
    expect(html).toContain("点击加载模型");
  });

  it("renders model/thinking/permission selectors when session config exists", async () => {
    const { el } = await mountView({
      composer: {
        configOptions: [
          {
            id: "model",
            name: "模型",
            type: "select",
            currentValue: "gpt-5",
            options: [
              { value: "gpt-5", name: "GPT-5" },
              { value: "gpt-4", name: "GPT-4" },
            ],
          },
          {
            id: "reasoning_effort",
            name: "思考",
            type: "select",
            currentValue: "high",
            options: [{ value: "high", name: "High" }],
          },
          {
            id: "mode",
            name: "权限",
            type: "select",
            currentValue: "auto",
            options: [{ value: "auto", name: "自动" }],
          },
        ],
      },
    });
    let html = el.innerHTML;
    expect(html).toContain("GPT-5");
    expect(html).toContain("High");
    expect(html).not.toContain("自动");
    await act(async () => {
      (el.querySelector('[data-testid="composer-more"]') as HTMLButtonElement).click();
    });
    html = el.innerHTML;
    expect(html).toContain("自动");
    expect(html).not.toContain("点击加载模型");
    expect(html).not.toContain("思考：—");
  });

  it("renders native session modes verbatim inside the more popover without rewriting labels", async () => {
    const { el } = await mountView({
      composer: {
        modes: {
          currentModeId: "auto",
          availableModes: [
            { id: "read-only", name: "Read Only", description: "Read-only sandbox" },
            { id: "auto", name: "Auto", description: "Workspace write sandbox" },
            { id: "full-access", name: "Full Access", description: "Full host access" },
          ],
        },
        onSetMode: () => {},
      },
    });
    expect(el.innerHTML).not.toContain("Full Access");
    await act(async () => {
      (el.querySelector('[data-testid="composer-more"]') as HTMLButtonElement).click();
    });
    const html = el.innerHTML;
    expect(html).toContain(">Read Only<");
    expect(html).toContain(">Auto<");
    expect(html).toContain(">Full Access<");
    expect(html).not.toContain("按需审批");
    expect(html).not.toContain("全自动");
  });

  it("shows a compact capsule before the first token", async () => {
    const { el } = await mountView({
      messages: [
        { id: "a0", role: "assistant", content: "", timestamp: "15:49", isStreaming: true },
      ],
      isRunning: true,
    });
    expect(el.innerHTML).toContain("正在思考");
    expect(el.innerHTML).not.toContain("生成中");
    expect(el.innerHTML).not.toContain("15:49");
  });

  it("shows cache hit rate only when the agent provides it", async () => {
    const { el } = await mountView({
      messages: [
        {
          id: "a2",
          role: "assistant",
          content: "答复",
          timestamp: "03:16",
          usage: { used: 10000, size: 200000, cachedTokens: 6000, totalTokens: 10000 },
        },
      ],
    });
    expect(el.innerHTML).toContain("缓存 60.0%");
    const usageBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("context"),
    );
    await act(async () => {
      usageBtn!.click();
    });
    expect(el.innerHTML).toContain("6,000/10,000");
  });

  it("shows a loading shimmer while the session builds", async () => {
    const { el } = await mountView({ composer: { sessionLoading: true } });
    expect(el.innerHTML).toContain("模型加载中");
    expect(el.innerHTML).not.toContain("点击加载模型");
  });

  it("shows a session banner with retry when creation fails", async () => {
    const { el } = await mountView({
      chatProps: {
        connected: true,
        sessionId: null,
        sessionError: "网关超时",
        onEnsureSession: () => {},
      },
    });
    expect(el.innerHTML).toContain("建会话失败");
    expect(el.innerHTML).toContain("网关超时");
    expect(el.innerHTML).toContain("重试");
  });

  it("renders tables via remark-gfm with ACP styling", async () => {
    const { el } = await mountView({
      messages: [
        {
          id: "a4",
          role: "assistant",
          content: "对比如下：\n\n| 方案 | 成本 |\n| --- | --- |\n| A | 低 |\n",
          timestamp: "03:18",
        },
      ],
    });
    expect(el.querySelector("table")).toBeTruthy();
    expect(el.innerHTML).toContain("方案");
    expect(el.innerHTML).toContain("低");
  });

  it("renders a mermaid fence through the lazy diagram renderer", async () => {
    const { el } = await mountView({
      messages: [
        {
          id: "a3",
          role: "assistant",
          content: "流程如下：\n\n```mermaid\nflowchart LR\n  A-->B\n```\n",
          timestamp: "03:17",
        },
      ],
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 250));
    });
    const html = el.innerHTML;
    expect(html).toContain("data-mermaid-block");
    expect(html).toContain("mermaid");
  }, 60_000);

  it("floats the scroll-to-bottom button with zero layout footprint", async () => {
    const { el } = await mountView({
      messages: [{ id: "u1", role: "user", content: "hi", timestamp: "03:14" }],
    });
    const btn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("跳到最新"),
    );
    expect(btn).toBeTruthy();
    expect(btn!.className).toContain("absolute");
    expect(btn!.className).toContain("pointer-events-auto");
    const footer = btn!.parentElement;
    expect(footer!.className).toContain("pointer-events-none");
    expect(footer!.className).toContain("h-0");
  });

  it("shows a turn-changes entry only for edit-kind tool calls", async () => {
    const first = await mountView({
      messages: [
        {
          id: "a7",
          role: "assistant",
          content: "改完了",
          timestamp: "03:21",
          toolCalls: [{ id: "t1", title: "edit a.ts", kind: "edit", status: "completed" }],
        },
      ],
    });
    await vi.waitFor(() => {
      expect(first.el.innerHTML).toContain("1 个文件已修改");
    });
    expect(first.el.innerHTML).toContain("审查");
    await first.unmount();

    const second = await mountView({
      messages: [
        {
          id: "a8",
          role: "assistant",
          content: "读完了",
          timestamp: "03:22",
          toolCalls: [{ id: "t2", title: "read a.ts", kind: "read", status: "completed" }],
        },
      ],
    });
    expect(second.el.innerHTML).not.toContain("个文件已修改");
  });

  it("paginates long histories with a load-earlier button", async () => {
    const many: Message[] = Array.from({ length: 45 }, (_, i) => ({
      id: `m-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content: `消息 ${i}`,
      timestamp: "03:14",
    }));
    const { el, rerender } = await mountView({ messages: many });
    expect(el.innerHTML).toContain("加载更早的消息");
    expect(el.innerHTML).toContain("消息 44");
    expect(el.innerHTML).not.toContain("消息 0");

    // Background messages pushed the bookmark beyond the default 40.
    await rerender({ activeConversationId: 10, messages: [], chatProps: { contentReady: false } });
    await act(async () => useStudioStore.getState().setScroll("10", {
      top: 120, pinned: false, anchor: { messageId: "m-2", offset: -20 },
    }));
    await rerender({ messages: many, chatProps: { contentReady: true } });
    expect(el.querySelector('[data-message-id="m-2"]')).not.toBeNull();
    expect(el.querySelector('[data-message-id="m-0"]')).toBeNull();
    const earlier = Array.from(el.querySelectorAll("button")).find((b) => b.textContent?.includes("加载更早的消息"));
    await act(async () => earlier!.click());
    expect(el.querySelector('[data-message-id="m-0"]')).not.toBeNull();
  });

  it("updates waiting capsule from conversation-scoped pending permissions and elicitations", async () => {
    const waitingMsg: Message = {
      id: "waiting",
      role: "assistant",
      content: "",
      isStreaming: true,
      startedAt: Date.now(),
      timestamp: "00:00",
    };
    const { el, rerender } = await mountView({
      messages: [waitingMsg],
      isRunning: true,
      pendingPermissions: [
        { permissionId: "perm-a", agentId: "opencode", sessionId: "session-a", toolCall: {}, options: [] },
      ],
    });
    expect(el.textContent).toContain("等待用户确认授权");
    await rerender({ pendingPermissions: [], pendingElicitations: [] });
    expect(el.textContent).not.toContain("等待用户确认授权");
    await rerender({
      pendingPermissions: [],
      pendingElicitations: [
        {
          elicitationId: "q",
          agentId: "opencode",
          sessionId: "session-a",
          message: "Question",
          schema: { mode: "form", message: "Question", requestedSchema: { properties: {} } } as unknown as PendingElicitation["schema"],
        },
      ],
    });
    expect(el.textContent).toContain("等待用户回应提问");
  });

  it("keeps permission actions out of the collapsible tool card", async () => {
    const { el } = await mountView({
      messages: [
        {
          id: "a9",
          role: "assistant",
          content: "正在执行",
          toolCalls: [{ id: "t1", title: "rm -rf /tmp/x", kind: "terminal", status: "running" }],
          timestamp: "03:15",
        },
      ],
      pendingPermissions: [
        {
          permissionId: "perm1",
          agentId: "codex",
          sessionId: "sess1",
          toolCall: { toolCallId: "t1", title: "rm -rf /tmp/x" },
          options: [{ optionId: "allow", name: "允许", kind: "allow" }],
        },
      ],
    });
    expect(el.innerHTML).not.toContain("需要授权");
    expect(el.innerHTML).not.toContain("允许");
  });

  it("displays success ratio and scroll container for tool calls", async () => {
    const { el } = await mountView({
      messages: [
        {
          id: "a10",
          role: "assistant",
          content: "调用完毕",
          toolCalls: [
            { id: "t1", title: "read file 1", status: "completed" },
            { id: "t2", title: "grep pattern", status: "completed" },
            { id: "t3", title: "read missing file", status: "failed" },
          ],
          timestamp: "03:20",
        },
      ],
    });
    expect(el.innerHTML).toContain("成功 2");
    expect(el.innerHTML).toContain("失败 1");
    expect(el.innerHTML).toContain('data-state="closed"');
  });

  it("keeps tool group open during streaming and shows latest items", async () => {
    const { el } = await mountView({
      messages: [
        {
          id: "a11",
          role: "assistant",
          content: "流式运行中",
          toolCalls: [
            { id: "t1", title: "read file 1", kind: "file", status: "completed" },
            { id: "t2", title: "read file 2", kind: "file", status: "completed" },
            { id: "t3", title: "read file 3", kind: "file", status: "completed" },
            { id: "t4", title: "read file 4", kind: "file", status: "completed" },
            { id: "t5", title: "read file 5", kind: "file", status: "completed" },
            { id: "t6", title: "read file 6", kind: "file", status: "running" },
          ],
          timestamp: "03:22",
          isStreaming: true,
        },
      ],
      isRunning: true,
    });
    expect(el.innerHTML).toContain('data-state="working"');
    expect(el.innerHTML).toContain("执行中 1");
    expect(el.innerHTML).toContain("成功 5");
    expect(el.innerHTML).toContain("read file 6");
  });

  it("renders intermediate progress accordion and separates final conclusion", async () => {
    const { el } = await mountView({
      messages: [
        {
          id: "asst-prog",
          role: "assistant",
          progressContent: "收到，按 G0–G5 接线排查。核对官方包能力、梳理 present 真实链路...",
          content: "**最终接线结论**\n所有接口接线完毕，单测通过。",
          timestamp: "03:30",
          isStreaming: false,
        },
      ],
    });
    const html = el.innerHTML;
    expect(html).toContain("阶段推进记录");
    expect(html).toContain("(已收拢)");
    expect(html).toContain("最终接线结论");
    expect(html).toContain("复制最终结论");
  });

  it("clusters consecutive system messages into single row capsule to avoid flooding", async () => {
    const { el } = await mountView({
      messages: [
        { id: "s1", role: "system", content: "📝 [fs_write] packages/contracts/component-ui.ts", timestamp: "03:31" },
        { id: "s2", role: "system", content: "📝 [fs_write] packages/contracts/present-result.ts", timestamp: "03:32" },
        { id: "s3", role: "system", content: "📝 [fs_write] packages/contracts/tool-display.ts", timestamp: "03:33" },
      ],
    });
    const html = el.innerHTML;
    expect(html).toContain("系统记录 · 3 项操作");
    expect(html).toContain("packages/contracts/tool-display.ts");
  });

  it("keeps a card the user opened open after switching conversations away and back", async () => {
    const cluster: Message[] = [
      { id: "c1", role: "system", content: "📝 [fs_write] packages/contracts/component-ui.ts", timestamp: "03:31" },
      { id: "c2", role: "system", content: "📝 [fs_write] packages/contracts/tool-display.ts", timestamp: "03:32" },
    ];
    useStudioStore.getState().setActiveConversationId(10);
    const { el, rerender } = await mountView({ messages: cluster });
    expect(el.innerHTML).not.toContain("component-ui.ts");
    await act(async () => {
      (Array.from(el.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("系统记录"),
      ) as HTMLButtonElement).click();
    });
    expect(el.innerHTML).toContain("component-ui.ts");

    await rerender({
      activeConversationId: 20,
      messages: [{ id: "other", role: "user", content: "另一个会话", timestamp: "t" }],
    });
    expect(el.innerHTML).not.toContain("系统记录");

    await rerender({ activeConversationId: 10, messages: cluster });
    expect(el.innerHTML).toContain("component-ui.ts");
  });

  it("restores a conversation's scroll only after that conversation's content is bound", async () => {
    const messagesA: Message[] = [{ id: "a1", role: "user", content: "会话 A", timestamp: "10:00" }];
    const messagesB: Message[] = [{ id: "b1", role: "user", content: "会话 B", timestamp: "10:01" }];

    useStudioStore.getState().setActiveConversationId(10);
    const { el, rerender } = await mountView({
      messages: messagesA,
      chatProps: { contentReady: true },
    });
    const viewport = el.querySelector<HTMLDivElement>('[aria-label="会话消息"]')!;
    let scrollHeight = 1000;
    let scrollTop = 0;
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, value: 400 },
      scrollHeight: { configurable: true, get: () => scrollHeight },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (top: number) => {
          scrollTop = Math.min(Math.max(0, top), Math.max(0, scrollHeight - 400));
        },
      },
    });

    await act(async () => {
      scrollTop = 600;
      viewport.dispatchEvent(new Event("scroll"));
      scrollTop = 300;
      viewport.dispatchEvent(new Event("scroll"));
    });

    await rerender({ activeConversationId: 20, messages: messagesA, chatProps: { contentReady: false } });
    expect(sessionOf(useStudioStore.getState(), "10").ui.scroll).toEqual({
      top: 300,
      pinned: false,
    });

    scrollHeight = 400;
    scrollTop = 0;
    await rerender({ messages: messagesB, chatProps: { contentReady: true } });

    await rerender({ activeConversationId: 10, messages: messagesB, chatProps: { contentReady: false } });
    expect(viewport.scrollTop).toBe(0);

    // Switch again before A has even loaded. B's temporary DOM must not
    // overwrite A's last valid position.
    await rerender({ activeConversationId: 30, messages: [], chatProps: { contentReady: false } });
    expect(sessionOf(useStudioStore.getState(), "10").ui.scroll?.top).toBe(300);
    scrollHeight = 1600;
    await rerender({ activeConversationId: 10, messages: messagesA, chatProps: { contentReady: true } });
    expect(viewport.scrollTop).toBe(300);
  });

  it("embeds generative diagrams and interactive cards inline within prose via placeholders and transitions from skeleton to rendered card", async () => {
    const baseMsg: Message = {
      id: "asst-inline-1",
      role: "assistant",
      content:
        "第一段：首先我们来看缓存读写流程图：\n\n<!--acp-tool:tc-flow-->\n\n第二段：如图所示，接下来请在下方卡片确认缓存淘汰策略：\n\n<!--acp-tool:tc-decision-->\n\n第三段：确认后系统将自动应用配置。",
      toolCalls: [
        {
          id: "tc-flow",
          name: "render_editorial_diagram",
          title: "render_editorial_diagram",
          status: "running",
        },
        {
          id: "tc-decision",
          name: "show_interactive_card",
          title: "show_interactive_card",
          status: "completed",
          rawInput: {
            title: "缓存淘汰策略选型",
            cardType: "decision",
            data: {
              options: [
                { id: "lru", label: "Allkeys-LRU 淘汰策略", recommended: true },
                { id: "lfu", label: "Volatile-LFU 淘汰策略" },
              ],
            },
          },
        },
      ],
      timestamp: "14:00",
      isStreaming: true,
    };

    const { el, rerender } = await mountView({ messages: [baseMsg], isRunning: true });

    const pendingHtml = el.innerHTML;
    expect(pendingHtml).not.toContain("<!--acp-tool:");
    expect(pendingHtml).toContain("正在生成出版级矢量图表…");
    expect(pendingHtml.indexOf("第一段：首先我们来看缓存读写流程图")).toBeLessThan(
      pendingHtml.indexOf("正在生成出版级矢量图表…"),
    );
    expect(pendingHtml.indexOf("正在生成出版级矢量图表…")).toBeLessThan(
      pendingHtml.indexOf("第二段：如图所示，接下来请在下方卡片确认缓存淘汰策略"),
    );

    const settledMsg: Message = {
      ...baseMsg,
      isStreaming: false,
      toolCalls: baseMsg.toolCalls!.map((tc) =>
        tc.id === "tc-flow"
          ? {
              ...tc,
              status: "completed" as const,
              rawInput: {
                title: "Redis 读写穿透链路",
                diagramType: "flowchart",
                data: {
                  steps: [
                    { id: "s1", label: "请求进入网关" },
                    { id: "s2", label: "查询 Redis 缓存" },
                  ],
                },
              },
            }
          : tc,
      ),
    };
    await rerender({ messages: [settledMsg], isRunning: false });
    await act(async () => {
      await import("../../src/components/assistant/EditorialDiagramCard");
      await new Promise((r) => setTimeout(r, 0));
    });

    const settledHtml = el.innerHTML;
    const idxP1 = settledHtml.indexOf("第一段：首先我们来看缓存读写流程图");
    const idxDiagram = settledHtml.indexOf("Redis 读写穿透链路");
    const idxP2 = settledHtml.indexOf("第二段：如图所示，接下来请在下方卡片确认缓存淘汰策略");
    const idxCard = settledHtml.indexOf("缓存淘汰策略选型");
    const idxP3 = settledHtml.indexOf("第三段：确认后系统将自动应用配置");

    expect(idxP1).toBeGreaterThan(-1);
    expect(idxDiagram).toBeGreaterThan(idxP1);
    expect(idxP2).toBeGreaterThan(idxDiagram);
    expect(idxCard).toBeGreaterThan(idxP2);
    expect(idxP3).toBeGreaterThan(idxCard);
  });

  it("automatically heals loose bold syntax in historical messages via convertAcpMessage", () => {
    const historicalMsg: Message = {
      id: "a-history",
      role: "assistant",
      content:
        "出于**防止用户硬件指纹追踪 (Anti-Fingerprinting) **的隐私安全考虑，业界通常采取微采样测速法。",
      timestamp: "10:00",
      isStreaming: false,
    };
    const converted = convertAcpMessage(historicalMsg);
    if (!Array.isArray(converted.content)) throw new Error("expected content parts");
    const textPart = converted.content.find((p) => p.type === "text") as {
      type: "text";
      text: string;
    };
    expect(textPart).toBeDefined();
    expect(textPart.text).toBe(
      "出于**防止用户硬件指纹追踪 (Anti-Fingerprinting)** 的隐私安全考虑，业界通常采取微采样测速法。",
    );
  });

  it("separates ReasoningPanel from ToolActivityPanel as distinct sibling panels with live shimmer", async () => {
    const { el } = await mountView({
      messages: [
        {
          id: "a-split-1",
          role: "assistant",
          content: "",
          thought: "先梳理模块边界，再执行命令验证。",
          thoughtTiming: { startedAt: Date.now() - 1200 },
          statusHint: "正在思考…",
          toolCalls: [
            {
              id: "t-exec-1",
              title: "Run echo ok",
              kind: "execute",
              status: "completed",
              rawInput: { command: "echo ok" },
              rawOutput: { exitCode: 0, output: "ok" },
            },
          ],
          timestamp: "10:15",
          isStreaming: true,
        },
      ],
      isRunning: true,
    });

    const reasoningRoot = el.querySelector('[data-slot="reasoning-root"]');
    const toolGroupRoot = el.querySelector('[data-slot="tool-group-root"]');
    expect(reasoningRoot).toBeTruthy();
    expect(toolGroupRoot).toBeTruthy();
    expect(reasoningRoot!.contains(toolGroupRoot)).toBe(false);
    expect(toolGroupRoot!.contains(reasoningRoot)).toBe(false);
    expect(el.querySelector(".af-shimmer-bar")).toBeTruthy();
    expect(el.querySelector('[data-reasoning-trace="a-split-1"]')).toBeTruthy();
    expect(toolGroupRoot!.textContent).toContain("exit 0");
  });

  it("renders collapsible inline retryNotice with error details during reconnect (before and after first token) and computes Codex cache hit rate accurately", async () => {
    const retryDetail =
      "stream disconnected before completion: OpenAI closed the stream 1m31s into the reply (502: you can retry your request)";
    const { el, rerender } = await mountView({
      messages: [
        {
          id: "live-retry-1",
          role: "assistant",
          content: "",
          timestamp: "19:08",
          isStreaming: true,
          statusHint: "正在重新连接 4/5",
          retryNotice: {
            message: "Reconnecting... 4/5",
            detail: retryDetail,
            attempt: 4,
            maxAttempts: 5,
            code: "responseStreamDisconnected",
            updatedAt: Date.now(),
          },
        },
      ],
      isRunning: true,
    });

    // Visible even before first token arrives.
    const banner = el.querySelector<HTMLElement>('[data-slot="retry-notice"]');
    expect(banner).toBeTruthy();
    expect(banner!.textContent).toContain("正在重新连接 4/5");
    expect(banner!.textContent).toContain(retryDetail);

    // Toggle collapse / expand.
    const toggleBtn = banner!.querySelector<HTMLButtonElement>("button");
    expect(toggleBtn).toBeTruthy();
    await act(async () => {
      toggleBtn!.click();
    });
    expect(banner!.textContent).not.toContain(retryDetail);
    await act(async () => {
      toggleBtn!.click();
    });
    expect(banner!.textContent).toContain(retryDetail);

    // Also renders inside the full assistant bubble once partial text exists, with accurate Codex 98.0% cache hit rate.
    await rerender({
      messages: [
        {
          id: "live-retry-1",
          role: "assistant",
          content: "前半篇已经把真实实现和假设分开了。",
          timestamp: "19:08",
          isStreaming: true,
          statusHint: "正在重新连接 4/5",
          retryNotice: {
            message: "Reconnecting... 4/5",
            detail: retryDetail,
            attempt: 4,
            maxAttempts: 5,
            code: "responseStreamDisconnected",
            updatedAt: Date.now(),
          },
          usage: {
            used: 191_000,
            size: 272_000,
            promptTokens: 190_000,
            inputTokens: 3_800,
            outputTokens: 1_000,
            cachedTokens: 186_200,
            cacheHitRate: 186_200 / 190_000,
          },
        },
      ],
      isRunning: true,
    });

    expect(el.querySelector('[data-slot="retry-notice"]')?.textContent).toContain("正在重新连接 4/5");
    expect(el.textContent).toContain("缓存 98.0%");
    expect(el.textContent).not.toContain("缓存 49.");
  });

  it("exposes steer (插话) and prioritize (插队) actions on queued prompts in AcpComposer", async () => {
    const onSteerQueued = vi.fn();
    const onPrioritizeQueued = vi.fn();
    const onWithdraw = vi.fn();

    const { el } = await mountView({
      messages: [{ id: "u-q", role: "user", content: "working", timestamp: "19:00" }],
      isRunning: true,
      composer: {
        isStreaming: true,
        supportsSteeringInject: true,
        queuedPrompts: [
          { id: "101", text: "第一条排队消息", attachments: [], createdAt: 1 },
          { id: "102", text: "第二条排队消息", attachments: [], createdAt: 2 },
        ],
        onSteerQueued,
        onPrioritizeQueued,
        onWithdraw,
      },
    });

    const queue = el.querySelector('[data-testid="composer-queue"]');
    expect(queue).toBeTruthy();
    const steerBtns = Array.from(queue!.querySelectorAll<HTMLButtonElement>('button[aria-label^="立即插话:"]'));
    const prioBtns = Array.from(queue!.querySelectorAll<HTMLButtonElement>('button[aria-label^="移至队首:"]'));
    const withdrawBtns = Array.from(queue!.querySelectorAll<HTMLButtonElement>('button[aria-label^="撤回排队消息:"]'));

    expect(steerBtns).toHaveLength(2);
    expect(prioBtns).toHaveLength(1);
    expect(withdrawBtns).toHaveLength(2);

    await act(async () => {
      steerBtns[0].click();
      prioBtns[0].click();
      withdrawBtns[1].click();
    });

    expect(onSteerQueued).toHaveBeenCalledWith("101");
    expect(onPrioritizeQueued).toHaveBeenCalledWith("102");
    expect(onWithdraw).toHaveBeenCalledWith("102");
  });

  it("does not re-render historical assistant messages while the active streaming message receives deltas", async () => {
    const histUser: Message = { id: "u-hist-1", role: "user", content: "历史问题", timestamp: "10:00", seenAt: 1 };
    const histAsst: Message = {
      id: "a-hist-1",
      role: "assistant",
      content: "历史稳定结论_DO_NOT_RERENDER",
      timestamp: "10:01",
      seenAt: 2,
    };
    const liveBase: Message = {
      id: "live-stream-1",
      role: "assistant",
      content: "第一段",
      timestamp: "10:02",
      isStreaming: true,
    };

    const { el, rerender } = await mountView({
      messages: [histUser, histAsst, liveBase],
      isRunning: true,
    });

    const spy = vi.spyOn(threadsMod, "partitionTurnContent");
    try {
      for (let i = 1; i <= 5; i += 1) {
        const nextLive: Message = { ...liveBase, content: `第一段_delta_${i}` };
        await rerender({
          messages: [histUser, histAsst, nextLive],
          isRunning: true,
        });
      }

      const histCalls = spy.mock.calls.filter(([content]) => content === "历史稳定结论_DO_NOT_RERENDER");
      expect(histCalls).toHaveLength(0);
      expect(el.textContent).toContain("第一段_delta_5");
    } finally {
      spy.mockRestore();
    }
  });

  it("anchors body paragraphs independently of tool panel expansion or collapse above them", async () => {
    const { el, rerender } = await mountView({
      messages: [
        {
          id: "m-tools",
          role: "assistant",
          content: "First body paragraph.\n\nTarget body paragraph.",
          toolCalls: [
            { id: "tc-1", title: "run step 1", kind: "execute", status: "running", rawOutput: "tool output line" },
          ],
          isStreaming: true,
          timestamp: "10:10",
        },
      ],
      isRunning: true,
    });

    const viewport = el.querySelector<HTMLDivElement>('[aria-label="会话消息"]')!;
    const msg = el.querySelector<HTMLElement>('[data-slot="message"][data-message-id="m-tools"]')!;
    const body = msg.querySelector<HTMLElement>('[data-slot="message-body"]')!;
    const bodyParagraphs = Array.from(body.querySelectorAll("p"));
    expect(bodyParagraphs.length).toBeGreaterThanOrEqual(2);

    let scrollTop = 450;
    let toolPanelHeight = 360;
    Object.defineProperty(viewport, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = v;
      },
    });
    viewport.getBoundingClientRect = () =>
      ({ top: 100, bottom: 500, height: 400, left: 0, right: 600, width: 600, x: 0, y: 100, toJSON: () => ({}) }) as DOMRect;

    const wireRects = () => {
      const m = el.querySelector<HTMLElement>('[data-slot="message"][data-message-id="m-tools"]')!;
      const b = m.querySelector<HTMLElement>('[data-slot="message-body"]')!;
      const ps = Array.from(b.querySelectorAll("p"));
      m.getBoundingClientRect = () =>
        ({ top: 100 - scrollTop, bottom: 100 + toolPanelHeight + 400 - scrollTop, height: toolPanelHeight + 400, left: 0, right: 600, width: 600, x: 0, y: 100 - scrollTop, toJSON: () => ({}) }) as DOMRect;
      b.getBoundingClientRect = () =>
        ({ top: 100 + toolPanelHeight - scrollTop, bottom: 100 + toolPanelHeight + 400 - scrollTop, height: 400, left: 0, right: 600, width: 600, x: 0, y: 100 + toolPanelHeight - scrollTop, toJSON: () => ({}) }) as DOMRect;
      ps[0].getBoundingClientRect = () =>
        ({ top: 100 + toolPanelHeight - scrollTop, bottom: 100 + toolPanelHeight + 60 - scrollTop, height: 60, left: 0, right: 600, width: 600, x: 0, y: 100 + toolPanelHeight - scrollTop, toJSON: () => ({}) }) as DOMRect;
      ps[1].getBoundingClientRect = () =>
        ({ top: 100 + toolPanelHeight + 80 - scrollTop, bottom: 100 + toolPanelHeight + 140 - scrollTop, height: 60, left: 0, right: 600, width: 600, x: 0, y: 100 + toolPanelHeight + 80 - scrollTop, toJSON: () => ({}) }) as DOMRect;
    };
    wireRects();

    const anchor = captureReadingAnchor(viewport, viewport.firstElementChild as HTMLElement);
    expect(anchor?.block?.scope).toBe("body");
    expect(anchor?.block?.index).toBe(1);

    // Tool panel finishes with more tools and collapses from 360px down to 48px.
    await rerender({
      messages: [
        {
          id: "m-tools",
          role: "assistant",
          content: "First body paragraph.\n\nTarget body paragraph.",
          toolCalls: [
            { id: "tc-1", title: "run step 1", kind: "execute", status: "completed", rawOutput: "ok" },
            { id: "tc-2", title: "run step 2", kind: "execute", status: "completed", rawOutput: "more tool paragraphs" },
          ],
          isStreaming: false,
          timestamp: "10:11",
        },
      ],
      isRunning: false,
    });
    toolPanelHeight = 48;
    scrollTop = 0;
    wireRects();

    const restoredTop = readingAnchorTop(viewport, viewport.firstElementChild as HTMLElement, anchor!);
    // Body offset shifted from 360->48 (-312px), so restored scrollTop aligns paragraph 2 at same viewport offset (450 - 312 = 138).
    expect(restoredTop).toBe(138);
  });

  it("opens inline edit composer when clicking 编辑后重发 without violating React Rules of Hooks", async () => {
    const { el } = await mountView({
      messages: [
        { id: "u-edit-1", role: "user", content: "live", timestamp: "07:58 PM" },
      ],
      isRunning: false,
    });

    const editBtn = el.querySelector('button[title="编辑后重发"]') as HTMLButtonElement | null;
    expect(editBtn).not.toBeNull();

    await act(async () => {
      editBtn!.click();
    });

    const textarea = el.querySelector("textarea") as HTMLTextAreaElement | null;
    expect(textarea).not.toBeNull();
    expect(textarea!.value).toBe("live");
    expect(el.textContent).toContain("取消");
    expect(el.textContent).toContain("更新");

    const cancelBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.trim() === "取消",
    );
    expect(cancelBtn).toBeDefined();
    await act(async () => {
      cancelBtn!.click();
    });
    expect(el.querySelector('button[title="编辑后重发"]')).not.toBeNull();
  });

  it("snaps synchronously without downward spring slide when switching back to a silent-waiting session before first token", async () => {
    let now = 10_000;
    const rafCalls: Array<FrameRequestCallback> = [];
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCalls.push(cb);
      return rafCalls.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    const observerState: { cb: ResizeObserverCallback | null } = { cb: null };
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: ResizeObserverCallback) {
          observerState.cb = cb;
        }
        observe() {}
        disconnect() {}
      },
    );

    const silentWaitingA: Message[] = [
      { id: "u-a1", role: "user", content: "历史长消息 A", timestamp: "15:00" },
      { id: "a-a1", role: "assistant", content: "历史回复 A", timestamp: "15:01" },
      { id: "u-a2", role: "user", content: "刚发的新问题，模型正在沉默思考", timestamp: "15:05" },
      { id: "a-wait", role: "assistant", content: "", isStreaming: true, startedAt: Date.now(), timestamp: "15:05" },
    ];
    const messagesB: Message[] = [
      { id: "u-b1", role: "user", content: "会话 B", timestamp: "15:02" },
    ];

    try {
      useStudioStore.getState().setActiveConversationId(10);
      const { el, rerender } = await mountView({
        messages: silentWaitingA,
        isRunning: true,
        chatProps: { contentReady: true },
      });
      const viewport = el.querySelector<HTMLDivElement>('[aria-label="会话消息"]')!;
      const content = viewport.firstElementChild as HTMLDivElement;
      let scrollHeight = 4000;
      let scrollTop = 3600;
      Object.defineProperties(viewport, {
        clientHeight: { configurable: true, value: 400 },
        scrollHeight: { configurable: true, get: () => scrollHeight },
        scrollTop: {
          configurable: true,
          get: () => scrollTop,
          set: (v: number) => {
            scrollTop = Math.max(0, Math.min(v, Math.max(0, scrollHeight - 400)));
          },
        },
      });

      // Switch away to short session B
      scrollHeight = 500;
      scrollTop = 0;
      await rerender({ activeConversationId: 20, messages: messagesB, isRunning: false, chatProps: { contentReady: true } });

      // Switch back to cached silent-waiting session A
      scrollHeight = 4000;
      scrollTop = 0;
      rafCalls.length = 0;
      await rerender({ activeConversationId: 10, messages: silentWaitingA, isRunning: true, chatProps: { contentReady: true } });

      expect(scrollTop).toBe(3600);
      expect(rafCalls).toHaveLength(0);

      // Even 1500ms later (past settle window), late hydration waves while still awaiting
      // the first token must snap synchronously with zero spring slide!
      now += 1500;
      scrollHeight = 5600;
      observerState.cb?.(
        [{ target: content, contentRect: { width: 700, height: 5600 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      expect(scrollTop).toBe(5200);
      expect(rafCalls).toHaveLength(0);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("keeps one-click copy enabled on the streaming assistant bubble and copies current text while hiding mutating actions", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    try {
      const { el } = await mountView({
        messages: [
          { id: "u-1", role: "user", content: "第一个问题", timestamp: "16:00" },
          { id: "a-prev", role: "assistant", content: "上一轮的回答内容", timestamp: "16:01", isStreaming: false },
          { id: "u-2", role: "user", content: "第二个问题", timestamp: "16:02" },
          {
            id: "a-live",
            role: "assistant",
            content: "正在回答中的一半正文内容",
            timestamp: "16:02",
            isStreaming: true,
          },
        ],
        isRunning: true,
      });

      const streamingCopyBtn = el.querySelector<HTMLButtonElement>('button[title="复制当前已生成内容"]');
      expect(streamingCopyBtn).not.toBeNull();
      expect(streamingCopyBtn?.disabled).toBe(false);

      // Mutating turn actions stay hidden while the thread is running.
      expect(el.querySelector('button[title="重新生成"]')).toBeNull();

      await act(async () => {
        streamingCopyBtn!.click();
      });
      expect(writeText).toHaveBeenCalledWith("正在回答中的一半正文内容");

      // Hovering an earlier completed assistant bubble while a new turn is running
      // still surfaces its copy button (no longer blocked by ActionBarPrimitive hideWhenRunning).
      const prevBubble = el.querySelector<HTMLElement>('[data-message-id="a-prev"]');
      expect(prevBubble).not.toBeNull();
      await act(async () => {
        prevBubble!.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      });
      const prevCopyBtn = prevBubble!.querySelector<HTMLButtonElement>('button[title="复制最终结论"]');
      expect(prevCopyBtn).not.toBeNull();
      expect(prevCopyBtn?.disabled).toBe(false);
      await act(async () => {
        prevCopyBtn!.click();
      });
      expect(writeText).toHaveBeenLastCalledWith("上一轮的回答内容");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("stops execution plan spinner and shimmer on settled turns and auto-folds once a running 100% plan settles", async () => {
    // 1. Live running turn with an in_progress step MUST spin and shimmer
    const livePlan = [
      { content: "确认 165 切换条件", status: "completed" },
      { content: "切换并等待设备上线", status: "in_progress" },
      { content: "核验双池心跳与连接", status: "pending" },
    ];
    const { el, rerender } = await mountView({
      messages: [
        {
          id: "asst-plan",
          role: "assistant",
          content: "正在切换中…",
          plan: livePlan,
          timestamp: "14:06",
          isStreaming: true,
        },
      ],
      isRunning: true,
    });

    expect(el.querySelector('[data-slot="todo-status-spinner"]')).not.toBeNull();
    expect(el.querySelector('[data-slot="execution-plan"] .shimmer')).not.toBeNull();

    // 2. Once settled (even with a legacy SQLite row whose plan item still says `in_progress`),
    // the spinner and shimmer MUST stop and render a calm static paused state.
    await rerender({
      messages: [
        {
          id: "asst-plan",
          role: "assistant",
          content: "165 已切换到新版，等待确认下一步。",
          plan: livePlan,
          turnStatus: "done",
          timestamp: "14:06",
          isStreaming: false,
        },
      ],
      isRunning: false,
    });

    const planRoot = el.querySelector('[data-slot="execution-plan"]');
    expect(planRoot).not.toBeNull();
    expect(planRoot!.querySelector('[data-slot="todo-status-spinner"]')).toBeNull();
    expect(planRoot!.querySelector(".animate-spin")).toBeNull();
    expect(planRoot!.querySelector(".shimmer")).toBeNull();
    expect(planRoot!.textContent).toContain("已暂停");

    // 3. Running turn that hits 100% complete stays open while running, then auto-folds on settle
    const completedPlan = [
      { content: "步骤一", status: "completed" },
      { content: "步骤二", status: "completed" },
    ];
    await rerender({
      messages: [
        {
          id: "asst-plan-done",
          role: "assistant",
          content: "正在收尾总结…",
          plan: completedPlan,
          timestamp: "14:07",
          isStreaming: true,
        },
      ],
      isRunning: true,
    });
    const runningTrigger = el.querySelector<HTMLButtonElement>('[data-slot="execution-plan"] button[aria-expanded]');
    expect(runningTrigger?.getAttribute("aria-expanded")).toBe("true");

    await rerender({
      messages: [
        {
          id: "asst-plan-done",
          role: "assistant",
          content: "全部完成。",
          plan: completedPlan,
          turnStatus: "done",
          timestamp: "14:07",
          isStreaming: false,
        },
      ],
      isRunning: false,
    });
    const settledTrigger = el.querySelector<HTMLButtonElement>('[data-slot="execution-plan"] button[aria-expanded]');
    expect(settledTrigger?.getAttribute("aria-expanded")).toBe("false");
  });
});
