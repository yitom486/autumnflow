/**
 * Universal AutumnFlow Built-in MCP Server for Generative UI & Studio Tools.
 *
 * Runs a stateless Streamable HTTP MCP server on a shared local port
 * (default starting at 25920, automatically cascading up if occupied),
 * serving both `"native"` and compressed Pi Code Mode (`"codemode"`) endpoints.
 *
 * Tool domains are modularized across:
 * - `mcp-ui-terminal-skills.ts`: session terminal snapshots + studio/project skills
 * - `mcp-ui-presentations.ts`: GenUI, interactive cards, React sandbox, forms, editorial diagrams
 * - `mcp-ui-browser-tools.ts`: native built-in browser automation (AXTree + CDP relay)
 */
import http from "node:http";
import {
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  McpServer,
  createMcpHandler,
  type McpHttpHandler,
  type RegisteredTool,
} from "@modelcontextprotocol/server";
import type { CodemodeJsonSchema } from "@earendil-works/pi-codemode";
import { z } from "zod";
import { attachBrowserRelay, isBrowserBridgeConnected } from "../browser/relay";
import { getObservability } from "../observability";
import { studioMcpHealth } from "../runtime/mcp-health";
import { errorMessage } from "./errors";
import {
  STUDIO_CODEMODE_INSTRUCTIONS,
  STUDIO_EXECUTE_CODE_DESCRIPTION,
  STUDIO_SEARCH_TOOLS_DESCRIPTION,
  getCodemodeStats,
  recordCodemodeSchemaSizes,
  runStudioExecuteCode,
  runStudioSearchTools,
  type StudioCodemodeToolDef,
} from "./mcp-codemode";
import {
  localhostHostValidation,
  localhostOriginValidation,
  toNodeHandler,
} from "./mcp-node-adapter";
import { registerBrowserTools } from "./mcp-ui-browser-tools";
import { registerLazyMcpTools } from "./mcp-ui-lazy-mcp-tools";
import { registerPresentationTools } from "./mcp-ui-presentations";
import { registerProgressTools } from "./mcp-ui-progress";
import { registerTerminalAndSkillTools } from "./mcp-ui-terminal-skills";
import {
  STUDIO_READONLY_ANNOTATIONS,
  type RegisterStudioToolFn,
} from "./mcp-ui-types";
import { listStudioSkills } from "./studio-skills";
import { STUDIO_MCP_INSTRUCTIONS } from "./studio-tool-guidance";
import { getStudioToolDescriptor } from "./studio-tools";
import { terminalConversation, terminalHeader, terminalRequest } from "./terminal-access";

export interface CapabilityQueryHooks {
  isToolEnabled: (name: string) => boolean;
  isSkillEnabled: (name: string) => boolean;
}

let capabilityHooks: CapabilityQueryHooks = {
  isToolEnabled: () => true,
  isSkillEnabled: () => true,
};
const toolOverrides = new Map<string, boolean>();
const skillOverrides = new Map<string, boolean>();

/** Bind Durable CapabilitiesDoc queries so MCP tools/skills obey SQLite state. */
export function setMcpCapabilityHooks(hooks: CapabilityQueryHooks): void {
  capabilityHooks = hooks;
  toolOverrides.clear();
  skillOverrides.clear();
}

function isToolEnabled(name: string): boolean {
  return toolOverrides.get(name) ?? capabilityHooks.isToolEnabled(name);
}

function isSkillEnabled(name: string): boolean {
  return skillOverrides.get(name) ?? capabilityHooks.isSkillEnabled(name);
}

function isToolsListRequest(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  if (Array.isArray(body)) {
    return body.some(
      (entry) =>
        entry !== null &&
        typeof entry === "object" &&
        (entry as { method?: unknown }).method === "tools/list",
    );
  }
  return (body as { method?: unknown }).method === "tools/list";
}

export type StudioMcpMode = "native" | "codemode";

export interface McpServerInfo {
  port: number;
  url: string;
  /** Streamable HTTP endpoint serving compressed Pi Code Mode (`search_tools` + `execute_code`). */
  codemodeUrl: string;
  name: string;
  version: string;
  /** Preferred modern protocol advertised to capable clients. */
  protocolVersion: string;
  supportedProtocolVersions: readonly string[];
  legacyProtocolVersions: readonly string[];
}

const MODERN_PROTOCOL_VERSION = "2026-07-28";
const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  MODERN_PROTOCOL_VERSION,
  ...SUPPORTED_PROTOCOL_VERSIONS.filter(
    (version) => version !== MODERN_PROTOCOL_VERSION,
  ),
] as const;

