import { contextBridge, ipcRenderer, webUtils } from "electron";

/**
 * Minimal bridge: version/platform info + native dialogs + gateway token.
 * All ACP traffic stays on HTTP; the token authenticates it (see src/lib/gateway-auth.ts).
 */
contextBridge.exposeInMainWorld("autumnflow", {
  platform: process.platform,
  // Production Gateway host sets an HttpOnly SameSite=Strict cookie on the
  // document response; the renderer never needs the raw token. Dev still uses
  // the external Vite/gateway pair and the preload token path.
  authMode: process.env.ELECTRON_DEV === "1" ? "token" : "cookie",
  versions: {
    node: process.versions.node,
    chrome: process.versions.chrome,
    electron: process.versions.electron,
  },
  getGatewayToken: (): Promise<string> => ipcRenderer.invoke("gateway:getToken"),
  openDirectory: (opts?: { defaultPath?: string }): Promise<string | null> => ipcRenderer.invoke("dialog:openDirectory", opts),
  openPath: (p: string): Promise<void> => ipcRenderer.invoke("shell:openPath", p),
  setTitleBarOverlay: (opts: { color?: string; symbolColor?: string; height?: number }): Promise<void> =>
    ipcRenderer.invoke("window:setTitleBarOverlay", opts),
  minimize: (): Promise<void> => ipcRenderer.invoke("window:minimize"),
  maximize: (): Promise<void> => ipcRenderer.invoke("window:maximize"),
  close: (): Promise<void> => ipcRenderer.invoke("window:close"),
  isMaximized: (): Promise<boolean> => ipcRenderer.invoke("window:isMaximized"),
  notifications: {
    send: (payload: DesktopNotificationPayload): Promise<boolean> =>
      ipcRenderer.invoke("notification:send", payload),
    setBadge: (count: number): Promise<void> =>
      ipcRenderer.invoke("notification:setBadge", count),
    taskDone: (payload: TaskDoneNotification): Promise<boolean> =>
      ipcRenderer.invoke("notification:taskDone", payload),
  },
  updates: {
    getInfo: (): Promise<UpdateInfo> => ipcRenderer.invoke("update:getInfo"),
    getState: (): Promise<unknown> => ipcRenderer.invoke("update:getState"),
    check: (): Promise<void> => ipcRenderer.invoke("update:check"),
    setAutoCheck: (v: boolean): Promise<UpdateInfo> => ipcRenderer.invoke("update:setAutoCheck", v),
    download: (): Promise<void> => ipcRenderer.invoke("update:download"),
    install: (): Promise<void> => ipcRenderer.invoke("update:install"),
    openReleases: (): Promise<void> => ipcRenderer.invoke("update:openReleases"),
    onEvent: (cb: (e: unknown) => void): (() => void) => {
      const h = (_: unknown, e: unknown) => cb(e);
      ipcRenderer.on("update:event", h);
      return () => ipcRenderer.removeListener("update:event", h);
    },
  },
  workbench: {
    newWindow: (cwd?: string): Promise<void> => ipcRenderer.invoke("window:new", cwd),
    recentList: (): Promise<string[]> => ipcRenderer.invoke("recent:list"),
    recentAdd: (p: string): Promise<string[]> => ipcRenderer.invoke("recent:add", p),
    reveal: (p: string): Promise<void> => ipcRenderer.invoke("shell:reveal", p),
    copyText: (t: string): Promise<void> => ipcRenderer.invoke("clipboard:writeText", t),
    /** 拖入的系统文件 → 本机绝对路径（Electron 32+ 不再提供 File.path） */
    pathForFile: (f: File): string => {
      try {
        return webUtils.getPathForFile(f);
      } catch {
        return "";
      }
    },
    onCommand: (cb: (id: string, payload?: unknown) => void): (() => void) => {
      const h = (_: unknown, id: string, payload?: unknown) => cb(id, payload);
      ipcRenderer.on("app:command", h);
      return () => ipcRenderer.removeListener("app:command", h);
    },
  },
  browser: {
    getState: (): Promise<unknown> => ipcRenderer.invoke("browser:getState"),
    setViewport: (payload: {
      bounds?: { x: number; y: number; width: number; height: number } | null;
      visible: boolean;
      tabId?: string | null;
      ownerId?: string;
    }): Promise<void> => ipcRenderer.invoke("browser:setViewport", payload),
    open: (
      url: string,
      opts?: {
        tabId?: string;
        newTab?: boolean;
        viewport?: "desktop" | "tablet" | "mobile";
        deviceEmulation?: boolean;
        conversationId?: number | null;
        cwd?: string | null;
      },
    ): Promise<unknown> => ipcRenderer.invoke("browser:open", url, opts),
    navigate: (
      direction: "back" | "forward" | "reload" | "hard_reload" | "stop",
      tabId?: string,
    ): Promise<unknown> => ipcRenderer.invoke("browser:navigate", direction, tabId),
    toggleDevTools: (tabId?: string): Promise<unknown> =>
      ipcRenderer.invoke("browser:toggleDevTools", tabId),
    setZoom: (zoomFactor: number, tabId?: string): Promise<unknown> =>
      ipcRenderer.invoke("browser:setZoom", zoomFactor, tabId),
    openExternal: (tabId?: string): Promise<void> =>
      ipcRenderer.invoke("browser:openExternal", tabId),
    findInPage: (
      text: string,
      opts?: { forward?: boolean; findNext?: boolean; tabId?: string },
    ): Promise<void> => ipcRenderer.invoke("browser:findInPage", text, opts),
    stopFindInPage: (tabId?: string): Promise<void> =>
      ipcRenderer.invoke("browser:stopFindInPage", tabId),
    selectTab: (tabId: string): Promise<unknown> => ipcRenderer.invoke("browser:selectTab", tabId),
    closeTab: (tabId?: string): Promise<unknown> => ipcRenderer.invoke("browser:closeTab", tabId),
    closeConversationTabs: (conversationId: number): Promise<unknown> =>
      ipcRenderer.invoke("browser:closeConversationTabs", conversationId),
    setViewportPreset: (preset: "desktop" | "tablet" | "mobile", tabId?: string): Promise<unknown> =>
      ipcRenderer.invoke("browser:setViewportPreset", preset, tabId),
    setDeviceEmulation: (enabled: boolean, tabId?: string): Promise<unknown> =>
      ipcRenderer.invoke("browser:setDeviceEmulation", enabled, tabId),
    togglePopout: (tabId?: string): Promise<unknown> => ipcRenderer.invoke("browser:togglePopout", tabId),
    resumeHuman: (): Promise<unknown> => ipcRenderer.invoke("browser:resumeHuman"),
    getConsole: (tabId?: string): Promise<unknown> => ipcRenderer.invoke("browser:getConsole", tabId),
    clearConsole: (tabId?: string): Promise<unknown> => ipcRenderer.invoke("browser:clearConsole", tabId),
    captureScreenshot: (tabId?: string): Promise<unknown> =>
      ipcRenderer.invoke("browser:captureScreenshot", tabId),
    pickElement: (tabId?: string): Promise<unknown> =>
      ipcRenderer.invoke("browser:pickElement", tabId),
    cancelPickElement: (tabId?: string): Promise<void> =>
      ipcRenderer.invoke("browser:cancelPickElement", tabId),
    clearSiteData: (tabId?: string): Promise<unknown> =>
      ipcRenderer.invoke("browser:clearSiteData", tabId),
    duplicateTab: (tabId?: string): Promise<unknown> =>
      ipcRenderer.invoke("browser:duplicateTab", tabId),
    closeOtherTabs: (tabId?: string): Promise<unknown> =>
      ipcRenderer.invoke("browser:closeOtherTabs", tabId),
    openDownload: (id: string): Promise<void> =>
      ipcRenderer.invoke("browser:openDownload", id),
    revealDownload: (id: string): Promise<void> =>
      ipcRenderer.invoke("browser:revealDownload", id),
    dismissDownload: (id?: string): Promise<unknown> =>
      ipcRenderer.invoke("browser:dismissDownload", id),
    handleDialog: (
      accept: boolean,
      opts?: { promptText?: string; tabId?: string },
    ): Promise<unknown> => ipcRenderer.invoke("browser:handleDialog", accept, opts),
    setProxyMode: (mode: "system" | "direct"): Promise<unknown> =>
      ipcRenderer.invoke("browser:setProxyMode", mode),
    getNetworkBody: (requestId: number, tabId?: string): Promise<unknown> =>
      ipcRenderer.invoke("browser:getNetworkBody", requestId, tabId),
    onState: (cb: (snapshot: unknown) => void): (() => void) => {
      const h = (_: unknown, snapshot: unknown) => cb(snapshot);
      ipcRenderer.on("browser:state", h);
      return () => ipcRenderer.removeListener("browser:state", h);
    },
    onFindResult: (cb: (result: unknown) => void): (() => void) => {
      const h = (_: unknown, result: unknown) => cb(result);
      ipcRenderer.on("browser:findResult", h);
      return () => ipcRenderer.removeListener("browser:findResult", h);
    },
    onShortcut: (cb: (action: unknown) => void): (() => void) => {
      const h = (_: unknown, action: unknown) => cb(action);
      ipcRenderer.on("browser:shortcut", h);
      return () => ipcRenderer.removeListener("browser:shortcut", h);
    },
  },
});

type UpdateInstallMode = "silent" | "elevated" | "manual";
type LinuxPackageType = "appimage" | "deb" | "rpm" | "pacman";

type DesktopNotificationPayload = {
  category: "interaction" | "browser_human" | "task_done" | "background_task" | "auth_required" | "system";
  dedupeKey: string;
  title: string;
  body: string;
  urgency?: "low" | "normal" | "critical";
  silent?: boolean;
  allowWhenFocused?: boolean;
  flashFrame?: boolean;
  conversationId?: number | null;
  action?:
    | { kind: "open_conversation"; conversationId: number }
    | { kind: "open_browser"; conversationId: number | null; tabId?: string | null; cwd?: string | null }
    | { kind: "open_auth"; agentId?: string | null }
    | { kind: "focus" };
};

type TaskDoneNotification = {
  conversationId?: number | null;
  turnId?: string;
  status?: string;
  title: string;
  body: string;
};

type UpdateInfo = {
  version: string;
  enabled: boolean;
  isDev: boolean;
  canAutoInstall: boolean;
  installMode?: UpdateInstallMode;
  linuxPackageType?: LinuxPackageType;
  autoDownload?: boolean;
  autoCheck: boolean;
  lastChecked: number | null;
  platform: string;
};
