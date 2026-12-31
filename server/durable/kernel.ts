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
  isPendingPermissionExpired,
  mergeDurableUsage,
  resolvePermissionExpiresAt,
  toStrictJson,
  type AgentPreferencePatch,
  type AgentPreferenceRecord,
  type AgentPrefsState,
  type BackgroundTasksState,
  type CapabilitiesState,
  type CompactionEntryData,
  type ConversationCatalogRow,
  type ConversationCatalogState,
  type ConversationMetaState,
  type CustomAgentRecord,
  type CustomAgentsState,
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
  type UserEntryData,
  type WorkspacesState,
} from "../../shared/durable-types";
import {
  AgentPrefsDoc,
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
} from "./entries";
import { ToolOutputSpool } from "./output-spool";
import {
  asConversationId,
  asEntryId,
  asSubmissionId,
  catalogRowFromMeta,
  dedupUserImages,
  deriveTitleFromText,
  finalizeSettledPlan,
  finalizeSettledToolCalls,
  type BeginTurnInput,
  type CreateConversationInput,
  type EnqueueSubmissionInput,
  type OpenDurableKernelOptions,
  type OrphanConversationRepairReport,
  type PromptAdmission,
  type RestartRecoveryReport,
  type SettleTurnInput,
  type StartedQueuedTurn,
  type StartedTurn,
  type TurnUsageSample,
} from "./kernel-helpers";
import {
  recoverKernelAfterRestart,
  repairOrphanKernelConversations,
} from "./kernel-recovery";
import {
  readKernelEntriesWindow,
  readKernelTurnUsageSamples,
  searchKernelConversations,
  type ConversationSearchHit,
} from "./kernel-analytics";
import {
  addPendingElicitation,
  addPendingPermission,
  clearPendingInteractions,
  markPendingPermissionsPersisted,
  pruneExpiredPendingPermissions,
  removePendingElicitation,
  removePendingPermission,
  updatePendingElicitationStatus,
} from "./kernel-interactions";
import {
  claimSteerOp,
  clearInboxOp,
  enqueueSubmissionOp,
  finishSteerOp,
  popNextInboxItemOp,
  prioritizeSubmissionOp,
  queuePromptTx,
  updateQueueOp,
  withdrawSubmissionOp,
  type QueueUpdateChange,
} from "./kernel-queue";

export {
  asConversationId,
  asEntryId,
  asSubmissionId,
  type BeginTurnInput,
  type CreateConversationInput,
  type EnqueueSubmissionInput,
  type OpenDurableKernelOptions,
  type OrphanConversationRepairReport,
  type QueueUpdateChange,
  type RestartRecoveryReport,
  type SettleTurnInput,
  type TurnUsageSample,
};

const SPOOL_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;

