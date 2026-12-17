/**
 * Orphan-prevention and bounded-shutdown helpers for `desktop/host.ts`.
 *
 * When the Electron main process crashes, receives SIGKILL, or exits during a
 * desktop update, its `ELECTRON_RUN_AS_NODE` gateway child (`host.cjs`) must
 * never survive as an orphan holding port 25005 and blocking future launches.
 */

export interface ParentWatchdogOptions {
  /** Expected parent PID (usually from `AUTUMNFLOW_HOST_PARENT_PID`). */
  parentPid?: number | null;
  /** Poll interval in milliseconds for parent liveness checks. Default: 3000. */
  pollIntervalMs?: number;
  /** Override parent liveness probe (for tests). */
  isParentAlive?: (pid: number) => boolean;
  /** Override current ppid reader (for tests). */
  readPpid?: () => number;
  /** Callback invoked at most once when the parent disappears. */
  onParentGone: (reason: string) => void;
}

export function defaultIsParentAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? (err as { code?: unknown }).code : undefined;
    // EPERM means the process exists under another user/privilege boundary; ESRCH means gone.
    return code === "EPERM";
  }
}

export function parseParentPidEnv(raw: string | undefined): number | null {
  if (!raw) return null;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isInteger(parsed) && parsed > 1 ? parsed : null;
}

/**
 * Watches both the Node IPC channel (`process.on("disconnect")`) and parent PID
 * liveness so `host.cjs` shuts down automatically if Electron main dies abruptly.
 */
export function installParentExitWatchdog(options: ParentWatchdogOptions): () => void {
  let triggered = false;
  let disposed = false;
  const trigger = (reason: string) => {
    if (triggered || disposed) return;
    triggered = true;
    dispose();
    options.onParentGone(reason);
  };

  const onDisconnect = () => trigger("parent IPC disconnected");
  process.once("disconnect", onDisconnect);

  const parentPid = options.parentPid ?? null;
  const isAlive = options.isParentAlive ?? defaultIsParentAlive;
  const readPpid = options.readPpid ?? (() => process.ppid);
  const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 3000);

  let timer: ReturnType<typeof setInterval> | null = null;
  if (parentPid !== null && parentPid > 1) {
    const check = () => {
      if (triggered || disposed) return;
      // On POSIX, when the parent dies the child is reparented to init/systemd (ppid changes).
      if (process.platform !== "win32") {
        const currentPpid = readPpid();
        if (Number.isInteger(currentPpid) && currentPpid > 0 && currentPpid !== parentPid) {
          trigger(`parent reparented (${parentPid} -> ${currentPpid})`);
          return;
        }
      }
      if (!isAlive(parentPid)) {
        trigger(`parent process ${parentPid} exited`);
      }
    };
    timer = setInterval(check, pollIntervalMs);
    timer.unref?.();
    // Run one immediate check in case the parent died before the watchdog installed.
    check();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    process.removeListener("disconnect", onDisconnect);
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }

  return dispose;
}

export interface BoundedShutdownOptions {
  /** Graceful cleanup work (closing listeners and bridges). */
  cleanup: (reason: string) => Promise<void>;
  /** Hard ceiling in ms before forcing exit even if cleanup hangs. Default: 4000. */
  forceExitMs?: number;
  /** Short delay after cleanup before normal exit so IPC ack flushes. Default: 30. */
  ackFlushMs?: number;
  /** Process exit implementation (override in tests). */
  exit?: (code: number) => void;
}

/**
 * Wraps host shutdown so it is idempotent and guaranteed to terminate even if
 * a child bridge hangs indefinitely.
 */
export function createBoundedShutdown(
  options: BoundedShutdownOptions,
): (reason?: string) => Promise<void> {
  const forceExitMs = Math.max(50, options.forceExitMs ?? 4000);
  const ackFlushMs = Math.max(0, options.ackFlushMs ?? 30);
  const exit = options.exit ?? ((code: number) => process.exit(code));
  let inflight: Promise<void> | null = null;

  return (reason = "shutdown") => {
    if (inflight) return inflight;
    inflight = (async () => {
      let exited = false;
      const doExit = (code: number) => {
        if (exited) return;
        exited = true;
        exit(code);
      };

      const hardTimer = setTimeout(() => {
        console.warn(`[Host] shutdown exceeded ${forceExitMs}ms (${reason}); forcing exit`);
        doExit(0);
      }, forceExitMs);
      hardTimer.unref?.();

      try {
        await options.cleanup(reason);
      } finally {
        clearTimeout(hardTimer);
        if (!exited) {
          const flushTimer = setTimeout(() => doExit(0), ackFlushMs);
          flushTimer.unref?.();
        }
      }
    })();
    return inflight;
  };
}