interface McpUiRuntime {
  server: http.Server;
  info: McpServerInfo | null;
  handler: McpHttpHandler;
  nodeHandler: ReturnType<typeof toNodeHandler>;
  codemodeHandler: McpHttpHandler;
  codemodeNodeHandler: ReturnType<typeof toNodeHandler>;
  activeRequests: number;
  activeStreams: number;
  stopping: boolean;
  detachBrowserRelay: (() => void) | null;
}

export interface McpUiServerOptions {
  /** Kept for API compatibility; stateless serving has no sessions to sweep. */
  sessionIdleTimeoutMs?: number;
  sessionSweepIntervalMs?: number;
}

let activeRuntime: McpUiRuntime | null = null;
let lifecycle: Promise<unknown> = Promise.resolve();

// Serialize start/stop, including calls made while listen() or shutdown is pending.
function withLifecycle<T>(operation: () => Promise<T>): Promise<T> {
  const result = lifecycle.then(operation);
  lifecycle = result.catch(() => undefined);
  return result;
}

export function getMcpUiServerInfo(): McpServerInfo | null {
  return activeRuntime?.info ?? null;
}

/** Hide the tools the user switched off before the session is handed out. */
function applyToolSwitches(tools: Map<string, RegisteredTool>): void {
  for (const [name, tool] of tools) {
    if (isToolEnabled(name)) tool.enable();
    else tool.disable();
  }
}

/**
 * Show or hide one studio-ui tool for every live MCP session.
 *
 * The switch is visible to the agent immediately: a disabled tool disappears
 * from tools/list and calls to it are rejected.
 */
export function setStudioToolEnabled(name: string, enabled: boolean): boolean {
  if (!getStudioToolDescriptor(name)) return false;
  // Stateless MCP constructs a fresh server for every request. Keep a local
  // override so the next request sees the write immediately, while the Durable
  // hook remains the persistent source of truth.
  toolOverrides.set(name, enabled);
  return true;
}

/** Apply a skill switch to the next stateless MCP request. */
export function setStudioSkillEnabled(name: string, enabled: boolean): boolean {
  if (!listStudioSkills().some((skill) => skill.name === name)) return false;
  skillOverrides.set(name, enabled);
  return true;
}

function toCodemodeJsonSchema(schema: z.ZodType): CodemodeJsonSchema {
  try {
    return z.toJSONSchema(schema, { unrepresentable: "any" }) as CodemodeJsonSchema;
  } catch {
    return { type: "object" };
  }
}

/**
 * Creates the McpServer instance with registered Generative UI tools.
 *
 * - `"native"` (default): exposes every enabled studio-ui tool directly.
 * - `"codemode"`: compresses all enabled studio-ui tools into 2 ultra-compact
 *   Pi Code Mode tools (`search_tools` + `execute_code`) powered by QuickJS-WASI.
 */
