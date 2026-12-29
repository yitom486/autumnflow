/**
 * React hooks for live delta-synced Chord studio state & typed RPC actions.
 *
 * Uses `@earendil-works/chord/react`'s `useHold`, `useWatch`, and `useRefState`.
 * Zero manual SSE loops, zero polling intervals, zero localStorage caches.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHold, useHost, useRefState, useWatch } from "@earendil-works/chord/react";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Reference } from "@earendil-works/chord";
import {
  DEFAULT_MAX_WARM_CONVERSATIONS,
  DEFAULT_WARM_IDLE_TTL_MS,
  WarmConversationPool,
} from "@/lib/warm-conversation-pool";
import {
  AgentRuntime,
  ConversationList,
  ConversationView,
  StudioCatalog,
  type HistoryDirection,
  type AgentRuntimeStatusDto,
} from "../../shared/contracts";
import type {
  AgentModelVariantPref,
  AgentPreferencePatch,
  CustomAgentRecord,
  DurableImage,
  DurablePromptBlock,
  HostApprovalMode,
  JsonValue,
  TrustedMcpRule,
} from "../../shared/durable-types";
import {
  getChordLinkStatus,
  subscribeChordLinkStatus,
  type ChordLinkStatus,
} from "@/lib/chord-client";

export function useChordLinkStatus(): ChordLinkStatus {
  const [status, setStatus] = useState<ChordLinkStatus>(() => getChordLinkStatus());
  useEffect(() => {
    setStatus(getChordLinkStatus());
    return subscribeChordLinkStatus(setStatus);
  }, []);
  return status;
}

const EMPTY_PARAMS = {} as const;

export function useStudioCatalog() {
  const ref = useHold(StudioCatalog, EMPTY_PARAMS);
  const refState = useRefState(ref);
  const agents = useWatch(ref?.agents);
  const capabilities = useWatch(ref?.capabilities);
  const toolDescriptors = useWatch(ref?.toolDescriptors);
  const skillDescriptors = useWatch(ref?.skillDescriptors);
  const workspaces = useWatch(ref?.workspaces);
  const agentPrefs = useWatch(ref?.agentPrefs);
  const mcpHealth = useWatch(ref?.mcpHealth);

  const upsertCustomAgent = useCallback(
    async (record: CustomAgentRecord): Promise<AgentRuntimeStatusDto> => {
      if (!ref) throw new Error("StudioCatalog reference not ready");
      return ref.upsertCustomAgent(record, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const removeCustomAgent = useCallback(
    async (agentId: string): Promise<boolean> => {
      if (!ref) throw new Error("StudioCatalog reference not ready");
      const res = await ref.removeCustomAgent({ agentId }, BACKGROUND_CONTEXT);
      return res.removed;
    },
    [ref],
  );

  const setCapability = useCallback(
    async (kind: "tools" | "skills", name: string, enabled: boolean) => {
      if (!ref) throw new Error("StudioCatalog reference not ready");
      return ref.setCapability({ kind, name, enabled }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const recordWorkspace = useCallback(
    async (path: string, label?: string | null) => {
      if (!ref) throw new Error("StudioCatalog reference not ready");
      return ref.recordWorkspace({ path, label: label ?? null }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const saveAgentPref = useCallback(
    async (agentId: string, patch: AgentPreferencePatch) => {
      if (!ref) throw new Error("StudioCatalog reference not ready");
      return ref.saveAgentPref(
        {
          agentId,
          ...(patch.configValues !== undefined ? { configValues: patch.configValues } : {}),
          ...(patch.modelVariant !== undefined ? { modelVariant: patch.modelVariant } : {}),
          ...(patch.modeId !== undefined ? { modeId: patch.modeId } : {}),
          ...(patch.approvalMode !== undefined ? { approvalMode: patch.approvalMode } : {}),
        },
        BACKGROUND_CONTEXT,
      );
    },
    [ref],
  );

  const discoverLocalRuntimes = useCallback(async () => {
    if (!ref) throw new Error("StudioCatalog reference not ready");
    return ref.discoverLocalRuntimes(BACKGROUND_CONTEXT);
  }, [ref]);

  const fetchOfficialRegistry = useCallback(async () => {
    if (!ref) throw new Error("StudioCatalog reference not ready");
    return ref.fetchOfficialRegistry(BACKGROUND_CONTEXT);
  }, [ref]);

  return {
    ref,
    refState,
    agents: agents ?? [],
    capabilities: capabilities ?? { tools: {}, skills: {} },
    toolDescriptors: toolDescriptors ?? [],
    skillDescriptors: skillDescriptors ?? [],
    workspaces: workspaces ?? { recent: [] },
    agentPrefs: agentPrefs ?? { byAgent: {} },
    agentPrefsReady: agentPrefs !== undefined,
    mcpHealth: mcpHealth ?? {
      discoveries: 0,
      disconnects: 0,
      activeClients: 0,
      requests: 0,
      failures: 0,
      activeRequests: 0,
      lastRequestAt: null,
      lastDiscoveredAt: null,
      hasDiscoveredClient: false,
    },
    upsertCustomAgent,
    removeCustomAgent,
    setCapability,
    recordWorkspace,
    saveAgentPref,
    discoverLocalRuntimes,
    fetchOfficialRegistry,
  };
}

type ChordHostLike = ReturnType<typeof useHost>;

const warmPoolsByHost = new WeakMap<
  object,
  WarmConversationPool<Reference<typeof ConversationView>>
>();

function getWarmConversationPool(
  host: ChordHostLike,
): WarmConversationPool<Reference<typeof ConversationView>> {
  let pool = warmPoolsByHost.get(host);
  if (!pool) {
    pool = new WarmConversationPool(
      (conversationId) => host.hold(ConversationView, { conversationId }, BACKGROUND_CONTEXT),
      {
        maxWarm: DEFAULT_MAX_WARM_CONVERSATIONS,
        idleTtlMs: DEFAULT_WARM_IDLE_TTL_MS,
      },
    );
    warmPoolsByHost.set(host, pool);
  }
  return pool;
}

export function useConversationList() {
  const host = useHost();
  const ref = useHold(ConversationList, EMPTY_PARAMS);
  const refState = useRefState(ref);
  const catalog = useWatch(ref?.catalog);
  const attachedConversationIds = useWatch(ref?.attachedConversationIds);

  // Evict warm holds for conversations removed from the catalog (e.g. deleted in another tab).
  useEffect(() => {
    if (!catalog) return;
    const validIds = new Set<number>();
    for (const row of Object.values(catalog.byId)) {
      validIds.add(row.conversationId);
    }
    getWarmConversationPool(host).pruneNotIn(validIds);
  }, [host, catalog]);

  const createConversation = useCallback(
    async (args: {
      agentId: string;
      cwd?: string | null;
      additionalDirectories?: string[];
      mcpServers?: JsonValue[];
      title?: string | null;
      codeMode?: boolean;
      approvalMode?: HostApprovalMode;
      modeId?: string | null;
      configValues?: Record<string, string | boolean>;
      modelVariant?: AgentModelVariantPref | null;
      openImmediately?: boolean;
    }) => {
      if (!ref) throw new Error("ConversationList reference not ready");
      return ref.create(args, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const deleteConversation = useCallback(
    async (conversationId: number, deleteRemote = false) => {
      if (!ref) throw new Error("ConversationList reference not ready");
      const res = await ref.delete({ conversationId, deleteRemote }, BACKGROUND_CONTEXT);
      if (res.deleted) {
        getWarmConversationPool(host).evict(conversationId);
      }
      return res;
    },
    [host, ref],
  );

  const renameConversation = useCallback(
    async (conversationId: number, title: string) => {
      if (!ref) throw new Error("ConversationList reference not ready");
      return ref.rename({ conversationId, title }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const importRemoteSession = useCallback(
    async (args: {
      agentId: string;
      externalSessionId: string;
      cwd?: string | null;
      title?: string | null;
    }) => {
      if (!ref) throw new Error("ConversationList reference not ready");
      return ref.importRemote(args, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const listRemoteSessions = useCallback(
    async (args: { agentId: string; cwd?: string | null; cursor?: string | null }) => {
      if (!ref) throw new Error("ConversationList reference not ready");
      return ref.listRemote(args, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  return {
    ref,
    refState,
    catalog,
    attachedConversationIds: attachedConversationIds ?? [],
    createConversation,
    deleteConversation,
    renameConversation,
    importRemoteSession,
    listRemoteSessions,
  };
}

/**
 * Hold & watch one `ConversationView` only when `conversationId` is a valid positive integer.
 *
 * Pass `{ watchStream: false }` at shell-level components (like `<App />`) so
 * 30Hz `LiveTurnDoc` streaming deltas do not cascade re-renders through the
 * sidebar, header, file tree, editor, and composer; subscribe to `live` and
 * `transcript` directly inside the chat thread pane via `useConversationStream`.
 */
