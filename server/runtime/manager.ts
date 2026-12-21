/**
 * AutumnFlow Runtime Manager — orchestrates all `ManagedAgentRuntime` instances
 * alongside `AutumnFlowDurableKernel` and `TurnEventProjector`.
 *
 * Guarantees:
 * - Every turn commits durably before calling `promptSession`.
 * - Streaming updates (`onSessionEvent` + `onSessionUpdate`) route through the
 *   conversation's single authoritative `TurnEventProjector` into SQLite WAL.
 * - Permissions and elicitations persist in `PendingInteractionsDoc` and resolve
 *   cleanly across multi-window Chord clients or abort cleanly on cancel/exit.
 * - Queued prompts in Durable `InboxDoc` auto-drain sequentially after a
 *   successful turn settles, and survive host crashes untouched.
 * - Full native & dialect operations (`steer`, `fork`, `rewind`, `compact`,
 *   `modelVariantFamilies`, `trustedMcpTools`, `listSessions`, `importRemoteSession`)
 *   execute cleanly through `AcpClientEngine`.
 */
import { prepareTerminalAccess, revokeTerminalAccess } from "../universal/terminal-access";
import {
  buildProjectRulesPromptPrefix,
  resolveActiveProjectMcpServers,
  resolveValidWorkspaceRoot,
} from "../universal/project-extensions";
import { randomUUID } from "node:crypto";
import {
  mergeTopLevelModelsIntoConfigOptions,
  parseAcpConfigOptions,
  type AcpElicitationResponse,
  type AcpListSessionsOptions,
  type AcpPermissionOutcome,
  type AcpSessionEvent,
  type AcpSessionPage,
  type AppError,
} from "@yitom/acp-client";
import type { AcpTerminalOutputSnapshot } from "@yitom/acp-client/internal";
import {
  setMcpCapabilityHooks,
  setStudioSkillEnabled,
  setStudioToolEnabled,
} from "../universal/mcp-ui-server";
import { dangerousRootReason } from "../universal/security";
import type { Observation } from "@earendil-works/pi-durable";
import {
  extractModeFromConfigOptions,
  queuedSteerRequestId,
  syncMetaModeId,
  toStrictJson,
  type BackgroundTaskItem,
  type BackgroundTasksState,
  type BackgroundTaskStatus,
  type CapabilitiesState,
  type CustomAgentRecord,
  type DurablePromptBlock,
  type DurableToolCall,
  type HostApprovalMode,
  type JsonValue,
  type TrustedMcpRule,
  type TurnEntryData,
} from "../../shared/durable-types";
import {
  AutumnFlowDurableKernel,
  TurnEventProjector,
  extractTextFromContent,
  type BeginTurnInput,
} from "../durable";
import {
  BUILTIN_AGENT_PROFILES,
  customRecordToProfile,
  discoverLocalAgentRuntimes,
  fetchOfficialRegistryCatalog,
  loadExtraAgentProfilesFromEnv,
  type ModelVariantGroupView,
  type RuntimeAgentProfile,
} from "./catalog";
import {
  ManagedAgentRuntime,
  toAcpPromptBlocks,
  type AgentRuntimeStatusView,
} from "./agent-runtime";
import {
  BackgroundTaskRegistry,
  buildBackgroundWakeupPrompt,
  buildInterruptedBackgroundResumePrompt,
  formatTerminalTitle,
  truncateTaskPreview,
  type BackgroundTasksListener,
} from "./background-tasks";
import type { HostTerminalEvent } from "./host-fs";
import { InteractionBroker } from "./interaction-broker";
import {
  buildAutoResumePrompt,
  countConsecutiveInterruptedAutoResumes,
  foldReplayedUpdatesToEntries,
  normalizePromptBlocks,
  type ActiveWorkSummary,
  type CompactConversationOptions,
  type ForkConversationOptions,
  type ResumePersistedWorkOptions,
  type ResumePersistedWorkReport,
  type RewindConversationOptions,
  type SendMessageInput,
  type SendMessageResult,
} from "./replay-fold";
import { ConversationSessionOps } from "./session-ops";
import {
  getObservability,
  type TurnTelemetryEvent,
  type TurnTelemetryHandle,
} from "../observability";
import {
  SYSTEM_DEFAULT_ACCOUNT_ID,
  resolveAccountProvider,
  supportedSignInModesFor,
  type AccountProviderId,
  type AgentAccountsSnapshot,
  type SignInMode,
} from "../../shared/agent-accounts";
import { getManagedAccountsStore, type ManagedAccountsStore } from "./accounts-store";
import { HostSignInManager } from "./host-sign-in";

export type {
  ActiveWorkSummary,
  CompactConversationOptions,
  ForkConversationOptions,
  ResumePersistedWorkOptions,
  ResumePersistedWorkReport,
  RewindConversationOptions,
  SendMessageInput,
  SendMessageResult,
};

interface ActiveSubagentTurn {
  childExternalId: string;
  conversationId: number | null;
  turnId: string | null;
  projector: TurnEventProjector | null;
  pending: Record<string, unknown>[];
  ready: Promise<void>;
}

interface ActiveTurnHandle {
  conversationId: number;
  agentId: string;
  turnId: string;
  projector: TurnEventProjector;
  subagents?: Map<string, ActiveSubagentTurn>;
  cancelled: boolean;
  /** True when cancellation came from daemon/host shutdown rather than an explicit user stop. */
  interruptedByShutdown?: boolean;
  promise: Promise<void>;
}

/** Late ACP updates after a turn settles are durable transcript messages, not drops. */
interface IdleUpdateBuffer {
  text: string;
  thought: string;
  startedAt: number;
  lastAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  messageId: string | null;
  toolCalls: Map<string, DurableToolCall>;
}

const IDLE_UPDATE_FLUSH_MS = 900;
const MAX_COMPLETED_IDLE_MESSAGES = 100;

const SHUTDOWN_INTERRUPTED_MESSAGE =
  "后台守护进程重启，本轮任务已中断；已保留重启前的全部进度，进程恢复后将自动接续或可点击「继续执行」。";
const DEFAULT_MAX_AUTO_RESUME_ATTEMPTS = 2;
const DEFAULT_MAX_INTERRUPTED_AGE_MS = 30 * 60 * 1000;

function parseAutoResumeEnabled(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  const raw = process.env.AUTUMNFLOW_AUTO_RESUME_INTERRUPTED;
  if (raw === undefined || raw.trim() === "") return true;
  const norm = raw.trim().toLowerCase();
  return norm !== "0" && norm !== "false" && norm !== "off" && norm !== "no";
}

function parseMaxAutoResumeAttempts(explicit?: number): number {
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit >= 0) {
    return Math.floor(explicit);
  }
  const raw = process.env.AUTUMNFLOW_MAX_AUTO_RESUMES;
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_MAX_AUTO_RESUME_ATTEMPTS;
}

interface ReplayEntryCollector {
  updates: Record<string, unknown>[];
}

export class RuntimeManager {
  readonly kernel: AutumnFlowDurableKernel;

  private readonly runtimes = new Map<string, ManagedAgentRuntime>();
  private readonly statusListeners = new Set<(agentId: string, status: AgentRuntimeStatusView) => void>();

  /** `${agentId}:${externalSessionId}` -> `conversationId` */
  private readonly sessionToConversation = new Map<string, number>();
  /** `conversationId` -> currently opened `externalSessionId` on the live runtime */
  private readonly openedSessions = new Map<number, string>();
  /** `conversationId` -> `agentId` for currently opened runtime sessions */
  private readonly openedSessionAgents = new Map<number, string>();
  /** Conversations that already received `.agents/rules` injection in this runtime lifecycle */
  private readonly projectRulesDelivered = new Set<number>();
  private readonly attachedListeners = new Set<(ids: number[]) => void>();
  private lastEmittedAttachedKey = "";
  /** Temporary replay collectors for `importRemoteSession` */
  private readonly replayCollectors = new Map<string, ReplayEntryCollector>();

  private readonly activeTurns = new Map<number, ActiveTurnHandle>();
  private readonly idleBuffers = new Map<number, IdleUpdateBuffer>();
  private readonly completedIdleMessages = new Map<number, Set<string>>();
  private readonly backgroundTasks: BackgroundTaskRegistry;
  private readonly backgroundTaskSaveChains = new Map<number, Promise<void>>();
  private readonly idleChildConversations = new Map<string, Promise<number>>();
  private readonly idleChildParentTasks = new Map<number, { parentConversationId: number; taskId: string }>();
  private readonly deletingConversations = new Set<number>();
  private readonly interactions: InteractionBroker;
  private readonly sessionOps: ConversationSessionOps;
  readonly accountsStore: ManagedAccountsStore;
  readonly signInManager: HostSignInManager;

  private capabilitiesSnapshot: CapabilitiesState = { tools: {}, skills: {} };
  private capabilitiesObs: Observation<Readonly<CapabilitiesState>> | null = null;
  private initialized = false;
  private draining = false;
  private shuttingDown = false;
  private readonly drainWaiters = new Set<() => void>();

  constructor(kernel: AutumnFlowDurableKernel) {
    this.kernel = kernel;
    this.accountsStore = getManagedAccountsStore();
    this.signInManager = new HostSignInManager(this.accountsStore);
    this.backgroundTasks = new BackgroundTaskRegistry({
      onPersist: (conversationId, state, persistence) => {
        this.enqueueBackgroundTasksPersist(conversationId, state, persistence);
      },
    });
    this.interactions = new InteractionBroker({
      kernel,
      resolveConversationId: (agentId, sessionId) =>
        this.resolveConversationIdForSession(agentId, sessionId),
    });
    this.sessionOps = new ConversationSessionOps({
      kernel,
      getRuntime: (agentId) => this.getRuntime(agentId),
      hasRuntime: (agentId) => this.hasRuntime(agentId),
      hasActiveTurn: (conversationId) => this.activeTurns.has(conversationId),
      ensureSessionOpen: (conversationId) => this.ensureSessionOpen(conversationId),
      getOpenedSessionId: (conversationId) => this.openedSessions.get(conversationId),
      registerOpenedSession: (agentId, conversationId, externalSessionId) => {
        this.markSessionAttached(agentId, conversationId, externalSessionId);
      },
    });
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    // 1. Bind Durable CapabilitiesDoc into studio-ui MCP server.
    // Ensure CapabilitiesDoc exists in SQLite before observing it.
    this.capabilitiesSnapshot = await this.kernel.getCapabilities();
    setMcpCapabilityHooks({
      isToolEnabled: (name) => this.capabilitiesSnapshot.tools[name] !== false,
      isSkillEnabled: (name) => this.capabilitiesSnapshot.skills[name] !== false,
    });
    const obs = await this.kernel.observeCapabilities({
      advance: (call) => {
        if (call.kind === "value") {
          const next = call.value;
          this.capabilitiesSnapshot = {
            tools: { ...next.tools },
            skills: { ...next.skills },
          };
          for (const [toolName, enabled] of Object.entries(next.tools)) {
            setStudioToolEnabled(toolName, Boolean(enabled));
          }
          for (const [skillName, enabled] of Object.entries(next.skills)) {
            setStudioSkillEnabled(skillName, Boolean(enabled));
          }
        }
      },
      end: () => {
        this.capabilitiesObs = null;
      },
    });
    this.capabilitiesObs = obs ?? null;

    // 2. Register the 9 single-best built-in agent runtimes.
    for (const profile of BUILTIN_AGENT_PROFILES) {
      this.registerRuntime(profile);
    }

    // 3. Overlay ACP_AGENTS_JSON env profiles & Durable CustomAgentsDoc.
    for (const envProfile of loadExtraAgentProfilesFromEnv()) {
      this.registerRuntime(envProfile);
    }
    const customRecords = await this.kernel.listCustomAgents();
    for (const rec of customRecords) {
      this.registerRuntime(customRecordToProfile(rec));
    }

    // 4. Hydrate persisted BackgroundTasksDoc snapshots (including crash-interrupted tasks).
    await this.hydratePersistedBackgroundTasks();
  }

