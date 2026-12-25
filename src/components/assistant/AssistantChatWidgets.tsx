/**
 * Self-contained chat thread sub-components extracted from `AssistantChatView`:
 * - `RetryNoticeBanner` (collapsible transient reconnect/retry banner)
 * - `ThinkingStateCapsule` + `ElapsedCapsuleTimer` (isolated 4Hz timer leaf)
 * - `UsagePanel` (per-turn context meter & cache breakdown)
 * - `AssistantWelcome` (new-session welcome screen + runtime selector)
 * - `SystemMessageView` (clustered system notices/compaction/rewind pills)
 */
import React from "react";
import { MessagePrimitive, useAuiState } from "@assistant-ui/react";
import {
  AlertTriangle,
  ChevronDown,
  CornerDownLeft,
  Info,
  Minimize2,
  RotateCcw,
  Wifi,
} from "lucide-react";
import { Loader } from "@/components/motion/loader";
import { ReasoningText } from "@/components/agents/loading-states/reasoning-text";
import { fmtElapsed } from "@/components/assistant/tool-widget-utils";
import type { Message } from "@/lib/message-types";
import type { AgentSummary } from "@/lib/universal-api";
import { cn } from "@/lib/utils";
import type { UsageState } from "@/stores/useStudioStore";
import type { DurableRetryNotice } from "../../../shared/durable-types";
import {
  useActivePendingElicitations,
  useActivePendingPermissions,
  useSessionDisclosure,
  useSystemCluster,
} from "./chat-view-store";

function formatRetryHeading(notice: DurableRetryNotice): string {
  if (notice.attempt != null && notice.maxAttempts != null && /reconnect/i.test(notice.message)) {
    return `正在重新连接 ${notice.attempt}/${notice.maxAttempts}`;
  }
  return notice.message;
}

/** 轮次内可折叠重连 / 重试状态条（不中断轮次、不向历史流插杂项胶囊，展开即见完整上游断线原因）。 */
export const RetryNoticeBanner: React.FC<{ notice: DurableRetryNotice; className?: string }> = React.memo(
  ({ notice, className }) => {
    const [open, setOpen] = React.useState(() => Boolean(notice.detail));
    const heading = formatRetryHeading(notice);
    const hasDetail = Boolean(notice.detail && notice.detail.trim().length > 0);
    return (
      <div
        data-slot="retry-notice"
        className={cn(
          "rounded-lg border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-foreground",
          className,
        )}
      >
        {hasDetail ? (
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            className="flex w-full items-center gap-2 text-left text-warning font-medium cursor-pointer select-none"
          >
            <Wifi className="w-3.5 h-3.5 shrink-0 animate-pulse" />
            <span className="truncate">{heading}</span>
            <ChevronDown
              className={cn(
                "w-3.5 h-3.5 shrink-0 text-warning/80 transition-transform duration-200",
                open && "rotate-180",
              )}
            />
          </button>
        ) : (
          <div className="flex items-center gap-2 text-warning font-medium select-none">
            <Wifi className="w-3.5 h-3.5 shrink-0 animate-pulse" />
            <span className="truncate">{heading}</span>
          </div>
        )}
        {hasDetail && open && (
          <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground font-mono break-words whitespace-pre-wrap">
            {notice.detail}
          </p>
        )}
      </div>
    );
  },
);

/** 智能体首 Token 到达前的思考/等待指示器 (beUI ReasoningText 驱动，平滑字符级梯级渐变与状态推进) */
const ElapsedCapsuleTimer: React.FC<{ startedAt?: number; paused: boolean }> = React.memo(({ startedAt, paused }) => {
  const [elapsed, setElapsed] = React.useState(() =>
    startedAt ? Math.max(0, Math.floor((Date.now() - startedAt) / 100) / 10) : 0,
  );

  React.useEffect(() => {
    if (paused) return;
    const start = startedAt || Date.now();
    const update = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      const next = Math.max(0, Math.floor((Date.now() - start) / 100) / 10);
      setElapsed((prev) => (prev === next ? prev : next));
    };
    update();
    const timer = setInterval(update, 250);
    document.addEventListener("visibilitychange", update);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [startedAt, paused]);

  return (
    <span className="tabular-nums font-mono text-[10px] text-muted-foreground ml-auto pl-1">
      ({elapsed.toFixed(1)}s)
    </span>
  );
});

