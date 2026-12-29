import { describe, it, expect, vi, afterEach } from "vitest";
import { act, createElement as h, useEffect, type ComponentProps } from "react";
import { cleanupTestRoots, createTestRoot } from "../helpers/react-root";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AcpAssistantProvider } from "@/components/assistant/AcpAssistantProvider";
import { AcpComposer } from "@/components/assistant/AcpComposer";
import { PromptQueue } from "@/components/assistant/PromptQueue";
import { inboxItemsToQueuedPrompts } from "@/lib/durable-view-adapter";
import { sessionOf, useStudioStore } from "@/stores/useStudioStore";
import { sendSnippetToComposer, sendDropToComposer } from "@/lib/composer-bridge";
import { setStudio } from "../helpers/studio";

const realFetch = globalThis.fetch;

afterEach(async () => {
  await cleanupTestRoots();
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
  useStudioStore.getState().resetStudio();
});

function Harness(props: {
  isStreaming: boolean;
  onQueue: (text: string) => void;
  onSubmitPrompt?: (text: string) => void;
  initialText?: string;
  connected?: boolean;
  modes?: {
    currentModeId?: string;
    availableModes?: Array<{ id: string; name?: string; description?: string }>;
  } | null;
  onSetMode?: (modeId: string) => void;
}) {
  useEffect(() => {
    // 输入框的文本以 store 草稿为准：预置内容就写这一份。
    if (props.initialText) {
      useStudioStore.getState().setDraft(props.initialText);
    }
  }, []);
  return h(AcpComposer, {
    onSendAttachmentOnly: () => {},
    onClear: () => {},
    isStreaming: props.isStreaming,
    commands: [],
    supportImage: false,
    attachments: [],
    setAttachments: () => {},
    agentTitle: "Codex",
    configOptions: null,
    connected: props.connected ?? false,
    modes: props.modes ?? null,
    onSetMode: props.onSetMode,
    currentWorkspace: "D:/repo",
    onQueue: props.onQueue,
    onSubmitPrompt: props.onSubmitPrompt,
  } as unknown as ComponentProps<typeof AcpComposer>);
}

async function renderComposer(props: Partial<React.ComponentProps<typeof Harness>> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { el, root } = createTestRoot();
  await act(async () => {
    root.render(
      h(QueryClientProvider, { client: qc },
        h(AcpAssistantProvider, {
          messages: [],
          isRunning: Boolean(props.isStreaming),
          onSend: () => {},
          onStop: () => {},
          children: h(Harness, {
            isStreaming: false,
            onQueue: () => {},
            ...props,
          } as ComponentProps<typeof Harness>),
        }))
    );
  });
  return el;
}

function pressEnter(el: HTMLElement) {
  const textarea = el.querySelector("textarea") as HTMLTextAreaElement;
  expect(textarea).toBeTruthy();
  textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
}

/** Type into the composer the way a user does. */
function type(el: HTMLElement, value: string) {
  const textarea = el.querySelector("textarea") as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
  setter.call(textarea, value);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

function textareaValue(el: HTMLElement) {
  return (el.querySelector("textarea") as HTMLTextAreaElement).value;
}

describe("composer queue", () => {
  it("queues the prompt while the agent is working instead of sending it", async () => {
    const onQueue = vi.fn();
    const el = await renderComposer({ isStreaming: true, onQueue, initialText: "排队的这条" });
    await act(async () => pressEnter(el));
    expect(onQueue).toHaveBeenCalledWith("排队的这条");
    // The composer is emptied: the prompt now lives in the queue.
    expect((el.querySelector("textarea") as HTMLTextAreaElement).value).toBe("");
  });

  it("does not send the Enter that confirms an IME candidate", async () => {
    // 微信/搜狗等输入法在 compositionend 之后才发 Enter 的 keydown：此时 isComposing
    // 已经是 false，只剩 keyCode 229。这个 Enter 是"确认候选词"，不是"发送"——
    // 当成发送的话中文根本打不进去，字一出来就没了。
    const onSubmitPrompt = vi.fn();
    const el = await renderComposer({ isStreaming: false, onQueue: () => {}, onSubmitPrompt, initialText: "中文" });
    const textarea = el.querySelector("textarea") as HTMLTextAreaElement;
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true });
    Object.defineProperty(enter, "keyCode", { value: 229 });
    await act(async () => { textarea.dispatchEvent(enter); });
    expect(onSubmitPrompt).not.toHaveBeenCalled();
    expect(textareaValue(el)).toBe("中文");
  });

  it("hands the prompt to the app even when the agent is not working", async () => {
    // assistant-ui 的 composer.send() 在运行时就绪前是空操作：刷新页面后恢复会话的
    // 那段时间里按 Enter，消息会静默留在输入框里发不出去。所以发送一律走应用。
    const onSubmitPrompt = vi.fn();
    const el = await renderComposer({ isStreaming: false, onQueue: () => {}, onSubmitPrompt, initialText: "这条要发出去" });
    await act(async () => pressEnter(el));
    expect(onSubmitPrompt).toHaveBeenCalledWith("这条要发出去");
    expect(textareaValue(el)).toBe("");
  });

  it("shows what the app writes into this session's draft", async () => {
    // 发送失败时应用把提示词还回这个会话的草稿，composer 直接显示这一份。
    const el = await renderComposer();
    await act(async () => { setStudio({ sessionId: "s-1" }); });
    await act(async () => { useStudioStore.getState().setDraft("别把我弄丢了"); });
    expect(textareaValue(el)).toBe("别把我弄丢了");
  });
});

