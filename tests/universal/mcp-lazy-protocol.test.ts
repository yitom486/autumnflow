// @vitest-environment node
import * as fsp from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  normalizeAcpMcpServers,
  readGlobalMcpServers,
} from "../../server/universal/mcp-config";
import {
  LazyMcpManager,
  resolveLazyClientVersionNegotiation,
} from "../../server/universal/mcp-lazy-manager";
import { toNodeHandler } from "../../server/universal/mcp-node-adapter";

interface RunningHttpServer {
  url: string;
  methodsSeen: string[];
  close: () => Promise<void>;
}

const cleanupFns: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop();
    if (fn) await fn().catch(() => {});
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "af-lazy-mcp-proto-"));
  cleanupFns.push(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Start a REAL MCP SDK 2.x pure-stateless `2026-07-28` HTTP server with legacy
 * `initialize` handshake explicitly rejected (`legacy: "reject"`).
 */
async function startPureStatelessModernServer(): Promise<RunningHttpServer> {
  const methodsSeen: string[] = [];
  const handler = createMcpHandler(
    () => {
      const mcp = new McpServer({ name: "card-writer-modern", version: "2.0.0" });
      mcp.registerTool(
        "inventory_query",
        {
          title: "查询本地库存",
          description: "查询本机白卡库存信息",
          inputSchema: {
            pool: z.string().default("default"),
          },
        },
        async ({ pool }) => ({
          content: [{ type: "text", text: `库存池 ${pool}: 32 张可用` }],
          structuredContent: { pool, available: 32, stateless: true },
        }),
      );
      return mcp;
    },
    {
      legacy: "reject",
      responseMode: "auto",
    },
  );
  const nodeHandler = toNodeHandler(handler);
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsedBody: unknown;
      if (raw) {
        try {
          parsedBody = JSON.parse(raw);
          const method = (parsedBody as { method?: unknown })?.method;
          if (typeof method === "string") methodsSeen.push(method);
        } catch {
          parsedBody = undefined;
        }
      }
      void nodeHandler(req, res, parsedBody);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind modern server");
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  cleanupFns.push(close);
  return { url: `http://127.0.0.1:${addr.port}/mcp`, methodsSeen, close };
}

/**
 * Start a REAL legacy-only `2025-11-25` HTTP MCP server that rejects
 * `server/discover` with `-32601 Method not found` and requires `initialize`.
 */
async function startLegacyOnlyHttpServer(): Promise<RunningHttpServer> {
  const methodsSeen: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) {
        res.writeHead(405).end();
        return;
      }
      const msg = JSON.parse(raw) as { id?: string | number; method?: string; params?: Record<string, unknown> };
      const method = typeof msg.method === "string" ? msg.method : "";
      if (method) methodsSeen.push(method);

      if (method === "notifications/initialized") {
        res.writeHead(202).end();
        return;
      }

      const sendJson = (payload: Record<string, unknown>, status = 200) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      if (method === "server/discover") {
        sendJson({
          jsonrpc: "2.0",
          id: msg.id ?? null,
          error: { code: -32601, message: "Method not found: server/discover" },
        });
        return;
      }

      if (method === "initialize") {
        sendJson({
          jsonrpc: "2.0",
          id: msg.id ?? null,
          result: {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "legacy-http-mcp", version: "1.0.0" },
          },
        });
        return;
      }

      if (method === "tools/list") {
        sendJson({
          jsonrpc: "2.0",
          id: msg.id ?? null,
          result: {
            tools: [
              {
                name: "legacy_ping",
                description: "Legacy 2025 tool",
                inputSchema: { type: "object", properties: { msg: { type: "string" } } },
              },
            ],
          },
        });
        return;
      }

      if (method === "tools/call") {
        const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
        sendJson({
          jsonrpc: "2.0",
          id: msg.id ?? null,
          result: {
            content: [{ type: "text", text: `legacy-pong:${String(args.msg ?? "")}` }],
          },
        });
        return;
      }

      sendJson(
        {
          jsonrpc: "2.0",
          id: msg.id ?? null,
          error: { code: -32601, message: `Unknown method: ${method}` },
        },
        404,
      );
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind legacy server");
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  cleanupFns.push(close);
  return { url: `http://127.0.0.1:${addr.port}/mcp`, methodsSeen, close };
}

