/**
 * Durable document definitions for AutumnFlow, persisted in SQLite WAL via
 * `@earendil-works/pi-durable`'s Session + `@earendil-works/chord`'s Store.
 *
 * All documents use strict JSON roots and commit atomically on the single
 * Session mutation line, emitting exact Chord delta `Op[]` to live observers.
 */
import { defineDoc } from "@earendil-works/pi-durable";
import {
  emptyLiveTurnState,
  type AgentPrefsState,
  type BackgroundTasksState,
  type CapabilitiesState,
  type ConversationCatalogState,
  type ConversationMetaState,
  type CustomAgentsState,
  type InboxState,
  type LiveTurnState,
  type PendingInteractionsState,
  type WorkspacesState,
} from "../../shared/durable-types";

const checkpointEvery32 = (_value: unknown, _ops: readonly unknown[], info: { readonly deltasSinceBase: number }) =>
  info.deltasSinceBase >= 32;

const checkpointEvery16 = (_value: unknown, _ops: readonly unknown[], info: { readonly deltasSinceBase: number }) =>
  info.deltasSinceBase >= 16;

// ── Session-Scoped Singletons ──

/** Atomic index of all conversations across all runtimes (replaces SessionIndex.json & localStorage list). */
export const ConversationCatalogDoc = defineDoc<ConversationCatalogState>({
  kind: "af.catalog",
  version: 1,
  scope: "session",
  initial: () => ({ byId: {} }),
  checkpointWhen: checkpointEvery32,
});

/** Persistent toggle states for built-in studio-ui MCP tools and skills. */
export const CapabilitiesDoc = defineDoc<CapabilitiesState>({
  kind: "af.capabilities",
  version: 1,
  scope: "session",
  initial: () => ({ tools: {}, skills: {} }),
  checkpointWhen: checkpointEvery16,
});

/** Recently opened workspaces. */
export const WorkspacesDoc = defineDoc<WorkspacesState>({
  kind: "af.workspaces",
  version: 1,
  scope: "session",
  initial: () => ({ recent: [] }),
  checkpointWhen: checkpointEvery16,
});

/** User-defined custom agent profiles (replaces ~/.autumnflow/agents.json). */
export const CustomAgentsDoc = defineDoc<CustomAgentsState>({
  kind: "af.custom_agents",
  version: 1,
  scope: "session",
  initial: () => ({ byId: {} }),
  checkpointWhen: checkpointEvery16,
});

/** Per-agent persistent preferences (model variant, configOptions, modeId, host approval policy). */
export const AgentPrefsDoc = defineDoc<AgentPrefsState>({
  kind: "af.agent_prefs",
  version: 1,
  scope: "session",
  initial: () => ({ byAgent: {} }),
  checkpointWhen: checkpointEvery16,
});

// ── Conversation-Scoped Singletons ──

/**
 * Per-conversation metadata, agent binding, native modes/config, trusted MCP rules,
 * thread goal, and cumulative usage. Rewindable and forked `asOf` the fork entry.
 */
export const ConversationMetaDoc = defineDoc<ConversationMetaState>({
  kind: "af.meta",
  version: 1,
  scope: "conversation",
  history: "rewindable",
  fork: "asOf",
  initial: () => ({
    agentId: "",
    externalSessionId: null,
    cwd: null,
    additionalDirectories: [],
    title: null,
    origin: "created",
    parentConversationId: null,
    parentExternalSessionId: null,
    codeMode: false,
    approvalMode: "ask",
    modeId: null,
    modes: null,
    configOptions: [],
    availableCommands: [],
    trustedMcpTools: [],
    mcpServers: [],
    goal: null,
    planProposed: null,
    usage: null,
    staleReason: null,
    createdAt: 0,
    updatedAt: 0,
    lastMessageAt: null,
  }),
  checkpointWhen: checkpointEvery16,
});

/**
 * Live streaming state of the currently running turn. Uses `latest` + `fork: "initial"`
 * so token-rate updates can use pi-durable's `deferred` group-commit persistence
 * (`persistWithinMs: 250`) while remaining immediately visible to all Chord watchers.
 */
export const LiveTurnDoc = defineDoc<LiveTurnState>({
  kind: "af.live",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => emptyLiveTurnState(),
  checkpointWhen: checkpointEvery32,
});

/** Durable prompt queue (replaces ephemeral frontend queuedPrompts). */
export const InboxDoc = defineDoc<InboxState>({
  kind: "af.inbox",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ items: [] }),
  checkpointWhen: checkpointEvery16,
});

/** Active permission and elicitation requests blocking this conversation's live turn. */
export const PendingInteractionsDoc = defineDoc<PendingInteractionsState>({
  kind: "af.interactions",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ permissions: [], elicitations: [] }),
  checkpointWhen: checkpointEvery16,
});

/** Persisted per-conversation background task states for crash/reboot recovery. */
export const BackgroundTasksDoc = defineDoc<BackgroundTasksState>({
  kind: "af.background_tasks",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ items: [] }),
  checkpointWhen: checkpointEvery16,
});
