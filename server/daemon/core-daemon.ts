/**
 * Standalone persistent Chord StudioCore Daemon.
 *
 * Owns the SQLite WAL `AutumnFlowDurableKernel`, live `RuntimeManager` (ACP
 * agent subprocesses & active turns), `StudioChordHost` (`/api/chord`), and
 * `studio-ui` MCP server in an isolated process so restarting the HTTP gateway,
 * Vite dev server, or Electron UI shell NEVER kills running agent turns or
 * drops pending permission requests.
 */
import * as path from "node:path";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { resolveRuntimeConfig, type RuntimeMode } from "../../shared/runtime-config";
import { STUDIO_CONTRACTS_FINGERPRINT } from "../../shared/contracts";
import { attachTerminalRelay } from "./terminal-relay";
import { attachNodeChordWebSocket } from "../chord";
import type { OpenDurableKernelOptions } from "../durable";
import { resolveAvailablePort } from "../port-availability";
import { getStudioMcpHealthSnapshot } from "../runtime/mcp-health";
import { getObservability } from "../observability";
import { shutdownStudioCore, startStudioCore, type StudioCore } from "../studio-core";
import { ensureAppHome, resolveAppHome } from "../universal/app-paths";
import { agentsRouter } from "../universal/http/agents";
import { capabilitiesRouter } from "../universal/http/capabilities";
import { secretsRouter } from "../universal/http/secrets";
import { permissionRulesRouter } from "../universal/http/permission-rules";
import { conversationSearchRouter } from "../universal/http/conversation-search";
import {
  observabilityRouter,
  resetObservabilityHostState,
  setObservabilityHostState,
} from "../universal/http/observability";
import { json } from "../universal/http/shared";
import { getMcpUiServerInfo, startMcpUiServer, stopMcpUiServer } from "../universal/mcp-ui-server";
import { ensureGatewayToken, requireAuth } from "../universal/security";
import {
  DAEMON_PROTOCOL_VERSION,
  daemonChordWsUrl,
  daemonHttpBaseUrl,
  removeDaemonDescriptor,
  writeDaemonDescriptor,
  type DaemonActiveWorkSummary,
  type DaemonDescriptor,
  type DaemonHealthResponse,
} from "./protocol";

export interface StartStudioDaemonOptions {
  host?: string;
  /** Port to listen on (`0` chooses an ephemeral port — handy in tests). */
  port?: number;
  mcpPort?: number;
  mode?: RuntimeMode;
  appHome?: string;
  kernel?: OpenDurableKernelOptions;
  /** Skip starting the studio-ui MCP server (useful in isolated tests). */
  skipMcp?: boolean;
  /** Write `<appHome>/daemon[-dev].json` (default: true). */
  writeStateFile?: boolean;
  /** Callback invoked after HTTP shutdown endpoint completes. */
  onShutdownRequested?: () => void;
}

export interface RunningStudioDaemon {
  readonly descriptor: DaemonDescriptor;
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly core: StudioCore;
  close(reason?: string): Promise<void>;
}

function resolveDefaultDbPath(appHome: string, kernel?: OpenDurableKernelOptions): string {
  return kernel?.dbPath ?? path.join(appHome, "autumnflow.sqlite");
}

function summarizeActiveWork(core: StudioCore): DaemonActiveWorkSummary {
  const work = core.runtimeManager.inspectActiveWork();
  return {
    runningConversations: work.runningConversations,
    activeTurns: work.activeTurns,
    pendingPermissions: work.pendingPermissions,
    pendingElicitations: work.pendingElicitations,
    connectedAgents: work.connectedAgents,
    draining: work.draining,
  };
}

