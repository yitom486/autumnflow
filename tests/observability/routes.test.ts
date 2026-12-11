// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ObservabilityService } from "../../server/observability/telemetry";
import { setObservabilityForTests } from "../../server/observability/telemetry";
import { observabilityRouter } from "../../server/universal/http/observability";
import type { ObservabilityTraceView } from "../../shared/observability";

const trace: ObservabilityTraceView = {
  traceId: "trace-known",
  startedMs: Date.parse("2026-12-12T10:00:00.000Z"),
  endedMs: Date.parse("2026-12-12T10:00:01.000Z"),
  durationMs: 1_000,
  rootName: "autumnflow.turn",
  status: "error",
  outcome: "error",
  agentId: "codex",
  conversationId: "1",
  turnId: "turn-known",
  spanCount: 1,
  eventCount: 0,
  errorKind: "TEST_ERROR",
  spans: [],
};

afterEach(() => {
  setObservabilityForTests(null);
});

describe("observability HTTP routes", () => {
  it("normalizes trace filters before querying the recorder", async () => {
    const listTraces = vi.fn(async () => []);
    setObservabilityForTests({
      listTraces,
      getTrace: async () => null,
    } as unknown as ObservabilityService);

    const response = await observabilityRouter.request(
      "http://localhost/traces?limit=7&errors=true&windowMs=3600000",
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, traces: [] });
    expect(listTraces).toHaveBeenCalledWith({
      limit: 7,
      errors: true,
      windowMs: 3_600_000,
    });

    await observabilityRouter.request(
      "http://localhost/traces?limit=bad&errors=0&windowMs=not-a-number",
    );
    expect(listTraces).toHaveBeenLastCalledWith({
      limit: undefined,
      errors: false,
      windowMs: undefined,
    });
  });

  it("returns a known trace and a stable 404 for an unknown trace", async () => {
    setObservabilityForTests({
      listTraces: async () => [],
      getTrace: async (traceId: string) =>
        traceId === trace.traceId ? trace : null,
    } as unknown as ObservabilityService);

    const known = await observabilityRouter.request(
      `http://localhost/traces/${trace.traceId}`,
    );
    expect(known.status).toBe(200);
    await expect(known.json()).resolves.toEqual({ ok: true, trace });

    const missing = await observabilityRouter.request(
      "http://localhost/traces/trace-missing",
    );
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toEqual({
      ok: false,
      error: "Unknown trace: trace-missing",
    });
  });
});
