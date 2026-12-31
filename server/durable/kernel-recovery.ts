import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Session } from "@earendil-works/pi-durable";
import {
  emptyLiveTurnState,
  isPendingPermissionExpired,
  mergeDurableUsage,
  resolvePermissionExpiresAt,
  type ConversationMetaState,
  type TranscriptEntryView,
  type TurnEntryData,
} from "../../shared/durable-types";
import {
  BackgroundTasksDoc,
  ConversationCatalogDoc,
  ConversationMetaDoc,
  InboxDoc,
  LiveTurnDoc,
  PendingInteractionsDoc,
} from "./documents";
import { AfSystemEntry, AfTurnEntry } from "./entries";
import {
  EMPTY_ORPHAN_GRACE_MS,
  asConversationId,
  asSubmissionId,
  finalizeSettledPlan,
  finalizeSettledToolCalls,
  toolCallCwd,
  type OrphanConversationRepairReport,
  type RestartRecoveryReport,
} from "./kernel-helpers";

/**
 * Reconcile interrupted work after a host restart or crash.
 *
 * Any conversation whose `LiveTurnDoc.active` is still true gets its already
 * committed partial text/thought/tool calls sealed into an immutable
 * `af.turn (status: "interrupted")` entry, stale interaction requests cleared,
 * and queued prompts in `InboxDoc` preserved.
 */
