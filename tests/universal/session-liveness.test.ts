import { describe, expect, it } from "vitest";
import { resolveSessionLiveness, type SessionItem } from "@/components/universal/SessionRow";
import { catalogToSessionItems } from "@/lib/durable-view-adapter";
import type { ConversationCatalogState } from "../../shared/durable-types";

function baseSession(overrides: Partial<SessionItem> = {}): SessionItem {
  return {
    conversationId: 1,
    sessionId: "1",
    agentId: "codex",
    title: "Test Session",
    updatedAt: "2026-12-11T04:00:00.000Z",
    running: false,
    awaitingInteraction: false,
    queuedCount: 0,
    lastTurnStatus: null,
    attached: false,
    ...overrides,
  };
}

describe("session liveness & sidebar projection", () => {
  it("resolves the 5-tier session liveness in strict priority order", () => {
    expect(
      resolveSessionLiveness(
        baseSession({
          awaitingInteraction: true,
          running: true,
          lastTurnStatus: "interrupted",
          attached: true,
        }),
      ).kind,
    ).toBe("awaiting");

    const running = resolveSessionLiveness(
      baseSession({
        running: true,
        queuedCount: 2,
        lastTurnStatus: "interrupted",
        attached: true,
      }),
    );
    expect(running.kind).toBe("running");
    expect(running.description).toContain("排队 2 条");
    expect(running.dotClass).toContain("bg-success");

    const interrupted = resolveSessionLiveness(
      baseSession({
        lastTurnStatus: "interrupted",
        unread: true,
        attached: true,
      }),
    );
    expect(interrupted.kind).toBe("interrupted");
    expect(interrupted.dotClass).toBe("bg-warning");

    const unread = resolveSessionLiveness(
      baseSession({
        unread: true,
        attached: true,
        lastTurnStatus: "done",
      }),
    );
    expect(unread.kind).toBe("unread");
    expect(unread.dotClass).toBe("bg-signal");

    const attached = resolveSessionLiveness(baseSession({ attached: true, lastTurnStatus: "done" }));
    expect(attached.kind).toBe("attached");
    expect(attached.dotClass).toBe("bg-success/80");

    const idle = resolveSessionLiveness(baseSession({ attached: false, lastTurnStatus: "done" }));
    expect(idle.kind).toBe("idle");
    expect(idle.dotClass).toBeNull();
  });

  it("projects Durable catalog rows with live attachedConversationIds and lastTurnStatus", () => {
    const catalog: ConversationCatalogState = {
      byId: {
        "1": {
          conversationId: 1,
          agentId: "antigravity",
          externalSessionId: "ext-1",
          cwd: "/repo",
          title: "Hot Session",
          origin: "created",
          parentConversationId: null,
          running: false,
          awaitingInteraction: false,
          queuedCount: 0,
          lastTurnStatus: "done",
          createdAt: 1000,
          updatedAt: 2000,
        },
        "2": {
          conversationId: 2,
          agentId: "codex",
          externalSessionId: "ext-2",
          cwd: "/repo",
          title: "Interrupted Session",
          origin: "created",
          parentConversationId: null,
          running: false,
          awaitingInteraction: false,
          queuedCount: 1,
          lastTurnStatus: "interrupted",
          createdAt: 1000,
          updatedAt: 1500,
        },
        "3": {
          conversationId: 3,
          agentId: "codex",
          externalSessionId: null,
          cwd: "/repo",
          title: "Dormant Session",
          origin: "created",
          parentConversationId: null,
          running: false,
          awaitingInteraction: false,
          queuedCount: 0,
          createdAt: 1000,
          updatedAt: 1200,
        },
      },
    };

    const items = catalogToSessionItems(catalog, (id) => id.toUpperCase(), {
      attachedIds: [1],
    });
    expect(items.map((i) => i.conversationId)).toEqual([1, 2, 3]);
    expect(items[0].attached).toBe(true);
    expect(items[0].lastTurnStatus).toBe("done");
    expect(resolveSessionLiveness(items[0]).kind).toBe("attached");

    expect(items[1].attached).toBe(false);
    expect(items[1].lastTurnStatus).toBe("interrupted");
    expect(items[1].queuedCount).toBe(1);
    expect(resolveSessionLiveness(items[1]).kind).toBe("interrupted");

    expect(items[2].attached).toBe(false);
    expect(items[2].lastTurnStatus).toBeNull();
    expect(resolveSessionLiveness(items[2]).kind).toBe("idle");
  });

  it("projects createdAt and orders catalog items by createdAt descending regardless of newer updatedAt events", () => {
    const catalog: ConversationCatalogState = {
      byId: {
        "1": {
          conversationId: 1,
          agentId: "codex",
          externalSessionId: "ext-1",
          cwd: "/repo",
          title: "Older Task With Recent Event",
          origin: "created",
          parentConversationId: null,
          running: true,
          awaitingInteraction: false,
          queuedCount: 0,
          createdAt: 1000,
          updatedAt: 9000,
        },
        "2": {
          conversationId: 2,
          agentId: "codex",
          externalSessionId: "ext-2",
          cwd: "/repo",
          title: "Newer Initiated Task",
          origin: "created",
          parentConversationId: null,
          running: false,
          awaitingInteraction: false,
          queuedCount: 0,
          createdAt: 5000,
          updatedAt: 5500,
        },
      },
    };

    const items = catalogToSessionItems(catalog, (id) => id);
    expect(items.map((item) => item.conversationId)).toEqual([2, 1]);
    expect(items[0].createdAt).toBe(new Date(5000).toISOString());
    expect(items[1].createdAt).toBe(new Date(1000).toISOString());
  });
});
