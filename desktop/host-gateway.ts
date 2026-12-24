import { app, dialog, shell } from "electron";
import * as fs from "node:fs";
import * as path from "node:path";
import { fork, type ChildProcess } from "node:child_process";
import { assertPortAvailable, PortUnavailableError } from "../server/port-availability";
import { ensureGatewayToken, gatewayTokenPreview } from "../server/universal/security";
import type { CrashReportPhase, CrashReportSource } from "./crash-report";

interface GatewayHandle {
  child: ChildProcess;
  close: () => Promise<void>;
}

export interface ActiveWorkSnapshot {
  count: number;
  summary: string;
  active: {
    turns: Array<{ conversationId?: number; turnId?: string; agentId?: string; sessionId?: string; ageMs?: number }>;
    ptys: Array<{ id: string; cwd: string }>;
    permissionsCount?: number;
    elicitationsCount?: number;
    permissions?: Array<{ agentId: string; sessionId: string; title: string }>;
    elicitations?: Array<{ agentId: string; sessionId: string; message: string }>;
    subagents?: Array<{ agentId: string; sessionId: string }>;
    connectedAgents?: string[];
  };
}

export interface DesktopGatewayControllerHost {
  readonly defaultGatewayPort: number;
  readonly defaultMcpPort: number;
  isQuitting(): boolean;
  recordCrash(source: CrashReportSource, phase: CrashReportPhase, error: unknown): void;
  leaveBackground(): void;
  quitApp(): void;
  reloadAllWindows(): void;
  hasOpenWindows(): boolean;
  notifyBackground(title: string, body: string): void;
}

const HOST_RESTART_DELAYS = [1000, 3000, 8000];

