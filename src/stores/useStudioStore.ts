import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { createAgentSlice } from "./studio/agentSlice";
import { createPrefsSlice } from "./studio/prefsSlice";
import { createSessionSlice } from "./studio/sessionSlice";
import { createUiSlice } from "./studio/uiSlice";
import { createWorkspaceSlice } from "./studio/workspaceSlice";
import { sessionOf } from "./studio/session-state";
import type { SessionState, StudioState } from "./studio/types";

export type {
  AgentPrefs,
  ModeState,
  QueuedPrompt,
  QuotaState,
  RecentWorkspace,
  SessionInfo,
  SessionKey,
  SessionState,
  SessionTerminal,
  SessionUi,
  StudioState,
  UsageState,
} from "./studio/types";
export { activeKey, EMPTY_SESSION, sessionOf } from "./studio/session-state";
export {
  getWorkspaceEnv,
  getWorkspaceStorageKey,
  isAppInstallPath,
  isLocalMode,
  isPosixEnvironment,
  setGatewayPlatform,
  WINDOW_WORKSPACE_KEY,
} from "./studio/workspace-env";

/**
 * Slim client-only studio store assembled from focused UI slices (see ./studio).
 * All server-authoritative state (transcript, live turn, inbox, interactions,
 * runtime status, models, configOptions, commands, quota) lives in Durable
 * SQLite + Chord and is read via `src/hooks/useChordStudio.ts`.
 */
export const useStudioStore = create<StudioState>()((set, get, api) => ({
  ...createAgentSlice(set, get, api),
  ...createSessionSlice(set, get, api),
  ...createWorkspaceSlice(set, get, api),
  ...createPrefsSlice(set, get, api),
  ...createUiSlice(set, get, api),
  resetStudio: () => {
    set({
      activeAgentId: "codex",
      connectingId: null,
      authOk: {},
      sessionId: null,
      activeConversationId: null,
      navigation: get().navigation + 1,
      sessions: {},
      busy: false,
      discovering: false,
      authOpen: false,
      settingsOpen: false,
      providersOpen: false,
      modelsOpen: false,
      secretsOpen: false,
      permissionRulesOpen: false,
      commandPaletteOpen: false,
      respondingId: null,
      gitChangesOpen: false,
      gitDiffFile: null,
      gitCwd: null,
    });
  },
}));

/**
 * Shallow-selected view of client-local studio UI state.
 * Per .agents/rules/state_management.md: subscribe with selectors, never the
 * whole store; server state comes from Chord hooks.
 */
const STUDIO_SHALLOW_SELECTOR = (s: StudioState) => {
  const view = sessionOf(s);
  return {
    // active runtime & view pointers
    activeAgentId: s.activeAgentId,
    connectingId: s.connectingId,
    authOk: s.authOk,
    activeConversationId: s.activeConversationId,
    sessionId: s.sessionId,
    // per-conversation client-local composer state
    attachments: view.attachments,
    // local transient flags & modals
    busy: s.busy,
    discovering: s.discovering,
    authOpen: s.authOpen,
    settingsOpen: s.settingsOpen,
    providersOpen: s.providersOpen,
    modelsOpen: s.modelsOpen,
    secretsOpen: s.secretsOpen,
    permissionRulesOpen: s.permissionRulesOpen,
    commandPaletteOpen: s.commandPaletteOpen,
    respondingId: s.respondingId,
    // workspace & desktop drawers
    currentWorkspace: s.currentWorkspace,
    recentWorkspaces: s.recentWorkspaces,
    terminalOpen: view.terminal?.open ?? false,
    gitChangesOpen: s.gitChangesOpen,
    gitDiffFile: s.gitDiffFile,
    agentPrefs: s.agentPrefs,
    // stable action refs
    setActiveConversationId: s.setActiveConversationId,
    setWorkspace: s.setWorkspace,
    setTerminalOpen: s.setTerminalOpen,
    setGitChangesOpen: s.setGitChangesOpen,
    setAuthOpen: s.setAuthOpen,
    setSettingsOpen: s.setSettingsOpen,
    setProvidersOpen: s.setProvidersOpen,
    setModelsOpen: s.setModelsOpen,
    setSecretsOpen: s.setSecretsOpen,
    setPermissionRulesOpen: s.setPermissionRulesOpen,
    setCommandPaletteOpen: s.setCommandPaletteOpen,
    setAttachments: s.setAttachments,
  };
};

export type StudioShallow = ReturnType<typeof STUDIO_SHALLOW_SELECTOR>;

/** Subscribe to client-local studio UI state with shallow comparison. */
export function useStudioShallow(): StudioShallow {
  return useStudioStore(useShallow(STUDIO_SHALLOW_SELECTOR));
}

/** Read one field from the active conversation's client-local UI bucket. */
export function useActiveSession<T>(select: (b: SessionState) => T): T {
  return useStudioStore((s) => select(sessionOf(s)));
}

if (typeof window !== "undefined") {
  (window as Window & { __studioStore?: typeof useStudioStore }).__studioStore = useStudioStore;
}
