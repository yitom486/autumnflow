/**
 * Pure JSON-strict domain types shared by the Durable kernel, Chord contracts,
 * and React renderer.
 *
 * Chord's delta tracker and Durable's storage enforce strict JSON: no
 * `undefined`, `NaN`, `Infinity`, `BigInt`, functions, or symbols may exist
 * inside committed document values. Use `null` for absent nullable fields and
 * pass untrusted external payloads through `toStrictJson()` at boundaries.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import type { PermissionOpsRisk } from "./ops-risk";

export type { JsonValue, PermissionOpsRisk };

export type JsonRecord = { [key: string]: JsonValue };

export type ToolCallStatus =
  | "pending"
  | "in_progress"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export type ToolOutputOverflow = {
  path: string;
  totalBytes: number;
  droppedBytes: number;
  droppedLines: number;
};

export type DurableToolLocation = {
  path: string;
  line: number | null;
};

export type DurableToolCall = {
  id: string;
  title: string;
  kind: string | null;
  name: string | null;
  status: ToolCallStatus;
  startedAt: number | null;
  completedAt: number | null;
  rawInput: JsonValue;
  locations: DurableToolLocation[];
  rawOutput: JsonValue;
  rawError: JsonValue;
  content: JsonValue[];
  outputOverflow: ToolOutputOverflow | null;
  exitCode: number | null;
  subagentId: string | null;
  subagentLabel: string | null;
};

export type DurablePlanEntry = {
  content: string;
  priority: string | null;
  status: string | null;
};

export type DurableTurnSpend = {
  uncachedInputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  reasoningIncludedInOutput: boolean;
  stepCount?: number | null;
  costUsd?: number | null;
  accounting: "turn_cumulative" | "snapshot";
};

export type DurableUsage = {
  usedTokens: number | null;
  maxTokens: number | null;
  promptTokens?: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens?: number | null;
  thoughtTokens?: number | null;
  cachedReadTokens: number | null;
  cachedWriteTokens: number | null;
  costUsd: number | null;
  currency: string | null;
  turnSpend?: DurableTurnSpend | null;
};

export type DurableRetryNotice = {
  message: string;
  detail: string | null;
  attempt: number | null;
  maxAttempts: number | null;
  code: string | null;
  updatedAt: number;
};

export type DurableThoughtTiming = {
  startedAt: number;
  completedAt: number | null;
};

export type DurableImage = {
  src: string;
  mimeType: string;
  name: string | null;
};

export type DurablePromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string; name: string | null }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "resource"; uri: string; text: string | null; blob: string | null; mimeType: string | null }
  | { type: "resource_link"; uri: string; name: string | null; mimeType: string | null };

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * Normalize an arbitrary composer/ACP prompt block into the strict JSON
 * `DurablePromptBlock` union enforced by `PromptBlockSchema` in Chord contracts.
 *
 * Accepts both flat Durable shapes and official ACP SDK nested shapes
 * (e.g. `{ type: "resource", resource: { uri, text, mimeType } }`), strips
 * unsupported extra keys (like `size`), and converts absent nullable fields to `null`.
 */
export function normalizeDurablePromptBlock(
  raw: unknown,
  fallback?: { name?: string | null; mimeType?: string | null },
): DurablePromptBlock | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const type = typeof rec.type === "string" ? rec.type : "";
  const fallbackName = asNonEmptyString(fallback?.name);
  const fallbackMime = asNonEmptyString(fallback?.mimeType);

  switch (type) {
    case "text": {
      if (typeof rec.text !== "string") return null;
      return { type: "text", text: rec.text };
    }
    case "image": {
      if (typeof rec.data !== "string" || !rec.data) return null;
      const mimeType = asNonEmptyString(rec.mimeType) ?? fallbackMime ?? "image/png";
      const name = asNonEmptyString(rec.name) ?? fallbackName ?? null;
      return { type: "image", data: rec.data, mimeType, name };
    }
    case "audio": {
      if (typeof rec.data !== "string" || !rec.data) return null;
      const mimeType = asNonEmptyString(rec.mimeType) ?? fallbackMime ?? "audio/wav";
      return { type: "audio", data: rec.data, mimeType };
    }
    case "resource": {
      const nested =
        rec.resource && typeof rec.resource === "object" && !Array.isArray(rec.resource)
          ? (rec.resource as Record<string, unknown>)
          : rec;
      const uri = asNonEmptyString(nested.uri) ?? asNonEmptyString(rec.uri);
      if (!uri) return null;
      const text = typeof nested.text === "string" ? nested.text : typeof rec.text === "string" ? rec.text : null;
      const blob = typeof nested.blob === "string" ? nested.blob : typeof rec.blob === "string" ? rec.blob : null;
      const mimeType = asNonEmptyString(nested.mimeType) ?? asNonEmptyString(rec.mimeType) ?? fallbackMime ?? null;
      return { type: "resource", uri, text, blob, mimeType };
    }
    case "resource_link": {
      const uri = asNonEmptyString(rec.uri);
      if (!uri) return null;
      const name = asNonEmptyString(rec.name) ?? fallbackName ?? null;
      const mimeType = asNonEmptyString(rec.mimeType) ?? fallbackMime ?? null;
      return { type: "resource_link", uri, name, mimeType };
    }
    default:
      return null;
  }
}

