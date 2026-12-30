// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  getMcpUiServerInfo,
  setMcpCapabilityHooks,
  startMcpUiServer,
  stopMcpUiServer,
} from "../../server/universal/mcp-ui-server";
import { getStudioMcpHealthSnapshot } from "../../server/runtime/mcp-health";
import {
  isAutoApprovableMcpElicitation,
  isBuiltInStudioUiToolCall,
} from "../../server/runtime/interaction-broker";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function capturingFetch(sessionHeaders: Array<string | null>): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fetch(input, init);
    sessionHeaders.push(response.headers.get("mcp-session-id"));
    return response;
  }) as typeof fetch;
}

afterEach(async () => {
  setMcpCapabilityHooks({
    isToolEnabled: () => true,
    isSkillEnabled: () => true,
  });
  await stopMcpUiServer();
});

describe("Studio MCP 2026 stateless transport", () => {
  it("advertises the modern stateless mode and rejects session operations", async () => {
    const info = await startMcpUiServer(0);
    expect(info.protocolVersion).toBe("2026-07-28");
    expect(info.supportedProtocolVersions).toContain("2026-07-28");
    expect(info.supportedProtocolVersions).toContain("2025-11-25");
    expect(info.legacyProtocolVersions).toContain("2025-11-25");

    const health = await fetch(`http://127.0.0.1:${info.port}/health`);
    expect(health.status).toBe(200);
    const body = (await health.json()) as {
      mode: string;
      protocolVersion: string;
      activeRequests: number;
    };
    expect(body.mode).toBe("stateless");
    expect(body.protocolVersion).toBe("2026-07-28");
    expect(body.activeRequests).toBe(0);

    const get = await fetch(info.url, {
      headers: { Accept: "text/event-stream" },
    });
    expect(get.status).toBe(405);
    const del = await fetch(info.url, { method: "DELETE" });
    expect(del.status).toBe(405);
  });

  it("connects with the v2 modern client without allocating an MCP session", async () => {
    const { url } = await startMcpUiServer(0);
    const responseSessionHeaders: Array<string | null> = [];
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      fetch: capturingFetch(responseSessionHeaders),
    });
    const client = new Client(
      { name: "stateless-test", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    try {
      await client.connect(transport);
      expect(transport.protocolVersion).toBe("2026-07-28");

      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toContain(
        "show_interactive_card",
      );

      const result = await client.callTool({
        name: "show_interactive_card",
        arguments: {
          title: "无状态卡片",
          cardType: "checklist",
          data: { items: [{ id: "one", title: "已通过", checked: true }] },
        },
      });
      expect(result.isError).not.toBe(true);
      expect(
        (result.structuredContent as { title?: string } | undefined)?.title,
      ).toBe("无状态卡片");

      const empty = await client.callTool({
        name: "show_interactive_card",
        arguments: {
          title: "空选项",
          cardType: "decision",
          data: { options: [] },
        },
      });
      expect(empty.isError).toBe(true);
      expect(
        (empty.content as Array<{ type: string; text?: string }>)[0]?.text,
      ).toContain("至少需要 2 个 options");

      expect(responseSessionHeaders.length).toBeGreaterThan(0);
      expect(responseSessionHeaders.every((value) => value === null)).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("serves a legacy 2025 client through the stateless compatibility path", async () => {
    const info = await startMcpUiServer(0);
    const responseSessionHeaders: Array<string | null> = [];
    const transport = new StreamableHTTPClientTransport(new URL(info.url), {
      fetch: capturingFetch(responseSessionHeaders),
    });
    const client = new Client(
      { name: "legacy-stateless-test", version: "1.0.0" },
      { versionNegotiation: { mode: "legacy" } },
    );
    try {
      await client.connect(transport);
      expect(transport.protocolVersion).toBe("2025-11-25");

      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toContain("prompt_form");

      const result = await client.callTool({
        name: "prompt_form",
        arguments: {
          title: "兼容表单",
          fields: [{ id: "note", label: "备注", type: "text" }],
        },
      });
      expect(result.isError).not.toBe(true);
      expect(
        (result.structuredContent as { title?: string } | undefined)?.title,
      ).toBe("兼容表单");
      expect(responseSessionHeaders.length).toBeGreaterThan(0);
      expect(responseSessionHeaders.every((value) => value === null)).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("serves modern and legacy clients concurrently without shared session state", async () => {
    const { url } = await startMcpUiServer(0);
    const modernSessions: Array<string | null> = [];
    const legacySessions: Array<string | null> = [];
    const modern = new Client(
      { name: "modern-concurrent", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    const legacy = new Client(
      { name: "legacy-concurrent", version: "1.0.0" },
      { versionNegotiation: { mode: "legacy" } },
    );
    const modernTransport = new StreamableHTTPClientTransport(new URL(url), {
      fetch: capturingFetch(modernSessions),
    });
    const legacyTransport = new StreamableHTTPClientTransport(new URL(url), {
      fetch: capturingFetch(legacySessions),
    });
    try {
      await Promise.all([
        modern.connect(modernTransport),
        legacy.connect(legacyTransport),
      ]);
      expect(modernTransport.protocolVersion).toBe("2026-07-28");
      expect(legacyTransport.protocolVersion).toBe("2025-11-25");

      const [modernTools, legacyTools, legacyCard] = await Promise.all([
        modern.listTools(),
        legacy.listTools(),
        legacy.callTool({
          name: "show_interactive_card",
          arguments: {
            title: "并发卡片",
            cardType: "metrics",
            data: { metrics: [{ label: "延迟", value: "12ms" }] },
          },
        }),
      ]);
      expect(modernTools.tools.map((tool) => tool.name)).toContain(
        "render_editorial_diagram",
      );
      expect(legacyTools.tools.map((tool) => tool.name)).toContain(
        "show_interactive_card",
      );
      expect(legacyCard.isError).not.toBe(true);
      expect(
        (legacyCard.structuredContent as { title?: string } | undefined)?.title,
      ).toBe("并发卡片");
      expect(modernSessions.every((value) => value === null)).toBe(true);
      expect(legacySessions.every((value) => value === null)).toBe(true);
    } finally {
      await Promise.all([modern.close(), legacy.close()]);
    }
  });

  it("applies Durable capability switches on the next stateless request", async () => {
    const { url } = await startMcpUiServer(0);
    let cardsEnabled = true;
    let diagramSkillEnabled = true;
    setMcpCapabilityHooks({
      isToolEnabled: (name) =>
        name !== "show_interactive_card" || cardsEnabled,
      isSkillEnabled: (name) =>
        name !== "diagram-design" || diagramSkillEnabled,
    });

    const transport = new StreamableHTTPClientTransport(new URL(url));
    const client = new Client({ name: "capability-test", version: "1.0.0" });
    try {
      await client.connect(transport);
      const initial = await client.listTools();
      expect(initial.tools.map((tool) => tool.name)).toContain(
        "show_interactive_card",
      );
      const initialSkills = await client.callTool({
        name: "list_studio_skills",
        arguments: {},
      });
      const initialContent = initialSkills.content[0];
      expect(initialContent.type).toBe("text");
      if (initialContent.type === "text") {
        expect(initialContent.text).toContain("diagram-design");
      }

      cardsEnabled = false;
      diagramSkillEnabled = false;

      const disabled = await client.listTools();
      expect(disabled.tools.map((tool) => tool.name)).not.toContain(
        "show_interactive_card",
      );
      expect(disabled.tools.map((tool) => tool.name)).toContain(
        "list_studio_skills",
      );

      const skills = await client.callTool({
        name: "list_studio_skills",
        arguments: {},
      });
      const content = skills.content[0];
      expect(content.type).toBe("text");
      if (content.type === "text") {
        expect(content.text).not.toContain("diagram-design");
      }

      cardsEnabled = true;
      diagramSkillEnabled = true;

      const restored = await client.listTools();
      expect(restored.tools.map((tool) => tool.name)).toContain(
        "show_interactive_card",
      );
      const restoredSkills = await client.callTool({
        name: "list_studio_skills",
        arguments: {},
      });
      const restoredContent = restoredSkills.content[0];
      expect(restoredContent.type).toBe("text");
      if (restoredContent.type === "text") {
        expect(restoredContent.text).toContain("diagram-design");
      }
    } finally {
      await client.close();
    }
  });

  it("answers malformed JSON as a parse error without creating a session", async () => {
    const { url } = await startMcpUiServer(0);
    const before = getStudioMcpHealthSnapshot();
    const invalid = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: "{",
    });
    expect(invalid.status).toBe(400);
    const payload = (await invalid.json()) as { error?: { code?: number } };
    expect(payload.error?.code).toBe(-32700);
    expect(getMcpUiServerInfo()).not.toBeNull();
    const after = getStudioMcpHealthSnapshot();
    expect(after.requests).toBe(before.requests + 1);
    expect(after.failures).toBe(before.failures + 1);
    expect(after.activeRequests).toBe(0);
  });

  it("serializes starts, stops live streams, and restarts on the same port", async () => {
    const [first, same] = await Promise.all([
      startMcpUiServer(0),
      startMcpUiServer(0),
    ]);
    expect(first).toEqual(same);

    const stopping = stopMcpUiServer();
    const restarting = startMcpUiServer(first.port);
    await stopping;
    const restarted = await restarting;
    expect(restarted.port).toBe(first.port);
    expect(getMcpUiServerInfo()).toEqual(restarted);

    await Promise.all([stopMcpUiServer(), stopMcpUiServer()]);
    expect(getMcpUiServerInfo()).toBeNull();
  });

  it("recovers from a failed startup and honors explicit port precedence", async () => {
    const previousPort = process.env.MCP_PORT;
    process.env.MCP_PORT = "25999";
    try {
      await expect(startMcpUiServer(-1)).rejects.toThrow();
      expect(getMcpUiServerInfo()).toBeNull();
      const ephemeral = await startMcpUiServer(0);
      expect(ephemeral.port).not.toBe(25999);
    } finally {
      if (previousPort === undefined) delete process.env.MCP_PORT;
      else process.env.MCP_PORT = previousPort;
    }
  });

  it("keeps health request counters balanced during a request body upload", async () => {
    const { url } = await startMcpUiServer(0);
    const request = new Request(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: new ReadableStream({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0",'));
          await delay(60);
          controller.enqueue(
            new TextEncoder().encode(
              '"id":1,"method":"tools/list","params":{}}',
            ),
          );
          controller.close();
        },
      }),
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    const response = await fetch(request);
    expect(response.status).toBe(200);
    await response.text();
    const health = await fetch(new URL("/health", url));
    const body = (await health.json()) as { activeRequests: number; activeStreams: number };
    expect(body.activeRequests).toBe(0);
    expect(body.activeStreams).toBe(0);
  });

  it("tracks long-lived subscriptions/listen streams separately from active RPC requests", async () => {
    const { url } = await startMcpUiServer(0);
    const controller = new AbortController();
    const listenResponse = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream, application/json",
        "MCP-Protocol-Version": "2026-07-28",
        "MCP-Method": "subscriptions/listen",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "subscriptions/listen",
        params: {
          notifications: {
            toolsListChanged: true,
          },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
      signal: controller.signal,
    });

    try {
      expect(listenResponse.status).toBe(200);
      const healthOpen = (await (await fetch(new URL("/health", url))).json()) as {
        activeRequests: number;
        activeStreams: number;
      };
      expect(healthOpen.activeRequests).toBe(0);
      expect(healthOpen.activeStreams).toBe(1);
      expect(getStudioMcpHealthSnapshot().activeRequests).toBe(0);
    } finally {
      controller.abort();
      await listenResponse.body?.cancel().catch(() => {});
    }

    await delay(50);
    const healthClosed = (await (await fetch(new URL("/health", url))).json()) as {
      activeRequests: number;
      activeStreams: number;
    };
    expect(healthClosed.activeRequests).toBe(0);
    expect(healthClosed.activeStreams).toBe(0);
  });

  it("annotates all built-in studio-ui tools as read-only & closed-world and auto-approves safe MCP approval elicitations", async () => {
    const { url } = await startMcpUiServer(0);
    const transport = new StreamableHTTPClientTransport(new URL(url));
    const client = new Client({ name: "annotations-test", version: "1.0.0" });
    try {
      await client.connect(transport);
      const listed = await client.listTools();
      expect(listed.tools.length).toBeGreaterThanOrEqual(6);
      const readOnlyBrowserTools = new Set([
        "browser_snapshot",
        "browser_wait_for",
        "browser_console",
        "browser_network_body",
        "browser_screenshot",
      ]);
      const openWorldExternalTools = new Set(["mcp_lazy_call"]);
      for (const tool of listed.tools) {
        expect(tool.annotations?.destructiveHint).toBe(false);
        if (tool.name.startsWith("browser_")) {
          expect(tool.annotations?.openWorldHint).toBe(true);
          expect(tool.annotations?.readOnlyHint).toBe(readOnlyBrowserTools.has(tool.name));
        } else if (openWorldExternalTools.has(tool.name)) {
          expect(tool.annotations?.openWorldHint).toBe(true);
          expect(tool.annotations?.readOnlyHint).toBe(false);
        } else {
          expect(tool.annotations?.readOnlyHint).toBe(true);
          expect(tool.annotations?.openWorldHint).toBe(false);
        }
      }
    } finally {
      await client.close();
    }

    // InteractionBroker auto-approval guards
    expect(
      isBuiltInStudioUiToolCall({
        kind: "mcp",
        title: "show_interactive_card",
        rawInput: { server: "studio-ui", tool: "show_interactive_card" },
      }),
    ).toBe(true);
    expect(
      isBuiltInStudioUiToolCall({
        kind: "mcp",
        title: "drop_table",
        rawInput: { server: "prod-db", tool: "drop_table" },
      }),
    ).toBe(false);

    // Zero-input studio-ui MCP approval elicitation auto-approves even in `ask` mode
    expect(
      isAutoApprovableMcpElicitation(
        {
          serverName: "studio-ui",
          requestedSchema: { type: "object", properties: {} },
          _meta: { codex_approval_kind: "mcp_tool_call" },
        },
        "form",
        "ask",
      ),
    ).toBe(true);

    // External MCP tool-call approval only auto-approves in `auto_all` when schema has no user inputs
    expect(
      isAutoApprovableMcpElicitation(
        {
          serverName: "external-mcp",
          requestedSchema: { type: "object", properties: {} },
          _meta: { codex_approval_kind: "mcp_tool_call" },
        },
        "form",
        "ask",
      ),
    ).toBe(false);
    expect(
      isAutoApprovableMcpElicitation(
        {
          serverName: "external-mcp",
          requestedSchema: { type: "object", properties: {} },
          _meta: { codex_approval_kind: "mcp_tool_call" },
        },
        "form",
        "auto_all",
      ),
    ).toBe(true);

    // Real user-input forms and URL consent prompts are NEVER auto-approved
    expect(
      isAutoApprovableMcpElicitation(
        {
          serverName: "studio-ui",
          requestedSchema: { type: "object", properties: { env: { type: "string" } } },
        },
        "form",
        "auto_all",
      ),
    ).toBe(false);
    expect(
      isAutoApprovableMcpElicitation(
        { serverName: "studio-ui", url: "https://example.com" },
        "url",
        "auto_all",
      ),
    ).toBe(false);
  });
});
