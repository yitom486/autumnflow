import { describe, it, expect, beforeEach } from "vitest";
import { activeKey, sessionOf, useStudioStore } from "../../src/stores/useStudioStore";
import { view } from "../helpers/studio";

beforeEach(() => {
  useStudioStore.getState().resetStudio();
});

describe("useStudioStore (slim client-local UI store)", () => {
  it("holds active runtime pointer, session mirror, and auth flags", () => {
    const s = useStudioStore.getState();
    s.setActiveAgentId("claude");
    s.setSessionId("sess-1");
    s.setAuthOk("claude", true);
    const cur = useStudioStore.getState();
    expect(cur.activeAgentId).toBe("claude");
    expect(cur.sessionId).toBe("sess-1");
    expect(cur.authOk).toEqual({ claude: true });
  });

  it("tracks per-conversation draft, attachments, disclosure, scroll, and reveal offsets", () => {
    const s = useStudioStore.getState();
    s.setActiveConversationId(42, { agentId: "codex", sessionId: "ext-42" });
    s.setDraft("检查一下 Durable 落盘");
    s.setUiOpen("42", "m1:reasoning", true);
    s.setRevealed("42", "m1:text", 128);
    s.setScroll("42", { top: 320, pinned: false });
    s.setVisibleMessageCount("42", 80);

    expect(activeKey(useStudioStore.getState())).toBe("42");
    expect(view().draft).toBe("检查一下 Durable 落盘");
    expect(view().ui.open["m1:reasoning"]).toBe(true);
    expect(view().ui.revealed["m1:text"]).toBe(128);
    expect(view().ui.scroll).toEqual({ top: 320, pinned: false });
    expect(view().ui.visibleMessageCount).toBe(80);

    s.clearSessionUi("42");
    expect(view().draft).toBe("");
    expect(view().ui.open).toEqual({});
  });

  it("enforces an isolation boundary on agent switch without destroying persisted conversation UI buckets", () => {
    const s = useStudioStore.getState();
    s.setActiveAgentId("deepseek");
    s.setActiveConversationId(10, { agentId: "deepseek", sessionId: "deep-session" });
    s.setDraft("深度推理草稿");
    s.setBusy(true);

    s.setActiveAgentId("opencode");
    const cur = useStudioStore.getState();
    expect(cur.activeAgentId).toBe("opencode");
    expect(cur.activeConversationId).toBeNull();
    expect(cur.sessionId).toBeNull();
    expect(cur.busy).toBe(false);
    expect(view().draft).toBe("");
    // The previous conversation's local UI bucket stays intact when returning later.
    expect(sessionOf(cur, "10").draft).toBe("深度推理草稿");
  });

  it("manages local modal visibility and response busy state cleanly", () => {
    const s = useStudioStore.getState();
    s.setAuthOpen(true);
    s.setSettingsOpen(true);
    s.setProvidersOpen(true);
    s.setModelsOpen(true);
    s.setRespondingId("perm-1");
    const cur = useStudioStore.getState();
    expect(cur.authOpen).toBe(true);
    expect(cur.settingsOpen).toBe(true);
    expect(cur.providersOpen).toBe(true);
    expect(cur.modelsOpen).toBe(true);
    expect(cur.respondingId).toBe("perm-1");

    s.resetStudio();
    const after = useStudioStore.getState();
    expect(after.authOpen).toBe(false);
    expect(after.settingsOpen).toBe(false);
    expect(after.respondingId).toBeNull();
  });

  it("does not mirror server-authoritative collections (messages/threads/pendingPerms/models)", () => {
    const cur = useStudioStore.getState() as unknown as Record<string, unknown>;
    expect("threads" in cur).toBe(false);
    expect("pendingPerms" in cur).toBe(false);
    expect("pendingElic" in cur).toBe(false);
    expect("models" in cur).toBe(false);
    expect("configOptions" in cur).toBe(false);
    expect("availableCommands" in cur).toBe(false);
    expect("quota" in cur).toBe(false);
    expect("messages" in view()).toBe(false);
    expect("queuedPrompts" in view()).toBe(false);
  });
});
