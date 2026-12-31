/**
 * Shared Chord remote contracts between the AutumnFlow gateway host
 * (`server/chord/`) and browser / Electron renderer clients (`src/`).
 *
 * Pure browser-safe module: zero Node.js imports, zero server-only runtime code.
 */
import {
  arr,
  bool,
  hostKind,
  int,
  lit,
  map,
  method,
  nul,
  num,
  obj,
  oneOf,
  opt,
  remote,
  str,
  union,
  unknown,
  type Schema,
} from "@earendil-works/chord";
import type {
  AgentPrefsState,
  BackgroundTasksState,
  CapabilitiesState,
  ConversationCatalogState,
  ConversationMetaState,
  CustomAgentRecord,
  DurableImage,
  DurablePromptBlock,
  InboxState,
  JsonValue,
  LiveTurnState,
  PendingInteractionsState,
  TranscriptEntryView,
  TrustedMcpRule,
  WorkspacesState,
} from "../durable-types";

// ── Host Kind & Principal ──

export const StudioServer = hostKind("studio-server", {});

export type StudioPrincipal = {
  readonly kind: "server" | "client";
};

// ── Shared Value Types & Schemas ──

export type AgentCapabilitiesView = {
  loadSession: boolean;
  resumeSession: boolean;
  listSessions: boolean;
  closeSession: boolean;
  deleteSession: boolean;
  mcpHttp: boolean;
  imagePrompts: boolean;
  audioPrompts: boolean;
  embeddedContext: boolean;
  steering: "inject" | "queue";
  compaction: boolean;
  compactionInstructions: boolean;
  fork: "checkpoint" | "tip" | false;
  rewind: boolean;
  approvalEnforcement: "provider" | "host";
};

export type AgentSessionControlsView = {
  steering: "inject" | "queue";
  fork: "checkpoint" | "tip" | false;
  checkpoint: "turn" | "message" | null;
  compact: "instructions" | "plain" | false;
  rewind: "conversation" | "files" | "provider" | false;
  approval: "provider" | "host";
};

export type McpHealthView = {
  discoveries: number;
  disconnects: number;
  activeClients: number;
  requests: number;
  failures: number;
  activeRequests: number;
  lastRequestAt: string | null;
  lastDiscoveredAt: string | null;
  hasDiscoveredClient: boolean;
};

export type AgentRuntimeStatusDto = {
  id: string;
  runtimeId: string;
  name: string;
  title: string;
  description: string;
  homepage: string | null;
  command: string;
  args: string[];
  defaultCwd: string | null;
  authHint: string;
  installHint: string;
  builtin: boolean;
  connectionStatus: "disconnected" | "connecting" | "awaiting_auth" | "connected" | "error";
  connected: boolean;
  protocolVersion: number | null;
  agentInfo: JsonValue;
  agentCapabilities: JsonValue;
  capabilities: AgentCapabilitiesView;
  controls: AgentSessionControlsView;
  authMethods: JsonValue[];
  authStatus: JsonValue;
  meta: JsonValue;
  quota: JsonValue;
  resources: JsonValue;
  mcpHealth: McpHealthView;
  supportsModelVariantFamilies: boolean;
  lastError: string | null;
  startedAt: string | null;
};

export type ModelVariantGroupDto = {
  supported: boolean;
  configId: string | null;
  currentRawValue: string | null;
  currentFamily: string | null;
  currentEffort: string | null;
  families: Array<{
    id: string;
    label: string;
    description: string | null;
    efforts: Array<{ value: string; label: string }>;
    defaultEffort: string | null;
  }>;
};

export type HistoryDirection = "before" | "around" | "after";
export const HISTORY_PAGE_SIZE = 40;

export type TranscriptWindowDto = {
  entries: TranscriptEntryView[];
  hasEarlier: boolean;
  oldestEntryId: number | null;
};

export type ToolDescriptorDto = {
  name: string;
  title: string;
  summary: string;
};

