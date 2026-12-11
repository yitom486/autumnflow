import { activeKey, sessionOf, useStudioStore, type SessionState } from "@/stores/useStudioStore";

const SESSION_FIELDS = new Set<keyof SessionState>(["draft", "attachments", "ui"]);

/**
 * Seed the slim client-local studio store in one call: store-level pointers go
 * to the store, per-conversation UI fields (`draft`, `attachments`, `ui`) go to
 * the active conversation's bucket after any pointer change in the same patch.
 */
export function setStudio(patch: Partial<SessionState> & Record<string, unknown>): void {
  const top: Record<string, unknown> = {};
  const session: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (SESSION_FIELDS.has(k as keyof SessionState)) session[k] = v;
    else top[k] = v;
  }
  useStudioStore.setState(top);
  if (Object.keys(session).length === 0) return;
  useStudioStore.setState((s) => ({
    sessions: { ...s.sessions, [activeKey(s)]: { ...sessionOf(s), ...session } },
  }));
}

/** The active conversation's client-local UI bucket. */
export const view = (): SessionState => sessionOf(useStudioStore.getState());
