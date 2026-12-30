/// <reference types="vite/client" />

interface Window {
  autumnflow?: {
    platform: string;
    authMode?: "token" | "cookie";
    versions: Record<string, string | undefined>;
    getGatewayToken?: () => Promise<string>;
    openDirectory?: (opts?: { defaultPath?: string }) => Promise<string | null>;
    openPath?: (p: string) => Promise<void>;
    setTitleBarOverlay?: (opts: { color?: string; symbolColor?: string; height?: number }) => Promise<void>;
    minimize?: () => Promise<void>;
    maximize?: () => Promise<void>;
    close?: () => Promise<void>;
    isMaximized?: () => Promise<boolean>;
    notifications?: {
      send?: (
        payload: import("../shared/notifications").DesktopNotificationRequest,
      ) => Promise<boolean>;
      setBadge?: (count: number) => Promise<void>;
      taskDone?: (payload: {
        conversationId?: number | null;
        turnId?: string;
        status?: string;
        title: string;
        body: string;
      }) => Promise<boolean>;
    };
    updates?: {
      getInfo: () => Promise<AcpUpdateInfo>;
      getState?: () => Promise<unknown>;
      check: () => Promise<void>;
      setAutoCheck: (v: boolean) => Promise<AcpUpdateInfo>;
      download: () => Promise<void>;
      install: () => Promise<void>;
      openReleases: () => Promise<void>;
      onEvent: (cb: (e: unknown) => void) => () => void;
    };
    workbench?: {
      newWindow: (cwd?: string) => Promise<void>;
      recentList: () => Promise<string[]>;
      recentAdd: (p: string) => Promise<string[]>;
      reveal: (p: string) => Promise<void>;
      copyText: (t: string) => Promise<void>;
      pathForFile?: (f: File) => string;
      onCommand: (cb: (id: string, payload?: unknown) => void) => () => void;
    };
    browser?: {
      getState: () => Promise<import("../shared/browser-types").BrowserStateSnapshot>;
      setViewport: (
        payload: import("../shared/browser-types").BrowserViewportPayload,
      ) => Promise<void>;
      open: (
        url: string,
        opts?: import("../shared/browser-types").BrowserOpenOptions,
      ) => Promise<import("../shared/browser-types").BrowserStateSnapshot>;
      navigate: (
        direction: import("../shared/browser-types").BrowserNavigateDirection,
        tabId?: string,
      ) => Promise<import("../shared/browser-types").BrowserStateSnapshot>;
      toggleDevTools?: (tabId?: string) => Promise<import("../shared/browser-types").BrowserStateSnapshot>;
      setZoom?: (
        zoomFactor: number,
        tabId?: string,
      ) => Promise<import("../shared/browser-types").BrowserStateSnapshot>;
      openExternal?: (tabId?: string) => Promise<void>;
      findInPage?: (
        text: string,
        opts?: { forward?: boolean; findNext?: boolean; tabId?: string },
      ) => Promise<void>;
      stopFindInPage?: (tabId?: string) => Promise<void>;
      selectTab: (tabId: string) => Promise<import("../shared/browser-types").BrowserStateSnapshot>;
      closeTab: (tabId?: string) => Promise<import("../shared/browser-types").BrowserStateSnapshot>;
      closeConversationTabs?: (
        conversationId: number,
      ) => Promise<import("../shared/browser-types").BrowserStateSnapshot>;
      setViewportPreset: (
        preset: import("../shared/browser-types").BrowserViewportPreset,
        tabId?: string,
      ) => Promise<import("../shared/browser-types").BrowserStateSnapshot>;
      setDeviceEmulation?: (
        enabled: boolean,
        tabId?: string,
      ) => Promise<import("../shared/browser-types").BrowserStateSnapshot>;
      togglePopout: (tabId?: string) => Promise<import("../shared/browser-types").BrowserStateSnapshot>;
      resumeHuman: () => Promise<import("../shared/browser-types").BrowserStateSnapshot>;
      getConsole: (tabId?: string) => Promise<import("../shared/browser-types").BrowserConsoleResult>;
      clearConsole: (tabId?: string) => Promise<import("../shared/browser-types").BrowserStateSnapshot>;
      captureScreenshot?: (
        tabId?: string,
      ) => Promise<import("../shared/browser-types").BrowserScreenshotResult>;
      pickElement?: (
        tabId?: string,
      ) => Promise<import("../shared/browser-types").BrowserPickedElement | null>;
      cancelPickElement?: (tabId?: string) => Promise<void>;
      clearSiteData?: (
        tabId?: string,
      ) => Promise<import("../shared/browser-types").BrowserStateSnapshot>;
      duplicateTab?: (
        tabId?: string,
      ) => Promise<import("../shared/browser-types").BrowserStateSnapshot>;
      closeOtherTabs?: (
        tabId?: string,
      ) => Promise<import("../shared/browser-types").BrowserStateSnapshot>;
      openDownload?: (id: string) => Promise<void>;
      revealDownload?: (id: string) => Promise<void>;
      dismissDownload?: (
        id?: string,
      ) => Promise<import("../shared/browser-types").BrowserStateSnapshot>;
      handleDialog?: (
        accept: boolean,
        opts?: { promptText?: string; tabId?: string },
      ) => Promise<import("../shared/browser-types").BrowserStateSnapshot>;
      setProxyMode?: (
        mode: import("../shared/browser-types").BrowserProxyMode,
      ) => Promise<import("../shared/browser-types").BrowserStateSnapshot>;
      getNetworkBody?: (
        requestId: number,
        tabId?: string,
      ) => Promise<import("../shared/browser-types").BrowserNetworkBodyResult>;
      onState: (cb: (snapshot: import("../shared/browser-types").BrowserStateSnapshot) => void) => () => void;
      onFindResult?: (cb: (result: import("../shared/browser-types").BrowserFindResult) => void) => () => void;
      onShortcut?: (cb: (action: import("../shared/browser-types").BrowserShortcutAction) => void) => () => void;
    };
  };
}

type AcpUpdateInstallMode = "silent" | "elevated" | "manual";
type AcpLinuxPackageType = "appimage" | "deb" | "rpm" | "pacman";

interface AcpUpdateInfo {
  version: string;
  enabled: boolean;
  isDev: boolean;
  canAutoInstall: boolean;
  installMode?: AcpUpdateInstallMode;
  linuxPackageType?: AcpLinuxPackageType;
  autoDownload?: boolean;
  autoCheck: boolean;
  lastChecked: number | null;
  platform: string;
}
