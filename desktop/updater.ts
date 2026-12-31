/**
 * 自动更新（electron-updater + GitHub Releases）。
 * - 支持自动安装的平台（Windows NSIS / Linux AppImage / Linux deb·rpm·pacman / 已签名 macOS）
 *   在开启自动更新时默认后台自动下载（autoDownload=true），就绪后提示“重启并更新”。
 * - 静默原地安装形态（Windows NSIS / Linux AppImage / 已签名 macOS）开启 autoInstallOnAppQuit=true，
 *   退出应用时也会静默完成替换；Linux deb/rpm/pacman 需要 pkexec 授权，仅在用户点击“重启并更新”时原地安装并重启。
 * - 手动“检查更新”一定给结果（已是最新 / 正在自动下载 / 有新版 / 出错）；自动检查与下载可在设置里关掉。
 * - 窗口不在前台时，下载完成（或仅支持手动下载的平台发现新版）发系统通知，点通知打开“设置 → 关于”。
 */
import { app, BrowserWindow, dialog, ipcMain, Notification, shell } from "electron";
import { autoUpdater } from "electron-updater";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  consumePendingLinuxUpdateFailure,
  formatPendingLinuxUpdateFailure,
  isManagedLinuxPackageType,
  pendingUpdateResultPath,
  spawnDetachedLinuxElevatedUpdate,
} from "./linux-elevated-update";
import {
  canAutoInstall,
  formatUpdateError,
  linuxElevationBlocked,
  LINUX_REOPEN_HINT,
  resolveUpdateCapability,
  shouldAutoDownload,
  type LinuxPackageType,
  type UpdateInstallMode,
} from "./updater-policy";

export { canAutoInstall, resolveUpdateCapability, shouldAutoDownload, type LinuxPackageType, type UpdateInstallMode };

const RELEASES_URL = "https://github.com/yitom486/autumnflow/releases/latest";
const FIRST_CHECK_DELAY_MS = 10_000;
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

interface UpdateSettings {
  autoCheck: boolean;
  lastChecked: number | null;
}

const settingsFile = () => path.join(app.getPath("userData"), "update-settings.json");

function loadSettings(): UpdateSettings {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(settingsFile(), "utf8"));
    if (typeof raw !== "object" || raw === null) {
      return { autoCheck: true, lastChecked: null };
    }
    const data = raw as Record<string, unknown>;
    return {
      autoCheck: data.autoCheck !== false,
      lastChecked: typeof data.lastChecked === "number" ? data.lastChecked : null,
    };
  } catch {
    return { autoCheck: true, lastChecked: null };
  }
}

function saveSettings(s: UpdateSettings) {
  try {
    fs.writeFileSync(settingsFile(), JSON.stringify(s));
  } catch {}
}

function notifyIfBackground(title: string, body: string, onOpenWindow?: () => void) {
  const anyFocused = BrowserWindow.getAllWindows().some((w) => w.isFocused());
  if (anyFocused || !Notification.isSupported()) return;
  const n = new Notification({ title, body });
  n.on("click", () => {
    const w = BrowserWindow.getAllWindows()[0];
    if (!w) {
      // Background residency: there is no window to focus, so ask the shell to
      // recreate one instead of dropping the notification on the floor.
      onOpenWindow?.();
      return;
    }
    if (w.isMinimized()) w.restore();
    w.focus();
    w.webContents.send("app:command", "settings.about");
  });
  n.show();
}

let manualCheck = false;
let doCheck: (manual: boolean) => Promise<void> = async () => {};

/** 菜单“检查更新…”：打开关于页并手动检查。 */
export function checkForUpdatesFromMenu() {
  const w = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
  w?.webContents.send("app:command", "settings.about");
  void doCheck(true);
}

export interface UpdaterOptions {
  /** Native confirmation before quitting into an update; false cancels install. */
  beforeInstall?: () => Promise<boolean>;
  /** A failed installation must not authorize a later, unrelated quit. */
  onInstallFailed?: () => void;
  /** Recreate a window when an update notification is clicked while resident. */
  onOpenWindow?: () => void;
}

