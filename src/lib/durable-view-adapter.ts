/**
 * Pure projection layer from Durable / Chord state snapshots into AutumnFlow's
 * frontend view models (`Message[]`, `UsageState`, `AgentSummary`, `SessionItem`,
 * `PendingPermission`, `PendingElicitation`).
 *
 * Replaces all ad-hoc frontend SSE reducers and localStorage thread projections.
 */
import type {
  ContentBlock,
  CreateElicitationRequest,
  PermissionOption,
  RequestPermissionRequest,
  ToolCallContent,
} from "@agentclientprotocol/sdk";
import type { AcpAgentQuota } from "@yitom/acp-client";
import type { SessionArtifact } from "../../shared/acp-session-state";
import type {
  ConversationCatalogRow,
  ConversationCatalogState,
  DurableToolCall,
  DurableUsage,
  InboxItemState,
  LiveTurnState,
  PendingInteractionsState,
  TranscriptEntryView,
} from "../../shared/durable-types";
import type {
  AgentRuntimeStatusDto,
  TranscriptWindowDto,
} from "../../shared/contracts";
import type { Message } from "./message-types";
import type { PendingElicitation, PendingPermission, AgentSummary } from "./universal-api";
import type { QueuedPrompt, UsageState } from "@/stores/studio/types";
import type { SessionItem } from "@/components/universal/SessionRow";

