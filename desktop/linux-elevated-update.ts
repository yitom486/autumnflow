/**
 * Detached out-of-process installer & relauncher for Linux managed packages
 * (deb / rpm / pacman).
 *
 * Why we bypass `electron-updater`'s built-in `DebUpdater` / `RpmUpdater` /
 * `PacmanUpdater` `quitAndInstall()`:
 * 1. `electron-updater` invokes `spawnSync("pkexec", ...)` directly on the
 *    Electron main thread, freezing the entire UI/Wayland event loop for the
 *    full polkit password prompt + 100 MB package unpack + AppArmor reload.
 * 2. When the main thread stays frozen past GNOME/Mutter's responsiveness
 *    window (or gets SIGKILLed mid-`dpkg`), the old Electron process dies
 *    before `spawnSync` returns, leaving a stale `SingletonLock` and never
 *    relaunching the newly installed version.
 * 3. Running `spawn(process.execPath)` inside `app.once("quit")` inherits the
 *    dying systemd unit's cgroup (which kills children on service exit).
 *
 * Instead, once the user confirms installation we spawn a detached helper in
 * an independent `systemd-run --user --scope` (or detached fallback) and let
 * the old Electron app shut down cleanly (`app.quit()`). The helper waits for
 * the old PID to exit, runs `pkexec` + package manager with positional argv
 * (zero shell injection), records any non-zero failure for next-launch UI
 * reporting, and `exec`s the app in a fresh user scope (`NoNewPrivs=0`).
 */
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { formatUpdateError, type LinuxPackageType } from "./updater-policy";

export type ManagedLinuxPackageType = Exclude<LinuxPackageType, "appimage">;

export interface LinuxElevatedUpdateRequest {
  readonly oldPid: number;
  readonly execPath: string;
  readonly packageType: ManagedLinuxPackageType;
  readonly packagePath: string;
  readonly resultFile: string;
  readonly targetVersion: string;
  readonly homeDir: string;
  /** Optional override for tests (skips real `systemd-run` probe). */
  readonly useSystemdScope?: boolean;
  /** Optional env override for tests. */
  readonly env?: NodeJS.ProcessEnv;
}

export interface PendingLinuxUpdateFailure {
  readonly version: string;
  readonly code: number;
  readonly elevator: string;
  readonly stderr: string;
}

const PENDING_RESULT_FILENAME = "pending-update-result.txt";

export function isManagedLinuxPackageType(
  value: LinuxPackageType | undefined,
): value is ManagedLinuxPackageType {
  return value === "deb" || value === "rpm" || value === "pacman";
}

export function pendingUpdateResultPath(userDataDir: string): string {
  return path.join(userDataDir, PENDING_RESULT_FILENAME);
}

/**
 * Returns the inner privileged `/bin/sh -c` snippet that expects the verified
 * package file path strictly as positional argument `$1`.
 */
export function buildLinuxPackageInstallSnippet(packageType: ManagedLinuxPackageType): string {
  switch (packageType) {
    case "deb":
      return [
        'if command -v dpkg >/dev/null 2>&1; then',
        '  dpkg -i "$1" || (apt-get install -f -y && dpkg -i "$1")',
        'elif command -v apt >/dev/null 2>&1; then',
        '  apt install -y --allow-unauthenticated --allow-downgrades --allow-change-held-packages "$1"',
        "else",
        '  echo "Neither dpkg nor apt command found." >&2',
        "  exit 127",
        "fi",
      ].join("\n");
    case "rpm":
      return [
        'if command -v zypper >/dev/null 2>&1; then',
        '  zypper --non-interactive --no-refresh install --allow-unsigned-rpm -f "$1"',
        'elif command -v dnf >/dev/null 2>&1; then',
        '  dnf install --nogpgcheck -y "$1"',
        'elif command -v yum >/dev/null 2>&1; then',
        '  yum install --nogpgcheck -y "$1"',
        'elif command -v rpm >/dev/null 2>&1; then',
        '  rpm -Uvh --replacepkgs --replacefiles --nodeps "$1"',
        "else",
        '  echo "No RPM package manager found." >&2',
        "  exit 127",
        "fi",
      ].join("\n");
    case "pacman":
      return [
        'if command -v pacman >/dev/null 2>&1; then',
        '  pacman -U --noconfirm "$1" || (pacman -Sy --noconfirm && pacman -U --noconfirm "$1")',
        "else",
        '  echo "pacman command not found." >&2',
        "  exit 127",
        "fi",
      ].join("\n");
    default: {
      const _exhaustive: never = packageType;
      return _exhaustive;
    }
  }
}

