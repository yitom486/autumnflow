/**
 * 自动更新状态机（渲染端），由主进程 desktop/updater.ts 经 IPC 推送事件驱动。
 * 流程仿 VS Code / Cursor：发现新版且支持原地更新时默认后台自动下载 → 下载完展示“重启并更新”，
 * 静默安装形态（Windows NSIS / Linux AppImage / 已签名 macOS）不点也会在退出时静默安装；
 * Linux deb/rpm/pacman 点“重启并更新”后经系统授权原地安装并重启。
 */
export type UpdateInstallMode = "silent" | "elevated" | "manual";
export type LinuxPackageType = "appimage" | "deb" | "rpm" | "pacman";

export type UpdateEvent =
  | { type: "checking"; manual?: boolean }
  | {
      type: "available";
      version: string;
      notes?: string;
      canAutoInstall: boolean;
      installMode?: UpdateInstallMode;
      autoDownloading?: boolean;
    }
  | { type: "not-available"; manual?: boolean; version?: string }
  | { type: "disabled"; manual?: boolean }
  | { type: "progress"; percent: number; version?: string; installMode?: UpdateInstallMode }
  | { type: "downloaded"; version: string; installMode?: UpdateInstallMode }
  | { type: "error"; message: string; manual?: boolean };

export type UpdateState =
  | { phase: "idle" }
  | { phase: "checking"; manual?: boolean }
  | { phase: "up-to-date"; version?: string; manual: boolean; at: number }
  | { phase: "disabled" }
  | {
      phase: "available";
      version: string;
      notes?: string;
      canAutoInstall: boolean;
      installMode?: UpdateInstallMode;
      dismissed: boolean;
    }
  | {
      phase: "downloading";
      version: string;
      percent: number;
      installMode?: UpdateInstallMode;
      dismissed?: boolean;
    }
  | {
      phase: "ready";
      version: string;
      installMode?: UpdateInstallMode;
      dismissed: boolean;
    }
  | { phase: "error"; message: string; version?: string };

export const initialUpdateState: UpdateState = { phase: "idle" };

export type UpdateAction = UpdateEvent | { type: "download-requested" } | { type: "dismiss" };

function versionOf(s: UpdateState): string | undefined {
  return "version" in s ? s.version : undefined;
}

function installModeOf(s: UpdateState): UpdateInstallMode | undefined {
  return "installMode" in s ? s.installMode : undefined;
}

export function updateReducer(state: UpdateState, action: UpdateAction): UpdateState {
  switch (action.type) {
    case "checking":
      // 已在下载或已就绪时，后台定时检查不应把 UI 打回去
      return state.phase === "downloading" || state.phase === "ready" ? state : { phase: "checking", manual: action.manual };
    case "not-available":
      if (state.phase !== "checking" && state.phase !== "idle" && state.phase !== "up-to-date" && state.phase !== "error") return state;
      // 手动检查要明确告诉用户“已是最新”；自动检查静默（但关于页仍显示）
      return { phase: "up-to-date", version: action.version, manual: !!action.manual || (state.phase === "checking" && !!state.manual), at: Date.now() };
    case "disabled":
      return { phase: "disabled" };
    case "available":
      if (state.phase === "downloading" || state.phase === "ready") return state;
      if (action.autoDownloading && action.canAutoInstall) {
        return {
          phase: "downloading",
          version: action.version,
          percent: 0,
          ...(action.installMode ? { installMode: action.installMode } : {}),
        };
      }
      return {
        phase: "available",
        version: action.version,
        notes: action.notes,
        canAutoInstall: action.canAutoInstall,
        ...(action.installMode ? { installMode: action.installMode } : {}),
        dismissed: false,
      };
    case "download-requested":
      if (state.phase === "available" || state.phase === "error") {
        const mode = installModeOf(state);
        return {
          phase: "downloading",
          version: versionOf(state) ?? "",
          percent: 0,
          ...(mode ? { installMode: mode } : {}),
        };
      }
      return state;
    case "progress": {
      const percent = Math.max(0, Math.min(100, Math.round(action.percent)));
      if (state.phase === "downloading") {
        return {
          ...state,
          percent,
          ...(action.version && !state.version ? { version: action.version } : {}),
          ...(action.installMode && !state.installMode ? { installMode: action.installMode } : {}),
        };
      }
      if (state.phase === "available" || state.phase === "checking" || state.phase === "idle") {
        const mode = action.installMode ?? installModeOf(state);
        return {
          phase: "downloading",
          version: action.version ?? versionOf(state) ?? "",
          percent,
          ...(mode ? { installMode: mode } : {}),
        };
      }
      return state;
    }
    case "downloaded": {
      const mode = action.installMode ?? installModeOf(state);
      return {
        phase: "ready",
        version: action.version,
        dismissed: false,
        ...(mode ? { installMode: mode } : {}),
      };
    }
    case "error":
      return { phase: "error", message: action.message, version: versionOf(state) };
    case "dismiss":
      if (state.phase === "available" || state.phase === "ready" || state.phase === "downloading") {
        return { ...state, dismissed: true };
      }
      if (state.phase === "error" || state.phase === "up-to-date" || state.phase === "disabled") {
        return { phase: "idle" };
      }
      return state;
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}
