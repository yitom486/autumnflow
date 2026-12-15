// @vitest-environment node
import { EventEmitter } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";

// Exercise the main-process IPC path without installing a package or opening a window.
it("keeps restricted and failed updates running, and starts one replacement only on successful quit", async () => {
  const handlers = new Map<string, () => Promise<void>>();
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true,
    getPath: () => process.cwd(),
    releaseSingleInstanceLock: vi.fn(),
  });
  const nativeUpdater = new EventEmitter();
  const updater = Object.assign(new EventEmitter(), { quitAndInstall: vi.fn() });
  const spawn = vi.fn(() => Object.assign(new EventEmitter(), { unref: vi.fn() }));
  const reveal = vi.fn();
  const beforeInstall = vi.fn(async () => true);
  const onInstallFailed = vi.fn();
  let restricted = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval"] });
  vi.stubEnv("ACP_DISABLE_UPDATES", "0");
  vi.doMock("electron", () => ({
    app,
    autoUpdater: nativeUpdater,
    ipcMain: { handle: (channel: string, fn: () => Promise<void>) => handlers.set(channel, fn) },
    BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
    Notification: { isSupported: () => false },
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    shell: { showItemInFolder: reveal },
  }));
  vi.doMock("electron-updater", () => ({ autoUpdater: updater }));
  vi.doMock("node:child_process", () => ({ spawn }));
  vi.doMock("../../desktop/updater-policy", async (original) => ({
    ...(await original<typeof import("../../desktop/updater-policy")>()),
    resolveUpdateCapability: () => ({ canAutoInstall: true, installMode: "elevated", autoInstallOnAppQuit: false }),
    linuxElevationBlocked: () => restricted,
  }));
  try {
    const { initUpdater } = await import("../../desktop/updater");
    initUpdater({ beforeInstall, onInstallFailed });
    const install = handlers.get("update:install")!;
    const downloadedFile = fileURLToPath(import.meta.url);
    const ready = () => updater.emit("update-downloaded", { version: "1.2.3", downloadedFile });
    ready();
    await install();
    await tick();
    expect(reveal).toHaveBeenCalledWith(downloadedFile);
    expect(beforeInstall).not.toHaveBeenCalled();
    expect(updater.quitAndInstall).not.toHaveBeenCalled();

    restricted = false;
    updater.quitAndInstall.mockImplementationOnce(() => updater.emit("error", new Error("pkexec 127")));
    await install();
    await tick();
    expect(onInstallFailed).toHaveBeenCalledOnce();
    expect(nativeUpdater.listenerCount("before-quit-for-update")).toBe(0);
    expect(app.listenerCount("quit")).toBe(0);

    ready();
    beforeInstall.mockResolvedValueOnce(false);
    await install();
    await tick();
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
    await Promise.all([install(), install()]);
    await tick();
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(2);
    expect(updater.quitAndInstall).toHaveBeenLastCalledWith(true, false);
    nativeUpdater.emit("before-quit-for-update");
    expect(spawn).not.toHaveBeenCalled();
    app.emit("quit", {}, 0);
    expect(app.releaseSingleInstanceLock).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledWith(process.execPath, [], expect.objectContaining({ detached: true }));
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.doUnmock("electron");
    vi.doUnmock("electron-updater");
    vi.doUnmock("node:child_process");
    vi.doUnmock("../../desktop/updater-policy");
  }
});
