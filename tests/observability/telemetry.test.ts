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