export type SkillDescriptorDto = {
  name: string;
  title: string;
  description: string;
};

const jsonSchema = unknown() as Schema<JsonValue>;
const nullableStr = union([str(), nul()]);
const nullableInt = union([int(), nul()]);
const nullableNum = union([num(), nul()]);

const McpHealthSchema = obj({
  discoveries: int(),
  disconnects: int(),
  activeClients: int(),
  requests: int(),
  failures: int(),
  activeRequests: int(),
  lastRequestAt: nullableStr,
  lastDiscoveredAt: nullableStr,
  hasDiscoveredClient: bool(),
}) as Schema<McpHealthView>;

const AgentCapabilitiesSchema = obj({
  loadSession: bool(),
  resumeSession: bool(),
  listSessions: bool(),
  closeSession: bool(),
  deleteSession: bool(),
  mcpHttp: bool(),
  imagePrompts: bool(),
  audioPrompts: bool(),
  embeddedContext: bool(),
  steering: oneOf("inject", "queue"),
  compaction: bool(),
  compactionInstructions: bool(),
  fork: union([lit("checkpoint"), lit("tip"), lit(false)]),
  rewind: bool(),
  approvalEnforcement: oneOf("provider", "host"),
}) as Schema<AgentCapabilitiesView>;

const AgentSessionControlsSchema = obj({
  steering: oneOf("inject", "queue"),
  fork: union([lit("checkpoint"), lit("tip"), lit(false)]),
  checkpoint: union([lit("turn"), lit("message"), nul()]),
  compact: union([lit("instructions"), lit("plain"), lit(false)]),
  rewind: union([lit("conversation"), lit("files"), lit("provider"), lit(false)]),
  approval: oneOf("provider", "host"),
}) as Schema<AgentSessionControlsView>;

const AgentRuntimeStatusSchema = obj({
  id: str(),
  runtimeId: str(),
  name: str(),
  title: str(),
  description: str(),
  homepage: nullableStr,
  command: str(),
  args: arr(str()),
  defaultCwd: nullableStr,
  authHint: str(),
  installHint: str(),
  builtin: bool(),
  connectionStatus: oneOf("disconnected", "connecting", "awaiting_auth", "connected", "error"),
  connected: bool(),
  protocolVersion: nullableInt,
  agentInfo: jsonSchema,
  agentCapabilities: jsonSchema,
  capabilities: AgentCapabilitiesSchema,
  controls: AgentSessionControlsSchema,
  authMethods: arr(jsonSchema),
  authStatus: jsonSchema,
  meta: jsonSchema,
  quota: jsonSchema,
  resources: jsonSchema,
  mcpHealth: McpHealthSchema,
  supportsModelVariantFamilies: bool(),
  lastError: nullableStr,
  startedAt: nullableStr,
}) as Schema<AgentRuntimeStatusDto>;

const CapabilitiesSchema = obj({
  tools: map(bool()),
  skills: map(bool()),
}) as Schema<CapabilitiesState>;

const WorkspacesSchema = obj({
  recent: arr(
    obj({
      path: str(),
      label: nullableStr,
      lastOpenedAt: num(),
    }),
  ),
}) as Schema<WorkspacesState>;

const ToolDescriptorSchema = obj({
  name: str(),
  title: str(),
  summary: str(),
}) as Schema<ToolDescriptorDto>;

const SkillDescriptorSchema = obj({
  name: str(),
  title: str(),
  description: str(),
}) as Schema<SkillDescriptorDto>;

const CustomAgentInputSchema = obj({
  id: str(),
  name: str(),
  title: str(),
  description: nullableStr,
  homepage: nullableStr,
  runtimeId: nullableStr,
  command: str(),
  args: arr(str()),
  env: map(str()),
  defaultCwd: nullableStr,
  authHint: nullableStr,
  installHint: nullableStr,
}) as Schema<CustomAgentRecord>;

