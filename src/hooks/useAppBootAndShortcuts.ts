import { useEffect } from "react";
import { useThemeStore } from "@/stores/useThemeStore";
import { useStudioStore, getWorkspaceEnv, isAppInstallPath, setGatewayPlatform } from "@/stores/useStudioStore";
import { useWorkspaceDefaultQuery } from "@/lib/acp-queries";
import type { AgentSummary } from "@/lib/universal-api";

export interface UseAppBootAndShortcutsOptions {
  agents: AgentSummary[];
  activeAgentId: string;
  currentWorkspace?: string | null;
}

/**
 * App initialization & global shortcuts controller hook.
 *
 * Responsibilities:
 * 1. Initialize theme on mount.
 * 2. Keep selected agent valid as the Chord StudioCatalog agent list arrives.
 * 3. Populate default workspace when empty (via gateway /workspace/default).
 * 4. Global hotkeys: Ctrl+Shift+D (Git Diff), Ctrl+O (Open Directory).
 */
export function useAppBootAndShortcuts({
  agents,
  activeAgentId,
  currentWorkspace,
}: UseAppBootAndShortcutsOptions) {
  useEffect(() => {
    useThemeStore.getState().initTheme();
  }, []);

  // Keep the selected agent valid as the live Chord catalog arrives/changes.
  useEffect(() => {
    if (agents.length > 0 && !agents.some((a) => a.id === activeAgentId)) {
      useStudioStore.getState().setActiveAgentId(agents[0].id);
    }
  }, [agents, activeAgentId]);

  const isWsl = getWorkspaceEnv().startsWith("wsl_");
  const isMntWorkspace = Boolean(currentWorkspace && /^\/mnt\/[a-zA-Z](\/|$)/i.test(currentWorkspace));
  const workspaceDefaultQuery = useWorkspaceDefaultQuery(!currentWorkspace || (isWsl && isMntWorkspace));

  useEffect(() => {
    const res = workspaceDefaultQuery.data;
    if (res?.platform) {
      setGatewayPlatform(res.platform);
    }
    if (res?.path && !isAppInstallPath(res.path)) {
      const cur = useStudioStore.getState().currentWorkspace;
      if (!cur || (isWsl && /^\/mnt\/[a-zA-Z](\/|$)/i.test(cur)) || isAppInstallPath(cur)) {
        useStudioStore.getState().setWorkspace(res.path, res.name);
      }
    }
    if (workspaceDefaultQuery.isError) {
      console.warn("[App] 获取默认工作区失败 (已忽略，将保持空工作区):", workspaceDefaultQuery.error);
    }
  }, [workspaceDefaultQuery.data, workspaceDefaultQuery.isError, isWsl]);

  useEffect(() => {
    const handleKeyDown = async (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === "k" || e.key === "K")) {
        e.preventDefault();
        const cur = useStudioStore.getState();
        cur.setCommandPaletteOpen(!cur.commandPaletteOpen);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === "D" || e.key === "d")) {
        e.preventDefault();
        const cur = useStudioStore.getState();
        cur.setGitChangesOpen(!cur.gitChangesOpen);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === "o" || e.key === "O")) {
        e.preventDefault();
        const { useWorkbenchStore } = await import("@/stores/useWorkbenchStore");
        useWorkbenchStore.getState().openWorkspacePicker();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);
}
