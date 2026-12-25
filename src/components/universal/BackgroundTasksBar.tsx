import React, { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  Bell,
  BellOff,
  Bot,
  CheckCircle2,
  ChevronDown,
  Loader2,
  Radio,
  RefreshCw,
  ScrollText,
  Send,
  Square,
  Terminal,
  X,
} from "lucide-react";
import { AgentDisclosure } from "@/components/agents/agent-disclosure";
import { cn } from "@/lib/utils";
import type { BackgroundTaskItem } from "../../../shared/durable-types";

export interface BackgroundTasksBarProps {
  tasks: readonly BackgroundTaskItem[];
  onToggleNotify: (taskId: string, notifyOnExit: boolean) => void | Promise<void>;
  onStopTask: (taskId: string) => void | Promise<void>;
  onDismissTask: (taskId: string) => void | Promise<void>;
  onSendResultToAgent: (task: BackgroundTaskItem) => void | Promise<void>;
  onInspectTerminal?: (
    terminalId: string,
  ) => Promise<{ output: string; truncated?: boolean } | null>;
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

function TaskKindIcon({ kind }: { kind: BackgroundTaskItem["kind"] }) {
  if (kind === "terminal") return <Terminal className="size-3.5 shrink-0 text-muted-foreground" />;
  if (kind === "subagent") return <Bot className="size-3.5 shrink-0 text-muted-foreground" />;
  return <Radio className="size-3.5 shrink-0 text-primary" />;
}

function TaskStatusIndicator({ status }: { status: BackgroundTaskItem["status"] }) {
  if (status === "running") {
    return <Loader2 className="size-3 shrink-0 animate-spin text-primary" />;
  }
  if (status === "completed") {
    return <CheckCircle2 className="size-3 shrink-0 text-success" />;
  }
  if (status === "failed") {
    return <AlertCircle className="size-3 shrink-0 text-destructive" />;
  }
  if (status === "interrupted") {
    return <AlertCircle className="size-3 shrink-0 text-warning" />;
  }
  return <Square className="size-2.5 shrink-0 text-muted-foreground" />;
}

export const BackgroundTasksBar: React.FC<BackgroundTasksBarProps> = ({
  tasks,
  onToggleNotify,
  onStopTask,
  onDismissTask,
  onSendResultToAgent,
  onInspectTerminal,
}) => {
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [expandedLogIds, setExpandedLogIds] = useState<Record<string, boolean>>({});
  const [terminalLogs, setTerminalLogs] = useState<
    Record<string, { output: string; loading: boolean; error: string | null }>
  >({});

  const runningTasks = useMemo(
    () => tasks.filter((item) => item.status === "running"),
    [tasks],
  );
  const interruptedCount = useMemo(
    () => tasks.filter((item) => item.status === "interrupted").length,
    [tasks],
  );
  const finishedCount = tasks.length - runningTasks.length;
  const hasRunning = runningTasks.length > 0;

  useEffect(() => {
    if (!hasRunning) return;
    const tick = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      setNow(Date.now());
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [hasRunning]);

  // Collapse automatically when all tasks disappear.
  useEffect(() => {
    if (tasks.length === 0 && expanded) {
      setExpanded(false);
    }
  }, [tasks.length, expanded]);

  if (tasks.length === 0) return null;

  const primaryTask = runningTasks[0] ?? tasks[0];
  const armedCount = runningTasks.filter((t) => t.notifyOnExit).length;

  const withBusy = async (taskId: string, fn: () => void | Promise<void>) => {
    setBusyIds((prev) => ({ ...prev, [taskId]: true }));
    try {
      await fn();
    } finally {
      setBusyIds((prev) => {
        const next = { ...prev };
        delete next[taskId];
        return next;
      });
    }
  };

  const fetchTerminalLog = async (taskId: string, terminalId: string) => {
    if (!onInspectTerminal) return;
    setTerminalLogs((prev) => ({
      ...prev,
      [taskId]: {
        output: prev[taskId]?.output ?? "",
        loading: true,
        error: null,
      },
    }));
    try {
      const res = await onInspectTerminal(terminalId);
      setTerminalLogs((prev) => ({
        ...prev,
        [taskId]: {
          output: res?.output ?? "",
          loading: false,
          error: null,
        },
      }));
    } catch (err) {
      setTerminalLogs((prev) => ({
        ...prev,
        [taskId]: {
          output: prev[taskId]?.output ?? "",
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        },
      }));
    }
  };

  const toggleTerminalLog = (task: BackgroundTaskItem) => {
    if (!task.terminalId) return;
    const willOpen = !expandedLogIds[task.id];
    setExpandedLogIds((prev) => ({ ...prev, [task.id]: willOpen }));
    if (willOpen) {
      void fetchTerminalLog(task.id, task.terminalId);
    }
  };

  return (
    <div
      data-testid="background-tasks-bar"
      className="w-full max-w-3xl xl:max-w-4xl 2xl:max-w-5xl mx-auto px-4 md:px-6 pb-1.5"
    >
      <div className="rounded-xl border border-border/70 bg-card/85 shadow-xs overflow-hidden">
        <div className="flex items-center gap-2 px-3 py-1.5 text-xs">
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            aria-expanded={expanded}
            className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md"
          >
            {hasRunning ? (
              <span className="relative flex size-2 shrink-0">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-primary/60 opacity-75" />
                <span className="relative inline-flex size-2 rounded-full bg-primary" />
              </span>
            ) : interruptedCount > 0 ? (
              <AlertCircle className="size-3.5 shrink-0 text-warning" />
            ) : (
              <CheckCircle2 className="size-3.5 shrink-0 text-success" />
            )}

            <span className="shrink-0 font-medium text-foreground tabular-nums">
              {hasRunning
                ? `${runningTasks.length} 个后台任务运行中`
                : interruptedCount > 0
                ? `${interruptedCount} 个后台任务因重启中断`
                : `${finishedCount} 个后台任务已完成`}
            </span>

            {armedCount > 0 && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                <Bell className="size-2.5" />
                <span>自动唤醒 {armedCount}</span>
              </span>
            )}

            {primaryTask && (
              <span className="min-w-0 flex-1 truncate text-muted-foreground">
                {primaryTask.title}
                {primaryTask.status === "running"
                  ? ` · ${formatDuration(now - primaryTask.startedAt)}`
                  : primaryTask.summary
                  ? ` · ${primaryTask.summary}`
                  : ""}
              </span>
            )}

            <ChevronDown
              className={cn(
                "size-3.5 shrink-0 text-muted-foreground transition-transform duration-200",
                expanded && "rotate-180",
              )}
            />
          </button>

          {!hasRunning && finishedCount > 0 && (
            <button
              type="button"
              onClick={() => void onDismissTask("*")}
              className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              清空
            </button>
          )}
        </div>

        <AgentDisclosure open={expanded}>
          <div className="border-t border-border/60 bg-muted/25 divide-y divide-border/50 max-h-64 overflow-y-auto">
            {tasks.map((task) => {
              const elapsedMs =
                task.status === "running"
                  ? now - task.startedAt
                  : (task.completedAt ?? task.updatedAt) - task.startedAt;
              const isBusy = Boolean(busyIds[task.id]);
              const logOpen = Boolean(expandedLogIds[task.id]);
              const logState = terminalLogs[task.id];
              const canArmWakeup =
                task.status === "running" && task.kind !== "background_stream";

              return (
                <div
                  key={task.id}
                  data-testid={`background-task-${task.id}`}
                  className="px-3 py-2 text-xs space-y-1.5"
                >
                  <div className="flex items-center gap-2">
                    <TaskStatusIndicator status={task.status} />
                    <TaskKindIcon kind={task.kind} />
                    <span
                      className="min-w-0 flex-1 truncate font-medium text-foreground"
                      title={task.command ?? task.title}
                    >
                      {task.title}
                    </span>

                    <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                      {formatDuration(elapsedMs)}
                    </span>

                    {task.status === "interrupted" && (
                      <span className="shrink-0 rounded-full border border-warning/30 bg-warning/10 px-1.5 py-0.5 text-[10px] font-medium text-warning">
                        已中断
                      </span>
                    )}

                    {task.exitCode !== null && (
                      <span
                        className={cn(
                          "shrink-0 rounded-full border px-1.5 py-0.5 font-mono text-[10px]",
                          task.exitCode === 0
                            ? "border-success/30 bg-success/10 text-success"
                            : "border-destructive/30 bg-destructive/10 text-destructive",
                        )}
                      >
                        exit {task.exitCode}
                      </span>
                    )}

                    <div className="flex shrink-0 items-center gap-1">
                      {canArmWakeup && (
                        <button
                          type="button"
                          disabled={isBusy}
                          aria-pressed={task.notifyOnExit}
                          onClick={() =>
                            void withBusy(task.id, () =>
                              onToggleNotify(task.id, !task.notifyOnExit),
                            )
                          }
                          title={
                            task.notifyOnExit
                              ? "已开启：任务完成后自动汇报并唤醒当前会话"
                              : "开启后，任务完成时自动将结果发送给 Agent 继续处理"
                          }
                          className={cn(
                            "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] transition-colors cursor-pointer disabled:opacity-50",
                            task.notifyOnExit
                              ? "border-primary/40 bg-primary/10 text-primary hover:bg-primary/15"
                              : "border-border/70 bg-background/70 text-muted-foreground hover:bg-accent hover:text-foreground",
                          )}
                        >
                          {task.notifyOnExit ? (
                            <Bell className="size-3" />
                          ) : (
                            <BellOff className="size-3" />
                          )}
                          <span>{task.notifyOnExit ? "自动唤醒已开" : "完成后唤醒"}</span>
                        </button>
                      )}

                      {task.kind === "terminal" && task.terminalId && onInspectTerminal && (
                        <button
                          type="button"
                          onClick={() => toggleTerminalLog(task)}
                          title="查看后台命令输出"
                          className={cn(
                            "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] transition-colors cursor-pointer",
                            logOpen
                              ? "border-border bg-accent text-foreground"
                              : "border-border/70 bg-background/70 text-muted-foreground hover:bg-accent hover:text-foreground",
                          )}
                        >
                          <ScrollText className="size-3" />
                          <span>输出</span>
                        </button>
                      )}

                      {task.status === "running" && task.canStop && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            void withBusy(task.id, () => onStopTask(task.id))
                          }
                          title="终止该后台任务"
                          aria-label={`终止后台任务: ${task.title}`}
                          className="inline-flex items-center gap-1 rounded-md border border-destructive/30 bg-destructive/10 px-1.5 py-0.5 text-[11px] text-destructive transition-colors hover:bg-destructive/15 cursor-pointer disabled:opacity-50"
                        >
                          <Square className="size-2.5" />
                          <span>终止</span>
                        </button>
                      )}

                      {task.status !== "running" && task.kind !== "background_stream" && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            void withBusy(task.id, () => onSendResultToAgent(task))
                          }
                          title={
                            task.status === "interrupted"
                              ? "通知 Agent 检查并继续执行这个被中断的后台任务"
                              : "将该后台任务结果发送给 Agent 继续处理"
                          }
                          className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-background/70 px-1.5 py-0.5 text-[11px] text-foreground transition-colors hover:bg-accent cursor-pointer disabled:opacity-50"
                        >
                          <Send className="size-2.5" />
                          <span>{task.status === "interrupted" ? "继续执行" : "汇报给 Agent"}</span>
                        </button>
                      )}

                      {task.status !== "running" && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            void withBusy(task.id, () => onDismissTask(task.id))
                          }
                          title="移除该记录"
                          aria-label={`移除后台任务: ${task.title}`}
                          className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground cursor-pointer disabled:opacity-50"
                        >
                          <X className="size-3" />
                        </button>
                      )}
                    </div>
                  </div>

