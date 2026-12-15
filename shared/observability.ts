/**
 * Browser-safe observability views.
 *
 * The server keeps telemetry separate from business state: traces are
 * diagnostic records, never a source of truth for conversations or turns.
 */

export type ObservabilityOutcome =
  | "ok"
  | "error"
  | "cancelled"
  | "interrupted"
  | "unknown";

export interface ObservabilitySpanView {
  id: string;
  parentId?: string;
  name: string;
  startedMs: number;
  endedMs: number;
  durationMs: number;
  status: "ok" | "error";
  attributes: Record<string, string | number | boolean | readonly string[] | readonly number[] | readonly boolean[]>;
  events: Array<{
    name: string;
    timeMs: number;
    attributes: Record<string, string | number | boolean | readonly string[] | readonly number[] | readonly boolean[]>;
  }>;
}
export interface ObservabilityTraceView {
  traceId: string;
  startedMs: number;
  endedMs: number;
  durationMs: number;
  rootName: string;
  status: "ok" | "error";
  outcome: ObservabilityOutcome;
  agentId: string | null;
  conversationId: string | null;
  turnId: string | null;
  spanCount: number;
  eventCount: number;
  errorKind: string | null;
  spans: ObservabilitySpanView[];
}

export interface ObservabilityTraceSummary {
  traceId: string;
  startedMs: number;
  durationMs: number;
  rootName: string;
  status: "ok" | "error";
  outcome: ObservabilityOutcome;
  agentId: string | null;
  conversationId: string | null;
  turnId: string | null;
  spanCount: number;
  errorKind: string | null;
}

export interface ObservabilityLatency {
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

export interface ObservabilityAgentTokenStat {
  turnsWithUsage: number;
  uncachedInputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  /** Net new tokens excluding cache hits (`uncachedInput + cachedWrite + output + thought`). */
  netTokens: number;
  cacheHitRate: number | null;
  /** Peak context occupancy ratio (`usedTokens / maxTokens`) — never summed across turns. */
  contextPeakRatio: number | null;
  estimatedCostUsd: number | null;
  /** True when the agent reports single-step snapshots rather than full multi-step turn totals. */
  snapshotOnly: boolean;
}

export interface ObservabilityTokenSummary {
  turnsWithUsage: number;
  uncachedInputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  /** Net new tokens excluding cache hits (`uncachedInput + cachedWrite + output + thought`). */
  netTokens: number;
  /** Total prompt tokens (`uncachedInput + cachedRead + cachedWrite`). */
  totalPromptTokens: number;
  /** Cache hit ratio (`cachedRead / totalPromptTokens`), or null when no prompt tokens exist. */
  cacheHitRate: number | null;
  /** Peak context occupancy ratio (`usedTokens / maxTokens`) observed in the window — never summed. */
  contextPeakRatio: number | null;
  /** Average latest context occupancy ratio across active conversations in the window. */
  contextAvgRatio: number | null;
  /** Number of distinct conversations in the window with valid context watermarks. */
  contextSessions: number;
  /** Sum of positive reported `costUsd` values, or null when no turns reported cost. */
  estimatedCostUsd: number | null;
  currency: string | null;
  /** Agents in the window whose usage reflects single-step snapshots rather than whole-turn totals. */
  snapshotOnlyAgents: string[];
}

export const EMPTY_OBSERVABILITY_TOKEN_SUMMARY: ObservabilityTokenSummary = {
  turnsWithUsage: 0,
  uncachedInputTokens: 0,
  cachedReadTokens: 0,
  cachedWriteTokens: 0,
  outputTokens: 0,
  thoughtTokens: 0,
  netTokens: 0,
  totalPromptTokens: 0,
  cacheHitRate: null,
  contextPeakRatio: null,
  contextAvgRatio: null,
  contextSessions: 0,
  estimatedCostUsd: null,
  currency: null,
  snapshotOnlyAgents: [],
};

export interface ObservabilityAgentStat {
  agentId: string;
  turns: number;
  errors: number;
  latency: ObservabilityLatency;
  tokens?: ObservabilityAgentTokenStat;
}

export interface ObservabilityThroughputBucket {
  bucketMs: number;
  total: number;
  errors: number;
}

export interface ObservabilityMcpServiceView {
  mode: "stateless";
  protocolVersion: string;
  running: boolean;
  url: string | null;
  port: number | null;
  discoveries: number;
  disconnects: number;
  requests: number;
  failures: number;
  activeRequests: number;
  lastRequestAt: string | null;
  lastDiscoveredAt: string | null;
  hasDiscoveredClient: boolean;
}

export interface ObservabilityDaemonServiceView {
  mode: "daemon" | "local";
  healthy: boolean;
  pid: number | null;
  uptimeMs: number | null;
  activeTurns: number;
  connectedAgents: number;
  draining: boolean;
}

export interface ObservabilityTelemetryServiceView {
  enabled: boolean;
  storage: "sqlite";
  dbPath: string | null;
  droppedSpans: number;
  droppedMeasurements: number;
}

export interface ObservabilityOverview {
  generatedAt: number;
  windowMs: number;
  /** True when the overview window exceeded the local scan budget. */
  truncated: boolean;
  totals: {
    turns: number;
    ok: number;
    errors: number;
    cancelled: number;
    interrupted: number;
    successRate: number;
    latency: ObservabilityLatency;
    activeTurns: number;
    queuedPrompts: number;
    pendingApprovals: number;
    pendingElicitations: number;
    connectedAgents: number;
  };
  throughput: ObservabilityThroughputBucket[];
  tokens: ObservabilityTokenSummary;
  agents: ObservabilityAgentStat[];
  recent: ObservabilityTraceSummary[];
  recentErrors: ObservabilityTraceSummary[];
  services: {
    daemon: ObservabilityDaemonServiceView;
    mcp: ObservabilityMcpServiceView;
    telemetry: ObservabilityTelemetryServiceView;
  };
}

export interface ObservabilityTraceQuery {
  limit?: number;
  errors?: boolean;
  windowMs?: number;
}
