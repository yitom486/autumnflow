// @vitest-environment node
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildLinuxPackageInstallSnippet,
  consumePendingLinuxUpdateFailure,
  formatPendingLinuxUpdateFailure,
  parsePendingUpdateFailure,
  pendingUpdateResultPath,
  spawnDetachedLinuxElevatedUpdate,
} from "../../desktop/linux-elevated-update";

async function waitForCondition(check: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe("Linux elevated update handoff (IPC)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hands off managed Linux deb install to the detached helper, quits cleanly, and reports previous launch failures", async () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-linux-upd-ipc-"));
    tempDirs.push(userDataDir);

    // Pre-seed a cancelled pkexec result from a prior relaunch to verify startup consumption.
    fs.writeFileSync(
      pendingUpdateResultPath(userDataDir),
      "version=0.4.0\ncode=126\nelevator=pkexec\nstderr=Request dismissed\n",
      "utf8",
    );

    const handlers = new Map<string, () => Promise<unknown>>();
    const app = Object.assign(new EventEmitter(), {
      isPackaged: true,
      getVersion: () => "0.3.25",
      getPath: (name: string) => (name === "userData" ? userDataDir : os.tmpdir()),
      quit: vi.fn(),
    });
    const updater = Object.assign(new EventEmitter(), { quitAndInstall: vi.fn() });
    const spawnDetached = vi.fn();
    const reveal = vi.fn();
    const beforeInstall = vi.fn(async () => true);
    const onInstallFailed = vi.fn();
    let restricted = true;

    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval"] });
    vi.stubEnv("ACP_DISABLE_UPDATES", "0");
    vi.doMock("electron", () => ({
      app,
      ipcMain: {
        handle: (channel: string, fn: () => Promise<unknown>) => handlers.set(channel, fn),
      },
      BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
      Notification: { isSupported: () => false },
      dialog: { showMessageBox: async () => ({ response: 0 }) },
      shell: { showItemInFolder: reveal },
    }));
    vi.doMock("electron-updater", () => ({ autoUpdater: updater }));
    vi.doMock("../../desktop/linux-elevated-update", async (original) => ({
      ...(await original<typeof import("../../desktop/linux-elevated-update")>()),
      spawnDetachedLinuxElevatedUpdate: spawnDetached,
    }));
    vi.doMock("../../desktop/updater-policy", async (original) => ({
      ...(await original<typeof import("../../desktop/updater-policy")>()),
      resolveUpdateCapability: () => ({
        canAutoInstall: true,
        installMode: "elevated",
        autoInstallOnAppQuit: false,
        linuxPackageType: "deb",
      }),
      linuxElevationBlocked: () => restricted,
    }));

    try {
      vi.resetModules();
      const { initUpdater } = await import("../../desktop/updater");
      initUpdater({ beforeInstall, onInstallFailed });

      // Startup consumed the previous failure file and broadcast the localized error.
      expect(fs.existsSync(pendingUpdateResultPath(userDataDir))).toBe(false);
      const getState = handlers.get("update:getState")!;
      expect(await getState()).toMatchObject({
        type: "error",
        manual: true,
        message: expect.stringContaining("已取消系统管理员授权"),
      });

      const install = handlers.get("update:install")!;
      const downloadedFile = fileURLToPath(import.meta.url);
      const ready = () => updater.emit("update-downloaded", { version: "0.4.0", downloadedFile });
      ready();

      // 1. NoNewPrivs=1 -> reveals file, never prompts beforeInstall or spawns helper.
      await install();
      await tick();
      expect(reveal).toHaveBeenCalledWith(downloadedFile);
      expect(beforeInstall).not.toHaveBeenCalled();
      expect(spawnDetached).not.toHaveBeenCalled();
      expect(app.quit).not.toHaveBeenCalled();

      // 2. Spawn error -> invokes onInstallFailed and keeps the app running.
      restricted = false;
      spawnDetached.mockImplementationOnce(() => {
        throw new Error("spawn EACCES");
      });
      await install();
      await tick();
      expect(onInstallFailed).toHaveBeenCalledOnce();
      expect(app.quit).not.toHaveBeenCalled();
      expect(updater.quitAndInstall).not.toHaveBeenCalled();

      // 3. Cancelled active-work confirmation -> stays open without spawning helper.
      ready();
      beforeInstall.mockResolvedValueOnce(false);
      await install();
      await tick();
      expect(spawnDetached).toHaveBeenCalledTimes(1);
      expect(app.quit).not.toHaveBeenCalled();

      // 4. Confirmed install -> deduplicates concurrent clicks, spawns detached helper,
      //    quits cleanly, and NEVER calls electron-updater's blocking quitAndInstall.
      await Promise.all([install(), install()]);
      await tick();
      expect(spawnDetached).toHaveBeenCalledTimes(2);
      expect(spawnDetached).toHaveBeenLastCalledWith({
        oldPid: process.pid,
        execPath: process.execPath,
        packageType: "deb",
        packagePath: downloadedFile,
        resultFile: pendingUpdateResultPath(userDataDir),
        targetVersion: "0.4.0",
        homeDir: os.tmpdir(),
      });
      expect(app.quit).toHaveBeenCalledOnce();
      expect(updater.quitAndInstall).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      vi.doUnmock("electron");
      vi.doUnmock("electron-updater");
      vi.doUnmock("../../desktop/linux-elevated-update");
      vi.doUnmock("../../desktop/updater-policy");
    }
  });
});