export const ThinkingStateCapsule: React.FC<{ startedAt?: number; statusHint?: string }> = React.memo(
  ({ startedAt, statusHint }) => {
    const pendingPermissions = useActivePendingPermissions(true);
    const pendingElicitations = useActivePendingElicitations(true);
    const hasPendingPermission = pendingPermissions.length > 0;
    const hasPendingElicitation = pendingElicitations.length > 0;

    /**
     * 只显示后端真实事件给出的状态（onStateUpdate / onToolCall / onNotice / onActivity
     * 都会写入 statusHint）。不再轮播「正在规划执行策略 / 正在检索上下文」这类凭空
     * 捏造的阶段——用户看到的是智能体此刻实际在做的事，而不是一份固定的文案表。
     */
    const label = React.useMemo(() => {
      const hint = statusHint?.trim();
      if (!hint) return "正在思考";
      // ReasoningText 会自行补省略号，这里去掉已有的尾缀避免「……」叠加
      return hint.replace(/[…\.\s]+$/, "").slice(0, 48);
    }, [statusHint]);

    return (
      <div className="rounded-card border border-line bg-surface/90 px-3.5 py-1.5 shadow-card backdrop-blur-xs transition-all duration-300 w-fit max-w-md flex items-center gap-2.5 text-[12px] text-ink-2 font-medium select-none">
        {hasPendingPermission ? (
          <>
            <span className="size-2 rounded-full shrink-0 bg-warning animate-ping" />
            <span className="text-warning font-medium">等待用户确认授权…</span>
          </>
        ) : hasPendingElicitation ? (
          <>
            <span className="size-2 rounded-full shrink-0 bg-primary animate-ping" />
            <span className="text-primary font-medium">等待用户回应提问…</span>
          </>
        ) : (
          <ReasoningText
            variant="swap"
            text={label}
            shimmerDuration={2}
            indicator={
              <Loader variant="ascii-braille" size={13} className="text-primary font-bold shrink-0" />
            }
          />
        )}
        <ElapsedCapsuleTimer startedAt={startedAt} paused={hasPendingPermission || hasPendingElicitation} />
      </div>
    );
  },
);

/**
 * 上下文用量面板：窗口占用 % + 进度条常显，点击展开本轮运行时明细。
 * 缓存命中率只有 agent 真下发 cachedTokens 时才出现，绝不编造。
 */
