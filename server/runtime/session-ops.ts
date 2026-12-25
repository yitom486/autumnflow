import { revokeTerminalAccess } from "../universal/terminal-access";
import { parseAcpConfigOptions } from "@yitom/acp-client";
import type { AcpTerminalOutputSnapshot } from "@yitom/acp-client/internal";
import {
  extractModeFromConfigOptions,
  syncMetaModeId,
  toStrictJson,
  type AgentModelVariantPref,
  type HostApprovalMode,
  type JsonValue,
  type TrustedMcpRule,
} from "../../shared/durable-types";
import type { AutumnFlowDurableKernel } from "../durable";
import type { ManagedAgentRuntime } from "./agent-runtime";
import type { ModelVariantGroupView } from "./catalog";
import type {
  CompactConversationOptions,
  ForkConversationOptions,
  RewindConversationOptions,
} from "./replay-fold";

export interface ConversationSessionOpsHost {
  kernel: AutumnFlowDurableKernel;
  getRuntime: (agentId: string) => ManagedAgentRuntime;
  hasRuntime: (agentId: string) => boolean;
  hasActiveTurn: (conversationId: number) => boolean;
  ensureSessionOpen: (conversationId: number) => Promise<{ externalSessionId: string; restored: boolean }>;
  getOpenedSessionId: (conversationId: number) => string | undefined;
  registerOpenedSession: (agentId: string, conversationId: number, externalSessionId: string) => void;
}

/**
 * Native & dialect conversation-level session mutations (fork, rewind, compact,
 * mode/config/model-variant updates, trusted MCP rules, tool output reads).
 */
export class ConversationSessionOps {
  private readonly host: ConversationSessionOpsHost;

  constructor(host: ConversationSessionOpsHost) {
    this.host = host;
  }

  async forkConversation(
    conversationId: number,
    options: ForkConversationOptions = {},
  ): Promise<{ conversationId: number; atEntryId: number | null; externalSessionId: string | null }> {
    const meta = await this.host.kernel.snapshotMeta(conversationId);
    if (!meta) throw new Error(`Conversation ${conversationId} does not exist`);

    const runtime = this.host.getRuntime(meta.agentId);
    let forkedExternalSessionId: string | null = null;
    let forkedConfigOptions: unknown = undefined;

    if (runtime.capabilities.fork !== false && meta.externalSessionId) {
      const extSessionId =
        this.host.getOpenedSessionId(conversationId) ??
        (await this.host.ensureSessionOpen(conversationId)).externalSessionId;
      const forked = await runtime.forkSession(extSessionId, {
        cwd: options.cwd ?? undefined,
        upToMessageId: options.upToMessageId,
        lastTurnId: options.lastTurnId,
        beforeTurnId: options.beforeTurnId,
      });
      if (!forked.ok) {
        throw new Error(forked.error.message);
      }
      // Native forks can inherit the parent's MCP headers. Neither thread
      // can reuse that credential. Fresh session opens issue independent ones.
      revokeTerminalAccess(conversationId);
      forkedExternalSessionId = forked.value.sessionId;
      forkedConfigOptions = forked.value.configOptions;
    }

    const created = await this.host.kernel.forkConversation(conversationId, {
      atEntryId: options.atEntryId,
      externalSessionId: forkedExternalSessionId,
      cwd: options.cwd,
      title: options.title,
    });

    if (forkedExternalSessionId) {
      if (runtime.profile.runtimeId === "codex-native") {
        // Codex `thread/fork` in @yitom/acp-client does not forward `config.mcp_servers`,
        // leaving the forked thread without MCP servers (and without a fresh studio-ui
        // terminal-access header). Unsubscribe the bare fork now so the first turn
        // transparently resumes it via `ensureSessionOpen` with full merged MCP servers.
        await runtime.closeSession(forkedExternalSessionId).catch(() => {});
      } else {
        this.host.registerOpenedSession(meta.agentId, created.conversationId, forkedExternalSessionId);
      }
      if (forkedConfigOptions !== undefined) {
        const parsed = parseAcpConfigOptions(forkedConfigOptions);
        if (parsed.length > 0) {
          await this.host.kernel.updateMeta(created.conversationId, (draft) => {
            draft.configOptions = parsed.map((c) => toStrictJson(c));
          });
        }
      }
    }

    return {
      conversationId: created.conversationId,
      atEntryId: created.atEntryId,
      externalSessionId: forkedExternalSessionId,
    };
  }