describe("Linux elevated update helper formatting & parsing", () => {
  it("parses and formats failure payloads cleanly", () => {
    expect(parsePendingUpdateFailure("version=0.4.0\ncode=0\nelevator=pkexec\nstderr=\n")).toBeNull();
    const cancel = parsePendingUpdateFailure(
      "version=0.4.0\ncode=126\nelevator=pkexec\nstderr=Request dismissed\n",
    );
    expect(cancel).toEqual({
      version: "0.4.0",
      code: 126,
      elevator: "pkexec",
      stderr: "Request dismissed",
    });
    expect(formatPendingLinuxUpdateFailure(cancel!)).toContain("已取消系统管理员授权");

    const dpkgErr = parsePendingUpdateFailure(
      "version=0.4.1\ncode=2\nelevator=pkexec\nstderr=dpkg: error processing archive\n",
    );
    expect(formatPendingLinuxUpdateFailure(dpkgErr!)).toBe(
      "0.4.1 更新安装失败（退出码 2）：dpkg: error processing archive",
    );
    expect(buildLinuxPackageInstallSnippet("deb")).toContain('dpkg -i "$1"');
    expect(buildLinuxPackageInstallSnippet("rpm")).toContain('rpm -Uvh');
    expect(buildLinuxPackageInstallSnippet("pacman")).toContain('pacman -U --noconfirm "$1"');
  });
});

