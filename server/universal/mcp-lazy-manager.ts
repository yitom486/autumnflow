/**
 * On-demand (lazy) external MCP server manager for AutumnFlow.
 *
 * Servers marked `"lazy": true` (or `"onDemand": true`) in
 * `~/.autumnflow/resources/mcp.json` are NEVER eagerly spawned when an Agent
 * session opens. Instead:
 * 1. At rest they consume 0 processes and 0 MB RAM across all workspaces.
 * 2. When an Agent invokes `mcp_lazy_list({ server })` or `mcp_lazy_call(...)`
 *    (either directly or via `studio-ui` Code Mode), this manager spawns/connects
 *    ONE shared singleton instance across all sessions.
 * 3. Idle lazy servers are automatically closed after `idleTtlMs` (default 5m)
 *    so heavy Node MCP servers (e.g. `shadcn`, `magicui`) never linger in RAM.
 */
import * as crypto from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/server";
import {
  Client,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  UnsupportedProtocolVersionError,
  type ProtocolEra,
  type VersionNegotiationOptions,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { errorMessage } from "./errors";
import {
  readGlobalMcpServers,
  type LazyMcpServerEntry,
  type McpTransportKind,
} from "./mcp-config";
import {
  applyAdaptiveBuildEnv,
  deprioritizeSubprocess,
  wrapCommandForLinuxScope,
} from "./resource-limits";
import { getStudioResourcesDir } from "./studio-resource-path";

const DEFAULT_LAZY_MCP_IDLE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_LAZY_MCP_SWEEP_INTERVAL_MS = 30 * 1000;
const MAX_LAZY_RESULT_CHARS = 32_000;

export interface LazyMcpToolSummary {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface LazyMcpServerSummary {
  name: string;
  transport: McpTransportKind;
  status: "idle" | "running";
  protocolVersion: string | null;
  protocolEra: ProtocolEra | null;
  toolCount: number | null;
  idleForMs: number | null;
}

export interface LazyMcpInspectResult {
  server: string;
  transport: McpTransportKind;
  protocolVersion: string | null;
  protocolEra: ProtocolEra | null;
  tools: LazyMcpToolSummary[];
}

export interface LazyMcpConnectionHandle {
  protocolVersion?: string | null;
  protocolEra?: ProtocolEra | null;
  listTools: () => Promise<LazyMcpToolSummary[]>;
  callTool: (name: string, args: Record<string, unknown>) => Promise<CallToolResult>;
  close: () => Promise<void>;
}

export interface LazyMcpManagerOptions {
  /** Override resources directory (defaults to `~/.autumnflow/resources`). */
  resourcesDir?: () => string;
  /** Idle TTL before a running lazy MCP process is stopped (`0` disables). Default: 5m. */
  idleTtlMs?: number;
  /** Periodic idle sweep interval (`0` disables timer). Default: 30s. */
  sweepIntervalMs?: number;
  /** Clock override for deterministic tests. */
  now?: () => number;
  /** Custom connector override for unit tests. */
  connectFactory?: (entry: LazyMcpServerEntry) => Promise<LazyMcpConnectionHandle>;
}

interface LiveLazyServer {
  name: string;
  transport: McpTransportKind;
  fingerprint: string;
  handle: LazyMcpConnectionHandle;
  tools: LazyMcpToolSummary[] | null;
  lastUsedAt: number;
  inFlight: number;
}

function readPositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function transportKindOf(entry: LazyMcpServerEntry): McpTransportKind {
  return "url" in entry ? entry.type : "stdio";
}

function computeLazyEntryFingerprint(entry: LazyMcpServerEntry): string {
  const canonical =
    "url" in entry
      ? {
          name: entry.name,
          type: entry.type,
          url: entry.url,
          headers: [...entry.headers].sort((a, b) => a.name.localeCompare(b.name)),
          versionNegotiation: entry.versionNegotiation ?? null,
        }
      : {
          name: entry.name,
          command: entry.command,
          args: entry.args,
          env: [...entry.env].sort((a, b) => a.name.localeCompare(b.name)),
          versionNegotiation: entry.versionNegotiation ?? null,
        };
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * Resolve the `@modelcontextprotocol/client` v2 `versionNegotiation` policy for a
 * lazy MCP server entry:
 * - Respects explicit per-server `versionNegotiation` / `protocolVersion` in `mcp.json`.
 * - Defaults Streamable HTTP (`type: "http"`) to `mode: "auto"` so MCP 2026-07-28 pure
 *   stateless servers (including `legacy: "reject"`) connect via `server/discover` with
 *   automatic fallback to the 2025 `initialize` handshake on legacy HTTP servers.
 * - Keeps deprecated SSE and stdio on `mode: "legacy"` by default (avoiding a sibling
 *   double-spawn on heavy stdio servers); stdio automatically retries once with `auto`
 *   if a modern-only server rejects `initialize` with `-32022`.
 */
export function resolveLazyClientVersionNegotiation(
  entry: LazyMcpServerEntry,
): VersionNegotiationOptions {
  const explicit = entry.versionNegotiation;
  if (explicit) {
    const probe = explicit.probe;
    switch (explicit.mode.kind) {
      case "auto":
        return probe ? { mode: "auto", probe } : { mode: "auto" };
      case "legacy":
        return { mode: "legacy" };
      case "pin":
        return probe
          ? { mode: { pin: explicit.mode.protocolVersion }, probe }
          : { mode: { pin: explicit.mode.protocolVersion } };
      default: {
        const _exhaustive: never = explicit.mode;
        return _exhaustive;
      }
    }
  }
  if ("url" in entry && entry.type === "http") {
    return { mode: "auto" };
  }
  return { mode: "legacy" };
}

function isUnsupportedProtocolVersionFailure(err: unknown): boolean {
  if (err instanceof UnsupportedProtocolVersionError) return true;
  if (err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === -32022) {
    return true;
  }
  return /unsupported protocol version/i.test(errorMessage(err));
}

function buildStdioEnv(
  extra: readonly { name: string; value: string }[],
): Record<string, string> {
  const merged = applyAdaptiveBuildEnv({ ...process.env });
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(merged)) {
    if (typeof v === "string") out[k] = v;
  }
  for (const pair of extra) {
    out[pair.name] = pair.value;
  }
  return out;
}

function buildHeaders(
  headers: readonly { name: string; value: string }[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of headers) {
    out[h.name] = h.value;
  }
  return out;
}

async function connectStdioClient(
  entry: Extract<LazyMcpServerEntry, { command: string }>,
  versionNegotiation: VersionNegotiationOptions,
): Promise<LazyMcpConnectionHandle> {
  const client = new Client(
    { name: "autumnflow-lazy-mcp", version: "1.0.0" },
    { versionNegotiation },
  );
  const wrapped = wrapCommandForLinuxScope(entry.command, entry.args, {
    label: `AutumnFlow Lazy MCP (${entry.name})`,
  });
  const transport = new StdioClientTransport({
    command: wrapped.command,
    args: wrapped.args,
    env: buildStdioEnv(entry.env),
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    deprioritizeSubprocess(transport.pid ?? undefined);
    return wrapMcpClient(client);
  } catch (err) {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    throw err;
  }
}

async function defaultConnectLazyServer(
  entry: LazyMcpServerEntry,
): Promise<LazyMcpConnectionHandle> {
  const versionNegotiation = resolveLazyClientVersionNegotiation(entry);
  if ("url" in entry) {
    const client = new Client(
      { name: "autumnflow-lazy-mcp", version: "1.0.0" },
      { versionNegotiation },
    );
    const reqHeaders = buildHeaders(entry.headers);
    const transport =
      entry.type === "sse"
        ? new SSEClientTransport(new URL(entry.url), {
            requestInit: { headers: reqHeaders },
          })
        : new StreamableHTTPClientTransport(new URL(entry.url), {
            requestInit: { headers: reqHeaders },
          });
    try {
      await client.connect(transport);
      return wrapMcpClient(client);
    } catch (err) {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
      throw err;
    }
  }

  try {
    return await connectStdioClient(entry, versionNegotiation);
  } catch (err) {
    // If stdio defaulted to legacy and hit a modern-only (`legacy: "reject"`) server,
    // transparently retry once using modern auto-negotiation without requiring manual config.
    if (!entry.versionNegotiation && isUnsupportedProtocolVersionFailure(err)) {
      return connectStdioClient(entry, { mode: "auto" });
    }
    throw err;
  }
}

function wrapMcpClient(client: Client): LazyMcpConnectionHandle {
  const protocolVersion = client.getNegotiatedProtocolVersion() ?? null;
  const protocolEra = client.getProtocolEra() ?? null;
  return {
    protocolVersion,
    protocolEra,
    async listTools() {
      const res = await client.listTools();
      return (res.tools ?? []).map((t) => ({
        name: t.name,
        description: typeof t.description === "string" ? t.description : "",
        inputSchema:
          t.inputSchema && typeof t.inputSchema === "object"
            ? (t.inputSchema as Record<string, unknown>)
            : { type: "object" },
      }));
    },
    async callTool(name, args) {
      const raw = await client.callTool({ name, arguments: args });
      const content = Array.isArray(raw.content)
        ? raw.content.map((item) => {
            if (
              item &&
              typeof item === "object" &&
              (item as { type?: unknown }).type === "text" &&
              typeof (item as { text?: unknown }).text === "string"
            ) {
              const txt = (item as { text: string }).text;
              if (txt.length > MAX_LAZY_RESULT_CHARS) {
                return {
                  type: "text" as const,
                  text: `${txt.slice(0, MAX_LAZY_RESULT_CHARS)}\n…(已截断，原始长度 ${txt.length} 字符)`,
                };
              }
            }
            return item;
          })
        : [{ type: "text" as const, text: JSON.stringify(raw) }];
      const structuredContent =
        raw.structuredContent &&
        typeof raw.structuredContent === "object" &&
        !Array.isArray(raw.structuredContent)
          ? (raw.structuredContent as Record<string, unknown>)
          : undefined;
      return {
        content: content as CallToolResult["content"],
        ...(structuredContent ? { structuredContent } : {}),
        ...(raw.isError ? { isError: true } : {}),
      };
    },
    async close() {
      try {
        await client.close();
      } catch {
        // ignore cleanup errors on exit
      }
    },
  };
}

export class LazyMcpManager {
  private readonly resourcesDir: () => string;
  private readonly idleTtlMs: number;
  private readonly now: () => number;
  private readonly connectFactory: (entry: LazyMcpServerEntry) => Promise<LazyMcpConnectionHandle>;
  private readonly live = new Map<string, LiveLazyServer>();
  private readonly connecting = new Map<string, Promise<LiveLazyServer>>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(options: LazyMcpManagerOptions = {}) {
    this.resourcesDir = options.resourcesDir ?? (() => getStudioResourcesDir());
    this.idleTtlMs =
      options.idleTtlMs ??
      readPositiveIntEnv(
        process.env.AUTUMNFLOW_LAZY_MCP_IDLE_TTL_MS,
        DEFAULT_LAZY_MCP_IDLE_TTL_MS,
      );
    this.now = options.now ?? (() => Date.now());
    this.connectFactory = options.connectFactory ?? defaultConnectLazyServer;
    const sweepMs = options.sweepIntervalMs ?? DEFAULT_LAZY_MCP_SWEEP_INTERVAL_MS;
    if (this.idleTtlMs > 0 && sweepMs > 0) {
      this.sweepTimer = setInterval(() => {
        if (!this.disposed) void this.reapIdle();
      }, sweepMs);
      this.sweepTimer.unref?.();
    }
  }

  private async loadConfiguredLazyMap(): Promise<Map<string, LazyMcpServerEntry>> {
    const cfg = await readGlobalMcpServers(this.resourcesDir());
    const map = new Map<string, LazyMcpServerEntry>();
    for (const entry of cfg.lazyServers) {
      map.set(entry.name, entry);
    }
    return map;
  }

  async listServers(): Promise<LazyMcpServerSummary[]> {
    const configured = await this.loadConfiguredLazyMap();
    const now = this.now();
    const out: LazyMcpServerSummary[] = [];
    for (const [name, entry] of configured.entries()) {
      const running = this.live.get(name);
      out.push({
        name,
        transport: transportKindOf(entry),
        status: running ? "running" : "idle",
        protocolVersion: running?.handle.protocolVersion ?? null,
        protocolEra: running?.handle.protocolEra ?? null,
        toolCount: running?.tools ? running.tools.length : null,
        idleForMs: running ? Math.max(0, now - running.lastUsedAt) : null,
      });
    }
    return out;
  }

  private ensureConnected(serverName: string): Promise<LiveLazyServer> {
    if (this.disposed) return Promise.reject(new Error("按需 MCP 管理器已关闭。"));
    const inflight = this.connecting.get(serverName);
    if (inflight) return inflight;

    // Register the in-flight promise synchronously BEFORE awaiting disk reads so
    // concurrent callers for the same lazy server always share a single connection
    // while still detecting `mcp.json` changes (URL / headers / protocolVersion).
    const promise = (async () => {
      const configured = await this.loadConfiguredLazyMap();
      const entry = configured.get(serverName);
      if (!entry) {
        await this.stopServer(serverName);
        const available = [...configured.keys()];
        throw new Error(
          `未找到按需 MCP 服务 "${serverName}"。当前可用按需服务：${available.length ? available.join(", ") : "（无）"}`,
        );
      }
      const nextFingerprint = computeLazyEntryFingerprint(entry);
      const existing = this.live.get(entry.name);
      if (existing && existing.fingerprint === nextFingerprint) {
        existing.lastUsedAt = this.now();
        return existing;
      }
      if (existing) {
        this.live.delete(entry.name);
        await existing.handle.close();
      }
      const handle = await this.connectFactory(entry);
      const liveEntry: LiveLazyServer = {
        name: entry.name,
        transport: transportKindOf(entry),
        fingerprint: nextFingerprint,
        handle,
        tools: null,
        lastUsedAt: this.now(),
        inFlight: 0,
      };
      this.live.set(entry.name, liveEntry);
      return liveEntry;
    })();
    this.connecting.set(serverName, promise);
    const clearInflight = () => {
      if (this.connecting.get(serverName) === promise) {
        this.connecting.delete(serverName);
      }
    };
    promise.then(clearInflight, clearInflight);
    return promise;
  }

  async inspectServer(serverName: string): Promise<LazyMcpInspectResult> {
    const trimmed = serverName.trim();
    if (!trimmed) throw new Error("server 名称不能为空。");
    const live = await this.ensureConnected(trimmed);
    live.inFlight += 1;
    live.lastUsedAt = this.now();
    try {
      if (!live.tools) {
        live.tools = await live.handle.listTools();
      }
      live.lastUsedAt = this.now();
      return {
        server: live.name,
        transport: live.transport,
        protocolVersion: live.handle.protocolVersion ?? null,
        protocolEra: live.handle.protocolEra ?? null,
        tools: live.tools,
      };
    } catch (err) {
      // Evict only the connection this operation used. A hot-reloaded handle
      // under the same name may already have replaced it.
      await this.stopServerIfCurrent(trimmed, live);
      throw new Error(`连接按需 MCP "${trimmed}" 获取工具失败：${errorMessage(err)}`);
    } finally {
      live.inFlight = Math.max(0, live.inFlight - 1);
    }
  }

  async callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown> = {},
  ): Promise<CallToolResult> {
    const trimmedServer = serverName.trim();
    const trimmedTool = toolName.trim();
    if (!trimmedServer || !trimmedTool) {
      throw new Error("server 与 tool 名称均不能为空。");
    }
    const live = await this.ensureConnected(trimmedServer);
    live.inFlight += 1;
    live.lastUsedAt = this.now();
    try {
      const result = await live.handle.callTool(trimmedTool, args);
      live.lastUsedAt = this.now();
      return result;
    } catch (err) {
      await this.stopServerIfCurrent(trimmedServer, live);
      throw new Error(
        `调用按需 MCP "${trimmedServer}.${trimmedTool}" 失败：${errorMessage(err)}`,
      );
    } finally {
      live.inFlight = Math.max(0, live.inFlight - 1);
    }
  }

  async stopServer(serverName: string): Promise<boolean> {
    return this.stopServerIfCurrent(serverName);
  }

  private async stopServerIfCurrent(
    serverName: string,
    expected?: LiveLazyServer,
  ): Promise<boolean> {
    const live = this.live.get(serverName);
    if (!live || (expected && live !== expected)) return false;
    this.live.delete(serverName);
    await live.handle.close();
    return true;
  }

  async reapIdle(now = this.now()): Promise<string[]> {
    if (this.idleTtlMs <= 0 || this.live.size === 0) return [];
    const stopped: string[] = [];
    for (const [name, live] of [...this.live.entries()]) {
      if (live.inFlight > 0) continue;
      if (now - live.lastUsedAt >= this.idleTtlMs) {
        this.live.delete(name);
        await live.handle.close();
        stopped.push(name);
      }
    }
    return stopped;
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    const entries = [...this.live.values()];
    this.live.clear();
    await Promise.all(entries.map((entry) => entry.handle.close()));
  }
}

let singleton: LazyMcpManager | null = null;

export function getLazyMcpManager(): LazyMcpManager {
  if (!singleton) {
    singleton = new LazyMcpManager();
  }
  return singleton;
}

export async function disposeLazyMcpManager(): Promise<void> {
  if (!singleton) return;
  const target = singleton;
  singleton = null;
  await target.disposeAll();
}
