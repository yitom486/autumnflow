import { mkdtemp, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AutumnFlowDurableKernel, TurnEventProjector } from "../../server/durable";
import { DEFAULT_PERMISSION_TTL_MS } from "../../shared/durable-types";
import { durableUsageToUsageState } from "../../src/lib/durable-view-adapter";

describe("AutumnFlowDurableKernel (real SQLite WAL + pi-durable Session)", () => {
  const dirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "af-durable-test-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("persists turns, recovers interrupted turns after reopen, and preserves inbox queue", async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, "autumnflow.sqlite");
    const toolOutputsDir = path.join(dir, "tool-outputs");

    let clock = 1_700_000_000_000;
    const kernel1 = await AutumnFlowDurableKernel.open({
      dbPath,
      toolOutputsDir,
      now: () => (clock += 100),
      persistWithinMs: 10,
    });

    const { conversationId } = await kernel1.createConversation({
      agentId: "codex",
      cwd: "/repo",
      codeMode: true,
    });

    const turn = await kernel1.beginTurn(conversationId, {
      requestId: "req-1",
      text: "Inspect the codebase",
      blocks: [{ type: "text", text: "Inspect the codebase" }],
    });
    expect(turn.duplicate).toBe(false);

    // Duplicate requestId must not append a second user entry.
    const dup = await kernel1.beginTurn(conversationId, {
      requestId: "req-1",
      text: "Inspect the codebase",
      blocks: [{ type: "text", text: "Inspect the codebase" }],
    });
    expect(dup.duplicate).toBe(true);
    expect(dup.userEntryId).toBe(turn.userEntryId);

    // Stream partial progress + pending permission + queued follow-up prompt.
    const projector = new TurnEventProjector({
      kernel: kernel1,
      conversationId,
      turnId: turn.turnId,
      minCommitIntervalMs: 5,
    });
    projector.handleRawUpdate({
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking files..." } },
    });
    projector.handleRawUpdate({
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial answer" } },
    });
    projector.handleRawUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        title: "run npm test",
        kind: "execute",
        status: "running",
      },
    });
    await projector.flush();

    const permCreatedAt = clock;
    await kernel1.addPermission(conversationId, {
      permissionId: "perm-1",
      agentId: "codex",
      sessionId: "ext-1",
      kind: "permission",
      nonAutoApprovable: false,
      securityWarning: null,
      toolCall: { toolCallId: "tc-1", title: "run npm test" },
      options: [{ optionId: "allow", name: "Allow" }],
      createdAt: permCreatedAt,
    });

    const queued = await kernel1.enqueueSubmission(conversationId, {
      requestId: "req-queued-1",
      text: "Follow-up task",
      blocks: [{ type: "text", text: "Follow-up task" }],
    });
    expect(queued.duplicate).toBe(false);

    // Duplicate queued requestId is idempotent.
    const queuedDup = await kernel1.enqueueSubmission(conversationId, {
      requestId: "req-queued-1",
      text: "Follow-up task",
      blocks: [{ type: "text", text: "Follow-up task" }],
    });
    expect(queuedDup.duplicate).toBe(true);

    // Simulate process close/restart without settling the turn.
    await kernel1.close();

    const kernel2 = await AutumnFlowDurableKernel.open({
      dbPath,
      toolOutputsDir,
      now: () => (clock += 100),
    });
    const recovery = await kernel2.recoverAfterRestart();
    expect(recovery.recoveredConversations).toEqual([conversationId]);
    expect(recovery.preservedPermissionConversations).toEqual([conversationId]);
    expect(recovery.preservedInboxItems).toBe(1);

    const live = await kernel2.snapshotLive(conversationId);
    expect(live?.active).toBe(false);
    expect(live?.status).toBe("idle");

    // Unexpired pending permissions survive crash/restart recovery as "persisted" (24h TTL).
    const interactions = await kernel2.snapshotInteractions(conversationId);
    expect(interactions?.permissions).toHaveLength(1);
    expect(interactions?.permissions[0]).toMatchObject({
      permissionId: "perm-1",
      persistenceState: "persisted",
      expiresAt: permCreatedAt + DEFAULT_PERMISSION_TTL_MS,
    });
    const catalog = await kernel2.snapshotCatalog();
    expect(catalog?.byId[String(conversationId)]?.awaitingInteraction).toBe(true);

    const inbox = await kernel2.snapshotInbox(conversationId);
    expect(inbox?.items).toHaveLength(1);
    expect(inbox?.items[0].text).toBe("Follow-up task");

    const { entries } = await kernel2.readEntriesWindow(conversationId, { limit: 20 });
    expect(entries).toHaveLength(2);
    expect(entries[0].kind).toBe("af.user");
    expect(entries[1].kind).toBe("af.turn");
    if (entries[1].kind === "af.turn") {
      expect(entries[1].data.status).toBe("interrupted");
      expect(entries[1].data.text).toBe("Partial answer");
      expect(entries[1].data.thought).toBe("Checking files...");
      expect(entries[1].data.toolCalls[0].status).toBe("cancelled");
    }

    await kernel2.close();
  });

  it("prunes persisted permissions once their 24-hour TTL elapses and clears them on explicit cancellation", async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, "perm-ttl.sqlite");
    const toolOutputsDir = path.join(dir, "tool-outputs");
    let clock = 1_700_000_000_000;

    const kernel1 = await AutumnFlowDurableKernel.open({
      dbPath,
      toolOutputsDir,
      now: () => clock,
    });
    try {
      const { conversationId: convExpire } = await kernel1.createConversation({
        agentId: "codex",
        cwd: "/repo",
      });
      const { conversationId: convCancel } = await kernel1.createConversation({
        agentId: "codex",
        cwd: "/repo",
      });

      const turn1 = await kernel1.beginTurn(convExpire, {
        text: "Run migration",
        blocks: [{ type: "text", text: "Run migration" }],
      });
      await kernel1.addPermission(convExpire, {
        permissionId: "perm-24h",
        agentId: "codex",
        sessionId: "s-exp",
        kind: "permission",
        nonAutoApprovable: false,
        securityWarning: null,
        toolCall: { title: "systemctl restart api.service" },
        options: [{ optionId: "allow", name: "Allow" }],
        createdAt: clock,
      });
      await kernel1.settleTurn(convExpire, {
        turnId: turn1.turnId,
        status: "interrupted",
        preservePendingPermissions: true,
      });

      // Still valid at 23h 59m
      clock += DEFAULT_PERMISSION_TTL_MS - 60_000;
      expect(await kernel1.pruneExpiredPermissions()).toEqual([]);
      expect((await kernel1.snapshotInteractions(convExpire))?.permissions).toHaveLength(1);
      expect(
        (await kernel1.snapshotInteractions(convExpire))?.permissions[0]?.persistenceState,
      ).toBe("persisted");

      // Explicit user cancellation immediately clears permissions on convCancel
      const turn2 = await kernel1.beginTurn(convCancel, {
        text: "Another op",
        blocks: [{ type: "text", text: "Another op" }],
      });
      await kernel1.addPermission(convCancel, {
        permissionId: "perm-cancel",
        agentId: "codex",
        sessionId: "s-can",
        kind: "permission",
        nonAutoApprovable: false,
        securityWarning: null,
        toolCall: { title: "rm -rf /tmp/x" },
        options: [{ optionId: "allow", name: "Allow" }],
        createdAt: clock,
      });
      await kernel1.settleTurn(convCancel, {
        turnId: turn2.turnId,
        status: "cancelled",
      });
      expect((await kernel1.snapshotInteractions(convCancel))?.permissions).toHaveLength(0);
      expect((await kernel1.snapshotCatalog())?.byId[String(convCancel)]?.awaitingInteraction).toBe(
        false,
      );

      // Advance past 24h: pruneExpiredPermissions removes perm-24h and resets awaitingInteraction
      clock += 61_000;
      const pruned = await kernel1.pruneExpiredPermissions();
      expect(pruned).toEqual([{ conversationId: convExpire, permissionId: "perm-24h" }]);
      expect((await kernel1.snapshotInteractions(convExpire))?.permissions).toHaveLength(0);
      expect((await kernel1.snapshotCatalog())?.byId[String(convExpire)]?.awaitingInteraction).toBe(
        false,
      );
    } finally {
      await kernel1.close();
    }
  });

  it("repairs unfiled conversations by adopting transcript cwd and pruning empty placeholders", async () => {
    const dir = await makeTempDir();
    let clock = 1_700_000_000_000;
    const kernel = await AutumnFlowDurableKernel.open({
      dbPath: path.join(dir, "orphans.sqlite"),
      toolOutputsDir: path.join(dir, "spools"),
      now: () => (clock += 100),
    });
    try {
      const settleWithToolCwds = async (cwds: string[]): Promise<number> => {
        const { conversationId } = await kernel.createConversation({
          agentId: "codex",
          cwd: null,
        });
        const turn = await kernel.beginTurn(conversationId, {
          text: "Inspect the workspace",
          blocks: [],
        });
        const projector = new TurnEventProjector({
          kernel,
          conversationId,
          turnId: turn.turnId,
          minCommitIntervalMs: 5,
        });
        for (const [index, cwd] of cwds.entries()) {
          projector.handleRawUpdate({
            update: {
              sessionUpdate: "tool_call",
              toolCallId: `tc-${index}`,
              title: "run command",
              kind: "execute",
              rawInput: { cwd },
            },
          });
        }
        await projector.flush();
        await kernel.settleTurn(conversationId, { turnId: turn.turnId, status: "done" });
        return conversationId;
      };

      const adoptedId = await settleWithToolCwds(["/repo/adopted"]);
      const ambiguousId = await settleWithToolCwds(["/repo/a", "/repo/b"]);
      const empty = await kernel.createConversation({ agentId: "codex", cwd: null });
      const emptyWorkspace = await kernel.createConversation({ agentId: "codex", cwd: "/repo/abandoned" });

      clock += 2 * 60 * 60 * 1000;
      const report = await kernel.repairOrphanConversations();
      expect(report.adoptedConversations).toEqual([
        { conversationId: adoptedId, cwd: "/repo/adopted" },
      ]);
      expect(report.prunedConversations).toContain(empty.conversationId);
      expect(report.prunedConversations).toContain(emptyWorkspace.conversationId);
      expect(report.prunedConversations).not.toContain(adoptedId);
      expect(report.prunedConversations).not.toContain(ambiguousId);

      expect((await kernel.snapshotMeta(adoptedId))?.cwd).toBe("/repo/adopted");
      expect((await kernel.snapshotMeta(ambiguousId))?.cwd).toBeNull();
      const catalog = await kernel.listCatalog();
      expect(catalog.find((row) => row.conversationId === empty.conversationId)).toBeUndefined();
      expect(catalog.find((row) => row.conversationId === emptyWorkspace.conversationId)).toBeUndefined();
      const adoptedRow = catalog.find((row) => row.conversationId === adoptedId);
      expect(adoptedRow?.cwd).toBe("/repo/adopted");
      expect(adoptedRow?.hasMessages).toBe(true);
      expect(typeof adoptedRow?.lastMessageAt).toBe("number");
    } finally {
      await kernel.close();
    }
  });

  it("returns the original turn for a retried request after settlement and during another turn", async () => {
    const dir = await makeTempDir();
    const options = { dbPath: path.join(dir, "retry.sqlite"), toolOutputsDir: path.join(dir, "spools") };
    let kernel = await AutumnFlowDurableKernel.open(options);
    try {
      const { conversationId } = await kernel.createConversation({ agentId: "codex", cwd: dir });
      const prompt = { requestId: "original", text: "Original message", blocks: [] };
      const original = await kernel.beginTurn(conversationId, prompt);
      await kernel.settleTurn(conversationId, { turnId: original.turnId, status: "done" });
      await kernel.close();
      kernel = await AutumnFlowDurableKernel.open(options);

      const expected = { ...original, duplicate: true };
      expect(await kernel.beginTurn(conversationId, prompt)).toEqual(expected);
      const next = await kernel.beginTurn(conversationId, { ...prompt, requestId: "next" });
      expect(await kernel.beginTurn(conversationId, prompt)).toEqual(expected);
      expect((await kernel.snapshotLive(conversationId))?.turnId).toBe(next.turnId);

      await kernel.settleTurn(conversationId, { turnId: next.turnId, status: "interrupted" });
      expect(await kernel.beginTurn(conversationId, { ...prompt, requestId: "next" })).toEqual({
        ...next,
        duplicate: true,
      });
      expect((await kernel.readEntriesWindow(conversationId)).entries.map((entry) => entry.kind))
        .toEqual(["af.user", "af.turn", "af.user", "af.turn"]);
    } finally {
      await kernel.close();
    }
  });

  it("reserves the inbox head at settlement and resumes a paused inbox only once", async () => {
    const dir = await makeTempDir();
    const kernel = await AutumnFlowDurableKernel.open({
      dbPath: path.join(dir, "handoff.sqlite"),
      toolOutputsDir: path.join(dir, "spools"),
    });
    try {
      const { conversationId } = await kernel.createConversation({ agentId: "codex", cwd: dir });
      const first = await kernel.beginTurn(conversationId, { text: "First", blocks: [] });
      const removed = await kernel.enqueueSubmission(conversationId, { text: "Withdrawn", blocks: [] });
      const next = await kernel.enqueueSubmission(conversationId, { text: "Next", blocks: [] });
      await kernel.withdrawSubmission(conversationId, removed.item.submissionId);

      const [settled, later] = await Promise.all([
        kernel.settleTurn(conversationId, { turnId: first.turnId, status: "done", shouldStartNext: () => true }),
        kernel.admitPrompt(conversationId, { text: "Later", blocks: [] }, () => false),
      ]);
      expect(later.outcome).toBe("queued");
      expect(settled.nextTurn?.prompt.submissionId).toBe(next.item.submissionId);
      const turnId = settled.nextTurn?.turn.turnId;
      if (!turnId) throw new Error("The queued turn was not reserved");
      expect((await kernel.snapshotLive(conversationId))?.turnId).toBe(turnId);

      const paused = await kernel.settleTurn(conversationId, { turnId, status: "done", shouldStartNext: () => false });
      expect(paused.nextTurn).toBeNull();
      expect((await kernel.snapshotInbox(conversationId))?.items.map((item) => item.text)).toEqual(["Later"]);
      const resumed = await Promise.all([
        kernel.beginNextQueuedTurn(conversationId, () => true),
        kernel.beginNextQueuedTurn(conversationId, () => true),
      ]);
      expect(resumed[0]?.prompt.text).toBe("Later");
      expect(resumed[1]).toBeNull();
      expect((await kernel.snapshotInbox(conversationId))?.items).toHaveLength(0);
    } finally {
      await kernel.close();
    }
  });

  it("supports fork-aware transcript history, asOf metadata, and bounded tool output overflow spilling", async () => {
    const dir = await makeTempDir();
    const kernel = await AutumnFlowDurableKernel.open({
      dbPath: path.join(dir, "fork.sqlite"),
      toolOutputsDir: path.join(dir, "spools"),
    });

    const { conversationId: parentId } = await kernel.createConversation({
      agentId: "claude",
      cwd: "/workspace",
      title: "Root thread",
    });

    // Turn 1 with massive tool output (> 16 KiB) + dialect events.
    const t1 = await kernel.beginTurn(parentId, {
      text: "Run big command",
      blocks: [{ type: "text", text: "Run big command" }],
    });
    const projector = new TurnEventProjector({
      kernel,
      conversationId: parentId,
      turnId: t1.turnId,
      minCommitIntervalMs: 5,
    });
    projector.handleRawUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "big-bash",
        title: "bash",
        kind: "execute",
        status: "running",
      },
    });
    const line = "0123456789abcdef-log-output-line\n";
    for (let i = 0; i < 800; i++) {
      projector.handleRawUpdate({
        update: {
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: "big-bash",
          content: `[${String(i).padStart(4, "0")}] ${line}`,
        },
      });
    }
    projector.handleSessionEvent({
      type: "context_usage",
      sessionId: "ext-1",
      raw: {},
      usedTokens: 12_000,
      maxTokens: 200_000,
      cachedReadTokens: 8_000,
      costUsd: 0.042,
    });
    projector.handleSessionEvent({
      type: "thread_goal",
      sessionId: "ext-1",
      raw: {},
      state: "set",
      goal: { objective: "Ship Durable v2" },
    });
    projector.handleSessionEvent({
      type: "plan_proposed",
      sessionId: "ext-1",
      raw: {},
      text: "1. Migrate DB\n2. Wire Chord",
    });
    projector.handleSessionEvent({
      type: "provider_notice",
      sessionId: "ext-1",
      raw: {},
      kind: "quota",
      message: "Approaching 5h quota limit",
      resetsAt: 1_700_005_000_000,
    });
    await projector.flush();
    const settled = await kernel.settleTurn(parentId, {
      turnId: t1.turnId,
      status: "done",
      stopReason: "end_turn",
    });
    expect(settled.turnEntryId).not.toBeNull();

    // Verify bounded tool output and readable spill file.
    const parentWindow = await kernel.readEntriesWindow(parentId, { limit: 20 });
    const turnEntry = parentWindow.entries.find((e) => e.kind === "af.turn");
    expect(turnEntry?.kind).toBe("af.turn");
    if (turnEntry?.kind === "af.turn") {
      const tc = turnEntry.data.toolCalls[0];
      expect(typeof tc.rawOutput).toBe("string");
      expect((tc.rawOutput as string).length).toBeLessThanOrEqual(16 * 1024 + 512);
      expect(tc.outputOverflow).not.toBeNull();
      const slice = await kernel.spool.readSlice(tc.outputOverflow!.path, 0, 256);
      expect(slice.text).toContain("[0000]");
      expect(slice.totalBytes).toBeGreaterThan(20_000);
      expect(turnEntry.data.usage?.cachedReadTokens).toBe(8_000);
      expect(turnEntry.data.usage?.costUsd).toBe(0.042);
    }

    const parentMeta = await kernel.snapshotMeta(parentId);
    expect(parentMeta?.goal).toEqual({ objective: "Ship Durable v2" });
    expect(parentMeta?.planProposed).toBe("1. Migrate DB\n2. Wire Chord");

    // Fork at Turn 1, then advance parent with Turn 2 -> fork must NOT see Turn 2.
    const forked = await kernel.forkConversation(parentId, {
      atEntryId: settled.turnEntryId!,
      title: "Branch A",
    });

    const t2 = await kernel.beginTurn(parentId, {
      text: "Parent-only follow up",
      blocks: [{ type: "text", text: "Parent-only follow up" }],
    });
    await kernel.settleTurn(parentId, { turnId: t2.turnId, status: "done" });

    const forkWindow = await kernel.readEntriesWindow(forked.conversationId, { limit: 20 });
    const parentAfter = await kernel.readEntriesWindow(parentId, { limit: 20 });

    expect(parentAfter.entries.some((e) => e.kind === "af.user" && e.data.text === "Parent-only follow up")).toBe(true);
    expect(forkWindow.entries.some((e) => e.kind === "af.user" && e.data.text === "Parent-only follow up")).toBe(false);
    expect(forkWindow.entries.some((e) => e.kind === "af.user" && e.data.text === "Run big command")).toBe(true);

    await kernel.close();
  });

  it("finalizes non-terminal tool calls on settleTurn for cancelled, interrupted, error, and done turns", async () => {
    const dir = await makeTempDir();
    const kernel = await AutumnFlowDurableKernel.open({
      dbPath: path.join(dir, "settle-tools.sqlite"),
      toolOutputsDir: path.join(dir, "spools"),
    });

    const { conversationId } = await kernel.createConversation({
      agentId: "codex",
      cwd: "/repo",
    });

    const cases: Array<{
      turnStatus: "cancelled" | "interrupted" | "error" | "done";
      expectedToolStatus: "cancelled" | "failed" | "completed";
    }> = [
      { turnStatus: "cancelled", expectedToolStatus: "cancelled" },
      { turnStatus: "interrupted", expectedToolStatus: "cancelled" },
      { turnStatus: "error", expectedToolStatus: "failed" },
      { turnStatus: "done", expectedToolStatus: "completed" },
    ];

    for (const [idx, c] of cases.entries()) {
      const begun = await kernel.beginTurn(conversationId, {
        text: `case-${idx}`,
        blocks: [{ type: "text", text: `case-${idx}` }],
      });
      const projector = new TurnEventProjector({
        kernel,
        conversationId,
        turnId: begun.turnId,
        minCommitIntervalMs: 5,
      });
      projector.handleRawUpdate({
        update: {
          sessionUpdate: "tool_call",
          toolCallId: `tc-done-${idx}`,
          title: "already finished",
          kind: "read",
          status: "completed",
        },
      });
      projector.handleRawUpdate({
        update: {
          sessionUpdate: "tool_call",
          toolCallId: `tc-inflight-${idx}`,
          title: "still running",
          kind: "execute",
          status: "in_progress",
        },
      });
      await projector.flush();
      projector.dispose();

      await kernel.settleTurn(conversationId, {
        turnId: begun.turnId,
        status: c.turnStatus,
      });
    }

    const { entries } = await kernel.readEntriesWindow(conversationId, { limit: 20 });
    const turns = entries.filter((e) => e.kind === "af.turn");
    expect(turns).toHaveLength(cases.length);
    for (const [idx, c] of cases.entries()) {
      const t = turns[idx];
      expect(t.kind).toBe("af.turn");
      if (t.kind === "af.turn") {
        expect(t.data.status).toBe(c.turnStatus);
        expect(t.data.toolCalls[0].status).toBe("completed");
        expect(t.data.toolCalls[1].status).toBe(c.expectedToolStatus);
        expect(t.data.toolCalls[1].completedAt).not.toBeNull();
      }
    }

    await kernel.close();
  });

  it("bounds oversized structured object rawOutput/rawInput via ToolOutputSpool while preserving generative tools", async () => {
    const dir = await makeTempDir();
    const kernel = await AutumnFlowDurableKernel.open({
      dbPath: path.join(dir, "test.sqlite"),
      toolOutputsDir: path.join(dir, "tool-outputs"),
      persistWithinMs: 10,
    });

    const { conversationId } = await kernel.createConversation({
      agentId: "codex",
      cwd: "/repo",
    });
    const begun = await kernel.beginTurn(conversationId, {
      text: "run big command",
      blocks: [{ type: "text", text: "run big command" }],
    });
    const projector = new TurnEventProjector({
      kernel,
      conversationId,
      turnId: begun.turnId,
      minCommitIntervalMs: 5,
    });

    const bigLog = Array.from({ length: 1200 }, (_, i) => `output-line-${i}: ${"x".repeat(40)}`).join("\n");
    const codexSnapshot = {
      type: "commandExecution",
      id: "call-big-obj",
      command: "bun test",
      exitCode: 0,
      aggregatedOutput: bigLog,
    };

    projector.handleRawUpdate({
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-big-obj",
        title: "bun test",
        kind: "execute",
        status: "completed",
        rawInput: codexSnapshot,
        rawOutput: codexSnapshot,
      },
    });

    // Generative tool payloads must remain intact (not truncated at 16KB).
    const diagramPayload = { svg: "<svg>" + "a".repeat(20_000) + "</svg>" };
    projector.handleRawUpdate({
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-gen-1",
        name: "render_editorial_diagram",
        title: "render_editorial_diagram",
        status: "completed",
        rawOutput: diagramPayload,
      },
    });

    await projector.flush();
    await projector.dispose();
    await kernel.spool.finishTurn(begun.turnId);

    const live = await kernel.snapshotLive(conversationId);
    const bigTc = live?.toolCalls.find((t) => t.id === "call-big-obj");
    expect(bigTc).toBeTruthy();
    expect(JSON.stringify(bigTc!.rawInput).length).toBeLessThanOrEqual(16 * 1024);
    expect(JSON.stringify(bigTc!.rawOutput).length).toBeLessThanOrEqual(32 * 1024);
    expect(bigTc!.outputOverflow).not.toBeNull();
    expect(bigTc!.outputOverflow!.totalBytes).toBeGreaterThan(50_000);
    expect((bigTc!.rawOutput as Record<string, unknown>).exitCode).toBe(0);

    // Full spilled log remains readable via ToolOutputSpool
    const slice = await kernel.spool.readSlice(bigTc!.outputOverflow!.path, 0, 128);
    expect(slice.text).toContain("output-line-0:");

    const genTc = live?.toolCalls.find((t) => t.id === "call-gen-1");
    expect((genTc?.rawOutput as Record<string, unknown>)?.svg).toBe(diagramPayload.svg);

    await kernel.close();
  });

  it("rolls back unfinished pre-retry text, surfaces expandable retryNotice without polluting transcript, and isolates multi-item segments", async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, "retry-isolation.sqlite");
    const kernel = await AutumnFlowDurableKernel.open({
      dbPath,
      toolOutputsDir: path.join(dir, "tool-outputs"),
    });
    const { conversationId } = await kernel.createConversation({
      agentId: "codex",
      cwd: "/tmp/codex-retry",
      title: "Codex Retry",
    });

    const begun = await kernel.beginTurn(conversationId, {
      text: "继续修改文章",
      blocks: [{ type: "text", text: "继续修改文章" }],
    });
    const projector = new TurnEventProjector({
      kernel,
      conversationId,
      turnId: begun.turnId,
      minCommitIntervalMs: 5,
    });

    // 1. Completed earlier commentary before a tool call must survive a later retry.
    projector.handleRawUpdate({
      update: {
        sessionUpdate: "agent_message_item",
        messageId: "msg-intro",
        phase: "started",
        messagePhase: "commentary",
      },
    });
    projector.handleRawUpdate({
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "msg-intro",
        content: { type: "text", text: "我会保留原题。" },
      },
    });
    projector.handleRawUpdate({
      update: {
        sessionUpdate: "agent_message_item",
        messageId: "msg-intro",
        phase: "completed",
        messagePhase: "commentary",
        text: "我会保留原题。",
      },
    });

    // 2. Unfinished pre-retry fragment gets flushed to LiveTurnDoc before disconnect.
    projector.handleRawUpdate({
      update: {
        sessionUpdate: "agent_message_item",
        messageId: "msg-aborted",
        phase: "started",
      },
    });
    projector.handleRawUpdate({
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "msg-aborted",
        content: { type: "text", text: "这个地方" },
      },
    });
    await projector.flush();
    expect((await kernel.snapshotLive(conversationId))?.text).toBe("我会保留原题。\n\n这个地方");

    // 3. Upstream stream drops with willRetry=true & detailed 502 error.
    projector.handleSessionEvent({
      type: "provider_notice",
      sessionId: "thr-codex",
      raw: {
        update: {
          sessionUpdate: "provider_notice",
          kind: "retry",
          message: "Reconnecting... 4/5",
          detail: "stream disconnected before completion: 502: you can retry your request",
          willRetry: true,
          retryAction: "reset_pending_message",
          attempt: 4,
          maxAttempts: 5,
        },
      },
      kind: "retry",
      message: "Reconnecting... 4/5",
      detail: "stream disconnected before completion: 502: you can retry your request",
    });
    await projector.flush();

    const duringRetry = await kernel.snapshotLive(conversationId);
    expect(duringRetry?.text).toBe("我会保留原题。");
    expect(duringRetry?.statusHint).toBe("正在重新连接 4/5");
    expect(duringRetry?.retryNotice).toMatchObject({
      message: "Reconnecting... 4/5",
      detail: "stream disconnected before completion: 502: you can retry your request",
      attempt: 4,
      maxAttempts: 5,
    });
    // Retries stay inside the live bubble and must NOT pollute the committed transcript with af.notice rows.
    const midWindow = await kernel.readEntriesWindow(conversationId, { limit: 20 });
    expect(midWindow.entries.some((e) => e.kind === "af.notice")).toBe(false);

    // 4. Retry succeeds with a new messageId; old fragment is never glued onto the new text.
    projector.handleRawUpdate({
      update: {
        sessionUpdate: "agent_message_item",
        messageId: "msg-final",
        phase: "started",
        messagePhase: "final_answer",
      },
    });
    projector.handleRawUpdate({
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "msg-final",
        content: { type: "text", text: "Natural English: Let's continue." },
      },
    });
    projector.handleRawUpdate({
      update: {
        sessionUpdate: "agent_message_item",
        messageId: "msg-final",
        phase: "completed",
        messagePhase: "final_answer",
        text: "Natural English: Let's continue.",
      },
    });
    await projector.flush();

    const recovered = await kernel.snapshotLive(conversationId);
    expect(recovered?.text).toBe("我会保留原题。\n\nNatural English: Let's continue.");
    expect(recovered?.retryNotice).toBeNull();
    expect(recovered?.statusHint).toBeNull();

    // 5. Verify promptTokens & legacy Codex cache hit rate normalization.
    const normalizedCodex = durableUsageToUsageState({
      usedTokens: 191_000,
      maxTokens: 272_000,
      promptTokens: 190_000,
      inputTokens: 3_800,
      outputTokens: 1_000,
      cachedReadTokens: 186_200,
      cachedWriteTokens: null,
      costUsd: null,
      currency: null,
    });
    expect(normalizedCodex?.promptTokens).toBe(190_000);
    expect(normalizedCodex?.cacheHitRate).toBeCloseTo(0.98, 4);

    // Historical Codex SQLite row written before `promptTokens` existed:
    const legacyCodex = durableUsageToUsageState({
      usedTokens: 191_000,
      maxTokens: 272_000,
      inputTokens: 190_000,
      outputTokens: 1_000,
      cachedReadTokens: 186_200,
      cachedWriteTokens: null,
      costUsd: null,
      currency: null,
    });
    expect(legacyCodex?.promptTokens).toBe(190_000);
    expect(legacyCodex?.cacheHitRate).toBeCloseTo(0.98, 4);

    // Claude non-cached inputTokens + cachedReadTokens:
    const claudeUsage = durableUsageToUsageState({
      usedTokens: 191_000,
      maxTokens: 200_000,
      inputTokens: 3_800,
      outputTokens: 1_000,
      cachedReadTokens: 186_200,
      cachedWriteTokens: null,
      costUsd: 0.12,
      currency: "USD",
    });
    expect(claudeUsage?.promptTokens).toBe(190_000);
    expect(claudeUsage?.cacheHitRate).toBeCloseTo(0.98, 4);

    await projector.dispose();
    await kernel.close();
  });

  it("moves a queued inbox submission to the front via prioritizeSubmission", async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, "prioritize-inbox.sqlite");
    const kernel = await AutumnFlowDurableKernel.open({
      dbPath,
      toolOutputsDir: path.join(dir, "tool-outputs"),
    });
    const { conversationId } = await kernel.createConversation({
      agentId: "codex",
      cwd: "/tmp/codex-queue",
    });

    const a = await kernel.enqueueSubmission(conversationId, { text: "first", blocks: [{ type: "text", text: "first" }] });
    const b = await kernel.enqueueSubmission(conversationId, { text: "second", blocks: [{ type: "text", text: "second" }] });
    const c = await kernel.enqueueSubmission(conversationId, { text: "third", blocks: [{ type: "text", text: "third" }] });

    expect(await kernel.prioritizeSubmission(conversationId, c.item.submissionId)).toBe(true);
    expect(await kernel.prioritizeSubmission(conversationId, c.item.submissionId)).toBe(false);
    const inbox = await kernel.snapshotInbox(conversationId);
    expect(inbox?.items.map((item) => item.submissionId)).toEqual([
      c.item.submissionId,
      a.item.submissionId,
      b.item.submissionId,
    ]);

    await kernel.close();
  });

  it("keeps Codex messageId segments strictly idempotent when tool_call precedes completed or completed/chunks replay", async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, "codex-idempotent.sqlite");
    const kernel = await AutumnFlowDurableKernel.open({
      dbPath,
      toolOutputsDir: path.join(dir, "tool-outputs"),
    });
    const { conversationId } = await kernel.createConversation({
      agentId: "codex",
      cwd: "/tmp/codex-idempotent",
    });

    const begun = await kernel.beginTurn(conversationId, {
      text: "检查文件并总结",
      blocks: [{ type: "text", text: "检查文件并总结" }],
    });
    // Default dynamic pacing (0ms artificial interval)
    const projector = new TurnEventProjector({
      kernel,
      conversationId,
      turnId: begun.turnId,
    });

    // 1. Codex starts message item and streams text.
    projector.handleRawUpdate({
      update: {
        sessionUpdate: "agent_message_item",
        messageId: "msg-1",
        phase: "started",
      },
    });
    projector.handleRawUpdate({
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "msg-1",
        content: { type: "text", text: "我先查一下配置文件。" },
      },
    });

    // 2. tool_call arrives BEFORE agent_message_item (completed) for msg-1.
    projector.handleRawUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-read-1",
        title: "read config.json",
        kind: "read",
        status: "in_progress",
      },
    });

    // 3. agent_message_item (completed) arrives for msg-1 (must update in place, NEVER duplicate!).
    projector.handleRawUpdate({
      update: {
        sessionUpdate: "agent_message_item",
        messageId: "msg-1",
        phase: "completed",
        text: "我先查一下配置文件。",
      },
    });

    // 4. Duplicate completed & late chunk for already completed msg-1 must be ignored.
    projector.handleRawUpdate({
      update: {
        sessionUpdate: "agent_message_item",
        messageId: "msg-1",
        phase: "completed",
        text: "我先查一下配置文件。",
      },
    });
    projector.handleRawUpdate({
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "msg-1",
        content: { type: "text", text: "我先查一下配置文件。" },
      },
    });

    // 5. Second message item arrives after tool call.
    projector.handleRawUpdate({
      update: {
        sessionUpdate: "agent_message_item",
        messageId: "msg-2",
        phase: "started",
      },
    });
    projector.handleRawUpdate({
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "msg-2",
        content: { type: "text", text: "检查完毕，一切正常。" },
      },
    });
    projector.handleRawUpdate({
      update: {
        sessionUpdate: "agent_message_item",
        messageId: "msg-2",
        phase: "completed",
        text: "检查完毕，一切正常。",
      },
    });

    await projector.flush();
    const live = await kernel.snapshotLive(conversationId);
    expect(live?.text).toBe("我先查一下配置文件。\n\n检查完毕，一切正常。");

    await projector.dispose();
    await kernel.close();
  });

  it("keeps incremental tail appends, newline separators, non-tail edits, and generative placeholders exact", async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, "incremental-append.sqlite");
    const kernel = await AutumnFlowDurableKernel.open({
      dbPath,
      toolOutputsDir: path.join(dir, "tool-outputs"),
    });
    const { conversationId } = await kernel.createConversation({
      agentId: "codex",
      cwd: "/tmp/proj",
      title: "Incremental append fidelity",
    });
    const { turnId } = await kernel.beginTurn(conversationId, {
      text: "test",
      blocks: [{ type: "text", text: "test" }],
    });

    const projector = new TurnEventProjector({ kernel, conversationId, turnId });

    // Segment 1 ends with single newline -> next segment adds only one `\n`
    projector.handleRawUpdate({
      update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Line 1" } },
    });
    await projector.flush();
    projector.handleRawUpdate({
      update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "\n" } },
    });
    await projector.flush();

    // Segment 2 ends with double newline -> next segment adds no extra newline
    projector.handleRawUpdate({
      update: { sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "Line 2\n\n" } },
    });
    await projector.flush();

    // Segment 3 has no trailing newline
    projector.handleRawUpdate({
      update: { sessionUpdate: "agent_message_chunk", messageId: "m3", content: { type: "text", text: "Line 3" } },
    });
    await projector.flush();

    let live = await kernel.snapshotLive(conversationId);
    expect(live?.text).toBe("Line 1\n\nLine 2\n\nLine 3");

    // Non-tail update on m1 triggers exact full recompose
    projector.handleRawUpdate({
      update: { sessionUpdate: "agent_message_item", messageId: "m1", phase: "completed", text: "Line 1 (edited)\n" },
    });
    await projector.flush();
    live = await kernel.snapshotLive(conversationId);
    expect(live?.text).toBe("Line 1 (edited)\n\nLine 2\n\nLine 3");

    // Generative tool call inserts placeholder and subsequent tail chunk appends cleanly
    projector.handleRawUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "gen-1",
        name: "show_interactive_card",
        title: "show_interactive_card",
        status: "completed",
      },
    });
    projector.handleRawUpdate({
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "After card" } },
    });
    await projector.flush();

    live = await kernel.snapshotLive(conversationId);
    expect(live?.text).toBe("Line 1 (edited)\n\nLine 2\n\nLine 3\n\n::acp-tool[gen-1]::\n\nAfter card");

    await projector.dispose();
    await kernel.close();
  });

  it("partitions Codex commentary and pre-tool narration into progressText on settlement while keeping inline generative cards and pure text intact", async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, "commentary-partition.sqlite");
    const kernel = await AutumnFlowDurableKernel.open({
      dbPath,
      toolOutputsDir: path.join(dir, "tool-outputs"),
    });

    try {
      // 1. Codex commentary + final_answer -> streams live smoothly, then settles into progressText + text
      const { conversationId: codexConv } = await kernel.createConversation({
        agentId: "codex",
        cwd: "/tmp/codex-commentary",
      });
      const t1 = await kernel.beginTurn(codexConv, {
        text: "排查网络切换故障",
        blocks: [{ type: "text", text: "排查网络切换故障" }],
      });
      const p1 = new TurnEventProjector({ kernel, conversationId: codexConv, turnId: t1.turnId });

      p1.handleRawUpdate({
        update: {
          sessionUpdate: "agent_message_item",
          messageId: "c1",
          phase: "started",
          messagePhase: "commentary",
        },
      });
      p1.handleRawUpdate({
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "c1",
          content: { type: "text", text: "我会先检查路由器日志。" },
        },
      });
      p1.handleRawUpdate({
        update: {
          sessionUpdate: "agent_message_item",
          messageId: "c1",
          phase: "completed",
          messagePhase: "commentary",
          text: "我会先检查路由器日志。",
        },
      });
      p1.handleRawUpdate({
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          title: "ssh router",
          kind: "execute",
          status: "completed",
        },
      });
      p1.handleRawUpdate({
        update: {
          sessionUpdate: "agent_message_item",
          messageId: "c2",
          phase: "started",
          messagePhase: "commentary",
        },
      });
      p1.handleRawUpdate({
        update: {
          sessionUpdate: "agent_message_item",
          messageId: "c2",
          phase: "completed",
          messagePhase: "commentary",
          text: "已进入管理页，正在核对时间线。",
        },
      });
      p1.handleRawUpdate({
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-2",
          title: "browser_snapshot",
          kind: "read",
          status: "completed",
        },
      });
      p1.handleRawUpdate({
        update: {
          sessionUpdate: "agent_message_item",
          messageId: "f1",
          phase: "started",
          messagePhase: "final_answer",
        },
      });
      p1.handleRawUpdate({
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "f1",
          content: { type: "text", text: "排查完成：故障原因是上游光猫重拨。" },
        },
      });
      p1.handleRawUpdate({
        update: {
          sessionUpdate: "agent_message_item",
          messageId: "f1",
          phase: "completed",
          messagePhase: "final_answer",
          text: "排查完成：故障原因是上游光猫重拨。",
        },
      });
      await p1.flush();

      // Scheme A: during live streaming, full text stays monotonically visible.
      expect((await kernel.snapshotLive(codexConv))?.text).toBe(
        "我会先检查路由器日志。\n\n已进入管理页，正在核对时间线。\n\n排查完成：故障原因是上游光猫重拨。",
      );

      const part1 = p1.getSettledTextPartition();
      expect(part1).toEqual({
        progressText: "我会先检查路由器日志。\n\n已进入管理页，正在核对时间线。",
        text: "排查完成：故障原因是上游光猫重拨。",
      });
      await p1.dispose();
      await kernel.settleTurn(codexConv, {
        turnId: t1.turnId,
        status: "done",
        settledText: part1.text,
        settledProgressText: part1.progressText,
      });

      const win1 = await kernel.readEntriesWindow(codexConv, { limit: 10 });
      const turnEntry1 = win1.entries.find((e) => e.kind === "af.turn");
      expect(turnEntry1?.kind).toBe("af.turn");
      if (turnEntry1?.kind === "af.turn") {
        expect(turnEntry1.data.progressText).toBe("我会先检查路由器日志。\n\n已进入管理页，正在核对时间线。");
        expect(turnEntry1.data.text).toBe("排查完成：故障原因是上游光猫重拨。");
      }

      // 2. Non-Codex runtime (no messagePhase): pre-tool narration folds, generative UI stays in text
      const { conversationId: genericConv } = await kernel.createConversation({
        agentId: "claude-code",
        cwd: "/tmp/generic-partition",
      });
      const t2 = await kernel.beginTurn(genericConv, {
        text: "画一张架构图",
        blocks: [{ type: "text", text: "画一张架构图" }],
      });
      const p2 = new TurnEventProjector({ kernel, conversationId: genericConv, turnId: t2.turnId });
      p2.handleRawUpdate({
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "我先读取模块清单。" } },
      });
      p2.handleRawUpdate({
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-read",
          title: "read_file",
          kind: "read",
          status: "completed",
        },
      });
      p2.handleRawUpdate({
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "下面是系统架构图：" } },
      });
      p2.handleRawUpdate({
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "gen-arch",
          name: "render_editorial_diagram",
          title: "render_editorial_diagram",
          status: "completed",
        },
      });
      p2.handleRawUpdate({
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "关键结论如上。" } },
      });
      await p2.flush();

      const part2 = p2.getSettledTextPartition();
      expect(part2.progressText).toBe("我先读取模块清单。");
      expect(part2.text).toBe("下面是系统架构图：\n\n::acp-tool[gen-arch]::\n\n关键结论如上。");
      await p2.dispose();
      await kernel.settleTurn(genericConv, {
        turnId: t2.turnId,
        status: "done",
        settledText: part2.text,
        settledProgressText: part2.progressText,
      });

      // 3. Pure multi-paragraph answer (no tools, no commentary) must NEVER collapse
      const t3 = await kernel.beginTurn(genericConv, {
        text: "解释一下原理",
        blocks: [{ type: "text", text: "解释一下原理" }],
      });
      const p3 = new TurnEventProjector({ kernel, conversationId: genericConv, turnId: t3.turnId });
      p3.handleRawUpdate({
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "第一段解释。" } },
      });
      p3.handleRawUpdate({
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "再补充第二段" } },
      });
      p3.handleRawUpdate({
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "第二段解释。" } },
      });
      await p3.flush();
      expect(p3.getSettledTextPartition()).toEqual({
        progressText: null,
        text: "第一段解释。\n\n第二段解释。",
      });
      await p3.dispose();
      await kernel.settleTurn(genericConv, { turnId: t3.turnId, status: "done" });

      // 4. Cancelled mid-tool-loop turn with no post-tool conclusion keeps partial text visible
      const t4 = await kernel.beginTurn(genericConv, {
        text: "跑长任务",
        blocks: [{ type: "text", text: "跑长任务" }],
      });
      const p4 = new TurnEventProjector({ kernel, conversationId: genericConv, turnId: t4.turnId });
      p4.handleRawUpdate({
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "正在执行第一步。" } },
      });
      p4.handleRawUpdate({
        update: { sessionUpdate: "tool_call", toolCallId: "tc-a", title: "step1", status: "completed" },
      });
      p4.handleRawUpdate({
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "正在执行第二步。" } },
      });
      p4.handleRawUpdate({
        update: { sessionUpdate: "tool_call", toolCallId: "tc-b", title: "step2", status: "running" },
      });
      await p4.flush();
      expect(p4.getSettledTextPartition()).toEqual({
        progressText: null,
        text: "正在执行第一步。\n\n正在执行第二步。",
      });
      await p4.dispose();
      await kernel.settleTurn(genericConv, { turnId: t4.turnId, status: "cancelled" });
    } finally {
      await kernel.close();
    }
  });

  it("parses Codex turn/plan/updated without delta clobbering and freezes in_progress plan steps on settlement and restart recovery", async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, "plan-settlement.sqlite");
    const kernel = await AutumnFlowDurableKernel.open({
      dbPath,
      toolOutputsDir: path.join(dir, "tool-outputs"),
    });

    try {
      const { conversationId } = await kernel.createConversation({
        agentId: "codex",
        cwd: "/tmp/codex-plan",
      });

      // Turn 1: Codex turn/plan/updated (camelCase `inProgress` + `step`) + stray `item/plan/delta`
      const t1 = await kernel.beginTurn(conversationId, {
        text: "切换 165",
        blocks: [{ type: "text", text: "切换 165" }],
      });
      const p1 = new TurnEventProjector({ kernel, conversationId, turnId: t1.turnId });
      p1.handleRawUpdate({
        update: {
          sessionUpdate: "plan",
          plan: [
            { step: "确认 165 切换条件", status: "completed" },
            { step: "切换并等待设备上线", status: "inProgress" },
            { step: "核验双池心跳与连接", status: "pending" },
          ],
        },
      });
      // Stray text delta without plan array must NOT wipe live.plan!
      p1.handleRawUpdate({
        update: {
          sessionUpdate: "plan",
          itemId: "plan-1",
          delta: "streaming plan explanation...",
        },
      });
      await p1.flush();

      const live1 = await kernel.snapshotLive(conversationId);
      expect(live1?.plan).toEqual([
        { content: "确认 165 切换条件", priority: null, status: "completed" },
        { content: "切换并等待设备上线", priority: null, status: "in_progress" },
        { content: "核验双池心跳与连接", priority: null, status: "pending" },
      ]);
      expect(live1?.focusSummary).toBe("切换并等待设备上线");

      await p1.dispose();
      // Settling as `done` while step 2 is still in_progress must mark it `paused` (never spin forever or falsely mark `completed`).
      await kernel.settleTurn(conversationId, { turnId: t1.turnId, status: "done" });

      // Turn 2: Cancelled turn must mark in_progress step as `cancelled`
      const t2 = await kernel.beginTurn(conversationId, {
        text: "继续执行",
        blocks: [{ type: "text", text: "继续执行" }],
      });
      const p2 = new TurnEventProjector({ kernel, conversationId, turnId: t2.turnId });
      p2.handleRawUpdate({
        update: {
          sessionUpdate: "plan",
          entries: [
            { content: "步骤一", status: "completed" },
            { content: "步骤二", status: "in_progress" },
          ],
        },
      });
      await p2.flush();
      await p2.dispose();
      await kernel.settleTurn(conversationId, { turnId: t2.turnId, status: "cancelled" });

      const win = await kernel.readEntriesWindow(conversationId, { limit: 20 });
      const turns = win.entries.filter((e) => e.kind === "af.turn");
      expect(turns).toHaveLength(2);
      expect(turns[0]!.data.plan.map((s) => s.status)).toEqual(["completed", "paused", "pending"]);
      expect(turns[1]!.data.plan.map((s) => s.status)).toEqual(["completed", "cancelled"]);

      // Turn 3: Host crash/restart recovery freezes in_progress plan step as `paused`
      const t3 = await kernel.beginTurn(conversationId, {
        text: "重启中断测试",
        blocks: [{ type: "text", text: "重启中断测试" }],
      });
      const p3 = new TurnEventProjector({ kernel, conversationId, turnId: t3.turnId });
      p3.handleRawUpdate({
        update: {
          sessionUpdate: "plan",
          entries: [{ content: "等待恢复", status: "in_progress" }],
        },
      });
      await p3.flush();
      await p3.dispose();

      await kernel.recoverAfterRestart();
      const winAfterRecovery = await kernel.readEntriesWindow(conversationId, { limit: 20 });
      const recoveredTurn = winAfterRecovery.entries.filter((e) => e.kind === "af.turn").at(-1);
      expect(recoveredTurn?.data.status).toBe("interrupted");
      expect(recoveredTurn?.data.plan.map((s) => s.status)).toEqual(["paused"]);
    } finally {
      await kernel.close();
    }
  });
});
