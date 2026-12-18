import { beforeEach, describe, expect, it } from "vitest";
import { isSessionUnread, useSessionReadStore } from "@/lib/session-read-state";

describe("session-read-state (unread badges)", () => {
  beforeEach(() => {
    useSessionReadStore.getState().resetForTests();
  });

  it("initializes baseline on first catalog hydration so historical chats do not flash unread", () => {
    const store = useSessionReadStore.getState();
    const olderTs = Date.now() - 60_000;
    const newestTs = Date.now() + 5_000; // handles slight server clock ahead of client
    store.ensureBaseline(newestTs);

    const snapshot = useSessionReadStore.getState();
    expect(
      isSessionUnread(snapshot, { conversationId: 1, hasMessages: true, running: false, lastMessageAt: olderTs }, 99),
    ).toBe(false);
    expect(
      isSessionUnread(snapshot, { conversationId: 2, hasMessages: true, running: false, lastMessageAt: newestTs }, 99),
    ).toBe(false);
  });

  it("marks inactive conversation unread when a newer message arrives after baseline or lastReadAt", () => {
    const store = useSessionReadStore.getState();
    store.ensureBaseline(1_000);
    const baseline = useSessionReadStore.getState().baselineMs;

    // Inactive session gets a new message after baseline -> unread
    expect(
      isSessionUnread(
        useSessionReadStore.getState(),
        { conversationId: 10, hasMessages: true, running: false, lastMessageAt: baseline + 500 },
        99,
      ),
    ).toBe(true);

    // While it is still actively running, the running dot takes precedence (not unread yet)
    expect(
      isSessionUnread(
        useSessionReadStore.getState(),
        { conversationId: 10, hasMessages: true, running: true, lastMessageAt: baseline + 500 },
        99,
      ),
    ).toBe(false);

    // Viewing it (activeConversationId === 10) suppresses unread
    expect(
      isSessionUnread(
        useSessionReadStore.getState(),
        { conversationId: 10, hasMessages: true, running: false, lastMessageAt: baseline + 500 },
        10,
      ),
    ).toBe(false);

    // Explicit markRead clears unread even after switching away
    useSessionReadStore.getState().markRead(10, baseline + 500);
    expect(
      isSessionUnread(
        useSessionReadStore.getState(),
        { conversationId: 10, hasMessages: true, running: false, lastMessageAt: baseline + 500 },
        99,
      ),
    ).toBe(false);
  });

  it("supports manual markUnread and markBackgroundCompleted even without a newer lastMessageAt", () => {
    const store = useSessionReadStore.getState();
    store.ensureBaseline(1_000);
    const baseline = useSessionReadStore.getState().baselineMs;

    // Background run completes without advancing lastMessageAt (e.g., tool-only / interrupted turn)
    useSessionReadStore.getState().markBackgroundCompleted(20, baseline - 100);
    expect(
      isSessionUnread(
        useSessionReadStore.getState(),
        { conversationId: 20, hasMessages: true, running: false, lastMessageAt: baseline - 100 },
        99,
      ),
    ).toBe(true);

    // Opening clears it
    useSessionReadStore.getState().markRead(20, baseline - 100);
    expect(
      isSessionUnread(
        useSessionReadStore.getState(),
        { conversationId: 20, hasMessages: true, running: false, lastMessageAt: baseline - 100 },
        99,
      ),
    ).toBe(false);

    // Manual markUnread works even on the currently active session until explicitly cleared
    useSessionReadStore.getState().markUnread(20);
    expect(
      isSessionUnread(
        useSessionReadStore.getState(),
        { conversationId: 20, hasMessages: true, running: false, lastMessageAt: baseline - 100 },
        20,
      ),
    ).toBe(true);
  });
});
