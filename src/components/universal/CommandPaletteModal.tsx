import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Command,
  Cpu,
  FileDiff,
  FolderGit2,
  GitFork,
  Globe,
  KeyRound,
  MessageSquare,
  Plus,
  Search,
  Settings,
  ShieldCheck,
  Terminal,
  Wrench,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { useBrowserOcclusion } from "@/hooks/useBrowserOcclusion";
import { apiFetch } from "@/lib/gateway-auth";
import { cn } from "@/lib/utils";
import type { ConversationCatalogRow } from "../../../shared/durable-types";
import type { RecentWorkspace } from "@/stores/useStudioStore";

export interface ConversationSearchHit {
  conversationId: number;
  agentId: string;
  title: string | null;
  cwd: string | null;
  entryId: number | null;
  matchKind: "title" | "user" | "assistant" | "tool";
  snippet: string;
  timestampMs: number;
}

export interface CommandPaletteAction {
  id: string;
  label: string;
  hint?: string;
  keywords?: string;
  icon: React.ComponentType<{ className?: string }>;
  onSelect: () => void;
}

export interface CommandPaletteModalProps {
  isOpen: boolean;
  onClose: () => void;
  conversations: ConversationCatalogRow[];
  recentWorkspaces: RecentWorkspace[];
  currentWorkspace: string | null;
  onOpenConversation: (conversationId: number) => void;
  onSelectWorkspace: (path: string, name?: string) => void;
  onNewSession: () => void;
  onCreateWorktreeSession?: () => void;
  onOpenSecrets: () => void;
  onOpenPermissionRules: () => void;
  onOpenChanges: () => void;
  onToggleTerminal: () => void;
  onOpenBrowser: () => void;
  onOpenObservability: () => void;
  onOpenModels: () => void;
  onOpenSettings: () => void;
}

type PaletteEntry =
  | { kind: "action"; id: string; item: CommandPaletteAction }
  | { kind: "workspace"; id: string; workspace: RecentWorkspace }
  | { kind: "conversation"; id: string; conv: ConversationCatalogRow }
  | { kind: "search_hit"; id: string; hit: ConversationSearchHit };

const MATCH_KIND_LABELS: Record<ConversationSearchHit["matchKind"], string> = {
  title: "标题",
  user: "提问",
  assistant: "回复",
  tool: "工具",
};