export function initUpdater(options: UpdaterOptions = {}) {
  const enabled = app.isPackaged && process.env.ACP_DISABLE_UPDATES !== "1";
  const capability = resolveUpdateCapability();
  const autoInstall = capability.canAutoInstall;
  let settings = loadSettings();
  let activeVersion: string | undefined;
  let downloadInFlight = false;
  let downloadedVersion: string | null = null;
  let downloadedFile: string | undefined;
  let installing = false;
  const elevated = capability.installMode === "elevated";
  let lastEvent: Record<string, unknown> | null = null;

  const autoDownloadEnabled = () => shouldAutoDownload(capability, settings.autoCheck);

  const broadcast = (payload: Record<string, unknown>) => {
    lastEvent = payload;
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send("update:event", payload);
    }
  };

  const info = () => ({
    version: app.getVersion(),
    enabled,
    isDev: !app.isPackaged,
    canAutoInstall: autoInstall,
    installMode: capability.installMode,
    linuxPackageType: capability.linuxPackageType,
    autoDownload: autoDownloadEnabled(),
    autoCheck: settings.autoCheck,
    lastChecked: settings.lastChecked,
    platform: process.platform,
  });

  doCheck = async (manual: boolean) => {
    if (!enabled) {
      if (manual) broadcast({ type: "disabled", manual: true });
      return;
    }
    if (downloadInFlight || installing) {
      return;
    }
    if (!manual && downloadedVersion) {
      return;
    }
    manualCheck = manual;
    autoUpdater.autoDownload = autoDownloadEnabled();
    try {
      const result = await autoUpdater.checkForUpdates();
      // When autoDownload is true, AppUpdater kicks off downloadUpdate() and returns its
      // promise here while also emitting the "error" event on failure; attach a no-op catch
      // so a failed background download never triggers an unhandled rejection.
      void result?.downloadPromise?.catch(() => {});
    } catch (e: unknown) {
      downloadInFlight = false;
      broadcast({ type: "error", message: formatUpdateError(e, capability.installMode), manual });
    } finally {
      settings = { ...settings, lastChecked: Date.now() };
      saveSettings(settings);
    }
  };

  ipcMain.handle("update:getInfo", () => info());
  ipcMain.handle("update:getState", () => lastEvent);
  ipcMain.handle("update:check", () => doCheck(true));
  ipcMain.handle("update:setAutoCheck", (_e, v: boolean) => {
    settings = { ...settings, autoCheck: !!v };
    saveSettings(settings);
    if (enabled) {
      autoUpdater.autoDownload = autoDownloadEnabled();
    }
    return info();
  });
  ipcMain.handle("update:download", async () => {
    if (!enabled) return;
    if (!autoInstall) {
      await shell.openExternal(RELEASES_URL);
      return;
    }
    if (downloadInFlight || installing) return;
    downloadInFlight = true;
    let errorBroadcasted = false;
    const onError = () => {
      errorBroadcasted = true;
    };
    autoUpdater.once("error", onError);
    try {
      await autoUpdater.downloadUpdate();
    } catch (e: unknown) {
      downloadInFlight = false;
      if (!errorBroadcasted) {
        broadcast({ type: "error", message: formatUpdateError(e, capability.installMode), manual: true });
      }
    } finally {
      autoUpdater.removeListener("error", onError);
    }
  });
  function installFailed(error: unknown) {
    installing = false;
    options.onInstallFailed?.();
    broadcast({ type: "error", message: formatUpdateError(error, capability.installMode), manual: true });
  }

  ipcMain.handle("update:install", async () => {
    if (!enabled || !autoInstall || !downloadedVersion || downloadInFlight || installing) return;
    installing = true;
    try {
      // Do this before prompting to interrupt work. A restricted process cannot
      // run pkexec, and starting another child from here inherits the same flag.
      if (elevated && linuxElevationBlocked()) {
        const file = downloadedFile;
        const cached = file && fs.existsSync(file);
        const { response } = await dialog.showMessageBox({
          type: "warning",
          title: "需要手动更新",
          message: "当前无法自动安装更新，运行中的任务会继续。",
          detail: LINUX_REOPEN_HINT + (cached ? "\n也可以用系统软件安装器打开已下载的安装包。" : ""),
          buttons: [cached ? "显示安装包" : "打开下载页", "稍后"],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
        });
        if (response === 0) {
          if (cached && file) shell.showItemInFolder(file);
          else await shell.openExternal(RELEASES_URL);
        }
        installing = false;
        return;
      }
      if (options.beforeInstall && !(await options.beforeInstall())) {
        installing = false;
        return;
      }
    } catch (err) {
      installFailed(err);
      return;
    }
    setImmediate(() => {
      if (!installing) return;
      try {
        if (elevated && isManagedLinuxPackageType(capability.linuxPackageType)) {
          const packagePath = downloadedFile;
          if (!packagePath || !fs.existsSync(packagePath)) {
            installFailed(new Error("未找到已下载的安装包，请重新检查更新。"));
            return;
          }
          spawnDetachedLinuxElevatedUpdate({
            oldPid: process.pid,
            execPath: process.execPath,
            packageType: capability.linuxPackageType,
            packagePath,
            resultFile: pendingUpdateResultPath(app.getPath("userData")),
            targetVersion: downloadedVersion ?? activeVersion ?? "",
            homeDir: app.getPath("home"),
          });
          app.quit();
          return;
        }
        autoUpdater.quitAndInstall(true, true);
      } catch (err) {
        installFailed(err);
      }
    });
  });
  ipcMain.handle("update:openReleases", () => shell.openExternal(RELEASES_URL));

  if (!enabled) return;

  if (elevated) {
    const pendingFailure = consumePendingLinuxUpdateFailure(app.getPath("userData"));
    if (pendingFailure) {
      broadcast({
        type: "error",
        message: formatPendingLinuxUpdateFailure(pendingFailure),
        manual: true,
      });
    }
  }

  autoUpdater.autoDownload = autoDownloadEnabled();
  autoUpdater.autoInstallOnAppQuit = capability.autoInstallOnAppQuit;
  autoUpdater.allowPrerelease = false;
  autoUpdater.allowDowngrade = false;

  autoUpdater.on("checking-for-update", () => broadcast({ type: "checking", manual: manualCheck }));
  autoUpdater.on("update-not-available", () => broadcast({ type: "not-available", manual: manualCheck, version: app.getVersion() }));
  autoUpdater.on("update-available", (u) => {
    activeVersion = u.version;
    const autoDownloading = autoUpdater.autoDownload && autoInstall;
    if (autoDownloading) {
      downloadInFlight = true;
    }
    broadcast({
      type: "available",
      version: u.version,
      notes: typeof u.releaseNotes === "string" ? u.releaseNotes : undefined,
      canAutoInstall: autoInstall,
      installMode: capability.installMode,
      autoDownloading,
    });
    if (!autoDownloading) {
      notifyIfBackground("AutumnFlow 有新版本", `${u.version} 可以更新了`, options.onOpenWindow);
    }
  });
  autoUpdater.on("download-progress", (p) => {
    downloadInFlight = true;
    broadcast({
      type: "progress",
      percent: p.percent,
      version: activeVersion,
      installMode: capability.installMode,
    });
  });
  autoUpdater.on("update-downloaded", (u) => {
    downloadInFlight = false;
    downloadedFile = u.downloadedFile;
    downloadedVersion = u.version;
    activeVersion = u.version;
    broadcast({
      type: "downloaded",
      version: u.version,
      installMode: capability.installMode,
    });
    notifyIfBackground("AutumnFlow 更新已就绪", `${u.version} 已自动下载，重启即可完成更新`, options.onOpenWindow);
  });
  autoUpdater.on("error", (e) => {
    downloadInFlight = false;
    downloadedVersion = null;
    downloadedFile = undefined;
    if (installing) return installFailed(e);
    broadcast({
      type: "error",
      message: formatUpdateError(e, capability.installMode),
      manual: manualCheck,
    });
  });

  const autoCheck = () => {
    if (settings.autoCheck) void doCheck(false);
  };
  setTimeout(autoCheck, FIRST_CHECK_DELAY_MS);
  setInterval(autoCheck, CHECK_INTERVAL_MS).unref?.();
}
