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
      taskDone: (payload: {
        conversationId?: number | null;
        turnId?: string;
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
