/**
 * Local-first observability for AutumnFlow.
 *
 * `pi-telemetry` owns the vendor-neutral span/metric contract; Chord's
 * SQLite recorder owns durable local storage. This module deliberately does
 * not depend on an OTel collector or send data off-machine by default.
 */

import * as path from "node:path";
import {
  NOOP_TELEMETRY_CONTEXT,
  type SpanAttributes,
  type StoredSpan,
  type StoredTrace,
  type TelemetryContext,
  type TelemetryCounter,
  type TelemetryHistogram,
  type TelemetryMetrics,
  type TelemetrySpan,
} from "@earendil-works/pi-telemetry";
import { createSqliteTelemetry, type SqliteTelemetry } from "@earendil-works/chord/telemetry-sqlite";
import { openNodeSqliteDatabase, type NodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { ensureAppHome } from "../universal/app-paths";
import type {
  ObservabilityOutcome,
  ObservabilitySpanView,
  ObservabilityTraceSummary,
  ObservabilityTraceView,
} from "../../shared/observability";

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_QUEUED_SPANS = 10_000;
const DEFAULT_TRACE_LIMIT = 20;
const MAX_OVERVIEW_TRACES = 5_000;

export interface TurnTelemetryInput {
  conversationId: number;
  turnId: string;
  agentId: string;
  model?: string | null;
  approvalMode?: string | null;
}
export type TurnTelemetryEvent =
  | { kind: "first_thought"; at: number }
  | { kind: "first_token"; at: number }
  | {
      kind: "tool_start" | "tool_end";
      at: number;
      toolId: string;
      toolName: string | null;
      toolTitle: string;
      toolKind: string | null;
      status: string;
    };

export interface TurnTelemetryHandle {
  event(name: string, attributes?: SpanAttributes): void;
  span<T>(
    name: string,
    attributes: SpanAttributes,
    callback: () => Promise<T>,
  ): Promise<T>;
  setOutcome(
    outcome: ObservabilityOutcome,
    attributes?: SpanAttributes,
    error?: { name: string; message: string } | null,
  ): void;
}

interface InstrumentSet {
  turnDuration: TelemetryHistogram;
  turnCount: TelemetryCounter;
  toolCount: TelemetryCounter;
  mcpRequestCount: TelemetryCounter;
  recoveryCount: TelemetryCounter;
}

interface ObservabilityOptions {
  dbPath?: string;
  enabled?: boolean;
  retentionMs?: number;
}

type JsonValue =
  | string
  | number
  | boolean
  | readonly string[]
  | readonly number[]
  | readonly boolean[];

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function attr(value: unknown): JsonValue | undefined {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === "string")
  ) {
    return value as readonly string[];
  }
  if (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === "number")
  ) {
    return value as readonly number[];
  }
  if (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === "boolean")
  ) {
    return value as readonly boolean[];
  }
  return undefined;
}