export function useConversationView(
  conversationId: number | null,
  options?: { watchStream?: boolean },
) {
  const valid = conversationId !== null && Number.isInteger(conversationId) && conversationId > 0;
  return useActiveConversationHold(valid ? conversationId : null, options?.watchStream ?? true);
}

/**
 * Subscribe only to high-frequency streaming `live` and `transcript` members of
 * an already-held `ConversationView` reference. Keeps 30Hz text deltas isolated
 * inside the chat thread subtree.
 */
export function useConversationStream(ref: Reference<typeof ConversationView> | undefined) {
  const live = useWatch(ref?.live);
  const transcript = useWatch(ref?.transcript);
  return useMemo(() => ({ live, transcript }), [live, transcript]);
}

function useActiveConversationHold(conversationId: number | null, watchStream: boolean) {
  const host = useHost();
  const pool = getWarmConversationPool(host);
  const [held, setHeld] = useState<{
    requested: number | null;
    ref?: Reference<typeof ConversationView>;
  }>(() => ({ requested: null }));
  const refKindRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (conversationId === null) {
      setHeld({ requested: null });
      return;
    }
    const nextRef = pool.acquire(conversationId);
    setHeld({ requested: conversationId, ref: nextRef });
    return () => {
      const dead = refKindRef.current === "failed" || refKindRef.current === "ended";
      pool.releaseActive(conversationId, dead);
    };
  }, [pool, conversationId]);

  const warmRef = conversationId !== null ? pool.peek(conversationId) : undefined;
  const ref =
    conversationId === null
      ? undefined
      : held.requested === conversationId
        ? held.ref
        : warmRef;
  // 命中 LRU 热池时首帧即可直接拿到已水合的 ref，无需等待 effect 再拉一轮；
  // 未命中（首次打开）则等 effect 完成 acquire 后再把 contentReady 置 true，避免串会话闪烁。
  const contentReady =
    conversationId === null
      ? held.requested === null
      : held.requested === conversationId
        ? ref !== undefined
        : warmRef !== undefined;
  const refState = useRefState(ref);
  refKindRef.current = refState?.kind;
  const meta = useWatch(ref?.meta);
  const live = useWatch(watchStream ? ref?.live : undefined);
  const inbox = useWatch(ref?.inbox);
  const interactions = useWatch(ref?.interactions);
  const transcript = useWatch(watchStream ? ref?.transcript : undefined);
  const modelVariants = useWatch(ref?.modelVariants);
  const backgroundTasks = useWatch(ref?.backgroundTasks);

  const ensureOpen = useCallback(async () => {
    if (!ref) throw new Error("No active conversation");
    return ref.ensureOpen(BACKGROUND_CONTEXT);
  }, [ref]);

  const send = useCallback(
    async (args: {
      requestId?: string;
      text: string;
      displayText?: string;
      blocks?: DurablePromptBlock[];
      images?: DurableImage[];
      delivery?: "auto" | "queue" | "steer" | "interrupt";
    }) => {
      if (!ref) throw new Error("No active conversation");
      return ref.send(args, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const cancel = useCallback(async () => {
    if (!ref) return { ok: true };
    return ref.cancel(BACKGROUND_CONTEXT);
  }, [ref]);

  const withdrawQueued = useCallback(
    async (submissionId: number) => {
      if (!ref) return { removed: false };
      return ref.withdrawQueued({ submissionId }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const prioritizeQueued = useCallback(
    async (submissionId: number) => {
      if (!ref) return { moved: false };
      return ref.prioritizeQueued({ submissionId }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const steerQueued = useCallback(
    async (submissionId: number) => {
      if (!ref) return { steered: false };
      return ref.steerQueued({ submissionId }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const changeQueue = useCallback(
    async (change: {
      action: "pause" | "resume" | "move" | "edit" | "interrupt";
      submissionId?: number;
      position?: number;
      text?: string;
      previous?: string;
      blocks?: DurablePromptBlock[];
      images?: DurableImage[];
    }) => {
      if (!ref) return { changed: false };
      return ref.changeQueue(change, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const clearInbox = useCallback(async () => {
    if (!ref) return { removed: 0 };
    return ref.clearInbox(BACKGROUND_CONTEXT);
  }, [ref]);

  const readHistory = useCallback(async (entryId: number, direction: HistoryDirection) => {
    if (!ref) throw new Error("会话尚未连接，无法加载历史消息");
    return ref.readHistory({ entryId, direction }, BACKGROUND_CONTEXT);
  }, [ref]);

  const loadEarlier = useCallback(
    async (limit = 60) => {
      if (!ref) return { loaded: 0, hasEarlier: false };
      return ref.loadEarlier({ limit }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const fork = useCallback(
    async (args: {
      atEntryId?: number;
      upToMessageId?: string;
      lastTurnId?: string;
      beforeTurnId?: string;
      cwd?: string | null;
      title?: string | null;
    } = {}) => {
      if (!ref) throw new Error("No active conversation");
      return ref.fork(args, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const rewind = useCallback(
    async (args: {
      targetEntryId?: number;
      numTurns?: number;
      userMessageId?: string;
      checkpointId?: string;
      beforeTurnId?: string;
      dryRun?: boolean;
    } = {}) => {
      if (!ref) throw new Error("No active conversation");
      return ref.rewind(args, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const compact = useCallback(
    async (instructions?: string) => {
      if (!ref) throw new Error("No active conversation");
      return ref.compact(instructions ? { instructions } : {}, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const setMode = useCallback(
    async (modeId: string) => {
      if (!ref) throw new Error("No active conversation");
      return ref.setMode({ modeId }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const setApprovalMode = useCallback(
    async (approvalMode: HostApprovalMode) => {
      if (!ref) throw new Error("No active conversation");
      return ref.setApprovalMode({ approvalMode }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const dismissPlanProposed = useCallback(async () => {
    if (!ref) return { ok: true };
    return ref.dismissPlanProposed(BACKGROUND_CONTEXT);
  }, [ref]);

  const setConfigOption = useCallback(
    async (configId: string, value: string | boolean) => {
      if (!ref) throw new Error("No active conversation");
      return ref.setConfigOption({ configId, value }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const setModelVariant = useCallback(
    async (family: string, effort?: string | null) => {
      if (!ref) throw new Error("No active conversation");
      return ref.setModelVariant({ family, effort: effort ?? null }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const setTrustedMcpTools = useCallback(
    async (rules: TrustedMcpRule[]) => {
      if (!ref) throw new Error("No active conversation");
      return ref.setTrustedMcpTools({ rules }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const respondPermission = useCallback(
    async (permissionId: string, outcome: JsonValue) => {
      if (!ref) throw new Error("No active conversation");
      return ref.respondPermission({ permissionId, outcome }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const respondElicitation = useCallback(
    async (elicitationId: string, response: JsonValue) => {
      if (!ref) throw new Error("No active conversation");
      return ref.respondElicitation({ elicitationId, response }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const readToolOutput = useCallback(
    async (path: string, offset = 0, limit = 64 * 1024) => {
      if (!ref) throw new Error("No active conversation");
      return ref.readToolOutput({ path, offset, limit }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const terminalDisplayOutput = useCallback(
    async (terminalId: string) => {
      if (!ref) throw new Error("No active conversation");
      return ref.terminalDisplayOutput({ terminalId }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const setBackgroundTaskNotify = useCallback(
    async (taskId: string, notifyOnExit: boolean) => {
      if (!ref) throw new Error("No active conversation");
      return ref.setBackgroundTaskNotify({ taskId, notifyOnExit }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const stopBackgroundTask = useCallback(
    async (taskId: string) => {
      if (!ref) throw new Error("No active conversation");
      return ref.stopBackgroundTask({ taskId }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const dismissBackgroundTask = useCallback(
    async (taskId: string) => {
      if (!ref) throw new Error("No active conversation");
      return ref.dismissBackgroundTask({ taskId }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  return useMemo(
    () => ({
      ref,
      refState,
      contentReady,
      meta,
      live,
      inbox,
      interactions,
      transcript,
      modelVariants,
      backgroundTasks,
      ensureOpen,
      send,
      cancel,
      withdrawQueued,
      prioritizeQueued,
      steerQueued,
      clearInbox,
      changeQueue,
      readHistory,
      loadEarlier,
      fork,
      rewind,
      compact,
      setMode,
      setApprovalMode,
      dismissPlanProposed,
      setConfigOption,
      setModelVariant,
      setTrustedMcpTools,
      respondPermission,
      respondElicitation,
      readToolOutput,
      terminalDisplayOutput,
      setBackgroundTaskNotify,
      stopBackgroundTask,
      dismissBackgroundTask,
    }),
    [
      ref,
      refState,
      contentReady,
      meta,
      live,
      inbox,
      interactions,
      transcript,
      modelVariants,
      backgroundTasks,
      ensureOpen,
      send,
      cancel,
      withdrawQueued,
      prioritizeQueued,
      steerQueued,
      clearInbox,
      changeQueue,
      readHistory,
      loadEarlier,
      fork,
      rewind,
      compact,
      setMode,
      setApprovalMode,
      dismissPlanProposed,
      setConfigOption,
      setModelVariant,
      setTrustedMcpTools,
      respondPermission,
      respondElicitation,
      readToolOutput,
      terminalDisplayOutput,
      setBackgroundTaskNotify,
      stopBackgroundTask,
      dismissBackgroundTask,
    ],
  );
}

export function useAgentRuntime(agentId: string | null) {
  const host = useHost();
  const [ref, setRef] = useState<Reference<typeof AgentRuntime> | undefined>(undefined);

  useEffect(() => {
    if (!agentId) {
      setRef(undefined);
      return;
    }
    const nextRef = host.hold(AgentRuntime, { agentId }, BACKGROUND_CONTEXT);
    setRef(nextRef);
    return () => {
      nextRef.release();
    };
  }, [host, agentId]);

  const refState = useRefState(ref);
  const status = useWatch(ref?.status);

  const connect = useCallback(
    async (cwd?: string | null) => {
      if (!ref) throw new Error("AgentRuntime reference not ready");
      return ref.connect({ cwd: cwd ?? null }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const disconnect = useCallback(async () => {
    if (!ref) throw new Error("AgentRuntime reference not ready");
    return ref.disconnect(BACKGROUND_CONTEXT);
  }, [ref]);

  const refreshQuota = useCallback(
    async (sessionId?: string | null, force = true) => {
      if (!ref) throw new Error("AgentRuntime reference not ready");
      return ref.refreshQuota({ sessionId: sessionId ?? null, force }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const authenticate = useCallback(
    async (methodId: string) => {
      if (!ref) throw new Error("AgentRuntime reference not ready");
      return ref.authenticate({ methodId }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const finishTerminalAuth = useCallback(
    async (ptyId: string) => {
      if (!ref) throw new Error("AgentRuntime reference not ready");
      return ref.finishTerminalAuth({ ptyId }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const cancelTerminalAuth = useCallback(
    async (ptyId: string) => {
      if (!ref) throw new Error("AgentRuntime reference not ready");
      return ref.cancelTerminalAuth({ ptyId }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  const logout = useCallback(async () => {
    if (!ref) throw new Error("AgentRuntime reference not ready");
    return ref.logout(BACKGROUND_CONTEXT);
  }, [ref]);

  const requestAgent = useCallback(
    async (method: string, params?: JsonValue) => {
      if (!ref) throw new Error("AgentRuntime reference not ready");
      return ref.requestAgent({ method, params }, BACKGROUND_CONTEXT);
    },
    [ref],
  );

  return useMemo(
    () => ({
      ref,
      refState,
      status,
      connect,
      disconnect,
      refreshQuota,
      authenticate,
      finishTerminalAuth,
      cancelTerminalAuth,
      logout,
      requestAgent,
    }),
    [
      ref,
      refState,
      status,
      connect,
      disconnect,
      refreshQuota,
      authenticate,
      finishTerminalAuth,
      cancelTerminalAuth,
      logout,
      requestAgent,
    ],
  );
}
