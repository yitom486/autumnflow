/**
 * Singleton backend core composition root for AutumnFlow:
 * - `AutumnFlowDurableKernel` (SQLite WAL source of truth)
 * - `RuntimeManager` (all `AcpClientEngine` runtimes, dialects, interactions, inbox drain)
 * - `StudioChordHost` (Chord remote facets synced over `/api/chord`)
 */
import {
  AutumnFlowDurableKernel,
  type OpenDurableKernelOptions,
  type RestartRecoveryReport,
} from "./durable";
import {
  CLIENT_GENERATIVE_UI_HINT,
  RuntimeManager,
  type ResumePersistedWorkReport,
} from "./runtime";
import { ensureStudioResources } from "./universal/studio-agent-resources";
import { StudioChordHost } from "./chord";
import { getObservability } from "./observability";

export interface StartStudioCoreOptions extends OpenDurableKernelOptions {
  /** Automatically drain persisted non-interrupted `InboxDoc` items on boot (default: true). */
  autoDrainInbox?: boolean;
  /** Automatically resume turns interrupted by restart (default: `AUTUMNFLOW_AUTO_RESUME_INTERRUPTED=1`). */
  autoResumeInterrupted?: boolean;
}

export interface StudioCore {
  readonly kernel: AutumnFlowDurableKernel;
  readonly runtimeManager: RuntimeManager;
  readonly chordHost: StudioChordHost;
  readonly recovery: RestartRecoveryReport;
  readonly resumePromise: Promise<ResumePersistedWorkReport>;
}

let activeCore: StudioCore | null = null;
let startPromise: Promise<StudioCore> | null = null;

/**
 * Boot (or return the already-booted) AutumnFlow Durable + Runtime + Chord core.
 */
export async function startStudioCore(
  options?: StartStudioCoreOptions,
): Promise<StudioCore> {
  if (activeCore) return activeCore;
  if (startPromise) return startPromise;

  startPromise = (async () => {
    const kernel = await AutumnFlowDurableKernel.open(options);
    try {
      const observability = getObservability();
      await observability.ensureInit();
      const recovery = await observability.runSpan(
        "autumnflow.recovery",
        { "autumnflow.recovery.phase": "restart" },
        () => kernel.recoverAfterRestart(),
      );
      const orphanRepair = await kernel.repairOrphanConversations();
      if (
        orphanRepair.adoptedConversations.length > 0 ||
        orphanRepair.prunedConversations.length > 0
      ) {
        console.log(
          `[StudioCore] Repaired ${orphanRepair.adoptedConversations.length} unfiled conversation(s), pruned ${orphanRepair.prunedConversations.length} empty placeholder(s).`,
        );
      }
      if (
        recovery.recoveredConversations.length > 0 ||
        recovery.recoveredBackgroundTaskConversations.length > 0
      ) {
        observability.recordRecovery("restart");
      }
      if (
        recovery.recoveredConversations.length > 0 ||
        recovery.recoveredBackgroundTaskConversations.length > 0 ||
        recovery.preservedPermissionConversations.length > 0 ||
        recovery.preservedInboxItems > 0
      ) {
        console.log(
          `[StudioCore] Restart recovery: settled ${recovery.recoveredConversations.length} interrupted turn(s), reconciled ${recovery.recoveredBackgroundTaskConversations.length} conversation(s) with interrupted background task(s), preserved ${recovery.preservedPermissionConversations.length} conversation(s) with pending permission(s), preserved ${recovery.preservedInboxItems} queued inbox item(s).`,
        );
      }

      const defaultRules =
        process.env.ACP_DISABLE_UI_PROMPT_HINT === "1" ? "" : CLIENT_GENERATIVE_UI_HINT;
      await ensureStudioResources(defaultRules).catch((err) => {
        console.warn("[StudioCore] Failed to initialize studio resources:", err);
      });

      const runtimeManager = new RuntimeManager(kernel);
      await runtimeManager.init();

      const chordHost = await StudioChordHost.start({ kernel, runtimeManager });
      const resumePromise = runtimeManager
        .resumePersistedWork({
          recoveredConversations: recovery.recoveredConversations,
          recoveredBackgroundTaskConversations: recovery.recoveredBackgroundTaskConversations,
          autoDrainInbox: options?.autoDrainInbox ?? true,
          autoResumeInterrupted: options?.autoResumeInterrupted,
        })
        .then((resumed) => {
          if (
            resumed.drainedConversations.length > 0 ||
            resumed.resumedConversations.length > 0 ||
            resumed.deferredInboxConversations.length > 0 ||
            resumed.circuitBrokenConversations.length > 0
          ) {
            console.log(
              `[StudioCore] Durable boot resume: drained=${resumed.drainedConversations.length}, autoResumed=${resumed.resumedConversations.length}, deferredInbox=${resumed.deferredInboxConversations.length}, circuitBroken=${resumed.circuitBrokenConversations.length}.`,
            );
          }
          return resumed;
        })
        .catch((err) => {
          console.warn("[StudioCore] Durable boot resume failed:", err);
          return {
            drainedConversations: [],
            resumedConversations: [],
            deferredInboxConversations: [],
            circuitBrokenConversations: [],
          };
        });

      const core: StudioCore = { kernel, runtimeManager, chordHost, recovery, resumePromise };
      activeCore = core;
      return core;
    } catch (err) {
      await kernel.close().catch(() => {});
      throw err;
    } finally {
      startPromise = null;
    }
  })();

  return startPromise;
}

export function getStudioCoreOrNull(): StudioCore | null {
  return activeCore;
}

export function getStudioCore(): StudioCore {
  if (!activeCore) {
    throw new Error("StudioCore has not been started yet; call startStudioCore() first.");
  }
  return activeCore;
}

export async function shutdownStudioCore(): Promise<void> {
  const core = activeCore;
  activeCore = null;
  if (!core) return;

  await core.chordHost.close().catch((err) => {
    console.warn("[StudioCore] Chord host close failed:", err);
  });
  await core.runtimeManager.shutdown().catch((err) => {
    console.warn("[StudioCore] RuntimeManager shutdown failed:", err);
  });
  await core.kernel.close().catch((err) => {
    console.warn("[StudioCore] Durable kernel close failed:", err);
  });
}
