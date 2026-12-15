import { describe, it, expect } from "vitest";
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { AcpAssistantProvider } from "@/components/assistant/AcpAssistantProvider";
import { AssistantChatView } from "@/components/assistant/AssistantChatView";
import { CommandPreview, stripShellWrapper } from "@/components/assistant/ToolActivityPanel";
import type { Message } from "@/lib/message-types";
import {
  firstLines,
  isDiffText,
  lastLines,
  resolveWidgetKey,
  toolCommand,
  toolPath,
  toolText,
  isRawToolCallId,
  resolveToolDisplayTitle,
} from "@/components/assistant/tool-widget-utils";

describe("tool widget utils & Bug #1/#2 regression guards", () => {
  it("resolves kinds first, then names, then titles", () => {
    expect(resolveWidgetKey({ title: "x", kind: "execute" })).toBe("terminal");
    expect(resolveWidgetKey({ title: "x", kind: "edit" })).toBe("file-edit");
    expect(resolveWidgetKey({ title: "x", kind: "read" })).toBe("file-read");
    expect(resolveWidgetKey({ title: "x", kind: "search" })).toBe("search");
    expect(resolveWidgetKey({ title: "x", kind: "other" })).toBeNull();
    expect(resolveWidgetKey({ title: "run tests", name: "run_command" })).toBe("terminal");
    expect(resolveWidgetKey({ title: "View", name: "view_file" })).toBe("file-read");
    expect(resolveWidgetKey({ title: "Grep", name: "grep_search" })).toBe("search");
    expect(resolveWidgetKey({ title: "npm run build" })).toBe("terminal");
    expect(resolveWidgetKey({ title: "read notes" })).toBe("file-read");
    expect(resolveWidgetKey({ title: "do something vague" })).toBeNull();

    // camelCase / OpenCode tools
    expect(resolveWidgetKey({ title: "call_123", name: "readFile" })).toBe("file-read");
    expect(resolveWidgetKey({ title: "call_123", name: "listFiles" })).toBe("file-read");
    expect(resolveWidgetKey({ title: "call_123", name: "executeCommand" })).toBe("terminal");
    expect(resolveWidgetKey({ title: "call_123", name: "bash" })).toBe("terminal");
    expect(resolveWidgetKey({ title: "call_123", name: "searchFiles" })).toBe("search");
  });

  it("identifies raw machine toolCallIds vs human-readable titles", () => {
    expect(isRawToolCallId("call_01a12aca9593765283055503134294c8")).toBe(true);
    expect(isRawToolCallId("tc-1791719322-a9b1")).toBe(true);
    expect(isRawToolCallId("Tool call")).toBe(true);
    expect(isRawToolCallId("读取文件: package.json")).toBe(false);
    expect(isRawToolCallId("Get-ChildItem -Recurse")).toBe(false);
    expect(isRawToolCallId("")).toBe(false);
  });

  it("resolves friendly display titles when title is a raw toolCallId or empty", () => {
    expect(
      resolveToolDisplayTitle({
        id: "call_01a12aca9593765283055503134294c8",
        title: "call_01a12aca9593765283055503134294c8",
        name: "readFile",
        rawInput: { path: "package.json" },
      }),
    ).toBe("读取文件: package.json");

    expect(
      resolveToolDisplayTitle({
        id: "call_01a12aca9e1376de89e7a93e1faff70e",
        title: "call_01a12aca9e1376de89e7a93e1faff70e",
        name: "listFiles",
        rawInput: { directory: "src" },
      }),
    ).toBe("浏览目录: src");

    expect(
      resolveToolDisplayTitle({
        id: "call_01a12aca9ef67101b765938f32d4d5c5",
        title: "call_01a12aca9ef67101b765938f32d4d5c5",
        name: "bash",
        rawInput: { command: "npm test" },
      }),
    ).toBe("执行命令: npm test");

    expect(
      resolveToolDisplayTitle({
        id: "call_01a12acaa0737721b570c076e3552e12",
        title: "Running tool: view_file (server/index.ts)",
        name: "view_file",
      }),
    ).toBe("Running tool: view_file (server/index.ts)");

    expect(
      resolveToolDisplayTitle({
        id: "call_01a12acaafd576e299dc4e521efd5f52",
        title: "call_01a12acaafd576e299dc4e521efd5f52",
      }),
    ).toBe("工具调用 (call_01a…)");
  });

  it("extracts paths and commands without misclassifying non-terminal tools (Bug #1)", () => {
    expect(toolPath({ title: "read src/App.tsx", locations: [{ path: "a/b.ts" }] })).toBe("a/b.ts");
    expect(toolPath({ title: "open file", rawInput: { file: "c/d.py" } })).toBe("c/d.py");
    expect(toolPath({ title: "read src/App.tsx" })).toBe("src/App.tsx");
    expect(toolPath({ title: "do vague thing" })).toBeNull();
    expect(toolCommand({ title: "fallback", rawInput: { CommandLine: "npm test" } })).toBe("npm test");
    // Non-terminal tool must NOT fall back to tc.title as a shell command
    expect(toolCommand({ title: "read_file package.json", kind: "read", rawInput: {} })).toBe("");
    expect(toolCommand({ title: "do vague thing", rawInput: {} })).toBe("");
    // Terminal tool without rawInput.command may still fall back to its title
    expect(toolCommand({ title: "git status", kind: "execute", rawInput: {} })).toBe("git status");
  });

  it("stringifies payloads with a cap and detects diffs", () => {
    expect(toolText("abc")).toBe("abc");
    expect(toolText(42)).toBe("42");
    expect(toolText(null)).toBe("");
    expect(toolText("x".repeat(5000), 100)).toContain("truncated");
    expect(firstLines("a\nb\nc", 2).shown).toBe("a\nb");
    expect(lastLines("a\nb\nc", 2).shown).toBe("b\nc");
    expect(isDiffText("@@ -1 +1 @@\n-foo\n+bar")).toBe(true);
    expect(isDiffText("just some log output")).toBe(false);
  });

  it("collapses a long command preview to 10 lines and expands on demand", async () => {
    const command = Array.from({ length: 15 }, (_, i) => `line ${i + 1}`).join("\n");
    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);

    await act(async () => {
      root.render(h(CommandPreview, { command }));
    });

    expect(el.textContent).toContain("line 10");
    expect(el.textContent).not.toContain("line 11");
    const toggle = Array.from(el.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("展开全部（15 行）"));
    expect(toggle).toBeTruthy();
    await act(async () => (toggle as HTMLButtonElement).click());
    expect(el.textContent).toContain("line 15");
    expect(el.textContent).toContain("收起命令");

    await act(async () => root.unmount());
    el.remove();
  });

  it("never renders open-in-terminal button for read/search tools in AssistantChatView (Bug #1 UI)", async () => {
    const messages: Message[] = [
      {
        id: "m-bug1",
        role: "assistant",
        content: "已检查文件",
        timestamp: "10:00",
        toolCalls: [
          {
            id: "tc-read",
            title: "view_file src/App.tsx",
            kind: "read",
            status: "completed",
            rawInput: { path: "src/App.tsx" },
            rawOutput: "const a = 1;",
          },
          {
            id: "tc-exec",
            title: "run tests",
            kind: "execute",
            status: "completed",
            rawInput: { command: "bun test" },
            rawOutput: "ok",
          },
        ],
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
            onSend: () => {},
            onStop: () => {},
            children: h(AssistantChatView, { messages, agentName: "Codex", onSelectSuggestion: () => {} }),
          },
        ),
      );
    });
    const groupBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("工作记录"),
    );
    expect(groupBtn).toBeTruthy();
    await act(async () => groupBtn!.click());

    // Only the terminal tool should expose "终端打开", NEVER the file-read tool
    const openTermBtns = Array.from(el.querySelectorAll("button")).filter((b) =>
      b.textContent?.includes("终端打开"),
    );
    expect(openTermBtns).toHaveLength(1);
    await act(async () => root.unmount());
    el.remove();
  });

  it("strips redundant zsh/bash -lc wrappers for cleaner collapsed terminal row titles", () => {
    expect(stripShellWrapper(`/usr/bin/zsh -lc "git status --short --branch"`)).toBe(
      "git status --short --branch",
    );
    expect(stripShellWrapper(`/bin/bash -c 'echo hello'`)).toBe("echo hello");
    expect(stripShellWrapper("bun test")).toBe("bun test");
  });
});
