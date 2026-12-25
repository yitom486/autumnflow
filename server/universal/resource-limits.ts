/**
 * Host-aware subprocess resource protection helpers.
 *
 * Prevents agent-triggered heavy builds (especially `cargo` / `rustc`, which
 * default to `-j $(nproc)` and can spike RAM by several GB) from pushing
 * memory-constrained desktops into swap thrashing or starving the UI shell.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const GIB = 1024 * 1024 * 1024;
const ADAPTIVE_RAM_CEILING_GIB = 24;
const ADAPTIVE_MIN_CPUS = 6;

export interface AdaptiveBuildEnvOptions {
  cpuCount?: number;
  totalMemBytes?: number;
  cargoHome?: string;
}

/**
 * Computes a conservative default `CARGO_BUILD_JOBS` for hosts with limited
 * physical RAM (<= 24 GiB) and >= 6 logical CPUs so Rust builds leave headroom
 * for the desktop compositor and Electron shell. Returns `null` on larger
 * workstations or low-core hosts where Cargo's default is already safe.
 */
export function computeSafeCargoBuildJobs(
  cpuCount = os.cpus().length,
  totalMemBytes = os.totalmem(),
): number | null {
  if (!Number.isFinite(cpuCount) || !Number.isFinite(totalMemBytes)) return null;
  if (cpuCount < ADAPTIVE_MIN_CPUS) return null;
  const totalMemGiB = totalMemBytes / GIB;
  if (totalMemGiB > ADAPTIVE_RAM_CEILING_GIB) return null;

  const byCpu = Math.max(2, Math.floor(cpuCount / 2));
  const byMem = Math.max(2, Math.floor(totalMemGiB / 3.5));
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