function baseName(p: string | null): string {
  if (!p) return "";
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

export const CommandPaletteModal: React.FC<CommandPaletteModalProps> = ({
  isOpen,
  onClose,
  conversations,
  recentWorkspaces,
  currentWorkspace,
  onOpenConversation,
  onSelectWorkspace,
  onNewSession,
  onCreateWorktreeSession,
  onOpenSecrets,
  onOpenPermissionRules,
  onOpenChanges,
  onToggleTerminal,
  onOpenBrowser,
  onOpenObservability,
  onOpenModels,
  onOpenSettings,
}) => {
  useBrowserOcclusion(isOpen);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [searchHits, setSearchHits] = useState<ConversationSearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setQuery("");
    setActiveIndex(0);
    setSearchHits([]);
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [isOpen]);

  // Debounced cross-conversation full-text search against Durable SQLite
  useEffect(() => {
    if (!isOpen) return;
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setSearchHits([]);
      setSearching(false);
      return;
    }
    const ctrl = new AbortController();
    setSearching(true);
    const timer = setTimeout(() => {
      void apiFetch(
        `/api/universal/conversations/search?q=${encodeURIComponent(trimmed)}&limit=20`,
        { signal: ctrl.signal },
      )
        .then((res) => res.json())
        .then((data: { ok?: boolean; hits?: ConversationSearchHit[] }) => {
          if (!ctrl.signal.aborted) {
            setSearchHits(Array.isArray(data?.hits) ? data.hits : []);
          }
        })
        .catch(() => {
          if (!ctrl.signal.aborted) setSearchHits([]);
        })
        .finally(() => {
          if (!ctrl.signal.aborted) setSearching(false);
        });
    }, 180);

    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [isOpen, query]);

  const actions = useMemo<CommandPaletteAction[]>(() => {
    const list: CommandPaletteAction[] = [
      {
        id: "act-new-session",
        label: "新建会话",
        hint: "新对话",
        keywords: "new chat session 新建 会话 对话",
        icon: Plus,
        onSelect: () => {
          onClose();
          onNewSession();
        },
      },
      {
        id: "act-secrets",
        label: "密钥与私钥安全中心",
        hint: "AES-256-GCM · 自动脱敏",
        keywords: "secret vault key ssh token api 密钥 私钥 凭据 脱敏",
        icon: KeyRound,
        onSelect: () => {
          onClose();
          onOpenSecrets();
        },
      },
      {
        id: "act-perm-rules",
        label: "细粒度权限规则集",
        hint: "Allow / Deny",
        keywords: "permission rule allow deny 权限 规则 放行 禁止",
        icon: ShieldCheck,
        onSelect: () => {
          onClose();
          onOpenPermissionRules();
        },
      },
      {
        id: "act-git-changes",
        label: "代码变更与 Diff 审查",
        hint: "Ctrl+Shift+D",
        keywords: "git diff review hunk changes 变更 审查 批注 分支",
        icon: FileDiff,
        onSelect: () => {
          onClose();
          onOpenChanges();
        },
      },
    ];

    if (currentWorkspace && onCreateWorktreeSession) {
      list.push({
        id: "act-worktree-session",
        label: "新建隔离 Worktree 会话",
        hint: baseName(currentWorkspace),
        keywords: "worktree branch parallel 隔离 工作树 并行 分支",
        icon: GitFork,
        onSelect: () => {
          onClose();
          onCreateWorktreeSession();
        },
      });
    }

    list.push(
      {
        id: "act-terminal",
        label: "打开 / 收起内置终端",
        keywords: "terminal pty shell 终端 命令行",
        icon: Terminal,
        onSelect: () => {
          onClose();
          onToggleTerminal();
        },
      },
      {
        id: "act-browser",
        label: "打开内置浏览器",
        keywords: "browser web preview 浏览器 网页",
        icon: Globe,
        onSelect: () => {
          onClose();
          onOpenBrowser();
        },
      },
      {
        id: "act-models",
        label: "浏览并切换模型",
        keywords: "model llm switch 模型",
        icon: Cpu,
        onSelect: () => {
          onClose();
          onOpenModels();
        },
      },
      {
        id: "act-observability",
        label: "打开运维与可观测性看板",
        keywords: "observability telemetry metrics 运维 监控 看板",
        icon: Activity,
        onSelect: () => {
          onClose();
          onOpenObservability();
        },
      },
      {
        id: "act-settings",
        label: "新会话高级设置",
        keywords: "settings mcp dir 设置",
        icon: Settings,
        onSelect: () => {
          onClose();
          onOpenSettings();
        },
      },
    );
    return list;
  }, [
    currentWorkspace,
    onClose,
    onCreateWorktreeSession,
    onNewSession,
    onOpenBrowser,
    onOpenChanges,
    onOpenModels,
    onOpenObservability,
    onOpenPermissionRules,
    onOpenSecrets,
    onOpenSettings,
    onToggleTerminal,
  ]);

  const entries = useMemo<PaletteEntry[]>(() => {
    const q = query.trim().toLowerCase();
    const out: PaletteEntry[] = [];

    const matchedActions = q
      ? actions.filter((a) =>
          `${a.label} ${a.hint ?? ""} ${a.keywords ?? ""}`.toLowerCase().includes(q),
        )
      : actions;
    for (const item of matchedActions) {
      out.push({ kind: "action", id: item.id, item });
    }

    const matchedWorkspaces = (q
      ? recentWorkspaces.filter((w) =>
          `${w.name} ${w.path}`.toLowerCase().includes(q),
        )
      : recentWorkspaces
    ).slice(0, 5);
    for (const workspace of matchedWorkspaces) {
      out.push({ kind: "workspace", id: `ws-${workspace.path}`, workspace });
    }

    const hitConvIds = new Set(searchHits.map((h) => h.conversationId));
    for (const hit of searchHits) {
      out.push({
        kind: "search_hit",
        id: `hit-${hit.conversationId}-${hit.entryId ?? "title"}`,
        hit,
      });
    }

    const recentConvs = [...conversations]
      .filter((c) => c.origin !== "subagent" && !hitConvIds.has(c.conversationId))
      .sort((a, b) => (b.lastMessageAt ?? b.updatedAt) - (a.lastMessageAt ?? a.updatedAt))
      .filter((c) =>
        !q
          ? true
          : `${c.title ?? ""} ${c.agentId} ${c.cwd ?? ""}`.toLowerCase().includes(q),
      )
      .slice(0, q ? 8 : 6);
    for (const conv of recentConvs) {
      out.push({ kind: "conversation", id: `conv-${conv.conversationId}`, conv });
    }

    return out;
  }, [actions, conversations, query, recentWorkspaces, searchHits]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, searchHits.length]);

  const executeEntry = (entry: PaletteEntry | undefined) => {
    if (!entry) return;
    switch (entry.kind) {
      case "action":
        entry.item.onSelect();
        break;
      case "workspace":
        onClose();
        onSelectWorkspace(entry.workspace.path, entry.workspace.name);
        break;
      case "conversation":
        onClose();
        onOpenConversation(entry.conv.conversationId);
        break;
      case "search_hit":
        onClose();
        onOpenConversation(entry.hit.conversationId);
        break;
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((prev) => (entries.length === 0 ? 0 : (prev + 1) % entries.length));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((prev) =>
        entries.length === 0 ? 0 : (prev - 1 + entries.length) % entries.length,
      );
    } else if (e.key === "Enter") {
      e.preventDefault();
      executeEntry(entries[activeIndex]);
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-xl gap-0 overflow-hidden p-0">
        <DialogTitle className="sr-only">全局命令面板与跨会话检索</DialogTitle>
        <DialogDescription className="sr-only">
          快速执行命令、切换工作区或全文搜索所有历史会话消息
        </DialogDescription>

        <div className="flex items-center gap-2 border-b border-border px-3.5 py-2.5">
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="搜索命令、工作区，或跨会话全文检索历史消息与工具…"
            aria-label="全局命令与会话搜索"
            className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
          {searching && (
            <span className="font-mono text-[11px] text-muted-foreground">检索中…</span>
          )}
          <kbd className="hidden sm:inline-flex items-center gap-0.5 rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
            <Command className="size-2.5" />K
          </kbd>
        </div>

        <div className="max-h-[min(62vh,460px)] overflow-y-auto p-1.5">
          {entries.length === 0 ? (
            <div className="py-10 text-center text-xs text-muted-foreground">
              未找到匹配的命令、工作区或历史会话记录
            </div>
          ) : (
            entries.map((entry, idx) => {
              const selected = idx === activeIndex;
              if (entry.kind === "action") {
                const Icon = entry.item.icon;
                return (
                  <button
                    key={entry.id}
                    type="button"
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => executeEntry(entry)}
                    className={cn(
                      "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors cursor-pointer",
                      selected
                        ? "bg-accent text-accent-foreground"
                        : "text-foreground hover:bg-accent/60",
                    )}
                  >
                    <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate font-medium">{entry.item.label}</span>
                    {entry.item.hint && (
                      <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">
                        {entry.item.hint}
                      </span>
                    )}
                  </button>
                );
              }

              if (entry.kind === "workspace") {
                return (
                  <button
                    key={entry.id}
                    type="button"
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => executeEntry(entry)}
                    className={cn(
                      "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors cursor-pointer",
                      selected
                        ? "bg-accent text-accent-foreground"
                        : "text-foreground hover:bg-accent/60",
                    )}
                  >
                    <FolderGit2 className="size-3.5 shrink-0 text-primary" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium">{entry.workspace.name}</div>
                      <div className="truncate font-mono text-[10.5px] text-muted-foreground">
                        {entry.workspace.path}
                      </div>
                    </div>
                    <Badge variant="outline" className="shrink-0 text-[10px]">
                      工作区
                    </Badge>
                  </button>
                );
              }

              if (entry.kind === "search_hit") {
                const { hit } = entry;
                return (
                  <button
                    key={entry.id}
                    type="button"
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => executeEntry(entry)}
                    className={cn(
                      "flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors cursor-pointer",
                      selected
                        ? "bg-accent text-accent-foreground"
                        : "text-foreground hover:bg-accent/60",
                    )}
                  >
                    {hit.matchKind === "tool" ? (
                      <Wrench className="mt-0.5 size-3.5 shrink-0 text-warning" />
                    ) : (
                      <MessageSquare className="mt-0.5 size-3.5 shrink-0 text-primary" />
                    )}
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium">
                          {hit.title || `会话 #${hit.conversationId}`}
                        </span>
                        <Badge variant="secondary" className="shrink-0 text-[10px]">
                          {MATCH_KIND_LABELS[hit.matchKind]}
                        </Badge>
                        {hit.cwd && (
                          <span className="truncate font-mono text-[10px] text-muted-foreground">
                            {baseName(hit.cwd)}
                          </span>
                        )}
                      </div>
                      <div className="line-clamp-2 text-[11px] text-muted-foreground">
                        {hit.snippet}
                      </div>
                    </div>
                  </button>
                );
              }

              const { conv } = entry;
              return (
                <button
                  key={entry.id}
                  type="button"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => executeEntry(entry)}
                  className={cn(
                    "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors cursor-pointer",
                    selected
                      ? "bg-accent text-accent-foreground"
                      : "text-foreground hover:bg-accent/60",
                  )}
                >
                  <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">
                    {conv.title || `会话 #${conv.conversationId}`}
                  </span>
                  {conv.awaitingInteraction && (
                    <Badge
                      variant="outline"
                      className="shrink-0 border-warning/40 bg-warning/10 text-[10px] text-warning"
                    >
                      待确认
                    </Badge>
                  )}
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                    {conv.agentId}
                  </span>
                </button>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between border-t border-border bg-muted/30 px-3.5 py-1.5 text-[11px] text-muted-foreground">
          <span>↑↓ 选择 · Enter 打开 · Esc 关闭</span>
          <span className="font-mono tabular-nums">{entries.length} 项</span>
        </div>
      </DialogContent>
    </Dialog>
  );
};