function safeErrorKind(value: string | null | undefined, fallback: string): string {
  const normalized = (value ?? "")
    .replace(/[^A-Za-z0-9_.:-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 96);
  return normalized || fallback;
}

function toSpanView(span: StoredSpan): ObservabilitySpanView {
  return {
    id: span.id,
    ...(span.parentId ? { parentId: span.parentId } : {}),
    name: span.name,
    startedMs: span.startedMs,
    endedMs: span.endedMs,
    durationMs: Math.max(0, span.endedMs - span.startedMs),
    status: span.status.status,
    attributes: sanitizeAttributes(span.attributes),
    events: span.events.map((event) => ({
      name: event.name,
      timeMs: event.timeMs,
      attributes: sanitizeAttributes(event.attributes),
    })),
  };
}

function sanitizeAttributes(
  attributes: SpanAttributes,
): ObservabilitySpanView["attributes"] {
  const result: ObservabilitySpanView["attributes"] = {};
  for (const [key, value] of Object.entries(attributes)) {
    const normalized = attr(value);
    if (normalized !== undefined) result[key] = normalized;
  }
  return result;
}

function traceOutcome(trace: StoredTrace): ObservabilityOutcome {
  const root = trace.spans[0];
  const value = root?.attributes["autumnflow.turn.outcome"];
  return value === "ok" ||
    value === "error" ||
    value === "cancelled" ||
    value === "interrupted"
    ? value
    : root?.status.status === "ok"
      ? "ok"
      : "error";
}

function traceSummary(trace: StoredTrace): ObservabilityTraceSummary {
  const root = trace.spans[0];
  const endedMs = trace.spans.reduce((max, span) => Math.max(max, span.endedMs), 0);
  const rootError =
    root?.status.status === "error" ? root.status.error ?? null : null;
  return {
    traceId: trace.traceId,
    startedMs: finite(root?.startedMs),
    durationMs: Math.max(0, finite(endedMs) - finite(root?.startedMs)),
    rootName: root?.name ?? "unknown",
    status: root?.status.status === "error" ? "error" : "ok",
    outcome: traceOutcome(trace),
    agentId: attr(root?.attributes["autumnflow.agent.id"])?.toString() ?? null,
    conversationId: attr(root?.attributes["autumnflow.conversation.id"])?.toString() ?? null,
    turnId: attr(root?.attributes["autumnflow.turn.id"])?.toString() ?? null,
    spanCount: trace.spans.length,
    errorKind: rootError
      ? safeErrorKind(rootError.name, "UNKNOWN_ERROR")
      : null,
  };
}

function traceView(trace: StoredTrace): ObservabilityTraceView {
  const summary = traceSummary(trace);
  const endedMs = trace.spans.reduce((max, span) => Math.max(max, span.endedMs), 0);
  return {
    ...summary,
    endedMs,
    eventCount: trace.spans.reduce((sum, span) => sum + span.events.length, 0),
    spans: trace.spans.map(toSpanView),
  };
}

function latency(values: readonly number[]): { p50Ms: number; p95Ms: number; maxMs: number } {
  if (values.length === 0) return { p50Ms: 0, p95Ms: 0, maxMs: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (fraction: number) =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * fraction)))];
  return { p50Ms: Math.round(at(0.5)), p95Ms: Math.round(at(0.95)), maxMs: Math.round(sorted.at(-1) ?? 0) };
}

function isOutcome(value: ObservabilityOutcome, expected: ObservabilityOutcome): boolean {
  return value === expected;
}

export class ObservabilityService {
  private db: NodeSqliteDatabase | null = null;
  private recorder: SqliteTelemetry | null = null;
  private instruments: InstrumentSet | null = null;
  private initPromise: Promise<void> | null = null;
  private closingPromise: Promise<void> | null = null;
  private stopped = false;
  private readonly options: ObservabilityOptions;

  constructor(options: ObservabilityOptions = {}) {
    this.options = options;
  }

  get enabled(): boolean {
    if (this.options.enabled !== undefined) return this.options.enabled;
    if (process.env.AUTUMNFLOW_TELEMETRY === "0") return false;
    if (process.env.AUTUMNFLOW_TELEMETRY === "1") return true;
    return !process.env.VITEST;
  }

  get dbPath(): string | null {
    if (!this.enabled) return null;
    if (this.options.dbPath) return this.options.dbPath;
    return path.join(ensureAppHome(), "observability.sqlite");
  }

  async ensureInit(): Promise<void> {
    if (!this.enabled) return;
    if (this.closingPromise) await this.closingPromise;
    if (this.recorder) return;
    if (this.initPromise) return this.initPromise;
    this.stopped = false;
    this.initPromise = (async () => {
      try {
        const dbPath = this.dbPath;
        if (!dbPath) return;
        this.db = await openNodeSqliteDatabase(dbPath);
        this.recorder = await createSqliteTelemetry(this.db, {
          retentionMs: this.options.retentionMs ?? RETENTION_MS,
          maxQueuedSpans: MAX_QUEUED_SPANS,
        });
        this.instruments = this.createInstruments(this.recorder.metrics);
      } catch (err) {
        console.warn("[Observability] Local telemetry disabled:", err);
        this.recorder = null;
        this.instruments = null;
        await this.db?.close().catch(() => {});
        this.db = null;
      } finally {
        this.initPromise = null;
      }
    })();
    return this.initPromise;
  }

  private createInstruments(metrics: TelemetryMetrics): InstrumentSet {
    return {
      turnDuration: metrics.histogram("autumnflow.turn.duration", {
        unit: "ms",
        boundaries: [50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000, 60_000, 120_000],
      }),
      turnCount: metrics.counter("autumnflow.turn.count"),
      toolCount: metrics.counter("autumnflow.tool.count"),
      mcpRequestCount: metrics.counter("autumnflow.mcp.request.count"),
      recoveryCount: metrics.counter("autumnflow.recovery.count"),
    };
  }

  context(): TelemetryContext {
    return this.recorder ?? NOOP_TELEMETRY_CONTEXT;
  }

