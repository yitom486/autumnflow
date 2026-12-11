import type { StateCreator } from "zustand";
import { toEnvironmentNativeCwd } from "@/lib/threads";
import { DRAFT_KEY, emptySession } from "./session-state";
import {
  getWorkspaceEnv,
  getWorkspaceStorageKey,
  isAppInstallPath,
  isLocalMode,
  isPosixEnvironment,
  loadInitialWorkspaces,
  WINDOW_WORKSPACE_KEY,
} from "./workspace-env";
import type { RecentWorkspace, StudioState } from "./types";

const initialWorkspaces = loadInitialWorkspaces();

/** The window's local workspace pointer, recents list, and terminal / git drawer controls. */
export interface WorkspaceSlice {
  currentWorkspace: string | null;
  recentWorkspaces: RecentWorkspace[];
  terminalOpen: boolean;
  /** 聊天卡片“在终端中打开”预填的命令：只填行、不执行，由抽屉消费后清零。 */
  terminalPrefill: string | null;
  /** 同卡片携带的工具执行 cwd（可空：空即回落工作区）；抽屉消费后清零。 */
  terminalCwd: string | null;
  gitChangesOpen: boolean;
  gitDiffFile: string | null;
  setWorkspace: (path: string, name?: string) => void;
  setTerminalOpen: (v: boolean) => void;
  setTerminalPrefill: (cmd: string | null) => void;
  setTerminalCwd: (cwd: string | null) => void;
  setGitChangesOpen: (v: boolean, file?: string | null) => void;
}

export const createWorkspaceSlice: StateCreator<StudioState, [], [], WorkspaceSlice> = (set) => ({
  currentWorkspace: initialWorkspaces.current,
  recentWorkspaces: initialWorkspaces.recents,
  terminalOpen: false,
  terminalPrefill: null,
  terminalCwd: null,
  gitChangesOpen: false,
  gitDiffFile: null,
  setWorkspace: (targetPath, optName) =>
    set((s) => {
      if (typeof targetPath !== "string" || !targetPath.trim()) {
        console.warn("[Studio] setWorkspace 收到非路径值，已忽略:", targetPath);
        return {};
      }
      const isPosix = isPosixEnvironment();
      const env = getWorkspaceEnv();
      const isCrossOsBridge =
        env.startsWith("wsl_") ||
        env.startsWith("remote_") ||
        /^(?:\\\\|\/\/)wsl(?:\$|\.localhost)/i.test(targetPath.trim());
      const cleanPath = toEnvironmentNativeCwd(targetPath, isCrossOsBridge);

      if (isCrossOsBridge && /^[a-zA-Z]:/.test(cleanPath)) {
        console.warn("[Studio] POSIX 桥接环境忽略 Windows 盘符路径:", cleanPath);
        return {};
      }
      if (!isPosix && cleanPath.startsWith("/") && !/^[a-zA-Z]:/.test(cleanPath)) {
        console.warn("[Studio] Windows 环境忽略纯 POSIX 路径:", cleanPath);
        return {};
      }
      if (isAppInstallPath(cleanPath)) {
        console.warn("[Studio] 忽略应用安装目录作为工作区:", cleanPath);
        return {};
      }

      const name = optName || cleanPath.split(/[/\\]/).filter(Boolean).pop() || cleanPath;
      const prevRecents = Array.isArray(s.recentWorkspaces) ? s.recentWorkspaces : [];
      const filtered = prevRecents.filter((r) => r.path !== cleanPath);
      const nextRecents = [{ path: cleanPath, name, lastOpened: Date.now() }, ...filtered].slice(0, 8);
      const envKey = getWorkspaceStorageKey();
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem(`${envKey}_current`, cleanPath);
          localStorage.setItem(`${envKey}_recents`, JSON.stringify(nextRecents));
          if (isLocalMode()) {
            localStorage.setItem("acp_current_workspace", cleanPath);
            localStorage.setItem("acp_recent_workspaces", JSON.stringify(nextRecents));
          }
        }
        if (typeof sessionStorage !== "undefined") sessionStorage.setItem(WINDOW_WORKSPACE_KEY, cleanPath);
        void window.autumnflow?.workbench?.recentAdd(cleanPath)?.catch?.(() => {});
      } catch {
        // ignore storage errors
      }

      if (s.currentWorkspace !== cleanPath) {
        return {
          currentWorkspace: cleanPath,
          recentWorkspaces: nextRecents,
          activeConversationId: null,
          sessionId: null,
          sessions: { ...s.sessions, [DRAFT_KEY]: emptySession() },
        };
      }

      return { currentWorkspace: cleanPath, recentWorkspaces: nextRecents };
    }),
  setTerminalOpen: (v) => set({ terminalOpen: v }),
  setTerminalPrefill: (cmd) => set({ terminalPrefill: cmd }),
  setTerminalCwd: (cwd) => set({ terminalCwd: cwd }),
  setGitChangesOpen: (v, file) => set({ gitChangesOpen: v, gitDiffFile: file ?? null }),
});