export async function recoverKernelAfterRestart(
  session: Session,
  now: () => number,
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<RestartRecoveryReport> {
  const recoveredConversations: number[] = [];
  const recoveredBackgroundTaskConversations: number[] = [];
  const preservedPermissionConversations: number[] = [];
  let preservedInboxItems = 0;

  const catalog = await session.snapshot(ConversationCatalogDoc, ctx);
  if (!catalog) {
    return {
      recoveredConversations,
      preservedInboxItems,
      recoveredBackgroundTaskConversations,
      preservedPermissionConversations,
    };
  }

  const checkNow = now();
  for (const row of Object.values(catalog.byId)) {
    const convId = asConversationId(row.conversationId);
    const live = await session.snapshot(LiveTurnDoc, convId, ctx);
    const inbox = await session.snapshot(InboxDoc, convId, ctx);
    const interactions = await session.snapshot(PendingInteractionsDoc, convId, ctx);
    const bgTasks = await session.snapshot(BackgroundTasksDoc, convId, ctx);
    preservedInboxItems += inbox?.items.length ?? 0;

    const existingPermissions = interactions?.permissions ?? [];
    const unexpiredPermissions = existingPermissions.filter(
      (p) => !isPendingPermissionExpired(p, checkNow),
    );
    const hasUnexpiredPermissions = unexpiredPermissions.length > 0;
    const needsLiveRecovery = Boolean(live?.active);
    const needsPermissionReconcile =
      existingPermissions.length !== unexpiredPermissions.length ||
      unexpiredPermissions.some(
        (p) => p.persistenceState !== "persisted" || typeof p.expiresAt !== "number",
      );
    const needsElicitationClear = (interactions?.elicitations.length ?? 0) > 0;
    const needsBgRecovery = Boolean(
      bgTasks?.items.some((item) => item.status === "running"),
    );
    const needsCatalogFix = row.running || row.awaitingInteraction !== hasUnexpiredPermissions;

    if (
      !needsLiveRecovery &&
      !needsPermissionReconcile &&
      !needsElicitationClear &&
      !needsBgRecovery &&
      !needsCatalogFix
    ) {
      if (hasUnexpiredPermissions) {
        preservedPermissionConversations.push(row.conversationId);
      }
      continue;
    }

    await session.commit(async (tx) => {
      const ts = now();
      const liveDraft = await tx.doc(LiveTurnDoc, convId);
      const interDraft = await tx.doc(PendingInteractionsDoc, convId);
      const bgDraft = await tx.doc(BackgroundTasksDoc, convId);
      const metaDraft = await tx.doc(ConversationMetaDoc, convId);
      const inboxDraft = await tx.doc(InboxDoc, convId);
      const catDraft = await tx.doc(ConversationCatalogDoc);

      const survivingPermissions = interDraft.permissions
        .filter((p) => !isPendingPermissionExpired(p, ts))
        .map((p) => ({
          ...p,
          expiresAt: resolvePermissionExpiresAt(p),
          persistenceState: "persisted" as const,
        }));
      interDraft.permissions = survivingPermissions;
      interDraft.elicitations = [];
      if (survivingPermissions.length > 0) {
        preservedPermissionConversations.push(row.conversationId);
      }

      delete inboxDraft.interruptFor;
      if (liveDraft.active && liveDraft.turnId) {
        const turnData: TurnEntryData = {
          turnId: liveDraft.turnId,
          externalTurnId: liveDraft.externalTurnId,
          userEntryId: liveDraft.userEntryId,
          status: "interrupted",
          stopReason: "interrupted",
          errorMessage:
            survivingPermissions.length > 0
              ? "宿主进程重启或更新，本轮中断；待确认的权限请求已保留（最长 24 小时），确认后将自动继续执行。"
              : "宿主进程在本轮完成前异常退出；已保留中断前的全部进度，重启后将自动接续或可手动「继续执行」。",
          errorKind: "interrupted",
          errorNextAction: "retry",
          text: liveDraft.text,
          progressText: liveDraft.progressText || null,
          focusSummary: liveDraft.focusSummary ?? null,
          thought: liveDraft.thought || null,
          thoughtTiming: liveDraft.thoughtTiming
            ? {
                startedAt: liveDraft.thoughtTiming.startedAt,
                completedAt: liveDraft.thoughtTiming.completedAt ?? ts,
              }
            : null,
          toolCalls: finalizeSettledToolCalls(liveDraft.toolCalls, "interrupted", ts),
          plan: finalizeSettledPlan(liveDraft.plan, "interrupted"),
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

      const key = String(row.conversationId);
      if (catDraft.byId[key]) {
        catDraft.byId[key].running = false;
        catDraft.byId[key].awaitingInteraction = survivingPermissions.length > 0;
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
    preservedPermissionConversations,
  };
}

export interface OrphanRepairDeps {
  readonly session: Session;
  readonly now: () => number;
  readEntriesWindow(
    conversationId: number,
    options: { limit?: number; beforeEntryId?: number },
    ctx: Context,
  ): Promise<{ entries: TranscriptEntryView[]; hasEarlier: boolean; oldestEntryId: number | null }>;
  updateMeta(
    conversationId: number,
    updater: (meta: ConversationMetaState) => void,
    ctx: Context,
  ): Promise<ConversationMetaState>;
  deleteConversation(conversationId: number, ctx: Context): Promise<void>;
}

/**
 * Repair conversations that predate workspace tracking.
 *
 * A conversation without `cwd` used to be rendered under whichever project
 * happened to be open, so bootstrap leftovers followed every new project.
 * Adopt a workspace when the transcript names exactly one, and prune empty
 * untitled placeholders that never received a message.
 */
export async function repairOrphanKernelConversations(
  deps: OrphanRepairDeps,
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<OrphanConversationRepairReport> {
  const report: OrphanConversationRepairReport = {
    adoptedConversations: [],
    prunedConversations: [],
  };
  const catalog = await deps.session.snapshot(ConversationCatalogDoc, ctx);
  if (!catalog) return report;
  const now = deps.now();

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
      if (
        row.origin === "created" &&
        !row.title &&
        row.hasMessages !== true &&
        now - row.updatedAt >= 30_000
      ) {
        const { entries } = await deps.readEntriesWindow(row.conversationId, { limit: 1 }, ctx);
        if (entries.length === 0) {
          await deps.deleteConversation(row.conversationId, ctx);
          report.prunedConversations.push(row.conversationId);
        }
      }
      continue;
    }

    const { entries } = await deps.readEntriesWindow(row.conversationId, { limit: 500 }, ctx);

    if (entries.length === 0) {
      if (!row.title && now - row.updatedAt >= EMPTY_ORPHAN_GRACE_MS) {
        await deps.deleteConversation(row.conversationId, ctx);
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
    await deps.updateMeta(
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
