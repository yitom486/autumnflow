import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { initialUpdateState, updateReducer, type UpdateState } from "../../src/lib/update-state";
import { extractSection } from "../../scripts/release-notes";
import {
  canAutoInstall,
  formatUpdateError,
  linuxElevationBlocked,
  readLinuxPackageType,
  resolveUpdateCapability,
  shouldAutoDownload,
} from "../../desktop/updater-policy";

const run = (actions: Parameters<typeof updateReducer>[1][], s: UpdateState = initialUpdateState) =>
  actions.reduce(updateReducer, s);

describe("update state machine", () => {
  it("available → download → progress → ready", () => {
    const s = run([
      { type: "checking" },
      { type: "available", version: "0.1.2", canAutoInstall: true },
      { type: "download-requested" },
      { type: "progress", percent: 42.4 },
    ]);
    expect(s).toEqual({ phase: "downloading", version: "0.1.2", percent: 42 });
    expect(updateReducer(s, { type: "downloaded", version: "0.1.2" })).toEqual({ phase: "ready", version: "0.1.2", dismissed: false });
  });

  it("auto-downloading available event transitions directly to downloading and preserves installMode", () => {
    const downloading = run([
      { type: "checking" },
      {
        type: "available",
        version: "0.2.2",
        canAutoInstall: true,
        installMode: "elevated",
        autoDownloading: true,
      },
      { type: "progress", percent: 67.6, version: "0.2.2", installMode: "elevated" },
    ]);
    expect(downloading).toEqual({
      phase: "downloading",
      version: "0.2.2",
      percent: 68,
      installMode: "elevated",
    });

    const dismissed = updateReducer(downloading, { type: "dismiss" });
    expect(dismissed).toEqual({
      phase: "downloading",
      version: "0.2.2",
      percent: 68,
      installMode: "elevated",
      dismissed: true,
    });

    const ready = updateReducer(dismissed, { type: "downloaded", version: "0.2.2" });
    expect(ready).toEqual({
      phase: "ready",
      version: "0.2.2",
      installMode: "elevated",
      dismissed: false,
    });
  });

  it("handles progress event directly from idle or available (hydrated / background download)", () => {
    expect(run([{ type: "progress", percent: 15, version: "0.2.2", installMode: "silent" }])).toEqual({
      phase: "downloading",
      version: "0.2.2",
      percent: 15,
      installMode: "silent",
    });

    expect(
      run([
        { type: "available", version: "0.2.2", canAutoInstall: true, installMode: "silent" },
        { type: "progress", percent: 25 },
      ]),
    ).toEqual({
      phase: "downloading",
      version: "0.2.2",
      percent: 25,
      installMode: "silent",
    });
  });

  it("distinguishes manual checks from silent checks when no update is available", () => {
    const manual = run([{ type: "checking", manual: true }, { type: "not-available", version: "0.1.2" }]);
    expect(manual).toMatchObject({ phase: "up-to-date", manual: true, version: "0.1.2" });
    expect(updateReducer(manual, { type: "dismiss" })).toEqual({ phase: "idle" });
    expect(run([{ type: "checking" }, { type: "not-available" }])).toMatchObject({ phase: "up-to-date", manual: false });
  });

  it("dev builds report disabled", () => {
    expect(run([{ type: "disabled", manual: true }])).toEqual({ phase: "disabled" });
  });

  it("background checks preserve a ready update", () => {
    const ready = run([{ type: "downloaded", version: "0.1.2" }]);
    expect(run([{ type: "checking" }, { type: "not-available" }], ready)).toBe(ready);
  });

  it("dismiss hides but keeps the ready update; errors can be dismissed", () => {
    expect(run([{ type: "downloaded", version: "1" }, { type: "dismiss" }])).toMatchObject({ phase: "ready", dismissed: true });
    expect(run([{ type: "error", message: "x" }, { type: "dismiss" }])).toEqual({ phase: "idle" });
  });

  it("clamps progress", () => {
    const s = run([{ type: "available", version: "1", canAutoInstall: true }, { type: "download-requested" }, { type: "progress", percent: 140 }]);
    expect(s).toMatchObject({ percent: 100 });
  });
});

