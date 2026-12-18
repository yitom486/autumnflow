import React, { useState } from "react";
import { motion } from "framer-motion";
import {
  Trash2,
  GitFork,
  Copy,
  Terminal,
  MessageSquare,
  MailOpen,
  Mail,
} from "lucide-react";
import { useSessionReadStore } from "@/lib/session-read-state";
import { SPRING_LAYOUT } from "@/lib/motion-primitives";
import { MarqueeLabel } from "@/components/primitives/AISidebar";
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuLabel,
  ContextMenuShortcut,
} from "@/components/motion/ContextMenu";

import type { TurnTerminalStatus } from "../../../shared/durable-types";

export interface SessionItem {
  /** Canonical Durable conversation ID (integer). */
  conversationId?: number;
  sessionId: string;
  /** External ACP / provider session ID (for display / import dedupe). */
  externalSessionId?: string;
  title?: string | null;
  cwd?: string;
  createdAt?: string | null;
  updatedAt?: string | null;
  lastMessageAt?: string | null;
  hasMessages?: boolean;
  origin?: "created" | "imported" | "forked" | "subagent";
  kind?: "main" | "subagent";
  parentSessionId?: string;
  parentConversationId?: number | null;
  /** 这个会话绑定的智能体（会话与运行时绑定，左侧列表跨运行时展示）。 */
  agentId?: string;
  /** 绑定运行时的显示名（列表里标出来）。 */
  agentTitle?: string;
  agentLabel?: string;
  /** 这一轮正在跑。 */
  running?: boolean;
  /** 正在等待权限或提问确认。 */
  awaitingInteraction?: boolean;
  /** 队列中等待发送的提示数量。 */
  queuedCount?: number;
  /** 最近一轮结束状态（用于提示中断待继续）。 */
  lastTurnStatus?: TurnTerminalStatus | null;
  /** 后端常驻 Daemon 中该会话当前处于热连接存活态（对应运行时在线且已挂载）。 */
  attached?: boolean;
  /** 后台产生了尚未查看的新回复，或用户手动标为未读。 */
  unread?: boolean;
  _meta?: Record<string, unknown> | null;
}

export type SessionLivenessKind = "awaiting" | "running" | "interrupted" | "unread" | "attached" | "idle";

export interface SessionLivenessDescriptor {
  readonly kind: SessionLivenessKind;
  readonly label: string;
  readonly description: string;
  readonly dotClass: string | null;
  readonly iconClass: string;
}

export function resolveSessionLiveness(session: SessionItem): SessionLivenessDescriptor {
  if (session.awaitingInteraction) {
    return {
      kind: "awaiting",
      label: "等待确认",
      description: "等待权限审批或提问确认",
      dotClass: "bg-warning animate-pulse",
      iconClass: "text-warning",
    };
  }
  if (session.running) {
    return {
      kind: "running",
      label: "正在运行",
      description:
        session.queuedCount && session.queuedCount > 0
          ? `正在运行（排队 ${session.queuedCount} 条）`
          : "正在运行",
      dotClass: "bg-success animate-pulse",
      iconClass: "text-success",
    };
  }
  if (session.lastTurnStatus === "interrupted") {
    return {
      kind: "interrupted",
      label: "已中断",
      description: "上一轮异常中断未完成，点击可继续执行",
      dotClass: "bg-warning",
      iconClass: "text-warning/85",
    };
  }
  if (session.unread) {
    return {
      kind: "unread",
      label: "有新回复",
      description: "后台已有新进展，点击查看",
      dotClass: "bg-signal",
      iconClass: "text-signal",
    };
  }
  if (session.attached) {
    return {
      kind: "attached",
      label: "连接存活",
      description: "后台 ACP 会话热连接存活，发消息立即响应",
      dotClass: "bg-success/80",
      iconClass: "text-foreground/80",
    };
  }
  return {
    kind: "idle",
    label: "已休眠",
    description: "未占用活跃子进程，历史已持久化，发消息自动唤醒恢复",
    dotClass: null,
    iconClass: "text-muted-foreground/65",
  };
}