const TrustedMcpRuleSchema = obj({
  serverName: str(),
  toolName: nullableStr,
}) as Schema<TrustedMcpRule>;

const PromptBlockSchema = union([
  obj({ type: lit("text"), text: str() }),
  obj({ type: lit("image"), data: str(), mimeType: str(), name: nullableStr }),
  obj({ type: lit("audio"), data: str(), mimeType: str() }),
  obj({ type: lit("resource"), uri: str(), text: nullableStr, blob: nullableStr, mimeType: nullableStr }),
  obj({ type: lit("resource_link"), uri: str(), name: nullableStr, mimeType: nullableStr }),
]) as Schema<DurablePromptBlock>;

const ImageSchema = obj({
  src: str(),
  mimeType: str(),
  name: nullableStr,
}) as Schema<DurableImage>;

const DurableTurnSpendSchema = obj({
  uncachedInputTokens: num(),
  cachedReadTokens: num(),
  cachedWriteTokens: num(),
  outputTokens: num(),
  reasoningTokens: num(),
  reasoningIncludedInOutput: bool(),
  stepCount: opt(nullableNum),
  costUsd: opt(nullableNum),
  accounting: oneOf("turn_cumulative", "snapshot"),
});

const DurableUsageSchema = obj({
  usedTokens: nullableNum,
  maxTokens: nullableNum,
  promptTokens: opt(nullableNum),
  inputTokens: nullableNum,
  outputTokens: nullableNum,
  totalTokens: opt(nullableNum),
  thoughtTokens: opt(nullableNum),
  cachedReadTokens: nullableNum,
  cachedWriteTokens: nullableNum,
  costUsd: nullableNum,
  currency: nullableStr,
  turnSpend: opt(union([DurableTurnSpendSchema, nul()])),
});

const DurableRetryNoticeSchema = obj({
  message: str(),
  detail: nullableStr,
  attempt: nullableInt,
  maxAttempts: nullableInt,
  code: nullableStr,
  updatedAt: num(),
});

const DurableThoughtTimingSchema = obj({
  startedAt: num(),
  completedAt: nullableNum,
});

const ToolOutputOverflowSchema = obj({
  path: str(),
  totalBytes: int(),
  droppedBytes: int(),
  droppedLines: int(),
});

const DurableToolLocationSchema = obj({
  path: str(),
  line: nullableInt,
});

const DurableToolCallSchema = obj({
  id: str(),
  title: str(),
  kind: nullableStr,
  name: nullableStr,
  status: oneOf("pending", "in_progress", "running", "completed", "failed", "cancelled"),
  startedAt: nullableNum,
  completedAt: nullableNum,
  rawInput: jsonSchema,
  locations: arr(DurableToolLocationSchema),
  rawOutput: jsonSchema,
  rawError: jsonSchema,
  content: arr(jsonSchema),
  outputOverflow: union([ToolOutputOverflowSchema, nul()]),
  exitCode: nullableInt,
  subagentId: nullableStr,
  subagentLabel: nullableStr,
});

const DurablePlanEntrySchema = obj({
  content: str(),
  priority: nullableStr,
  status: nullableStr,
});

const SubagentLiveStateSchema = obj({
  id: str(),
  label: nullableStr,
  state: nullableStr,
  summary: nullableStr,
  error: nullableStr,
  tokens: nullableNum,
  parentId: nullableStr,
  childConversationId: nullableInt,
});

const ConversationOriginSchema = oneOf("created", "imported", "forked", "subagent");
const HostApprovalModeSchema = oneOf("auto_all", "auto_readonly", "ask");
const ConfigValueSchema = union([str(), bool()]);
const AgentModelVariantPrefSchema = obj({
  family: str(),
  effort: nullableStr,
});
const AgentPreferenceRecordSchema = obj({
  configValues: map(ConfigValueSchema),
  modelVariant: union([AgentModelVariantPrefSchema, nul()]),
  modeId: nullableStr,
  approvalMode: union([HostApprovalModeSchema, nul()]),
  updatedAt: num(),
});
const AgentPrefsSchema = obj({
  byAgent: map(AgentPreferenceRecordSchema),
}) as Schema<AgentPrefsState>;

