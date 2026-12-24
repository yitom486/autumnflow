/**
 * Shell-level global notification orchestrator for AutumnFlow.
 *
 * Watches ALL conversations and runtime signals so blocking interactions and
 * background completions never go unnoticed while the app is minimized,
 * unfocused, or viewing another conversation:
 * 1. Detailed active-conversation permissions (incl. high-risk ops), questions,
 *    and elicitations
 * 2. Background-conversation pending interactions (`awaitingInteraction: false -> true`)
 * 3. Background-conversation turn settlements (`running: true -> false`)
 * 4. Execution plans awaiting approval (`planProposed`)
 * 5. Built-in browser human takeover (`browser_request_human`)
 * 6. Background terminal & subagent task completions / failures
 * 7. Agent runtime auth expiry (`awaiting_auth`)
 * 8. OS attention badge count + browser tab title counter
 */
import { useEffect, useRef, useState } from "react";
import type { StudioSessionView } from "@/hooks/useStudioSessionView";
import {
  buildAuthRequiredNotification,
  buildBackgroundInteractionNotification,
  buildBackgroundTaskNotification,
  buildBackgroundTurnNotification,
  buildBrowserHumanNotification,
  buildElicitationNotification,
  buildPermissionNotification,
  buildPlanProposedNotification,
} from "@/lib/task-notifications";
import {
  dispatchStudioNotification,
  syncAttentionBadge,
  useNotificationStore,
} from "@/stores/useNotificationStore";
import type { BackgroundTaskStatus } from "../../shared/durable-types";

const BASE_DOCUMENT_TITLE = "AutumnFlow";
const STARTUP_GRACE_MS = 5_000;

export interface UseStudioNotificationsOptions {
  activeConversationId: number | null;
  view: Pick<
    StudioSessionView,
    | "agents"
    | "activeAgent"
    | "headerSessionTitle"
    | "permissions"
    | "elicitations"
    | "backgroundTasks"
    | "convList"
    | "convView"
    | "studioCatalog"
  >;
}