export function createMcpUiServer(
  mode: StudioMcpMode = "native",
): { mcp: McpServer; tools: Map<string, RegisteredTool> } {
  const tools = new Map<string, RegisteredTool>();
  const collectedDefs: StudioCodemodeToolDef[] = [];
  const mcp = new McpServer(
    {
      name: "studio-ui",
      version: "1.0.0",
    },
    { instructions: mode === "codemode" ? STUDIO_CODEMODE_INSTRUCTIONS : STUDIO_MCP_INSTRUCTIONS },
  );

  // All built-in studio-ui tools are strictly local, side-effect-free UI rendering
  // or bundled skill inspection helpers. Declaring MCP readOnlyHint + openWorldHint=false
  // allows runtimes such as Codex in auto mode to invoke them immediately instead of
  // blocking the turn on redundant MCP tool-call approval prompts.
  const registerStudioTool: RegisterStudioToolFn = (name, config, cb) => {
    const inputSchema = z.object(config.inputSchema);
    collectedDefs.push({
      name,
      description: config.description ?? "",
      inputSchema: toCodemodeJsonSchema(inputSchema),
      zodSchema: inputSchema,
      invoke: (parsed) => cb(parsed as z.infer<typeof inputSchema>),
    });
    if (mode !== "native") return undefined;
    const tool = mcp.registerTool(
      name,
      {
        title: config.title,
        description: config.description,
        inputSchema,
        annotations: { ...STUDIO_READONLY_ANNOTATIONS, ...config.annotations },
        _meta: config._meta,
      },
      cb,
    );
    tools.set(name, tool);
    return tool;
  };

  registerProgressTools(registerStudioTool);
  registerTerminalAndSkillTools(registerStudioTool, { isSkillEnabled });
  registerPresentationTools(registerStudioTool);
  registerBrowserTools(registerStudioTool);
  registerLazyMcpTools(registerStudioTool);

  if (mode === "codemode") {
    const enabledDefs = collectedDefs.filter((def) => isToolEnabled(def.name));
    const searchSchema = z.object({
      query: z.string().optional().describe("BM25 关键词（如 'diagram'、'gen ui'、'terminal'、'skill'）"),
      tool: z
        .union([z.string(), z.array(z.string())])
        .optional()
        .describe("精确查询一个或多个工具名（返回完整文档与 TypeScript 参数签名）"),
      detail: z
        .enum(["index", "signatures", "full"])
        .optional()
        .describe("输出详略度：index（单行索引）、signatures（默认紧凑签名）、full（完整文档）"),
    });
    const executeSchema = z.object({
      code: z
        .string()
        .describe("异步 JavaScript 函数体源码（无需代码围栏），使用 `await tools.<name>(args)` 调用工具并 `return` 结果"),
      timeoutMs: z
        .number()
        .int()
        .min(250)
        .max(60_000)
        .optional()
        .describe("可选超时毫秒数（默认 30000，上限 60000）"),
    });

    const searchTool = mcp.registerTool(
      "search_tools",
      {
        title: "检索 Studio 工具签名",
        description: STUDIO_SEARCH_TOOLS_DESCRIPTION,
        inputSchema: searchSchema,
        annotations: STUDIO_READONLY_ANNOTATIONS,
      },
      (args) => runStudioSearchTools(enabledDefs, args),
    );
    const executeTool = mcp.registerTool(
      "execute_code",
      {
        title: "Code Mode 沙箱执行",
        description: STUDIO_EXECUTE_CODE_DESCRIPTION,
        inputSchema: executeSchema,
        annotations: STUDIO_READONLY_ANNOTATIONS,
      },
      async (args) =>
        runStudioExecuteCode(enabledDefs, {
          code: args.code,
          timeoutMs: args.timeoutMs,
          scopeKey: String(terminalConversation() ?? "__default__"),
        }),
    );
    tools.set("search_tools", searchTool);
    tools.set("execute_code", executeTool);

    const nativeChars = JSON.stringify(
      enabledDefs.map((d) => ({
        name: d.name,
        description: d.description,
        inputSchema: d.inputSchema,
      })),
    ).length;
    const codemodeChars = JSON.stringify([
      {
        name: "search_tools",
        description: STUDIO_SEARCH_TOOLS_DESCRIPTION,
        inputSchema: toCodemodeJsonSchema(searchSchema),
      },
      {
        name: "execute_code",
        description: STUDIO_EXECUTE_CODE_DESCRIPTION,
        inputSchema: toCodemodeJsonSchema(executeSchema),
      },
    ]).length;
    recordCodemodeSchemaSizes(nativeChars, codemodeChars);
    return { mcp, tools };
  }

  applyToolSwitches(tools);
  return { mcp, tools };
}

/**
 * Attempts to listen on a port. If occupied (EADDRINUSE), increments and tries next port.
 */
async function listenWithCascade(
  server: http.Server,
  startPort: number,
  maxAttempts = 30,
): Promise<number> {
  let port = startPort;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: unknown) => {
          server.removeListener("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.removeListener("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, "127.0.0.1");
      });
      return (server.address() as import("node:net").AddressInfo).port;
    } catch (err: unknown) {
      // EADDRINUSE: 有人在监听。EACCES: 端口被别的程序当成"临时端口"占着
      // （Windows 动态端口范围 1024–15000）——两种都换一个号再试。
      const code = err && typeof err === "object" && "code" in err ? (err as { code?: unknown }).code : undefined;
      if (code === "EADDRINUSE" || code === "EACCES") {
        console.warn(`[MCP Server] 端口 ${port} 不可用（${String(code)}），自动顺延到 ${port + 1}...`);
        port++;
      } else {
        throw err;
      }
    }
  }
  throw new Error(`[MCP Server] 无法在端口 ${startPort} 到 ${port} 范围内找到可用端口。`);
}

function rpcError(res: http.ServerResponse, status: number, code: number, message: string): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

function requestMethod(body: unknown): string {
  if (Array.isArray(body)) {
    const methods = body
      .map((entry) =>
        entry && typeof entry === "object" && typeof (entry as { method?: unknown }).method === "string"
          ? (entry as { method: string }).method
          : null,
      )
      .filter((method): method is string => method !== null);
    return methods[0] ?? "batch";
  }
  return body && typeof body === "object" && typeof (body as { method?: unknown }).method === "string"
    ? (body as { method: string }).method
    : "unknown";
}

