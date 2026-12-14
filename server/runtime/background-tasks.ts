import type {
  BackgroundTaskItem,
  BackgroundTasksState,
} from "../../shared/durable-types";

export type BackgroundTasksListener = (
  conversationId: number,
  state: BackgroundTasksState,
) => void;

const MAX_COMPLETED_TASKS_PER_CONVERSATION = 20;
const MAX_PREVIEW_CHARS = 320;
const MAX_WAKEUP_OUTPUT_CHARS = 3000;

export function truncateTaskPreview(raw: string | null | undefined, maxChars = MAX_PREVIEW_CHARS): string | null {
  if (!raw) return null;
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (!normalized) return null;
  if (normalized.length <= maxChars) return normalized;
  return `…${normalized.slice(normalized.length - maxChars)}`;
}

export function formatTerminalTitle(command: string, args: readonly string[]): string {
  const full = [command, ...args].filter(Boolean).join(" ").trim();
  if (!full) return "后台命令";
  return full.length > 72 ? `${full.slice(0, 69)}…` : full;
}

export function buildBackgroundWakeupPrompt(
  task: BackgroundTaskItem,
  fullOutput?: string | null,
): { text: string; displayText: string } {
  const outcomeLabel =
    task.status === "completed"
      ? task.exitCode !== null
        ? `exit ${task.exitCode}`
        : "已完成"
      : task.status === "failed"
      ? task.exitCode !== null
        ? `失败 (exit ${task.exitCode})`
        : task.signal
        ? `异常终止 (${task.signal})`
        : "失败"
      : "已取消";

  const displayText = `[后台任务完成] ${task.title} (${outcomeLabel})`;
  const bodyLines = [
    `[后台任务自动回报]`,
    `任务类型: ${task.kind === "terminal" ? "后台命令" : "后台子智能体"}`,
    `任务名称: ${task.title}`,
    `状态: ${outcomeLabel}`,
  ];
  if (task.command) {
    bodyLines.push(`命令: ${task.command}`);
  }
  if (task.summary) {
    bodyLines.push(`摘要: ${task.summary}`);
  }
  const outputText = (fullOutput ?? task.preview ?? "").replace(/\r\n/g, "\n").trim();
  if (outputText) {
    const tail =
      outputText.length > MAX_WAKEUP_OUTPUT_CHARS
        ? `…(前略 ${outputText.length - MAX_WAKEUP_OUTPUT_CHARS} 字符)\n${outputText.slice(outputText.length - MAX_WAKEUP_OUTPUT_CHARS)}`
        : outputText;
    bodyLines.push(`输出摘录:\n\`\`\`\n${tail}\n\`\`\``);
  }
  bodyLines.push("请基于上述后台任务结果继续后续步骤，或向用户简洁汇报结果。");
  return {
    text: bodyLines.join("\n"),
    displayText,
  };
}

/**
 * In-memory reactive registry for per-conversation background tasks
 * (host-managed ACP terminals, out-of-turn subagents, and live idle-buffer streams).
 */
export class BackgroundTaskRegistry {
  private readonly byConv = new Map<number, Map<string, BackgroundTaskItem>>();
  private readonly listeners = new Set<BackgroundTasksListener>();

  onChange(listener: BackgroundTasksListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getState(conversationId: number): BackgroundTasksState {
    const map = this.byConv.get(conversationId);
    if (!map || map.size === 0) return { items: [] };
    const items = [...map.values()].sort((a, b) => {
      const aRunning = a.status === "running" ? 0 : 1;
      const bRunning = b.status === "running" ? 0 : 1;
      if (aRunning !== bRunning) return aRunning - bRunning;
      if (aRunning === 0) return a.startedAt - b.startedAt;
      return (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt);
    });
    return { items };
  }

  get(conversationId: number, taskId: string): BackgroundTaskItem | null {
    return this.byConv.get(conversationId)?.get(taskId) ?? null;
  }

  upsert(conversationId: number, item: BackgroundTaskItem): BackgroundTaskItem {
    let map = this.byConv.get(conversationId);
    if (!map) {
      map = new Map();
      this.byConv.set(conversationId, map);
    }
    const copy: BackgroundTaskItem = { ...item };
    map.set(copy.id, copy);
    this.trimCompleted(map);
    this.emit(conversationId);
    return copy;
  }

  update(
    conversationId: number,
    taskId: string,
    updater: (prev: BackgroundTaskItem) => BackgroundTaskItem,
  ): BackgroundTaskItem | null {
    const map = this.byConv.get(conversationId);
    const prev = map?.get(taskId);
    if (!map || !prev) return null;
    const next = { ...updater(prev) };
    map.set(taskId, next);
    this.trimCompleted(map);
    this.emit(conversationId);
    return next;
  }

  remove(conversationId: number, taskId: string): boolean {
    const map = this.byConv.get(conversationId);
    if (!map) return false;
    if (taskId === "*") {
      let removed = false;
      for (const [id, item] of map) {
        if (item.status !== "running") {
          map.delete(id);
          removed = true;
        }
      }
      if (map.size === 0) this.byConv.delete(conversationId);
      if (removed) this.emit(conversationId);
      return removed;
    }
    const existed = map.delete(taskId);
    if (existed) {
      if (map.size === 0) this.byConv.delete(conversationId);
      this.emit(conversationId);
    }
    return existed;
  }

  clearConversation(conversationId: number): void {
    if (!this.byConv.delete(conversationId)) return;
    this.emit(conversationId);
  }

  clearAll(): void {
    const ids = [...this.byConv.keys()];
    this.byConv.clear();
    for (const id of ids) {
      this.emit(id);
    }
  }

  private trimCompleted(map: Map<string, BackgroundTaskItem>): void {
    const completed = [...map.values()]
      .filter((item) => item.status !== "running")
      .sort((a, b) => (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt));
    if (completed.length <= MAX_COMPLETED_TASKS_PER_CONVERSATION) return;
    for (const stale of completed.slice(MAX_COMPLETED_TASKS_PER_CONVERSATION)) {
      map.delete(stale.id);
    }
  }

  private emit(conversationId: number): void {
    const snapshot = this.getState(conversationId);
    for (const listener of this.listeners) {
      try {
        listener(conversationId, snapshot);
      } catch (err) {
        console.warn("[BackgroundTaskRegistry] Listener error:", err);
      }
    }
  }
}
