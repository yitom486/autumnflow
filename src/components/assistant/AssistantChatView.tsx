import React from "react";
import { TerminalContextChip } from "./TerminalContextChip";
import {
  ActionBarPrimitive,
  BranchPickerPrimitive,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useAuiState,
  type ToolCallMessagePartProps,
} from "@assistant-ui/react";
import {
  ArrowDown,
  CornerDownLeft,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  History,
  Pencil,
  Play,
  RefreshCw,
  Bot,
  User,
  Info,
  Plus,
  GitFork,
  RotateCcw,
  Minimize2,
  AlertTriangle,
  Target,
  FileCode2,
  FolderDown,
  Wifi,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { AcpMarkdownText, AcpStandaloneMarkdown } from "@/components/assistant/AcpMarkdown";
import { MessageAttachments, MessageFileContext, MessageWorkspace } from "./MessageFiles";
import { AcpContentBlocks, AcpSessionArtifacts } from "./AcpSessionArtifacts";
import { AcpImagePart } from "@/components/assistant/AcpMedia";
import {
  TodoList,
  type TodoItem,
  type TodoItemStatus,
} from "@/components/agents/todo-list";
import { ReasoningPanel } from "@/components/assistant/ReasoningPanel";
import { ToolActivityPanel } from "@/components/assistant/ToolActivityPanel";
import { turnEdits, relativeFile } from "@/lib/turn-edits";
import { TurnChanges } from "@/components/assistant/TurnChanges";
import { TurnDiffViewer } from "@/components/assistant/TurnDiffViewer";
import {
  MessageAvatar,
  MessageBubble,
  MessageBubbleContent,
  MessageContent,
} from "@/components/agents/message";
import type { WidgetTool } from "@/components/assistant/AcpToolWidgets";
import {
  isGenerativeTool,
  AcpGenerativeToolCard,
  studioGenerativeUIComponents,
  stripGenerativeToolPlaceholders,
  type GenerativeCardAction,
} from "@/components/assistant/toolkit";
import { GenUiHostProvider, useGenUiHost } from "@/components/assistant/gen-ui/gen-ui-scope";

const GenUiCanvasDialogLazy = React.lazy(() =>
  import("@/components/assistant/gen-ui/GenUiCard").then((m) => ({
    default: m.GenUiCanvasDialog,
  })),
);

const GenUiCanvasMount: React.FC = () => {
  const { activeCanvas } = useGenUiHost();
  if (!activeCanvas) return null;
  return (
    <React.Suspense fallback={null}>
      <GenUiCanvasDialogLazy />
    </React.Suspense>
  );
};
import {
  fmtElapsed,
  resolveToolDisplayTitle,
  toolPath,
  isToolActive,
  resolveSettledToolStatus,
  toolActivityStatus,
  TOOL_ACTIVITY_LABELS,
} from "@/components/assistant/tool-widget-utils";
import type { Message } from "@/lib/message-types";
import type { DurableRetryNotice } from "../../../shared/durable-types";
import type { AgentSummary, PendingElicitation, PendingPermission } from "@/lib/universal-api";
import type { AgentCapabilitiesView, AgentSessionControlsView } from "../../../shared/contracts";
import { partitionTurnContent } from "@/lib/threads";
import type { UsageState } from "@/stores/useStudioStore";
import { activeKey, sessionOf, useStudioStore } from "@/stores/useStudioStore";
import { DEFAULT_RESTORE_SETTLE_WINDOW_MS, useStickToBottom } from "@/hooks/useStickToBottom";
import { WallpaperLayer } from "@/components/universal/WallpaperLayer";
import { cn } from "@/lib/utils";
import { MessageScroller } from "@/components/primitives/MessageScroller";
import { ActionSwap, MagneticButton } from "@/components/atoms/MotionButtons";
import { Citations, type CitationItem } from "@/components/primitives/Citations";
import { Loader } from "@/components/motion/loader";
import { ReasoningText } from "@/components/agents/loading-states/reasoning-text";
import { ACP_PATH_MIME, decodeDragRefs, getActiveDragRefs } from "@/lib/composer-drop";
import { sendDropToComposer } from "@/lib/composer-bridge";

export interface AssistantChatViewProps {
  /** Durable + live messages projected from Chord ConversationView. */
  messages: Message[];
  /** True once the conversation renderer is bound to the currently selected session. */
  contentReady?: boolean;
  /** Pending permissions belonging to the currently active conversation. */
  pendingPermissions?: PendingPermission[];
  /** Pending elicitations belonging to the currently active conversation. */
  pendingElicitations?: PendingElicitation[];
  /** Active runtime capabilities (drives checkpoint fork / rewind controls). */
  capabilities?: AgentCapabilitiesView | null;
  /** Semantic session controls from `@yitom/acp-client@0.4.11` (`rewind: conversation | files | provider`). */
  sessionControls?: AgentSessionControlsView | null;
  /** Optional session goal (`session_info_update._meta.goal`). */
  goal?: string | null;
  /** Optional proposed plan markdown (`plan_proposed`). */
  planProposed?: string | null;
  onApprovePlanProposed?: () => void | Promise<void>;
  onDismissPlanProposed?: () => void | Promise<void>;
  agentName?: string;
  /** Available ACP runtimes for switching directly from the new-session welcome screen. */
  agents?: AgentSummary[];
  activeAgentId?: string;
  onSelectAgent?: (agentId: string) => void;
  onSelectSuggestion: (prompt: string) => void;
  onOpenDiff?: (filePath?: string | null) => void;
  /** 会话横幅：已连接但无活动会话时提示建会话/失败原因。 */
  connected?: boolean;
  sessionId?: string | null;
  sessionError?: string | null;
  sessionLoading?: boolean;
  conversationLoadError?: string | null;
  onRetryConversation?: () => void;
  onEnsureSession?: () => void;
  onNewSession?: () => void;
  /** 当前工作区（本轮改动面板定位文件状态用）。 */
  cwd?: string | null;
  /** 附加允许的工作区目录（additionalDirectories + recentWorkspaces）。 */
  extraRoots?: readonly string[];
  /** 生成式卡片交互回传回调 */
  onGenerativeAction?: (action: GenerativeCardAction) => void | Promise<void>;
  /** Fork the conversation at a durable entryId (when capabilities.fork === "checkpoint"). */
  onForkAtEntry?: (entryId: number) => void | Promise<void>;
  /** Rewind the conversation to a durable entryId (when capabilities.rewind). */
  onRewindToEntry?: (entryId: number, dryRun?: boolean) => void | Promise<void>;
  /** One-click resume on the latest interrupted or cancelled assistant turn. */
  onResumeInterrupted?: (message: Message) => void | Promise<void>;
}

const EMPTY_PERMISSIONS: readonly PendingPermission[] = [];
const EMPTY_ELICITATIONS: readonly PendingElicitation[] = [];

interface ChatMessageStore {
  subscribe: (listener: () => void) => () => void;
  sync: (
    messages: Message[],
    pendingPermissions: PendingPermission[],
    pendingElicitations: PendingElicitation[],
  ) => void;
  flushNotify: () => void;
  getMessage: (id: string) => Message | undefined;
  isLatest: (id: string) => boolean;
  getSystemCluster: (id: string) => readonly Message[] | null;
  getPendingPermissions: () => readonly PendingPermission[];
  getPendingElicitations: () => readonly PendingElicitation[];
}

function sameArrayItems<T>(a: readonly T[] | undefined, b: readonly T[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

function createChatMessageStore(): ChatMessageStore {
  const listeners = new Set<() => void>();
  let prevMessages: Message[] | null = null;
  let byId = new Map<string, Message>();
  let lastId: string | null = null;
  let systemClustersById = new Map<string, readonly Message[]>();
  let pendingPermissions: readonly PendingPermission[] = EMPTY_PERMISSIONS;
  let pendingElicitations: readonly PendingElicitation[] = EMPTY_ELICITATIONS;
  let dirty = false;

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    sync(messages, nextPermissions, nextElicitations) {
      if (messages !== prevMessages) {
        prevMessages = messages;
        const nextById = new Map<string, Message>();
        for (const m of messages) {
          nextById.set(m.id, m);
        }
        const nextClusters = new Map<string, readonly Message[]>();
        for (let i = 0; i < messages.length; i += 1) {
          const msg = messages[i];
          if (msg.role !== "system") continue;
          if (i > 0 && messages[i - 1]?.role === "system") continue;
          const cluster: Message[] = [msg];
          for (let j = i + 1; j < messages.length && messages[j].role === "system"; j += 1) {
            cluster.push(messages[j]);
          }
          const prevCluster = systemClustersById.get(msg.id);
          nextClusters.set(msg.id, sameArrayItems(prevCluster, cluster) ? prevCluster! : cluster);
        }
        byId = nextById;
        lastId = messages.length > 0 ? messages[messages.length - 1].id : null;
        systemClustersById = nextClusters;
        dirty = true;
      }
      if (!sameArrayItems(pendingPermissions, nextPermissions)) {
        pendingPermissions = nextPermissions.length === 0 ? EMPTY_PERMISSIONS : nextPermissions;
        dirty = true;
      }
      if (!sameArrayItems(pendingElicitations, nextElicitations)) {
        pendingElicitations = nextElicitations.length === 0 ? EMPTY_ELICITATIONS : nextElicitations;
        dirty = true;
      }
    },
    flushNotify() {
      if (!dirty) return;
      dirty = false;
      for (const listener of listeners) {
        listener();
      }
    },
    getMessage: (id) => byId.get(id),
    isLatest: (id) => lastId === id,
    getSystemCluster: (id) => systemClustersById.get(id) ?? null,
    getPendingPermissions: () => pendingPermissions,
    getPendingElicitations: () => pendingElicitations,
  };
}

interface ChatViewContextValue {
  store: ChatMessageStore;
  agentName: string;
  cwd?: string | null;
  capabilities: AgentCapabilitiesView | null;
  sessionControls: AgentSessionControlsView | null;
  onNewSession?: () => void;
  onGenerativeAction?: (action: GenerativeCardAction) => void | Promise<void>;
  onForkAtEntry?: (entryId: number) => void | Promise<void>;
  onRewindToEntry?: (entryId: number, dryRun?: boolean) => void | Promise<void>;
  onResumeInterrupted?: (message: Message) => void | Promise<void>;
}

const EMPTY_CHAT_MESSAGE_STORE = createChatMessageStore();

const EMPTY_CHAT_VIEW_CONTEXT: ChatViewContextValue = {
  store: EMPTY_CHAT_MESSAGE_STORE,
  agentName: "Agent",
  capabilities: null,
  sessionControls: null,
};

const ChatViewContext = React.createContext<ChatViewContextValue>(EMPTY_CHAT_VIEW_CONTEXT);

function useChatMessage(messageId: string): Message | undefined {
  const { store } = React.useContext(ChatViewContext);
  return React.useSyncExternalStore(
    store.subscribe,
    () => store.getMessage(messageId),
    () => store.getMessage(messageId),
  );
}

function useIsLatestChatMessage(messageId: string): boolean {
  const { store } = React.useContext(ChatViewContext);
  return React.useSyncExternalStore(
    store.subscribe,
    () => store.isLatest(messageId),
    () => store.isLatest(messageId),
  );
}

function useSystemCluster(messageId: string): readonly Message[] | null {
  const { store } = React.useContext(ChatViewContext);
  return React.useSyncExternalStore(
    store.subscribe,
    () => store.getSystemCluster(messageId),
    () => store.getSystemCluster(messageId),
  );
}

function useActivePendingPermissions(running: boolean): readonly PendingPermission[] {
  const { store } = React.useContext(ChatViewContext);
  return React.useSyncExternalStore(
    store.subscribe,
    () => (running ? store.getPendingPermissions() : EMPTY_PERMISSIONS),
    () => (running ? store.getPendingPermissions() : EMPTY_PERMISSIONS),
  );
}

function useActivePendingElicitations(active: boolean): readonly PendingElicitation[] {
  const { store } = React.useContext(ChatViewContext);
  return React.useSyncExternalStore(
    store.subscribe,
    () => (active ? store.getPendingElicitations() : EMPTY_ELICITATIONS),
    () => (active ? store.getPendingElicitations() : EMPTY_ELICITATIONS),
  );
}

function formatRetryHeading(notice: DurableRetryNotice): string {
  if (notice.attempt != null && notice.maxAttempts != null && /reconnect/i.test(notice.message)) {
    return `正在重新连接 ${notice.attempt}/${notice.maxAttempts}`;
  }
  return notice.message;
}

/** 轮次内可折叠重连 / 重试状态条（不中断轮次、不向历史流插杂项胶囊，展开即见完整上游断线原因）。 */
const RetryNoticeBanner: React.FC<{ notice: DurableRetryNotice; className?: string }> = React.memo(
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

const MAX_SEEN_MESSAGE_IDS = 500;
const seenMessageIds = new Set<string>();

// ---------- part renderers (Text 由 AcpMarkdownText 直供 primitive) ----------

/** 智能体首 Token 到达前的思考/等待指示器 (beUI ReasoningText 驱动，平滑字符级梯级渐变与状态推进) */
const ElapsedCapsuleTimer: React.FC<{ startedAt?: number; paused: boolean }> = React.memo(({ startedAt, paused }) => {
  const [elapsed, setElapsed] = React.useState(() =>
    startedAt ? Math.max(0, Math.floor((Date.now() - startedAt) / 100) / 10) : 0,
  );

  React.useEffect(() => {
    if (paused) return;
    const start = startedAt || Date.now();
    const update = () => {
      const next = Math.max(0, Math.floor((Date.now() - start) / 100) / 10);
      setElapsed((prev) => (prev === next ? prev : next));
    };
    update();
    const timer = setInterval(update, 250);
    return () => clearInterval(timer);
  }, [startedAt, paused]);

  return (
    <span className="tabular-nums font-mono text-[10px] text-muted-foreground ml-auto pl-1">
      ({elapsed.toFixed(1)}s)
    </span>
  );
});

const ThinkingStateCapsule: React.FC<{ startedAt?: number; statusHint?: string }> = React.memo(({ startedAt, statusHint }) => {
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
});

/**
 * 上下文用量面板：窗口占用 % + 进度条常显，点击展开本轮运行时明细。
 * 缓存命中率只有 agent 真下发 cachedTokens 时才出现，绝不编造。
 */
/**
 * 卡片 / 折叠区的展开状态记在会话里，不记在组件里：切走再切回来还是原样。
 * `id` 在会话内唯一（消息 id + 区块名）。
 */
function useSessionDisclosure(id: string): [boolean, (open: boolean) => void] {
  const open = useStudioStore((s) => sessionOf(s).ui.open[id] ?? false);
  const setOpen = React.useCallback(
    (next: boolean) => {
      const s = useStudioStore.getState();
      s.setUiOpen(activeKey(s), id, next);
    },
    [id]
  );
  return [open, setOpen];
}

function useOptionalSessionDisclosure(id: string): [boolean | undefined, (open: boolean) => void] {
  const open = useStudioStore((s) => sessionOf(s).ui.open[id]);
  const setOpen = React.useCallback(
    (next: boolean) => {
      const s = useStudioStore.getState();
      s.setUiOpen(activeKey(s), id, next);
    },
    [id]
  );
  return [open, setOpen];
}

const UsagePanel: React.FC<{ msg: Message }> = ({ msg }) => {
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
  // agent（agy-acp-map）已在 _meta.promptTokens / _meta.cacheHitRate 里给出规范口径，优先采用；
  // 缺失时才在本地折算：有 inputTokens 用 input+cached，否则退回 totalTokens。
  // 直接用 totalTokens 做分母在「缓存量 > 本轮输出」时会算出 1338.5% 这种数字。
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




type AcpToolCall = WidgetTool;





// ---------- messages ----------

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

const AssistantWelcome: React.FC<{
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
  conversationLoadError,
  onRetryConversation,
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

const AssistantInlineToolPart: React.FC<ToolCallMessagePartProps> = React.memo(({ toolCallId }) => {
  const messageId = useAuiState((s) => s.message.id);
  const { onGenerativeAction } = React.useContext(ChatViewContext);
  const msg = useChatMessage(messageId);
  const tc = msg?.toolCalls?.find((t) => t.id === toolCallId);
  if (!tc || !isGenerativeTool(tc)) return null;
  return (
    <AcpGenerativeToolCard
      tool={tc}
      storageKey={"af-checklist:" + messageId + ":" + tc.id}
      onAction={
        onGenerativeAction
          ? async (act) => {
              await onGenerativeAction({
                ...act,
                messageId,
                toolCallId: tc.id,
              });
            }
          : undefined
      }
    />
  );
});

const USER_MESSAGE_PARTS = {
  Text: AcpMarkdownText,
  Image: AcpImagePart,
};

const ASSISTANT_MESSAGE_PARTS = {
  Text: AcpMarkdownText,
  Reasoning: () => null,
  Image: AcpImagePart,
  tools: {
    Override: AssistantInlineToolPart,
  },
  GenerativeUI: {
    components: studioGenerativeUIComponents,
  },
};

/** 独立 Memoized 正文容器：隔绝思维链/工具组频繁重排与时间戳跳秒，支持正文与生成式交互卡片按占位符交错混排，并承载同消息 GenUI sharedScope 与宽画布 */
const AssistantMessageBody: React.FC = React.memo(() => {
  const messageId = useAuiState((s) => s.message.id);
  const { onGenerativeAction } = React.useContext(ChatViewContext);
  const boundAction = React.useMemo(
    () =>
      onGenerativeAction
        ? async (act: GenerativeCardAction) => {
            await onGenerativeAction({
              ...act,
              messageId: act.messageId ?? messageId,
            });
          }
        : undefined,
    [onGenerativeAction, messageId],
  );
  return (
    <GenUiHostProvider messageId={messageId} onGenerativeAction={boundAction}>
      <div data-slot="message-body" className="space-y-2">
        <MessagePrimitive.Parts components={ASSISTANT_MESSAGE_PARTS} />
      </div>
      <GenUiCanvasMount />
    </GenUiHostProvider>
  );
});

/** 入场动效播完就记下来：避免同一消息在虚拟滚动/状态刷新后重复弹入（有界 LRU 防止长跑内存堆积）。 */
function markMessageSeen(id: string | undefined) {
  if (!id) return;
  if (seenMessageIds.has(id)) {
    seenMessageIds.delete(id);
  }
  seenMessageIds.add(id);
  if (seenMessageIds.size > MAX_SEEN_MESSAGE_IDS) {
    const oldest = seenMessageIds.values().next().value;
    if (oldest !== undefined) seenMessageIds.delete(oldest);
  }
}

const enterAnimation = (id: string | undefined, seenAt: number | undefined) =>
  seenAt || (id && seenMessageIds.has(id)) ? "" : "animate-fade-slide-in";
const handleEnterAnimationEnd = (id: string | undefined) => (event: React.AnimationEvent) => {
  if (event.target === event.currentTarget) markMessageSeen(id);
};

const UserMessageView: React.FC = React.memo(() => {
  const messageId = useAuiState((s) => s.message.id);
  const isEditing = useAuiState((s) => s.message.composer.isEditing);
  const threadRunning = useAuiState((s) => s.thread.isRunning);
  const acp = useChatMessage(messageId);
  const [copied, setCopied] = React.useState(false);
  const copy = () => {
    const text = [acp?.content, ...(acp?.terminalContexts ?? []).map((c) => c.text)].filter(Boolean).join("\n");
    navigator.clipboard.writeText(text).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  if (isEditing) return <EditComposerView />;
  return (
    <MessagePrimitive.Root
      id={messageId}
      data-slot="message"
      data-message-id={messageId}
      data-preview-text={acp?.content || ""}
      data-from="user"
      className={cn("flex gap-3 justify-end items-start group", enterAnimation(messageId, acp?.seenAt))}
      onAnimationEnd={handleEnterAnimationEnd(messageId)}
    >
      <MessageContent className="items-end max-w-[80%]">
        <MessageBubble variant="soft" align="end" className="w-full" layout={false}>
          <MessageBubbleContent
            layout={false}
            className="rounded-2xl bg-secondary text-secondary-foreground px-3.5 py-2 break-words whitespace-pre-wrap text-sm leading-relaxed font-sans shadow-xs border border-border/40"
          >
            {(acp?.terminalContexts || acp?.promptAttachments?.some((part) => part.type === "resource" || part.type === "resource_link")) && (
              <div className="flex flex-wrap justify-end gap-1.5">
                {acp.promptAttachments && <MessageAttachments parts={acp.promptAttachments} />}
                {acp.terminalContexts?.map((context, index) => <TerminalContextChip key={index} context={context} />)}
              </div>
            )}
            <MessagePrimitive.Parts components={USER_MESSAGE_PARTS} />
            {/* 底部 meta 单行：常驻挂载，只换透明度，宽高恒定不挤布局 */}
            <div className="flex items-center justify-end gap-0.5 pt-1.5">
              {acp?.steer && (
                <span className="mr-1.5 inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                  <Check className="size-3 text-success" aria-hidden />
                  本轮插话
                </span>
              )}
              {acp?.timestamp && (
                <span className="text-[10px] font-mono text-muted-foreground/80 select-none mr-1">{acp.timestamp}</span>
              )}
              <span className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 max-sm:opacity-100 transition-opacity">
                <MagneticButton
                  strength={0.2}
                  onClick={copy}
                  className="p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted/80 transition-colors"
                  title="复制内容"
                >
                  <ActionSwap stateKey={copied ? "copied" : "idle"}>
                    {copied ? <Check className="w-3 h-3 text-success" /> : <Copy className="w-3 h-3" />}
                  </ActionSwap>
                </MagneticButton>
                <ActionBarPrimitive.Root className="flex items-center">
                  <ActionBarPrimitive.Edit asChild>
                    <MagneticButton
                      strength={0.2}
                      disabled={threadRunning}
                      className="p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted/80 transition-colors disabled:opacity-40"
                      title="编辑后重发"
                    >
                      <Pencil className="w-3 h-3" />
                    </MagneticButton>
                  </ActionBarPrimitive.Edit>
                </ActionBarPrimitive.Root>
              </span>
            </div>
          </MessageBubbleContent>
        </MessageBubble>
        <div className="flex justify-end">
          <BranchPickerView className="justify-end" />
        </div>
      </MessageContent>
      <MessageAvatar>
        <User className="w-4 h-4" />
      </MessageAvatar>
    </MessagePrimitive.Root>
  );
});

const EditComposerView: React.FC = () => {
  return (
    <MessagePrimitive.Root className="flex flex-col items-end [contain-intrinsic-size:auto_200px] [content-visibility:auto]">
      <ComposerPrimitive.Root className="flex w-full max-w-[80%] cursor-text flex-col rounded-2xl rounded-tr-xs border border-primary/40 bg-card transition-[border-color] ml-auto">
        <ComposerPrimitive.Input
          className="min-h-14 w-full resize-none bg-transparent px-4 pt-3 pb-1 text-sm text-foreground outline-none"
          autoFocus
        />
        <div className="mx-2.5 mb-2.5 flex items-center gap-1.5 self-end">
          <ComposerPrimitive.Cancel asChild>
            <Button variant="ghost" size="sm" className="h-8 px-3">
              取消
            </Button>
          </ComposerPrimitive.Cancel>
          <ComposerPrimitive.Send asChild>
            <Button size="sm" className="h-8 px-3">
              更新
            </Button>
          </ComposerPrimitive.Send>
        </div>
      </ComposerPrimitive.Root>
    </MessagePrimitive.Root>
  );
};

const BranchPickerView: React.FC<{ className?: string }> = ({ className }) => {
  // This external-store runtime does not implement `setMessages`, so branch
  // switching is unsupported. Hide the picker instead of exposing dead
  // controls and legacy live→settled duplicate branches.
  const visible = useAuiState((s) => s.message.branchCount > 1 && s.thread.capabilities.switchToBranch);
  if (!visible) return null;
  return (
    <BranchPickerPrimitive.Root
      hideWhenSingleBranch
      className={cn(
        "text-muted-foreground -ms-2 me-2 inline-flex items-center text-xs",
        className,
      )}
    >
      <BranchPickerPrimitive.Previous asChild>
        <button className="p-1 rounded hover:text-foreground transition-colors" title="上一分支">
          <ChevronLeft className="w-3.5 h-3.5" />
        </button>
      </BranchPickerPrimitive.Previous>
      <span className="font-medium">
        <BranchPickerPrimitive.Number /> / <BranchPickerPrimitive.Count />
      </span>
      <BranchPickerPrimitive.Next asChild>
        <button className="p-1 rounded hover:text-foreground transition-colors" title="下一分支">
          <ChevronRight className="w-3.5 h-3.5" />
        </button>
      </BranchPickerPrimitive.Next>
    </BranchPickerPrimitive.Root>
  );
};

const AssistantMessageView: React.FC = React.memo(() => {
  const messageId = useAuiState((s) => s.message.id);
  const running = useAuiState((s) => s.message.status?.type === "running");
  const threadRunning = useAuiState((s) => s.thread.isRunning);
  const isCopied = useAuiState((s) => s.message.isCopied);
  const {
    agentName,
    cwd,
    onNewSession,
    capabilities,
    sessionControls,
    onForkAtEntry,
    onRewindToEntry,
    onResumeInterrupted,
  } = React.useContext(ChatViewContext);
  const acp = useChatMessage(messageId);
  const isLatestMessage = useIsLatestChatMessage(messageId);
  const pendingPermissions = useActivePendingPermissions(running);
  const isSystem = acp?.role === "system";
  const [turnChangesOpen, setTurnChangesOpen] = React.useState(false);
  const [reasoningOpen, setReasoningOpen] = useOptionalSessionDisclosure(`${messageId}:reasoning`);
  const [activityOpen, setActivityOpen] = useOptionalSessionDisclosure(`${messageId}:activity`);
  const [citationsOpen, setCitationsOpen] = useSessionDisclosure(`${messageId}:citations`);

  const { progress, conclusion } = React.useMemo(
    () => partitionTurnContent(acp?.content || "", acp?.progressContent, (acp?.toolCalls?.length ?? 0) > 0),
    [acp?.content, acp?.progressContent, acp?.toolCalls]
  );

  // 本轮实际改动过的文件（edit/diff/delete 且能定位路径），去重保序。
  const edits = React.useMemo(() => turnEdits(acp?.toolCalls ?? [], cwd), [acp?.toolCalls, cwd]);
  const editedFiles = React.useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const tc of acp?.toolCalls || []) {
      const kind = (tc.kind || "").toLowerCase();
      if (kind !== "edit" && kind !== "diff" && kind !== "delete") continue;
      const p = relativeFile(toolPath(tc) ?? "", cwd);
      if (p && !seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
    return Array.from(new Set([...out, ...edits.keys()]));
  }, [acp?.toolCalls, edits, cwd]);

  // 常规工具（命令执行、文件编辑等）保持在折叠区；生成式 UI 工具内嵌于正文流渲染
  const regularTools = React.useMemo(() => {
    const tools = (acp?.toolCalls || []).filter((tc) => !isGenerativeTool(tc));
    if (running) return tools;
    return tools.map((tc) => {
      const normalized = resolveSettledToolStatus(tc.status, false, acp?.turnStatus);
      return normalized === tc.status ? tc : { ...tc, status: normalized };
    });
  }, [acp?.toolCalls, acp?.turnStatus, running]);

  const activeTools = React.useMemo(
    () => (running ? regularTools.filter((t) => isToolActive(t.status)) : []),
    [regularTools, running]
  );
  const toolStates = React.useMemo(() => {
    const awaitingApproval = new Set(
      running ? pendingPermissions.map((p) => p.toolCall?.toolCallId).filter(Boolean) : [],
    );
    return regularTools.map((tool) =>
      toolActivityStatus(tool.status, Boolean(tool.id && awaitingApproval.has(tool.id)), tool),
    );
  }, [pendingPermissions, regularTools, running]);
  const toolSummary = Object.entries(TOOL_ACTIVITY_LABELS).flatMap(([state, label]) => {
    const count = toolStates.filter((toolState) => toolState === state).length;
    return count ? [`${label} ${count}`] : [];
  }).join(" · ");
  const latestTool = activeTools.length > 0 ? activeTools[activeTools.length - 1] : null;
  const liveLabel = toolStates.includes("approval") ? "正在等待工具审批" : latestTool
    ? `正在调用 ${resolveToolDisplayTitle(latestTool)}…`
    : (acp?.statusHint || "正在执行工具…");

  const hasProgress = Boolean(progress && progress.trim().length > 0);
  const isThinkingLive = Boolean(
    running &&
      acp?.thought &&
      acp.thoughtTiming?.completedAt == null &&
      (regularTools.length === 0 || (activeTools.length === 0 && Boolean(acp.statusHint?.includes("思考")))),
  );
  const showToolPanel =
    regularTools.length > 0 ||
    hasProgress ||
    (running && Boolean(acp?.statusHint) && !isThinkingLive && !acp?.retryNotice);

  const citations: CitationItem[] = React.useMemo(() => {
    if (acp?.citations && Array.isArray(acp.citations) && acp.citations.length > 0) {
      return acp.citations;
    }
    // 流式生成期间跳过反复的全文字符串正则扫描，等流式结束再一次性解析
    if (running) return [];
    const content = acp?.content || "";
    if (!content.includes("http")) return [];

    const regex = /(?<!\!)\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
    const items: CitationItem[] = [];
    const seen = new Set<string>();
    let match;
    let idx = 1;
    while ((match = regex.exec(content)) !== null) {
      const title = match[1].trim();
      const url = match[2].trim();
      if (!seen.has(url)) {
        seen.add(url);
        try {
          const u = new URL(url);
          items.push({
            id: `ref-${idx++}`,
            title: title.match(/^\d+$/) ? u.hostname : title,
            domain: u.hostname,
            url,
          });
        } catch {
          items.push({
            id: `ref-${idx++}`,
            title,
            url,
          });
        }
      }
    }
    return items;
  }, [acp?.citations, acp?.content, running]);

  const headerStatusHint = React.useMemo(() => {
    const raw = acp?.statusHint?.trim();
    if (!raw) return "生成中…";
    // 工具执行流已有 AgentActivity 独立展示，顶栏不重复输出冗长命令与已完成文案，保持单行精简
    if (raw.startsWith("正在调用") || raw.startsWith("正在执行")) {
      return "正在执行工具…";
    }
    if (raw.includes("已完成") || raw.includes("已取消")) {
      return "正在生成…";
    }
    // 强制单行上限截断（最多 24 个字符）
    return raw.length > 24 ? `${raw.slice(0, 22)}…` : raw;
  }, [acp?.statusHint]);

  // If this is an orphan/synthetic message id without backing in store, never render a phantom hanging capsule
  if (!acp && !running) {
    return null;
  }
  // 首 token 到达前：无正文、无思考、无工具调用。
  // 不渲染整张卡（空卡会被骨架屏撑成又高又窄），只给一行紧凑状态胶囊。
  const awaitingFirstToken =
    running &&
    Boolean(acp) &&
    !acp?.content &&
    !acp?.thought &&
    !acp?.artifacts?.length &&
    !acp?.contentBlocks?.length &&
    !(acp?.plan && acp.plan.length > 0) &&
    !(acp?.toolCalls && acp.toolCalls.length > 0) &&
    !(acp?.images && acp.images.length > 0);

  if (awaitingFirstToken) {
    return (
      <MessagePrimitive.Root
        id={messageId}
        data-slot="message"
        data-message-id={messageId}
        data-preview-text=""
        data-from="assistant"
        className={cn("flex gap-3 justify-start items-start group", enterAnimation(messageId, acp?.seenAt))}
        onAnimationEnd={handleEnterAnimationEnd(messageId)}
      >
        <MessageAvatar>
          <Bot className="w-4 h-4 text-primary" />
        </MessageAvatar>
        <MessageContent className="space-y-2 max-w-full">
          {acp?.retryNotice && <RetryNoticeBanner notice={acp.retryNotice} className="max-w-xl" />}
          <ThinkingStateCapsule
            startedAt={acp?.startedAt}
            statusHint={acp?.retryNotice ? undefined : acp?.statusHint}
          />
        </MessageContent>
      </MessagePrimitive.Root>
    );
  }

  if (!acp) {
    return null;
  }

  // 如果某轮助手消息非运行中且完全未产生任何正文、思考、工具调用、计划或图片（例如刚开始就被取消），不渲染幽灵空卡
  const hasTerminalNotice = !running && Boolean(acp.turnStatus && acp.turnStatus !== "done");
  const isEmptyTurn =
    !running &&
    !hasTerminalNotice &&
    !acp.content &&
    !acp.thought &&
    !acp.artifacts?.length &&
    !acp.contentBlocks?.length &&
    !(acp.plan && acp.plan.length > 0) &&
    !(acp.toolCalls && acp.toolCalls.length > 0) &&
    !(acp.images && acp.images.length > 0);

  if (isEmptyTurn) {
    return null;
  }

  const contentDuplicatesBanner =
    (acp.errorMessage != null && acp.content === acp.errorMessage) ||
    acp.content === "_已取消本轮响应。_" ||
    (acp.errorMessage != null && acp.content === `**执行失败**：${acp.errorMessage}`);
  const showTurnStatusBanner = hasTerminalNotice && !contentDuplicatesBanner;
  const canResumeInterrupted =
    !running &&
    isLatestMessage &&
    Boolean(onResumeInterrupted) &&
    (acp.turnStatus === "interrupted" || acp.turnStatus === "cancelled");

  return (
    <MessagePrimitive.Root
      id={messageId}
      data-slot="message"
      data-message-id={messageId}
      data-preview-text=""
      data-from="assistant"
      className={cn("w-full group", enterAnimation(messageId, acp?.seenAt))}
      onAnimationEnd={handleEnterAnimationEnd(messageId)}
    >
      <MessageContent className="w-full min-w-0 max-w-full">
        <div
          data-streaming={running ? "true" : "false"}
          className="acp-stream-ring relative w-full rounded-2xl"
        >
          <MessageBubble
            variant="outline"
            className="w-full max-w-full"
            layout={false}
          >
            <MessageBubbleContent
              layout={false}
              className="w-full max-w-full rounded-2xl p-4 sm:p-5 space-y-3 text-foreground shadow-xs"
            >
              <div className="flex items-center justify-between gap-4 text-[11px] pb-2 border-b border-border/70">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className={cn(
                "inline-flex size-5 shrink-0 items-center justify-center rounded-md border transition-colors",
                running
                  ? "bg-primary text-primary-foreground border-primary/40 shadow-xs"
                  : "bg-muted text-foreground border-border",
              )}
            >
              <Bot className="w-3 h-3" />
            </span>
            <span className="font-semibold text-foreground shrink-0">
              {isSystem ? "System" : agentName}
            </span>
            {acp?.model && (
              <Badge variant="secondary" className="text-[10px] h-4 px-1.5 font-mono shrink-0">
                {acp.model}
              </Badge>
            )}
            {acp?.mode && acp.mode !== "default" && (
              <Badge variant="outline" className="text-[10px] h-4 px-1.5 font-mono text-muted-foreground shrink-0">
                {acp.mode}
              </Badge>
            )}
            {!running && acp?.turnStatus === "interrupted" && (
              <Badge variant="warning" className="text-[10px] h-4 px-1.5 shrink-0">
                已中断
              </Badge>
            )}
            {!running && acp?.turnStatus === "cancelled" && (
              <Badge variant="neutral" className="text-[10px] h-4 px-1.5 shrink-0">
                已取消
              </Badge>
            )}
            {!running && acp?.turnStatus === "error" && (
              <Badge variant="destructive" className="text-[10px] h-4 px-1.5 shrink-0">
                执行失败
              </Badge>
            )}
          </div>
          <div className="flex items-center gap-2 text-muted-foreground min-w-0 max-w-[50%] justify-end">
            {running ? (
              <span className="flex items-center gap-1.5 min-w-0">
                <span className="w-1.5 h-1.5 rounded-full bg-success animate-pulse shrink-0" />
                <span
                  className="inline-block text-muted-foreground text-[11px] truncate whitespace-nowrap max-w-[180px]"
                  title={headerStatusHint}
                >
                  {headerStatusHint}
                </span>
              </span>
            ) : (
              <>
                {acp?.startedAt != null && acp?.completedAt != null && (
                  <span className="font-mono tabular-nums shrink-0">用时 {fmtElapsed(acp.completedAt - acp.startedAt)}</span>
                )}
                {acp?.timestamp && <span className="shrink-0">{acp.timestamp}</span>}
              </>
            )}
          </div>
        </div>

        {acp?.plan && acp.plan.length > 0 && (() => {
          const items: TodoItem[] = acp.plan.map((pl, idx) => {
            const rawStatus = (pl.status ?? "").toLowerCase();
            const status: TodoItemStatus =
              rawStatus === "completed" || rawStatus === "done"
                ? "completed"
                : rawStatus === "in_progress" || rawStatus === "in-progress" || rawStatus === "running"
                  ? "in-progress"
                  : rawStatus === "cancelled" || rawStatus === "canceled" || rawStatus === "skipped"
                    ? "cancelled"
                    : "pending";
            return {
              id: `plan-${idx}`,
              title: pl.content,
              status,
              detail: pl.priority || undefined,
            };
          });
          return (
            <div data-slot="execution-plan">
              <TodoList
                items={items}
                title="执行计划"
                collapseOnComplete={!running}
                labels={{
                  title: "执行计划",
                  label: "执行计划",
                  progress: "{completed} / {total} 项已完成",
                  empty: "暂无计划项",
                  pending: "待执行",
                  inProgress: "进行中",
                  completed: "已完成",
                  cancelled: "已取消",
                }}
              />
            </div>
          );
        })()}

        {acp?.usage && <UsagePanel msg={acp} />}

        {/* 等待态已提前 return 胶囊；此处只有到达过 token 的消息 */}
        <>
          {/* 独立思考链面板：与工具调用清晰解耦，流式期顶部 2px 扫光 + 贴底预览，结束后平滑收拢 */}
          {acp.thought && (
            <ReasoningPanel
              messageId={messageId}
              thought={acp.thought}
              thoughtTiming={acp.thoughtTiming}
              isThinkingLive={isThinkingLive}
              userOpen={reasoningOpen}
              onUserOpenChange={setReasoningOpen}
            />
          )}

          {/* 独立工具调用与阶段推进面板：120fps 平滑折叠 + 40ms 阶梯入场 + 语义状态/终端/Diff */}
          {showToolPanel && (
            <ToolActivityPanel
              messageId={messageId}
              tools={regularTools}
              toolStates={toolStates}
              toolSummary={toolSummary}
              progress={progress}
              running={running}
              liveLabel={liveLabel}
              userOpen={activityOpen}
              onUserOpenChange={setActivityOpen}
            />
          )}
          {editedFiles.length > 0 && !running && (
            <TurnDiffViewer
              edits={edits}
              files={editedFiles}
              cwd={cwd}
              className="my-2"
              onOpenChangesModal={() => setTurnChangesOpen(true)}
            />
          )}
          <AssistantMessageBody />
          {running && acp.retryNotice && <RetryNoticeBanner notice={acp.retryNotice} />}
          <AcpContentBlocks blocks={acp.contentBlocks} />
          <AcpSessionArtifacts entries={acp.artifacts} />
          {showTurnStatusBanner && (
            <div
              data-turn-status={acp.turnStatus}
              className={cn(
                "mt-2.5 flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-xs leading-relaxed",
                acp.turnStatus === "error"
                  ? "border-destructive/40 bg-destructive/10 text-destructive"
                  : acp.turnStatus === "interrupted"
                    ? "border-warning/40 bg-warning/10 text-warning"
                    : "border-border bg-muted/40 text-muted-foreground",
              )}
            >
              {acp.turnStatus === "cancelled" ? (
                <Info className="w-3.5 h-3.5 shrink-0" />
              ) : (
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              )}
              <span className="min-w-0 flex-1">
                {acp.turnStatus === "interrupted"
                  ? acp.errorMessage || "本轮任务因服务重启中断，已保留重启前的全部进度；点击继续可接续执行。"
                  : acp.turnStatus === "error"
                    ? `本轮执行失败：${acp.errorMessage || "未知错误"}`
                    : acp.errorMessage || "本轮已停止，以上为停止前保留的部分进度；点击继续可接续当前会话。"}
              </span>
              {canResumeInterrupted && (
                <button
                  type="button"
                  disabled={threadRunning}
                  onClick={() => void onResumeInterrupted?.(acp)}
                  className="ml-auto inline-flex items-center gap-1.5 rounded-md bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground hover:bg-primary/90 transition-colors cursor-pointer disabled:opacity-50 shrink-0"
                  title="自动重连并通过当前会话上下文接续执行"
                >
                  <Play className="w-3 h-3" />
                  <span>继续执行</span>
                </button>
              )}
            </div>
          )}
          {!showTurnStatusBanner && canResumeInterrupted && (
            <div data-turn-status={acp.turnStatus} className="mt-2 flex items-center justify-end">
              <button
                type="button"
                disabled={threadRunning}
                onClick={() => void onResumeInterrupted?.(acp)}
                className="inline-flex items-center gap-1.5 rounded-md bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground hover:bg-primary/90 transition-colors cursor-pointer disabled:opacity-50 shrink-0"
                title="自动重连并通过当前会话上下文接续执行"
              >
                <Play className="w-3 h-3" />
                <span>继续执行</span>
              </button>
            </div>
          )}
          {citations.length > 0 && <Citations citations={citations} idPrefix={`msg-${messageId}`} open={citationsOpen} onOpenChange={setCitationsOpen} />}
          {acp?.content && /Reasoning Cache Expired|referenced reasoning item .* expired/i.test(acp.content) && (
            <div className="mt-2.5 p-3 rounded-lg border border-warning/40 bg-warning/10 flex items-center justify-between gap-3 text-xs">
              <span className="text-foreground">上游服务端思考缓存已超时失效，请开启新会话继续。</span>
              <button
                type="button"
                onClick={() => {
                  if (onNewSession) onNewSession();
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-primary text-primary-foreground text-xs font-medium hover:bg-primary/90 transition-colors cursor-pointer shrink-0"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>立即开启新会话</span>
              </button>
            </div>
          )}
        </>

        {/* 固定 h-7 槽位：bar 的挂载/卸载只换透明度，不挤布局；
            hover 时官方 Floating 模式以 data-floating 浮层盖在卡内 */}
        <div className="flex items-center gap-1 h-7 text-muted-foreground select-none">
          <BranchPickerView />
          {editedFiles.length > 0 && !running && (
            <button
              type="button"
              onClick={() => setTurnChangesOpen(true)}
              className="flex items-center gap-1 px-1.5 py-1 rounded-lg hover:text-foreground hover:bg-muted/80 transition-colors text-[11px]"
              title={`本轮改动了 ${editedFiles.length} 个文件，点击查看/还原`}
            >
              <History className="w-3.5 h-3.5" />
              <span className="tabular-nums">改动 {editedFiles.length}</span>
            </button>
          )}
          <ActionBarPrimitive.Root
            hideWhenRunning
            autohide="not-last"
            autohideFloat="always"
            className="flex items-center gap-1 data-[floating=true]:absolute data-[floating=true]:bottom-2 data-[floating=true]:left-3 data-[floating=true]:z-10 data-[floating=true]:rounded-full data-[floating=true]:border data-[floating=true]:border-border data-[floating=true]:bg-card/95 data-[floating=true]:px-1.5 data-[floating=true]:py-1 data-[floating=true]:shadow-md data-[floating=true]:backdrop-blur"
          >
            <ActionBarPrimitive.Copy asChild>
              <MagneticButton
                strength={0.2}
                onClick={() => {
                  const toCopy = stripGenerativeToolPlaceholders(conclusion || acp?.content || "");
                  if (toCopy) {
                    navigator.clipboard.writeText(toCopy).catch(() => {});
                  }
                }}
                className="p-1.5 rounded-lg hover:text-foreground hover:bg-muted/80 transition-colors cursor-pointer"
                title="复制最终结论"
              >
                <ActionSwap stateKey={isCopied ? "copied" : "idle"}>
                  {isCopied ? <Check className="w-3.5 h-3.5 text-success" /> : <Copy className="w-3.5 h-3.5" />}
                </ActionSwap>
              </MagneticButton>
            </ActionBarPrimitive.Copy>
            <ActionBarPrimitive.Reload asChild>
              <MagneticButton
                strength={0.2}
                className="p-1.5 rounded-lg hover:text-foreground hover:bg-muted/80 transition-colors"
                title="重新生成"
              >
                <RefreshCw className="w-3.5 h-3.5" />
              </MagneticButton>
            </ActionBarPrimitive.Reload>
            {acp.entryId != null && capabilities?.fork === "checkpoint" && onForkAtEntry && (
              <MagneticButton
                strength={0.2}
                onClick={() => void onForkAtEntry(acp.entryId!)}
                className="p-1.5 rounded-lg hover:text-foreground hover:bg-muted/80 transition-colors cursor-pointer"
                title="从此检查点创建分支会话"
              >
                <GitFork className="w-3.5 h-3.5" />
              </MagneticButton>
            )}
            {acp.entryId != null && capabilities?.rewind && onRewindToEntry && (
              <MagneticButton
                strength={0.2}
                onClick={() => void onRewindToEntry(acp.entryId!, false)}
                className="p-1.5 rounded-lg hover:text-foreground hover:bg-muted/80 transition-colors cursor-pointer"
                title={
                  sessionControls?.rewind === "conversation"
                    ? "回溯对话至此检查点（不修改工作区文件）"
                    : sessionControls?.rewind === "files"
                      ? "回滚工作区文件至此检查点"
                      : "回溯至此检查点"
                }
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </MagneticButton>
            )}
          </ActionBarPrimitive.Root>
        </div>
            </MessageBubbleContent>
          </MessageBubble>
        </div>
      </MessageContent>
      <TurnChanges
        open={turnChangesOpen}
        onClose={() => setTurnChangesOpen(false)}
        cwd={cwd ?? null}
        edits={edits}
        files={editedFiles}
      />
    </MessagePrimitive.Root>
  );
});

function formatResetsAt(val: string | number | null | undefined): string | null {
  if (val == null) return null;
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return String(val);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

const SystemMessageView: React.FC = React.memo(() => {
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

const ThreadMessageRouter: React.FC = React.memo(() => {
  const role = useAuiState((s) => s.message.role);
  if (role === "user") return <UserMessageView />;
  if (role === "system") return <SystemMessageView />;
  return <AssistantMessageView />;
});

/** Module-level constant render callback so `ThreadPrimitive.Messages` memoization never breaks. */
const renderThreadMessage = () => <ThreadMessageRouter />;

const ThreadLoadEarlier: React.FC<{ onWillLoadEarlier?: () => void }> = ({ onWillLoadEarlier }) => {
  const visible = useAuiState((s) => s.thread.hasEarlier || s.thread.isLoadingEarlier);
  const loading = useAuiState((s) => s.thread.isLoadingEarlier);
  if (!visible) return null;
  return (
    <div className="flex justify-center pb-4">
      <ThreadPrimitive.LoadEarlier asChild>
        <button
          onClick={() => onWillLoadEarlier?.()}
          className="px-3 py-1.5 rounded-full border border-border bg-card/90 text-xs text-muted-foreground hover:text-primary hover:border-primary/40 shadow-sm transition-colors disabled:opacity-60"
          title="加载更早的历史消息"
        >
          <span className={cn(loading && "animate-pulse")}>
            {loading ? "正在加载…" : "加载更早的消息"}
          </span>
        </button>
      </ThreadPrimitive.LoadEarlier>
    </div>
  );
};

// ---------- root view (composer 由 App 包在同一 Provider 内渲染) ----------

export const AssistantChatView: React.FC<AssistantChatViewProps> = ({
  messages,
  contentReady = true,
  pendingPermissions = [],
  pendingElicitations = [],
  capabilities = null,
  sessionControls = null,
  goal,
  planProposed,
  onApprovePlanProposed,
  onDismissPlanProposed,
  agentName = "Agent",
  agents,
  activeAgentId,
  onSelectAgent,
  onSelectSuggestion,
  connected,
  sessionId,
  sessionError,
  sessionLoading,
  conversationLoadError,
  onRetryConversation,
  onEnsureSession,
  onNewSession,
  cwd,
  extraRoots,
  onGenerativeAction,
  onForkAtEntry,
  onRewindToEntry,
  onResumeInterrupted,
}) => {
  const { viewportRef, contentRef, restoreTo, position, pauseFollowing, preserveReadingPosition, applyPending } =
    useStickToBottom<HTMLDivElement>();
  const [dragOver, setDragOver] = React.useState(false);
  const firstMessageId = useAuiState((s) => s.thread.messages[0]?.id);

  const [messageStore] = React.useState(createChatMessageStore);
  messageStore.sync(messages, pendingPermissions, pendingElicitations);
  React.useLayoutEffect(() => {
    messageStore.flushNotify();
  }, [messageStore, messages, pendingPermissions, pendingElicitations]);

  const callbacksRef = React.useRef({
    onNewSession,
    onGenerativeAction,
    onForkAtEntry,
    onRewindToEntry,
    onResumeInterrupted,
  });
  callbacksRef.current = {
    onNewSession,
    onGenerativeAction,
    onForkAtEntry,
    onRewindToEntry,
    onResumeInterrupted,
  };
  const hasNewSession = Boolean(onNewSession);
  const hasGenerativeAction = Boolean(onGenerativeAction);
  const hasForkAtEntry = Boolean(onForkAtEntry);
  const hasRewindToEntry = Boolean(onRewindToEntry);
  const hasResumeInterrupted = Boolean(onResumeInterrupted);

  const chatViewCtx = React.useMemo<ChatViewContextValue>(
    () => ({
      store: messageStore,
      agentName,
      cwd,
      capabilities,
      sessionControls,
      onNewSession: hasNewSession ? () => callbacksRef.current.onNewSession?.() : undefined,
      onGenerativeAction: hasGenerativeAction
        ? (action) => callbacksRef.current.onGenerativeAction?.(action)
        : undefined,
      onForkAtEntry: hasForkAtEntry
        ? (entryId) => callbacksRef.current.onForkAtEntry?.(entryId)
        : undefined,
      onRewindToEntry: hasRewindToEntry
        ? (entryId, dryRun) => callbacksRef.current.onRewindToEntry?.(entryId, dryRun)
        : undefined,
      onResumeInterrupted: hasResumeInterrupted
        ? (msg) => callbacksRef.current.onResumeInterrupted?.(msg)
        : undefined,
    }),
    [
      messageStore,
      agentName,
      cwd,
      capabilities,
      sessionControls,
      hasNewSession,
      hasGenerativeAction,
      hasForkAtEntry,
      hasRewindToEntry,
      hasResumeInterrupted,
    ],
  );

  const viewKey = useStudioStore(activeKey);
  const boundKey = React.useRef<string | null>(null);
  const boundMessages = React.useRef(messages);

  React.useLayoutEffect(() => {
    // The next layout effect runs after React replaces the old DOM. Snapshot
    // synchronously on navigation while the departing paragraphs still exist.
    const save = () => {
      const key = boundKey.current;
      if (key === null) return;
      boundKey.current = null;
      const scroll = position();
      if (scroll.anchor) {
        const id = scroll.anchor.messageId;
        scroll.anchor.entryId = boundMessages.current.find((message) => message.id === id)?.entryId;
      }
      pauseFollowing();
      useStudioStore.getState().setScroll(key, scroll);
    };
    const unsubscribe = useStudioStore.subscribe((state, previous) => {
      if (activeKey(state) !== activeKey(previous)) save();
    });
    return () => {
      unsubscribe();
      save();
    };
  }, [position, pauseFollowing]);

  React.useLayoutEffect(() => {
    if (!contentReady || viewKey !== activeKey(useStudioStore.getState())) return;
    boundMessages.current = messages;
    if (boundKey.current === viewKey) return;
    const saved = sessionOf(useStudioStore.getState(), viewKey).ui.scroll;
    restoreTo(
      saved && !saved.pinned ? saved.top : null,
      saved?.anchor,
      { settleMs: DEFAULT_RESTORE_SETTLE_WINDOW_MS },
    );
    boundKey.current = viewKey;
  }, [viewKey, contentReady, messages, restoreTo]);

  // assistant-ui may commit a different local slice without changing the
  // outer transcript or the viewport height.
  React.useLayoutEffect(() => {
    if (contentReady) applyPending();
  }, [firstMessageId, contentReady, applyPending]);

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!dragOver) setDragOver(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    if (e.currentTarget.contains(e.relatedTarget as Node)) return;
    setDragOver(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const dt = e.dataTransfer;
    if (!dt) return;
    const internalRefs = decodeDragRefs(dt.getData(ACP_PATH_MIME)) || getActiveDragRefs() || [];
    const files = Array.from(dt.files || []);
    const text = dt.getData("text/plain");
    sendDropToComposer({
      internalRefs: internalRefs.length ? internalRefs : undefined,
      files: files.length ? files : undefined,
      text: text || undefined,
    });
  };

  const fileContextValue = React.useMemo(
    () => (contentReady ? { cwd: cwd ?? null, extraRoots } : null),
    [contentReady, cwd, extraRoots],
  );

  return (
    <ChatViewContext.Provider value={chatViewCtx}>
    <MessageFileContext.Provider value={fileContextValue}>
    <MessageWorkspace.Provider value={contentReady ? cwd ?? null : null}>
    <ThreadPrimitive.Root
      data-slot="af-chat-canvas"
      className="flex-1 flex flex-col min-h-0 bg-background relative overflow-hidden"
      aria-busy={!contentReady}
      onDragOver={handleDragOver}
      onDragEnter={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <WallpaperLayer scope="chat" />
      {dragOver && (
        <div className="absolute inset-0 z-50 flex flex-col items-center justify-center bg-background/85 backdrop-blur-xs border-2 border-dashed border-primary/70 rounded-xl m-2 pointer-events-none transition-all animate-in fade-in duration-150">
          <div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/10 text-primary mb-3 ring-8 ring-primary/5">
            <FolderDown className="w-6 h-6 animate-bounce" />
          </div>
          <span className="text-sm font-semibold text-foreground">松开以引用至 Agent 对话</span>
          <span className="text-xs text-muted-foreground mt-1">支持工作区文件、文件夹 @ 引用及外部文件附件</span>
        </div>
      )}
      {!contentReady && (
        <div role="status" className="absolute inset-0 z-30 grid place-items-center bg-background text-sm text-muted-foreground">
          正在加载会话…
        </div>
      )}
      <MessageScroller
        navigation="rail"
        externalViewportRef={viewportRef}
        autoScroll={false}
        onItemSelect={pauseFollowing}
        showScrollToBottom={false}
        railClassName="right-2.5 z-20"
      >
        <ThreadPrimitive.Viewport
          ref={viewportRef}
          turnAnchor="bottom"
          autoScroll={false}
          scrollToBottomOnInitialize={false}
          scrollToBottomOnRunStart={false}
          scrollToBottomOnThreadSwitch={false}
          tabIndex={0}
          aria-label="会话消息"
          className="group/viewport flex-1 overflow-y-auto [overflow-anchor:none] [scrollbar-gutter:stable] p-4 md:p-6 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        >
          <ThreadPrimitive.Empty>
            {conversationLoadError ? (
              <div className="max-w-2xl mx-auto pt-[12vh] pb-8">
                <div
                  role="alert"
                  className="rounded-xl border border-destructive/40 bg-destructive/10 p-5 space-y-3 text-sm"
                >
                  <div className="flex items-start gap-3">
                    <AlertTriangle className="w-5 h-5 text-destructive shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-1">
                      <div className="font-semibold text-foreground">会话内容加载失败</div>
                      <p className="text-xs text-muted-foreground leading-relaxed">
                        历史记录未能从本地服务端同步过来（数据仍保存在本地数据库中，并未丢失）。
                      </p>
                      <pre className="mt-2 rounded-md border border-border/60 bg-background/80 px-2.5 py-2 text-[11px] font-mono text-destructive whitespace-pre-wrap break-all">
                        {conversationLoadError}
                      </pre>
                    </div>
                  </div>
                  <div className="flex items-center justify-end gap-2 pt-1">
                    {onRetryConversation && (
                      <Button type="button" size="sm" variant="outline" onClick={onRetryConversation}>
                        <RefreshCw className="w-3.5 h-3.5" />
                        重试加载
                      </Button>
                    )}
                    {onNewSession && (
                      <Button type="button" size="sm" onClick={onNewSession}>
                        <Plus className="w-3.5 h-3.5" />
                        新建会话
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              <AssistantWelcome
                agentName={agentName}
                agents={agents}
                activeAgentId={activeAgentId}
                onSelectAgent={onSelectAgent}
                onSelectSuggestion={onSelectSuggestion}
                connected={connected}
                sessionId={sessionId}
                sessionError={sessionError}
                sessionLoading={sessionLoading}
                onEnsureSession={onEnsureSession}
                cwd={cwd}
              />
            )}
          </ThreadPrimitive.Empty>
          <div ref={contentRef} className="max-w-3xl xl:max-w-4xl 2xl:max-w-5xl mx-auto space-y-6">
            {goal && (
              <div className="rounded-xl border border-border bg-card/80 px-3.5 py-2.5 flex items-start gap-2.5 text-xs">
                <Target className="w-3.5 h-3.5 text-primary shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">当前目标</div>
                  <div className="text-foreground leading-relaxed break-words">{goal}</div>
                </div>
              </div>
            )}
            {planProposed && (
              <div
                data-testid="plan-proposed-card"
                className="rounded-xl border border-border bg-card/90 px-3.5 py-3 space-y-2.5 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-medium text-foreground">
                    <FileCode2 className="w-3.5 h-3.5 text-primary shrink-0" />
                    <span>提议的执行方案</span>
                  </div>
                  {(onApprovePlanProposed || onDismissPlanProposed) && (
                    <div className="flex items-center gap-1.5 shrink-0">
                      {onDismissPlanProposed && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => void onDismissPlanProposed()}
                        >
                          忽略
                        </Button>
                      )}
                      {onApprovePlanProposed && (
                        <Button
                          type="button"
                          size="xs"
                          variant="default"
                          onClick={() => void onApprovePlanProposed()}
                        >
                          批准并执行
                        </Button>
                      )}
                    </div>
                  )}
                </div>
                <div className="max-h-60 overflow-y-auto overscroll-contain text-muted-foreground">
                  <AcpStandaloneMarkdown content={planProposed} />
                </div>
              </div>
            )}
            <ThreadLoadEarlier onWillLoadEarlier={preserveReadingPosition} />
            <ThreadPrimitive.Messages>
              {renderThreadMessage}
            </ThreadPrimitive.Messages>
          </div>
          <ThreadPrimitive.ViewportFooter className="max-w-3xl xl:max-w-4xl 2xl:max-w-5xl mx-auto sticky bottom-0 z-10 flex justify-center pointer-events-none h-0 overflow-visible">
            <ThreadPrimitive.ScrollToBottom asChild behavior="instant">
              <Button
                variant="default"
                size="sm"
                data-testid="scroll-to-bottom"
                onClick={() => restoreTo(null)}
                className="absolute bottom-4 h-9 pointer-events-auto rounded-full border border-primary bg-primary px-4 text-sm font-medium text-primary-foreground shadow-lg hover:bg-primary/90 hover:text-primary-foreground disabled:invisible group-data-[stick-pinned=true]/viewport:invisible group-data-[stick-pinned=true]/viewport:pointer-events-none"
              >
                <ArrowDown className="size-4 text-primary-foreground" />
                跳到最新
              </Button>
            </ThreadPrimitive.ScrollToBottom>
          </ThreadPrimitive.ViewportFooter>
        </ThreadPrimitive.Viewport>
      </MessageScroller>
    </ThreadPrimitive.Root>
    </MessageWorkspace.Provider>
    </MessageFileContext.Provider>
    </ChatViewContext.Provider>
  );
};

export const AssistantLoadingSkeleton: React.FC = () => (
  <div className="space-y-2 py-1 max-w-3xl xl:max-w-4xl 2xl:max-w-5xl mx-auto">
    <Skeleton className="h-3.5 w-[92%]" />
    <Skeleton className="h-3.5 w-[78%]" />
    <Skeleton className="h-3.5 w-[64%]" />
  </div>
);