export const UsagePanel: React.FC<{ msg: Message }> = ({ msg }) => {
  const [open, setOpen] = useSessionDisclosure(`${msg.id}:usage`);
  const u = msg.usage as UsageState;
  const pct = u.size > 0 ? Math.min(1, u.used / u.size) : 0;
  const remain = Math.max(0, u.size - u.used);
  const bar = pct < 0.7 ? "bg-success" : pct < 0.9 ? "bg-warning" : "bg-destructive";
  const turnMs =
    msg.startedAt != null && msg.completedAt != null ? msg.completedAt - msg.startedAt : null;
  const thoughtMs =
    msg.thoughtTiming?.startedAt != null && msg.thoughtTiming.completedAt != null
      ? msg.thoughtTiming.completedAt - msg.thoughtTiming.startedAt
      : null;
  const doneTools = (msg.toolCalls || []).filter((t) => t.startedAt != null && t.completedAt != null);
  const toolMs = doneTools.reduce((a, t) => a + (t.completedAt! - t.startedAt!), 0);
  // 缓存命中率的分母是「提示词总量 = 新增输入 + 缓存命中」。
  const cacheBase =
    u.promptTokens ??
    (u.inputTokens != null && u.cachedTokens != null
      ? u.used > 0 && u.inputTokens >= u.cachedTokens && u.inputTokens + u.cachedTokens > u.used
        ? u.inputTokens
        : u.inputTokens + u.cachedTokens + (u.cachedWriteTokens ?? 0)
      : (u.inputTokens ?? u.totalTokens ?? u.used));
  const cacheRate =
    u.cacheHitRate ??
    (u.cachedTokens != null && cacheBase > 0 ? Math.min(1, u.cachedTokens / cacheBase) : null);
  const row = "flex items-center justify-between gap-2";
  return (
    <div className="px-1">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 py-0.5 text-left font-mono text-[10.5px] text-muted-foreground/75 transition-colors hover:text-foreground cursor-pointer"
      >
        <span>
          {u.size > 0 ? `context ${u.used.toLocaleString()}/${u.size.toLocaleString()}` : "上下文占用：agent 未提供"}
        </span>
        {u.size > 0 && (
          <>
            <span className="h-1 w-12 shrink-0 overflow-hidden rounded-full bg-muted/80">
              <span
                className={cn("block h-full rounded-full transition-[width] duration-500", bar)}
                style={{ width: `${(pct * 100).toFixed(1)}%` }}
              />
            </span>
            <span className="tabular-nums">{(pct * 100).toFixed(1)}%</span>
          </>
        )}
        {u.cost ? (
          <span>
            · {u.costScope === "session" ? "会话累计费用" : "运行时费用"} ${u.cost.amount} {u.cost.currency}
          </span>
        ) : null}
        {cacheRate != null ? <span>· 缓存 {(cacheRate * 100).toFixed(1)}%</span> : null}
        <ChevronDown
          className={cn("size-3 ml-auto shrink-0 transition-transform duration-200", open && "rotate-180")}
        />
      </button>
      {open && (
        <div className="mt-1.5 grid grid-cols-2 gap-x-4 gap-y-1 rounded-lg border border-border/50 bg-muted/20 px-3 py-2 font-mono text-[10px] text-muted-foreground animate-fade-slide-in">
          <div className={row}><span>窗口总量</span><span className="tabular-nums">{u.size > 0 ? u.size.toLocaleString() : "agent 未提供"}</span></div>
          <div className={row}><span>剩余</span><span className="tabular-nums">{u.size > 0 ? remain.toLocaleString() : "agent 未提供"}</span></div>
          <div className={row}><span>本轮用时</span><span className="tabular-nums">{turnMs != null ? fmtElapsed(turnMs) : "—"}</span></div>
          <div className={row}><span>思考用时</span><span className="tabular-nums">{thoughtMs != null ? fmtElapsed(thoughtMs) : "—"}</span></div>
          <div className={row}>
            <span>工具调用</span>
            <span className="tabular-nums">{doneTools.length}/{(msg.toolCalls || []).length} · {fmtElapsed(toolMs)}</span>
          </div>
          {cacheRate != null ? (
            <div className={row}>
              <span>缓存命中</span>
              <span className="tabular-nums">{(cacheRate * 100).toFixed(1)}%（{u.cachedTokens!.toLocaleString()}/{cacheBase.toLocaleString()}）</span>
            </div>
          ) : (
            <div className={row}><span>缓存命中</span><span>agent 未提供</span></div>
          )}
          {u.inputTokens != null || u.outputTokens != null ? (
            <div className={cn(row, "col-span-2")}>
              <span>本轮消耗 (输入 / 输出)</span>
              <span className="tabular-nums">{(u.inputTokens ?? 0).toLocaleString()} / {(u.outputTokens ?? 0).toLocaleString()}</span>
            </div>
          ) : null}
          {u.totalTokens != null && (
            <div className={cn(row, "col-span-2")}><span>本轮累计 tokens（多次模型请求）</span><span>{u.totalTokens.toLocaleString()}</span></div>
          )}
          {u.thoughtTokens != null && (
            <div className={row}><span>本轮推理 tokens</span><span>{u.thoughtTokens.toLocaleString()}</span></div>
          )}
          {u.cachedWriteTokens != null && (
            <div className={row}><span>本轮缓存写入 tokens</span><span>{u.cachedWriteTokens.toLocaleString()}</span></div>
          )}
          {u.sessionTotalTokens != null ? (
            <div className={cn(row, "col-span-2 text-muted-foreground/80")}>
              <span>会话累计</span>
              <span className="tabular-nums">{u.sessionTotalTokens.toLocaleString()} tokens</span>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
};

const SUGGESTIONS = [
  {
    title: "梳理这个仓库的结构",
    prompt: "请阅读当前工作区，说明关键目录和模块各自负责什么、入口在哪里、模块之间怎么调用。",
    hint: "只读",
  },
  {
    title: "审查未提交的改动",
    prompt: "请查看当前工作区未提交的改动（git diff），指出可能的 bug、边界情况和缺少的测试。",
    hint: "git diff",
  },
  {
    title: "为未提交的改动补测试",
    prompt: "请为当前工作区未提交的改动补充单元测试，并运行测试确认通过。",
    hint: "会写文件",
  },
  {
    title: "生成代码改进建议",
    prompt: "请通读当前核心代码，分析潜在的架构坏味道、性能瓶颈并给出重构建议。",
    hint: "架构分析",
  },
];

export const AssistantWelcome: React.FC<{
  agentName: string;
  agents?: AgentSummary[];
  activeAgentId?: string;
  onSelectAgent?: (agentId: string) => void;
  onSelectSuggestion: (prompt: string) => void;
  connected?: boolean;
  sessionId?: string | null;
  sessionError?: string | null;
  sessionLoading?: boolean;
  conversationLoadError?: string | null;
  onRetryConversation?: () => void;
  onEnsureSession?: () => void;
  cwd?: string | null;
}> = ({
  agentName,
  agents,
  activeAgentId,
  onSelectAgent,
  onSelectSuggestion,
  connected,
  sessionId,
  sessionError,
  sessionLoading,
  onEnsureSession,
  cwd,
}) => (
  <div className="max-w-3xl xl:max-w-4xl 2xl:max-w-5xl mx-auto pt-[10vh] pb-8 space-y-6">
    <div className="space-y-1.5 select-none">
      <h2 className="text-[22px] leading-tight font-semibold text-foreground tracking-[-0.01em]">
        {agentName}
      </h2>
      <div className="flex items-center gap-2 text-xs text-muted-foreground font-mono min-w-0">
        <span
          className={cn(
            "w-1.5 h-1.5 rounded-full shrink-0",
            connected ? "bg-success" : "bg-muted-foreground/50",
          )}
        />
        <span className="shrink-0">{connected ? "已连接" : "未连接"}</span>
        <span className="text-border">/</span>
        <span className="truncate" title={cwd || undefined}>{cwd || "未选择工作区"}</span>
      </div>
    </div>

    {agents && agents.length > 1 && onSelectAgent && (
      <div className="space-y-1.5" data-testid="welcome-runtime-picker">
        <div className="text-[11px] font-medium text-muted-foreground px-1">选择运行时</div>
        <div className="flex flex-wrap gap-1.5">
          {agents.map((ag) => {
            const isActive = ag.id === activeAgentId;
            const isConnected = Boolean(ag.status?.connected);
            const label = ag.title.replace(/\s*\([^)]*\)/g, "").trim();
            return (
              <button
                key={ag.id}
                type="button"
                data-runtime-id={ag.id}
                aria-pressed={isActive}
                onClick={() => onSelectAgent(ag.id)}
                title={ag.description || label}
                className={cn(
                  "inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border text-xs transition-colors cursor-pointer",
                  isActive
                    ? "border-primary/60 bg-primary/10 text-foreground font-medium"
                    : "border-border bg-card/50 text-muted-foreground hover:text-foreground hover:bg-accent",
                )}
              >
                <span
                  className={cn(
                    "w-1.5 h-1.5 rounded-full shrink-0",
                    isConnected ? "bg-success" : "bg-muted-foreground/40",
                  )}
                />
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      </div>
    )}

    {connected && !sessionId && (
      <div
        className={cn(
          "rounded-md border px-3 py-2 text-xs",
          sessionError ? "border-warning/50 bg-warning/10" : "border-border bg-card",
        )}
      >
        <div className="flex items-center gap-2">
          {sessionLoading ? (
            <span className="inline-flex items-center text-muted-foreground text-xs">正在建立会话，模型列表马上就来…</span>
          ) : sessionError ? (
            <span className="text-warning font-medium">建会话失败：{sessionError}</span>
          ) : (
            <span className="text-muted-foreground">已连接，尚未建立会话</span>
          )}
          {!sessionLoading && (
            <button
              type="button"
              onClick={() => onEnsureSession?.()}
              className="ml-auto h-6 px-2 rounded-md bg-primary text-primary-foreground text-[11px] font-medium hover:bg-primary/90 transition-colors shrink-0"
            >
              {sessionError ? "重试" : "建立会话"}
            </button>
          )}
        </div>
      </div>
    )}

    <div className="space-y-1.5">
      <div className="text-[11px] font-medium text-muted-foreground px-1">常用任务</div>
      <div className="rounded-lg border border-border divide-y divide-border overflow-hidden">
        {SUGGESTIONS.map((item, idx) => (
          <button
            key={idx}
            type="button"
            onClick={() => onSelectSuggestion(item.prompt)}
            className="group w-full flex items-center gap-3 px-3 h-10 text-left text-[13px] text-foreground bg-card/40 hover:bg-accent transition-colors cursor-pointer"
            title={item.prompt}
          >
            <span className="flex-1 truncate">{item.title}</span>
            <span className="font-mono text-[11px] text-muted-foreground shrink-0">{item.hint}</span>
            <CornerDownLeft className="w-3.5 h-3.5 text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity shrink-0" />
          </button>
        ))}
      </div>
    </div>
  </div>
);

function formatResetsAt(val: string | number | null | undefined): string | null {
  if (val == null) return null;
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return String(val);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export const SystemMessageView: React.FC = React.memo(() => {
  const messageId = useAuiState((s) => s.message.id);
  const cluster = useSystemCluster(messageId);
  const [open, setOpen] = useSessionDisclosure(`${messageId}:system`);

  // 非连续系统消息首条或未找到时直接返回 null（由首条聚合渲染整个集群）
  if (!cluster || cluster.length === 0) return null;

  // 单条系统消息：按语义类型渲染 notice / compaction / rewind / 普通记录
  if (cluster.length === 1) {
    const item = cluster[0];
    const content = item.content || "";
    const resetLabel = formatResetsAt(item.resetsAt);
    const pillClass =
      item.systemKind === "notice"
        ? item.noticeKind === "error"
          ? "bg-destructive/10 border-destructive/40 text-destructive"
          : item.noticeKind === "quota" || item.noticeKind === "retry"
            ? "bg-warning/10 border-warning/40 text-warning"
            : "bg-muted/60 border-border/70 text-muted-foreground"
        : "bg-muted/60 border-border/70 text-muted-foreground";
    const IconComp =
      item.systemKind === "compaction"
        ? Minimize2
        : item.systemKind === "rewind"
          ? RotateCcw
          : item.systemKind === "notice" && item.noticeKind !== "info"
            ? AlertTriangle
            : Info;
    return (
      <MessagePrimitive.Root
        id={messageId}
        data-slot="message"
        data-message-id={messageId}
        data-from="system"
        className="w-full flex items-center justify-center my-3 px-4 select-none animate-fade-slide-in"
      >
        <div className={cn("inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full border text-xs shadow-xs max-w-xl text-center", pillClass)}>
          <IconComp className="w-3.5 h-3.5 shrink-0 opacity-85" />
          <span className="leading-relaxed">{content}</span>
          {resetLabel && (
            <span className="font-mono text-[10px] opacity-80 shrink-0">
              · 恢复时间 {resetLabel}
            </span>
          )}
        </div>
      </MessagePrimitive.Root>
    );
  }

  // 多条连续系统消息：合并为单行紧凑动态容器，显示最新状态并支持展开，杜绝堆积霸屏
  const latest = cluster[cluster.length - 1];
  const latestSummary = latest.content.replace(/^.*?\]\s*/, "") || latest.content;

  return (
    <MessagePrimitive.Root
      id={messageId}
      data-slot="message"
      data-message-id={messageId}
      data-from="system"
      className="w-full flex flex-col items-center justify-center my-2.5 px-4 select-none animate-fade-slide-in"
    >
      <div className="rounded-2xl bg-muted/60 border border-border/70 text-muted-foreground text-xs shadow-xs max-w-xl w-fit overflow-hidden transition-all">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          className="flex items-center gap-2 px-3.5 py-1.5 hover:bg-muted/80 transition-colors cursor-pointer select-none"
        >
          <Info className="w-3.5 h-3.5 text-muted-foreground/80 shrink-0" />
          <span className="font-semibold text-foreground text-[12px]">
            系统记录 · {cluster.length} 项操作
          </span>
          <span className="text-[11px] text-muted-foreground truncate max-w-[280px]">
            (最新: {latestSummary})
          </span>
          <ChevronDown
            className={cn("w-3.5 h-3.5 ml-1 transition-transform duration-200 shrink-0", open && "rotate-180")}
          />
        </button>
        {open && (
          <div className="border-t border-border/60 bg-muted/30 px-3.5 py-2 max-h-[140px] overflow-y-auto space-y-1 text-[11px] font-mono divide-y divide-border/40">
            {cluster.map((m, i) => (
              <div key={m.id || i} className="py-1 text-muted-foreground flex items-center justify-between gap-3">
                <span className="truncate">{m.content}</span>
                {m.timestamp && <span className="text-[10px] opacity-70 shrink-0 font-sans">{m.timestamp}</span>}
              </div>
            ))}
          </div>
        )}
      </div>
    </MessagePrimitive.Root>
  );
});