/**
 * Self-contained POSIX `/bin/sh` detached updater helper.
 * Positional arguments:
 *   $1 = oldPid
 *   $2 = execPath
 *   $3 = installSnippet (from buildLinuxPackageInstallSnippet)
 *   $4 = packagePath
 *   $5 = resultFile
 *   $6 = targetVersion
 */
export const LINUX_ELEVATED_UPDATE_SCRIPT = [
  'old_pid="$1"',
  'exec_path="$2"',
  'install_snippet="$3"',
  'pkg_path="$4"',
  'result_file="$5"',
  'target_version="$6"',
  "",
  "# Wait up to 20s for the old Electron instance to finish graceful shutdown.",
  "i=0",
  'while [ "$i" -lt 100 ]; do',
  '  if ! kill -0 "$old_pid" 2>/dev/null; then',
  "    break",
  "  fi",
  "  sleep 0.2",
  "  i=$((i + 1))",
  "done",
  "sleep 0.2",
  "",
  'elev=""',
  'if [ "$(id -u)" -eq 0 ]; then',
  '  elev="root"',
  'elif command -v pkexec >/dev/null 2>&1; then',
  '  elev="pkexec"',
  'elif command -v kdesudo >/dev/null 2>&1; then',
  '  elev="kdesudo"',
  'elif command -v gksudo >/dev/null 2>&1; then',
  '  elev="gksudo"',
  "fi",
  "",
  'err_file="$(mktemp "${TMPDIR:-/tmp}/autumnflow-update-err.XXXXXX" 2>/dev/null || echo "")"',
  "rc=0",
  'if [ "$elev" = "root" ]; then',
  '  if [ -n "$err_file" ]; then',
  '    /bin/sh -c "$install_snippet" _ "$pkg_path" >/dev/null 2>"$err_file" || rc=$?',
  "  else",
  '    /bin/sh -c "$install_snippet" _ "$pkg_path" >/dev/null 2>&1 || rc=$?',
  "  fi",
  'elif [ "$elev" = "pkexec" ]; then',
  '  if [ -n "$err_file" ]; then',
  '    pkexec --disable-internal-agent /bin/sh -c "$install_snippet" _ "$pkg_path" >/dev/null 2>"$err_file" || rc=$?',
  "  else",
  '    pkexec --disable-internal-agent /bin/sh -c "$install_snippet" _ "$pkg_path" >/dev/null 2>&1 || rc=$?',
  "  fi",
  'elif [ "$elev" = "kdesudo" ]; then',
  '  if [ -n "$err_file" ]; then',
  '    kdesudo --comment "AutumnFlow would like to update" -- /bin/sh -c "$install_snippet" _ "$pkg_path" >/dev/null 2>"$err_file" || rc=$?',
  "  else",
  '    kdesudo --comment "AutumnFlow would like to update" -- /bin/sh -c "$install_snippet" _ "$pkg_path" >/dev/null 2>&1 || rc=$?',
  "  fi",
  'elif [ "$elev" = "gksudo" ]; then',
  '  if [ -n "$err_file" ]; then',
  '    gksudo --message "AutumnFlow would like to update" -- /bin/sh -c "$install_snippet" _ "$pkg_path" >/dev/null 2>"$err_file" || rc=$?',
  "  else",
  '    gksudo --message "AutumnFlow would like to update" -- /bin/sh -c "$install_snippet" _ "$pkg_path" >/dev/null 2>&1 || rc=$?',
  "  fi",
  "else",
  "  rc=127",
  "fi",
  "",
  'if [ "$rc" -eq 0 ]; then',
  '  rm -f "$result_file" 2>/dev/null || true',
  "else",
  '  err_msg=""',
  '  if [ -n "$err_file" ] && [ -f "$err_file" ]; then',
  '    err_msg="$(tr "\\r\\n" "  " < "$err_file" | cut -c 1-400)"',
  "  fi",
  '  mkdir -p "$(dirname "$result_file")" 2>/dev/null || true',
  '  printf "version=%s\\ncode=%s\\nelevator=%s\\nstderr=%s\\n" "$target_version" "$rc" "${elev:-none}" "$err_msg" > "$result_file" 2>/dev/null || true',
  "fi",
  'if [ -n "$err_file" ]; then',
  '  rm -f "$err_file" 2>/dev/null || true',
  "fi",
  "",
  'launch_bin="$exec_path"',
  'if [ ! -x "$launch_bin" ] && command -v autumnflow >/dev/null 2>&1; then',
  '  launch_bin="$(command -v autumnflow)"',
  "fi",
  'if [ -x "$launch_bin" ]; then',
  '  if [ "${AUTUMNFLOW_UPDATER_NO_SYSTEMD_SCOPE:-0}" != "1" ] && command -v systemd-run >/dev/null 2>&1 && systemd-run --user --scope --quiet -- /bin/true >/dev/null 2>&1; then',
  '    exec systemd-run --user --scope --quiet --description="AutumnFlow" -- "$launch_bin" </dev/null >/dev/null 2>&1',
  "  fi",
  '  exec "$launch_bin" </dev/null >/dev/null 2>&1',
  "fi",
].join("\n");

