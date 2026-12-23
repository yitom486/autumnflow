import { BrowserWindow, clipboard, dialog, ipcMain, Notification, shell } from "electron";
import * as fs from "node:fs";
import { ensureGatewayToken } from "../server/universal/security";
import type {
  BrowserOpenOptions,
  BrowserViewportPayload,
  BrowserViewportPreset,
} from "../shared/browser-types";
import type { DesktopBrowserManager } from "./browser-manager";
import { addRecent, loadRecent } from "./recent";

const TASK_NOTIFICATION_DEDUPE_MS = 10 * 60_000;

export interface DesktopIpcHost {
  readonly isDev: boolean;
  readonly windows: Set<BrowserWindow>;
  readonly browserManager: DesktopBrowserManager;
  getPrimaryWindow(): BrowserWindow | null;
  assertOurSender(e: Electron.IpcMainInvokeEvent, channel: string): void;
  openMainWindow(): void;
  createWindow(cwd?: string): Promise<BrowserWindow>;
  reportStartupFailure(error: unknown): void;
  rebuildAppMenu(): void;
}

const senderWin = (e: Electron.IpcMainInvokeEvent) => BrowserWindow.fromWebContents(e.sender);

/**
 * Registers all main-process Electron IPC handlers (dialog, shell, window
 * controls, desktop task notifications, recent folders, built-in browser, and dev token).
 */
