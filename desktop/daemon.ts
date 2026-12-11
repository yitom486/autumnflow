/**
 * Bundled Node.js / Electron (`ELECTRON_RUN_AS_NODE=1`) entry for the
 * standalone persistent AutumnFlow StudioCore daemon (`electron-dist/daemon.cjs`).
 */
import { resolveRuntimeConfig } from "../shared/runtime-config";
import { setupEnv } from "../server/universal/runtime-env";
import { startStudioDaemonServer } from "../server/daemon";

async function main(): Promise<void> {
  setupEnv();
  const runtime = resolveRuntimeConfig();
  const keepAliveTimer = setInterval(() => {}, 60_000);

  const daemon = await startStudioDaemonServer({
    mode: runtime.mode,
    port: runtime.daemonPort,
    mcpPort: runtime.mcpPort,
    onShutdownRequested: () => {
      clearInterval(keepAliveTimer);
      process.exit(0);
    },
  });

  const handleSignal = async (signal: string) => {
    clearInterval(keepAliveTimer);
    await daemon.close(signal);
    process.exit(0);
  };
  process.on("SIGINT", () => void handleSignal("SIGINT"));
  process.on("SIGTERM", () => void handleSignal("SIGTERM"));

  console.log(
    `[Daemon] AutumnFlow StudioCore daemon ready at ${daemon.baseUrl} (pid=${daemon.descriptor.pid}, mode=${daemon.descriptor.mode})`,
  );
}

main().catch((err) => {
  console.error("[Daemon] startup failed:", err);
  process.exit(1);
});
