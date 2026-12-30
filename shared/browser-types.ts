/**
 * Shared types for AutumnFlow's native built-in browser (Electron WebContentsView + CDP)
 * and the Studio MCP browser_* automation toolset.
 */

export type BrowserViewportPreset = "desktop" | "tablet" | "mobile";

export interface BrowserCustomViewport {
  width: number;
  height?: number | null;
}

export interface BrowserViewportSize {
  width: number;
  height: number;
}

export interface BrowserViewportDeviceProfile {
  width: number | null;
  height: number | null;
  mobile: boolean;
  maxTouchPoints: number;
  userAgent: string | null;
}

export type BrowserNavigateDirection = "back" | "forward" | "reload" | "hard_reload" | "stop";

export type BrowserShortcutAction =
  | { kind: "focus_url"; tabId: string }
  | { kind: "find"; tabId: string }
  | { kind: "new_tab"; tabId: string };

export interface BrowserDownloadItem {
  id: string;
  tabId: string | null;
  filename: string;
  url: string;
  savePath: string;
  totalBytes: number;
  receivedBytes: number;
  state: "progressing" | "completed" | "cancelled" | "interrupted";
  startedAt: number;
  updatedAt: number;
}

export interface BrowserPendingDialog {
  type: "alert" | "confirm" | "prompt" | "beforeunload";
  message: string;
  defaultPrompt?: string;
  url?: string;
  openedAt: number;
}

export type BrowserProxyMode = "system" | "direct";

export interface BrowserProxyInfo {
  mode: BrowserProxyMode;
  summary: string;
}

export interface BrowserFrameInfo {
  index: number;
  frameId: string;
  name: string;
  url: string;
  parentFrameId?: string;
}

export interface BrowserNetworkBodyResult {
  tabId: string;
  requestId: number;
  method: string;
  url: string;
  status: number | null;
  mimeType?: string;
  truncated: boolean;
  base64Encoded: boolean;
  body: string;
}
export interface BrowserPickedElement {
  tabId: string;
  url: string;
  tag: string;
  selector: string;
  text: string;
  rect: { x: number; y: number; width: number; height: number };
  styles: Record<string, string>;
  attributes: Record<string, string>;
}

export interface BrowserLoadError {
  code: number;
  description: string;
  url: string;
}

export interface BrowserCrashInfo {
  reason: string;
  exitCode: number;
}

export interface BrowserFindResult {
  tabId: string;
  activeMatchOrdinal: number;
  matches: number;
  finalUpdate: boolean;
}

export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserScope {
  /** Originating Durable conversation ID (`null` for unattached manual tabs). */
  conversationId?: number | null;
  /** Originating workspace directory path (`null` when unknown). */
  cwd?: string | null;
}

export interface BrowserOpenOptions extends BrowserScope {
  tabId?: string;
  newTab?: boolean;
  viewport?: BrowserViewportPreset;
  deviceEmulation?: boolean;
}

export interface BrowserViewportPayload {
  bounds?: BrowserBounds | null;
  visible: boolean;
  /** Specific tab currently hosted by the calling BrowserPane. */
  tabId?: string | null;
  /** Unique per-mount pane instance token used to ignore stale unmount hides. */
  ownerId?: string;
}

export interface BrowserAgentOpenEvent extends BrowserScope {
  tabId: string;
  url: string;
  /** True when the agent explicitly requested human takeover on this tab. */
  humanRequired?: boolean;
  /** Human-readable reason shown when `humanRequired` is true. */
  pauseReason?: string | null;
}

export interface BrowserTabInfo {
  tabId: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  active: boolean;
  poppedOut: boolean;
  viewportPreset: BrowserViewportPreset;
  deviceEmulation?: boolean;
  customViewport?: BrowserCustomViewport | null;
  viewportFitScale?: number;
  effectiveViewport?: BrowserViewportSize | null;
  consoleErrorCount: number;
  networkErrorCount: number;
  agentControlled: boolean;
  agentActionLabel: string | null;
  ownerConversationId?: number | null;
  ownerCwd?: string | null;
  zoomFactor?: number;
  devtoolsOpen?: boolean;
  loadError?: BrowserLoadError | null;
  crashed?: BrowserCrashInfo | null;
  pendingDialog?: BrowserPendingDialog | null;
}

export interface BrowserStateSnapshot {
  available: boolean;
  mode: "electron" | "cdp" | "unavailable";
  activeTabId: string | null;
  tabs: BrowserTabInfo[];
  downloads?: BrowserDownloadItem[];
  proxy?: BrowserProxyInfo;
  pausedForHuman: boolean;
  pauseReason: string | null;
  pauseTabId?: string | null;
  pauseConversationId?: number | null;
}

export interface BrowserConsoleEntry {
  id: number;
  level: "log" | "info" | "warn" | "error";
  text: string;
  url?: string;
  line?: number;
  timestamp: number;
}

export interface BrowserNetworkError {
  id: number;
  url: string;
  method: string;
  status: number | null;
  errorText: string;
  resourceType?: string;
  timestamp: number;
}

