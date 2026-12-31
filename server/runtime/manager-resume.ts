import type { DurablePromptBlock, TurnEntryData } from "../../shared/durable-types";
import type { AutumnFlowDurableKernel, BeginTurnInput } from "../durable";
import {
  BackgroundTaskRegistry,
  buildInterruptedBackgroundResumePrompt,
} from "./background-tasks";
import {
  buildAutoResumePrompt,
  countConsecutiveInterruptedAutoResumes,
  type ResumePersistedWorkOptions,
  type ResumePersistedWorkReport,
} from "./replay-fold";

export const SHUTDOWN_INTERRUPTED_MESSAGE =
  "后台守护进程重启，本轮任务已中断；已保留重启前的全部进度，进程恢复后将自动接续或可点击「继续执行」。";

const DEFAULT_MAX_AUTO_RESUME_ATTEMPTS = 2;
const DEFAULT_MAX_INTERRUPTED_AGE_MS = 30 * 60 * 1000;

function parseAutoResumeEnabled(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  const raw = process.env.AUTUMNFLOW_AUTO_RESUME_INTERRUPTED;
  if (raw === undefined || raw.trim() === "") return true;
  const norm = raw.trim().toLowerCase();
  return norm !== "0" && norm !== "false" && norm !== "off" && norm !== "no";
}

function parseMaxAutoResumeAttempts(explicit?: number): number {
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit >= 0) {
    return Math.floor(explicit);
  }
  const raw = process.env.AUTUMNFLOW_MAX_AUTO_RESUMES;
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_MAX_AUTO_RESUME_ATTEMPTS;
}

export interface ResumePersistedWorkHost {
  readonly kernel: AutumnFlowDurableKernel;
  readonly backgroundTasks: BackgroundTaskRegistry;
  isDraining(): boolean;
  hasActiveTurn(conversationId: number): boolean;
  hasRuntime(agentId: string): boolean;
  launchTurn(
    conversationId: number,
    agentId: string,
    turnId: string,
    input: { text: string; blocks: DurablePromptBlock[] },
  ): void;
}

/**
 * Resume durable work persisted across a daemon restart:
 * - Non-interrupted conversations with queued `InboxDoc` items (e.g. queued
 *   during a `--drain` upgrade) automatically begin draining immediately.
 * - Conversations whose latest turn ended as `interrupted` never skip ahead
 *   to queued follow-ups out-of-order; if `autoResumeInterrupted` is enabled,
 *   a continuation turn starts first and subsequent inbox items drain after it.
 */
