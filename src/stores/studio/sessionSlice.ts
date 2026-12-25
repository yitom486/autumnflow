import type { StateCreator } from "zustand";
import type { Attachment } from "@/lib/universal-api";
import { terminalContext } from "../../../shared/terminal-context";
import { activeKey, DRAFT_KEY, emptySession, patchSessionIn, sessionOf } from "./session-state";
import type { SessionKey, SessionState, SessionTerminal, SessionUi, StudioState } from "./types";

/**
 * Pure client-local view pointer (`activeConversationId`) and per-conversation
 * UI buckets (`draft`, `attachments`, `ui.open`, `ui.scroll`,
 * `ui.visibleMessageCount`).
 */
export interface SessionSlice {
  /** Durable SQLite conversationId currently open in the viewport (`null` = fresh draft). */
  activeConversationId: number | null;
  /** Distinguish successive new-session clicks even while both views have a null id. */
  navigation: number;
  setActiveConversationId: (
    id: number | null,
    opts?: {
      agentId?: string;
      sessionId?: string | null;
      newDraft?: boolean;
      createdFrom?: Pick<
        StudioState,
        "navigation" | "currentWorkspace" | "activeAgentId" | "activeConversationId" | "sessions"
      >;
    },
  ) => void;
  /** 每个会话一格本地 UI 状态，键是 conversationId 字符串；未建会话的草稿视图用 `""`。 */
  sessions: Record<SessionKey, SessionState>;
  setTerminalOpen: (open?: boolean, request?: SessionTerminal["request"]) => void;
  updateTerminal: (
    id: number,
    patch: Partial<Pick<SessionTerminal, "height" | "floating" | "request" | "open">>,
  ) => void;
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

let nextTerminalId = 0;

export const createSessionSlice: StateCreator<StudioState, [], [], SessionSlice> = (set) => ({
  activeConversationId: null,
  navigation: 0,
  setActiveConversationId: (id, opts) =>
    set((s) => {
      const key = id != null ? String(id) : DRAFT_KEY;
      let sessions = s.sessions[key] ? s.sessions : { ...s.sessions, [key]: emptySession() };
      const origin = opts?.createdFrom;
      const draft = sessions[DRAFT_KEY];
      if (opts?.newDraft && draft) {
        const attachments = draft.attachments.filter((a) => !terminalContext(a.block));
        sessions = { ...sessions, [DRAFT_KEY]: { ...draft, attachments, terminal: undefined } };
      }
      // A conversation may finish opening after the user has already moved on.
      // Transfer its own shell, never the new draft's, and do not steal focus.
      if (id != null && origin?.activeConversationId === null) {
        const stillHere =
          s.navigation === origin.navigation &&
          s.currentWorkspace === origin.currentWorkspace &&
          s.activeAgentId === origin.activeAgentId;
        const source = stillHere ? draft?.terminal : sessionOf(origin).terminal;
        if (source && !sessions[key].terminal) {
          const terminal = draft?.terminal?.id === source.id ? draft.terminal : source;
          sessions = {
            ...sessions,
            ...(terminal === draft?.terminal ? { [DRAFT_KEY]: { ...draft, terminal: undefined } } : {}),
            [key]: {
              ...sessions[key],
              terminal: {
                ...terminal,
                storageKey: key,
                restoreFrom: source.storageKey,
                lastActiveAt: Date.now(),
              },
            },
          };
        }
        if (!stillHere) return { sessions };
      } else if (sessions[key]?.terminal) {
        sessions = {
          ...sessions,
          [key]: {
            ...sessions[key],
            terminal: { ...sessions[key].terminal, lastActiveAt: Date.now() },
          },
        };
      }
      return {
        navigation: s.navigation + 1,
        activeConversationId: id,
        ...(opts?.agentId !== undefined ? { activeAgentId: opts.agentId } : {}),
        ...(opts?.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
        sessions,
      };
    }),
  sessions: {} as Record<SessionKey, SessionState>,
  setTerminalOpen: (open, request) =>
    set((s) => {
      const current = sessionOf(s).terminal;
      if (!current && open === false) return s;
      const terminal = current ?? {
        id: ++nextTerminalId,
        storageKey: activeKey(s) || JSON.stringify(["draft", s.activeAgentId, s.currentWorkspace, s.navigation]),
        floating: false,
      };
      return patchSessionIn(s, null, {
        terminal: {
          ...terminal,
          open: open ?? !current?.open,
          lastActiveAt: Date.now(),
          request,
        },
      });
    }),
  updateTerminal: (id, patch) =>
    set((s) => {
      const terminal = sessionOf(s).terminal;
      return terminal?.id === id
        ? patchSessionIn(s, null, { terminal: { ...terminal, ...patch, lastActiveAt: Date.now() } })
        : s;
    }),
  setDraft: (text, key) => set((s) => (sessionOf(s, key).draft === text ? s : patchSessionIn(s, key, { draft: text }))),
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
