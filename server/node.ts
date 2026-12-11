import { assertPortAvailable } from "./port-availability";
/**
 * Node.js entry for the AutumnFlow gateway (used by Electron dev / standalone Node).
 */
import { serve } from "@hono/node-server";
import {
  setupEnv,
  PORT,
  buildApp,
  MCP_PORT,
  shutdownBridges,
  resolveStudioBackend,
} from "./gateway";
import { gatewayBootstrapUrl, gatewayTokenPreview } from "./universal/security";
import { attachPtyUpgrade } from "./universal/pty";
import { startMcpUiServer } from "./universal/mcp-ui-server";
import { attachNodeChordProxy, attachNodeChordWebSocket } from "./chord";
import { resolveRuntimeConfig } from "../shared/runtime-config";

setupEnv();
await assertPortAvailable(PORT, "127.0.0.1");

const runtimeConfig = resolveRuntimeConfig();
const backend = await resolveStudioBackend({
  mode: runtimeConfig.mode,
  daemonEnabled: runtimeConfig.daemonEnabled,
  daemonUrl: runtimeConfig.daemonUrl,
  daemonPort: runtimeConfig.daemonPort,
  mcpPort: MCP_PORT,
});

if (backend.kind === "local") {
  await startMcpUiServer(MCP_PORT).catch((err) => {
    console.warn(`[Server] 启动 MCP UI 端口服务失败: ${(err as Error)?.message || err}`);
  });
}

const app = buildApp();
const backendLabel =
  backend.kind === "daemon"
    ? `node + chord daemon proxy -> ${backend.client.baseUrl} (pid=${backend.client.descriptor.pid})`
    : "node + chord ws";

const server = serve(
  {
    fetch: app.fetch,
    port: PORT,
    hostname: "127.0.0.1",
  },
  (info) => {
    console.log(`[Server] AutumnFlow server running at http://127.0.0.1:${info.port} (${backendLabel})`);
    console.log(`[Server] gateway token: ${gatewayTokenPreview()} (full token in ~/.autumnflow/.gateway-token)`);
    console.log(`[Server] open the UI with:  ${gatewayBootstrapUrl(`http://127.0.0.1:${info.port}`)}`);
  },
);

const netServer = server as unknown as {
  requestTimeout: number;
  headersTimeout: number;
  close: (cb?: () => void) => void;
  on: (event: string, listener: (...args: never[]) => void) => void;
};
netServer.requestTimeout = 0;
netServer.headersTimeout = 0;

// Attach both Chord live-sync WebSocket (`/api/chord`) and PTY WebSocket (`/api/universal/terminal/pty`).
const detachChordWs =
  backend.kind === "daemon"
    ? await attachNodeChordProxy(netServer as never, backend.client.wsUrl, backend.client.token)
    : await attachNodeChordWebSocket(netServer as never, backend.core.chordHost);
void attachPtyUpgrade(netServer as never);

const gracefulShutdown = async () => {
  console.log("\n[Server] Shutting down cleanly...");
  detachChordWs();
  netServer.close();
  await shutdownBridges();
  process.exit(0);
};

server.on("error", (error) => {
  console.error("[Server] 网关监听失败:", error);
  detachChordWs();
  void shutdownBridges().finally(() => process.exit(1));
});

process.on("SIGINT", gracefulShutdown);
process.on("SIGTERM", gracefulShutdown);
