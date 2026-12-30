import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserAgentOpenEvent, BrowserBounds } from "../../shared/browser-types";

class MockWebContents extends EventEmitter {
  private destroyed = false;
  private currentUrl = "about:blank";
  private currentTitle = "Mock Page";
  private currentUserAgent =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";
  readonly invalidate = vi.fn();
  capturePage?: ReturnType<typeof vi.fn>;
  readonly getUserAgent = vi.fn(() => this.currentUserAgent);
  readonly setUserAgent = vi.fn((ua: string) => {
    this.currentUserAgent = ua;
  });
  readonly loadURL = vi.fn(async (url: string) => {
    this.currentUrl = url;
    this.currentTitle = `Title:${url}`;
    queueMicrotask(() => this.emit("did-finish-load"));
  });
  readonly reload = vi.fn();
  readonly reloadIgnoringCache = vi.fn();
  readonly stop = vi.fn();
  readonly focus = vi.fn();
  readonly executeJavaScript = vi.fn(async () => null as unknown);
  private devtoolsOpen = false;
  readonly isDevToolsOpened = vi.fn(() => this.devtoolsOpen);
  readonly openDevTools = vi.fn(() => {
    this.devtoolsOpen = true;
    this.emit("devtools-opened");
  });
  readonly closeDevTools = vi.fn(() => {
    this.devtoolsOpen = false;
    this.emit("devtools-closed");
  });
  readonly setZoomFactor = vi.fn();
  readonly findInPage = vi.fn();
  readonly stopFindInPage = vi.fn();
  readonly close = vi.fn(() => {
    this.destroyed = true;
  });
  readonly setWindowOpenHandler = vi.fn();
  readonly navigationHistory = {
    canGoBack: () => false,
    canGoForward: () => false,
    goBack: vi.fn(),
    goForward: vi.fn(),
  };
  readonly debugger = Object.assign(new EventEmitter(), {
    attach: vi.fn(),
    detach: vi.fn(),
    sendCommand: vi.fn(
      async (method: string, _params?: Record<string, unknown>): Promise<Record<string, unknown>> => {
        if (method === "Runtime.evaluate") {
          return { result: { value: this.currentUrl } };
        }
        return {};
      },
    ),
  });

  isDestroyed(): boolean {
    return this.destroyed;
  }
  getURL(): string {
    return this.currentUrl;
  }
  getTitle(): string {
    return this.currentTitle;
  }
}

class MockWebContentsView {
  readonly webContents = new MockWebContents();
  bounds: BrowserBounds = { x: 0, y: 0, width: 0, height: 0 };
  visible = false;
  readonly boundsHistory: BrowserBounds[] = [];
  readonly visibilityHistory: boolean[] = [];

  setBounds(next: BrowserBounds): void {
    this.bounds = { ...next };
    this.boundsHistory.push({ ...next });
  }
  getBounds(): BrowserBounds {
    return { ...this.bounds };
  }
  setVisible(next: boolean): void {
    this.visible = next;
    this.visibilityHistory.push(next);
  }
}

class MockBrowserWindow extends EventEmitter {
  private destroyed = false;
  readonly children: MockWebContentsView[] = [];
  readonly addChildView = vi.fn((view: MockWebContentsView) => {
    if (!this.children.includes(view)) this.children.push(view);
  });
  readonly removeChildView = vi.fn((view: MockWebContentsView) => {
    const idx = this.children.indexOf(view);
    if (idx >= 0) this.children.splice(idx, 1);
  });
  readonly contentView = {
    children: this.children,
    addChildView: (view: MockWebContentsView) => this.addChildView(view),
    removeChildView: (view: MockWebContentsView) => this.removeChildView(view),
  };
  zoomFactor = 1;
  readonly webContents = {
    getZoomFactor: () => this.zoomFactor,
    focus: vi.fn(),
  };
  private contentSize: [number, number] = [1200, 800];
  setTitle = vi.fn();
  getContentSize = vi.fn(() => [...this.contentSize] as [number, number]);
  setContentSize = vi.fn((w: number, h: number) => {
    this.contentSize = [w, h];
  });
  constructor(opts?: { width?: number; height?: number }) {
    super();
    if (opts?.width && opts?.height) {
      this.contentSize = [opts.width, opts.height];
    }
    createdWindows.push(this);
  }
  close = vi.fn(() => {
    this.destroyed = true;
  });
  destroy = vi.fn(() => {
    this.destroyed = true;
  });
  isDestroyed(): boolean {
    return this.destroyed;
  }
}

const createdViews: MockWebContentsView[] = [];
const createdWindows: MockBrowserWindow[] = [];
const mockOpenExternal = vi.fn(async () => {});
const mockOpenPath = vi.fn(async () => "");
const mockShowItemInFolder = vi.fn();
const mockClipboardWriteText = vi.fn();

const mockSessionEmitter = new EventEmitter();
const mockSession = Object.assign(mockSessionEmitter, {
  getUserAgent: vi.fn(
    () =>
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) autumnflow/0.3.22 Chrome/152.0.7977.130 Electron/44.4.3 Safari/537.36",
  ),
  setUserAgent: vi.fn(),
  setPermissionRequestHandler: vi.fn(),
  setPermissionCheckHandler: vi.fn(),
  clearStorageData: vi.fn(async () => {}),
  clearCache: vi.fn(async () => {}),
  setProxy: vi.fn(async () => {}),
  resolveProxy: vi.fn(async () => "PROXY 127.0.0.1:7897"),
});
const mockApp = {
  name: "autumnflow",
  userAgentFallback:
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) autumnflow/0.3.22 Chrome/152.0.7977.130 Electron/44.4.3 Safari/537.36",
  getLocale: vi.fn(() => "zh-CN"),
  getPath: vi.fn(() => os.tmpdir()),
};

vi.mock("electron", () => ({
  app: mockApp,
  BrowserWindow: MockBrowserWindow,
  WebContentsView: class extends MockWebContentsView {
    constructor() {
      super();
      createdViews.push(this);
    }
  },
  Menu: {
    buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })),
  },
  clipboard: {
    writeText: mockClipboardWriteText,
  },
  shell: {
    openExternal: mockOpenExternal,
    openPath: mockOpenPath,
    showItemInFolder: mockShowItemInFolder,
  },
  session: {
    fromPartition: vi.fn(() => mockSession),
  },
  nativeImage: {
    createFromBuffer: vi.fn(() => ({
      getSize: () => ({ width: 800, height: 600 }),
      resize: () => ({ getSize: () => ({ width: 800, height: 600 }), toJPEG: () => Buffer.from("") }),
      toJPEG: () => Buffer.from(""),
    })),
  },
}));

const {
  DesktopBrowserManager,
  sanitizeDesktopUserAgent,
  buildAcceptLanguages,
  parsePopupWindowFeatures,
} = await import("../../desktop/browser-manager");
const {
  CDP_MODIFIER_CONTROL,
  CDP_MODIFIER_META,
  CDP_MODIFIER_SHIFT,
  matchBrowserShortcut,
  parseKeyChord,
} = await import("../../desktop/browser/keyboard");
const {
  flattenChildFrames,
  formatProxySummary,
  resolveFrameQuery,
} = await import("../../desktop/browser/frames");

