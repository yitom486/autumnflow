import React, { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ChevronDown, GitBranch } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import ReactMarkdown from "react-markdown";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ConversationList } from "../../../shared/contracts";
import { withChordRef } from "@/lib/chord-client";
import { useConversationList, useConversationView } from "@/hooks/useChordStudio";
import { projectTranscriptAndLiveToMessages } from "@/lib/durable-view-adapter";
import { normalizeSessions } from "@/lib/acp-queries";
import type { SessionItem } from "./SessionRow";

function HistoryDialog({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[80vh] gap-0 overflow-hidden border-border bg-card p-0 sm:max-w-[720px]">
        <DialogHeader className="border-b border-border px-4 py-3 pr-12">
          <DialogTitle className="truncate text-sm">{title}</DialogTitle>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  );
}

export function ExternalHistoryDialog({
  agentId,
  onClose,
  onImported,
}: {
  agentId: string;
  onClose: () => void;
  onImported: (conversationId: number) => void;
}) {
  const [cursor, setCursor] = useState<string | undefined>();
  const [filter, setFilter] = useState("");
  const [importing, setImporting] = useState<string | null>(null);
  const [error, setError] = useState("");
  const { catalog } = useConversationList();

  const { existingExternalIds, subagentExternalIds } = useMemo(() => {
    const existing = new Set<string>();
    const subagents = new Set<string>();
    for (const row of Object.values(catalog?.byId ?? {})) {
      if (row.agentId === agentId && row.externalSessionId) {
        if (row.origin === "subagent") {
          subagents.add(row.externalSessionId);
        } else {
          existing.add(row.externalSessionId);
        }
      }
    }
    return { existingExternalIds: existing, subagentExternalIds: subagents };
  }, [catalog, agentId]);

  const query = useQuery({
    queryKey: ["chord", "remote-history", agentId, cursor],
    queryFn: () =>
      withChordRef(ConversationList, {}, (ref) =>
        ref.listRemote({ agentId, cursor: cursor ?? null }, BACKGROUND_CONTEXT),
      ) as Promise<{ sessions?: unknown[]; nextCursor?: string | null }>,
    retry: false,
  });

  const sessions = normalizeSessions(query.data).filter(
    (row) =>
      row.kind !== "subagent" &&
      !subagentExternalIds.has(row.sessionId) &&
      (row.title || row.sessionId).toLowerCase().includes(filter.toLowerCase()),
  );

  return (
    <HistoryDialog title="导入外部历史" onClose={onClose}>
      <div className="space-y-3 p-4 text-sm">
        <p className="text-xs text-muted-foreground">
          将 Agent 原生历史导入到本地 SQLite Durable 会话库；原始记录仍保留在对应 Agent 侧。
        </p>
        <Input
          aria-label="筛选本页历史"
          placeholder="筛选本页标题或 ID"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        {(error || query.error) && (
          <p role="alert" className="text-destructive">
            {error || (query.error as Error)?.message}
          </p>
        )}
        <div className="max-h-[45vh] space-y-1 overflow-y-auto">
          {query.isPending ? (
            <p className="text-muted-foreground">正在读取远端历史…</p>
          ) : sessions.length === 0 ? (
            <p className="text-muted-foreground">本页没有匹配的主会话</p>
          ) : (
            sessions.map((row) => {
              const alreadyAdded = existingExternalIds.has(row.sessionId);
              return (
                <button
                  key={row.sessionId}
                  type="button"
                  disabled={!!importing}
                  className="flex w-full min-w-0 items-center gap-3 rounded-md p-2 text-left hover:bg-muted disabled:opacity-50"
                  onClick={async () => {
                    setImporting(row.sessionId);
                    setError("");
                    try {
                      const res = await withChordRef(ConversationList, {}, (ref) =>
                        ref.importRemote(
                          {
                            agentId,
                            externalSessionId: row.sessionId,
                            title: row.title ?? null,
                            cwd: row.cwd ?? null,
                          },
                          BACKGROUND_CONTEXT,
                        ),
                      );
                      onImported(res.conversationId);
                      onClose();
                    } catch (err) {
                      setError((err as Error).message);
                    } finally {
                      setImporting(null);
                    }
                  }}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{row.title || "未命名会话"}</span>
                    <span className="block truncate text-xs text-muted-foreground">{row.cwd}</span>
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {importing === row.sessionId
                      ? "正在导入…"
                      : alreadyAdded
                        ? "打开已有"
                        : "导入"}
                  </span>
                </button>
              );
            })
          )}
        </div>
        <div className="flex justify-between text-xs">
          <Button
            variant="ghost"
            size="sm"
            disabled={!cursor || query.isFetching}
            onClick={() => setCursor(undefined)}
          >
            返回首页
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={!query.data?.nextCursor || query.isFetching}
            onClick={() => setCursor(query.data?.nextCursor ?? undefined)}
          >
            下一页
          </Button>
        </div>
      </div>
    </HistoryDialog>
  );
}