async function readRequestBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.byteLength;
    if (bytes > 4 * 1024 * 1024) throw new Error("MCP request body exceeds 4 MiB");
    chunks.push(buffer);
  }
  if (bytes === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

const SUBSCRIPTION_LISTEN_METHOD = "subscriptions/listen";

async function handleMcpRequest(
  runtime: McpUiRuntime,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  mode: StudioMcpMode,
): Promise<void> {
  if (runtime.stopping) {
    rpcError(res, 503, -32000, "MCP server is stopping");
    return;
  }

  const activeNodeHandler = mode === "codemode" ? runtime.codemodeNodeHandler : runtime.nodeHandler;
  const startedMs = Date.now();
  let body: unknown;
  let method = "unknown";
  let trackingRpcRequest = true;
  let trackingStream = false;
  runtime.activeRequests += 1;
  studioMcpHealth.requestStarted();
  const finishRpcTracking = () => {
    if (!trackingRpcRequest) return;
    trackingRpcRequest = false;
    studioMcpHealth.requestFinished();
    runtime.activeRequests = Math.max(0, runtime.activeRequests - 1);
  };
  try {
    if (req.method === "POST") {
      try {
        body = await readRequestBody(req);
      } catch (err) {
        rpcError(res, 400, -32700, errorMessage(err));
        studioMcpHealth.requestFailed();
        return;
      }
    }
    method = requestMethod(body);
    if (method === SUBSCRIPTION_LISTEN_METHOD) {
      // Modern MCP 2026-07-28 `subscriptions/listen` holds an SSE stream open for
      // the client lifetime. Release the short-lived RPC counter so idle listeners
      // are not misreported as stuck active requests or multi-hour RPC spans.
      finishRpcTracking();
      trackingStream = true;
      runtime.activeStreams += 1;
      await activeNodeHandler(req, res, body);
      if (res.statusCode >= 400) studioMcpHealth.requestFailed();
      return;
    }
    await getObservability().runSpan(
      "autumnflow.mcp.request",
      {
        "autumnflow.mcp.method": method,
        "autumnflow.mcp.transport": "streamable-http",
        "autumnflow.mcp.mode": mode === "codemode" ? "stateless-codemode" : "stateless",
      },
      async () => {
        await activeNodeHandler(req, res, body);
      },
    );
    if (isToolsListRequest(body) && res.statusCode < 400) {
      studioMcpHealth.discovered();
    }
    if (res.statusCode >= 400) studioMcpHealth.requestFailed();
    getObservability().recordMcpRequest({
      method,
      durationMs: Date.now() - startedMs,
      ok: res.statusCode < 400,
    });
  } catch (err) {
    console.error("[MCP Server] Streamable HTTP request error:", err);
    studioMcpHealth.requestFailed();
    if (!res.headersSent && !res.destroyed) rpcError(res, 500, -32603, "Internal MCP error");
    else if (!res.writableEnded) res.end();
  } finally {
    finishRpcTracking();
    if (trackingStream) {
      runtime.activeStreams = Math.max(0, runtime.activeStreams - 1);
    }
  }
}

async function closeRuntime(runtime: McpUiRuntime): Promise<void> {
  runtime.stopping = true;
  try {
    runtime.detachBrowserRelay?.();
    runtime.detachBrowserRelay = null;
  } catch {}
  const stopped = new Promise<void>((resolve) => runtime.server.close(() => resolve()));
  await Promise.all([
    runtime.handler.close().catch((err) => {
      console.warn("[MCP Server] Handler close failed:", err);
    }),
    runtime.codemodeHandler.close().catch((err) => {
      console.warn("[MCP Server] Codemode handler close failed:", err);
    }),
  ]);
  runtime.server.closeIdleConnections?.();
  runtime.server.closeAllConnections();
  await stopped;
}

const DEFAULT_MCP_PORT = 25920;

function resolveRequestMcpMode(req: http.IncomingMessage, url: URL): StudioMcpMode {
  const queryMode = url.searchParams.get("mode")?.trim().toLowerCase();
  const headerMode =
    typeof req.headers["x-autumnflow-mcp-mode"] === "string"
      ? req.headers["x-autumnflow-mcp-mode"].trim().toLowerCase()
      : "";
  return queryMode === "codemode" || headerMode === "codemode" ? "codemode" : "native";
}

/** One HTTP listener serving the MCP 2026-07-28 stateless protocol (native + codemode). */
export function startMcpUiServer(preferredPort?: number, options: McpUiServerOptions = {}): Promise<McpServerInfo> {
  return withLifecycle(async () => {
    if (activeRuntime?.info) return activeRuntime.info;
    void options;
    const handler = createMcpHandler(() => createMcpUiServer("native").mcp, {
      legacy: "stateless",
      responseMode: "auto",
      onerror: (err) => console.error("[MCP Server] Handler error:", err),
    });
    const nodeHandler = toNodeHandler(handler, {
      onerror: (err) => console.error("[MCP Server] Node adapter error:", err),
    });
    const codemodeHandler = createMcpHandler(() => createMcpUiServer("codemode").mcp, {
      legacy: "stateless",
      responseMode: "auto",
      onerror: (err) => console.error("[MCP Server] Codemode handler error:", err),
    });
    const codemodeNodeHandler = toNodeHandler(codemodeHandler, {
      onerror: (err) => console.error("[MCP Server] Codemode node adapter error:", err),
    });
    const runtime: McpUiRuntime = {
      server: http.createServer(),
      info: null,
      handler,
      nodeHandler,
      codemodeHandler,
      codemodeNodeHandler,
      activeRequests: 0,
      activeStreams: 0,
      stopping: false,
      detachBrowserRelay: null,
    };
    const validateHost = localhostHostValidation();
    const validateOrigin = localhostOriginValidation();
    runtime.server.on("request", (req, res) => {
      if (!validateHost(req, res)) return;
      if (!validateOrigin(req, res)) return;
      const origin = req.headers.origin;
      if (typeof origin === "string") res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, Accept, X-Requested-With, MCP-Protocol-Version, Mcp-Protocol-Version, x-autumnflow-mcp-mode",
      );
      res.setHeader("Access-Control-Expose-Headers", "MCP-Protocol-Version, Mcp-Protocol-Version");
      if (req.method === "OPTIONS") {
        res.writeHead(204).end();
        return;
      }
      const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = parsedUrl.pathname;
      if (pathname === "/" || pathname === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            name: "studio-ui",
            version: "1.0.0",
            port: runtime.info?.port,
            endpoint: runtime.info?.url,
            codemodeEndpoint: runtime.info?.codemodeUrl,
            protocolVersion: MODERN_PROTOCOL_VERSION,
            supportedProtocolVersions: SUPPORTED_MCP_PROTOCOL_VERSIONS,
            legacyProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
            transport: "streamable-http",
            mode: "stateless",
            activeRequests: runtime.activeRequests,
            activeStreams: runtime.activeStreams,
            browserConnected: isBrowserBridgeConnected(),
            codemode: getCodemodeStats(),
          }),
        );
      } else if (pathname === "/mcp") {
        const credential = req.headers[terminalHeader];
        const requestMode = resolveRequestMcpMode(req, parsedUrl);
        void terminalRequest.run(
          typeof credential === "string" ? credential : undefined,
          () => handleMcpRequest(runtime, req, res, requestMode),
        );
      } else {
        res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
      }
    });
    try {
      const envPort =
        process.env.MCP_PORT !== undefined && process.env.MCP_PORT.trim() !== ""
          ? Number(process.env.MCP_PORT)
          : undefined;
      const port = preferredPort !== undefined ? preferredPort : (envPort ?? DEFAULT_MCP_PORT);
      const boundPort = await listenWithCascade(runtime.server, port);
      runtime.detachBrowserRelay = await attachBrowserRelay(runtime.server);
      runtime.info = {
        port: boundPort,
        url: `http://127.0.0.1:${boundPort}/mcp`,
        codemodeUrl: `http://127.0.0.1:${boundPort}/mcp?mode=codemode`,
        name: "studio-ui",
        version: "1.0.0",
        protocolVersion: MODERN_PROTOCOL_VERSION,
        supportedProtocolVersions: SUPPORTED_MCP_PROTOCOL_VERSIONS,
        legacyProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
      };
      activeRuntime = runtime;
      console.log(
        `[MCP Server] Studio UI MCP Server running at ${runtime.info.url} (${MODERN_PROTOCOL_VERSION} stateless; legacy ${LATEST_PROTOCOL_VERSION} compatibility)`,
      );
      return runtime.info;
    } catch (err) {
      await closeRuntime(runtime);
      throw err;
    }
  });
}

/** Close the stateless handler and release the listener before permitting a restart. */
export function stopMcpUiServer(): Promise<void> {
  return withLifecycle(async () => {
    const runtime = activeRuntime;
    if (!runtime) return;
    activeRuntime = null;
    await closeRuntime(runtime);
    studioMcpHealth.closed();
    console.log("[MCP Server] Studio UI MCP Server stopped.");
  });
}