export type TrustedMcpRule = {
  serverName: string;
  toolName: string | null;
};

export type SubagentLiveState = {
  id: string;
  label: string | null;
  state: string | null;
  summary: string | null;
  error: string | null;
  tokens: number | null;
  parentId: string | null;
  childConversationId: number | null;
};

// ── Immutable Transcript Entries ──

export type UserEntryData = {
  /** Only set after the runtime accepts a mid-turn steer. */
  steerTurnId?: string;
  requestId: string | null;
  text: string;
  displayText: string;
  blocks: DurablePromptBlock[];
  images: DurableImage[];
  externalMessageId: string | null;
  createdAt: number;
};

export type TurnTerminalStatus = "done" | "error" | "cancelled" | "interrupted";

export type TurnEntryData = {
  turnId: string;
  externalTurnId: string | null;
  userEntryId: number | null;
  status: TurnTerminalStatus;
  stopReason: string | null;
  errorMessage: string | null;
  errorKind: string | null;
  errorNextAction: string | null;
  text: string;
  progressText: string | null;
  focusSummary?: string | null;
  thought: string | null;
  thoughtTiming: DurableThoughtTiming | null;
  toolCalls: DurableToolCall[];
  plan: DurablePlanEntry[];
  contentBlocks: JsonValue[];
  artifacts: JsonValue[];
  images: DurableImage[];
  usage: DurableUsage | null;
  model: string | null;
  mode: string | null;
  startedAt: number;
  completedAt: number;
};

export type CompactionEntryData = {
  summary: string | null;
  instructions: string | null;
  createdAt: number;
};

export type RewindEntryData = {
  targetEntryId: number;
  externalMessageId: string | null;
  filesRewound: boolean;
  note: string | null;
  createdAt: number;
};

export type NoticeEntryData = {
  kind: "quota" | "retry" | "error" | "info";
  message: string;
  detail: string | null;
  resetsAt: number | null;
  createdAt: number;
};

export type SystemEntryData = {
  text: string;
  kind: string | null;
  createdAt: number;
};

export type TranscriptEntryView =
  | { id: number; conversationId: number; kind: "af.user"; data: UserEntryData }
  | { id: number; conversationId: number; kind: "af.turn"; data: TurnEntryData }
  | { id: number; conversationId: number; kind: "af.compaction"; data: CompactionEntryData }
  | { id: number; conversationId: number; kind: "af.rewind"; data: RewindEntryData }
  | { id: number; conversationId: number; kind: "af.notice"; data: NoticeEntryData }
  | { id: number; conversationId: number; kind: "af.system"; data: SystemEntryData };

// ── Durable Document States (Strict JsonObject) ──

export type ConversationOrigin = "created" | "imported" | "forked" | "subagent";

export type HostApprovalMode = "auto_all" | "auto_readonly" | "ask";

export type AgentModelVariantPref = {
  family: string;
  effort: string | null;
};

export type AgentPreferenceRecord = {
  /** Persisted ACP configOptions values keyed by configId (model / reasoning / permission / toggles). */
  configValues: Record<string, string | boolean>;
  /** Persisted grouped model family + effort selection (e.g. Gemini Neon + Extra). */
  modelVariant: AgentModelVariantPref | null;
  /** Persisted native session modeId (e.g. auto / default / plan). */
  modeId: string | null;
  /** Persisted host-side approval policy (auto_all / auto_readonly / ask). */
  approvalMode: HostApprovalMode | null;
  updatedAt: number;
};