export class AutumnFlowDurableKernel {
  readonly db: NodeSqliteDatabase;
  readonly store: Store;
  readonly storage: StoreStorage;
  readonly session: Session;
  readonly spool: ToolOutputSpool;
  readonly now: () => number;
  private closed = false;
  private spoolPruneTimer: ReturnType<typeof setInterval> | null = null;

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
      kernel.startSpoolPruning(dbPath !== ":memory:");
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
    const agentPrefs = await this.session.snapshot(AgentPrefsDoc, ctx);
    if (existing && caps && workspaces && customAgents && agentPrefs) return;
    await this.session.commit(async (tx) => {
      await tx.doc(ConversationCatalogDoc);
      await tx.doc(CapabilitiesDoc);
      await tx.doc(WorkspacesDoc);
      await tx.doc(CustomAgentsDoc);
      await tx.doc(AgentPrefsDoc);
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
  recoverAfterRestart(ctx: Context = BACKGROUND_CONTEXT): Promise<RestartRecoveryReport> {
    return recoverKernelAfterRestart(this.session, this.now, ctx);
  }

  /**
   * Repair conversations that predate workspace tracking.
   *
   * A conversation without `cwd` used to be rendered under whichever project
   * happened to be open, so bootstrap leftovers followed every new project.
   * Adopt a workspace when the transcript names exactly one, and prune empty
   * untitled placeholders that never received a message.
   */
  repairOrphanConversations(
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<OrphanConversationRepairReport> {
    return repairOrphanKernelConversations(
      {
        session: this.session,
        now: this.now,
        readEntriesWindow: (conversationId, options, readCtx) =>
          this.readEntriesWindow(conversationId, options, readCtx),
        updateMeta: (conversationId, updater, updateCtx) =>
          this.updateMeta(conversationId, updater, updateCtx),
        deleteConversation: (conversationId, deleteCtx) =>
          this.deleteConversation(conversationId, deleteCtx),
      },
      ctx,
    );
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
      if (input.modeId?.trim()) {
        metaDraft.modeId = input.modeId.trim();
      }
      if (input.desiredConfigValues && Object.keys(input.desiredConfigValues).length > 0) {
        metaDraft.desiredConfigValues = { ...input.desiredConfigValues };
      }
      if (input.desiredModelVariant !== undefined) {
        metaDraft.desiredModelVariant = input.desiredModelVariant
          ? {
              family: input.desiredModelVariant.family,
              effort: input.desiredModelVariant.effort ?? null,
            }
          : null;
      }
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
      } else {
        metaDraft.mcpServers = copyJson(parentMeta.mcpServers) as ConversationMetaState["mcpServers"];
        metaDraft.trustedMcpTools = copyJson(
          parentMeta.trustedMcpTools,
        ) as ConversationMetaState["trustedMcpTools"];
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

  enqueueSubmission(
    conversationId: number,
    input: EnqueueSubmissionInput,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<{ duplicate: boolean; submission: SubmissionRecord; item: InboxItemState }> {
    return enqueueSubmissionOp(this.session, this.now, conversationId, input, ctx);
  }

  withdrawSubmission(
    conversationId: number,
    submissionId: number,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<boolean> {
    return withdrawSubmissionOp(this.session, conversationId, submissionId, ctx);
  }

  /** Move a queued inbox item to the front of the FIFO queue (index 0). */
  prioritizeSubmission(
    conversationId: number,
    submissionId: number,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<boolean> {
    return prioritizeSubmissionOp(this.session, conversationId, submissionId, ctx);
  }

  updateQueue(conversationId: number, change: QueueUpdateChange) {
    return updateQueueOp(this.session, conversationId, change);
  }

  claimSteer(conversationId: number, submissionId: number, turnId: string) {
    return claimSteerOp(this.session, conversationId, submissionId, turnId);
  }

  finishSteer(conversationId: number, submissionId: number, sent: boolean) {
    return finishSteerOp(this.session, conversationId, submissionId, sent);
  }

  popNextInboxItem(
    conversationId: number,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<InboxItemState | null> {
    return popNextInboxItemOp(this.session, conversationId, ctx);
  }

  clearInbox(conversationId: number, ctx: Context = BACKGROUND_CONTEXT): Promise<number> {
    return clearInboxOp(this.session, conversationId, ctx);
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
        const { submission } = await queuePromptTx(tx, convId, { ...input, requestId }, this.now);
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
      const candidateText =
        typeof input.settledText === "string" ? input.settledText : liveDraft.text;
      const candidateProgress =
        input.settledProgressText !== undefined
          ? (input.settledProgressText ?? "")
          : liveDraft.progressText;
      const resolvedText =
        candidateText.trim().length > 0 ? candidateText : candidateProgress || "";
      const resolvedProgress =
        candidateText.trim().length > 0 && candidateProgress.trim().length > 0
          ? candidateProgress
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
        focusSummary: liveDraft.focusSummary ?? null,
        thought: liveDraft.thought || null,
        thoughtTiming: liveDraft.thoughtTiming
          ? {
              startedAt: liveDraft.thoughtTiming.startedAt,
              completedAt: liveDraft.thoughtTiming.completedAt ?? ts,
            }
          : null,
        toolCalls: finalizeSettledToolCalls(liveDraft.toolCalls, input.status, ts),
        plan: finalizeSettledPlan(liveDraft.plan, input.status),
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

      const turnStartedAt = liveDraft.startedAt ?? ts;
      Object.assign(liveDraft, emptyLiveTurnState());
      if (input.status === "cancelled") {
        // Explicit user cancellation clears all pending permissions for this conversation.
        interDraft.permissions = [];
      } else if (input.status === "interrupted" || input.preservePendingPermissions) {
        // Shutdown / update / runtime interruption preserves unexpired permissions for up to 24h.
        interDraft.permissions = interDraft.permissions
          .filter((p) => !isPendingPermissionExpired(p, ts))
          .map((p) => ({
            ...p,
            expiresAt: resolvePermissionExpiresAt(p),
            persistenceState: "persisted" as const,
          }));
      } else {
        // Normal completion or error drops live permissions from this turn, but never
        // discards an earlier persisted permission still waiting for user confirmation.
        interDraft.permissions = interDraft.permissions.filter(
          (p) =>
            p.persistenceState === "persisted" &&
            p.createdAt < turnStartedAt &&
            !isPendingPermissionExpired(p, ts),
        );
      }
      // Preserve accepted URL elicitations until `elicitation/complete` arrives or the user dismisses them.
      interDraft.elicitations = interDraft.elicitations.filter(
        (e) => e.mode === "url" && e.status === "accepted",
      );

      const catRow = catDraft.byId[String(conversationId)];
      if (catRow) {
        catRow.running = false;
        catRow.awaitingInteraction =
          interDraft.permissions.length > 0 || interDraft.elicitations.length > 0;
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
        interDraft.permissions.length === 0 &&
        (input.status === "done" || interrupt) &&
        input.shouldStartNext?.()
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

  addPermission(
    conversationId: number,
    permission: PendingPermissionState,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    return addPendingPermission(this.session, conversationId, permission, ctx);
  }

  removePermission(
    conversationId: number,
    permissionId: string,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    return removePendingPermission(this.session, conversationId, permissionId, ctx);
  }

  markPermissionsPersisted(
    conversationId: number,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<number> {
    return markPendingPermissionsPersisted(this.session, conversationId, this.now(), ctx);
  }

  pruneExpiredPermissions(
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<Array<{ conversationId: number; permissionId: string }>> {
    return pruneExpiredPendingPermissions(this.session, this.now(), ctx);
  }

  addElicitation(
    conversationId: number,
    elicitation: PendingElicitationState,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    return addPendingElicitation(this.session, conversationId, elicitation, ctx);
  }

  updateElicitationStatus(
    conversationId: number,
    elicitationId: string,
    status: "pending" | "accepted",
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    return updatePendingElicitationStatus(this.session, conversationId, elicitationId, status, ctx);
  }

  removeElicitation(
    conversationId: number,
    elicitationId: string,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    return removePendingElicitation(this.session, conversationId, elicitationId, ctx);
  }

  clearInteractions(conversationId: number, ctx: Context = BACKGROUND_CONTEXT): Promise<void> {
    return clearPendingInteractions(this.session, conversationId, ctx);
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

  async snapshotAgentPrefs(ctx: Context = BACKGROUND_CONTEXT): Promise<AgentPrefsState> {
    const snap = await this.session.snapshot(AgentPrefsDoc, ctx);
    return snap ? (copyJson(snap) as AgentPrefsState) : { byAgent: {} };
  }

  async getAgentPref(
    agentId: string,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<AgentPreferenceRecord | null> {
    const id = agentId.trim();
    if (!id) return null;
    const snap = await this.session.snapshot(AgentPrefsDoc, ctx);
    const entry = snap?.byAgent[id];
    return entry ? (copyJson(entry) as AgentPreferenceRecord) : null;
  }

  async saveAgentPref(
    agentId: string,
    patch: AgentPreferencePatch,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<AgentPrefsState> {
    const id = agentId.trim();
    if (!id) return this.snapshotAgentPrefs(ctx);
    return this.session.commit(async (tx) => {
      const doc = await tx.doc(AgentPrefsDoc);
      const prev = doc.byAgent[id];
      const nextConfigValues: Record<string, string | boolean> = {
        ...(prev?.configValues ?? {}),
      };
      if (patch.configValues) {
        for (const [key, val] of Object.entries(patch.configValues)) {
          if (typeof val === "string" || typeof val === "boolean") {
            nextConfigValues[key] = val;
          }
        }
      }
      const nextModelVariant =
        patch.modelVariant !== undefined
          ? patch.modelVariant
            ? {
                family: patch.modelVariant.family,
                effort: patch.modelVariant.effort ?? null,
              }
            : null
          : (prev?.modelVariant ?? null);
      const nextModeId =
        patch.modeId !== undefined
          ? (patch.modeId?.trim() || null)
          : (prev?.modeId ?? null);
      const nextApprovalMode =
        patch.approvalMode !== undefined
          ? (patch.approvalMode ?? null)
          : (prev?.approvalMode ?? null);

      doc.byAgent[id] = {
        configValues: nextConfigValues,
        modelVariant: nextModelVariant,
        modeId: nextModeId,
        approvalMode: nextApprovalMode,
        updatedAt: this.now(),
      };
      return copyJson(doc) as AgentPrefsState;
    }, ctx);
  }

  // ── Transcript Window Reads (Fork-Aware) ──

  /**
   * Read an ordered ascending window of committed transcript entries for
   * `conversationId`, automatically inheriting ancestor entries across forks.
   */
  readEntriesWindow(
    conversationId: number,
    options: { limit?: number; beforeEntryId?: number } = {},
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<{
    entries: TranscriptEntryView[];
    hasEarlier: boolean;
    oldestEntryId: number | null;
  }> {
    return readKernelEntriesWindow(this.session, conversationId, options, ctx);
  }

  /**
   * Read privacy-safe numeric `af.turn` usage samples updated since `windowStartMs`.
   * Never extracts prompt text, assistant text, tool outputs, or file paths.
   * Deduplicates by monotonic entry ID so forked conversations never double-count ancestry.
   */
  readTurnUsageSamples(
    windowStartMs: number,
    options: { maxConversations?: number; maxEntriesPerConversation?: number } = {},
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<TurnUsageSample[]> {
    return readKernelTurnUsageSamples(this.session, windowStartMs, options, ctx);
  }

  searchConversations(
    query: string,
    options: { limit?: number; maxConversations?: number; maxEntriesPerConversation?: number } = {},
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<ConversationSearchHit[]> {
    return searchKernelConversations(this.session, query, options, ctx);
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

  observeAgentPrefs(
    observer: Observer<Readonly<AgentPrefsState>>,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<Observation<Readonly<AgentPrefsState>> | undefined> {
    return this.session.observeDoc(AgentPrefsDoc, observer, ctx);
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

  private startSpoolPruning(periodic: boolean): void {
    void this.spool.prune(this.now()).catch((err) => {
      console.warn("[DurableKernel] Tool output spool prune failed:", err);
    });
    if (!periodic || this.spoolPruneTimer) return;
    this.spoolPruneTimer = setInterval(() => {
      if (this.closed) return;
      void this.spool.prune(this.now()).catch((err) => {
        console.warn("[DurableKernel] Periodic tool output spool prune failed:", err);
      });
    }, SPOOL_PRUNE_INTERVAL_MS);
    this.spoolPruneTimer.unref?.();
  }

  async close(ctx: Context = BACKGROUND_CONTEXT): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.spoolPruneTimer) {
      clearInterval(this.spoolPruneTimer);
      this.spoolPruneTimer = null;
    }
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