describe("composer draft", () => {
  it("keeps each session's own text when switching between them", async () => {
    const el = await renderComposer();
    await act(async () => { setStudio({ activeConversationId: 1, sessionId: "s-1" }); });
    await act(async () => type(el, "我刚打的字"));
    expect(textareaValue(el)).toBe("我刚打的字");

    // 切到另一个会话：那边是空的
    await act(async () => { setStudio({ activeConversationId: 2, sessionId: "s-2" }); });
    expect(textareaValue(el)).toBe("");

    // 切回来：自己的字还在
    await act(async () => { setStudio({ activeConversationId: 1, sessionId: "s-1" }); });
    expect(textareaValue(el)).toBe("我刚打的字");
  });

  it("does not bring back what the user cleared themselves", async () => {
    const el = await renderComposer();
    await act(async () => { setStudio({ activeConversationId: 1, sessionId: "s-1" }); });
    await act(async () => type(el, "先写点东西"));
    await act(async () => type(el, ""));
    expect(textareaValue(el)).toBe("");
    await act(async () => { setStudio({ activeConversationId: 2, sessionId: "s-2" }); });
    expect(textareaValue(el)).toBe("");
  });

  it("does not bring back a prompt that was already sent", async () => {
    const el = await renderComposer();
    await act(async () => { setStudio({ activeConversationId: 1, sessionId: "s-1" }); });
    await act(async () => type(el, "发出去的消息"));
    await act(async () => pressEnter(el));
    expect(textareaValue(el)).toBe("");
    await act(async () => { setStudio({ activeConversationId: 2, sessionId: "s-2" }); });
    expect(textareaValue(el)).toBe("");
  });
});

describe("composer permission mode passthrough", () => {
  it("renders native session modes verbatim in the more popover and forwards changes via onSetMode", async () => {
    const onSetMode = vi.fn();
    const el = await renderComposer({
      connected: true,
      modes: {
        currentModeId: "auto",
        availableModes: [
          { id: "read-only", name: "Read Only" },
          { id: "auto", name: "Auto" },
          { id: "full-access", name: "Full Access", description: "Full host access without approval prompts" },
        ],
      },
      onSetMode,
    });
    expect(el.querySelector('[data-testid="composer-permission"]')).toBeNull();
    await act(async () => {
      (el.querySelector('[data-testid="composer-more"]') as HTMLButtonElement).click();
    });
    const dialog = el.querySelector('[role="dialog"][aria-label="更多输入选项"]');
    expect(dialog).toBeTruthy();
    const select = dialog?.querySelector("select") as HTMLSelectElement;
    expect(select?.value).toBe("auto");
    const optionLabels = Array.from(select.options).map((o) => o.textContent);
    expect(optionLabels).toEqual(["Read Only", "Auto", "Full Access"]);

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!;
      setter.call(select, "full-access");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onSetMode).toHaveBeenCalledWith("full-access");
  });

  it("appends code snippets and dropped text to live typed drafts without stale-closure clobbering or cross-session leaks", async () => {
    let resolveRead!: (res: Response) => void;
    globalThis.fetch = vi.fn(() => new Promise<Response>((resolve) => {
      resolveRead = resolve;
    })) as unknown as typeof fetch;

    const el = await renderComposer();
    await act(async () => { setStudio({ activeConversationId: 1, sessionId: "s-1" }); });
    // Type into composer after mount (this previously remained invisible to the stale window listener closure)
    await act(async () => type(el, "请帮我排查这个报错："));

    await act(async () => {
      sendSnippetToComposer({
        path: "src/app.ts",
        fromLine: 10,
        toLine: 12,
        code: "throw new Error('boom');",
      });
    });

    // Live draft must preserve what the user typed before the snippet arrived
    expect(sessionOf(useStudioStore.getState(), "1").draft).toContain("请帮我排查这个报错：");
    expect(sessionOf(useStudioStore.getState(), "1").draft).toContain("src/app.ts");

    // Switch to session 2 BEFORE the async file read finishes
    await act(async () => { setStudio({ activeConversationId: 2, sessionId: "s-2" }); });
    await act(async () => type(el, "会话二的独立草稿"));

    await act(async () => {
      resolveRead({
        ok: true,
        json: async () => ({
          ok: true,
          repo: "D:/repo",
          file: "src/app.ts",
          mimeType: "text/plain",
          size: 24,
          text: "throw new Error('boom');",
          truncated: false,
        }),
      } as unknown as Response);
      await Promise.resolve();
    });

    // Async attachment must land on session 1, never leaking into session 2
    expect(sessionOf(useStudioStore.getState(), "1").attachments.some((a) => a.mention?.path === "src/app.ts")).toBe(true);
    expect(sessionOf(useStudioStore.getState(), "2").attachments).toHaveLength(0);
    expect(sessionOf(useStudioStore.getState(), "2").draft).toBe("会话二的独立草稿");

    // Drag-drop text onto session 2 also appends to live typed draft without clobbering
    await act(async () => {
      sendDropToComposer({ text: "补充信息" });
      await Promise.resolve();
    });
    expect(sessionOf(useStudioStore.getState(), "2").draft).toBe("会话二的独立草稿 补充信息");
  });

  it("dismisses open composer popovers when switching conversations", async () => {
    const el = await renderComposer({
      connected: true,
      modes: {
        currentModeId: "auto",
        availableModes: [{ id: "auto", name: "Auto" }],
      },
    });
    await act(async () => { setStudio({ activeConversationId: 1, sessionId: "s-1" }); });
    await act(async () => {
      (el.querySelector('[data-testid="composer-more"]') as HTMLButtonElement).click();
    });
    expect(el.querySelector('[role="dialog"][aria-label="更多输入选项"]')).toBeTruthy();

    await act(async () => { setStudio({ activeConversationId: 2, sessionId: "s-2" }); });
    expect(el.querySelector('[role="dialog"][aria-label="更多输入选项"]')).toBeNull();
  });
});