export function SubagentMenu({
  conversationId,
}: {
  conversationId: number | null;
}) {
  if (!conversationId) return null;
  return <SubagentMenuInner conversationId={conversationId} />;
}

function SubagentMenuInner({ conversationId }: { conversationId: number }) {
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const { catalog } = useConversationList();

  const children = useMemo(() => {
    if (!catalog) return [];
    return Object.values(catalog.byId).filter(
      (row) => row.origin === "subagent" && row.parentConversationId === conversationId,
    );
  }, [catalog, conversationId]);

  useEffect(() => {
    setSelectedId(null);
    setOpen(false);
  }, [conversationId]);

  useEffect(() => {
    if (!open) return;
    const click = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", click);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", click);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  if (children.length === 0) return null;

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => setOpen((v) => !v)}
        title="查看子智能体会话"
        className="flex h-7 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <GitBranch className="size-3.5" />
        <span>子任务 {children.length}</span>
        <ChevronDown className="size-3" />
      </button>
      {open && (
        <div className="absolute right-0 top-full z-50 mt-1 max-h-64 w-64 overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-lg">
          {children.map((child) => (
            <button
              key={child.conversationId}
              type="button"
              onClick={() => {
                setSelectedId(child.conversationId);
                setOpen(false);
              }}
              className="block w-full truncate rounded p-2 text-left text-xs hover:bg-muted"
              title={child.externalSessionId || String(child.conversationId)}
            >
              {child.title || `子会话 #${child.conversationId}`}
            </button>
          ))}
        </div>
      )}
      {selectedId !== null && (
        <SubagentViewer
          conversationId={selectedId}
          onClose={() => setSelectedId(null)}
        />
      )}
    </div>
  );
}

function SubagentViewer({
  conversationId,
  onClose,
}: {
  conversationId: number;
  onClose: () => void;
}) {
  const view = useConversationView(conversationId);
  const messages = useMemo(
    () => projectTranscriptAndLiveToMessages(view.transcript, view.live),
    [view.transcript, view.live],
  );

  return (
    <HistoryDialog title={view.meta?.title || `子智能体会话 #${conversationId}`} onClose={onClose}>
      <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-2 text-xs">
        <Button variant="ghost" size="sm" onClick={onClose}>
          <ArrowLeft />
          返回主会话
        </Button>
        <span className="text-muted-foreground">
          {view.live?.active ? "实时同步中" : "Durable 记录"}
        </span>
      </div>
      <div className="max-h-[60vh] space-y-4 overflow-y-auto p-4 text-sm">
        {messages.length === 0 && (
          <p className="text-muted-foreground">该子会话暂未提供可显示的记录。</p>
        )}
        {messages.map((message) => (
          <article key={message.id} className="space-y-2 break-words">
            <p className="text-xs text-muted-foreground">
              {message.role === "user" ? "任务输入" : "子智能体"}
            </p>
            {message.content && (
              <div className="acp-md">
                <ReactMarkdown>{message.content}</ReactMarkdown>
              </div>
            )}
            {message.thought && (
              <details className="text-xs text-muted-foreground">
                <summary>思考记录</summary>
                <p className="whitespace-pre-wrap">{message.thought}</p>
              </details>
            )}
            {message.toolCalls?.map((tool) => (
              <p
                key={tool.id}
                className="rounded bg-muted px-2 py-1 text-xs text-muted-foreground"
              >
                {tool.title} · {tool.status}
              </p>
            ))}
          </article>
        ))}
      </div>
    </HistoryDialog>
  );
}