describe.skipIf(process.platform === "win32")("Linux detached updater shell script (real /bin/sh)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeFakeBin(dir: string, name: string, content: string): string {
    const file = path.join(dir, name);
    fs.writeFileSync(file, content, { mode: 0o755 });
    return file;
  }

  it("waits for old PID exit, installs deb path with spaces safely, clears stale errors, and relaunches app", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "af-linux-upd-sh-ok-"));
    tempDirs.push(tmp);
    const binDir = path.join(tmp, "bin");
    const userDataDir = path.join(tmp, "userData");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });

    const eventLog = path.join(tmp, "events.log");
    const pkgPath = path.join(tmp, "AutumnFlow 0.4.1 amd64.deb");
    fs.writeFileSync(pkgPath, "fake-deb", "utf8");
    const resultFile = pendingUpdateResultPath(userDataDir);
    fs.writeFileSync(resultFile, "version=0.4.0\ncode=126\nelevator=pkexec\nstderr=stale\n", "utf8");

    // Fake pkexec runs the remaining command directly (skipping --disable-internal-agent).
    makeFakeBin(
      binDir,
      "pkexec",
      `#!/bin/sh
if [ "$1" = "--disable-internal-agent" ]; then shift; fi
exec "$@"
`,
    );
    makeFakeBin(
      binDir,
      "dpkg",
      `#!/bin/sh
printf "dpkg:%s:%s\\n" "$1" "$2" >> "${eventLog}"
exit 0
`,
    );
    const fakeApp = makeFakeBin(
      binDir,
      "autumnflow",
      `#!/bin/sh
printf "relaunch\\n" >> "${eventLog}"
exit 0
`,
    );

    // Spawn a real short-lived "old" process so we verify kill -0 waiting order.
    const oldProc = spawn(
      "/bin/sh",
      ["-c", `sleep 0.35; printf "old_exited\\n" >> "${eventLog}"`],
      { stdio: "ignore" },
    );
    expect(oldProc.pid).toBeTypeOf("number");

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      AUTUMNFLOW_UPDATER_NO_SYSTEMD_SCOPE: "1",
    };

    spawnDetachedLinuxElevatedUpdate({
      oldPid: oldProc.pid!,
      execPath: fakeApp,
      packageType: "deb",
      packagePath: pkgPath,
      resultFile,
      targetVersion: "0.4.1",
      homeDir: tmp,
      useSystemdScope: false,
      env,
    });

    await waitForCondition(() => {
      if (!fs.existsSync(eventLog)) return false;
      return fs.readFileSync(eventLog, "utf8").includes("relaunch");
    });

    const lines = fs
      .readFileSync(eventLog, "utf8")
      .trim()
      .split(/\r?\n/);
    expect(lines).toEqual(["old_exited", `dpkg:-i:${pkgPath}`, "relaunch"]);
    expect(fs.existsSync(resultFile)).toBe(false);
  });

  it("records exit 126 cancellation details and still relaunches the app when pkexec is dismissed", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "af-linux-upd-sh-cancel-"));
    tempDirs.push(tmp);
    const binDir = path.join(tmp, "bin");
    const userDataDir = path.join(tmp, "userData");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });

    const eventLog = path.join(tmp, "events.log");
    const pkgPath = path.join(tmp, "autumnflow_0.4.1_amd64.deb");
    fs.writeFileSync(pkgPath, "fake-deb", "utf8");
    const resultFile = pendingUpdateResultPath(userDataDir);

    makeFakeBin(
      binDir,
      "pkexec",
      `#!/bin/sh
echo "Error executing command as another user: Request dismissed" >&2
exit 126
`,
    );
    const fakeApp = makeFakeBin(
      binDir,
      "autumnflow",
      `#!/bin/sh
printf "relaunch_after_cancel\\n" >> "${eventLog}"
exit 0
`,
    );

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      AUTUMNFLOW_UPDATER_NO_SYSTEMD_SCOPE: "1",
    };

    // Use an already-exited PID so wait loop finishes immediately.
    const exited = spawn("/bin/sh", ["-c", "exit 0"], { stdio: "ignore" });
    await new Promise<void>((resolve) => exited.once("exit", () => resolve()));

    spawnDetachedLinuxElevatedUpdate({
      oldPid: exited.pid!,
      execPath: fakeApp,
      packageType: "deb",
      packagePath: pkgPath,
      resultFile,
      targetVersion: "0.4.1",
      homeDir: tmp,
      useSystemdScope: false,
      env,
    });

    await waitForCondition(() => {
      if (!fs.existsSync(eventLog)) return false;
      return fs.readFileSync(eventLog, "utf8").includes("relaunch_after_cancel");
    });

    const failure = consumePendingLinuxUpdateFailure(userDataDir);
    expect(failure).toMatchObject({
      version: "0.4.1",
      code: 126,
      elevator: "pkexec",
      stderr: expect.stringContaining("Request dismissed"),
    });
    expect(formatPendingLinuxUpdateFailure(failure!)).toContain("已取消系统管理员授权");
    expect(fs.existsSync(resultFile)).toBe(false);
  });
});