  async rewindConversation(
    conversationId: number,
    options: RewindConversationOptions = {},
  ): Promise<{ result: JsonValue; dryRun: boolean }> {
    const meta = await this.host.kernel.snapshotMeta(conversationId);
    if (!meta) throw new Error(`Conversation ${conversationId} does not exist`);
    if (this.host.hasActiveTurn(conversationId)) {
      throw new Error("请等待当前轮次完成后再执行回滚（rewind）");
    }

    const runtime = this.host.getRuntime(meta.agentId);
    if (!runtime.capabilities.rewind) {
      throw new Error(`Runtime "${meta.agentId}" does not support rewind`);
    }

    const { externalSessionId } = await this.host.ensureSessionOpen(conversationId);
    const res = await runtime.rewindSession(externalSessionId, {
      numTurns: options.numTurns,
      userMessageId: options.userMessageId,
      checkpointId: options.checkpointId,
      beforeTurnId: options.beforeTurnId,
      dryRun: options.dryRun,
    });
    if (!res.ok) {
      throw new Error(res.error.message);
    }

    const strictResult = toStrictJson(res.value ?? null);
    if (!options.dryRun) {
      const rewindKind = runtime.controls.rewind;
      const filesRewound = rewindKind === "files" || rewindKind === "provider";
      const note =
        rewindKind === "conversation"
          ? options.numTurns !== undefined
            ? `已回溯对话（共 ${options.numTurns} 轮，未修改工作区文件）`
            : "已回溯对话到指定检查点（未修改工作区文件）"
          : rewindKind === "files"
            ? "已回滚工作区文件到指定检查点"
            : options.numTurns !== undefined
              ? `已回滚 ${options.numTurns} 轮`
              : "已回滚到指定检查点";
      await this.host.kernel.appendRewind(conversationId, {
        targetEntryId: options.targetEntryId ?? 0,
        externalMessageId: options.userMessageId ?? options.checkpointId ?? options.beforeTurnId ?? null,
        filesRewound,
        note,
      });
    }

    return { result: strictResult, dryRun: Boolean(options.dryRun) };
  }

  async compactConversation(
    conversationId: number,
    options: CompactConversationOptions = {},
  ): Promise<{ result: JsonValue }> {
    const meta = await this.host.kernel.snapshotMeta(conversationId);
    if (!meta) throw new Error(`Conversation ${conversationId} does not exist`);
    if (this.host.hasActiveTurn(conversationId)) {
      throw new Error("请等待当前轮次完成后再压缩上下文（compact）");
    }

    const runtime = this.host.getRuntime(meta.agentId);
    if (!runtime.capabilities.compaction) {
      throw new Error(`Runtime "${meta.agentId}" does not support compaction`);
    }

    const { externalSessionId } = await this.host.ensureSessionOpen(conversationId);
    const res = await runtime.compactSession(externalSessionId, {
      instructions: options.instructions,
    });
    if (!res.ok) {
      throw new Error(res.error.message);
    }

    const summary =
      res.value &&
      typeof res.value === "object" &&
      typeof (res.value as { summary?: unknown }).summary === "string"
        ? (res.value as { summary: string }).summary
        : null;

    await this.host.kernel.appendCompaction(conversationId, {
      summary,
      instructions: options.instructions?.trim() || null,
    });

    return { result: toStrictJson(res.value ?? null) };
  }

