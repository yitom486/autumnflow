/**
 * Per-message GenUI host & sharedScope context powered by `@yitom/genui-react/scope`.
 *
 * Uses the lightweight `@yitom/genui-react/scope` subpath entry so mounting
 * `GenUiHostProvider` inside `AssistantChatView` keeps `katex` and the full
 * component catalog out of the initial JavaScript bundle.
 */
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { GenUiScopeProvider } from "@yitom/genui-react/scope";
import type { GenUiDataSource, GenUiTools } from "@yitom/genui-core";
import type { GenerativeCardAction, PresentGenUi } from "@/lib/present-result";

export interface GenUiCanvasEntry {
  card: PresentGenUi;
  scopeOverride?: string;
  tools?: GenUiTools;
  dataSource?: GenUiDataSource;
  onAction?: (action: GenerativeCardAction) => void | Promise<void>;
}

/** Tracks `patch_gen_ui` superseding chains within a message so earlier cards auto-collapse. */
export class MessageGenUiPatchRegistry {
  private readonly patchHistory = new Map<string, string[]>();
  private readonly patchListeners = new Map<string, Set<() => void>>();
  private readonly cleanupCallbacks = new Set<() => void>();

  onDispose(fn: () => void): () => void {
    this.cleanupCallbacks.add(fn);
    return () => {
      this.cleanupCallbacks.delete(fn);
    };
  }

  dispose(): void {
    for (const fn of this.cleanupCallbacks) {
      try {
        fn();
      } catch {
        // ignore cleanup errors on unmount
      }
    }
    this.cleanupCallbacks.clear();
  }

  registerPatchInstance(targetId: string, instanceId: string): () => void {
    let stack = this.patchHistory.get(targetId);
    if (!stack) {
      stack = [];
      this.patchHistory.set(targetId, stack);
    }
    if (!stack.includes(instanceId)) {
      stack.push(instanceId);
      this.notifyPatchListeners(targetId);
    }
    return () => {
      const current = this.patchHistory.get(targetId);
      if (!current) return;
      const idx = current.indexOf(instanceId);
      if (idx >= 0) {
        current.splice(idx, 1);
        if (current.length === 0) this.patchHistory.delete(targetId);
        this.notifyPatchListeners(targetId);
      }
    };
  }

  getLatestPatchInstance(targetId: string): string | null {
    const stack = this.patchHistory.get(targetId);
    return stack && stack.length > 0 ? stack[stack.length - 1]! : null;
  }

  subscribePatch(targetId: string, listener: () => void): () => void {
    let set = this.patchListeners.get(targetId);
    if (!set) {
      set = new Set();
      this.patchListeners.set(targetId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.patchListeners.delete(targetId);
    };
  }

  private notifyPatchListeners(targetId: string): void {
    const set = this.patchListeners.get(targetId);
    if (!set) return;
    for (const listener of set) listener();
  }
}

export interface GenUiHostContextValue {
  messageId?: string;
  scopeStore: MessageGenUiPatchRegistry;
  onGenerativeAction?: (action: GenerativeCardAction) => void | Promise<void>;
  openCanvas: (entry: GenUiCanvasEntry) => void;
  activeCanvas: GenUiCanvasEntry | null;
  closeCanvas: () => void;
}

const fallbackRegistry = new MessageGenUiPatchRegistry();

const GenUiHostContext = createContext<GenUiHostContextValue>({
  scopeStore: fallbackRegistry,
  openCanvas: () => {},
  activeCanvas: null,
  closeCanvas: () => {},
});

export const GenUiHostProvider: React.FC<{
  messageId?: string;
  onGenerativeAction?: (action: GenerativeCardAction) => void | Promise<void>;
  children: React.ReactNode;
}> = ({ messageId, onGenerativeAction, children }) => {
  const registryRef = useRef<MessageGenUiPatchRegistry | null>(null);
  if (!registryRef.current) {
    registryRef.current = new MessageGenUiPatchRegistry();
  }
  useEffect(() => {
    const registry = registryRef.current;
    return () => {
      registry?.dispose();
    };
  }, []);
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
      scopeStore: registryRef.current!,
      onGenerativeAction,
      openCanvas,
      activeCanvas,
      closeCanvas,
    }),
    [messageId, onGenerativeAction, openCanvas, activeCanvas, closeCanvas],
  );

  return (
    <GenUiScopeProvider>
      <GenUiHostContext.Provider value={value}>{children}</GenUiHostContext.Provider>
    </GenUiScopeProvider>
  );
};

export function useGenUiHost(): GenUiHostContextValue {
  return useContext(GenUiHostContext);
}

const NOOP_SUBSCRIBE = () => () => {};

export function useGenUiSuperseded(
  targetId: string | undefined,
  instanceId: string,
  disabled = false,
): boolean {
  const { scopeStore } = useGenUiHost();

  const subscribe = useCallback(
    (listener: () => void) => {
      if (disabled || !targetId) return NOOP_SUBSCRIBE();
      return scopeStore.subscribePatch(targetId, listener);
    },
    [scopeStore, targetId, disabled],
  );

  const getSnapshot = useCallback(() => {
    if (disabled || !targetId) return null;
    return scopeStore.getLatestPatchInstance(targetId);
  }, [scopeStore, targetId, disabled]);

  const latestPatchInstance = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return latestPatchInstance !== null && latestPatchInstance !== instanceId;
}
