import { assertPortAvailable } from "./port-availability";
import {
  setupEnv,
  PORT,
  HOST,
  buildApp,
  MCP_PORT,
  shutdownBridges,
  resolveStudioBackend,
} from "./gateway";
import { gatewayBootstrapUrl, gatewayTokenPreview } from "./universal/security";
import { startMcpUiServer } from "./universal/mcp-ui-server";
import {
  createBunChordProxyHandlers,
  createBunChordWebSocketHandlers,
  type BunChordProxyWebSocketData,
  type BunChordWebSocketData,
} from "./chord";
import { resolveRuntimeConfig } from "../shared/runtime-config";

setupEnv();
await assertPortAvailable(PORT, HOST);

const runtimeConfig = resolveRuntimeConfig();
const backend = await resolveStudioBackend({
  mode: runtimeConfig.mode,
  daemonEnabled: runtimeConfig.daemonEnabled,
  daemonUrl: runtimeConfig.daemonUrl,
  daemonPort: runtimeConfig.daemonPort,
  mcpPort: MCP_PORT,
});

// In local mode, own the MCP UI server in-process; in daemon mode, the daemon owns it.
if (backend.kind === "local") {
  await startMcpUiServer(MCP_PORT).catch((err) => {
    console.warn(`[Server] 启动 MCP UI 端口服务失败: ${(err as Error)?.message || err}`);
  });
}

type ServerWsData = BunChordWebSocketData | BunChordProxyWebSocketData;
const chordProxy =
  backend.kind === "daemon"
    ? createBunChordProxyHandlers(backend.client.wsUrl, backend.client.token)
    : null;
const chordLocal =
  backend.kind === "local" ? createBunChordWebSocketHandlers(backend.core.chordHost) : null;

const app = buildApp();

const server = Bun.serve<ServerWsData>({
  port: PORT,
  hostname: HOST,
  idleTimeout: 0,
  fetch(req, bunServer) {
    const upgradeResponse = chordProxy
      ? chordProxy.tryUpgrade(req, bunServer as never)
      : chordLocal!.tryUpgrade(req, bunServer as never);
    if (upgradeResponse) return upgradeResponse;
    // When Bun upgraded the socket, return undefined as required by Bun.serve.
    if (new URL(req.url).pathname === "/api/chord") return undefined;
    return app.fetch(req);
  },
  websocket: (chordProxy ? chordProxy.websocket : chordLocal!.websocket) as never,
});

// Explicit keepalive timer to ensure Bun process never drains event loop when idle on Windows
const keepAliveTimer = setInterval(() => {}, 60_000);

const gracefulShutdown = async () => {
  console.log("\n[Server] Shutting down cleanly...");
  clearInterval(keepAliveTimer);
  chordProxy?.closeAll();
  server.stop(true);
  await shutdownBridges();
  process.exit(0);
};

process.on("SIGINT", gracefulShutdown);
process.on("SIGTERM", gracefulShutdown);

const backendLabel =
  backend.kind === "daemon"
    ? `bun + chord daemon proxy -> ${backend.client.baseUrl} (pid=${backend.client.descriptor.pid})`
    : "bun + chord ws";
console.log(`[Server] AutumnFlow server running at http://127.0.0.1:${PORT} (${backendLabel})`);
console.log(`[Server] gateway token: ${gatewayTokenPreview()} (full token in ~/.autumnflow/.gateway-token)`);
console.log(`[Server] open the UI with:  ${gatewayBootstrapUrl(`http://localhost:${runtimeConfig.vitePort}`)}  (vite dev)`);
console.log(`[Server]              or:  ${gatewayBootstrapUrl(`http://127.0.0.1:${PORT}`)}  (built dist)`);
