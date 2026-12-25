import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserAgentOpenEvent, BrowserBounds } from "../../shared/browser-types";

class MockWebContents extends EventEmitter {
  private destroyed = false;
  private currentUrl = "about:blank";
  private currentTitle = "Mock Page";
  readonly invalidate = vi.fn();
  readonly loadURL = vi.fn(async (url: string) => {
    this.currentUrl = url;
    this.currentTitle = `Title:${url}`;
    queueMicrotask(() => this.emit("did-finish-load"));
  });
  readonly reload = vi.fn();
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
    sendCommand: vi.fn(async (method: string) => {
      if (method === "Runtime.evaluate") {
        return { result: { value: this.currentUrl } };
      }
      return {};
    }),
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
  setTitle = vi.fn();
  getContentSize = vi.fn(() => [1200, 800] as [number, number]);
  setContentSize = vi.fn();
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

vi.mock("electron", () => ({
  BrowserWindow: MockBrowserWindow,
  WebContentsView: class extends MockWebContentsView {
    constructor() {
      super();
      createdViews.push(this);
    }
  },
  session: {
    fromPartition: vi.fn(() => ({})),
  },
  nativeImage: {
    createFromBuffer: vi.fn(() => ({
      getSize: () => ({ width: 800, height: 600 }),
      resize: () => ({ getSize: () => ({ width: 800, height: 600 }), toJPEG: () => Buffer.from("") }),
      toJPEG: () => Buffer.from(""),
    })),
  },
}));

const { DesktopBrowserManager } = await import("../../desktop/browser-manager");

describe("DesktopBrowserManager (session isolation & WebContentsView lifecycle)", () => {
  beforeEach(() => {
    createdViews.length = 0;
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
});