  async setConversationMode(conversationId: number, modeId: string): Promise<void> {
    const meta = await this.host.kernel.snapshotMeta(conversationId);
    if (!meta) throw new Error(`Conversation ${conversationId} does not exist`);
    const runtime = this.host.getRuntime(meta.agentId);
    const { externalSessionId } = await this.host.ensureSessionOpen(conversationId);
    const res = await runtime.setSessionMode(externalSessionId, modeId);
    if (!res.ok) throw new Error(res.error.message);

    await this.host.kernel.updateMeta(conversationId, (draft) => {
      syncMetaModeId(draft, modeId);
    });
    await this.host.kernel.saveAgentPref(meta.agentId, { modeId });
  }

  async setConversationApprovalMode(
    conversationId: number,
    approvalMode: HostApprovalMode,
  ): Promise<void> {
    const meta = await this.host.kernel.snapshotMeta(conversationId);
    if (!meta) throw new Error(`Conversation ${conversationId} does not exist`);
    await this.host.kernel.updateMeta(conversationId, (draft) => {
      draft.approvalMode = approvalMode;
    });
    await this.host.kernel.saveAgentPref(meta.agentId, { approvalMode });
  }

  async dismissConversationPlanProposed(conversationId: number): Promise<void> {
    const meta = await this.host.kernel.snapshotMeta(conversationId);
    if (!meta) throw new Error(`Conversation ${conversationId} does not exist`);
    await this.host.kernel.updateMeta(conversationId, (draft) => {
      draft.planProposed = null;
    });
  }

  async setConversationConfigOption(
    conversationId: number,
    configId: string,
    value: string | boolean,
  ): Promise<void> {
    const meta = await this.host.kernel.snapshotMeta(conversationId);
    if (!meta) throw new Error(`Conversation ${conversationId} does not exist`);
    const runtime = this.host.getRuntime(meta.agentId);
    const { externalSessionId } = await this.host.ensureSessionOpen(conversationId);
    const res = await runtime.setSessionConfigOption(externalSessionId, configId, value);
    if (!res.ok) throw new Error(res.error.message);

    const updatedOptions =
      res.value && typeof res.value === "object" && "configOptions" in (res.value as Record<string, unknown>)
        ? parseAcpConfigOptions((res.value as { configOptions?: unknown }).configOptions)
        : [];

    let derivedMode: string | null = null;
    let derivedVariant: AgentModelVariantPref | null = null;

    await this.host.kernel.updateMeta(conversationId, (draft) => {
      if (updatedOptions.length > 0) {
        draft.configOptions = updatedOptions.map((c) => toStrictJson(c));
        derivedMode =
          extractModeFromConfigOptions(draft.configOptions) ??
          (configId === "mode" && typeof value === "string" && value.trim() ? value.trim() : null);
        if (derivedMode) {
          syncMetaModeId(draft, derivedMode);
        }
      } else {
        draft.configOptions = draft.configOptions.map((item) => {
          if (
            item &&
            typeof item === "object" &&
            !Array.isArray(item) &&
            ((item as Record<string, JsonValue>).configId === configId ||
              (item as Record<string, JsonValue>).id === configId)
          ) {
            return { ...item, currentValue: value };
          }
          return item;
        });
        if (configId === "mode" && typeof value === "string" && value.trim()) {
          derivedMode = value.trim();
          syncMetaModeId(draft, derivedMode);
        }
      }

      draft.desiredConfigValues = {
        ...(draft.desiredConfigValues ?? {}),
        [configId]: value,
      };

      const variants = runtime.computeModelVariants(draft.configOptions);
      if (variants.supported && variants.configId === configId && variants.currentFamily) {
        derivedVariant = {
          family: variants.currentFamily,
          effort: variants.currentEffort ?? null,
        };
        draft.desiredModelVariant = derivedVariant;
      }
    });

    await this.host.kernel.saveAgentPref(meta.agentId, {
      configValues: { [configId]: value },
      ...(derivedMode ? { modeId: derivedMode } : {}),
      ...(derivedVariant ? { modelVariant: derivedVariant } : {}),
    });
  }