export type AgentPrefsState = {
  byAgent: Record<string, AgentPreferenceRecord>;
};

export type AgentPreferencePatch = {
  configValues?: Record<string, string | boolean>;
  modelVariant?: AgentModelVariantPref | null;
  modeId?: string | null;
  approvalMode?: HostApprovalMode | null;
};

export type ConversationMetaState = {
  agentId: string;
  externalSessionId: string | null;
  cwd: string | null;
  additionalDirectories: string[];
  title: string | null;
  origin: ConversationOrigin;
  parentConversationId: number | null;
  parentExternalSessionId: string | null;
  codeMode: boolean;
  approvalMode?: HostApprovalMode;
  modeId: string | null;
  modes: JsonValue;
  configOptions: JsonValue[];
  /** Desired config values explicitly selected or inherited for this conversation (replayed on open/reconnect). */
  desiredConfigValues?: Record<string, string | boolean>;
  /** Desired grouped model family + effort for this conversation (replayed on open/reconnect). */
  desiredModelVariant?: AgentModelVariantPref | null;
  availableCommands: JsonValue[];
  trustedMcpTools: TrustedMcpRule[];
  mcpServers: JsonValue[];
  goal: JsonValue;
  planProposed: string | null;
  usage: DurableUsage | null;
  staleReason: string | null;
  createdAt: number;
  updatedAt: number;
  /** Timestamp of the most recent real user message/turn; unaffected by clicks or metadata refreshes. */
  lastMessageAt?: number | null;
};

/**
 * Synchronize `modeId`, `modes.currentModeId`, and any `mode` entry inside
 * `configOptions` atomically so provider mode updates never drift across views.
 */
export function syncMetaModeId(meta: ConversationMetaState, modeId: string): void {
  meta.modeId = modeId;
  if (meta.modes && typeof meta.modes === "object" && !Array.isArray(meta.modes)) {
    (meta.modes as Record<string, JsonValue>).currentModeId = modeId;
  }
  if (Array.isArray(meta.configOptions) && meta.configOptions.length > 0) {
    meta.configOptions = meta.configOptions.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return item;
      const rec = item as Record<string, JsonValue>;
      if (rec.id === "mode" || rec.configId === "mode" || rec.category === "mode") {
        return { ...rec, currentValue: modeId };
      }
      return item;
    });
  }
}

/** Extract the active mode string from `configOptions` when a runtime exposes mode there. */
export function extractModeFromConfigOptions(configOptions: readonly JsonValue[]): string | null {
  for (const item of configOptions) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, JsonValue>;
    if (rec.id === "mode" || rec.configId === "mode" || rec.category === "mode") {
      if (typeof rec.currentValue === "string" && rec.currentValue.trim()) {
        return rec.currentValue.trim();
      }
    }
  }
  return null;
}

export type LiveTurnStatus =
  | "idle"
  | "starting"
  | "running"
  | "steering"
  | "awaiting_interaction"
  | "cancelling";

export type LiveTurnState = {
  active: boolean;
  turnId: string | null;
  externalTurnId: string | null;
  submissionId: number | null;
  userEntryId: number | null;
  status: LiveTurnStatus;
  startedAt: number | null;
  text: string;
  progressText: string;
  thought: string;
  thoughtTiming: DurableThoughtTiming | null;
  statusHint: string | null;
  focusSummary?: string | null;
  retryNotice?: DurableRetryNotice | null;
  toolCalls: DurableToolCall[];
  plan: DurablePlanEntry[];
  contentBlocks: JsonValue[];
  artifacts: JsonValue[];
  images: DurableImage[];
  usage: DurableUsage | null;
  model: string | null;
  mode: string | null;
  subagents: Record<string, SubagentLiveState>;
};

export type InboxItemState = {
  submissionId: number;
  requestId: string;
  text: string;
  displayText: string;
  blocks: DurablePromptBlock[];
  images: DurableImage[];
  createdAt: number;
};

export const queuedSteerRequestId = (item: InboxItemState) => "steer-" + item.requestId;

export type InboxState = {
  paused?: boolean;
  steeringId?: number;
  interruptFor?: string;
  items: InboxItemState[];
};

