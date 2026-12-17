// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createBoundedShutdown,
  installParentExitWatchdog,
  parseParentPidEnv,
} from "../../desktop/host-lifecycle";

afterEach(() => {
  vi.useRealTimers();
});

describe("desktop host orphan-prevention lifecycle", () => {
  it("parses valid parent PIDs and rejects invalid or init values", () => {
    expect(parseParentPidEnv(undefined)).toBeNull();
    expect(parseParentPidEnv("")).toBeNull();
    expect(parseParentPidEnv("1")).toBeNull();
    expect(parseParentPidEnv("0")).toBeNull();
    expect(parseParentPidEnv("not-a-pid")).toBeNull();
    expect(parseParentPidEnv("42190")).toBe(42190);
  });

  it("triggers shutdown exactly once when parent IPC disconnects", () => {
    const reasons: string[] = [];
    const dispose = installParentExitWatchdog({
      parentPid: null,
      onParentGone: (reason) => reasons.push(reason),
    });
    try {
      process.emit("disconnect" as never);
      process.emit("disconnect" as never);
      expect(reasons).toEqual(["parent IPC disconnected"]);
    } finally {
      dispose();
    }
  });

  it("triggers shutdown when parent process disappears during polling", () => {
    vi.useFakeTimers();
    let alive = true;
    const reasons: string[] = [];
    const dispose = installParentExitWatchdog({
      parentPid: 99999,
      pollIntervalMs: 100,
      isParentAlive: () => alive,
      readPpid: () => 99999,
      onParentGone: (reason) => reasons.push(reason),
    });
    try {
      expect(reasons).toEqual([]);
      vi.advanceTimersByTime(250);
      expect(reasons).toEqual([]);

      alive = false;
      vi.advanceTimersByTime(120);
      expect(reasons).toEqual(["parent process 99999 exited"]);

      vi.advanceTimersByTime(500);
      expect(reasons).toHaveLength(1);
    } finally {
      dispose();
    }
  });

  it("triggers immediately on POSIX when child has already been reparented", () => {
    if (process.platform === "win32") return;
    const reasons: string[] = [];
    const dispose = installParentExitWatchdog({
      parentPid: 88888,
      pollIntervalMs: 500,
      isParentAlive: () => true,
      readPpid: () => 1944,
      onParentGone: (reason) => reasons.push(reason),
    });
    try {
      expect(reasons).toEqual(["parent reparented (88888 -> 1944)"]);
    } finally {
      dispose();
    }
  });

  it("forces exit on bounded shutdown if bridge cleanup hangs, and stays idempotent", async () => {
    vi.useFakeTimers();
    const exits: number[] = [];
    let cleanupCalls = 0;

    const shutdown = createBoundedShutdown({
      forceExitMs: 200,
      ackFlushMs: 10,
      exit: (code) => exits.push(code),
      cleanup: () => {
        cleanupCalls += 1;
        return new Promise<void>(() => {
          // Intentionally never resolves (simulating a hung child bridge).
        });
      },
    });

    void shutdown("parent IPC disconnected");
    void shutdown("SIGTERM");
    expect(cleanupCalls).toBe(1);
    expect(exits).toEqual([]);

    vi.advanceTimersByTime(210);
    expect(exits).toEqual([0]);
  });

  it("flushes ack and exits cleanly when cleanup completes before deadline", async () => {
    vi.useFakeTimers();
    const exits: number[] = [];

    const shutdown = createBoundedShutdown({
      forceExitMs: 2000,
      ackFlushMs: 30,
      exit: (code) => exits.push(code),
      cleanup: async () => {},
    });

    await shutdown("parent request");
    expect(exits).toEqual([]);
    vi.advanceTimersByTime(35);
    expect(exits).toEqual([0]);
  });
});
