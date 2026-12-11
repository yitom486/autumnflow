import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { MessagePrimitive, ThreadPrimitive, useAui, useAuiState, useMessagePartText, useSmooth } from "@assistant-ui/react";
import { AcpAssistantProvider } from "@/components/assistant/AcpAssistantProvider";
import { StableTextPart } from "@/components/assistant/StableTextPart";
import type { Message } from "@/lib/message-types";
import { useStudioStore } from "@/stores/useStudioStore";

let root: ReturnType<typeof createRoot> | undefined;
let element: HTMLDivElement | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  element?.remove();
  useStudioStore.getState().resetStudio();
});

it("keeps the same text runtime and DOM across tool insertions, then appends only new text", async () => {
  const seen: Array<{ runtime: unknown; text: string; shown: string }> = [];
  const Probe = () => {
    const aui = useAui();
    const runtime = useAuiState(() => aui.part);
    const part = useMessagePartText();
    // Exercise production smoothing; AcpMarkdown's test-mode shortcut would hide this regression.
    const smooth = useSmooth(part, { drainMs: 10, maxCharIntervalMs: 1 });
    seen.push({ runtime, text: part.text, shown: smooth.text });
    return <p data-text-part>{smooth.text}</p>;
  };
  const Text = () => <StableTextPart><Probe /></StableTextPart>;
  const components = { Text, Reasoning: () => null, tools: { Fallback: () => null } };
  const MessageView = () => <MessagePrimitive.Parts components={components} />;

  useStudioStore.getState().setActiveConversationId(1, { sessionId: "stable-text" });

  let currentMsg: Message = {
    id: "a1",
    role: "assistant",
    content: "阶段输出：已定位问题。",
    isStreaming: true,
    timestamp: "12:00",
  };

  element = document.createElement("div");
  document.body.appendChild(element);
  root = createRoot(element);

  const renderCurrent = () =>
    root!.render(
      <AcpAssistantProvider messages={[currentMsg]} isRunning={true} onSend={() => {}} onStop={() => {}}>
        <ThreadPrimitive.Messages components={{ AssistantMessage: MessageView, UserMessage: () => null }} />
      </AcpAssistantProvider>,
    );

  await act(async () => renderCurrent());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
  const node = element.querySelector("[data-text-part]");
  const first = seen.at(-1)!;
  expect(first.shown).toBe(first.text);
  for (let i = 1; i <= 3; i++) {
    currentMsg = {
      ...currentMsg,
      thought: "继续核对",
      toolCalls: Array.from({ length: i }, (_, index) => ({
        id: `t${index}`,
        title: "Read",
        status: "completed" as const,
      })),
    };
    await act(async () => renderCurrent());
    expect(element.querySelector("[data-text-part]")).toBe(node);
    expect(seen.at(-1)!.runtime).toBe(first.runtime);
    expect(node?.textContent).toBe(first.text);
  }
  currentMsg = { ...currentMsg, content: first.text + "现在修复。" };
  await act(async () => renderCurrent());
  expect(seen.at(-1)!.runtime).toBe(first.runtime);
  expect(node?.textContent?.startsWith(first.text)).toBe(true);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
  expect(node?.textContent).toBe(first.text + "现在修复。");
});
