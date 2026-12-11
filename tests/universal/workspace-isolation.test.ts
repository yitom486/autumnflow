// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { getSystemDirectoryRoots } from "../../server/universal/http/workspace";
import {
  getWorkspaceEnv,
  isLocalMode,
  isPosixEnvironment,
  getWorkspaceStorageKey,
  setGatewayPlatform,
  useStudioStore,
} from "../../src/stores/useStudioStore";

describe("WSL and Windows Environment Isolation", () => {
  const store = new Map<string, string>();
  globalThis.localStorage = {
    getItem: (k: string) => store.get(k) || null,
    setItem: (k: string, v: string) => store.set(k, String(v)),
    removeItem: (k: string) => store.delete(k),
    clear: () => store.clear(),
    get length() { return store.size; },
    key: (index: number) => [...store.keys()][index] ?? null,
  } as Storage;

  beforeEach(() => {
    store.clear();
    setGatewayPlatform(null);
  });

  afterEach(() => {
    setGatewayPlatform(null);
    vi.unstubAllGlobals();
  });

  it("identifies local Windows environment by default", () => {
    expect(getWorkspaceEnv()).toBe("local");
    expect(isLocalMode()).toBe(true);
    expect(getWorkspaceStorageKey()).toBe("acp_workspace_local");
  });

  it("identifies WSL native environment strictly when distro is configured", () => {
    localStorage.setItem("acp_wsl_native_distro", "Ubuntu");
    // 不管 base 是否存在，均直接识别为 wsl_ubuntu
    expect(getWorkspaceEnv()).toBe("wsl_ubuntu");
    expect(isLocalMode()).toBe(false);
    expect(getWorkspaceStorageKey()).toBe("acp_workspace_wsl_ubuntu");
  });

  it("isolates directory roots for WSL distros without exposing Windows drive letters", async () => {
    if (process.platform === "win32") {
      const wslRoots = await getSystemDirectoryRoots("Ubuntu");
      expect(wslRoots.length).toBeGreaterThanOrEqual(1);
      // 必须包含 WSL 专属标签
      const labels = wslRoots.map((r) => r.label);
      expect(labels.some((l) => l.includes("WSL: Ubuntu"))).toBe(true);
      // 绝不能包含 Windows 盘符 C: 或 D:
      expect(labels.some((l) => l.includes("本地磁盘 (C:)"))).toBe(false);
      expect(labels.some((l) => l.includes("本地磁盘 (D:)"))).toBe(false);

      // 本地 Windows 模式应返回 Windows 驱动器
      const localRoots = await getSystemDirectoryRoots();
      const localLabels = localRoots.map((r) => r.label);
      expect(localLabels.some((l) => l.includes("本地磁盘"))).toBe(true);
    }
  });

  it("detects POSIX browsers when global process is absent and accepts Linux/macOS workspaces", () => {
    const savedProcess = globalThis.process;
    vi.stubGlobal("process", undefined);
    try {
      // Linux browser (e.g. Chrome on Ubuntu hitting localhost:25188)
      vi.stubGlobal("navigator", { platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux x86_64)" });
      expect(isPosixEnvironment()).toBe(true);

      useStudioStore.setState({ currentWorkspace: null, recentWorkspaces: [] });
      useStudioStore.getState().setWorkspace("/home/tty123/projects/javascript/autumnflow/");
      expect(useStudioStore.getState().currentWorkspace).toBe("/home/tty123/projects/javascript/autumnflow");
      expect(useStudioStore.getState().recentWorkspaces[0]?.path).toBe("/home/tty123/projects/javascript/autumnflow");

      // macOS browser
      vi.stubGlobal("navigator", { platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X)" });
      expect(isPosixEnvironment()).toBe(true);

      // Windows browser stays non-POSIX unless gateway reports POSIX platform
      vi.stubGlobal("navigator", { platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });
      expect(isPosixEnvironment()).toBe(false);

      useStudioStore.setState({ currentWorkspace: null, recentWorkspaces: [] });
      useStudioStore.getState().setWorkspace("/home/tty123/should-be-rejected-on-win");
      expect(useStudioStore.getState().currentWorkspace).toBeNull();

      // Once gateway reports Linux host platform, POSIX paths are accepted immediately
      setGatewayPlatform("linux");
      expect(isPosixEnvironment()).toBe(true);
      useStudioStore.getState().setWorkspace("/home/tty123/projects/javascript/autumnflow");
      expect(useStudioStore.getState().currentWorkspace).toBe("/home/tty123/projects/javascript/autumnflow");
    } finally {
      vi.stubGlobal("process", savedProcess);
    }
  });
});
