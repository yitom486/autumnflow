import { describe, it, expect, vi } from "vitest";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { useAui } from "@assistant-ui/react";
import { AcpAssistantProvider } from "@/components/assistant/AcpAssistantProvider";
import { AssistantChatView } from "@/components/assistant/AssistantChatView";
import type { Message } from "@/lib/message-types";

type Aui = ReturnType<typeof useAui>;

function ThreadRuntimeProbe({ onProbe }: { onProbe: (aui: Aui) => void }) {
  const aui = useAui();
  onProbe(aui);
  return null;
}

describe("community component thread & session bindings", () => {
  it("binds threadList adapter to assistant-ui runtime enabling thread switching and new session", async () => {
    const onNewSession = vi.fn();
    const onOpenConversation = vi.fn();

    const messages: Message[] = [
      { id: "u1", role: "user", content: "hello", timestamp: "12:00" },
    ];
    const conversations = [
      { conversationId: 101, sessionId: "101", agentId: "codex", title: "测试会话 1" },
      { conversationId: 202, sessionId: "202", agentId: "codex", title: "测试会话 2" },
    ];

    const probe: { current: Aui | null } = { current: null };
    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);

    await act(async () => {
      root.render(
        h(
          AcpAssistantProvider,
          {
            messages,
            isRunning: false,
            conversationId: 101,
            conversations,
            onSend: vi.fn(),
            onStop: vi.fn(),
            onNewSession,
            onOpenConversation,
            children: [
              h(ThreadRuntimeProbe, { key: "probe", onProbe: (aui) => { probe.current = aui; } }),
              h(AssistantChatView, {
                key: "chat",
                messages,
                agentName: "Codex",
                onSelectSuggestion: vi.fn(),
                onNewSession,
              }),
            ],
          },
        ),
      );
    });

    expect(probe.current).not.toBeNull();
    const aui = probe.current;
    if (!aui) throw new Error("runtime probe did not run");
    await act(async () => {
      await aui.threads().switchToThread("202");
    });
    expect(onOpenConversation).toHaveBeenCalledWith(202);

    await act(async () => {
      await aui.threads().switchToNewThread();
    });
    expect(onNewSession).toHaveBeenCalled();

    await act(async () => root.unmount());
    el.remove();
  });

  it("renders recovery action button when reasoning cache expired error occurs", async () => {
    const onNewSession = vi.fn();
    const messages: Message[] = [
      { id: "u1", role: "user", content: "继续上一轮", timestamp: "12:00" },
      {
        id: "a1",
        role: "assistant",
        content:
          "上游模型推理上下文已过期 (Reasoning Cache Expired)。\n\n> 💡 **原理说明**：上游推理模型服务端缓存超时。\n> 🚀 **解决方案**：请点击下方「+ 新会话」开启干净上下文。",
        timestamp: "12:01",
      },
    ];

    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);

    await act(async () => {
      root.render(
        h(
          AcpAssistantProvider,
          {
            messages,
            isRunning: false,
            onSend: vi.fn(),
            onStop: vi.fn(),
            onNewSession,
            children: h(AssistantChatView, {
              messages,
              agentName: "OpenCode",
              onSelectSuggestion: vi.fn(),
              onNewSession,
            }),
          },
        ),
      );
    });

    const html = el.innerHTML;
    expect(html).toContain("上游服务端思考缓存已超时失效");
    expect(html).toContain("立即开启新会话");

    const buttons = el.querySelectorAll("button");
    const recoveryBtn = Array.from(buttons).find((b) => b.textContent?.includes("立即开启新会话"));
    expect(recoveryBtn).toBeDefined();

    await act(async () => {
      recoveryBtn?.click();
    });

    expect(onNewSession).toHaveBeenCalled();

    await act(async () => root.unmount());
    el.remove();
  });
});
