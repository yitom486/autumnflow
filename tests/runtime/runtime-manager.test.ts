import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PERMISSION_TTL_MS } from "../../shared/durable-types";
import { AutumnFlowDurableKernel } from "../../server/durable";
import {
  BUILTIN_AGENT_PROFILES,
  computeModelVariantGroups,
  resolveRuntimePlugin,
  RuntimeManager,
  studioMcpHealth,
} from "../../server/runtime";
import { terminalBlock, terminalContext } from "../../shared/terminal-context";
import { startMcpUiServer, stopMcpUiServer } from "../../server/universal/mcp-ui-server";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIXTURE_AGENT = path.resolve(__dirname, "../fixtures/mock-acp-agent.ts");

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

describe("RuntimeManager + AcpClientEngine + Durable Kernel black-box integration", () => {
  let tempDir = "";
  let workspaceA = "";
  let workspaceB = "";
  let outsideDir = "";
  let kernel: AutumnFlowDurableKernel;
  let manager: RuntimeManager;

  const mockAgent = () => ({
    id: "mock-acp",
    name: "mock-acp",
    title: "Mock ACP Agent",
    description: "Black-box mock ACP stdio agent",
    homepage: null,
    runtimeId: "mock-acp",
    command: process.platform === "win32" ? "bun.exe" : "bun",
    args: ["run", FIXTURE_AGENT],
    env: {},
    defaultCwd: workspaceA,
    authHint: null,
    installHint: null,
  });

  beforeAll(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "af-runtime-test-"));
    workspaceA = path.join(tempDir, "ws-a");
    workspaceB = path.join(tempDir, "ws-b");
    outsideDir = path.join(tempDir, "outside");
    await fsp.mkdir(workspaceA, { recursive: true });
    await fsp.mkdir(workspaceB, { recursive: true });
    await fsp.mkdir(outsideDir, { recursive: true });

    await startMcpUiServer(25960);

    kernel = await AutumnFlowDurableKernel.open({
      dbPath: path.join(tempDir, "runtime.sqlite"),
      toolOutputsDir: path.join(tempDir, "tool-outputs"),
    });
    manager = new RuntimeManager(kernel);
    await manager.init();

    await manager.upsertCustomAgent(mockAgent());
  }, 20000);

  afterAll(async () => {
    await manager?.shutdown();
    await kernel?.close();
    await stopMcpUiServer();
    if (tempDir) {
      await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("exposes exactly the 9 single-best built-in runtimes and attaches registry dialects to custom agents", () => {
    const ids = BUILTIN_AGENT_PROFILES.map((p) => p.id);
    expect(ids).toEqual([
      "codex",
      "claude",
      "antigravity",
      "opencode",
      "cursor",
      "copilot",
      "gemini",
      "deepseek",
      "pi",
    ]);
    // Verify legacy antigravity-stdio bridge is retired in favor of native antigravity-cli.
    expect(ids).not.toContain("antigravity-stdio");
    const agy = BUILTIN_AGENT_PROFILES.find((p) => p.id === "antigravity")!;
    expect(agy.runtimeId).toBe("antigravity-cli");
    expect(resolveRuntimePlugin(agy).dialect).toBeDefined();

    // Verify custom/registry agent (e.g. "kilo" / "cline" / "goose") auto-inherits curated dialect bundle.
    const customCline = resolveRuntimePlugin({
      id: "cline",
      runtimeId: "cline",
      name: "cline",
      title: "Cline",
      description: "",
      homepage: null,
      command: "cline",
      args: ["--acp"],
      env: {},
      defaultCwd: null,
      authHint: "",
      installHint: "",
      builtin: false,
    });
    expect(customCline.id).toBe("cline");
    expect(customCline.manifest.command).toBe("cline");
  });

  it("persists late background session updates after the turn has settled", async () => {
    const conv = await manager.createConversation({
      agentId: "mock-acp",
      cwd: workspaceA,
      title: "Background updates",
    });
    await manager.sendMessage(conv.conversationId, { text: "trigger_inspect_session" });
    await manager.waitForTurn(conv.conversationId);
    const meta = await kernel.snapshotMeta(conv.conversationId);
    expect(meta?.externalSessionId).toBeTruthy();

    // ACP normally ends a turn with the prompt response, but background agents
    // can still emit session/update afterwards. Route it through the same
    // inbound path the engine uses and make sure it becomes durable.
    const dispatch = (
      manager as unknown as {
        handleSessionUpdate: (agentId: string, params: Record<string, unknown>) => void;
      }
    ).handleSessionUpdate.bind(manager);
    dispatch("mock-acp", {
      sessionId: meta!.externalSessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "bg-tool-1",
        title: "读取测试卡池",
        name: "read_file",
        kind: "read",
        status: "completed",
        rawInput: { path: "card-engine/cards.json" },
      },
    });
    dispatch("mock-acp", {
      sessionId: meta!.externalSessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "后台子任务完成：Card-Engine 1EE7 测试卡池验收与交接。" },
      },
    });

    await waitUntil(async () => {
      const win = await kernel.readEntriesWindow(conv.conversationId);
      return win.entries.some(
        (entry) => entry.kind === "af.turn" && entry.data.stopReason === "background",
      );
    });

    const win = await kernel.readEntriesWindow(conv.conversationId);
    const background = win.entries.find(
      (entry) => entry.kind === "af.turn" && entry.data.stopReason === "background",
    );
    expect(background?.kind).toBe("af.turn");
    if (background?.kind === "af.turn") {
      expect(background.data.text).toContain("Card-Engine 1EE7");
      expect(background.data.userEntryId).toBeNull();
      expect(background.data.toolCalls).toHaveLength(1);
      expect(background.data.toolCalls[0]?.title).toBe("读取测试卡池");
    }
  });

  it("serves multiple workspaces on one AcpClientEngine and enforces StudioHostGuard write boundaries", async () => {
    const convA = await manager.createConversation({
      agentId: "mock-acp",
      cwd: workspaceA,
      title: "Workspace A",
    });
    const convB = await manager.createConversation({
      agentId: "mock-acp",
      cwd: workspaceB,
      title: "Workspace B",
    });

    await manager.sendMessage(convA.conversationId, { text: "trigger_inspect_session" });
    await manager.waitForTurn(convA.conversationId);

    await manager.sendMessage(convB.conversationId, { text: "trigger_inspect_session" });
    await manager.waitForTurn(convB.conversationId);

    const winA = await kernel.readEntriesWindow(convA.conversationId);
    const winB = await kernel.readEntriesWindow(convB.conversationId);
    const turnA = winA.entries.find((e) => e.kind === "af.turn");
    const turnB = winB.entries.find((e) => e.kind === "af.turn");
    expect(turnA?.kind).toBe("af.turn");
    expect(turnB?.kind).toBe("af.turn");

    const parsedA = JSON.parse(turnA!.kind === "af.turn" ? turnA!.data.text : "{}");
    const parsedB = JSON.parse(turnB!.kind === "af.turn" ? turnB!.data.text : "{}");
    expect(path.resolve(parsedA.cwd)).toBe(path.resolve(workspaceA));
    expect(path.resolve(parsedB.cwd)).toBe(path.resolve(workspaceB));
    // Verify studio-ui MCP server was injected automatically.
    expect(
      (parsedA.mcpServers as Array<{ name: string }>).some((s) => s.name === "studio-ui"),
    ).toBe(true);

    const header = (info: { mcpServers: Array<{ name: string; headers?: Array<{ name: string; value: string }> }> }) =>
      info.mcpServers.find((s) => s.name === "studio-ui")?.headers?.find((h) => h.name === "x-autumnflow-terminal")?.value;
    expect(header(parsedA)).toBeTruthy();
    expect(header(parsedB)).toBeTruthy();
    expect(header(parsedA)).not.toBe(header(parsedB));

    // Host FS write guard: allowed inside workspaceA, denied in outsideDir.
    const insideTarget = path.join(workspaceA, "allowed.txt");
    const outsideTarget = path.join(outsideDir, "blocked.txt");

    await manager.sendMessage(convA.conversationId, { text: `trigger_fs_write ${insideTarget}` });
    await manager.waitForTurn(convA.conversationId);
    expect(await fsp.readFile(insideTarget, "utf8")).toBe("mock-write");

    await manager.sendMessage(convA.conversationId, { text: `trigger_fs_write ${outsideTarget}` });
    await manager.waitForTurn(convA.conversationId);
    const latestA = await kernel.readEntriesWindow(convA.conversationId);
    const lastTurn = latestA.entries[latestA.entries.length - 1];
    expect(lastTurn.kind).toBe("af.turn");
    if (lastTurn.kind === "af.turn") {
      expect(lastTurn.data.text).toContain("GUARD:ERR:");
    }
    await expect(fsp.access(outsideTarget)).rejects.toThrow();
  }, 20000);

  it("persists permission & elicitation interactions in Durable SQLite and resolves them cleanly", async () => {
    const { conversationId } = await manager.createConversation({
      agentId: "mock-acp",
      cwd: workspaceA,
    });

    // 1. Permission round-trip
    await manager.sendMessage(conversationId, { text: "trigger_permission" });
    await waitUntil(async () => {
      const inter = await kernel.snapshotInteractions(conversationId);
      return (inter?.permissions.length ?? 0) === 1;
    });

    const interPerm = await kernel.snapshotInteractions(conversationId);
    const perm = interPerm!.permissions[0];
    expect(perm.kind).toBe("permission");
    const responded = await manager.respondPermission(conversationId, perm.permissionId, {
      outcome: "selected",
      optionId: "allow",
    });
    expect(responded).toBe(true);
    await manager.waitForTurn(conversationId);

    const afterPerm = await kernel.readEntriesWindow(conversationId);
    const permTurn = afterPerm.entries[afterPerm.entries.length - 1];
    expect(permTurn.kind).toBe("af.turn");
    if (permTurn.kind === "af.turn") {
      expect(permTurn.data.status).toBe("done");
      expect(permTurn.data.text).toContain("allow");
    }
    expect((await kernel.snapshotInteractions(conversationId))?.permissions).toHaveLength(0);

    // 2. Elicitation round-trip
    await manager.sendMessage(conversationId, { text: "trigger_elicitation" });
    await waitUntil(async () => {
      const inter = await kernel.snapshotInteractions(conversationId);
      return (inter?.elicitations.length ?? 0) === 1;
    });

    const interElicit = await kernel.snapshotInteractions(conversationId);
    const elicit = interElicit!.elicitations[0];
    expect(elicit.mode).toBe("form");
    const elResponded = await manager.respondElicitation(conversationId, elicit.elicitationId, {
      action: "accept",
      content: { targetEnv: "staging" },
    });
    expect(elResponded).toBe(true);
    await manager.waitForTurn(conversationId);

    const afterElicit = await kernel.readEntriesWindow(conversationId);
    const elicitTurn = afterElicit.entries[afterElicit.entries.length - 1];
    expect(elicitTurn.kind).toBe("af.turn");
    if (elicitTurn.kind === "af.turn") {
      expect(elicitTurn.data.text).toContain("staging");
    }
  }, 20000);

  it("auto-drains Durable InboxDoc sequentially and supports generative UI placeholders + cancel + MCP health", async () => {
    const { conversationId } = await manager.createConversation({
      agentId: "mock-acp",
      cwd: workspaceA,
    });

    // Queue a second turn while the first is awaiting permission.
    const first = await manager.sendMessage(conversationId, {
      requestId: "req-1",
      text: "trigger_permission",
    });
    expect(first.outcome).toBe("started");

    await waitUntil(async () => {
      const inter = await kernel.snapshotInteractions(conversationId);
      return (inter?.permissions.length ?? 0) === 1;
    });

    const second = await manager.sendMessage(conversationId, {
      requestId: "req-2",
      text: "trigger_generative_ui",
      delivery: "queue",
    });
    expect(second.outcome).toBe("queued");
    expect((await kernel.snapshotInbox(conversationId))?.items).toHaveLength(1);

    // Explicit queueing must not trigger the 200 ms automatic dismissal for ordinary sends.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await kernel.snapshotInteractions(conversationId))?.permissions).toHaveLength(1);
    // Approve first turn -> second queued turn auto-drains and emits generative UI placeholders.
    const perm = (await kernel.snapshotInteractions(conversationId))!.permissions[0];
    await manager.respondPermission(conversationId, perm.permissionId, {
      outcome: "selected",
      optionId: "allow",
    });

    await waitUntil(async () => {
      const win = await kernel.readEntriesWindow(conversationId);
      const turns = win.entries.filter((e) => e.kind === "af.turn");
      return turns.length === 2;
    });

    const win = await kernel.readEntriesWindow(conversationId);
    const turns = win.entries.filter((e) => e.kind === "af.turn");
    expect(turns).toHaveLength(2);
    if (turns[1].kind === "af.turn") {
      expect(turns[1].data.text).toContain("::acp-tool[tc-gen-decision]::");
      expect(turns[1].data.toolCalls.some((t) => t.id === "tc-gen-decision")).toBe(true);
    }
    expect((await kernel.snapshotInbox(conversationId))?.items).toHaveLength(0);

    // Verify cancellation settles cleanly.
    await manager.sendMessage(conversationId, { text: "trigger_cancel" });
    await waitUntil(async () => {
      const live = await kernel.snapshotLive(conversationId);
      return Boolean(live?.active && live.thought.includes("awaiting cancellation"));
    });
    await manager.cancelTurn(conversationId);
    await manager.waitForTurn(conversationId);

    const afterCancel = await kernel.readEntriesWindow(conversationId);
    const cancelledTurn = afterCancel.entries[afterCancel.entries.length - 1];
    expect(cancelledTurn.kind).toBe("af.turn");
    if (cancelledTurn.kind === "af.turn") {
      expect(cancelledTurn.data.status).toBe("cancelled");
    }

    // Verify shutdown-initiated interruption records explicit "interrupted" status & explanation.
    await manager.sendMessage(conversationId, { text: "trigger_cancel" });
    await waitUntil(async () => {
      const live = await kernel.snapshotLive(conversationId);
      return Boolean(live?.active && live.thought.includes("awaiting cancellation"));
    });
    await manager.cancelTurn(conversationId, { reason: "interrupted" });
    await manager.waitForTurn(conversationId);

    const afterInterrupt = await kernel.readEntriesWindow(conversationId);
    const interruptedTurn = afterInterrupt.entries[afterInterrupt.entries.length - 1];
    expect(interruptedTurn.kind).toBe("af.turn");
    if (interruptedTurn.kind === "af.turn") {
      expect(interruptedTurn.data.status).toBe("interrupted");
      expect(interruptedTurn.data.stopReason).toBe("interrupted");
      expect(interruptedTurn.data.errorMessage).toContain("守护进程重启");
    }

    // Verify McpConnectionHealth hooks observe tools/list on real studio-ui MCP server.
    const beforeDiscoveries = studioMcpHealth.discoveries;
    const mcpRes = await fetch("http://127.0.0.1:25960/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "health-test", version: "1.0.0" },
        },
      }),
    });
    expect(mcpRes.status).toBe(200);
    const mcpSid = mcpRes.headers.get("mcp-session-id")!;
    const listRes = await fetch("http://127.0.0.1:25960/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "mcp-session-id": mcpSid,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(listRes.status).toBe(200);
    expect(studioMcpHealth.discoveries).toBeGreaterThan(beforeDiscoveries);
    expect(studioMcpHealth.hasDiscoveredClient).toBe(true);
  }, 25000);

  it("drains active turns cleanly without interrupting, persists new prompts to InboxDoc, and resumes them on next boot", async () => {
    const drainDir = await fsp.mkdtemp(path.join(os.tmpdir(), "af-drain-test-"));
    const dbPath = path.join(drainDir, "drain.sqlite");
    const spoolDir = path.join(drainDir, "spools");

    const kernel1 = await AutumnFlowDurableKernel.open({ dbPath, toolOutputsDir: spoolDir });
    const manager1 = new RuntimeManager(kernel1);
    try {
      await manager1.init();
      await manager1.upsertCustomAgent(mockAgent());

      // Conv 1: active turn in flight when drain starts; new prompt queued during drain.
      const conv1 = await manager1.createConversation({ agentId: "mock-acp", cwd: workspaceA });
      // Conv 2: idle conversation receiving a prompt while daemon is draining -> must queue, not start.
      const conv2 = await manager1.createConversation({ agentId: "mock-acp", cwd: workspaceA });
      // Conv 3: interrupted turn + queued follow-up -> boot must preserve order unless autoResumeInterrupted is opted in.
      const conv3 = await manager1.createConversation({ agentId: "mock-acp", cwd: workspaceA });

      await manager1.sendMessage(conv3.conversationId, { text: "trigger_cancel" });
      await waitUntil(async () => {
        const live = await kernel1.snapshotLive(conv3.conversationId);
        return Boolean(live?.active && live.thought.includes("awaiting cancellation"));
      });
      await manager1.cancelTurn(conv3.conversationId, { reason: "interrupted" });
      await manager1.waitForTurn(conv3.conversationId);
      await kernel1.enqueueSubmission(conv3.conversationId, {
        requestId: "req-conv3-after-interrupt",
        text: "trigger_inspect_session",
        blocks: [{ type: "text", text: "trigger_inspect_session" }],
      });

      // Start an active turn on conv1 and wait for it to pause on permission.
      const started = await manager1.sendMessage(conv1.conversationId, {
        requestId: "req-conv1-active",
        text: "trigger_permission",
      });
      expect(started.outcome).toBe("started");
      await waitUntil(async () => ((await kernel1.snapshotInteractions(conv1.conversationId))?.permissions.length ?? 0) === 1);

      // Enter drain mode: active turn keeps running; incoming prompts queue into Durable InboxDoc.
      manager1.beginDrain();
      expect(manager1.inspectActiveWork().draining).toBe(true);

      const queuedDuringDrain1 = await manager1.sendMessage(conv1.conversationId, {
        requestId: "req-conv1-queued",
        text: "trigger_inspect_session",
      });
      expect(queuedDuringDrain1.outcome).toBe("queued");

      const queuedDuringDrain2 = await manager1.sendMessage(conv2.conversationId, {
        requestId: "req-conv2-queued",
        text: "trigger_inspect_session",
      });
      expect(queuedDuringDrain2.outcome).toBe("queued");
      expect(manager1.inspectActiveWork().runningConversations).toEqual([conv1.conversationId]);

      const idlePromise = manager1.waitForIdle(8000);
      const perm = (await kernel1.snapshotInteractions(conv1.conversationId))!.permissions[0];
      await manager1.respondPermission(conv1.conversationId, perm.permissionId, {
        outcome: "selected",
        optionId: "allow",
      });
      expect(await idlePromise).toBe(true);

      // Queued items MUST remain persisted in InboxDoc (not started on the dying manager).
      expect((await kernel1.snapshotInbox(conv1.conversationId))?.items).toHaveLength(1);
      expect((await kernel1.snapshotInbox(conv2.conversationId))?.items).toHaveLength(1);
      await manager1.shutdown();
      await kernel1.close();

      // Boot fresh RuntimeManager #2 on the same SQLite DB (simulating post-restart daemon).
      const kernel2 = await AutumnFlowDurableKernel.open({ dbPath, toolOutputsDir: spoolDir });
      const manager2 = new RuntimeManager(kernel2);
      try {
        await manager2.init();

        // Default safe boot: drains non-interrupted conv1 & conv2, defers conv3's inbox so order is never violated.
        const firstResume = await manager2.resumePersistedWork({ autoResumeInterrupted: false });
        expect(firstResume.drainedConversations.sort((a, b) => a - b)).toEqual(
          [conv1.conversationId, conv2.conversationId].sort((a, b) => a - b),
        );
        expect(firstResume.deferredInboxConversations).toEqual([conv3.conversationId]);
        expect(firstResume.resumedConversations).toEqual([]);

        await manager2.waitForTurn(conv1.conversationId);
        await manager2.waitForTurn(conv2.conversationId);
        expect((await kernel2.snapshotInbox(conv1.conversationId))?.items).toHaveLength(0);
        expect((await kernel2.snapshotInbox(conv2.conversationId))?.items).toHaveLength(0);
        expect((await kernel2.snapshotInbox(conv3.conversationId))?.items).toHaveLength(1);

        // Opt-in autoResumeInterrupted: resumes conv3 first, then auto-drains its queued follow-up in order.
        const secondResume = await manager2.resumePersistedWork({ autoResumeInterrupted: true });
        expect(secondResume.resumedConversations).toEqual([conv3.conversationId]);

        await waitUntil(async () => {
          const inbox3 = await kernel2.snapshotInbox(conv3.conversationId);
          const win3 = await kernel2.readEntriesWindow(conv3.conversationId, { limit: 20 });
          const turns3 = win3.entries.filter((e) => e.kind === "af.turn");
          return (inbox3?.items.length ?? 0) === 0 && turns3.length >= 3;
        }, 12000);

        const win3 = await kernel2.readEntriesWindow(conv3.conversationId, { limit: 20 });
        const turns3 = win3.entries.filter((e) => e.kind === "af.turn");
        expect(turns3).toHaveLength(3);
        if (turns3[0].kind === "af.turn") expect(turns3[0].data.status).toBe("interrupted");
        if (turns3[1].kind === "af.turn") expect(turns3[1].data.status).toBe("done");
        if (turns3[2].kind === "af.turn") expect(turns3[2].data.status).toBe("done");
      } finally {
        await manager2.shutdown();
        await kernel2.close();
      }
    } finally {
      await manager1.shutdown().catch(() => {});
      await kernel1.close().catch(() => {});
      await fsp.rm(drainDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 30000);

  it("does not swallow separate thought_level when Antigravity models have no collapsed variant suffixes", () => {
    const agyProfile = BUILTIN_AGENT_PROFILES.find((p) => p.runtimeId === "antigravity-cli");
    expect(agyProfile).toBeDefined();
    const agyPlugin = resolveRuntimePlugin(agyProfile!);

    // Real Antigravity payload: flat models + independent `thought_level` select option
    const nativeOptions = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
        ],
      },
      {
        id: "thought_level",
        name: "Thinking Level",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "Extra" },
        ],
      },
    ];

    const nativeResult = computeModelVariantGroups(agyPlugin, nativeOptions);
    expect(nativeResult.supported).toBe(false);
    expect(nativeResult.families).toEqual([]);

    // Flattened variant models (when dialect actually collapses choices) MUST still be grouped
    const codexProfile = BUILTIN_AGENT_PROFILES.find((p) => p.id === "codex");
    const codexPlugin = resolveRuntimePlugin(codexProfile!);
    const flattenedOptions = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gpt-5.4/high",
        options: [
          { value: "gpt-5.4/low", name: "GPT-5.4 (low)" },
          { value: "gpt-5.4/high", name: "GPT-5.4 (high)" },
        ],
      },
    ];
    const codexResult = computeModelVariantGroups(codexPlugin, flattenedOptions);
    if (codexPlugin.dialect?.modelVariantFamilies) {
      expect(codexResult.supported).toBe(true);
      expect(codexResult.families.length).toBe(1);
      expect(codexResult.families[0].efforts.length).toBeGreaterThanOrEqual(2);
    }
  });

  it("keeps a paused queue across restart and delivers edited prompts and attachments once in order", async () => {
    const db = { dbPath: path.join(tempDir, "paused.sqlite"), toolOutputsDir: path.join(tempDir, "paused-spools") };
    const first = await AutumnFlowDurableKernel.open(db);
    const sender = new RuntimeManager(first);
    const edited = "trigger_inspect_prompt edited";
    const selection = { title: "Build · 3 行", cwd: workspaceA, shell: "sh", text: "第一行\n```\n  last line  " };
    const reference = terminalBlock(selection);
    const last = "trigger_inspect_prompt last";
    const image = { type: "image", data: "AAAA", mimeType: "image/png" } as const;
    let id: number;
    try {
      await sender.init();
      await sender.upsertCustomAgent(mockAgent());
      id = (await sender.createConversation({ agentId: "mock-acp", cwd: workspaceA })).conversationId;
      await sender.changeQueue(id, { action: "pause" });
      await sender.sendMessage(id, { text: last, blocks: [{ type: "text", text: last }] });
      const drop = await sender.sendMessage(id, { text: "withdraw me" });
      const draft = await sender.sendMessage(id, { text: "draft", blocks: [{ ...image, name: "a.png" }, reference] });
      if (drop.outcome !== "queued" || draft.outcome !== "queued") throw new Error("Paused queue dispatched early");
      expect(await first.withdrawSubmission(id, drop.submissionId)).toBe(true);
      const change = { action: "edit", submissionId: draft.submissionId, previous: "draft" } as const;
      expect(await sender.changeQueue(id, { ...change, text: edited })).toBe(true);
      expect(await sender.changeQueue(id, { ...change, text: "stale edit" })).toBe(false);
      await sender.changeQueue(id, { action: "move", submissionId: draft.submissionId, position: 0 });
    } finally {
      await sender.shutdown();
      await first.close();
    }

    const reopened = await AutumnFlowDurableKernel.open(db);
    const receiver = new RuntimeManager(reopened);
    try {
      await reopened.recoverAfterRestart();
      await receiver.init();
      expect((await receiver.resumePersistedWork()).drainedConversations).toEqual([]);
      expect(await reopened.snapshotInbox(id)).toMatchObject({
        paused: true,
        items: [{ text: edited, blocks: [{ type: "text", text: edited }, { ...image, name: "a.png" }, reference] }, { text: last }],
      });
      expect((await reopened.readEntriesWindow(id)).entries).toHaveLength(0);

      await receiver.changeQueue(id, { action: "resume" });
      await waitUntil(async () => {
        const { entries } = await reopened.readEntriesWindow(id);
        return entries.filter((e) => e.kind === "af.turn").length === 2;
      });
      const { entries } = await reopened.readEntriesWindow(id);
      expect(entries.filter((e) => e.kind === "af.user").map((e) => e.data.text)).toEqual([edited, last]);
      // Inspect what the stdio agent actually received, including the image and any duplicate text blocks.
      const turns = entries.filter((e) => e.kind === "af.turn");
      expect(turns.map((e) => e.data.status)).toEqual(["done", "done"]);
      const payloads = turns.map(({ data }) => {
        const { promptBlocks } = JSON.parse(data.text) as { promptBlocks: Array<{ type: string; text?: string }> };
        // The host can prepend a separate compatibility message on the first ACP request.
        return promptBlocks.filter((block) => !block.text?.startsWith("<acp-compat-context"));
      });
      expect(payloads).toEqual([
        [{ type: "text", text: edited }, image, { type: "text", text: expect.stringContaining(selection.text) }],
        [{ type: "text", text: last }],
      ]);
      const user = entries.find((e) => e.kind === "af.user");
      expect(user?.kind === "af.user" && terminalContext(user.data.blocks[2])).toEqual(selection);
      expect((await reopened.snapshotInbox(id))?.items).toEqual([]);
    } finally {
      await receiver.shutdown();
      await reopened.close();
    }
  });

  it("auto-resumes hard-crashed turns by default with context summary and trips circuit breaker after max consecutive crashes", async () => {
    const crashDir = await fsp.mkdtemp(path.join(os.tmpdir(), "af-crash-resume-"));
    const dbPath = path.join(crashDir, "crash.sqlite");
    const spoolDir = path.join(crashDir, "spools");

    const kernel1 = await AutumnFlowDurableKernel.open({ dbPath, toolOutputsDir: spoolDir });
    await kernel1.upsertCustomAgent(mockAgent());
    const conv = await kernel1.createConversation({ agentId: "mock-acp", cwd: workspaceA });

    // Simulate a hard process crash (SIGKILL) mid-turn: LiveTurnDoc.active stays true in SQLite WAL.
    const begun = await kernel1.beginTurn(conv.conversationId, {
      requestId: "req-original-crash",
      text: "Refactor payment gateway cleanly",
      blocks: [{ type: "text", text: "Refactor payment gateway cleanly" }],
    });
    await kernel1.patchLiveTurn(
      conv.conversationId,
      (live) => {
        live.status = "running";
        live.text = "Finished step 1, moving to step 2...";
        live.toolCalls.push({
          id: "tc-done-1",
          title: "read src/payment.ts",
          kind: "read",
          name: "read_file",
          status: "completed",
          startedAt: 1000,
          completedAt: 1200,
          rawInput: null,
          locations: [],
          rawOutput: null,
          rawError: null,
          content: [],
          outputOverflow: null,
          exitCode: null,
          subagentId: null,
          subagentLabel: null,
        });
      },
      "immediate",
    );
    await kernel1.close();

    // Boot #2: default resumePersistedWork() (autoResumeInterrupted defaults to true!) recovers & auto-resumes.
    const kernel2 = await AutumnFlowDurableKernel.open({ dbPath, toolOutputsDir: spoolDir });
    const manager2 = new RuntimeManager(kernel2);
    try {
      const recovery2 = await kernel2.recoverAfterRestart();
      expect(recovery2.recoveredConversations).toEqual([conv.conversationId]);

      await manager2.init();
      const resumed = await manager2.resumePersistedWork({
        recoveredConversations: recovery2.recoveredConversations,
      });
      expect(resumed.resumedConversations).toEqual([conv.conversationId]);
      expect(resumed.circuitBrokenConversations).toEqual([]);

      await manager2.waitForTurn(conv.conversationId);
      const win = await kernel2.readEntriesWindow(conv.conversationId, { limit: 20 });
      const turns = win.entries.filter((e) => e.kind === "af.turn");
      expect(turns).toHaveLength(2);
      if (turns[0].kind === "af.turn") {
        expect(turns[0].data.turnId).toBe(begun.turnId);
        expect(turns[0].data.status).toBe("interrupted");
      }
      if (turns[1].kind === "af.turn") {
        expect(turns[1].data.status).toBe("done");
        expect(turns[1].data.text).toContain("Auto-resumed after crash");
        expect(turns[1].data.text).toContain("contextIncluded=true");
      }
      const autoUser = win.entries.find(
        (e) => e.kind === "af.user" && e.data.requestId?.startsWith("auto-resume-"),
      );
      expect(autoUser?.kind).toBe("af.user");
      if (autoUser?.kind === "af.user") {
        expect(autoUser.data.text).toContain("Refactor payment gateway cleanly");
        expect(autoUser.data.text).toContain("[已完成] read src/payment.ts");
      }

      // Now test the anti-crash-loop circuit breaker: 2 consecutive interrupted auto-resumes MUST stop auto-resuming.
      const poison = await kernel2.createConversation({ agentId: "mock-acp", cwd: workspaceA });
      for (const reqId of ["req-poison-orig", `auto-resume-${poison.conversationId}-1`, `auto-resume-${poison.conversationId}-2`]) {
        const b = await kernel2.beginTurn(poison.conversationId, {
          requestId: reqId,
          text: reqId,
          blocks: [{ type: "text", text: reqId }],
        });
        await kernel2.settleTurn(poison.conversationId, {
          turnId: b.turnId,
          status: "interrupted",
          stopReason: "interrupted",
        });
      }
      const breakerReport = await manager2.resumePersistedWork({
        recoveredConversations: [poison.conversationId],
        maxAutoResumeAttempts: 2,
      });
      expect(breakerReport.resumedConversations).toEqual([]);
      expect(breakerReport.circuitBrokenConversations).toEqual([poison.conversationId]);
    } finally {
      await manager2.shutdown();
      await kernel2.close();
      await fsp.rm(crashDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 20000);

  it("enforces host approvalMode (auto_readonly / auto_all), preserves question redlines & answers, and syncs mode 3-way", async () => {
    const { conversationId } = await manager.createConversation({
      agentId: "mock-acp",
      cwd: workspaceA,
      approvalMode: "auto_readonly",
      openImmediately: true,
    });

    // 1. In `auto_readonly`, read-only permission auto-approves immediately without pending interaction!
    await manager.sendMessage(conversationId, { text: "trigger_host_approval_read" });
    await manager.waitForTurn(conversationId);
    let win = await kernel.readEntriesWindow(conversationId, { limit: 10 });
    let lastTurn = [...win.entries].reverse().find((e) => e.kind === "af.turn");
    expect(lastTurn?.kind).toBe("af.turn");
    if (lastTurn?.kind === "af.turn") {
      expect(lastTurn.data.text).toContain('"optionId":"allow"');
    }

    // 2. In `auto_readonly`, execute permission STILL blocks for manual approval.
    await manager.sendMessage(conversationId, { text: "trigger_host_approval_exec" });
    await waitUntil(async () => {
      const inter = await kernel.snapshotInteractions(conversationId);
      return (inter?.permissions.length ?? 0) === 1;
    });
    const pendingExec = (await kernel.snapshotInteractions(conversationId))!.permissions[0];
    await manager.respondPermission(conversationId, pendingExec.permissionId, {
      outcome: "selected",
      optionId: "allow",
    });
    await manager.waitForTurn(conversationId);

    // 3. Switch to `auto_all`: normal execute auto-approves immediately without pending interaction!
    await manager.setConversationApprovalMode(conversationId, "auto_all");
    await manager.sendMessage(conversationId, { text: "trigger_host_approval_exec" });
    await manager.waitForTurn(conversationId);
    win = await kernel.readEntriesWindow(conversationId, { limit: 10 });
    lastTurn = [...win.entries].reverse().find((e) => e.kind === "af.turn");
    expect(lastTurn?.kind).toBe("af.turn");
    if (lastTurn?.kind === "af.turn") {
      expect(lastTurn.data.text).toContain('"optionId":"allow"');
    }

    // 4. Even under `auto_all`, structured multi-question (`kind: "question"`) MUST block and forward `answers`!
    await manager.sendMessage(conversationId, { text: "trigger_plan_and_question" });
    await waitUntil(async () => {
      const inter = await kernel.snapshotInteractions(conversationId);
      return (inter?.permissions.length ?? 0) === 1;
    });
    const qPerm = (await kernel.snapshotInteractions(conversationId))!.permissions[0];
    expect(qPerm.kind).toBe("question");
    expect(qPerm.nonAutoApprovable).toBe(true);
    expect(Array.isArray(qPerm.questions) && qPerm.questions.length).toBe(2);

    await manager.respondPermission(conversationId, qPerm.permissionId, {
      outcome: "selected",
      optionId: "submit_answers",
      answers: {
        arch: ["hex"],
        checks: ["unit", "e2e"],
      },
    });
    await manager.waitForTurn(conversationId);

    win = await kernel.readEntriesWindow(conversationId, { limit: 10 });
    lastTurn = [...win.entries].reverse().find((e) => e.kind === "af.turn");
    expect(lastTurn?.kind).toBe("af.turn");
    if (lastTurn?.kind === "af.turn") {
      expect(lastTurn.data.plan).toHaveLength(3);
      expect(lastTurn.data.text).toContain('"arch":["hex"]');
      expect(lastTurn.data.text).toContain('"checks":["unit","e2e"]');
    }
    const metaAfterPlan = await kernel.snapshotMeta(conversationId);
    expect(metaAfterPlan?.planProposed).toContain("重构实施计划");
    await manager.dismissConversationPlanProposed(conversationId);
    expect((await kernel.snapshotMeta(conversationId))?.planProposed).toBeNull();

    // 5. Mode 3-way sync: setConversationMode updates modeId & modes.currentModeId together.
    await manager.setConversationMode(conversationId, "full-access");
    const syncedMeta = await kernel.snapshotMeta(conversationId);
    expect(syncedMeta?.modeId).toBe("full-access");
    expect((syncedMeta?.modes as { currentModeId?: string } | null)?.currentModeId).toBe(
      "full-access",
    );
  }, 20000);

  it("persists pending permissions for 24h across shutdown/restart, keeps queued prompts without cancelling, and resumes on approval or clears on reject/cancel", async () => {
    const persistDir = await fsp.mkdtemp(path.join(os.tmpdir(), "af-perm-persist-"));
    const dbPath = path.join(persistDir, "persist.sqlite");
    const spoolDir = path.join(persistDir, "spools");

    const kernel1 = await AutumnFlowDurableKernel.open({ dbPath, toolOutputsDir: spoolDir });
    const manager1 = new RuntimeManager(kernel1);
    let approveConvId = 0;
    let rejectConvId = 0;
    let cancelConvId = 0;
    let approvePermId = "";
    let rejectPermId = "";

    try {
      await kernel1.upsertCustomAgent(mockAgent());
      await manager1.init();

      // Conv 1: will be approved AFTER restart
      const c1 = await manager1.createConversation({
        agentId: "mock-acp",
        cwd: workspaceA,
        openImmediately: true,
      });
      approveConvId = c1.conversationId;
      await manager1.sendMessage(approveConvId, { text: "trigger_permission" });
      await waitUntil(async () => ((await kernel1.snapshotInteractions(approveConvId))?.permissions.length ?? 0) === 1);

      const livePerm = (await kernel1.snapshotInteractions(approveConvId))!.permissions[0];
      approvePermId = livePerm.permissionId;
      expect(livePerm.persistenceState).toBe("live");
      expect(livePerm.expiresAt).toBe(livePerm.createdAt + DEFAULT_PERMISSION_TTL_MS);

      // Typing a follow-up while awaiting permission MUST queue without cancelling the permission!
      const queuedFollowup = await manager1.sendMessage(approveConvId, {
        text: "follow-up-after-approval",
      });
      expect(queuedFollowup.outcome).toBe("queued");
      await new Promise((r) => setTimeout(r, 300));
      expect((await kernel1.snapshotInteractions(approveConvId))?.permissions).toHaveLength(1);

      // Conv 2: will be rejected AFTER restart
      const c2 = await manager1.createConversation({
        agentId: "mock-acp",
        cwd: workspaceA,
        openImmediately: true,
      });
      rejectConvId = c2.conversationId;
      await manager1.sendMessage(rejectConvId, { text: "trigger_permission" });
      await waitUntil(async () => ((await kernel1.snapshotInteractions(rejectConvId))?.permissions.length ?? 0) === 1);
      rejectPermId = (await kernel1.snapshotInteractions(rejectConvId))!.permissions[0].permissionId;

      // Conv 3: will be explicitly cancelled via cancelTurn() AFTER restart
      const c3 = await manager1.createConversation({
        agentId: "mock-acp",
        cwd: workspaceA,
        openImmediately: true,
      });
      cancelConvId = c3.conversationId;
      await manager1.sendMessage(cancelConvId, { text: "trigger_permission" });
      await waitUntil(async () => ((await kernel1.snapshotInteractions(cancelConvId))?.permissions.length ?? 0) === 1);

      // Graceful shutdown (same path as app update / restart!)
      await manager1.shutdown();
    } finally {
      await kernel1.close();
    }

    // Boot #2: verify all 3 permissions survived shutdown, boot auto-resume does NOT bypass them
    const kernel2 = await AutumnFlowDurableKernel.open({ dbPath, toolOutputsDir: spoolDir });
    const manager2 = new RuntimeManager(kernel2);
    try {
      const recovery = await kernel2.recoverAfterRestart();
      expect(recovery.preservedPermissionConversations).toEqual(
        expect.arrayContaining([approveConvId, rejectConvId, cancelConvId]),
      );

      await manager2.init();
      const resumed = await manager2.resumePersistedWork({
        recoveredConversations: recovery.recoveredConversations,
      });
      // None of the permission-waiting conversations may be auto-resumed or drained prematurely.
      expect(resumed.resumedConversations).not.toContain(approveConvId);
      expect(resumed.resumedConversations).not.toContain(rejectConvId);
      expect(resumed.drainedConversations).not.toContain(approveConvId);
      expect(resumed.deferredInboxConversations).toContain(approveConvId);

      const persisted1 = (await kernel2.snapshotInteractions(approveConvId))!.permissions[0];
      expect(persisted1.permissionId).toBe(approvePermId);
      expect(persisted1.persistenceState).toBe("persisted");
      expect((await kernel2.snapshotCatalog())?.byId[String(approveConvId)]?.awaitingInteraction).toBe(
        true,
      );

      // 1) Approving persisted permission removes it, launches continuation turn, then drains queued inbox!
      const approved = await manager2.respondPermission(approveConvId, approvePermId, {
        outcome: "selected",
        optionId: "allow",
      });
      expect(approved).toBe(true);
      expect((await kernel2.snapshotInteractions(approveConvId))?.permissions).toHaveLength(0);

      await waitUntil(async () => {
        const win = await kernel2.readEntriesWindow(approveConvId, { limit: 30 });
        const turns = win.entries.filter((e) => e.kind === "af.turn" && e.data.status === "done");
        return turns.length >= 2;
      }, 15_000);

      const win1 = await kernel2.readEntriesWindow(approveConvId, { limit: 30 });
      const permResumeUser = win1.entries.find(
        (e) => e.kind === "af.user" && e.data.requestId === `perm-resume-${approvePermId}`,
      );
      expect(permResumeUser?.kind).toBe("af.user");
      if (permResumeUser?.kind === "af.user") {
        expect(permResumeUser.data.text).toContain("明确确认并批准");
      }
      const drainedUser = win1.entries.find(
        (e) => e.kind === "af.user" && e.data.text === "follow-up-after-approval",
      );
      expect(drainedUser).toBeTruthy();

      // 2) Rejecting persisted permission removes it without launching a continuation turn
      const rejected = await manager2.respondPermission(rejectConvId, rejectPermId, {
        outcome: "selected",
        optionId: "reject",
      });
      expect(rejected).toBe(true);
      expect((await kernel2.snapshotInteractions(rejectConvId))?.permissions).toHaveLength(0);
      expect((await kernel2.snapshotCatalog())?.byId[String(rejectConvId)]?.awaitingInteraction).toBe(
        false,
      );
      const win2 = await kernel2.readEntriesWindow(rejectConvId, { limit: 20 });
      expect(
        win2.entries.some(
          (e) => e.kind === "af.system" && e.data.text.includes("已拒绝重启前保留的权限请求"),
        ),
      ).toBe(true);
      expect(win2.entries.some((e) => e.kind === "af.user" && e.data.requestId?.startsWith("perm-resume-"))).toBe(
        false,
      );

      // 3) Explicit cancelTurn() clears persisted permission even when no turn is running
      expect((await kernel2.snapshotInteractions(cancelConvId))?.permissions).toHaveLength(1);
      await manager2.cancelTurn(cancelConvId);
      expect((await kernel2.snapshotInteractions(cancelConvId))?.permissions).toHaveLength(0);
      expect((await kernel2.snapshotCatalog())?.byId[String(cancelConvId)]?.awaitingInteraction).toBe(
        false,
      );
    } finally {
      await manager2.shutdown();
      await kernel2.close();
      await fsp.rm(persistDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 25000);
});
