// @vitest-environment node

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ObservabilityService } from "../../server/observability/telemetry";
import { rmTempDir } from "../helpers/tmp-cleanup";

describe("local observability recorder", () => {
  let tmpDir: string;
  let service: ObservabilityService;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-observability-"));
    service = new ObservabilityService({
      enabled: true,
      dbPath: path.join(tmpDir, "observability.sqlite"),
    });
  });

  afterEach(async () => {
    await service.close();
    rmTempDir(tmpDir);
  });

  it("stores turn traces, child spans and events", async () => {
    await service.runTurn(
      {
        conversationId: 42,
        turnId: "turn-42",
        agentId: "codex",
        model: "test-model",
        approvalMode: "ask",
      },
      async (handle) => {
        handle.event("autumnflow.first_token", { "autumnflow.at.ms": 12 });
        await handle.span(
          "autumnflow.agent.prompt",
          { "autumnflow.prompt.blocks": 1 },
          async () => undefined,
        );
        handle.setOutcome("ok", { "autumnflow.turn.stop.reason": "end_turn" });
      },
    );
    await service.flush();

    const summaries = await service.listTraces({ limit: 10 });
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      conversationId: "42",
      turnId: "turn-42",
      agentId: "codex",
      outcome: "ok",
      errorKind: null,
    });

    const trace = await service.getTrace(summaries[0].traceId);
    expect(trace).not.toBeNull();
    expect(trace?.eventCount).toBeGreaterThanOrEqual(1);
    expect(trace?.spans.map((span) => span.name)).toEqual(
      expect.arrayContaining(["autumnflow.turn", "autumnflow.agent.prompt"]),
    );
  });

  it("records first-token timing and tool lifecycle events without tool output", async () => {
    await service.runTurn(
      {
        conversationId: 9,
        turnId: "turn-tools",
        agentId: "codex",
        model: "test-model",
      },
      async (handle) => {
        service.recordEvent(handle, { kind: "first_thought", at: 8 });
        service.recordEvent(handle, { kind: "first_token", at: 12 });
        service.recordEvent(handle, {
          kind: "tool_start",
          at: 13,
          toolId: "tool-1",
          toolName: "read_file",
          toolTitle: "C:\\Users\\alice\\private-tool-output.txt",
          toolKind: "read",
          status: "running",
        });
        service.recordEvent(handle, {
          kind: "tool_end",
          at: 21,
          toolId: "tool-1",
          toolName: "read_file",
          toolTitle: "C:\\Users\\alice\\private-tool-output.txt",
          toolKind: "read",
          status: "completed",
        });
        handle.setOutcome("ok");
      },
    );
    await service.flush();

    const [summary] = await service.listTraces({ limit: 10 });
    const trace = await service.getTrace(summary.traceId);
    expect(trace).not.toBeNull();
    const events = trace!.spans.flatMap((span) => span.events);
    expect(events.map((event) => event.name)).toEqual(
      expect.arrayContaining([
        "autumnflow.first_thought",
        "autumnflow.first_token",
        "autumnflow.tool_start",
        "autumnflow.tool_end",
      ]),
    );
    expect(
      events.find((event) => event.name === "autumnflow.first_token")
        ?.attributes["autumnflow.at.ms"],
    ).toBe(12);
    expect(
      events.find((event) => event.name === "autumnflow.tool_end")?.attributes,
    ).toMatchObject({
      "autumnflow.tool.id": "tool-1",
      "autumnflow.tool.name": "read_file",
      "autumnflow.tool.kind": "read",
      "autumnflow.tool.status": "completed",
      "autumnflow.at.ms": 21,
    });
    expect(JSON.stringify(trace)).not.toContain("private-tool-output");
  });

  it("persists every concurrently completed turn with a unique trace id", async () => {
    const turns = 24;
    await Promise.all(
      Array.from({ length: turns }, async (_, index) => {
        await service.runTurn(
          {
            conversationId: 100 + index,
            turnId: `concurrent-${index}`,
            agentId: index % 2 === 0 ? "codex" : "claude",
          },
          async (handle) => {
            handle.event("autumnflow.first_token", {
              "autumnflow.at.ms": index,
            });
            await handle.span(
              "autumnflow.agent.prompt",
              { "autumnflow.prompt.blocks": 1 },
              async () => undefined,
            );
            handle.setOutcome(index % 5 === 0 ? "error" : "ok", {
              "autumnflow.turn.stop.reason": "end_turn",
            });
          },
        );
      }),
    );
    await service.flush();

    const summaries = await service.listTraces({ limit: 100 });
    expect(summaries).toHaveLength(turns);
    expect(new Set(summaries.map((summary) => summary.traceId)).size).toBe(
      turns,
    );
    expect(
      summaries
        .map((summary) => summary.turnId)
        .sort((left, right) => Number(left?.split("-")[1]) - Number(right?.split("-")[1])),
    ).toEqual(
      Array.from({ length: turns }, (_, index) => `concurrent-${index}`),
    );
  });

  it("persists only a bounded error kind, never an error message or path", async () => {
    const secret =
      "provider failed while reading C:\\Users\\alice\\private-prompt.txt";

    await service.runTurn(
      {
        conversationId: 7,
        turnId: "turn-error",
        agentId: "claude",
      },
      async (handle) => {
        handle.setOutcome(
          "error",
          { "autumnflow.turn.error.kind": "AUTH_FAILED" },
          { name: "AUTH_FAILED", message: secret },
        );
      },
    );
    await service.flush();

    const [summary] = await service.listTraces({ limit: 10 });
    expect(summary.outcome).toBe("error");
    expect(summary.errorKind).toBe("AUTH_FAILED");

    const trace = await service.getTrace(summary.traceId);
    const stored = JSON.stringify(trace);
    expect(stored).not.toContain("private-prompt");
    expect(stored).not.toContain("C:\\Users");
    expect(stored).not.toContain(secret);
  });

  it("normalizes and bounds error names before storing them", async () => {
    const unsafeName = `AUTH FAILED\n${"x".repeat(120)}`;
    await service.runTurn(
      {
        conversationId: 8,
        turnId: "turn-unsafe-error-name",
        agentId: "claude",
      },
      async (handle) => {
        handle.setOutcome("error", {}, {
          name: unsafeName,
          message: "sensitive provider response",
        });
      },
    );
    await service.flush();

    const [summary] = await service.listTraces({ limit: 10 });
    expect(summary.errorKind).toMatch(/^[A-Za-z0-9_.:-]+$/);
    expect(summary.errorKind?.startsWith("AUTH_FAILED_")).toBe(true);
    expect(summary.errorKind?.length).toBeLessThanOrEqual(96);
    expect(JSON.stringify(await service.getTrace(summary.traceId))).not.toContain(
      "sensitive provider response",
    );
  });

  it("filters error traces without dropping successful turns", async () => {
    for (const [turnId, outcome] of [
      ["filter-ok", "ok"],
      ["filter-error", "error"],
      ["filter-cancelled", "cancelled"],
    ] as const) {
      await service.runTurn(
        { conversationId: 20, turnId, agentId: "codex" },
        async (handle) => handle.setOutcome(outcome),
      );
    }
    await service.flush();

    const errors = await service.listTraces({ limit: 10, errors: true });
    expect(errors.map((trace) => trace.turnId)).toEqual(["filter-error"]);
    const all = await service.listTraces({ limit: 10 });
    expect(all.map((trace) => trace.turnId)).toEqual(
      expect.arrayContaining(["filter-ok", "filter-error", "filter-cancelled"]),
    );
  });

  it("bounds the overview trace scan and reports truncation", async () => {
    for (let index = 0; index < 3; index += 1) {
      await service.runTurn(
        {
          conversationId: 30 + index,
          turnId: `window-${index}`,
          agentId: "codex",
        },
        async (handle) => handle.setOutcome("ok"),
      );
    }
    await service.flush();

    const bounded = await service.getTurnTraceWindow(60_000, 2);
    expect(bounded.traces).toHaveLength(2);
    expect(bounded.truncated).toBe(true);

    const complete = await service.getTurnTraceWindow(60_000, 10);
    expect(complete.traces).toHaveLength(3);
    expect(complete.truncated).toBe(false);
  });

  it("keeps the callback and turns it into a no-op when disabled", async () => {
    const dbPath = path.join(tmpDir, "disabled.sqlite");
    const disabled = new ObservabilityService({ enabled: false, dbPath });
    let callbackRan = false;
    try {
      await disabled.runTurn(
        { conversationId: 1, turnId: "disabled", agentId: "codex" },
        async (handle) => {
          callbackRan = true;
          handle.event("autumnflow.first_token", { "autumnflow.at.ms": 1 });
          handle.setOutcome("ok");
        },
      );
      await disabled.flush();

      expect(callbackRan).toBe(true);
      expect(disabled.dbPath).toBeNull();
      expect(await disabled.listTraces({ limit: 10 })).toEqual([]);
      expect(await disabled.getTrace("missing")).toBeNull();
      expect(fs.existsSync(dbPath)).toBe(false);
    } finally {
      await disabled.close();
    }
  });

  it("reopens cleanly after close within the same process", async () => {
    const runOkTurn = async (turnId: string) => {
      await service.runTurn(
        { conversationId: 1, turnId, agentId: "codex" },
        async (handle) => handle.setOutcome("ok"),
      );
      await service.flush();
    };

    await runOkTurn("before-close");
    await service.close();
    await runOkTurn("after-close");

    const traces = await service.listTraces({ limit: 10 });
    expect(traces.map((trace) => trace.turnId)).toEqual(
      expect.arrayContaining(["before-close", "after-close"]),
    );
  });
});