  async runSpan<T>(
    name: string,
    attributes: SpanAttributes,
    callback: (span: TelemetrySpan) => Promise<T>,
  ): Promise<T> {
    await this.ensureInit();
    return this.context().startSpan({ name, attributes }, callback);
  }

  async runTurn<T>(
    input: TurnTelemetryInput,
    callback: (handle: TurnTelemetryHandle) => Promise<T>,
  ): Promise<T> {
    await this.ensureInit();
    return this.context().startSpan(
      {
        name: "autumnflow.turn",
        attributes: {
          "autumnflow.conversation.id": input.conversationId,
          "autumnflow.turn.id": input.turnId,
          "autumnflow.agent.id": input.agentId,
          ...(input.model ? { "autumnflow.model.id": input.model } : {}),
          ...(input.approvalMode ? { "autumnflow.approval.mode": input.approvalMode } : {}),
        },
      },
      async (span) => {
        const startedMs = Date.now();
        let outcome: ObservabilityOutcome = "unknown";
        let outcomeError: { name: string; message: string } | null = null;
        const handle: TurnTelemetryHandle = {
          event: (name, attributes = {}) => {
            span.addEvent(name, attributes);
          },
          span: (name, attributes, callback) =>
            span.startSpan({ name, attributes }, callback),
          setOutcome: (next, attributes = {}, error = null) => {
            outcome = next;
            // Error message bodies can contain prompts, tool output or paths.
            // Persist only a bounded enum-like error kind.
            outcomeError = error
              ? {
                  name: safeErrorKind(error.name, next),
                  message: safeErrorKind(error.name, next),
                }
              : null;
            span.setAttributes({
              "autumnflow.turn.outcome": next,
              ...attributes,
            });
          },
        };
        try {
          return await callback(handle);
        } finally {
          if (isOutcome(outcome, "ok")) {
            span.setStatus({ status: "ok" });
          } else {
            span.setStatus({
              status: "error",
              error: outcomeError ?? {
                name: outcome,
                message: isOutcome(outcome, "unknown")
                  ? "turn completed without an outcome"
                  : outcome,
              },
            });
          }
          const durationMs = Math.max(0, Date.now() - startedMs);
          this.instruments?.turnDuration.record(
            durationMs,
            { outcome },
            span,
          );
          this.instruments?.turnCount.add(1, { outcome });
        }
      },
    );
  }

  recordEvent(handle: TurnTelemetryHandle | null, event: TurnTelemetryEvent): void {
    if (!handle) return;
    if (event.kind === "first_token" || event.kind === "first_thought") {
      handle.event(`autumnflow.${event.kind}`, { "autumnflow.at.ms": event.at });
      return;
    }
    handle.event(`autumnflow.${event.kind}`, {
      "autumnflow.tool.id": event.toolId,
      ...(event.toolName ? { "autumnflow.tool.name": event.toolName } : {}),
      ...(event.toolKind ? { "autumnflow.tool.kind": event.toolKind } : {}),
      "autumnflow.tool.status": event.status,
      "autumnflow.at.ms": event.at,
    });
    if (event.kind === "tool_end") {
      this.instruments?.toolCount.add(1, {
        status: event.status,
        kind: event.toolKind ?? "unknown",
      });
    }
  }

  recordMcpRequest(input: {
    method: string;
    durationMs: number;
    ok: boolean;
  }): void {
    this.instruments?.mcpRequestCount.add(1, {
      method: input.method,
      ok: input.ok,
    });
  }

  recordRecovery(kind: "restart" | "auto_resume" | "circuit_break"): void {
    this.instruments?.recoveryCount.add(1, { kind });
  }

  async listTraces(options: {
    limit?: number;
    errors?: boolean;
    windowMs?: number;
  } = {}): Promise<ObservabilityTraceSummary[]> {
    await this.ensureInit();
    if (!this.recorder) return [];
    const limit = Math.min(Math.max(options.limit ?? DEFAULT_TRACE_LIMIT, 1), 100);
    const query = {
      name: "autumnflow.turn",
      ...(options.windowMs
        ? { startMin: Date.now() - Math.max(60_000, options.windowMs) }
        : {}),
    };
    if (!options.errors) {
      const { traces } = await this.recorder.findTraces({ ...query, limit });
      return traces.map(traceSummary);
    }

    // The store's `errors` filter means "root status is error", which also
    // includes cancelled, interrupted and unknown turns. The operations view
    // reserves "errors" for genuine failures, so scan pages and filter on the
    // root outcome without changing the public query contract.
    const traces: StoredTrace[] = [];
    let cursor: string | undefined;
    while (traces.length < limit) {
      const page = await this.recorder.findTraces({
        ...query,
        errors: true,
        limit: 250,
        ...(cursor ? { cursor } : {}),
      });
      for (const trace of page.traces) {
        if (traceOutcome(trace) === "error") traces.push(trace);
      }
      cursor = page.cursor;
      if (!cursor || page.traces.length === 0) break;
    }
    return traces.slice(0, limit).map(traceSummary);
  }

