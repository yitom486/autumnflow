import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { AutumnFlowDurableKernel } from "../../server/durable";
import { RuntimeManager } from "../../server/runtime";
import { startMcpUiServer, stopMcpUiServer } from "../../server/universal/mcp-ui-server";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIXTURE_AGENT = path.resolve(__dirname, "../fixtures/mock-acp-agent.ts");
const BUN_BIN = process.platform === "win32" ? "bun.exe" : "bun";

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 8000,
  stepMs = 30,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

type RuntimeManagerInternals = {
  handleSessionUpdate(agentId: string, params: Record<string, unknown>): void;
  handleSessionEvent(agentId: string, event: Record<string, unknown>): void;
};

describe("Background tasks tracking, idle fixes, and auto-wakeup", () => {
  let tempDir = "";
  let workspace = "";
  let kernel: AutumnFlowDurableKernel;
  let manager: RuntimeManager;

  beforeAll(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "af-bg-tasks-test-"));
    workspace = path.join(tempDir, "ws");
    await fsp.mkdir(workspace, { recursive: true });
    await startMcpUiServer(25968);

    kernel = await AutumnFlowDurableKernel.open({
      dbPath: path.join(tempDir, "bg-tasks.sqlite"),
      toolOutputsDir: path.join(tempDir, "tool-outputs"),
    });
    manager = new RuntimeManager(kernel);
    await manager.init();

    await manager.upsertCustomAgent({
      id: "mock-acp",
      name: "mock-acp",
      title: "Mock ACP Agent",
      description: "Background tasks integration test agent",
      homepage: null,
      runtimeId: "mock-acp",
      command: BUN_BIN,
      args: ["run", FIXTURE_AGENT],
      env: {},
      defaultCwd: workspace,
      authHint: null,
      installHint: null,
    });
  }, 20000);

  afterAll(async () => {
    await manager?.shutdown();
    await kernel?.close();
    await stopMcpUiServer();
    if (tempDir) {
      await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("tracks live idle-stream updates and persists tool-only background turns", async () => {
    const { conversationId, externalSessionId } = await manager.createConversation({
      agentId: "mock-acp",
      cwd: workspace,
      openImmediately: true,
    });
    expect(externalSessionId).toBeTruthy();

    const internal = manager as unknown as RuntimeManagerInternals;
    internal.handleSessionUpdate("mock-acp", {
      sessionId: externalSessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "bg-tc-1",
        title: "检查后台构建状态",
        status: "running",
      },
    });

    const liveState = manager.getBackgroundTasks(conversationId);
    expect(liveState.items.some((t) => t.id === "idle-stream" && t.status === "running")).toBe(true);

    internal.handleSessionUpdate("mock-acp", {
      sessionId: externalSessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "bg-tc-1",
        title: "检查后台构建状态",
        status: "completed",
        rawOutput: { ok: true },
      },
    });

    await waitUntil(async () => {
      const win = await kernel.readEntriesWindow(conversationId, { limit: 10 });
      return win.entries.some(
        (e) =>
          e.kind === "af.turn" &&
          e.data.stopReason === "background" &&
          e.data.toolCalls.some((tc) => tc.id === "bg-tc-1" && tc.status === "completed"),
      );
    }, 5000);

    expect(manager.getBackgroundTasks(conversationId).items.some((t) => t.id === "idle-stream")).toBe(
      false,
    );
  }, 15000);

  it("tracks idle running subagents, routes idle child sessions, and wakes conversation when armed", async () => {
    const { conversationId, externalSessionId } = await manager.createConversation({
      agentId: "mock-acp",
      cwd: workspace,
      openImmediately: true,
    });
    expect(externalSessionId).toBeTruthy();

    const internal = manager as unknown as RuntimeManagerInternals;
    // 1. Running subagent while idle is now visible in backgroundTasks.
    internal.handleSessionEvent("mock-acp", {
      type: "subagent_update",
      sessionId: externalSessionId,
      agentId: "worker-1",
      label: "代码审计子代理",
      state: "running",
      summary: "正在扫描依赖",
    });

    const runningTask = manager
      .getBackgroundTasks(conversationId)
      .items.find((t) => t.id === "subagent:worker-1");
    expect(runningTask?.status).toBe("running");
    expect(runningTask?.title).toBe("代码审计子代理");

    // 2. Arm auto-wakeup on exit.
    expect(manager.setBackgroundTaskNotify(conversationId, "subagent:worker-1", true)).toBe(true);
    expect(
      manager.getBackgroundTasks(conversationId).items.find((t) => t.id === "subagent:worker-1")
        ?.notifyOnExit,
    ).toBe(true);

    // 3. Complete subagent -> persists system entry AND auto-wakes conversation with a new turn.
    internal.handleSessionEvent("mock-acp", {
      type: "subagent_update",
      sessionId: externalSessionId,
      agentId: "worker-1",
      label: "代码审计子代理",
      state: "completed",
      summary: "审计全部通过",
    });

    await waitUntil(async () => {
      const win = await kernel.readEntriesWindow(conversationId, { limit: 20 });
      const hasSystem = win.entries.some(
        (e) => e.kind === "af.system" && e.data.text.includes("审计全部通过"),
      );
      const hasWakeupTurn = win.entries.some(
        (e) => e.kind === "af.user" && e.data.displayText.includes("[后台任务完成] 代码审计子代理"),
      );
      const hasAssistantReply = win.entries.some(
        (e) => e.kind === "af.turn" && e.data.status === "done" && e.data.userEntryId !== null,
      );
      return hasSystem && hasWakeupTurn && hasAssistantReply;
    }, 10000);

    // 4. Route idle opencode/child-session update to a child conversation & surface on parent bar.
    internal.handleSessionUpdate("mock-acp", {
      sessionId: externalSessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "子会话后台输出片段" },
        _meta: {
          "opencode/child-session": {
            id: "child-idle-1",
            parentID: externalSessionId,
            title: "后台探索子会话",
          },
        },
      },
    });

    await waitUntil(() => {
      const childTask = manager
        .getBackgroundTasks(conversationId)
        .items.find((t) => t.id === "subagent:child-idle-1");
      return Boolean(childTask && childTask.childConversationId !== null);
    }, 5000);

    const childTask = manager
      .getBackgroundTasks(conversationId)
      .items.find((t) => t.id === "subagent:child-idle-1")!;
    expect(childTask.childConversationId).not.toBeNull();

    await waitUntil(async () => {
      const childWin = await kernel.readEntriesWindow(childTask.childConversationId!, { limit: 10 });
      return childWin.entries.some(
        (e) => e.kind === "af.turn" && e.data.text.includes("子会话后台输出片段"),
      );
    }, 5000);
  }, 20000);

  it("tracks host-managed background terminals, supports auto-wakeup on exit, manual stop, and dismiss", async () => {
    const { conversationId, externalSessionId } = await manager.createConversation({
      agentId: "mock-acp",
      cwd: workspace,
      openImmediately: true,
    });
    expect(externalSessionId).toBeTruthy();

    const runtime = manager.getRuntime("mock-acp");

    // 1. Spawn a short-lived background terminal while idle and arm auto-wakeup.
    const term1 = await runtime.hostGuard.createTerminal({
      sessionId: externalSessionId!,
      command: BUN_BIN,
      args: ["-e", "setTimeout(() => { console.log('BG_TERM_DONE'); }, 220);"],
      cwd: workspace,
    });
    const taskId1 = `terminal:${term1.terminalId}`;
    const running1 = manager.getBackgroundTasks(conversationId).items.find((t) => t.id === taskId1);
    expect(running1?.status).toBe("running");
    expect(running1?.canStop).toBe(true);

    expect(manager.setBackgroundTaskNotify(conversationId, taskId1, true)).toBe(true);

    await waitUntil(async () => {
      const done1 = manager.getBackgroundTasks(conversationId).items.find((t) => t.id === taskId1);
      if (done1?.status !== "completed" || done1.exitCode !== 0) return false;
      const win = await kernel.readEntriesWindow(conversationId, { limit: 20 });
      return win.entries.some(
        (e) => e.kind === "af.turn" && e.data.status === "done" && e.data.userEntryId !== null,
      );
    }, 10000);

    const finished1 = manager.getBackgroundTasks(conversationId).items.find((t) => t.id === taskId1)!;
    expect(finished1.preview).toContain("BG_TERM_DONE");

    // 2. Spawn a long-running background terminal and stop it manually (must NOT wake up).
    const beforeCount = (await kernel.readEntriesWindow(conversationId, { limit: 50 })).entries.length;
    const term2 = await runtime.hostGuard.createTerminal({
      sessionId: externalSessionId!,
      command: BUN_BIN,
      args: ["-e", "setTimeout(() => {}, 30000);"],
      cwd: workspace,
    });
    const taskId2 = `terminal:${term2.terminalId}`;
    expect(manager.setBackgroundTaskNotify(conversationId, taskId2, true)).toBe(true);
    expect(manager.stopBackgroundTask(conversationId, taskId2)).toBe(true);

    await waitUntil(() => {
      const stopped = manager.getBackgroundTasks(conversationId).items.find((t) => t.id === taskId2);
      return stopped?.status === "cancelled";
    }, 5000);

    // Give a brief moment and confirm no wakeup user entry was triggered by manual stop.
    await new Promise((r) => setTimeout(r, 150));
    const afterWin = await kernel.readEntriesWindow(conversationId, { limit: 50 });
    const wakeupUsersAfterStop = afterWin.entries
      .slice(beforeCount)
      .filter((e) => e.kind === "af.user");
    expect(wakeupUsersAfterStop).toHaveLength(0);

    // 3. Dismiss finished tasks cleanly.
    expect(manager.dismissBackgroundTask(conversationId, "*")).toBe(true);
    expect(manager.getBackgroundTasks(conversationId).items).toHaveLength(0);
  }, 20000);

  it("persists real stdio post-end_turn updates end-to-end and keeps Fork & Rewind safe with userEntryId=null turns", async () => {
    const { conversationId } = await manager.createConversation({
      agentId: "mock-acp",
      cwd: workspace,
      openImmediately: true,
    });

    // 1. Real stdio black-box test: prompt settles, then mock-acp-agent emits late tool+text updates over stdio.
    await manager.sendMessage(conversationId, { text: "trigger_late_background_update" });
    await manager.waitForTurn(conversationId);

    await waitUntil(async () => {
      const win = await kernel.readEntriesWindow(conversationId, { limit: 20 });
      return win.entries.some(
        (e) =>
          e.kind === "af.turn" &&
          e.data.userEntryId === null &&
          e.data.stopReason === "background" &&
          e.data.text.includes("REAL_STDIO_LATE_BACKGROUND_RESULT") &&
          e.data.toolCalls.some((tc) => tc.id === "late-stdio-tool" && tc.status === "completed"),
      );
    }, 6000);

    // 2. Forking a conversation that contains synthetic userEntryId=null background turns preserves them cleanly.
    const forked = await manager.forkConversation(conversationId, {
      title: "包含后台消息的分支",
    });
    const forkedWin = await kernel.readEntriesWindow(forked.conversationId, { limit: 20 });
    const forkedBgTurn = forkedWin.entries.find(
      (e) => e.kind === "af.turn" && e.data.stopReason === "background",
    );
    expect(forkedBgTurn?.kind).toBe("af.turn");
    if (forkedBgTurn?.kind === "af.turn") {
      expect(forkedBgTurn.data.userEntryId).toBeNull();
      expect(forkedBgTurn.data.text).toContain("REAL_STDIO_LATE_BACKGROUND_RESULT");
    }

    // Subsequent normal turn on the forked conversation works without drift.
    await manager.sendMessage(forked.conversationId, { text: "fork_followup_check" });
    await manager.waitForTurn(forked.conversationId);
    const afterFollowup = await kernel.readEntriesWindow(forked.conversationId, { limit: 20 });
    const turns = afterFollowup.entries.filter((e) => e.kind === "af.turn");
    expect(turns.length).toBeGreaterThanOrEqual(3);

    // 3. Rewind entry appended after a synthetic background turn keeps transcript intact.
    const bgEntry = afterFollowup.entries.find(
      (e) => e.kind === "af.turn" && e.data.stopReason === "background",
    )!;
    await kernel.appendRewind(forked.conversationId, {
      targetEntryId: bgEntry.id,
      externalMessageId: null,
      filesRewound: false,
      note: "回滚到后台消息检查点",
    });
    const afterRewind = await kernel.readEntriesWindow(forked.conversationId, { limit: 20 });
    expect(
      afterRewind.entries.some(
        (e) => e.kind === "af.rewind" && e.data.targetEntryId === bgEntry.id,
      ),
    ).toBe(true);
  }, 20000);

  it("persists running background tasks to SQLite, marks them interrupted on restart, and auto-resumes on reboot", async () => {
    const crashDir = await fsp.mkdtemp(path.join(os.tmpdir(), "af-bg-crash-test-"));
    const dbPath = path.join(crashDir, "crash-recovery.sqlite");
    const spoolDir = path.join(crashDir, "spools");
    const mockConfig = {
      id: "mock-acp",
      name: "mock-acp",
      title: "Mock ACP Agent",
      description: "Crash recovery test agent",
      homepage: null,
      runtimeId: "mock-acp",
      command: BUN_BIN,
      args: ["run", FIXTURE_AGENT],
      env: {},
      defaultCwd: workspace,
      authHint: null,
      installHint: null,
    };

    let kernel1: AutumnFlowDurableKernel | null = null;
    let manager1: RuntimeManager | null = null;
    let kernel2: AutumnFlowDurableKernel | null = null;
    let manager2: RuntimeManager | null = null;
    try {
      // Boot #1: start a real background terminal + running subagent, persist to SQLite, then shut down.
      kernel1 = await AutumnFlowDurableKernel.open({ dbPath, toolOutputsDir: spoolDir });
      manager1 = new RuntimeManager(kernel1);
      await manager1.init();
      await manager1.upsertCustomAgent(mockConfig);

      const { conversationId, externalSessionId } = await manager1.createConversation({
        agentId: "mock-acp",
        cwd: workspace,
        openImmediately: true,
      });
      await manager1.sendMessage(conversationId, { text: "初始任务：请监控 CI 构建" });
      await manager1.waitForTurn(conversationId);

      const rt1 = manager1.getRuntime("mock-acp");
      await rt1.hostGuard.createTerminal({
        sessionId: externalSessionId!,
        command: BUN_BIN,
        args: ["-e", "setTimeout(() => {}, 30000);"],
        cwd: workspace,
      });
      (manager1 as unknown as RuntimeManagerInternals).handleSessionEvent("mock-acp", {
        type: "subagent_update",
        sessionId: externalSessionId,
        agentId: "ci-watcher",
        label: "CI 监控子代理",
        state: "running",
        summary: "正在等待 Windows E2E",
      });

      await manager1.flushBackgroundTaskWrites();
      const persistedBeforeCrash = await kernel1.snapshotBackgroundTasks(conversationId);
      expect(persistedBeforeCrash?.items.filter((t) => t.status === "running")).toHaveLength(2);

      // Simulate restart/shutdown while both background tasks are still running.
      await manager1.shutdown();
      await kernel1.close();
      manager1 = null;
      kernel1 = null;

      // Boot #2: recover SQLite -> marks running tasks interrupted + hydrates UI + auto-resumes conversation!
      kernel2 = await AutumnFlowDurableKernel.open({ dbPath, toolOutputsDir: spoolDir });
      const recovery = await kernel2.recoverAfterRestart();
      expect(recovery.recoveredBackgroundTaskConversations).toContain(conversationId);

      const recoveredDoc = await kernel2.snapshotBackgroundTasks(conversationId);
      expect(recoveredDoc?.items.filter((t) => t.status === "interrupted")).toHaveLength(2);
      expect(recoveredDoc?.items.every((t) => t.canStop === false)).toBe(true);

      const winBeforeResume = await kernel2.readEntriesWindow(conversationId, { limit: 20 });
      expect(
        winBeforeResume.entries.some(
          (e) =>
            e.kind === "af.system" &&
            e.data.kind === "background_task" &&
            e.data.text.includes("CI 监控子代理"),
        ),
      ).toBe(true);

      manager2 = new RuntimeManager(kernel2);
      await manager2.init();
      // Hydrated immediately on boot so UI displays the interrupted tasks before any new event arrives.
      expect(
        manager2.getBackgroundTasks(conversationId).items.filter((t) => t.status === "interrupted"),
      ).toHaveLength(2);

      const resumed = await manager2.resumePersistedWork({
        recoveredConversations: recovery.recoveredConversations,
        recoveredBackgroundTaskConversations: recovery.recoveredBackgroundTaskConversations,
        autoResumeInterrupted: true,
      });
      expect(resumed.resumedConversations).toContain(conversationId);
      await manager2.waitForTurn(conversationId);

      const winAfterResume = await kernel2.readEntriesWindow(conversationId, { limit: 20 });
      const resumeUser = winAfterResume.entries.find(
        (e) =>
          e.kind === "af.user" &&
          e.data.displayText.includes("后台任务崩溃中断后自动恢复") &&
          e.data.text.includes("CI 监控子代理") &&
          e.data.text.includes("初始任务：请监控 CI 构建"),
      );
      expect(resumeUser).toBeDefined();
      const lastTurn = [...winAfterResume.entries].reverse().find((e) => e.kind === "af.turn");
      expect(lastTurn?.kind === "af.turn" && lastTurn.data.status).toBe("done");

      // Idempotency check: re-running resumePersistedWork does not duplicate the recovery turn.
      const resumedAgain = await manager2.resumePersistedWork({
        autoResumeInterrupted: true,
      });
      expect(resumedAgain.resumedConversations).not.toContain(conversationId);
    } finally {
      await manager1?.shutdown().catch(() => {});
      await kernel1?.close().catch(() => {});
      await manager2?.shutdown().catch(() => {});
      await kernel2?.close().catch(() => {});
      await fsp.rm(crashDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 25000);
});
