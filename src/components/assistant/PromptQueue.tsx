import { useState } from "react";
import { ArrowUpToLine, ChevronDown, GripVertical, Pause, Play, PencilLine, X, Zap, Paperclip } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { AcpComposerProps } from "./AcpComposer";

export function PromptQueue({
  queuedPrompts: items = [],
  queueBusy,
  queuePaused,
  isStreaming,
  onChangeQueue: change,
  onWithdraw,
  onSteerQueued,
  onPrioritizeQueued,
  supportsSteeringInject,
}: AcpComposerProps) {
  const [collapsed, collapse] = useState(false);
  const [edit, setEdit] = useState<{ id: string; value: string; original: string } | null>(null);
  const [target, setTarget] = useState("");
  const [saving, setSaving] = useState(false);
  if (!items.length && !queuePaused) return null;
  const resume = queuePaused || !isStreaming;
  const busy = queueBusy || saving;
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
                      onClick={() => setEdit({ id: item.id, value: item.text, original: item.text })}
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
                {edit?.id === item.id && change && (
                  <div className="space-y-1 px-3 pb-2">
                    <Textarea
                      aria-label="编辑消息内容"
                      className="max-h-32 text-xs"
                      value={edit.value}
                      onChange={(e) => setEdit({ ...edit, value: e.target.value })}
                    />
                    {item.attachments?.map((a) => (
                      <span key={a.id} className="mr-2 inline-flex items-center gap-1">
                        {a.preview && <img className="size-8 rounded object-cover" src={a.preview} alt="" />}
                        {a.name}
                      </span>
                    ))}
                    <div className="flex justify-end gap-2">
                      <Button size="xs" variant="ghost" onClick={() => setEdit(null)}>
                        取消
                      </Button>
                      <Button
                        size="xs"
                        disabled={busy || !edit.value.trim()}
                        onClick={async () => {
                          setSaving(true);
                          try {
                            if (
                              await change({ action: "edit", submissionId, text: edit.value, previous: edit.original })
                            )
                              setEdit(null);
                          } finally {
                            setSaving(false);
                          }
                        }}
                      >
                        保存
                      </Button>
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
