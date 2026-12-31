import { mkdtemp, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AutumnFlowDurableKernel } from "../../server/durable";
import { formatDiffReviewPrompt } from "../../shared/diff-review";

describe("Diff inline review prompt & Cross-conversation transcript search", () => {
  const dirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "af-search-test-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("groups multi-file diff review comments into a structured agent prompt", () => {
    const prompt = formatDiffReviewPrompt([
      {
        id: "1",
        file: "src/App.tsx",
        scope: "working",
        hunkLabel: "@@ -10,4 +10,6 @@",
        snippet: "+const foo = bar;",
        comment: "请改用更具语义的变量名",
        createdAt: 1,
      },
      {
        id: "2",
        file: "server/routes.ts",
        scope: "working",
        hunkLabel: null,
        snippet: null,
        comment: "补充 400 参数校验",
        createdAt: 2,
      },
      {
        id: "3",
        file: "src/App.tsx",
        scope: "working",
        hunkLabel: "@@ -40,2 +42,3 @@",
        snippet: null,
        comment: "避免重复订阅 store",
        createdAt: 3,
      },
    ]);

    expect(prompt).toContain("3 条代码变更审查批注（涉及 2 个文件）");
    expect(prompt).toContain("### 文件：`src/App.tsx`");
    expect(prompt).toContain("1. （@@ -10,4 +10,6 @@）请改用更具语义的变量名");
    expect(prompt).toContain("+const foo = bar;");
    expect(prompt).toContain("2. （@@ -40,2 +42,3 @@）避免重复订阅 store");
    expect(prompt).toContain("### 文件：`server/routes.ts`");
    expect(prompt).toContain("3. 补充 400 参数校验");
  });

  it("searches across conversation titles, user prompts, assistant replies, and tool call titles in Durable SQLite", async () => {
    const dir = await makeTempDir();
    const kernel = await AutumnFlowDurableKernel.open({
      dbPath: path.join(dir, "search.sqlite"),
      toolOutputsDir: path.join(dir, "spools"),
    });
    try {
      const c1 = await kernel.createConversation({
        agentId: "codex",
        cwd: "/repo/cardpool",
        title: "排查 PSE 心跳延迟",
      });
      const c2 = await kernel.createConversation({
        agentId: "claude",
        cwd: "/repo/autumnflow",
        title: "重构前端弹窗",
      });

      const t1 = await kernel.beginTurn(c1.conversationId, {
        text: "请检查 sip-gateway-freeswitch-linux 日志",
        blocks: [{ type: "text", text: "请检查 sip-gateway-freeswitch-linux 日志" }],
      });
      await kernel.patchLiveTurn(
        c1.conversationId,
        (live) => {
          live.text = "日志显示 SIP 注册超时发生在 03:15 UTC。";
          live.toolCalls.push({
            id: "tc-1",
            title: "ssh pse journalctl -u sip-gateway",
            kind: "execute",
            name: "run_shell",
            status: "completed",
            startedAt: 1000,
            completedAt: 1200,
            rawInput: null,
            locations: [],
            rawOutput: null,
            rawError: null,
            content: [],
            outputOverflow: null,
            exitCode: 0,
            subagentId: null,
            subagentLabel: null,
          });
        },
        "immediate",
      );
      await kernel.settleTurn(c1.conversationId, { turnId: t1.turnId, status: "done" });

      const t2 = await kernel.beginTurn(c2.conversationId, {
        text: "把权限确认弹窗改成 24 小时持久化",
        blocks: [{ type: "text", text: "把权限确认弹窗改成 24 小时持久化" }],
      });
      await kernel.patchLiveTurn(
        c2.conversationId,
        (live) => {
          live.text = "已完成 AES-256-GCM 密钥库与权限持久化改造。";
        },
        "immediate",
      );
      await kernel.settleTurn(c2.conversationId, { turnId: t2.turnId, status: "done" });

      // Title match
      const titleHits = await kernel.searchConversations("心跳延迟");
      expect(titleHits).toHaveLength(1);
      expect(titleHits[0]).toMatchObject({
        conversationId: c1.conversationId,
        matchKind: "title",
      });

      // Assistant reply match
      const replyHits = await kernel.searchConversations("AES-256-GCM");
      expect(replyHits).toHaveLength(1);
      expect(replyHits[0]).toMatchObject({
        conversationId: c2.conversationId,
        matchKind: "assistant",
      });
      expect(replyHits[0].snippet).toContain("AES-256-GCM");

      // Tool call match
      const toolHits = await kernel.searchConversations("journalctl");
      expect(toolHits).toHaveLength(1);
      expect(toolHits[0]).toMatchObject({
        conversationId: c1.conversationId,
        matchKind: "tool",
      });
    } finally {
      await kernel.close();
    }
  });
});
