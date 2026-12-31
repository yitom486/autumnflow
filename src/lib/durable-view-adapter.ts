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
  DurableImage,
  DurablePromptBlock,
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
import { terminalContext } from "../../shared/terminal-context";
import type { Message } from "./message-types";
import type { PendingElicitation, PendingPermission, AgentSummary } from "./universal-api";
import type { QueuedPrompt, UsageState } from "@/stores/studio/types";
import type { SessionItem } from "@/components/universal/SessionRow";
import { mergeAssistantTurns } from "@/lib/threads";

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
  const explicitPromptTokens = usage.promptTokens ?? undefined;
  // Normalize prompt token denominator across runtimes:
  // - Prefer explicit `promptTokens` emitted by `@yitom/acp-client` (Codex, Claude, Pi).
  // - For historical Codex SQLite rows written before `promptTokens` existed, OpenAI's
  //   `inputTokens` already included `cachedReadTokens` (so `input + cached > used`).
  const promptTokens =
    explicitPromptTokens !== undefined
      ? explicitPromptTokens
      : inputTokens !== undefined && cachedTokens !== undefined
        ? used > 0 && inputTokens >= cachedTokens && inputTokens + cachedTokens > used
          ? inputTokens
          : inputTokens + cachedTokens + (cachedWriteTokens ?? 0)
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

type ProjectedToolCall = NonNullable<Message["toolCalls"]>[number];
type ProjectedPlanEntry = NonNullable<Message["plan"]>[number];
type ProjectedImage = NonNullable<Message["images"]>[number];
type ProjectedThoughtTiming = NonNullable<Message["thoughtTiming"]>;

const toolCallCache = new WeakMap<DurableToolCall, ProjectedToolCall>();
const toolCallListCache = new WeakMap<readonly DurableToolCall[], ProjectedToolCall[]>();
const planListCache = new WeakMap<LiveTurnState["plan"], ProjectedPlanEntry[]>();
const imageListCache = new WeakMap<readonly DurableImage[], ProjectedImage[] | undefined>();
const usageStateCache = new WeakMap<DurableUsage, UsageState | null>();
const thoughtTimingCache = new WeakMap<
  NonNullable<LiveTurnState["thoughtTiming"]>,
  ProjectedThoughtTiming
>();
const entryMessageCache = new WeakMap<TranscriptEntryView, Message>();
const transcriptMessagesCache = new WeakMap<TranscriptWindowDto, Message[]>();
const liveMessageCache = new WeakMap<LiveTurnState, Message | null>();

function mapDurablePlanCached(plan: LiveTurnState["plan"]): ProjectedPlanEntry[] {
  const cached = planListCache.get(plan);
  if (cached) return cached;
  const mapped: ProjectedPlanEntry[] = plan.map((p) => ({
    content: p.content,
    priority: p.priority ?? undefined,
    status: p.status ?? undefined,
  }));
  planListCache.set(plan, mapped);
  return mapped;
}

function mapDurableImagesCached(
  images: readonly DurableImage[],
): ProjectedImage[] | undefined {
  if (imageListCache.has(images)) return imageListCache.get(images);
  const mapped =
    images.length > 0 ? images.map((i) => ({ src: i.src, mimeType: i.mimeType })) : undefined;
  imageListCache.set(images, mapped);
  return mapped;
}

function mapDurableUsageCached(usage: DurableUsage | null | undefined): UsageState | undefined {
  if (!usage) return undefined;
  if (usageStateCache.has(usage)) return usageStateCache.get(usage) ?? undefined;
  const mapped = durableUsageToUsageState(usage);
  usageStateCache.set(usage, mapped);
  return mapped ?? undefined;
}

function mapThoughtTimingCached(
  timing: LiveTurnState["thoughtTiming"],
): ProjectedThoughtTiming | undefined {
  if (!timing) return undefined;
  const cached = thoughtTimingCache.get(timing);
  if (cached) return cached;
  const mapped: ProjectedThoughtTiming = {
    startedAt: timing.startedAt,
    completedAt: timing.completedAt ?? undefined,
  };
  thoughtTimingCache.set(timing, mapped);
  return mapped;
}

function mapDurableToolCallCached(tc: DurableToolCall): ProjectedToolCall {
  const cached = toolCallCache.get(tc);
  if (cached) return cached;
  const mapped: ProjectedToolCall = {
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
  };
  toolCallCache.set(tc, mapped);
  return mapped;
}

function mapDurableToolCalls(tools: readonly DurableToolCall[]): ProjectedToolCall[] {
  const cached = toolCallListCache.get(tools);
  if (cached) return cached;
  const mapped = tools.map(mapDurableToolCallCached);
  toolCallListCache.set(tools, mapped);
  return mapped;
}

