import React from "react";
import { TerminalContextChip } from "./TerminalContextChip";
import {
  ActionBarPrimitive,
  BranchPickerPrimitive,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useAui,
  useAuiState,
  type ToolCallMessagePartProps,
} from "@assistant-ui/react";
import {
  ArrowDown,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Pencil,
  Play,
  RefreshCw,
  Bot,
  User,
  Info,
  Plus,
  GitFork,
  RotateCcw,
  AlertTriangle,
  Target,
  FileCode2,
  FolderDown,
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
import {
  ToolActivityPanel,
  synthesizeActiveToolsLabel,
} from "@/components/assistant/ToolActivityPanel";
import {
  turnEdits,
  summarizeTurnFileChanges,
} from "@/lib/turn-edits-summary";
const TurnChangesLazy = React.lazy(() =>
  import("@/components/assistant/TurnChanges").then((m) => ({ default: m.TurnChanges })),
);
const TurnDiffViewerLazy = React.lazy(() =>
  import("@/components/assistant/TurnDiffViewer").then((m) => ({ default: m.TurnDiffViewer })),
);
import {
  MessageAvatar,
  MessageBubble,
  MessageBubbleContent,
  MessageContent,
} from "@/components/agents/message";
import type { WidgetTool } from "@/components/assistant/AcpToolWidgets";
import { isGenerativeTool, resolveGenerativeToolName } from "@/components/assistant/generative-tool-matcher";
import { stripGenerativeToolPlaceholders } from "@/components/assistant/generative-placeholders";
import type { GenerativeCardAction } from "@/lib/present-result";
import type {
  ChecklistCard,
  DecisionCard,
  MetricsCard,
  PromptFormCard,
} from "@/components/assistant/GenerativeCards";
import type { ReactArtifactCardProps } from "@/components/assistant/ReactArtifactCard";
import type { EditorialDiagramCardProps } from "@/components/assistant/EditorialDiagramCard";

const AcpGenerativeToolCardLazy = React.lazy(() =>
  import("@/components/assistant/toolkit").then((m) => ({ default: m.AcpGenerativeToolCard })),
);
const LazyDecisionCard = React.lazy(() =>
  import("@/components/assistant/GenerativeCards").then((m) => ({ default: m.DecisionCard })),
);
const LazyChecklistCard = React.lazy(() =>
  import("@/components/assistant/GenerativeCards").then((m) => ({ default: m.ChecklistCard })),
);
const LazyMetricsCard = React.lazy(() =>
  import("@/components/assistant/GenerativeCards").then((m) => ({ default: m.MetricsCard })),
);
const LazyPromptFormCard = React.lazy(() =>
  import("@/components/assistant/GenerativeCards").then((m) => ({ default: m.PromptFormCard })),
);
const LazyReactArtifactCard = React.lazy(() =>
  import("@/components/assistant/ReactArtifactCard").then((m) => ({ default: m.ReactArtifactCard })),
);
const LazyEditorialDiagramCard = React.lazy(() =>
  import("@/components/assistant/EditorialDiagramCard").then((m) => ({
    default: m.EditorialDiagramCard,
  })),
);

const lazyStudioGenerativeUIComponents = {
  DecisionCard: (props: React.ComponentProps<typeof DecisionCard>) => (
    <React.Suspense fallback={null}>
      <LazyDecisionCard {...props} />
    </React.Suspense>
  ),
  ChecklistCard: (props: React.ComponentProps<typeof ChecklistCard>) => (
    <React.Suspense fallback={null}>
      <LazyChecklistCard {...props} />
    </React.Suspense>
  ),
  MetricsCard: (props: React.ComponentProps<typeof MetricsCard>) => (
    <React.Suspense fallback={null}>
      <LazyMetricsCard {...props} />
    </React.Suspense>
  ),
  PromptFormCard: (props: React.ComponentProps<typeof PromptFormCard>) => (
    <React.Suspense fallback={null}>
      <LazyPromptFormCard {...props} />
    </React.Suspense>
  ),
  ReactArtifactCard: (props: ReactArtifactCardProps) => (
    <React.Suspense fallback={null}>
      <LazyReactArtifactCard {...props} />
    </React.Suspense>
  ),
  EditorialDiagramCard: (props: EditorialDiagramCardProps) => (
    <React.Suspense fallback={null}>
      <LazyEditorialDiagramCard {...props} />
    </React.Suspense>
  ),
};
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
  isToolActive,
  resolveSettledToolStatus,
  toolActivityStatus,
  TOOL_ACTIVITY_LABELS,
} from "@/components/assistant/tool-widget-utils";
import type { Message } from "@/lib/message-types";
import type { AgentSummary, PendingElicitation, PendingPermission } from "@/lib/universal-api";
import type { AgentCapabilitiesView, AgentSessionControlsView } from "../../../shared/contracts";
import { partitionTurnContent } from "@/lib/threads";
import { activeKey, sessionOf, useStudioStore } from "@/stores/useStudioStore";
import { DEFAULT_RESTORE_SETTLE_WINDOW_MS, useStickToBottom } from "@/hooks/useStickToBottom";
import { resetStreamPacing } from "@/lib/scroll-follow";
import { WallpaperLayer } from "@/components/universal/WallpaperLayer";
import { cn } from "@/lib/utils";
import { useCopy } from "@/lib/hooks/use-copy";
import { MessageScroller } from "@/components/primitives/MessageScroller";
import { ActionSwap, MagneticButton } from "@/components/atoms/MotionButtons";
import { Citations, type CitationItem } from "@/components/primitives/Citations";
import { ACP_PATH_MIME, decodeDragRefs, getActiveDragRefs } from "@/lib/composer-drop";
import { sendDropToComposer } from "@/lib/composer-bridge";
import {
  ChatViewContext,
  createChatMessageStore,
  useActivePendingElicitations,
  useActivePendingPermissions,
  useChatMessage,
  useIsLatestChatMessage,
  useOptionalSessionDisclosure,
  useSessionDisclosure,
  type ChatViewContextValue,
} from "./chat-view-store";
import {
  AssistantWelcome,
  RetryNoticeBanner,
  SystemMessageView,
  ThinkingStateCapsule,
  UsagePanel,
} from "./AssistantChatWidgets";

