import { describe, it, expect, afterAll } from "vitest";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { startMcpUiServer, stopMcpUiServer, getMcpUiServerInfo } from "../../server/universal/mcp-ui-server";
import { convertAcpMessages } from "../../src/lib/acp-assistant";

describe("Studio MCP and ACP tool messages", () => {
  afterAll(async () => {
    await stopMcpUiServer();
  });

  it("boots the MCP server on an isolated dedicated port", async () => {
    const info = await startMcpUiServer(0);
    expect(info.port).toBeGreaterThan(0);
    expect(info.url).toContain(`:${info.port}/mcp`);
    expect(getMcpUiServerInfo()?.port).toBe(info.port);

    // Verify /health endpoint returns server details
    const res = await fetch(`http://127.0.0.1:${info.port}/health`);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data.name).toBe("studio-ui");
    expect(data.port).toBe(info.port);
    expect(data.endpoint).toContain("/mcp");
    expect(data.protocolVersion).toBe("2026-07-28");

    // Verify /mcp endpoint accepts Streamable HTTP requests
    const mcpRes = await fetch(`http://127.0.0.1:${info.port}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "init-1",
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      }),
    });
    expect(mcpRes.status).toBe(200);
    expect(mcpRes.headers.get("mcp-session-id")).toBeNull();
    await mcpRes.text();
  });

  it("maps ACP generative UI tool calls with full structured args and rawOutput in convertAcpMessages", () => {
    const msg = {
      id: "msg-gen-ui",
      role: "assistant" as const,
      content: "这里是结论",
      timestamp: "12:00",
      toolCalls: [
        {
          id: "tc-card-1",
          name: "show_interactive_card",
          title: "show_interactive_card",
          status: "completed" as const,
          rawInput: {
            title: "重构技术选型",
            cardType: "decision",
            data: {
              options: [
                { id: "opt-a", label: "方案 A", recommended: true },
                { id: "opt-b", label: "方案 B" },
              ],
            },
          },
          rawOutput: { status: "ok" },
        },
        {
          id: "tc-sandbox-1",
          name: "render_react_sandbox",
          title: "render_react_sandbox",
          status: "completed" as const,
          rawInput: {
            title: "倒计时组件原型",
            code: "function App() { return <div>Timer</div>; }",
            template: "react",
          },
        },
      ],
    };

    const converted = convertAcpMessages([msg]);
    expect(converted.length).toBe(1);
    if (!Array.isArray(converted[0].content)) throw new Error("expected content parts");
    const part0 = converted[0].content[0];
    expect(part0.type).toBe("tool-call");
    expect(part0.toolName).toBe("show_interactive_card");
    expect(part0.args.title).toBe("重构技术选型");
    expect(part0.args.cardType).toBe("decision");
    expect(part0.result).toEqual({ status: "ok" });

    const part1 = converted[0].content[1];
    expect(part1.type).toBe("tool-call");
    expect(part1.toolName).toBe("render_react_sandbox");
    expect(part1.args.code).toContain("Timer");
  });

  it("calls list_studio_skills and get_studio_skill via MCP JSON-RPC tools/call", async () => {
    const info = await startMcpUiServer(0);
    const transport = new StreamableHTTPClientTransport(new URL(info.url));
    const client = new Client({ name: "skills-test", version: "1.0.0" });
    try {
      await client.connect(transport);
      const listData = await client.callTool({
        name: "list_studio_skills",
        arguments: {},
      });
      const listContent = listData.content[0];
      expect(listContent.type).toBe("text");
      if (listContent.type === "text") {
        expect(listContent.text).toContain("diagram-design");
        expect(listContent.text).toContain("出版级矢量图表设计");
        expect(listContent.text).toContain("generative-ui");
        expect(listContent.text).toContain("生成式富交互卡片");
      }

      const getData = await client.callTool({
        name: "get_studio_skill",
        arguments: { name: "diagram-design" },
      });
      const getContent = getData.content[0];
      expect(getContent.type).toBe("text");
      if (getContent.type === "text") {
        expect(getContent.text).toContain("出版级矢量图表设计指南");
        expect(getContent.text).toContain("architecture");
      }
    } finally {
      await client.close();
    }
  });

  it("validates render_editorial_diagram payloads and parses stringified JSON data", async () => {
    const info = await startMcpUiServer(0);
    const transport = new StreamableHTTPClientTransport(new URL(info.url));
    const client = new Client({ name: "diagram-validation-test", version: "1.0.0" });
    try {
      await client.connect(transport);

      const emptyFlow = await client.callTool({
        name: "render_editorial_diagram",
        arguments: {
          title: "空流程图",
          diagramType: "flowchart",
          data: {},
        },
      });
      expect(emptyFlow.isError).toBe(true);
      const errText = (emptyFlow.content as Array<{ text?: string }>)[0]?.text ?? "";
      expect(errText).toContain("steps");

      const validFlow = await client.callTool({
        name: "render_editorial_diagram",
        arguments: {
          title: "发布流水线",
          diagramType: "flowchart",
          data: JSON.stringify({
            steps: [
              { id: "lint", label: "代码检查", status: "completed" },
              { id: "deploy", label: "发布", status: "active" },
            ],
            connections: [{ from: "lint", to: "deploy", label: "通过" }],
          }),
        },
      });
      expect(validFlow.isError).not.toBe(true);
      const structured = validFlow.structuredContent as {
        kind?: string;
        diagramType?: string;
        data?: { steps?: unknown[] };
      };
      expect(structured.kind).toBe("diagram");
      expect(structured.diagramType).toBe("flowchart");
      expect(structured.data?.steps).toHaveLength(2);
    } finally {
      await client.close();
    }
  });

  it("accepts array and shorthand specs in present_gen_ui and exposes primitive families in tool schema", async () => {
    const info = await startMcpUiServer(0);
    const transport = new StreamableHTTPClientTransport(new URL(info.url));
    const client = new Client({ name: "genui-shorthand-test", version: "1.0.0" });
    try {
      await client.connect(transport);

      const tools = await client.listTools();
      const genUiTool = tools.tools.find((t) => t.name === "present_gen_ui");
      expect(genUiTool).toBeDefined();
      const specProp = (
        genUiTool?.inputSchema as { properties?: Record<string, { description?: string }> }
      )?.properties?.spec;
      expect(specProp?.description).toContain("Compare");
      expect(specProp?.description).toContain("Chart");
      expect(specProp?.description).toContain("Tabs");
      expect(specProp?.description).toContain("Heatmap");

      const arrayRes = await client.callTool({
        name: "present_gen_ui",
        arguments: {
          title: "多维对比视图",
          spec: [
            {
              type: "Compare",
              items: [
                { title: "方案 A", pros: ["简洁"] },
                { title: "方案 B", pros: ["扩展强"] },
              ],
            },
            {
              type: "Chart",
              chartType: "bar",
              categories: ["吞吐", "延迟"],
              series: [{ name: "A", data: [80, 12] }],
            },
          ],
        },
      });
      expect(arrayRes.isError).not.toBe(true);
      const structured = arrayRes.structuredContent as {
        kind?: string;
        spec?: { root?: string; elements?: Record<string, { type: string; children?: string[] }> };
      };
      expect(structured.kind).toBe("gen-ui");
      const root = structured.spec?.root ? structured.spec.elements?.[structured.spec.root] : undefined;
      expect(root?.type).toBe("Stack");
      expect(root?.children).toHaveLength(2);
    } finally {
      await client.close();
    }
  });
});
