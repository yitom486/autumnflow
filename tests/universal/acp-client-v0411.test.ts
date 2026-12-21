import { describe, expect, it, vi } from "vitest";
import { resolveDeclaredCapabilities, sessionControls } from "@yitom/acp-client";
import { hostApprovalModeToAcpPermissionMode } from "../../server/runtime/agent-runtime";
import { resolveRuntimePlugin, BUILTIN_AGENT_PROFILES } from "../../server/runtime/catalog";
import { StatelessMcpHealth } from "../../server/runtime/mcp-health";
import { ConversationSessionOps, type ConversationSessionOpsHost } from "../../server/runtime/session-ops";
import type { ManagedAgentRuntime } from "../../server/runtime/agent-runtime";
import type { AutumnFlowDurableKernel } from "../../server/durable";

describe("@yitom/acp-client 0.4.11 compatibility", () => {
  it("maps HostApprovalMode cleanly to revocable AcpPermissionMode", () => {
    expect(hostApprovalModeToAcpPermissionMode("auto_all")).toBe("auto");
    expect(hostApprovalModeToAcpPermissionMode("auto_readonly")).toBe("manual");
    expect(hostApprovalModeToAcpPermissionMode("ask")).toBe("manual");
    expect(hostApprovalModeToAcpPermissionMode(null)).toBe("manual");
    expect(hostApprovalModeToAcpPermissionMode(undefined)).toBe("manual");
  });

  it("distinguishes Codex conversation rewind from Claude workspace-file rewind via sessionControls", () => {
    const codexProfile = BUILTIN_AGENT_PROFILES.find((p) => p.id === "codex")!;
    const claudeProfile = BUILTIN_AGENT_PROFILES.find((p) => p.id === "claude")!;

    const codexPlugin = resolveRuntimePlugin(codexProfile);
    const claudePlugin = resolveRuntimePlugin(claudeProfile);

    const codexControls = sessionControls(
      resolveDeclaredCapabilities(codexPlugin.capabilities),
      codexPlugin.dialect?.checkpointKind,
    );
    const claudeControls = sessionControls(
      resolveDeclaredCapabilities(claudePlugin.capabilities),
      claudePlugin.dialect?.checkpointKind,
    );

    expect(codexControls.rewind).toBe("conversation");
    expect(codexControls.checkpoint).toBe("turn");
    expect(claudeControls.rewind).toBe("files");
    expect(claudeControls.checkpoint).toBe("message");
  });

  it("recognizes automatic MCP rediscovery after transport disconnect (0.4.11)", () => {
    const health = new StatelessMcpHealth();
    health.discovered();
    const beforeDisconnect = health.disconnects;

    health.closed();
    expect(health.needsRecovery(beforeDisconnect)).toBe(true);

    // Runtime automatically reconnects & calls tools/list (e.g. after Codex rewind)
    health.discovered();
    expect(health.needsRecovery(beforeDisconnect)).toBe(false);
  });

  it("pushes live permission mode updates to connected runtime and records accurate rewind semantics", async () => {
    const setSessionPermissionMode = vi.fn(() => ({ ok: true as const, value: undefined }));
    const rewindSession = vi.fn(async () => ({ ok: true as const, value: { rolledBack: true } }));
    const appendRewind = vi.fn(async () => {});
    const updateMeta = vi.fn(async (_id: number, fn: (draft: { approvalMode: string }) => void) => {
      const draft = { approvalMode: "ask" };
      fn(draft);
    });

    const codexRuntime = {
      connected: true,
      capabilities: { rewind: true },
      controls: {
        steering: "inject",
        fork: "checkpoint",
        checkpoint: "turn",
        compact: "plain",
        rewind: "conversation",
        approval: "host",
      },
      setSessionPermissionMode,
      rewindSession,
    } as unknown as ManagedAgentRuntime;

    const host: ConversationSessionOpsHost = {
      kernel: {
        snapshotMeta: vi.fn(async () => ({
          agentId: "codex",
          externalSessionId: "ext-1",
          approvalMode: "ask",
        })),
        updateMeta,
        appendRewind,
      } as unknown as AutumnFlowDurableKernel,
      getRuntime: () => codexRuntime,
      hasRuntime: () => true,
      hasActiveTurn: () => false,
      ensureSessionOpen: async () => ({ externalSessionId: "ext-1", restored: true }),
      getOpenedSessionId: () => "ext-1",
      registerOpenedSession: () => {},
    };

    const ops = new ConversationSessionOps(host);

    await ops.setConversationApprovalMode(42, "auto_all");
    expect(setSessionPermissionMode).toHaveBeenCalledWith("ext-1", "auto_all");

    await ops.rewindConversation(42, { numTurns: 2, targetEntryId: 10 });
    expect(appendRewind).toHaveBeenCalledWith(
      42,
      expect.objectContaining({
        filesRewound: false,
        note: expect.stringContaining("未修改工作区文件"),
      }),
    );
  });
});