function formatTime(epochMs: number): string {
  try {
    return new Date(epochMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

export function durableUsageToUsageState(usage: DurableUsage | null | undefined): UsageState | null {
  if (!usage) return null;
  const used = usage.usedTokens ?? 0;
  const size = usage.maxTokens ?? 0;
  const inputTokens = usage.inputTokens ?? undefined;
  const outputTokens = usage.outputTokens ?? undefined;
  const totalTokens =
    usage.totalTokens ??
    (inputTokens !== undefined && outputTokens !== undefined
      ? inputTokens + outputTokens
      : undefined);
  const thoughtTokens = usage.thoughtTokens ?? undefined;
  const cachedTokens = usage.cachedReadTokens ?? undefined;
  const cachedWriteTokens = usage.cachedWriteTokens ?? undefined;
  const promptTokens =
    inputTokens !== undefined && cachedTokens !== undefined
      ? inputTokens + cachedTokens
      : inputTokens;
  const cacheHitRate =
    promptTokens && promptTokens > 0 && cachedTokens !== undefined
      ? Math.min(1, Math.max(0, cachedTokens / promptTokens))
      : undefined;

  if (
    used === 0 &&
    size === 0 &&
    inputTokens === undefined &&
    outputTokens === undefined &&
    totalTokens === undefined &&
    thoughtTokens === undefined &&
    usage.costUsd === null
  ) {
    return null;
  }

  return {
    used,
    size,
    ...(usage.costUsd !== null
      ? { cost: { amount: usage.costUsd, currency: usage.currency || "USD" }, costScope: "session" as const }
      : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
  };
}

function mapDurableToolCalls(tools: readonly DurableToolCall[]): NonNullable<Message["toolCalls"]> {
  return tools.map((tc) => ({
    id: tc.id,
    title: tc.title,
    kind: tc.kind ?? undefined,
    name: tc.name ?? undefined,
    status: tc.status,
    startedAt: tc.startedAt ?? undefined,
    completedAt: tc.completedAt ?? undefined,
    rawInput: tc.rawInput ?? undefined,
    locations: tc.locations.map((loc) => ({
      path: loc.path,
      ...(loc.line !== null ? { line: loc.line } : {}),
    })),
    rawOutput: tc.rawOutput ?? undefined,
    rawError: tc.rawError ?? undefined,
    content:
      tc.content.length > 0 ? (tc.content as unknown as ToolCallContent[]) : undefined,
    outputOverflow: tc.outputOverflow,
    exitCode: tc.exitCode,
    subagentId: tc.subagentId,
    subagentLabel: tc.subagentLabel,
  }));
}

function entryToMessage(entry: TranscriptEntryView): Message {
  switch (entry.kind) {
    case "af.user": {
      const d = entry.data;
      return {
        id: `entry-${entry.id}`,
        entryId: entry.id,
        role: "user",
        content: d.displayText || d.text,
        timestamp: formatTime(d.createdAt),
        images: d.images.length > 0 ? d.images.map((i) => ({ src: i.src, mimeType: i.mimeType })) : undefined,
        seenAt: d.createdAt,
      };
    }
    case "af.turn": {
      const d = entry.data;
      const content =
        d.text ||
        (d.status === "error" && d.errorMessage
          ? `**执行失败**：${d.errorMessage}`
          : d.status === "interrupted" && d.errorMessage
            ? d.errorMessage
            : d.status === "cancelled"
              ? "_已取消本轮响应。_"
              : "");
      return {
        id: `entry-${entry.id}`,
        entryId: entry.id,
        turnId: d.turnId,
        role: "assistant",
        content,
        progressContent: d.progressText ?? undefined,
        thought: d.thought ?? undefined,
        thoughtTiming: d.thoughtTiming
          ? {
              startedAt: d.thoughtTiming.startedAt,
              completedAt: d.thoughtTiming.completedAt ?? undefined,
            }
          : undefined,
        toolCalls: mapDurableToolCalls(d.toolCalls),
        plan: d.plan.map((p) => ({
          content: p.content,
          priority: p.priority ?? undefined,
          status: p.status ?? undefined,
        })),
        contentBlocks:
          d.contentBlocks.length > 0 ? (d.contentBlocks as unknown as ContentBlock[]) : undefined,
        artifacts:
          d.artifacts.length > 0 ? (d.artifacts as unknown as SessionArtifact[]) : undefined,
        images: d.images.length > 0 ? d.images.map((i) => ({ src: i.src, mimeType: i.mimeType })) : undefined,
        usage: durableUsageToUsageState(d.usage) ?? undefined,
        model: d.model ?? undefined,
        mode: d.mode ?? undefined,
        stopReason: d.stopReason,
        turnStatus: d.status,
        errorMessage: d.errorMessage,
        timestamp: formatTime(d.completedAt || d.startedAt),
        startedAt: d.startedAt,
        completedAt: d.completedAt,
        isStreaming: false,
        seenAt: d.completedAt,
      };
    }
    case "af.notice": {
      const d = entry.data;
      return {
        id: `entry-${entry.id}`,
        entryId: entry.id,
        role: "system",
        systemKind: "notice",
        noticeKind: d.kind,
        resetsAt: d.resetsAt,
        content: d.detail ? `${d.message}\n${d.detail}` : d.message,
        timestamp: formatTime(d.createdAt),
        seenAt: d.createdAt,
      };
    }
    case "af.compaction": {
      const d = entry.data;
      return {
        id: `entry-${entry.id}`,
        entryId: entry.id,
        role: "system",
        systemKind: "compaction",
        content: d.summary || (d.instructions ? `已压缩上下文（聚焦：${d.instructions}）` : "已压缩会话上下文"),
        timestamp: formatTime(d.createdAt),
        seenAt: d.createdAt,
      };
    }
    case "af.rewind": {
      const d = entry.data;
      return {
        id: `entry-${entry.id}`,
        entryId: entry.id,
        role: "system",
        systemKind: "rewind",
        content: d.note || "已回滚会话至检查点",
        timestamp: formatTime(d.createdAt),
        seenAt: d.createdAt,
      };
    }
    case "af.system": {
      const d = entry.data;
      return {
        id: `entry-${entry.id}`,
        entryId: entry.id,
        role: "system",
        systemKind: d.kind,
        content: d.text,
        timestamp: formatTime(d.createdAt),
        seenAt: d.createdAt,
      };
    }
  }
}

/**
 * Project committed Durable transcript window + active streaming `LiveTurnDoc`
 * into the single immutable `Message[]` rendered by `AssistantChatView`.
 */
export function projectTranscriptAndLiveToMessages(
  transcript: TranscriptWindowDto | undefined,
  live: LiveTurnState | undefined,
): Message[] {
  const messages: Message[] = [];
  if (transcript?.entries) {
    for (const entry of transcript.entries) {
      messages.push(entryToMessage(entry));
    }
  }

  if (live?.active && live.turnId) {
    const subagentHint = Object.values(live.subagents || {}).find(
      (s) => s.state === "running" || s.state === "in_progress",
    );
    const statusHint =
      live.statusHint ??
      (subagentHint ? `子任务运行中：${subagentHint.label || subagentHint.id}` : undefined);

    messages.push({
      id: `live-${live.turnId}`,
      turnId: live.turnId,
      role: "assistant",
      content: live.text,
      progressContent: live.progressText || undefined,
      thought: live.thought || undefined,
      thoughtTiming: live.thoughtTiming
        ? {
            startedAt: live.thoughtTiming.startedAt,
            completedAt: live.thoughtTiming.completedAt ?? undefined,
          }
        : undefined,
      toolCalls: mapDurableToolCalls(live.toolCalls),
      plan: live.plan.map((p) => ({
        content: p.content,
        priority: p.priority ?? undefined,
        status: p.status ?? undefined,
      })),
      contentBlocks:
        live.contentBlocks.length > 0
          ? (live.contentBlocks as unknown as ContentBlock[])
          : undefined,
      artifacts:
        live.artifacts.length > 0 ? (live.artifacts as unknown as SessionArtifact[]) : undefined,
      images:
        live.images.length > 0 ? live.images.map((i) => ({ src: i.src, mimeType: i.mimeType })) : undefined,
      usage: durableUsageToUsageState(live.usage) ?? undefined,
      model: live.model ?? undefined,
      mode: live.mode ?? undefined,
      timestamp: formatTime(live.startedAt ?? Date.now()),
      startedAt: live.startedAt ?? undefined,
      isStreaming: true,
      statusHint,
    });
  }

  return messages;
}

export function inboxItemsToQueuedPrompts(items: readonly InboxItemState[] | undefined): QueuedPrompt[] {
  if (!items || items.length === 0) return [];
  return items.map((item) => ({
    id: String(item.submissionId),
    text: item.text,
    attachments: [],
    createdAt: item.createdAt,
  }));
}

export function interactionsToPending(
  interactions: PendingInteractionsState | undefined,
): { permissions: PendingPermission[]; elicitations: PendingElicitation[] } {
  if (!interactions) return { permissions: [], elicitations: [] };
  const permissions: PendingPermission[] = interactions.permissions.map((p) => ({
    permissionId: p.permissionId,
    agentId: p.agentId,
    sessionId: p.sessionId,
    kind: p.kind,
    nonAutoApprovable: p.nonAutoApprovable,
    securityWarning: p.securityWarning,
    opsRisk: p.opsRisk ?? null,
    toolCall: p.toolCall as unknown as RequestPermissionRequest["toolCall"],
    options: p.options as unknown as PermissionOption[],
    ...(Array.isArray(p.questions) && p.questions.length > 0 ? { questions: p.questions } : {}),
    createdAt: p.createdAt,
  }));
  const elicitations: PendingElicitation[] = interactions.elicitations.map((e) => {
    const raw =
      e.schema && typeof e.schema === "object" && !Array.isArray(e.schema)
        ? (e.schema as Record<string, unknown>)
        : null;
    const schema: CreateElicitationRequest =
      raw && "mode" in raw
        ? ({
            sessionId: e.sessionId ?? "",
            ...raw,
          } as unknown as CreateElicitationRequest)
        : e.mode === "url"
          ? ({
              sessionId: e.sessionId ?? "",
              mode: "url",
              elicitationId: e.elicitationId,
              message: e.message,
              url: typeof e.schema === "string" ? e.schema : "",
            } as unknown as CreateElicitationRequest)
          : ({
              sessionId: e.sessionId ?? "",
              mode: "form",
              message: e.message,
              requestedSchema: (e.schema ?? { type: "object", properties: {} }) as Record<string, unknown>,
            } as unknown as CreateElicitationRequest);
    return {
      elicitationId: e.elicitationId,
      agentId: e.agentId,
      sessionId: e.sessionId ?? "",
      message: e.message,
      schema,
      status: e.status,
    };
  });
  return { permissions, elicitations };
}

export function runtimeDtoToAgentSummary(dto: AgentRuntimeStatusDto): AgentSummary {
  return {
    id: dto.id,
    runtimeId: dto.runtimeId,
    name: dto.name,
    title: dto.title,
    description: dto.description || undefined,
    homepage: dto.homepage || undefined,
    command: dto.command,
    args: [...dto.args],
    builtin: dto.builtin,
    authHint: dto.authHint || undefined,
    installHint: dto.installHint || undefined,
    capabilities: dto.capabilities,
    mcpHealth: dto.mcpHealth,
    supportsModelVariantFamilies: dto.supportsModelVariantFamilies,
    status: {
      connected: dto.connected,
      protocolVersion: dto.protocolVersion,
      agentInfo: dto.agentInfo as Record<string, unknown> | null,
      agentCapabilities: dto.agentCapabilities as Record<string, unknown> | null,
      authMethods: dto.authMethods as Array<{ id: string; name?: string; description?: string; type?: string }>,
      authStatus: dto.authStatus,
      meta: dto.meta as Record<string, unknown> | null,
      quota: dto.quota as AcpAgentQuota | null,
      lastError: dto.lastError,
      startedAt: dto.startedAt,
    },
  };
}

export function catalogToSessionItems(
  catalog: ConversationCatalogState | undefined,
  agentTitle: (agentId: string) => string,
  options?: { attachedIds?: readonly number[] },
): SessionItem[] {
  if (!catalog) return [];
  const attachedSet = options?.attachedIds ? new Set(options.attachedIds) : null;
  const rows: ConversationCatalogRow[] = Object.values(catalog.byId)
    .filter((row) => row.origin !== "subagent")
    .sort((a, b) => b.updatedAt - a.updatedAt);

  return rows.map((row) => ({
    conversationId: row.conversationId,
    sessionId: String(row.conversationId),
    externalSessionId: row.externalSessionId ?? undefined,
    agentId: row.agentId,
    agentTitle: agentTitle(row.agentId),
    agentLabel: agentTitle(row.agentId),
    cwd: row.cwd ?? undefined,
    title: row.title ?? undefined,
    updatedAt: new Date(row.updatedAt).toISOString(),
    running: row.running,
    awaitingInteraction: row.awaitingInteraction,
    queuedCount: row.queuedCount,
    lastTurnStatus: row.lastTurnStatus ?? null,
    attached: attachedSet ? attachedSet.has(row.conversationId) : false,
    origin: row.origin,
    parentConversationId: row.parentConversationId,
  }));
}
