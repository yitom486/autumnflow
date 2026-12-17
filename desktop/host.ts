/**
 * Production gateway host.
 *
 * Runs under `ELECTRON_RUN_AS_NODE=1` as a child of the Electron main process,
 * so HTTP/SSE/PTY and agent subprocesses are isolated from the UI shell. The
 * parent only owns windows, native dialogs, updates and lifecycle; this process
 * owns the gateway, MCP UI server, PTY WebSocket upgrades and agent bridges.
 */
import { serve } from "@hono/node-server";
import {
  PORT,
  MCP_PORT,
  buildApp,
  setupEnv,
  shutdownBridges,
  resolveStudioBackend,
} from "../server/gateway";
import { resolveAvailablePort } from "../server/port-availability";
import { attachPtyUpgrade } from "../server/universal/pty";
import { attachNodeChordProxy, attachNodeChordWebSocket } from "../server/chord";
import { setTrashImpl } from "../server/universal/http/files";
import { warmWorkspaceRoots } from "../server/universal/http/workspace";
import { startMcpUiServer } from "../server/universal/mcp-ui-server";
import { resolveRuntimeConfig } from "../shared/runtime-config";
import {
  createBoundedShutdown,
  installParentExitWatchdog,
  parseParentPidEnv,
} from "./host-lifecycle";

type HostMessage =
  | { type: "ready"; port: number; mcpPort: number }
  | { type: "fatal"; error: string }
  | { type: "shutdown-ack" }
  | { type: "trash"; id: string; path: string };

function send(message: HostMessage): void {
  try {
    process.send?.(message);
  } catch {
    // Parent already gone; stderr still carries the diagnostic.
  }
}

let netServer: ReturnType<typeof serve> | null = null;
let detachChordWs: (() => void) | null = null;
let disposeParentWatchdog: (() => void) | null = null;

const pendingTrash = new Map<
  string,
  { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
>();
let trashSeq = 0;

// The UI process owns Electron's shell.trashItem; ask it so deleting a file
// still goes to the OS recycle bin after the gateway moved out of process.
setTrashImpl(
  (abs) =>
    new Promise<void>((resolve, reject) => {
      const id = `trash-${Date.now().toString(36)}-${++trashSeq}`;
      const timer = setTimeout(() => {
        pendingTrash.delete(id);
        reject(new Error("trash request timed out (UI process did not reply)"));
      }, 5000);
      pendingTrash.set(id, { resolve, reject, timer });
      try {
        send({ type: "trash", id, path: abs });
      } catch (err) {
        clearTimeout(timer);
        pendingTrash.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    })
);

const shutdown = createBoundedShutdown({
  forceExitMs: 4000,
  ackFlushMs: 30,
  cleanup: async (reason) => {
    disposeParentWatchdog?.();
    disposeParentWatchdog = null;
    console.log(`[Host] shutting down (${reason})`);
    try {
      detachChordWs?.();
      detachChordWs = null;
      const serverWithCloseAll = netServer as
        | (ReturnType<typeof serve> & { closeIdleConnections?: () => void; closeAllConnections?: () => void })
        | null;
      serverWithCloseAll?.close();
      serverWithCloseAll?.closeIdleConnections?.();
      serverWithCloseAll?.closeAllConnections?.();
      netServer = null;
    } catch (err) {
      console.warn("[Host] gateway close failed:", err);
    }
    await shutdownBridges().catch((err) => {
      console.warn("[Host] bridge shutdown failed:", err);
    });
    send({ type: "shutdown-ack" });
  },
});

async function main(): Promise<void> {
  setupEnv();
  void warmWorkspaceRoots();

  const runtimeConfig = resolveRuntimeConfig();
  const backend = await resolveStudioBackend({
    mode: runtimeConfig.mode,
    daemonEnabled: runtimeConfig.daemonEnabled,
    daemonUrl: runtimeConfig.daemonUrl,
    daemonPort: runtimeConfig.daemonPort,
    mcpPort: MCP_PORT,
  });

  let activeMcpPort = MCP_PORT;
  if (backend.kind === "local") {
    const started = await startMcpUiServer(MCP_PORT).catch((err) => {
      console.warn(`[Host] MCP UI server failed to start: ${(err as Error)?.message || err}`);
      return null;
    });
    if (started && started.port > 0) activeMcpPort = started.port;
  } else {
    activeMcpPort = backend.client.descriptor.mcpPort || MCP_PORT;
  }

  const app = buildApp();
  const gatewayPort = await resolveAvailablePort(PORT, { host: "127.0.0.1", service: "Gateway" });
  const backendLabel =
    backend.kind === "daemon"
      ? `chord daemon proxy -> ${backend.client.baseUrl}`
      : "chord ws ready";
  netServer = serve(
    { fetch: app.fetch, port: gatewayPort, hostname: "127.0.0.1" },
    (info) => {
      console.log(`[Host] gateway listening at http://127.0.0.1:${info.port} (${backendLabel})`);
    }
  );
  const httpServer = netServer as unknown as { requestTimeout: number; headersTimeout: number };
  httpServer.requestTimeout = 0;
  httpServer.headersTimeout = 0;
  detachChordWs =
    backend.kind === "daemon"
      ? await attachNodeChordProxy(netServer as never, backend.client.wsUrl, backend.client.token)
      : await attachNodeChordWebSocket(netServer as never, backend.core.chordHost);
  await attachPtyUpgrade(netServer as never);
  send({ type: "ready", port: gatewayPort, mcpPort: activeMcpPort });
}

process.on("message", (rawMessage: unknown) => {
  const message = rawMessage !== null && typeof rawMessage === "object" ? (rawMessage as { type?: unknown; id?: unknown; ok?: unknown; error?: unknown }) : undefined;
  if (message?.type === "shutdown") void shutdown("parent request");
  if (message?.type === "trash-result") {
    const pending = pendingTrash.get(String(message.id || ""));
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingTrash.delete(String(message.id || ""));
    if (message.ok) pending.resolve();
    else pending.reject(new Error(String(message.error || "trash failed")));
  }
});
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
disposeParentWatchdog = installParentExitWatchdog({
  parentPid: parseParentPidEnv(process.env.AUTUMNFLOW_HOST_PARENT_PID),
  onParentGone: (reason) => {
    void shutdown(reason);
  },
});
function isRecoverableSubprocessError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: unknown; syscall?: unknown };
  const code = typeof err.code === "string" ? err.code : "";
  const syscall = typeof err.syscall === "string" ? err.syscall : "";
  if (syscall.startsWith("spawn") && (code === "ENOENT" || code === "EACCES" || code === "ENOEXEC" || code === "ENOTDIR")) {
    return true;
  }
  if ((syscall === "write" || syscall === "read") && (code === "EPIPE" || code === "ECONNRESET")) {
    return true;
  }
  return false;
}

process.on("uncaughtException", (error) => {
  if (isRecoverableSubprocessError(error)) {
    console.error("[Host] isolated subprocess error (host kept alive):", error);
    return;
  }
  console.error("[Host] uncaught exception:", error);
  send({ type: "fatal", error: error instanceof Error ? (error.stack || error.message) : String(error) });
  void shutdown("uncaught exception");
});
process.on("unhandledRejection", (reason) => {
  console.error("[Host] unhandled rejection:", reason);
  send({ type: "fatal", error: reason instanceof Error ? (reason.stack || reason.message) : String(reason) });
});

main().catch((error) => {
  console.error("[Host] startup failed:", error);
  send({ type: "fatal", error: error instanceof Error ? (error.stack || error.message) : String(error) });
  void shutdown("startup failure");
});
