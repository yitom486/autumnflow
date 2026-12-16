/**
 * AutumnFlow Durable Kernel.
 *
 * Single source of truth built on `@earendil-works/chord`'s SQLite WAL `Store`
 * and `@earendil-works/pi-durable`'s `Session` + `StoreStorage`.
 *
 * Replaces `TurnRegistry` (in-memory 20k buffer), `SessionJournal` (50ms async
 * JSONL), `SessionIndex` (synchronous full-file JSON), `InteractionManager`
 * (in-memory maps), and frontend `localStorage` thread snapshots.
 */
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { openStore, sqliteBackend, type Store } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import { openNodeSqliteDatabase, type NodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import {
  createSession,
  type CommitObservation,
  type CommitObserver,
  type ConversationId,
  type Cursor,
  type EntryId,
  type Observation,
  type Observer,
  type Session,
  type SubmissionId,
  type SubmissionRecord,
  type Tx,
} from "@earendil-works/pi-durable";
import { StoreStorage } from "@earendil-works/pi-durable/storage/store";
import { resolveAppHome } from "../universal/app-paths";
import {
  emptyLiveTurnState,
  mergeDurableUsage,
  toStrictJson,
  type BackgroundTasksState,
  type CapabilitiesState,
  type CompactionEntryData,
  type ConversationCatalogRow,
  type ConversationCatalogState,
  type ConversationMetaState,
  type ConversationOrigin,
  type CustomAgentRecord,
  type CustomAgentsState,
  type DurableImage,
  type DurablePromptBlock,
  type HostApprovalMode,
  type InboxItemState,
  type InboxState,
  type LiveTurnState,
  type NoticeEntryData,
  type PendingElicitationState,
  type PendingInteractionsState,
  type PendingPermissionState,
  type RewindEntryData,
  type SystemEntryData,
  type TranscriptEntryView,
  type TurnEntryData,
  type TurnTerminalStatus,
  type UserEntryData,
  type WorkspacesState,
} from "../../shared/durable-types";
import {
  BackgroundTasksDoc,
  CapabilitiesDoc,
  ConversationCatalogDoc,
  ConversationMetaDoc,
  CustomAgentsDoc,
  InboxDoc,
  LiveTurnDoc,
  PendingInteractionsDoc,
  WorkspacesDoc,
} from "./documents";
import {
  AfCompactionEntry,
  AfNoticeEntry,
  AfRewindEntry,
  AfSystemEntry,
  AfTurnEntry,
  AfUserEntry,
  toTranscriptEntryView,
} from "./entries";
import { ToolOutputSpool } from "./output-spool";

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

interface StartedTurn {
  turnId: string;
  userEntryId: number;
  submissionId: number;
  duplicate: boolean;
}

type PromptAdmission =
  | ({ outcome: "started" } & StartedTurn)
  | { outcome: "queued"; submissionId: number; duplicate: boolean; interruptFor?: string };

interface StartedQueuedTurn {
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
  finalUsage?: Partial<NonNullable<TurnEntryData["usage"]>> | null;
  shouldStartNext?: () => boolean;
}

export interface RestartRecoveryReport {
  recoveredConversations: number[];
  preservedInboxItems: number;
  recoveredBackgroundTaskConversations: number[];
}

export interface OrphanConversationRepairReport {
  adoptedConversations: Array<{ conversationId: number; cwd: string }>;
  prunedConversations: number[];
}

/** Empty unfiled placeholders older than this are safe to remove at boot. */
const EMPTY_ORPHAN_GRACE_MS = 60 * 60 * 1000;

/** Read the workspace recorded on a tool call, when the agent provided one. */
function toolCallCwd(rawInput: TurnEntryData["toolCalls"][number]["rawInput"]): string | null {
  if (rawInput === null || typeof rawInput !== "object" || Array.isArray(rawInput)) return null;
  const cwd = rawInput["cwd"];
  if (typeof cwd !== "string") return null;
  const trimmed = cwd.trim();
  if (!/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(trimmed)) return null;
  return trimmed;
}

function dedupUserImages(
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

function deriveTitleFromText(raw: string): string | null {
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

function finalizeSettledToolCalls(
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

function catalogRowFromMeta(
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

export class AutumnFlowDurableKernel {
  readonly db: NodeSqliteDatabase;
  readonly store: Store;
  readonly storage: StoreStorage;
  readonly session: Session;
  readonly spool: ToolOutputSpool;
  readonly now: () => number;
  private closed = false;

  private constructor(
    db: NodeSqliteDatabase,
    store: Store,
    storage: StoreStorage,
    session: Session,
    spool: ToolOutputSpool,
    now: () => number,
  ) {
    this.db = db;
    this.store = store;
    this.storage = storage;
    this.session = session;
    this.spool = spool;
    this.now = now;
  }

  static async open(options: OpenDurableKernelOptions = {}): Promise<AutumnFlowDurableKernel> {
    const ctx = options.context ?? BACKGROUND_CONTEXT;
    const appHome = resolveAppHome();
    const dbPath = options.dbPath ?? process.env.AUTUMNFLOW_DB_PATH ?? path.join(appHome, "autumnflow.sqlite");
    const toolOutputsDir = options.toolOutputsDir ?? path.join(appHome, "tool-outputs");
    const now = options.now ?? (() => Date.now());

    const db = await openNodeSqliteDatabase(dbPath);
    let store: Store | undefined;
    let storage: StoreStorage | undefined;
    try {
      store = await openStore(sqliteBackend(db), ctx);
      storage = await StoreStorage.open(store, "autumnflow", ctx);
      const session = createSession(storage, {
        now,
        persistWithinMs: options.persistWithinMs ?? 250,
      });
      const spool = new ToolOutputSpool(toolOutputsDir);
      const kernel = new AutumnFlowDurableKernel(db, store, storage, session, spool, now);
      await kernel.ensureBaseDocs(ctx);
      return kernel;
    } catch (err) {
      await storage?.close(ctx).catch(() => {});
      await store?.close(ctx).catch(() => {});
      await db.close().catch(() => {});
      throw err;
    }
  }

  /** Materialize session-scoped singleton documents so observers always attach on fresh DBs. */
  private async ensureBaseDocs(ctx: Context): Promise<void> {
    const existing = await this.session.snapshot(ConversationCatalogDoc, ctx);
    const caps = await this.session.snapshot(CapabilitiesDoc, ctx);
    const workspaces = await this.session.snapshot(WorkspacesDoc, ctx);
    const customAgents = await this.session.snapshot(CustomAgentsDoc, ctx);
    if (existing && caps && workspaces && customAgents) return;
    await this.session.commit(async (tx) => {
      await tx.doc(ConversationCatalogDoc);
      await tx.doc(CapabilitiesDoc);
      await tx.doc(WorkspacesDoc);
      await tx.doc(CustomAgentsDoc);
    }, ctx);
  }

  /**
   * Reconcile interrupted work after a host restart or crash.
   *
   * Any conversation whose `LiveTurnDoc.active` is still true gets its already
   * committed partial text/thought/tool calls sealed into an immutable
   * `af.turn (status: "interrupted")` entry, stale interaction requests cleared,
   * and queued prompts in `InboxDoc` preserved.
   */
  async recoverAfterRestart(ctx: Context = BACKGROUND_CONTEXT): Promise<RestartRecoveryReport> {
    const recoveredConversations: number[] = [];
    const recoveredBackgroundTaskConversations: number[] = [];
    let preservedInboxItems = 0;

    const catalog = await this.session.snapshot(ConversationCatalogDoc, ctx);
    if (!catalog) {
      return { recoveredConversations, preservedInboxItems, recoveredBackgroundTaskConversations };
    }

    for (const row of Object.values(catalog.byId)) {
      const convId = asConversationId(row.conversationId);
      const live = await this.session.snapshot(LiveTurnDoc, convId, ctx);
      const inbox = await this.session.snapshot(InboxDoc, convId, ctx);
      const interactions = await this.session.snapshot(PendingInteractionsDoc, convId, ctx);
      const bgTasks = await this.session.snapshot(BackgroundTasksDoc, convId, ctx);
      preservedInboxItems += inbox?.items.length ?? 0;

      const needsLiveRecovery = Boolean(live?.active);
      const needsInteractionClear =
        (interactions?.permissions.length ?? 0) > 0 || (interactions?.elicitations.length ?? 0) > 0;
      const needsBgRecovery = Boolean(
        bgTasks?.items.some((item) => item.status === "running"),
      );
      const needsCatalogFix = row.running || row.awaitingInteraction;

      if (!needsLiveRecovery && !needsInteractionClear && !needsBgRecovery && !needsCatalogFix) {
        continue;
      }

      await this.session.commit(async (tx) => {
        const ts = this.now();
        const liveDraft = await tx.doc(LiveTurnDoc, convId);
        const interDraft = await tx.doc(PendingInteractionsDoc, convId);
        const bgDraft = await tx.doc(BackgroundTasksDoc, convId);
        const metaDraft = await tx.doc(ConversationMetaDoc, convId);
        const inboxDraft = await tx.doc(InboxDoc, convId);
        const catDraft = await tx.doc(ConversationCatalogDoc);

        delete inboxDraft.interruptFor;
        if (liveDraft.active && liveDraft.turnId) {
          const turnData: TurnEntryData = {
            turnId: liveDraft.turnId,
            externalTurnId: liveDraft.externalTurnId,
            userEntryId: liveDraft.userEntryId,
            status: "interrupted",
            stopReason: "interrupted",
            errorMessage: "宿主进程在本轮完成前异常退出；已保留中断前的全部进度，重启后将自动接续或可手动「继续执行」。",
            errorKind: "interrupted",
            errorNextAction: "retry",
            text: liveDraft.text,
            progressText: liveDraft.progressText || null,
            thought: liveDraft.thought || null,
            thoughtTiming: liveDraft.thoughtTiming
              ? {
                  startedAt: liveDraft.thoughtTiming.startedAt,
                  completedAt: liveDraft.thoughtTiming.completedAt ?? ts,
                }
              : null,
            toolCalls: finalizeSettledToolCalls(liveDraft.toolCalls, "interrupted", ts),
            plan: [...liveDraft.plan],
            contentBlocks: [...liveDraft.contentBlocks],
            artifacts: [...liveDraft.artifacts],
            images: [...liveDraft.images],
            usage: liveDraft.usage,
            model: liveDraft.model,
            mode: liveDraft.mode,
            startedAt: liveDraft.startedAt ?? ts,
            completedAt: ts,
          };
          await tx.appendEntry(AfTurnEntry, convId, { data: turnData });
          if (liveDraft.submissionId !== null) {
            tx.settleSubmission(asSubmissionId(liveDraft.submissionId), {
              status: "unanswered",
              reason: "host_restarted",
            });
          }
          if (liveDraft.usage) {
            metaDraft.usage = mergeDurableUsage(metaDraft.usage, liveDraft.usage);
          }
          metaDraft.updatedAt = ts;
          Object.assign(liveDraft, emptyLiveTurnState());
          recoveredConversations.push(row.conversationId);
        }

        if (needsBgRecovery) {
          const interruptedTitles: string[] = [];
          bgDraft.items = bgDraft.items.map((item) => {
            if (item.status !== "running") return item;
            interruptedTitles.push(item.title);
            return {
              ...item,
              status: "interrupted",
              updatedAt: ts,
              completedAt: ts,
              canStop: false,
              summary: item.summary
                ? `${item.summary}（因进程重启或关机中断）`
                : "因宿主进程重启或关机中断",
            };
          });
          if (interruptedTitles.length > 0) {
            recoveredBackgroundTaskConversations.push(row.conversationId);
            await tx.appendEntry(AfSystemEntry, convId, {
              data: {
                kind: "background_task",
                text: `以下后台任务因进程重启或关机中断：${interruptedTitles.join("、")}。重启后将自动接续或可手动「继续执行」。`,
                createdAt: ts,
              },
            });
            metaDraft.updatedAt = ts;
          }
        }

        interDraft.permissions = [];
        interDraft.elicitations = [];

        const key = String(row.conversationId);
        if (catDraft.byId[key]) {
          catDraft.byId[key].running = false;
          catDraft.byId[key].awaitingInteraction = false;
          catDraft.byId[key].queuedCount = inboxDraft.items.length;
          if (needsLiveRecovery) {
            catDraft.byId[key].lastTurnStatus = "interrupted";
          }
          catDraft.byId[key].updatedAt = metaDraft.updatedAt || ts;
        }
      }, ctx);
    }

    return {
      recoveredConversations,
      preservedInboxItems,
      recoveredBackgroundTaskConversations,
    };
  }

  /**
   * Repair conversations that predate workspace tracking.
   *
   * A conversation without `cwd` used to be rendered under whichever project
   * happened to be open, so bootstrap leftovers followed every new project.
   * Adopt a workspace when the transcript names exactly one, and prune empty
   * untitled placeholders that never received a message.
   */
  async repairOrphanConversations(
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<OrphanConversationRepairReport> {
    const report: OrphanConversationRepairReport = {
      adoptedConversations: [],
      prunedConversations: [],
    };
    const catalog = await this.session.snapshot(ConversationCatalogDoc, ctx);
    if (!catalog) return report;
    const now = this.now();

    for (const row of Object.values(catalog.byId)) {
      if (
        row.origin === "subagent" ||
        row.parentConversationId !== null ||
        row.running ||
        row.awaitingInteraction ||
        row.queuedCount > 0
      ) {
        continue;
      }

      if (row.cwd) {
        // Also prune abandoned empty untitled created conversations on startup
        // (e.g. opened to load models or settings and left without sending a message).
        if (row.origin === "created" && !row.title && row.hasMessages !== true && now - row.updatedAt >= 30_000) {
          const { entries } = await this.readEntriesWindow(row.conversationId, { limit: 1 }, ctx);
          if (entries.length === 0) {
            await this.deleteConversation(row.conversationId, ctx);
            report.prunedConversations.push(row.conversationId);
          }
        }
        continue;
      }

      const { entries } = await this.readEntriesWindow(
        row.conversationId,
        { limit: 500 },
        ctx,
      );

      if (entries.length === 0) {
        if (!row.title && now - row.updatedAt >= EMPTY_ORPHAN_GRACE_MS) {
          await this.deleteConversation(row.conversationId, ctx);
          report.prunedConversations.push(row.conversationId);
        }
        continue;
      }

      const observedCwds = new Set<string>();
      for (const entry of entries) {
        if (entry.kind !== "af.turn") continue;
        for (const call of entry.data.toolCalls) {
          const cwd = toolCallCwd(call.rawInput);
          if (cwd) observedCwds.add(cwd);
        }
      }

      if (observedCwds.size !== 1) continue;
      const [cwd] = observedCwds;
      await this.updateMeta(
        row.conversationId,
        (draft) => {
          draft.cwd = cwd;
        },
        ctx,
      );
      report.adoptedConversations.push({ conversationId: row.conversationId, cwd });
    }

    return report;
  }

  // ── Conversations & Catalog ──

  async createConversation(
    input: CreateConversationInput,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<{ conversationId: number; meta: ConversationMetaState }> {
    return this.session.commit(async (tx) => {
      const ts = this.now();
      const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
      const convId = created.id;
      const numId = Number(convId);

      const metaDraft = await tx.doc(ConversationMetaDoc, convId);
      metaDraft.agentId = input.agentId;
      metaDraft.externalSessionId = input.externalSessionId ?? null;
      metaDraft.cwd = input.cwd ?? null;
      metaDraft.additionalDirectories = [...(input.additionalDirectories ?? [])];
      metaDraft.title = input.title ?? null;
      metaDraft.origin = input.origin ?? "created";
      metaDraft.parentConversationId = input.parentConversationId ?? null;
      metaDraft.parentExternalSessionId = input.parentExternalSessionId ?? null;
      metaDraft.codeMode = Boolean(input.codeMode);
      metaDraft.approvalMode = input.approvalMode ?? "ask";
      metaDraft.mcpServers = (input.mcpServers ?? []).map((s) => toStrictJson(s));
      metaDraft.createdAt = ts;
      metaDraft.updatedAt = ts;
      metaDraft.lastMessageAt = null;

      // Materialize conversation live/inbox/interactions documents immediately
      // so observers can attach synchronously without `undefined` races.
      await tx.doc(LiveTurnDoc, convId);
      await tx.doc(InboxDoc, convId);
      await tx.doc(PendingInteractionsDoc, convId);
      await tx.doc(BackgroundTasksDoc, convId);

      const catDraft = await tx.doc(ConversationCatalogDoc);
      catDraft.byId[String(numId)] = catalogRowFromMeta(numId, metaDraft, {
        running: false,
        awaitingInteraction: false,
        queuedCount: 0,
        hasMessages: (input.origin ?? "created") === "imported" ? undefined : false,
      });

      return { conversationId: numId, meta: copyJson(metaDraft) as ConversationMetaState };
    }, ctx);
  }

  async forkConversation(
    parentConversationId: number,
    options: {
      atEntryId?: number;
      externalSessionId?: string | null;
      title?: string | null;
      cwd?: string | null;
    } = {},
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<{ conversationId: number; atEntryId: number | null; meta: ConversationMetaState }> {
    const parentId = asConversationId(parentConversationId);
    return this.session.commit(async (tx) => {
      const ts = this.now();
      const parentMeta = await tx.doc(ConversationMetaDoc, parentId);
      const resolvedAt = options.atEntryId
        ? asEntryId(options.atEntryId)
        : await tx.latestEntryId(parentId);

      const created = resolvedAt
        ? await tx.forkConversation(parentId, resolvedAt, { ownership: { kind: "ownerless" } })
        : await tx.createConversation({ ownership: { kind: "ownerless" } });
      const convId = created.id;
      const numId = Number(convId);

      const metaDraft = await tx.doc(ConversationMetaDoc, convId);
      if (!resolvedAt) {
        // Empty parent: copy metadata explicitly.
        Object.assign(metaDraft, copyJson(parentMeta));
      }
      metaDraft.agentId = parentMeta.agentId;
      metaDraft.externalSessionId = options.externalSessionId ?? null;
      metaDraft.origin = "forked";
      metaDraft.parentConversationId = parentConversationId;
      metaDraft.parentExternalSessionId = parentMeta.externalSessionId;
      if (options.cwd !== undefined) metaDraft.cwd = options.cwd;
      if (options.title !== undefined) {
        metaDraft.title = options.title;
      } else if (parentMeta.title) {
        metaDraft.title = `${parentMeta.title} (分支)`;
      }
      metaDraft.staleReason = null;
      metaDraft.createdAt = ts;
      metaDraft.updatedAt = ts;
      metaDraft.lastMessageAt = resolvedAt ? ts : null;

      await tx.doc(LiveTurnDoc, convId);
      await tx.doc(InboxDoc, convId);
      await tx.doc(PendingInteractionsDoc, convId);
      await tx.doc(BackgroundTasksDoc, convId);

      const catDraft = await tx.doc(ConversationCatalogDoc);
      catDraft.byId[String(numId)] = catalogRowFromMeta(numId, metaDraft, {
        running: false,
        awaitingInteraction: false,
        queuedCount: 0,
        hasMessages: Boolean(resolvedAt),
      });

      return {
        conversationId: numId,
        atEntryId: resolvedAt ? Number(resolvedAt) : null,
        meta: copyJson(metaDraft) as ConversationMetaState,
      };
    }, ctx);
  }

  async deleteConversation(conversationId: number, ctx: Context = BACKGROUND_CONTEXT): Promise<void> {
    const convId = asConversationId(conversationId);
    await this.session.commit(async (tx) => {
      const catDraft = await tx.doc(ConversationCatalogDoc);
      const toDelete = new Set<number>([conversationId]);
      // Cascade remove subagent children owned by this conversation.
      let changed = true;
      while (changed) {
        changed = false;
        for (const row of Object.values(catDraft.byId)) {
          if (
            row.parentConversationId !== null &&
            toDelete.has(row.parentConversationId) &&
            !toDelete.has(row.conversationId)
          ) {
            toDelete.add(row.conversationId);
            changed = true;
          }
        }
      }
      for (const id of toDelete) {
        delete catDraft.byId[String(id)];
      }
      await tx.retireDoc(LiveTurnDoc, convId).catch(() => {});
      await tx.retireDoc(InboxDoc, convId).catch(() => {});
      await tx.retireDoc(PendingInteractionsDoc, convId).catch(() => {});
      await tx.retireDoc(BackgroundTasksDoc, convId).catch(() => {});
    }, ctx);
  }

  async updateMeta(
    conversationId: number,
    updater: (meta: ConversationMetaState) => void,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<ConversationMetaState> {
    const convId = asConversationId(conversationId);
    return this.session.commit(async (tx) => {
      const metaDraft = await tx.doc(ConversationMetaDoc, convId);
      updater(metaDraft);
      metaDraft.updatedAt = this.now();

      const catDraft = await tx.doc(ConversationCatalogDoc);
      const existing = catDraft.byId[String(conversationId)];
      if (existing) {
        existing.agentId = metaDraft.agentId;
        existing.externalSessionId = metaDraft.externalSessionId;
        existing.cwd = metaDraft.cwd;
        existing.title = metaDraft.title;
        existing.origin = metaDraft.origin;
        existing.parentConversationId = metaDraft.parentConversationId;
        existing.updatedAt = metaDraft.updatedAt;
      }
      return copyJson(metaDraft) as ConversationMetaState;
    }, ctx);
  }

  async listCatalog(ctx: Context = BACKGROUND_CONTEXT): Promise<ConversationCatalogRow[]> {
    const snap = await this.session.snapshot(ConversationCatalogDoc, ctx);
    if (!snap) return [];
    return Object.values(snap.byId).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async findByExternalSession(
    agentId: string,
    externalSessionId: string,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<ConversationCatalogRow | null> {
    if (!externalSessionId) return null;
    const snap = await this.session.snapshot(ConversationCatalogDoc, ctx);
    if (!snap) return null;
    for (const row of Object.values(snap.byId)) {
      if (row.agentId === agentId && row.externalSessionId === externalSessionId) {
        return row;
      }
    }
    return null;
  }

  // ── Durable Submissions & Inbox Queue ──

  async enqueueSubmission(
    conversationId: number,
    input: EnqueueSubmissionInput,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<{ duplicate: boolean; submission: SubmissionRecord; item: InboxItemState }> {
    const convId = asConversationId(conversationId);
    const requestId = input.requestId?.trim() || `req-${randomUUID()}`;
    return this.session.commit(async (tx) => {
      const existing = await tx.submissionByRequest(convId, requestId);
      const inboxDraft = await tx.doc(InboxDoc, convId);
      if (existing) {
        const found = inboxDraft.items.find((i) => i.submissionId === Number(existing.id));
        return {
          duplicate: true,
          submission: existing,
          item:
            found ?? {
              submissionId: Number(existing.id),
              requestId,
              text: input.text,
              displayText: input.displayText ?? input.text,
              blocks: input.blocks,
              images: dedupUserImages(input.blocks, input.images),
              createdAt: this.now(),
            },
        };
      }

      const queued = await this.queuePrompt(tx, convId, { ...input, requestId });
      return { duplicate: false, ...queued };
    }, ctx);
  }

  private async queuePrompt(
    tx: Tx,
    conversationId: ConversationId,
    input: EnqueueSubmissionInput & { requestId: string },
  ) {
    const submission = await tx.createSubmission({
      type: "input",
      status: "queued",
      conversationId,
      requestId: input.requestId,
    });
    const createdAt = this.now();
    const item: InboxItemState = {
      submissionId: Number(submission.id),
      requestId: input.requestId,
      text: input.text,
      displayText: input.displayText ?? input.text,
      blocks: input.blocks,
      images: dedupUserImages(input.blocks, input.images),
      createdAt,
    };
    const inbox = await tx.doc(InboxDoc, conversationId);
    inbox.items.push(item);
    const catalog = await tx.doc(ConversationCatalogDoc);
    const row = catalog.byId[String(conversationId)];
    if (row) {
      row.queuedCount = inbox.items.length;
      row.updatedAt = createdAt;
    }
    return { submission, item };
  }

  async withdrawSubmission(
    conversationId: number,
    submissionId: number,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<boolean> {
    const convId = asConversationId(conversationId);
    return this.session.commit(async (tx) => {
      const inboxDraft = await tx.doc(InboxDoc, convId);
      const idx = inboxDraft.items.findIndex((item) => item.submissionId === submissionId);
      if (idx < 0 || inboxDraft.steeringId === submissionId) return false;
      if (idx === 0) delete inboxDraft.interruptFor;
      inboxDraft.items.splice(idx, 1);
      tx.settleSubmission(asSubmissionId(submissionId), {
        status: "unanswered",
        reason: "withdrawn",
      });
      const catDraft = await tx.doc(ConversationCatalogDoc);
      const catRow = catDraft.byId[String(conversationId)];
      if (catRow) catRow.queuedCount = inboxDraft.items.length;
      return true;
    }, ctx);
  }

  /** Move a queued inbox item to the front of the FIFO queue (index 0). */
  async prioritizeSubmission(
    conversationId: number,
    submissionId: number,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<boolean> {
    const convId = asConversationId(conversationId);
    return this.session.commit(async (tx) => {
      const inboxDraft = await tx.doc(InboxDoc, convId);
      const idx = inboxDraft.items.findIndex((item) => item.submissionId === submissionId);
      if (idx <= 0 || inboxDraft.steeringId || inboxDraft.interruptFor) return false;
      const [item] = inboxDraft.items.splice(idx, 1);
      inboxDraft.items.unshift(item);
      return true;
    }, ctx);
  }

  async updateQueue(
    conversationId: number,
    change: {
      action: "pause" | "resume" | "move" | "edit" | "interrupt";
      submissionId?: number;
      position?: number;
      text?: string;
      previous?: string;
    },
  ) {
    const id = asConversationId(conversationId);
    return this.session.commit(async (tx) => {
      const inbox = await tx.doc(InboxDoc, id);
      const live = await tx.doc(LiveTurnDoc, id);
      if (inbox.steeringId || inbox.interruptFor) return null;
      if (change.action === "pause" || change.action === "resume") {
        inbox.paused = change.action === "pause";
        return { interruptFor: null };
      }
      const idx = inbox.items.findIndex((i) => i.submissionId === change.submissionId);
      if (idx < 0) return null;
      const item = inbox.items[idx];
      if (change.action === "edit") {
        const text = change.text?.trim();
        if (!text || (change.previous !== undefined && item.text !== change.previous)) return null;
        const first = item.blocks[0];
        if (first?.type === "text" && first.text === item.text) first.text = text;
        else item.blocks.unshift({ type: "text", text });
        item.text = text;
        item.displayText = text;
      } else {
        const position = change.action === "interrupt" ? 0 : change.position;
        if (position === undefined || !Number.isInteger(position) || position < 0 || position >= inbox.items.length)
          return null;
        const [moved] = inbox.items.splice(idx, 1);
        inbox.items.splice(position, 0, moved);
        if (change.action === "interrupt") {
          if (live.active && live.turnId) {
            inbox.interruptFor = live.turnId;
            return { interruptFor: live.turnId };
          }
          inbox.paused = false;
        }
      }
      return { interruptFor: null };
    }, BACKGROUND_CONTEXT);
  }

  // Claim before calling the remote runtime. The normal drain and other windows
  // must never dispatch or withdraw this item while its acknowledgement is pending.
  async claimSteer(conversationId: number, submissionId: number, turnId: string) {
    const id = asConversationId(conversationId);
    return this.session.commit(async (tx) => {
      const live = await tx.doc(LiveTurnDoc, id);
      const inbox = await tx.doc(InboxDoc, id);
      const item = inbox.items.find((i) => i.submissionId === submissionId);
      if (!item || !live.active || live.turnId !== turnId || inbox.steeringId || inbox.interruptFor) return null;
      inbox.steeringId = submissionId;
      return copyJson(item) as InboxItemState;
    }, BACKGROUND_CONTEXT);
  }

  async finishSteer(conversationId: number, submissionId: number, sent: boolean) {
    const id = asConversationId(conversationId);
    return this.session.commit(async (tx) => {
      const inbox = await tx.doc(InboxDoc, id);
      if (inbox.steeringId !== submissionId) return false;
      delete inbox.steeringId;
      const row = (await tx.doc(ConversationCatalogDoc)).byId[String(id)];
      if (sent) {
        inbox.items = inbox.items.filter((item) => item.submissionId !== submissionId);
        tx.settleSubmission(asSubmissionId(submissionId), { status: "unanswered", reason: "steered" });
        if (row) row.queuedCount = inbox.items.length;
      } else inbox.paused = true;
      return sent && !row?.running && row?.lastTurnStatus === "done";
    }, BACKGROUND_CONTEXT);
  }

  async popNextInboxItem(
    conversationId: number,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<InboxItemState | null> {
    const convId = asConversationId(conversationId);
    return this.session.commit(async (tx) => {
      const inboxDraft = await tx.doc(InboxDoc, convId);
      if (inboxDraft.steeringId || inboxDraft.paused || inboxDraft.interruptFor) return null;
      const next = inboxDraft.items.shift() ?? null;
      const catDraft = await tx.doc(ConversationCatalogDoc);
      const catRow = catDraft.byId[String(conversationId)];
      if (catRow) catRow.queuedCount = inboxDraft.items.length;
      return next ? (copyJson(next) as InboxItemState) : null;
    }, ctx);
  }

  async clearInbox(conversationId: number, ctx: Context = BACKGROUND_CONTEXT): Promise<number> {
    const convId = asConversationId(conversationId);
    return this.session.commit(async (tx) => {
      const inboxDraft = await tx.doc(InboxDoc, convId);
      if (inboxDraft.steeringId) throw new Error("插话正在提交，请稍后重试");
      delete inboxDraft.interruptFor;
      // Clearing messages does not change the user’s pause preference.
      const removed = inboxDraft.items.length;
      for (const item of inboxDraft.items) {
        tx.settleSubmission(asSubmissionId(item.submissionId), {
          status: "unanswered",
          reason: "cleared",
        });
      }
      inboxDraft.items = [];
      const catDraft = await tx.doc(ConversationCatalogDoc);
      const catRow = catDraft.byId[String(conversationId)];
      if (catRow) catRow.queuedCount = 0;
      return removed;
    }, ctx);
  }

  // ── Turn Lifecycle (Commit-before-Emit) ──

  /** Admit new prompts and resolve retries on the same transaction line as turn settlement. */
  async admitPrompt(
    conversationId: number,
    input: EnqueueSubmissionInput,
    shouldQueue: () => boolean,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<PromptAdmission> {
    const convId = asConversationId(conversationId);
    const turnId = `turn-${randomUUID()}`;
    const requestId = input.requestId?.trim() || `req-${turnId}`;
    return this.session.commit(async (tx) => {
      const catalog = await tx.doc(ConversationCatalogDoc);
      if (!catalog.byId[String(conversationId)]) {
        throw new Error(`Conversation ${conversationId} does not exist`);
      }
      const live = await tx.doc(LiveTurnDoc, convId);
      const existing = await tx.submissionByRequest(convId, requestId);
      if (existing) {
        if (existing.entry !== undefined) {
          const original = await this.resolveStartedTurn(tx, existing, live);
          return { outcome: "started", ...original };
        }
        return { outcome: "queued", submissionId: Number(existing.id), duplicate: true };
      }
      const inbox = await tx.doc(InboxDoc, convId);
      if (input.interrupt && (inbox.steeringId || inbox.interruptFor)) throw new Error("正在处理优先消息，请稍后重试");
      if (live.active || shouldQueue() || (!input.interrupt && (inbox.paused || inbox.steeringId))) {
        const { submission } = await this.queuePrompt(tx, convId, { ...input, requestId });
        if (input.interrupt && live.active && live.turnId) {
          inbox.items.unshift(inbox.items.pop()!);
          inbox.interruptFor = live.turnId;
          return {
            outcome: "queued",
            submissionId: Number(submission.id),
            duplicate: false,
            interruptFor: live.turnId,
          };
        }
        return { outcome: "queued", submissionId: Number(submission.id), duplicate: false };
      }
      const turn = await this.writeTurn(tx, convId, live, { ...input, turnId, requestId });
      return { outcome: "started", ...turn };
    }, ctx);
  }

  async beginTurn(
    conversationId: number,
    input: BeginTurnInput,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<StartedTurn> {
    const convId = asConversationId(conversationId);
    const turnId = input.turnId?.trim() || `turn-${randomUUID()}`;
    const requestId = input.requestId?.trim() || `req-${turnId}`;

    return this.session.commit(async (tx) => {
      const live = await tx.doc(LiveTurnDoc, convId);
      const existing = await tx.submissionByRequest(convId, requestId);
      if (existing) {
        if (existing.entry === undefined) {
          throw new Error(`Request ${requestId} already has a submission without a turn`);
        }
        return this.resolveStartedTurn(tx, existing, live);
      }
      return this.writeTurn(tx, convId, live, { ...input, turnId, requestId });
    }, ctx);
  }

  private async resolveStartedTurn(
    tx: Tx,
    submission: SubmissionRecord,
    live: LiveTurnState,
  ): Promise<StartedTurn> {
    const userEntry = submission.entry;
    if (userEntry === undefined) throw new Error(`Submission ${submission.id} has no user entry`);

    const submissionId = Number(submission.id);
    const userEntryId = Number(userEntry);
    let turnId = live.submissionId === submissionId ? live.turnId : null;
    if (!turnId && submission.answer !== undefined) {
      turnId = (await tx.entry(AfTurnEntry, submission.answer))?.data.turnId ?? null;
    }
    if (!turnId) {
      // Unanswered submissions have no answer pointer. Their terminal turn still links to the user entry.
      let cursor: Cursor | undefined;
      do {
        const page = await tx.scanEntries({
          conversationId: submission.conversationId,
          minEntryId: userEntry,
          order: "ascending",
        }, 64, cursor);
        for (const entry of page.items) {
          if (AfTurnEntry.is(entry) && entry.data.userEntryId === userEntryId) {
            return { turnId: entry.data.turnId, userEntryId, submissionId, duplicate: true };
          }
        }
        cursor = page.next;
      } while (cursor);
      throw new Error(`Original turn for submission ${submissionId} is unavailable`);
    }
    return { turnId, userEntryId, submissionId, duplicate: true };
  }

  async beginNextQueuedTurn(
    conversationId: number,
    canStart: () => boolean,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<StartedQueuedTurn | null> {
    const convId = asConversationId(conversationId);
    return this.session.commit(async (tx) => {
      const live = await tx.doc(LiveTurnDoc, convId);
      if (live.active || !canStart()) return null;
      return this.startInboxHead(tx, convId, live);
    }, ctx);
  }

  private async startInboxHead(
    tx: Tx,
    conversationId: ConversationId,
    live: LiveTurnState,
    force = false,
  ): Promise<StartedQueuedTurn | null> {
    const inbox = await tx.doc(InboxDoc, conversationId);
    if ((inbox.paused && !force) || inbox.steeringId) return null;
    const head = inbox.items[0];
    if (!head) return null;
    const prompt = copyJson(head) as InboxItemState;
    inbox.items.shift();
    const turn = await this.writeTurn(tx, conversationId, live, {
      ...prompt,
      turnId: `turn-${randomUUID()}`,
    }, asSubmissionId(prompt.submissionId));
    return { turn, prompt };
  }

  private async writeTurn(
    tx: Tx,
    conversationId: ConversationId,
    live: LiveTurnState,
    input: BeginTurnInput & { turnId: string; requestId: string },
    queuedSubmissionId?: SubmissionId,
  ): Promise<StartedTurn> {
    if (live.active) throw new Error(`Conversation ${conversationId} already has an active turn`);

    const catalog = await tx.doc(ConversationCatalogDoc);
    const row = catalog.byId[String(conversationId)];
    if (!row) throw new Error(`Conversation ${conversationId} does not exist`);
    const meta = await tx.doc(ConversationMetaDoc, conversationId);
    const inbox = await tx.doc(InboxDoc, conversationId);
    const submissionId = queuedSubmissionId ?? (await tx.createSubmission({
      type: "input",
      status: "queued",
      conversationId,
      requestId: input.requestId,
    })).id;
    const ts = this.now();

    let userEntryId = 0;
    if (!input.omitUserEntry) {
      const userData: UserEntryData = {
        requestId: input.requestId,
        text: input.text,
        displayText: input.displayText ?? input.text,
        blocks: input.blocks,
        images: dedupUserImages(input.blocks, input.images),
        externalMessageId: null,
        createdAt: ts,
      };
      const userEntry = await tx.appendEntry(AfUserEntry, conversationId, { data: userData });
      tx.placeSubmission(submissionId, userEntry.id);
      userEntryId = Number(userEntry.id);
    }

    if (!meta.title) {
      const derived = deriveTitleFromText(input.text);
      if (derived) meta.title = derived;
    }
    meta.updatedAt = ts;
    meta.lastMessageAt = ts;

    Object.assign(live, emptyLiveTurnState(), {
      active: true,
      turnId: input.turnId,
      submissionId: Number(submissionId),
      userEntryId: userEntryId || null,
      status: "starting",
      startedAt: ts,
      statusHint: input.statusHint ?? "等待响应…",
      mode: meta.modeId,
    } satisfies Partial<LiveTurnState>);

    row.title = meta.title;
    row.running = true;
    row.lastTurnStatus = null;
    row.queuedCount = inbox.items.length;
    row.updatedAt = ts;
    row.lastMessageAt = ts;
    row.hasMessages = true;

    return {
      turnId: input.turnId,
      userEntryId,
      submissionId: Number(submissionId),
      duplicate: false,
    };
  }

  /**
   * Mutate `LiveTurnDoc` with either `immediate` (structural transitions) or
   * `deferred` (token-rate group commit) persistence.
   */
  async patchLiveTurn(
    conversationId: number,
    patcher: (live: LiveTurnState) => void,
    persistence: "immediate" | "deferred" = "immediate",
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    const convId = asConversationId(conversationId);
    await this.session.commit(
      async (tx) => {
        const liveDraft = await tx.doc(LiveTurnDoc, convId);
        patcher(liveDraft);
      },
      ctx,
      {
        persistence:
          persistence === "deferred" ? { kind: "deferred", withinMs: 250 } : { kind: "immediate" },
      },
    );
  }

  async settleTurn(
    conversationId: number,
    input: SettleTurnInput,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<{ turnEntryId: number | null; nextTurn: StartedQueuedTurn | null }> {
    const convId = asConversationId(conversationId);
    await this.spool.finishTurn(input.turnId);

    return this.session.commit(async (tx) => {
      const ts = this.now();
      const liveDraft = await tx.doc(LiveTurnDoc, convId);
      const metaDraft = await tx.doc(ConversationMetaDoc, convId);
      const interDraft = await tx.doc(PendingInteractionsDoc, convId);
      const inboxDraft = await tx.doc(InboxDoc, convId);
      const catDraft = await tx.doc(ConversationCatalogDoc);

      if (!liveDraft.active || (liveDraft.turnId && liveDraft.turnId !== input.turnId)) {
        return { turnEntryId: null, nextTurn: null };
      }

      const finalUsage = mergeDurableUsage(liveDraft.usage, input.finalUsage);
      const resolvedText =
        liveDraft.text.trim().length > 0 ? liveDraft.text : liveDraft.progressText || "";
      const resolvedProgress =
        liveDraft.text.trim().length > 0 && liveDraft.progressText.trim().length > 0
          ? liveDraft.progressText
          : null;

      const turnData: TurnEntryData = {
        turnId: input.turnId,
        externalTurnId: input.externalTurnId ?? liveDraft.externalTurnId,
        userEntryId: liveDraft.userEntryId,
        status: input.status,
        stopReason: input.stopReason ?? (input.status === "done" ? "end_turn" : input.status),
        errorMessage: input.errorMessage ?? null,
        errorKind: input.errorKind ?? null,
        errorNextAction: input.errorNextAction ?? null,
        text: resolvedText,
        progressText: resolvedProgress,
        thought: liveDraft.thought || null,
        thoughtTiming: liveDraft.thoughtTiming
          ? {
              startedAt: liveDraft.thoughtTiming.startedAt,
              completedAt: liveDraft.thoughtTiming.completedAt ?? ts,
            }
          : null,
        toolCalls: finalizeSettledToolCalls(liveDraft.toolCalls, input.status, ts),
        plan: [...liveDraft.plan],
        contentBlocks: [...liveDraft.contentBlocks],
        artifacts: [...liveDraft.artifacts],
        images: [...liveDraft.images],
        usage: finalUsage,
        model: liveDraft.model,
        mode: liveDraft.mode,
        startedAt: liveDraft.startedAt ?? ts,
        completedAt: ts,
      };

      const entry = await tx.appendEntry(AfTurnEntry, convId, { data: turnData });
      if (liveDraft.submissionId !== null) {
        if (input.status === "done") {
          tx.settleSubmission(asSubmissionId(liveDraft.submissionId), {
            status: "done",
            answer: entry.id,
          });
        } else {
          tx.settleSubmission(asSubmissionId(liveDraft.submissionId), {
            status: "unanswered",
            reason: input.status,
            ...(input.errorMessage ? { detail: input.errorMessage } : {}),
          });
        }
      }

      if (finalUsage) {
        metaDraft.usage = mergeDurableUsage(metaDraft.usage, finalUsage);
      }
      metaDraft.updatedAt = ts;
      if (metaDraft.lastMessageAt == null) {
        metaDraft.lastMessageAt = ts;
      }

      Object.assign(liveDraft, emptyLiveTurnState());
      interDraft.permissions = [];
      // Preserve accepted URL elicitations until `elicitation/complete` arrives or the user dismisses them.
      interDraft.elicitations = interDraft.elicitations.filter(
        (e) => e.mode === "url" && e.status === "accepted",
      );

      const catRow = catDraft.byId[String(conversationId)];
      if (catRow) {
        catRow.running = false;
        catRow.awaitingInteraction = interDraft.elicitations.length > 0;
        catRow.lastTurnStatus = input.status;
        catRow.queuedCount = inboxDraft.items.length;
        catRow.updatedAt = ts;
        catRow.lastMessageAt = metaDraft.lastMessageAt;
        catRow.hasMessages = true;
      }

      // Reserve the next turn in the same commit so a new send cannot jump the inbox.
      const interrupt = inboxDraft.interruptFor === input.turnId && input.status !== "interrupted";
      delete inboxDraft.interruptFor;
      const nextTurn =
        (input.status === "done" || interrupt) && input.shouldStartNext?.()
          ? await this.startInboxHead(tx, convId, liveDraft, interrupt)
          : null;
      return { turnEntryId: Number(entry.id), nextTurn };
    }, ctx);
  }

  // ── Non-Turn Immutable Entries ──

  async appendNotice(
    conversationId: number,
    data: Omit<NoticeEntryData, "createdAt">,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<number> {
    const convId = asConversationId(conversationId);
    const entry = await this.session.commit(
      (tx) => tx.appendEntry(AfNoticeEntry, convId, { data: { ...data, createdAt: this.now() } }),
      ctx,
    );
    return Number(entry.id);
  }

  async appendCompaction(
    conversationId: number,
    data: Omit<CompactionEntryData, "createdAt">,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<number> {
    const convId = asConversationId(conversationId);
    const entry = await this.session.commit(
      (tx) =>
        tx.appendEntry(AfCompactionEntry, convId, {
          head: "self",
          data: { ...data, createdAt: this.now() },
        }),
      ctx,
    );
    return Number(entry.id);
  }

  async appendRewind(
    conversationId: number,
    data: Omit<RewindEntryData, "createdAt">,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<number> {
    const convId = asConversationId(conversationId);
    const entry = await this.session.commit(
      (tx) => tx.appendEntry(AfRewindEntry, convId, { data: { ...data, createdAt: this.now() } }),
      ctx,
    );
    return Number(entry.id);
  }

  async appendSystem(
    conversationId: number,
    data: Omit<SystemEntryData, "createdAt">,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<number> {
    const convId = asConversationId(conversationId);
    const entry = await this.session.commit(
      (tx) => tx.appendEntry(AfSystemEntry, convId, { data: { ...data, createdAt: this.now() } }),
      ctx,
    );
    return Number(entry.id);
  }

  /** Batch-append imported transcript entries from an agent's native history replay. */
  async appendImportedEntries(
    conversationId: number,
    entries: Array<
      | { kind: "af.user"; data: UserEntryData }
      | { kind: "af.turn"; data: TurnEntryData }
      | { kind: "af.system"; data: SystemEntryData }
    >,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<number[]> {
    if (entries.length === 0) return [];
    const convId = asConversationId(conversationId);
    return this.session.commit(async (tx) => {
      const ids: number[] = [];
      for (const item of entries) {
        if (item.kind === "af.user") {
          const e = await tx.appendEntry(AfUserEntry, convId, { data: item.data });
          ids.push(Number(e.id));
        } else if (item.kind === "af.turn") {
          const e = await tx.appendEntry(AfTurnEntry, convId, { data: item.data });
          ids.push(Number(e.id));
        } else {
          const e = await tx.appendEntry(AfSystemEntry, convId, { data: item.data });
          ids.push(Number(e.id));
        }
      }
      const metaDraft = await tx.doc(ConversationMetaDoc, convId);
      metaDraft.updatedAt = this.now();
      const catDraft = await tx.doc(ConversationCatalogDoc);
      const catRow = catDraft.byId[String(conversationId)];
      if (catRow) catRow.updatedAt = metaDraft.updatedAt;
      return ids;
    }, ctx);
  }

  // ── Durable Pending Interactions (Permissions & Elicitations) ──

  async addPermission(
    conversationId: number,
    permission: PendingPermissionState,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    const convId = asConversationId(conversationId);
    await this.session.commit(async (tx) => {
      const inter = await tx.doc(PendingInteractionsDoc, convId);
      if (!inter.permissions.some((p) => p.permissionId === permission.permissionId)) {
        inter.permissions.push(permission);
      }
      const live = await tx.doc(LiveTurnDoc, convId);
      if (live.active) {
        live.status = "awaiting_interaction";
        live.statusHint = permission.kind === "question" ? "等待用户回答问题…" : "等待用户确认授权…";
      }
      const cat = await tx.doc(ConversationCatalogDoc);
      const row = cat.byId[String(conversationId)];
      if (row) row.awaitingInteraction = true;
    }, ctx);
  }

  async removePermission(
    conversationId: number,
    permissionId: string,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    const convId = asConversationId(conversationId);
    await this.session.commit(async (tx) => {
      const inter = await tx.doc(PendingInteractionsDoc, convId);
      inter.permissions = inter.permissions.filter((p) => p.permissionId !== permissionId);
      const hasAny = inter.permissions.length > 0 || inter.elicitations.length > 0;
      const live = await tx.doc(LiveTurnDoc, convId);
      if (live.active && !hasAny && live.status === "awaiting_interaction") {
        live.status = "running";
        live.statusHint = null;
      }
      const cat = await tx.doc(ConversationCatalogDoc);
      const row = cat.byId[String(conversationId)];
      if (row) row.awaitingInteraction = hasAny;
    }, ctx);
  }

  async addElicitation(
    conversationId: number,
    elicitation: PendingElicitationState,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    const convId = asConversationId(conversationId);
    await this.session.commit(async (tx) => {
      const inter = await tx.doc(PendingInteractionsDoc, convId);
      if (!inter.elicitations.some((e) => e.elicitationId === elicitation.elicitationId)) {
        inter.elicitations.push(elicitation);
      }
      const live = await tx.doc(LiveTurnDoc, convId);
      if (live.active) {
        live.status = "awaiting_interaction";
        live.statusHint = "等待用户回应提问…";
      }
      const cat = await tx.doc(ConversationCatalogDoc);
      const row = cat.byId[String(conversationId)];
      if (row) row.awaitingInteraction = true;
    }, ctx);
  }

  async updateElicitationStatus(
    conversationId: number,
    elicitationId: string,
    status: "pending" | "accepted",
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    const convId = asConversationId(conversationId);
    await this.session.commit(async (tx) => {
      const inter = await tx.doc(PendingInteractionsDoc, convId);
      const target = inter.elicitations.find((e) => e.elicitationId === elicitationId);
      if (target) target.status = status;
    }, ctx);
  }

  async removeElicitation(
    conversationId: number,
    elicitationId: string,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    const convId = asConversationId(conversationId);
    await this.session.commit(async (tx) => {
      const inter = await tx.doc(PendingInteractionsDoc, convId);
      inter.elicitations = inter.elicitations.filter((e) => e.elicitationId !== elicitationId);
      const hasAny = inter.permissions.length > 0 || inter.elicitations.length > 0;
      const live = await tx.doc(LiveTurnDoc, convId);
      if (live.active && !hasAny && live.status === "awaiting_interaction") {
        live.status = "running";
        live.statusHint = null;
      }
      const cat = await tx.doc(ConversationCatalogDoc);
      const row = cat.byId[String(conversationId)];
      if (row) row.awaitingInteraction = hasAny;
    }, ctx);
  }

  async clearInteractions(conversationId: number, ctx: Context = BACKGROUND_CONTEXT): Promise<void> {
    const convId = asConversationId(conversationId);
    await this.session.commit(async (tx) => {
      const inter = await tx.doc(PendingInteractionsDoc, convId);
      inter.permissions = [];
      inter.elicitations = [];
      const cat = await tx.doc(ConversationCatalogDoc);
      const row = cat.byId[String(conversationId)];
      if (row) row.awaitingInteraction = false;
    }, ctx);
  }

  // ── Session-Scoped Config Docs (Capabilities, Workspaces, Custom Agents) ──

  async getCapabilities(ctx: Context = BACKGROUND_CONTEXT): Promise<CapabilitiesState> {
    const snap = await this.session.snapshot(CapabilitiesDoc, ctx);
    return snap ? (copyJson(snap) as CapabilitiesState) : { tools: {}, skills: {} };
  }

  async setCapabilityEnabled(
    kind: "tools" | "skills",
    name: string,
    enabled: boolean,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<CapabilitiesState> {
    return this.session.commit(async (tx) => {
      const doc = await tx.doc(CapabilitiesDoc);
      doc[kind][name] = enabled;
      return copyJson(doc) as CapabilitiesState;
    }, ctx);
  }

  async recordWorkspace(
    workspacePath: string,
    label?: string | null,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<WorkspacesState> {
    return this.session.commit(async (tx) => {
      const doc = await tx.doc(WorkspacesDoc);
      const next = doc.recent.filter((w) => w.path !== workspacePath);
      next.unshift({ path: workspacePath, label: label ?? null, lastOpenedAt: this.now() });
      doc.recent = next.slice(0, 20);
      return copyJson(doc) as WorkspacesState;
    }, ctx);
  }

  async listCustomAgents(ctx: Context = BACKGROUND_CONTEXT): Promise<CustomAgentRecord[]> {
    const snap = await this.session.snapshot(CustomAgentsDoc, ctx);
    return snap ? Object.values(snap.byId) : [];
  }

  async upsertCustomAgent(
    agent: CustomAgentRecord,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<CustomAgentRecord> {
    return this.session.commit(async (tx) => {
      const doc = await tx.doc(CustomAgentsDoc);
      doc.byId[agent.id] = agent;
      return copyJson(agent) as CustomAgentRecord;
    }, ctx);
  }

  async removeCustomAgent(id: string, ctx: Context = BACKGROUND_CONTEXT): Promise<boolean> {
    return this.session.commit(async (tx) => {
      const doc = await tx.doc(CustomAgentsDoc);
      if (!(id in doc.byId)) return false;
      delete doc.byId[id];
      return true;
    }, ctx);
  }

  // ── Transcript Window Reads (Fork-Aware) ──

  /**
   * Read an ordered ascending window of committed transcript entries for
   * `conversationId`, automatically inheriting ancestor entries across forks.
   */
  async readEntriesWindow(
    conversationId: number,
    options: { limit?: number; beforeEntryId?: number } = {},
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<{
    entries: TranscriptEntryView[];
    hasEarlier: boolean;
    oldestEntryId: number | null;
  }> {
    const convId = asConversationId(conversationId);
    const limit = Math.max(1, Math.min(options.limit ?? 60, 500));

    return this.session.commit(async (tx) => {
      const page = await tx.scanEntries(
        {
          conversationId: convId,
          order: "descending",
          ...(options.beforeEntryId !== undefined
            ? { maxEntryId: asEntryId(options.beforeEntryId - 1) }
            : {}),
        },
        limit + 1,
      );
      const hasEarlier = page.items.length > limit;
      const slice = page.items.slice(0, limit).reverse();
      const entries: TranscriptEntryView[] = [];
      for (const rec of slice) {
        const view = toTranscriptEntryView(rec);
        if (view) entries.push(view);
      }
      return {
        entries,
        hasEarlier,
        oldestEntryId: entries.length > 0 ? entries[0].id : null,
      };
    }, ctx);
  }

  /**
   * Read privacy-safe numeric `af.turn` usage samples updated since `windowStartMs`.
   * Never extracts prompt text, assistant text, tool outputs, or file paths.
   * Deduplicates by monotonic entry ID so forked conversations never double-count ancestry.
   */
  async readTurnUsageSamples(
    windowStartMs: number,
    options: { maxConversations?: number; maxEntriesPerConversation?: number } = {},
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<
    Array<{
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
    }>
  > {
    const catalog = await this.session.snapshot(ConversationCatalogDoc, ctx);
    if (!catalog) return [];

    const maxConversations = Math.max(1, Math.min(options.maxConversations ?? 200, 500));
    const maxEntriesPerConversation = Math.max(
      10,
      Math.min(options.maxEntriesPerConversation ?? 400, 1000),
    );
    const pageSize = 100;

    const candidates = Object.values(catalog.byId)
      .filter((row) => row.updatedAt >= windowStartMs)
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, maxConversations);

    if (candidates.length === 0) return [];

    const seenEntryIds = new Set<number>();
    const samples: Array<{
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
    }> = [];

    await this.session.commit(async (tx) => {
      for (const row of candidates) {
        const convId = asConversationId(row.conversationId);
        let maxEntryId: EntryId | undefined;
        let scanned = 0;

        while (scanned < maxEntriesPerConversation) {
          const remaining = maxEntriesPerConversation - scanned;
          const limit = Math.min(pageSize, remaining);
          const page = await tx.scanEntries(
            {
              conversationId: convId,
              order: "descending",
              ...(maxEntryId !== undefined ? { maxEntryId } : {}),
            },
            limit,
          );
          if (page.items.length === 0) break;
          scanned += page.items.length;

          let reachedBeforeWindow = false;
          for (const rec of page.items) {
            const entryId = Number(rec.id);
            if (AfTurnEntry.is(rec)) {
              const turnTs = rec.data.completedAt || rec.data.startedAt;
              if (turnTs < windowStartMs && rec.data.startedAt < windowStartMs) {
                reachedBeforeWindow = true;
                break;
              }
              const rawCalls = Array.isArray(rec.data.toolCalls) ? rec.data.toolCalls : [];
              if ((rec.data.usage || rawCalls.length > 0) && !seenEntryIds.has(entryId)) {
                seenEntryIds.add(entryId);
                // Privacy boundary: keep only tool name/kind/status and numeric output length.
                const toolCalls = rawCalls.map((call) => {
                  const outputChars =
                    typeof call.rawOutput === "string"
                      ? call.rawOutput.length
                      : call.rawOutput != null
                        ? JSON.stringify(call.rawOutput).length
                        : 0;
                  return {
                    name: call.name || call.kind || "tool",
                    kind: call.kind || "other",
                    status: call.status || "completed",
                    outputChars,
                  };
                });
                samples.push({
                  entryId,
                  conversationId: row.conversationId,
                  agentId: row.agentId,
                  timestampMs: turnTs,
                  usage: rec.data.usage,
                  toolCalls,
                });
              }
            }
          }

          if (reachedBeforeWindow || page.items.length < limit) break;
          const lastId = Number(page.items[page.items.length - 1].id);
          if (lastId <= 1) break;
          maxEntryId = asEntryId(lastId - 1);
        }
      }
    }, ctx);

    return samples;
  }

  // ── Snapshots & Live Observers (Bridge into Chord Host Facets) ──

  snapshotCatalog(ctx: Context = BACKGROUND_CONTEXT): Promise<Readonly<ConversationCatalogState> | undefined> {
    return this.session.snapshot(ConversationCatalogDoc, ctx);
  }

  snapshotMeta(
    conversationId: number,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<Readonly<ConversationMetaState> | undefined> {
    return this.session.snapshot(ConversationMetaDoc, asConversationId(conversationId), ctx);
  }

  snapshotMetaAsOf(
    conversationId: number,
    atEntryId: number,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<Readonly<ConversationMetaState> | undefined> {
    return this.session.snapshotAsOf(
      ConversationMetaDoc,
      asConversationId(conversationId),
      asEntryId(atEntryId),
      ctx,
    );
  }

  snapshotLive(
    conversationId: number,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<Readonly<LiveTurnState> | undefined> {
    return this.session.snapshot(LiveTurnDoc, asConversationId(conversationId), ctx);
  }

  snapshotInbox(
    conversationId: number,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<Readonly<InboxState> | undefined> {
    return this.session.snapshot(InboxDoc, asConversationId(conversationId), ctx);
  }

  snapshotInteractions(
    conversationId: number,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<Readonly<PendingInteractionsState> | undefined> {
    return this.session.snapshot(PendingInteractionsDoc, asConversationId(conversationId), ctx);
  }

  snapshotBackgroundTasks(
    conversationId: number,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<Readonly<BackgroundTasksState> | undefined> {
    return this.session.snapshot(BackgroundTasksDoc, asConversationId(conversationId), ctx);
  }

  async saveBackgroundTasks(
    conversationId: number,
    state: BackgroundTasksState,
    persistence: "immediate" | "deferred" = "immediate",
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    const convId = asConversationId(conversationId);
    await this.session.commit(
      async (tx) => {
        const cat = await tx.doc(ConversationCatalogDoc);
        if (!cat.byId[String(conversationId)]) return;
        const doc = await tx.doc(BackgroundTasksDoc, convId);
        doc.items = state.items.map((item) => ({ ...item }));
      },
      ctx,
      {
        persistence:
          persistence === "deferred" ? { kind: "deferred", withinMs: 250 } : { kind: "immediate" },
      },
    );
  }

  observeCatalog(
    observer: Observer<Readonly<ConversationCatalogState>>,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<Observation<Readonly<ConversationCatalogState>> | undefined> {
    return this.session.observeDoc(ConversationCatalogDoc, observer, ctx);
  }

  observeCapabilities(
    observer: Observer<Readonly<CapabilitiesState>>,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<Observation<Readonly<CapabilitiesState>> | undefined> {
    return this.session.observeDoc(CapabilitiesDoc, observer, ctx);
  }

  observeWorkspaces(
    observer: Observer<Readonly<WorkspacesState>>,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<Observation<Readonly<WorkspacesState>> | undefined> {
    return this.session.observeDoc(WorkspacesDoc, observer, ctx);
  }

  snapshotWorkspaces(ctx: Context = BACKGROUND_CONTEXT): Promise<Readonly<WorkspacesState> | undefined> {
    return this.session.snapshot(WorkspacesDoc, ctx);
  }

  observeCustomAgents(
    observer: Observer<Readonly<CustomAgentsState>>,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<Observation<Readonly<CustomAgentsState>> | undefined> {
    return this.session.observeDoc(CustomAgentsDoc, observer, ctx);
  }

  observeMeta(
    conversationId: number,
    observer: Observer<Readonly<ConversationMetaState>>,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<Observation<Readonly<ConversationMetaState>> | undefined> {
    return this.session.observeDoc(ConversationMetaDoc, asConversationId(conversationId), observer, ctx);
  }

  observeLive(
    conversationId: number,
    observer: Observer<Readonly<LiveTurnState>>,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<Observation<Readonly<LiveTurnState>> | undefined> {
    return this.session.observeDoc(LiveTurnDoc, asConversationId(conversationId), observer, ctx);
  }

  observeInbox(
    conversationId: number,
    observer: Observer<Readonly<InboxState>>,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<Observation<Readonly<InboxState>> | undefined> {
    return this.session.observeDoc(InboxDoc, asConversationId(conversationId), observer, ctx);
  }

  observeInteractions(
    conversationId: number,
    observer: Observer<Readonly<PendingInteractionsState>>,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<Observation<Readonly<PendingInteractionsState>> | undefined> {
    return this.session.observeDoc(
      PendingInteractionsDoc,
      asConversationId(conversationId),
      observer,
      ctx,
    );
  }

  observeCommits(observer: CommitObserver): CommitObservation {
    return this.session.observeCommits(observer);
  }

  async close(ctx: Context = BACKGROUND_CONTEXT): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.session.close(ctx);
    } finally {
      try {
        await this.store.close(ctx);
      } finally {
        await this.db.close();
      }
    }
  }
}
