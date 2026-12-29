import { memo } from "react";
import { ArrowUp, Check, CircleAlert, Clock, LoaderCircle, X } from "lucide-react";
import { MessageBubble, MessageBubbleContent } from "@/components/agents/message";
import { Button } from "@/components/ui/button";
import type { SteerReceipt } from "@/hooks/useSteerReceipts";
import type { Message } from "@/lib/message-types";
import { activeKey, useActiveSession, useStudioStore } from "@/stores/useStudioStore";
import { dispatchPauseStickToBottom } from "@/hooks/useStickToBottom";

const labels = {
  pending: "正在插话…",
  steered: "已送达本轮",
  queued: "已转入队列",
  started: "已作为新消息发送",
  restored: "插话未确认，已放回输入框",
  unconfirmed: "插话未确认，请检查队列",
  unavailable: "未插话，请检查队列",
};

interface Props {
  receipts: SteerReceipt[];
  history: Message[];
  turnId: string | null;
}

// Keep the newest accepted steer within reach while the answer grows. Never split
// the live Markdown or force-scroll someone who is reading an earlier response.
export const SteerReceipts = memo(function SteerReceipts({ receipts, history, turnId }: Props) {
  const hidden = useActiveSession((s) => s.ui.open);
  const rows = receipts.map(({ requestId, status, text, error, expiresAt }) => {
    const message = history.find((m) => m.steer?.requestId === requestId);
    return {
      requestId,
      text,
      status: message ? ("steered" as const) : status,
      message,
      error: message ? undefined : error,
      dismissKey: "dismiss-steer:" + (message || status === "steered" ? requestId : requestId + ":" + expiresAt),
    };
  });
  const latest = turnId && history.findLast((m) => m.steer?.turnId === turnId);
  if (latest && latest.steer && !rows.some((row) => row.requestId === latest.steer?.requestId)) {
    rows.push({
      requestId: latest.steer.requestId,
      text: latest.content || "附件",
      status: "steered",
      message: latest,
      error: undefined,
      dismissKey: "dismiss-steer:" + latest.steer.requestId,
    });
  }
  const visible = rows.filter((row) => !hidden[row.dismissKey]);
  if (!visible.length) return null;

  return (
    <div className="shrink-0 px-4 pt-2 md:pl-6 md:pr-[30px]">
      <div className="mx-auto max-h-28 max-w-3xl space-y-1 overflow-y-auto xl:max-w-4xl 2xl:max-w-5xl">
        {visible.map(({ requestId, text, status, message, error, dismissKey }) => {
          const warning = status === "restored" || status === "unconfirmed" || status === "unavailable";
          const Icon = warning
            ? CircleAlert
            : status === "pending"
              ? LoaderCircle
              : status === "queued"
                ? Clock
                : Check;
          const color = warning
            ? "text-warning"
            : status === "pending"
              ? "motion-safe:animate-spin"
              : status === "queued"
                ? "text-muted-foreground"
                : "text-success";
          return (
            <MessageBubble
              key={requestId}
              align="end"
              className="ml-auto w-fit max-w-full md:max-w-[85%]"
              data-testid="steer-receipt"
            >
              <MessageBubbleContent className="max-w-full rounded-xl border border-border/60 py-1 pl-3 pr-1 text-xs">
                <div className="flex items-center gap-1">
                  <span role="status" aria-atomic className="flex min-w-0 items-center gap-2">
                    <Icon aria-hidden className={`size-3.5 shrink-0 ${color}`} />
                    <span title={error} className="shrink-0 max-w-[60vw] break-words">
                      {labels[status]}
                    </span>
                    <span className="truncate text-muted-foreground" title={text}>
                      {text}
                    </span>
                  </span>
                  {message && (
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label="查看原消息"
                      onClick={() => {
                        const target = document.getElementById(message.id);
                        if (!target) return;
                        let parent = target.parentElement;
                        while (parent) {
                          const style = window.getComputedStyle(parent);
                          if (
                            (style.overflowY === "auto" || style.overflowY === "scroll") &&
                            parent.scrollHeight > parent.clientHeight
                          ) {
                            const vpRect = parent.getBoundingClientRect();
                            const tRect = target.getBoundingClientRect();
                            const nextTop =
                              parent.scrollTop +
                              (tRect.top - vpRect.top) -
                              (vpRect.height - tRect.height) / 2;
                            dispatchPauseStickToBottom(parent);
                            parent.scrollTo({ top: Math.max(0, nextTop), behavior: "smooth" });
                            return;
                          }
                          parent = parent.parentElement;
                        }
                      }}
                    >
                      <ArrowUp /> 查看
                    </Button>
                  )}
                  {status !== "pending" && (
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label="关闭插话回执"
                      onClick={() => {
                        const state = useStudioStore.getState();
                        state.setUiOpen(activeKey(state), dismissKey, true);
                      }}
                    >
                      <X />
                    </Button>
                  )}
                </div>
                {error && (
                  <div className="mt-0.5 max-w-md truncate pr-2 text-muted-foreground" title={error}>
                    {error}
                  </div>
                )}
              </MessageBubbleContent>
            </MessageBubble>
          );
        })}
      </div>
    </div>
  );
});
