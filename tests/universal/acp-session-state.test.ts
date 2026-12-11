import { describe, expect, it } from "vitest";
import { applyArtifactUpdate, type SessionArtifact } from "../../shared/acp-session-state";
import { freezeMessage, mergeAssistantTurns } from "../../src/lib/threads";

describe("official session artifact & merge semantics", () => {
  it("retains first-seen compaction placement, replacement, omission and explicit null clearing", () => {
    let entries: SessionArtifact[] = [];
    entries = applyArtifactUpdate(entries, {
      sessionUpdate: "compaction_summary_chunk",
      compactionId: "c",
      content: { type: "text", text: "old" },
    });
    entries = applyArtifactUpdate(entries, {
      sessionUpdate: "plan_update",
      plan: { type: "markdown", planId: "p", content: "plan" },
    });
    entries = applyArtifactUpdate(entries, {
      sessionUpdate: "compaction_update",
      compactionId: "c",
      status: "completed",
      summary: [{ type: "text", text: "replacement" }],
      error: "error",
    });
    entries = applyArtifactUpdate(entries, {
      sessionUpdate: "compaction_update",
      compactionId: "c",
      status: "completed",
      error: null,
    });
    expect(entries[0]).toMatchObject({
      kind: "compaction",
      value: { status: "completed", summary: [{ text: "replacement" }], error: null },
    });
    entries = applyArtifactUpdate(entries, {
      sessionUpdate: "compaction_update",
      compactionId: "c",
      status: "completed",
      summary: null,
    });
    expect(entries[0]).toMatchObject({ value: { summary: null } });
    expect(entries[1].kind).toBe("plan");
    expect(applyArtifactUpdate(entries, { sessionUpdate: "plan_removed", planId: "p" })).toHaveLength(1);
  });

  it("handles session-message upserts/chunks and retains known identities on null", () => {
    let entries = applyArtifactUpdate([], {
      sessionUpdate: "session_message",
      messageId: "m",
      senderSessionId: "child",
      recipientSessionId: "parent",
      content: [{ type: "text", text: "old" }],
    });
    entries = applyArtifactUpdate(entries, {
      sessionUpdate: "session_message_chunk",
      messageId: "m",
      content: { type: "text", text: "append" },
    });
    entries = applyArtifactUpdate(entries, {
      sessionUpdate: "session_message",
      messageId: "m",
      senderSessionId: null,
      content: [],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      value: { senderSessionId: "child", recipientSessionId: "parent", content: [] },
    });
  });

  it("updates subagent snapshots and clears child mutation permissions on null", () => {
    let entries = applyArtifactUpdate([], {
      sessionUpdate: "subagent_update",
      sessionId: "child",
      title: "Task",
      state: { state: "running" },
      capabilities: { cancel: {} },
    });
    entries = applyArtifactUpdate(entries, {
      sessionUpdate: "subagent_update",
      sessionId: "child",
      state: { state: "idle" },
    });
    expect(entries[0]).toMatchObject({
      value: { title: "Task", state: { state: "idle" }, capabilities: { cancel: {} } },
    });
    entries = applyArtifactUpdate(entries, {
      sessionUpdate: "subagent_update",
      sessionId: "child",
      capabilities: null,
      title: null,
    });
    expect(entries[0]).toMatchObject({ value: { title: null, capabilities: null } });
  });

  it("preserves non-text content and artifacts across turn merges without persisting binary payloads", () => {
    const resource = { type: "resource_link" as const, uri: "https://example.org/docs", name: "Docs" };
    const artifact: SessionArtifact = {
      kind: "plan",
      value: { type: "markdown", planId: "p", content: "Plan" },
    };
    const merged = mergeAssistantTurns([
      { id: "a", role: "assistant" as const, content: "", contentBlocks: [resource] },
      { id: "b", role: "assistant" as const, content: "", artifacts: [artifact] },
    ]);
    expect(merged[0]).toMatchObject({ contentBlocks: [resource], artifacts: [artifact] });
    const frozen = freezeMessage({
      ...merged[0],
      timestamp: "now",
      contentBlocks: [resource, { type: "audio", data: "AA==", mimeType: "audio/wav" }],
    });
    expect(frozen.contentBlocks).toEqual([resource]);
  });
});
