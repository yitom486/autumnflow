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

export interface ObservabilityAgentStat {
  agentId: string;
  turns: number;
  errors: number;
  latency: ObservabilityLatency;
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