const ConversationCatalogRowSchema = obj({
  conversationId: int(),
  agentId: str(),
  externalSessionId: nullableStr,
  cwd: nullableStr,
  title: nullableStr,
  origin: ConversationOriginSchema,
  parentConversationId: nullableInt,
  running: bool(),
  awaitingInteraction: bool(),
  queuedCount: int(),
  lastTurnStatus: opt(union([oneOf("done", "error", "cancelled", "interrupted"), nul()])),
  createdAt: num(),
  updatedAt: num(),
  lastMessageAt: opt(nullableNum),
  hasMessages: opt(bool()),
});

const ConversationCatalogSchema = obj({
  byId: map(ConversationCatalogRowSchema),
}) as Schema<ConversationCatalogState>;

const ConversationMetaSchema = obj({
  agentId: str(),
  externalSessionId: nullableStr,
  cwd: nullableStr,
  additionalDirectories: arr(str()),
  title: nullableStr,
  origin: ConversationOriginSchema,
  parentConversationId: nullableInt,
  parentExternalSessionId: nullableStr,
  codeMode: bool(),
  approvalMode: opt(HostApprovalModeSchema),
  modeId: nullableStr,
  modes: jsonSchema,
  configOptions: arr(jsonSchema),
  desiredConfigValues: opt(map(ConfigValueSchema)),
  desiredModelVariant: opt(union([AgentModelVariantPrefSchema, nul()])),
  availableCommands: arr(jsonSchema),
  trustedMcpTools: arr(TrustedMcpRuleSchema),
  mcpServers: arr(jsonSchema),
  goal: jsonSchema,
  planProposed: nullableStr,
  usage: union([DurableUsageSchema, nul()]),
  staleReason: nullableStr,
  createdAt: num(),
  updatedAt: num(),
  lastMessageAt: opt(nullableNum),
}) as Schema<ConversationMetaState>;

const LiveTurnSchema = obj({
  active: bool(),
  turnId: nullableStr,
  externalTurnId: nullableStr,
  submissionId: nullableInt,
  userEntryId: nullableInt,
  status: oneOf("idle", "starting", "running", "steering", "awaiting_interaction", "cancelling"),
  startedAt: nullableNum,
  text: str(),
  progressText: str(),
  thought: str(),
  thoughtTiming: union([DurableThoughtTimingSchema, nul()]),
  statusHint: nullableStr,
  focusSummary: opt(nullableStr),
  retryNotice: opt(union([DurableRetryNoticeSchema, nul()])),
  toolCalls: arr(DurableToolCallSchema),
  plan: arr(DurablePlanEntrySchema),
  contentBlocks: arr(jsonSchema),
  artifacts: arr(jsonSchema),
  images: arr(ImageSchema),
  usage: union([DurableUsageSchema, nul()]),
  model: nullableStr,
  mode: nullableStr,
  subagents: map(SubagentLiveStateSchema),
}) as Schema<LiveTurnState>;

const InboxItemSchema = obj({
  submissionId: int(),
  requestId: str(),
  text: str(),
  displayText: str(),
  blocks: arr(PromptBlockSchema),
  images: arr(ImageSchema),
  createdAt: num(),
});

const InboxSchema = obj({
  paused: opt(bool()),
  steeringId: opt(int()),
  interruptFor: opt(str()),
  items: arr(InboxItemSchema),
}) as Schema<InboxState>;

const PermissionOpsRiskSchema = obj({
  level: oneOf("medium", "high"),
  actionLabel: str(),
  targetHost: nullableStr,
  impactScope: str(),
  rollbackHint: nullableStr,
  requiresConfirmTap: bool(),
  matchedSignals: arr(str()),
});

