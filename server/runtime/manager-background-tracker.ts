import type { AcpSessionEvent } from "@yitom/acp-client";
import type {
  BackgroundTaskItem,
  BackgroundTasksState,
  BackgroundTaskStatus,
} from "../../shared/durable-types";
import type { AutumnFlowDurableKernel } from "../durable";
import {
  BackgroundTaskRegistry,
  buildBackgroundWakeupPrompt,
  formatTerminalTitle,
  truncateTaskPreview,
  type BackgroundTasksListener,
} from "./background-tasks";
import type { HostTerminalEvent } from "./host-fs";
import type { SendMessageInput } from "./replay-fold";

export interface BackgroundTaskTrackerHost {
  readonly kernel: AutumnFlowDurableKernel;
  isShuttingDown(): boolean;
  isDraining(): boolean;
  isDeleting(conversationId: number): boolean;
  hasActiveTurn(conversationId: number): boolean;
  resolveConversationIdForSession(agentId: string, sessionId: string | undefined): number | null;
  sendWakeupMessage(conversationId: number, input: SendMessageInput): Promise<unknown>;
}

/**
 * Coordinates durable persistence, terminal/subagent lifecycle tracking, and
 * optional auto-wakeup dispatch for conversation background tasks.
 */
export class BackgroundTaskTracker {
  readonly registry: BackgroundTaskRegistry;
  private readonly host: BackgroundTaskTrackerHost;
  private readonly saveChains = new Map<number, Promise<void>>();

  constructor(host: BackgroundTaskTrackerHost) {
    this.host = host;
    this.registry = new BackgroundTaskRegistry({
      onPersist: (conversationId, state, persistence) => {
        this.enqueuePersist(conversationId, state, persistence);
      },
    });
  }

  async hydratePersistedTasks(): Promise<void> {
    const catalog = await this.host.kernel.snapshotCatalog();
    if (!catalog) return;
    for (const row of Object.values(catalog.byId)) {
      const snap = await this.host.kernel.snapshotBackgroundTasks(row.conversationId);
      if (snap && snap.items.length > 0) {
        this.registry.hydrate(row.conversationId, snap.items);
      }
    }
  }

