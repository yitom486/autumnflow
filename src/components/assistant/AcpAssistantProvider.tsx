import React, { useCallback, useMemo, useRef } from "react";
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
  type AppendMessage,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import { HISTORY_PAGE_SIZE } from "../../../shared/contracts";
import { activeKey, useActiveSession, useStudioStore } from "@/stores/useStudioStore";
import { convertAcpMessages, extractAppendText } from "@/lib/acp-assistant";
import type { Message } from "@/lib/message-types";
import type { SessionItem } from "@/components/universal/SessionRow";

/** Module-level identity converter so assistant-ui's WeakMap conversion cache never busts on re-render. */
const identityConvertMessage = (m: ThreadMessageLike) => m;

export interface AcpAssistantProviderProps {
  children: React.ReactNode;
  /** Durable + live messages projected from Chord ConversationView. */
  messages: Message[];
  /** Whether the currently viewed conversation has an active turn running. */
  isRunning: boolean;
  /** Whether the Durable journal has older entries beyond the currently loaded window. */
  hasEarlier?: boolean;
  historyWindow?: boolean;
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
  onEditPrompt?: (text: string, parentMessageId?: string | null, parts?: Message["promptAttachments"]) => void | Promise<void>;
}

/** Local render window page size so very long transcripts mount smoothly. */
export const ACP_THREAD_PAGE_SIZE = HISTORY_PAGE_SIZE;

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
  historyWindow = false,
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

  const pageSize = useActiveSession((session) => session.ui.visibleMessageCount ?? ACP_THREAD_PAGE_SIZE);
  const anchorId = useActiveSession((session) => session.ui.scroll?.anchor?.messageId);
  // New entries may have pushed the saved message outside the local slice.
  const anchorIndex = anchorId ? messages.findIndex((message) => message.id === anchorId) : -1;
  const visibleCount = anchorIndex < 0 ? pageSize : Math.max(pageSize, messages.length - anchorIndex);
  const hasLocalHidden = !historyWindow && messages.length > visibleCount;
  const visibleMessages = useMemo(
    () => (hasLocalHidden ? messages.slice(messages.length - visibleCount) : messages),
    [hasLocalHidden, messages, visibleCount],
  );

  const converted = useMemo(() => convertAcpMessages(visibleMessages), [visibleMessages]);

  const latestRef = useRef({
    messages,
    viewKey,
    visibleCount,
    hasLocalHidden,
    hasEarlier,
    onLoadEarlier,
    onSend,
    onStop,
    onNewSession,
    onOpenConversation,
    onDeleteConversation,
    onEditPrompt,
  });
  latestRef.current = {
    messages,
    viewKey,
    visibleCount,
    hasLocalHidden,
    hasEarlier,
    onLoadEarlier,
    onSend,
    onStop,
    onNewSession,
    onOpenConversation,
    onDeleteConversation,
    onEditPrompt,
  };

  const handleLoadEarlier = useCallback(async () => {
    const cur = latestRef.current;
    if (!cur.hasLocalHidden) {
      if (!cur.hasEarlier || !cur.onLoadEarlier) return;
      await cur.onLoadEarlier();
      return;
    }
    const studio = useStudioStore.getState();
    if (activeKey(studio) !== cur.viewKey) return;
    studio.setVisibleMessageCount(cur.viewKey, cur.visibleCount + ACP_THREAD_PAGE_SIZE);
  }, []);

  const handleNew = useCallback(async (message: AppendMessage) => {
    await latestRef.current.onSend(extractAppendText(message));
  }, []);

  const handleCancel = useCallback(async () => {
    latestRef.current.onStop();
  }, []);

  const handleReload = useCallback(async () => {
    const cur = latestRef.current;
    const lastUser = [...cur.messages].reverse().find((m) => m.role === "user");
    if (lastUser && cur.onEditPrompt)
      await cur.onEditPrompt(lastUser.content, null, lastUser.promptAttachments);
    else if (lastUser) await cur.onSend(lastUser.content);
  }, []);

  const handleEdit = useCallback(async (message: AppendMessage) => {
    const cur = latestRef.current;
    const text = extractAppendText(message);
    if (cur.onEditPrompt) {
      const original = cur.messages.find((m) => m.id === message.sourceId);
      await cur.onEditPrompt(text, message.parentId, original?.promptAttachments);
    } else {
      await cur.onSend(text);
    }
  }, []);

  const hasDeleteConversation = Boolean(onDeleteConversation);
  const adapters = useMemo(
    () => ({
      threadList: {
        threadId: currentThreadId,
        threads: threadListData,
        onSwitchToNewThread: async () => {
          if (latestRef.current.onNewSession) await latestRef.current.onNewSession();
        },
        onSwitchToThread: async (targetId: string) => {
          const numId = Number(targetId);
          if (Number.isInteger(numId) && numId > 0 && latestRef.current.onOpenConversation) {
            await latestRef.current.onOpenConversation(numId);
          }
        },
        onDelete: hasDeleteConversation
          ? async (id: string) => {
              const numId = Number(id);
              if (Number.isInteger(numId) && numId > 0 && latestRef.current.onDeleteConversation) {
                await latestRef.current.onDeleteConversation(numId);
              }
            }
          : undefined,
      },
    }),
    [currentThreadId, threadListData, hasDeleteConversation],
  );

  const runtime = useExternalStoreRuntime({
    messages: converted,
    convertMessage: identityConvertMessage,
    isRunning,
    hasEarlier: hasLocalHidden || hasEarlier,
    onLoadEarlier: handleLoadEarlier,
    onNew: handleNew,
    onCancel: handleCancel,
    onReload: handleReload,
    onEdit: handleEdit,
    adapters,
  });

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      {children}
    </AssistantRuntimeProvider>
  );
};
