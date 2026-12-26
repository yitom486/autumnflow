/**
 * Host-aware subprocess resource protection helpers.
 *
 * 1. Prevents agent-triggered heavy builds (especially `cargo` / `rustc`, which
 *    default to `-j $(nproc)` and can spike RAM by several GB) from pushing
 *    memory-constrained desktops into swap thrashing or starving the UI shell.
 * 2. On Linux with systemd user scopes, places spawned agent/build/terminal
 *    subprocesses into a separate transient `systemd-run --user --scope` cgroup
 *    so `systemd-oomd` never kills the entire AutumnFlow Electron UI scope if a
 *    child compilation spikes RAM.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const GIB = 1024 * 1024 * 1024;
const ADAPTIVE_RAM_CEILING_GIB = 24;
const ADAPTIVE_TIGHT_RAM_GIB = 16;
const ADAPTIVE_MIN_CPUS = 6;

export interface AdaptiveBuildEnvOptions {
  cpuCount?: number;
  totalMemBytes?: number;
  cargoHome?: string;
}

export interface LinuxScopeWrapOptions {
  /** Human-readable scope description shown in systemd / journalctl. */
  label?: string;
  /** Override platform detection for tests. */
  platform?: NodeJS.Platform;
  /** Override environment inspection for tests. */
  env?: Record<string, string | undefined>;
  /** Override availability check for tests. */
  available?: boolean;
  /** Override `systemd-run` binary path for tests. */
  systemdRunBin?: string;
}

export interface WrappedSpawnCommand {
  command: string;
  args: string[];
  isolated: boolean;
}

/**
 * Computes a conservative default `CARGO_BUILD_JOBS` for hosts with limited
 * physical RAM (<= 24 GiB) and >= 6 logical CPUs so Rust builds leave headroom
 * for the desktop compositor and Electron shell. Hosts with <= 16 GiB RAM are
 * capped at 2 jobs because multi-process `rustc` + `ld.lld` alongside desktop
 * Electron apps can otherwise trigger `systemd-oomd`.
 */
export function computeSafeCargoBuildJobs(
  cpuCount = os.cpus().length,
  totalMemBytes = os.totalmem(),
): number | null {
  if (!Number.isFinite(cpuCount) || !Number.isFinite(totalMemBytes)) return null;
  if (cpuCount < ADAPTIVE_MIN_CPUS) return null;
  const totalMemGiB = totalMemBytes / GIB;
  if (totalMemGiB > ADAPTIVE_RAM_CEILING_GIB) return null;

  if (totalMemGiB <= ADAPTIVE_TIGHT_RAM_GIB) {
    return 2;
  }

  const byCpu = Math.max(2, Math.floor(cpuCount / 2));
  const byMem = Math.max(2, Math.floor(totalMemGiB / 4));
  const safeJobs = Math.min(byCpu, byMem);
  return safeJobs < cpuCount ? safeJobs : null;
}

/**
 * Returns true if the user's global Cargo config already explicitly specifies
 * `[build] jobs = ...`, so AutumnFlow never overrides an explicit user limit.
 */