export function registerDesktopIpcHandlers(host: DesktopIpcHost): void {
  const notifiedTaskKeys = new Map<string, number>();

  // Native Desktop IPC Handlers: Folder selection & system explorer reveal
  ipcMain.handle("dialog:openDirectory", async (event, opts?: { defaultPath?: string }) => {
    host.assertOurSender(event, "dialog:openDirectory");
    const targetWin =
      senderWin(event) || host.getPrimaryWindow() || BrowserWindow.getFocusedWindow();
    const res = await dialog.showOpenDialog(targetWin!, {
      properties: ["openDirectory"],
      title: "选择项目工作区目录",
      defaultPath: opts?.defaultPath,
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });

  ipcMain.handle("shell:openPath", async (event, targetPath: string) => {
    host.assertOurSender(event, "shell:openPath");
    if (!targetPath) return;
    await shell.openPath(targetPath);
  });

  // Window controls styling (pure React handles 100% of the UI; kept as no-op for IPC compatibility)
  ipcMain.handle("window:setTitleBarOverlay", (event) => {
    host.assertOurSender(event, "window:setTitleBarOverlay");
  });

  ipcMain.handle("window:minimize", (e) => {
    host.assertOurSender(e, "window:minimize");
    senderWin(e)?.minimize();
  });

  ipcMain.handle("window:maximize", (e) => {
    host.assertOurSender(e, "window:maximize");
    const w = senderWin(e);
    if (!w) return;
    if (w.isMaximized()) w.unmaximize();
    else w.maximize();
  });

  ipcMain.handle("window:close", (e) => {
    host.assertOurSender(e, "window:close");
    senderWin(e)?.close();
  });

  ipcMain.handle("window:isMaximized", (e) => {
    host.assertOurSender(e, "window:isMaximized");
    return senderWin(e)?.isMaximized() ?? false;
  });

  ipcMain.handle("notification:taskDone", (event, raw: unknown) => {
    host.assertOurSender(event, "notification:taskDone");
    if (!Notification.isSupported()) return false;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const payload = raw as Record<string, unknown>;
    const title = typeof payload.title === "string" ? payload.title.trim().slice(0, 160) : "";
    const body = typeof payload.body === "string" ? payload.body.trim().slice(0, 500) : "";
    if (!title || !body) return false;
    const conversationId =
      typeof payload.conversationId === "number" &&
      Number.isInteger(payload.conversationId) &&
      payload.conversationId > 0
        ? payload.conversationId
        : null;
    const turnId = typeof payload.turnId === "string" ? payload.turnId.slice(0, 200) : "";
    const key = `${conversationId ?? "draft"}:${turnId || title}`;
    const now = Date.now();
    for (const [existingKey, at] of notifiedTaskKeys) {
      if (now - at > TASK_NOTIFICATION_DEDUPE_MS) notifiedTaskKeys.delete(existingKey);
    }
    if (notifiedTaskKeys.has(key)) return false;
    // The user is already looking at the app: don't steal attention.
    if ([...host.windows].some((w) => !w.isDestroyed() && w.isFocused())) return false;
    notifiedTaskKeys.set(key, now);
    try {
      const notification = new Notification({ title, body });
      notification.on("click", () => {
        host.openMainWindow();
        const target =
          BrowserWindow.getFocusedWindow() || [...host.windows].find((w) => !w.isDestroyed());
        if (target && !target.isDestroyed() && conversationId != null) {
          target.webContents.send("app:command", "conversation.open", conversationId);
        }
      });
      notification.show();
      return true;
    } catch (err) {
      console.warn("[Electron] task notification failed:", err);
      return false;
    }
  });

  // ---- 工作台：新窗口 / 最近文件夹 / 在文件管理器中显示 / 复制路径 ----
  ipcMain.handle("window:new", (e, cwd?: string) => {
    host.assertOurSender(e, "window:new");
    void host
      .createWindow(typeof cwd === "string" && cwd ? cwd : undefined)
      .catch(host.reportStartupFailure);
  });
  ipcMain.handle("recent:list", (e) => {
    host.assertOurSender(e, "recent:list");
    return loadRecent();
  });
  ipcMain.handle("recent:add", (e, p: string) => {
    host.assertOurSender(e, "recent:add");
    if (typeof p !== "string" || !p || !fs.existsSync(p)) return loadRecent();
    const list = addRecent(p);
    host.rebuildAppMenu();
    return list;
  });
  ipcMain.handle("shell:reveal", (e, p: string) => {
    host.assertOurSender(e, "shell:reveal");
    if (typeof p === "string" && p && fs.existsSync(p)) shell.showItemInFolder(p);
  });
  ipcMain.handle("clipboard:writeText", (e, t: string) => {
    host.assertOurSender(e, "clipboard:writeText");
    if (typeof t === "string") clipboard.writeText(t);
  });

  // ---- 内置原生浏览器（WebContentsView + CDP + Studio MCP 桥接） ----
  const { browserManager } = host;
  ipcMain.handle("browser:getState", (e) => {
    host.assertOurSender(e, "browser:getState");
    return browserManager.getState();
  });
  ipcMain.handle(
    "browser:setViewport",
    (e, payload: BrowserViewportPayload) => {
      host.assertOurSender(e, "browser:setViewport");
      browserManager.setDockedViewport(
        senderWin(e),
        payload?.bounds ?? null,
        Boolean(payload?.visible),
        {
          tabId: payload?.tabId,
          ownerId: typeof payload?.ownerId === "string" ? payload.ownerId : undefined,
        },
      );
    },
  );
  ipcMain.handle(
    "browser:open",
    (e, url: string, opts?: BrowserOpenOptions) => {
      host.assertOurSender(e, "browser:open");
      return browserManager.uiOpen(String(url || "about:blank"), opts);
    },
  );
  ipcMain.handle(
    "browser:navigate",
    (e, direction: "back" | "forward" | "reload", tabId?: string) => {
      host.assertOurSender(e, "browser:navigate");
      return browserManager.uiNavigate(direction, tabId);
    },
  );
  ipcMain.handle("browser:selectTab", (e, tabId: string) => {
    host.assertOurSender(e, "browser:selectTab");
    return browserManager.uiSelectTab(String(tabId || ""));
  });
  ipcMain.handle("browser:closeTab", (e, tabId?: string) => {
    host.assertOurSender(e, "browser:closeTab");
    return browserManager.uiCloseTab(tabId);
  });
  ipcMain.handle(
    "browser:setViewportPreset",
    (e, preset: BrowserViewportPreset, tabId?: string) => {
      host.assertOurSender(e, "browser:setViewportPreset");
      return browserManager.uiSetViewportPreset(preset, tabId);
    },
  );
  ipcMain.handle("browser:togglePopout", (e, tabId?: string) => {
    host.assertOurSender(e, "browser:togglePopout");
    return browserManager.uiTogglePopout(tabId);
  });
  ipcMain.handle("browser:resumeHuman", (e) => {
    host.assertOurSender(e, "browser:resumeHuman");
    return browserManager.uiResumeAfterHuman();
  });
  ipcMain.handle("browser:getConsole", (e, tabId?: string) => {
    host.assertOurSender(e, "browser:getConsole");
    return browserManager.uiGetConsole(tabId);
  });
  ipcMain.handle("browser:clearConsole", (e, tabId?: string) => {
    host.assertOurSender(e, "browser:clearConsole");
    return browserManager.uiClearConsole(tabId);
  });

  // 网关 token 交给页面：preload 透出 `autumnflow.getGatewayToken()`，前端
  // （src/lib/gateway-auth.ts）启动时取一次，之后所有 /api/universal/* 请求带
  // `Authorization: Bearer <token>`，PTY WebSocket 带 `?token=`。
  // 只响应本应用自己加载的页面（主窗口），其他 webContents 拿不到。
  ipcMain.handle("gateway:getToken", (event) => {
    host.assertOurSender(event, "gateway:getToken");
    // Production host authentication is the HttpOnly cookie; do not expose the
    // raw token to renderer JS. Dev uses the external gateway and still needs
    // the preload token path.
    if (!host.isDev) return "";
    return process.env.ACP_GATEWAY_TOKEN || ensureGatewayToken();
  });
}
