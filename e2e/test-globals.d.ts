export {};

declare global {
  interface Window {
    __reasoningMax?: number;
    __reasoningObserver?: MutationObserver;
    __openedUrls?: string[];
    __textStability?: {
      regressions: string[];
      frames: number;
      active: boolean;
    };
  }

  var __diagramClipboard: Electron.ClipboardItem[] | undefined;
}