export interface AssistantChatViewProps {
  /** Durable + live messages projected from Chord ConversationView. */
  messages: Message[];
  /** True once the conversation renderer is bound to the currently selected session. */
  contentReady?: boolean;
  /** Present while older pages are loading behind a readable tail preview. */
  onCancelRestore?: () => void;
  onLoadNewer?: () => Promise<void>;
  onJumpToLatest?: () => void;
  historyLoading?: boolean;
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

const MAX_SEEN_MESSAGE_IDS = 500;
const seenMessageIds = new Set<string>();

type AcpToolCall = WidgetTool;

// ---------- messages ----------

function pendingGenerativeToolHint(tool: WidgetTool): string {
  const norm = resolveGenerativeToolName(tool);
  if (norm === "render_editorial_diagram") return "正在生成出版级矢量图表…";
  if (norm === "render_react_sandbox") return "正在加载沙箱组件…";
  if (norm === "present_gen_ui" || norm === "patch_gen_ui") return "正在加载声明式交互视图…";
  if (norm === "prompt_form") return "正在构建交互表单…";
  return "正在接收卡片数据…";
}

const AssistantInlineToolPart: React.FC<ToolCallMessagePartProps> = React.memo(({ toolCallId }) => {
  const messageId = useAuiState((s) => s.message.id);
  const { onGenerativeAction } = React.useContext(ChatViewContext);
  const msg = useChatMessage(messageId);
  const tc = msg?.toolCalls?.find((t) => t.id === toolCallId);
  if (!tc || !isGenerativeTool(tc)) return null;
  const fallbackHint = pendingGenerativeToolHint(tc);
  return (
    <React.Suspense fallback={<div role="status" className="my-2 text-xs text-muted-foreground">{fallbackHint}</div>}>
      <AcpGenerativeToolCardLazy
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
    </React.Suspense>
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
    components: lazyStudioGenerativeUIComponents,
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
  seenAt || (id && seenMessageIds.has(id)) ? "" : "animate-message-fade-in";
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
    <MessagePrimitive.Root className="flex flex-col items-end">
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
  const [changesOpen, setChangesOpen] = useSessionDisclosure(`${messageId}:changes`);

  const { progress, conclusion } = React.useMemo(
    () => partitionTurnContent(acp?.content || "", acp?.progressContent, (acp?.toolCalls?.length ?? 0) > 0),
    [acp?.content, acp?.progressContent, acp?.toolCalls]
  );

  const copyableText = React.useMemo(
    () => stripGenerativeToolPlaceholders(conclusion || acp?.content || ""),
    [conclusion, acp?.content],
  );
  const copyableTextRef = React.useRef(copyableText);
  copyableTextRef.current = copyableText;
  const writeAssistantClipboard = React.useCallback(async () => {
    const text = copyableTextRef.current;
    if (!text) throw new Error("Nothing to copy");
    if (window.autumnflow?.workbench?.copyText) {
      await window.autumnflow.workbench.copyText(text);
    } else if (navigator.clipboard) {
      await navigator.clipboard.writeText(text);
    } else {
      throw new Error("Clipboard API unavailable");
    }
  }, []);
  const { copied: isCopied, copy: handleCopyAssistant } = useCopy({
    onCopy: writeAssistantClipboard,
  });

  // 本轮实际改动过的文件与增删行预统计（兼容标准 ACP diff、Codex changes、Antigravity edit/write 等），去重保序。
  const edits = React.useMemo(() => turnEdits(acp?.toolCalls ?? [], cwd), [acp?.toolCalls, cwd]);
  const fileSummaries = React.useMemo(
    () => summarizeTurnFileChanges(acp?.toolCalls ?? [], cwd),
    [acp?.toolCalls, cwd],
  );
  const editedFiles = React.useMemo(
    () => Array.from(new Set([...fileSummaries.map((s) => s.path), ...edits.keys()])),
    [fileSummaries, edits],
  );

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
  const focusSummary = acp?.focusSummary?.trim() || null;
  const synthesizedActiveLabel = React.useMemo(
    () => synthesizeActiveToolsLabel(activeTools),
    [activeTools],
  );
  const liveLabel = toolStates.includes("approval")
    ? "正在等待工具审批"
    : focusSummary
      ? focusSummary
      : synthesizedActiveLabel
        ? synthesizedActiveLabel
        : acp?.statusHint || "正在执行工具…";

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
    Boolean(focusSummary) ||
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
    if (focusSummary) {
      return focusSummary.length > 36 ? `${focusSummary.slice(0, 34)}…` : focusSummary;
    }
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
  }, [focusSummary, acp?.statusHint]);

  // If this is an orphan/synthetic message id without backing in store, never render a phantom hanging capsule
  if (!acp && !running) {
    return null;
  }
  // 首 token 到达前：无正文、无思考、无工具调用、无阶段焦点。
  // 不渲染整张卡（空卡会被骨架屏撑成又高又窄），只给一行紧凑状态胶囊。
  const awaitingFirstToken =
    running &&
    Boolean(acp) &&
    !acp?.content &&
    !acp?.thought &&
    !focusSummary &&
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
    !focusSummary &&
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
      className={cn(
        "w-full group",
        // Do NOT apply content-visibility:auto inside this [overflow-anchor:none] viewport:
        // unmeasured historical replies collapse to intrinsic placeholders after a session switch
        // and explode mid-scroll during index-rail jumps, pushing targets thousands of pixels off.
        enterAnimation(messageId, acp?.seenAt),
      )}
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
            const rawStatus = (pl.status ?? "").trim().toLowerCase();
            const isRawActive =
              rawStatus === "in_progress" ||
              rawStatus === "in-progress" ||
              rawStatus === "inprogress" ||
              rawStatus === "running" ||
              rawStatus === "active";
            const isRawPaused = rawStatus === "paused" || rawStatus === "interrupted";
            let status: TodoItemStatus;
            if (rawStatus === "completed" || rawStatus === "done" || rawStatus === "complete") {
              status = "completed";
            } else if (isRawActive) {
              if (running) {
                status = "in-progress";
              } else if (acp.turnStatus === "cancelled" || acp.turnStatus === "error") {
                status = "cancelled";
              } else {
                status = "paused";
              }
            } else if (isRawPaused) {
              status =
                !running && (acp.turnStatus === "cancelled" || acp.turnStatus === "error")
                  ? "cancelled"
                  : "paused";
            } else if (
              rawStatus === "cancelled" ||
              rawStatus === "canceled" ||
              rawStatus === "skipped" ||
              rawStatus === "failed"
            ) {
              status = "cancelled";
            } else {
              status = "pending";
            }
            const pausedDetail =
              status === "paused"
                ? acp.turnStatus === "interrupted"
                  ? "已中断"
                  : "已暂停"
                : undefined;
            return {
              id: `plan-${idx}`,
              title: pl.content,
              status,
              detail: pl.priority || pausedDetail,
            };
          });
          return (
            <div data-slot="execution-plan">
              <TodoList
                items={items}
                title="执行计划"
                active={running}
                collapseOnComplete={!running}
                labels={{
                  title: "执行计划",
                  label: "执行计划",
                  progress: "{completed} / {total} 项已完成",
                  empty: "暂无计划项",
                  pending: "待执行",
                  inProgress: "进行中",
                  paused: "已暂停",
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
              focusSummary={focusSummary}
              hasStructuredOverview={Boolean(focusSummary || (acp.plan && acp.plan.length > 0))}
              startedAt={acp.startedAt}
              completedAt={acp.completedAt}
              running={running}
              liveLabel={liveLabel}
              userOpen={activityOpen}
              onUserOpenChange={setActivityOpen}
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
          {editedFiles.length > 0 && (
            <React.Suspense fallback={null}>
              <TurnDiffViewerLazy
                edits={edits}
                files={editedFiles}
                fileSummaries={fileSummaries}
                running={running}
                cwd={cwd}
                open={changesOpen}
                onOpenChange={setChangesOpen}
                className="mt-2.5"
                onOpenChangesModal={() => setTurnChangesOpen(true)}
              />
            </React.Suspense>
          )}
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
            hover 时官方 Floating 模式以 data-floating 浮层盖在卡内。
            不再对整条 ActionBar 传 hideWhenRunning，避免流式期间隐藏当前与历史气泡的复制按钮；
            仅对会改写轮次的重新生成/分支/回溯按钮在运行期隐藏。 */}
        <div className="flex items-center gap-1 h-7 text-muted-foreground select-none">
          <BranchPickerView />
          <ActionBarPrimitive.Root
            autohide="not-last"
            autohideFloat="always"
            className="flex items-center gap-1 data-[floating=true]:absolute data-[floating=true]:bottom-2 data-[floating=true]:left-3 data-[floating=true]:z-10 data-[floating=true]:rounded-full data-[floating=true]:border data-[floating=true]:border-border data-[floating=true]:bg-card/95 data-[floating=true]:px-1.5 data-[floating=true]:py-1 data-[floating=true]:shadow-md data-[floating=true]:backdrop-blur"
          >
            <MagneticButton
              strength={0.2}
              disabled={!copyableText}
              data-copied={isCopied ? "true" : undefined}
              onClick={() => {
                if (copyableText) void handleCopyAssistant();
              }}
              className="p-1.5 rounded-lg hover:text-foreground hover:bg-muted/80 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              title={running ? "复制当前已生成内容" : "复制最终结论"}
              aria-label={running ? "复制当前已生成内容" : "复制最终结论"}
            >
              <ActionSwap stateKey={isCopied ? "copied" : "idle"}>
                {isCopied ? <Check className="w-3.5 h-3.5 text-success" /> : <Copy className="w-3.5 h-3.5" />}
              </ActionSwap>
            </MagneticButton>
            {!threadRunning && (
              <>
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
              </>
            )}
          </ActionBarPrimitive.Root>
        </div>
            </MessageBubbleContent>
          </MessageBubble>
        </div>
      </MessageContent>
      {turnChangesOpen && (
        <React.Suspense fallback={null}>
          <TurnChangesLazy
            open={turnChangesOpen}
            onClose={() => setTurnChangesOpen(false)}
            cwd={cwd ?? null}
            edits={edits}
            files={editedFiles}
          />
        </React.Suspense>
      )}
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

/**
 * Computes the last message id expected in assistant-ui's thread after
 * `convertAcpMessages` folds consecutive identical system messages.
 */
function expectedLastThreadMessageId(messages: readonly Message[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === "system" && i > 0) {
      const prev = messages[i - 1];
      if (prev.role === "system" && prev.content?.trim() === msg.content?.trim()) {
        continue;
      }
    }
    return msg.id;
  }
  return undefined;
}

/**
 * True only when an active assistant turn is actually producing incremental output
 * (text, reasoning, tool cards, plan, artifacts, blocks, or images).
 * Idle transcripts and pre-first-token waiting states (`awaitingFirstToken`) snap
 * synchronously without spring scroll animation so switching back never slides
 * downward across lazy hydration waves.
 */
function hasActiveStreamOutput(messages: readonly Message[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== "assistant" || !msg.isStreaming) continue;
    return Boolean(
      msg.content ||
        msg.thought ||
        (msg.toolCalls && msg.toolCalls.length > 0) ||
        (msg.plan && msg.plan.length > 0) ||
        (msg.artifacts && msg.artifacts.length > 0) ||
        (msg.contentBlocks && msg.contentBlocks.length > 0) ||
        (msg.images && msg.images.length > 0),
    );
  }
  return false;
}

