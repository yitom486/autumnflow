/**
 * AutumnFlow desktop shell (Electron main).
 * Starts the Node gateway in-process, then opens the Studio window on it.
 * Dev: ELECTRON_DEV=1 ELECTRON_START_URL=http://localhost:25188 (external vite+gateway).
 */
import { app, BrowserWindow, dialog, Menu, nativeImage, powerMonitor, shell } from "electron";
import * as path from "node:path";
import * as fs from "node:fs";
import { resolveRuntimeConfig } from "../shared/runtime-config";
import { hydrateProcessPath } from "../server/universal/platform/shell-env";
import { ensureGatewayToken } from "../server/universal/security";
import { initUpdater, checkForUpdatesFromMenu } from "./updater";
import { buildAppMenu, type MenuActions } from "./menu";
import { addRecent } from "./recent";
import { isTrustedSenderUrl } from "./sender-policy";
import { DesktopBrowserManager } from "./browser-manager";
import { readDaemonDescriptor } from "../server/daemon/protocol";
import {
  RendererConsoleTail,
  pruneCrashReports,
  writeCrashReport,
  type CrashReportApp,
  type CrashReportPhase,
  type CrashReportSource,
} from "./crash-report";
import {
  CrashWindowTracker,
  buildRendererRecoveryUrl,
  isRecoverableMainFrameLoadError,
  mergeDisableFeatures,
  shouldDisableHardwareAcceleration,
  writeGpuFallback,
} from "./window-recovery";
import { DesktopGatewayController } from "./host-gateway";
import { DesktopNotificationCenter } from "./desktop-notifications";
import { DesktopTrayResidency } from "./tray-residency";
import { registerDesktopIpcHandlers } from "./ipc-handlers";

const isDev = !app.isPackaged && process.env.ELECTRON_DEV === "1";
hydrateProcessPath();
const runtime = resolveRuntimeConfig(process.env, process.argv, isDev ? "development" : "production");

// 设置 Windows 任务栏应用标识与独立分组，确保任务栏图标显示 AutumnFlow 图标而非 Electron 默认原子图标
if (process.platform === "win32") {
  app.setAppUserModelId(isDev ? "com.autumnflow.app.dev" : "com.autumnflow.app");
}

// 隔离应用名称与 userData 路径，避免开发模式下与本地其他未打包的 Electron 应用（如 inkdown）
// 共享 %APPDATA%\Electron 导致 Chromium ProcessSingleton 单例锁冲突（0x20 锁文件被占用错误）。
// 首次运行时把旧目录 acp-studio 复制到 autumnflow，之后的读写只走新目录。
app.name = isDev ? "autumnflow-dev" : "autumnflow";
try {
  const appDataRoot = app.getPath("appData");
  const userDataDir =
    process.env.ACP_USER_DATA_DIR ||
    path.join(appDataRoot, isDev ? "autumnflow-dev" : "autumnflow");
  if (!process.env.ACP_USER_DATA_DIR) {
    const legacyDir = path.join(appDataRoot, isDev ? "acp-studio-dev" : "acp-studio");
    if (!fs.existsSync(userDataDir) && fs.existsSync(legacyDir)) {
      try {
        fs.cpSync(legacyDir, userDataDir, { recursive: true, force: false, errorOnExist: false });
      } catch (err) {
        console.warn("[Electron] 迁移旧 userData 失败（保留旧目录）:", err);
      }
    }
  }
  app.setPath("userData", userDataDir);
} catch (err) {
  console.warn("[Electron] 无法设置独立 userData 路径:", err);
}

// Windows 11 + titleBarStyle:"hidden" 下，Chromium 的原生遮挡跟踪（CalculateNativeWinOcclusion）
// 在锁屏、息屏、最小化或被全屏窗口遮挡后极易丢弃 DirectComposition 合成表面，导致切回时整窗停在
// 原生 backgroundColor 黑屏。必须在 app.whenReady() 之前禁用该特性。
if (process.platform === "win32") {
  const existingDisable = app.commandLine.getSwitchValue("disable-features");
  app.commandLine.appendSwitch(
    "disable-features",
    mergeDisableFeatures(existingDisable, ["CalculateNativeWinOcclusion"]),
  );
}

