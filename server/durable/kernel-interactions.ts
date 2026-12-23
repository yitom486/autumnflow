import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Session } from "@earendil-works/pi-durable";
import type {
  PendingElicitationState,
  PendingPermissionState,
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
  await session.commit(async (tx) => {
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