/** Maximum durable lifetime for a pending permission confirmation (24 hours). */
export const DEFAULT_PERMISSION_TTL_MS = 24 * 60 * 60 * 1000;

export type PermissionPersistenceState = "live" | "persisted";

export type PendingPermissionSecurityWarning = {
  title: string | null;
  message: string | null;
};

export type PendingPermissionState = {
  permissionId: string;
  agentId: string;
  sessionId: string;
  kind: "permission" | "question";
  nonAutoApprovable: boolean;
  securityWarning: PendingPermissionSecurityWarning | null;
  opsRisk?: PermissionOpsRisk | null;
  toolCall: JsonValue;
  options: JsonValue[];
  /** Structured provider/dialect questions (e.g. AskUserQuestion / cursor/ask_question). */
  questions?: JsonValue[];
  createdAt: number;
  /** Epoch ms when this pending permission expires (defaults to `createdAt + 24h`). */
  expiresAt?: number;
  /**
   * `"live"` while the original in-process ACP promise is awaiting a response;
   * `"persisted"` after process exit, app update, or crash until the user decides or TTL elapses.
   */
  persistenceState?: PermissionPersistenceState;
};

export function resolvePermissionExpiresAt(
  permission: Pick<PendingPermissionState, "createdAt" | "expiresAt">,
  defaultTtlMs = DEFAULT_PERMISSION_TTL_MS,
): number {
  if (typeof permission.expiresAt === "number" && Number.isFinite(permission.expiresAt)) {
    return permission.expiresAt;
  }
  return permission.createdAt + defaultTtlMs;
}

export function isPendingPermissionExpired(
  permission: Pick<PendingPermissionState, "createdAt" | "expiresAt">,
  nowMs: number,
  defaultTtlMs = DEFAULT_PERMISSION_TTL_MS,
): boolean {
  return nowMs >= resolvePermissionExpiresAt(permission, defaultTtlMs);
}

export type PendingElicitationState = {
  elicitationId: string;
  agentId: string;
  sessionId: string | null;
  mode: "form" | "url";
  message: string;
  schema: JsonValue;
  status: "pending" | "accepted";
  createdAt: number;
};

export type PendingInteractionsState = {
  permissions: PendingPermissionState[];
  elicitations: PendingElicitationState[];
};

export type BackgroundTaskKind = "terminal" | "subagent" | "background_stream";
export type BackgroundTaskStatus = "running" | "completed" | "failed" | "cancelled" | "interrupted";

export type BackgroundTaskItem = {
  id: string;
  kind: BackgroundTaskKind;
  title: string;
  command: string | null;
  status: BackgroundTaskStatus;
  startedAt: number;
  updatedAt: number;
  completedAt: number | null;
  exitCode: number | null;
  signal: string | null;
  summary: string | null;
  preview: string | null;
  notifyOnExit: boolean;
  canStop: boolean;
  terminalId: string | null;
  childConversationId: number | null;
};

export type BackgroundTasksState = {
  items: BackgroundTaskItem[];
};

export type ConversationCatalogRow = {
  conversationId: number;
  agentId: string;
  externalSessionId: string | null;
  cwd: string | null;
  title: string | null;
  origin: ConversationOrigin;
  parentConversationId: number | null;
  running: boolean;
  awaitingInteraction: boolean;
  queuedCount: number;
  lastTurnStatus?: TurnTerminalStatus | null;
  createdAt: number;
  updatedAt: number;
  /** Timestamp of the most recent real user message/turn; drives sidebar sorting without read-click jumps. */
  lastMessageAt?: number | null;
  /** False when a newly created conversation has zero messages yet (eligible for auto-prune on leave). */
  hasMessages?: boolean;
};

export type ConversationCatalogState = {
  byId: Record<string, ConversationCatalogRow>;
};

export type CapabilitiesState = {
  tools: Record<string, boolean>;
  skills: Record<string, boolean>;
};

export type WorkspaceEntryState = {
  path: string;
  label: string | null;
  lastOpenedAt: number;
};

export type WorkspacesState = {
  recent: WorkspaceEntryState[];
};

export type CustomAgentRecord = {
  id: string;
  name: string;
  title: string;
  description: string | null;
  homepage: string | null;
  runtimeId: string | null;
  command: string;
  args: string[];
  env: Record<string, string>;
  defaultCwd: string | null;
  authHint: string | null;
  installHint: string | null;
};

