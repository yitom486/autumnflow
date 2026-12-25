import type { ReadingAnchor } from "@/lib/scroll-follow";
import type { AcpAgentQuota } from "@yitom/acp-client";
import type { Attachment } from "@/lib/universal-api";
import type { QueuedPrompt } from "@/lib/threads";
import type { AgentSlice } from "./agentSlice";
import type { PrefsSlice } from "./prefsSlice";
import type { SessionSlice } from "./sessionSlice";
import type { UiSlice } from "./uiSlice";
import type { WorkspaceSlice } from "./workspaceSlice";

export type { QueuedPrompt };

export interface ModeState {
  currentModeId?: string;
  availableModes?: Array<{ id: string; name?: string }>;
}

export interface UsageState {
  used: number;
  size: number;
  cost?: { amount: number; currency: string };
  costScope?: "session";
  /**
   * Prompt-cache counters (agent 透传、有则显示，绝不编造）。
   * used/size 为上下文快照；结束响应的本轮累计计数独立保留，不能覆盖 used。
   */
  cachedTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  thoughtTokens?: number;
  cachedWriteTokens?: number;
  /** 提示词总量（新增输入 + 缓存命中）；缓存命中率的分母 */
  promptTokens?: number;
  /** 缓存命中率 0~1（agent 侧口径优先，UI 仅在缺失时自行折算） */
  cacheHitRate?: number;
  sessionInputTokens?: number;
  sessionOutputTokens?: number;
  sessionTotalTokens?: number;
}

export interface RecentWorkspace {
  path: string;
  name: string;
  lastOpened: number;
}

export interface AgentPrefs {
  /** configId -> value (model / thinking / permission / 其他透传项) */
  configValues?: Record<string, unknown>;
  /** Grouped model family + effort selection (e.g. Gemini Neon + Extra) */
  modelVariant?: { family: string; effort: string | null } | null;
  /** 无 model config 时的 fallback: models.currentModelId / catalog modelId */
  fallbackModelId?: string;
  /** modes.currentModeId */
  modeId?: string;
  /** 宿主侧审批策略（全自动 / 只读自动 / 人工审批） */
  approvalMode?: "auto_all" | "auto_readonly" | "ask";
  updatedAt: number;
}

/** 会话里纯客户端本地视图状态：展开了哪张卡、滚到哪、翻了几页。 */
export interface SessionUi {
  /** 卡片 / 折叠区的展开状态，按 `${messageId}:${区块}` 记。 */
  open: Record<string, boolean>;
  /** 切走时的滚动位置；null = 还没离开过，贴底。 */
  scroll: { top: number; pinned: boolean; anchor?: ReadingAnchor } | null;
  /** 保留手动加载的历史页，切回会话时才能恢复到同一段消息。 */
  visibleMessageCount?: number;
}

/**
 * 纯客户端会话 UI 槽位（每个 conversationId 一格，未落盘的草稿视图用 `""`）。
 *
 * 所有服务端权威事实（消息、流式 turn、队列、审批、用量、模式、配置项、命令目录）
 * 统一由 SQLite Durable Kernel + Chord 托管，禁止在此镜像复制。
 */
export interface SessionState {
  /** Created only after an explicit open, kept alive while switching conversations. */
  terminal?: SessionTerminal;
  /** 输入框草稿。 */
  draft: string;
  /** 本地待发送附件与 @ 引用。 */
  attachments: Attachment[];
  /** 折叠状态、滚动锚点、本地分页窗口。 */
  ui: SessionUi;
}

export interface SessionTerminal {
  id: number;
  storageKey: string;
  restoreFrom?: string;
  open: boolean;
  floating: boolean;
  height?: number;
  lastActiveAt?: number;
  request?: { cwd: string | null; command?: string };
}

/** 会话 UI 键：Durable conversationId 字符串；未建会话的草稿视图用 `""`。 */
export type SessionKey = string;

/** Session metadata the agent reports (`session_info_update`) or the app derives. */
export interface SessionInfo {
  title?: string | null;
  /** Agent-specific goal text (`_meta.goal`), shown as-is. */
  goal?: string | null;
  updatedAt?: string | null;
}

/** Account quota / rate limits of the active agent (same contract as the gateway). */
export type QuotaState = AcpAgentQuota;

/**
 * The slim studio store — strictly client-local UI state.
 * Each slice owns one local concern; server state comes from Chord hooks.
 */
export type StudioState = AgentSlice &
  SessionSlice &
  WorkspaceSlice &
  PrefsSlice &
  UiSlice & {
    /** Full reset (tests / logout flows). */
    resetStudio: () => void;
  };
