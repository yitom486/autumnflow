import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import type {
  ConversationId,
  Session,
  SubmissionRecord,
  Tx,
} from "@earendil-works/pi-durable";
import {
  normalizeDurablePromptBlock,
  type DurableImage,
  type DurablePromptBlock,
  type InboxItemState,
} from "../../shared/durable-types";
import { ConversationCatalogDoc, InboxDoc, LiveTurnDoc } from "./documents";
import {
  asConversationId,
  asSubmissionId,
  dedupUserImages,
  type EnqueueSubmissionInput,
} from "./kernel-helpers";

export interface QueueUpdateChange {
  action: "pause" | "resume" | "move" | "edit" | "interrupt";
  submissionId?: number;
  position?: number;
  text?: string;
  previous?: string;
  blocks?: DurablePromptBlock[];
  images?: DurableImage[];
}

export async function queuePromptTx(
  tx: Tx,
  conversationId: ConversationId,
  input: EnqueueSubmissionInput & { requestId: string },
  now: () => number,
): Promise<{ submission: SubmissionRecord; item: InboxItemState }> {
  const submission = await tx.createSubmission({
    type: "input",
    status: "queued",
    conversationId,
    requestId: input.requestId,
  });
  const createdAt = now();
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

export async function enqueueSubmissionOp(
  session: Session,
  now: () => number,
  conversationId: number,
  input: EnqueueSubmissionInput,
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<{ duplicate: boolean; submission: SubmissionRecord; item: InboxItemState }> {
  const convId = asConversationId(conversationId);
  const requestId = input.requestId?.trim() || `req-${randomUUID()}`;
  return session.commit(async (tx) => {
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
            createdAt: now(),
          },
      };
    }

    const queued = await queuePromptTx(tx, convId, { ...input, requestId }, now);
    return { duplicate: false, ...queued };
  }, ctx);
}

export async function withdrawSubmissionOp(
  session: Session,
  conversationId: number,
  submissionId: number,
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<boolean> {
  const convId = asConversationId(conversationId);
  return session.commit(async (tx) => {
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
export async function prioritizeSubmissionOp(
  session: Session,
  conversationId: number,
  submissionId: number,
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<boolean> {
  const convId = asConversationId(conversationId);
  return session.commit(async (tx) => {
    const inboxDraft = await tx.doc(InboxDoc, convId);
    const idx = inboxDraft.items.findIndex((item) => item.submissionId === submissionId);
    if (idx <= 0 || inboxDraft.steeringId || inboxDraft.interruptFor) return false;
    const [item] = inboxDraft.items.splice(idx, 1);
    inboxDraft.items.unshift(item);
    return true;
  }, ctx);
}

export async function updateQueueOp(
  session: Session,
  conversationId: number,
  change: QueueUpdateChange,
): Promise<{ interruptFor: string | null } | null> {
  const id = asConversationId(conversationId);
  return session.commit(async (tx) => {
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
      if (change.previous !== undefined && item.text !== change.previous) return null;
      const text = (change.text ?? "").trim();
      if (change.blocks !== undefined) {
        const normalizedBlocks = change.blocks
          .map((block) => normalizeDurablePromptBlock(block))
          .filter((block): block is DurablePromptBlock => block !== null);
        if (!text && normalizedBlocks.length === 0) return null;
        const first = normalizedBlocks[0];
        const hasLeadingText = first?.type === "text" && first.text === text;
        const finalBlocks: DurablePromptBlock[] =
          text && !hasLeadingText
            ? [{ type: "text", text }, ...normalizedBlocks]
            : normalizedBlocks;
        item.blocks = finalBlocks;
        item.images = dedupUserImages(finalBlocks, change.images);
        item.text = text;
        item.displayText = text;
      } else {
        const attachmentBlocks = item.blocks.filter(
          (block, idx) => !(idx === 0 && block.type === "text" && block.text === item.text),
        );
        if (!text && attachmentBlocks.length === 0) return null;
        item.blocks = text
          ? [{ type: "text", text }, ...attachmentBlocks]
          : attachmentBlocks;
        item.text = text;
        item.displayText = text;
      }
    } else {
      const position = change.action === "interrupt" ? 0 : change.position;
      if (
        position === undefined ||
        !Number.isInteger(position) ||
        position < 0 ||
        position >= inbox.items.length
      ) {
        return null;
      }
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
export async function claimSteerOp(
  session: Session,
  conversationId: number,
  submissionId: number,
  turnId: string,
): Promise<InboxItemState | null> {
  const id = asConversationId(conversationId);
  return session.commit(async (tx) => {
    const live = await tx.doc(LiveTurnDoc, id);
    const inbox = await tx.doc(InboxDoc, id);
    const item = inbox.items.find((i) => i.submissionId === submissionId);
    if (!item || !live.active || live.turnId !== turnId || inbox.steeringId || inbox.interruptFor) {
      return null;
    }
    inbox.steeringId = submissionId;
    return copyJson(item) as InboxItemState;
  }, BACKGROUND_CONTEXT);
}

export async function finishSteerOp(
  session: Session,
  conversationId: number,
  submissionId: number,
  sent: boolean,
): Promise<boolean> {
  const id = asConversationId(conversationId);
  return session.commit(async (tx) => {
    const inbox = await tx.doc(InboxDoc, id);
    if (inbox.steeringId !== submissionId) return false;
    delete inbox.steeringId;
    const row = (await tx.doc(ConversationCatalogDoc)).byId[String(id)];
    if (sent) {
      inbox.items = inbox.items.filter((item) => item.submissionId !== submissionId);
      tx.settleSubmission(asSubmissionId(submissionId), {
        status: "unanswered",
        reason: "steered",
      });
      if (row) row.queuedCount = inbox.items.length;
    } else {
      inbox.paused = true;
    }
    return sent && !row?.running && row?.lastTurnStatus === "done";
  }, BACKGROUND_CONTEXT);
}

export async function popNextInboxItemOp(
  session: Session,
  conversationId: number,
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<InboxItemState | null> {
  const convId = asConversationId(conversationId);
  return session.commit(async (tx) => {
    const inboxDraft = await tx.doc(InboxDoc, convId);
    if (inboxDraft.steeringId || inboxDraft.paused || inboxDraft.interruptFor) return null;
    const next = inboxDraft.items.shift() ?? null;
    const catDraft = await tx.doc(ConversationCatalogDoc);
    const catRow = catDraft.byId[String(conversationId)];
    if (catRow) catRow.queuedCount = inboxDraft.items.length;
    return next ? (copyJson(next) as InboxItemState) : null;
  }, ctx);
}

export async function clearInboxOp(
  session: Session,
  conversationId: number,
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<number> {
  const convId = asConversationId(conversationId);
  return session.commit(async (tx) => {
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
