/**
 * Isolated external store & React context for `AssistantChatView`.
 * Keeps high-frequency streaming message/permission/elicitation updates scoped
 * to individual subscribed rows instead of re-rendering the entire thread.
 */
import React from "react";
import type { GenerativeCardAction } from "@/lib/present-result";
import type { Message } from "@/lib/message-types";
import type { PendingElicitation, PendingPermission } from "@/lib/universal-api";
import type { AgentCapabilitiesView, AgentSessionControlsView } from "../../../shared/contracts";
import { activeKey, sessionOf, useStudioStore } from "@/stores/useStudioStore";

const EMPTY_PERMISSIONS: readonly PendingPermission[] = [];
const EMPTY_ELICITATIONS: readonly PendingElicitation[] = [];

export interface ChatMessageStore {
  subscribe: (listener: () => void) => () => void;
  sync: (
    messages: Message[],
    pendingPermissions: PendingPermission[],
    pendingElicitations: PendingElicitation[],
  ) => void;
  flushNotify: () => void;
  getMessage: (id: string) => Message | undefined;
  isLatest: (id: string) => boolean;
  getSystemCluster: (id: string) => readonly Message[] | null;
  getPendingPermissions: () => readonly PendingPermission[];
  getPendingElicitations: () => readonly PendingElicitation[];
}

function sameArrayItems<T>(a: readonly T[] | undefined, b: readonly T[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

export function createChatMessageStore(): ChatMessageStore {
  const listeners = new Set<() => void>();
  let prevMessages: Message[] | null = null;
  let byId = new Map<string, Message>();
  let lastId: string | null = null;
  let systemClustersById = new Map<string, readonly Message[]>();
  let pendingPermissions: readonly PendingPermission[] = EMPTY_PERMISSIONS;
  let pendingElicitations: readonly PendingElicitation[] = EMPTY_ELICITATIONS;
  let dirty = false;

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    sync(messages, nextPermissions, nextElicitations) {
      if (messages !== prevMessages) {
        prevMessages = messages;
        const nextById = new Map<string, Message>();
        for (const m of messages) {
          nextById.set(m.id, m);
        }
        const nextClusters = new Map<string, readonly Message[]>();
        for (let i = 0; i < messages.length; i += 1) {
          const msg = messages[i];
          if (msg.role !== "system") continue;
          if (i > 0 && messages[i - 1]?.role === "system") continue;
          const cluster: Message[] = [msg];
          for (let j = i + 1; j < messages.length && messages[j].role === "system"; j += 1) {
            cluster.push(messages[j]);
          }
          const prevCluster = systemClustersById.get(msg.id);
          nextClusters.set(msg.id, sameArrayItems(prevCluster, cluster) ? prevCluster! : cluster);
        }
        byId = nextById;
        lastId = messages.length > 0 ? messages[messages.length - 1].id : null;
        systemClustersById = nextClusters;
        dirty = true;
      }
      if (!sameArrayItems(pendingPermissions, nextPermissions)) {
        pendingPermissions = nextPermissions.length === 0 ? EMPTY_PERMISSIONS : nextPermissions;
        dirty = true;
      }
      if (!sameArrayItems(pendingElicitations, nextElicitations)) {
        pendingElicitations = nextElicitations.length === 0 ? EMPTY_ELICITATIONS : nextElicitations;
        dirty = true;
      }
    },
    flushNotify() {
      if (!dirty) return;
      dirty = false;
      for (const listener of listeners) {
        listener();
      }
    },
    getMessage: (id) => byId.get(id),
    isLatest: (id) => lastId === id,
    getSystemCluster: (id) => systemClustersById.get(id) ?? null,
    getPendingPermissions: () => pendingPermissions,
    getPendingElicitations: () => pendingElicitations,
  };
}

export interface ChatViewContextValue {
  store: ChatMessageStore;
  agentName: string;
  cwd?: string | null;
  capabilities: AgentCapabilitiesView | null;
  sessionControls: AgentSessionControlsView | null;
  onNewSession?: () => void;
  onGenerativeAction?: (action: GenerativeCardAction) => void | Promise<void>;
  onForkAtEntry?: (entryId: number) => void | Promise<void>;
  onRewindToEntry?: (entryId: number, dryRun?: boolean) => void | Promise<void>;
  onResumeInterrupted?: (message: Message) => void | Promise<void>;
}

const EMPTY_CHAT_MESSAGE_STORE = createChatMessageStore();

const EMPTY_CHAT_VIEW_CONTEXT: ChatViewContextValue = {
  store: EMPTY_CHAT_MESSAGE_STORE,
  agentName: "Agent",
  capabilities: null,
  sessionControls: null,
};

export const ChatViewContext = React.createContext<ChatViewContextValue>(EMPTY_CHAT_VIEW_CONTEXT);

export function useChatMessage(messageId: string): Message | undefined {
  const { store } = React.useContext(ChatViewContext);
  return React.useSyncExternalStore(
    store.subscribe,
    () => store.getMessage(messageId),
    () => store.getMessage(messageId),
  );
}

export function useIsLatestChatMessage(messageId: string): boolean {
  const { store } = React.useContext(ChatViewContext);
  return React.useSyncExternalStore(
    store.subscribe,
    () => store.isLatest(messageId),
    () => store.isLatest(messageId),
  );
}

export function useSystemCluster(messageId: string): readonly Message[] | null {
  const { store } = React.useContext(ChatViewContext);
  return React.useSyncExternalStore(
    store.subscribe,
    () => store.getSystemCluster(messageId),
    () => store.getSystemCluster(messageId),
  );
}

export function useActivePendingPermissions(running: boolean): readonly PendingPermission[] {
  const { store } = React.useContext(ChatViewContext);
  return React.useSyncExternalStore(
    store.subscribe,
    () => (running ? store.getPendingPermissions() : EMPTY_PERMISSIONS),
    () => (running ? store.getPendingPermissions() : EMPTY_PERMISSIONS),
  );
}

export function useActivePendingElicitations(active: boolean): readonly PendingElicitation[] {
  const { store } = React.useContext(ChatViewContext);
  return React.useSyncExternalStore(
    store.subscribe,
    () => (active ? store.getPendingElicitations() : EMPTY_ELICITATIONS),
    () => (active ? store.getPendingElicitations() : EMPTY_ELICITATIONS),
  );
}

/**
 * 卡片 / 折叠区的展开状态记在会话里，不记在组件里：切走再切回来还是原样。
 * `id` 在会话内唯一（消息 id + 区块名）。
 */
export function useSessionDisclosure(id: string): [boolean, (open: boolean) => void] {
  const open = useStudioStore((s) => sessionOf(s).ui.open[id] ?? false);
  const setOpen = React.useCallback(
    (next: boolean) => {
      const s = useStudioStore.getState();
      s.setUiOpen(activeKey(s), id, next);
    },
    [id],
  );
  return [open, setOpen];
}

export function useOptionalSessionDisclosure(id: string): [boolean | undefined, (open: boolean) => void] {
  const open = useStudioStore((s) => sessionOf(s).ui.open[id]);
  const setOpen = React.useCallback(
    (next: boolean) => {
      const s = useStudioStore.getState();
      s.setUiOpen(activeKey(s), id, next);
    },
    [id],
  );
  return [open, setOpen];
}