let cachedSystemdUserScopeAvailable: boolean | null = null;

export function canUseSystemdUserScope(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.AUTUMNFLOW_UPDATER_NO_SYSTEMD_SCOPE === "1") return false;
  if (cachedSystemdUserScopeAvailable !== null) return cachedSystemdUserScopeAvailable;
  try {
    const res = spawnSync("systemd-run", ["--user", "--scope", "--quiet", "--", "/bin/true"], {
      env,
      stdio: "ignore",
      timeout: 1500,
    });
    cachedSystemdUserScopeAvailable = res.status === 0;
  } catch {
    cachedSystemdUserScopeAvailable = false;
  }
  return cachedSystemdUserScopeAvailable;
}

/**
 * Spawns the detached Linux elevated updater helper in an independent systemd
 * user scope (when available) so exiting the old Electron process cannot kill
 * the installer or the relaunched application.
 */
export function spawnDetachedLinuxElevatedUpdate(request: LinuxElevatedUpdateRequest): void {
  const snippet = buildLinuxPackageInstallSnippet(request.packageType);
  const shArgs = [
    "-c",
    LINUX_ELEVATED_UPDATE_SCRIPT,
    "autumnflow-updater",
    String(request.oldPid),
    request.execPath,
    snippet,
    request.packagePath,
    request.resultFile,
    request.targetVersion,
  ];
  const env = request.env ?? process.env;
  const useScope = request.useSystemdScope ?? canUseSystemdUserScope(env);
  const command = useScope ? "systemd-run" : "/bin/sh";
  const args = useScope
    ? ["--user", "--scope", "--quiet", "--description=AutumnFlow Updater", "--", "/bin/sh", ...shArgs]
    : shArgs;

  const child = spawn(command, args, {
    detached: true,
    stdio: "ignore",
    cwd: request.homeDir,
    env,
  });
  child.on("error", (err) => {
    console.error("[updater] Detached Linux updater helper failed to start:", err);
  });
  child.unref();
}

export function parsePendingUpdateFailure(raw: string): PendingLinuxUpdateFailure | null {
  const fields: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1);
    fields[key] = val;
  }
  const code = Number(fields.code);
  if (!Number.isInteger(code) || code === 0) return null;
  return {
    version: (fields.version ?? "").trim(),
    code,
    elevator: (fields.elevator ?? "none").trim() || "none",
    stderr: (fields.stderr ?? "").trim(),
  };
}

export function consumePendingLinuxUpdateFailure(
  userDataDir: string,
): PendingLinuxUpdateFailure | null {
  const filePath = pendingUpdateResultPath(userDataDir);
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  try {
    fs.unlinkSync(filePath);
  } catch {
    // ignore cleanup error
  }
  return parsePendingUpdateFailure(raw);
}

export function formatPendingLinuxUpdateFailure(failure: PendingLinuxUpdateFailure): string {
  if (failure.elevator === "pkexec" && (failure.code === 126 || failure.code === 127)) {
    return formatUpdateError(new Error(`Command pkexec exited with code ${failure.code}`), "elevated");
  }
  if (failure.elevator === "none" && failure.code === 127) {
    return formatUpdateError(new Error("Command pkexec exited with code 127"), "elevated");
  }
  const versionPrefix = failure.version ? `${failure.version} ` : "";
  const detail = failure.stderr ? `：${failure.stderr}` : "";
  return `${versionPrefix}更新安装失败（退出码 ${failure.code}）${detail}`;
}
