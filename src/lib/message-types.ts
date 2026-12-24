/** 前端统一消息模型（store / assistant-ui 适配 / 线程持久化共用）。 */
export interface Message {
  id: string;
  role: "user" | "assistant" | "system";
  /** Durable SQLite entry ID (for checkpoint fork/rewind). */
  entryId?: number;
  /** Accepted mid-turn user message, identified independently of its text. */
  steer?: { turnId: string; requestId: string };
  /** Structured notice kind (`af.notice`) for quota/retry/error banners. */
  noticeKind?: "quota" | "retry" | "error" | "info";
  /** Optional epoch ms when a rate-limit / quota notice resets. */
  resetsAt?: number | null;
  /** System entry kind (`compaction` / `rewind` / custom). */
  systemKind?: string | null;
  stopReason?: string | null;
  /** Durable terminal status of a settled assistant turn (`af.turn`). */
  turnStatus?: "done" | "cancelled" | "error" | "interrupted";
  errorMessage?: string | null;
  /** Idempotent server turn id (assistant attempts); used for reconnect. */
  turnId?: string;
  content: string;
  /** Original non-text prompt parts for attachment previews and resends. */
  promptAttachments?: import("../../shared/durable-types").DurablePromptBlock[];
  terminalContexts?: import("../../shared/terminal-context").TerminalContext[];
  /** 中间阶段执行过程文本（多阶段/工具调用时自动收拢折叠，正文区仅展示最终结论）。 */
  progressContent?: string;
  thought?: string;
  contentBlocks?: import("@agentclientprotocol/sdk").ContentBlock[];
  artifacts?: import("../../shared/acp-session-state").SessionArtifact[];
  plan?: Array<{ content: string; priority?: string; status?: string }>;
  usage?: {
    used: number;
    size: number;
    cost?: { amount: number; currency: string };
    costScope?: "session";
    /** 可选的缓存/输入/输出计数（agent 下发才有，UsagePanel 按需显示）。 */
    cachedTokens?: number;
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    thoughtTokens?: number;
    cachedWriteTokens?: number;
    promptTokens?: number;
    cacheHitRate?: number;
    sessionInputTokens?: number;
    sessionOutputTokens?: number;
    sessionTotalTokens?: number;
  };
  model?: string;
  mode?: string;
  timestamp: string;
  toolCalls?: Array<{
    id: string;
    title: string;
    kind?: string;
    status: "pending" | "in_progress" | "running" | "completed" | "failed" | "cancelled";
    /** Client-observed wall clock (epoch ms): first sighting / terminal update. */
    startedAt?: number;
    completedAt?: number;
    /** Rich payloads (allowlisted from tool_call(_update), display-only). */
    name?: string;
    rawInput?: unknown;
    content?: import("@agentclientprotocol/sdk").ToolCallContent[];
    locations?: Array<{ path: string; line?: number }>;
    rawOutput?: unknown;
    rawError?: unknown;
    /** Overflow spool metadata when tool output exceeded the live tail window. */
    outputOverflow?: {
      path: string;
      totalBytes: number;
      droppedBytes: number;
      droppedLines: number;
    } | null;
    exitCode?: number | null;
    subagentId?: string | null;
    subagentLabel?: string | null;
  }>;
  isStreaming?: boolean;
  /**
   * 入场动效是否已经播过（epoch ms）。
   *
   * 动效由状态决定而不是由组件挂载决定：没有这个标记的新消息播一次，播完
   * 写回；切换会话/重启后读到的都是"已播过"，不会把整段历史重放一遍。
   */
  seenAt?: number;
  /** Agent-sent images (live-view only, stripped on persist like toolCalls). */
  images?: Array<{ src: string; mimeType: string }>;
  /** Client-observed turn timing (epoch ms): placeholder append -> turn end. */
  startedAt?: number;
  completedAt?: number;
  /** Client-observed reasoning timing: first thought chunk -> turn end. */
  thoughtTiming?: { startedAt?: number; completedAt?: number };
  /** Grounded citations or reference sources. */
  citations?: Array<{ id: string; title: string; domain?: string; url?: string; icon?: import("react").ReactNode }>;
  /** Live or settled high-level phase summary (e.g. from `update_focus` / `task_boundary`). */
  focusSummary?: string | null;
  /** Background subagent or runtime status hint (e.g. "子智能体协同生成中", "深度推理与计算中"). */
  statusHint?: string;
  /** Active in-turn reconnect / retry status with expandable detail (live turn only). */
  retryNotice?: import("../../shared/durable-types").DurableRetryNotice | null;
}
