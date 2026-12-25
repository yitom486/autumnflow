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
} from "../../server/universal/resource-limits";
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
    // 12-core / 14 GiB host -> caps at 4 jobs to protect desktop from swap thrashing.
    expect(computeSafeCargoBuildJobs(12, 14 * gib)).toBe(4);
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
    expect(injected.CARGO_BUILD_JOBS).toBe("4");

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
});