describe("LazyMcpManager MCP 2026-07-28 stateless protocol negotiation", () => {
  it("parses optional protocolVersion / versionNegotiation config on lazy entries without leaking fields into eager ACP servers", () => {
    const normalized = normalizeAcpMcpServers({
      mcpServers: {
        eagerHttp: {
          type: "http",
          url: "http://127.0.0.1:9001/mcp",
          protocolVersion: "2026-07-28",
        },
        lazyPin: {
          type: "http",
          url: "http://127.0.0.1:9002/mcp",
          lazy: true,
          protocolVersion: "2026-07-28",
        },
        lazyObj: {
          type: "http",
          url: "http://127.0.0.1:9003/mcp",
          lazy: true,
          versionNegotiation: {
            mode: { pin: "2026-07-28" },
            probe: { timeoutMs: 4500, maxRetries: 1 },
          },
        },
        lazyLegacy: {
          type: "http",
          url: "http://127.0.0.1:9004/mcp",
          lazy: true,
          protocolVersion: "2025-11-25",
        },
        lazyStdioDefault: {
          command: "bunx",
          args: ["shadcn@latest", "mcp"],
          lazy: true,
        },
        lazyInvalid: {
          type: "http",
          url: "http://127.0.0.1:9005/mcp",
          lazy: true,
          protocolVersion: "not-a-version",
        },
      },
    });

    // Eager ACP servers must remain strictly standard ACP shape.
    expect(normalized.servers).toHaveLength(1);
    expect("versionNegotiation" in normalized.servers[0]!).toBe(false);
    expect("protocolVersion" in normalized.servers[0]!).toBe(false);

    const byName = new Map(normalized.lazyServers.map((s) => [s.name, s]));
    expect(resolveLazyClientVersionNegotiation(byName.get("lazyPin")!)).toEqual({
      mode: { pin: "2026-07-28" },
    });
    expect(resolveLazyClientVersionNegotiation(byName.get("lazyObj")!)).toEqual({
      mode: { pin: "2026-07-28" },
      probe: { timeoutMs: 4500, maxRetries: 1 },
    });
    expect(resolveLazyClientVersionNegotiation(byName.get("lazyLegacy")!)).toEqual({
      mode: "legacy",
    });
    expect(resolveLazyClientVersionNegotiation(byName.get("lazyStdioDefault")!)).toEqual({
      mode: "legacy",
    });
    // Invalid value warns and falls back cleanly to HTTP auto-negotiation.
    expect(resolveLazyClientVersionNegotiation(byName.get("lazyInvalid")!)).toEqual({
      mode: "auto",
    });
    expect(normalized.warnings.some((w) => w.includes("lazyInvalid"))).toBe(true);
  });

  it("auto-negotiates MCP 2026-07-28 pure stateless (legacy rejected) AND falls back cleanly on legacy 2025 HTTP servers with zero config", async () => {
    const modernServer = await startPureStatelessModernServer();
    const legacyServer = await startLegacyOnlyHttpServer();
    const dir = await makeTempDir();

    await fsp.writeFile(
      path.join(dir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          "card-writer": { type: "http", url: modernServer.url, lazy: true },
          "legacy-http": { type: "http", url: legacyServer.url, lazy: true },
        },
      }),
      "utf8",
    );

    const manager = new LazyMcpManager({
      resourcesDir: () => dir,
      idleTtlMs: 60_000,
      sweepIntervalMs: 0,
    });
    cleanupFns.push(() => manager.disposeAll());

    // 1. Pure stateless 2026-07-28 server (`legacy: "reject"`) succeeds with ZERO initialize handshake!
    const modernInspect = await manager.inspectServer("card-writer");
    expect(modernInspect.protocolVersion).toBe("2026-07-28");
    expect(modernInspect.protocolEra).toBe("modern");
    expect(modernInspect.tools.map((t) => t.name)).toEqual(["inventory_query"]);
    expect(modernServer.methodsSeen).toContain("server/discover");
    expect(modernServer.methodsSeen).not.toContain("initialize");

    const modernCall = await manager.callTool("card-writer", "inventory_query", { pool: "pse-02" });
    expect(modernCall.isError).not.toBe(true);
    expect(modernCall.content[0]).toEqual({ type: "text", text: "库存池 pse-02: 32 张可用" });
    expect(modernCall.structuredContent).toEqual({
      pool: "pse-02",
      available: 32,
      stateless: true,
    });

    // 2. Legacy-only 2025 HTTP server transparently falls back to initialize handshake!
    const legacyInspect = await manager.inspectServer("legacy-http");
    expect(legacyInspect.protocolVersion).toBe("2025-11-25");
    expect(legacyInspect.protocolEra).toBe("legacy");
    expect(legacyInspect.tools.map((t) => t.name)).toEqual(["legacy_ping"]);
    expect(legacyServer.methodsSeen).toContain("server/discover");
    expect(legacyServer.methodsSeen).toContain("initialize");

    const legacyCall = await manager.callTool("legacy-http", "legacy_ping", { msg: "ok" });
    expect(legacyCall.content[0]).toEqual({ type: "text", text: "legacy-pong:ok" });

    // 3. listServers surfaces negotiated protocol versions for both live servers.
    const summaries = await manager.listServers();
    expect(summaries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "card-writer",
          status: "running",
          protocolVersion: "2026-07-28",
          protocolEra: "modern",
          toolCount: 1,
        }),
        expect.objectContaining({
          name: "legacy-http",
          status: "running",
          protocolVersion: "2025-11-25",
          protocolEra: "legacy",
          toolCount: 1,
        }),
      ]),
    );
  });

  it("enforces explicit protocolVersion pin/legacy overrides and hot-reloads on mcp.json changes", async () => {
    const modernServer = await startPureStatelessModernServer();
    const legacyServer = await startLegacyOnlyHttpServer();
    const dir = await makeTempDir();
    const configPath = path.join(dir, "mcp.json");

    await fsp.writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          "pinned-modern-against-legacy": {
            type: "http",
            url: legacyServer.url,
            lazy: true,
            protocolVersion: "2026-07-28",
          },
          "forced-legacy-against-modern": {
            type: "http",
            url: modernServer.url,
            lazy: true,
            protocolVersion: "legacy",
          },
          "hot-swap": {
            type: "http",
            url: legacyServer.url,
            lazy: true,
          },
        },
      }),
      "utf8",
    );

    const parsed = await readGlobalMcpServers(dir);
    expect(parsed.error).toBeNull();
    expect(parsed.lazyServers).toHaveLength(3);

    const manager = new LazyMcpManager({
      resourcesDir: () => dir,
      idleTtlMs: 60_000,
      sweepIntervalMs: 0,
    });
    cleanupFns.push(() => manager.disposeAll());

    // Pinning 2026-07-28 against a legacy-only server fails loudly (no silent downgrade).
    await expect(manager.inspectServer("pinned-modern-against-legacy")).rejects.toThrow();

    // Forcing legacy against a `legacy: "reject"` modern server fails loudly.
    await expect(manager.inspectServer("forced-legacy-against-modern")).rejects.toThrow();

    // Hot-reload: starts on legacy 2025-11-25, then mcp.json switches URL to pure stateless 2026-07-28.
    const beforeSwap = await manager.inspectServer("hot-swap");
    expect(beforeSwap.protocolVersion).toBe("2025-11-25");

    await fsp.writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          "hot-swap": {
            type: "http",
            url: modernServer.url,
            lazy: true,
            protocolVersion: "2026-07-28",
          },
        },
      }),
      "utf8",
    );

    const afterSwap = await manager.inspectServer("hot-swap");
    expect(afterSwap.protocolVersion).toBe("2026-07-28");
    expect(afterSwap.protocolEra).toBe("modern");
    expect(afterSwap.tools.map((t) => t.name)).toEqual(["inventory_query"]);
  });
});
