import { useEffect, useRef, useState } from "react";
import {
  ArrowUpToLine,
  ChevronDown,
  FileText,
  GripVertical,
  ImagePlus,
  Paperclip,
  Pause,
  PencilLine,
  Play,
  X,
  Zap,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { Attachment } from "@/lib/universal-api";
import {
  extractClipboardFiles,
  processComposerFiles,
  revokeBlobPreview,
} from "@/lib/composer-attachments";
import {
  normalizeDurablePromptBlock,
  type DurablePromptBlock,
} from "../../../shared/durable-types";
import type { AcpComposerProps } from "./AcpComposer";

interface QueueEditState {
  id: string;
  value: string;
  original: string;
  attachments: Attachment[];
  notice: string | null;
}

function cleanupAddedPreviews(attachments: readonly Attachment[], preservedIds: ReadonlySet<string>): void {
  for (const att of attachments) {
    if (!preservedIds.has(att.id)) {
      revokeBlobPreview(att.preview);
    }
  }
}

export function PromptQueue({
  queuedPrompts: items = [],
  queueBusy,
  queuePaused,
  isStreaming,
  supportImage,
  agentTitle,
  onChangeQueue: change,
  onWithdraw,
  onSteerQueued,
  onPrioritizeQueued,
  supportsSteeringInject,
}: AcpComposerProps) {
  const [collapsed, collapse] = useState(false);
  const [edit, setEdit] = useState<QueueEditState | null>(null);
  const [target, setTarget] = useState("");
  const [editDragOver, setEditDragOver] = useState(false);
  const [saving, setSaving] = useState(false);
  const editFileRef = useRef<HTMLInputElement>(null);
  const initialEditAttachmentIdsRef = useRef<Set<string>>(new Set());
  const editRef = useRef<QueueEditState | null>(null);
  editRef.current = edit;

  // Clear inline editor automatically when the edited item starts running or session switches.
  useEffect(() => {
    if (!edit) return;
    if (!items.some((item) => item.id === edit.id)) {
      cleanupAddedPreviews(edit.attachments, initialEditAttachmentIdsRef.current);
      setEdit(null);
      setEditDragOver(false);
    }
  }, [edit, items]);

  useEffect(() => {
    return () => {
      if (editRef.current) {
        cleanupAddedPreviews(editRef.current.attachments, initialEditAttachmentIdsRef.current);
      }
    };
  }, []);

  if (!items.length && !queuePaused) return null;
  const resume = queuePaused || !isStreaming;
  const busy = queueBusy || saving;

  const openEdit = (item: (typeof items)[number]) => {
    if (editRef.current) {
      cleanupAddedPreviews(editRef.current.attachments, initialEditAttachmentIdsRef.current);
    }
    const existing = item.attachments ? [...item.attachments] : [];
    initialEditAttachmentIdsRef.current = new Set(existing.map((a) => a.id));
    setEditDragOver(false);
    setEdit({
      id: item.id,
      value: item.text,
      original: item.text,
      attachments: existing,
      notice: null,
    });
  };

  const closeEdit = () => {
    if (editRef.current) {
      cleanupAddedPreviews(editRef.current.attachments, initialEditAttachmentIdsRef.current);
    }
    setEdit(null);
    setEditDragOver(false);
  };

  const appendEditFiles = async (files: FileList | readonly File[] | null | undefined) => {
    const activeEditId = editRef.current?.id;
    if (!activeEditId || !files || files.length === 0) return;
    const { added, notices, errors } = await processComposerFiles(files, {
      supportImage,
      agentTitle,
    });
    if (editFileRef.current) editFileRef.current.value = "";
    const alertMsg = [...errors, ...notices].join(" ");
    setEdit((prev) => {
      if (!prev || prev.id !== activeEditId) {
        for (const a of added) revokeBlobPreview(a.preview);
        return prev;
      }
      return {
        ...prev,
        attachments: [...prev.attachments, ...added],
        notice: alertMsg || null,
      };
    });
  };

  const removeEditAttachment = (attId: string) => {
    setEdit((prev) => {
      if (!prev) return prev;
      const victim = prev.attachments.find((a) => a.id === attId);
      if (victim && !initialEditAttachmentIdsRef.current.has(victim.id)) {
        revokeBlobPreview(victim.preview);
      }
      return {
        ...prev,
        attachments: prev.attachments.filter((a) => a.id !== attId),
      };
    });
  };

  const saveEdit = async (submissionId: number) => {
    const current = editRef.current;
    if (!current || !change) return;
    const trimmed = current.value.trim();
    const attachmentBlocks = current.attachments
      .map((att) => normalizeDurablePromptBlock(att.block, { name: att.name, mimeType: att.mimeType }))
      .filter((block): block is DurablePromptBlock => block !== null);
    if (!trimmed && attachmentBlocks.length === 0) return;

    const blocks: DurablePromptBlock[] = [
      ...(trimmed ? [{ type: "text" as const, text: trimmed }] : []),
      ...attachmentBlocks,
    ];
    setSaving(true);
    try {
      const ok = await change({
        action: "edit",
        submissionId,
        text: trimmed,
        previous: current.original,
        blocks,
      });
      if (ok) {
        closeEdit();
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="rounded-xl border border-border bg-muted/30 text-xs">
      <div className="flex items-center gap-1 px-2 py-1">
        <Button size="xs" variant="ghost" aria-expanded={!collapsed} onClick={() => collapse(!collapsed)}>
          <ChevronDown className={collapsed ? "-rotate-90" : ""} />
          {queueBusy ? "处理中" : queuePaused ? "已暂停" : "待执行"} · {items.length}
        </Button>
        <div className="flex-1" />
        {change && (
          <>
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => void change({ action: resume ? "resume" : "pause" })}
            >
              {resume ? <Play /> : <Pause />}
              {resume ? "继续队列" : "暂停"}
            </Button>
            {!!items.length && (
              <Button
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  if (confirm("清空所有等待中的消息？当前任务不会停止。")) void change({ action: "clear" });
                }}
              >
                清空
              </Button>
            )}
          </>
        )}
      </div>
      {!collapsed && (
        <ul data-testid="composer-queue" className="max-h-[min(30dvh,16rem)] overflow-y-auto divide-y divide-border">
          {items.map((item, i) => {
            const submissionId = Number(item.id);
            const move = (id: string) => {
              if (items.some((q) => q.id === id) && id !== item.id)
                void change?.({ action: "move", submissionId: Number(id), position: i });
            };
            const isEditing = edit?.id === item.id;
            const canSaveEdit = Boolean(
              edit && (edit.value.trim().length > 0 || edit.attachments.length > 0),
            );
            return (
              <li
                key={item.id}
                onDragOver={(e) => {
                  if (e.dataTransfer.types.includes("application/x-autumn-prompt")) {
                    e.preventDefault();
                    setTarget(item.id);
                  }
                }}
                onDrop={(e) => {
                  if (!e.dataTransfer.types.includes("application/x-autumn-prompt")) return;
                  e.preventDefault();
                  setTarget("");
                  move(e.dataTransfer.getData("application/x-autumn-prompt"));
                }}
                className={target === item.id ? "bg-accent" : ""}
              >
                <div className="flex flex-wrap items-center gap-1 px-2 py-1.5">
                  {change && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={busy}
                      draggable={!busy}
                      aria-label={"调整顺序 " + (i + 1)}
                      title="拖动或用上下方向键排序"
                      onKeyDown={(e) => {
                        if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
                        e.preventDefault();
                        const position = i + (e.key === "ArrowUp" ? -1 : 1);
                        if (items[position]) void change({ action: "move", submissionId, position });
                      }}
                      className="cursor-grab text-muted-foreground"
                      onDragStart={(e) => e.dataTransfer.setData("application/x-autumn-prompt", item.id)}
                      onDragEnd={() => setTarget("")}
                    >
                      <GripVertical className="size-3.5" />
                    </Button>
                  )}
                  <span className="tabular-nums text-muted-foreground">{i + 1}</span>
                  <span className="min-w-12 flex-1 truncate px-1" title={item.text}>
                    {item.text || "附件消息"}
                  </span>
                  {!!item.attachments?.length && (
                    <span
                      title={item.attachments.map((a) => a.name).join("\n")}
                      className="inline-flex items-center gap-1 text-muted-foreground"
                    >
                      <Paperclip className="size-3" />
                      {item.attachments.length}
                    </span>
                  )}
                  {supportsSteeringInject && isStreaming && onSteerQueued && (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      aria-label={"立即插话: " + item.text.slice(0, 40)}
                      onClick={() => onSteerQueued(item.id)}
                    >
                      <Zap />
                      插话
                    </Button>
                  )}
                  {change && isStreaming && (
                    <Button
                      size="xs"
                      variant="ghost"
                      title="停止当前轮次，立即执行这条消息"
                      disabled={busy}
                      onClick={() => void change({ action: "interrupt", submissionId })}
                    >
                      打断
                    </Button>
                  )}
                  {i > 0 && onPrioritizeQueued && (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      aria-label={"移至队首: " + item.text.slice(0, 40)}
                      title="移到队首，等待本轮结束"
                      onClick={() => onPrioritizeQueued(item.id)}
                    >
                      <ArrowUpToLine />
                      置顶
                    </Button>
                  )}
                  {change && (
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      disabled={busy}
                      aria-label="编辑排队消息"
                      onClick={() => (isEditing ? closeEdit() : openEdit(item))}
                    >
                      <PencilLine />
                    </Button>
                  )}
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    disabled={busy}
                    title="撤回到草稿"
                    aria-label={"撤回排队消息: " + item.text.slice(0, 40)}
                    onClick={() => onWithdraw?.(item.id)}
                  >
                    <X />
                  </Button>
                </div>
                {isEditing && edit && change && (
                  <div
                    data-testid="queue-item-editor"
                    className={
                      editDragOver
                        ? "space-y-2 rounded-lg border border-dashed border-primary/60 bg-primary/5 mx-2 mb-2 p-2 transition-colors"
                        : "space-y-2 px-3 pb-2"
                    }
                    onDragOver={(e) => {
                      if (e.dataTransfer.types.includes("application/x-autumn-prompt")) return;
                      if (e.dataTransfer.types.includes("Files")) {
                        e.preventDefault();
                        e.stopPropagation();
                        setEditDragOver(true);
                      }
                    }}
                    onDragLeave={(e) => {
                      if (e.currentTarget.contains(e.relatedTarget as Node)) return;
                      setEditDragOver(false);
                    }}
                    onDrop={(e) => {
                      if (e.dataTransfer.types.includes("application/x-autumn-prompt")) return;
                      e.preventDefault();
                      e.stopPropagation();
                      setEditDragOver(false);
                      if (e.dataTransfer.files?.length) {
                        void appendEditFiles(e.dataTransfer.files);
                      }
                    }}
                  >
                    <Textarea
                      aria-label="编辑消息内容"
                      placeholder={supportImage ? "输入内容，支持直接粘贴截图或拖入图片/文件…" : "输入内容，支持拖入文本或文件…"}
                      className="max-h-32 text-xs"
                      value={edit.value}
                      onChange={(e) => setEdit((prev) => (prev ? { ...prev, value: e.target.value } : prev))}
                      onPaste={(e) => {
                        const files = extractClipboardFiles(e.clipboardData);
                        if (files.length > 0) {
                          e.preventDefault();
                          void appendEditFiles(files);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          e.preventDefault();
                          closeEdit();
                        } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && canSaveEdit && !busy) {
                          e.preventDefault();
                          void saveEdit(submissionId);
                        }
                      }}
                    />
                    {edit.attachments.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {edit.attachments.map((att) => (
                          <span
                            key={att.id}
                            data-testid="queue-edit-attachment"
                            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-1.5 py-1 text-[11px] text-foreground"
                          >
                            {att.preview ? (
                              <img
                                className="size-8 rounded object-cover border border-border/60 shrink-0"
                                src={att.preview}
                                alt={att.name}
                              />
                            ) : (
                              <FileText className="size-3.5 text-muted-foreground shrink-0" />
                            )}
                            <span className="max-w-36 truncate" title={att.name}>
                              {att.name}
                            </span>
                            <button
                              type="button"
                              disabled={busy}
                              aria-label={`移除附件 ${att.name}`}
                              onClick={() => removeEditAttachment(att.id)}
                              className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
                            >
                              <X className="size-3" />
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                    {edit.notice && (
                      <div role="status" className="rounded-md border border-warning/40 bg-warning/10 px-2 py-1 text-[11px] text-warning">
                        {edit.notice}
                      </div>
                    )}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <input
                          ref={editFileRef}
                          type="file"
                          multiple
                          accept={supportImage ? "image/*,.txt,.md,.json,.ts,.tsx,.js,.py,.rs,.go,.yaml,.yml,.log,.csv" : ".txt,.md,.json,.ts,.tsx,.js,.py,.rs,.go,.yaml,.yml,.log,.csv"}
                          className="hidden"
                          onChange={(e) => void appendEditFiles(e.target.files)}
                        />
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          onClick={() => editFileRef.current?.click()}
                        >
                          {supportImage ? <ImagePlus className="size-3.5" /> : <Paperclip className="size-3.5" />}
                          {supportImage ? "添加图片 / 文件" : "添加文件"}
                        </Button>
                        <span className="text-[11px] text-muted-foreground hidden sm:inline">
                          {supportImage ? "支持粘贴截图 · Ctrl/Cmd+Enter 保存" : "Ctrl/Cmd+Enter 保存"}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Button type="button" size="xs" variant="ghost" onClick={closeEdit}>
                          取消
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          disabled={busy || !canSaveEdit}
                          onClick={() => void saveEdit(submissionId)}
                        >
                          保存
                        </Button>
                      </div>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