const PendingPermissionSchema = obj({
  permissionId: str(),
  agentId: str(),
  sessionId: str(),
  kind: oneOf("permission", "question"),
  nonAutoApprovable: bool(),
  securityWarning: union([obj({ title: nullableStr, message: nullableStr }), nul()]),
  opsRisk: opt(union([PermissionOpsRiskSchema, nul()])),
  toolCall: jsonSchema,
  options: arr(jsonSchema),
  questions: opt(arr(jsonSchema)),
  createdAt: num(),
  expiresAt: opt(num()),
  persistenceState: opt(oneOf("live", "persisted")),
});

const PendingElicitationSchema = obj({
  elicitationId: str(),
  agentId: str(),
  sessionId: nullableStr,
  mode: oneOf("form", "url"),
  message: str(),
  schema: jsonSchema,
  status: oneOf("pending", "accepted"),
  createdAt: num(),
});

const PendingInteractionsSchema = obj({
  permissions: arr(PendingPermissionSchema),
  elicitations: arr(PendingElicitationSchema),
}) as Schema<PendingInteractionsState>;

const BackgroundTaskItemSchema = obj({
  id: str(),
  kind: oneOf("terminal", "subagent", "background_stream"),
  title: str(),
  command: nullableStr,
  status: oneOf("running", "completed", "failed", "cancelled", "interrupted"),
  startedAt: num(),
  updatedAt: num(),
  completedAt: nullableNum,
  exitCode: nullableInt,
  signal: nullableStr,
  summary: nullableStr,
  preview: nullableStr,
  notifyOnExit: bool(),
  canStop: bool(),
  terminalId: nullableStr,
  childConversationId: nullableInt,
});

const BackgroundTasksSchema = obj({
  items: arr(BackgroundTaskItemSchema),
}) as Schema<BackgroundTasksState>;

const UserEntryDataSchema = obj({
  steerTurnId: opt(str()),
  requestId: nullableStr,
  text: str(),
  displayText: str(),
  blocks: arr(PromptBlockSchema),
  images: arr(ImageSchema),
  externalMessageId: nullableStr,
  createdAt: num(),
});

const TurnEntryDataSchema = obj({
  turnId: str(),
  externalTurnId: nullableStr,
  userEntryId: nullableInt,
  status: oneOf("done", "error", "cancelled", "interrupted"),
  stopReason: nullableStr,
  errorMessage: nullableStr,
  errorKind: nullableStr,
  errorNextAction: nullableStr,
  text: str(),
  progressText: nullableStr,
  focusSummary: opt(nullableStr),
  thought: nullableStr,
  thoughtTiming: union([DurableThoughtTimingSchema, nul()]),
  toolCalls: arr(DurableToolCallSchema),
  plan: arr(DurablePlanEntrySchema),
  contentBlocks: arr(jsonSchema),
  artifacts: arr(jsonSchema),
  images: arr(ImageSchema),
  usage: union([DurableUsageSchema, nul()]),
  model: nullableStr,
  mode: nullableStr,
  startedAt: num(),
  completedAt: num(),
});

const CompactionEntryDataSchema = obj({
  summary: nullableStr,
  instructions: nullableStr,
  createdAt: num(),
});

const RewindEntryDataSchema = obj({
  targetEntryId: int(),
  externalMessageId: nullableStr,
  filesRewound: bool(),
  note: nullableStr,
  createdAt: num(),
});

const NoticeEntryDataSchema = obj({
  kind: oneOf("quota", "retry", "error", "info"),
  message: str(),
  detail: nullableStr,
  resetsAt: nullableNum,
  createdAt: num(),
});

const SystemEntryDataSchema = obj({
  text: str(),
  kind: nullableStr,
  createdAt: num(),
});

