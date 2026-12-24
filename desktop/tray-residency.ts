import { app, Menu, Notification, Tray } from "electron";
import {
  BackgroundKeeper,
  IDLE_EXIT_CHOICES,
  readBackgroundSettings,
  writeBackgroundSettings,
  type BackgroundSettings,
} from "./background-policy";
import type { ActiveWorkSnapshot } from "./host-gateway";

export interface DesktopTrayResidencyHost {
  readonly isDev: boolean;
  isQuitting(): boolean;
  hasRunningGateway(): boolean;
  isActiveWorkConfirmed(): boolean;
  inspectActiveWork(): Promise<ActiveWorkSnapshot | null>;
  getAppIcon(): Electron.NativeImage | undefined;
  openMainWindow(): void;
  quitApp(): void;
}

/**
 * 后台常驻（混合策略）：
 * 关掉最后一个窗口时，没有进行中的任务就照常退出；有活跃任务（对话轮次 / 终端 /
 * 待确认权限 / 子智能体）则缩到托盘继续跑，任务全部结束后发系统通知，空闲超过
 * 设定时长（默认 30 分钟）自动退出。
 */
export class DesktopTrayResidency {
  private readonly host: DesktopTrayResidencyHost;
  private backgroundSettings: BackgroundSettings;
  private tray: Tray | null = null;
  private backgroundTimer: ReturnType<typeof setInterval> | null = null;
  private backgroundPollInFlight = false;
  private backgroundHintShown = false;
  private readonly backgroundKeeper: BackgroundKeeper;

  constructor(host: DesktopTrayResidencyHost) {
    this.host = host;
    this.backgroundSettings = readBackgroundSettings(this.backgroundDir());
    this.backgroundKeeper = new BackgroundKeeper({
      settings: this.backgroundSettings,
      onAllWorkDone: () =>
        this.notify("后台任务已完成", "AutumnFlow 里已经没有进行中的任务了。"),
      onInteractionNeeded: (pendingCount) =>
        this.notify(
          "智能体等待你的确认",
          `有 ${pendingCount} 项权限审批或提问需要你处理，点击打开窗口继续。`,
          "critical",
        ),
      onIdleExit: () => {
        console.log(
          `[Electron] 后台空闲超过 ${this.backgroundSettings.idleExitMinutes} 分钟，自动退出`,
        );
        this.host.quitApp();
      },
    });
  }

  get enabled(): boolean {
    return this.backgroundSettings.enabled;
  }

  private backgroundDir(): string {
    return app.getPath("userData");
  }

  notify(title: string, body: string, urgency: "low" | "normal" | "critical" = "normal"): void {
    if (!Notification.isSupported()) return;
    try {
      const notification = new Notification({ title, body, urgency });
      notification.on("click", () => this.host.openMainWindow());
      notification.show();
    } catch (err) {
      console.warn("[Electron] background notification failed:", err);
    }
  }

  private trayImage(): Electron.NativeImage | undefined {
    const icon = this.host.getAppIcon();
    if (!icon || icon.isEmpty()) return undefined;
    try {
      return icon.resize({
        width: process.platform === "darwin" ? 22 : 16,
        height: process.platform === "darwin" ? 22 : 16,
      });
    } catch {
      return icon;
    }
  }

  private refreshTrayMenu(): void {
    if (!this.tray) return;
    this.tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: "打开 AutumnFlow", click: () => this.host.openMainWindow() },
        { type: "separator" },
        {
          label: "空闲后自动退出",
          submenu: IDLE_EXIT_CHOICES.map((minutes) => ({
            label: minutes === 0 ? "不自动退出" : `${minutes} 分钟`,
            type: "radio" as const,
            checked: this.backgroundSettings.idleExitMinutes === minutes,
            click: () => {
              this.backgroundSettings = { ...this.backgroundSettings, idleExitMinutes: minutes };
              writeBackgroundSettings(this.backgroundDir(), this.backgroundSettings);
              this.backgroundKeeper.updateSettings(this.backgroundSettings);
              this.refreshTrayMenu();
            },
          })),
        },
        { type: "separator" },
        { label: "退出 AutumnFlow", click: () => this.host.quitApp() },
      ]),
    );
  }

  private showTray(): void {
    if (this.tray) return;
    const image = this.trayImage();
    if (!image) {
      console.warn("[Electron] 托盘图标缺失，后台常驻将没有托盘入口");
      return;
    }
    this.tray = new Tray(image);
    this.tray.setToolTip("AutumnFlow · 任务仍在后台运行");
    this.refreshTrayMenu();
    this.tray.on("double-click", () => this.host.openMainWindow());
  }

  enter(reason: string): void {
    if (this.tray || this.backgroundTimer) return;
    this.backgroundKeeper.begin();
    this.showTray();
    this.backgroundTimer = setInterval(() => void this.poll(), 4000);
    void this.poll();
    if (!this.backgroundHintShown) {
      this.backgroundHintShown = true;
      this.notify(
        "AutumnFlow 仍在后台运行",
        "关闭窗口不会中断任务。双击托盘图标可以重新打开，或从托盘菜单退出。",
      );
    }
    console.log(`[Electron] 窗口已关闭但保留后台运行（${reason}）`);
  }

  leave(): void {
    if (!this.tray && !this.backgroundTimer) return;
    this.backgroundKeeper.end();
    if (this.backgroundTimer) clearInterval(this.backgroundTimer);
    this.backgroundTimer = null;
    if (this.tray) {
      this.tray.destroy();
      this.tray = null;
    }
  }

  /**
   * One background sample. A dead/unreachable host means the tray would point at
   * nothing, so residency ends there instead of lingering.
   */
  private async poll(): Promise<void> {
    if (this.backgroundPollInFlight || this.host.isQuitting()) return;
    this.backgroundPollInFlight = true;
    try {
      const work = await this.host.inspectActiveWork();
      if (!work) {
        console.warn("[Electron] 后台巡检拿不到 active-work，停止常驻");
        this.leave();
        this.host.quitApp();
        return;
      }
      const pendingInteractions =
        (work.active.permissionsCount ?? work.active.permissions?.length ?? 0) +
        (work.active.elicitationsCount ?? work.active.elicitations?.length ?? 0);
      this.backgroundKeeper.markAttention(pendingInteractions);
      try {
        app.setBadgeCount(pendingInteractions);
      } catch {
        // ignore unsupported badge APIs
      }
      if (this.tray) {
        const statusText =
          pendingInteractions > 0
            ? `${pendingInteractions} 项等待你确认`
            : work.count > 0
              ? `${work.count} 项任务进行中`
              : "空闲中";
        this.tray.setToolTip(`AutumnFlow · ${statusText}`);
      }
      if (!this.backgroundKeeper.markWork(work.count)) {
        this.leave();
        this.host.quitApp();
      }
    } finally {
      this.backgroundPollInFlight = false;
    }
  }

  /** window-all-closed：有活跃工作才常驻，否则保持原来的“关窗即退出”。 */
  async exitOrStayResident(): Promise<void> {
    if (this.host.isQuitting() || this.host.isActiveWorkConfirmed()) {
      app.quit();
      return;
    }
    if (!this.host.isDev && this.host.hasRunningGateway() && this.backgroundSettings.enabled) {
      const work = await this.host.inspectActiveWork();
      if (work && work.count > 0) {
        this.enter(work.summary || `${work.count} 项进行中`);
        return;
      }
    }
    app.quit();
  }
}