export type CustomAgentsState = {
  byId: Record<string, CustomAgentRecord>;
};

// ── Strict JSON Boundary Sanitizer ──

/**
 * Recursively normalize any external/unknown payload into strict JSON accepted
 * by Chord's delta tracker and Durable's storage.
 * - Drops `undefined` object keys and replaces `undefined` array slots with `null`
 * - Replaces non-finite numbers (`NaN`, `Infinity`) with `null`
 * - Converts `BigInt` to string and `Date` to ISO string
 * - Guards against circular references and deep nesting
 */
export function toStrictJson(value: unknown, depth = 0, seen?: Set<object>): JsonValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (depth > 24) return "[max-depth]";

  const visited = seen ?? new Set<object>();
  if (visited.has(value)) return "[circular]";
  visited.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => toStrictJson(item, depth + 1, visited));
    }
    const out: JsonRecord = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") continue;
      out[key] = toStrictJson(entry, depth + 1, visited);
    }
    return out;
  } finally {
    visited.delete(value);
  }
}

export function emptyLiveTurnState(): LiveTurnState {
  return {
    active: false,
    turnId: null,
    externalTurnId: null,
    submissionId: null,
    userEntryId: null,
    status: "idle",
    startedAt: null,
    text: "",
    progressText: "",
    thought: "",
    thoughtTiming: null,
    statusHint: null,
    focusSummary: null,
    retryNotice: null,
    toolCalls: [],
    plan: [],
    contentBlocks: [],
    artifacts: [],
    images: [],
    usage: null,
    model: null,
    mode: null,
    subagents: {},
  };
}

export function mergeDurableUsage(
  prev: DurableUsage | null,
  next: Partial<DurableUsage> | null | undefined,
): DurableUsage | null {
  if (!next) return prev;
  const merged: DurableUsage = {
    usedTokens: next.usedTokens ?? prev?.usedTokens ?? null,
    maxTokens: next.maxTokens ?? prev?.maxTokens ?? null,
    ...(next.promptTokens !== undefined || prev?.promptTokens !== undefined
      ? { promptTokens: next.promptTokens ?? prev?.promptTokens ?? null }
      : {}),
    inputTokens: next.inputTokens ?? prev?.inputTokens ?? null,
    outputTokens: next.outputTokens ?? prev?.outputTokens ?? null,
    ...(next.totalTokens !== undefined || prev?.totalTokens !== undefined
      ? { totalTokens: next.totalTokens ?? prev?.totalTokens ?? null }
      : {}),
    ...(next.thoughtTokens !== undefined || prev?.thoughtTokens !== undefined
      ? { thoughtTokens: next.thoughtTokens ?? prev?.thoughtTokens ?? null }
      : {}),
    cachedReadTokens: next.cachedReadTokens ?? prev?.cachedReadTokens ?? null,
    cachedWriteTokens: next.cachedWriteTokens ?? prev?.cachedWriteTokens ?? null,
    costUsd: next.costUsd ?? prev?.costUsd ?? null,
    currency: next.currency ?? prev?.currency ?? null,
    ...(next.turnSpend !== undefined || prev?.turnSpend !== undefined
      ? { turnSpend: next.turnSpend ?? prev?.turnSpend ?? null }
      : {}),
  };
  if (
    merged.usedTokens === null &&
    merged.maxTokens === null &&
    (merged.promptTokens ?? null) === null &&
    merged.inputTokens === null &&
    merged.outputTokens === null &&
    (merged.totalTokens ?? null) === null &&
    (merged.thoughtTokens ?? null) === null &&
    merged.cachedReadTokens === null &&
    merged.cachedWriteTokens === null &&
    merged.costUsd === null &&
    (merged.turnSpend ?? null) === null
  ) {
    return prev;
  }
  return merged;
}

export function mapRawToolStatus(raw: unknown): ToolCallStatus {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "completed" || s === "complete" || s === "done" || s === "success") return "completed";
  if (s === "failed" || s === "error") return "failed";
  if (s === "cancelled" || s === "canceled" || s === "aborted") return "cancelled";
  if (s === "in_progress") return "in_progress";
  if (s === "running" || s === "started" || s === "executing") return "running";
  return "pending";
}

export function isTerminalToolStatus(status: ToolCallStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}
