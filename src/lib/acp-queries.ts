import { useQuery, type QueryClient } from "@tanstack/react-query";
import { getWorkspaceDefault, providersRpc, gitStatus, gitFile } from "@/lib/universal-api";
import type { SessionItem } from "@/components/universal/SessionRow";

export const acpKeys = {
  workspaceDefault: ["universal", "workspace", "default"] as const,
  providers: (agentId: string) => ["universal", "providers", agentId] as const,
  gitStatus: (cwd: string) => ["universal", "git", "status", cwd] as const,
  gitFile: (cwd: string, file: string) => ["universal", "git", "file", cwd, file] as const,
};

export function normalizeSessions(res: unknown): SessionItem[] {
  const record = res !== null && typeof res === "object" ? (res as { sessions?: unknown }) : undefined;
  const items = record?.sessions;
  if (!Array.isArray(items)) return [];
  const out: SessionItem[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Partial<SessionItem> & { id?: string };
    const sessionId = row.sessionId || row.id || "";
    if (!sessionId) continue;
    out.push({ ...row, sessionId, externalSessionId: row.sessionId || row.id || sessionId });
  }
  return out;
}

/** Gateway default workspace (shared by App + TerminalDrawer). */
export function useWorkspaceDefaultQuery(enabled = true) {
  return useQuery({
    queryKey: acpKeys.workspaceDefault,
    queryFn: getWorkspaceDefault,
    enabled,
    staleTime: 5 * 60 * 1000,
    retry: 1,
  });
}

/** Provider rows of one agent. Disabled until the modal opens. */
export function useProvidersQuery(agentId: string, enabled: boolean) {
  return useQuery({
    queryKey: acpKeys.providers(agentId),
    queryFn: () => providersRpc(agentId, "list", {}),
    enabled: enabled && !!agentId,
    staleTime: 5000,
  });
}

/** Git working-tree status of one cwd. Disabled until the modal opens. */
export function useGitStatusQuery(cwd: string | null, enabled: boolean) {
  return useQuery({
    queryKey: acpKeys.gitStatus(cwd ?? ""),
    queryFn: () => gitStatus(cwd as string),
    enabled: enabled && !!cwd,
    staleTime: 5000,
  });
}

/** Diff detail of one file. Disabled until a file is selected. */
export function useGitFileQuery(cwd: string | null, file: string | null, enabled: boolean) {
  return useQuery({
    queryKey: acpKeys.gitFile(cwd ?? "", file ?? ""),
    queryFn: () => gitFile(cwd as string, file as string),
    enabled: enabled && !!cwd && !!file,
    staleTime: 5000,
  });
}

export function invalidateProviders(qc: QueryClient, agentId: string) {
  void qc.invalidateQueries({ queryKey: acpKeys.providers(agentId) });
}

export function invalidateGit(qc: QueryClient) {
  void qc.invalidateQueries({ queryKey: ["universal", "git"], exact: false });
}
