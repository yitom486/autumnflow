import { useEffect } from "react";
import { useWorkbenchStore } from "@/stores/useWorkbenchStore";

/**
 * Temporarily hides the native Electron `WebContentsView` while `active` is true
 * so full-screen modals, lightboxes, and floating drawers are never punched through
 * by the OS-composited browser view.
 */
export function useBrowserOcclusion(active = true): void {
  useEffect(() => {
    if (!active) return;
    const store = useWorkbenchStore.getState();
    store.pushBrowserOcclusion();
    return () => {
      useWorkbenchStore.getState().popBrowserOcclusion();
    };
  }, [active]);
}
