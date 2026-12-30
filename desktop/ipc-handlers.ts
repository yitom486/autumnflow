import { BrowserWindow, clipboard, dialog, ipcMain, shell } from "electron";
import * as fs from "node:fs";
import { ensureGatewayToken } from "../server/universal/security";
import type {
  BrowserNavigateDirection,
  BrowserOpenOptions,
  BrowserViewportPayload,
  BrowserViewportPreset,
} from "../shared/browser-types";
import { parseDesktopNotificationRequest } from "../shared/notifications";
import type { DesktopBrowserManager } from "./browser-manager";
import type { DesktopNotificationCenter } from "./desktop-notifications";
import { addRecent, loadRecent } from "./recent";

export interface DesktopIpcHost {
  readonly isDev: boolean;
  readonly windows: Set<BrowserWindow>;
  readonly browserManager: DesktopBrowserManager;
  readonly notificationCenter: DesktopNotificationCenter;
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

  ipcMain.handle("notification:send", (event, raw: unknown) => {
    host.assertOurSender(event, "notification:send");
    const parsed = parseDesktopNotificationRequest(raw);
    if (!parsed) return false;
    return host.notificationCenter.send(parsed);
  });

  ipcMain.handle("notification:setBadge", (event, rawCount: unknown) => {
    host.assertOurSender(event, "notification:setBadge");
    const count = typeof rawCount === "number" ? rawCount : 0;
    host.notificationCenter.setAttentionBadge(count);
  });

  ipcMain.handle("notification:taskDone", (event, raw: unknown) => {
    host.assertOurSender(event, "notification:taskDone");
    const parsed = parseDesktopNotificationRequest(
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? { category: "task_done", ...raw }
        : raw,
    );
    if (!parsed) return false;
    return host.notificationCenter.send(parsed);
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
    (e, direction: BrowserNavigateDirection, tabId?: string) => {
      host.assertOurSender(e, "browser:navigate");
      return browserManager.uiNavigate(direction, tabId);
    },
  );
  ipcMain.handle("browser:toggleDevTools", (e, tabId?: string) => {
    host.assertOurSender(e, "browser:toggleDevTools");
    return browserManager.uiToggleDevTools(tabId);
  });
  ipcMain.handle("browser:setZoom", (e, zoomFactor: number, tabId?: string) => {
    host.assertOurSender(e, "browser:setZoom");
    return browserManager.uiSetZoom(Number(zoomFactor), tabId);
  });
  ipcMain.handle("browser:openExternal", (e, tabId?: string) => {
    host.assertOurSender(e, "browser:openExternal");
    return browserManager.uiOpenExternal(tabId);
  });
  ipcMain.handle(
    "browser:findInPage",
    (e, text: string, opts?: { forward?: boolean; findNext?: boolean; tabId?: string }) => {
      host.assertOurSender(e, "browser:findInPage");
      browserManager.uiFindInPage(String(text ?? ""), opts);
    },
  );
  ipcMain.handle("browser:stopFindInPage", (e, tabId?: string) => {
    host.assertOurSender(e, "browser:stopFindInPage");
    browserManager.uiStopFindInPage(tabId);
  });
  ipcMain.handle("browser:selectTab", (e, tabId: string) => {
    host.assertOurSender(e, "browser:selectTab");
    return browserManager.uiSelectTab(String(tabId || ""));
  });
  ipcMain.handle("browser:closeTab", (e, tabId?: string) => {
    host.assertOurSender(e, "browser:closeTab");
    return browserManager.uiCloseTab(tabId);
  });
  ipcMain.handle("browser:closeConversationTabs", (e, conversationId: number) => {
    host.assertOurSender(e, "browser:closeConversationTabs");
    if (typeof conversationId !== "number" || !Number.isInteger(conversationId)) {
      return browserManager.getState();
    }
    return browserManager.closeTabsForConversation(conversationId);
  });
  ipcMain.handle(
    "browser:setViewportPreset",
    (e, preset: BrowserViewportPreset, tabId?: string) => {
      host.assertOurSender(e, "browser:setViewportPreset");
      return browserManager.uiSetViewportPreset(preset, tabId);
    },
  );
  ipcMain.handle(
    "browser:setDeviceEmulation",
    (e, enabled: boolean, tabId?: string) => {
      host.assertOurSender(e, "browser:setDeviceEmulation");
      return browserManager.uiSetDeviceEmulation(Boolean(enabled), tabId);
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
  ipcMain.handle("browser:captureScreenshot", (e, tabId?: string) => {
    host.assertOurSender(e, "browser:captureScreenshot");
    return browserManager.uiCaptureScreenshot(tabId);
  });
  ipcMain.handle("browser:pickElement", (e, tabId?: string) => {
    host.assertOurSender(e, "browser:pickElement");
    return browserManager.uiPickElement(tabId);
  });
  ipcMain.handle("browser:cancelPickElement", (e, tabId?: string) => {
    host.assertOurSender(e, "browser:cancelPickElement");
    return browserManager.uiCancelPickElement(tabId);
  });
  ipcMain.handle("browser:clearSiteData", (e, tabId?: string) => {
    host.assertOurSender(e, "browser:clearSiteData");
    return browserManager.uiClearSiteData(tabId);
  });
  ipcMain.handle("browser:duplicateTab", (e, tabId?: string) => {
    host.assertOurSender(e, "browser:duplicateTab");
    return browserManager.uiDuplicateTab(tabId);
  });
  ipcMain.handle("browser:closeOtherTabs", (e, tabId?: string) => {
    host.assertOurSender(e, "browser:closeOtherTabs");
    return browserManager.uiCloseOtherTabs(tabId);
  });
  ipcMain.handle("browser:openDownload", (e, id: string) => {
    host.assertOurSender(e, "browser:openDownload");
    return browserManager.uiOpenDownload(String(id || ""));
  });
  ipcMain.handle("browser:revealDownload", (e, id: string) => {
    host.assertOurSender(e, "browser:revealDownload");
    browserManager.uiRevealDownload(String(id || ""));
  });
  ipcMain.handle("browser:dismissDownload", (e, id?: string) => {
    host.assertOurSender(e, "browser:dismissDownload");
    return browserManager.uiDismissDownload(id);
  });
  ipcMain.handle(
    "browser:handleDialog",
    (e, accept: boolean, opts?: { promptText?: string; tabId?: string }) => {
      host.assertOurSender(e, "browser:handleDialog");
      return browserManager.uiHandleDialog(Boolean(accept), opts);
    },
  );
  ipcMain.handle(
    "browser:setProxyMode",
    (e, mode: "system" | "direct") => {
      host.assertOurSender(e, "browser:setProxyMode");
      return browserManager.uiSetProxyMode(mode === "direct" ? "direct" : "system");
    },
  );
  ipcMain.handle(
    "browser:getNetworkBody",
    (e, requestId: number, tabId?: string) => {
      host.assertOurSender(e, "browser:getNetworkBody");
      return browserManager.uiGetNetworkBody(Number(requestId), tabId);
    },
  );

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
