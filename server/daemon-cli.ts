/**
 * CLI entry for the standalone persistent AutumnFlow Chord StudioCore daemon.
 *
 * Usage:
 *   bun server/daemon-cli.ts [run]                   — run daemon in foreground (default)
 *   bun server/daemon-cli.ts start [--dev]           — ensure a detached daemon is running
 *   bun server/daemon-cli.ts status [--dev]          — inspect running daemon health & active work
 *   bun server/daemon-cli.ts stop [--drain] [--dev]  — stop (or gracefully drain) the running daemon
 *   bun server/daemon-cli.ts restart [--drain|--force] [--dev]
 *                                                    — zero-downtime drain & restart daemon
 */
import { resolveRuntimeConfig, type RuntimeMode } from "../shared/runtime-config";
import { setupEnv } from "./universal/runtime-env";
import {
  drainAndRestartDaemon,
  ensureStudioDaemon,
  isProcessAlive,
  probeExistingDaemon,
  startStudioDaemonServer,
} from "./daemon/index";

function parseCliMode(argv: readonly string[]): RuntimeMode | undefined {
  if (argv.includes("--dev") || argv.includes("--development")) return "development";
  if (argv.includes("--prod") || argv.includes("--production")) return "production";
  return undefined;
}

function parseTimeoutMs(argv: readonly string[], fallback = 300_000): number {
  const inline = argv.find((a) => a.startsWith("--timeout="));
  if (inline) {
    const n = Number(inline.slice("--timeout=".length));
    if (Number.isFinite(n) && n > 0) return n;
  }
  const idx = argv.indexOf("--timeout");
  if (idx >= 0 && argv[idx + 1]) {
    const n = Number(argv[idx + 1]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return fallback;
}

async function main(): Promise<void> {
  setupEnv();
  const modeOverride = parseCliMode(process.argv);
  const runtime = resolveRuntimeConfig(process.env, process.argv, modeOverride);
  const cmd = process.argv.find((arg, idx) => idx >= 2 && !arg.startsWith("-")) ?? "run";

  if (cmd === "start") {
    const { client, spawned } = await ensureStudioDaemon({
      mode: runtime.mode,
      daemonPort: runtime.daemonPort,
      mcpPort: runtime.mcpPort,
    });
    const health = await client.health();
    console.log(
      JSON.stringify(
        {
          ok: true,
          spawned,
          baseUrl: client.baseUrl,
          wsUrl: client.wsUrl,
          descriptor: client.descriptor,
          health,
        },
        null,
        2,
      ),
    );
    process.exit(0);
  }

  if (cmd === "status") {
    const client = await probeExistingDaemon({ mode: runtime.mode });
    if (!client) {
      console.log(JSON.stringify({ ok: true, running: false, mode: runtime.mode }, null, 2));
      process.exit(0);
    }
    const health = await client.health();
    console.log(
      JSON.stringify(
        {
          ok: true,
          running: Boolean(health),
          baseUrl: client.baseUrl,
          wsUrl: client.wsUrl,
          descriptor: client.descriptor,
          health,
        },
        null,
        2,
      ),
    );
    process.exit(0);
  }

  if (cmd === "stop") {
    const drain = process.argv.includes("--drain");
    const drainTimeoutMs = parseTimeoutMs(process.argv, 300_000);
    const client = await probeExistingDaemon({ mode: runtime.mode });
    if (!client) {
      console.log(JSON.stringify({ ok: true, stopped: false, reason: "not running", mode: runtime.mode }));
      process.exit(0);
    }
    const stopped = await client.requestShutdown({ drain, drainTimeoutMs });
    if (drain && stopped) {
      const deadline = Date.now() + drainTimeoutMs + 10_000;
      while (Date.now() < deadline && isProcessAlive(client.descriptor.pid)) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    console.log(
      JSON.stringify({
        ok: true,
        stopped,
        drained: drain,
        exited: !isProcessAlive(client.descriptor.pid),
        pid: client.descriptor.pid,
        mode: runtime.mode,
      }),
    );
    process.exit(0);
  }

  if (cmd === "restart") {
    const drain = !process.argv.includes("--force");
    const drainTimeoutMs = parseTimeoutMs(process.argv, 300_000);
    const res = await drainAndRestartDaemon({
      mode: runtime.mode,
      daemonPort: runtime.daemonPort,
      mcpPort: runtime.mcpPort,
      drain,
      drainTimeoutMs,
    });
    const health = await res.client.health();
    console.log(
      JSON.stringify(
        {
          ok: true,
          previousPid: res.previousPid,
          pid: res.client.descriptor.pid,
          drained: res.drained,
          mode: runtime.mode,
          baseUrl: res.client.baseUrl,
          health,
        },
        null,
        2,
      ),
    );
    process.exit(0);
  }

  // Default: foreground persistent daemon process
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
    `[Daemon] AutumnFlow StudioCore daemon listening at ${daemon.baseUrl} (pid=${daemon.descriptor.pid}, mode=${daemon.descriptor.mode}, mcp=${daemon.descriptor.mcpPort})`,
  );
}

main().catch((err) => {
  console.error("[Daemon] fatal error:", err);
  process.exit(1);
});