export async function startStudioDaemonServer(
  options: StartStudioDaemonOptions = {},
): Promise<RunningStudioDaemon> {
  const runtime = resolveRuntimeConfig();
  const mode = options.mode ?? runtime.mode;
  const host = options.host ?? "127.0.0.1";
  const appHome = options.appHome ?? ensureAppHome();
  const token = ensureGatewayToken();
  if (!process.env.ACP_GATEWAY_TOKEN) {
    process.env.ACP_GATEWAY_TOKEN = token;
  }

  let effectiveMcpPort = 0;
  if (!options.skipMcp) {
    const requestedMcpPort = options.mcpPort ?? runtime.mcpPort;
    await startMcpUiServer(requestedMcpPort).catch((err) => {
      console.warn(`[Daemon] 启动 MCP UI 端口服务失败: ${(err as Error)?.message || err}`);
    });
    effectiveMcpPort = getMcpUiServerInfo()?.port ?? requestedMcpPort;
  }

  const dbPath = resolveDefaultDbPath(appHome, options.kernel);
  const core = await startStudioCore({
    ...options.kernel,
    dbPath,
  });

  const startedAt = Date.now();
  setObservabilityHostState({ mode: "daemon", startedAtMs: startedAt });
  const requestedPort = options.port ?? runtime.daemonPort;
  const listenPort =
    requestedPort === 0
      ? 0
      : await resolveAvailablePort(requestedPort, { host, service: "StudioDaemon" });

  let actualPort = listenPort;
  let closing = false;
  let drainShutdownScheduled = false;
  let closeDaemon: (reason?: string) => Promise<void> = async () => {};

  const app = new Hono();
  app.use("*", async (c, next) => {
    const denied = requireAuth(c.req.raw);
    if (denied) return denied;
    await next();
  });

  app.get("/daemon/health", () => {
    const payload: DaemonHealthResponse = {
      ok: true,
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      contractsFingerprint: STUDIO_CONTRACTS_FINGERPRINT,
      pid: process.pid,
      host,
      port: actualPort,
      mcpPort: effectiveMcpPort,
      mode,
      dbPath,
      startedAt,
      uptimeMs: Math.max(0, Date.now() - startedAt),
      activeWork: summarizeActiveWork(core),
    };
    return json(payload);
  });

  app.post("/daemon/shutdown", async (c) => {
    const queryDrain = c.req.query("drain");
    const queryTimeout = c.req.query("timeoutMs");
    let drain = queryDrain === "1" || queryDrain === "true";
    let timeoutMs =
      queryTimeout && /^\d+$/.test(queryTimeout) ? Number(queryTimeout) : 300_000;

    try {
      const contentType = c.req.header("content-type") ?? "";
      if (contentType.includes("application/json")) {
        const body = (await c.req.json()) as { drain?: unknown; timeoutMs?: unknown };
        if (typeof body.drain === "boolean") drain = body.drain;
        if (typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs) && body.timeoutMs > 0) {
          timeoutMs = body.timeoutMs;
        }
      }
    } catch {
      // Empty or malformed JSON falls back to query/defaults.
    }

    if (drain) {
      core.runtimeManager.beginDrain();
      const activeTurns = core.runtimeManager.inspectActiveWork().activeTurns;
      if (!drainShutdownScheduled) {
        drainShutdownScheduled = true;
        setTimeout(() => {
          void (async () => {
            const drained = await core.runtimeManager.waitForIdle(timeoutMs);
            await closeDaemon(
              drained ? "graceful drain shutdown complete" : "drain timeout shutdown",
            );
            options.onShutdownRequested?.();
          })();
        }, 20);
      }
      return json({
        ok: true,
        shuttingDown: true,
        draining: true,
        activeTurns,
        pid: process.pid,
      });
    }

    setTimeout(() => {
      void closeDaemon("remote shutdown request").finally(() => {
        options.onShutdownRequested?.();
      });
    }, 20);
    return json({ ok: true, shuttingDown: true, draining: false, pid: process.pid });
  });

  app.get("/daemon/universal/active-work", () => {
    return json({ ok: true, work: summarizeActiveWork(core) });
  });

  app.get("/daemon/universal/mcp-info", () => {
    return json({
      ok: true,
      info: getMcpUiServerInfo(),
      health: getStudioMcpHealthSnapshot(),
    });
  });

  app.route("/daemon/universal/agents", agentsRouter);
  app.route("/daemon/universal/capabilities", capabilitiesRouter);
  app.route("/daemon/universal/observability", observabilityRouter);
  app.route("/daemon/universal/secrets", secretsRouter);
  app.route("/daemon/universal/permission-rules", permissionRulesRouter);
  app.route("/daemon/universal/conversations", conversationSearchRouter);

  app.notFound((c) =>
    json({ ok: false, error: `Unknown daemon route ${c.req.method} ${new URL(c.req.url).pathname}` }, 404),
  );

  app.onError((err) => {
    console.error("[Daemon] route error:", err);
    return json({ ok: false, error: err?.message || "daemon error" }, 500);
  });

  const server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
    const srv = serve(
      {
        fetch: app.fetch,
        port: listenPort,
        hostname: host,
      },
      (info: AddressInfo) => {
        actualPort = info.port;
        resolve(srv);
      },
    );
    srv.once("error", reject);
  });

  const netServer = server as unknown as {
    requestTimeout: number;
    headersTimeout: number;
    close: (cb?: () => void) => void;
  };
  netServer.requestTimeout = 0;
  netServer.headersTimeout = 0;

  const detachTerminalRelay = await attachTerminalRelay(netServer as never);
  const detachChordWs = await attachNodeChordWebSocket(netServer as never, core.chordHost);

  const descriptor: DaemonDescriptor = {
    protocolVersion: DAEMON_PROTOCOL_VERSION,
    contractsFingerprint: STUDIO_CONTRACTS_FINGERPRINT,
    pid: process.pid,
    host,
    port: actualPort,
    mcpPort: effectiveMcpPort,
    mode,
    dbPath,
    startedAt,
  };

  const shouldWriteStateFile = options.writeStateFile !== false;
  if (shouldWriteStateFile) {
    writeDaemonDescriptor(descriptor, appHome);
  }

  closeDaemon = async (reason = "shutdown") => {
    if (closing) return;
    closing = true;
    console.log(`[Daemon] shutting down (${reason})`);
    try {
      detachTerminalRelay();
      detachChordWs();
    } catch (err) {
      console.warn("[Daemon] detach Chord WS failed:", err);
    }
    await new Promise<void>((resolve) => {
      try {
        netServer.close(() => resolve());
      } catch {
        resolve();
      }
      setTimeout(resolve, 1000).unref?.();
    });
    if (shouldWriteStateFile) {
      removeDaemonDescriptor(mode, process.pid, appHome);
    }
    await shutdownStudioCore().catch((err) => {
      console.warn("[Daemon] StudioCore shutdown failed:", err);
    });
    if (!options.skipMcp) {
      await stopMcpUiServer().catch((err) => {
        console.warn("[Daemon] MCP UI shutdown failed:", err);
      });
    }
    await getObservability().close().catch((err) => {
      console.warn("[Daemon] Observability shutdown failed:", err);
    });
    resetObservabilityHostState();
  };

  const baseUrl = daemonHttpBaseUrl(descriptor);
  return {
    descriptor,
    baseUrl,
    wsUrl: daemonChordWsUrl(baseUrl),
    core,
    close: closeDaemon,
  };
}

/** Resolve default daemon app home without mutating disk. */
export function getDaemonHomeDir(): string {
  return resolveAppHome();
}