export function hasUserCargoJobsConfig(cargoHome?: string): boolean {
  const dir = cargoHome || process.env.CARGO_HOME || path.join(os.homedir(), ".cargo");
  for (const name of ["config.toml", "config"]) {
    const file = path.join(dir, name);
    try {
      const content = fs.readFileSync(file, "utf8");
      if (/^\s*\[build\]\s*$/m.test(content)) {
        const afterBuild = content.split(/^\s*\[build\]\s*$/m)[1] ?? "";
        const sectionBody = afterBuild.split(/^\s*\[/m)[0] ?? "";
        if (/^\s*jobs\s*=\s*\d+/m.test(sectionBody)) {
          return true;
        }
      }
    } catch {
      // Missing or unreadable config file -> treat as unconfigured.
    }
  }
  return false;
}

/**
 * Resolves the fallback `CARGO_BUILD_JOBS` value to inject when neither the
 * environment nor `~/.cargo/config.toml` already configures one.
 */
export function resolveAdaptiveCargoBuildJobs(
  env: Record<string, string | undefined>,
  options: AdaptiveBuildEnvOptions = {},
): string | null {
  if (env.CARGO_BUILD_JOBS?.trim()) return null;
  if (env.AUTUMNFLOW_DISABLE_ADAPTIVE_BUILD_LIMITS === "1") return null;
  const safeJobs = computeSafeCargoBuildJobs(options.cpuCount, options.totalMemBytes);
  if (safeJobs === null) return null;
  if (hasUserCargoJobsConfig(options.cargoHome ?? env.CARGO_HOME)) return null;
  return String(safeJobs);
}

/**
 * Returns an environment map with adaptive build concurrency hints applied
 * without overriding any explicit user environment or Cargo config.
 */
export function applyAdaptiveBuildEnv(
  env: Record<string, string | undefined>,
  options: AdaptiveBuildEnvOptions = {},
): Record<string, string | undefined> {
  const jobs = resolveAdaptiveCargoBuildJobs(env, options);
  if (!jobs) return env;
  return { ...env, CARGO_BUILD_JOBS: jobs };
}

/**
 * Lowers a spawned child process's OS scheduling priority (`nice +10` on POSIX,
 * `BELOW_NORMAL_PRIORITY_CLASS` on Windows). The process still gets 100% of
 * idle CPU cores, while yielding cleanly to the foreground desktop and UI.
 */
export function deprioritizeSubprocess(pid: number | undefined): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
    return true;
  } catch {
    return false;
  }
}

let cachedLinuxUserScopeAvailable: boolean | null = null;

/**
 * Probes once whether `systemd-run --user --scope` is operational on this Linux
 * host. Returns false inside containers/CI without a user systemd D-Bus session
 * or when `AUTUMNFLOW_DISABLE_CGROUP_ISOLATION=1` is set.
 */
export function isLinuxUserScopeAvailable(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (process.platform !== "linux") return false;
  if (env.AUTUMNFLOW_DISABLE_CGROUP_ISOLATION === "1") return false;
  if (env.VITEST === "true" || env.NODE_ENV === "test") return false;
  if (cachedLinuxUserScopeAvailable !== null) return cachedLinuxUserScopeAvailable;
  try {
    const res = spawnSync(
      "systemd-run",
      ["--user", "--scope", "--quiet", "--", "true"],
      { stdio: "ignore", timeout: 1_500 },
    );
    cachedLinuxUserScopeAvailable = res.status === 0 && !res.error;
  } catch {
    cachedLinuxUserScopeAvailable = false;
  }
  return cachedLinuxUserScopeAvailable;
}

/**
 * Wraps a command in `systemd-run --user --scope` on Linux so heavy child trees
 * (Codex/Claude/Cargo/lld/MCP) execute in their own transient systemd scope
 * cgroup instead of sharing `app-autumnflow-*.scope` with the Electron UI shell.
 * Because `--scope` runs synchronously via `execvp`, stdio pipes, controlling
 * TTY, PID signaling, and exit codes behave identically to direct spawning.
 */
export function wrapCommandForLinuxScope(
  command: string,
  args: readonly string[],
  options: LinuxScopeWrapOptions = {},
): WrappedSpawnCommand {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (platform !== "linux" || env.AUTUMNFLOW_DISABLE_CGROUP_ISOLATION === "1") {
    return { command, args: [...args], isolated: false };
  }
  const available = options.available ?? isLinuxUserScopeAvailable(env);
  if (!available) {
    return { command, args: [...args], isolated: false };
  }
  const systemdRunBin = options.systemdRunBin ?? "systemd-run";
  const label = (options.label?.trim() || "AutumnFlow Child Scope").slice(0, 80);
  // Avoid double-wrapping if the command is already `systemd-run`.
  if (path.basename(command) === "systemd-run") {
    return { command, args: [...args], isolated: false };
  }
  return {
    command: systemdRunBin,
    args: [
      "--user",
      "--scope",
      "--quiet",
      "--slice=app.slice",
      `--description=${label}`,
      "--",
      command,
      ...args,
    ],
    isolated: true,
  };
}