const TranscriptEntrySchema = union([
  obj({ id: int(), conversationId: int(), kind: lit("af.user"), data: UserEntryDataSchema }),
  obj({ id: int(), conversationId: int(), kind: lit("af.turn"), data: TurnEntryDataSchema }),
  obj({ id: int(), conversationId: int(), kind: lit("af.compaction"), data: CompactionEntryDataSchema }),
  obj({ id: int(), conversationId: int(), kind: lit("af.rewind"), data: RewindEntryDataSchema }),
  obj({ id: int(), conversationId: int(), kind: lit("af.notice"), data: NoticeEntryDataSchema }),
  obj({ id: int(), conversationId: int(), kind: lit("af.system"), data: SystemEntryDataSchema }),
]) as Schema<TranscriptEntryView>;

const TranscriptWindowSchema = obj({
  entries: arr(TranscriptEntrySchema),
  hasEarlier: bool(),
  oldestEntryId: nullableInt,
}) as Schema<TranscriptWindowDto>;

const ModelVariantGroupSchema = obj({
  supported: bool(),
  configId: nullableStr,
  currentRawValue: nullableStr,
  currentFamily: nullableStr,
  currentEffort: nullableStr,
  families: arr(
    obj({
      id: str(),
      label: str(),
      description: nullableStr,
      efforts: arr(obj({ value: str(), label: str() })),
      defaultEffort: nullableStr,
    }),
  ),
}) as Schema<ModelVariantGroupDto>;

// ── 1. StudioCatalog Contract ──

export const StudioCatalog = remote("autumnflow.studio-catalog", {
  version: 1,
  params: {},
  hostAddress: () => StudioServer({}),
  state: {
    agents: arr(AgentRuntimeStatusSchema),
    capabilities: CapabilitiesSchema,
    toolDescriptors: arr(ToolDescriptorSchema),
    skillDescriptors: arr(SkillDescriptorSchema),
    workspaces: WorkspacesSchema,
    agentPrefs: AgentPrefsSchema,
    mcpHealth: McpHealthSchema,
  },
  methods: {
    upsertCustomAgent: method(CustomAgentInputSchema, AgentRuntimeStatusSchema),
    removeCustomAgent: method(obj({ agentId: str() }), obj({ removed: bool() })),
    setCapability: method(
      obj({
        kind: oneOf("tools", "skills"),
        name: str(),
        enabled: bool(),
      }),
      CapabilitiesSchema,
    ),
    recordWorkspace: method(
      obj({
        path: str(),
        label: opt(nullableStr),
      }),
      WorkspacesSchema,
    ),
    saveAgentPref: method(
      obj({
        agentId: str(),
        configValues: opt(map(ConfigValueSchema)),
        modelVariant: opt(union([AgentModelVariantPrefSchema, nul()])),
        modeId: opt(nullableStr),
        approvalMode: opt(union([HostApprovalModeSchema, nul()])),
      }),
      AgentPrefsSchema,
    ),
    discoverLocalRuntimes: method(undefined, jsonSchema),
    fetchOfficialRegistry: method(undefined, jsonSchema),
  },
});

// ── 2. ConversationList Contract ──

