// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  setMcpCapabilityHooks,
  startMcpUiServer,
  stopMcpUiServer,
} from "../../server/universal/mcp-ui-server";
import {
  resetCodemodeStateForTests,
  runStudioExecuteCode,
  type StudioCodemodeToolDef,
} from "../../server/universal/mcp-codemode";
import { isBuiltInStudioUiToolCall } from "../../server/runtime/interaction-broker";
import { z } from "zod";

afterEach(async () => {
  setMcpCapabilityHooks({
    isToolEnabled: () => true,
    isSkillEnabled: () => true,
  });
  resetCodemodeStateForTests();
  await stopMcpUiServer();
});

async function connectClient(url: string, headers?: Record<string, string>) {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: headers ? { headers } : undefined,
  });
  const client = new Client(
    { name: "codemode-test-client", version: "1.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  await client.connect(transport);
  return client;
}

describe("Studio MCP Pi Code Mode (@earendil-works/pi-codemode)", () => {
  it("compresses tools/list from 10+ native tools to 2 tools and cuts schema bytes significantly", async () => {
    const info = await startMcpUiServer(0);
    expect(info.codemodeUrl).toBe(`${info.url}?mode=codemode`);

    const nativeClient = await connectClient(info.url);
    const codeClient = await connectClient(info.codemodeUrl);
    try {
      const nativeList = await nativeClient.listTools();
      const codeList = await codeClient.listTools();

      expect(nativeList.tools.length).toBeGreaterThanOrEqual(10);
      expect(codeList.tools.map((t) => t.name).sort()).toEqual([
        "execute_code",
        "search_tools",
      ]);

      const nativeBytes = JSON.stringify(nativeList.tools).length;
      const codeBytes = JSON.stringify(codeList.tools).length;
      expect(codeBytes).toBeLessThan(nativeBytes * 0.45);

      const healthRes = await fetch(`http://127.0.0.1:${info.port}/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as {
        codemodeEndpoint?: string;
        codemode?: {
          supported: boolean;
          savedSchemaRatio: number;
          executions: number;
        };
      };
      expect(health.codemodeEndpoint).toBe(info.codemodeUrl);
      expect(health.codemode?.supported).toBe(true);
      expect(health.codemode?.savedSchemaRatio).toBeGreaterThan(0.55);
    } finally {
      await nativeClient.close();
      await codeClient.close();
    }
  });

  it("supports header activation (x-autumnflow-mcp-mode: codemode) and BM25 search_tools respecting capability switches", async () => {
    const info = await startMcpUiServer(0);
    setMcpCapabilityHooks({
      isToolEnabled: (name) => name !== "render_react_sandbox",
      isSkillEnabled: () => true,
    });

    const client = await connectClient(info.url, {
      "x-autumnflow-mcp-mode": "codemode",
    });
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name).sort()).toEqual([
        "execute_code",
        "search_tools",
      ]);

      const idx = await client.callTool({
        name: "search_tools",
        arguments: { detail: "index" },
      });
      expect(idx.isError).not.toBe(true);
      const idxText = (idx.content as Array<{ text?: string }>)[0]?.text ?? "";
      expect(idxText).toContain("tools.present_gen_ui");
      expect(idxText).not.toContain("render_react_sandbox");

      const search = await client.callTool({
        name: "search_tools",
        arguments: { query: "diagram architecture" },
      });
      expect(search.isError).not.toBe(true);
      const searchStructured = search.structuredContent as { matches?: string[] } | undefined;
      expect(searchStructured?.matches).toContain("render_editorial_diagram");

      const single = await client.callTool({
        name: "search_tools",
        arguments: { tool: "present_gen_ui" },
      });
      const singleText = (single.content as Array<{ text?: string }>)[0]?.text ?? "";
      expect(singleText).toContain("present_gen_ui");
      expect(singleText).toContain("spec");
    } finally {
      await client.close();
    }
  });

  it("chains multiple studio tools in QuickJS-WASI, persists store(), and captures GenUI presentations", async () => {
    const info = await startMcpUiServer(0);
    const client = await connectClient(info.codemodeUrl);
    try {
      // 1. Chain list_studio_skills + get_studio_skill + store() in a single round-trip.
      const chainRes = await client.callTool({
        name: "execute_code",
        arguments: {
          code: [
            "const { skills } = await tools.list_studio_skills();",
            "const first = skills[0];",
            "store('firstSkill', first.name);",
            "const doc = await tools.get_studio_skill({ name: first.name });",
            "return { count: skills.length, picked: first.name, title: doc.title };",
          ].join("\n"),
        },
      });
      expect(chainRes.isError).not.toBe(true);
      const chainPayload = chainRes.structuredContent as {
        ok: boolean;
        kind: string;
        value: { count: number; picked: string; title: string };
        calls: Array<{ name: string; status: string }>;
        presentations: unknown[];
      };
      expect(chainPayload.ok).toBe(true);
      expect(chainPayload.kind).toBe("codemode-result");
      expect(chainPayload.value.count).toBeGreaterThanOrEqual(2);
      expect(chainPayload.calls.map((c) => c.name)).toEqual([
        "list_studio_skills",
        "get_studio_skill",
      ]);
      expect(chainPayload.presentations).toEqual([]);

      // 2. Read persisted store value + emit a declarative GenUI view & interactive card.
      const uiRes = await client.callTool({
        name: "execute_code",
        arguments: {
          code: [
            "const remembered = load('firstSkill');",
            "const gen = await tools.present_gen_ui({",
            "  title: 'Code Mode 看板',",
            "  spec: {",
            "    root: 'root',",
            "    elements: {",
            "      root: { type: 'Stack', props: {}, children: ['m1'] },",
            "      m1: { type: 'Metric', props: { label: '已记忆技能', value: remembered } }",
            "    }",
            "  }",
            "});",
            "const card = await tools.show_interactive_card({",
            "  title: '检查清单',",
            "  cardType: 'checklist',",
            "  data: { items: [{ id: 'c1', title: '沙箱验证', checked: true }] }",
            "});",
            "return { remembered, genId: gen.id, cardId: card.id };",
          ].join("\n"),
        },
      });
      expect(uiRes.isError).not.toBe(true);
      const uiPayload = uiRes.structuredContent as {
        ok: boolean;
        value: { remembered: string; genId: string; cardId: string };
        presentations: Array<{
          toolName: string;
          structuredContent: { kind?: string; title?: string; id?: string };
        }>;
      };
      expect(uiPayload.ok).toBe(true);
      expect(uiPayload.value.remembered).toBe(chainPayload.value.picked);
      expect(uiPayload.presentations).toHaveLength(2);
      expect(uiPayload.presentations[0]?.toolName).toBe("present_gen_ui");
      expect(uiPayload.presentations[0]?.structuredContent.kind).toBe("gen-ui");
      expect(uiPayload.presentations[1]?.toolName).toBe("show_interactive_card");
      expect(uiPayload.presentations[1]?.structuredContent.kind).toBe("checklist");
    } finally {
      await client.close();
    }
  });

  it("isolates infinite loops via QuickJS interrupt budget and surfaces script errors cleanly", async () => {
    const defs: StudioCodemodeToolDef[] = [
      {
        name: "ping",
        description: "Ping",
        inputSchema: { type: "object" },
        zodSchema: z.object({}),
        invoke: () => ({ content: [{ type: "text", text: "pong" }] }),
      },
    ];

    const infRes = await runStudioExecuteCode(defs, {
      code: "while (true) {}",
      interruptBudget: 20_000,
      timeoutMs: 2_000,
    });
    expect(infRes.isError).toBe(true);
    const infStructured = infRes.structuredContent as {
      ok: boolean;
      error?: { kind?: string };
    };
    expect(infStructured.ok).toBe(false);
    expect(infStructured.error?.kind).toBe("timeout");

    // Also verifies markdown fence tolerance + clean script error reporting.
    const errRes = await runStudioExecuteCode(defs, {
      code: "```js\nthrow new Error('boom from sandbox');\n```",
    });
    expect(errRes.isError).toBe(true);
    const errText = (errRes.content as Array<{ text?: string }>)[0]?.text ?? "";
    expect(errText).toContain("boom from sandbox");
  });

  it("auto-trusts studio-ui search_tools and execute_code in interaction broker", () => {
    expect(
      isBuiltInStudioUiToolCall({
        name: "mcp__studio-ui__execute_code",
        title: "execute_code",
        kind: "mcp",
      }),
    ).toBe(true);
    expect(
      isBuiltInStudioUiToolCall({
        name: "search_tools",
        title: "search_tools",
        kind: "mcp",
      }),
    ).toBe(true);
  });
});