if (shouldDisableHardwareAcceleration(app.getPath("userData"), process.env)) {
  app.disableHardwareAcceleration();
  console.warn("[Electron] 已禁用 GPU 硬件加速（兼容渲染模式）");
}

/** 所有窗口；每个窗口一个工作区（渲染端按窗口用 sessionStorage 隔离“当前工作区”）。 */
const windows = new Set<BrowserWindow>();
let win: BrowserWindow | null = null; // 最近聚焦的窗口
let quitting = false;

const gpuCrashTracker = new CrashWindowTracker({ windowMs: 60_000, autoRecoverLimit: 2 });
let gpuFallbackDialogOpen = false;

/** 触发 Chromium 重新合成当前帧，缓解窗口唤醒/解锁/状态切换/GPU 重启后的表面残留或视口失步。 */
function repaintWindow(targetWin: BrowserWindow): void {
  if (targetWin.isDestroyed() || !targetWin.isVisible()) return;
  try {
    targetWin.webContents.invalidate();
  } catch {
    // ignore
  }
  browserManager.repaintWindowViews(targetWin);
}

function repaintAllWindows(): void {
  for (const w of windows) repaintWindow(w);
  browserManager.repaintAllViews();
}

const rendererConsole = new RendererConsoleTail();
const crashReportDir = () => path.join(app.getPath("userData"), "logs", "crashes");

function crashAppFacts(): CrashReportApp {
  return {
    name: app.getName(),
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    electron: process.versions.electron || "unknown",
    node: process.versions.node,
    locale: app.getLocale(),
  };
}

/** Best-effort async crash file; never blocks quitting or masks the failure. */
function recordCrash(source: CrashReportSource, phase: CrashReportPhase, error: unknown): void {
  try {
    const dir = crashReportDir();
    void writeCrashReport(dir, {
      source,
      phase,
      error,
      rendererConsole: rendererConsole.snapshot(),
      app: crashAppFacts(),
      time: new Date(),
    }).then((file) => {
      if (file) console.error(`[Electron] crash report written: ${file}`);
    });
  } catch (err) {
    console.error("[Electron] crash report setup failed:", err);
  }
}

function quitApp(): void {
  quitting = true;
  app.quit();
}

function getAppIcon(): Electron.NativeImage | undefined {
  const candidateDirs = [
    isDev ? path.join(app.getAppPath(), "public") : path.join(app.getAppPath(), "dist"),
    path.join(app.getAppPath(), "public"),
    path.join(app.getAppPath(), "dist"),
    path.join(process.cwd(), "public"),
  ];

  const candidateNames =
    process.platform === "win32" ? ["icon.ico", "icon.png"] : ["icon.png", "icon.ico"];

  for (const dir of candidateDirs) {
    for (const name of candidateNames) {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) {
        try {
          const img = nativeImage.createFromPath(p);
          if (!img.isEmpty()) return img;
        } catch {
          // ignore and continue
        }
      }
    }
  }

  return undefined;
}

function getSavedOverlayConfig(): { color: string; symbolColor: string } {
  try {
    const configPath = path.join(app.getPath("userData"), "theme-overlay.json");
    if (fs.existsSync(configPath)) {
      const data = JSON.parse(fs.readFileSync(configPath, "utf-8"));
      if (data && typeof data.color === "string" && typeof data.symbolColor === "string") {
        return data;
      }
    }
  } catch {
    // fallback
  }
  return { color: "#171717", symbolColor: "#a5a5a5" };
}

