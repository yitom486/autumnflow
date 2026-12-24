import { useEffect, useRef } from "react";
import type { Message } from "@/lib/message-types";
import { buildTaskCompletionNotification } from "@/lib/task-notifications";
import { dispatchStudioNotification } from "@/stores/useNotificationStore";

export interface UseTaskCompletionNotificationOptions {
  conversationId: number | null;
  conversationTitle?: string | null;
  agentName?: string | null;
  isRunning: boolean;
  /** Durable turn id of the active live turn, used to wait for its settled message. */
  liveTurnId?: string | null;
  messages: Message[];
}

/**
 * Notify the desktop/web shell when the active turn settles.
 *
 * Honors user notification preferences (`useNotificationStore`), delegates
 * window-focus suppression to Electron main (or `document.hasFocus()` on Web),
 * and deduplicates by conversation + turn id across windows.
 */
export function useTaskCompletionNotification({
  conversationId,
  conversationTitle,
  agentName,
  isRunning,
  liveTurnId,
  messages,
}: UseTaskCompletionNotificationOptions): void {
  const pendingTurnId = useRef<string | null>(null);
  const lastConversationId = useRef<number | null>(conversationId);
  const notified = useRef(new Set<string>());

  useEffect(() => {
    if (lastConversationId.current !== conversationId) {
      lastConversationId.current = conversationId;
      pendingTurnId.current = isRunning ? (liveTurnId ?? null) : null;
    }
    if (isRunning) {
      if (liveTurnId) pendingTurnId.current = liveTurnId;
      return;
    }

    const turnId = pendingTurnId.current;
    if (!turnId) return;
    const message = [...messages]
      .reverse()
      .find(
        (candidate) =>
          candidate.role === "assistant" &&
          (candidate.turnId === turnId || candidate.id === `turn-${turnId}`),
      );
    if (!message?.turnStatus) return;

    pendingTurnId.current = null;
    const key = `${conversationId ?? "draft"}:${turnId}`;
    if (notified.current.has(key)) return;
    if (notified.current.size > 100) notified.current.clear();
    notified.current.add(key);

    const payload = buildTaskCompletionNotification({
      conversationId,
      conversationTitle,
      agentName,
      message,
    });
    if (!payload) return;

    void dispatchStudioNotification(
      {
        category: "task_done",
        dedupeKey: `task:${key}`,
        title: payload.title,
        body: payload.body,
        urgency: payload.status === "error" ? "normal" : "low",
        flashFrame: payload.status === "error" || payload.status === "interrupted",
        conversationId: payload.conversationId,
        action:
          payload.conversationId != null
            ? { kind: "open_conversation", conversationId: payload.conversationId }
            : { kind: "focus" },
      },
      {
        isActiveConversation: true,
        legacyTaskDone: {
          turnId: payload.turnId,
          status: payload.status,
        },
      },
    );
  }, [
    agentName,
    conversationId,
    conversationTitle,
    isRunning,
    liveTurnId,
    messages,
  ]);
}