export const ConversationList = remote("autumnflow.conversation-list", {
  version: 1,
  params: {},
  hostAddress: () => StudioServer({}),
  state: {
    catalog: ConversationCatalogSchema,
    attachedConversationIds: arr(int()),
  },
  methods: {
    create: method(
      obj({
        agentId: str(),
        cwd: opt(nullableStr),
        additionalDirectories: opt(arr(str())),
        mcpServers: opt(arr(jsonSchema)),
        title: opt(nullableStr),
        codeMode: opt(bool()),
        approvalMode: opt(HostApprovalModeSchema),
        modeId: opt(nullableStr),
        configValues: opt(map(ConfigValueSchema)),
        modelVariant: opt(union([AgentModelVariantPrefSchema, nul()])),
        openImmediately: opt(bool()),
      }),
      obj({
        conversationId: int(),
        externalSessionId: nullableStr,
      }),
    ),
    delete: method(
      obj({
        conversationId: int(),
        deleteRemote: opt(bool()),
      }),
      obj({ deleted: bool() }),
    ),
    rename: method(
      obj({
        conversationId: int(),
        title: str(),
      }),
      obj({ ok: bool() }),
    ),
    importRemote: method(
      obj({
        agentId: str(),
        externalSessionId: str(),
        cwd: opt(nullableStr),
        title: opt(nullableStr),
      }),
      obj({
        conversationId: int(),
        importedEntries: int(),
        reused: bool(),
      }),
    ),
    listRemote: method(
      obj({
        agentId: str(),
        cwd: opt(nullableStr),
        cursor: opt(nullableStr),
      }),
      jsonSchema,
    ),
  },
});

// ── 3. ConversationView Contract ──

export const ConversationView = remote("autumnflow.conversation-view", {
  version: 1,
  params: {
    conversationId: int(),
  },
  hostAddress: () => StudioServer({}),
  state: {
    meta: ConversationMetaSchema,
    live: LiveTurnSchema,
    inbox: InboxSchema,
    interactions: PendingInteractionsSchema,
    transcript: TranscriptWindowSchema,
    modelVariants: ModelVariantGroupSchema,
    backgroundTasks: BackgroundTasksSchema,
  },
  methods: {
    ensureOpen: method(
      undefined,
      obj({
        externalSessionId: str(),
        restored: bool(),
      }),
    ),
    send: method(
      obj({
        requestId: opt(str()),
        text: str(),
        displayText: opt(str()),
        blocks: opt(arr(PromptBlockSchema)),
        images: opt(arr(ImageSchema)),
        delivery: opt(oneOf("auto", "queue", "steer", "interrupt")),
      }),
      obj({
        outcome: oneOf("started", "queued", "steered"),
        turnId: opt(str()),
        userEntryId: opt(int()),
        submissionId: opt(int()),
        duplicate: opt(bool()),
      }),
    ),
    cancel: method(undefined, obj({ ok: bool() })),
    withdrawQueued: method(
      obj({ submissionId: int() }),
      obj({ removed: bool() }),
    ),
    prioritizeQueued: method(
      obj({ submissionId: int() }),
      obj({ moved: bool() }),
    ),
    steerQueued: method(
      obj({ submissionId: int() }),
      obj({ steered: bool() }),
    ),
    changeQueue: method(
      obj({
        action: oneOf("pause", "resume", "move", "edit", "interrupt"),
        submissionId: opt(int()),
        position: opt(int()),
        text: opt(str()),
        previous: opt(str()),
        blocks: opt(arr(PromptBlockSchema)),
        images: opt(arr(ImageSchema)),
      }),
      obj({ changed: bool() }),
    ),
    clearInbox: method(undefined, obj({ removed: int() })),
    readHistory: method(
      obj({ entryId: int(), direction: oneOf("before", "around", "after") }),
      TranscriptWindowSchema,
    ),
    loadEarlier: method(
      obj({ limit: opt(int()) }),
      obj({
        loaded: int(),
        hasEarlier: bool(),
      }),
    ),
    fork: method(
      obj({
        atEntryId: opt(int()),
        upToMessageId: opt(str()),
        lastTurnId: opt(str()),
        beforeTurnId: opt(str()),
        cwd: opt(nullableStr),
        title: opt(nullableStr),
      }),
      obj({
        conversationId: int(),
        atEntryId: nullableInt,
        externalSessionId: nullableStr,
      }),
    ),
    rewind: method(
      obj({
        targetEntryId: opt(int()),
        numTurns: opt(int()),
        userMessageId: opt(str()),
        checkpointId: opt(str()),
        beforeTurnId: opt(str()),
        dryRun: opt(bool()),
      }),
      obj({
        result: jsonSchema,
        dryRun: bool(),
      }),
    ),
    compact: method(
      obj({ instructions: opt(str()) }),
      obj({ result: jsonSchema }),
    ),
    setMode: method(
      obj({ modeId: str() }),
      obj({ ok: bool() }),
    ),
    setApprovalMode: method(
      obj({ approvalMode: HostApprovalModeSchema }),
      obj({ ok: bool() }),
    ),
    dismissPlanProposed: method(
      undefined,
      obj({ ok: bool() }),
    ),
    setConfigOption: method(
      obj({
        configId: str(),
        value: union([str(), bool()]),
      }),
      obj({ ok: bool() }),
    ),
    setModelVariant: method(
      obj({
        family: str(),
        effort: opt(nullableStr),
      }),
      obj({ ok: bool() }),
    ),
    setTrustedMcpTools: method(
      obj({ rules: arr(TrustedMcpRuleSchema) }),
      obj({ ok: bool() }),
    ),
    respondPermission: method(
      obj({
        permissionId: str(),
        outcome: jsonSchema,
      }),
      obj({ resolved: bool() }),
    ),
    respondElicitation: method(
      obj({
        elicitationId: str(),
        response: jsonSchema,
      }),
      obj({ resolved: bool() }),
    ),
    readToolOutput: method(
      obj({
        path: str(),
        offset: opt(int()),
        limit: opt(int()),
      }),
      obj({
        text: str(),
        offset: int(),
        nextOffset: nullableInt,
        totalBytes: int(),
      }),
    ),
    terminalDisplayOutput: method(
      obj({ terminalId: str() }),
      jsonSchema,
    ),
    setBackgroundTaskNotify: method(
      obj({ taskId: str(), notifyOnExit: bool() }),
      obj({ ok: bool() }),
    ),
    stopBackgroundTask: method(
      obj({ taskId: str() }),
      obj({ stopped: bool() }),
    ),
    dismissBackgroundTask: method(
      obj({ taskId: str() }),
      obj({ removed: bool() }),
    ),
  },
});