                  {(task.summary || task.preview) && (
                    <div className="pl-5 text-[11px] leading-4 text-muted-foreground">
                      {task.summary && <span className="mr-1.5 text-foreground/80">{task.summary}</span>}
                      {task.preview && (
                        <span className="font-mono break-all line-clamp-2">{task.preview}</span>
                      )}
                    </div>
                  )}

                  {logOpen && task.terminalId && (
                    <div className="ml-5 rounded-lg border border-border/70 bg-background/90 overflow-hidden">
                      <div className="flex items-center justify-between border-b border-border/60 px-2 py-1 text-[10px] text-muted-foreground">
                        <span className="font-mono truncate">
                          {task.command ?? task.terminalId}
                        </span>
                        <button
                          type="button"
                          disabled={logState?.loading}
                          onClick={() => void fetchTerminalLog(task.id, task.terminalId!)}
                          className="inline-flex items-center gap-1 rounded px-1 py-0.5 hover:bg-accent hover:text-foreground cursor-pointer disabled:opacity-50"
                        >
                          <RefreshCw
                            className={cn("size-2.5", logState?.loading && "animate-spin")}
                          />
                          <span>刷新</span>
                        </button>
                      </div>
                      <pre className="max-h-36 overflow-auto p-2 font-mono text-[11px] leading-4 text-foreground/90 whitespace-pre-wrap break-all">
                        {logState?.error
                          ? `读取输出失败：${logState.error}`
                          : logState?.output
                          ? logState.output
                          : logState?.loading
                          ? "正在读取输出…"
                          : "暂无输出"}
                      </pre>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </AgentDisclosure>
      </div>
    </div>
  );
};
