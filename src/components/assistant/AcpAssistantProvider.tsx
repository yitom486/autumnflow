import React, { useMemo } from "react";
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
  type AppendMessage,
} from "@assistant-ui/react";
import { activeKey, sessionOf, useActiveSession, useStudioStore } from "@/stores/useStudioStore";
import { convertAcpMessages, extractAppendText } from "@/lib/acp-assistant";
import type { Message } from "@/lib/message-types";
import type { SessionItem } from "@/components/universal/SessionRow";

export interface AcpAssistantProviderProps {
  children: React.ReactNode;
  /** Durable + live messages projected from Chord ConversationView. */
  messages: Message[];
  /** Whether the currently viewed conversation has an active turn running. */
  isRunning: boolean;
  /** Whether the Durable journal has older entries beyond the currently loaded window. */
  hasEarlier?: boolean;
  /** Fetch the next older page of Durable journal entries via Chord. */
  onLoadEarlier?: () => Promise<void>;
  /** Active Durable conversationId (null when on a fresh draft). */
  conversationId?: number | null;
  /** Conversations list projected from Chord ConversationList. */
  conversations?: SessionItem[];
  onSend: (text?: string) => void | Promise<void>;
  onStop: () => void;
  onNewSession?: (targetCwd?: string) => void | Promise<void>;
  onOpenConversation?: (conversationId: number) => void | Promise<void>;
  onDeleteConversation?: (conversationId: number) => void | Promise<void>;
  onEditPrompt?: (text: string, parentMessageId?: string | null) => void | Promise<void>;
}

/** Local render window page size so very long transcripts mount smoothly. */
export const ACP_THREAD_PAGE_SIZE = 40;

/**
 * Binds Chord-synced Durable conversation transcripts to assistant-ui via
 * ExternalStoreRuntime.
 *
 * State ownership lives strictly in the SQLite Durable kernel + Chord server:
 * - messages: projected live from useConversationView(activeConversationId)
 * - queueing: owned by Durable InboxDoc on the server (never lost on refresh)
 * - onNew: dispatches through handleSend (starts turn or appends to Durable inbox)
 * - onCancel: cancels the active turn via ConversationView.cancel
 * - onReload: re-sends the last user message
 * - onEdit: sends the edited prompt (or rewinds + resends when supported)
 */
export const AcpAssistantProvider: React.FC<AcpAssistantProviderProps> = ({
  children,
  messages,
  isRunning,
  hasEarlier = false,
  onLoadEarlier,
  conversationId = null,
  conversations = [],
  onSend,
  onStop,
  onNewSession,
  onOpenConversation,
  onDeleteConversation,
  onEditPrompt,
}) => {
  const viewKey = useStudioStore(activeKey);
  const currentThreadId = conversationId != null ? String(conversationId) : "draft";

  const threadListData = useMemo(() => {
    const list = conversations.map((item) => ({
      status: "regular" as const,
      id: item.conversationId != null ? String(item.conversationId) : item.sessionId,
      title: item.title || (item.conversationId != null ? `会话 #${item.conversationId}` : "新会话"),
    }));
    if (conversationId != null && !list.some((item) => item.id === currentThreadId)) {
      list.unshift({
        status: "regular" as const,
        id: currentThreadId,
        title: `会话 #${conversationId}`,
      });
    }
    return list;
  }, [conversations, conversationId, currentThreadId]);

  const visibleCount = useActiveSession((session) => session.ui.visibleMessageCount ?? ACP_THREAD_PAGE_SIZE);
  const hasLocalHidden = messages.length > visibleCount;
  const visibleMessages = useMemo(
    () => (hasLocalHidden ? messages.slice(messages.length - visibleCount) : messages),
    [hasLocalHidden, messages, visibleCount],
  );

  const converted = useMemo(() => convertAcpMessages(visibleMessages), [visibleMessages]);

  const runtime = useExternalStoreRuntime({
    messages: converted,
    convertMessage: (m) => m,
    isRunning,
    hasEarlier: hasLocalHidden || hasEarlier,
    onLoadEarlier: async () => {
      if (hasLocalHidden) {
        const studio = useStudioStore.getState();
        const count = sessionOf(studio, viewKey).ui.visibleMessageCount ?? ACP_THREAD_PAGE_SIZE;
        studio.setVisibleMessageCount(viewKey, count + ACP_THREAD_PAGE_SIZE);
      } else if (hasEarlier && onLoadEarlier) {
        await onLoadEarlier();
        const studio = useStudioStore.getState();
        const count = sessionOf(studio, viewKey).ui.visibleMessageCount ?? ACP_THREAD_PAGE_SIZE;
        studio.setVisibleMessageCount(viewKey, count + ACP_THREAD_PAGE_SIZE);
      }
    },
    onNew: async (message: AppendMessage) => {
      await onSend(extractAppendText(message));
    },
    onCancel: async () => {
      onStop();
    },
    onReload: async () => {
      const lastUser = [...messages].reverse().find((m) => m.role === "user");
      if (lastUser) await onSend(lastUser.content);
    },
    onEdit: async (message: AppendMessage) => {
      const text = extractAppendText(message);
      if (onEditPrompt) {
        await onEditPrompt(text, message.parentId);
      } else {
        await onSend(text);
      }
    },
    adapters: {
      threadList: {
        threadId: currentThreadId,
        threads: threadListData,
        onSwitchToNewThread: async () => {
          if (onNewSession) await onNewSession();
        },
        onSwitchToThread: async (targetId) => {
          const numId = Number(targetId);
          if (Number.isInteger(numId) && numId > 0 && onOpenConversation) {
            await onOpenConversation(numId);
          }
        },
        onDelete: onDeleteConversation
          ? async (id) => {
              const numId = Number(id);
              if (Number.isInteger(numId) && numId > 0) {
                await onDeleteConversation(numId);
              }
            }
          : undefined,
      },
    },
  });

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      {children}
    </AssistantRuntimeProvider>
  );
};