  async setConversationModelVariant(
    conversationId: number,
    family: string,
    effort?: string | null,
  ): Promise<void> {
    const meta = await this.host.kernel.snapshotMeta(conversationId);
    if (!meta) throw new Error(`Conversation ${conversationId} does not exist`);
    const runtime = this.host.getRuntime(meta.agentId);
    const { externalSessionId } = await this.host.ensureSessionOpen(conversationId);
    const resolved = runtime.resolveModelVariant(meta.configOptions, family, effort);
    const res = await runtime.setSessionModelVariant(
      externalSessionId,
      meta.configOptions,
      family,
      effort,
    );
    if (!res.ok) throw new Error(res.error.message);

    const updatedOptions =
      res.value && typeof res.value === "object" && "configOptions" in (res.value as Record<string, unknown>)
        ? parseAcpConfigOptions((res.value as { configOptions?: unknown }).configOptions)
        : [];
    const nextVariant: AgentModelVariantPref = { family, effort: effort ?? null };
    let resolvedConfigId = resolved?.configId ?? null;
    let resolvedValue = resolved?.value ?? null;

    await this.host.kernel.updateMeta(conversationId, (draft) => {
      if (updatedOptions.length > 0) {
        draft.configOptions = updatedOptions.map((c) => toStrictJson(c));
        const variants = runtime.computeModelVariants(draft.configOptions);
        if (variants.configId && variants.currentRawValue) {
          resolvedConfigId = variants.configId;
          resolvedValue = variants.currentRawValue;
        }
      } else if (resolvedConfigId && resolvedValue != null) {
        draft.configOptions = draft.configOptions.map((item) => {
          if (
            item &&
            typeof item === "object" &&
            !Array.isArray(item) &&
            ((item as Record<string, JsonValue>).configId === resolvedConfigId ||
              (item as Record<string, JsonValue>).id === resolvedConfigId)
          ) {
            return { ...item, currentValue: resolvedValue };
          }
          return item;
        });
      }

      draft.desiredModelVariant = nextVariant;
      if (resolvedConfigId && resolvedValue != null) {
        draft.desiredConfigValues = {
          ...(draft.desiredConfigValues ?? {}),
          [resolvedConfigId]: resolvedValue,
        };
      }
    });

    await this.host.kernel.saveAgentPref(meta.agentId, {
      modelVariant: nextVariant,
      ...(resolvedConfigId && resolvedValue != null
        ? { configValues: { [resolvedConfigId]: resolvedValue } }
        : {}),
    });
  }

  async getConversationModelVariants(conversationId: number): Promise<ModelVariantGroupView> {
    const meta = await this.host.kernel.snapshotMeta(conversationId);
    if (!meta) {
      return {
        supported: false,
        configId: null,
        currentRawValue: null,
        currentFamily: null,
        currentEffort: null,
        families: [],
      };
    }
    const runtime = this.host.getRuntime(meta.agentId);
    return runtime.computeModelVariants(meta.configOptions);
  }

  async setConversationTrustedMcpTools(
    conversationId: number,
    rules: TrustedMcpRule[],
  ): Promise<void> {
    const meta = await this.host.kernel.snapshotMeta(conversationId);
    if (!meta) throw new Error(`Conversation ${conversationId} does not exist`);

    await this.host.kernel.updateMeta(conversationId, (draft) => {
      draft.trustedMcpTools = rules.map((r) => ({
        serverName: r.serverName,
        toolName: r.toolName ?? null,
      }));
    });

    const extSessionId = this.host.getOpenedSessionId(conversationId);
    if (extSessionId && this.host.hasRuntime(meta.agentId)) {
      const rt = this.host.getRuntime(meta.agentId);
      if (rt.connected) {
        rt.setSessionTrustedMcpTools(extSessionId, rules);
      }
    }
  }

  async readToolOutput(
    filePath: string,
    offset = 0,
    limit = 64 * 1024,
  ): Promise<{ text: string; offset: number; nextOffset: number | null; totalBytes: number }> {
    return this.host.kernel.spool.readSlice(filePath, offset, limit);
  }

  terminalDisplayOutput(
    agentId: string,
    sessionId: string,
    terminalId: string,
  ): AcpTerminalOutputSnapshot {
    const runtime = this.host.getRuntime(agentId);
    return runtime.terminalDisplayOutput({ sessionId, terminalId });
  }
}
