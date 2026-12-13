import type { StateCreator } from "zustand";
import type { Attachment } from "@/lib/universal-api";
import {
  activeKey,
  DRAFT_KEY,
  emptySession,
  patchSessionIn,
  sessionOf,
} from "./session-state";
import type { SessionKey, SessionState, SessionUi, StudioState } from "./types";

/**
 * Pure client-local view pointer (`activeConversationId`) and per-conversation
 * UI buckets (`draft`, `attachments`, `ui.open`, `ui.scroll`,
 * `ui.visibleMessageCount`).
 */
export interface SessionSlice {
  /** Durable SQLite conversationId currently open in the viewport (`null` = fresh draft). */
  activeConversationId: number | null;
  setActiveConversationId: (
    id: number | null,
    opts?: { agentId?: string; sessionId?: string | null },
  ) => void;
  /** 每个会话一格本地 UI 状态，键是 conversationId 字符串；未建会话的草稿视图用 `""`。 */
  sessions: Record<SessionKey, SessionState>;
  setDraft: (text: string, key?: SessionKey | null) => void;
  setAttachments: (a: Attachment[], key?: SessionKey | null) => void;
  /** 记下一张卡片/折叠区的展开状态。 */
  setUiOpen: (key: SessionKey, id: string, open: boolean) => void;
  /** 记下切走时的滚动位置。 */
  setScroll: (key: SessionKey, scroll: SessionUi["scroll"]) => void;
  setVisibleMessageCount: (key: SessionKey, count: number) => void;
  /** 清空指定会话（或当前会话）的本地 UI 槽位。 */
  clearSessionUi: (key?: SessionKey | null) => void;
}

export const createSessionSlice: StateCreator<StudioState, [], [], SessionSlice> = (set) => ({
  activeConversationId: null,
  setActiveConversationId: (id, opts) =>
    set((s) => {
      const key = id != null ? String(id) : DRAFT_KEY;
      const sessions = s.sessions[key] ? s.sessions : { ...s.sessions, [key]: emptySession() };
      return {
        activeConversationId: id,
        ...(opts?.agentId !== undefined ? { activeAgentId: opts.agentId } : {}),
        ...(opts?.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
        sessions,
      };
    }),
  sessions: {} as Record<SessionKey, SessionState>,
  setDraft: (text, key) =>
    set((s) => (sessionOf(s, key).draft === text ? s : patchSessionIn(s, key, { draft: text }))),
  setAttachments: (a, key) => set((s) => patchSessionIn(s, key, { attachments: a })),
  setUiOpen: (key, id, open) =>
    set((s) => patchSessionIn(s, key, (b) => ({ ui: { ...b.ui, open: { ...b.ui.open, [id]: open } } }))),
  setScroll: (key, scroll) =>
    set((s) => {
      // Never resurrect a session bucket that was just cleared/deleted when the
      // active conversation switches away and AssistantChatView flushes its old scroll.
      if (key !== activeKey(s) && !Object.prototype.hasOwnProperty.call(s.sessions, key)) {
        return s;
      }
      return patchSessionIn(s, key, (b) => ({ ui: { ...b.ui, scroll } }));
    }),
  setVisibleMessageCount: (key, count) =>
    set((s) => patchSessionIn(s, key, (b) => ({ ui: { ...b.ui, visibleMessageCount: count } }))),
  clearSessionUi: (key) =>
    set((s) => {
      const k = key ?? activeKey(s);
      if (!Object.prototype.hasOwnProperty.call(s.sessions, k)) return s;
      const sessions = { ...s.sessions };
      delete sessions[k];
      return { sessions };
    }),
});
