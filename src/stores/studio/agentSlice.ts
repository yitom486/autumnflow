import type { StateCreator } from "zustand";
import { DRAFT_KEY, emptySession } from "./session-state";
import { loadInitialActiveAgentId, persistActiveAgentId } from "./persistence";
import type { StudioState } from "./types";

/**
 * Pure client-local runtime pointer and transient connection UI flags.
 * Authoritative runtime status, models, configOptions, commands, and quota
 * are owned by Chord `StudioCatalog` / `AgentRuntime` / `ConversationView`.
 */
export interface AgentSlice {
  activeAgentId: string;
  connectingId: string | null;
  authOk: Record<string, boolean | null>;
  /** Mirror of the open conversation's `externalSessionId` for leaf widgets (e.g. terminal/media viewers). */
  sessionId: string | null;
  setActiveAgentId: (id: string) => void;
  setConnectingId: (id: string | null) => void;
  setAuthOk: (agentId: string, ok: boolean | null) => void;
  setSessionId: (id: string | null) => void;
}

export const createAgentSlice: StateCreator<StudioState, [], [], AgentSlice> = (set) => ({
  activeAgentId: loadInitialActiveAgentId(),
  connectingId: null,
  authOk: {},
  sessionId: null,
  setActiveAgentId: (id) => {
    persistActiveAgentId(id);
    set((s) =>
      s.activeAgentId === id
        ? { activeAgentId: id }
        : {
            activeAgentId: id,
            // Agent switch is a hard isolation boundary for the draft view;
            // persisted conversations stay untouched in their own buckets.
            sessionId: null,
            activeConversationId: null,
            sessions: { ...s.sessions, [DRAFT_KEY]: emptySession() },
            busy: false,
          },
    );
  },
  setConnectingId: (id) => set({ connectingId: id }),
  setAuthOk: (agentId, ok) => set((s) => ({ authOk: { ...s.authOk, [agentId]: ok } })),
  setSessionId: (id) => set({ sessionId: id }),
});
