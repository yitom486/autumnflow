// @vitest-environment node
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const shownNotifications: Array<{
  opts: Record<string, unknown>;
  emitter: EventEmitter;
}> = [];
const setBadgeCount = vi.fn();
const dockBounce = vi.fn();

class MockNotification extends EventEmitter {
  readonly opts: Record<string, unknown>;
  constructor(opts: Record<string, unknown>) {
    super();
    this.opts = opts;
  }
  static isSupported = vi.fn(() => true);
  show = vi.fn(() => {
    shownNotifications.push({ opts: this.opts, emitter: this });
  });
}

class MockBrowserWindow {
  focused = false;
  destroyed = false;
  readonly flashFrame = vi.fn();
  readonly sentCommands: Array<{ channel: string; cmd: string; payload: unknown }> = [];
  readonly webContents = {
    send: (channel: string, cmd: string, payload: unknown) => {
      this.sentCommands.push({ channel, cmd, payload });
    },
  };
  isFocused(): boolean {
    return this.focused;
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
}

let focusedWindow: MockBrowserWindow | null = null;

vi.mock("electron", () => ({
  app: {
    setBadgeCount: (n: number) => setBadgeCount(n),
    dock: { bounce: (type: string) => dockBounce(type) },
  },
  BrowserWindow: Object.assign(MockBrowserWindow, {
    getFocusedWindow: () => focusedWindow,
  }),
  Notification: MockNotification,
}));

const { DesktopNotificationCenter } = await import("../../desktop/desktop-notifications");

describe("DesktopNotificationCenter", () => {
  beforeEach(() => {
    shownNotifications.length = 0;
    setBadgeCount.mockClear();
    dockBounce.mockClear();
    focusedWindow = null;
  });

  it("shows unfocused notifications, flashes taskbar, routes clicks, and deduplicates keys", () => {
    const win = new MockBrowserWindow();
    const openMainWindow = vi.fn(() => {
      win.focused = true;
      focusedWindow = win;
    });
    const center = new DesktopNotificationCenter({
      windows: new Set([win as unknown as import("electron").BrowserWindow]),
      getPrimaryWindow: () => win as unknown as import("electron").BrowserWindow,
      openMainWindow,
    });

    const sent1 = center.send({
      category: "interaction",
      dedupeKey: "perm:12:p1",
      title: "⚠️ 高危授权 · Codex",
      body: "你看看pse上\n远程服务变更",
      urgency: "critical",
      flashFrame: true,
      conversationId: 12,
      action: { kind: "open_conversation", conversationId: 12 },
    });
    expect(sent1).toBe(true);
    expect(shownNotifications).toHaveLength(1);
    expect(shownNotifications[0]?.opts).toMatchObject({
      title: "⚠️ 高危授权 · Codex",
      urgency: "critical",
      silent: false,
    });
    if (process.platform === "darwin") {
      expect(dockBounce).toHaveBeenCalledWith("critical");
    } else {
      expect(win.flashFrame).toHaveBeenCalledWith(true);
    }

    // Duplicate dedupeKey is suppressed
    expect(
      center.send({
        category: "interaction",
        dedupeKey: "perm:12:p1",
        title: "duplicate",
        body: "duplicate",
      }),
    ).toBe(false);
    expect(shownNotifications).toHaveLength(1);

    // Clicking the notification focuses window, clears flash, and opens conversation 12
    shownNotifications[0]?.emitter.emit("click");
    expect(openMainWindow).toHaveBeenCalledTimes(1);
    expect(win.flashFrame).toHaveBeenCalledWith(false);
    expect(win.sentCommands).toEqual([
      { channel: "app:command", cmd: "conversation.open", payload: 12 },
    ]);
  });

  it("suppresses focused-window notifications unless allowWhenFocused is true, and supports browser/auth click routing and badge counts", () => {
    const win = new MockBrowserWindow();
    win.focused = true;
    focusedWindow = win;

    const center = new DesktopNotificationCenter({
      windows: new Set([win as unknown as import("electron").BrowserWindow]),
      getPrimaryWindow: () => win as unknown as import("electron").BrowserWindow,
      openMainWindow: () => {},
    });

    expect(
      center.send({
        category: "interaction",
        dedupeKey: "perm:10:active",
        title: "Active",
        body: "Active",
        allowWhenFocused: false,
      }),
    ).toBe(false);

    // Background session notification with allowWhenFocused=true still shows, and routes open_browser
    expect(
      center.send({
        category: "browser_human",
        dedupeKey: "browser:42:1",
        title: "内置浏览器 · 需要人工接管",
        body: "请完成 2FA",
        allowWhenFocused: true,
        action: { kind: "open_browser", conversationId: 42, tabId: "btab-2", cwd: "/repo/montree" },
      }),
    ).toBe(true);
    expect(shownNotifications).toHaveLength(1);
    shownNotifications[0]?.emitter.emit("click");
    expect(win.sentCommands).toEqual([
      { channel: "app:command", cmd: "conversation.open", payload: 42 },
      {
        channel: "app:command",
        cmd: "workbench.openBrowser",
        payload: {
          tabId: "btab-2",
          url: "",
          conversationId: 42,
          cwd: "/repo/montree",
          humanRequired: true,
        },
      },
    ]);

    // test:* bypasses deduplication
    expect(
      center.send({
        category: "system",
        dedupeKey: "test:ping",
        title: "Test 1",
        body: "Body",
        allowWhenFocused: true,
      }),
    ).toBe(true);
    expect(
      center.send({
        category: "system",
        dedupeKey: "test:ping",
        title: "Test 2",
        body: "Body",
        allowWhenFocused: true,
      }),
    ).toBe(true);
    expect(shownNotifications).toHaveLength(3);

    // Badge count sync + clearing flash when badge drops to 0
    center.setAttentionBadge(2);
    expect(setBadgeCount).toHaveBeenLastCalledWith(2);
    win.flashFrame.mockClear();
    center.setAttentionBadge(0);
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);
    expect(win.flashFrame).toHaveBeenCalledWith(false);
  });
});