export interface BrowserNetworkRequest {
  id: number;
  cdpRequestId?: string;
  url: string;
  method: string;
  status: number | null;
  statusText?: string;
  mimeType?: string;
  errorText?: string;
  resourceType?: string;
  durationMs?: number;
  timestamp: number;
}

export interface BrowserSnapshotResult {
  tabId: string;
  url: string;
  title: string;
  refCount: number;
  truncated: boolean;
  snapshot: string;
  consoleErrors: number;
  networkErrors: number;
  frames?: BrowserFrameInfo[];
  activeFrame?: BrowserFrameInfo | null;
}

export interface BrowserConsoleResult {
  tabId: string;
  url: string;
  consoleEntries: BrowserConsoleEntry[];
  networkErrors: BrowserNetworkError[];
  networkRequests?: BrowserNetworkRequest[];
}

export interface BrowserScreenshotResult {
  tabId: string;
  url: string;
  title: string;
  mimeType: "image/jpeg" | "image/png";
  width: number;
  height: number;
  base64: string;
}

export interface BrowserActionResult {
  ok: boolean;
  tabId: string;
  url: string;
  title: string;
  detail?: string;
  value?: unknown;
}

export type BrowserCommandPayload =
  | {
      action: "open";
      url: string;
      tabId?: string;
      newTab?: boolean;
      viewport?: BrowserViewportPreset;
      deviceEmulation?: boolean;
    }
  | {
      action: "viewport";
      preset?: BrowserViewportPreset;
      width?: number;
      height?: number;
      deviceEmulation?: boolean;
      tabId?: string;
    }
  | {
      action: "snapshot";
      tabId?: string;
      interactiveOnly?: boolean;
      maxNodes?: number;
      frame?: string;
    }
  | {
      action: "click";
      ref?: string;
      selector?: string;
      frame?: string;
      tabId?: string;
      doubleClick?: boolean;
    }
  | {
      action: "hover";
      ref?: string;
      selector?: string;
      frame?: string;
      tabId?: string;
    }
  | {
      action: "wait_for";
      text?: string;
      selector?: string;
      urlIncludes?: string;
      networkIdle?: boolean;
      idleMs?: number;
      state?: "visible" | "hidden";
      timeoutMs?: number;
      tabId?: string;
    }
  | {
      action: "type";
      ref?: string;
      selector?: string;
      frame?: string;
      text: string;
      clear?: boolean;
      submit?: boolean;
      tabId?: string;
    }
  | {
      action: "select";
      ref?: string;
      selector?: string;
      frame?: string;
      value?: string;
      label?: string;
      index?: number;
      tabId?: string;
    }
  | {
      action: "upload";
      paths: string[];
      ref?: string;
      selector?: string;
      tabId?: string;
    }
  | {
      action: "press";
      key: string;
      tabId?: string;
    }
  | {
      action: "drag";
      fromRef?: string;
      fromSelector?: string;
      toRef?: string;
      toSelector?: string;
      steps?: number;
      tabId?: string;
    }
  | {
      action: "dialog";
      accept: boolean;
      promptText?: string;
      tabId?: string;
    }
  | {
      action: "scroll";
      direction: "up" | "down" | "left" | "right";
      amount?: number;
      ref?: string;
      tabId?: string;
    }
  | {
      action: "navigate";
      direction: "back" | "forward" | "reload" | "hard_reload";
      tabId?: string;
    }
  | {
      action: "console";
      tabId?: string;
      level?: "all" | "warn" | "error";
      limit?: number;
      includeNetworkErrors?: boolean;
      includeNetworkRequests?: boolean;
      networkFilter?: "api" | "all";
      clear?: boolean;
    }
  | {
      action: "network_body";
      requestId?: number;
      urlIncludes?: string;
      maxChars?: number;
      tabId?: string;
    }
  | {
      action: "eval";
      expression: string;
      frame?: string;
      tabId?: string;
    }
  | {
      action: "screenshot";
      tabId?: string;
      fullPage?: boolean;
      maxWidth?: number;
      quality?: number;
    }
  | {
      action: "tabs";
      op: "list" | "select" | "close";
      tabId?: string;
    }
  | {
      action: "request_human";
      reason: string;
      tabId?: string;
    };

export type BrowserCommand = BrowserCommandPayload & BrowserScope;

export type BrowserCommandResult =
  | BrowserSnapshotResult
  | BrowserConsoleResult
  | BrowserNetworkBodyResult
  | BrowserScreenshotResult
  | BrowserActionResult
  | { tabs: BrowserTabInfo[]; activeTabId: string | null };

export const BROWSER_VIEWPORT_WIDTHS: Record<BrowserViewportPreset, number | null> = {
  desktop: null,
  tablet: 768,
  mobile: 390,
};

export const BROWSER_VIEWPORT_PROFILES: Record<
  BrowserViewportPreset,
  BrowserViewportDeviceProfile
> = {
  desktop: {
    width: null,
    height: null,
    mobile: false,
    maxTouchPoints: 0,
    userAgent: null,
  },
  tablet: {
    width: 768,
    height: 1024,
    mobile: true,
    maxTouchPoints: 5,
    userAgent:
      "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  },
  mobile: {
    width: 390,
    height: 844,
    mobile: true,
    maxTouchPoints: 5,
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  },
};