export function useStudioNotifications({
  activeConversationId,
  view,
}: UseStudioNotificationsOptions): void {
  const mountedAtRef = useRef<number>(Date.now());
  const activeConversationIdRef = useRef<number | null>(activeConversationId);
  activeConversationIdRef.current = activeConversationId;

  const catalogRef = useRef(view.convList.catalog);
  catalogRef.current = view.convList.catalog;

  const agentsRef = useRef(view.agents);
  agentsRef.current = view.agents;

  // 1. Detailed permissions & elicitations for the currently viewed conversation.
  const seenPermIdsRef = useRef<Set<string>>(new Set());
  const seenElicIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const agentName = view.activeAgent?.title || view.activeAgent?.name;
    const convTitle = view.headerSessionTitle;
    const seenPerms = seenPermIdsRef.current;

    for (const permission of view.permissions) {
      if (seenPerms.has(permission.permissionId)) continue;
      seenPerms.add(permission.permissionId);
      if (seenPerms.size > 200) {
        const first = seenPerms.values().next().value;
        if (first !== undefined) seenPerms.delete(first);
      }
      // Skip ancient permissions already persisted long before this window mounted.
      if (
        typeof permission.createdAt === "number" &&
        permission.createdAt > 0 &&
        permission.createdAt < mountedAtRef.current - STARTUP_GRACE_MS
      ) {
        continue;
      }
      const req = buildPermissionNotification({
        conversationId: activeConversationId,
        conversationTitle: convTitle,
        agentName,
        permission,
      });
      void dispatchStudioNotification(req, { isActiveConversation: true });
    }
  }, [activeConversationId, view.activeAgent, view.headerSessionTitle, view.permissions]);

  useEffect(() => {
    const agentName = view.activeAgent?.title || view.activeAgent?.name;
    const convTitle = view.headerSessionTitle;
    const seenElics = seenElicIdsRef.current;

    for (const elicitation of view.elicitations) {
      if (seenElics.has(elicitation.elicitationId)) continue;
      seenElics.add(elicitation.elicitationId);
      if (seenElics.size > 200) {
        const first = seenElics.values().next().value;
        if (first !== undefined) seenElics.delete(first);
      }
      const req = buildElicitationNotification({
        conversationId: activeConversationId,
        conversationTitle: convTitle,
        agentName,
        elicitation,
      });
      void dispatchStudioNotification(req, { isActiveConversation: true });
    }
  }, [activeConversationId, view.activeAgent, view.headerSessionTitle, view.elicitations]);

  // 2. Global ConversationCatalog transitions (background interactions + background turn completions).
  const catalogInitializedRef = useRef(false);
  const prevAwaitingIdsRef = useRef<Set<number>>(new Set());
  const prevRunningIdsRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    const catalog = view.convList.catalog;
    if (!catalog) return;

    const currentAwaiting = new Set<number>();
    const currentRunning = new Set<number>();
    for (const row of Object.values(catalog.byId)) {
      if (row.origin === "subagent") continue;
      if (row.awaitingInteraction) currentAwaiting.add(row.conversationId);
      if (row.running) currentRunning.add(row.conversationId);
    }

    if (!catalogInitializedRef.current) {
      catalogInitializedRef.current = true;
      prevAwaitingIdsRef.current = currentAwaiting;
      prevRunningIdsRef.current = currentRunning;
      return;
    }

    const resolveAgentName = (agentId: string): string =>
      agentsRef.current.find((a) => a.id === agentId)?.title || agentId;

    // Newly awaiting interaction on a *non-active* background conversation.
    // (The active conversation emits the richer buildPermissionNotification / buildElicitationNotification above.)
    for (const id of currentAwaiting) {
      if (prevAwaitingIdsRef.current.has(id) || id === activeConversationId) continue;
      const row = catalog.byId[String(id)];
      if (!row || row.origin === "subagent") continue;
      const req = buildBackgroundInteractionNotification({
        conversationId: id,
        conversationTitle: row.title,
        agentName: resolveAgentName(row.agentId),
        stamp: row.updatedAt,
      });
      void dispatchStudioNotification(req, { isActiveConversation: false });
    }

    // Background turn finished on a *non-active* conversation.
    for (const id of prevRunningIdsRef.current) {
      if (currentRunning.has(id) || id === activeConversationId) continue;
      const row = catalog.byId[String(id)];
      if (!row || row.origin === "subagent") continue;
      const req = buildBackgroundTurnNotification({
        conversationId: id,
        conversationTitle: row.title,
        agentName: resolveAgentName(row.agentId),
        status: row.lastTurnStatus,
        stamp: row.lastMessageAt ?? row.updatedAt,
      });
      if (req) {
        void dispatchStudioNotification(req, { isActiveConversation: false });
      }
    }

    prevAwaitingIdsRef.current = currentAwaiting;
    prevRunningIdsRef.current = currentRunning;
  }, [view.convList.catalog, activeConversationId]);

  // 3. Execution plan proposed awaiting approval (`planProposed`).
  const lastPlanByConvRef = useRef<Map<string, string | null>>(new Map());
  const planProposed = view.convView.meta?.planProposed ?? null;

  useEffect(() => {
    if (!view.convView.contentReady) return;
    const convKey = activeConversationId != null ? String(activeConversationId) : "draft";
    const map = lastPlanByConvRef.current;
    const hasSeenConv = map.has(convKey);
    const prevPlan = map.get(convKey) ?? null;
    map.set(convKey, planProposed);

    // Avoid firing on initial load of a historical conversation that already had a proposed plan.
    if (!hasSeenConv || !planProposed || planProposed === prevPlan) return;

    const req = buildPlanProposedNotification({
      conversationId: activeConversationId,
      conversationTitle: view.headerSessionTitle,
      agentName: view.activeAgent?.title || view.activeAgent?.name,
      planMarkdown: planProposed,
    });
    void dispatchStudioNotification(req, { isActiveConversation: true });
  }, [
    activeConversationId,
    planProposed,
    view.activeAgent,
    view.convView.contentReady,
    view.headerSessionTitle,
  ]);

  // 4. Background terminal & subagent task completions / failures.
  const prevTaskStatusRef = useRef<Map<string, BackgroundTaskStatus>>(new Map());

  useEffect(() => {
    const map = prevTaskStatusRef.current;
    const convKey = activeConversationId != null ? String(activeConversationId) : "draft";
    for (const task of view.backgroundTasks) {
      const key = `${convKey}:${task.id}`;
      const prev = map.get(key);
      map.set(key, task.status);
      if (prev === "running" && task.status !== "running") {
        const req = buildBackgroundTaskNotification({
          conversationId: activeConversationId,
          conversationTitle: view.headerSessionTitle,
          task,
        });
        if (req) {
          void dispatchStudioNotification(req, { isActiveConversation: true });
        }
      }
    }
  }, [activeConversationId, view.backgroundTasks, view.headerSessionTitle]);

  // 5. Built-in browser human takeover (`browser_request_human`).
  const [browserPaused, setBrowserPaused] = useState(false);
  const browserPauseInitRef = useRef(false);
  const lastBrowserPauseKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const api = typeof window !== "undefined" ? window.autumnflow?.browser : undefined;
    if (!api) return;
    let alive = true;

    const handleSnapshot = (
      snap: {
        pausedForHuman: boolean;
        pauseReason: string | null;
        pauseTabId?: string | null;
        pauseConversationId?: number | null;
        tabs: Array<{ tabId: string; ownerCwd?: string | null }>;
      },
      isInitial: boolean,
    ) => {
      if (!alive) return;
      setBrowserPaused(Boolean(snap.pausedForHuman));
      if (!snap.pausedForHuman) {
        lastBrowserPauseKeyRef.current = null;
        browserPauseInitRef.current = true;
        return;
      }
      const tabId = snap.pauseTabId ?? snap.tabs[0]?.tabId ?? "browser";
      const pauseKey = `${tabId}:${snap.pauseReason ?? ""}`;
      if (isInitial) {
        lastBrowserPauseKeyRef.current = pauseKey;
        browserPauseInitRef.current = true;
        return;
      }
      if (lastBrowserPauseKeyRef.current === pauseKey) return;
      lastBrowserPauseKeyRef.current = pauseKey;

      const convId = snap.pauseConversationId ?? null;
      const row = convId != null ? catalogRef.current?.byId[String(convId)] : undefined;
      const tab = snap.tabs.find((t) => t.tabId === tabId);
      const req = buildBrowserHumanNotification({
        tabId,
        conversationId: convId,
        conversationTitle: row?.title ?? null,
        cwd: tab?.ownerCwd ?? row?.cwd ?? null,
        reason: snap.pauseReason,
      });
      const isActive =
        convId != null ? convId === activeConversationIdRef.current : true;
      void dispatchStudioNotification(req, { isActiveConversation: isActive });
    };

    void api
      .getState()
      .then((snap) => handleSnapshot(snap, true))
      .catch(() => {});
    const off = api.onState((snap) => handleSnapshot(snap, !browserPauseInitRef.current));
    return () => {
      alive = false;
      off();
    };
  }, []);

  // 6. Agent runtime auth expiry (`awaiting_auth`).
  const authInitRef = useRef(false);
  const prevAuthStatusRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    const dtos = view.studioCatalog.agents;
    if (dtos.length === 0) return;

    if (!authInitRef.current) {
      authInitRef.current = true;
      const initial = new Map<string, string>();
      for (const dto of dtos) {
        initial.set(dto.id, dto.connectionStatus);
      }
      prevAuthStatusRef.current = initial;
      return;
    }

    const prevMap = prevAuthStatusRef.current;
    for (const dto of dtos) {
      const prev = prevMap.get(dto.id);
      prevMap.set(dto.id, dto.connectionStatus);
      if (dto.connectionStatus === "awaiting_auth" && prev !== "awaiting_auth") {
        const req = buildAuthRequiredNotification({
          agentId: dto.id,
          agentName: dto.title || dto.name,
        });
        void dispatchStudioNotification(req, { isActiveConversation: false });
      }
    }
  }, [view.studioCatalog.agents]);

  // 7. OS badge count (Dock / taskbar) & browser tab title counter.
  const prefsEnabled = useNotificationStore((s) => s.prefs.enabled);
  const prefsFlash = useNotificationStore((s) => s.prefs.flashTaskbar);

  useEffect(() => {
    let awaitingCount = 0;
    const catalog = view.convList.catalog;
    if (catalog) {
      for (const row of Object.values(catalog.byId)) {
        if (row.origin !== "subagent" && row.awaitingInteraction) {
          awaitingCount += 1;
        }
      }
    }
    if (browserPaused) awaitingCount += 1;
    if (planProposed) awaitingCount += 1;

    syncAttentionBadge(awaitingCount);

    if (typeof document !== "undefined") {
      document.title =
        awaitingCount > 0 ? `(${awaitingCount} 待确认) ${BASE_DOCUMENT_TITLE}` : BASE_DOCUMENT_TITLE;
    }
  }, [view.convList.catalog, browserPaused, planProposed, prefsEnabled, prefsFlash]);
}