function getPreloadPath(): string {
  const candidates = [
    path.join(app.getAppPath(), "preload.cjs"),
    path.join(app.getAppPath(), "electron-dist", "preload.cjs"),
    path.join(process.cwd(), "electron-dist", "preload.cjs"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return path.join(app.getAppPath(), "electron-dist", "preload.cjs");
}

const gatewayController = new DesktopGatewayController({
  defaultGatewayPort: runtime.gatewayPort,
  defaultMcpPort: runtime.mcpPort,
  isQuitting: () => quitting,
  recordCrash,
  leaveBackground: () => trayResidency.leave(),
  quitApp,
  reloadAllWindows: () => {
    for (const w of windows) {
      if (!w.isDestroyed()) w.webContents.reload();
    }
  },
  hasOpenWindows: () => windows.size > 0,
  notifyBackground: (title, body) => trayResidency.notify(title, body),
});

const trayResidency = new DesktopTrayResidency({
  isDev,
  isQuitting: () => quitting,
  hasRunningGateway: () => gatewayController.hasGateway,
  isActiveWorkConfirmed: () => gatewayController.activeWorkConfirmed,
  inspectActiveWork: () => gatewayController.inspectActiveWork(),
  getAppIcon,
  openMainWindow: () => openMainWindow(),
  quitApp,
});

/** 生产版页面由网关伺服，所以基址要跟着实际端口走。 */
function startUrl(): string {
  return (
    process.env.ELECTRON_START_URL ||
    (isDev
      ? `http://localhost:${runtime.vitePort}`
      : `http://127.0.0.1:${gatewayController.gatewayPort}`)
  );
}

function windowUrl(cwd?: string): string {
  const u = new URL(startUrl());
  if (cwd) u.searchParams.set("cwd", cwd);
  if (process.env.ACP_DEFAULT_AGENT_ID) {
    u.searchParams.set("agent", process.env.ACP_DEFAULT_AGENT_ID);
  }
  return u.toString();
}

function openMainWindow(): void {
  trayResidency.leave();
  const existing = win && !win.isDestroyed() ? win : [...windows].find((w) => !w.isDestroyed());
  if (existing) {
    if (existing.isMinimized()) existing.restore();
    if (!existing.isVisible()) existing.show();
    existing.focus();
    return;
  }
  void createWindow().catch(reportStartupFailure);
}

async function loadURLWithRetry(
  targetWin: BrowserWindow,
  url: string,
  maxRetries = 30,
  intervalMs = 500,
) {
  for (let i = 0; i < maxRetries; i++) {
    if (targetWin.isDestroyed()) return;
    try {
      await targetWin.loadURL(url);
      return;
    } catch (err: unknown) {
      if (targetWin.isDestroyed()) return;
      if (i === maxRetries - 1) {
        throw new Error(
          `无法加载页面 ${url}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
}

const senderWin = (e: Electron.IpcMainInvokeEvent) => BrowserWindow.fromWebContents(e.sender);
const isOurWindow = (e: Electron.IpcMainInvokeEvent) => {
  const w = senderWin(e);
  return !!w && windows.has(w) && e.senderFrame === w.webContents.mainFrame;
};

/** Only the app-owned main frame may invoke native IPC. */
function assertOurSender(e: Electron.IpcMainInvokeEvent, channel: string): void {
  if (!isOurWindow(e) || !isTrustedSenderUrl(e.senderFrame?.url, startUrl())) {
    throw new Error(`${channel} denied: caller is not the AutumnFlow main window`);
  }
}

async function createWindow(cwd?: string): Promise<BrowserWindow> {
  // A visible window means the tray is no longer the only entry point.
  trayResidency.leave();
  const isMac = process.platform === "darwin";
  const appIcon = getAppIcon();
  const initialOverlay = getSavedOverlayConfig();

  const w = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    autoHideMenuBar: true,
    // 首帧底色跟随上次保存的主题标题栏色，避免启动时闪一下旧的蓝黑底
    backgroundColor: initialOverlay.color,
    title: "AutumnFlow",
    show: false,
    icon: appIcon,
    titleBarStyle: "hidden",
    ...(isMac
      ? {
          trafficLightPosition: { x: 12, y: 10 },
        }
      : {}),
    webPreferences: {
      preload: getPreloadPath(),
      contextIsolation: true,
      sandbox: false,
    },
  });
  // 先登记再加载页面：渲染端一启动就会通过 gateway:getToken 校验“是否本应用窗口”
  windows.add(w);
  win = w;
  // Electron ≥35 passes (event, details); older builds passed
  // (event, level, message, line, sourceId). Accept both so renderer warnings
  // keep reaching crash reports on either shape.
  w.webContents.on("console-message", ((...args: unknown[]) => {
    const details = args[1];
    const record =
      details !== null && typeof details === "object"
        ? (details as { level?: unknown; message?: unknown })
        : undefined;
    const level = typeof details === "number" ? details : record?.level;
    const message =
      typeof details === "number" ? String(args[2] ?? "") : String(record?.message ?? "");
    const severe = typeof level === "number" ? level >= 3 : level === "error" || level === "warning";
    if (severe) rendererConsole.push(`[${new Date().toISOString()}] ${message}`);
  }) as never);
  const rendererCrashTracker = new CrashWindowTracker({ windowMs: 60_000, autoRecoverLimit: 2 });
  let crashDialogOpen = false;
  let unresponsiveTimer: ReturnType<typeof setTimeout> | null = null;
  let unresponsiveDialogOpen = false;
  let mainFrameLoadRetries = 0;

  const clearUnresponsiveTimer = () => {
    if (unresponsiveTimer) {
      clearTimeout(unresponsiveTimer);
      unresponsiveTimer = null;
    }
  };

  const showRendererCrashDialog = (
    reason: string,
    exitCode: number,
    recoveryUrl: string,
    extraDetail?: string,
  ) => {
    if (crashDialogOpen || w.isDestroyed() || quitting) return;
    crashDialogOpen = true;
    const reasonLabel = reason === "oom" ? "内存耗尽 (OOM)" : reason;
    const safeUrl = buildRendererRecoveryUrl(w.webContents.getURL(), windowUrl(cwd), {
      reason,
      crashCount: 2,
      forceSafe: true,
    });
    const detailLines = [
      `退出码: ${exitCode}`,
      ...(extraDetail ? [extraDetail] : []),
      `诊断日志已写入: ${crashReportDir()}`,
      "",
      "后台服务和正在运行的任务不受影响，可点击「安全重新加载」或「重新加载」恢复界面。",
    ];
    void dialog
      .showMessageBox(w, {
        type: "error",
        title: "AutumnFlow 界面进程意外退出",
        message: `渲染进程异常退出（${reasonLabel}）`,
        detail: detailLines.join("\n"),
        buttons: ["安全重新加载", "重新加载", "关闭窗口"],
        defaultId: 0,
        cancelId: 2,
        noLink: true,
      })
      .then(({ response }) => {
        crashDialogOpen = false;
        if (w.isDestroyed() || quitting) return;
        if (response === 0 || response === 1) {
          rendererCrashTracker.reset();
          const targetUrl = response === 0 ? safeUrl : recoveryUrl;
          void loadURLWithRetry(w, targetUrl).catch((err) => {
            console.error("[Electron] 渲染进程手动恢复失败:", err);
            showRendererCrashDialog(
              reason,
              exitCode,
              recoveryUrl,
              `重新加载失败: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        } else {
          w.destroy();
        }
      })
      .catch((err) => {
        crashDialogOpen = false;
        console.error("[Electron] 无法显示渲染进程崩溃对话框:", err);
      });
  };

  w.webContents.on("render-process-gone", (_event, details) => {
    clearUnresponsiveTimer();
    const error = new Error(
      `Renderer process gone: ${details.reason} (exitCode=${details.exitCode})`,
    );
    recordCrash("renderer", "running", error);
    if (details.reason === "clean-exit" || quitting || w.isDestroyed()) return;

    const decision = rendererCrashTracker.record();
    const recoveryUrl = buildRendererRecoveryUrl(w.webContents.getURL(), windowUrl(cwd), {
      reason: details.reason,
      crashCount: decision.count,
    });

    if (decision.shouldAutoRecover) {
      console.warn(
        `[Electron] 渲染进程异常退出 (${details.reason}, exitCode=${details.exitCode})，正在自动恢复页面 (第 ${decision.count} 次)`,
      );
      setTimeout(() => {
        if (w.isDestroyed() || quitting) return;
        void loadURLWithRetry(w, recoveryUrl).catch((err) => {
          console.error("[Electron] 渲染进程自动恢复失败:", err);
          showRendererCrashDialog(
            details.reason,
            details.exitCode,
            recoveryUrl,
            `自动恢复失败: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }, 400);
      return;
    }

    showRendererCrashDialog(details.reason, details.exitCode, recoveryUrl);
  });

  w.webContents.on("unresponsive", () => {
    if (unresponsiveTimer || unresponsiveDialogOpen || quitting || w.isDestroyed()) return;
    unresponsiveTimer = setTimeout(() => {
      unresponsiveTimer = null;
      if (w.isDestroyed() || quitting || unresponsiveDialogOpen) return;
      unresponsiveDialogOpen = true;
      void dialog
        .showMessageBox(w, {
          type: "warning",
          title: "AutumnFlow 窗口暂时无响应",
          message: "界面主线程长时间未响应",
          detail: "后台服务和正在运行的任务不受影响。您可以选择重新加载窗口或继续等待。",
          buttons: ["重新加载", "继续等待"],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
        })
        .then(({ response }) => {
          unresponsiveDialogOpen = false;
          if (response === 0 && !w.isDestroyed() && !quitting) {
            w.webContents.reloadIgnoringCache();
          }
        })
        .catch(() => {
          unresponsiveDialogOpen = false;
        });
    }, 12_000);
  });
  w.webContents.on("responsive", () => {
    clearUnresponsiveTimer();
  });
  w.webContents.on("did-finish-load", () => {
    mainFrameLoadRetries = 0;
  });
  w.webContents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || !isRecoverableMainFrameLoadError(errorCode) || quitting || w.isDestroyed()) {
        return;
      }
      console.warn(
        `[Electron] 主页面加载失败 (code=${errorCode}): ${errorDescription} (${validatedURL})`,
      );
      if (mainFrameLoadRetries >= 2) return;
      mainFrameLoadRetries += 1;
      const retryUrl =
        validatedURL && /^https?:\/\//i.test(validatedURL) ? validatedURL : windowUrl(cwd);
      setTimeout(() => {
        if (w.isDestroyed() || quitting) return;
        void loadURLWithRetry(w, retryUrl, 6, 500).catch((err) => {
          console.error("[Electron] 主页面自动重连失败:", err);
        });
      }, 800 * mainFrameLoadRetries);
    },
  );
  w.on("restore", () => repaintWindow(w));
  w.on("show", () => repaintWindow(w));
  w.on("maximize", () => repaintWindow(w));
  w.on("unmaximize", () => repaintWindow(w));
  console.log(`[Electron] 桌面窗口已创建 (${isDev ? "开发版" : "正式版"})`);
  w.once("ready-to-show", () => {
    if (!w.isDestroyed()) {
      w.show();
      w.focus();
    }
  });
  let allowClose = false;
  let closeCheckInFlight = false;
  w.on("close", (event) => {
    if (
      allowClose ||
      !gatewayController.hasGateway ||
      gatewayController.activeWorkConfirmed ||
      windows.size > 1
    ) {
      return;
    }
    // 常驻模式：关窗不再等于退出，也不该弹“仍有任务在运行”的阻断对话框。
    // 缩到托盘还是直接退出，统一由 window-all-closed 的 active-work 巡检决定。
    if (trayResidency.enabled && !isDev) return;
    event.preventDefault();
    if (closeCheckInFlight) return;
    closeCheckInFlight = true;
    void gatewayController
      .confirmActiveWork("quit")
      .then((ok) => {
        closeCheckInFlight = false;
        if (!ok || w.isDestroyed()) return;
        allowClose = true;
        w.close();
      })
      .catch((err) => {
        closeCheckInFlight = false;
        console.error("[Electron] active-work close check failed:", err);
      });
  });
  w.on("closed", () => {
    clearUnresponsiveTimer();
    windows.delete(w);
    if (win === w) win = [...windows][0] || null;
  });

  if (appIcon && !w.isDestroyed()) {
    try {
      w.setIcon(appIcon);
    } catch {
      // ignore
    }
  }

  // 主进程级快捷键：正式版保留 Ctrl/Cmd+Shift+R 强制重载逃生入口；开发版额外开放 F12 / F5 / Ctrl+R
  w.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    const key = input.key.toLowerCase();
    if ((input.control || input.meta) && input.shift && key === "r") {
      w.webContents.reloadIgnoringCache();
      event.preventDefault();
      return;
    }
    if (!isDev) return;
    if (input.key === "F12" || (input.control && input.shift && key === "i")) {
      w.webContents.toggleDevTools();
      event.preventDefault();
    } else if (input.key === "F5" || (input.control && key === "r")) {
      w.webContents.reload();
      event.preventDefault();
    }
  });

  try {
    if (isDev) {
      await loadURLWithRetry(w, windowUrl(cwd));
    } else {
      await w.loadURL(windowUrl(cwd));
    }
    if (!w.isDestroyed()) {
      if (w.isMinimized()) w.restore();
      w.show();
      w.focus();
      console.log(`[Electron] 页面已加载，窗口已显示 (visible=${w.isVisible()})`);
    }
  } catch (error) {
    if (!w.isDestroyed()) w.destroy();
    throw new Error(
      `无法打开 AutumnFlow 页面 (${windowUrl(cwd)})。请检查服务是否成功启动后重试。`,
      { cause: error },
    );
  }

  // 外链（target=_blank / window.open）一律交给系统浏览器，不在应用里开新窗口
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });

  // 防止任何意外跳转（如 file:// 或外域）劫持主窗口；非同源导航一律拦截
  const appOrigin = (() => {
    try {
      return new URL(windowUrl(cwd)).origin;
    } catch {
      return null;
    }
  })();
  w.webContents.on("will-navigate", (event, url) => {
    try {
      const targetOrigin = new URL(url).origin;
      if (appOrigin && targetOrigin === appOrigin) return;
    } catch {
      // fall through and prevent invalid URL navigation
    }
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
  });

  // 注册全局编辑上下文右键菜单（输入框、聊天框、文本选区）
  w.webContents.on("context-menu", (_event, params) => {
    const { isEditable, selectionText } = params;
    const menuTemplate: Electron.MenuItemConstructorOptions[] = [];

    if (isEditable) {
      menuTemplate.push(
        { role: "undo", label: "撤销" },
        { role: "redo", label: "重做" },
        { type: "separator" },
        { role: "cut", label: "剪切" },
        { role: "copy", label: "复制" },
        { role: "paste", label: "粘贴" },
        { type: "separator" },
        { role: "selectAll", label: "全选" },
      );
    } else if (selectionText.trim().length > 0) {
      menuTemplate.push(
        { role: "copy", label: "复制" },
        { role: "selectAll", label: "全选" },
      );
    }

    if (isDev) {
      if (menuTemplate.length > 0) menuTemplate.push({ type: "separator" });
      menuTemplate.push({
        label: "检查元素",
        click: () => w.webContents.inspectElement(params.x, params.y),
      });
    }

    if (menuTemplate.length > 0) {
      Menu.buildFromTemplate(menuTemplate).popup({ window: w });
    }
  });
  w.on("focus", () => {
    win = w;
    notificationCenter.clearWindowFlash(w);
  });
  return w;
}

const notificationCenter = new DesktopNotificationCenter({
  windows,
  getPrimaryWindow: () => win,
  openMainWindow,
});

function reportStartupFailure(error: unknown) {
  console.error("[Electron] 启动或页面加载失败:", error);
  recordCrash("web-boot", "startup", error);
  dialog.showErrorBox(
    "AutumnFlow 启动失败",
    error instanceof Error ? error.message : String(error),
  );
  if (windows.size === 0) app.quit();
}

// ---- 内置原生浏览器（WebContentsView + CDP + Studio MCP 桥接） ----
const browserManager = new DesktopBrowserManager({
  getHostWindow: () =>
    BrowserWindow.getFocusedWindow() || win || [...windows].find((w) => !w.isDestroyed()) || null,
  broadcastState: (snapshot) => {
    for (const w of windows) {
      if (!w.isDestroyed()) {
        try {
          w.webContents.send("browser:state", snapshot);
        } catch {}
      }
    }
  },
  broadcastFindResult: (result) => {
    for (const w of windows) {
      if (!w.isDestroyed()) {
        try {
          w.webContents.send("browser:findResult", result);
        } catch {}
      }
    }
  },
  broadcastShortcut: (action) => {
    for (const w of windows) {
      if (!w.isDestroyed()) {
        try {
          w.webContents.send("browser:shortcut", action);
        } catch {}
      }
    }
  },
  notifyAgentOpenedBrowser: (event) => {
    // Broadcast to every live window so whichever window owns that conversation/workspace
    // routes the browser tab into its own bucket without hijacking unrelated windows.
    let deliveredToWindow = false;
    for (const w of windows) {
      if (!w.isDestroyed()) {
        deliveredToWindow = true;
        try {
          w.webContents.send("app:command", "workbench.openBrowser", event);
        } catch {}
      }
    }
    // In headless tray residency (all windows closed), raise the human-takeover notification
    // directly from the main process so browser login/2FA pauses never go unnoticed.
    if (event.humanRequired && !deliveredToWindow) {
      notificationCenter.send({
        category: "browser_human",
        dedupeKey: `browser-human:${event.tabId}:${event.pauseReason ?? ""}`,
        title: "内置浏览器 · 需要人工接管",
        body: event.pauseReason?.trim() || "请打开内置浏览器完成登录、验证或敏感确认操作。",
        urgency: "critical",
        flashFrame: true,
        conversationId: event.conversationId ?? null,
        action: {
          kind: "open_browser",
          conversationId: event.conversationId ?? null,
          tabId: event.tabId,
          cwd: event.cwd ?? null,
        },
      });
    }
  },
});

/** 打开文件夹：当前窗口已有工作区就开新窗口，否则在当前窗口打开（与 VS Code 相近）。 */
async function openFolderInto(p: string) {
  addRecent(p);
  buildAppMenu(menuActions, { isDev });
  const target = BrowserWindow.getFocusedWindow() || win;
  if (target && !target.isDestroyed()) target.webContents.send("app:command", "workspace.open", p);
  else await createWindow(p);
}

const menuActions: MenuActions = {
  openFolder: async () => {
    const target = BrowserWindow.getFocusedWindow() || win;
    if (target && !target.isDestroyed()) {
      target.webContents.send("app:command", "workspace.openFolder");
      return;
    }
    const res = await dialog.showOpenDialog({
      properties: ["openDirectory"],
      title: "打开文件夹",
    });
    if (!res.canceled && res.filePaths[0]) await openFolderInto(res.filePaths[0]);
  },
  openRecent: (p) => void openFolderInto(p),
  newWindow: () => void createWindow().catch(reportStartupFailure),
  checkForUpdates: () => checkForUpdatesFromMenu(),
};

registerDesktopIpcHandlers({
  isDev,
  windows,
  browserManager,
  notificationCenter,
  getPrimaryWindow: () => win,
  assertOurSender,
  openMainWindow,
  createWindow,
  reportStartupFailure,
  rebuildAppMenu: () => buildAppMenu(menuActions, { isDev }),
});

process.on("uncaughtException", (error) => {
  recordCrash("main", "running", error);
  console.error("[Electron] uncaught exception:", error);
});
process.on("unhandledRejection", (reason) => {
  recordCrash("main", "running", reason);
  console.error("[Electron] unhandled rejection:", reason);
});
app.on("child-process-gone", (_event, details) => {
  if (details.reason === "clean-exit") return;
  recordCrash(
    "child",
    "running",
    new Error(
      `Child process gone: type=${details.type} reason=${details.reason} exitCode=${details.exitCode} ` +
        `service=${details.serviceName || "n/a"} name=${details.name || "n/a"}`,
    ),
  );
  if (details.type !== "GPU" || quitting) return;

  const decision = gpuCrashTracker.record();
  console.warn(
    `[Electron] GPU 进程异常退出 (${details.reason}, exitCode=${details.exitCode})，正在重绘窗口 (第 ${decision.count} 次)`,
  );
  setTimeout(() => repaintAllWindows(), 150);
  setTimeout(() => repaintAllWindows(), 800);

  if (decision.shouldAutoRecover || gpuFallbackDialogOpen) return;
  gpuFallbackDialogOpen = true;
  writeGpuFallback(app.getPath("userData"), {
    disableHardwareAcceleration: true,
    reason: `${details.reason} (exitCode=${details.exitCode})`,
    updatedAt: Date.now(),
  });
  const target = BrowserWindow.getFocusedWindow() || win || [...windows][0];
  const prompt =
    target && !target.isDestroyed()
      ? dialog.showMessageBox(target, {
          type: "warning",
          title: "图形渲染进程多次异常退出",
          message: "已自动记录兼容模式（关闭 GPU 硬件加速）",
          detail:
            "检测到显卡渲染进程短时间内多次崩溃，可能导致窗口黑屏。建议重启应用以兼容模式运行，或先尝试重绘窗口。",
          buttons: ["以兼容模式重启", "重绘窗口", "稍后"],
          defaultId: 0,
          cancelId: 2,
          noLink: true,
        })
      : dialog.showMessageBox({
          type: "warning",
          title: "图形渲染进程多次异常退出",
          message: "已自动记录兼容模式（关闭 GPU 硬件加速）",
          detail: "检测到显卡渲染进程短时间内多次崩溃，建议重启应用以兼容模式运行。",
          buttons: ["以兼容模式重启", "稍后"],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
        });
  void prompt
    .then(({ response }) => {
      gpuFallbackDialogOpen = false;
      if (quitting) return;
      if (response === 0) {
        app.relaunch();
        quitApp();
      } else if (response === 1 && target && !target.isDestroyed()) {
        gpuCrashTracker.reset();
        for (const w of windows) {
          if (!w.isDestroyed()) w.webContents.reloadIgnoringCache();
        }
      }
    })
    .catch(() => {
      gpuFallbackDialogOpen = false;
    });
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", (_e, argv) => {
    trayResidency.leave();
    // 第二次启动带了目录参数（如 `autumnflow .`）→ 新窗口打开该目录；否则聚焦已有窗口
    const dir = argv
      .slice(1)
      .reverse()
      .find((a) => !a.startsWith("-") && fs.existsSync(a) && fs.statSync(a).isDirectory());
    if (dir) {
      void createWindow(path.resolve(dir)).catch(reportStartupFailure);
      return;
    }
    if (win) {
      if (win.isMinimized()) win.restore();
      if (!win.isVisible()) win.show();
      win.focus();
    }
  });

  app
    .whenReady()
    .then(async () => {
      void pruneCrashReports(crashReportDir());
      powerMonitor.on("resume", () => {
        setTimeout(() => repaintAllWindows(), 150);
      });
      powerMonitor.on("unlock-screen", () => {
        setTimeout(() => repaintAllWindows(), 150);
      });
      if (!isDev) await gatewayController.start();
      buildAppMenu(menuActions, { isDev });
      await createWindow();
      const daemonDesc = readDaemonDescriptor(runtime.mode);
      const bridgeMcpPort =
        gatewayController.activeMcpPort || daemonDesc?.mcpPort || runtime.mcpPort;
      browserManager.startBridge({
        mcpPort: bridgeMcpPort,
        token: process.env.ACP_GATEWAY_TOKEN || ensureGatewayToken(),
      });
      initUpdater({
        beforeInstall: () => gatewayController.confirmActiveWork("install"),
        onInstallFailed: () => {
          gatewayController.setActiveWorkConfirmed(false);
        },
        onOpenWindow: () => openMainWindow(),
      });
    })
    .catch(reportStartupFailure);

  app.on("activate", () => {
    if (windows.size === 0) void createWindow().catch(reportStartupFailure);
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") void trayResidency.exitOrStayResident();
  });

  let quitAfterHostShutdown = false;
  let quitCheckInFlight = false;
  app.on("before-quit", (event) => {
    if (quitAfterHostShutdown) return;
    quitting = true;
    trayResidency.leave();
    if (gatewayController.hasGateway && !gatewayController.activeWorkConfirmed && !quitCheckInFlight) {
      event.preventDefault();
      quitCheckInFlight = true;
      void gatewayController
        .confirmActiveWork("quit")
        .then((ok) => {
          quitCheckInFlight = false;
          if (ok) {
            app.quit();
            return;
          }
          // User chose to keep working: put the tray back that quitting removed.
          quitting = false;
          if (windows.size === 0 && !isDev && gatewayController.hasGateway && trayResidency.enabled) {
            trayResidency.enter("已取消退出");
          } else if (windows.size === 0) {
            // Residency is off, so a cancelled quit would otherwise leave a
            // window-less app: hand the user a window back.
            openMainWindow();
          }
        })
        .catch((err) => {
          console.error("[Electron] active-work quit check failed:", err);
          quitCheckInFlight = false;
          gatewayController.setActiveWorkConfirmed(true);
          quitting = true;
          app.quit();
        });
      return;
    }
    if (!gatewayController.hasGateway && !gatewayController.isClosing) {
      browserManager.dispose();
      return;
    }
    event.preventDefault();
    browserManager.dispose();
    void gatewayController.shutdownOnce().finally(() => {
      quitAfterHostShutdown = true;
      app.quit();
    });
  });

  const handleSignal = () => {
    void gatewayController.shutdownOnce().finally(() => app.quit());
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);
  process.on("exit", () => {
    gatewayController.killOnExit();
  });
}