  async getTrace(traceId: string): Promise<ObservabilityTraceView | null> {
    await this.ensureInit();
    if (!this.recorder) return null;
    const trace = await this.recorder.getTrace(traceId);
    return trace ? traceView(trace) : null;
  }

  async getTurnTraces(windowMs: number): Promise<ObservabilityTraceSummary[]> {
    return (await this.getTurnTraceWindow(windowMs)).traces;
  }

  async getTurnTraceWindow(
    windowMs: number,
    maxTraces = MAX_OVERVIEW_TRACES,
  ): Promise<{ traces: ObservabilityTraceSummary[]; truncated: boolean }> {
    await this.ensureInit();
    if (!this.recorder) return { traces: [], truncated: false };
    const startMin = Date.now() - Math.max(60_000, windowMs);
    const traces: StoredTrace[] = [];
    let cursor: string | undefined;
    const budget = Math.max(1, Math.floor(maxTraces));
    while (traces.length < budget) {
      const page = await this.recorder.findTraces({
        name: "autumnflow.turn",
        limit: Math.min(250, budget - traces.length),
        startMin,
        ...(cursor ? { cursor } : {}),
      });
      traces.push(...page.traces);
      cursor = page.cursor;
      if (!cursor || page.traces.length === 0) break;
    }
    return {
      traces: traces.slice(0, budget).map(traceSummary),
      truncated: Boolean(cursor) || traces.length > budget,
    };
  }

  get droppedSpans(): number {
    return this.recorder?.droppedSpans ?? 0;
  }

  get droppedMeasurements(): number {
    return this.recorder?.droppedMeasurements ?? 0;
  }

  async flush(): Promise<void> {
    await this.recorder?.flush().catch(() => {});
  }

  async close(): Promise<void> {
    if (this.closingPromise) return this.closingPromise;
    if (this.stopped) return;
    this.stopped = true;
    this.closingPromise = (async () => {
      await this.initPromise?.catch(() => {});
      const recorder = this.recorder;
      const db = this.db;
      this.recorder = null;
      this.db = null;
      this.instruments = null;
      await recorder?.close().catch(() => {});
      await db?.close().catch(() => {});
    })();
    try {
      await this.closingPromise;
    } finally {
      this.closingPromise = null;
    }
  }
}

let service: ObservabilityService | null = null;

export function getObservability(): ObservabilityService {
  service ??= new ObservabilityService();
  return service;
}

export function setObservabilityForTests(next: ObservabilityService | null): void {
  service = next;
}

export function summarizeTraces(traces: readonly ObservabilityTraceSummary[]): {
  total: number;
  ok: number;
  errors: number;
  cancelled: number;
  interrupted: number;
  latency: { p50Ms: number; p95Ms: number; maxMs: number };
  byAgent: Map<string, { turns: number; errors: number; durations: number[] }>;
} {
  const durations: number[] = [];
  const byAgent = new Map<string, { turns: number; errors: number; durations: number[] }>();
  let ok = 0;
  let errors = 0;
  let cancelled = 0;
  let interrupted = 0;
  for (const trace of traces) {
    durations.push(trace.durationMs);
    if (trace.outcome === "ok") ok += 1;
    else if (trace.outcome === "cancelled") cancelled += 1;
    else if (trace.outcome === "interrupted") interrupted += 1;
    else errors += 1;
    const agentId = trace.agentId ?? "unknown";
    const entry = byAgent.get(agentId) ?? { turns: 0, errors: 0, durations: [] };
    entry.turns += 1;
    if (trace.outcome !== "ok") entry.errors += 1;
    entry.durations.push(trace.durationMs);
    byAgent.set(agentId, entry);
  }
  return {
    total: traces.length,
    ok,
    errors,
    cancelled,
    interrupted,
    latency: latency(durations),
    byAgent,
  };
}

export function latencyForDurations(values: readonly number[]): {
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
} {
  return latency(values);
}