export async function resumePersistedWork(
  host: ResumePersistedWorkHost,
  options: ResumePersistedWorkOptions = {},
): Promise<ResumePersistedWorkReport> {
  const report: ResumePersistedWorkReport = {
    drainedConversations: [],
    resumedConversations: [],
    deferredInboxConversations: [],
    circuitBrokenConversations: [],
  };
  if (host.isDraining()) return report;

  const autoDrainInbox = options.autoDrainInbox ?? true;
  const autoResumeInterrupted = parseAutoResumeEnabled(options.autoResumeInterrupted);
  const maxAutoResumeAttempts = parseMaxAutoResumeAttempts(options.maxAutoResumeAttempts);
  const maxInterruptedAgeMs = options.maxInterruptedAgeMs ?? DEFAULT_MAX_INTERRUPTED_AGE_MS;
  const recoveredSet = new Set(options.recoveredConversations ?? []);
  const recoveredBgSet = new Set(options.recoveredBackgroundTaskConversations ?? []);
  const now = host.kernel.now();

  const catalog = await host.kernel.snapshotCatalog();
  if (!catalog) return report;

  for (const row of Object.values(catalog.byId)) {
    if (host.isDraining()) break;
    if (row.origin === "subagent") continue;
    const convId = row.conversationId;
    if (host.hasActiveTurn(convId)) continue;
    if (!host.hasRuntime(row.agentId)) continue;

    const inbox = await host.kernel.snapshotInbox(convId);
    // A crash between dispatch and acknowledgement has ambiguous delivery.
    // Keep the item visible and require an explicit decision before replay.
    if (inbox?.steeringId) await host.kernel.finishSteer(convId, inbox.steeringId, false);
    const nextQueued = inbox?.items[0] ?? null;

    // Never auto-resume or drain ahead of a persisted permission confirmation:
    // the permission waits for explicit user approval/rejection (up to 24h).
    const interactions = await host.kernel.snapshotInteractions(convId);
    if ((interactions?.permissions.length ?? 0) > 0) {
      if (nextQueued) report.deferredInboxConversations.push(convId);
      continue;
    }

    const bgItems = host.backgroundTasks.getState(convId).items;
    const interruptedBgTasks = bgItems.filter(
      (item) =>
        item.status === "interrupted" &&
        (item.kind === "terminal" || item.kind === "subagent" || Boolean(item.preview)),
    );
    const hasInterruptedBg = interruptedBgTasks.length > 0;

    let latestTurn: TurnEntryData | null = null;
    let latestTurnInterrupted = recoveredSet.has(convId);
    let recentEntries: Awaited<ReturnType<AutumnFlowDurableKernel["readEntriesWindow"]>>["entries"] =
      [];
    if (latestTurnInterrupted || hasInterruptedBg || nextQueued || autoResumeInterrupted) {
      const tail = await host.kernel.readEntriesWindow(convId, { limit: 12 });
      recentEntries = tail.entries;
      for (let i = tail.entries.length - 1; i >= 0; i -= 1) {
        const entry = tail.entries[i];
        if (entry.kind === "af.notice") continue;
        if (entry.kind === "af.turn") {
          latestTurn = entry.data;
          if (entry.data.status === "interrupted") {
            latestTurnInterrupted = true;
          }
        }
        break;
      }
    }

    if (latestTurnInterrupted) {
      const interruptedAt = latestTurn?.completedAt ?? latestTurn?.startedAt ?? row.updatedAt;
      const withinRecencyWindow =
        recoveredSet.has(convId) ||
        (Number.isFinite(interruptedAt) && now - interruptedAt <= maxInterruptedAgeMs);

      if (autoResumeInterrupted && withinRecencyWindow) {
        const consecutiveAutoResumes = countConsecutiveInterruptedAutoResumes(recentEntries);
        if (consecutiveAutoResumes >= maxAutoResumeAttempts) {
          console.warn(
            `[RuntimeManager] Auto-resume circuit breaker tripped for conv ${convId} after ${consecutiveAutoResumes} consecutive interrupted recoveries; awaiting manual resume.`,
          );
          report.circuitBrokenConversations.push(convId);
          if (nextQueued) report.deferredInboxConversations.push(convId);
          continue;
        }

        let resumePrompt = latestTurn
          ? buildAutoResumePrompt(recentEntries, latestTurn)
          : "上一轮因后台进程异常中断，系统已在进程重启后自动恢复执行。请基于当前会话上下文继续完成剩余任务。";
        if (hasInterruptedBg) {
          resumePrompt = `${resumePrompt}\n\n${buildInterruptedBackgroundResumePrompt(interruptedBgTasks)}`;
          for (const task of interruptedBgTasks) {
            host.backgroundTasks.update(convId, task.id, (prev) => ({
              ...prev,
              notifyOnExit: false,
              summary: "因重启中断，已随主轮次自动唤醒续跑",
              updatedAt: now,
            }));
          }
        }
        try {
          const prompt: BeginTurnInput = {
            requestId: `auto-resume-${convId}-${latestTurn?.turnId ?? "latest"}`,
            text: resumePrompt,
            displayText: "继续执行（崩溃重启后自动恢复）",
            blocks: [{ type: "text", text: resumePrompt }],
          };
          const turn = await host.kernel.beginTurn(convId, prompt);
          if (!turn.duplicate) {
            host.launchTurn(convId, row.agentId, turn.turnId, prompt);
            report.resumedConversations.push(convId);
          }
        } catch (err) {
          console.warn(`[RuntimeManager] Auto-resume failed for conv ${convId}:`, err);
        }
      } else if (nextQueued) {
        report.deferredInboxConversations.push(convId);
      }
      continue;
    }

    if (hasInterruptedBg) {
      const latestBgInterruptedAt = Math.max(
        ...interruptedBgTasks.map((t) => t.completedAt ?? t.updatedAt ?? t.startedAt),
      );
      const withinRecencyWindow =
        recoveredBgSet.has(convId) ||
        (Number.isFinite(latestBgInterruptedAt) &&
          now - latestBgInterruptedAt <= maxInterruptedAgeMs);

      if (autoResumeInterrupted && withinRecencyWindow) {
        const consecutiveAutoResumes = countConsecutiveInterruptedAutoResumes(recentEntries);
        if (consecutiveAutoResumes >= maxAutoResumeAttempts) {
          console.warn(
            `[RuntimeManager] Background auto-resume circuit breaker tripped for conv ${convId} after ${consecutiveAutoResumes} consecutive interrupted recoveries; awaiting manual resume.`,
          );
          report.circuitBrokenConversations.push(convId);
          if (nextQueued) report.deferredInboxConversations.push(convId);
          continue;
        }

        let originalGoal = "";
        for (let i = recentEntries.length - 1; i >= 0; i -= 1) {
          const entry = recentEntries[i];
          if (entry.kind === "af.user" && !entry.data.requestId?.startsWith("auto-resume-")) {
            originalGoal = entry.data.text.trim();
            break;
          }
        }
        const resumeKey = interruptedBgTasks
          .map((t) => `${t.id}@${t.completedAt ?? t.updatedAt}`)
          .sort()
          .join(",");
        const resumePrompt = buildInterruptedBackgroundResumePrompt(
          interruptedBgTasks,
          originalGoal,
        );
        try {
          const prompt: BeginTurnInput = {
            requestId: `auto-resume-bg-${convId}-${resumeKey}`,
            text: resumePrompt,
            displayText: "继续执行（后台任务崩溃中断后自动恢复）",
            blocks: [{ type: "text", text: resumePrompt }],
          };
          const turn = await host.kernel.beginTurn(convId, prompt);
          if (!turn.duplicate) {
            for (const task of interruptedBgTasks) {
              host.backgroundTasks.update(convId, task.id, (prev) => ({
                ...prev,
                notifyOnExit: false,
                summary: "因重启中断，已自动唤醒续跑",
                updatedAt: now,
              }));
            }
            host.launchTurn(convId, row.agentId, turn.turnId, prompt);
            report.resumedConversations.push(convId);
            continue;
          }
        } catch (err) {
          console.warn(
            `[RuntimeManager] Background task auto-resume failed for conv ${convId}:`,
            err,
          );
          continue;
        }
      }
    }

    if (autoDrainInbox && nextQueued) {
      try {
        const nextTurn = await host.kernel.beginNextQueuedTurn(convId, () => !host.isDraining());
        if (nextTurn) {
          host.launchTurn(convId, row.agentId, nextTurn.turn.turnId, nextTurn.prompt);
          report.drainedConversations.push(convId);
        }
      } catch (err) {
        console.warn(`[RuntimeManager] Boot inbox drain failed for conv ${convId}:`, err);
      }
    }
  }

  return report;
}
