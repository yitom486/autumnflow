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