export function compactTimeAgo(iso?: string | null): string {
  if (!iso) return "";
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return "";
  const mins = Math.max(0, Math.floor((Date.now() - t) / 60000));
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo`;
  return `${Math.floor(months / 12)}y`;
}

export interface SessionRowProps {
  session: SessionItem;
  active: boolean;
  supportsFork: boolean;
  onOpen: (s: SessionItem) => void;
  onFork: (s: SessionItem) => void;
  onDelete: (s: SessionItem) => void;
  /** 这一轮正在跑（智能体还在干活）。 */
  running?: boolean;
  /** 会话绑定的运行时名字，显示在标题前面。 */
  agentLabel?: string;
}

export const SessionRow = React.memo<SessionRowProps>(
  ({ session, active, supportsFork, onOpen, onFork, onDelete, running, agentLabel }) => {
    const time = compactTimeAgo(session.lastMessageAt ?? session.createdAt ?? session.updatedAt);
    const [hovered, setHovered] = useState(false);
    const sessionTitle = session.title || "未命名会话";
    const liveness = resolveSessionLiveness(
      running !== undefined ? { ...session, running } : session,
    );
    const queuedCount = session.queuedCount ?? 0;

    return (
      <ContextMenu>
        <ContextMenuTrigger>
          <motion.div
            layout
            transition={SPRING_LAYOUT}
            onClick={() => onOpen(session)}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
            data-slot="session-row"
            data-session-id={session.sessionId}
            data-session-liveness={liveness.kind}
            className={`group relative flex items-center justify-between rounded-md px-2 py-1.5 cursor-pointer text-xs transition-colors select-none ${
              active
                ? "bg-accent text-foreground font-medium"
                : session.unread
                  ? "text-foreground font-medium hover:bg-accent/60"
                  : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
            }`}
          >
            {/* 彻底去除原生 title 属性，告别生硬白底遮挡 tooltip */}
            <div className="min-w-0 flex-1 pr-1.5 flex items-center gap-1.5 overflow-hidden">
              {liveness.dotClass && (
                <span
                  className={`size-1.5 shrink-0 rounded-full ${liveness.dotClass}`}
                  title={`${liveness.label} · ${liveness.description}`}
                  aria-label={liveness.label}
                />
              )}
              {agentLabel && (
                <span
                  className="shrink-0 rounded bg-muted px-1 py-px font-mono text-[9px] text-muted-foreground group-hover:bg-accent"
                  title={`绑定运行时：${agentLabel}`}
                >
                  {agentLabel}
                </span>
              )}
              <MarqueeLabel active={hovered || active} className="text-xs">
                {sessionTitle}
              </MarqueeLabel>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {liveness.kind === "unread" && (
                <span
                  className="rounded bg-signal/15 px-1 py-px font-mono text-[9px] font-medium text-signal shrink-0 group-hover:hidden"
                  title={liveness.description}
                >
                  未读
                </span>
              )}
              {queuedCount > 0 && (
                <span
                  className="rounded bg-primary/15 px-1 py-px font-mono text-[9px] font-medium text-primary tabular-nums shrink-0 group-hover:hidden"
                  title={`排队等待发送：${queuedCount} 条`}
                >
                  +{queuedCount}
                </span>
              )}
              {/* Action icons on hover */}
              <span className="hidden group-hover:flex items-center gap-1">
                {supportsFork && (
                  <button
                    type="button"
                    title="Fork 会话"
                    onClick={(e) => {
                      e.stopPropagation();
                      onFork(session);
                    }}
                    className="p-0.5 rounded hover:text-foreground transition-colors"
                  >
                    <GitFork className="w-3 h-3" />
                  </button>
                )}
                <button
                  type="button"
                  title="删除会话"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDelete(session);
                  }}
                  className="p-0.5 rounded hover:text-destructive transition-colors"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </span>

              {/* Timestamp or Active blue indicator */}
              {active ? (
                <span
                  className="w-1.5 h-1.5 rounded-full bg-signal shrink-0 group-hover:hidden"
                  title="活动会话"
                />
              ) : time ? (
                <span className="text-[10px] font-mono text-muted-foreground/60 tabular-nums shrink-0 group-hover:hidden">
                  {time}
                </span>
              ) : null}
            </div>
          </motion.div>
        </ContextMenuTrigger>

        <ContextMenuContent ariaLabel={`会话 ${sessionTitle} 操作菜单`}>
          <ContextMenuLabel>会话操作</ContextMenuLabel>
          <ContextMenuItem onSelect={() => onOpen(session)}>
            <MessageSquare className="w-3.5 h-3.5 text-primary shrink-0" />
            <span>进入会话</span>
          </ContextMenuItem>
          {session.conversationId != null && (
            <ContextMenuItem
              onSelect={() => {
                const store = useSessionReadStore.getState();
                if (session.unread) {
                  const ts = session.lastMessageAt ? new Date(session.lastMessageAt).getTime() : undefined;
                  store.markRead(session.conversationId!, Number.isFinite(ts) ? ts : undefined);
                } else {
                  store.markUnread(session.conversationId!);
                }
              }}
            >
              {session.unread ? (
                <>
                  <MailOpen className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                  <span>标为已读</span>
                </>
              ) : (
                <>
                  <Mail className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                  <span>标为未读</span>
                </>
              )}
            </ContextMenuItem>
          )}
          {supportsFork && (
            <ContextMenuItem onSelect={() => onFork(session)}>
              <GitFork className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
              <span>分叉新会话 (Fork)</span>
              <ContextMenuShortcut>Fork</ContextMenuShortcut>
            </ContextMenuItem>
          )}
          <ContextMenuSeparator />
          <ContextMenuItem
            onSelect={() => {
              void navigator.clipboard.writeText(sessionTitle);
            }}
          >
            <Copy className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
            <span>复制会话标题</span>
          </ContextMenuItem>
          <ContextMenuItem
            onSelect={() => {
              void navigator.clipboard.writeText(session.sessionId);
            }}
          >
            <Terminal className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
            <span>复制会话 ID</span>
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem
            tone="destructive"
            onSelect={() => onDelete(session)}
          >
            <Trash2 className="w-3.5 h-3.5 text-destructive shrink-0" />
            <span>删除此会话</span>
            <ContextMenuShortcut>Del</ContextMenuShortcut>
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    );
  }
);
SessionRow.displayName = "SessionRow";
