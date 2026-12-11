import type { Attachment } from "@/lib/universal-api";
import { describe, it, expect, afterEach } from "vitest";
import { activeKey, sessionOf, useStudioStore } from "@/stores/useStudioStore";
import { view } from "../helpers/studio";

// 客户端本地会话 UI 槽位隔离：切会话、切运行时时草稿/附件/折叠/分页互不干扰。
describe("session client UI isolation", () => {
  afterEach(() => {
    useStudioStore.getState().resetStudio();
  });

  it("isolates composer drafts and attachments across conversations", () => {
    useStudioStore.getState().setActiveConversationId(101, { agentId: "codex", sessionId: "s-101" });
    useStudioStore.getState().setDraft("A 会话草稿");
    useStudioStore.getState().setAttachments([
      { id: "att-1", name: "a.ts", mimeType: "text/plain", size: 12, block: { type: "text", text: "a" } } satisfies Attachment,
    ]);

    useStudioStore.getState().setActiveConversationId(202, { agentId: "codex", sessionId: "s-202" });
    expect(view().draft).toBe("");
    expect(view().attachments).toEqual([]);

    useStudioStore.getState().setDraft("B 会话草稿");
    const st = useStudioStore.getState();
    expect(sessionOf(st, "101").draft).toBe("A 会话草稿");
    expect(sessionOf(st, "101").attachments).toHaveLength(1);
    expect(sessionOf(st, "202").draft).toBe("B 会话草稿");
  });

  it("preserves disclosure open state and scroll position when switching away and back", () => {
    useStudioStore.getState().setActiveConversationId(1, { agentId: "codex", sessionId: "s-1" });
    useStudioStore.getState().setUiOpen("1", "msg-1:activity", true);
    useStudioStore.getState().setScroll("1", { top: 480, pinned: false });

    useStudioStore.getState().setActiveConversationId(2, { agentId: "codex", sessionId: "s-2" });
    expect(view().ui.open["msg-1:activity"]).toBeUndefined();
    expect(view().ui.scroll).toBeNull();

    useStudioStore.getState().setActiveConversationId(1, { agentId: "codex", sessionId: "s-1" });
    expect(view().ui.open["msg-1:activity"]).toBe(true);
    expect(view().ui.scroll).toEqual({ top: 480, pinned: false });
  });

  it("keeps each conversation's loaded history page count isolated", () => {
    useStudioStore.getState().setActiveConversationId(11);
    const first = activeKey(useStudioStore.getState());
    useStudioStore.getState().setVisibleMessageCount(first, 90);

    useStudioStore.getState().setActiveConversationId(22);
    const second = activeKey(useStudioStore.getState());
    expect(sessionOf(useStudioStore.getState(), second).ui.visibleMessageCount).toBeUndefined();

    useStudioStore.getState().setVisibleMessageCount(second, 60);
    const state = useStudioStore.getState();
    expect(sessionOf(state, first).ui.visibleMessageCount).toBe(90);
    expect(sessionOf(state, second).ui.visibleMessageCount).toBe(60);
  });

  it("switching active agent resets draft pointer without wiping another conversation's UI bucket", () => {
    useStudioStore.getState().setActiveAgentId("codex");
    useStudioStore.getState().setActiveConversationId(77, { agentId: "codex", sessionId: "s-77" });
    useStudioStore.getState().setDraft("保留给 codex 77");

    useStudioStore.getState().setActiveAgentId("opencode");
    expect(useStudioStore.getState().activeConversationId).toBeNull();
    expect(view().draft).toBe("");
    expect(sessionOf(useStudioStore.getState(), "77").draft).toBe("保留给 codex 77");
  });
});