describe("DesktopBrowserManager (session isolation & WebContentsView lifecycle)", () => {
  beforeEach(() => {
    createdViews.length = 0;
    createdWindows.length = 0;
    mockSessionEmitter.removeAllListeners();
    mockSession.setUserAgent.mockClear();
    mockSession.setPermissionRequestHandler.mockClear();
    mockSession.setPermissionCheckHandler.mockClear();
    mockSession.clearStorageData.mockClear();
    mockSession.clearCache.mockClear();
    mockSession.setProxy.mockClear();
    mockSession.resolveProxy.mockClear();
    mockOpenPath.mockClear();
    mockShowItemInFolder.mockClear();
    mockApp.userAgentFallback =
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) autumnflow/0.3.22 Chrome/152.0.7977.130 Electron/44.4.3 Safari/537.36";
  });

  it("isolates background conversation tabs without hijacking the active docked view or closing foreign tabs", async () => {
    const win = new MockBrowserWindow();
    const openEvents: BrowserAgentOpenEvent[] = [];
    const manager = new DesktopBrowserManager({
      getHostWindow: () => win as unknown as import("electron").BrowserWindow,
      broadcastState: () => {},
      notifyAgentOpenedBrowser: (event) => openEvents.push(event),
    });

    try {
      // Conversation 10 opens & docks its tab in the main window
      const r1 = await manager.executeCommand({
        action: "open",
        url: "http://localhost:3000/alhazen",
        conversationId: 10,
        cwd: "/repo/alhazen-study",
      });
      expect("tabId" in r1 && r1.tabId).toBe("btab-1");
      const view1 = createdViews[0]!;

      const bounds: BrowserBounds = { x: 420, y: 80, width: 640, height: 700 };
      manager.setDockedViewport(
        win as unknown as import("electron").BrowserWindow,
        bounds,
        true,
        { tabId: "btab-1", ownerId: "pane-alhazen" },
      );
      expect(view1.visible).toBe(true);
      expect(win.children).toContain(view1);

      // Background conversation 42 opens a different URL -> must create its own btab-2,
      // emit scoped notification, and NOT steal visibility from btab-1!
      const r2 = await manager.executeCommand({
        action: "open",
        url: "http://127.0.0.1:41738/",
        conversationId: 42,
        cwd: "/repo/montree-chat",
      });
      expect("tabId" in r2 && r2.tabId).toBe("btab-2");
      const view2 = createdViews[1]!;

      expect(openEvents[1]).toEqual({
        tabId: "btab-2",
        url: "http://127.0.0.1:41738/",
        conversationId: 42,
        cwd: "/repo/montree-chat",
      });
      expect(view1.visible).toBe(true);
      expect(view2.visible).toBe(false);
      // Background tab keeps non-zero layout bounds so CDP snapshot/screenshot works headlessly
      expect(view2.getBounds().width).toBeGreaterThan(0);
      expect(view2.getBounds().height).toBeGreaterThan(0);

      // Conversation 42 calls eval without explicit tabId -> targets btab-2, NOT btab-1
      const evalRes = await manager.executeCommand({
        action: "eval",
        expression: "location.href",
        conversationId: 42,
        cwd: "/repo/montree-chat",
      });
      expect(evalRes).toMatchObject({ tabId: "btab-2", value: "http://127.0.0.1:41738/" });

      // Conversation 42 cannot close conversation 10's tab
      await expect(
        manager.executeCommand({
          action: "tabs",
          op: "close",
          tabId: "btab-1",
          conversationId: 42,
        }),
      ).rejects.toThrow("属于其他会话");

      // Conversation 42 closing without tabId closes only btab-2; btab-1 survives undisturbed
      await manager.executeCommand({
        action: "tabs",
        op: "close",
        conversationId: 42,
      });
      expect(manager.getState().tabs.map((t) => t.tabId)).toEqual(["btab-1"]);
      expect(view1.visible).toBe(true);
    } finally {
      manager.dispose();
    }
  });

  it("ignores stale unmount viewport hides, keeps WebContentsView attached, and triggers repaint on re-show", async () => {
    const win = new MockBrowserWindow();
    const manager = new DesktopBrowserManager({
      getHostWindow: () => win as unknown as import("electron").BrowserWindow,
      broadcastState: () => {},
      notifyAgentOpenedBrowser: () => {},
    });

    try {
      await manager.uiOpen("http://127.0.0.1:41738/", {
        conversationId: 42,
        cwd: "/repo/montree-chat",
      });
      const view = createdViews[0]!;
      const box: BrowserBounds = { x: 400, y: 76, width: 720, height: 680 };

      // Mount pane-1 and display btab-1
      manager.setDockedViewport(
        win as unknown as import("electron").BrowserWindow,
        box,
        true,
        { tabId: "btab-1", ownerId: "pane-1" },
      );
      expect(view.visible).toBe(true);
      expect(win.children).toEqual([view]);

      // Switch workspace away: pane-1 hides btab-1
      manager.setDockedViewport(
        win as unknown as import("electron").BrowserWindow,
        null,
        false,
        { tabId: null, ownerId: "pane-1" },
      );
      expect(view.visible).toBe(false);
      // Must remain attached to contentView (never removeChildView on temporary hide!)
      // and retain non-zero bounds so background CDP never sees 0x0.
      expect(win.removeChildView).not.toHaveBeenCalled();
      expect(win.children).toEqual([view]);
      expect(view.getBounds()).toEqual(box);

      // Switch back: freshly mounted pane-2 claims the window with identical bounds
      view.boundsHistory.length = 0;
      view.webContents.invalidate.mockClear();
      manager.setDockedViewport(
        win as unknown as import("electron").BrowserWindow,
        box,
        true,
        { tabId: "btab-1", ownerId: "pane-2" },
      );
      expect(view.visible).toBe(true);
      // Verify 1px compositor repaint nudge + restore + invalidate()
      expect(view.boundsHistory).toEqual([
        { ...box, width: box.width - 1 },
        box,
      ]);
      expect(view.webContents.invalidate).toHaveBeenCalledTimes(1);

      // Late async unmount cleanup from pane-1 arrives AFTER pane-2 mounted -> MUST be ignored!
      manager.setDockedViewport(
        win as unknown as import("electron").BrowserWindow,
        null,
        false,
        { tabId: null, ownerId: "pane-1" },
      );
      expect(view.visible).toBe(true);
      expect(view.getBounds()).toEqual(box);
    } finally {
      manager.dispose();
    }
  });

  it("attaches CDP domains lazily, evicts overflow/idle hidden tabs, and closes conversation tabs on delete", async () => {
    let clock = 1_000_000;
    const win = new MockBrowserWindow();
    const manager = new DesktopBrowserManager(
      {
        getHostWindow: () => win as unknown as import("electron").BrowserWindow,
        broadcastState: () => {},
        notifyAgentOpenedBrowser: () => {},
      },
      {
        maxTabs: 3,
        idleTabTtlMs: 60_000,
        sweepIntervalMs: 0,
        now: () => clock,
      },
    );

    try {
      // 1. User-opened tab should NOT eagerly attach CDP debugger or enable 5 domains.
      await manager.uiOpen("http://127.0.0.1:3001/", { conversationId: 1 });
      const userView = createdViews[0]!;
      expect(userView.webContents.debugger.attach).not.toHaveBeenCalled();

      // Opening console lazily attaches ONLY Runtime + Network.
      manager.uiGetConsole("btab-1");
      expect(userView.webContents.debugger.attach).toHaveBeenCalledTimes(1);
      const userMethods = userView.webContents.debugger.sendCommand.mock.calls.map((c) => c[0]);
      expect(userMethods).toEqual(["Runtime.enable", "Network.enable"]);

      // 2. Agent-opened tab attaches ONLY Runtime + Network initially; Accessibility attaches on snapshot.
      clock += 1_000;
      await manager.executeCommand({
        action: "open",
        url: "http://127.0.0.1:3002/",
        conversationId: 2,
      });
      const agentView = createdViews[1]!;
      const initialAgentMethods = agentView.webContents.debugger.sendCommand.mock.calls.map((c) => c[0]);
      expect(initialAgentMethods).toEqual(["Runtime.enable", "Network.enable"]);

      await manager.executeCommand({
        action: "snapshot",
        tabId: "btab-2",
        conversationId: 2,
      });
      const afterSnapMethods = agentView.webContents.debugger.sendCommand.mock.calls.map((c) => c[0]);
      expect(afterSnapMethods).toContain("Accessibility.enable");
      expect(afterSnapMethods).not.toContain("DOM.enable");

      // 3. Dock btab-1 visible so it is protected; open btab-3 and btab-4 (exceeds maxTabs=3) -> btab-2 evicted!
      const box: BrowserBounds = { x: 0, y: 0, width: 800, height: 600 };
      manager.setDockedViewport(
        win as unknown as import("electron").BrowserWindow,
        box,
        true,
        { tabId: "btab-1", ownerId: "pane-1" },
      );
      clock += 1_000;
      await manager.uiOpen("http://127.0.0.1:3003/", { conversationId: 3 });
      clock += 1_000;
      await manager.uiOpen("http://127.0.0.1:3004/", { conversationId: 4 });

      const remainingIds = manager.getState().tabs.map((t) => t.tabId);
      expect(remainingIds).toEqual(["btab-1", "btab-3", "btab-4"]);
      expect(agentView.webContents.close).toHaveBeenCalledTimes(1);

      // 4. Advance clock past idleTabTtlMs -> hidden btab-3 & btab-4 are reaped; visible btab-1 survives.
      clock += 65_000;
      const reaped = manager.reapIdleTabs(clock);
      expect(reaped).toEqual(["btab-3", "btab-4"]);
      expect(manager.getState().tabs.map((t) => t.tabId)).toEqual(["btab-1"]);

      // 5. Deleting conversation 1 closes btab-1 even while docked.
      manager.closeTabsForConversation(1);
      expect(manager.getState().tabs).toEqual([]);
      expect(userView.webContents.close).toHaveBeenCalledTimes(1);
    } finally {
      manager.dispose();
    }
  });

  it("scales docked bounds by window zoomFactor, runs deferred Wayland repaint nudge, and recovers from load errors/crashes", async () => {
    vi.useFakeTimers();
    try {
      const win = new MockBrowserWindow();
      win.zoomFactor = 1.25;
      const findResults: Array<{ tabId: string; matches: number }> = [];
      const manager = new DesktopBrowserManager(
        {
          getHostWindow: () => win as unknown as import("electron").BrowserWindow,
          broadcastState: () => {},
          notifyAgentOpenedBrowser: () => {},
          broadcastFindResult: (res) => findResults.push({ tabId: res.tabId, matches: res.matches }),
        },
        { sweepIntervalMs: 0 },
      );

      try {
        const openPromise = manager.uiOpen("http://127.0.0.1:4100/app", { conversationId: 7 });
        await vi.advanceTimersByTimeAsync(0);
        await openPromise;
        const view = createdViews[0]!;

        // 1. First attach scales CSS pixels by window zoomFactor (1.25x) and runs deferred Wayland 1px nudge
        view.boundsHistory.length = 0;
        view.webContents.invalidate.mockClear();
        manager.setDockedViewport(
          win as unknown as import("electron").BrowserWindow,
          { x: 400, y: 80, width: 640, height: 600 },
          true,
          { tabId: "btab-1", ownerId: "pane-zoom" },
        );
        expect(view.getBounds()).toEqual({ x: 500, y: 100, width: 800, height: 750 });
        expect(view.webContents.invalidate).toHaveBeenCalledTimes(1);

        // Advance past deferred 32ms nudge + 16ms restore -> forces cross-frame commit on Wayland
        await vi.advanceTimersByTimeAsync(60);
        expect(view.boundsHistory).toEqual([
          { x: 500, y: 100, width: 800, height: 750 },
          { x: 500, y: 100, width: 799, height: 750 },
          { x: 500, y: 100, width: 800, height: 750 },
        ]);
        expect(view.webContents.invalidate).toHaveBeenCalledTimes(2);

        // 2. repaintAllViews() also triggers repaint on visible docked tabs
        view.webContents.invalidate.mockClear();
        manager.repaintAllViews();
        expect(view.webContents.invalidate).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(80);
        expect(view.webContents.invalidate).toHaveBeenCalledTimes(2);

        // 3. Load error & renderer crash state + stop/reload recovery
        view.webContents.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", "http://127.0.0.1:4100/app", true);
        expect(manager.getState().tabs[0]?.loadError).toEqual({
          code: -102,
          description: "ERR_CONNECTION_REFUSED",
          url: "http://127.0.0.1:4100/app",
        });

        await manager.uiNavigate("stop", "btab-1");
        expect(view.webContents.stop).toHaveBeenCalledTimes(1);

        view.webContents.emit("render-process-gone", {}, { reason: "oom", exitCode: 137 });
        expect(manager.getState().tabs[0]?.crashed).toEqual({ reason: "oom", exitCode: 137 });

        // Reloading a crashed tab clears error/crash and navigates back via loadURL
        view.webContents.loadURL.mockClear();
        await manager.uiNavigate("reload", "btab-1");
        expect(manager.getState().tabs[0]?.crashed).toBeNull();
        expect(manager.getState().tabs[0]?.loadError).toBeNull();
        expect(view.webContents.loadURL).toHaveBeenCalledWith("http://127.0.0.1:4100/app");

        // 4. DevTools, per-page zoom clamping, find-in-page, and external open
        manager.uiToggleDevTools("btab-1");
        expect(manager.getState().tabs[0]?.devtoolsOpen).toBe(true);
        manager.uiToggleDevTools("btab-1");
        expect(manager.getState().tabs[0]?.devtoolsOpen).toBe(false);

        manager.uiSetZoom(0.2, "btab-1");
        expect(manager.getState().tabs[0]?.zoomFactor).toBe(0.5);
        expect(view.webContents.setZoomFactor).toHaveBeenLastCalledWith(0.5);
        manager.uiSetZoom(0.85, "btab-1");
        expect(manager.getState().tabs[0]?.zoomFactor).toBe(0.85);

        manager.uiFindInPage("subtitle", { tabId: "btab-1" });
        expect(view.webContents.findInPage).toHaveBeenCalledWith("subtitle", { forward: true, findNext: false });
        view.webContents.emit("found-in-page", {}, { activeMatchOrdinal: 1, matches: 3, finalUpdate: true });
        expect(findResults).toEqual([{ tabId: "btab-1", matches: 3 }]);
        manager.uiStopFindInPage("btab-1");
        expect(view.webContents.stopFindInPage).toHaveBeenCalledWith("clearSelection");

        mockOpenExternal.mockClear();
        await manager.uiOpenExternal("btab-1");
        expect(mockOpenExternal).toHaveBeenCalledWith("http://127.0.0.1:4100/app");
      } finally {
        manager.dispose();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("executes agent browser_hover and browser_wait_for commands via CDP", async () => {
    const win = new MockBrowserWindow();
    const manager = new DesktopBrowserManager(
      {
        getHostWindow: () => win as unknown as import("electron").BrowserWindow,
        broadcastState: () => {},
        notifyAgentOpenedBrowser: () => {},
      },
      { sweepIntervalMs: 0 },
    );

    try {
      await manager.executeCommand({
        action: "open",
        url: "http://127.0.0.1:4200/",
        conversationId: 11,
      });
      const view = createdViews[0]!;
      let evalCalls = 0;
      view.webContents.debugger.sendCommand.mockImplementation(async (method: string) => {
        if (method === "Runtime.evaluate") {
          evalCalls += 1;
          // Hover selector center query returns rect on call 1; wait_for becomes true on call 3
          if (evalCalls === 1) return { result: { value: { x: 120, y: 64, w: 80, h: 32 } } };
          return { result: { value: evalCalls >= 3 } };
        }
        return {};
      });

      const hoverRes = await manager.executeCommand({
        action: "hover",
        selector: "#subtitle-btn",
        conversationId: 11,
      });
      expect(hoverRes).toMatchObject({ ok: true, detail: "已悬停 (120, 64)" });
      expect(view.webContents.debugger.sendCommand).toHaveBeenCalledWith("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: 120,
        y: 64,
      });

      const waitRes = await manager.executeCommand({
        action: "wait_for",
        text: "繁体中文",
        timeoutMs: 2_000,
        conversationId: 11,
      });
      expect(waitRes).toMatchObject({ ok: true });
      expect("detail" in waitRes && waitRes.detail).toContain("visible");

      await expect(
        manager.executeCommand({
          action: "wait_for",
          conversationId: 11,
        }),
      ).rejects.toThrow("必须至少提供 text、selector");
    } finally {
      manager.dispose();
    }
  });

  it("inherits known docked viewport bounds for new tabs, uses capturePage for visible viewport shots, and resyncs bounds after fullPage/late CDP screenshots", async () => {
    vi.useFakeTimers();
    try {
      const win = new MockBrowserWindow();
      const manager = new DesktopBrowserManager(
        {
          getHostWindow: () => win as unknown as import("electron").BrowserWindow,
          broadcastState: () => {},
          notifyAgentOpenedBrowser: () => {},
        },
        { sweepIntervalMs: 0, screenshotTimeoutMs: 500 },
      );

      try {
        // 1. Open and dock btab-1 at 766x867
        const open1 = manager.uiOpen("http://127.0.0.1:18096/", { conversationId: 1 });
        await vi.advanceTimersByTimeAsync(0);
        await open1;
        const view1 = createdViews[0]!;
        const paneBox: BrowserBounds = { x: 693, y: 132, width: 766, height: 867 };
        manager.setDockedViewport(
          win as unknown as import("electron").BrowserWindow,
          paneBox,
          true,
          { tabId: "btab-1", ownerId: "pane-main" },
        );
        await vi.advanceTimersByTimeAsync(80);

        // Visible viewport-only screenshot should prefer native capturePage() without touching CDP Page.captureScreenshot
        const fakeNativeImg = {
          isEmpty: () => false,
          getSize: () => ({ width: 766, height: 867 }),
          resize: () => ({
            getSize: () => ({ width: 766, height: 867 }),
            toJPEG: () => Buffer.from("native-jpeg"),
          }),
          toJPEG: () => Buffer.from("native-jpeg"),
        };
        view1.webContents.capturePage = vi.fn(async () => fakeNativeImg);
        const visibleShot = await manager.executeCommand({
          action: "screenshot",
          tabId: "btab-1",
          conversationId: 1,
        });
        expect(view1.webContents.capturePage).toHaveBeenCalledTimes(1);
        expect(view1.webContents.debugger.attach).not.toHaveBeenCalled();
        expect(visibleShot).toMatchObject({
          tabId: "btab-1",
          width: 766,
          height: 867,
          base64: Buffer.from("native-jpeg").toString("base64"),
        });

        // 2. Creating a second tab while docked pane bounds are known should inherit 766x867 instead of 1280x800
        const open2 = manager.executeCommand({
          action: "open",
          url: "http://127.0.0.1:18096/pools",
          conversationId: 2,
        });
        await vi.advanceTimersByTimeAsync(0);
        await open2;
        const view2 = createdViews[1]!;
        expect(view2.getBounds()).toEqual(paneBox);

        // 3. Full-page CDP screenshot on a hidden/detached tab that resolves AFTER attach+resize
        // must trigger a post-screenshot bounds nudge so Chromium cannot leave RenderWidgetHostView stale.
        let resolveShot!: (v: Record<string, unknown>) => void;
        view2.webContents.debugger.sendCommand.mockImplementation(async (method: string) => {
          if (method === "Page.captureScreenshot") {
            return await new Promise<Record<string, unknown>>((resolve) => {
              resolveShot = resolve;
            });
          }
          return {};
        });
        const lateShotPromise = manager.executeCommand({
          action: "screenshot",
          tabId: "btab-2",
          fullPage: true,
          conversationId: 2,
        });
        // Flush Page.enable / captureScreenshot kickoff while btab-2 is still hidden
        await vi.advanceTimersByTimeAsync(10);

        // BrowserPane attaches btab-2 while screenshot is still in flight
        manager.setDockedViewport(
          win as unknown as import("electron").BrowserWindow,
          paneBox,
          true,
          { tabId: "btab-2", ownerId: "pane-main" },
        );
        await vi.advanceTimersByTimeAsync(80);
        view2.boundsHistory.length = 0;
        view2.webContents.invalidate.mockClear();

        // Now Chromium's late ScreenshotCaptured resolves
        resolveShot({ data: Buffer.from("cdp-jpeg").toString("base64") });
        const lateShotRes = await lateShotPromise;
        expect(lateShotRes).toMatchObject({ tabId: "btab-2", mimeType: "image/jpeg" });

        // Post-screenshot resync must nudge width-1 -> width across frames and invalidate
        await vi.advanceTimersByTimeAsync(80);
        expect(view2.boundsHistory).toEqual([
          { ...paneBox, width: paneBox.width - 1 },
          paneBox,
        ]);
        expect(view2.webContents.invalidate).toHaveBeenCalledTimes(2);

        // 4. Hidden CDP screenshot that stalls past screenshotTimeoutMs must detach debugger to abort
        // Chromium's dangling PageHandler callback and reject with a clear message.
        manager.setDockedViewport(
          win as unknown as import("electron").BrowserWindow,
          null,
          false,
          { tabId: null, ownerId: "pane-main" },
        );
        view2.webContents.debugger.detach.mockClear();
        view2.webContents.debugger.sendCommand.mockImplementation(async (method: string) => {
          if (method === "Page.captureScreenshot") {
            return await new Promise<Record<string, unknown>>(() => {});
          }
          return {};
        });
        const stalledShot = manager.executeCommand({
          action: "screenshot",
          tabId: "btab-2",
          fullPage: true,
          conversationId: 2,
        });
        const stalledExpectation = expect(stalledShot).rejects.toThrow("后台隐藏状态");
        await vi.advanceTimersByTimeAsync(600);
        await stalledExpectation;
        expect(view2.webContents.debugger.detach).toHaveBeenCalledTimes(1);

        // 5. repaintWindowViews repaints visible views attached to that specific window
        manager.setDockedViewport(
          win as unknown as import("electron").BrowserWindow,
          paneBox,
          true,
          { tabId: "btab-2", ownerId: "pane-main" },
        );
        await vi.advanceTimersByTimeAsync(80);
        view2.boundsHistory.length = 0;
        view2.webContents.invalidate.mockClear();
        manager.repaintWindowViews(win as unknown as import("electron").BrowserWindow);
        await vi.advanceTimersByTimeAsync(100);
        expect(view2.boundsHistory).toEqual([
          { ...paneBox, width: paneBox.width - 1 },
          paneBox,
        ]);
        expect(view2.webContents.invalidate).toHaveBeenCalledTimes(2);
      } finally {
        manager.dispose();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("supports reload-free viewport switching, narrow-pane tablet auto-fit zoom, mobile device emulation, and popout width restore", async () => {
    const win = new MockBrowserWindow();
    const manager = new DesktopBrowserManager(
      {
        getHostWindow: () => win as unknown as import("electron").BrowserWindow,
        broadcastState: () => {},
        notifyAgentOpenedBrowser: () => {},
      },
      { sweepIntervalMs: 0 },
    );

    try {
      const narrowPane: BrowserBounds = { x: 693, y: 164, width: 600, height: 867 };
      manager.setDockedViewport(
        win as unknown as import("electron").BrowserWindow,
        narrowPane,
        true,
        { tabId: null, ownerId: "pane-narrow" },
      );

      await manager.executeCommand({
        action: "open",
        url: "http://localhost:18096/",
        conversationId: 10,
      });
      const view = createdViews[0]!;
      manager.setDockedViewport(
        win as unknown as import("electron").BrowserWindow,
        narrowPane,
        true,
        { tabId: "btab-1", ownerId: "pane-narrow" },
      );

      const loadCountBefore = view.webContents.loadURL.mock.calls.length;

      // 1. Tablet (768px) inside a narrower 600px pane must scale via native page zoom without reloading
      const tabletRes = await manager.executeCommand({
        action: "viewport",
        preset: "tablet",
        conversationId: 10,
      });
      expect(view.webContents.loadURL).toHaveBeenCalledTimes(loadCountBefore);
      expect(tabletRes).toMatchObject({
        ok: true,
        tabId: "btab-1",
        value: {
          preset: "tablet",
          width: 768,
          deviceEmulation: false,
        },
      });
      expect(view.bounds).toEqual(narrowPane);
      const expectedFitScale = 600 / 768;
      expect(view.webContents.setZoomFactor).toHaveBeenLastCalledWith(
        Math.floor(expectedFitScale * 10_000) / 10_000,
      );

      // Re-navigation must re-apply the auto-fit zoom so Chromium cannot silently drop it back to 1
      view.webContents.setZoomFactor.mockClear();
      view.webContents.emit("did-finish-load");
      expect(view.webContents.setZoomFactor).toHaveBeenCalledWith(
        Math.floor(expectedFitScale * 10_000) / 10_000,
      );

      // 2. Mobile device emulation (390x844 + Mobile UA + Touch CDP emulation)
      const mobileRes = await manager.executeCommand({
        action: "viewport",
        preset: "mobile",
        deviceEmulation: true,
        conversationId: 10,
      });
      expect(mobileRes).toMatchObject({
        ok: true,
        value: {
          preset: "mobile",
          width: 390,
          height: 844,
          fitScale: 1,
          deviceEmulation: true,
        },
      });
      expect(view.bounds).toEqual({
        x: narrowPane.x + Math.floor((600 - 390) / 2),
        y: narrowPane.y + Math.floor((867 - 844) / 2),
        width: 390,
        height: 844,
      });
      expect(view.webContents.setUserAgent).toHaveBeenLastCalledWith(expect.stringContaining("iPhone"));
      expect(view.webContents.debugger.sendCommand).toHaveBeenCalledWith(
        "Emulation.setTouchEmulationEnabled",
        { enabled: true, maxTouchPoints: 5 },
      );
      expect(view.webContents.debugger.sendCommand).toHaveBeenCalledWith(
        "Emulation.setEmitTouchEventsForMouse",
        { enabled: true, configuration: "mobile" },
      );

      // 3. Custom viewport dimensions scale proportionally inside the docked pane
      const customRes = await manager.executeCommand({
        action: "viewport",
        width: 1024,
        height: 640,
        conversationId: 10,
      });
      expect(customRes).toMatchObject({
        ok: true,
        value: {
          width: 1024,
          height: 640,
        },
      });
      expect(view.bounds.width).toBe(600);
      expect(view.bounds.height).toBe(Math.round(640 * (600 / 1024)));

      // 4. Switching back to desktop restores desktop UA, disables touch emulation, and resets fitScale
      view.webContents.debugger.sendCommand.mockClear();
      const desktopState = manager.uiSetViewportPreset("desktop", "btab-1");
      const desktopTab = desktopState.tabs.find((t) => t.tabId === "btab-1");
      expect(desktopTab?.deviceEmulation).toBe(false);
      expect(desktopTab?.viewportFitScale).toBe(1);
      expect(view.webContents.setUserAgent).toHaveBeenLastCalledWith(
        expect.not.stringContaining("iPhone"),
      );
      await Promise.resolve();
      expect(view.webContents.debugger.sendCommand).toHaveBeenCalledWith(
        "Emulation.setTouchEmulationEnabled",
        { enabled: false },
      );

      // 5. Popout window saves desktop size before switching to mobile and restores it on desktop
      manager.uiTogglePopout("btab-1");
      const popWin = createdWindows[createdWindows.length - 1]!;
      expect(popWin).not.toBe(win);
      popWin.setContentSize(1240, 820);
      popWin.emit("resize");
      popWin.setContentSize.mockClear();

      manager.uiSetViewportPreset("mobile", "btab-1");
      expect(popWin.setContentSize).toHaveBeenLastCalledWith(390, 820);

      manager.uiSetViewportPreset("desktop", "btab-1");
      expect(popWin.setContentSize).toHaveBeenLastCalledWith(1240, 820);
    } finally {
      manager.dispose();
    }
  });

  it("supports browser_select, browser_upload, and network request tracking in browser_console", async () => {
    const win = new MockBrowserWindow();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-browser-upload-test-"));
    const sampleFile = path.join(tmpDir, "report.csv");
    const secondFile = path.join(tmpDir, "extra.csv");
    fs.writeFileSync(sampleFile, "a,b\n1,2\n");
    fs.writeFileSync(secondFile, "x,y\n3,4\n");

    const manager = new DesktopBrowserManager(
      {
        getHostWindow: () => win as unknown as import("electron").BrowserWindow,
        broadcastState: () => {},
        notifyAgentOpenedBrowser: () => {},
      },
      { sweepIntervalMs: 0 },
    );

    try {
      await manager.executeCommand({
        action: "open",
        url: "http://localhost:5173/form",
        conversationId: 22,
        cwd: tmpDir,
      });
      const view = createdViews[0]!;
      const sendCdp = view.webContents.debugger.sendCommand;

      // Prepare snapshot refMap with a select (e1) and file input (e2)
      sendCdp.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              {
                nodeId: "1",
                role: { value: "combobox" },
                name: { value: "Region" },
                backendDOMNodeId: 101,
              },
              {
                nodeId: "2",
                role: { value: "button" },
                name: { value: "Upload CSV" },
                backendDOMNodeId: 202,
              },
            ],
          };
        }
        if (method === "DOM.resolveNode" && params?.backendNodeId === 101) {
          return { object: { objectId: "obj-select-101" } };
        }
        if (method === "Runtime.callFunctionOn" && params?.objectId === "obj-select-101") {
          return { result: { value: { ok: true, value: "hk", label: "Hong Kong", index: 1 } } };
        }
        if (method === "DOM.describeNode" && params?.backendNodeId === 202) {
          return {
            node: {
              nodeName: "INPUT",
              backendNodeId: 202,
              attributes: ["type", "file", "id", "csv-upload"],
            },
          };
        }
        if (method === "DOM.setFileInputFiles") {
          return {};
        }
        return {};
      });

      const snap = await manager.executeCommand({
        action: "snapshot",
        conversationId: 22,
      });
      expect(snap).toMatchObject({ refCount: 2 });

      // 1. browser_select via ref
      const selectRes = await manager.executeCommand({
        action: "select",
        ref: "e1",
        label: "Hong Kong",
        conversationId: 22,
      });
      expect(selectRes).toMatchObject({
        ok: true,
        value: { value: "hk", label: "Hong Kong", index: 1 },
      });

      // 2. browser_upload resolves relative path against workspace cwd & rejects multiple on non-multiple input
      const uploadRes = await manager.executeCommand({
        action: "upload",
        ref: "e2",
        paths: ["report.csv"],
        conversationId: 22,
        cwd: tmpDir,
      });
      expect(uploadRes).toMatchObject({
        ok: true,
        value: { files: ["report.csv"], count: 1 },
      });
      expect(sendCdp).toHaveBeenCalledWith("DOM.setFileInputFiles", {
        files: [sampleFile],
        backendNodeId: 202,
      });
      await expect(
        manager.executeCommand({
          action: "upload",
          ref: "e2",
          paths: ["report.csv", "extra.csv"],
          conversationId: 22,
          cwd: tmpDir,
        }),
      ).rejects.toThrow("multiple");
      await expect(
        manager.executeCommand({
          action: "upload",
          ref: "e2",
          paths: ["missing.csv"],
          conversationId: 22,
          cwd: tmpDir,
        }),
      ).rejects.toThrow("不存在");

      // 3. Network request tracking with method + resourceType filtering in browser_console
      view.webContents.debugger.emit("message", {}, "Network.requestWillBeSent", {
        requestId: "req-1",
        type: "Fetch",
        request: { url: "http://localhost:5173/api/pools", method: "GET" },
      });
      view.webContents.debugger.emit("message", {}, "Network.responseReceived", {
        requestId: "req-1",
        type: "Fetch",
        response: { url: "http://localhost:5173/api/pools", status: 200, statusText: "OK" },
      });
      view.webContents.debugger.emit("message", {}, "Network.requestWillBeSent", {
        requestId: "req-2",
        type: "Image",
        request: { url: "http://localhost:5173/logo.png", method: "GET" },
      });
      view.webContents.debugger.emit("message", {}, "Network.responseReceived", {
        requestId: "req-2",
        type: "Image",
        response: { url: "http://localhost:5173/logo.png", status: 200, statusText: "OK" },
      });
      view.webContents.debugger.emit("message", {}, "Network.requestWillBeSent", {
        requestId: "req-3",
        type: "XHR",
        request: { url: "http://localhost:5173/api/submit", method: "POST" },
      });
      view.webContents.debugger.emit("message", {}, "Network.responseReceived", {
        requestId: "req-3",
        type: "XHR",
        response: { url: "http://localhost:5173/api/submit", status: 500, statusText: "Internal Server Error" },
      });

      const defaultConsole = (await manager.executeCommand({
        action: "console",
        conversationId: 22,
      })) as import("../../shared/browser-types").BrowserConsoleResult;
      expect(defaultConsole.networkRequests).toBeUndefined();
      expect(defaultConsole.networkErrors).toHaveLength(1);
      expect(defaultConsole.networkErrors[0]).toMatchObject({
        method: "POST",
        status: 500,
        url: "http://localhost:5173/api/submit",
      });

      const apiConsole = (await manager.executeCommand({
        action: "console",
        includeNetworkRequests: true,
        conversationId: 22,
      })) as import("../../shared/browser-types").BrowserConsoleResult;
      expect(apiConsole.networkRequests?.map((r) => `${r.method} ${r.status} ${r.url}`)).toEqual([
        "GET 200 http://localhost:5173/api/pools",
        "POST 500 http://localhost:5173/api/submit",
      ]);

      const allConsole = (await manager.executeCommand({
        action: "console",
        includeNetworkRequests: true,
        networkFilter: "all",
        clear: true,
        conversationId: 22,
      })) as import("../../shared/browser-types").BrowserConsoleResult;
      expect(allConsole.networkRequests).toHaveLength(3);

      const afterClear = (await manager.executeCommand({
        action: "console",
        includeNetworkRequests: true,
        conversationId: 22,
      })) as import("../../shared/browser-types").BrowserConsoleResult;
      expect(afterClear.networkRequests).toHaveLength(0);
      expect(afterClear.networkErrors).toHaveLength(0);
    } finally {
      manager.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("sanitizes Electron UA, allows sandboxed window.open popups, guards permissions, and detaches CDP on request_human", async () => {
    expect(
      sanitizeDesktopUserAgent(
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 autumnflow/0.3.22 Chrome/152.0.7977.130 Electron/44.4.3 Safari/537.36",
        "autumnflow",
      ),
    ).toBe("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/152.0.7977.130 Safari/537.36");
    expect(buildAcceptLanguages("zh-CN")).toBe("zh-CN,zh,en-US,en");
    expect(buildAcceptLanguages("en-US")).toBe("en-US,en");
    expect(
      parsePopupWindowFeatures({
        url: "https://oauth.example.com/auth",
        disposition: "new-window",
        features: "width=460,height=620,popup=yes",
      }),
    ).toEqual({ isPopup: true, width: 460, height: 620 });
    expect(
      parsePopupWindowFeatures({
        url: "https://docs.example.com/guide",
        disposition: "foreground-tab",
        features: "",
      }),
    ).toEqual({ isPopup: false, width: 520, height: 680 });

    const win = new MockBrowserWindow();
    const manager = new DesktopBrowserManager(
      {
        getHostWindow: () => win as unknown as import("electron").BrowserWindow,
        broadcastState: () => {},
        notifyAgentOpenedBrowser: () => {},
      },
      { sweepIntervalMs: 0 },
    );

    try {
      await manager.executeCommand({
        action: "open",
        url: "https://example.com/",
        conversationId: 33,
      });
      const view = createdViews[0]!;

      // 1. Session configured once with clean Chromium UA, clean locale list, and safe permission handler
      expect(mockSession.setUserAgent).toHaveBeenCalledWith(
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.7977.130 Safari/537.36",
        "zh-CN,zh,en-US,en",
      );
      expect(mockApp.userAgentFallback).not.toContain("Electron/");
      expect(mockApp.userAgentFallback).not.toContain("autumnflow/");

      const permHandler = mockSession.setPermissionRequestHandler.mock.calls[0]?.[0] as
        | ((wc: unknown, perm: string, cb: (ok: boolean) => void) => void)
        | undefined;
      expect(permHandler).toBeDefined();
      const results: Record<string, boolean> = {};
      for (const perm of ["storage-access", "clipboard-sanitized-write", "fullscreen", "geolocation", "media"]) {
        permHandler?.(view.webContents, perm, (ok) => {
          results[perm] = ok;
        });
      }
      expect(results).toEqual({
        "storage-access": true,
        "clipboard-sanitized-write": true,
        fullscreen: true,
        geolocation: false,
        media: false,
      });

      // 2. setWindowOpenHandler allows sandboxed popup windows (including about:blank),
      // opens regular target=_blank links as tabs, and blocks dangerous schemes.
      const windowOpenHandler = view.webContents.setWindowOpenHandler.mock.calls[0]?.[0] as
        | ((details: { url: string; disposition: string; features: string }) => {
            action: string;
            overrideBrowserWindowOptions?: {
              width?: number;
              height?: number;
              webPreferences?: { sandbox?: boolean; contextIsolation?: boolean; nodeIntegration?: boolean };
            };
          })
        | undefined;
      expect(windowOpenHandler).toBeDefined();

      const popupDecision = windowOpenHandler!({
        url: "https://auth.example.com/verify",
        disposition: "new-window",
        features: "width=480,height=640",
      });
      expect(popupDecision.action).toBe("allow");
      expect(popupDecision.overrideBrowserWindowOptions).toMatchObject({
        width: 480,
        height: 640,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      });

      const blankPopupDecision = windowOpenHandler!({
        url: "",
        disposition: "foreground-tab",
        features: "popup=yes",
      });
      expect(blankPopupDecision.action).toBe("allow");

      const blockedDecision = windowOpenHandler!({
        url: "javascript:alert(1)",
        disposition: "new-window",
        features: "width=400,height=400",
      });
      expect(blockedDecision.action).toBe("deny");

      const tabDecision = windowOpenHandler!({
        url: "https://example.com/docs",
        disposition: "foreground-tab",
        features: "",
      });
      expect(tabDecision.action).toBe("deny");
      expect(createdViews).toHaveLength(2);

      // 3. did-create-window popup is tracked and destroyed when parent tab closes
      const fakePopupWc = new MockWebContents();
      const fakePopupWin = Object.assign(new MockBrowserWindow(), {
        webContents: fakePopupWc,
        focus: vi.fn(),
      });
      view.webContents.emit("did-create-window", fakePopupWin);
      expect(fakePopupWin.focus).toHaveBeenCalledTimes(1);
      expect(fakePopupWc.setUserAgent).toHaveBeenCalledWith(
        expect.not.stringContaining("Electron/"),
      );

      // 4. browser_request_human detaches CDP debugger cleanly for human takeover
      view.webContents.debugger.detach.mockClear();
      await manager.executeCommand({
        action: "request_human",
        tabId: "btab-1",
        reason: "请完成页面安全验证",
        conversationId: 33,
      });
      expect(view.webContents.debugger.detach).toHaveBeenCalledTimes(1);

      // Closing parent tab destroys tracked child popup window
      manager.uiCloseTab("btab-1");
      expect(fakePopupWin.destroy).toHaveBeenCalledTimes(1);
    } finally {
      manager.dispose();
    }
  });

  it("supports Wave 1 keyboard chords, in-page shortcuts, downloads, site-data clear, picker, drag, and JS dialogs", async () => {
    expect(parseKeyChord("Control+a")).toMatchObject({
      key: "a",
      code: "KeyA",
      modifiers: CDP_MODIFIER_CONTROL,
    });
    expect(parseKeyChord("Meta+Shift+k")).toMatchObject({
      key: "K",
      code: "KeyK",
      modifiers: CDP_MODIFIER_META | CDP_MODIFIER_SHIFT,
    });
    expect(parseKeyChord("Shift+Tab")).toMatchObject({
      key: "Tab",
      code: "Tab",
      modifiers: CDP_MODIFIER_SHIFT,
    });
    expect(
      matchBrowserShortcut(
        { type: "keyDown", key: "r", control: true, meta: false, alt: false, shift: true },
        false,
      ),
    ).toBe("hard_reload");
    expect(
      matchBrowserShortcut(
        { type: "keyDown", key: "l", control: true, meta: false, alt: false, shift: false },
        false,
      ),
    ).toBe("focus_url");
    expect(
      matchBrowserShortcut(
        { type: "keyDown", key: "r", control: false, meta: true, alt: false, shift: true },
        true,
      ),
    ).toBe("hard_reload");
    expect(
      matchBrowserShortcut(
        { type: "keyDown", key: "l", control: false, meta: true, alt: false, shift: false },
        true,
      ),
    ).toBe("focus_url");
    expect(
      matchBrowserShortcut(
        { type: "keyDown", key: "[", control: false, meta: true, alt: false, shift: false },
        true,
      ),
    ).toBe("back");
    expect(
      matchBrowserShortcut(
        { type: "keyDown", key: "l", control: true, meta: false, alt: false, shift: false },
        true,
      ),
    ).toBeNull();

    const win = new MockBrowserWindow();
    const shortcuts: Array<{ kind: string; tabId: string }> = [];
    const manager = new DesktopBrowserManager(
      {
        getHostWindow: () => win as unknown as import("electron").BrowserWindow,
        broadcastState: () => {},
        notifyAgentOpenedBrowser: () => {},
        broadcastShortcut: (action) => shortcuts.push(action),
      },
      { sweepIntervalMs: 0 },
    );

    try {
      await manager.executeCommand({
        action: "open",
        url: "http://localhost:5173/board",
        conversationId: 40,
      });
      const view = createdViews[0]!;
      const sendCdp = view.webContents.debugger.sendCommand;

      // 1. In-page before-input-event shortcuts (Cmd on macOS, Ctrl on Linux/Windows)
      const isMac = process.platform === "darwin";
      const primaryMod = { control: !isMac, meta: isMac, alt: false };
      const prevent1 = vi.fn();
      view.webContents.emit(
        "before-input-event",
        { preventDefault: prevent1 },
        { type: "keyDown", key: "l", ...primaryMod, shift: false },
      );
      expect(prevent1).toHaveBeenCalledTimes(1);
      expect(shortcuts).toEqual([{ kind: "focus_url", tabId: "btab-1" }]);

      const prevent2 = vi.fn();
      view.webContents.emit(
        "before-input-event",
        { preventDefault: prevent2 },
        { type: "keyDown", key: "R", ...primaryMod, shift: true },
      );
      expect(prevent2).toHaveBeenCalledTimes(1);
      expect(view.webContents.reloadIgnoringCache).toHaveBeenCalledTimes(1);

      // 2. Downloads tracking via session will-download
      const fakeDlItem = Object.assign(new EventEmitter(), {
        getFilename: () => "export.csv",
        getURL: () => "http://localhost:5173/export.csv",
        getTotalBytes: () => 1000,
        getReceivedBytes: () => 1000,
        setSavePath: vi.fn(),
      });
      mockSessionEmitter.emit("will-download", {}, fakeDlItem, view.webContents);
      fakeDlItem.emit("done", {}, "completed");
      const dlState = manager.getState().downloads ?? [];
      expect(dlState).toHaveLength(1);
      expect(dlState[0]).toMatchObject({
        tabId: "btab-1",
        filename: "export.csv",
        state: "completed",
      });
      await manager.uiOpenDownload(dlState[0]!.id);
      expect(mockOpenPath).toHaveBeenCalledTimes(1);
      manager.uiRevealDownload(dlState[0]!.id);
      expect(mockShowItemInFolder).toHaveBeenCalledTimes(1);
      manager.uiDismissDownload(dlState[0]!.id);
      expect(manager.getState().downloads).toHaveLength(0);

      // 3. Modifier chord via browser_press
      sendCdp.mockClear();
      await manager.executeCommand({
        action: "press",
        key: "Control+a",
        conversationId: 40,
      });
      expect(sendCdp).toHaveBeenCalledWith(
        "Input.dispatchKeyEvent",
        expect.objectContaining({
          type: "rawKeyDown",
          key: "a",
          code: "KeyA",
          modifiers: CDP_MODIFIER_CONTROL,
        }),
      );

      // 4. browser_drag dispatches mousePressed -> mouseMoved steps -> mouseReleased
      sendCdp.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
        if (method === "Runtime.evaluate") {
          const expr = String(params?.expression || "");
          if (expr.includes("#card-1")) return { result: { value: { x: 100, y: 120, w: 80, h: 40 } } };
          if (expr.includes("#col-2")) return { result: { value: { x: 400, y: 220, w: 200, h: 300 } } };
        }
        return {};
      });
      const dragRes = await manager.executeCommand({
        action: "drag",
        fromSelector: "#card-1",
        toSelector: "#col-2",
        steps: 3,
        conversationId: 40,
      });
      expect(dragRes).toMatchObject({
        ok: true,
        value: { from: { x: 100, y: 120 }, to: { x: 400, y: 220 } },
      });
      const mouseTypes = sendCdp.mock.calls
        .filter((c) => c[0] === "Input.dispatchMouseEvent")
        .map((c) => (c[1] as { type?: string })?.type);
      expect(mouseTypes[0]).toBe("mouseMoved");
      expect(mouseTypes[1]).toBe("mousePressed");
      expect(mouseTypes[mouseTypes.length - 1]).toBe("mouseReleased");

      // 5. JS dialog capture -> blocks eval until browser_dialog handles it
      view.webContents.debugger.emit("message", {}, "Page.javascriptDialogOpening", {
        type: "confirm",
        message: "确认删除该记录？",
        url: "http://localhost:5173/board",
      });
      expect(manager.getState().tabs[0]?.pendingDialog).toMatchObject({
        type: "confirm",
        message: "确认删除该记录？",
      });
      await expect(
        manager.executeCommand({
          action: "eval",
          expression: "1+1",
          conversationId: 40,
        }),
      ).rejects.toThrow("browser_dialog");

      const dlgRes = await manager.executeCommand({
        action: "dialog",
        accept: true,
        conversationId: 40,
      });
      expect(dlgRes).toMatchObject({ ok: true, value: { accepted: true } });
      expect(sendCdp).toHaveBeenCalledWith("Page.handleJavaScriptDialog", { accept: true });
      expect(manager.getState().tabs[0]?.pendingDialog).toBeNull();

      // 6. Clear site data, duplicate tab, close other tabs, and element picker
      await manager.uiClearSiteData("btab-1");
      expect(mockSession.clearStorageData).toHaveBeenCalledWith(
        expect.objectContaining({ origin: "http://localhost:5173" }),
      );
      expect(mockSession.clearCache).toHaveBeenCalledTimes(1);

      view.webContents.executeJavaScript.mockResolvedValueOnce({
        tag: "button",
        selector: "#save-btn",
        text: "保存",
        rect: { x: 10, y: 20, width: 88, height: 32 },
        styles: { display: "inline-flex" },
        attributes: { id: "save-btn" },
      });
      const picked = await manager.uiPickElement("btab-1");
      expect(picked).toMatchObject({
        tabId: "btab-1",
        selector: "#save-btn",
        tag: "button",
      });

      const dupState = await manager.uiDuplicateTab("btab-1");
      expect(dupState.tabs).toHaveLength(2);
      const afterCloseOthers = manager.uiCloseOtherTabs("btab-1");
      expect(afterCloseOthers.tabs.map((t) => t.tabId)).toEqual(["btab-1"]);
    } finally {
      manager.dispose();
    }
  });

  it("supports Wave 2 network response bodies, wait_for url/networkIdle, proxy toggle, and iframe penetration", async () => {
    const flat = flattenChildFrames({
      frame: { id: "main-f", url: "http://localhost:5173/" },
      childFrames: [
        {
          frame: { id: "child-1", name: "preview", url: "http://localhost:5173/embed" },
          childFrames: [
            { frame: { id: "grand-1", name: "nested", url: "http://localhost:5173/nested" } },
          ],
        },
      ],
    });
    expect(flat.frames.map((f) => `${f.index}:${f.frameId}:${f.name}`)).toEqual([
      "1:child-1:preview",
      "2:grand-1:nested",
    ]);
    expect(resolveFrameQuery(flat.frames, "1")?.frameId).toBe("child-1");
    expect(resolveFrameQuery(flat.frames, "nested")?.frameId).toBe("grand-1");
    expect(resolveFrameQuery(flat.frames, "/embed")?.frameId).toBe("child-1");
    expect(formatProxySummary("PROXY 127.0.0.1:7897", "system")).toBe("系统代理 (127.0.0.1:7897)");
    expect(formatProxySummary("DIRECT", "direct")).toBe("直连");

    let clock = 2_000_000;
    const win = new MockBrowserWindow();
    const manager = new DesktopBrowserManager(
      {
        getHostWindow: () => win as unknown as import("electron").BrowserWindow,
        broadcastState: () => {},
        notifyAgentOpenedBrowser: () => {},
      },
      { sweepIntervalMs: 0, now: () => clock },
    );

    try {
      await manager.executeCommand({
        action: "open",
        url: "http://localhost:5173/app",
        conversationId: 50,
      });
      const view = createdViews[0]!;
      const sendCdp = view.webContents.debugger.sendCommand;

      // 1. Proxy mode switching (direct <-> system)
      mockSession.resolveProxy.mockResolvedValueOnce("DIRECT");
      const directState = await manager.uiSetProxyMode("direct");
      expect(mockSession.setProxy).toHaveBeenCalledWith({ mode: "direct" });
      expect(directState.proxy).toEqual({ mode: "direct", summary: "直连" });

      mockSession.resolveProxy.mockResolvedValueOnce("PROXY 127.0.0.1:7897");
      const sysState = await manager.uiSetProxyMode("system");
      expect(mockSession.setProxy).toHaveBeenLastCalledWith({ mode: "system" });
      expect(sysState.proxy).toEqual({ mode: "system", summary: "系统代理 (127.0.0.1:7897)" });

      // 2. Network response body capture (JSON text + binary summary)
      view.webContents.debugger.emit("message", {}, "Network.requestWillBeSent", {
        requestId: "cdp-10",
        type: "Fetch",
        request: { url: "http://localhost:5173/api/items", method: "GET" },
      });
      view.webContents.debugger.emit("message", {}, "Network.responseReceived", {
        requestId: "cdp-10",
        type: "Fetch",
        response: {
          url: "http://localhost:5173/api/items",
          status: 200,
          statusText: "OK",
          mimeType: "application/json",
        },
      });
      view.webContents.debugger.emit("message", {}, "Network.loadingFinished", {
        requestId: "cdp-10",
      });

      sendCdp.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
        if (method === "Network.getResponseBody" && params?.requestId === "cdp-10") {
          return { body: JSON.stringify({ ok: true, count: 42 }), base64Encoded: false };
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "main-f", url: "http://localhost:5173/app" },
              childFrames: [
                { frame: { id: "frame-sub", name: "widget", url: "http://localhost:5173/widget" } },
              ],
            },
          };
        }
        if (method === "Accessibility.getFullAXTree") {
          if (params?.frameId === "frame-sub") {
            return {
              nodes: [
                {
                  nodeId: "10",
                  role: { value: "button" },
                  name: { value: "Inside Frame" },
                  backendDOMNodeId: 777,
                },
              ],
            };
          }
          return { nodes: [] };
        }
        if (method === "DOM.getFrameOwner" && params?.frameId === "frame-sub") {
          return { backendNodeId: 500 };
        }
        if (method === "DOM.getBoxModel") {
          if (params?.backendNodeId === 500) {
            return { model: { content: [100, 200, 400, 200, 400, 500, 100, 500] } };
          }
          if (params?.backendNodeId === 777) {
            return { model: { border: [10, 20, 90, 20, 90, 50, 10, 50] } };
          }
        }
        if (method === "Page.createIsolatedWorld" && params?.frameId === "frame-sub") {
          return { executionContextId: 99 };
        }
        if (method === "Runtime.evaluate" && params?.contextId === 99) {
          return { result: { value: "from-iframe" } };
        }
        return {};
      });

      const bodyRes = await manager.executeCommand({
        action: "network_body",
        urlIncludes: "/api/items",
        conversationId: 50,
      });
      expect(bodyRes).toMatchObject({
        requestId: 1,
        method: "GET",
        status: 200,
        body: '{"ok":true,"count":42}',
        truncated: false,
      });

      // 3. wait_for urlIncludes + networkIdle
      clock += 600;
      const waitRes = await manager.executeCommand({
        action: "wait_for",
        urlIncludes: "/app",
        networkIdle: true,
        idleMs: 300,
        conversationId: 50,
      });
      expect(waitRes).toMatchObject({ ok: true });

      // 4. Multi-iframe discovery + frame snapshot + offset click + frame eval
      const mainSnap = await manager.executeCommand({
        action: "snapshot",
        conversationId: 50,
      });
      expect(mainSnap).toMatchObject({
        frames: [{ index: 1, frameId: "frame-sub", name: "widget", url: "http://localhost:5173/widget" }],
      });

      const frameSnap = await manager.executeCommand({
        action: "snapshot",
        frame: "widget",
        conversationId: 50,
      });
      expect(frameSnap).toMatchObject({
        refCount: 1,
        activeFrame: { index: 1, frameId: "frame-sub", name: "widget" },
      });

      // Clicking e1 inside iframe uses DOM.getBoxModel top-level coords directly (50, 35);
      // clicking by selector + frame translates iframe-local getBoundingClientRect() via owner offset (100, 200).
      sendCdp.mockClear();
      const clickRes = await manager.executeCommand({
        action: "click",
        ref: "e1",
        conversationId: 50,
      });
      expect(clickRes).toMatchObject({ ok: true, detail: expect.stringContaining("(50, 35)") });

      sendCdp.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "main-f", url: "http://localhost:5173/app" },
              childFrames: [
                { frame: { id: "frame-sub", name: "widget", url: "http://localhost:5173/widget" } },
              ],
            },
          };
        }
        if (method === "Page.createIsolatedWorld" && params?.frameId === "frame-sub") {
          return { executionContextId: 99 };
        }
        if (method === "Runtime.evaluate" && params?.contextId === 99) {
          const expr = String(params?.expression || "");
          if (expr.includes("#btn-in-frame")) {
            return { result: { value: { x: 40, y: 25, w: 80, h: 30 } } };
          }
          return { result: { value: "from-iframe" } };
        }
        if (method === "DOM.getFrameOwner" && params?.frameId === "frame-sub") {
          return { backendNodeId: 500 };
        }
        if (method === "DOM.getBoxModel" && params?.backendNodeId === 500) {
          return { model: { content: [100, 200, 400, 200, 400, 500, 100, 500] } };
        }
        return {};
      });
      const selectorClickRes = await manager.executeCommand({
        action: "click",
        selector: "#btn-in-frame",
        frame: "widget",
        conversationId: 50,
      });
      expect(selectorClickRes).toMatchObject({ ok: true, detail: expect.stringContaining("(140, 225)") });

      const evalRes = await manager.executeCommand({
        action: "eval",
        frame: "1",
        expression: "window.name",
        conversationId: 50,
      });
      expect(evalRes).toMatchObject({ ok: true, value: "from-iframe" });
    } finally {
      manager.dispose();
    }
  });
});
