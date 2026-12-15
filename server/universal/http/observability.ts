/**
 * `/api/universal/observability/*` — local-first trace and operations views.
 */
import { Hono } from "hono";
import { json } from "./shared";
import { startStudioCore } from "../../studio-core";
import { getObservability } from "../../observability";
import {
  buildObservabilityOverview,
  clampObservabilityWindowMs,
} from "../../observability/overview";
import { getStudioMcpHealthSnapshot } from "../../runtime/mcp-health";
import { getMcpUiServerInfo } from "../mcp-ui-server";

export const observabilityRouter = new Hono();

interface ObservabilityHostState {
  mode: "local" | "daemon";
  startedAtMs: number;
}

const processStartedAtMs = Date.now() - Math.floor(process.uptime() * 1000);
let hostState: ObservabilityHostState = {
  mode: "local",
  startedAtMs: processStartedAtMs,
};

export function setObservabilityHostState(next: ObservabilityHostState): void {
  hostState = { ...next };
}

export function resetObservabilityHostState(): void {
  hostState = { mode: "local", startedAtMs: processStartedAtMs };
}

function windowMsFromQuery(value: string | undefined): number | undefined {
  if (!value || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

async function overviewResponse(windowMs?: number): Promise<Response> {
  const core = await startStudioCore();
  const now = Date.now();
  const effectiveWindowMs = clampObservabilityWindowMs(windowMs);
  const work = core.runtimeManager.inspectActiveWork();
  const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
  const sampleWindowStartMs = now - Math.max(effectiveWindowMs, FOURTEEN_DAYS_MS);
  const [catalog, usageSamples] = await Promise.all([
    core.kernel.listCatalog(),
    core.kernel.readTurnUsageSamples(sampleWindowStartMs),
  ]);
  const queuedPrompts = catalog.reduce((sum, row) => sum + row.queuedCount, 0);
  const telemetry = getObservability();
  await telemetry.ensureInit();
  const mcpInfo = getMcpUiServerInfo();
  const mcpHealth = getStudioMcpHealthSnapshot();

  const overview = await buildObservabilityOverview({
    service: telemetry,
    windowMs: effectiveWindowMs,
    now,
    usageSamples,
    work: { ...work, queuedPrompts },
    daemon: {
      mode: hostState.mode,
      healthy: true,
      pid: process.pid,
      uptimeMs: Math.max(0, Date.now() - hostState.startedAtMs),
      activeTurns: work.activeTurns,
      connectedAgents: work.connectedAgents.length,
      draining: work.draining,
    },
    mcp: {
      mode: "stateless",
      protocolVersion: mcpInfo?.protocolVersion ?? "2026-07-28",
      running: Boolean(mcpInfo),
      url: mcpInfo?.url ?? null,
      port: mcpInfo?.port ?? null,
      discoveries: mcpHealth.discoveries,
      disconnects: mcpHealth.disconnects,
      requests: mcpHealth.requests,
      failures: mcpHealth.failures,
      activeRequests: mcpHealth.activeRequests,
      lastRequestAt: mcpHealth.lastRequestAt,
      lastDiscoveredAt: mcpHealth.lastDiscoveredAt,
      hasDiscoveredClient: mcpHealth.hasDiscoveredClient,
    },
    telemetry: {
      enabled: telemetry.enabled,
      storage: "sqlite",
      dbPath: telemetry.dbPath,
      droppedSpans: telemetry.droppedSpans,
      droppedMeasurements: telemetry.droppedMeasurements,
    },
  });

  return json({ ok: true, overview });
}

observabilityRouter.get("/overview", async (c) =>
  overviewResponse(windowMsFromQuery(c.req.query("windowMs"))),
);

observabilityRouter.get("/traces", async (c) => {
  const limitRaw = c.req.query("limit");
  const limit =
    limitRaw && /^\d+$/.test(limitRaw) ? Number(limitRaw) : undefined;
  const errors = c.req.query("errors") === "1" || c.req.query("errors") === "true";
  const traces = await getObservability().listTraces({
    limit,
    errors,
    windowMs: windowMsFromQuery(c.req.query("windowMs")),
  });
  return json({ ok: true, traces });
});

observabilityRouter.get("/traces/:traceId", async (c) => {
  const traceId = c.req.param("traceId");
  const trace = await getObservability().getTrace(traceId);
  if (!trace) {
    return json({ ok: false, error: `Unknown trace: ${traceId}` }, 404);
  }
  return json({ ok: true, trace });
});
