import { useEffect, useMemo, useRef, useState } from "react";
import {
  useAgentRuntime,
  useConversationList,
  useConversationView,
  useStudioCatalog,
} from "@/hooks/useChordStudio";
import type { SessionItem } from "@/components/universal/Sidebar";
import {
  catalogToSessionItems,
  durableUsageToUsageState,
  inboxItemsToQueuedPrompts,
  interactionsToPending,
  runtimeDtoToAgentSummary,
} from "@/lib/durable-view-adapter";
import { getProjectCapabilities, type ProjectCommandView } from "@/lib/universal-api";
import { normalizeAgentCommands, type SlashCommand } from "@/lib/slash-commands";
import { findConfigOption, type ConfigOptionLike } from "@/lib/universal-api";
import { isSessionUnread, useSessionReadStore } from "@/lib/session-read-state";
import { useStudioStore, type StudioShallow } from "@/stores/useStudioStore";
import type { AgentPreferencePatch, AgentPreferenceRecord, JsonValue } from "../../shared/durable-types";

function normalizeConfigOptions(raw: unknown): ConfigOptionLike[] | null {
  if (!Array.isArray(raw)) return null;
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((item) => {
      const id =
        typeof item.id === "string" && item.id
          ? item.id
          : typeof item.configId === "string"
            ? item.configId
            : "";
      return {
        id,
        configId: typeof item.configId === "string" ? item.configId : id,
        name: typeof item.name === "string" ? item.name : id,
        description: typeof item.description === "string" ? item.description : null,
        category: typeof item.category === "string" ? item.category : null,
        type: typeof item.type === "string" ? item.type : "select",
        currentValue: item.currentValue,
        options: Array.isArray(item.options) ? item.options : undefined,
      };
    })
    .filter((item) => Boolean(item.id));
}

function extractGoalText(raw: JsonValue | undefined): string | null {
  if (typeof raw === "string") return raw.trim() || null;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const candidate = obj.summary ?? obj.title ?? obj.text ?? obj.description;
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return null;
}

/**
 * Live Chord subscriptions and pure Durable-to-UI projections for the Studio shell.
 * Keeps all server-derived read state out of Zustand and `App.tsx`.
 */