describe("updater capability & policy", () => {
  const tempDirs: string[] = [];

  const makeResourcesDir = (packageType?: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-updater-"));
    tempDirs.push(dir);
    if (packageType !== undefined) {
      fs.writeFileSync(path.join(dir, "package-type"), packageType, "utf8");
    }
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports silent auto-install on Windows NSIS and Linux AppImage", () => {
    const win = resolveUpdateCapability({ platform: "win32", env: {} });
    expect(win).toEqual({
      canAutoInstall: true,
      installMode: "silent",
      autoInstallOnAppQuit: true,
    });
    expect(shouldAutoDownload(win, true)).toBe(true);
    expect(shouldAutoDownload(win, false)).toBe(false);

    const appImage = resolveUpdateCapability({
      platform: "linux",
      env: { APPIMAGE: "/home/user/AutumnFlow-0.2.1.AppImage" },
    });
    expect(appImage).toEqual({
      canAutoInstall: true,
      installMode: "silent",
      autoInstallOnAppQuit: true,
      linuxPackageType: "appimage",
    });
    expect(shouldAutoDownload(appImage, true)).toBe(true);
  });

  it("supports Linux deb/rpm/pacman via resources/package-type with elevated in-place install", () => {
    const debDir = makeResourcesDir("deb\n");
    expect(readLinuxPackageType(debDir)).toBe("deb");

    const debCap = resolveUpdateCapability({
      platform: "linux",
      env: {},
      resourcesPath: debDir,
    });
    expect(debCap).toEqual({
      canAutoInstall: true,
      installMode: "elevated",
      autoInstallOnAppQuit: false,
      linuxPackageType: "deb",
    });
    expect(canAutoInstall("linux", {}, debDir)).toBe(true);
    expect(shouldAutoDownload(debCap, true)).toBe(true);
    expect(shouldAutoDownload(debCap, false)).toBe(false);

    const rpmDir = makeResourcesDir("rpm");
    expect(resolveUpdateCapability({ platform: "linux", env: {}, resourcesPath: rpmDir })).toMatchObject({
      canAutoInstall: true,
      installMode: "elevated",
      linuxPackageType: "rpm",
    });
  });

  it("disables auto-install under Linux Snap, unknown Linux unpackaged layout, and unsigned macOS", () => {
    const debDir = makeResourcesDir("deb");
    expect(resolveUpdateCapability({ platform: "linux", env: { SNAP: "/snap/autumnflow" }, resourcesPath: debDir })).toEqual({
      canAutoInstall: false,
      installMode: "manual",
      autoInstallOnAppQuit: false,
    });

    const emptyDir = makeResourcesDir();
    expect(resolveUpdateCapability({ platform: "linux", env: {}, resourcesPath: emptyDir })).toEqual({
      canAutoInstall: false,
      installMode: "manual",
      autoInstallOnAppQuit: false,
    });

    const unsignedMac = resolveUpdateCapability({ platform: "darwin", env: {} });
    expect(unsignedMac).toEqual({
      canAutoInstall: false,
      installMode: "manual",
      autoInstallOnAppQuit: false,
    });
    expect(shouldAutoDownload(unsignedMac, true)).toBe(false);

    const signedMac = resolveUpdateCapability({ platform: "darwin", env: { ACP_MAC_SIGNED: "1" } });
    expect(signedMac).toEqual({
      canAutoInstall: true,
      installMode: "silent",
      autoInstallOnAppQuit: true,
    });
  });

  it("distinguishes restricted Linux launches from cancelled and failed authorization", () => {
    const status = path.join(makeResourcesDir("deb"), "status");
    fs.writeFileSync(status, "Uid:\t1000\nNoNewPrivs:\t1\nSeccomp:\t0\n");
    expect(linuxElevationBlocked(status)).toBe(true);
    fs.writeFileSync(status, "NoNewPrivs:\t0\n");
    expect(linuxElevationBlocked(status)).toBe(false);
    expect(formatUpdateError(new Error("Command pkexec exited with code 126"), "elevated")).toContain("已取消系统管理员授权");
    expect(formatUpdateError(new Error("Command pkexec exited with code 127"), "elevated")).toContain("手动更新");
    expect(formatUpdateError(new Error("net::ERR_CONNECTION_TIMED_OUT"), "elevated")).toBe("net::ERR_CONNECTION_TIMED_OUT");
  });
});

describe("release notes from CHANGELOG", () => {
  const log = `# Changelog\n\n## [Unreleased]\n\n### Added\n<!-- note -->\n\n## [0.1.1] - 2026-10-12\n\n### Added\n- 自动更新\n<!-- hidden -->\n\n### Fixed\n- bug\n\n## [0.1.0] - 2026-10-11\n\n- first\n\n[Unreleased]: https://x/compare/v0.1.1...HEAD\n[0.1.1]: https://x/releases/tag/v0.1.1\n`;
  it("extracts exactly one version section", () => {
    expect(extractSection(log, "0.1.1")).toBe("### Added\n- 自动更新\n\n### Fixed\n- bug\n");
    expect(extractSection(log, "v0.1.0")).toBe("- first\n");
  });
  it("returns null for missing versions", () => {
    expect(extractSection(log, "9.9.9")).toBeNull();
    expect(extractSection(log, "0.1.10")).toBeNull();
  });
});
