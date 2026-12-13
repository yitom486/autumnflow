import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CrashWindowTracker,
  buildRendererRecoveryUrl,
  isRecoverableMainFrameLoadError,
  mergeDisableFeatures,
  readGpuFallback,
  shouldDisableHardwareAcceleration,
  writeGpuFallback,
} from "../../desktop/window-recovery";

describe("desktop/window-recovery", () => {
  const dirs: string[] = [];
  const makeTempDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-win-recovery-"));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("merges Chromium --disable-features values without duplicates", () => {
    expect(mergeDisableFeatures(undefined, ["CalculateNativeWinOcclusion"])).toBe(
      "CalculateNativeWinOcclusion",
    );
    expect(
      mergeDisableFeatures("FooFeature, CalculateNativeWinOcclusion ,BarFeature", [
        "CalculateNativeWinOcclusion",
        "BazFeature",
      ]),
    ).toBe("FooFeature,CalculateNativeWinOcclusion,BarFeature,BazFeature");
  });

  it("persists GPU fallback preference and respects env overrides", () => {
    const dir = makeTempDir();
    expect(readGpuFallback(dir)).toEqual({ disableHardwareAcceleration: false });
    expect(shouldDisableHardwareAcceleration(dir, {})).toBe(false);
    expect(shouldDisableHardwareAcceleration(dir, { AUTUMNFLOW_DISABLE_GPU: "1" })).toBe(true);

    writeGpuFallback(dir, {
      disableHardwareAcceleration: true,
      reason: "crashed (exitCode=-1)",
      updatedAt: 123456,
    });
    expect(readGpuFallback(dir)).toEqual({
      disableHardwareAcceleration: true,
      reason: "crashed (exitCode=-1)",
      updatedAt: 123456,
    });
    expect(shouldDisableHardwareAcceleration(dir, {})).toBe(true);
    expect(shouldDisableHardwareAcceleration(dir, { AUTUMNFLOW_DISABLE_GPU: "0" })).toBe(false);
  });

  it("tracks crashes inside a sliding window and resets cleanly", () => {
    let now = 10_000;
    const tracker = new CrashWindowTracker({
      windowMs: 60_000,
      autoRecoverLimit: 2,
      now: () => now,
    });

    expect(tracker.record()).toEqual({ count: 1, shouldAutoRecover: true });
    now += 10_000;
    expect(tracker.record()).toEqual({ count: 2, shouldAutoRecover: true });
    now += 10_000;
    expect(tracker.record()).toEqual({ count: 3, shouldAutoRecover: false });

    // Once older crashes age out of the 60s window, auto-recover budget restores.
    now += 65_000;
    expect(tracker.record()).toEqual({ count: 1, shouldAutoRecover: true });

    tracker.reset();
    expect(tracker.record()).toEqual({ count: 1, shouldAutoRecover: true });
  });

  it("builds safe OOM recovery URLs on consecutive OOM crashes while preserving query params", () => {
    const fallback = "http://127.0.0.1:25189/";
    expect(
      buildRendererRecoveryUrl("http://127.0.0.1:25189/?cwd=%2Frepo", fallback, {
        reason: "oom",
        crashCount: 1,
      }),
    ).toBe("http://127.0.0.1:25189/?cwd=%2Frepo");

    expect(
      buildRendererRecoveryUrl("http://127.0.0.1:25189/?cwd=%2Frepo", fallback, {
        reason: "oom",
        crashCount: 2,
      }),
    ).toBe("http://127.0.0.1:25189/?cwd=%2Frepo&recover=oom");

    expect(
      buildRendererRecoveryUrl("about:blank", fallback, {
        reason: "crashed",
        crashCount: 3,
        forceSafe: true,
      }),
    ).toBe("http://127.0.0.1:25189/?recover=oom");
  });

  it("treats ERR_ABORTED (-3) as benign and real load failures as recoverable", () => {
    expect(isRecoverableMainFrameLoadError(-3)).toBe(false);
    expect(isRecoverableMainFrameLoadError(-102)).toBe(true);
    expect(isRecoverableMainFrameLoadError(-106)).toBe(true);
  });
});
