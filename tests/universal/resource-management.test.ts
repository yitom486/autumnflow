import { afterEach, describe, expect, it } from "vitest";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { AutumnFlowDurableKernel } from "../../server/durable";
import { RuntimeManager } from "../../server/runtime";
import {
  closeAllWorkspaceWatchers,
  filesRouter,
  getActiveWorkspaceWatcherCount,
} from "../../server/universal/http/files";
import {
  applyAdaptiveBuildEnv,
  computeSafeCargoBuildJobs,
  hasUserCargoJobsConfig,
  wrapCommandForLinuxScope,
} from "../../server/universal/resource-limits";
import { normalizeAcpMcpServers } from "../../server/universal/mcp-config";
import {
  LazyMcpManager,
  type LazyMcpConnectionHandle,
} from "../../server/universal/mcp-lazy-manager";
import { selectMountedTerminals } from "../../src/components/workbench/SessionWorkspace";
import type { SessionTerminal } from "../../src/stores/studio/types";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIXTURE_AGENT = path.resolve(__dirname, "../fixtures/mock-acp-agent.ts");

describe("resource management & lifecycle reclamation", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    await closeAllWorkspaceWatchers();
    for (const dir of tempDirs.splice(0)) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("selectMountedTerminals bounds hidden background terminals while preserving active and floating shells", () => {
    const makeTerm = (
      id: number,
      lastActiveAt: number,
      opts: { open?: boolean; floating?: boolean } = {},
    ): SessionTerminal => ({
      id,
      storageKey: String(id),
      open: opts.open ?? false,
      floating: opts.floating ?? false,
      lastActiveAt,
    });

    const t1 = makeTerm(1, 100);
    const t2 = makeTerm(2, 200);
    const t3 = makeTerm(3, 300, { open: true, floating: true });
    const t4 = makeTerm(4, 400);
    const t5 = makeTerm(5, 500);
    const t6 = makeTerm(6, 600);
    const active = makeTerm(7, 700, { open: true });

    const mounted = selectMountedTerminals([t1, t2, t3, t4, t5, t6, active], active, 3);
    // Keeps active (7), open floating (3), and 3 most recent hidden (4, 5, 6); drops oldest hidden (1, 2).
    expect(mounted.map((t) => t.id)).toEqual([3, 4, 5, 6, 7]);
  });

  it("AutumnFlowDurableKernel prunes expired ToolOutputSpool log files on startup", async () => {
    const dir = await makeTempDir("af-spool-prune-");
    const spoolDir = path.join(dir, "tool-outputs");
    await fsp.mkdir(spoolDir, { recursive: true });

    const staleFile = path.join(spoolDir, "stale.log");
    const freshFile = path.join(spoolDir, "fresh.log");
    await fsp.writeFile(staleFile, "old log", "utf8");
    await fsp.writeFile(freshFile, "new log", "utf8");

    const now = Date.now();
    const tenDaysAgo = new Date(now - 10 * 24 * 60 * 60 * 1000);
    await fsp.utimes(staleFile, tenDaysAgo, tenDaysAgo);

    const kernel = await AutumnFlowDurableKernel.open({
      dbPath: path.join(dir, "prune.sqlite"),
      toolOutputsDir: spoolDir,
      now: () => now,
    });
    try {
      // Wait briefly for the non-blocking startup prune to complete.
      for (let i = 0; i < 40; i += 1) {
        const remaining = await fsp.readdir(spoolDir);
        if (!remaining.includes("stale.log")) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const remaining = await fsp.readdir(spoolDir);
      expect(remaining).toEqual(["fresh.log"]);
    } finally {
      await kernel.close();
    }
  });

  it("shares a single chokidar watcher across concurrent /watch subscribers and closes it when all disconnect", async () => {
    const dir = await makeTempDir("af-watch-share-");
    const abortA = new AbortController();
    const abortB = new AbortController();

    const resA = await filesRouter.request(`/watch?cwd=${encodeURIComponent(dir)}`, {
      signal: abortA.signal,
    });
    const resB = await filesRouter.request(`/watch?cwd=${encodeURIComponent(dir)}`, {
      signal: abortB.signal,
    });
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect(getActiveWorkspaceWatcherCount()).toBe(1);

    const readerA = resA.body!.getReader();
    const readerB = resB.body!.getReader();
    const firstA = await readerA.read();
    const firstB = await readerB.read();
    expect(new TextDecoder().decode(firstA.value)).toContain('"type":"ready"');
    expect(new TextDecoder().decode(firstB.value)).toContain('"type":"ready"');

    // Closing first subscriber keeps shared watcher alive for the second.
    abortA.abort();
    await readerA.cancel().catch(() => {});
    expect(getActiveWorkspaceWatcherCount()).toBe(1);

    // Closing last subscriber releases the watcher completely.
    abortB.abort();
    await readerB.cancel().catch(() => {});
    expect(getActiveWorkspaceWatcherCount()).toBe(0);
  });

  it("RuntimeManager reaps over-cap idle remote sessions and auto-disconnects idle agent runtimes", async () => {
    const dir = await makeTempDir("af-runtime-reap-");
    let clock = 10_000_000;
    const kernel = await AutumnFlowDurableKernel.open({
      dbPath: path.join(dir, "reap.sqlite"),
      toolOutputsDir: path.join(dir, "tool-outputs"),
      now: () => clock,
    });
    const manager = new RuntimeManager(kernel, {
      maxOpenSessionsPerRuntime: 2,
      sessionIdleTtlMs: 30_000,
      runtimeIdleTtlMs: 60_000,
      sweepIntervalMs: 0,
    });
    try {
      await manager.init();
      await manager.upsertCustomAgent({
        id: "mock-reap",
        name: "mock-reap",
        title: "Mock Reap Agent",
        description: "Test runtime for idle reclamation",
        homepage: null,
        runtimeId: "mock-reap",
        command: process.platform === "win32" ? "bun.exe" : "bun",
        args: ["run", FIXTURE_AGENT],
        env: {},
        defaultCwd: dir,
        authHint: null,
        installHint: null,
      });

      const c1 = await manager.createConversation({ agentId: "mock-reap", cwd: dir, openImmediately: true });
      clock += 1_000;
      const c2 = await manager.createConversation({ agentId: "mock-reap", cwd: dir, openImmediately: true });
      clock += 1_000;
      const c3 = await manager.createConversation({ agentId: "mock-reap", cwd: dir, openImmediately: true });

      // Explicit sweep enforces maxOpenSessionsPerRuntime=2 -> oldest (c1) is closed.
      await manager.reapIdleResources(clock);
      expect(manager.listAttachedConversationIds()).toEqual([c2.conversationId, c3.conversationId]);
      expect(manager.getRuntime("mock-reap").connected).toBe(true);

      // Advance past sessionIdleTtlMs (30s) -> remaining idle sessions close, runtime still connected (< 60s).
      clock += 35_000;
      const sessionSweep = await manager.reapIdleResources(clock);
      expect(sessionSweep.closedSessions.sort((a, b) => a - b)).toEqual([
        c2.conversationId,
        c3.conversationId,
      ]);
      expect(sessionSweep.disconnectedRuntimes).toEqual([]);
      expect(manager.listAttachedConversationIds()).toEqual([]);
      expect(manager.getRuntime("mock-reap").connected).toBe(true);

      // Advance past runtimeIdleTtlMs (60s total since last activity) -> idle subprocess disconnects.
      clock += 30_000;
      const runtimeSweep = await manager.reapIdleResources(clock);
      expect(runtimeSweep.disconnectedRuntimes).toEqual(["mock-reap"]);
      expect(manager.getRuntime("mock-reap").connected).toBe(false);
    } finally {
      await manager.shutdown();
      await kernel.close();
    }
  }, 20_000);

  it("computes adaptive CARGO_BUILD_JOBS for memory-constrained hosts while respecting explicit user config", async () => {
    const gib = 1024 * 1024 * 1024;
    // 12-core / 14 GiB host (<= 16 GiB) -> caps at 2 jobs so Rust + linker stays under systemd-oomd threshold.
    expect(computeSafeCargoBuildJobs(12, 14 * gib)).toBe(2);
    // 12-core / 20 GiB host (16..24 GiB) -> caps at 5 jobs.
    expect(computeSafeCargoBuildJobs(12, 20 * gib)).toBe(5);
    // 16-core / 64 GiB workstation -> untouched (null).
    expect(computeSafeCargoBuildJobs(16, 64 * gib)).toBeNull();
    // 4-core / 8 GiB low-core host -> untouched (null).
    expect(computeSafeCargoBuildJobs(4, 8 * gib)).toBeNull();

    const emptyCargoHome = await makeTempDir("af-cargo-empty-");
    expect(hasUserCargoJobsConfig(emptyCargoHome)).toBe(false);

    const injected = applyAdaptiveBuildEnv(
      {},
      { cpuCount: 12, totalMemBytes: 14 * gib, cargoHome: emptyCargoHome },
    );
    expect(injected.CARGO_BUILD_JOBS).toBe("2");

    // Explicit env var wins.
    const explicit = applyAdaptiveBuildEnv(
      { CARGO_BUILD_JOBS: "8" },
      { cpuCount: 12, totalMemBytes: 14 * gib, cargoHome: emptyCargoHome },
    );
    expect(explicit.CARGO_BUILD_JOBS).toBe("8");

    // Explicit ~/.cargo/config.toml [build] jobs wins.
    const configuredCargoHome = await makeTempDir("af-cargo-configured-");
    await fsp.writeFile(
      path.join(configuredCargoHome, "config.toml"),
      "[build]\njobs = 6\n",
      "utf8",
    );
    expect(hasUserCargoJobsConfig(configuredCargoHome)).toBe(true);
    const respected = applyAdaptiveBuildEnv(
      {},
      { cpuCount: 12, totalMemBytes: 14 * gib, cargoHome: configuredCargoHome },
    );
    expect(respected.CARGO_BUILD_JOBS).toBeUndefined();
  });

  it("wraps Linux child commands into transient systemd user scopes when available and bypasses cleanly when disabled", () => {
    const wrapped = wrapCommandForLinuxScope("/usr/bin/codex", ["app-server"], {
      platform: "linux",
      available: true,
      label: "AutumnFlow Agent (codex)",
      env: {},
    });
    expect(wrapped.isolated).toBe(true);
    expect(wrapped.command).toBe("systemd-run");
    expect(wrapped.args).toEqual([
      "--user",
      "--scope",
      "--quiet",
      "--slice=app.slice",
      "--description=AutumnFlow Agent (codex)",
      "--",
      "/usr/bin/codex",
      "app-server",
    ]);

    // Never double-wraps systemd-run, respects opt-out env, and skips non-Linux.
    expect(
      wrapCommandForLinuxScope("systemd-run", ["--user"], {
        platform: "linux",
        available: true,
        env: {},
      }).isolated,
    ).toBe(false);
    expect(
      wrapCommandForLinuxScope("/usr/bin/codex", ["app-server"], {
        platform: "linux",
        available: true,
        env: { AUTUMNFLOW_DISABLE_CGROUP_ISOLATION: "1" },
      }).isolated,
    ).toBe(false);
    expect(
      wrapCommandForLinuxScope("codex.exe", ["app-server"], {
        platform: "win32",
        available: true,
        env: {},
      }).isolated,
    ).toBe(false);
  });

  it("separates lazy MCP servers from eager injection, starts a single shared instance on demand, and reaps idle servers", async () => {
    const dir = await makeTempDir("af-lazy-mcp-");
    await fsp.writeFile(
      path.join(dir, "mcp.json"),
      JSON.stringify({
        mcpServers: [
          { name: "beui", type: "http", url: "https://mcp.beui.dev/mcp" },
          { name: "shadcn", command: "bunx", args: ["shadcn@latest", "mcp"], lazy: true },
          { name: "magicui", command: "bunx", args: ["@magicuidesign/mcp@latest"], onDemand: true },
        ],
      }),
      "utf8",
    );

    const parsed = normalizeAcpMcpServers(
      JSON.parse(await fsp.readFile(path.join(dir, "mcp.json"), "utf8")),
    );
    expect(parsed.servers.map((s) => s.name)).toEqual(["beui"]);
    expect(parsed.lazyServers.map((s) => s.name)).toEqual(["shadcn", "magicui"]);

    let clock = 1_000_000;
    let connectCalls = 0;
    let closeCalls = 0;
    const manager = new LazyMcpManager({
      resourcesDir: () => dir,
      idleTtlMs: 60_000,
      sweepIntervalMs: 0,
      now: () => clock,
      connectFactory: async (entry): Promise<LazyMcpConnectionHandle> => {
        connectCalls += 1;
        return {
          listTools: async () => [
            { name: `${entry.name}_search`, description: "Search components", inputSchema: { type: "object" } },
          ],
          callTool: async (tool, args) => ({
            content: [{ type: "text", text: `${entry.name}:${tool}:${JSON.stringify(args)}` }],
          }),
          close: async () => {
            closeCalls += 1;
          },
        };
      },
    });

    try {
      // 1. Listing servers spawns 0 processes.
      const before = await manager.listServers();
      expect(before.map((s) => [s.name, s.status])).toEqual([
        ["shadcn", "idle"],
        ["magicui", "idle"],
      ]);
      expect(connectCalls).toBe(0);

      // 2. Concurrent inspect + call share ONE singleton connection.
      const [inspected, called] = await Promise.all([
        manager.inspectServer("shadcn"),
        manager.callTool("shadcn", "shadcn_search", { q: "button" }),
      ]);
      expect(connectCalls).toBe(1);
      expect(inspected.tools.map((t) => t.name)).toEqual(["shadcn_search"]);
      expect(called.content[0]).toEqual({
        type: "text",
        text: 'shadcn:shadcn_search:{"q":"button"}',
      });

      // 3. Advancing past idle TTL reaps shadcn while magicui was never even started.
      clock += 65_000;
      const reaped = await manager.reapIdle(clock);
      expect(reaped).toEqual(["shadcn"]);
      expect(closeCalls).toBe(1);

      const after = await manager.listServers();
      expect(after.find((s) => s.name === "shadcn")?.status).toBe("idle");
    } finally {
      await manager.disposeAll();
    }
  });
});
