import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { EntryId, Session } from "@earendil-works/pi-durable";
import { HISTORY_PAGE_SIZE, type HistoryDirection } from "../../shared/contracts";
import type { TranscriptEntryView } from "../../shared/durable-types";
import { ConversationCatalogDoc } from "./documents";
import { AfTurnEntry, AfUserEntry, toTranscriptEntryView } from "./entries";
import { asConversationId, asEntryId, type TurnUsageSample } from "./kernel-helpers";

export interface ConversationSearchHit {
  conversationId: number;
  agentId: string;
  title: string | null;
  cwd: string | null;
  entryId: number | null;
  matchKind: "title" | "user" | "assistant" | "tool";
  snippet: string;
  timestampMs: number;
}

/**
 * Read an ordered ascending window of committed transcript entries for
 * `conversationId`, automatically inheriting ancestor entries across forks.
 */
export async function readKernelEntriesWindow(
  session: Session,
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

  return session.commit(async (tx) => {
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

/** Read adjacent entries in a single fork-aware transaction. IDs are global,
 * so never infer an offset from the distance between two IDs. */
export async function readHistoryPage(
  session: Session, conversationId: number, entryId: number, direction: HistoryDirection,
) {
  if (!Number.isSafeInteger(entryId) || entryId < 1) throw new Error("历史消息位置无效");
  const id = asConversationId(conversationId);
  const limit = direction === "around" ? HISTORY_PAGE_SIZE / 2 : HISTORY_PAGE_SIZE;
  return session.commit(async (tx) => {
    const older = direction === "after" || entryId === 1 ? [] : (await tx.scanEntries({
      conversationId: id, maxEntryId: asEntryId(entryId - 1), order: "descending",
    }, limit + 1)).items;
    const newer = direction === "before" ? [] : (await tx.scanEntries({
      conversationId: id, minEntryId: asEntryId(direction === "around" ? entryId : entryId + 1), order: "ascending",
    }, limit)).items;
    if (direction === "around" && Number(newer[0]?.id) !== entryId) {
      throw new Error("在当前会话中找不到上次阅读的消息");
    }
    // Nearest first so the wire budget always retains the requested bookmark.
    const nearest: TranscriptEntryView[] = [];
    for (let i = 0; i < limit; i++) {
      for (const record of [newer[i], older[i]]) {
        if (!record) continue;
        const view = toTranscriptEntryView(record);
        if (view) nearest.push(view);
      }
    }
    return { nearest, hasEarlier: direction === "after" || older.length > limit };
  }, BACKGROUND_CONTEXT);
}

/**
 * Read privacy-safe numeric `af.turn` usage samples updated since `windowStartMs`.
 * Never extracts prompt text, assistant text, tool outputs, or file paths.
 * Deduplicates by monotonic entry ID so forked conversations never double-count ancestry.
 */
export async function readKernelTurnUsageSamples(
  session: Session,
  windowStartMs: number,
  options: { maxConversations?: number; maxEntriesPerConversation?: number } = {},
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<TurnUsageSample[]> {
  const catalog = await session.snapshot(ConversationCatalogDoc, ctx);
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
  const samples: TurnUsageSample[] = [];

  await session.commit(async (tx) => {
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

function buildSearchSnippet(text: string, needleLower: string, maxLen = 140): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= maxLen) return flat;
  const idx = flat.toLowerCase().indexOf(needleLower);
  if (idx < 0) return `${flat.slice(0, maxLen)}…`;
  const start = Math.max(0, idx - Math.floor(maxLen * 0.35));
  const end = Math.min(flat.length, start + maxLen);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

/**
 * Fast bounded cross-conversation search across titles, user prompts, assistant
 * responses, and tool call titles in Durable SQLite.
 */
export async function searchKernelConversations(
  session: Session,
  rawQuery: string,
  options: { limit?: number; maxConversations?: number; maxEntriesPerConversation?: number } = {},
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<ConversationSearchHit[]> {
  const query = rawQuery.trim();
  if (!query) return [];
  const needle = query.toLowerCase();
  const limit = Math.max(1, Math.min(options.limit ?? 30, 100));
  const maxConversations = Math.max(1, Math.min(options.maxConversations ?? 150, 400));
  const maxEntriesPerConversation = Math.max(
    10,
    Math.min(options.maxEntriesPerConversation ?? 120, 400),
  );

  const catalog = await session.snapshot(ConversationCatalogDoc, ctx);
  if (!catalog) return [];

  const rows = Object.values(catalog.byId)
    .filter((row) => row.origin !== "subagent")
    .sort((a, b) => (b.lastMessageAt ?? b.updatedAt) - (a.lastMessageAt ?? a.updatedAt))
    .slice(0, maxConversations);

  const hits: ConversationSearchHit[] = [];

  await session.commit(async (tx) => {
    for (const row of rows) {
      if (hits.length >= limit) break;

      // 1. Check conversation title match first.
      if (row.title && row.title.toLowerCase().includes(needle)) {
        hits.push({
          conversationId: row.conversationId,
          agentId: row.agentId,
          title: row.title,
          cwd: row.cwd,
          entryId: null,
          matchKind: "title",
          snippet: buildSearchSnippet(row.title, needle),
          timestampMs: row.lastMessageAt ?? row.updatedAt,
        });
        continue;
      }

      // 2. Scan recent transcript entries for content or tool title matches.
      const convId = asConversationId(row.conversationId);
      const page = await tx.scanEntries(
        { conversationId: convId, order: "descending" },
        maxEntriesPerConversation,
      );

      for (const rec of page.items) {
        if (AfUserEntry.is(rec)) {
          if (
            rec.data.requestId?.startsWith("auto-resume-") ||
            rec.data.requestId?.startsWith("perm-resume-")
          ) {
            continue;
          }
          const body = rec.data.displayText || rec.data.text;
          if (body.toLowerCase().includes(needle)) {
            hits.push({
              conversationId: row.conversationId,
              agentId: row.agentId,
              title: row.title,
              cwd: row.cwd,
              entryId: Number(rec.id),
              matchKind: "user",
              snippet: buildSearchSnippet(body, needle),
              timestampMs: rec.data.createdAt,
            });
            break;
          }
        } else if (AfTurnEntry.is(rec)) {
          const reply = [rec.data.text, rec.data.progressText ?? ""].filter(Boolean).join("\n");
          if (reply.toLowerCase().includes(needle)) {
            hits.push({
              conversationId: row.conversationId,
              agentId: row.agentId,
              title: row.title,
              cwd: row.cwd,
              entryId: Number(rec.id),
              matchKind: "assistant",
              snippet: buildSearchSnippet(reply, needle),
              timestampMs: rec.data.completedAt || rec.data.startedAt,
            });
            break;
          }
          const matchedTool = rec.data.toolCalls.find((tc) =>
            `${tc.title} ${tc.name ?? ""}`.toLowerCase().includes(needle),
          );
          if (matchedTool) {
            hits.push({
              conversationId: row.conversationId,
              agentId: row.agentId,
              title: row.title,
              cwd: row.cwd,
              entryId: Number(rec.id),
              matchKind: "tool",
              snippet: buildSearchSnippet(matchedTool.title || matchedTool.name || "tool", needle),
              timestampMs: rec.data.completedAt || rec.data.startedAt,
            });
            break;
          }
        }
      }
    }
  }, ctx);

  return hits;
}
