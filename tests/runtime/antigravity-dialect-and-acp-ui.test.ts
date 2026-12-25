// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  BUILTIN_AGENT_PROFILES,
  resolveRuntimePlugin,
} from "../../server/runtime/catalog";
import { AutumnFlowDurableKernel } from "../../server/durable/kernel";
import { TurnEventProjector } from "../../server/durable/projector";
import {
  projectLiveMessage,
  projectTranscriptAndLiveToMessages,
} from "../../src/lib/durable-view-adapter";
import {
  countTextDiffLines,
  summarizeTurnFileChanges,
} from "../../src/lib/turn-edits-summary";
import { rmTempDir } from "../helpers/tmp-cleanup";

describe("Enhanced Antigravity dialect & ACP live focus / plan / diff projection", () => {
  let tmpRoot = "";

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "af-agy-dialect-"));
  });

  afterEach(() => {
    rmTempDir(tmpRoot);
  });

  it("normalizes Antigravity PascalCase tool inputs into ACP locations, kind, diff blocks, and semantic events", () => {
    const agyProfile = BUILTIN_AGENT_PROFILES.find((p) => p.id === "antigravity")!;
    const plugin = resolveRuntimePlugin(agyProfile);
    expect(plugin.dialect?.normalizeToolCallUpdate).toBeTypeOf("function");
    expect(plugin.dialect?.transformSessionUpdate).toBeTypeOf("function");

    // 1. edit_file with PascalCase Path + Target/Replacement -> kind:"edit", locations, synthesized diff
    const normalizedEdit = plugin.dialect!.normalizeToolCallUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "tc-edit-1",
      name: "edit_file",
      title: "edit_file",
      status: "completed",
      rawInput: {
        Path: "D:\\repo\\src\\demo.ts",
        Target: "const a = 1;\nconst b = 2;",
        Replacement: "const a = 1;\nconst b = 3;\nconst c = 4;",
      },
    })!;
    expect(normalizedEdit.kind).toBe("edit");
    expect(normalizedEdit.title).toBe("编辑 demo.ts");
    expect(normalizedEdit.locations).toEqual([{ path: "D:\\repo\\src\\demo.ts" }]);
    expect(normalizedEdit.content).toEqual([
      {
        type: "diff",
        path: "D:\\repo\\src\\demo.ts",
        oldText: "const a = 1;\nconst b = 2;",
        newText: "const a = 1;\nconst b = 3;\nconst c = 4;",
      },
    ]);

    // 2. run_command honors toolSummary when title is generic
    const normalizedCmd = plugin.dialect!.normalizeToolCallUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "tc-cmd-1",
      name: "run_command",
      title: "run_command",
      status: "in_progress",
      rawInput: {
        CommandLine: "bun run typecheck",
        toolSummary: "Typecheck workspace",
      },
    })!;
    expect(normalizedCmd.kind).toBe("execute");
    expect(normalizedCmd.title).toBe("Typecheck workspace");
    expect((normalizedCmd.rawInput as Record<string, unknown>).command).toBe("bun run typecheck");

    // 3. task_boundary emits thread_goal; write_file with RequestFeedback emits plan_proposed
    const goalRes = plugin.dialect!.transformSessionUpdate!({
      sessionId: "sess-1",
      now: Date.now(),
      raw: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-tb-1",
          name: "task_boundary",
          rawInput: {
            TaskName: "Upgrade ACP Dialect",
            TaskStatus: "Normalizing tool diffs",
            TaskSummary: "Add full Antigravity tool & plan support",
            Mode: "EXECUTION",
          },
        },
      },
    });
    expect(goalRes?.events?.some((e) => e.type === "thread_goal" && e.state === "set")).toBe(true);

    const planRes = plugin.dialect!.transformSessionUpdate!({
      sessionId: "sess-1",
      now: Date.now(),
      raw: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-plan-1",
          name: "write_file",
          status: "completed",
          rawInput: {
            Path: "C:\\artifacts\\implementation_plan.md",
            Content: "# Plan\n\n1. Normalize Antigravity tools",
            ArtifactMetadata: { RequestFeedback: true, UserFacing: true, Summary: "Plan" },
          },
        },
      },
    });
    expect(planRes?.events).toContainEqual(
      expect.objectContaining({
        type: "plan_proposed",
        text: "# Plan\n\n1. Normalize Antigravity tools",
      }),
    );
  });

  it("projects update_focus, update_steps, and normalized Antigravity edits through Durable kernel into accurate live and settled views", async () => {
    const agyProfile = BUILTIN_AGENT_PROFILES.find((p) => p.id === "antigravity")!;
    const dialect = resolveRuntimePlugin(agyProfile).dialect!;
    const kernel = await AutumnFlowDurableKernel.open({
      dbPath: path.join(tmpRoot, "durable.sqlite"),
      toolOutputsDir: path.join(tmpRoot, "spools"),
    });

    try {
      const { conversationId } = await kernel.createConversation({
        agentId: "antigravity",
        cwd: "d:\\repo",
        title: "Dialect E2E",
      });
      await kernel.beginTurn(conversationId, {
        turnId: "turn-1",
        requestId: "req-1",
        text: "Fix MCP and show file diff counts",
        blocks: [{ type: "text", text: "Fix MCP and show file diff counts" }],
        images: [],
      });

      const projector = new TurnEventProjector({
        kernel,
        conversationId,
        turnId: "turn-1",
      });

      // Emit update_focus & update_steps -> must populate focusSummary and plan without cluttering toolCalls
      projector.handleRawUpdate({
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-focus",
          name: "update_focus",
          rawInput: { focus: "Inspecting MCP injection pipeline" },
        },
      });
      projector.handleRawUpdate({
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-steps",
          name: "update_steps",
          rawInput: {
            steps: [
              { title: "Audit project-extensions", status: "done" },
              { title: "Upgrade TurnDiffViewer", status: "in_progress" },
            ],
          },
        },
      });

      // Emit normalized Antigravity multi-edit (including duplicate lines to test Myers diff accuracy)
      const editUpdate = dialect.normalizeToolCallUpdate!({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-edit",
        name: "edit_file",
        status: "completed",
        rawInput: {
          Path: "D:\\repo\\src\\Button.tsx",
          Edits: [
            { Target: "return (\n  <div />\n);", Replacement: "return (\n  <div />\n  <div />\n);" },
          ],
        },
      })!;
      projector.handleRawUpdate({ update: editUpdate });
      projector.handleRawUpdate({
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Done updating Button.tsx." },
        },
      });

      await projector.flush();

      const live = await kernel.snapshotLive(conversationId);
      const liveMsg = projectLiveMessage(live)!;
      expect(liveMsg.focusSummary).toBe("Inspecting MCP injection pipeline");
      expect(liveMsg.plan).toEqual([
        { content: "Audit project-extensions", priority: undefined, status: "completed" },
        { content: "Upgrade TurnDiffViewer", priority: undefined, status: "in_progress" },
      ]);
      // Meta tools must NOT pollute toolCalls
      expect(liveMsg.toolCalls?.map((t) => t.id)).toEqual(["tc-edit"]);

      // Verify sequential update_steps without explicit update_focus advances fallback focusSummary
      const { conversationId: stepConvId } = await kernel.createConversation({
        agentId: "antigravity",
        cwd: tmpRoot,
        title: "Step Focus Progression",
      });
      await kernel.beginTurn(stepConvId, {
        turnId: "turn-step-prog",
        requestId: "req-step-prog",
        text: "Run multi-step plan",
        blocks: [{ type: "text", text: "Run multi-step plan" }],
        images: [],
      });
      const stepProjector = new TurnEventProjector({
        kernel,
        conversationId: stepConvId,
        turnId: "turn-step-prog",
      });
      stepProjector.handleRawUpdate({
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-s1",
          name: "update_steps",
          rawInput: {
            steps: [
              { title: "Step 1: Commit spike", status: "in_progress" },
              { title: "Step 2: Rebase master", status: "pending" },
            ],
          },
        },
      });
      await stepProjector.flush();
      expect((await kernel.snapshotLive(stepConvId))?.focusSummary).toBe("Step 1: Commit spike");

      stepProjector.handleRawUpdate({
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-s2",
          name: "update_steps",
          rawInput: {
            steps: [
              { title: "Step 1: Commit spike", status: "done" },
              { title: "Step 2: Rebase master", status: "in_progress" },
            ],
          },
        },
      });
      await stepProjector.flush();
      expect((await kernel.snapshotLive(stepConvId))?.focusSummary).toBe("Step 2: Rebase master");
      await stepProjector.dispose();

      // Accurate Myers diff handles duplicate `<div />` line (+1, -0 instead of Set-based +0/-0!)
      const summaries = summarizeTurnFileChanges(liveMsg.toolCalls ?? [], "d:\\repo");
      expect(summaries).toHaveLength(1);
      expect(summaries[0]).toMatchObject({
        path: "src/Button.tsx",
        status: "modified",
        additions: 1,
        deletions: 0,
        editCount: 1,
      });

      await projector.dispose();
      await kernel.settleTurn(conversationId, { turnId: "turn-1", status: "done" });

      const window = await kernel.readEntriesWindow(conversationId);
      const msgs = projectTranscriptAndLiveToMessages(window, undefined);
      const settledTurn = msgs.find((m) => m.role === "assistant")!;
      expect(settledTurn.focusSummary).toBe("Inspecting MCP injection pipeline");
      expect(settledTurn.plan).toHaveLength(2);
    } finally {
      await kernel.close();
    }
  });

  it("counts duplicate lines and new files accurately via countTextDiffLines", () => {
    expect(countTextDiffLines("a\na\n", "a\na\na\n")).toEqual({ additions: 1, deletions: 0 });
    expect(countTextDiffLines(null, "line1\nline2\nline3")).toEqual({ additions: 3, deletions: 0 });
  });

  it("exposes studio-ui report_focus & report_steps tools and projects prefixed calls into Durable focus/plan", async () => {
    const { STUDIO_UI_TOOL_NAMES } = await import("../../server/universal/studio-tools");
    expect(STUDIO_UI_TOOL_NAMES).toContain("report_focus");
    expect(STUDIO_UI_TOOL_NAMES).toContain("report_steps");

    const kernel = await AutumnFlowDurableKernel.open({
      dbPath: path.join(tmpRoot, "progress-mcp.sqlite"),
      toolOutputsDir: path.join(tmpRoot, "progress-spools"),
    });
    try {
      const { conversationId } = await kernel.createConversation({
        agentId: "codex",
        cwd: tmpRoot,
        title: "Studio Progress MCP",
      });
      await kernel.beginTurn(conversationId, {
        turnId: "turn-progress",
        requestId: "req-progress",
        text: "Refactor and verify",
        blocks: [{ type: "text", text: "Refactor and verify" }],
        images: [],
      });
      const projector = new TurnEventProjector({
        kernel,
        conversationId,
        turnId: "turn-progress",
      });
      projector.handleRawUpdate({
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-mcp-focus",
          name: "mcp__studio-ui__report_focus",
          rawInput: { focus: "校验 Git numstat 汇总" },
        },
      });
      projector.handleRawUpdate({
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-mcp-steps",
          name: "studio-ui:report_steps",
          rawInput: {
            steps: [
              { title: "实现 git/numstat", status: "completed" },
              { title: "运行 CI 门禁", status: "in_progress" },
            ],
          },
        },
      });
      await projector.flush();
      const live = await kernel.snapshotLive(conversationId);
      const msg = projectLiveMessage(live)!;
      expect(msg.focusSummary).toBe("校验 Git numstat 汇总");
      expect(msg.plan).toHaveLength(2);
      expect(msg.toolCalls).toEqual([]);
      await projector.dispose();
    } finally {
      await kernel.close();
    }
  });
});