// ── 4. AgentRuntime Contract ──

export const AgentRuntime = remote("autumnflow.agent-runtime", {
  version: 1,
  params: {
    agentId: str(),
  },
  hostAddress: () => StudioServer({}),
  state: {
    status: AgentRuntimeStatusSchema,
  },
  methods: {
    connect: method(
      obj({ cwd: opt(nullableStr) }),
      AgentRuntimeStatusSchema,
    ),
    disconnect: method(undefined, obj({ ok: bool() })),
    refreshQuota: method(
      obj({
        sessionId: opt(nullableStr),
        force: opt(bool()),
      }),
      jsonSchema,
    ),
    authenticate: method(
      obj({ methodId: str() }),
      obj({
        ok: bool(),
        terminal: opt(
          union([
            obj({ ptyId: str(), cwd: str() }),
            nul(),
          ]),
        ),
        error: opt(nullableStr),
      }),
    ),
    finishTerminalAuth: method(
      obj({ ptyId: str() }),
      AgentRuntimeStatusSchema,
    ),
    cancelTerminalAuth: method(
      obj({ ptyId: str() }),
      obj({ ok: bool() }),
    ),
    logout: method(undefined, obj({ ok: bool() })),
    requestAgent: method(
      obj({
        method: str(),
        params: opt(jsonSchema),
      }),
      jsonSchema,
    ),
  },
});

/**
 * Deterministic wire fingerprint of all 4 served Chord contracts.
 * Used by the persistent daemon & gateway handshake to detect stale daemons
 * after contract schema updates (preventing `v1 does not match the served v1`).
 */
export const STUDIO_CONTRACTS_FINGERPRINT = [
  StudioCatalog,
  ConversationList,
  ConversationView,
  AgentRuntime,
]
  .map((contract) => `${contract.name}@${contract.version}:${contract.fingerprint}`)
  .join("|");
