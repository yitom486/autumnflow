import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, EntryId, SubmissionId } from "@earendil-works/pi-durable";
import type {
  AgentModelVariantPref,
  ConversationCatalogRow,
  ConversationMetaState,
  ConversationOrigin,
  DurableImage,
  DurablePlanEntry,
  DurablePromptBlock,
  HostApprovalMode,
  InboxItemState,
  LiveTurnState,
  TurnEntryData,
  TurnTerminalStatus,
} from "../../shared/durable-types";

export interface OpenDurableKernelOptions {
  /** SQLite file path or `":memory:"` for tests. Defaults to `<appHome>/autumnflow.sqlite`. */
  dbPath?: string;
  /** Directory for spilled tool outputs. Defaults to `<appHome>/tool-outputs`. */
  toolOutputsDir?: string;
  /** Wall clock injection for deterministic tests. */
  now?: () => number;
  /** Deferred commit persistence window for streaming progress (default 250ms). */
  persistWithinMs?: number;
  context?: Context;
}

export interface CreateConversationInput {
  agentId: string;
  externalSessionId?: string | null;
  cwd?: string | null;
  additionalDirectories?: string[];
  title?: string | null;
  origin?: ConversationOrigin;
  parentConversationId?: number | null;
  parentExternalSessionId?: string | null;
  codeMode?: boolean;
  approvalMode?: HostApprovalMode;
  modeId?: string | null;
  desiredConfigValues?: Record<string, string | boolean>;
  desiredModelVariant?: AgentModelVariantPref | null;
  mcpServers?: unknown[];
}

export interface EnqueueSubmissionInput {
  interrupt?: boolean;
  requestId?: string;
  text: string;
  displayText?: string;
  blocks: DurablePromptBlock[];
  images?: DurableImage[];
}

export interface BeginTurnInput extends EnqueueSubmissionInput {
  turnId?: string;
  statusHint?: string | null;
  /** Skip appending a user prompt entry (used for delegated subagent turns). */
  omitUserEntry?: boolean;
}

export interface StartedTurn {
  turnId: string;
  userEntryId: number;
  submissionId: number;
  duplicate: boolean;
}

export type PromptAdmission =
  | ({ outcome: "started" } & StartedTurn)
  | { outcome: "queued"; submissionId: number; duplicate: boolean; interruptFor?: string };

export interface StartedQueuedTurn {
  turn: StartedTurn;
  prompt: InboxItemState;
}

export interface SettleTurnInput {
  turnId: string;
  status: TurnTerminalStatus;
  stopReason?: string | null;
  errorMessage?: string | null;
  errorKind?: string | null;
  errorNextAction?: string | null;
  externalTurnId?: string | null;
  /** Optional settled final conclusion text partitioned from intermediate commentary. */
  settledText?: string | null;
  /** Optional settled intermediate commentary text collapsed into `progressText`. */
  settledProgressText?: string | null;
  finalUsage?: Partial<NonNullable<TurnEntryData["usage"]>> | null;
  shouldStartNext?: () => boolean;
  /**
   * Keep unexpired pending permissions in `PendingInteractionsDoc` marked as
   * `"persisted"` (used when a turn is interrupted by shutdown/update or runtime loss).
   */
  preservePendingPermissions?: boolean;
}

export interface RestartRecoveryReport {
  recoveredConversations: number[];
  preservedInboxItems: number;
  recoveredBackgroundTaskConversations: number[];
  preservedPermissionConversations: number[];
}

export interface OrphanConversationRepairReport {
  adoptedConversations: Array<{ conversationId: number; cwd: string }>;
  prunedConversations: number[];
}

export interface TurnUsageSample {
  entryId: number;
  conversationId: number;
  agentId: string;
  timestampMs: number;
  usage: TurnEntryData["usage"];
  toolCalls: Array<{
    name: string;
    kind: string;
    status: string;
    outputChars: number;
  }>;
}

/** Empty unfiled placeholders older than this are safe to remove at boot. */
export const EMPTY_ORPHAN_GRACE_MS = 60 * 60 * 1000;

/** Read the workspace recorded on a tool call, when the agent provided one. */
export function toolCallCwd(
  rawInput: TurnEntryData["toolCalls"][number]["rawInput"],
): string | null {
  if (rawInput === null || typeof rawInput !== "object" || Array.isArray(rawInput)) return null;
  const cwd = rawInput["cwd"];
  if (typeof cwd !== "string") return null;
  const trimmed = cwd.trim();
  if (!/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(trimmed)) return null;
  return trimmed;
}

