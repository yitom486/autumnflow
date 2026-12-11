import type { SessionKey, SessionState, StudioState } from "./types";

/* Pure helpers over the per-conversation client UI buckets. */

/** 没有落盘会话的草稿视图（刚切到一个还没开会话的运行时/工作区）。 */
export const DRAFT_KEY: SessionKey = "";

export function emptySession(): SessionState {
  return {
    draft: "",
    attachments: [],
    ui: { open: {}, revealed: {}, scroll: null },
  };
}

/** 读不到的会话一律读这一份（固定引用，selector 不会因此每次都变）。 */
export const EMPTY_SESSION: SessionState = emptySession();

/** 当前在看的会话 UI 键（Durable conversationId 字符串，草稿态为 `""`）。 */
export const activeKey = (s: { activeConversationId?: number | null }): SessionKey =>
  s.activeConversationId != null ? String(s.activeConversationId) : DRAFT_KEY;

/** 某个会话的本地 UI 状态（默认当前在看的那个）。 */
export function sessionOf(
  s: { sessions: Record<SessionKey, SessionState>; activeConversationId?: number | null },
  key?: SessionKey | null,
): SessionState {
  return s.sessions[key ?? activeKey(s)] ?? EMPTY_SESSION;
}

export type SessionsSlice = Pick<StudioState, "sessions" | "activeConversationId">;

/** 改一个会话的本地 UI 槽位（不管它是不是当前在看的）。 */
export function patchSessionIn(
  s: SessionsSlice,
  key: SessionKey | null | undefined,
  patch: Partial<SessionState> | ((b: SessionState) => Partial<SessionState>),
): { sessions: Record<SessionKey, SessionState> } {
  const k = key ?? activeKey(s);
  const cur = s.sessions[k] ?? emptySession();
  const next = typeof patch === "function" ? patch(cur) : patch;
  return { sessions: { ...s.sessions, [k]: { ...cur, ...next } } };
}
