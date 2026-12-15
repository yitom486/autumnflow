/**
 * Pure desktop window / GPU / renderer black-screen recovery policies.
 * Kept free of Electron runtime imports so every branch is unit-testable.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export interface GpuFallbackConfig {
  disableHardwareAcceleration: boolean;
  reason?: string;
  updatedAt?: number;
}

const GPU_FALLBACK_FILE = "gpu-fallback.json";

/**
 * Merge additional Chromium `--disable-features` entries with any existing
 * comma-separated value without losing user/environment flags or creating duplicates.
 */
export function mergeDisableFeatures(
  existing: string | undefined,
  features: readonly string[],
): string {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const push = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    ordered.push(trimmed);
  };
  if (existing) {
    for (const token of existing.split(",")) push(token);
  }
  for (const feature of features) push(feature);
  return ordered.join(",");
}

/** Read persisted GPU fallback preference; tolerate missing or corrupt files. */
export function readGpuFallback(dir: string): GpuFallbackConfig {
  try {
    const file = path.join(dir, GPU_FALLBACK_FILE);
    if (!fs.existsSync(file)) return { disableHardwareAcceleration: false };
    const raw: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { disableHardwareAcceleration: false };
    }
    const rec = raw as Record<string, unknown>;
    return {
      disableHardwareAcceleration: rec.disableHardwareAcceleration === true,
      ...(typeof rec.reason === "string" ? { reason: rec.reason } : {}),
      ...(typeof rec.updatedAt === "number" ? { updatedAt: rec.updatedAt } : {}),
    };
  } catch {
    return { disableHardwareAcceleration: false };
  }
}

export function writeGpuFallback(dir: string, config: GpuFallbackConfig): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, GPU_FALLBACK_FILE),
      `${JSON.stringify(config, null, 2)}\n`,
      "utf-8",
    );
  } catch (err) {
    console.warn("[Electron] gpu-fallback settings write failed:", err);
  }
}

/**
 * Decide whether to call `app.disableHardwareAcceleration()` before `app.whenReady()`.
 * Explicit env var (`AUTUMNFLOW_DISABLE_GPU=1` / `0`) takes precedence over persisted state.
 */
export function shouldDisableHardwareAcceleration(
  dir: string,
  env: Record<string, string | undefined>,
): boolean {
  if (env.AUTUMNFLOW_DISABLE_GPU === "1") return true;
  if (env.AUTUMNFLOW_DISABLE_GPU === "0") return false;
  return readGpuFallback(dir).disableHardwareAcceleration;
}

export interface CrashDecision {
  count: number;
  shouldAutoRecover: boolean;
}

/**
 * Sliding-window crash budget tracker shared by renderer and GPU crash recovery.
 */
export class CrashWindowTracker {
  private timestamps: number[] = [];
  private readonly windowMs: number;
  private readonly autoRecoverLimit: number;
  private readonly now: () => number;

  constructor(opts?: {
    windowMs?: number;
    autoRecoverLimit?: number;
    now?: () => number;
  }) {
    this.windowMs = opts?.windowMs ?? 60_000;
    this.autoRecoverLimit = opts?.autoRecoverLimit ?? 2;
    this.now = opts?.now ?? (() => Date.now());
  }

  record(at = this.now()): CrashDecision {
    this.timestamps = this.timestamps.filter((ts) => at - ts < this.windowMs);
    this.timestamps.push(at);
    return {
      count: this.timestamps.length,
      shouldAutoRecover: this.timestamps.length <= this.autoRecoverLimit,
    };
  }

  reset(): void {
    this.timestamps = [];
  }
}

/**
 * Build the URL used to recover a crashed renderer window.
 * On consecutive OOM crashes (`crashCount >= 2`), appends `recover=oom` so the
 * renderer skips auto-opening the heavy conversation that triggered OOM.
 */
export function buildRendererRecoveryUrl(
  currentUrl: string | undefined,
  fallbackUrl: string,
  opts: { reason: string; crashCount: number; forceSafe?: boolean },
): string {
  const base =
    currentUrl && /^https?:\/\//i.test(currentUrl) ? currentUrl : fallbackUrl;
  const useSafeOom =
    opts.forceSafe === true || (opts.reason === "oom" && opts.crashCount >= 2);
  if (!useSafeOom) return base;
  try {
    const parsed = new URL(base);
    parsed.searchParams.set("recover", "oom");
    return parsed.toString();
  } catch {
    return base;
  }
}

/** `ERR_ABORTED` (-3) is a benign navigation cancellation, not a load failure. */
export function isRecoverableMainFrameLoadError(errorCode: number): boolean {
  return errorCode !== -3;
}