export function dedupUserImages(
  blocks: readonly DurablePromptBlock[],
  images: readonly DurableImage[] | undefined,
): DurableImage[] {
  if (!images || images.length === 0) return [];
  const blockSrcs = new Set<string>();
  for (const b of blocks) {
    if (b.type === "image") {
      blockSrcs.add(b.data.startsWith("data:") ? b.data : `data:${b.mimeType};base64,${b.data}`);
    }
  }
  if (blockSrcs.size > 0 && images.every((img) => blockSrcs.has(img.src))) {
    return [];
  }
  return [...images];
}

export function asConversationId(id: number): ConversationId {
  return id as ConversationId;
}

export function asEntryId(id: number): EntryId {
  return id as EntryId;
}

export function asSubmissionId(id: number): SubmissionId {
  return id as SubmissionId;
}

export function deriveTitleFromText(raw: string): string | null {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_]{1,3}/g, "")
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  const chars = Array.from(cleaned);
  return chars.slice(0, 48).join("") + (chars.length > 48 ? "…" : "");
}

export function finalizeSettledToolCalls(
  toolCalls: readonly LiveTurnState["toolCalls"][number][],
  status: TurnTerminalStatus,
  ts: number,
): LiveTurnState["toolCalls"] {
  let fallbackStatus: "completed" | "failed" | "cancelled";
  switch (status) {
    case "done":
      fallbackStatus = "completed";
      break;
    case "error":
      fallbackStatus = "failed";
      break;
    case "cancelled":
    case "interrupted":
      fallbackStatus = "cancelled";
      break;
    default: {
      const _exhaustive: never = status;
      fallbackStatus = _exhaustive;
    }
  }

  return toolCalls.map((tc) => ({
    ...tc,
    status:
      tc.status === "pending" || tc.status === "in_progress" || tc.status === "running"
        ? fallbackStatus
        : tc.status,
    completedAt: tc.completedAt ?? ts,
  }));
}

/**
 * Freeze any non-terminal (`in_progress`) execution plan step when a turn settles
 * so historical/paused turns never leave an infinite spinner running in the UI.
 *
 * - `done` / `interrupted`: marks still-running steps `"paused"` (truthful—never
 *   falsely flips an unfinished step to `"completed"`).
 * - `cancelled` / `error`: marks still-running steps `"cancelled"`.
 */
export function finalizeSettledPlan(
  plan: readonly DurablePlanEntry[],
  status: TurnTerminalStatus,
): DurablePlanEntry[] {
  let settledInProgressStatus: "paused" | "cancelled";
  switch (status) {
    case "done":
    case "interrupted":
      settledInProgressStatus = "paused";
      break;
    case "cancelled":
    case "error":
      settledInProgressStatus = "cancelled";
      break;
    default: {
      const _exhaustive: never = status;
      settledInProgressStatus = _exhaustive;
    }
  }

  return plan.map((entry) => {
    const raw = (entry.status ?? "").trim().toLowerCase();
    const isActive =
      raw === "in_progress" ||
      raw === "in-progress" ||
      raw === "inprogress" ||
      raw === "running" ||
      raw === "active";
    if (!isActive) return { ...entry };
    return {
      ...entry,
      status: settledInProgressStatus,
    };
  });
}

export function catalogRowFromMeta(
  conversationId: number,
  meta: Readonly<ConversationMetaState>,
  flags: {
    running: boolean;
    awaitingInteraction: boolean;
    queuedCount: number;
    lastTurnStatus?: TurnTerminalStatus | null;
    hasMessages?: boolean;
  },
): ConversationCatalogRow {
  return {
    conversationId,
    agentId: meta.agentId,
    externalSessionId: meta.externalSessionId,
    cwd: meta.cwd,
    title: meta.title,
    origin: meta.origin,
    parentConversationId: meta.parentConversationId,
    running: flags.running,
    awaitingInteraction: flags.awaitingInteraction,
    queuedCount: flags.queuedCount,
    lastTurnStatus: flags.lastTurnStatus ?? null,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    lastMessageAt: meta.lastMessageAt ?? null,
    ...(flags.hasMessages !== undefined ? { hasMessages: flags.hasMessages } : {}),
  };
}
