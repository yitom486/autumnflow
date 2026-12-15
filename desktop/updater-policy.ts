/**
 * Pure platform / package-type capability rules for Electron auto-updates.
 *
 * Kept free of Electron imports so unit tests can verify every platform and
 * Linux package layout directly against real temporary directories.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export type UpdateInstallMode = "silent" | "elevated" | "manual";
export type LinuxPackageType = "appimage" | "deb" | "rpm" | "pacman";

export interface UpdateCapability {
  readonly canAutoInstall: boolean;
  readonly installMode: UpdateInstallMode;
  readonly autoInstallOnAppQuit: boolean;
  readonly linuxPackageType?: LinuxPackageType;
}

export interface ResolveUpdateCapabilityInput {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly resourcesPath?: string;
}

const MANAGED_LINUX_PACKAGES = new Set<Exclude<LinuxPackageType, "appimage">>([
  "deb",
  "rpm",
  "pacman",
]);

function isManagedLinuxPackage(value: string): value is Exclude<LinuxPackageType, "appimage"> {
  return (
    value === "deb" ||
    value === "rpm" ||
    value === "pacman"
  );
}

/**
 * Mirrors electron-updater's Linux package-type probe (`resources/package-type`).
 */
export function readLinuxPackageType(resourcesPath?: string): Exclude<LinuxPackageType, "appimage"> | undefined {
  if (!resourcesPath) return undefined;
  try {
    const raw = fs.readFileSync(path.join(resourcesPath, "package-type"), "utf8").trim().toLowerCase();
    return isManagedLinuxPackage(raw) && MANAGED_LINUX_PACKAGES.has(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

export function resolveUpdateCapability(input: ResolveUpdateCapabilityInput = {}): UpdateCapability {
  const platform = input.platform ?? process.platform;
  const env = input.env ?? process.env;
  const resourcesPath = input.resourcesPath ?? (typeof process.resourcesPath === "string" ? process.resourcesPath : undefined);

  if (platform === "win32") {
    return {
      canAutoInstall: true,
      installMode: "silent",
      autoInstallOnAppQuit: true,
    };
  }

  if (platform === "darwin") {
    // Unsigned macOS builds cannot be replaced by Squirrel.Mac; enable via ACP_MAC_SIGNED=1 once notarized.
    if (env.ACP_MAC_SIGNED === "1") {
      return {
        canAutoInstall: true,
        installMode: "silent",
        autoInstallOnAppQuit: true,
      };
    }
    return {
      canAutoInstall: false,
      installMode: "manual",
      autoInstallOnAppQuit: false,
    };
  }

  if (platform === "linux") {
    // Snap manages its own updates and electron-updater disables itself under SNAP.
    if (env.SNAP) {
      return {
        canAutoInstall: false,
        installMode: "manual",
        autoInstallOnAppQuit: false,
      };
    }
    if (env.APPIMAGE) {
      return {
        canAutoInstall: true,
        installMode: "silent",
        autoInstallOnAppQuit: true,
        linuxPackageType: "appimage",
      };
    }
    const pkgType = readLinuxPackageType(resourcesPath);
    if (pkgType) {
      // electron-updater's DebUpdater / RpmUpdater / PacmanUpdater download in-place and
      // invoke pkexec + package manager on quitAndInstall. Avoid autoInstallOnAppQuit so
      // normal app shutdown / desktop logout never pops up an unexpected root password prompt.
      return {
        canAutoInstall: true,
        installMode: "elevated",
        autoInstallOnAppQuit: false,
        linuxPackageType: pkgType,
      };
    }
  }

  return {
    canAutoInstall: false,
    installMode: "manual",
    autoInstallOnAppQuit: false,
  };
}

export function canAutoInstall(
  platform = process.platform,
  env = process.env,
  resourcesPath?: string,
): boolean {
  return resolveUpdateCapability({ platform, env, resourcesPath }).canAutoInstall;
}

export function shouldAutoDownload(capability: UpdateCapability, autoCheck: boolean): boolean {
  return capability.canAutoInstall && autoCheck;
}

/** A setuid installer cannot elevate from a process with NoNewPrivs set. */
export function linuxElevationBlocked(statusPath = "/proc/self/status"): boolean {
  try {
    return /^NoNewPrivs:[ \t]+1[ \t]*$/m.test(fs.readFileSync(statusPath, "utf8"));
  } catch (err) {
    // If procfs is unavailable, leave the decision to the system authorizer.
    console.warn("[updater] Cannot read Linux privilege status", err);
    return false;
  }
}

export const LINUX_REOPEN_HINT =
  "当前进程无法申请管理员权限。请等任务结束，完全退出 AutumnFlow（包括托盘），再从系统应用菜单打开并重试。";

export function formatUpdateError(error: unknown, installMode: UpdateInstallMode): string {
  const raw = error instanceof Error ? error.message : String(error ?? "未知错误");
  if (installMode === "elevated" && /\bpkexec\b/i.test(raw)) {
    if (/\b126\b/.test(raw)) return "已取消系统管理员授权，更新尚未安装。可重新检查更新后重试。";
    if (/\b127\b/.test(raw)) {
      return "系统授权或安装命令失败（pkexec 127）。请检查桌面授权提示，或使用系统软件安装器手动更新。";
    }
  }
  return raw;
}