function hostScriptPath(): string {
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath, "app.asar.unpacked", "electron-dist", "host.cjs"),
        path.join(process.resourcesPath, "app.asar.unpacked", "host.cjs"),
      ]
    : [
        // `electron electron-dist/main.cjs` makes appPath = .../electron-dist.
        path.join(app.getAppPath(), "electron-dist", "host.cjs"),
        path.join(app.getAppPath(), "host.cjs"),
        path.join(app.getAppPath(), "..", "electron-dist", "host.cjs"),
      ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function resolvePublicDir(): string {
  if (process.env.ACP_PUBLIC_DIR) return process.env.ACP_PUBLIC_DIR;
  const candidates = [
    path.join(app.getAppPath(), "dist"),
    path.join(app.getAppPath(), "..", "dist"),
    path.join(__dirname, "..", "dist"),
    path.join(process.cwd(), "dist"),
  ];
  for (const cand of candidates) {
    if (fs.existsSync(path.join(cand, "index.html"))) return cand;
  }
  return path.join(app.getAppPath(), "dist");
}

/**
 * Manages the production Electron gateway host child process: startup, port
 * negotiation, crash recovery with backoff, active-work inspection, and graceful shutdown.
 */
export class DesktopGatewayController {
  private readonly host: DesktopGatewayControllerHost;
  private gateway: GatewayHandle | null = null;
  private gatewayReady = false;
  private hostShuttingDown = false;
  private hostStderr = "";
  private hostRestarts = 0;
  private hostRecovering = false;
  private hostClosePromise: Promise<void> | null = null;
  private _gatewayPort: number;
  private _activeMcpPort: number;
  private _activeWorkConfirmed = false;

  constructor(host: DesktopGatewayControllerHost) {
    this.host = host;
    this._gatewayPort = host.defaultGatewayPort;
    this._activeMcpPort = host.defaultMcpPort;
  }

  get gatewayPort(): number {
    return this._gatewayPort;
  }

  get activeMcpPort(): number {
    return this._activeMcpPort;
  }

  get hasGateway(): boolean {
    return this.gateway !== null;
  }

  get isClosing(): boolean {
    return this.hostClosePromise !== null;
  }

  get activeWorkConfirmed(): boolean {
    return this._activeWorkConfirmed;
  }

  setActiveWorkConfirmed(confirmed: boolean): void {
    this._activeWorkConfirmed = confirmed;
  }

  private appendHostStderr(chunk: Buffer | string): void {
    const text = String(chunk);
    this.hostStderr = (this.hostStderr + text).slice(-16 * 1024);
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) console.error(`[Host] ${line}`);
    }
  }

  async close(): Promise<void> {
    const handle = this.gateway;
    if (!handle) return;
    this.gateway = null;
    this.gatewayReady = false;
    this.hostShuttingDown = true;
    const child = handle.child;
    if (child.exitCode !== null || child.killed) return;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    try {
      child.send({ type: "shutdown" });
    } catch (err) {
      console.warn("[Electron] could not send host shutdown:", err);
    }
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 4500))]);
    if (child.exitCode === null) {
      try {
        child.kill("SIGTERM");
      } catch (err) {
        console.warn("[Electron] host SIGTERM failed:", err);
      }
      await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 1500))]);
    }
    if (child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch (err) {
        console.warn("[Electron] host SIGKILL failed:", err);
      }
    }
  }

  shutdownOnce(): Promise<void> {
    if (!this.hostClosePromise) {
      this.hostClosePromise = this.close();
    }
    return this.hostClosePromise;
  }

  killOnExit(): void {
    try {
      this.gateway?.child.kill();
    } catch {
      // ignore during process exit
    }
  }

  async inspectActiveWork(): Promise<ActiveWorkSnapshot | null> {
    if (!this.gatewayReady || !this.gateway) return null;
    try {
      const token = ensureGatewayToken();
      const res = await fetch(`http://127.0.0.1:${this._gatewayPort}/api/universal/active-work`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(2500),
      });
      if (!res.ok) {
        console.warn(`[Electron] active-work inspection failed: HTTP ${res.status}`);
        return null;
      }
      const data = (await res.json()) as { ok?: boolean } & ActiveWorkSnapshot;
      return data?.ok ? data : null;
    } catch (err) {
      console.warn("[Electron] active-work inspection unavailable:", err);
      return null;
    }
  }

  async confirmActiveWork(action: "quit" | "install"): Promise<boolean> {
    // Automation (E2E, scripted restarts) cannot answer the modal, and a
    // blocking message box would trap the quit forever. The guard is skipped
    // only when the caller opted out explicitly.
    if (process.env.ACP_DISABLE_ACTIVE_WORK_GUARD === "1") {
      this._activeWorkConfirmed = true;
      return true;
    }
    const work = await this.inspectActiveWork();
    if (!work) {
      if (action === "install") {
        dialog.showErrorBox("无法检查运行中的任务", "后端未响应，更新已取消。请稍后重试。");
        return false;
      }
      // A dead/unreachable host must not trap the user in a quit loop.
      this._activeWorkConfirmed = true;
      return true;
    }
    if (work.count === 0) {
      this._activeWorkConfirmed = true;
      return true;
    }
    const choice = dialog.showMessageBoxSync({
      type: "warning",
      title: "仍有任务在运行",
      message: `检测到 ${work.count} 个进行中的项`,
      detail: `${work.summary || "对话、终端或待确认请求"}。\n\n${
        action === "install" ? "继续安装会中断这些任务并重启应用。" : "继续退出会中断这些任务。"
      }`,
      buttons: [action === "install" ? "继续安装并重启" : "继续退出", "取消"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (choice !== 0) return false;
    this._activeWorkConfirmed = true;
    return true;
  }

  /**
   * A long-lived shell must not go silent when the host dies: a tray icon with no
   * backend is worse than a crashed window. Restart with backoff, reload windows.
   */
  private async handleHostLoss(child: ChildProcess, kind: string, error: Error): Promise<void> {
    if (this.hostRecovering) return;
    if (this.gateway && this.gateway.child !== child) return; // superseded by a newer host
    this.hostRecovering = true;
    try {
      this.gateway = null;
      this.gatewayReady = false;
      const attempt = this.hostRestarts;
      if (this.host.isQuitting() || attempt >= HOST_RESTART_DELAYS.length) {
        this.host.leaveBackground();
        dialog.showErrorBox(
          "AutumnFlow 后端已退出",
          `${error.message.split("\n")[0]}\n\n已尝试自动恢复 ${attempt} 次。诊断日志已写入用户数据目录。`,
        );
        this.host.quitApp();
        return;
      }
      this.hostRestarts += 1;
      const delay = HOST_RESTART_DELAYS[attempt];
      console.warn(`[Electron] 后端${kind}异常，${delay}ms 后第 ${this.hostRestarts} 次自动恢复`);
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (this.host.isQuitting()) return;
      try {
        await this.start();
      } catch (err) {
        const next = err instanceof Error ? err : new Error(String(err));
        this.host.recordCrash("child", "running", next);
        this.hostRecovering = false;
        await this.handleHostLoss(child, "重启失败", next);
        return;
      }
      // A host that stays up for a minute resets the backoff budget.
      setTimeout(() => {
        this.hostRestarts = 0;
      }, 60_000).unref?.();
      this.host.reloadAllWindows();
      if (!this.host.hasOpenWindows()) {
        this.host.notifyBackground("后端已重启", "后台服务已恢复；正在运行的轮次已中断。");
      }
    } finally {
      this.hostRecovering = false;
    }
  }

  async start(): Promise<void> {
    // 本函数只在 !isDev 时被调用：确保 token 已生成并进入进程环境，
    // 同一机器前后端共享同一 token。
    const token = ensureGatewayToken();
    if (!process.env.ACP_GATEWAY_TOKEN) process.env.ACP_GATEWAY_TOKEN = token;
    // 端口被别的程序当成"临时端口"占着（EACCES）不是致命错误：host 会自己往后
    // 找一个能用的。真有人监听（另一个实例）才在这里拦下并说明。
    try {
      await assertPortAvailable(this.host.defaultGatewayPort);
    } catch (error) {
      if (!(error instanceof PortUnavailableError) || error.code !== "EACCES") throw error;
      console.warn(
        `[Electron] 网关端口 ${this.host.defaultGatewayPort} 暂时被占用，host 会改用邻近端口: ${(error as Error).message}`,
      );
    }

    const publicDir = resolvePublicDir();
    process.env.ACP_PUBLIC_DIR = publicDir;
    try {
      process.chdir(app.getPath("home"));
    } catch {
      // ignore chdir failure
    }

    const hostScript = hostScriptPath();
    if (!fs.existsSync(hostScript)) {
      throw new Error(`Gateway host entry is missing: ${hostScript}`);
    }
    this.hostStderr = "";
    this.hostShuttingDown = false;
    const child = fork(hostScript, [], {
      execPath: process.execPath,
      cwd: app.getPath("home"),
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        ACP_RUNTIME_MODE: "production",
        AUTUMNFLOW_HOST_PARENT_PID: String(process.pid),
        PORT: String(this.host.defaultGatewayPort),
        MCP_PORT: String(this.host.defaultMcpPort),
        ACP_PUBLIC_DIR: publicDir,
        ACP_GATEWAY_TOKEN: token,
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    });
    this.gateway = { child, close: () => this.close() };
    child.stdout?.on("data", (chunk) => process.stdout.write(`[Host] ${String(chunk)}`));
    child.stderr?.on("data", (chunk) => this.appendHostStderr(chunk));
    child.on("error", (err) => {
      console.error("[Electron] host process error:", err);
    });
    child.on("message", (rawMessage: unknown) => {
      const message =
        rawMessage !== null && typeof rawMessage === "object"
          ? (rawMessage as { type?: unknown; path?: unknown; id?: unknown })
          : undefined;
      if (message?.type !== "trash" || typeof message.path !== "string") return;
      void shell
        .trashItem(message.path)
        .then(() => child.send({ type: "trash-result", id: message.id, ok: true }))
        .catch((err: unknown) => {
          child.send({
            type: "trash-result",
            id: message.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`Gateway host did not become ready within 30s.\n${this.hostStderr}`));
      }, 30_000);
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      child.on("message", (rawMessage: unknown) => {
        const message =
          rawMessage !== null && typeof rawMessage === "object"
            ? (rawMessage as {
                type?: unknown;
                port?: unknown;
                mcpPort?: unknown;
                error?: unknown;
              })
            : undefined;
        if (message?.type === "ready") {
          this.gatewayReady = true;
          // host 可能往后挪了端口（默认端口被临时占用），页面基址要跟着走。
          if (typeof message.port === "number" && message.port > 0) {
            this._gatewayPort = message.port;
          }
          if (typeof message.mcpPort === "number" && message.mcpPort > 0) {
            this._activeMcpPort = message.mcpPort;
          }
          console.log(
            `[Electron] gateway host ready at http://127.0.0.1:${this._gatewayPort} (token ${gatewayTokenPreview()})`,
          );
          settle();
        } else if (message?.type === "fatal") {
          const error = new Error(
            `Gateway host fatal: ${message.error || "unknown"}\n${this.hostStderr}`,
          );
          this.host.recordCrash("child", this.gatewayReady ? "running" : "startup", error);
          if (!settled) {
            settle(error);
          } else {
            void this.handleHostLoss(child, "fatal", error);
          }
        }
      });
      child.once("exit", (code, signal) => {
        const error = new Error(
          `Gateway host exited before ready (code=${code}, signal=${signal}).\n${this.hostStderr}`,
        );
        if (!settled) {
          this.host.recordCrash("child", "startup", error);
          settle(error);
          return;
        }
        if (!this.hostShuttingDown) {
          this.host.recordCrash("child", "running", error);
          void this.handleHostLoss(child, "退出", error);
        }
      });
    });
  }
}