function entryToMessageCached(entry: TranscriptEntryView): Message {
  const cached = entryMessageCache.get(entry);
  if (cached) return cached;
  const msg = entryToMessage(entry);
  entryMessageCache.set(entry, msg);
  return msg;
}

function deriveUserImages(
  images: readonly DurableImage[],
  blocks: readonly DurablePromptBlock[] | undefined,
): Array<{ src: string; mimeType: string }> | undefined {
  if (images.length > 0) {
    return images.map((i) => ({ src: i.src, mimeType: i.mimeType }));
  }
  if (!blocks || blocks.length === 0) return undefined;
  const derived: Array<{ src: string; mimeType: string }> = [];
  for (const b of blocks) {
    if (b.type === "image") {
      const src = b.data.startsWith("data:") ? b.data : `data:${b.mimeType};base64,${b.data}`;
      derived.push({ src, mimeType: b.mimeType });
    }
  }
  return derived.length > 0 ? derived : undefined;
}

function entryToMessage(entry: TranscriptEntryView): Message {
  switch (entry.kind) {
    case "af.user": {
      const d = entry.data;
      const promptAttachments = (d.blocks ?? []).filter((block) => block.type !== "text");
      const terminalContexts = promptAttachments.flatMap((block) => terminalContext(block) ?? []);
      const images = deriveUserImages(d.images, d.blocks);
      return {
        id: `entry-${entry.id}`,
        entryId: entry.id,
        role: "user",
        ...(d.steerTurnId && d.requestId ? { steer: { turnId: d.steerTurnId, requestId: d.requestId } } : {}),
        content: d.displayText || d.text,
        ...(promptAttachments.length ? { promptAttachments } : {}),
        ...(terminalContexts.length ? { terminalContexts } : {}),
        timestamp: formatTime(d.createdAt),
        ...(images ? { images } : {}),
        seenAt: d.createdAt,
      };
    }
    case "af.turn": {
      const d = entry.data;
      const messageId = d.turnId.trim() ? `turn-${d.turnId}` : `entry-${entry.id}`;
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
        id: messageId,
        entryId: entry.id,
        turnId: d.turnId,
        role: "assistant",
        content,
        progressContent: d.progressText ?? undefined,
        focusSummary: d.focusSummary ?? undefined,
        thought: d.thought ?? undefined,
        thoughtTiming: mapThoughtTimingCached(d.thoughtTiming),
        toolCalls: mapDurableToolCalls(d.toolCalls),
        plan: mapDurablePlanCached(d.plan),
        contentBlocks:
          d.contentBlocks.length > 0 ? (d.contentBlocks as unknown as ContentBlock[]) : undefined,
        artifacts:
          d.artifacts.length > 0 ? (d.artifacts as unknown as SessionArtifact[]) : undefined,
        images: mapDurableImagesCached(d.images),
        usage: mapDurableUsageCached(d.usage),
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
 * Project committed Durable transcript window into cached `Message[]`.
 * Structural sharing in Chord preserves object identity for untouched entries,
 * so each entry is converted once and reused across streaming deltas.
 */
export function projectTranscriptMessages(transcript: TranscriptWindowDto | undefined): Message[] {
  if (!transcript?.entries || transcript.entries.length === 0) return [];
  const cached = transcriptMessagesCache.get(transcript);
  if (cached) return cached;
  // Auto-resume and permission-continuation prompts are internal instructions.
  // They stay in the durable transcript for circuit-breaking/forking, but must
  // not render as user-authored chat bubbles.
  const messages = transcript.entries
    .filter(
      (entry) =>
        !(
          entry.kind === "af.user" &&
          (entry.data.requestId?.startsWith("auto-resume-") ||
            entry.data.requestId?.startsWith("perm-resume-"))
        ),
    )
    .map(entryToMessageCached);
  transcriptMessagesCache.set(transcript, messages);
  return messages;
}

/** Project the active streaming `LiveTurnDoc` into a cached `Message | null`. */
export function projectLiveMessage(live: LiveTurnState | undefined): Message | null {
  if (!live) return null;
  if (liveMessageCache.has(live)) return liveMessageCache.get(live) ?? null;
  if (!live.active || !live.turnId) {
    liveMessageCache.set(live, null);
    return null;
  }
  const subagentHint = Object.values(live.subagents || {}).find(
    (s) => s.state === "running" || s.state === "in_progress",
  );
  const statusHint =
    live.statusHint ??
    (subagentHint ? `子任务运行中：${subagentHint.label || subagentHint.id}` : undefined);

  const msg: Message = {
    id: `turn-${live.turnId}`,
    turnId: live.turnId,
    role: "assistant",
    content: live.text,
    progressContent: live.progressText || undefined,
    focusSummary: live.focusSummary ?? undefined,
    thought: live.thought || undefined,
    thoughtTiming: mapThoughtTimingCached(live.thoughtTiming),
    toolCalls: mapDurableToolCalls(live.toolCalls),
    plan: mapDurablePlanCached(live.plan),
    contentBlocks:
      live.contentBlocks.length > 0
        ? (live.contentBlocks as unknown as ContentBlock[])
        : undefined,
    artifacts:
      live.artifacts.length > 0 ? (live.artifacts as unknown as SessionArtifact[]) : undefined,
    images: mapDurableImagesCached(live.images),
    usage: mapDurableUsageCached(live.usage),
    model: live.model ?? undefined,
    mode: live.mode ?? undefined,
    timestamp: formatTime(live.startedAt ?? Date.now()),
    startedAt: live.startedAt ?? undefined,
    isStreaming: true,
    statusHint,
    retryNotice: live.retryNotice ?? undefined,
  };
  liveMessageCache.set(live, msg);
  return msg;
}

/**
 * Project committed Durable transcript window + active streaming `LiveTurnDoc`
 * into the single immutable `Message[]` rendered by `AssistantChatView`.
 *
 * Committed entries keep identical `Message` object references across `live`
 * ticks so downstream `WeakMap` caches (`convertAcpMessages`, assistant-ui's
 * external store converter, and `React.memo` on tool cards) stay O(1).
 */
function addUsagePart(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a + b;
}

function mergeDisplayUsage(
  previous: Message["usage"],
  incoming: Message["usage"],
): Message["usage"] {
  if (!previous) return incoming;
  if (!incoming) return previous;
  const previousCost = previous.cost;
  const incomingCost = incoming.cost;
  return {
    ...incoming,
    // used/size describe the context snapshot; keep the newest window.
    used: incoming.used || previous.used,
    size: incoming.size || previous.size,
    cost:
      previousCost && incomingCost && previousCost.currency === incomingCost.currency
        ? { amount: previousCost.amount + incomingCost.amount, currency: incomingCost.currency }
        : incomingCost ?? previousCost,
    cachedTokens: addUsagePart(previous.cachedTokens, incoming.cachedTokens),
    inputTokens: addUsagePart(previous.inputTokens, incoming.inputTokens),
    outputTokens: addUsagePart(previous.outputTokens, incoming.outputTokens),
    totalTokens: addUsagePart(previous.totalTokens, incoming.totalTokens),
    thoughtTokens: addUsagePart(previous.thoughtTokens, incoming.thoughtTokens),
    cachedWriteTokens: addUsagePart(previous.cachedWriteTokens, incoming.cachedWriteTokens),
    sessionInputTokens: incoming.sessionInputTokens ?? previous.sessionInputTokens,
    sessionOutputTokens: incoming.sessionOutputTokens ?? previous.sessionOutputTokens,
    sessionTotalTokens: incoming.sessionTotalTokens ?? previous.sessionTotalTokens,
  };
}

const TURN_STATUS_PRIORITY: Record<NonNullable<Message["turnStatus"]>, number> = {
  error: 4,
  interrupted: 3,
  cancelled: 2,
  done: 1,
};

/**
 * A late background fragment often follows a failed main turn. Keep the most
 * severe terminal state so the merged card still renders its error banner and
 * resume action instead of being downgraded to the background turn's `done`.
 */
function mergeAssistantStatus(
  previous: Message,
  incoming: Message,
): Pick<Message, "turnStatus" | "stopReason" | "errorMessage"> {
  const previousRank = previous.turnStatus ? TURN_STATUS_PRIORITY[previous.turnStatus] : 0;
  const incomingRank = incoming.turnStatus ? TURN_STATUS_PRIORITY[incoming.turnStatus] : 0;
  const source = incomingRank >= previousRank ? incoming : previous;
  return {
    turnStatus: source.turnStatus ?? previous.turnStatus ?? incoming.turnStatus,
    stopReason: source.stopReason ?? previous.stopReason ?? incoming.stopReason,
    errorMessage: source.errorMessage ?? previous.errorMessage ?? incoming.errorMessage,
  };
}

/**
 * Background ACP turns are durable assistant entries, not new chat bubbles.
 * Fold them into the preceding assistant bubble so late background work stays
 * visible in context without leaving a trail of tiny tool-only cards.
 *
 * The group keeps the first message id: assistant-ui's external store updates
 * that message in place as later background turns arrive instead of retaining
 * each one as a sibling branch.
 */
export function coalesceBackgroundAssistantMessages(messages: Message[]): Message[] {
  const out: Message[] = [];
  let changed = false;
  for (const msg of messages) {
    const prev = out[out.length - 1];
    const adjacentAssistant =
      prev?.role === "assistant" &&
      msg.role === "assistant" &&
      msg.stopReason === "background";
    if (!adjacentAssistant) {
      out.push(msg);
      continue;
    }

    const [merged] = mergeAssistantTurns([prev, msg]);
    out[out.length - 1] = {
      ...merged,
      // Keep the group id stable while latest entry metadata stays actionable.
      id: prev.id,
      entryId: msg.entryId ?? prev.entryId,
      turnId: msg.turnId ?? prev.turnId,
      ...mergeAssistantStatus(prev, msg),
      timestamp: msg.timestamp || prev.timestamp,
      startedAt: prev.startedAt ?? msg.startedAt,
      completedAt: msg.completedAt ?? prev.completedAt,
      seenAt: msg.seenAt ?? prev.seenAt,
      usage: mergeDisplayUsage(prev.usage, msg.usage),
      citations: msg.citations?.length ? msg.citations : prev.citations,
      focusSummary: msg.focusSummary ?? prev.focusSummary,
      statusHint: msg.statusHint ?? prev.statusHint,
      model: msg.model ?? prev.model,
      mode: msg.mode ?? prev.mode,
    };
    changed = true;
  }
  return changed ? out : messages;
}

export function projectTranscriptAndLiveToMessages(
  transcript: TranscriptWindowDto | undefined,
  live: LiveTurnState | undefined,
): Message[] {
  const committed = projectTranscriptMessages(transcript);
  const liveMsg = projectLiveMessage(live);
  const combined = !liveMsg ? committed : committed.length === 0 ? [liveMsg] : [...committed, liveMsg];
  return coalesceBackgroundAssistantMessages(combined);
}

export function inboxItemsToQueuedPrompts(items: readonly InboxItemState[] | undefined): QueuedPrompt[] {
  if (!items || items.length === 0) return [];
  return items.map((item) => ({
    id: String(item.submissionId),
    text: item.text,
    attachments: item.blocks.flatMap((block, i) => {
      if (i === 0 && block.type === "text" && block.text === item.text) return [];
      const name =
        terminalContext(block)?.title ||
        ("name" in block && block.name) ||
        ("uri" in block && block.uri) ||
        (block.type === "text" ? "引用文本" : block.type);
      const mimeType = ("mimeType" in block && block.mimeType) || "text/plain";
      return [
        {
          id: "queue-" + item.submissionId + "-" + i,
          name,
          mimeType,
          block: { ...block },
          size:
            "data" in block ? Math.floor(block.data.length * 0.75) : "text" in block ? (block.text?.length ?? 0) : 0,
          ...(block.type === "image"
            ? {
                preview:
                  (block.data
                    ? block.data.startsWith("data:")
                      ? block.data
                      : `data:${block.mimeType || "image/png"};base64,${block.data}`
                    : undefined) ?? item.images.find((img) => img.name === block.name)?.src,
              }
            : {}),
        },
      ];
    }),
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
    ...(typeof p.expiresAt === "number" ? { expiresAt: p.expiresAt } : {}),
    ...(p.persistenceState ? { persistenceState: p.persistenceState } : {}),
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
    controls: dto.controls,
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
  options?: { attachedIds?: readonly number[]; unreadIds?: ReadonlySet<number> },
): SessionItem[] {
  if (!catalog) return [];
  const attachedSet = options?.attachedIds ? new Set(options.attachedIds) : null;
  const unreadSet = options?.unreadIds ?? null;
  const rows: ConversationCatalogRow[] = Object.values(catalog.byId)
    .filter((row) => row.origin !== "subagent")
    .sort(
      (a, b) =>
        (b.lastMessageAt ?? b.createdAt) - (a.lastMessageAt ?? a.createdAt) ||
        b.createdAt - a.createdAt ||
        b.updatedAt - a.updatedAt ||
        b.conversationId - a.conversationId,
    );

  return rows.map((row) => ({
    conversationId: row.conversationId,
    sessionId: String(row.conversationId),
    externalSessionId: row.externalSessionId ?? undefined,
    agentId: row.agentId,
    agentTitle: agentTitle(row.agentId),
    agentLabel: agentTitle(row.agentId),
    cwd: row.cwd ?? undefined,
    title: row.title ?? undefined,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
    lastMessageAt: row.lastMessageAt != null ? new Date(row.lastMessageAt).toISOString() : null,
    hasMessages: row.hasMessages,
    running: row.running,
    awaitingInteraction: row.awaitingInteraction,
    queuedCount: row.queuedCount,
    lastTurnStatus: row.lastTurnStatus ?? null,
    attached: attachedSet ? attachedSet.has(row.conversationId) : false,
    unread: unreadSet ? unreadSet.has(row.conversationId) : false,
    origin: row.origin,
    parentConversationId: row.parentConversationId,
  }));
}