describe("queued prompt multimodal editing and thumbnail restoration", () => {
  it("restores image preview thumbnails from block.data even when item.images is deduped", () => {
    const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const prompts = inboxItemsToQueuedPrompts([
      {
        submissionId: 7,
        requestId: "req-7",
        text: "看这张图",
        displayText: "看这张图",
        blocks: [
          { type: "text", text: "看这张图" },
          { type: "image", data: tinyPng, mimeType: "image/png", name: "shot.png" },
        ],
        images: [],
        createdAt: 1000,
      },
    ]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.attachments).toHaveLength(1);
    expect(prompts[0]?.attachments?.[0]?.preview).toBe(`data:image/png;base64,${tinyPng}`);
  });

  it("supports pasting images, removing attachments, and saving image-only queued prompts in PromptQueue", async () => {
    const onChangeQueue = vi.fn(async () => true);
    const tinyBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const pastedFile = new File([tinyBytes], "clip.png", { type: "image/png" });
    const { el, root } = createTestRoot();

    await act(async () => {
      root.render(
        h(PromptQueue, {
          onSendAttachmentOnly: () => {},
          onClear: () => {},
          isStreaming: true,
          commands: [],
          supportImage: true,
          attachments: [],
          setAttachments: () => {},
          agentTitle: "Codex",
          onChangeQueue,
          queuedPrompts: [
            {
              id: "12",
              text: "原排队消息",
              createdAt: 1000,
              attachments: [
                {
                  id: "old-att",
                  name: "old.png",
                  mimeType: "image/png",
                  size: 10,
                  preview: "data:image/png;base64,AAAA",
                  block: { type: "image", data: "AAAA", mimeType: "image/png", name: "old.png" },
                },
              ],
            },
          ],
        }),
      );
    });

    // Open inline editor
    await act(async () => {
      (el.querySelector('button[aria-label="编辑排队消息"]') as HTMLButtonElement).click();
    });
    expect(el.querySelectorAll('[data-testid="queue-edit-attachment"]')).toHaveLength(1);

    // Paste a screenshot into the edit textarea
    const editorTextarea = el.querySelector('textarea[aria-label="编辑消息内容"]') as HTMLTextAreaElement;
    expect(editorTextarea).toBeTruthy();
    await act(async () => {
      const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as unknown as ClipboardEvent;
      Object.defineProperty(pasteEvent, "clipboardData", {
        value: {
          files: [pastedFile],
          items: [],
        },
      });
      editorTextarea.dispatchEvent(pasteEvent);
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(el.querySelectorAll('[data-testid="queue-edit-attachment"]')).toHaveLength(2);

    // Remove the old attachment and clear text to verify image-only save is enabled
    await act(async () => {
      (el.querySelector('button[aria-label="移除附件 old.png"]') as HTMLButtonElement).click();
    });
    expect(el.querySelectorAll('[data-testid="queue-edit-attachment"]')).toHaveLength(1);

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(editorTextarea, "");
      editorTextarea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const saveBtn = Array.from(el.querySelectorAll("button")).find((b) => b.textContent?.trim() === "保存")!;
    expect(saveBtn.disabled).toBe(false);
    await act(async () => {
      saveBtn.click();
    });

    expect(onChangeQueue).toHaveBeenCalledTimes(1);
    const payload = (onChangeQueue.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(payload).toMatchObject({
      action: "edit",
      submissionId: 12,
      text: "",
      previous: "原排队消息",
    });
    expect(payload.blocks).toHaveLength(1);
    expect((payload.blocks as Array<{ type: string; name?: string }>)[0]).toMatchObject({
      type: "image",
      name: "clip.png",
    });
  });
});
