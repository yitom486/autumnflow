/**
 * User-configurable desktop & web notification preferences + unified dispatcher.
 */
import { create } from "zustand";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  evaluateNotificationDelivery,
  sanitizeNotificationPreferences,
  type DesktopNotificationRequest,
  type NotificationPreferences,
} from "../../shared/notifications";
import { runCommand } from "@/lib/commands";

const PREFS_STORAGE_KEY = "acp_notification_prefs_v1";

function loadNotificationPrefs(): NotificationPreferences {
  try {
    if (typeof localStorage === "undefined") {
      return { ...DEFAULT_NOTIFICATION_PREFERENCES };
    }
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_NOTIFICATION_PREFERENCES };
    return sanitizeNotificationPreferences(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_NOTIFICATION_PREFERENCES };
  }
}

function saveNotificationPrefs(prefs: NotificationPreferences): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
    }
  } catch {
    // ignore storage quota / private mode failures
  }
}

interface NotificationStoreState {
  prefs: NotificationPreferences;
  setPref: <K extends keyof NotificationPreferences>(
    key: K,
    value: NotificationPreferences[K],
  ) => void;
  resetPrefs: () => void;
}

export const useNotificationStore = create<NotificationStoreState>((set, get) => ({
  prefs: loadNotificationPrefs(),
  setPref: (key, value) => {
    const next: NotificationPreferences = { ...get().prefs, [key]: value };
    set({ prefs: next });
    saveNotificationPrefs(next);
  },
  resetPrefs: () => {
    const next: NotificationPreferences = { ...DEFAULT_NOTIFICATION_PREFERENCES };
    set({ prefs: next });
    saveNotificationPrefs(next);
  },
}));

export function isAppWindowFocused(): boolean {
  if (typeof document === "undefined") return false;
  if (document.visibilityState === "hidden") return false;
  return typeof document.hasFocus === "function" ? document.hasFocus() : true;
}

export type WebNotificationPermissionState = "granted" | "denied" | "default" | "unsupported";

export function getWebNotificationPermission(): WebNotificationPermissionState {
  if (typeof window === "undefined" || typeof window.Notification === "undefined") {
    return "unsupported";
  }
  return window.Notification.permission;
}

export async function requestWebNotificationPermission(): Promise<WebNotificationPermissionState> {
  if (typeof window === "undefined" || typeof window.Notification === "undefined") {
    return "unsupported";
  }
  try {
    const result = await window.Notification.requestPermission();
    return result;
  } catch {
    return window.Notification.permission;
  }
}

function routeWebNotificationClick(req: DesktopNotificationRequest): void {
  try {
    window.focus();
  } catch {
    // ignore
  }
  const action = req.action;
  if (!action) {
    if (req.conversationId != null) {
      void runCommand("conversation.open", req.conversationId);
    }
    return;
  }
  switch (action.kind) {
    case "open_conversation":
      void runCommand("conversation.open", action.conversationId);
      break;
    case "open_browser":
      if (action.conversationId != null) {
        void runCommand("conversation.open", action.conversationId);
      }
      void runCommand("workbench.openBrowser", {
        tabId: action.tabId ?? "",
        url: "",
        conversationId: action.conversationId,
        cwd: action.cwd ?? null,
        humanRequired: true,
      });
      break;
    case "open_auth":
      void runCommand("auth.open", action.agentId ?? null);
      break;
    case "focus":
      break;
    default: {
      const _exhaustive: never = action;
      void _exhaustive;
    }
  }
}

export interface DispatchStudioNotificationOptions {
  /** True if the event belongs to the conversation currently visible in this window. */
  isActiveConversation: boolean;
  /** Bypass category switches and focus checks (for explicit "Send test notification"). */
  forceTest?: boolean;
  /** Optional legacy turn payload fields forwarded to `notifications.taskDone` fallback. */
  legacyTaskDone?: {
    turnId: string;
    status?: string;
  };
}

/**
 * Send a notification via Electron's unified IPC bridge (`notifications.send`),
 * falling back to legacy `notifications.taskDone` (for older/mock bridges) or
 * the browser Web Notification API when running in Web mode.
 *
 * On Electron, window-focus suppression is delegated to the main process
 * (`BrowserWindow.isFocused()`), which is OS-authoritative even when focus is
 * inside an embedded `WebContentsView` or sandboxed iframe.
 */
export async function dispatchStudioNotification(
  req: DesktopNotificationRequest,
  opts: DispatchStudioNotificationOptions,
): Promise<boolean> {
  const prefs = useNotificationStore.getState().prefs;
  const api = typeof window !== "undefined" ? window.autumnflow?.notifications : undefined;
  const isElectronBridge = Boolean(api?.send || api?.taskDone);

  // In Electron mode, compute `allowWhenFocused` from policy and let the main
  // process check OS `BrowserWindow.isFocused()`. In Web mode, check document focus here.
  const decision = evaluateNotificationDelivery({
    prefs,
    category: req.category,
    windowFocused: isElectronBridge ? !opts.isActiveConversation : isAppWindowFocused(),
    isActiveConversation: opts.isActiveConversation,
    forceTest: opts.forceTest,
  });
  if (!isElectronBridge && !decision.shouldSend) return false;
  if (isElectronBridge && !opts.forceTest && !evaluateNotificationDelivery({
    prefs,
    category: req.category,
    windowFocused: false,
    isActiveConversation: opts.isActiveConversation,
  }).shouldSend) {
    return false;
  }

  const allowWhenFocused = Boolean(
    opts.forceTest ||
      req.allowWhenFocused ||
      (!opts.isActiveConversation && prefs.notifyOtherSessionsWhenFocused),
  );

  const finalReq: DesktopNotificationRequest = {
    ...req,
    silent: req.silent ?? prefs.silent,
    allowWhenFocused,
    flashFrame: (req.flashFrame ?? true) && prefs.flashTaskbar,
  };

  if (api?.send) {
    try {
      return await api.send(finalReq);
    } catch {
      return false;
    }
  }

  // Backward-compatible fallback for legacy bridges / unit-test mocks that only stub `taskDone`.
  if (api?.taskDone && (req.category === "task_done" || opts.forceTest)) {
    try {
      return await api.taskDone({
        conversationId: finalReq.conversationId ?? null,
        turnId: opts.legacyTaskDone?.turnId ?? finalReq.dedupeKey,
        ...(opts.legacyTaskDone?.status ? { status: opts.legacyTaskDone.status } : {}),
        title: finalReq.title,
        body: finalReq.body,
      });
    } catch {
      return false;
    }
  }

  // Web mode fallback via browser Notification API (when user granted permission).
  if (
    typeof window !== "undefined" &&
    typeof window.Notification !== "undefined" &&
    window.Notification.permission === "granted"
  ) {
    try {
      const n = new window.Notification(finalReq.title, {
        body: finalReq.body,
        tag: finalReq.dedupeKey,
        silent: finalReq.silent,
      });
      n.onclick = () => {
        routeWebNotificationClick(finalReq);
        n.close();
      };
      return true;
    } catch {
      return false;
    }
  }

  return false;
}

/** Sync the OS attention badge count (Dock / taskbar) when enabled by preferences. */
export function syncAttentionBadge(count: number): void {
  const prefs = useNotificationStore.getState().prefs;
  const effectiveCount = prefs.enabled && prefs.flashTaskbar ? Math.max(0, Math.floor(count)) : 0;
  const api = typeof window !== "undefined" ? window.autumnflow?.notifications : undefined;
  if (api?.setBadge) {
    void api.setBadge(effectiveCount).catch(() => {});
  }
}
