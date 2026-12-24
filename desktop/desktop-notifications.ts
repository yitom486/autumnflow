/**
 * Centralized Electron native notification & OS attention manager.
 *
 * Handles cross-window deduplication, focus-aware delivery, click routing
 * (open conversation / open browser / open auth modal), taskbar flash
 * (Windows/Linux), Dock bounce (macOS), and OS badge counts.
 */
import { app, BrowserWindow, Notification } from "electron";
import type {
  DesktopNotificationRequest,
  NotificationUrgency,
} from "../shared/notifications";

const NOTIFICATION_DEDUPE_MS = 10 * 60_000;

export interface DesktopNotificationHost {
  readonly windows: Set<BrowserWindow>;
  getPrimaryWindow(): BrowserWindow | null;
  openMainWindow(): void;
}

export class DesktopNotificationCenter {
  private readonly host: DesktopNotificationHost;
  private readonly notifiedKeys = new Map<string, number>();

  constructor(host: DesktopNotificationHost) {
    this.host = host;
  }

  private pruneExpiredKeys(now: number): void {
    for (const [key, at] of this.notifiedKeys) {
      if (now - at > NOTIFICATION_DEDUPE_MS) {
        this.notifiedKeys.delete(key);
      }
    }
  }

  private resolveTargetWindow(): BrowserWindow | null {
    const focused = BrowserWindow.getFocusedWindow();
    if (focused && !focused.isDestroyed()) return focused;
    const primary = this.host.getPrimaryWindow();
    if (primary && !primary.isDestroyed()) return primary;
    for (const w of this.host.windows) {
      if (!w.isDestroyed()) return w;
    }
    return null;
  }

  private requestAttention(urgency: NotificationUrgency): void {
    try {
      if (process.platform === "darwin") {
        app.dock?.bounce(urgency === "critical" ? "critical" : "informational");
        return;
      }
      const target = this.resolveTargetWindow();
      if (target && !target.isDestroyed() && !target.isFocused()) {
        target.flashFrame(true);
      }
    } catch {
      // ignore unsupported desktop environment errors
    }
  }

  clearWindowFlash(win: BrowserWindow | null | undefined): void {
    if (!win || win.isDestroyed()) return;
    try {
      win.flashFrame(false);
    } catch {
      // ignore
    }
  }

  setAttentionBadge(count: number): void {
    const clamped = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
    try {
      app.setBadgeCount(clamped);
    } catch {
      // Some Linux desktop environments do not expose Unity launcher badge APIs.
    }
    if (clamped === 0) {
      for (const w of this.host.windows) {
        this.clearWindowFlash(w);
      }
    }
  }

  private handleNotificationClick(req: DesktopNotificationRequest): void {
    this.host.openMainWindow();
    const target = this.resolveTargetWindow();
    if (!target || target.isDestroyed()) return;
    this.clearWindowFlash(target);

    const action = req.action;
    if (!action) {
      if (req.conversationId != null) {
        target.webContents.send("app:command", "conversation.open", req.conversationId);
      }
      return;
    }

    switch (action.kind) {
      case "open_conversation":
        target.webContents.send("app:command", "conversation.open", action.conversationId);
        break;
      case "open_browser":
        if (action.conversationId != null) {
          target.webContents.send("app:command", "conversation.open", action.conversationId);
        }
        target.webContents.send("app:command", "workbench.openBrowser", {
          tabId: action.tabId ?? "",
          url: "",
          conversationId: action.conversationId,
          cwd: action.cwd ?? null,
          humanRequired: true,
        });
        break;
      case "open_auth":
        target.webContents.send("app:command", "auth.open", action.agentId ?? null);
        break;
      case "focus":
        break;
      default: {
        const _exhaustive: never = action;
        void _exhaustive;
      }
    }
  }

  send(req: DesktopNotificationRequest): boolean {
    if (!Notification.isSupported()) return false;

    const now = Date.now();
    this.pruneExpiredKeys(now);
    const isTest = req.dedupeKey.startsWith("test:");
    if (!isTest && this.notifiedKeys.has(req.dedupeKey)) {
      return false;
    }

    const anyFocused = [...this.host.windows].some((w) => !w.isDestroyed() && w.isFocused());
    if (anyFocused && !req.allowWhenFocused) {
      return false;
    }

    if (!isTest) {
      this.notifiedKeys.set(req.dedupeKey, now);
    }

    try {
      const urgency: NotificationUrgency = req.urgency ?? "normal";
      const notification = new Notification({
        title: req.title,
        body: req.body,
        silent: req.silent === true,
        urgency,
      });
      notification.on("click", () => this.handleNotificationClick(req));
      notification.show();
      if (!anyFocused && req.flashFrame !== false) {
        this.requestAttention(urgency);
      }
      return true;
    } catch (err) {
      console.warn("[Electron] desktop notification failed:", err);
      return false;
    }
  }
}
