import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Session } from "@earendil-works/pi-durable";
import {
  isPendingPermissionExpired,
  resolvePermissionExpiresAt,
  type PendingElicitationState,
  type PendingPermissionState,
} from "../../shared/durable-types";
import { ConversationCatalogDoc, LiveTurnDoc, PendingInteractionsDoc } from "./documents";
import { asConversationId } from "./kernel-helpers";

export async function addPendingPermission(
  session: Session,
  conversationId: number,
  permission: PendingPermissionState,
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<void> {
  const convId = asConversationId(conversationId);
  const normalized: PendingPermissionState = {
    ...permission,
    expiresAt: resolvePermissionExpiresAt(permission),
    persistenceState: permission.persistenceState ?? "live",
  };
  await session.commit(async (tx) => {
    const inter = await tx.doc(PendingInteractionsDoc, convId);
    if (!inter.permissions.some((p) => p.permissionId === normalized.permissionId)) {
      inter.permissions.push(normalized);
    }
    const live = await tx.doc(LiveTurnDoc, convId);
    if (live.active) {
      live.status = "awaiting_interaction";
      live.statusHint = normalized.kind === "question" ? "等待用户回答问题…" : "等待用户确认授权…";
    }
    const cat = await tx.doc(ConversationCatalogDoc);
    const row = cat.byId[String(conversationId)];
    if (row) row.awaitingInteraction = true;
  }, ctx);
}

export async function markPendingPermissionsPersisted(
  session: Session,
  conversationId: number,
  nowMs: number,
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<number> {
  const convId = asConversationId(conversationId);
  return session.commit(async (tx) => {
    const inter = await tx.doc(PendingInteractionsDoc, convId);
    const surviving: PendingPermissionState[] = [];
    for (const perm of inter.permissions) {
      if (isPendingPermissionExpired(perm, nowMs)) continue;
      surviving.push({
        ...perm,
        expiresAt: resolvePermissionExpiresAt(perm),
        persistenceState: "persisted",
      });
    }
    inter.permissions = surviving;
    const hasAny = inter.permissions.length > 0 || inter.elicitations.length > 0;
    const cat = await tx.doc(ConversationCatalogDoc);
    const row = cat.byId[String(conversationId)];
    if (row) row.awaitingInteraction = hasAny;
    return surviving.length;
  }, ctx);
}

export async function pruneExpiredPendingPermissions(
  session: Session,
  nowMs: number,
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<Array<{ conversationId: number; permissionId: string }>> {
  const catalog = await session.snapshot(ConversationCatalogDoc, ctx);
  if (!catalog) return [];
  const pruned: Array<{ conversationId: number; permissionId: string }> = [];

  for (const row of Object.values(catalog.byId)) {
    const convId = asConversationId(row.conversationId);
    const inter = await session.snapshot(PendingInteractionsDoc, convId, ctx);
    if (!inter || inter.permissions.length === 0) continue;
    const hasExpired = inter.permissions.some((p) => isPendingPermissionExpired(p, nowMs));
    if (!hasExpired) continue;

    await session.commit(async (tx) => {
      const draft = await tx.doc(PendingInteractionsDoc, convId);
      const remaining: PendingPermissionState[] = [];
      for (const perm of draft.permissions) {
        if (isPendingPermissionExpired(perm, nowMs)) {
          pruned.push({ conversationId: row.conversationId, permissionId: perm.permissionId });
        } else {
          remaining.push(perm);
        }
      }
      draft.permissions = remaining;
      const hasAny = draft.permissions.length > 0 || draft.elicitations.length > 0;
      const live = await tx.doc(LiveTurnDoc, convId);
      if (live.active && !hasAny && live.status === "awaiting_interaction") {
        live.status = "running";
        live.statusHint = null;
      }
      const cat = await tx.doc(ConversationCatalogDoc);
      const catRow = cat.byId[String(row.conversationId)];
      if (catRow) catRow.awaitingInteraction = hasAny;
    }, ctx);
  }

  return pruned;
}

export async function removePendingPermission(
  session: Session,
  conversationId: number,
  permissionId: string,
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<void> {
  const convId = asConversationId(conversationId);
  await session.commit(async (tx) => {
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

export async function addPendingElicitation(
  session: Session,
  conversationId: number,
  elicitation: PendingElicitationState,
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<void> {
  const convId = asConversationId(conversationId);
  await session.commit(async (tx) => {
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

export async function updatePendingElicitationStatus(
  session: Session,
  conversationId: number,
  elicitationId: string,
  status: "pending" | "accepted",
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<void> {
  const convId = asConversationId(conversationId);
  await session.commit(async (tx) => {
    const inter = await tx.doc(PendingInteractionsDoc, convId);
    const target = inter.elicitations.find((e) => e.elicitationId === elicitationId);
    if (target) target.status = status;
  }, ctx);
}

export async function removePendingElicitation(
  session: Session,
  conversationId: number,
  elicitationId: string,
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<void> {
  const convId = asConversationId(conversationId);
  await session.commit(async (tx) => {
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

export async function clearPendingInteractions(
  session: Session,
  conversationId: number,
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<void> {
  const convId = asConversationId(conversationId);
  await session.commit(async (tx) => {
    const inter = await tx.doc(PendingInteractionsDoc, convId);
    inter.permissions = [];
    inter.elicitations = [];
    const cat = await tx.doc(ConversationCatalogDoc);
    const row = cat.byId[String(conversationId)];
    if (row) row.awaitingInteraction = false;
  }, ctx);
}