  private async hydratePersistedBackgroundTasks(): Promise<void> {
    const catalog = await this.kernel.snapshotCatalog();
    if (!catalog) return;
    for (const row of Object.values(catalog.byId)) {
      const snap = await this.kernel.snapshotBackgroundTasks(row.conversationId);
      if (snap && snap.items.length > 0) {
        this.backgroundTasks.hydrate(row.conversationId, snap.items);
      }
    }
  }

  private enqueueBackgroundTasksPersist(
    conversationId: number,
    state: BackgroundTasksState,
    persistence: "immediate" | "deferred",
  ): void {
    if (this.shuttingDown || this.deletingConversations.has(conversationId)) return;
    const prev = this.backgroundTaskSaveChains.get(conversationId) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        if (this.shuttingDown || this.deletingConversations.has(conversationId)) return;
        await this.kernel.saveBackgroundTasks(conversationId, state, persistence);
      })
      .catch((err) => {
        console.error(
          `[RuntimeManager] Failed to persist BackgroundTasksDoc for conv ${conversationId}:`,
          err,
        );
      })
      .finally(() => {
        if (this.backgroundTaskSaveChains.get(conversationId) === next) {
          this.backgroundTaskSaveChains.delete(conversationId);
        }
      });
    this.backgroundTaskSaveChains.set(conversationId, next);
  }

  /** Wait for all in-flight BackgroundTasksDoc SQLite writes to settle. */
  async flushBackgroundTaskWrites(): Promise<void> {
    await Promise.allSettled([...this.backgroundTaskSaveChains.values()]);
  }

  private registerRuntime(profile: RuntimeAgentProfile): ManagedAgentRuntime {
    const runtime = new ManagedAgentRuntime(profile, {
      onStatusChange: (agentId, status) => {
        if (!status.connected) {
          this.handleRuntimeDisconnected(agentId);
        } else {
          this.emitAttachedSessions();
        }
        for (const listener of this.statusListeners) {
          try {
            listener(agentId, status);
          } catch (err) {
            console.warn("[RuntimeManager] Status listener error:", err);
          }
        }
      },
      onSessionEvent: (agentId, event) => this.handleSessionEvent(agentId, event),
      onSessionUpdate: (agentId, params) => this.handleSessionUpdate(agentId, params),
      onPermissionRequest: (agentId, payload) =>
        this.interactions.handlePermissionRequest(agentId, payload),
      onElicitationRequest: (agentId, payload) =>
        this.interactions.handleElicitationRequest(agentId, payload),
      onElicitationComplete: (agentId, params) =>
        this.interactions.handleElicitationComplete(agentId, params),
      onTerminalEvent: (agentId, event) => this.handleTerminalEvent(agentId, event),
    });
    this.runtimes.set(profile.id, runtime);
    return runtime;
  }

  private markSessionAttached(agentId: string, conversationId: number, externalSessionId: string): void {
    this.openedSessions.set(conversationId, externalSessionId);
    this.openedSessionAgents.set(conversationId, agentId);
    this.sessionToConversation.set(`${agentId}:${externalSessionId}`, conversationId);
    this.emitAttachedSessions();
  }

  private emitAttachedSessions(): void {
    const ids = this.listAttachedConversationIds();
    const key = ids.join(",");
    if (key === this.lastEmittedAttachedKey) return;
    this.lastEmittedAttachedKey = key;
    for (const listener of this.attachedListeners) {
      try {
        listener(ids);
      } catch (err) {
        console.warn("[RuntimeManager] Attached-sessions listener error:", err);
      }
    }
  }

  listAttachedConversationIds(): number[] {
    const ids: number[] = [];
    for (const [convId, agentId] of this.openedSessionAgents.entries()) {
      const rt = this.runtimes.get(agentId);
      if (rt?.connected && this.openedSessions.has(convId)) {
        ids.push(convId);
      }
    }
    ids.sort((a, b) => a - b);
    return ids;
  }

  onAttachedSessionsChange(listener: (ids: number[]) => void): () => void {
    this.attachedListeners.add(listener);
    return () => {
      this.attachedListeners.delete(listener);
    };
  }

  private handleRuntimeDisconnected(agentId: string): void {
    // Drop opened-session mappings for this disconnected agent so next turn re-opens/restores.
    const now = this.kernel.now();
    for (const [key, convId] of [...this.sessionToConversation.entries()]) {
      if (key.startsWith(`${agentId}:`)) {
        this.sessionToConversation.delete(key);
        revokeTerminalAccess(convId);
        this.openedSessions.delete(convId);
        this.openedSessionAgents.delete(convId);
        if (this.shuttingDown) continue;
        for (const task of this.backgroundTasks.getState(convId).items) {
          if (task.status === "running") {
            this.backgroundTasks.update(convId, task.id, (prev) => ({
              ...prev,
              status: "cancelled",
              updatedAt: now,
              completedAt: now,
              canStop: false,
              notifyOnExit: false,
              summary: prev.summary ?? "智能体连接已断开",
            }));
          }
        }
      }
    }
    this.emitAttachedSessions();
    this.interactions.cancelPendingForAgent(agentId);
  }

  // ── Runtime Catalog & Custom Agents ──

  onRuntimeStatus(listener: (agentId: string, status: AgentRuntimeStatusView) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  listRuntimes(): AgentRuntimeStatusView[] {
    return [...this.runtimes.values()].map((rt) => rt.status());
  }

  getRuntime(agentId: string): ManagedAgentRuntime {
    const rt = this.runtimes.get(agentId);
    if (!rt) {
      throw new Error(`Unknown agent runtime: "${agentId}"`);
    }
    return rt;
  }

  hasRuntime(agentId: string): boolean {
    return this.runtimes.has(agentId);
  }

  async upsertCustomAgent(record: CustomAgentRecord): Promise<AgentRuntimeStatusView> {
    const id = record.id.trim();
    if (!id) throw new Error("Custom agent id is required");
    if (!record.command.trim()) throw new Error("Custom agent command is required");

    const existing = this.runtimes.get(id);
    if (existing) {
      await existing.disconnect("Replaced by updated agent profile");
    }

    const saved = await this.kernel.upsertCustomAgent({ ...record, id });
    const rt = this.registerRuntime(customRecordToProfile(saved));
    const status = rt.status();
    for (const listener of this.statusListeners) {
      try {
        listener(id, status);
      } catch {
        // ignore listener failure
      }
    }
    return status;
  }

  async removeCustomAgent(agentId: string): Promise<boolean> {
    const existing = this.runtimes.get(agentId);
    if (!existing) return false;
    if (existing.profile.builtin) {
      throw new Error(`Cannot delete built-in agent "${agentId}"`);
    }
    await existing.disconnect("Custom agent removed");
    this.runtimes.delete(agentId);
    return this.kernel.removeCustomAgent(agentId);
  }

  discoverLocalRuntimes() {
    return discoverLocalAgentRuntimes();
  }

  fetchOfficialRegistry(signal?: AbortSignal) {
    return fetchOfficialRegistryCatalog(signal);
  }

  // ── Conversation & Session Lifecycle ──

  async createConversation(input: {
    agentId: string;
    cwd?: string | null;
    additionalDirectories?: string[];
    title?: string | null;
    codeMode?: boolean;
    approvalMode?: HostApprovalMode;
    modeId?: string | null;
    openImmediately?: boolean;
  }): Promise<{ conversationId: number; externalSessionId: string | null }> {
    const runtime = this.getRuntime(input.agentId);
    if (input.cwd) {
      const bad = dangerousRootReason(input.cwd);
      if (bad) throw new Error(bad);
      await this.kernel.recordWorkspace(input.cwd);
    }

    const { conversationId } = await this.kernel.createConversation({
      agentId: runtime.id,
      cwd: input.cwd ?? null,
      additionalDirectories: input.additionalDirectories ?? [],
      title: input.title ?? null,
      origin: "created",
      codeMode: Boolean(input.codeMode),
      approvalMode: input.approvalMode ?? "ask",
    });

    if (input.modeId?.trim()) {
      const desiredMode = input.modeId.trim();
      await this.kernel.updateMeta(conversationId, (draft) => {
        draft.modeId = desiredMode;
      });
    }

    if (input.openImmediately) {
      const opened = await this.ensureSessionOpen(conversationId);
      return { conversationId, externalSessionId: opened.externalSessionId };
    }
    return { conversationId, externalSessionId: null };
  }

  async ensureSessionOpen(
    conversationId: number,
    options?: {
      restorePolicy?: "restore-or-create" | "restore-only";
      suppressReplayUpdates?: boolean;
    },
  ): Promise<{ externalSessionId: string; restored: boolean }> {
    const meta = await this.kernel.snapshotMeta(conversationId);
    if (!meta) {
      throw new Error(`Conversation ${conversationId} does not exist`);
    }
    const runtime = this.getRuntime(meta.agentId);
    const alreadyOpen = this.openedSessions.get(conversationId);
    if (alreadyOpen && runtime.connected && alreadyOpen === meta.externalSessionId) {
      return { externalSessionId: alreadyOpen, restored: true };
    }

    const desiredModeId = meta.modeId?.trim() || null;

    const projectMcpServers = resolveActiveProjectMcpServers(meta.cwd);
    const sessionMcpServers = Array.isArray(meta.mcpServers) ? meta.mcpServers : [];
    const mergedMcpServers: unknown[] = [...projectMcpServers, ...sessionMcpServers];

    const access = prepareTerminalAccess();
    const opened = await runtime.openSession({
      terminalAccessHeader: access.header,
      cwd: meta.cwd,
      additionalDirectories: meta.additionalDirectories,
      resumeSessionId: meta.externalSessionId,
      restorePolicy: options?.restorePolicy ?? "restore-or-create",
      codeMode: meta.codeMode,
      mcpServers: mergedMcpServers,
      trustedMcpTools: meta.trustedMcpTools,
      suppressReplayUpdates: options?.suppressReplayUpdates ?? true,
    });

    const sessionId = opened.sessionId;
    access.bind(conversationId, meta.cwd);
    this.markSessionAttached(meta.agentId, conversationId, sessionId);

    // Re-apply persisted conversation mode via standard ACP `session/set_mode`
    // only when the session opened in a different mode.
    let effectiveModeId =
      typeof opened.modes?.currentModeId === "string" ? opened.modes.currentModeId : null;
    if (
      desiredModeId &&
      effectiveModeId !== desiredModeId &&
      (!opened.modes?.availableModes ||
        opened.modes.availableModes.some((m) => m.id === desiredModeId))
    ) {
      const applied = await runtime.setSessionMode(sessionId, desiredModeId);
      if (applied.ok) {
        effectiveModeId = desiredModeId;
      } else {
        console.warn(
          `[RuntimeManager] Re-applying mode "${desiredModeId}" on ${meta.agentId}:${sessionId} failed: ${applied.error.message}`,
        );
      }
    }

    const commands = await runtime.waitForAvailableCommands(sessionId, 150);
    const mergedConfigs = mergeTopLevelModelsIntoConfigOptions(
      opened.configOptions,
      opened as unknown as Record<string, unknown>,
    );
    const parsedConfigs = parseAcpConfigOptions(mergedConfigs);
    const rolledOver =
      Boolean(meta.externalSessionId) &&
      opened.openReport.requestedSessionId === meta.externalSessionId &&
      !opened.openReport.sessionRestored;

    await this.kernel.updateMeta(conversationId, (draft) => {
      draft.externalSessionId = sessionId;
      if (opened.modes) {
        const syncedModes = effectiveModeId
          ? { ...opened.modes, currentModeId: effectiveModeId }
          : opened.modes;
        draft.modes = toStrictJson(syncedModes);
        if (effectiveModeId) {
          draft.modeId = effectiveModeId;
        }
      } else if (effectiveModeId) {
        draft.modeId = effectiveModeId;
      }
      if (parsedConfigs.length > 0) {
        draft.configOptions = parsedConfigs.map((c) => toStrictJson(c));
      } else if (Array.isArray(opened.configOptions)) {
        draft.configOptions = opened.configOptions.map((c) => toStrictJson(c));
      }
      if (commands && commands.length > 0) {
        draft.availableCommands = commands.map((c) => toStrictJson(c));
      }
      draft.staleReason = rolledOver
        ? `原远端会话 ${meta.externalSessionId} 不可恢复，已自动新建会话 ${sessionId}`
        : null;
    });

    if (rolledOver) {
      await this.kernel.appendNotice(conversationId, {
        kind: "info",
        message: `原远端会话（${meta.externalSessionId}）无法恢复，已开启新远端会话（${sessionId}），历史记录已在本地保留。`,
        detail: null,
        resetsAt: null,
      });
    }

    return { externalSessionId: sessionId, restored: opened.openReport.sessionRestored };
  }

  async deleteConversation(conversationId: number, deleteRemote = false): Promise<void> {
    this.clearIdleBuffer(conversationId);
    this.backgroundTasks.clearConversation(conversationId);
    if (this.deletingConversations.has(conversationId)) throw new Error("此会话正在删除。");
    if (this.activeTurns.has(conversationId)) throw new Error("会话仍在运行，请先停止本轮再删除。");
    this.deletingConversations.add(conversationId);
    try {
      const meta = await this.kernel.snapshotMeta(conversationId);
      if (deleteRemote) {
        if (!meta?.externalSessionId) throw new Error("此会话没有可删除的外部记录。");
        const runtime = this.runtimes.get(meta.agentId);
        if (!runtime?.connected) throw new Error("智能体未连接，无法删除外部记录。");
        if (!runtime.capabilities.deleteSession) throw new Error("此智能体不支持删除外部记录。");
        try {
          await runtime.deleteSession(meta.externalSessionId);
        } catch (err) {
          throw new Error("无法确认删除外部记录，秋水中的会话未移除。", { cause: err });
        }
      }
      await this.kernel.deleteConversation(conversationId);
      if (meta?.externalSessionId) {
        this.sessionToConversation.delete(`${meta.agentId}:${meta.externalSessionId}`);
      }
      revokeTerminalAccess(conversationId);
      this.openedSessions.delete(conversationId);
      this.openedSessionAgents.delete(conversationId);
      this.projectRulesDelivered.delete(conversationId);
      this.emitAttachedSessions();
    } finally {
      this.deletingConversations.delete(conversationId);
    }
  }

  /**
   * Detach cached live session bindings for idle conversations in a workspace
   * so that newly trusted or toggled project MCP servers are injected on the next turn
   * via transparent ACP resume/reopen without interrupting running turns.
   */
  async detachIdleSessionsForWorkspace(rawCwd: string): Promise<number> {
    const targetRoot = resolveValidWorkspaceRoot(rawCwd);
    if (!targetRoot) return 0;
    let detached = 0;
    for (const [conversationId] of [...this.openedSessions]) {
      if (this.activeTurns.has(conversationId)) continue;
      const meta = await this.kernel.snapshotMeta(conversationId);
      const convRoot = resolveValidWorkspaceRoot(meta?.cwd);
      if (convRoot && convRoot === targetRoot) {
        this.openedSessions.delete(conversationId);
        this.openedSessionAgents.delete(conversationId);
        detached += 1;
      }
    }
    if (detached > 0) this.emitAttachedSessions();
    return detached;
  }

  async listRemoteSessions(agentId: string, options: AcpListSessionsOptions = {}): Promise<AcpSessionPage> {
    const runtime = this.getRuntime(agentId);
    return runtime.listSessions(options);
  }

  async importRemoteSession(
    agentId: string,
    externalSessionId: string,
    options: { cwd?: string | null; title?: string | null } = {},
  ): Promise<{ conversationId: number; importedEntries: number; reused: boolean }> {
    const existing = await this.kernel.findByExternalSession(agentId, externalSessionId);
    if (existing) {
      return { conversationId: existing.conversationId, importedEntries: 0, reused: true };
    }

    const runtime = this.getRuntime(agentId);
    const collectorKey = `${agentId}:${externalSessionId}`;
    const collector: ReplayEntryCollector = { updates: [] };
    this.replayCollectors.set(collectorKey, collector);

    try {
      const projectMcpServers = resolveActiveProjectMcpServers(options.cwd);
      const access = prepareTerminalAccess();
      const opened = await runtime.openSession({
        terminalAccessHeader: access.header,
        cwd: options.cwd ?? null,
        resumeSessionId: externalSessionId,
        restorePolicy: "restore-only",
        mcpServers: projectMcpServers,
        suppressReplayUpdates: false,
      });

      const { conversationId } = await this.kernel.createConversation({
        agentId,
        externalSessionId: opened.sessionId,
        cwd: options.cwd ?? null,
        title: options.title ?? null,
        origin: "imported",
      });

      access.bind(conversationId, options.cwd ?? null);
      this.markSessionAttached(agentId, conversationId, opened.sessionId);

      const commands = await runtime.waitForAvailableCommands(opened.sessionId, 150);
      const parsedConfigs = parseAcpConfigOptions(
        mergeTopLevelModelsIntoConfigOptions(
          opened.configOptions,
          opened as unknown as Record<string, unknown>,
        ),
      );
      await this.kernel.updateMeta(conversationId, (draft) => {
        if (opened.modes) {
          draft.modes = toStrictJson(opened.modes);
          if (typeof opened.modes.currentModeId === "string") {
            draft.modeId = opened.modes.currentModeId;
          }
        }
        if (parsedConfigs.length > 0) {
          draft.configOptions = parsedConfigs.map((c) => toStrictJson(c));
        }
        if (commands && commands.length > 0) {
          draft.availableCommands = commands.map((c) => toStrictJson(c));
        }
      });

      const folded = foldReplayedUpdatesToEntries(collector.updates, this.kernel.now());
      if (folded.length > 0) {
        await this.kernel.appendImportedEntries(conversationId, folded);
      }
      return { conversationId, importedEntries: folded.length, reused: false };
    } finally {
      this.replayCollectors.delete(collectorKey);
    }
  }

  // ── Turn Execution, Steering & Durable Inbox Auto-Drain ──

  async sendMessage(conversationId: number, input: SendMessageInput, expectedTurn?: string): Promise<SendMessageResult> {
    await this.flushIdleBuffer(conversationId);
    const meta = await this.kernel.snapshotMeta(conversationId);
    if (this.deletingConversations.has(conversationId)) throw new Error("此会话正在删除。");
    if (!meta) {
      throw new Error(`Conversation ${conversationId} does not exist`);
    }

    const blocks = normalizePromptBlocks(input);
    const images = input.images ?? [];
    const active = this.activeTurns.get(conversationId);

    if (expectedTurn && (!active || active.cancelled || active.turnId !== expectedTurn)) {
      throw new Error("原轮次已结束，消息保留在队列中");
    }
    if (active && input.delivery === "steer") {
      if (active.cancelled) throw new Error("正在停止，无法插话");
      const runtime = this.getRuntime(meta.agentId);
      if (runtime.capabilities.steering !== "inject") {
        throw new Error(`Runtime "${meta.agentId}" does not support mid-turn steering`);
      }
      const extSessionId = this.openedSessions.get(conversationId) ?? meta.externalSessionId;
      if (!extSessionId) {
        throw new Error("Cannot steer before the remote session is established");
      }
      const acpBlocks = toAcpPromptBlocks(blocks);
      const steerRes =
        acpBlocks.length > 0
          ? await runtime.steerSession(extSessionId, "", { blocks: acpBlocks })
          : await runtime.steerSession(extSessionId, input.text);
      if (!steerRes.ok) {
        throw new Error(steerRes.error.message);
      }
      await this.kernel.appendImportedEntries(conversationId, [
        {
          kind: "af.user",
          data: {
            requestId: input.requestId ?? `steer-${randomUUID()}`,
            steerTurnId: active.turnId,
            text: input.text,
            displayText: input.displayText ?? input.text,
            blocks,
            images,
            externalMessageId: null,
            createdAt: this.kernel.now(),
          },
        },
      ]);
      await this.kernel.patchLiveTurn(
        conversationId,
        (live) => {
          if (live.active && live.turnId === active.turnId) {
            live.status = "steering";
            live.statusHint = "已注入中途指令…";
          }
        },
        "immediate",
      );
      return { outcome: "steered", turnId: active.turnId };
    }

    const admitted = await this.kernel.admitPrompt(conversationId, {
      interrupt: input.delivery === "interrupt",
      requestId: input.requestId,
      text: input.text,
      displayText: input.displayText,
      blocks,
      images,
    }, () => this.draining);
    if (admitted.outcome === "queued") {
      if (admitted.interruptFor) {
        if (this.activeTurns.get(conversationId)?.turnId === admitted.interruptFor)
          await this.cancelTurn(conversationId);
        return admitted;
      }
      // Typing a new message while the active turn is blocked on an approval/form
      // cancels that pending interaction so the blocked turn can settle and drain the queue.
      // Yield briefly so Chord delivers the queued InboxDoc frame before the blocked turn drains.
      if (
        input.delivery !== "queue" &&
        !admitted.duplicate &&
        !this.draining &&
        active &&
        this.interactions.hasPendingForConversation(conversationId)
      ) {
        const timer = setTimeout(() => {
          void this.kernel
            .snapshotInbox(conversationId)
            .then((inbox) => {
              if (
                this.activeTurns.get(conversationId) === active &&
                !inbox?.paused &&
                inbox?.items.some((item) => item.submissionId === admitted.submissionId)
              ) {
                this.cancelPendingForConversation(conversationId);
              }
            })
            .catch((err) => console.warn("[RuntimeManager] queue check failed", err));
        }, 200);
        timer.unref?.();
      }
      return admitted;
    }

    if (!admitted.duplicate) {
      this.launchTurn(
        conversationId,
        meta.agentId,
        admitted.turnId,
        { text: input.text, blocks },
        {
          model: null,
          approvalMode: meta.approvalMode ?? null,
        },
      );
    }
    return {
      outcome: "started",
      turnId: admitted.turnId,
      userEntryId: admitted.userEntryId,
      duplicate: admitted.duplicate,
    };
  }

  private launchTurn(
    conversationId: number,
    agentId: string,
    turnId: string,
    input: { text: string; blocks: DurablePromptBlock[] },
    traceContext: { model?: string | null; approvalMode?: string | null } = {},
  ): void {
    // Never merge late background updates into a freshly started real turn.
    void this.flushIdleBuffer(conversationId);
    let telemetry: TurnTelemetryHandle | null = null;
    const projector = new TurnEventProjector({
      kernel: this.kernel,
      conversationId,
      turnId,
      onError: (err) => {
        console.error(`[RuntimeManager] Projector error on conv ${conversationId}:`, err);
      },
      onTelemetryEvent: (event: TurnTelemetryEvent) => {
        getObservability().recordEvent(telemetry, event);
      },
    });

    const handle: ActiveTurnHandle = {
      conversationId,
      agentId,
      turnId,
      projector,
      cancelled: false,
      promise: Promise.resolve(),
    };
    this.activeTurns.set(conversationId, handle);

    handle.promise = getObservability()
      .runTurn(
        {
          conversationId,
          turnId,
          agentId,
          model: traceContext.model,
          approvalMode: traceContext.approvalMode,
        },
        async (turnTelemetry) => {
          telemetry = turnTelemetry;
          try {
            await this.runTurnLifecycle(handle, input.text, input.blocks, turnTelemetry);
          } finally {
            telemetry = null;
          }
        },
      )
      .catch((err) => {
        console.error(`[RuntimeManager] Turn lifecycle failed on conv ${conversationId}:`, err);
      });
  }

  private async runTurnLifecycle(
    handle: ActiveTurnHandle,
    text: string,
    blocks: DurablePromptBlock[],
    telemetry: TurnTelemetryHandle,
  ): Promise<void> {
    const { conversationId, agentId, turnId, projector } = handle;
    let status: TurnEntryData["status"] = "done";
    let stopReason: string | null = "end_turn";
    let errorMessage: string | null = null;
    let errorKind: string | null = null;
    let errorNextAction: string | null = null;

    const applyCancelledOutcome = () => {
      if (handle.interruptedByShutdown) {
        status = "interrupted";
        stopReason = "interrupted";
        errorMessage = SHUTDOWN_INTERRUPTED_MESSAGE;
        errorKind = "interrupted";
        errorNextAction = "retry";
      } else {
        status = "cancelled";
        stopReason = "cancelled";
      }
    };

    try {
      const runtime = this.getRuntime(agentId);
      const { externalSessionId } = await telemetry.span(
        "autumnflow.session.ensure",
        {
          "autumnflow.conversation.id": conversationId,
          "autumnflow.turn.id": turnId,
          "autumnflow.agent.id": agentId,
        },
        () => this.ensureSessionOpen(conversationId),
      );
      if (handle.cancelled) {
        applyCancelledOutcome();
      } else {
        await this.kernel.patchLiveTurn(
          conversationId,
          (live) => {
            if (live.active && live.turnId === turnId) {
              live.status = "running";
              live.statusHint = null;
            }
          },
          "immediate",
        );

        const metaForRules = await this.kernel.snapshotMeta(conversationId);
        let rulesPrefix: string | null = null;
        if (!this.projectRulesDelivered.has(conversationId)) {
          rulesPrefix = buildProjectRulesPromptPrefix(metaForRules?.cwd);
          this.projectRulesDelivered.add(conversationId);
        }

        const rawAcpBlocks = toAcpPromptBlocks(blocks);
        const acpBlocks =
          rulesPrefix && rawAcpBlocks.length > 0
            ? [{ type: "text" as const, text: rulesPrefix }, ...rawAcpBlocks]
            : rawAcpBlocks;
        const wireText = rulesPrefix ? `${rulesPrefix}\n\n${text}` : text;
        const res = await telemetry.span(
          "autumnflow.agent.prompt",
          {
            "autumnflow.conversation.id": conversationId,
            "autumnflow.turn.id": turnId,
            "autumnflow.agent.id": agentId,
            "autumnflow.prompt.blocks": acpBlocks.length,
          },
          () =>
            acpBlocks.length > 0
              ? runtime.promptSession(externalSessionId, "", { blocks: acpBlocks })
              : runtime.promptSession(externalSessionId, wireText),
        );

        if (handle.cancelled) {
          applyCancelledOutcome();
        } else if (!res.ok) {
          const appErr: AppError = res.error;
          status = appErr.code === "CANCELLED" ? "cancelled" : "error";
          stopReason = status;
          errorMessage = appErr.message;
          errorKind = appErr.code;
          errorNextAction = appErr.nextAction ?? null;
        } else {
          const raw =
            res.value && typeof res.value === "object"
              ? (res.value as Record<string, unknown>)
              : null;
          stopReason = typeof raw?.stopReason === "string" ? raw.stopReason : "end_turn";
          if (stopReason === "cancelled" || stopReason === "canceled") {
            status = "cancelled";
          }
        }
      }
    } catch (err) {
      if (handle.cancelled) {
        applyCancelledOutcome();
      } else {
        status = "error";
        stopReason = "error";
        errorMessage = err instanceof Error ? err.message : String(err);
        errorKind =
          err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
            ? (err as { code: string }).code
            : "RUNTIME_ERROR";
        errorNextAction =
          err &&
          typeof err === "object" &&
          "nextAction" in err &&
          typeof (err as { nextAction?: unknown }).nextAction === "string"
            ? (err as { nextAction: string }).nextAction
            : null;
      }
    } finally {
      this.cancelPendingForConversation(conversationId);
      await projector.flush().catch(() => {});
      projector.dispose();

      if (handle.subagents && handle.subagents.size > 0) {
        for (const sub of handle.subagents.values()) {
          await sub.ready.catch(() => {});
          if (sub.projector) {
            await sub.projector.flush().catch(() => {});
            sub.projector.dispose();
          }
          if (sub.conversationId !== null && sub.turnId !== null) {
            await this.kernel
              .settleTurn(sub.conversationId, {
                turnId: sub.turnId,
                status,
                stopReason,
              })
              .catch(() => {});
          }
        }
        handle.subagents.clear();
      }

      try {
        const { nextTurn } = await telemetry.span(
          "autumnflow.turn.settle",
          {
            "autumnflow.conversation.id": conversationId,
            "autumnflow.turn.id": turnId,
            "autumnflow.turn.status": status,
          },
          () =>
            this.kernel.settleTurn(conversationId, {
              turnId,
              status,
              stopReason,
              errorMessage,
              errorKind,
              errorNextAction,
              shouldStartNext: () => !this.draining,
            }),
        );
        if (nextTurn) {
          this.launchTurn(conversationId, agentId, nextTurn.turn.turnId, nextTurn.prompt);
        }
      } catch (err) {
        console.error(`[RuntimeManager] settleTurn failed for conv ${conversationId}:`, err);
      }

      if (this.activeTurns.get(conversationId) === handle) {
        this.activeTurns.delete(conversationId);
      }
      if (this.activeTurns.size === 0) {
        this.notifyDrainWaiters();
      }
      telemetry.setOutcome(
        status === "done" ? "ok" : status,
        {
          "autumnflow.turn.stop.reason": stopReason ?? "unknown",
          ...(errorKind ? { "autumnflow.turn.error.kind": errorKind } : {}),
          ...(errorNextAction ? { "autumnflow.turn.error.next_action": errorNextAction } : {}),
        },
        errorMessage ? { name: errorKind ?? "RuntimeError", message: errorMessage } : null,
      );
    }
  }

  /** Wait for an active turn to settle (primarily used in tests & shutdown). */
  async waitForTurn(conversationId: number): Promise<void> {
    const active = this.activeTurns.get(conversationId);
    if (active) await active.promise;
  }

  private async resumeQueue(conversationId: number) {
    const meta = await this.kernel.snapshotMeta(conversationId);
    if (!meta || this.deletingConversations.has(conversationId)) return;
    const next = await this.kernel.beginNextQueuedTurn(conversationId, () => !this.draining);
    if (next) this.launchTurn(conversationId, meta.agentId, next.turn.turnId, next.prompt);
  }

  async changeQueue(conversationId: number, change: Parameters<AutumnFlowDurableKernel["updateQueue"]>[1]) {
    const result = await this.kernel.updateQueue(conversationId, change);
    if (!result) return false;
    if (result.interruptFor) {
      if (this.activeTurns.get(conversationId)?.turnId === result.interruptFor) await this.cancelTurn(conversationId);
    } else if (change.action === "resume" || change.action === "interrupt") {
      await this.resumeQueue(conversationId);
    }
    return true;
  }

  async steerQueuedSubmission(conversationId: number, submissionId: number): Promise<boolean> {
    const active = this.activeTurns.get(conversationId);
    if (!active || active.cancelled) return false;
    const item = await this.kernel.claimSteer(conversationId, submissionId, active.turnId);
    if (!item) return false;
    let sent = false;
    try {
      const res = await this.sendMessage(
        conversationId,
        {
          ...item,
          requestId: queuedSteerRequestId(item),
          delivery: "steer",
        },
        active.turnId,
      );
      sent = res.outcome === "steered";
      return sent;
    } finally {
      if (await this.kernel.finishSteer(conversationId, submissionId, sent)) await this.resumeQueue(conversationId);
    }
  }

  async cancelTurn(
    conversationId: number,
    options: { reason?: "cancelled" | "interrupted" } = {},
  ): Promise<void> {
    const active = this.activeTurns.get(conversationId);
    if (!active) return;
    active.cancelled = true;
    if (options.reason === "interrupted") {
      active.interruptedByShutdown = true;
    }
    await this.kernel
      .patchLiveTurn(
        conversationId,
        (live) => {
          if (live.active && live.turnId === active.turnId) {
            live.status = "cancelling";
            live.statusHint =
              options.reason === "interrupted"
                ? "后台服务正在重启，正在保存本轮进度…"
                : "正在取消本轮…";
          }
        },
        "immediate",
      )
      .catch(() => {});

    this.cancelPendingForConversation(conversationId);
    const extSessionId = this.openedSessions.get(conversationId);
    if (extSessionId && this.runtimes.has(active.agentId)) {
      await this.getRuntime(active.agentId)
        .cancelSession(extSessionId)
        .catch(() => {});
    }
  }

  // ── Native / Dialect Session Actions (delegated to ConversationSessionOps) ──

  forkConversation(
    conversationId: number,
    options: ForkConversationOptions = {},
  ): Promise<{ conversationId: number; atEntryId: number | null; externalSessionId: string | null }> {
    return this.sessionOps.forkConversation(conversationId, options);
  }

  rewindConversation(
    conversationId: number,
    options: RewindConversationOptions = {},
  ): Promise<{ result: JsonValue; dryRun: boolean }> {
    return this.sessionOps.rewindConversation(conversationId, options);
  }

  compactConversation(
    conversationId: number,
    options: CompactConversationOptions = {},
  ): Promise<{ result: JsonValue }> {
    return this.sessionOps.compactConversation(conversationId, options);
  }

  setConversationMode(conversationId: number, modeId: string): Promise<void> {
    return this.sessionOps.setConversationMode(conversationId, modeId);
  }

  setConversationApprovalMode(
    conversationId: number,
    approvalMode: HostApprovalMode,
  ): Promise<void> {
    return this.sessionOps.setConversationApprovalMode(conversationId, approvalMode);
  }

  dismissConversationPlanProposed(conversationId: number): Promise<void> {
    return this.sessionOps.dismissConversationPlanProposed(conversationId);
  }

  setConversationConfigOption(
    conversationId: number,
    configId: string,
    value: string | boolean,
  ): Promise<void> {
    return this.sessionOps.setConversationConfigOption(conversationId, configId, value);
  }

  setConversationModelVariant(
    conversationId: number,
    family: string,
    effort?: string | null,
  ): Promise<void> {
    return this.sessionOps.setConversationModelVariant(conversationId, family, effort);
  }

  getConversationModelVariants(conversationId: number): Promise<ModelVariantGroupView> {
    return this.sessionOps.getConversationModelVariants(conversationId);
  }

  setConversationTrustedMcpTools(
    conversationId: number,
    rules: TrustedMcpRule[],
  ): Promise<void> {
    return this.sessionOps.setConversationTrustedMcpTools(conversationId, rules);
  }

  readToolOutput(
    filePath: string,
    offset = 0,
    limit = 64 * 1024,
  ): Promise<{ text: string; offset: number; nextOffset: number | null; totalBytes: number }> {
    return this.sessionOps.readToolOutput(filePath, offset, limit);
  }

  terminalDisplayOutput(
    agentId: string,
    sessionId: string,
    terminalId: string,
  ): AcpTerminalOutputSnapshot {
    return this.sessionOps.terminalDisplayOutput(agentId, sessionId, terminalId);
  }

  // ── Background Tasks Registry & Auto-Wakeup Controls ──

  getBackgroundTasks(conversationId: number): BackgroundTasksState {
    return this.backgroundTasks.getState(conversationId);
  }

  onBackgroundTasks(listener: BackgroundTasksListener): () => void {
    return this.backgroundTasks.onChange(listener);
  }

  setBackgroundTaskNotify(
    conversationId: number,
    taskId: string,
    notifyOnExit: boolean,
  ): boolean {
    const updated = this.backgroundTasks.update(conversationId, taskId, (prev) => ({
      ...prev,
      notifyOnExit: prev.status === "running" ? notifyOnExit : false,
      updatedAt: this.kernel.now(),
    }));
    return updated !== null;
  }

  stopBackgroundTask(conversationId: number, taskId: string): boolean {
    const task = this.backgroundTasks.get(conversationId, taskId);
    if (!task || task.status !== "running" || task.kind !== "terminal" || !task.terminalId) {
      return false;
    }
    const agentId = this.openedSessionAgents.get(conversationId);
    const externalSessionId = this.openedSessions.get(conversationId);
    if (!agentId || !externalSessionId) return false;
    const runtime = this.runtimes.get(agentId);
    if (!runtime) return false;
    return runtime.killTerminalByUser(externalSessionId, task.terminalId);
  }

  dismissBackgroundTask(conversationId: number, taskId: string): boolean {
    if (taskId === "*") {
      return this.backgroundTasks.remove(conversationId, "*");
    }
    const task = this.backgroundTasks.get(conversationId, taskId);
    if (!task || task.status === "running") return false;
    return this.backgroundTasks.remove(conversationId, taskId);
  }

  private handleTerminalEvent(agentId: string, event: HostTerminalEvent): void {
    const convId = this.resolveConversationIdForSession(agentId, event.sessionId);
    if (convId === null) return;
    const taskId = `terminal:${event.terminalId}`;

    if (event.type === "started") {
      const fullCommand = [event.command, ...event.args].filter(Boolean).join(" ").trim();
      this.backgroundTasks.upsert(convId, {
        id: taskId,
        kind: "terminal",
        title: formatTerminalTitle(event.command, event.args),
        command: fullCommand || null,
        status: "running",
        startedAt: event.startedAt,
        updatedAt: event.startedAt,
        completedAt: null,
        exitCode: null,
        signal: null,
        summary: null,
        preview: null,
        notifyOnExit: false,
        canStop: true,
        terminalId: event.terminalId,
        childConversationId: null,
      });
      return;
    }

    const existing = this.backgroundTasks.get(convId, taskId);
    const isActiveTurn = this.activeTurns.has(convId);
    if (isActiveTurn && !existing?.notifyOnExit) {
      this.backgroundTasks.remove(convId, taskId);
      return;
    }

    const status: BackgroundTaskStatus = event.killedByUser
      ? "cancelled"
      : event.exitCode === 0
      ? "completed"
      : "failed";
    const shouldWakeup = Boolean(existing?.notifyOnExit && !event.killedByUser);
    const preview = truncateTaskPreview(event.output);
    const summary = event.killedByUser
      ? "已手动终止"
      : event.exitCode === 0
      ? "命令执行完成 (exit 0)"
      : event.exitCode !== null
      ? `命令退出码 ${event.exitCode}`
      : event.signal
      ? `收到信号 ${event.signal}`
      : "命令已退出";

    const updated =
      this.backgroundTasks.update(convId, taskId, (prev) => ({
        ...prev,
        status,
        updatedAt: event.completedAt,
        completedAt: event.completedAt,
        exitCode: event.exitCode,
        signal: event.signal,
        summary,
        preview,
        canStop: false,
        notifyOnExit: false,
      })) ??
      this.backgroundTasks.upsert(convId, {
        id: taskId,
        kind: "terminal",
        title: "后台命令",
        command: null,
        status,
        startedAt: event.completedAt,
        updatedAt: event.completedAt,
        completedAt: event.completedAt,
        exitCode: event.exitCode,
        signal: event.signal,
        summary,
        preview,
        notifyOnExit: false,
        canStop: false,
        terminalId: event.terminalId,
        childConversationId: null,
      });

    if (!isActiveTurn) {
      void this.kernel
        .appendSystem(convId, {
          text: `后台命令「${updated.title}」${summary}`,
          kind: "background_task",
        })
        .catch((err) => {
          console.error(
            `[RuntimeManager] Failed to persist background terminal completion for conv ${convId}:`,
            err,
          );
        });
    }

    if (shouldWakeup) {
      void this.triggerBackgroundWakeup(convId, updated, event.output);
    }
  }

  private async triggerBackgroundWakeup(
    conversationId: number,
    task: BackgroundTaskItem,
    fullOutput?: string | null,
  ): Promise<void> {
    if (this.draining || this.deletingConversations.has(conversationId)) return;
    const prompt = buildBackgroundWakeupPrompt(task, fullOutput);
    try {
      await this.sendMessage(conversationId, {
        requestId: `bg-wakeup-${task.id}-${task.completedAt ?? this.kernel.now()}`,
        text: prompt.text,
        displayText: prompt.displayText,
        delivery: "auto",
      });
    } catch (err) {
      console.error(
        `[RuntimeManager] Background wakeup failed for conv ${conversationId} task ${task.id}:`,
        err,
      );
      void this.kernel
        .appendSystem(conversationId, {
          text: `后台任务「${task.title}」自动唤醒会话失败：${err instanceof Error ? err.message : String(err)}`,
          kind: "background_task",
        })
        .catch(() => {});
    }
  }

  // ── Inbound Event Routing from AcpClientEngine ──

  private resolveConversationIdForSession(agentId: string, sessionId: string | undefined): number | null {
    if (!sessionId) return null;
    return this.sessionToConversation.get(`${agentId}:${sessionId}`) ?? null;
  }

  private handleSessionEvent(agentId: string, event: AcpSessionEvent): void {
    const sessionId = "sessionId" in event && typeof event.sessionId === "string" ? event.sessionId : undefined;
    const convId = this.resolveConversationIdForSession(agentId, sessionId);
    if (convId === null) return;

    const active = this.activeTurns.get(convId);
    if (event.type === "subagent_update") {
      this.trackSubagentBackgroundTask(convId, event, Boolean(active));
    }

    if (active) {
      active.projector.handleSessionEvent(event);
      return;
    }

    if (event.type === "subagent_update") {
      const state = event.state || "";
      const terminal = /done|complete|finish|error|cancel|fail/i.test(state);
      if (event.summary || terminal) {
        const label = event.label || event.agentId;
        const summary = event.summary ? `：${event.summary}` : "";
        void this.kernel.appendSystem(convId, {
          text: `后台子智能体 ${label} ${state || "已完成"}${summary}`,
          kind: "subagent",
        }).catch((err) => {
          console.error(`[RuntimeManager] Failed to persist idle subagent update for conv ${convId}:`, err);
        });
      }
      return;
    }

    // Outside an active turn, still sync config_options / provider_notice into Durable meta.
    if (event.type === "config_options") {
      void this.kernel
        .updateMeta(convId, (draft) => {
          draft.configOptions = event.options.map((o) => toStrictJson(o));
        })
        .catch(() => {});
    }
  }

  private handleSessionUpdate(agentId: string, params: Record<string, unknown>): void {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
    if (sessionId) {
      const collector = this.replayCollectors.get(`${agentId}:${sessionId}`);
      if (collector) {
        collector.updates.push(params);
        return;
      }
    }

    const convId = this.resolveConversationIdForSession(agentId, sessionId);
    if (convId === null) return;

    const update =
      params.update && typeof params.update === "object"
        ? (params.update as Record<string, unknown>)
        : params;
    const updateMeta =
      update._meta && typeof update._meta === "object" && !Array.isArray(update._meta)
        ? (update._meta as Record<string, unknown>)
        : null;
    const childSessionMeta =
      updateMeta?.["opencode/child-session"] &&
      typeof updateMeta["opencode/child-session"] === "object" &&
      !Array.isArray(updateMeta["opencode/child-session"])
        ? (updateMeta["opencode/child-session"] as Record<string, unknown>)
        : null;

    const active = this.activeTurns.get(convId);
    if (
      childSessionMeta &&
      typeof childSessionMeta.id === "string" &&
      childSessionMeta.id.trim() &&
      typeof childSessionMeta.parentID === "string" &&
      childSessionMeta.parentID.trim()
    ) {
      const childInfo = {
        childExternalId: childSessionMeta.id.trim(),
        parentExternalId: childSessionMeta.parentID.trim(),
        title:
          typeof childSessionMeta.title === "string" && childSessionMeta.title.trim()
            ? childSessionMeta.title.trim()
            : null,
      };
      if (active) {
        this.routeChildSessionUpdate(agentId, convId, active, childInfo, params);
      } else {
        this.routeIdleChildSessionUpdate(agentId, convId, childInfo, update);
      }
      return;
    }

    if (active) {
      active.projector.handleRawUpdate(params);
      return;
    }

    if (this.captureIdleUpdate(convId, update)) return;

    // Idle-time metadata updates (mode, config_options, available_commands, title).
    const kind = String(update.sessionUpdate ?? update.type ?? "");
    if (kind === "current_mode_update" && typeof update.currentModeId === "string") {
      const modeId = update.currentModeId;
      void this.kernel
        .updateMeta(convId, (draft) => {
          syncMetaModeId(draft, modeId);
        })
        .catch(() => {});
    } else if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
      const options = update.configOptions.map((o) => toStrictJson(o));
      const derivedMode = extractModeFromConfigOptions(options);
      void this.kernel
        .updateMeta(convId, (draft) => {
          draft.configOptions = options;
          if (derivedMode) {
            syncMetaModeId(draft, derivedMode);
          }
        })
        .catch(() => {});
    } else if (kind === "available_commands_update" && Array.isArray(update.availableCommands)) {
      const cmds = update.availableCommands.map((c) => toStrictJson(c));
      void this.kernel.updateMeta(convId, (draft) => { draft.availableCommands = cmds; }).catch(() => {});
    } else if (kind === "session_info_update" && typeof update.title === "string" && update.title.trim()) {
      const title = update.title.trim();
      void this.kernel.updateMeta(convId, (draft) => { draft.title = title; }).catch(() => {});
    }
  }

  /**
   * Preserve content that arrives after the prompt turn has settled.
   *
   * ACP normally scopes session/update to a prompt turn, but background agents
   * and Codex item/completed notifications can arrive late. Dropping them makes
   * the UI lose real work, so buffer them into a synthetic assistant turn and
   * commit it after a short quiet period.
   */
  private captureIdleUpdate(conversationId: number, update: Record<string, unknown>): boolean {
    const kind = String(update.sessionUpdate ?? update.type ?? "");
    const now = this.kernel.now();

    if (kind === "agent_message_item") {
      const phase = typeof update.phase === "string" ? update.phase : "";
      const messageId = typeof update.messageId === "string" ? update.messageId : null;
      if (messageId && this.wasIdleMessageCompleted(conversationId, messageId)) return true;
      if (phase === "started") {
        const buffer = this.ensureIdleBuffer(conversationId);
        buffer.lastAt = now;
        this.syncIdleStreamBackgroundTask(conversationId, buffer);
        return true;
      }
      if (phase !== "completed") return false;
      const text = typeof update.text === "string" ? update.text : "";
      const buffer = this.ensureIdleBuffer(conversationId);
      buffer.messageId = messageId;
      if (text) buffer.text = text;
      if (messageId) this.markIdleMessageCompleted(conversationId, messageId);
      this.syncIdleStreamBackgroundTask(conversationId, buffer);
      this.scheduleIdleFlush(conversationId, buffer, 0);
      return true;
    }

    if (kind === "agent_message_chunk") {
      const messageId = typeof update.messageId === "string" ? update.messageId : null;
      if (messageId && this.wasIdleMessageCompleted(conversationId, messageId)) return true;
      const text = extractTextFromContent(update.content ?? update.text);
      if (!text) return true;
      const buffer = this.ensureIdleBuffer(conversationId);
      buffer.messageId = messageId;
      buffer.text += text;
      buffer.lastAt = now;
      this.syncIdleStreamBackgroundTask(conversationId, buffer);
      this.scheduleIdleFlush(conversationId, buffer, IDLE_UPDATE_FLUSH_MS);
      return true;
    }

    if (kind === "agent_thought_chunk") {
      const text = extractTextFromContent(update.content ?? update.text);
      if (!text) return true;
      const buffer = this.ensureIdleBuffer(conversationId);
      buffer.thought += text;
      buffer.lastAt = now;
      this.syncIdleStreamBackgroundTask(conversationId, buffer);
      this.scheduleIdleFlush(conversationId, buffer, IDLE_UPDATE_FLUSH_MS);
      return true;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const buffer = this.ensureIdleBuffer(conversationId);
      this.captureIdleToolCall(buffer, update, now);
      buffer.lastAt = now;
      this.syncIdleStreamBackgroundTask(conversationId, buffer);
      this.scheduleIdleFlush(conversationId, buffer, IDLE_UPDATE_FLUSH_MS);
      return true;
    }

    return false;
  }

  private captureIdleToolCall(buffer: IdleUpdateBuffer, update: Record<string, unknown>, now: number): void {
    const id =
      (typeof update.toolCallId === "string" && update.toolCallId) ||
      (typeof update.id === "string" && update.id) ||
      `bg-tool-${randomUUID()}`;
    const previous = buffer.toolCalls.get(id);
    const rawStatus = typeof update.status === "string" ? update.status : previous?.status ?? "running";
    const status: DurableToolCall["status"] =
      rawStatus === "pending" ||
      rawStatus === "in_progress" ||
      rawStatus === "running" ||
      rawStatus === "completed" ||
      rawStatus === "failed" ||
      rawStatus === "cancelled"
        ? rawStatus
        : "running";
    const terminal = status === "completed" || status === "failed" || status === "cancelled";
    const title =
      (typeof update.title === "string" && update.title) ||
      (typeof update.name === "string" && update.name) ||
      previous?.title ||
      "后台工具调用";
    buffer.toolCalls.set(id, {
      id,
      title,
      kind: typeof update.kind === "string" ? update.kind : previous?.kind ?? null,
      name: typeof update.name === "string" ? update.name : previous?.name ?? null,
      status,
      startedAt: previous?.startedAt ?? now,
      completedAt: terminal ? now : null,
      rawInput: toStrictJson(update.rawInput ?? previous?.rawInput ?? null),
      locations: previous?.locations ?? [],
      rawOutput: toStrictJson(update.rawOutput ?? previous?.rawOutput ?? null),
      rawError: toStrictJson(update.rawError ?? previous?.rawError ?? null),
      content: previous?.content ?? [],
      outputOverflow: null,
      exitCode:
        typeof update.exitCode === "number"
          ? update.exitCode
          : previous?.exitCode ?? null,
      subagentId: previous?.subagentId ?? null,
      subagentLabel: previous?.subagentLabel ?? null,
    });
  }

  private ensureIdleBuffer(conversationId: number): IdleUpdateBuffer {
    const existing = this.idleBuffers.get(conversationId);
    if (existing) return existing;
    const now = this.kernel.now();
    const buffer: IdleUpdateBuffer = {
      text: "",
      thought: "",
      startedAt: now,
      lastAt: now,
      timer: null,
      messageId: null,
      toolCalls: new Map(),
    };
    this.idleBuffers.set(conversationId, buffer);
    return buffer;
  }

  private scheduleIdleFlush(conversationId: number, buffer: IdleUpdateBuffer, delayMs: number): void {
    if (buffer.timer) clearTimeout(buffer.timer);
    buffer.timer = setTimeout(() => {
      buffer.timer = null;
      void this.flushIdleBuffer(conversationId);
    }, delayMs);
    buffer.timer.unref?.();
  }

  private async flushIdleBuffer(conversationId: number): Promise<void> {
    const buffer = this.idleBuffers.get(conversationId);
    if (!buffer) return;
    this.idleBuffers.delete(conversationId);
    if (buffer.timer) clearTimeout(buffer.timer);
    this.backgroundTasks.remove(conversationId, "idle-stream");
    if (!buffer.text.trim() && !buffer.thought.trim() && buffer.toolCalls.size === 0) return;

    const now = this.kernel.now();
    const data: TurnEntryData = {
      turnId: `bg-${randomUUID()}`,
      externalTurnId: null,
      userEntryId: null,
      status: "done",
      stopReason: "background",
      errorMessage: null,
      errorKind: null,
      errorNextAction: null,
      text: buffer.text,
      progressText: null,
      thought: buffer.thought || null,
      thoughtTiming: buffer.thought
        ? { startedAt: buffer.startedAt, completedAt: now }
        : null,
      toolCalls: [...buffer.toolCalls.values()],
      plan: [],
      contentBlocks: [],
      artifacts: [],
      images: [],
      usage: null,
      model: null,
      mode: null,
      startedAt: buffer.startedAt,
      completedAt: now,
    };
    try {
      await this.kernel.appendImportedEntries(conversationId, [{ kind: "af.turn", data }]);
    } catch (err) {
      console.error(`[RuntimeManager] Failed to persist idle background message for conv ${conversationId}:`, err);
    }

    const parentRef = this.idleChildParentTasks.get(conversationId);
    if (parentRef) {
      this.idleChildParentTasks.delete(conversationId);
      const prevParentTask = this.backgroundTasks.get(
        parentRef.parentConversationId,
        parentRef.taskId,
      );
      const shouldWakeup = Boolean(prevParentTask?.notifyOnExit);
      const updated = this.backgroundTasks.update(
        parentRef.parentConversationId,
        parentRef.taskId,
        (prev) => ({
          ...prev,
          status: "completed",
          updatedAt: now,
          completedAt: now,
          summary: "后台子会话已完成输出",
          preview: truncateTaskPreview(buffer.text || buffer.thought || prev.preview),
          notifyOnExit: false,
        }),
      );
      if (shouldWakeup && updated) {
        void this.triggerBackgroundWakeup(
          parentRef.parentConversationId,
          updated,
          buffer.text || buffer.thought || null,
        );
      }
    }
  }

  private clearIdleBuffer(conversationId: number): void {
    const buffer = this.idleBuffers.get(conversationId);
    if (buffer?.timer) clearTimeout(buffer.timer);
    this.idleBuffers.delete(conversationId);
    this.completedIdleMessages.delete(conversationId);
    this.backgroundTasks.remove(conversationId, "idle-stream");
  }

  private syncIdleStreamBackgroundTask(conversationId: number, buffer: IdleUpdateBuffer): void {
    const toolList = [...buffer.toolCalls.values()];
    const latestTool = toolList.length > 0 ? toolList[toolList.length - 1] : null;
    const preview = truncateTaskPreview(
      buffer.text || buffer.thought || (latestTool ? `工具：${latestTool.title}` : null),
    );
    const title =
      latestTool && !buffer.text.trim()
        ? `后台执行：${latestTool.title}`
        : "正在接收后台消息";
    this.backgroundTasks.upsert(
      conversationId,
      {
        id: "idle-stream",
        kind: "background_stream",
        title,
        command: null,
        status: "running",
        startedAt: buffer.startedAt,
        updatedAt: buffer.lastAt,
        completedAt: null,
        exitCode: null,
        signal: null,
        summary: toolList.length > 0 ? `${toolList.length} 个后台工具调用` : null,
        preview,
        notifyOnExit: false,
        canStop: false,
        terminalId: null,
        childConversationId: null,
      },
      "deferred",
    );
  }

  private trackSubagentBackgroundTask(
    conversationId: number,
    event: Extract<AcpSessionEvent, { type: "subagent_update" }>,
    isActiveTurn: boolean,
  ): void {
    const taskId = `subagent:${event.agentId}`;
    const state = event.state || "";
    const terminal = /done|complete|finish|error|cancel|fail/i.test(state);
    const now = this.kernel.now();
    const existing = this.backgroundTasks.get(conversationId, taskId);
    const label = event.label || existing?.title || event.agentId;

    if (!terminal) {
      this.backgroundTasks.upsert(conversationId, {
        id: taskId,
        kind: "subagent",
        title: label,
        command: null,
        status: "running",
        startedAt: existing?.startedAt ?? now,
        updatedAt: now,
        completedAt: null,
        exitCode: null,
        signal: null,
        summary: event.summary ?? existing?.summary ?? (state || "运行中"),
        preview: truncateTaskPreview(event.summary ?? existing?.preview),
        notifyOnExit: existing?.notifyOnExit ?? false,
        canStop: false,
        terminalId: null,
        childConversationId: existing?.childConversationId ?? null,
      });
      return;
    }

    if (isActiveTurn && !existing?.notifyOnExit) {
      this.backgroundTasks.remove(conversationId, taskId);
      return;
    }

    const status: BackgroundTaskStatus = /cancel/i.test(state)
      ? "cancelled"
      : /error|fail/i.test(state)
      ? "failed"
      : "completed";
    const shouldWakeup = Boolean(existing?.notifyOnExit && existing.status === "running");
    const updated = this.backgroundTasks.upsert(conversationId, {
      id: taskId,
      kind: "subagent",
      title: label,
      command: null,
      status,
      startedAt: existing?.startedAt ?? now,
      updatedAt: now,
      completedAt: now,
      exitCode: null,
      signal: null,
      summary: event.summary ?? existing?.summary ?? (state || "已完成"),
      preview: truncateTaskPreview(event.summary ?? existing?.preview),
      notifyOnExit: false,
      canStop: false,
      terminalId: null,
      childConversationId: existing?.childConversationId ?? null,
    });
    if (shouldWakeup) {
      void this.triggerBackgroundWakeup(conversationId, updated, event.summary ?? null);
    }
  }

  private routeIdleChildSessionUpdate(
    agentId: string,
    parentConversationId: number,
    child: { childExternalId: string; parentExternalId: string; title: string | null },
    update: Record<string, unknown>,
  ): void {
    const key = `${agentId}:${child.childExternalId}`;
    let pending = this.idleChildConversations.get(key);
    if (!pending) {
      pending = (async () => {
        const parentMeta = await this.kernel.snapshotMeta(parentConversationId);
        const found = await this.kernel.findByExternalSession(agentId, child.childExternalId);
        if (found) {
          if (child.title && !found.title) {
            await this.kernel
              .updateMeta(found.conversationId, (draft) => {
                draft.title = child.title;
              })
              .catch(() => {});
          }
          return found.conversationId;
        }
        const created = await this.kernel.createConversation({
          agentId,
          externalSessionId: child.childExternalId,
          cwd: parentMeta?.cwd ?? null,
          title: child.title,
          origin: "subagent",
          parentConversationId,
          parentExternalSessionId: child.parentExternalId,
        });
        return created.conversationId;
      })();
      this.idleChildConversations.set(key, pending);
      void pending.catch(() => {
        this.idleChildConversations.delete(key);
      });
    }

    void pending
      .then((childConvId) => {
        const handled = this.captureIdleUpdate(childConvId, update);
        if (!handled) return;
        const now = this.kernel.now();
        const taskId = `subagent:${child.childExternalId}`;
        this.idleChildParentTasks.set(childConvId, { parentConversationId, taskId });
        const existing = this.backgroundTasks.get(parentConversationId, taskId);
        const textHint = extractTextFromContent(update.content ?? update.text);
        this.backgroundTasks.upsert(parentConversationId, {
          id: taskId,
          kind: "subagent",
          title: child.title || existing?.title || `子会话 ${child.childExternalId.slice(0, 8)}`,
          command: null,
          status: "running",
          startedAt: existing?.startedAt ?? now,
          updatedAt: now,
          completedAt: null,
          exitCode: null,
          signal: null,
          summary: existing?.summary ?? "后台子会话输出中",
          preview: truncateTaskPreview(textHint || existing?.preview),
          notifyOnExit: existing?.notifyOnExit ?? false,
          canStop: false,
          terminalId: null,
          childConversationId: childConvId,
        });
      })
      .catch((err) => {
        console.error(
          `[RuntimeManager] Idle child session route failed for parent conv ${parentConversationId}:`,
          err,
        );
      });
  }

  private wasIdleMessageCompleted(conversationId: number, messageId: string): boolean {
    return this.completedIdleMessages.get(conversationId)?.has(messageId) ?? false;
  }

  private markIdleMessageCompleted(conversationId: number, messageId: string): void {
    let set = this.completedIdleMessages.get(conversationId);
    if (!set) {
      set = new Set();
      this.completedIdleMessages.set(conversationId, set);
    }
    set.add(messageId);
    if (set.size > MAX_COMPLETED_IDLE_MESSAGES) {
      const oldest = set.values().next().value;
      if (oldest) set.delete(oldest);
    }
  }

  private async flushAllIdleBuffers(): Promise<void> {
    await Promise.allSettled([...this.idleBuffers.keys()].map((id) => this.flushIdleBuffer(id)));
  }

  private routeChildSessionUpdate(
    agentId: string,
    parentConversationId: number,
    active: ActiveTurnHandle,
    child: { childExternalId: string; parentExternalId: string; title: string | null },
    params: Record<string, unknown>,
  ): void {
    const map = (active.subagents ??= new Map<string, ActiveSubagentTurn>());
    const existing = map.get(child.childExternalId);
    if (existing) {
      if (existing.projector) {
        existing.projector.handleRawUpdate(params);
      } else {
        existing.pending.push(params);
      }
      return;
    }

    const slot: ActiveSubagentTurn = {
      childExternalId: child.childExternalId,
      conversationId: null,
      turnId: null,
      projector: null,
      pending: [params],
      ready: Promise.resolve(),
    };
    map.set(child.childExternalId, slot);

    slot.ready = (async () => {
      const parentMeta = await this.kernel.snapshotMeta(parentConversationId);
      const found = await this.kernel.findByExternalSession(agentId, child.childExternalId);
      let childConvId: number;
      if (found) {
        childConvId = found.conversationId;
        if (child.title && !found.title) {
          await this.kernel.updateMeta(childConvId, (draft) => {
            draft.title = child.title;
          });
        }
      } else {
        const created = await this.kernel.createConversation({
          agentId,
          externalSessionId: child.childExternalId,
          cwd: parentMeta?.cwd ?? null,
          title: child.title,
          origin: "subagent",
          parentConversationId,
          parentExternalSessionId: child.parentExternalId,
        });
        childConvId = created.conversationId;
      }

      const begun = await this.kernel.beginTurn(childConvId, {
        text: "",
        displayText: "",
        blocks: [],
        omitUserEntry: true,
      });

      const childProjector = new TurnEventProjector({
        kernel: this.kernel,
        conversationId: childConvId,
        turnId: begun.turnId,
        onError: (err) => {
          console.error(`[RuntimeManager] Subagent projector error on conv ${childConvId}:`, err);
        },
      });

      slot.conversationId = childConvId;
      slot.turnId = begun.turnId;
      slot.projector = childProjector;

      for (const buffered of slot.pending.splice(0)) {
        childProjector.handleRawUpdate(buffered);
      }
      await childProjector.flush().catch(() => {});
    })().catch((err) => {
      console.error(`[RuntimeManager] Failed to route subagent update (${child.childExternalId}):`, err);
    });
  }

  respondPermission(
    conversationId: number,
    permissionId: string,
    outcome: AcpPermissionOutcome,
  ): Promise<boolean> {
    return this.interactions.respondPermission(conversationId, permissionId, outcome);
  }

  respondElicitation(
    conversationId: number,
    elicitationId: string,
    response: AcpElicitationResponse,
  ): Promise<boolean> {
    return this.interactions.respondElicitation(conversationId, elicitationId, response);
  }

  private cancelPendingForConversation(conversationId: number): void {
    this.interactions.cancelPendingForConversation(conversationId);
  }

  // ── Durable Boot Recovery, Drain & Graceful Shutdown ──

  isDraining(): boolean {
    return this.draining;
  }

  /**
   * Enter graceful drain mode: stop starting new turns (queue incoming prompts
   * into Durable `InboxDoc`) and let already-running turns finish naturally.
   */
  beginDrain(): void {
    this.draining = true;
    if (this.activeTurns.size === 0) {
      this.notifyDrainWaiters();
    }
  }

  /** Wait until all currently active turns finish (or `timeoutMs` expires). */
  async waitForIdle(timeoutMs = 300_000): Promise<boolean> {
    if (this.activeTurns.size === 0) return true;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (idle: boolean) => {
        if (settled) return;
        settled = true;
        this.drainWaiters.delete(onIdle);
        if (timer) clearTimeout(timer);
        resolve(idle);
      };
      const onIdle = () => done(true);
      this.drainWaiters.add(onIdle);
      const timer =
        timeoutMs > 0 && Number.isFinite(timeoutMs)
          ? setTimeout(() => done(this.activeTurns.size === 0), timeoutMs)
          : null;
      timer?.unref?.();
    });
  }

  private notifyDrainWaiters(): void {
    for (const waiter of [...this.drainWaiters]) {
      waiter();
    }
  }

  /**
   * Resume durable work persisted across a daemon restart:
   * - Non-interrupted conversations with queued `InboxDoc` items (e.g. queued
   *   during a `--drain` upgrade) automatically begin draining immediately.
   * - Conversations whose latest turn ended as `interrupted` never skip ahead
   *   to queued follow-ups out-of-order; if `autoResumeInterrupted` is enabled,
   *   a continuation turn starts first and subsequent inbox items drain after it.
   */
  async resumePersistedWork(
    options: ResumePersistedWorkOptions = {},
  ): Promise<ResumePersistedWorkReport> {
    const report: ResumePersistedWorkReport = {
      drainedConversations: [],
      resumedConversations: [],
      deferredInboxConversations: [],
      circuitBrokenConversations: [],
    };
    if (this.draining) return report;

    const autoDrainInbox = options.autoDrainInbox ?? true;
    const autoResumeInterrupted = parseAutoResumeEnabled(options.autoResumeInterrupted);
    const maxAutoResumeAttempts = parseMaxAutoResumeAttempts(options.maxAutoResumeAttempts);
    const maxInterruptedAgeMs = options.maxInterruptedAgeMs ?? DEFAULT_MAX_INTERRUPTED_AGE_MS;
    const recoveredSet = new Set(options.recoveredConversations ?? []);
    const recoveredBgSet = new Set(options.recoveredBackgroundTaskConversations ?? []);
    const now = this.kernel.now();

    const catalog = await this.kernel.snapshotCatalog();
    if (!catalog) return report;
    for (const row of Object.values(catalog.byId)) {
      if (this.draining) break;
      if (row.origin === "subagent") continue;
      const convId = row.conversationId;
      if (this.activeTurns.has(convId)) continue;
      if (!this.runtimes.has(row.agentId)) continue;

      const inbox = await this.kernel.snapshotInbox(convId);
      // A crash between dispatch and acknowledgement has ambiguous delivery.
      // Keep the item visible and require an explicit decision before replay.
      if (inbox?.steeringId) await this.kernel.finishSteer(convId, inbox.steeringId, false);
      const nextQueued = inbox?.items[0] ?? null;
      const bgItems = this.backgroundTasks.getState(convId).items;
      const interruptedBgTasks = bgItems.filter(
        (item) =>
          item.status === "interrupted" &&
          (item.kind === "terminal" || item.kind === "subagent" || Boolean(item.preview)),
      );
      const hasInterruptedBg = interruptedBgTasks.length > 0;

      let latestTurn: TurnEntryData | null = null;
      let latestTurnInterrupted = recoveredSet.has(convId);
      let recentEntries: Awaited<ReturnType<AutumnFlowDurableKernel["readEntriesWindow"]>>["entries"] = [];
      if (latestTurnInterrupted || hasInterruptedBg || nextQueued || autoResumeInterrupted) {
        const tail = await this.kernel.readEntriesWindow(convId, { limit: 12 });
        recentEntries = tail.entries;
        for (let i = tail.entries.length - 1; i >= 0; i -= 1) {
          const entry = tail.entries[i];
          if (entry.kind === "af.notice") continue;
          if (entry.kind === "af.turn") {
            latestTurn = entry.data;
            if (entry.data.status === "interrupted") {
              latestTurnInterrupted = true;
            }
          }
          break;
        }
      }

      if (latestTurnInterrupted) {
        const interruptedAt = latestTurn?.completedAt ?? latestTurn?.startedAt ?? row.updatedAt;
        const withinRecencyWindow =
          recoveredSet.has(convId) || (Number.isFinite(interruptedAt) && now - interruptedAt <= maxInterruptedAgeMs);

        if (autoResumeInterrupted && withinRecencyWindow) {
          const consecutiveAutoResumes = countConsecutiveInterruptedAutoResumes(recentEntries);
          if (consecutiveAutoResumes >= maxAutoResumeAttempts) {
            console.warn(
              `[RuntimeManager] Auto-resume circuit breaker tripped for conv ${convId} after ${consecutiveAutoResumes} consecutive interrupted recoveries; awaiting manual resume.`,
            );
            report.circuitBrokenConversations.push(convId);
            if (nextQueued) report.deferredInboxConversations.push(convId);
            continue;
          }

          let resumePrompt = latestTurn
            ? buildAutoResumePrompt(recentEntries, latestTurn)
            : "上一轮因后台进程异常中断，系统已在进程重启后自动恢复执行。请基于当前会话上下文继续完成剩余任务。";
          if (hasInterruptedBg) {
            resumePrompt = `${resumePrompt}\n\n${buildInterruptedBackgroundResumePrompt(interruptedBgTasks)}`;
            for (const task of interruptedBgTasks) {
              this.backgroundTasks.update(convId, task.id, (prev) => ({
                ...prev,
                notifyOnExit: false,
                summary: "因重启中断，已随主轮次自动唤醒续跑",
                updatedAt: now,
              }));
            }
          }
          try {
            const prompt: BeginTurnInput = {
              requestId: `auto-resume-${convId}-${latestTurn?.turnId ?? "latest"}`,
              text: resumePrompt,
              displayText: "继续执行（崩溃重启后自动恢复）",
              blocks: [{ type: "text", text: resumePrompt }],
            };
            const turn = await this.kernel.beginTurn(convId, prompt);
            if (!turn.duplicate) {
              this.launchTurn(convId, row.agentId, turn.turnId, prompt);
              report.resumedConversations.push(convId);
            }
          } catch (err) {
            console.warn(`[RuntimeManager] Auto-resume failed for conv ${convId}:`, err);
          }
        } else if (nextQueued) {
          report.deferredInboxConversations.push(convId);
        }
        continue;
      }

      if (hasInterruptedBg) {
        const latestBgInterruptedAt = Math.max(
          ...interruptedBgTasks.map((t) => t.completedAt ?? t.updatedAt ?? t.startedAt),
        );
        const withinRecencyWindow =
          recoveredBgSet.has(convId) ||
          (Number.isFinite(latestBgInterruptedAt) && now - latestBgInterruptedAt <= maxInterruptedAgeMs);

        if (autoResumeInterrupted && withinRecencyWindow) {
          const consecutiveAutoResumes = countConsecutiveInterruptedAutoResumes(recentEntries);
          if (consecutiveAutoResumes >= maxAutoResumeAttempts) {
            console.warn(
              `[RuntimeManager] Background auto-resume circuit breaker tripped for conv ${convId} after ${consecutiveAutoResumes} consecutive interrupted recoveries; awaiting manual resume.`,
            );
            report.circuitBrokenConversations.push(convId);
            if (nextQueued) report.deferredInboxConversations.push(convId);
            continue;
          }

          let originalGoal = "";
          for (let i = recentEntries.length - 1; i >= 0; i -= 1) {
            const entry = recentEntries[i];
            if (entry.kind === "af.user" && !entry.data.requestId?.startsWith("auto-resume-")) {
              originalGoal = entry.data.text.trim();
              break;
            }
          }
          const resumeKey = interruptedBgTasks
            .map((t) => `${t.id}@${t.completedAt ?? t.updatedAt}`)
            .sort()
            .join(",");
          const resumePrompt = buildInterruptedBackgroundResumePrompt(interruptedBgTasks, originalGoal);
          try {
            const prompt: BeginTurnInput = {
              requestId: `auto-resume-bg-${convId}-${resumeKey}`,
              text: resumePrompt,
              displayText: "继续执行（后台任务崩溃中断后自动恢复）",
              blocks: [{ type: "text", text: resumePrompt }],
            };
            const turn = await this.kernel.beginTurn(convId, prompt);
            if (!turn.duplicate) {
              for (const task of interruptedBgTasks) {
                this.backgroundTasks.update(convId, task.id, (prev) => ({
                  ...prev,
                  notifyOnExit: false,
                  summary: "因重启中断，已自动唤醒续跑",
                  updatedAt: now,
                }));
              }
              this.launchTurn(convId, row.agentId, turn.turnId, prompt);
              report.resumedConversations.push(convId);
              continue;
            }
          } catch (err) {
            console.warn(`[RuntimeManager] Background task auto-resume failed for conv ${convId}:`, err);
            continue;
          }
        }
      }

      if (autoDrainInbox && nextQueued) {
        try {
          const nextTurn = await this.kernel.beginNextQueuedTurn(convId, () => !this.draining);
          if (nextTurn) {
            this.launchTurn(convId, row.agentId, nextTurn.turn.turnId, nextTurn.prompt);
            report.drainedConversations.push(convId);
          }
        } catch (err) {
          console.warn(`[RuntimeManager] Boot inbox drain failed for conv ${convId}:`, err);
        }
      }
    }

    return report;
  }

  inspectActiveWork(): ActiveWorkSummary {
    return {
      runningConversations: [...this.activeTurns.keys()],
      activeTurns: this.activeTurns.size,
      pendingPermissions: this.interactions.pendingPermissionCount,
      pendingElicitations: this.interactions.pendingElicitationCount,
      connectedAgents: [...this.runtimes.values()]
        .filter((rt) => rt.connected)
        .map((rt) => rt.id),
      draining: this.draining,
    };
  }

  private resolveRuntimeAccountProvider(agentId: string): {
    runtime: ManagedAgentRuntime;
    provider: AccountProviderId;
  } {
    const runtime = this.getRuntime(agentId);
    const provider = resolveAccountProvider(
      runtime.profile.id,
      runtime.profile.runtimeId,
      runtime.profile.command,
    );
    if (!provider) {
      throw new Error(`智能体 "${agentId}" 暂不支持托管多账号切换`);
    }
    return { runtime, provider };
  }

  getAgentAccounts(agentId: string): AgentAccountsSnapshot {
    const { provider } = this.resolveRuntimeAccountProvider(agentId);
    const { activeAccountId, accounts } = this.accountsStore.listAccounts(provider);
    return {
      agentId,
      provider,
      supportedModes: supportedSignInModesFor(provider),
      activeAccountId,
      accounts,
      flow: this.signInManager.getFlow(agentId),
      canSaveCurrentSnapshot: this.accountsStore.canSaveCurrentSnapshot(provider),
    };
  }

  async selectAgentAccount(agentId: string, accountId: string): Promise<AgentAccountsSnapshot> {
    const { runtime, provider } = this.resolveRuntimeAccountProvider(agentId);
    this.accountsStore.selectAccount(provider, accountId);
    await runtime.reconnectAfterAccountChange(`Switched ${provider} account to ${accountId}`);
    return this.getAgentAccounts(agentId);
  }

  createAgentAccount(agentId: string, label?: string): AgentAccountsSnapshot {
    const { provider } = this.resolveRuntimeAccountProvider(agentId);
    if (provider !== "codex" && provider !== "opencode") {
      throw new Error("Antigravity 请先通过「Google 登录 / 换号」添加账号");
    }
    this.accountsStore.createManagedProfile(provider, label);
    return this.getAgentAccounts(agentId);
  }

  saveCurrentAgentAccount(agentId: string, label?: string): AgentAccountsSnapshot {
    const { provider } = this.resolveRuntimeAccountProvider(agentId);
    if (provider !== "antigravity") {
      throw new Error("仅 Antigravity 支持保存当前本机凭据快照");
    }
    const saved = this.accountsStore.saveCurrentAntigravitySnapshot(label);
    if (!saved) {
      throw new Error("未检测到可读的本机 Antigravity 凭据文件（若使用系统钥匙串，请直接点击「Google 登录 / 换号」）。");
    }
    return this.getAgentAccounts(agentId);
  }

  async deleteAgentAccount(agentId: string, accountId: string): Promise<AgentAccountsSnapshot> {
    const { runtime, provider } = this.resolveRuntimeAccountProvider(agentId);
    const wasActive = this.accountsStore.getActiveAccountId(provider) === accountId;
    this.accountsStore.deleteAccount(provider, accountId);
    if (wasActive) {
      await runtime.reconnectAfterAccountChange(`Deleted active ${provider} account`);
    }
    return this.getAgentAccounts(agentId);
  }

  startAgentSignIn(
    agentId: string,
    opts: { mode?: SignInMode; accountId?: string; label?: string } = {},
  ): { snapshot: AgentAccountsSnapshot; terminal?: { ptyId: string; cwd: string } } {
    const { runtime, provider } = this.resolveRuntimeAccountProvider(agentId);
    const supported = supportedSignInModesFor(provider);
    const mode = opts.mode && supported.includes(opts.mode) ? opts.mode : supported[0]!;

    if (provider === "opencode") {
      const targetAccountId =
        opts.accountId?.trim() ||
        (opts.label?.trim()
          ? this.accountsStore.createManagedProfile("opencode", opts.label).id
          : this.accountsStore.getActiveAccountId("opencode"));
      const signInEnv = this.accountsStore.resolveSignInEnv("opencode", targetAccountId);
      const terminal = runtime.startManagedTerminalAuth(["auth", "login"], signInEnv, {
        provider: "opencode",
        accountId: targetAccountId,
      });
      return { snapshot: this.getAgentAccounts(agentId), terminal };
    }

    let targetAccountId = opts.accountId?.trim() || "";
    if (provider === "codex" && !targetAccountId) {
      targetAccountId = this.accountsStore.createManagedProfile("codex", opts.label).id;
    } else if (!targetAccountId) {
      targetAccountId = SYSTEM_DEFAULT_ACCOUNT_ID;
    }

    this.signInManager.start({
      agentId,
      provider,
      command: runtime.profile.command,
      baseEnv: { ...process.env, ...runtime.profile.env },
      mode: mode as Exclude<SignInMode, "terminal">,
      accountId: targetAccountId,
      onSignedIn: async () => {
        await runtime.reconnectAfterAccountChange(`Signed in ${provider} account`);
      },
    });
    return { snapshot: this.getAgentAccounts(agentId) };
  }

  submitAgentSignInCode(agentId: string, flowId: string, code: string): AgentAccountsSnapshot {
    this.resolveRuntimeAccountProvider(agentId);
    this.signInManager.submitCode(agentId, flowId, code);
    return this.getAgentAccounts(agentId);
  }

  cancelAgentSignIn(agentId: string, flowId?: string): AgentAccountsSnapshot {
    this.resolveRuntimeAccountProvider(agentId);
    this.signInManager.cancel(agentId, flowId);
    return this.getAgentAccounts(agentId);
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.signInManager.dispose();
    await this.flushAllIdleBuffers();
    await this.flushBackgroundTaskWrites();
    this.capabilitiesObs?.detach();
    this.capabilitiesObs = null;

    for (const convId of [...this.activeTurns.keys()]) {
      await this.cancelTurn(convId, { reason: "interrupted" }).catch(() => {});
    }
    await Promise.allSettled([...this.activeTurns.values()].map((t) => t.promise));
    await Promise.allSettled(
      [...this.runtimes.values()].map((rt) => rt.disconnect("Gateway shutting down")),
    );
    this.sessionToConversation.clear();
    for (const id of this.openedSessions.keys()) revokeTerminalAccess(id);
    this.openedSessions.clear();
    this.openedSessionAgents.clear();
    this.idleChildConversations.clear();
    this.idleChildParentTasks.clear();
    this.backgroundTasks.clearAll();
    this.emitAttachedSessions();
    this.interactions.clear();
  }
}
