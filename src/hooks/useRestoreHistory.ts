import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HISTORY_PAGE_SIZE, type HistoryDirection, type TranscriptWindowDto } from "../../shared/contracts";
import type { LiveTurnState } from "../../shared/durable-types";
import type { Message } from "@/lib/message-types";
import { projectTranscriptAndLiveToMessages } from "@/lib/durable-view-adapter";
import { reportError } from "@/lib/error-bus";
import { activeKey, sessionOf, useActiveSession, useStudioStore } from "@/stores/useStudioStore";

const EMPTY_MESSAGES: Message[] = [];
const MAX_PAGES = 3;
type ReadHistory = (id: number, direction: HistoryDirection) => Promise<TranscriptWindowDto>;

/** Keep a bounded reading window separate from the continuously subscribed tail. */
export function useRestoreHistory(
  messages: Message[], ready: boolean, tail: TranscriptWindowDto | undefined,
  live: LiveTurnState | undefined, readHistory: ReadHistory,
) {
  const key = useStudioStore(activeKey);
  const anchor = useActiveSession((session) => session.ui.scroll?.anchor);
  const [historyWindow, setWindow] = useState<{ owner: ReadHistory; pages: TranscriptWindowDto[] }>();
  const pages = historyWindow?.owner === readHistory ? historyWindow.pages : undefined;
  const [loading, setLoading] = useState<HistoryDirection>();
  const [settled, setSettled] = useState<typeof anchor>();
  const pending = useRef<AbortController | null>(null);
  const restoring = ready && anchor?.entryId != null && tail?.hasEarlier && tail.oldestEntryId != null &&
    tail.oldestEntryId > anchor.entryId && settled !== anchor && !pages;

  const jumpToLatest = useCallback(() => {
    const state = useStudioStore.getState();
    if (activeKey(state) !== key) return;
    pending.current?.abort();
    pending.current = null;
    setWindow(undefined);
    setLoading(undefined);
    state.setVisibleMessageCount(key, HISTORY_PAGE_SIZE);
    useStudioStore.getState().setScroll(key, null);
  }, [key]);

  useEffect(() => {
    setLoading(undefined);
    setWindow(undefined);
    setSettled(undefined);
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [key, readHistory]);

  const request = useCallback(async (id: number, direction: HistoryDirection, current: TranscriptWindowDto[]) => {
    if (pending.current || activeKey(useStudioStore.getState()) !== key) return;
    const token = new AbortController();
    pending.current = token;
    setLoading(direction);
    const isCurrent = () => !token.signal.aborted && activeKey(useStudioStore.getState()) === key &&
      (direction !== "around" || sessionOf(useStudioStore.getState()).ui.scroll?.anchor === anchor);
    try {
      const page = await readHistory(id, direction);
      if (!isCurrent()) return;
      if (!page.entries.length) throw new Error("未能读取目标历史页，请重试。");
      const next = direction === "around" ? [page]
        : direction === "before" ? [page, ...current].slice(0, MAX_PAGES)
        : [...current, page].slice(-MAX_PAGES);
      setWindow({ owner: readHistory, pages: next });
      setSettled(anchor);
    } catch (err) {
      if (!isCurrent()) return;
      if (direction === "around") jumpToLatest();
      reportError(direction === "around" ? "恢复历史阅读位置" : "加载历史消息", err);
    } finally {
      if (pending.current === token) {
        pending.current = null;
        setLoading(undefined);
      }
    }
  }, [readHistory, key, anchor, jumpToLatest]);

  useEffect(() => {
    if (restoring && anchor?.entryId != null) void request(anchor.entryId, "around", []);
    else if (ready && tail && anchor) setSettled(anchor);
  }, [restoring, anchor, ready, tail, request]);

  // Only join the two ranges when they share an entry. Never present a gap as a continuous thread.
  const reading = useMemo(() => {
    if (!pages || !tail) return;
    const entries = pages.flatMap((p) => p.entries);
    const last = entries.at(-1)!.id;
    const overlap = tail.entries.findIndex((entry) => entry.id === last);
    if (overlap >= 0) entries.push(...tail.entries.slice(overlap + 1));
    return { entries, hasEarlier: pages[0].hasEarlier, oldestEntryId: entries[0].id, joined: overlap >= 0 };
  }, [pages, tail]);
  // Streaming tokens in the separate tail must not re-project a detached history page.
  const readingLive = reading?.joined ? live : undefined;
  const readingMessages = useMemo(() => reading && projectTranscriptAndLiveToMessages(reading, readingLive),
    [reading, readingLive]);
  const threadMessages = !ready ? EMPTY_MESSAGES : restoring ? messages.slice(-HISTORY_PAGE_SIZE) : readingMessages ?? messages;
  const older = reading ?? tail;
  const hasNewer = !!reading && !reading.joined;
  return {
    threadMessages, hasNewer, browsing: !!reading, loading,
    keepLatest: restoring ? jumpToLatest : undefined,
    jumpToLatest,
    hasEarlier: ready && !restoring && !!older?.hasEarlier,
    loadEarlier: async () => {
      if (older?.oldestEntryId != null) await request(older.oldestEntryId, "before", pages ?? [older]);
    },
    loadNewer: async () => {
      if (pages && hasNewer) await request(pages.at(-1)!.entries.at(-1)!.id, "after", pages);
    },
  };
}
