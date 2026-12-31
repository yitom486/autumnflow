import type { StateCreator } from "zustand";
import type { StudioState } from "./types";

/** Pure client-local modal visibility and transient submit/response busy flags. */
export interface UiSlice {
  busy: boolean;
  discovering: boolean;
  authOpen: boolean;
  settingsOpen: boolean;
  providersOpen: boolean;
  modelsOpen: boolean;
  secretsOpen: boolean;
  permissionRulesOpen: boolean;
  commandPaletteOpen: boolean;
  respondingId: string | null;
  setBusy: (v: boolean) => void;
  setDiscovering: (v: boolean) => void;
  setAuthOpen: (v: boolean) => void;
  setSettingsOpen: (v: boolean) => void;
  setProvidersOpen: (v: boolean) => void;
  setModelsOpen: (v: boolean) => void;
  setSecretsOpen: (v: boolean) => void;
  setPermissionRulesOpen: (v: boolean) => void;
  setCommandPaletteOpen: (v: boolean) => void;
  setRespondingId: (id: string | null) => void;
}

export const createUiSlice: StateCreator<StudioState, [], [], UiSlice> = (set) => ({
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
  setBusy: (v) => set({ busy: v }),
  setDiscovering: (v) => set({ discovering: v }),
  setAuthOpen: (v) => set({ authOpen: v }),
  setSettingsOpen: (v) => set({ settingsOpen: v }),
  setProvidersOpen: (v) => set({ providersOpen: v }),
  setModelsOpen: (v) => set({ modelsOpen: v }),
  setSecretsOpen: (v) => set({ secretsOpen: v }),
  setPermissionRulesOpen: (v) => set({ permissionRulesOpen: v }),
  setCommandPaletteOpen: (v) => set({ commandPaletteOpen: v }),
  setRespondingId: (id) => set({ respondingId: id }),
});
