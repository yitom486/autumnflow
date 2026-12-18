/**
 * Bounded LRU warm-hold pool for Chord `ConversationView` references.
 *
 * Keeps recently visited conversations hydrated in the renderer's Chord client
 * so switching back and forth between recent threads hits memory in 0ms without
 * re-reading SQLite or re-fetching previously expanded `loadEarlier` pages.
 *
 * Inactive warm holds do NOT attach React `useWatch` subscriptions, so
 * background streaming deltas incur zero React re-renders while still keeping
 * the cached Chord snapshot continuously up to date.
 */

export interface ReleasableHold {
  release(): void;
}

export interface WarmPoolOptions {
  /** Maximum number of conversations kept warm simultaneously (including active). */
  maxWarm?: number;
  /** Release an inactive warm hold after this many milliseconds of disuse. */
  idleTtlMs?: number;
}

export const DEFAULT_MAX_WARM_CONVERSATIONS = 8;
export const DEFAULT_WARM_IDLE_TTL_MS = 10 * 60 * 1000;

interface PoolEntry<TRef extends ReleasableHold> {
  id: number;
  ref: TRef;
  activeCount: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

export class WarmConversationPool<TRef extends ReleasableHold> {
  private readonly entries = new Map<number, PoolEntry<TRef>>();
  private readonly maxWarm: number;
  private readonly idleTtlMs: number;

  constructor(
    private readonly holdFactory: (conversationId: number) => TRef,
    options: WarmPoolOptions = {},
  ) {
    this.maxWarm = Math.max(1, options.maxWarm ?? DEFAULT_MAX_WARM_CONVERSATIONS);
    this.idleTtlMs = Math.max(0, options.idleTtlMs ?? DEFAULT_WARM_IDLE_TTL_MS);
  }

  /** Read-only cache lookup for synchronous render-time warm hits. */
  peek(conversationId: number): TRef | undefined {
    return this.entries.get(conversationId)?.ref;
  }

  /** Acquire a conversation hold, reusing an existing warm ref or creating one. */
  acquire(conversationId: number): TRef {
    const existing = this.entries.get(conversationId);
    if (existing) {
      this.clearIdleTimer(existing);
      existing.activeCount += 1;
      // Refresh LRU recency by moving to Map tail.
      this.entries.delete(conversationId);
      this.entries.set(conversationId, existing);
      return existing.ref;
    }

    const ref = this.holdFactory(conversationId);
    const entry: PoolEntry<TRef> = {
      id: conversationId,
      ref,
      activeCount: 1,
      idleTimer: null,
    };
    this.entries.set(conversationId, entry);
    this.evictOverflow();
    return ref;
  }

  /**
   * Mark an active consumer as finished. The ref stays warm in LRU order up to
   * `maxWarm` and `idleTtlMs`, unless `evictImmediately` is set (e.g. failed ref).
   */
  releaseActive(conversationId: number, evictImmediately = false): void {
    const entry = this.entries.get(conversationId);
    if (!entry) return;
    entry.activeCount = Math.max(0, entry.activeCount - 1);
    if (entry.activeCount > 0) return;

    if (evictImmediately) {
      this.evict(conversationId);
      return;
    }

    if (this.idleTtlMs > 0) {
      this.clearIdleTimer(entry);
      entry.idleTimer = setTimeout(() => {
        entry.idleTimer = null;
        if (entry.activeCount === 0) {
          this.evict(conversationId);
        }
      }, this.idleTtlMs);
    }
    this.evictOverflow();
  }

  /** Immediately release and drop one conversation (e.g. after deletion or failure). */
  evict(conversationId: number): boolean {
    const entry = this.entries.get(conversationId);
    if (!entry) return false;
    this.clearIdleTimer(entry);
    this.entries.delete(conversationId);
    try {
      entry.ref.release();
    } catch {
      // ignore already-released reference errors
    }
    return true;
  }

  /** Evict any inactive warm holds whose IDs are no longer in the live catalog. */
  pruneNotIn(validIds: ReadonlySet<number>): number {
    let evicted = 0;
    for (const [id, entry] of [...this.entries.entries()]) {
      if (entry.activeCount === 0 && !validIds.has(id)) {
        if (this.evict(id)) evicted += 1;
      }
    }
    return evicted;
  }

  /** Release every hold in the pool (for teardown or tests). */
  clear(): void {
    for (const id of [...this.entries.keys()]) {
      this.evict(id);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  cachedIds(): number[] {
    return [...this.entries.keys()];
  }

  private clearIdleTimer(entry: PoolEntry<TRef>): void {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private evictOverflow(): void {
    if (this.entries.size <= this.maxWarm) return;
    for (const [id, entry] of [...this.entries.entries()]) {
      if (this.entries.size <= this.maxWarm) break;
      if (entry.activeCount > 0) continue;
      this.evict(id);
    }
  }
}
