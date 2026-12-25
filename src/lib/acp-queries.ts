import { useQuery, type QueryClient } from "@tanstack/react-query";
import { getWorkspaceDefault, providersRpc, gitStatus, gitNumstat, gitFile } from "@/lib/universal-api";
import {
  getObservabilityOverview,
  getObservabilityTrace,
  getObservabilityTraces,
} from "@/lib/observability-api";
import type { ObservabilityTraceQuery } from "../../shared/observability";
import type { SessionItem } from "@/components/universal/SessionRow";

export const acpKeys = {
  workspaceDefault: ["universal", "workspace", "default"] as const,
  providers: (agentId: string) => ["universal", "providers", agentId] as const,
  gitStatus: (cwd: string) => ["universal", "git", "status", cwd] as const,
  gitNumstat: (cwd: string) => ["universal", "git", "numstat", cwd] as const,
  gitFile: (cwd: string, file: string) => ["universal", "git", "file", cwd, file] as const,
  observabilityOverview: (windowMs: number) =>
    ["universal", "observability", "overview", windowMs] as const,
  observabilityTraces: (query: ObservabilityTraceQuery) =>
    ["universal", "observability", "traces", query] as const,
  observabilityTrace: (traceId: string) =>
    ["universal", "observability", "trace", traceId] as const,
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

/** Git working-tree aggregated +/- line counts for the bottom WorkspaceChangesDock. */
export function useGitNumstatQuery(cwd: string | null, enabled: boolean) {
  return useQuery({
    queryKey: acpKeys.gitNumstat(cwd ?? ""),
    queryFn: () => gitNumstat(cwd as string),
    enabled: enabled && !!cwd,
    staleTime: 3000,
    retry: false,
    refetchOnWindowFocus: true,
  });
}

/** Diff detail of one file. Disabled until a file is selected. */
export function useGitFileQuery(cwd: string | null, file: string | null, enabled: boolean, scope = "all") {
  return useQuery({
    queryKey: [...acpKeys.gitFile(cwd ?? "", file ?? ""), scope],
    queryFn: () => gitFile(cwd as string, file as string, scope),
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

/** Live operations overview; polls at a gentle cadence only while mounted and unpaused. */
export function useObservabilityOverview(
  windowMs: number,
  enabled = true,
  refetchInterval: number | false = 15_000,
) {
  return useQuery({
    queryKey: acpKeys.observabilityOverview(windowMs),
    queryFn: () => getObservabilityOverview(windowMs),
    enabled,
    refetchInterval: enabled ? refetchInterval : false,
    placeholderData: (previousData) => previousData,
    staleTime: 5_000,
    retry: 1,
  });
}

export function useObservabilityTraces(
  query: ObservabilityTraceQuery = {},
  enabled = true,
  refetchInterval: number | false = 15_000,
) {
  return useQuery({
    queryKey: acpKeys.observabilityTraces(query),
    queryFn: () => getObservabilityTraces(query),
    enabled,
    refetchInterval: enabled ? refetchInterval : false,
    placeholderData: (previousData) => previousData,
    staleTime: 5_000,
    retry: 1,
  });
}

export function useObservabilityTrace(traceId: string | null, enabled = true) {
  return useQuery({
    queryKey: acpKeys.observabilityTrace(traceId ?? ""),
    queryFn: () => getObservabilityTrace(traceId as string),
    enabled: enabled && Boolean(traceId),
    staleTime: 30_000,
    retry: 1,
  });
}
