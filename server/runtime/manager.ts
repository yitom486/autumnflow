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
import { normalizeAcpMcpServers } from "../universal/mcp-config";
import {
  buildProjectRulesPromptPrefix,
  resolveActiveProjectMcpServers,
  resolveValidWorkspaceRoot,
} from "../universal/project-extensions";
import { randomUUID } from "node:crypto";
import {
  mergeTopLevelModelsIntoConfigOptions,
  parseAcpConfigOptions,
  type AcpConfigOption,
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
  isPendingPermissionExpired,
  queuedSteerRequestId,
  syncMetaModeId,
  toStrictJson,
  type AgentModelVariantPref,
  type BackgroundTasksState,
  type CapabilitiesState,
  type CustomAgentRecord,
  type DurablePromptBlock,
  type HostApprovalMode,
  type JsonValue,
  type TrustedMcpRule,
  type TurnEntryData,
} from "../../shared/durable-types";
import {
  AutumnFlowDurableKernel,
  TurnEventProjector,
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
import type { BackgroundTasksListener } from "./background-tasks";
import {
  InteractionBroker,
  buildPersistedPermissionResumePrompt,
  isRejectedPermissionOutcome,
  summarizePendingPermission,
} from "./interaction-broker";
import {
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
import type {
  AgentAccountsSnapshot,
  SignInMode,
} from "../../shared/agent-accounts";
import { getManagedAccountsStore, type ManagedAccountsStore } from "./accounts-store";
import { HostSignInManager } from "./host-sign-in";
import { IdleUpdateRouter, type ActiveSubagentTurn } from "./manager-idle-updates";
import { BackgroundTaskTracker } from "./manager-background-tracker";
import {
  SHUTDOWN_INTERRUPTED_MESSAGE,
  resumePersistedWork as resumePersistedWorkImpl,
} from "./manager-resume";
import { RuntimeAccountController } from "./manager-accounts";
import { buildMcpDiagnostics, type McpDiagnosticsSnapshot } from "./mcp-diagnostics";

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

interface ActiveTurnHandle {
  conversationId: number;
  agentId: string;
  turnId: string;
  projector: TurnEventProjector;
  subagents?: Map<string, ActiveSubagentTurn>;
  cancelled: boolean;
  /** True when cancellation came from daemon/host shutdown rather than an explicit user stop. */
  interruptedByShutdown?: boolean;
  /** True when an in-flight permission was detached due to shutdown/runtime loss and should stay persisted. */
  preservePendingPermissionsOnSettle?: boolean;
  promise: Promise<void>;
}

interface ReplayEntryCollector {
  updates: Record<string, unknown>[];
}

export interface RuntimeManagerIdleOptions {
  /** Auto-disconnect idle connected agent runtimes after this many ms (`0` disables). Default: 15 min. */
  runtimeIdleTtlMs?: number;
  /** Auto-close idle opened remote sessions after this many ms (`0` disables). Default: 20 min. */
  sessionIdleTtlMs?: number;
  /** Max simultaneously opened remote sessions per runtime (`0` disables cap). Default: 12. */
  maxOpenSessionsPerRuntime?: number;
  /** Periodic idle-reap interval in ms (`0` disables timer). Default: 60s. */
  sweepIntervalMs?: number;
}

export interface IdleReapReport {
  closedSessions: number[];
  disconnectedRuntimes: string[];
}

const DEFAULT_RUNTIME_IDLE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_SESSION_IDLE_TTL_MS = 20 * 60 * 1000;
const DEFAULT_MAX_OPEN_SESSIONS_PER_RUNTIME = 4;
const DEFAULT_IDLE_SWEEP_INTERVAL_MS = 60 * 1000;

function readNonNegativeIntEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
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
  /** `conversationId` -> effective MCP servers fingerprint applied when opened */
  private readonly openedSessionMcpFingerprints = new Map<number, string>();
  /** `conversationId` -> last activity timestamp (ms) for idle remote-session reaping */
  private readonly sessionLastActiveAt = new Map<number, number>();
  /** `agentId` -> last activity timestamp (ms) for idle runtime subprocess reaping */
  private readonly runtimeLastActiveAt = new Map<string, number>();
  /** Conversations that already received `.agents/rules` injection in this runtime lifecycle */
  private readonly projectRulesDelivered = new Set<number>();
  private readonly attachedListeners = new Set<(ids: number[]) => void>();
  private lastEmittedAttachedKey = "";
  /** Temporary replay collectors for `importRemoteSession` */
  private readonly replayCollectors = new Map<string, ReplayEntryCollector>();

  private readonly activeTurns = new Map<number, ActiveTurnHandle>();
  private readonly deletingConversations = new Set<number>();
  private readonly backgroundTracker: BackgroundTaskTracker;
  private readonly idleRouter: IdleUpdateRouter;
  private readonly interactions: InteractionBroker;
  private readonly sessionOps: ConversationSessionOps;
  private readonly accountController: RuntimeAccountController;
  readonly accountsStore: ManagedAccountsStore;
  readonly signInManager: HostSignInManager;

  private readonly runtimeIdleTtlMs: number;
  private readonly sessionIdleTtlMs: number;
  private readonly maxOpenSessionsPerRuntime: number;
  private readonly sweepIntervalMs: number;
  private idleSweepTimer: ReturnType<typeof setInterval> | null = null;
  private idleSweepInFlight: Promise<IdleReapReport> | null = null;

  private capabilitiesSnapshot: CapabilitiesState = { tools: {}, skills: {} };
  private capabilitiesObs: Observation<Readonly<CapabilitiesState>> | null = null;
  private initialized = false;
  private draining = false;
  private shuttingDown = false;
  private readonly drainWaiters = new Set<() => void>();

  constructor(kernel: AutumnFlowDurableKernel, idleOptions: RuntimeManagerIdleOptions = {}) {
    this.kernel = kernel;
    this.runtimeIdleTtlMs =
      idleOptions.runtimeIdleTtlMs ??
      readNonNegativeIntEnv(process.env.AUTUMNFLOW_RUNTIME_IDLE_TTL_MS, DEFAULT_RUNTIME_IDLE_TTL_MS);
    this.sessionIdleTtlMs =
      idleOptions.sessionIdleTtlMs ??
      readNonNegativeIntEnv(process.env.AUTUMNFLOW_SESSION_IDLE_TTL_MS, DEFAULT_SESSION_IDLE_TTL_MS);
    this.maxOpenSessionsPerRuntime =
      idleOptions.maxOpenSessionsPerRuntime ??
      readNonNegativeIntEnv(
        process.env.AUTUMNFLOW_MAX_OPEN_SESSIONS,
        DEFAULT_MAX_OPEN_SESSIONS_PER_RUNTIME,
      );
    this.sweepIntervalMs =
      idleOptions.sweepIntervalMs ?? DEFAULT_IDLE_SWEEP_INTERVAL_MS;
    this.accountsStore = getManagedAccountsStore();
    this.signInManager = new HostSignInManager(this.accountsStore);
    this.backgroundTracker = new BackgroundTaskTracker({
      kernel,
      isShuttingDown: () => this.shuttingDown,
      isDraining: () => this.draining,
      isDeleting: (conversationId) => this.deletingConversations.has(conversationId),
      hasActiveTurn: (conversationId) => this.activeTurns.has(conversationId),
      resolveConversationIdForSession: (agentId, sessionId) =>
        this.resolveConversationIdForSession(agentId, sessionId),
      sendWakeupMessage: (conversationId, input) => this.sendMessage(conversationId, input),
    });
    this.idleRouter = new IdleUpdateRouter({
      kernel,
      backgroundTasks: this.backgroundTracker.registry,
      triggerBackgroundWakeup: (conversationId, task, fullOutput) =>
        this.backgroundTracker.triggerWakeup(conversationId, task, fullOutput),
    });
    this.interactions = new InteractionBroker({
      kernel,
      resolveConversationId: (agentId, sessionId) =>
        this.resolveConversationIdForSession(agentId, sessionId),
      onPermissionPreserved: (conversationId) => {
        const active = this.activeTurns.get(conversationId);
        if (active && (!active.cancelled || active.interruptedByShutdown)) {
          active.preservePendingPermissionsOnSettle = true;
        }
      },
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
    this.accountController = new RuntimeAccountController({
      accountsStore: this.accountsStore,
      signInManager: this.signInManager,
      getRuntime: (agentId) => this.getRuntime(agentId),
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

    // 4. Hydrate persisted BackgroundTasksDoc snapshots (including crash-interrupted tasks)
    // and prune any persisted permissions that exceeded their 24h TTL while offline.
    await this.backgroundTracker.hydratePersistedTasks();
    await this.kernel.pruneExpiredPermissions().catch((err) => {
      console.warn("[RuntimeManager] Boot expired permission prune failed:", err);
    });

    // 5. Start periodic idle resource reclamation & 24h persisted permission TTL sweep.
    this.startIdleSweeper();
  }

  private startIdleSweeper(): void {
    if (this.idleSweepTimer || this.sweepIntervalMs <= 0) return;
    const reapIdleEnabled =
      this.runtimeIdleTtlMs > 0 ||
      this.sessionIdleTtlMs > 0 ||
      this.maxOpenSessionsPerRuntime > 0;
    this.idleSweepTimer = setInterval(() => {
      if (this.shuttingDown) return;
      void this.kernel.pruneExpiredPermissions().catch((err) => {
        console.warn("[RuntimeManager] Expired permission sweep failed:", err);
      });
      if (reapIdleEnabled) {
        void this.reapIdleResources().catch((err) => {
          console.warn("[RuntimeManager] Idle resource sweep failed:", err);
        });
      }
    }, this.sweepIntervalMs);
    this.idleSweepTimer.unref?.();
  }

  private touchRuntime(agentId: string, now = this.kernel.now()): void {
    this.runtimeLastActiveAt.set(agentId, now);
  }

  private touchSession(conversationId: number, agentId?: string, now = this.kernel.now()): void {
    this.sessionLastActiveAt.set(conversationId, now);
    const resolvedAgent = agentId ?? this.openedSessionAgents.get(conversationId);
    if (resolvedAgent) {
      this.runtimeLastActiveAt.set(resolvedAgent, now);
    }
  }

  private hasRunningBackgroundTasks(conversationId: number): boolean {
    return this.backgroundTracker
      .getState(conversationId)
      .items.some((task) => task.status === "running");
  }

  private isConversationBusy(conversationId: number): boolean {
    return (
      this.activeTurns.has(conversationId) ||
      this.interactions.hasPendingForConversation(conversationId) ||
      this.hasRunningBackgroundTasks(conversationId)
    );
  }

  private isRuntimeBusy(agentId: string): boolean {
    for (const active of this.activeTurns.values()) {
      if (active.agentId === agentId) return true;
    }
    if (this.interactions.hasPendingForAgent(agentId)) return true;
    for (const [convId, ownerAgent] of this.openedSessionAgents.entries()) {
      if (ownerAgent === agentId && this.hasRunningBackgroundTasks(convId)) return true;
    }
    return false;
  }

  /**
   * Reclaim idle remote sessions (TTL + per-runtime LRU cap) and disconnect
   * idle agent subprocesses with zero active turns, pending interactions, or
   * running background tasks. Safe to invoke on demand or from tests.
   */
  async reapIdleResources(now = this.kernel.now()): Promise<IdleReapReport> {
    if (this.shuttingDown) return { closedSessions: [], disconnectedRuntimes: [] };
    if (this.idleSweepInFlight) return this.idleSweepInFlight;

    this.idleSweepInFlight = (async (): Promise<IdleReapReport> => {
      const closedSessions: number[] = [];
      const disconnectedRuntimes: string[] = [];

      // 1. Evict idle or over-cap opened remote sessions (per runtime).
      const byRuntime = new Map<string, Array<{ convId: number; extSessionId: string; lastActive: number }>>();
      for (const [convId, extSessionId] of this.openedSessions.entries()) {
        const agentId = this.openedSessionAgents.get(convId);
        if (!agentId) continue;
        const lastActive = this.sessionLastActiveAt.get(convId) ?? now;
        let list = byRuntime.get(agentId);
        if (!list) {
          list = [];
          byRuntime.set(agentId, list);
        }
        list.push({ convId, extSessionId, lastActive });
      }

      const toEvict = new Map<number, { agentId: string; extSessionId: string }>();
      for (const [agentId, list] of byRuntime.entries()) {
        const survivors: typeof list = [];
        for (const item of list) {
          if (
            this.sessionIdleTtlMs > 0 &&
            now - item.lastActive >= this.sessionIdleTtlMs &&
            !this.isConversationBusy(item.convId)
          ) {
            toEvict.set(item.convId, { agentId, extSessionId: item.extSessionId });
          } else {
            survivors.push(item);
          }
        }

        if (this.maxOpenSessionsPerRuntime > 0 && survivors.length > this.maxOpenSessionsPerRuntime) {
          const evictable = survivors
            .filter((item) => !this.isConversationBusy(item.convId))
            .sort((a, b) => a.lastActive - b.lastActive);
          let excess = survivors.length - this.maxOpenSessionsPerRuntime;
          for (const item of evictable) {
            if (excess <= 0) break;
            toEvict.set(item.convId, { agentId, extSessionId: item.extSessionId });
            excess -= 1;
          }
        }
      }

      for (const [convId, { agentId, extSessionId }] of toEvict.entries()) {
        if (this.isConversationBusy(convId)) continue;
        const rt = this.runtimes.get(agentId);
        if (rt?.connected) {
          await rt.closeSession(extSessionId).catch(() => {});
        }
        this.openedSessions.delete(convId);
        this.openedSessionAgents.delete(convId);
        this.openedSessionMcpFingerprints.delete(convId);
        this.sessionLastActiveAt.delete(convId);
        this.sessionToConversation.delete(`${agentId}:${extSessionId}`);
        revokeTerminalAccess(convId);
        closedSessions.push(convId);
      }
      if (closedSessions.length > 0) {
        this.emitAttachedSessions();
      }

      // 2. Disconnect idle connected agent runtimes to free subprocess + MCP RAM.
      if (this.runtimeIdleTtlMs > 0) {
        for (const rt of this.runtimes.values()) {
          if (!rt.connected) continue;
          if (this.isRuntimeBusy(rt.id)) continue;
          let lastActive = this.runtimeLastActiveAt.get(rt.id) ?? 0;
          for (const [convId, ownerAgent] of this.openedSessionAgents.entries()) {
            if (ownerAgent === rt.id) {
              const sAt = this.sessionLastActiveAt.get(convId) ?? 0;
              if (sAt > lastActive) lastActive = sAt;
            }
          }
          if (lastActive === 0) {
            this.touchRuntime(rt.id, now);
            continue;
          }
          if (now - lastActive >= this.runtimeIdleTtlMs) {
            await rt.disconnect("Idle timeout (resource reclamation)").catch(() => {});
            this.runtimeLastActiveAt.delete(rt.id);
            disconnectedRuntimes.push(rt.id);
          }
        }
      }

      return { closedSessions, disconnectedRuntimes };
    })().finally(() => {
      this.idleSweepInFlight = null;
    });

    return this.idleSweepInFlight;
  }

  /** Wait for all in-flight BackgroundTasksDoc SQLite writes to settle. */
  async flushBackgroundTaskWrites(): Promise<void> {
    await this.backgroundTracker.flushWrites();
  }

  private registerRuntime(profile: RuntimeAgentProfile): ManagedAgentRuntime {
    const runtime = new ManagedAgentRuntime(profile, {
      onStatusChange: (agentId, status) => {
        if (!status.connected) {
          this.handleRuntimeDisconnected(agentId);
        } else {
          this.touchRuntime(agentId);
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
      onTerminalEvent: (agentId, event) => {
        this.touchRuntime(agentId);
        this.backgroundTracker.handleTerminalEvent(agentId, event);
      },
    });
    this.runtimes.set(profile.id, runtime);
    return runtime;
  }

  private markSessionAttached(agentId: string, conversationId: number, externalSessionId: string): void {
    this.openedSessions.set(conversationId, externalSessionId);
    this.openedSessionAgents.set(conversationId, agentId);
    this.sessionToConversation.set(`${agentId}:${externalSessionId}`, conversationId);
    this.touchSession(conversationId, agentId);
    this.emitAttachedSessions();
    if (this.maxOpenSessionsPerRuntime > 0) {
      let openCount = 0;
      for (const owner of this.openedSessionAgents.values()) {
        if (owner === agentId) openCount += 1;
      }
      if (openCount > this.maxOpenSessionsPerRuntime) {
        void this.reapIdleResources().catch(() => {});
      }
    }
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
    this.runtimeLastActiveAt.delete(agentId);
    // Drop opened-session mappings for this disconnected agent so next turn re-opens/restores.
    for (const [key, convId] of [...this.sessionToConversation.entries()]) {
      if (key.startsWith(`${agentId}:`)) {
        this.sessionToConversation.delete(key);
        revokeTerminalAccess(convId);
        this.openedSessions.delete(convId);
        this.openedSessionAgents.delete(convId);
        this.openedSessionMcpFingerprints.delete(convId);
        this.sessionLastActiveAt.delete(convId);
        if (this.shuttingDown) continue;
        this.backgroundTracker.cancelRunningForConversation(convId, "智能体连接已断开");
      }
    }
    this.emitAttachedSessions();
    const affectedConversations = this.interactions.cancelPendingForAgent(agentId, {
      preserveDurablePermissions: true,
    });
    for (const convId of affectedConversations) {
      const active = this.activeTurns.get(convId);
      if (active && (!active.cancelled || active.interruptedByShutdown)) {
        active.preservePendingPermissionsOnSettle = true;
      }
    }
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
    mcpServers?: unknown[];
    title?: string | null;
    codeMode?: boolean;
    approvalMode?: HostApprovalMode;
    modeId?: string | null;
    configValues?: Record<string, string | boolean>;
    modelVariant?: AgentModelVariantPref | null;
    openImmediately?: boolean;
  }): Promise<{ conversationId: number; externalSessionId: string | null }> {
    const runtime = this.getRuntime(input.agentId);
    if (input.cwd) {
      const bad = dangerousRootReason(input.cwd);
      if (bad) throw new Error(bad);
      await this.kernel.recordWorkspace(input.cwd);
    }

    const normalizedSessionMcps =
      Array.isArray(input.mcpServers) && input.mcpServers.length > 0
        ? normalizeAcpMcpServers(input.mcpServers, { source: "session", allowReserved: false }).servers
        : [];

    const savedPref = await this.kernel.getAgentPref(runtime.id);
    const effectiveApprovalMode: HostApprovalMode =
      input.approvalMode ?? savedPref?.approvalMode ?? "ask";
    const effectiveModeId = input.modeId?.trim() || savedPref?.modeId || null;
    const effectiveConfigValues: Record<string, string | boolean> = {
      ...(savedPref?.configValues ?? {}),
      ...(input.configValues ?? {}),
    };
    const effectiveModelVariant =
      input.modelVariant !== undefined ? input.modelVariant : (savedPref?.modelVariant ?? null);

    const { conversationId } = await this.kernel.createConversation({
      agentId: runtime.id,
      cwd: input.cwd ?? null,
      additionalDirectories: input.additionalDirectories ?? [],
      mcpServers: normalizedSessionMcps,
      title: input.title ?? null,
      origin: "created",
      codeMode: Boolean(input.codeMode),
      approvalMode: effectiveApprovalMode,
      modeId: effectiveModeId,
      desiredConfigValues:
        Object.keys(effectiveConfigValues).length > 0 ? effectiveConfigValues : undefined,
      desiredModelVariant: effectiveModelVariant,
    });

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
    const effectiveCwd = meta.cwd?.trim() || runtime.profile.defaultCwd?.trim() || null;
    const projectMcpServers = resolveActiveProjectMcpServers(effectiveCwd);
    const sessionMcpServers = Array.isArray(meta.mcpServers) ? meta.mcpServers : [];

    if (alreadyOpen && runtime.connected && alreadyOpen === meta.externalSessionId) {
      const desiredPlan = await runtime.planSessionMcpServers({
        mcpLayers: {
          project: projectMcpServers,
          session: sessionMcpServers,
        },
        useStudioCodeMode: Boolean(meta.codeMode),
      });
      const appliedFingerprint = this.openedSessionMcpFingerprints.get(conversationId);
      if (!appliedFingerprint || appliedFingerprint === desiredPlan.fingerprint) {
        this.touchSession(conversationId, meta.agentId);
        return { externalSessionId: alreadyOpen, restored: true };
      }
      // Effective MCP config drifted (e.g. `.agents/mcp.json` or global `mcp.json` changed on disk,
      // or project trust/toggles changed). Actively close/unsubscribe the live runtime session
      // before resuming so runtimes like Codex app-server reload the updated `config.mcp_servers`.
      await runtime.closeSession(alreadyOpen).catch(() => {});
      this.openedSessions.delete(conversationId);
      this.openedSessionAgents.delete(conversationId);
      this.openedSessionMcpFingerprints.delete(conversationId);
      this.emitAttachedSessions();
    }

    const desiredModeId = meta.modeId?.trim() || null;

    const access = prepareTerminalAccess();
    const opened = await runtime.openSession({
      terminalAccessHeader: access.header,
      cwd: meta.cwd,
      additionalDirectories: meta.additionalDirectories,
      resumeSessionId: meta.externalSessionId,
      restorePolicy: options?.restorePolicy ?? "restore-or-create",
      codeMode: meta.codeMode,
      mcpLayers: {
        project: projectMcpServers,
        session: sessionMcpServers,
      },
      trustedMcpTools: meta.trustedMcpTools,
      suppressReplayUpdates: options?.suppressReplayUpdates ?? true,
    });

    const sessionId = opened.sessionId;
    access.bind(conversationId, meta.cwd);
    this.openedSessionMcpFingerprints.set(conversationId, opened.mcpReport.appliedFingerprint);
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
    let parsedConfigs = parseAcpConfigOptions(mergedConfigs);
    const desiredConfigMap: Record<string, string | boolean> = {};
    if (meta.desiredConfigValues) {
      Object.assign(desiredConfigMap, meta.desiredConfigValues);
    } else if (Array.isArray(meta.configOptions) && meta.configOptions.length > 0) {
      // Legacy pre-upgrade conversations have no `desiredConfigValues` yet, but
      // already persisted their previous `configOptions` snapshot. Preserve those
      // selections across CLI/gateway restarts instead of letting defaults overwrite them.
      for (const prevOpt of parseAcpConfigOptions(meta.configOptions)) {
        if (
          prevOpt.configId &&
          (typeof prevOpt.currentValue === "string" || typeof prevOpt.currentValue === "boolean")
        ) {
          desiredConfigMap[prevOpt.configId] = prevOpt.currentValue;
        }
      }
    }
    if (desiredModeId && effectiveModeId !== desiredModeId && !("mode" in desiredConfigMap)) {
      desiredConfigMap.mode = desiredModeId;
    }
    if (
      parsedConfigs.length > 0 &&
      (meta.desiredModelVariant || Object.keys(desiredConfigMap).length > 0)
    ) {
      parsedConfigs = await this.replayDesiredConfigOptions(
        runtime,
        meta.agentId,
        sessionId,
        parsedConfigs,
        meta.desiredModelVariant ?? null,
        desiredConfigMap,
        effectiveModeId === desiredModeId ? new Set(["mode"]) : new Set(),
      );
      const modeFromConfigs = extractModeFromConfigOptions(
        parsedConfigs.map((c) => toStrictJson(c)),
      );
      if (modeFromConfigs) {
        effectiveModeId = modeFromConfigs;
      }
    }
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

  /**
   * Re-apply a conversation's persisted model variant and configOptions onto a
   * newly opened or reconnected remote ACP session, validating each option
   * against the session's live schema so retired models never break open.
   */
  private async replayDesiredConfigOptions(
    runtime: ManagedAgentRuntime,
    agentId: string,
    sessionId: string,
    initialConfigs: AcpConfigOption[],
    desiredVariant: AgentModelVariantPref | null,
    desiredConfigValues: Record<string, string | boolean>,
    skipConfigIds: Set<string> = new Set(),
  ): Promise<AcpConfigOption[]> {
    let currentConfigs = initialConfigs;
    const appliedConfigIds = new Set<string>(skipConfigIds);

    const applyUpdatedConfigs = (
      resValue: unknown,
      fallbackConfigId: string,
      fallbackValue: string | boolean,
    ) => {
      const updated =
        resValue && typeof resValue === "object" && "configOptions" in (resValue as Record<string, unknown>)
          ? parseAcpConfigOptions((resValue as { configOptions?: unknown }).configOptions)
          : [];
      if (updated.length > 0) {
        currentConfigs = updated;
      } else {
        currentConfigs = currentConfigs.map((opt) =>
          opt.configId === fallbackConfigId ? { ...opt, currentValue: fallbackValue } : opt,
        );
      }
    };

    // 1. Replay grouped model family + reasoning effort variant first (e.g. Gemini Neon + Extra).
    if (desiredVariant) {
      const variants = runtime.computeModelVariants(currentConfigs);
      if (variants.supported && variants.configId) {
        const family = variants.families.find((f) => f.id === desiredVariant.family);
        if (family) {
          const desiredEffort =
            desiredVariant.effort && family.efforts.some((e) => e.value === desiredVariant.effort)
              ? desiredVariant.effort
              : family.efforts.length === 0
                ? null
                : family.defaultEffort;
          const alreadySelected =
            variants.currentFamily === family.id &&
            (desiredEffort == null || variants.currentEffort === desiredEffort);
          if (alreadySelected) {
            appliedConfigIds.add(variants.configId);
          } else {
            const resolved = runtime.resolveModelVariant(currentConfigs, family.id, desiredEffort);
            const applied = await runtime.setSessionModelVariant(
              sessionId,
              currentConfigs,
              family.id,
              desiredEffort,
            );
            if (applied.ok) {
              appliedConfigIds.add(variants.configId);
              if (resolved) {
                applyUpdatedConfigs(applied.value, resolved.configId, resolved.value);
              }
            } else {
              console.warn(
                `[RuntimeManager] Re-applying model variant "${family.id}/${desiredEffort ?? "default"}" on ${agentId}:${sessionId} failed: ${applied.error.message}`,
              );
            }
          }
        }
      }
    }

    // 2. Replay remaining explicit configValues (standalone model, thinking, permission, toggles).
    for (const [configId, desiredValue] of Object.entries(desiredConfigValues)) {
      if (appliedConfigIds.has(configId)) continue;
      const opt = currentConfigs.find((c) => c.configId === configId);
      if (!opt) continue;
      if (opt.type === "boolean") {
        if (typeof desiredValue !== "boolean") continue;
      } else if (opt.type === "select") {
        if (typeof desiredValue !== "string") continue;
        if (opt.options && opt.options.length > 0 && !opt.options.some((o) => o.value === desiredValue)) {
          continue;
        }
      }
      if (opt.currentValue === desiredValue) {
        appliedConfigIds.add(configId);
        continue;
      }
      const applied = await runtime.setSessionConfigOption(sessionId, configId, desiredValue);
      if (applied.ok) {
        appliedConfigIds.add(configId);
        applyUpdatedConfigs(applied.value, configId, desiredValue);
      } else {
        console.warn(
          `[RuntimeManager] Re-applying config "${configId}" on ${agentId}:${sessionId} failed: ${applied.error.message}`,
        );
      }
    }

    return currentConfigs;
  }

  async deleteConversation(conversationId: number, deleteRemote = false): Promise<void> {
    this.idleRouter.clearIdleBuffer(conversationId);
    this.backgroundTracker.clearConversation(conversationId);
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
      this.openedSessionMcpFingerprints.delete(conversationId);
      this.sessionLastActiveAt.delete(conversationId);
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
    for (const [conversationId, extSessionId] of [...this.openedSessions]) {
      if (this.activeTurns.has(conversationId)) continue;
      const meta = await this.kernel.snapshotMeta(conversationId);
      const convRoot = resolveValidWorkspaceRoot(meta?.cwd);
      if (convRoot && convRoot === targetRoot) {
        const agentId = this.openedSessionAgents.get(conversationId) ?? meta?.agentId;
        if (agentId && this.runtimes.has(agentId)) {
          const rt = this.runtimes.get(agentId)!;
          if (rt.connected) {
            // Unsubscribe/close the idle remote thread (e.g. Codex `thread/unsubscribe`)
            // so the next `thread/resume` reloads with the updated `config.mcp_servers`.
            await rt.closeSession(extSessionId).catch(() => {});
          }
        }
        this.openedSessions.delete(conversationId);
        this.openedSessionAgents.delete(conversationId);
        this.openedSessionMcpFingerprints.delete(conversationId);
        detached += 1;
      }
    }
    if (detached > 0) this.emitAttachedSessions();
    return detached;
  }

  async inspectMcpDiagnostics(query: {
    agentId?: string | null;
    cwd?: string | null;
    conversationId?: number | null;
  }): Promise<McpDiagnosticsSnapshot> {
    return buildMcpDiagnostics(
      {
        kernel: this.kernel,
        getRuntime: (agentId) => this.runtimes.get(agentId) ?? null,
        getOpenedSessionId: (conversationId) => this.openedSessions.get(conversationId),
      },
      query,
    );
  }

  /**
   * Force-reloads MCP servers for an idle conversation by closing the remote
   * thread (`thread/unsubscribe` on Codex), re-opening with freshly resolved
   * global/project/session MCP definitions, and returning live diagnostics.
   */
  async reloadConversationMcp(conversationId: number): Promise<McpDiagnosticsSnapshot> {
    const meta = await this.kernel.snapshotMeta(conversationId);
    if (!meta) {
      throw new Error(`会话 ${conversationId} 不存在`);
    }
    if (this.activeTurns.has(conversationId)) {
      throw new Error("当前会话正在生成回复，请等待本轮结束或取消后再重载 MCP");
    }
    const existingSessionId = this.openedSessions.get(conversationId);
    const runtime = this.getRuntime(meta.agentId);
    if (existingSessionId) {
      if (runtime.connected) {
        await runtime.closeSession(existingSessionId).catch(() => {});
      }
      this.openedSessions.delete(conversationId);
      this.openedSessionAgents.delete(conversationId);
      this.openedSessionMcpFingerprints.delete(conversationId);
      this.sessionToConversation.delete(`${meta.agentId}:${existingSessionId}`);
      this.emitAttachedSessions();
    }
    await this.ensureSessionOpen(conversationId);
    return this.inspectMcpDiagnostics({
      agentId: meta.agentId,
      cwd: meta.cwd,
      conversationId,
    });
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
        mcpLayers: { project: projectMcpServers },
        suppressReplayUpdates: false,
      });

      const savedPref = await this.kernel.getAgentPref(agentId);
      const { conversationId } = await this.kernel.createConversation({
        agentId,
        externalSessionId: opened.sessionId,
        cwd: options.cwd ?? null,
        title: options.title ?? null,
        origin: "imported",
        approvalMode: savedPref?.approvalMode ?? "ask",
      });

      access.bind(conversationId, options.cwd ?? null);
      this.openedSessionMcpFingerprints.set(conversationId, opened.mcpReport.appliedFingerprint);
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
    await this.idleRouter.flushIdleBuffer(conversationId);
    const meta = await this.kernel.snapshotMeta(conversationId);
    if (this.deletingConversations.has(conversationId)) throw new Error("此会话正在删除。");
    if (!meta) {
      throw new Error(`Conversation ${conversationId} does not exist`);
    }
    this.touchSession(conversationId, meta.agentId);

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
      // Pending permissions stay super-persistent until the user explicitly approves,
      // denies, or cancels the session — typing a follow-up queues cleanly without
      // cancelling the pending confirmation.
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
    void this.idleRouter.flushIdleBuffer(conversationId);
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
      const preservePendingPermissions =
        Boolean(handle.interruptedByShutdown) ||
        (status === "error" && Boolean(handle.preservePendingPermissionsOnSettle));
      this.cancelPendingForConversation(conversationId, {
        preserveDurablePermissions: preservePendingPermissions,
      });
      await projector.flush().catch(() => {});
      const textPartition = projector.getSettledTextPartition();
      projector.dispose();

      if (handle.subagents && handle.subagents.size > 0) {
        for (const sub of handle.subagents.values()) {
          await sub.ready.catch(() => {});
          let subPartition: { text: string; progressText: string | null } | null = null;
          if (sub.projector) {
            await sub.projector.flush().catch(() => {});
            subPartition = sub.projector.getSettledTextPartition();
            sub.projector.dispose();
          }
          if (sub.conversationId !== null && sub.turnId !== null) {
            await this.kernel
              .settleTurn(sub.conversationId, {
                turnId: sub.turnId,
                status,
                stopReason,
                ...(subPartition
                  ? {
                      settledText: subPartition.text,
                      settledProgressText: subPartition.progressText,
                    }
                  : {}),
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
              settledText: textPartition.text,
              settledProgressText: textPartition.progressText,
              preservePendingPermissions,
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
      this.touchSession(conversationId, agentId);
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
    const isShutdownInterrupt = options.reason === "interrupted";
    const active = this.activeTurns.get(conversationId);
    if (!active) {
      // Explicit user cancellation also clears any post-restart persisted permissions.
      if (!isShutdownInterrupt) {
        await this.kernel.clearInteractions(conversationId).catch(() => {});
      }
      return;
    }
    active.cancelled = true;
    if (isShutdownInterrupt) {
      active.interruptedByShutdown = true;
      active.preservePendingPermissionsOnSettle = true;
    } else {
      active.preservePendingPermissionsOnSettle = false;
    }
    await this.kernel
      .patchLiveTurn(
        conversationId,
        (live) => {
          if (live.active && live.turnId === active.turnId) {
            live.status = "cancelling";
            live.statusHint = isShutdownInterrupt
              ? "后台服务正在重启，正在保存本轮进度…"
              : "正在取消本轮…";
          }
        },
        "immediate",
      )
      .catch(() => {});

    this.cancelPendingForConversation(conversationId, {
      preserveDurablePermissions: isShutdownInterrupt,
    });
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
    return this.backgroundTracker.getState(conversationId);
  }

  onBackgroundTasks(listener: BackgroundTasksListener): () => void {
    return this.backgroundTracker.onChange(listener);
  }

  setBackgroundTaskNotify(
    conversationId: number,
    taskId: string,
    notifyOnExit: boolean,
  ): boolean {
    return this.backgroundTracker.setNotifyOnExit(conversationId, taskId, notifyOnExit);
  }

  stopBackgroundTask(conversationId: number, taskId: string): boolean {
    const task = this.backgroundTracker.registry.get(conversationId, taskId);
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
    return this.backgroundTracker.dismiss(conversationId, taskId);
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
    this.touchSession(convId, agentId);

    const active = this.activeTurns.get(convId);
    if (event.type === "subagent_update") {
      this.backgroundTracker.trackSubagentUpdate(convId, event, Boolean(active));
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
    this.touchSession(convId, agentId);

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
        const subagents = (active.subagents ??= new Map<string, ActiveSubagentTurn>());
        this.idleRouter.routeActiveChildSessionUpdate(agentId, convId, subagents, childInfo, params);
      } else {
        this.idleRouter.routeIdleChildSessionUpdate(agentId, convId, childInfo, update);
      }
      return;
    }

    if (active) {
      active.projector.handleRawUpdate(params);
      return;
    }

    if (this.idleRouter.captureIdleUpdate(convId, update)) return;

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
      const parsed = parseAcpConfigOptions(update.configOptions);
      const options = (parsed.length > 0 ? parsed : update.configOptions).map((o) => toStrictJson(o));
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

  async respondPermission(
    conversationId: number,
    permissionId: string,
    outcome: AcpPermissionOutcome,
  ): Promise<boolean> {
    if (await this.interactions.respondPermission(conversationId, permissionId, outcome)) {
      return true;
    }

    // No in-memory resolver: handle a durable permission preserved across restart/update/crash.
    const interactions = await this.kernel.snapshotInteractions(conversationId);
    const persisted = interactions?.permissions.find((p) => p.permissionId === permissionId);
    if (!persisted) return false;

    const now = this.kernel.now();
    await this.kernel.removePermission(conversationId, permissionId);

    if (isPendingPermissionExpired(persisted, now)) {
      await this.kernel.appendNotice(conversationId, {
        kind: "info",
        message: "该权限确认已超过 24 小时有效期，已自动失效。",
        detail: null,
        resetsAt: null,
      });
      return false;
    }

    if (outcome.outcome !== "selected" || isRejectedPermissionOutcome(persisted, outcome)) {
      const summary = summarizePendingPermission(persisted);
      await this.kernel.appendSystem(conversationId, {
        kind: "permission",
        text: `已拒绝重启前保留的权限请求：${summary}`,
      });
      const remaining = await this.kernel.snapshotInteractions(conversationId);
      if (
        !this.draining &&
        !this.activeTurns.has(conversationId) &&
        (remaining?.permissions.length ?? 0) === 0
      ) {
        void this.resumeQueue(conversationId);
      }
      return true;
    }

    const meta = await this.kernel.snapshotMeta(conversationId);
    if (!meta || !this.runtimes.has(meta.agentId)) {
      return false;
    }

    const resume = buildPersistedPermissionResumePrompt(persisted, outcome);
    await this.kernel.appendSystem(conversationId, {
      kind: "permission",
      text: `已批准重启前保留的权限请求（${resume.optionLabel}）：${resume.summary}，正在继续执行…`,
    });

    const blocks: DurablePromptBlock[] = [{ type: "text", text: resume.prompt }];
    const admitted = await this.kernel.admitPrompt(
      conversationId,
      {
        requestId: `perm-resume-${permissionId}`,
        text: resume.prompt,
        displayText: resume.displayText,
        blocks,
        images: [],
      },
      () => this.draining,
    );
    if (admitted.outcome === "started" && !admitted.duplicate) {
      this.launchTurn(
        conversationId,
        meta.agentId,
        admitted.turnId,
        { text: resume.prompt, blocks },
        {
          model: null,
          approvalMode: meta.approvalMode ?? null,
        },
      );
    }
    return true;
  }

  respondElicitation(
    conversationId: number,
    elicitationId: string,
    response: AcpElicitationResponse,
  ): Promise<boolean> {
    return this.interactions.respondElicitation(conversationId, elicitationId, response);
  }

  private cancelPendingForConversation(
    conversationId: number,
    options?: { preserveDurablePermissions?: boolean },
  ): void {
    this.interactions.cancelPendingForConversation(conversationId, options);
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
  resumePersistedWork(
    options: ResumePersistedWorkOptions = {},
  ): Promise<ResumePersistedWorkReport> {
    return resumePersistedWorkImpl(
      {
        kernel: this.kernel,
        backgroundTasks: this.backgroundTracker.registry,
        isDraining: () => this.draining,
        hasActiveTurn: (conversationId) => this.activeTurns.has(conversationId),
        hasRuntime: (agentId) => this.runtimes.has(agentId),
        launchTurn: (conversationId, agentId, turnId, input) => {
          this.launchTurn(conversationId, agentId, turnId, input);
        },
      },
      options,
    );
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

  getAgentAccounts(agentId: string): AgentAccountsSnapshot {
    return this.accountController.getAgentAccounts(agentId);
  }

  selectAgentAccount(agentId: string, accountId: string): Promise<AgentAccountsSnapshot> {
    return this.accountController.selectAgentAccount(agentId, accountId);
  }

  createAgentAccount(agentId: string, label?: string): AgentAccountsSnapshot {
    return this.accountController.createAgentAccount(agentId, label);
  }

  saveCurrentAgentAccount(agentId: string, label?: string): AgentAccountsSnapshot {
    return this.accountController.saveCurrentAgentAccount(agentId, label);
  }

  deleteAgentAccount(agentId: string, accountId: string): Promise<AgentAccountsSnapshot> {
    return this.accountController.deleteAgentAccount(agentId, accountId);
  }

  startAgentSignIn(
    agentId: string,
    opts: { mode?: SignInMode; accountId?: string; label?: string } = {},
  ): { snapshot: AgentAccountsSnapshot; terminal?: { ptyId: string; cwd: string } } {
    return this.accountController.startAgentSignIn(agentId, opts);
  }

  submitAgentSignInCode(agentId: string, flowId: string, code: string): AgentAccountsSnapshot {
    return this.accountController.submitAgentSignInCode(agentId, flowId, code);
  }

  cancelAgentSignIn(agentId: string, flowId?: string): AgentAccountsSnapshot {
    return this.accountController.cancelAgentSignIn(agentId, flowId);
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = null;
    }
    this.signInManager.dispose();
    await this.idleRouter.flushAllIdleBuffers();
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
    this.openedSessionMcpFingerprints.clear();
    this.sessionLastActiveAt.clear();
    this.runtimeLastActiveAt.clear();
    this.idleRouter.clearChildTracking();
    this.backgroundTracker.clearAll();
    this.emitAttachedSessions();
    this.interactions.clear();
  }
}
