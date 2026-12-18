import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MAX_WARM_CONVERSATIONS,
  WarmConversationPool,
  type ReleasableHold,
} from "@/lib/warm-conversation-pool";

interface FakeHold extends ReleasableHold {
  id: number;
  seq: number;
  released: number;
}

function makePool(opts?: { maxWarm?: number; idleTtlMs?: number }) {
  let seq = 0;
  const created: FakeHold[] = [];
  const pool = new WarmConversationPool<FakeHold>((id) => {
    const hold: FakeHold = {
      id,
      seq: ++seq,
      released: 0,
      release() {
        this.released += 1;
      },
    };
    created.push(hold);
    return hold;
  }, opts);
  return { pool, created };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("WarmConversationPool (LRU conversation hold cache)", () => {
  it("defaults to 8 warm conversations and reuses refs across rapid switches", () => {
    expect(DEFAULT_MAX_WARM_CONVERSATIONS).toBe(8);
    const { pool, created } = makePool({ idleTtlMs: 0 });

    const r1 = pool.acquire(1);
    pool.releaseActive(1);
    const r2 = pool.acquire(2);
    pool.releaseActive(2);

    // Peek returns cached ref synchronously before effect acquire runs.
    expect(pool.peek(1)).toBe(r1);
    const r1Again = pool.acquire(1);
    expect(r1Again).toBe(r1);
    expect(r1.released).toBe(0);
    expect(r2.released).toBe(0);
    expect(created).toHaveLength(2);
    expect(pool.cachedIds()).toEqual([2, 1]);
  });

  it("evicts least-recently-used inactive conversation once maxWarm is exceeded", () => {
    const { pool, created } = makePool({ maxWarm: 8, idleTtlMs: 0 });

    for (let id = 1; id <= 8; id++) {
      pool.acquire(id);
      pool.releaseActive(id);
    }
    // Re-visit conversation 1 so conversation 2 becomes the LRU candidate.
    pool.acquire(1);
    pool.releaseActive(1);

    // Opening conversation 9 should evict conversation 2, keeping 1 and 3..9 warm.
    pool.acquire(9);
    expect(pool.size).toBe(8);
    expect(pool.peek(2)).toBeUndefined();
    expect(created.find((h) => h.id === 2)?.released).toBe(1);
    expect(pool.peek(1)).toBeDefined();
    expect(pool.peek(9)).toBeDefined();
  });

  it("releases inactive holds after idleTtlMs and cancels timer on re-acquire", () => {
    vi.useFakeTimers();
    const { pool } = makePool({ maxWarm: 8, idleTtlMs: 5_000 });

    const r1 = pool.acquire(1);
    pool.releaseActive(1);

    vi.advanceTimersByTime(3_000);
    expect(r1.released).toBe(0);

    // Re-acquiring cancels the pending idle timer.
    pool.acquire(1);
    vi.advanceTimersByTime(10_000);
    expect(r1.released).toBe(0);

    // Releasing again starts a fresh idle timer.
    pool.releaseActive(1);
    vi.advanceTimersByTime(5_001);
    expect(r1.released).toBe(1);
    expect(pool.peek(1)).toBeUndefined();
  });

  it("evicts deleted or failed conversations immediately while protecting active holds during prune", () => {
    const { pool } = makePool({ maxWarm: 8, idleTtlMs: 0 });

    const r1 = pool.acquire(1);
    pool.releaseActive(1);
    const r2 = pool.acquire(2); // still active
    const r3 = pool.acquire(3);
    pool.releaseActive(3, true); // dead ref evicted on release

    expect(r3.released).toBe(1);
    expect(pool.peek(3)).toBeUndefined();

    // Catalog no longer includes 1 or 2; prune only evicts inactive 1, not active 2.
    expect(pool.pruneNotIn(new Set([99]))).toBe(1);
    expect(r1.released).toBe(1);
    expect(r2.released).toBe(0);

    // Explicit evict on delete releases even an active hold.
    expect(pool.evict(2)).toBe(true);
    expect(r2.released).toBe(1);
    expect(pool.size).toBe(0);
  });
});
