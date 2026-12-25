import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearErrors, reportError, subscribeErrors, type AppError } from "../../src/lib/error-bus";
import { ErrorToast } from "../../src/components/ErrorToast";
import { FsApiError, fsWatch } from "../../src/lib/fs-api";
import { SessionSettingsModal } from "../../src/components/universal/SessionSettingsModal";

describe("fsWatch fatal 4xx handling, ErrorBus dedup, ErrorToast dismiss, and SessionSettingsModal MCP validation", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearErrors();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
    clearErrors();
    document.body.innerHTML = "";
  });

  it("stops fsWatch immediately on HTTP 400 (non-existent cwd) and preserves server error message without looping", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: false, error: "cwd 不存在" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const observedErrors: AppError[][] = [];
    const unsub = subscribeErrors((list) => observedErrors.push(list));
    const fatalCalls: FsApiError[] = [];

    const stop = fsWatch("D:/non-existent-workspace", () => {}, {
      onFatalError: (err) => fatalCalls.push(err),
    });

    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(15_000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fatalCalls).toHaveLength(1);
    expect(fatalCalls[0]).toBeInstanceOf(FsApiError);
    expect(fatalCalls[0]?.status).toBe(400);
    expect(fatalCalls[0]?.message).toBe("cwd 不存在");
    // Handled inline by caller: no global toast spam.
    expect(observedErrors.at(-1) ?? []).toHaveLength(0);

    stop();
    unsub();
  });

  it("reports non-retryable fsWatch error once when no onFatalError handler is provided", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: false, error: "cwd 不是目录" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    let current: AppError[] = [];
    const unsub = subscribeErrors((list) => {
      current = list;
    });

    const stop = fsWatch("D:/file-not-dir", () => {});
    await vi.advanceTimersByTimeAsync(10_000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(current).toHaveLength(1);
    expect(current[0]?.source).toBe("文件监听已停止");
    expect(current[0]?.message).toBe("cwd 不是目录");

    stop();
    unsub();
  });

  it("deduplicates repeated identical errors in ErrorBus and closes on a single × click in ErrorToast", async () => {
    for (let i = 0; i < 8; i += 1) {
      reportError("文件监听断开，稍后重连", new Error("watch HTTP 500"));
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<ErrorToast />);
      });

      const dismissButtons = host.querySelectorAll('button[aria-label="关闭报错提示"]');
      expect(dismissButtons).toHaveLength(1);
      expect(host.textContent).toContain("×8");
      expect(host.textContent).toContain("watch HTTP 500");

      await act(async () => {
        (dismissButtons[0] as HTMLButtonElement).click();
      });

      expect(host.querySelectorAll('button[aria-label="关闭报错提示"]')).toHaveLength(0);
      expect(host.textContent).toBe("");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("SessionSettingsModal accepts BOM + { mcpServers } object format, rejects invalid items, and resets on reopen", async () => {
    const onCreate = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <SessionSettingsModal
            isOpen
            onClose={() => {}}
            onCreate={onCreate}
            busy={false}
            defaultCwdHint="D:/demo"
            supportsAdditionalDirs={false}
            supportsMcpHttp
          />,
        );
      });

      const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
      const submitBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("创建会话"),
      ) as HTMLButtonElement;

      // BOM-prefixed standard { mcpServers: { ... } } object map should normalize cleanly
      const bomPayload = `\uFEFF${JSON.stringify({
        mcpServers: {
          "wechat-archive-A": { command: "python", args: ["server.py", "--chat", "A"] },
          "wechat-archive-B": { command: "python", args: ["server.py", "--chat", "B"] },
        },
      })}`;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
        setter?.call(textarea, bomPayload);
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        submitBtn.click();
      });

      expect(onCreate).toHaveBeenCalledTimes(1);
      expect(onCreate.mock.calls[0]?.[0].mcpServers).toEqual([
        { name: "wechat-archive-A", command: "python", args: ["server.py", "--chat", "A"] },
        { name: "wechat-archive-B", command: "python", args: ["server.py", "--chat", "B"] },
      ]);

      // Missing command/url should fail loudly with an alert
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
        setter?.call(textarea, JSON.stringify([{ name: "broken-entry" }]));
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        submitBtn.click();
      });
      expect(onCreate).toHaveBeenCalledTimes(1);
      expect(host.querySelector('[role="alert"]')?.textContent).toContain("缺少 command 或 url");

      // Reopening modal resets mcpJson back to "[]"
      await act(async () => {
        root.render(
          <SessionSettingsModal
            isOpen={false}
            onClose={() => {}}
            onCreate={onCreate}
            busy={false}
            defaultCwdHint="D:/demo"
            supportsAdditionalDirs={false}
            supportsMcpHttp
          />,
        );
      });
      await act(async () => {
        root.render(
          <SessionSettingsModal
            isOpen
            onClose={() => {}}
            onCreate={onCreate}
            busy={false}
            defaultCwdHint="D:/demo"
            supportsAdditionalDirs={false}
            supportsMcpHttp
          />,
        );
      });
      const resetTextarea = host.querySelector("textarea") as HTMLTextAreaElement;
      expect(resetTextarea.value).toBe("[]");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