export const AssistantChatView: React.FC<AssistantChatViewProps> = ({
  messages,
  contentReady = true,
  onCancelRestore,
  onLoadNewer,
  onJumpToLatest,
  historyLoading,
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
  const aui = useAui();
  const canLoadEarlier = useAuiState((s) => s.thread.hasEarlier && !s.thread.isLoadingEarlier);
  const detached = React.useRef(false);
  detached.current = !!onLoadNewer;
  function loadEdge(direction: "before" | "after"): void {
    if (historyLoading || onCancelRestore || !contentReady) return;
    if (direction === "before" && canLoadEarlier) {
      preserveReadingPosition();
      void aui.thread().loadEarlier();
    } else if (direction === "after" && onLoadNewer) {
      preserveReadingPosition();
      void onLoadNewer();
    }
  }
  const liveStreamOutput = React.useMemo(() => hasActiveStreamOutput(messages), [messages]);
  const { viewportRef, contentRef, restoreTo, position, pauseFollowing, preserveReadingPosition, applyPending } =
    useStickToBottom<HTMLDivElement>({ smoothFollow: liveStreamOutput, onHistoryEdge: loadEdge });
  const [dragOver, setDragOver] = React.useState(false);
  const firstMessageId = useAuiState((s) => s.thread.messages[0]?.id);
  const lastAuiMessageId = useAuiState((s) => s.thread.messages[s.thread.messages.length - 1]?.id);
  const auiMessageCount = useAuiState((s) => s.thread.messages.length);
  const expectedLastId = React.useMemo(() => expectedLastThreadMessageId(messages), [messages]);
  const threadCommitted =
    expectedLastId === undefined
      ? auiMessageCount === 0
      : lastAuiMessageId === expectedLastId;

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
  const previewKey = React.useRef<string | null>(null);
  const readingKey = React.useRef<string | null>(null);
  React.useLayoutEffect(() => {
    if (onJumpToLatest) {
      readingKey.current = viewKey;
    } else if (readingKey.current === viewKey && contentReady && threadCommitted) {
      readingKey.current = null;
      restoreTo(null, undefined, { settleMs: DEFAULT_RESTORE_SETTLE_WINDOW_MS });
    } else if (readingKey.current !== viewKey) {
      readingKey.current = null;
    }
  }, [viewKey, onJumpToLatest, contentReady, threadCommitted, restoreTo]);
  const restoring = !!onCancelRestore;
  const keepReading = () => {
    if (!onCancelRestore || viewKey !== activeKey(useStudioStore.getState())) return;
    // Keep the user's current viewport when the outstanding page arrives.
    boundKey.current = viewKey;
    boundMessages.current = messages;
    previewKey.current = null;
    onCancelRestore();
  };

  React.useLayoutEffect(() => {
    // The next layout effect runs after React replaces the old DOM. Snapshot
    // synchronously on navigation while the departing paragraphs still exist.
    const save = () => {
      previewKey.current = null;
      const key = boundKey.current;
      if (key === null) return;
      boundKey.current = null;
      for (const message of boundMessages.current) {
        markMessageSeen(message.id);
      }
      const scroll = position(detached.current);
      if (scroll.anchor) {
        const id = scroll.anchor.messageId;
        scroll.anchor.entryId = boundMessages.current.find((message) => message.id === id)?.entryId;
      }
      pauseFollowing();
      resetStreamPacing();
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
    if (boundKey.current === viewKey) {
      boundMessages.current = messages;
      return;
    }
    // Wait until useExternalStoreRuntime's useEffect has committed the target
    // conversation's messages into assistant-ui; otherwise restoreTo snaps the
    // departing session's DOM and burns the settle window before the new DOM mounts.
    if (!threadCommitted) return;
    if (restoring) {
      // Do not bind the provisional tail. Navigating away now must preserve
      // the original bookmark, not replace it with the preview's scrollTop.
      if (previewKey.current !== viewKey) restoreTo(null);
      previewKey.current = viewKey;
      return;
    }
    boundMessages.current = messages;
    const restore = () => {
      const state = useStudioStore.getState();
      if (activeKey(state) !== viewKey || boundKey.current === viewKey) return;
      previewKey.current = null;
      const saved = sessionOf(state, viewKey).ui.scroll;
      restoreTo(
        saved && !saved.pinned ? saved.top : null,
        saved?.anchor,
        { settleMs: DEFAULT_RESTORE_SETTLE_WINDOW_MS },
      );
      boundKey.current = viewKey;
    };
    if (previewKey.current !== viewKey) {
      restore();
      return;
    }
    // assistant-ui preserves the preview's viewport on prepend even with
    // autoScroll off. Apply the bookmark after its first-message layout effect.
    const frame = requestAnimationFrame(restore);
    return () => cancelAnimationFrame(frame);
  }, [viewKey, contentReady, restoring, threadCommitted, firstMessageId, messages, restoreTo]);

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
      {restoring && (
        <div className="absolute inset-x-0 top-2 z-30 flex justify-center pointer-events-none">
          <div className="pointer-events-auto flex items-center gap-2 rounded-lg border border-border bg-card px-2 py-1 text-xs text-muted-foreground">
            <span role="status">正在恢复阅读位置…</span>
            <Button size="xs" variant="outline" onClick={keepReading}>留在最新</Button>
          </div>
        </div>
      )}
      <MessageScroller
        navigation="rail"
        externalViewportRef={viewportRef}
        autoScroll={false}
        onItemSelect={() => { keepReading(); pauseFollowing(); }}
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
          onWheelCapture={restoring ? (e) => { if (!e.ctrlKey && e.deltaY) keepReading(); } : undefined}
          onTouchMoveCapture={restoring ? keepReading : undefined}
          onPointerDownCapture={restoring ? (e) => { if (e.target === e.currentTarget) keepReading(); } : undefined}
          onKeyDownCapture={restoring ? (e) => {
            if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(e.key)) keepReading();
          } : undefined}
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
            {onLoadNewer && (
              <div className="flex justify-center pb-14">
                <Button variant="outline" size="sm" disabled={historyLoading} onClick={() => loadEdge("after")}>
                  加载较新的消息
                </Button>
              </div>
            )}
          </div>
          <ThreadPrimitive.ViewportFooter className="max-w-3xl xl:max-w-4xl 2xl:max-w-5xl mx-auto sticky bottom-0 z-10 flex justify-center pointer-events-none h-0 overflow-visible">
            {onLoadNewer ? (
              <Button
                size="sm"
                data-testid="scroll-to-bottom"
                className="absolute bottom-4 h-9 pointer-events-auto rounded-full px-4 shadow-lg"
                onClick={onJumpToLatest}
              >
                <ArrowDown className="size-4" />跳到最新
              </Button>
            ) : (
              <Button
                type="button"
                variant="default"
                size="sm"
                data-testid="scroll-to-bottom"
                onClick={() => { onJumpToLatest?.(); restoreTo(null); }}
                className="absolute bottom-4 h-9 pointer-events-auto rounded-full border border-primary bg-primary px-4 text-sm font-medium text-primary-foreground shadow-lg hover:bg-primary/90 hover:text-primary-foreground group-data-[stick-pinned=true]/viewport:invisible group-data-[stick-pinned=true]/viewport:pointer-events-none group-data-[stick-away=false]/viewport:invisible group-data-[stick-away=false]/viewport:pointer-events-none"
              >
                <ArrowDown className="size-4 text-primary-foreground" />
                跳到最新
              </Button>
            )}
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
