import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createHost, memoryLinkPair } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AutumnFlowDurableKernel } from "../../server/durable";
import { StudioChordHost } from "../../server/chord";
import { RuntimeManager } from "../../server/runtime";
import { StudioCatalog, type StudioPrincipal } from "../../shared/contracts";
import { startMcpUiServer, stopMcpUiServer } from "../../server/universal/mcp-ui-server";

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 5000,
  stepMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIXTURE_AGENT = path.resolve(__dirname, "../fixtures/mock-acp-agent.ts");

function readConfigValue(
  configOptions: ReadonlyArray<unknown> | undefined,
  configId: string,
): unknown {
  if (!Array.isArray(configOptions)) return undefined;
  for (const item of configOptions) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec.configId === configId || rec.id === configId) {
      return rec.currentValue;
    }
  }
  return undefined;
}

describe("Per-agent preferences durable persistence and replay", () => {
  let tempDir = "";
  let workspace = "";
  let dbPath = "";
  let kernel: AutumnFlowDurableKernel;
  let manager: RuntimeManager;

  beforeAll(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "af-agent-prefs-"));
    workspace = path.join(tempDir, "ws");
    dbPath = path.join(tempDir, "prefs.sqlite");
    await fsp.mkdir(workspace, { recursive: true });
    await startMcpUiServer(25967);

    kernel = await AutumnFlowDurableKernel.open({
      dbPath,
      toolOutputsDir: path.join(tempDir, "tool-outputs"),
    });
    manager = new RuntimeManager(kernel);
    await manager.init();

    // Agent A: standard configOptions (model + thought_level + modes)
    await manager.upsertCustomAgent({
      id: "agent-std",
      name: "agent-std",
      title: "Mock Standard Agent",
      description: "Mock agent with model/thought_level/modes",
      homepage: null,
      runtimeId: "mock-std",
      command: process.platform === "win32" ? "bun.exe" : "bun",
      args: ["run", FIXTURE_AGENT],
      env: { MOCK_PERMISSION_MODES: "1" },
      defaultCwd: workspace,
      authHint: null,
      installHint: null,
    });

    // Agent B: Antigravity-style grouped model family + effort variants
    await manager.upsertCustomAgent({
      id: "agent-agy",
      name: "agent-agy",
      title: "Mock Antigravity Agent",
      description: "Mock agent using antigravity-cli dialect variant families",
      homepage: null,
      runtimeId: "antigravity-cli",
      command: process.platform === "win32" ? "bun.exe" : "bun",
      args: ["run", FIXTURE_AGENT],
      env: { MOCK_VARIANT_MODELS: "1", MOCK_PERMISSION_MODES: "1" },
      defaultCwd: workspace,
      authHint: null,
      installHint: null,
    });

    // Agent C: isolated third agent that should not inherit A or B preferences
    await manager.upsertCustomAgent({
      id: "agent-isolated",
      name: "agent-isolated",
      title: "Mock Isolated Agent",
      description: "Fresh agent without saved preferences",
      homepage: null,
      runtimeId: "mock-isolated",
      command: process.platform === "win32" ? "bun.exe" : "bun",
      args: ["run", FIXTURE_AGENT],
      env: { MOCK_PERMISSION_MODES: "1" },
      defaultCwd: workspace,
      authHint: null,
      installHint: null,
    });
  }, 25000);

  afterAll(async () => {
    await manager?.shutdown();
    await kernel?.close();
    await stopMcpUiServer();
    if (tempDir) {
      await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("persists model, thought_level, modeId, and approvalMode per agent and replays on new conversations", async () => {
    const conv1 = await manager.createConversation({
      agentId: "agent-std",
      cwd: workspace,
      openImmediately: true,
    });

    // Change model, thinking effort (xhigh), mode (full-access), and host approvalMode (auto_all)
    await manager.setConversationConfigOption(conv1.conversationId, "model", "mock-fast");
    await manager.setConversationConfigOption(conv1.conversationId, "thought_level", "xhigh");
    await manager.setConversationMode(conv1.conversationId, "full-access");
    await manager.setConversationApprovalMode(conv1.conversationId, "auto_all");

    const saved = await kernel.getAgentPref("agent-std");
    expect(saved).toMatchObject({
      modeId: "full-access",
      approvalMode: "auto_all",
      configValues: {
        model: "mock-fast",
        thought_level: "xhigh",
      },
    });

    // New conversation for agent-std inherits and replays all persisted preferences automatically
    const conv2 = await manager.createConversation({
      agentId: "agent-std",
      cwd: workspace,
      openImmediately: true,
    });
    const meta2 = await kernel.snapshotMeta(conv2.conversationId);
    expect(meta2?.approvalMode).toBe("auto_all");
    expect(meta2?.modeId).toBe("full-access");
    expect(readConfigValue(meta2?.configOptions, "model")).toBe("mock-fast");
    expect(readConfigValue(meta2?.configOptions, "thought_level")).toBe("xhigh");

    // Different agent remains completely isolated
    const conv3 = await manager.createConversation({
      agentId: "agent-isolated",
      cwd: workspace,
      openImmediately: true,
    });
    const meta3 = await kernel.snapshotMeta(conv3.conversationId);
    expect(meta3?.approvalMode).toBe("ask");
    expect(meta3?.modeId).toBe("auto");
    expect(readConfigValue(meta3?.configOptions, "model")).toBe("mock-default");
    expect(readConfigValue(meta3?.configOptions, "thought_level")).toBe("high");
  }, 25000);

  it("persists Antigravity-style grouped modelVariant (Extra effort) and replays across new sessions and runtime restarts", async () => {
    const conv1 = await manager.createConversation({
      agentId: "agent-agy",
      cwd: workspace,
      openImmediately: true,
    });

    const initialVariants = await manager.getConversationModelVariants(conv1.conversationId);
    expect(initialVariants.supported).toBe(true);
    const neon = initialVariants.families.find((f) => f.label.includes("Neon"));
    expect(neon).toBeDefined();
    const xhighEffort = neon!.efforts.find((e) => e.value === "xhigh" || /xhigh|extra/i.test(e.label));
    expect(xhighEffort).toBeDefined();

    await manager.setConversationModelVariant(conv1.conversationId, neon!.id, xhighEffort!.value);
    await manager.setConversationApprovalMode(conv1.conversationId, "auto_all");

    const pref = await kernel.getAgentPref("agent-agy");
    expect(pref?.modelVariant).toEqual({
      family: neon!.id,
      effort: xhighEffort!.value,
    });
    expect(pref?.approvalMode).toBe("auto_all");
    expect(pref?.configValues.model).toBe("gemini-neon:xhigh");

    // Fresh conversation for agent-agy automatically replays gemini-neon:xhigh (Extra) instead of resetting to High
    const conv2 = await manager.createConversation({
      agentId: "agent-agy",
      cwd: workspace,
      openImmediately: true,
    });
    const variants2 = await manager.getConversationModelVariants(conv2.conversationId);
    expect(variants2.currentRawValue).toBe("gemini-neon:xhigh");
    expect(variants2.currentFamily).toBe(neon!.id);
    expect(variants2.currentEffort).toBe(xhighEffort!.value);

    const meta2 = await kernel.snapshotMeta(conv2.conversationId);
    expect(meta2?.approvalMode).toBe("auto_all");

    // Safely skips retired/invalid saved model or config values without breaking session open
    await kernel.saveAgentPref("agent-agy", {
      modelVariant: { family: "retired-family-v0", effort: "ultra" },
      configValues: { model: "retired-model-id", nonexistent_flag: true },
    });
    const conv3 = await manager.createConversation({
      agentId: "agent-agy",
      cwd: workspace,
      openImmediately: true,
    });
    const meta3 = await kernel.snapshotMeta(conv3.conversationId);
    expect(meta3?.externalSessionId).toBeTruthy();
    expect(meta3?.approvalMode).toBe("auto_all");
  }, 25000);

  it("preserves thought_level=xhigh on legacy pre-upgrade conversations across runtime restart", async () => {
    // Simulate a legacy conversation created before `desiredConfigValues` existed,
    // whose `configOptions` already recorded `thought_level: "xhigh"` and `model: "mock-fast"`.
    const legacy = await kernel.createConversation({
      agentId: "agent-isolated",
      cwd: workspace,
      origin: "created",
      approvalMode: "auto_all",
    });
    await kernel.updateMeta(legacy.conversationId, (draft) => {
      draft.configOptions = [
        { configId: "model", name: "Model", category: "model", type: "select", currentValue: "mock-fast" },
        { configId: "thought_level", name: "Thinking Level", category: "thought_level", type: "select", currentValue: "xhigh" },
      ];
    });

    // When reopened after a restart, ensureSessionOpen replays the legacy snapshot
    // instead of letting the agent's default ("high") overwrite it.
    await manager.ensureSessionOpen(legacy.conversationId);
    const metaAfter = await kernel.snapshotMeta(legacy.conversationId);
    expect(readConfigValue(metaAfter?.configOptions, "model")).toBe("mock-fast");
    expect(readConfigValue(metaAfter?.configOptions, "thought_level")).toBe("xhigh");
  }, 20000);

  it("syncs StudioCatalog.agentPrefs across Chord clients and survives SQLite kernel reopen", async () => {
    const chordHost = await StudioChordHost.start({ kernel, runtimeManager: manager });
    const clientA = createHost<StudioPrincipal>({
      onError: (err) => console.error("[TestClientA]", err),
    });
    const clientB = createHost<StudioPrincipal>({
      onError: (err) => console.error("[TestClientB]", err),
    });
    await clientA.load([], BACKGROUND_CONTEXT);
    await clientB.load([], BACKGROUND_CONTEXT);
    const [serverLinkA, clientLinkA] = memoryLinkPair();
    const [serverLinkB, clientLinkB] = memoryLinkPair();
    chordHost.acceptLink(serverLinkA);
    chordHost.acceptLink(serverLinkB);
    clientA.connect(clientLinkA, { principal: { kind: "server" } }, BACKGROUND_CONTEXT);
    clientB.connect(clientLinkB, { principal: { kind: "server" } }, BACKGROUND_CONTEXT);

    try {
      const catalogA = await clientA.get(StudioCatalog, {}, BACKGROUND_CONTEXT);
      const catalogB = await clientB.get(StudioCatalog, {}, BACKGROUND_CONTEXT);
      const updated = await catalogA.saveAgentPref(
        {
          agentId: "codex",
          approvalMode: "auto_readonly",
          modeId: "auto",
          modelVariant: { family: "gpt-5.4", effort: "high" },
          configValues: { reasoning_effort: "high" },
        },
        BACKGROUND_CONTEXT,
      );
      expect(updated.byAgent.codex).toMatchObject({
        approvalMode: "auto_readonly",
        modeId: "auto",
        modelVariant: { family: "gpt-5.4", effort: "high" },
        configValues: { reasoning_effort: "high" },
      });
      await waitUntil(() => catalogB.agentPrefs.value.byAgent.codex?.approvalMode === "auto_readonly");
      expect(catalogB.agentPrefs.value.byAgent.codex?.modelVariant).toEqual({
        family: "gpt-5.4",
        effort: "high",
      });
    } finally {
      await clientA.close(BACKGROUND_CONTEXT);
      await clientB.close(BACKGROUND_CONTEXT);
      await chordHost.close();
    }

    // Reopen a fresh SQLite Durable kernel against the same DB file to confirm durability on disk
    await manager.shutdown();
    await kernel.close();

    kernel = await AutumnFlowDurableKernel.open({
      dbPath,
      toolOutputsDir: path.join(tempDir, "tool-outputs"),
    });
    manager = new RuntimeManager(kernel);
    await manager.init();

    const persistedCodex = await kernel.getAgentPref("codex");
    expect(persistedCodex).toMatchObject({
      approvalMode: "auto_readonly",
      modeId: "auto",
      modelVariant: { family: "gpt-5.4", effort: "high" },
      configValues: { reasoning_effort: "high" },
    });
    const persistedStd = await kernel.getAgentPref("agent-std");
    expect(persistedStd).toMatchObject({
      approvalMode: "auto_all",
      modeId: "full-access",
      configValues: { model: "mock-fast", thought_level: "xhigh" },
    });
  }, 20000);
});