export function useStudioSessionView(s: StudioShallow) {
  const autoSelectedRef = useRef(false);
  const activeConversationId = s.activeConversationId;

  const studioCatalog = useStudioCatalog();
  const convList = useConversationList();
  // Shell-level view intentionally opts out of 30Hz `live` / `transcript` deltas;
  // `<StudioChatPane>` subscribes directly via `useConversationStream(convView.ref)`.
  const convView = useConversationView(activeConversationId, { watchStream: false });
  const agentRuntime = useAgentRuntime(s.activeAgentId);

  // One-time migration of legacy localStorage per-agent preferences into Durable SQLite.
  const migratedLocalPrefsRef = useRef(false);
  useEffect(() => {
    if (migratedLocalPrefsRef.current || !studioCatalog.agentPrefsReady) return;
    migratedLocalPrefsRef.current = true;
    const serverByAgent = studioCatalog.agentPrefs.byAgent;
    const localPrefs = useStudioStore.getState().agentPrefs;
    for (const [agentId, local] of Object.entries(localPrefs ?? {})) {
      if (!agentId || serverByAgent[agentId]) continue;
      const configValues: Record<string, string | boolean> = {};
      for (const [k, v] of Object.entries(local.configValues ?? {})) {
        if (typeof v === "string" || typeof v === "boolean") {
          configValues[k] = v;
        }
      }
      const patch: AgentPreferencePatch = {};
      if (Object.keys(configValues).length > 0) patch.configValues = configValues;
      if (local.modelVariant) patch.modelVariant = local.modelVariant;
      if (local.modeId) patch.modeId = local.modeId;
      if (local.approvalMode) patch.approvalMode = local.approvalMode;
      if (Object.keys(patch).length > 0) {
        void studioCatalog.saveAgentPref(agentId, patch).catch(() => {});
      }
    }
  }, [studioCatalog.agentPrefsReady, studioCatalog.agentPrefs, studioCatalog.saveAgentPref]);

  const activeAgentPref = useMemo<AgentPreferenceRecord | null>(() => {
    const serverEntry = studioCatalog.agentPrefs.byAgent[s.activeAgentId];
    const localEntry = s.agentPrefs?.[s.activeAgentId];
    if (serverEntry && (!localEntry || serverEntry.updatedAt >= localEntry.updatedAt)) {
      return serverEntry;
    }
    if (localEntry) {
      const configValues: Record<string, string | boolean> = {
        ...(serverEntry?.configValues ?? {}),
      };
      for (const [k, v] of Object.entries(localEntry.configValues ?? {})) {
        if (typeof v === "string" || typeof v === "boolean") {
          configValues[k] = v;
        }
      }
      return {
        configValues,
        modelVariant:
          localEntry.modelVariant !== undefined
            ? localEntry.modelVariant
            : (serverEntry?.modelVariant ?? null),
        modeId: localEntry.modeId ?? serverEntry?.modeId ?? null,
        approvalMode: localEntry.approvalMode ?? serverEntry?.approvalMode ?? null,
        updatedAt: Math.max(localEntry.updatedAt, serverEntry?.updatedAt ?? 0),
      };
    }
    return null;
  }, [studioCatalog.agentPrefs.byAgent, s.agentPrefs, s.activeAgentId]);

  const savedModelLabel = useMemo<string | null>(() => {
    if (!activeAgentPref) return null;
    const formatEffort = (raw: string): string => {
      const lower = raw.trim().toLowerCase();
      if (lower === "xhigh" || lower === "extra") return "Extra";
      if (lower === "high") return "High";
      if (lower === "medium") return "Medium";
      if (lower === "low") return "Low";
      return raw.trim();
    };
    if (activeAgentPref.modelVariant?.family) {
      return activeAgentPref.modelVariant.effort
        ? `${activeAgentPref.modelVariant.family} · ${formatEffort(activeAgentPref.modelVariant.effort)}`
        : activeAgentPref.modelVariant.family;
    }
    const rawModel = activeAgentPref.configValues?.model;
    const modelStr = typeof rawModel === "string" && rawModel.trim() ? rawModel.trim() : null;
    const rawThink =
      activeAgentPref.configValues?.thought_level ??
      activeAgentPref.configValues?.reasoning_effort ??
      activeAgentPref.configValues?.thinking_level;
    const thinkStr = typeof rawThink === "string" && rawThink.trim() ? formatEffort(rawThink) : null;
    if (modelStr && thinkStr) return `${modelStr} · ${thinkStr}`;
    return modelStr ?? thinkStr;
  }, [activeAgentPref]);

  const agents = useMemo(
    () => studioCatalog.agents.map(runtimeDtoToAgentSummary),
    [studioCatalog.agents],
  );
  const activeAgent = useMemo(
    () => agents.find((a) => a.id === s.activeAgentId),
    [agents, s.activeAgentId],
  );
  const connected = Boolean(activeAgent?.status?.connected);

  const authOkMap = useMemo(() => {
    const map: Record<string, boolean | null> = { ...s.authOk };
    for (const dto of studioCatalog.agents) {
      if (dto.connectionStatus === "awaiting_auth") map[dto.id] = false;
      else if (dto.connected && map[dto.id] !== false) map[dto.id] = true;
    }
    return map;
  }, [studioCatalog.agents, s.authOk]);

  const readBaselineMs = useSessionReadStore((st) => st.baselineMs);
  const lastReadAt = useSessionReadStore((st) => st.lastReadAt);
  const manualUnread = useSessionReadStore((st) => st.manualUnread);
  const prevRunningIdsRef = useRef<Set<number>>(new Set());
  const prevActiveRef = useRef<{ id: number | null; lastMessageAt: number }>({ id: null, lastMessageAt: 0 });

  // Initialize first-run baseline once catalog arrives so historical chats do not flash unread,
  // and mark non-active conversations unread when their background run finishes.
  useEffect(() => {
    const catalog = convList.catalog;
    if (!catalog) return;
    const rows = Object.values(catalog.byId);
    let maxActivity = 0;
    const currentRunning = new Set<number>();
    for (const row of rows) {
      if (row.origin === "subagent") continue;
      if (row.lastMessageAt && row.lastMessageAt > maxActivity) {
        maxActivity = row.lastMessageAt;
      }
      if (row.running) {
        currentRunning.add(row.conversationId);
      }
    }
    const readStore = useSessionReadStore.getState();
    readStore.ensureBaseline(maxActivity);

    const prevRunning = prevRunningIdsRef.current;
    for (const id of prevRunning) {
      if (!currentRunning.has(id) && id !== activeConversationId) {
        const row = catalog.byId[String(id)];
        if (row && row.origin !== "subagent") {
          readStore.markBackgroundCompleted(id, row.lastMessageAt ?? undefined);
        }
      }
    }
    prevRunningIdsRef.current = currentRunning;
  }, [convList.catalog, activeConversationId]);

  // Mark the active conversation read when entering it, when new messages arrive while viewing it,
  // and stamp the previous active conversation when leaving it (unless manually marked unread).
  useEffect(() => {
    const readStore = useSessionReadStore.getState();
    const activeRow =
      activeConversationId != null ? convList.catalog?.byId[String(activeConversationId)] : undefined;
    const activeLastMsg = activeRow?.lastMessageAt ?? 0;
    const prev = prevActiveRef.current;

    if (prev.id !== activeConversationId) {
      if (prev.id != null && !readStore.manualUnread[String(prev.id)]) {
        const prevRow = convList.catalog?.byId[String(prev.id)];
        readStore.markRead(prev.id, prevRow?.lastMessageAt ?? prev.lastMessageAt);
      }
      if (activeConversationId != null) {
        readStore.markRead(activeConversationId, activeLastMsg);
      }
      prevActiveRef.current = { id: activeConversationId, lastMessageAt: activeLastMsg };
      return;
    }

    if (activeConversationId != null && activeLastMsg > prev.lastMessageAt) {
      readStore.markRead(activeConversationId, activeLastMsg);
      prevActiveRef.current = { id: activeConversationId, lastMessageAt: activeLastMsg };
    }
  }, [activeConversationId, convList.catalog]);

  const unreadIds = useMemo(() => {
    const set = new Set<number>();
    const catalog = convList.catalog;
    if (!catalog) return set;
    const snapshot = { baselineMs: readBaselineMs, lastReadAt, manualUnread };
    for (const row of Object.values(catalog.byId)) {
      if (row.origin === "subagent") continue;
      if (isSessionUnread(snapshot, row, activeConversationId)) {
        set.add(row.conversationId);
      }
    }
    return set;
  }, [convList.catalog, activeConversationId, readBaselineMs, lastReadAt, manualUnread]);

  const sessions = useMemo<SessionItem[]>(
    () =>
      catalogToSessionItems(
        convList.catalog,
        (agentId) => agents.find((a) => a.id === agentId)?.title || agentId,
        { attachedIds: convList.attachedConversationIds, unreadIds },
      ),
    [convList.catalog, convList.attachedConversationIds, unreadIds, agents],
  );

  // Sync externalSessionId into thin UI store so leaf widgets (e.g. AcpToolContents) can read it.
  useEffect(() => {
    const extId = convView.meta?.externalSessionId ?? null;
    if (useStudioStore.getState().sessionId !== extId) {
      useStudioStore.getState().setSessionId(extId);
    }
  }, [convView.meta?.externalSessionId]);

  // Auto-select the most recent conversation on initial catalog hydration (once).
  useEffect(() => {
    if (autoSelectedRef.current) return;
    if (typeof window !== "undefined") {
      try {
        const params = new URLSearchParams(window.location.search);
        if (params.get("recover") === "oom") {
          autoSelectedRef.current = true;
          params.delete("recover");
          const qs = params.toString();
          const cleaned = `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`;
          window.history.replaceState(null, "", cleaned);
          return;
        }
      } catch {
        // ignore URL parse issues
      }
    }
    if (activeConversationId !== null) {
      autoSelectedRef.current = true;
      return;
    }
    if (!convList.catalog) return;
    autoSelectedRef.current = true;
    const rows = Object.values(convList.catalog.byId)
      .filter((r) => r.origin !== "subagent")
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const preferred = rows.find((r) => r.agentId === s.activeAgentId) ?? rows[0];
    if (preferred) {
      useStudioStore.getState().setActiveConversationId(preferred.conversationId, {
        agentId: preferred.agentId,
        sessionId: preferred.externalSessionId,
      });
    }
  }, [convList.catalog, activeConversationId, s.activeAgentId]);

  const usage = useMemo(
    () => durableUsageToUsageState(convView.meta?.usage),
    [convView.meta?.usage],
  );
  const queuedPrompts = useMemo(
    () => inboxItemsToQueuedPrompts(convView.inbox?.items),
    [convView.inbox?.items],
  );
  const backgroundTasks = useMemo(
    () => convView.backgroundTasks?.items ?? [],
    [convView.backgroundTasks],
  );
  const { permissions, elicitations } = useMemo(
    () => interactionsToPending(convView.interactions),
    [convView.interactions],
  );
  const isStreaming = Boolean(
    activeConversationId != null &&
      convList.catalog?.byId[String(activeConversationId)]?.running,
  );
  const configOptions = useMemo(
    () => normalizeConfigOptions(convView.meta?.configOptions),
    [convView.meta?.configOptions],
  );
  const modelOption = useMemo(() => findConfigOption(configOptions, "model") ?? null, [configOptions]);
  const currentModelId = useMemo(() => {
    if (convView.modelVariants?.currentRawValue) return convView.modelVariants.currentRawValue;
    if (modelOption?.currentValue != null) return String(modelOption.currentValue);
    return undefined;
  }, [convView.modelVariants?.currentRawValue, modelOption?.currentValue]);
  const goalText = useMemo(() => extractGoalText(convView.meta?.goal), [convView.meta?.goal]);
  const headerSessionTitle = convView.meta?.title || undefined;
  const sessionCwd = convView.meta?.cwd || null;
  const isWsl = Boolean(typeof localStorage !== "undefined" && localStorage.getItem("acp_wsl_native_distro"));
  const rawEffective = s.currentWorkspace || sessionCwd;
  const effectiveCwd =
    isWsl && rawEffective && /^\/mnt\/[a-zA-Z](\/|$)/i.test(rawEffective)
      ? s.currentWorkspace && !/^\/mnt\//i.test(s.currentWorkspace)
        ? s.currentWorkspace
        : null
      : rawEffective;

  const [projectCommands, setProjectCommands] = useState<ProjectCommandView[]>([]);
  useEffect(() => {
    if (!effectiveCwd) {
      setProjectCommands([]);
      return;
    }
    let cancelled = false;
    void getProjectCapabilities(effectiveCwd).then((snap) => {
      if (!cancelled) setProjectCommands(snap?.commands ?? []);
    });
    return () => {
      cancelled = true;
    };
  }, [effectiveCwd]);

  const availableCommands = useMemo<SlashCommand[]>(() => {
    const agentCmds = normalizeAgentCommands(convView.meta?.availableCommands ?? []);
    if (projectCommands.length === 0) return agentCmds;
    const seen = new Set(agentCmds.map((c) => c.name));
    const extras: SlashCommand[] = projectCommands
      .filter((c) => !seen.has(c.name))
      .map((c) => ({
        name: c.name,
        description: c.description,
        ...(c.hint ? { hint: c.hint } : {}),
        project: true,
        kind: "prompt" as const,
        promptTemplate: c.promptTemplate,
        source: c.source,
      }));
    return [...agentCmds, ...extras];
  }, [convView.meta?.availableCommands, projectCommands]);
  const modes = useMemo(() => {
    const raw = convView.meta?.modes;
    if (!raw || typeof raw !== "object") return null;
    const obj = raw as Record<string, unknown>;
    return {
      currentModeId:
        typeof convView.meta?.modeId === "string" && convView.meta.modeId
          ? convView.meta.modeId
          : typeof obj.currentModeId === "string"
            ? obj.currentModeId
            : undefined,
      availableModes: Array.isArray(obj.availableModes)
        ? (obj.availableModes as Array<{ id: string; name?: string; description?: string }>)
        : undefined,
    };
  }, [convView.meta?.modes, convView.meta?.modeId]);

  const runtimeCaps = activeAgent?.capabilities ?? null;
  const runtimeControls = activeAgent?.controls ?? null;
  const rawAgentCaps = (activeAgent?.status?.agentCapabilities || {}) as Record<string, unknown>;
  const rawSessionCaps = (rawAgentCaps.sessionCapabilities || {}) as Record<string, unknown>;

  return {
    autoSelectedRef,
    studioCatalog,
    convList,
    convView,
    agentRuntime,
    agents,
    activeAgent,
    connected,
    authOkMap,
    sessions,
    usage,
    queuedPrompts,
    backgroundTasks,
    permissions,
    elicitations,
    isStreaming,
    configOptions,
    modelOption,
    currentModelId,
    activeAgentPref,
    savedModelLabel,
    goalText,
    availableCommands,
    modes,
    headerSessionTitle,
    effectiveCwd,
    runtimeCaps,
    runtimeControls,
    supportsList: Boolean(runtimeCaps?.listSessions || "list" in rawSessionCaps),
    supportsFork: Boolean(runtimeCaps?.fork || "fork" in rawSessionCaps),
    supportsCompaction: Boolean(runtimeCaps?.compaction),
    supportsCompactionInstructions: Boolean(runtimeCaps?.compactionInstructions),
    supportsRewind: Boolean(runtimeCaps?.rewind),
    supportsSteeringInject: runtimeCaps?.steering === "inject",
    supportsProviders: Boolean(rawAgentCaps.providers),
    supportsAdditionalDirs: "additionalDirectories" in rawSessionCaps,
    supportsMcpHttp: Boolean(runtimeCaps?.mcpHttp),
    supportImage: Boolean(runtimeCaps?.imagePrompts),
  };
}

export type StudioSessionView = ReturnType<typeof useStudioSessionView>;