  private enqueuePersist(
    conversationId: number,
    state: BackgroundTasksState,
    persistence: "immediate" | "deferred",
  ): void {
    if (this.host.isShuttingDown() || this.host.isDeleting(conversationId)) return;
    const prev = this.saveChains.get(conversationId) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        if (this.host.isShuttingDown() || this.host.isDeleting(conversationId)) return;
        await this.host.kernel.saveBackgroundTasks(conversationId, state, persistence);
      })
      .catch((err) => {
        console.error(
          `[RuntimeManager] Failed to persist BackgroundTasksDoc for conv ${conversationId}:`,
          err,
        );
      })
      .finally(() => {
        if (this.saveChains.get(conversationId) === next) {
          this.saveChains.delete(conversationId);
        }
      });
    this.saveChains.set(conversationId, next);
  }

  /** Wait for all in-flight BackgroundTasksDoc SQLite writes to settle. */
  async flushWrites(): Promise<void> {
    await Promise.allSettled([...this.saveChains.values()]);
  }

  getState(conversationId: number): BackgroundTasksState {
    return this.registry.getState(conversationId);
  }

  onChange(listener: BackgroundTasksListener): () => void {
    return this.registry.onChange(listener);
  }

  setNotifyOnExit(conversationId: number, taskId: string, notifyOnExit: boolean): boolean {
    const updated = this.registry.update(conversationId, taskId, (prev) => ({
      ...prev,
      notifyOnExit: prev.status === "running" ? notifyOnExit : false,
      updatedAt: this.host.kernel.now(),
    }));
    return updated !== null;
  }

  dismiss(conversationId: number, taskId: string): boolean {
    if (taskId === "*") {
      return this.registry.remove(conversationId, "*");
    }
    const task = this.registry.get(conversationId, taskId);
    if (!task || task.status === "running") return false;
    return this.registry.remove(conversationId, taskId);
  }

  clearConversation(conversationId: number): void {
    this.registry.clearConversation(conversationId);
  }

  clearAll(): void {
    this.registry.clearAll();
  }

  cancelRunningForConversation(conversationId: number, fallbackSummary: string): void {
    const now = this.host.kernel.now();
    for (const task of this.registry.getState(conversationId).items) {
      if (task.status === "running") {
        this.registry.update(conversationId, task.id, (prev) => ({
          ...prev,
          status: "cancelled",
          updatedAt: now,
          completedAt: now,
          canStop: false,
          notifyOnExit: false,
          summary: prev.summary ?? fallbackSummary,
        }));
      }
    }
  }

  handleTerminalEvent(agentId: string, event: HostTerminalEvent): void {
    const convId = this.host.resolveConversationIdForSession(agentId, event.sessionId);
    if (convId === null) return;
    const taskId = `terminal:${event.terminalId}`;

    if (event.type === "started") {
      const fullCommand = [event.command, ...event.args].filter(Boolean).join(" ").trim();
      this.registry.upsert(convId, {
        id: taskId,
        kind: "terminal",
        title: formatTerminalTitle(event.command, event.args),
        command: fullCommand || null,
        status: "running",
        startedAt: event.startedAt,
        updatedAt: event.startedAt,
        completedAt: null,
        exitCode: null,
        signal: null,
        summary: null,
        preview: null,
        notifyOnExit: false,
        canStop: true,
        terminalId: event.terminalId,
        childConversationId: null,
      });
      return;
    }

    const existing = this.registry.get(convId, taskId);
    const isActiveTurn = this.host.hasActiveTurn(convId);
    if (isActiveTurn && !existing?.notifyOnExit) {
      this.registry.remove(convId, taskId);
      return;
    }

    const status: BackgroundTaskStatus = event.killedByUser
      ? "cancelled"
      : event.exitCode === 0
      ? "completed"
      : "failed";
    const shouldWakeup = Boolean(existing?.notifyOnExit && !event.killedByUser);
    const preview = truncateTaskPreview(event.output);
    const summary = event.killedByUser
      ? "已手动终止"
      : event.exitCode === 0
      ? "命令执行完成 (exit 0)"
      : event.exitCode !== null
      ? `命令退出码 ${event.exitCode}`
      : event.signal
      ? `收到信号 ${event.signal}`
      : "命令已退出";

    const updated =
      this.registry.update(convId, taskId, (prev) => ({
        ...prev,
        status,
        updatedAt: event.completedAt,
        completedAt: event.completedAt,
        exitCode: event.exitCode,
        signal: event.signal,
        summary,
        preview,
        canStop: false,
        notifyOnExit: false,
      })) ??
      this.registry.upsert(convId, {
        id: taskId,
        kind: "terminal",
        title: "后台命令",
        command: null,
        status,
        startedAt: event.completedAt,
        updatedAt: event.completedAt,
        completedAt: event.completedAt,
        exitCode: event.exitCode,
        signal: event.signal,
        summary,
        preview,
        notifyOnExit: false,
        canStop: false,
        terminalId: event.terminalId,
        childConversationId: null,
      });

    if (!isActiveTurn) {
      void this.host.kernel
        .appendSystem(convId, {
          text: `后台命令「${updated.title}」${summary}`,
          kind: "background_task",
        })
        .catch((err) => {
          console.error(
            `[RuntimeManager] Failed to persist background terminal completion for conv ${convId}:`,
            err,
          );
        });
    }

    if (shouldWakeup) {
      void this.triggerWakeup(convId, updated, event.output);
    }
  }

  trackSubagentUpdate(
    conversationId: number,
    event: Extract<AcpSessionEvent, { type: "subagent_update" }>,
    isActiveTurn: boolean,
  ): void {
    const taskId = `subagent:${event.agentId}`;
    const state = event.state || "";
    const terminal = /done|complete|finish|error|cancel|fail/i.test(state);
    const now = this.host.kernel.now();
    const existing = this.registry.get(conversationId, taskId);
    const label = event.label || existing?.title || event.agentId;

    if (!terminal) {
      this.registry.upsert(conversationId, {
        id: taskId,
        kind: "subagent",
        title: label,
        command: null,
        status: "running",
        startedAt: existing?.startedAt ?? now,
        updatedAt: now,
        completedAt: null,
        exitCode: null,
        signal: null,
        summary: event.summary ?? existing?.summary ?? (state || "运行中"),
        preview: truncateTaskPreview(event.summary ?? existing?.preview),
        notifyOnExit: existing?.notifyOnExit ?? false,
        canStop: false,
        terminalId: null,
        childConversationId: existing?.childConversationId ?? null,
      });
      return;
    }

    if (isActiveTurn && !existing?.notifyOnExit) {
      this.registry.remove(conversationId, taskId);
      return;
    }

    const status: BackgroundTaskStatus = /cancel/i.test(state)
      ? "cancelled"
      : /error|fail/i.test(state)
      ? "failed"
      : "completed";
    const shouldWakeup = Boolean(existing?.notifyOnExit && existing.status === "running");
    const updated = this.registry.upsert(conversationId, {
      id: taskId,
      kind: "subagent",
      title: label,
      command: null,
      status,
      startedAt: existing?.startedAt ?? now,
      updatedAt: now,
      completedAt: now,
      exitCode: null,
      signal: null,
      summary: event.summary ?? existing?.summary ?? (state || "已完成"),
      preview: truncateTaskPreview(event.summary ?? existing?.preview),
      notifyOnExit: false,
      canStop: false,
      terminalId: null,
      childConversationId: existing?.childConversationId ?? null,
    });
    if (shouldWakeup) {
      void this.triggerWakeup(conversationId, updated, event.summary ?? null);
    }
  }

  async triggerWakeup(
    conversationId: number,
    task: BackgroundTaskItem,
    fullOutput?: string | null,
  ): Promise<void> {
    if (this.host.isDraining() || this.host.isDeleting(conversationId)) return;
    const prompt = buildBackgroundWakeupPrompt(task, fullOutput);
    try {
      await this.host.sendWakeupMessage(conversationId, {
        requestId: `bg-wakeup-${task.id}-${task.completedAt ?? this.host.kernel.now()}`,
        text: prompt.text,
        displayText: prompt.displayText,
        delivery: "auto",
      });
    } catch (err) {
      console.error(
        `[RuntimeManager] Background wakeup failed for conv ${conversationId} task ${task.id}:`,
        err,
      );
      void this.host.kernel
        .appendSystem(conversationId, {
          text: `后台任务「${task.title}」自动唤醒会话失败：${err instanceof Error ? err.message : String(err)}`,
          kind: "background_task",
        })
        .catch(() => {});
    }
  }
}
