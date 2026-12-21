import { describe, expect, it, vi } from "vitest";
import { isAcpPermissionMode, resolveDeclaredCapabilities, sessionControls } from "@yitom/acp-client";
import { resolveRuntimePlugin, BUILTIN_AGENT_PROFILES } from "../../server/runtime/catalog";
import { StatelessMcpHealth } from "../../server/runtime/mcp-health";
import { ConversationSessionOps, type ConversationSessionOpsHost } from "../../server/runtime/session-ops";
import type { ManagedAgentRuntime } from "../../server/runtime/agent-runtime";
import type { AutumnFlowDurableKernel } from "../../server/durable";

describe("@yitom/acp-client 0.4.11 compatibility", () => {
  it("recognizes valid 0.4.10 revocable AcpPermissionMode values", () => {
    expect(isAcpPermissionMode("manual")).toBe(true);
    expect(isAcpPermissionMode("session")).toBe(true);
    expect(isAcpPermissionMode("auto")).toBe(true);
    expect(isAcpPermissionMode("auto_all")).toBe(false);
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

  it("records accurate conversation-only vs workspace-file rewind semantics from sessionControls", async () => {
    const rewindSession = vi.fn(async () => ({ ok: true as const, value: { rolledBack: true } }));
    const appendRewind = vi.fn(async () => {});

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
      rewindSession,
    } as unknown as ManagedAgentRuntime;

    const host: ConversationSessionOpsHost = {
      kernel: {
        snapshotMeta: vi.fn(async () => ({
          agentId: "codex",
          externalSessionId: "ext-1",
          approvalMode: "ask",
        })),
        updateMeta: vi.fn(async () => {}),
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
