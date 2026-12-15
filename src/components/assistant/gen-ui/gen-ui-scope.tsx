/**
 * Per-message GenUI host & sharedScope context.
 *
 * 1. Shares `onGenerativeAction` across BOTH MCP tool cards (`present_gen_ui` /
 *    `patch_gen_ui`) and inline ```gen-ui fenced markdown blocks.
 * 2. Provides reactive `sharedScope` state maps via `useSyncExternalStore` so
 *    multiple inline GenUI cards in the same assistant reply stay 0ms in sync.
 * 3. Manages the wide-canvas expansion dialog so complex cards can open in a
 *    spacious modal while preserving live interaction state.
 */
import React, {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { GenerativeCardAction, PresentGenUi } from "@/lib/present-result";

export interface GenUiCanvasEntry {
  card: PresentGenUi;
  onAction?: (action: GenerativeCardAction) => void | Promise<void>;
}

interface ScopeBucket {
  state: Record<string, unknown>;
  listeners: Set<() => void>;
}

export class MessageGenUiScopeStore {
  private readonly buckets = new Map<string, ScopeBucket>();

  private ensureBucket(scope: string): ScopeBucket {
    let bucket = this.buckets.get(scope);
    if (!bucket) {
      bucket = { state: {}, listeners: new Set() };
      this.buckets.set(scope, bucket);
    }
    return bucket;
  }

  getSnapshot(scope: string): Record<string, unknown> {
    return this.ensureBucket(scope).state;
  }

  seed(scope: string, initial: Record<string, unknown>): void {
    const bucket = this.ensureBucket(scope);
    let changed = false;
    const next = { ...bucket.state };
    for (const [k, v] of Object.entries(initial)) {
      if (!(k in next)) {
        next[k] = v;
        changed = true;
      }
    }
    if (changed) {
      bucket.state = next;
      for (const listener of bucket.listeners) listener();
    }
  }

  patch(scope: string, updates: Record<string, unknown>): void {
    const bucket = this.ensureBucket(scope);
    bucket.state = { ...bucket.state, ...updates };
    for (const listener of bucket.listeners) listener();
  }

  subscribe(scope: string, listener: () => void): () => void {
    const bucket = this.ensureBucket(scope);
    bucket.listeners.add(listener);
    return () => {
      bucket.listeners.delete(listener);
    };
  }
}

export interface GenUiHostContextValue {
  messageId?: string;
  scopeStore: MessageGenUiScopeStore;
  onGenerativeAction?: (action: GenerativeCardAction) => void | Promise<void>;
  openCanvas: (entry: GenUiCanvasEntry) => void;
  activeCanvas: GenUiCanvasEntry | null;
  closeCanvas: () => void;
}

const fallbackStore = new MessageGenUiScopeStore();

const GenUiHostContext = createContext<GenUiHostContextValue>({
  scopeStore: fallbackStore,
  openCanvas: () => {},
  activeCanvas: null,
  closeCanvas: () => {},
});

export const GenUiHostProvider: React.FC<{
  messageId?: string;
  onGenerativeAction?: (action: GenerativeCardAction) => void | Promise<void>;
  children: React.ReactNode;
}> = ({ messageId, onGenerativeAction, children }) => {
  const storeRef = useRef<MessageGenUiScopeStore | null>(null);
  if (!storeRef.current) {
    storeRef.current = new MessageGenUiScopeStore();
  }
  const [activeCanvas, setActiveCanvas] = useState<GenUiCanvasEntry | null>(null);

  const openCanvas = useCallback((entry: GenUiCanvasEntry) => {
    setActiveCanvas(entry);
  }, []);

  const closeCanvas = useCallback(() => {
    setActiveCanvas(null);
  }, []);

  const value = useMemo<GenUiHostContextValue>(
    () => ({
      messageId,
      scopeStore: storeRef.current!,
      onGenerativeAction,
      openCanvas,
      activeCanvas,
      closeCanvas,
    }),
    [messageId, onGenerativeAction, openCanvas, activeCanvas, closeCanvas],
  );

  return <GenUiHostContext.Provider value={value}>{children}</GenUiHostContext.Provider>;
};

export function useGenUiHost(): GenUiHostContextValue {
  return useContext(GenUiHostContext);
}

const EMPTY_SCOPE_STATE: Record<string, unknown> = Object.freeze({});
const NOOP_SUBSCRIBE = () => () => {};

export function useSharedGenUiScope(scopeName: string | undefined): {
  sharedState: Record<string, unknown>;
  seedShared: (initial: Record<string, unknown>) => void;
  patchShared: (updates: Record<string, unknown>) => void;
} {
  const { scopeStore } = useGenUiHost();

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!scopeName) return NOOP_SUBSCRIBE();
      return scopeStore.subscribe(scopeName, listener);
    },
    [scopeStore, scopeName],
  );

  const getSnapshot = useCallback(
    () => (scopeName ? scopeStore.getSnapshot(scopeName) : EMPTY_SCOPE_STATE),
    [scopeStore, scopeName],
  );

  const sharedState = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const seedShared = useCallback(
    (initial: Record<string, unknown>) => {
      if (scopeName) scopeStore.seed(scopeName, initial);
    },
    [scopeStore, scopeName],
  );

  const patchShared = useCallback(
    (updates: Record<string, unknown>) => {
      if (scopeName) scopeStore.patch(scopeName, updates);
    },
    [scopeStore, scopeName],
  );

  return { sharedState, seedShared, patchShared };
}
