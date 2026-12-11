import { describe, it, expect, afterEach } from "vitest";
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { toChatImage } from "@/lib/universal-api";
import { freezeMessage } from "@/lib/threads";
import type { Message } from "@/lib/message-types";
import { AcpAssistantProvider } from "@/components/assistant/AcpAssistantProvider";
import { AssistantChatView } from "@/components/assistant/AssistantChatView";

afterEach(() => {
  document.body.innerHTML = "";
});

async function renderChat(messages: Message[]) {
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
          onSend: () => {},
          onStop: () => {},
          children: h(AssistantChatView, {
            messages,
            agentName: "Codex",
            onSelectSuggestion: () => {},
          }),
        },
      ),
    );
    await new Promise((r) => setTimeout(r, 50));
  });
  return { el, root };
}

describe("chat images and SVG", () => {
  it("normalizes image blocks and rejects unsafe sources", () => {
    expect(toChatImage({ type: "image", data: "aGVsbG8=", mimeType: "image/png" })).toMatchObject({
      src: "data:image/png;base64,aGVsbG8=",
      mimeType: "image/png",
    });
    expect(toChatImage({ type: "image", url: "https://x.com/a.png" })).toMatchObject({
      src: "https://x.com/a.png",
    });
    expect(toChatImage({ type: "image", data: "x", mimeType: "image/svg+xml" })?.src).toContain(
      "image/svg+xml",
    );
    expect(toChatImage({ type: "image", url: "javascript:alert(1)" })).toBeNull();
    expect(toChatImage(null)).toBeNull();
    expect(toChatImage({ type: "text", text: "hi" })).toBeNull();
  });

  it("freezeMessage strips images like tool calls (storage policy)", () => {
    const f = freezeMessage({
      id: "a",
      role: "assistant",
      content: "hi",
      timestamp: "t",
      images: [{ src: "data:image/png;base64,xxxx", mimeType: "image/png" }],
    } as Message);
    expect(f.images).toBeUndefined();
  });

  it("renders agent images with a lightbox", async () => {
    const { el, root } = await renderChat([
      {
        id: "a5",
        role: "assistant",
        content: "看这张图",
        timestamp: "03:19",
        images: [{ src: "https://example.com/a.png", mimeType: "image/png" }],
      },
    ]);
    const img = el.querySelector("img");
    expect(img).toBeTruthy();
    await act(async () => {
      (img as HTMLElement).closest("button")!.click();
    });
    expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    root.unmount();
    el.remove();
  });

  it("renders markdown images, blocks unsafe schemes and links", async () => {
    const { el, root } = await renderChat([
      {
        id: "a6",
        role: "assistant",
        timestamp: "03:20",
        content:
          "![ok](https://example.com/b.png)\n\n![evil](javascript:alert(1))\n\n[evil](javascript:alert(1))",
      },
    ]);
    const imgs = el.querySelectorAll("img");
    expect(imgs.length).toBe(1);
    expect(imgs[0].getAttribute("src")).toBe("https://example.com/b.png");
    expect(el.innerHTML).not.toContain("javascript:");
    root.unmount();
    el.remove();
  });
});
