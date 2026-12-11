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

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
    const capturedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fetch(input, init);
      responseSessionHeaders.push(response.headers.get("mcp-session-id"));
      return response;
    }) as typeof fetch;
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      fetch: capturedFetch,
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

      expect(responseSessionHeaders.length).toBeGreaterThan(0);
      expect(responseSessionHeaders.every((value) => value === null)).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("applies Durable capability switches on the next stateless request", async () => {
    const { url } = await startMcpUiServer(0);
    setMcpCapabilityHooks({
      isToolEnabled: (name) => name !== "show_interactive_card",
      isSkillEnabled: (name) => name !== "diagram-design",
    });

    const transport = new StreamableHTTPClientTransport(new URL(url));
    const client = new Client({ name: "capability-test", version: "1.0.0" });
    try {
      await client.connect(transport);
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).not.toContain(
        "show_interactive_card",
      );
      expect(listed.tools.map((tool) => tool.name)).toContain(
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
    } finally {
      await client.close();
    }
  });

  it("answers malformed JSON as a parse error without creating a session", async () => {
    const { url } = await startMcpUiServer(0);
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
    const body = (await health.json()) as { activeRequests: number };
    expect(body.activeRequests).toBe(0);
  });
});
