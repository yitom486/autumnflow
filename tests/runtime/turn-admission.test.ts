// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { AutumnFlowDurableKernel } from "../../server/durable";
import { RuntimeManager } from "../../server/runtime";

it("queues simultaneous sends to the same conversation and runs each request once in order", async () => {
  const dir = await mkdtemp(join(tmpdir(), "af-turn-admission-"));
  const kernel = await AutumnFlowDurableKernel.open({
    dbPath: join(dir, "autumnflow.sqlite"),
    toolOutputsDir: join(dir, "spools"),
  });
  const manager = new RuntimeManager(kernel);
  const agentId = "codex";
  const firstReply = Promise.withResolvers<void>();
  try {
    await manager.init();
    vi.spyOn(manager, "ensureSessionOpen").mockResolvedValue({ externalSessionId: "fixture", restored: false });
    const completed = { ok: true, value: { stopReason: "end_turn" } } as const;
    const prompt = vi.spyOn(manager.getRuntime(agentId), "promptSession")
      .mockImplementationOnce(async () => {
        await firstReply.promise;
        return completed;
      })
      .mockResolvedValue(completed);
    const { conversationId } = await manager.createConversation({ agentId, cwd: dir });
    const first = { requestId: "first", text: "First prompt" };
    const second = { requestId: "second", text: "Second prompt" };
    const [started, queued] = await Promise.all([
      manager.sendMessage(conversationId, first),
      manager.sendMessage(conversationId, second),
    ]);
    expect(started.outcome).toBe("started");
    expect(queued.outcome).toBe("queued");
    expect((await kernel.snapshotInbox(conversationId))?.items.map((item) => item.requestId)).toEqual(["second"]);
    expect(await manager.sendMessage(conversationId, first)).toEqual({ ...started, duplicate: true });
    expect(await manager.sendMessage(conversationId, second)).toEqual({ ...queued, duplicate: true });

    firstReply.resolve();
    await expect.poll(async () => (await kernel.readEntriesWindow(conversationId)).entries.length).toBe(4);

    const { entries } = await kernel.readEntriesWindow(conversationId);
    const users = entries.filter((entry) => entry.kind === "af.user");
    const turns = entries.filter((entry) => entry.kind === "af.turn");
    expect(users.map((entry) => entry.data.requestId)).toEqual(["first", "second"]);
    expect(turns.map((entry) => [entry.data.userEntryId, entry.data.status])).toEqual(
      users.map((entry) => [entry.id, "done"]),
    );
    expect((await kernel.snapshotInbox(conversationId))?.items).toHaveLength(0);
    expect(await manager.sendMessage(conversationId, second)).toEqual({
      outcome: "started",
      turnId: turns[1].data.turnId,
      userEntryId: users[1].id,
      duplicate: true,
    });
    expect(prompt).toHaveBeenCalledTimes(2);
  } finally {
    firstReply.resolve();
    await manager.shutdown();
    await kernel.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("runs an interrupt before existing messages after delayed cancellation, never starts an idle steer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "af-interrupt-"));
  const kernel = await AutumnFlowDurableKernel.open({
    dbPath: join(dir, "db.sqlite"),
    toolOutputsDir: join(dir, "spools"),
  });
  const manager = new RuntimeManager(kernel);
  const gate = Promise.withResolvers<void>();
  try {
    await manager.init();
    vi.spyOn(manager, "ensureSessionOpen").mockResolvedValue({ externalSessionId: "fixture", restored: false });
    const done = { ok: true, value: { stopReason: "end_turn" } } as const;
    const prompt = vi
      .spyOn(manager.getRuntime("codex"), "promptSession")
      .mockImplementationOnce(async () => {
        await gate.promise;
        return done;
      })
      .mockResolvedValue(done);
    const { conversationId: c } = await manager.createConversation({ agentId: "codex", cwd: dir });
    await manager.sendMessage(c, { text: "A" });
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
    await manager.sendMessage(c, { text: "B" });
    await manager.sendMessage(c, { text: "C", delivery: "interrupt" });
    gate.resolve();
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(3));
    await manager.waitForTurn(c);
    const { entries } = await kernel.readEntriesWindow(c);
    expect(entries.filter((x) => x.kind === "af.user").map((x) => x.data.text)).toEqual(["A", "C", "B"]);
    expect(entries.filter((x) => x.kind === "af.turn").map((x) => x.data.status)).toEqual([
      "cancelled",
      "done",
      "done",
    ]);
    const d = await kernel.enqueueSubmission(c, { text: "D", blocks: [] });
    expect(await manager.steerQueuedSubmission(c, d.item.submissionId)).toBe(false);
    expect((await kernel.snapshotInbox(c))?.items).toHaveLength(1);
    expect(prompt).toHaveBeenCalledTimes(3);
    await manager.changeQueue(c, { action: "pause" });
    expect(await kernel.clearInbox(c)).toBe(1);
    expect(await kernel.snapshotInbox(c)).toMatchObject({ paused: true, items: [] });
    expect((await manager.sendMessage(c, { text: "still waiting" })).outcome).toBe("queued");
  } finally {
    gate.resolve();
    await manager.shutdown();
    await kernel.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("reserves a queued steer exactly once across two windows and settlement", async () => {
  const dir = await mkdtemp(join(tmpdir(), "af-steer-"));
  const kernel = await AutumnFlowDurableKernel.open({
    dbPath: join(dir, "db.sqlite"),
    toolOutputsDir: join(dir, "spools"),
  });
  const manager = new RuntimeManager(kernel);
  const gate = Promise.withResolvers<void>(),
    ack = Promise.withResolvers<void>();
  try {
    await manager.init();
    const runtime = manager.getRuntime("codex");
    const { conversationId: c } = await kernel.createConversation({
      agentId: "codex",
      cwd: dir,
      externalSessionId: "fixture",
    });
    vi.spyOn(manager, "ensureSessionOpen").mockResolvedValue({ externalSessionId: "fixture", restored: false });
    vi.spyOn(runtime, "capabilities", "get").mockReturnValue({ ...runtime.capabilities, steering: "inject" });
    const done = { ok: true, value: { stopReason: "end_turn" } } as const;
    const prompt = vi
      .spyOn(runtime, "promptSession")
      .mockImplementationOnce(async () => {
        await gate.promise;
        return done;
      })
      .mockResolvedValue(done);
    const steer = vi.spyOn(runtime, "steerSession").mockImplementation(async () => {
      await ack.promise;
      return { ok: true, value: undefined };
    });
    const original = await manager.sendMessage(c, { text: "A" });
    if (original.outcome !== "started") throw new Error("Expected active turn");
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
    const { item } = await kernel.enqueueSubmission(c, { text: "B", blocks: [] });
    await manager.sendMessage(c, { text: "C" });
    const first = manager.steerQueuedSubmission(c, item.submissionId);
    await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
    expect(await manager.steerQueuedSubmission(c, item.submissionId)).toBe(false);
    expect(await kernel.withdrawSubmission(c, item.submissionId)).toBe(false);
    gate.resolve();
    await manager.waitForTurn(c);
    expect(prompt).toHaveBeenCalledTimes(1);
    ack.resolve();
    expect(await first).toBe(true);
    await manager.waitForTurn(c);
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(steer).toHaveBeenCalledTimes(1);
    const { entries } = await kernel.readEntriesWindow(c);
    const users = entries.filter((entry) => entry.kind === "af.user");
    expect(users.map(({ data }) => [data.text, data.steerTurnId])).toEqual([
      ["A", undefined],
      ["B", original.turnId],
      ["C", undefined],
    ]);
    expect((await kernel.snapshotInbox(c))?.items).toEqual([]);
  } finally {
    gate.resolve();
    ack.resolve();
    await manager.shutdown();
    await kernel.close();
    await rm(dir, { force: true, recursive: true });
  }
});


it("persists edited multimodal queued prompts and paused queue state across full kernel restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "af-queue-persist-"));
  const dbPath = join(dir, "db.sqlite");
  const spools = join(dir, "spools");
  const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

  const kernel1 = await AutumnFlowDurableKernel.open({ dbPath, toolOutputsDir: spools });
  const manager1 = new RuntimeManager(kernel1);
  let convId = 0;
  let firstSubId = 0;
  let secondSubId = 0;
  try {
    await manager1.init();
    const created = await kernel1.createConversation({
      agentId: "codex",
      cwd: dir,
      externalSessionId: "fixture",
    });
    convId = created.conversationId;
    await manager1.changeQueue(convId, { action: "pause" });

    const first = await kernel1.enqueueSubmission(convId, {
      text: "纯文本排队",
      blocks: [{ type: "text", text: "纯文本排队" }],
    });
    const second = await kernel1.enqueueSubmission(convId, {
      text: "带图消息",
      blocks: [
        { type: "text", text: "带图消息" },
        { type: "image", data: tinyPng, mimeType: "image/png", name: "orig.png" },
      ],
    });
    firstSubId = first.item.submissionId;
    secondSubId = second.item.submissionId;

    // 1. Add a pasted screenshot to a previously text-only queued item
    expect(
      await manager1.changeQueue(convId, {
        action: "edit",
        submissionId: firstSubId,
        text: "加上截图一起排查",
        previous: "纯文本排队",
        blocks: [
          { type: "text", text: "加上截图一起排查" },
          { type: "image", data: tinyPng, mimeType: "image/png", name: "pasted-shot.png" },
        ],
      }),
    ).toBe(true);

    // 2. Allow image-only edit (empty text + preserved image block)
    expect(
      await manager1.changeQueue(convId, {
        action: "edit",
        submissionId: secondSubId,
        text: "",
        previous: "带图消息",
        blocks: [{ type: "image", data: tinyPng, mimeType: "image/png", name: "orig.png" }],
      }),
    ).toBe(true);

    // 3. Reject completely empty edit (empty text AND no blocks)
    expect(
      await manager1.changeQueue(convId, {
        action: "edit",
        submissionId: secondSubId,
        text: "   ",
        previous: "",
        blocks: [],
      }),
    ).toBe(false);
  } finally {
    await manager1.shutdown();
    await kernel1.close();
  }

  // Reopen SQLite from scratch (simulating app exit + relaunch)
  const kernel2 = await AutumnFlowDurableKernel.open({ dbPath, toolOutputsDir: spools });
  try {
    const recovery = await kernel2.recoverAfterRestart();
    expect(recovery.preservedInboxItems).toBe(2);

    const inbox = await kernel2.snapshotInbox(convId);
    expect(inbox?.paused).toBe(true);
    expect(inbox?.items).toHaveLength(2);
    expect(inbox?.items[0]).toMatchObject({
      submissionId: firstSubId,
      text: "加上截图一起排查",
      blocks: [
        { type: "text", text: "加上截图一起排查" },
        { type: "image", data: tinyPng, mimeType: "image/png", name: "pasted-shot.png" },
      ],
    });
    expect(inbox?.items[1]).toMatchObject({
      submissionId: secondSubId,
      text: "",
      blocks: [{ type: "image", data: tinyPng, mimeType: "image/png", name: "orig.png" }],
    });
  } finally {
    await kernel2.close();
    await rm(dir, { recursive: true, force: true });
  }
});
