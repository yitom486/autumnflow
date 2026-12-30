/**
 * Electron 44 Native Browser Manager (`WebContentsView` + Chromium CDP).
 *
 * Powers BOTH:
 * 1. Embedded Workbench Browser Tab (with 1-click Popout window)
 * 2. Low-token Studio MCP `browser_*` automation via native `webContents.debugger`
 *    (Accessibility Tree + short `ref` IDs, Console/Network capture, on-demand JPEG screenshots).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { app, BrowserWindow, Menu, WebContentsView, clipboard, nativeImage, session, shell } from "electron";
import type { DownloadItem, HandlerDetails, MenuItemConstructorOptions, Session, WebContents } from "electron";
import WebSocket from "ws";
import {
  BROWSER_VIEWPORT_PROFILES,
  type BrowserActionResult,
  type BrowserAgentOpenEvent,
  type BrowserBounds,
  type BrowserCommand,
  type BrowserCommandResult,
  type BrowserConsoleEntry,
  type BrowserConsoleResult,
  type BrowserCrashInfo,
  type BrowserCustomViewport,
  type BrowserDownloadItem,
  type BrowserFindResult,
  type BrowserFrameInfo,
  type BrowserLoadError,
  type BrowserNavigateDirection,
  type BrowserNetworkBodyResult,
  type BrowserNetworkError,
  type BrowserNetworkRequest,
  type BrowserOpenOptions,
  type BrowserPendingDialog,
  type BrowserPickedElement,
  type BrowserProxyMode,
  type BrowserScope,
  type BrowserScreenshotResult,
  type BrowserShortcutAction,
  type BrowserSnapshotResult,
  type BrowserStateSnapshot,
  type BrowserTabInfo,
  type BrowserViewportPreset,
  type BrowserViewportSize,
} from "../shared/browser-types";
import { normalizeBrowserWorkspace } from "../shared/browser-scope";
import {
  buildAxSnapshot,
  validateBrowserUrl,
  type AxRefTarget,
  type CdpAxNode,
} from "../server/browser/ax-snapshot";
import { BROWSER_BRIDGE_ROUTE } from "../server/browser/relay";
import {
  matchBrowserShortcut,
  nextBrowserZoomStep,
  parseKeyChord,
} from "./browser/keyboard";
import {
  buildCancelElementPickerScript,
  buildStartElementPickerScript,
} from "./browser/picker-script";
import {
  flattenChildFrames,
  formatProxySummary,
  resolveFrameQuery,
  type CdpFrameTree,
} from "./browser/frames";

const BROWSER_PARTITION = "persist:autumnflow-browser";
const MAX_CONSOLE_ENTRIES = 200;
const MAX_NETWORK_ERRORS = 100;
const MAX_NETWORK_REQUESTS = 100;
const MAX_TRACKED_REQUESTS = 300;
const DEFAULT_MAX_BROWSER_TABS = 8;
const DEFAULT_BROWSER_TAB_IDLE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_BROWSER_SWEEP_INTERVAL_MS = 60 * 1000;
const DEFAULT_SCREENSHOT_CDP_TIMEOUT_MS = 15_000;
const REPAINT_RESTORE_DELAY_MS = 24;
const DEFAULT_POPOUT_WIDTH = 1160;
const DEFAULT_POPOUT_HEIGHT = 780;
const DEFAULT_POPUP_WIDTH = 520;
const DEFAULT_POPUP_HEIGHT = 680;
const MAX_DOWNLOAD_HISTORY = 10;
const API_RESOURCE_TYPES = new Set(["Fetch", "XHR", "Document"]);
const ALLOWED_BROWSER_PERMISSIONS = new Set([
  "clipboard-read",
  "clipboard-sanitized-write",
  "fullscreen",
  "pointerLock",
  "storage-access",
  "top-level-storage-access",
]);

/** Strip Electron / app-name identifiers from the embedded browser's default User-Agent
 *  so OAuth providers and standard web apps recognize it as a standard Chromium browser. */
export function sanitizeDesktopUserAgent(rawUa: string, appName?: string): string {
  let cleaned = rawUa
    .replace(/\s*Electron\/[^\s]+/gi, "")
    .replace(/\s+autumnflow(?:-[^\s/]*)?\/[^\s]+/gi, "");
  if (appName && appName.trim()) {
    const escaped = appName.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    cleaned = cleaned.replace(new RegExp(`\\s+${escaped}\\/[^\\s]+`, "gi"), "");
  }
  return cleaned.replace(/\s{2,}/g, " ").trim();
}

/** Build a clean comma-separated language list for Electron's `session.setUserAgent`.
 *  Electron/Chromium appends `;q=` weights automatically; passing `;q=` would double them. */
export function buildAcceptLanguages(locale?: string): string {
  const normalized = (locale || "").trim().replace(/_/g, "-");
  if (!normalized) return "zh-CN,zh,en-US,en";
  const tags: string[] = [normalized];
  const base = normalized.split("-")[0];
  if (base && base.toLowerCase() !== normalized.toLowerCase()) {
    tags.push(base);
  }
  if (!tags.some((t) => t.toLowerCase() === "en-us")) tags.push("en-US");
  if (!tags.some((t) => t.toLowerCase() === "en")) tags.push("en");
  return tags.join(",");
}

export interface ParsedPopupFeatures {
  isPopup: boolean;
  width: number;
  height: number;
}

/** Detect whether `window.open` is requesting a popup dialog (OAuth, login, verification)
 *  rather than a regular new tab, and extract clamped popup dimensions. */
export function parsePopupWindowFeatures(
  details: Pick<HandlerDetails, "url" | "disposition" | "features">,
): ParsedPopupFeatures {
  const rawUrl = (details.url || "").trim();
  const features = details.features || "";
  const isBlankPopup = rawUrl === "" || rawUrl === "about:blank";
  const hasFeatureHints =
    /\b(popup|width|height|left|top|innerwidth|innerheight|menubar|toolbar|location|status)\b/i.test(
      features,
    );
  const isPopup = isBlankPopup || details.disposition === "new-window" || hasFeatureHints;

  const parseDim = (pattern: RegExp, fallback: number, min: number, max: number): number => {
    const m = pattern.exec(features);
    if (!m) return fallback;
    const n = Number.parseInt(m[1] || "", 10);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.max(min, Math.min(n, max));
  };

  return {
    isPopup,
    width: parseDim(/\b(?:inner)?width\s*=\s*(\d+)/i, DEFAULT_POPUP_WIDTH, 360, 1200),
    height: parseDim(/\b(?:inner)?height\s*=\s*(\d+)/i, DEFAULT_POPUP_HEIGHT, 360, 920),
  };
}

interface PendingNetworkRequest {
  url: string;
  method: string;
  resourceType?: string;
  startedAt: number;
}

interface ComputedViewportLayout {
  bounds: BrowserBounds;
  fitScale: number;
  effectiveViewport: BrowserViewportSize;
}

class CdpTimeoutError extends Error {
  constructor(method: string, timeoutMs: number) {
    super(`CDP ${method} timed out after ${timeoutMs}ms`);
    this.name = "CdpTimeoutError";
  }
}

type CdpDomain = "Runtime" | "Network" | "Page" | "DOM" | "Accessibility";

function readBrowserPositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function requiredDomainsForCdpMethod(method: string): readonly CdpDomain[] {
  if (method.startsWith("DOM.")) return ["DOM"];
  if (method.startsWith("Accessibility.")) return ["Accessibility"];
  if (method.startsWith("Page.")) return ["Page"];
  if (method.startsWith("Runtime.")) return ["Runtime"];
  if (method.startsWith("Network.")) return ["Network"];
  return [];
}

interface ManagedTab {
  tabId: string;
  view: WebContentsView;
  popoutWin: BrowserWindow | null;
  /** Child popup windows opened via `window.open` (OAuth, login, verification dialogs). */
  popupWindows: Set<BrowserWindow>;
  /** Window whose contentView currently holds `view` as a docked child. */
  attachedWin: BrowserWindow | null;
  /** Last visibility state applied to the docked view (tracks hidden -> visible repaint transitions). */
  dockedVisible: boolean;
  /** Last bounds applied while docked (used to detect unchanged-bounds repaint nudges). */
  lastDockedBounds: BrowserBounds | null;
  /** Deferred Wayland/Ozone repaint timers cleared on hide/detach/destroy. */
  repaintTimer: ReturnType<typeof setTimeout> | null;
  repaintRestoreTimer: ReturnType<typeof setTimeout> | null;
  /** Number of active CDP Page.captureScreenshot calls for this tab. */
  screenshotInFlight: number;
  /** True when Chromium's RenderWidgetHostView may need a bounds nudge after CDP screenshot/hide. */
  viewportResyncNeeded: boolean;
  url: string;
  title: string;
  loading: boolean;
  viewportPreset: BrowserViewportPreset;
  deviceEmulation: boolean;
  customViewport: BrowserCustomViewport | null;
  viewportFitScale: number;
  effectiveViewport: BrowserViewportSize | null;
  defaultUserAgent: string;
  lastDesktopPopoutSize: BrowserViewportSize | null;
  zoomFactor: number;
  devtoolsOpen: boolean;
  loadError: BrowserLoadError | null;
  crashed: BrowserCrashInfo | null;
  pendingDialog: BrowserPendingDialog | null;
  dialogWaiters: Set<(dialog: BrowserPendingDialog) => void>;
  consoleEntries: BrowserConsoleEntry[];
  networkErrors: BrowserNetworkError[];
  networkRequests: BrowserNetworkRequest[];
  pendingRequests: Map<string, PendingNetworkRequest>;
  activeNetworkRequestIds: Set<string>;
  lastNetworkActivityAt: number;
  consoleSeq: number;
  networkSeq: number;
  networkRequestSeq: number;
  refMap: Record<string, AxRefTarget>;
  refFrameMap: Record<string, string>;
  debuggerAttached: boolean;
  enabledCdpDomains: Set<CdpDomain>;
  lastUsedAt: number;
  agentControlled: boolean;
  agentActionLabel: string | null;
  ownerConversationId: number | null;
  ownerCwd: string | null;
}

interface DockedPaneState {
  bounds: BrowserBounds;
  visible: boolean;
  tabId: string | null;
  ownerId: string | null;
}

function resolveUniqueDownloadPath(dir: string, rawFilename: string): string {
  const safeBase = path.basename(rawFilename || "download").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_") || "download";
  const ext = path.extname(safeBase);
  const stem = ext ? safeBase.slice(0, -ext.length) : safeBase;
  let candidate = path.join(dir, safeBase);
  let suffix = 1;
  while (fs.existsSync(candidate) && suffix < 1000) {
    candidate = path.join(dir, `${stem} (${suffix})${ext}`);
    suffix += 1;
  }
  return candidate;
}

function formatRemoteObject(arg: unknown): string {
  if (!arg || typeof arg !== "object") return String(arg ?? "");
  const obj = arg as {
    type?: string;
    value?: unknown;
    description?: string;
    unserializableValue?: string;
  };
  if (typeof obj.unserializableValue === "string") return obj.unserializableValue;
  if (obj.value !== undefined) {
    if (typeof obj.value === "string") return obj.value;
    try {
      return JSON.stringify(obj.value);
    } catch {
      return String(obj.value);
    }
  }
  if (typeof obj.description === "string") return obj.description;
  return obj.type ? `[${obj.type}]` : "";
}

function normalizeConsoleLevel(raw: unknown): BrowserConsoleEntry["level"] {
  const s = typeof raw === "string" ? raw.toLowerCase() : "";
  if (s === "error" || s === "assert") return "error";
  if (s === "warning" || s === "warn") return "warn";
  if (s === "info") return "info";
  return "log";
}

function clampString(text: string, maxLen = 600): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1)}…`;
}

export interface BrowserManagerHost {
  getHostWindow: () => BrowserWindow | null;
  broadcastState: (snapshot: BrowserStateSnapshot) => void;
  notifyAgentOpenedBrowser: (event: BrowserAgentOpenEvent) => void;
  broadcastFindResult?: (result: BrowserFindResult) => void;
  broadcastShortcut?: (action: BrowserShortcutAction) => void;
}

export interface BrowserManagerOptions {
  /** Maximum open WebContentsView tabs kept alive simultaneously (`0` disables cap). Default: 8. */
  maxTabs?: number;
  /** Auto-destroy hidden idle tabs after this many ms (`0` disables). Default: 15 min. */
  idleTabTtlMs?: number;
  /** Periodic idle tab sweep interval in ms (`0` disables timer). Default: 60s. */
  sweepIntervalMs?: number;
  /** Timeout in ms for CDP Page.captureScreenshot calls before aborting. Default: 15s. */
  screenshotTimeoutMs?: number;
  /** Clock override for tests. */
  now?: () => number;
}

export class DesktopBrowserManager {
  private readonly host: BrowserManagerHost;
  private readonly tabs = new Map<string, ManagedTab>();
  private readonly dockedPanes = new Map<BrowserWindow, DockedPaneState>();
  private readonly maxTabs: number;
  private readonly idleTabTtlMs: number;
  private readonly screenshotTimeoutMs: number;
  private readonly now: () => number;
  private sessionConfigured = false;
  private configuredDesktopUa = "";
  private proxyMode: BrowserProxyMode = "system";
  private proxySummary = "系统默认";
  private readonly downloads: BrowserDownloadItem[] = [];
  private downloadSeq = 0;
  private tabSeq = 0;
  private activeTabId: string | null = null;
  private pausedForHuman = false;
  private pauseReason: string | null = null;
  private pauseTabId: string | null = null;
  private pauseConversationId: number | null = null;
  private disposed = false;
  private idleSweepTimer: ReturnType<typeof setInterval> | null = null;

  // WebSocket bridge client to Studio MCP server
  private bridgeWs: WebSocket | null = null;
  private bridgeRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private bridgeStopped = false;

  constructor(host: BrowserManagerHost, options: BrowserManagerOptions = {}) {
    this.host = host;
    this.maxTabs =
      options.maxTabs ??
      readBrowserPositiveIntEnv(process.env.AUTUMNFLOW_MAX_BROWSER_TABS, DEFAULT_MAX_BROWSER_TABS);
    this.idleTabTtlMs =
      options.idleTabTtlMs ??
      readBrowserPositiveIntEnv(
        process.env.AUTUMNFLOW_BROWSER_TAB_IDLE_TTL_MS,
        DEFAULT_BROWSER_TAB_IDLE_TTL_MS,
      );
    this.screenshotTimeoutMs =
      options.screenshotTimeoutMs ?? DEFAULT_SCREENSHOT_CDP_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
    const sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_BROWSER_SWEEP_INTERVAL_MS;
    if (this.idleTabTtlMs > 0 && sweepIntervalMs > 0) {
      this.idleSweepTimer = setInterval(() => {
        if (!this.disposed) this.reapIdleTabs();
      }, sweepIntervalMs);
      this.idleSweepTimer.unref?.();
    }
  }

  // ── State & Broadcast ──

  getState(): BrowserStateSnapshot {
    const tabList: BrowserTabInfo[] = [];
    for (const tab of this.tabs.values()) {
      const wc = tab.view.webContents;
      const alive = !wc.isDestroyed();
      tabList.push({
        tabId: tab.tabId,
        url: tab.url,
        title: tab.title,
        loading: tab.loading,
        canGoBack: alive ? wc.navigationHistory.canGoBack() : false,
        canGoForward: alive ? wc.navigationHistory.canGoForward() : false,
        active: tab.tabId === this.activeTabId,
        poppedOut: tab.popoutWin !== null && !tab.popoutWin.isDestroyed(),
        viewportPreset: tab.viewportPreset,
        deviceEmulation: tab.deviceEmulation,
        customViewport: tab.customViewport,
        viewportFitScale: tab.viewportFitScale,
        effectiveViewport: tab.effectiveViewport,
        consoleErrorCount: tab.consoleEntries.filter((e) => e.level === "error").length,
        networkErrorCount: tab.networkErrors.length,
        agentControlled: tab.agentControlled,
        agentActionLabel: tab.agentActionLabel,
        ownerConversationId: tab.ownerConversationId,
        ownerCwd: tab.ownerCwd,
        zoomFactor: tab.zoomFactor,
        devtoolsOpen: tab.devtoolsOpen,
        loadError: tab.loadError,
        crashed: tab.crashed,
        pendingDialog: tab.pendingDialog,
      });
    }
    return {
      available: true,
      mode: "electron",
      activeTabId: this.activeTabId,
      tabs: tabList,
      downloads: [...this.downloads],
      proxy: { mode: this.proxyMode, summary: this.proxySummary },
      pausedForHuman: this.pausedForHuman,
      pauseReason: this.pauseReason,
      pauseTabId: this.pauseTabId,
      pauseConversationId: this.pauseConversationId,
    };
  }

  private emitState(): void {
    if (this.disposed) return;
    this.host.broadcastState(this.getState());
  }

  // ── Session Hygiene & Popup Window Support ──

  private ensureBrowserSessionConfigured(browserSession: Session): void {
    if (this.sessionConfigured) return;
    this.sessionConfigured = true;

    const appLike = app as
      | (typeof app & {
          name?: string;
          userAgentFallback?: string;
          getLocale?: () => string;
        })
      | undefined;
    const sessionLike = browserSession as Session & {
      getUserAgent?: () => string;
      setUserAgent?: (ua: string, acceptLanguages?: string) => void;
      setPermissionRequestHandler?: (
        handler: ((wc: WebContents, permission: string, callback: (granted: boolean) => void) => void) | null,
      ) => void;
      setPermissionCheckHandler?: (
        handler: ((wc: WebContents | null, permission: string) => boolean) | null,
      ) => void;
    };

    const rawSessionUa =
      typeof sessionLike.getUserAgent === "function"
        ? sessionLike.getUserAgent()
        : typeof appLike?.userAgentFallback === "string"
          ? appLike.userAgentFallback
          : "";
    if (rawSessionUa) {
      const cleanUa = sanitizeDesktopUserAgent(rawSessionUa, appLike?.name);
      this.configuredDesktopUa = cleanUa;
      const acceptLanguages = buildAcceptLanguages(
        typeof appLike?.getLocale === "function" ? appLike.getLocale() : undefined,
      );
      if (typeof sessionLike.setUserAgent === "function") {
        try {
          sessionLike.setUserAgent(cleanUa, acceptLanguages);
        } catch {
          // ignore session transition errors
        }
      }
      if (typeof appLike?.userAgentFallback === "string" && appLike.userAgentFallback) {
        try {
          appLike.userAgentFallback = sanitizeDesktopUserAgent(
            appLike.userAgentFallback,
            appLike.name,
          );
        } catch {
          // ignore read-only mock properties
        }
      }
    }

    if (typeof sessionLike.setPermissionRequestHandler === "function") {
      try {
        sessionLike.setPermissionRequestHandler((_wc, permission, callback) => {
          callback(ALLOWED_BROWSER_PERMISSIONS.has(permission));
        });
      } catch {
        // ignore if unsupported in mock
      }
    }

    if (typeof sessionLike.setPermissionCheckHandler === "function") {
      try {
        sessionLike.setPermissionCheckHandler((_wc, permission) =>
          ALLOWED_BROWSER_PERMISSIONS.has(permission),
        );
      } catch {
        // ignore if unsupported in mock
      }
    }

    const sessionWithEvents = browserSession as Session & {
      on?: (
        event: string,
        listener: (event: unknown, item: DownloadItem, wc: WebContents) => void,
      ) => void;
    };
    if (typeof sessionWithEvents.on === "function") {
      sessionWithEvents.on("will-download", (_event, item, dlWc) => {
        this.trackDownloadItem(item, dlWc);
      });
    }

    void this.refreshProxySummary(browserSession);
  }

  private async refreshProxySummary(browserSession: Session): Promise<void> {
    const sess = browserSession as Session & {
      resolveProxy?: (url: string) => Promise<string>;
    };
    if (typeof sess.resolveProxy !== "function") {
      this.proxySummary = formatProxySummary("", this.proxyMode);
      return;
    }
    try {
      const resolved = await sess.resolveProxy("https://example.com/");
      const next = formatProxySummary(resolved, this.proxyMode);
      if (next !== this.proxySummary) {
        this.proxySummary = next;
        this.emitState();
      }
    } catch {
      this.proxySummary = formatProxySummary("", this.proxyMode);
    }
  }

  private findTabByWebContents(wc: WebContents | undefined): ManagedTab | null {
    if (!wc) return null;
    for (const tab of this.tabs.values()) {
      if (tab.view.webContents === wc) return tab;
      for (const pop of tab.popupWindows) {
        if (!pop.isDestroyed() && pop.webContents === wc) return tab;
      }
    }
    return null;
  }

  private trackDownloadItem(item: DownloadItem, dlWc?: WebContents): void {
    const appWithPaths = app as (typeof app & { getPath?: (name: string) => string }) | undefined;
    let downloadsDir = os.tmpdir();
    try {
      if (typeof appWithPaths?.getPath === "function") {
        downloadsDir = appWithPaths.getPath("downloads") || os.tmpdir();
      }
    } catch {
      downloadsDir = os.tmpdir();
    }
    const rawFilename = typeof item.getFilename === "function" ? item.getFilename() : "download";
    const savePath = resolveUniqueDownloadPath(downloadsDir, rawFilename);
    try {
      if (typeof item.setSavePath === "function") {
        item.setSavePath(savePath);
      }
    } catch {
      // ignore if test mock or OS rejects
    }

    const ownerTab = this.findTabByWebContents(dlWc);
    const now = this.now();
    const record: BrowserDownloadItem = {
      id: `bdl-${++this.downloadSeq}`,
      tabId: ownerTab?.tabId ?? null,
      filename: path.basename(savePath),
      url: typeof item.getURL === "function" ? clampString(item.getURL(), 300) : "",
      savePath,
      totalBytes: typeof item.getTotalBytes === "function" ? item.getTotalBytes() : 0,
      receivedBytes: typeof item.getReceivedBytes === "function" ? item.getReceivedBytes() : 0,
      state: "progressing",
      startedAt: now,
      updatedAt: now,
    };
    this.downloads.unshift(record);
    if (this.downloads.length > MAX_DOWNLOAD_HISTORY) {
      this.downloads.splice(MAX_DOWNLOAD_HISTORY);
    }
    this.emitState();

    let lastBroadcastAt = now;
    if (typeof item.on === "function") {
      item.on("updated", (_e, state) => {
        record.receivedBytes =
          typeof item.getReceivedBytes === "function" ? item.getReceivedBytes() : record.receivedBytes;
        record.totalBytes =
          typeof item.getTotalBytes === "function" ? item.getTotalBytes() : record.totalBytes;
        record.state = state === "interrupted" ? "interrupted" : "progressing";
        const ts = this.now();
        record.updatedAt = ts;
        if (ts - lastBroadcastAt >= 200 || state === "interrupted") {
          lastBroadcastAt = ts;
          this.emitState();
        }
      });
      item.once("done", (_e, state) => {
        record.receivedBytes =
          typeof item.getReceivedBytes === "function" ? item.getReceivedBytes() : record.receivedBytes;
        record.totalBytes =
          typeof item.getTotalBytes === "function" ? item.getTotalBytes() : record.totalBytes;
        record.state =
          state === "completed"
            ? "completed"
            : state === "cancelled"
              ? "cancelled"
              : "interrupted";
        record.updatedAt = this.now();
        this.emitState();
      });
    }
  }

  private configureWindowOpenAndPopups(
    tab: ManagedTab,
    wc: WebContents,
    browserSession: Session,
  ): void {
    wc.setWindowOpenHandler((details) => {
      const rawUrl = (details.url || "").trim();
      const isBlank = rawUrl === "" || rawUrl === "about:blank";
      const parsed = parsePopupWindowFeatures(details);

      if (!isBlank) {
        const checked = validateBrowserUrl(rawUrl);
        if (!checked.ok) {
          return { action: "deny" };
        }
        if (!parsed.isPopup) {
          const child = this.createTab(checked.url, tab.viewportPreset, {
            conversationId: tab.ownerConversationId,
            cwd: tab.ownerCwd,
          });
          if (!this.hasForeignDockedPane(child.ownerConversationId)) {
            this.activeTabId = child.tabId;
          }
          this.syncDockedAttachment();
          void child.view.webContents.loadURL(checked.url).catch(() => {});
          this.emitState();
          return { action: "deny" };
        }
      } else if (!parsed.isPopup) {
        return { action: "deny" };
      }

      const ownerWin =
        tab.popoutWin && !tab.popoutWin.isDestroyed()
          ? tab.popoutWin
          : tab.attachedWin && !tab.attachedWin.isDestroyed()
            ? tab.attachedWin
            : this.host.getHostWindow();

      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: parsed.width,
          height: parsed.height,
          minWidth: 340,
          minHeight: 320,
          autoHideMenuBar: true,
          show: true,
          ...(ownerWin && !ownerWin.isDestroyed() ? { parent: ownerWin } : {}),
          webPreferences: {
            session: browserSession,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            spellcheck: false,
          },
        },
      };
    });

    wc.on("did-create-window", (childWin) => {
      tab.popupWindows.add(childWin);
      const childWc = childWin.webContents as WebContents & {
        setUserAgent?: (ua: string) => void;
      };
      const ua = this.targetUserAgentForTab(tab) || this.configuredDesktopUa;
      if (typeof childWc.setUserAgent === "function" && ua) {
        try {
          childWc.setUserAgent(ua);
        } catch {
          // ignore
        }
      }
      childWin.webContents.on("will-navigate", (event, navUrl) => {
        const trimmed = (navUrl || "").trim();
        if (trimmed && trimmed !== "about:blank" && !validateBrowserUrl(trimmed).ok) {
          event.preventDefault();
        }
      });
      this.configureWindowOpenAndPopups(tab, childWin.webContents, browserSession);
      childWin.on("closed", () => {
        tab.popupWindows.delete(childWin);
      });
      try {
        if (!childWin.isDestroyed()) {
          childWin.focus();
        }
      } catch {
        // ignore
      }
    });
  }

  // ── Tab Lifecycle & Layout ──

  private createTab(
    initialUrl = "about:blank",
    viewport: BrowserViewportPreset = "desktop",
    scope?: BrowserScope,
    options?: { attachDiagnostics?: boolean; deviceEmulation?: boolean },
  ): ManagedTab {
    const tabId = `btab-${++this.tabSeq}`;
    const browserSession = session.fromPartition(BROWSER_PARTITION);
    this.ensureBrowserSessionConfigured(browserSession);
    const view = new WebContentsView({
      webPreferences: {
        session: browserSession,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    const deviceEmulation = options?.deviceEmulation === true;
    // Prefer the current docked pane geometry when known so newly created tabs do not start
    // at a mismatched 1280x800 layout before BrowserPane attaches them; fall back to 1280x800
    // when running headlessly before any pane mounts.
    const initialLayout = this.resolveInitialTabLayout(viewport, null, deviceEmulation);
    view.setBounds(initialLayout.bounds);
    const wcWithUa = view.webContents as WebContents & {
      getUserAgent?: () => string;
      setUserAgent?: (ua: string) => void;
    };
    const rawTabUa =
      typeof wcWithUa.getUserAgent === "function" ? wcWithUa.getUserAgent() : "";
    const defaultUserAgent =
      this.configuredDesktopUa ||
      (rawTabUa ? sanitizeDesktopUserAgent(rawTabUa, (app as { name?: string } | undefined)?.name) : "");
    if (defaultUserAgent && rawTabUa && defaultUserAgent !== rawTabUa && typeof wcWithUa.setUserAgent === "function") {
      try {
        wcWithUa.setUserAgent(defaultUserAgent);
      } catch {
        // ignore
      }
    }

    const tab: ManagedTab = {
      tabId,
      view,
      popoutWin: null,
      popupWindows: new Set<BrowserWindow>(),
      attachedWin: null,
      dockedVisible: false,
      lastDockedBounds: null,
      repaintTimer: null,
      repaintRestoreTimer: null,
      screenshotInFlight: 0,
      viewportResyncNeeded: false,
      url: initialUrl,
      title: "新标签页",
      loading: false,
      viewportPreset: viewport,
      deviceEmulation,
      customViewport: null,
      viewportFitScale: initialLayout.fitScale,
      effectiveViewport: initialLayout.effectiveViewport,
      defaultUserAgent,
      lastDesktopPopoutSize: null,
      zoomFactor: 1,
      devtoolsOpen: false,
      loadError: null,
      crashed: null,
      pendingDialog: null,
      dialogWaiters: new Set<(dialog: BrowserPendingDialog) => void>(),
      consoleEntries: [],
      networkErrors: [],
      networkRequests: [],
      pendingRequests: new Map<string, PendingNetworkRequest>(),
      activeNetworkRequestIds: new Set<string>(),
      lastNetworkActivityAt: this.now(),
      consoleSeq: 0,
      networkSeq: 0,
      networkRequestSeq: 0,
      refMap: {},
      refFrameMap: {},
      debuggerAttached: false,
      enabledCdpDomains: new Set<CdpDomain>(),
      lastUsedAt: this.now(),
      agentControlled: false,
      agentActionLabel: null,
      ownerConversationId: scope?.conversationId ?? null,
      ownerCwd: scope?.cwd?.trim() ? scope.cwd.trim() : null,
    };

    const wc = view.webContents;
    this.configureWindowOpenAndPopups(tab, wc, browserSession);
    wc.on("before-input-event", (event, input) => {
      const matched = matchBrowserShortcut(input);
      if (!matched) return;
      event.preventDefault();
      if (matched === "focus_url" || matched === "find" || matched === "new_tab") {
        const hostWin =
          tab.attachedWin && !tab.attachedWin.isDestroyed()
            ? tab.attachedWin
            : this.host.getHostWindow();
        if (hostWin && !hostWin.isDestroyed()) {
          try {
            hostWin.webContents.focus();
          } catch {
            // ignore
          }
        }
        this.host.broadcastShortcut?.({ kind: matched, tabId: tab.tabId });
        return;
      }
      if (matched === "close_tab") {
        this.uiCloseTab(tab.tabId);
      } else if (matched === "reload") {
        void this.uiNavigate("reload", tab.tabId);
      } else if (matched === "hard_reload") {
        void this.uiNavigate("hard_reload", tab.tabId);
      } else if (matched === "back") {
        void this.uiNavigate("back", tab.tabId);
      } else if (matched === "forward") {
        void this.uiNavigate("forward", tab.tabId);
      } else if (matched === "zoom_in") {
        this.uiSetZoom(nextBrowserZoomStep(tab.zoomFactor, "in"), tab.tabId);
      } else if (matched === "zoom_out") {
        this.uiSetZoom(nextBrowserZoomStep(tab.zoomFactor, "out"), tab.tabId);
      } else if (matched === "zoom_reset") {
        this.uiSetZoom(1, tab.tabId);
      }
    });

    wc.on("did-start-loading", () => {
      tab.loading = true;
      tab.crashed = null;
      tab.pendingDialog = null;
      this.emitState();
    });
    wc.on("did-start-navigation", (_e, _url, _isInPlace, isMainFrame) => {
      if (isMainFrame) {
        tab.loadError = null;
        tab.activeNetworkRequestIds.clear();
        tab.lastNetworkActivityAt = this.now();
      }
    });
    wc.on("did-finish-load", () => {
      tab.loadError = null;
      tab.crashed = null;
      tab.url = wc.getURL() || tab.url;
      tab.title = wc.getTitle() || tab.url || "新标签页";
      if (tab.zoomFactor !== 1 || tab.viewportFitScale !== 1) {
        this.applyEffectiveZoom(tab);
      }
      if (tab.dockedVisible) {
        this.scheduleCompositorRepaint(tab, { nudge: true, delayMs: 40 });
      }
      this.emitState();
    });
    wc.on("dom-ready", () => {
      if (tab.zoomFactor !== 1 || tab.viewportFitScale !== 1) {
        this.applyEffectiveZoom(tab);
      }
    });
    wc.on("did-stop-loading", () => {
      tab.loading = false;
      tab.url = wc.getURL() || tab.url;
      tab.title = wc.getTitle() || tab.url || "新标签页";
      if (tab.popoutWin && !tab.popoutWin.isDestroyed()) {
        tab.popoutWin.setTitle(`AutumnFlow Browser — ${tab.title}`);
      }
      this.emitState();
    });
    wc.on("did-fail-load", (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return;
      tab.loading = false;
      tab.loadError = {
        code: errorCode,
        description: errorDescription || "页面加载失败",
        url: validatedURL || tab.url,
      };
      this.emitState();
    });
    wc.on("render-process-gone", (_e, details) => {
      if (details.reason === "clean-exit") return;
      tab.loading = false;
      tab.crashed = {
        reason: details.reason,
        exitCode: details.exitCode,
      };
      this.emitState();
    });
    wc.on("devtools-opened", () => {
      tab.devtoolsOpen = true;
      this.emitState();
    });
    wc.on("devtools-closed", () => {
      tab.devtoolsOpen = false;
      this.emitState();
    });
    wc.on("found-in-page", (_e, result) => {
      this.host.broadcastFindResult?.({
        tabId: tab.tabId,
        activeMatchOrdinal: result.activeMatchOrdinal,
        matches: result.matches,
        finalUpdate: result.finalUpdate,
      });
    });
    wc.on("context-menu", (_e, params) => {
      this.showContextMenu(tab, params);
    });
    wc.on("did-navigate", (_e, url) => {
      tab.url = url;
      tab.refMap = {};
      tab.refFrameMap = {};
      if (tab.zoomFactor !== 1 || tab.viewportFitScale !== 1) {
        this.applyEffectiveZoom(tab);
      }
      this.emitState();
    });
    wc.on("did-navigate-in-page", (_e, url) => {
      tab.url = url;
      tab.refMap = {};
      tab.refFrameMap = {};
      this.emitState();
    });
    wc.on("page-title-updated", (_e, title) => {
      tab.title = title || tab.url || "新标签页";
      if (tab.popoutWin && !tab.popoutWin.isDestroyed()) {
        tab.popoutWin.setTitle(`AutumnFlow Browser — ${tab.title}`);
      }
      this.emitState();
    });

    this.tabs.set(tabId, tab);
    if (!this.activeTabId) this.activeTabId = tabId;
    if (options?.attachDiagnostics) {
      // Agent-automated tabs capture runtime/network errors from first load;
      // DOM / Accessibility / Page domains still attach lazily on demand.
      this.ensureDebuggerAttached(tab, ["Runtime", "Network"]);
    }
    if (this.isMobileEmulationActive(tab)) {
      void this.applyDeviceEmulation(tab);
    }
    this.evictOverflowTabs(tabId);
    return tab;
  }

  private isTabProtected(tab: ManagedTab): boolean {
    if (tab.dockedVisible) return true;
    if (tab.popoutWin && !tab.popoutWin.isDestroyed()) return true;
    if (tab.popupWindows.size > 0) return true;
    if (tab.agentControlled || tab.loading) return true;
    if (this.pausedForHuman && this.pauseTabId === tab.tabId) return true;
    return false;
  }

  private evictOverflowTabs(protectedTabId?: string): void {
    if (this.maxTabs <= 0 || this.tabs.size <= this.maxTabs) return;
    const candidates = [...this.tabs.values()]
      .filter((tab) => tab.tabId !== protectedTabId && !this.isTabProtected(tab))
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    for (const candidate of candidates) {
      if (this.tabs.size <= this.maxTabs) break;
      this.destroyTab(candidate);
    }
  }

  /** Reclaim hidden idle WebContentsView tabs that have exceeded `idleTabTtlMs`. */
  reapIdleTabs(now = this.now()): string[] {
    if (this.idleTabTtlMs <= 0 || this.tabs.size === 0) return [];
    const evicted: string[] = [];
    for (const tab of [...this.tabs.values()]) {
      if (this.isTabProtected(tab)) continue;
      if (now - tab.lastUsedAt >= this.idleTabTtlMs) {
        this.destroyTab(tab);
        evicted.push(tab.tabId);
      }
    }
    if (evicted.length > 0) {
      this.syncDockedAttachment();
      this.emitState();
    }
    return evicted;
  }

  /** Close all browser tabs owned by a deleted conversation to release WebContentsView processes. */
  closeTabsForConversation(conversationId: number): BrowserStateSnapshot {
    let closed = 0;
    for (const tab of [...this.tabs.values()]) {
      if (tab.ownerConversationId === conversationId) {
        this.destroyTab(tab);
        closed += 1;
      }
    }
    if (closed > 0) {
      this.syncDockedAttachment();
      this.emitState();
    }
    return this.getState();
  }

  private isTabAlive(tab: ManagedTab | undefined): tab is ManagedTab {
    return Boolean(tab && !tab.view.webContents.isDestroyed());
  }

  private adoptUnownedTab(tab: ManagedTab, scope?: BrowserScope): void {
    if (scope?.conversationId != null && tab.ownerConversationId == null) {
      tab.ownerConversationId = scope.conversationId;
    }
    if (scope?.cwd?.trim() && !tab.ownerCwd) {
      tab.ownerCwd = scope.cwd.trim();
    }
  }

  private findScopedTab(scope?: BrowserScope, includeUnownedFallback = false): ManagedTab | null {
    const convId = scope?.conversationId ?? null;
    const normCwd = normalizeBrowserWorkspace(scope?.cwd);
    const aliveTabs = [...this.tabs.values()].filter((t) => this.isTabAlive(t));
    if (aliveTabs.length === 0) return null;

    if (convId != null) {
      const owned = aliveTabs.filter((t) => t.ownerConversationId === convId);
      if (owned.length > 0) {
        const activeOwned = this.activeTabId
          ? owned.find((t) => t.tabId === this.activeTabId)
          : undefined;
        return activeOwned ?? owned[owned.length - 1] ?? null;
      }
      if (includeUnownedFallback) {
        const unowned = aliveTabs.filter((t) => {
          if (t.ownerConversationId !== null) return false;
          const tabCwd = normalizeBrowserWorkspace(t.ownerCwd);
          return !tabCwd || !normCwd || tabCwd === normCwd;
        });
        if (unowned.length > 0) {
          return unowned[unowned.length - 1] ?? null;
        }
      }
      return null;
    }

    if (normCwd) {
      const unownedInWorkspace = aliveTabs.filter((t) => {
        if (t.ownerConversationId !== null) return false;
        const tabCwd = normalizeBrowserWorkspace(t.ownerCwd);
        return !tabCwd || tabCwd === normCwd;
      });
      if (unownedInWorkspace.length > 0) {
        const activeMatch = this.activeTabId
          ? unownedInWorkspace.find((t) => t.tabId === this.activeTabId)
          : undefined;
        return activeMatch ?? unownedInWorkspace[unownedInWorkspace.length - 1] ?? null;
      }
      return null;
    }

    if (this.activeTabId) {
      const active = this.tabs.get(this.activeTabId);
      if (this.isTabAlive(active)) return active;
    }
    return aliveTabs[0] ?? null;
  }

  private hasForeignDockedPane(conversationId: number | null): boolean {
    if (conversationId == null) return false;
    this.pruneDeadDockedPanes();
    for (const pane of this.dockedPanes.values()) {
      if (!pane.visible || !pane.tabId) continue;
      const tab = this.tabs.get(pane.tabId);
      if (!this.isTabAlive(tab)) continue;
      if (tab.ownerConversationId !== conversationId) return true;
    }
    return false;
  }

  private resolveTab(tabId?: string, createIfEmpty = false, scope?: BrowserScope): ManagedTab {
    if (tabId) {
      const found = this.tabs.get(tabId);
      if (this.isTabAlive(found)) {
        this.adoptUnownedTab(found, scope);
        return found;
      }
      throw new Error(`找不到浏览器标签页: ${tabId}`);
    }

    if (scope?.conversationId != null) {
      const match = this.findScopedTab(scope, true);
      if (match) {
        this.adoptUnownedTab(match, scope);
        return match;
      }
      if (createIfEmpty) {
        return this.createTab("about:blank", "desktop", scope);
      }
      throw new Error("当前会话尚未打开内置浏览器标签页，请先调用 browser_open 打开网址。");
    }

    const match = this.findScopedTab(scope, false);
    if (match) {
      if (!this.activeTabId) this.activeTabId = match.tabId;
      return match;
    }
    if (createIfEmpty) {
      return this.createTab("about:blank", "desktop", scope);
    }
    throw new Error("当前没有打开的内置浏览器标签页，请先调用 browser_open 打开网址。");
  }

  private ensureDebuggerAttached(
    tab: ManagedTab,
    domains: readonly CdpDomain[] = [],
  ): void {
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) return;
    if (!tab.debuggerAttached) {
      try {
        wc.debugger.attach("1.3");
        tab.debuggerAttached = true;
      } catch {
        return;
      }

      wc.debugger.on("detach", () => {
        tab.debuggerAttached = false;
        tab.enabledCdpDomains.clear();
        tab.activeNetworkRequestIds.clear();
      });

      wc.debugger.on("message", (_event, method, params: Record<string, unknown>) => {
        if (method === "Runtime.consoleAPICalled") {
          const args = Array.isArray(params.args) ? params.args : [];
          const text = clampString(args.map(formatRemoteObject).join(" ").trim());
          const level = normalizeConsoleLevel(params.type);
          const stack = params.stackTrace as { callFrames?: Array<{ url?: string; lineNumber?: number }> } | undefined;
          const frame = stack?.callFrames?.[0];
          this.pushConsole(tab, {
            id: ++tab.consoleSeq,
            level,
            text: text || `[${String(params.type || "log")}]`,
            url: typeof frame?.url === "string" && frame.url ? frame.url : undefined,
            line: typeof frame?.lineNumber === "number" ? frame.lineNumber + 1 : undefined,
            timestamp: Date.now(),
          });
        } else if (method === "Runtime.exceptionThrown") {
          const details = params.exceptionDetails as {
            text?: string;
            url?: string;
            lineNumber?: number;
            exception?: { description?: string };
          } | undefined;
          const text = clampString(
            details?.exception?.description || details?.text || "Uncaught exception",
          );
          this.pushConsole(tab, {
            id: ++tab.consoleSeq,
            level: "error",
            text,
            url: typeof details?.url === "string" && details.url ? details.url : undefined,
            line: typeof details?.lineNumber === "number" ? details.lineNumber + 1 : undefined,
            timestamp: Date.now(),
          });
        } else if (method === "Network.requestWillBeSent") {
          const requestId = typeof params.requestId === "string" ? params.requestId : "";
          const req = params.request as { url?: string; method?: string } | undefined;
          const resourceType = typeof params.type === "string" ? params.type : undefined;
          if (requestId && req?.url) {
            tab.pendingRequests.set(requestId, {
              url: clampString(req.url, 300),
              method: typeof req.method === "string" && req.method ? req.method.toUpperCase() : "GET",
              resourceType,
              startedAt: Date.now(),
            });
            if (!resourceType || API_RESOURCE_TYPES.has(resourceType)) {
              tab.activeNetworkRequestIds.add(requestId);
              tab.lastNetworkActivityAt = this.now();
            }
            if (tab.pendingRequests.size > MAX_TRACKED_REQUESTS) {
              const oldestKey = tab.pendingRequests.keys().next().value;
              if (oldestKey !== undefined) {
                tab.pendingRequests.delete(oldestKey);
                tab.activeNetworkRequestIds.delete(oldestKey);
              }
            }
          }
        } else if (method === "Network.responseReceived") {
          const requestId = typeof params.requestId === "string" ? params.requestId : "";
          const pending = requestId ? tab.pendingRequests.get(requestId) : undefined;
          if (requestId) tab.pendingRequests.delete(requestId);
          const resp = params.response as
            | { url?: string; status?: number; statusText?: string; mimeType?: string }
            | undefined;
          if (resp && typeof resp.status === "number") {
            const reqUrl = clampString(resp.url || pending?.url || "", 300);
            const reqMethod = pending?.method || "GET";
            const resourceType = typeof params.type === "string" ? params.type : pending?.resourceType;
            const now = Date.now();
            const durationMs = pending ? Math.max(0, now - pending.startedAt) : undefined;
            this.pushNetworkRequest(tab, {
              id: ++tab.networkRequestSeq,
              ...(requestId ? { cdpRequestId: requestId } : {}),
              url: reqUrl,
              method: reqMethod,
              status: resp.status,
              statusText: resp.statusText || undefined,
              mimeType: typeof resp.mimeType === "string" && resp.mimeType ? resp.mimeType : undefined,
              resourceType,
              durationMs,
              timestamp: now,
            });
            if (resp.status >= 400) {
              this.pushNetworkError(tab, {
                id: ++tab.networkSeq,
                url: reqUrl,
                method: reqMethod,
                status: resp.status,
                errorText: resp.statusText || `HTTP ${resp.status}`,
                resourceType,
                timestamp: now,
              });
            }
          }
        } else if (method === "Network.loadingFinished") {
          const requestId = typeof params.requestId === "string" ? params.requestId : "";
          if (requestId) {
            tab.pendingRequests.delete(requestId);
            if (tab.activeNetworkRequestIds.delete(requestId)) {
              tab.lastNetworkActivityAt = this.now();
            }
          }
        } else if (method === "Network.loadingFailed") {
          const requestId = typeof params.requestId === "string" ? params.requestId : "";
          const pending = requestId ? tab.pendingRequests.get(requestId) : undefined;
          if (requestId) {
            tab.pendingRequests.delete(requestId);
            if (tab.activeNetworkRequestIds.delete(requestId)) {
              tab.lastNetworkActivityAt = this.now();
            }
          }
          const errText = typeof params.errorText === "string" ? params.errorText : "Network error";
          if (errText === "net::ERR_ABORTED") return;
          const reqUrl = clampString(
            pending?.url || (typeof params.blockedReason === "string" ? params.blockedReason : tab.url),
            300,
          );
          const reqMethod = pending?.method || "FETCH";
          const resourceType = typeof params.type === "string" ? params.type : pending?.resourceType;
          const now = Date.now();
          const durationMs = pending ? Math.max(0, now - pending.startedAt) : undefined;
          this.pushNetworkRequest(tab, {
            id: ++tab.networkRequestSeq,
            url: reqUrl,
            method: reqMethod,
            status: null,
            errorText: errText,
            resourceType,
            durationMs,
            timestamp: now,
          });
          this.pushNetworkError(tab, {
            id: ++tab.networkSeq,
            url: reqUrl,
            method: reqMethod,
            status: null,
            errorText: errText,
            resourceType,
            timestamp: now,
          });
        } else if (method === "Page.javascriptDialogOpening") {
          const rawType = typeof params.type === "string" ? params.type : "alert";
          const dialogType: BrowserPendingDialog["type"] =
            rawType === "confirm" || rawType === "prompt" || rawType === "beforeunload"
              ? rawType
              : "alert";
          const opened: BrowserPendingDialog = {
            type: dialogType,
            message: clampString(typeof params.message === "string" ? params.message : "", 600),
            defaultPrompt:
              typeof params.defaultPrompt === "string" ? params.defaultPrompt : undefined,
            url: typeof params.url === "string" ? params.url : undefined,
            openedAt: this.now(),
          };
          tab.pendingDialog = opened;
          for (const notify of [...tab.dialogWaiters]) {
            notify(opened);
          }
          tab.dialogWaiters.clear();
          this.emitState();
        } else if (method === "Page.javascriptDialogClosed") {
          if (tab.pendingDialog !== null) {
            tab.pendingDialog = null;
            this.emitState();
          }
        }
      });

      if (this.isMobileEmulationActive(tab)) {
        void this.applyCdpDeviceEmulation(tab, true);
      }
    }

    for (const domain of domains) {
      if (tab.enabledCdpDomains.has(domain)) continue;
      tab.enabledCdpDomains.add(domain);
      void wc.debugger.sendCommand(`${domain}.enable`).catch(() => {
        tab.enabledCdpDomains.delete(domain);
      });
    }
  }

  private pushConsole(tab: ManagedTab, entry: BrowserConsoleEntry): void {
    tab.consoleEntries.push(entry);
    if (tab.consoleEntries.length > MAX_CONSOLE_ENTRIES) {
      tab.consoleEntries.splice(0, tab.consoleEntries.length - MAX_CONSOLE_ENTRIES);
    }
    if (entry.level === "error") {
      this.emitState();
    }
  }

  private pushNetworkError(tab: ManagedTab, err: BrowserNetworkError): void {
    tab.networkErrors.push(err);
    if (tab.networkErrors.length > MAX_NETWORK_ERRORS) {
      tab.networkErrors.splice(0, tab.networkErrors.length - MAX_NETWORK_ERRORS);
    }
    this.emitState();
  }

  private pushNetworkRequest(tab: ManagedTab, req: BrowserNetworkRequest): void {
    tab.networkRequests.push(req);
    if (tab.networkRequests.length > MAX_NETWORK_REQUESTS) {
      tab.networkRequests.splice(0, tab.networkRequests.length - MAX_NETWORK_REQUESTS);
    }
  }

  private pruneDeadDockedPanes(): void {
    for (const win of [...this.dockedPanes.keys()]) {
      if (win.isDestroyed()) {
        this.dockedPanes.delete(win);
      }
    }
  }

  private boundsEqual(a: BrowserBounds | null, b: BrowserBounds): boolean {
    return Boolean(
      a &&
        a.x === b.x &&
        a.y === b.y &&
        a.width === b.width &&
        a.height === b.height,
    );
  }

  private clearRepaintTimers(tab: ManagedTab): void {
    if (tab.repaintTimer) {
      clearTimeout(tab.repaintTimer);
      tab.repaintTimer = null;
    }
    if (tab.repaintRestoreTimer) {
      clearTimeout(tab.repaintRestoreTimer);
      tab.repaintRestoreTimer = null;
    }
  }

  private isTabVisiblyDisplayed(tab: ManagedTab): boolean {
    return tab.dockedVisible || (tab.popoutWin !== null && !tab.popoutWin.isDestroyed());
  }

  private resetDebugger(tab: ManagedTab): void {
    const wc = tab.view.webContents;
    tab.enabledCdpDomains.clear();
    if (!tab.debuggerAttached) return;
    tab.debuggerAttached = false;
    try {
      if (!wc.isDestroyed()) {
        wc.debugger.detach();
      }
    } catch {
      // ignore if already detached
    }
  }

  private resyncVisibleBounds(tab: ManagedTab, opts?: { delayMs?: number }): void {
    tab.viewportResyncNeeded = false;
    const wc = tab.view.webContents;
    if (wc.isDestroyed() || !this.isTabVisiblyDisplayed(tab)) return;
    const wcWithInvalidate = wc as WebContents & { invalidate?: () => void };
    wcWithInvalidate.invalidate?.();
    this.scheduleCompositorRepaint(tab, { nudge: true, delayMs: opts?.delayMs ?? 24 });
  }

  private scheduleCompositorRepaint(
    tab: ManagedTab,
    opts?: { nudge?: boolean; delayMs?: number },
  ): void {
    this.clearRepaintTimers(tab);
    const delayMs = opts?.delayMs ?? 32;
    const shouldNudge = opts?.nudge === true;
    const timer = setTimeout(() => {
      tab.repaintTimer = null;
      if (this.disposed) return;
      const wc = tab.view.webContents;
      if (wc.isDestroyed()) return;
      const wcWithInvalidate = wc as WebContents & { invalidate?: () => void };

      const popoutAlive = tab.popoutWin !== null && !tab.popoutWin.isDestroyed();
      if (popoutAlive && tab.popoutWin) {
        const [popW, popH] = tab.popoutWin.getContentSize();
        const layout = this.computeViewportLayout({
          preset: tab.viewportPreset,
          customViewport: tab.customViewport,
          deviceEmulation: tab.deviceEmulation,
          container: { x: 0, y: 0, width: popW, height: popH },
          zoomFactor: 1,
        });
        if (shouldNudge && layout.bounds.width > 40 && layout.bounds.height > 40) {
          try {
            tab.view.setBounds({ ...layout.bounds, width: layout.bounds.width - 1 });
          } catch {
            return;
          }
          const restoreTimer = setTimeout(() => {
            tab.repaintRestoreTimer = null;
            if (this.disposed || wc.isDestroyed() || !tab.popoutWin || tab.popoutWin.isDestroyed()) {
              return;
            }
            try {
              const [latestW, latestH] = tab.popoutWin.getContentSize();
              const latestLayout = this.computeViewportLayout({
                preset: tab.viewportPreset,
                customViewport: tab.customViewport,
                deviceEmulation: tab.deviceEmulation,
                container: { x: 0, y: 0, width: latestW, height: latestH },
                zoomFactor: 1,
              });
              tab.view.setBounds(latestLayout.bounds);
              this.applyEffectiveZoom(tab);
              wcWithInvalidate.invalidate?.();
            } catch {
              // ignore window transition errors
            }
          }, REPAINT_RESTORE_DELAY_MS);
          restoreTimer.unref?.();
          tab.repaintRestoreTimer = restoreTimer;
        } else {
          wcWithInvalidate.invalidate?.();
        }
        return;
      }

      if (!tab.dockedVisible || !tab.attachedWin || tab.attachedWin.isDestroyed()) return;
      const target = tab.lastDockedBounds;
      if (shouldNudge && target && target.width > 40) {
        // Asynchronous 1px nudge across separate frames prevents Linux Wayland/Ozone from
        // coalescing same-tick bounds mutations before a Viz compositor frame commits, and
        // forces Chromium's RenderWidgetHostView to resync after CDP screenshot emulation.
        try {
          tab.view.setBounds({ ...target, width: target.width - 1 });
        } catch {
          return;
        }
        const restoreTimer = setTimeout(() => {
          tab.repaintRestoreTimer = null;
          if (this.disposed || wc.isDestroyed() || !tab.dockedVisible) return;
          const latest = tab.lastDockedBounds;
          if (!latest || !this.boundsEqual(latest, target)) return;
          try {
            tab.view.setBounds(latest);
            wcWithInvalidate.invalidate?.();
          } catch {
            // ignore window transition errors
          }
        }, REPAINT_RESTORE_DELAY_MS);
        restoreTimer.unref?.();
        tab.repaintRestoreTimer = restoreTimer;
      } else {
        wcWithInvalidate.invalidate?.();
      }
    }, delayMs);
    timer.unref?.();
    tab.repaintTimer = timer;
  }

  /** Force a deferred compositor repaint on visible browser views attached to a specific window. */
  repaintWindowViews(targetWin: BrowserWindow): void {
    if (this.disposed || targetWin.isDestroyed()) return;
    for (const tab of this.tabs.values()) {
      const wc = tab.view.webContents;
      if (wc.isDestroyed()) continue;
      const isPopout = tab.popoutWin === targetWin && !tab.popoutWin.isDestroyed();
      const isDocked = tab.dockedVisible && tab.attachedWin === targetWin;
      if (isDocked || isPopout) {
        const wcWithInvalidate = wc as WebContents & { invalidate?: () => void };
        wcWithInvalidate.invalidate?.();
        this.scheduleCompositorRepaint(tab, { nudge: true, delayMs: 48 });
      }
    }
  }

  /** Force a deferred compositor repaint on all currently visible browser views (e.g. after GPU restart or system wake). */
  repaintAllViews(): void {
    for (const tab of this.tabs.values()) {
      const wc = tab.view.webContents;
      if (wc.isDestroyed()) continue;
      if (this.isTabVisiblyDisplayed(tab)) {
        const wcWithInvalidate = wc as WebContents & { invalidate?: () => void };
        wcWithInvalidate.invalidate?.();
        this.scheduleCompositorRepaint(tab, { nudge: true, delayMs: 48 });
      }
    }
  }

  private showContextMenu(tab: ManagedTab, params: Electron.ContextMenuParams): void {
    if (typeof Menu?.buildFromTemplate !== "function") return;
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) return;
    const ownerWin =
      (tab.popoutWin && !tab.popoutWin.isDestroyed() ? tab.popoutWin : null) ??
      (tab.attachedWin && !tab.attachedWin.isDestroyed() ? tab.attachedWin : null) ??
      this.host.getHostWindow();
    if (!ownerWin || ownerWin.isDestroyed()) return;

    const template: MenuItemConstructorOptions[] = [
      {
        label: "后退",
        enabled: wc.navigationHistory.canGoBack(),
        click: () => wc.navigationHistory.goBack(),
      },
      {
        label: "前进",
        enabled: wc.navigationHistory.canGoForward(),
        click: () => wc.navigationHistory.goForward(),
      },
      tab.loading
        ? { label: "停止加载", click: () => wc.stop() }
        : { label: "重新加载", click: () => wc.reload() },
    ];

    if (params.isEditable) {
      template.push(
        { type: "separator" },
        { label: "撤销", enabled: params.editFlags.canUndo, click: () => wc.undo() },
        { label: "重做", enabled: params.editFlags.canRedo, click: () => wc.redo() },
        { type: "separator" },
        { label: "剪切", enabled: params.editFlags.canCut, click: () => wc.cut() },
        { label: "复制", enabled: params.editFlags.canCopy, click: () => wc.copy() },
        { label: "粘贴", enabled: params.editFlags.canPaste, click: () => wc.paste() },
        { label: "全选", enabled: params.editFlags.canSelectAll, click: () => wc.selectAll() },
      );
    } else if (params.selectionText.trim().length > 0) {
      template.push(
        { type: "separator" },
        { label: "复制", click: () => wc.copy() },
        { label: "全选", click: () => wc.selectAll() },
      );
    }

    if (params.linkURL) {
      const checkedLink = validateBrowserUrl(params.linkURL);
      if (checkedLink.ok && checkedLink.url !== "about:blank") {
        template.push(
          { type: "separator" },
          {
            label: "在新标签页打开链接",
            click: () => {
              const child = this.createTab(checkedLink.url, tab.viewportPreset, {
                conversationId: tab.ownerConversationId,
                cwd: tab.ownerCwd,
              });
              if (!this.hasForeignDockedPane(child.ownerConversationId)) {
                this.activeTabId = child.tabId;
              }
              this.syncDockedAttachment();
              void child.view.webContents.loadURL(checkedLink.url).catch(() => {});
              this.emitState();
            },
          },
          {
            label: "复制链接地址",
            click: () => clipboard.writeText(checkedLink.url),
          },
          {
            label: "在系统浏览器中打开链接",
            click: () => void shell.openExternal(checkedLink.url),
          },
        );
      }
    }

    const pageUrl = wc.getURL() || tab.url;
    const checkedPage = validateBrowserUrl(pageUrl);
    template.push(
      { type: "separator" },
      {
        label: "复制当前网址",
        enabled: checkedPage.ok && checkedPage.url !== "about:blank",
        click: () => {
          if (checkedPage.ok) clipboard.writeText(checkedPage.url);
        },
      },
      {
        label: "在系统浏览器中打开",
        enabled: checkedPage.ok && checkedPage.url !== "about:blank",
        click: () => {
          if (checkedPage.ok) void shell.openExternal(checkedPage.url);
        },
      },
      { type: "separator" },
      {
        label: "检查元素",
        click: () => wc.inspectElement(params.x, params.y),
      },
      {
        label: tab.devtoolsOpen ? "关闭开发者工具" : "打开开发者工具",
        click: () => {
          if (wc.isDevToolsOpened()) wc.closeDevTools();
          else wc.openDevTools({ mode: "detach" });
        },
      },
    );

    Menu.buildFromTemplate(template).popup({ window: ownerWin });
  }

  private detachFromDockedWindow(tab: ManagedTab): void {
    this.clearRepaintTimers(tab);
    const win = tab.attachedWin;
    tab.attachedWin = null;
    tab.dockedVisible = false;
    tab.lastDockedBounds = null;
    if (!win || win.isDestroyed()) return;
    try {
      win.contentView.removeChildView(tab.view);
    } catch {
      // ignore if not attached
    }
  }

  private getWindowZoomFactor(win: BrowserWindow): number {
    return (
      (win as BrowserWindow & { webContents?: { getZoomFactor?: () => number } }).webContents
        ?.getZoomFactor?.() ?? 1
    );
  }

  private computeViewportLayout(opts: {
    preset: BrowserViewportPreset;
    customViewport: BrowserCustomViewport | null;
    deviceEmulation: boolean;
    container: BrowserBounds;
    zoomFactor?: number;
  }): ComputedViewportLayout {
    const scale = Number.isFinite(opts.zoomFactor) && (opts.zoomFactor ?? 0) > 0 ? opts.zoomFactor! : 1;
    const scaledX = Math.round(opts.container.x * scale);
    const scaledY = Math.round(opts.container.y * scale);
    const scaledW = Math.max(0, Math.round(opts.container.width * scale));
    const scaledH = Math.max(0, Math.round(opts.container.height * scale));

    const profile = BROWSER_VIEWPORT_PROFILES[opts.preset];
    const targetW = opts.customViewport?.width ?? profile.width;
    const targetH =
      opts.customViewport?.height ??
      (opts.deviceEmulation ? profile.height : null);

    if (!targetW) {
      return {
        bounds: { x: scaledX, y: scaledY, width: scaledW, height: scaledH },
        fitScale: 1,
        effectiveViewport: { width: scaledW, height: scaledH },
      };
    }

    if (!targetH) {
      if (scaledW >= targetW) {
        const offsetX = Math.floor((scaledW - targetW) / 2);
        return {
          bounds: { x: scaledX + offsetX, y: scaledY, width: targetW, height: scaledH },
          fitScale: 1,
          effectiveViewport: { width: targetW, height: scaledH },
        };
      }
      // Narrow docked pane (e.g. 766px pane previewing 768px tablet): fill the pane width
      // and apply native Chromium page zoom so CSS media queries still hit the exact target width.
      const fitScale = Math.max(0.25, scaledW / targetW);
      return {
        bounds: { x: scaledX, y: scaledY, width: scaledW, height: scaledH },
        fitScale,
        effectiveViewport: {
          width: targetW,
          height: Math.max(1, Math.round(scaledH / fitScale)),
        },
      };
    }

    const fitScale = Math.max(0.25, Math.min(1, scaledW / targetW, scaledH / targetH));
    const viewW = Math.max(40, Math.min(scaledW, Math.round(targetW * fitScale)));
    const viewH = Math.max(40, Math.min(scaledH, Math.round(targetH * fitScale)));
    const offsetX = Math.floor((scaledW - viewW) / 2);
    const offsetY = Math.floor((scaledH - viewH) / 2);
    return {
      bounds: { x: scaledX + offsetX, y: scaledY + offsetY, width: viewW, height: viewH },
      fitScale,
      effectiveViewport: { width: targetW, height: targetH },
    };
  }

  private resolveHeadlessLayout(
    viewport: BrowserViewportPreset,
    customViewport: BrowserCustomViewport | null,
    deviceEmulation: boolean,
  ): ComputedViewportLayout {
    const profile = BROWSER_VIEWPORT_PROFILES[viewport];
    const width = customViewport?.width ?? profile.width ?? 1280;
    const height = customViewport?.height ?? (deviceEmulation ? profile.height : null) ?? 800;
    return {
      bounds: { x: 0, y: 0, width, height },
      fitScale: 1,
      effectiveViewport: { width, height },
    };
  }

  private resolveInitialTabLayout(
    viewport: BrowserViewportPreset,
    customViewport: BrowserCustomViewport | null,
    deviceEmulation: boolean,
  ): ComputedViewportLayout {
    this.pruneDeadDockedPanes();
    const preferredWin = this.host.getHostWindow();
    const preferredPane = preferredWin ? this.dockedPanes.get(preferredWin) : undefined;
    if (
      preferredWin &&
      !preferredWin.isDestroyed() &&
      preferredPane &&
      preferredPane.bounds.width >= 40 &&
      preferredPane.bounds.height >= 40
    ) {
      return this.computeViewportLayout({
        preset: viewport,
        customViewport,
        deviceEmulation,
        container: preferredPane.bounds,
        zoomFactor: this.getWindowZoomFactor(preferredWin),
      });
    }
    for (const [hostWin, pane] of this.dockedPanes.entries()) {
      if (hostWin.isDestroyed()) continue;
      if (pane.bounds.width >= 40 && pane.bounds.height >= 40) {
        return this.computeViewportLayout({
          preset: viewport,
          customViewport,
          deviceEmulation,
          container: pane.bounds,
          zoomFactor: this.getWindowZoomFactor(hostWin),
        });
      }
    }
    return this.resolveHeadlessLayout(viewport, customViewport, deviceEmulation);
  }

  private applyEffectiveZoom(tab: ManagedTab): void {
    const wc = tab.view.webContents;
    if (wc.isDestroyed() || typeof wc.setZoomFactor !== "function") return;
    const rawZoom = tab.zoomFactor * tab.viewportFitScale;
    // Floor (not round) so narrow-pane auto-fit zoom never rounds slightly upward and causes
    // Chromium's `Math.floor(boundsWidth / zoom)` to fall 1px short of CSS breakpoints like 768px.
    const clampedZoom = Math.max(0.25, Math.min(3, Math.floor(rawZoom * 10_000) / 10_000));
    try {
      wc.setZoomFactor(clampedZoom);
    } catch {
      // ignore if view is transitioning
    }
  }

  private isMobileEmulationActive(tab: ManagedTab): boolean {
    return tab.deviceEmulation && (tab.viewportPreset !== "desktop" || tab.customViewport !== null);
  }

  private targetUserAgentForTab(tab: ManagedTab): string {
    if (!this.isMobileEmulationActive(tab)) return tab.defaultUserAgent;
    const profile =
      tab.viewportPreset === "tablet"
        ? BROWSER_VIEWPORT_PROFILES.tablet
        : BROWSER_VIEWPORT_PROFILES.mobile;
    return profile.userAgent ?? tab.defaultUserAgent;
  }

  private async applyCdpDeviceEmulation(tab: ManagedTab, enabled: boolean): Promise<void> {
    const wc = tab.view.webContents;
    if (wc.isDestroyed() || !tab.debuggerAttached) return;
    const profile =
      tab.viewportPreset === "tablet"
        ? BROWSER_VIEWPORT_PROFILES.tablet
        : BROWSER_VIEWPORT_PROFILES.mobile;
    const targetUA = this.targetUserAgentForTab(tab);
    try {
      if (enabled) {
        await wc.debugger.sendCommand("Emulation.setTouchEmulationEnabled", {
          enabled: true,
          maxTouchPoints: profile.maxTouchPoints,
        });
        await wc.debugger.sendCommand("Emulation.setEmitTouchEventsForMouse", {
          enabled: true,
          configuration: "mobile",
        });
        if (targetUA) {
          await wc.debugger.sendCommand("Emulation.setUserAgentOverride", {
            userAgent: targetUA,
          });
        }
      } else {
        await wc.debugger.sendCommand("Emulation.setEmitTouchEventsForMouse", {
          enabled: false,
        });
        await wc.debugger.sendCommand("Emulation.setTouchEmulationEnabled", {
          enabled: false,
        });
        if (tab.defaultUserAgent) {
          await wc.debugger.sendCommand("Emulation.setUserAgentOverride", {
            userAgent: tab.defaultUserAgent,
          });
        }
      }
    } catch {
      // ignore if debugger detached mid-flight or target does not support emulation domain
    }
  }

  private async applyDeviceEmulation(tab: ManagedTab): Promise<void> {
    const wc = tab.view.webContents as WebContents & { setUserAgent?: (ua: string) => void };
    if (wc.isDestroyed()) return;
    const active = this.isMobileEmulationActive(tab);
    const targetUA = this.targetUserAgentForTab(tab);
    if (typeof wc.setUserAgent === "function" && targetUA) {
      try {
        wc.setUserAgent(targetUA);
      } catch {
        // ignore if view is transitioning
      }
    }
    if (active) {
      this.ensureDebuggerAttached(tab, []);
      await this.applyCdpDeviceEmulation(tab, true);
    } else if (tab.debuggerAttached) {
      await this.applyCdpDeviceEmulation(tab, false);
    }
  }

  private applyViewportLayout(tab: ManagedTab, opts?: { forceRepaint?: boolean }): void {
    if (tab.popoutWin && !tab.popoutWin.isDestroyed()) {
      const [curW, curH] = tab.popoutWin.getContentSize();
      const profile = BROWSER_VIEWPORT_PROFILES[tab.viewportPreset];
      let nextW: number;
      let nextH: number;
      if (tab.customViewport) {
        nextW = tab.customViewport.width;
        nextH = tab.customViewport.height ?? Math.max(curH, 640);
      } else if (tab.viewportPreset !== "desktop") {
        nextW = profile.width ?? curW;
        nextH = tab.deviceEmulation && profile.height ? profile.height : Math.max(curH, 640);
      } else {
        const restore = tab.lastDesktopPopoutSize ?? {
          width: DEFAULT_POPOUT_WIDTH,
          height: DEFAULT_POPOUT_HEIGHT,
        };
        nextW = restore.width;
        nextH = restore.height;
      }
      try {
        tab.popoutWin.setContentSize(nextW, nextH);
      } catch {
        // ignore window resize errors
      }
      const [appliedW, appliedH] = tab.popoutWin.getContentSize();
      const layout = this.computeViewportLayout({
        preset: tab.viewportPreset,
        customViewport: tab.customViewport,
        deviceEmulation: tab.deviceEmulation,
        container: { x: 0, y: 0, width: appliedW, height: appliedH },
        zoomFactor: 1,
      });
      tab.viewportFitScale = layout.fitScale;
      tab.effectiveViewport = layout.effectiveViewport;
      tab.view.setVisible(true);
      tab.view.setBounds(layout.bounds);
      this.applyEffectiveZoom(tab);
      if (opts?.forceRepaint) {
        this.scheduleCompositorRepaint(tab, { nudge: true, delayMs: 24 });
      }
      return;
    }

    if (opts?.forceRepaint) {
      tab.viewportResyncNeeded = true;
    }
    this.syncDockedAttachment();

    // If this tab is currently headless / unattached, apply the resolved viewport layout
    // (preserving known docked pane dimensions when present, falling back to headless bounds)
    // so agent snapshot/screenshot sees the requested dimensions immediately.
    if (!tab.dockedVisible && (!tab.popoutWin || tab.popoutWin.isDestroyed())) {
      const layout = this.resolveInitialTabLayout(
        tab.viewportPreset,
        tab.customViewport,
        tab.deviceEmulation,
      );
      tab.viewportFitScale = layout.fitScale;
      tab.effectiveViewport = layout.effectiveViewport;
      try {
        tab.view.setBounds(layout.bounds);
      } catch {
        // ignore
      }
      this.applyEffectiveZoom(tab);
    }
  }

  syncDockedAttachment(): void {
    this.pruneDeadDockedPanes();

    // Map each currently desired docked tabId -> its hosting BrowserWindow + container bounds.
    const desiredByTab = new Map<string, { win: BrowserWindow; bounds: BrowserBounds }>();
    for (const [hostWin, pane] of this.dockedPanes.entries()) {
      const validBox = pane.visible && pane.bounds.width >= 40 && pane.bounds.height >= 40;
      if (!validBox) continue;
      // When a BrowserPane identifies itself with `ownerId`, its explicit `tabId` is
      // authoritative (null = empty state for this session, never leak another session's tab).
      const effectiveTabId = pane.ownerId !== null ? pane.tabId : (pane.tabId ?? this.activeTabId);
      if (effectiveTabId && this.tabs.has(effectiveTabId)) {
        desiredByTab.set(effectiveTabId, { win: hostWin, bounds: pane.bounds });
      }
    }

    for (const tab of this.tabs.values()) {
      if (tab.popoutWin && !tab.popoutWin.isDestroyed()) continue;
      if (tab.attachedWin && tab.attachedWin.isDestroyed()) {
        tab.attachedWin = null;
        tab.dockedVisible = false;
        tab.lastDockedBounds = null;
      }

      const desired = desiredByTab.get(tab.tabId);
      if (desired) {
        try {
          if (tab.attachedWin && tab.attachedWin !== desired.win) {
            this.detachFromDockedWindow(tab);
          }
          const justAttached = !desired.win.contentView.children.includes(tab.view);
          if (justAttached) {
            desired.win.contentView.addChildView(tab.view);
          }
          tab.attachedWin = desired.win;

          const winZoom = this.getWindowZoomFactor(desired.win);
          const layout = this.computeViewportLayout({
            preset: tab.viewportPreset,
            customViewport: tab.customViewport,
            deviceEmulation: tab.deviceEmulation,
            container: desired.bounds,
            zoomFactor: winZoom,
          });
          const targetBounds = layout.bounds;
          const prevFitScale = tab.viewportFitScale;
          const prevEffW = tab.effectiveViewport?.width;
          const prevEffH = tab.effectiveViewport?.height;
          const fitScaleChanged = Math.abs(prevFitScale - layout.fitScale) > 0.0005;
          const effectiveSizeChanged =
            prevEffW !== layout.effectiveViewport.width ||
            prevEffH !== layout.effectiveViewport.height;
          tab.viewportFitScale = layout.fitScale;
          tab.effectiveViewport = layout.effectiveViewport;

          const wasHidden = !tab.dockedVisible;
          const sameBounds = this.boundsEqual(tab.lastDockedBounds, targetBounds);
          const needsResync = tab.viewportResyncNeeded;
          if (tab.screenshotInFlight === 0) {
            tab.viewportResyncNeeded = false;
          }

          if (!sameBounds && !wasHidden && !justAttached && !needsResync) {
            this.clearRepaintTimers(tab);
          }

          tab.view.setVisible(true);
          if ((wasHidden || needsResync) && sameBounds && targetBounds.width > 40) {
            // Linux Aura/Ozone may keep a stale/blank compositor surface when re-showing a
            // previously hidden WebContentsView with identical bounds. A synchronous 1px nudge
            // + restore forces a fresh frame commit without stealing keyboard focus.
            tab.view.setBounds({ ...targetBounds, width: targetBounds.width - 1 });
            tab.view.setBounds(targetBounds);
          } else {
            tab.view.setBounds(targetBounds);
          }

          if (fitScaleChanged || ((wasHidden || justAttached || needsResync) && (tab.zoomFactor !== 1 || layout.fitScale !== 1))) {
            this.applyEffectiveZoom(tab);
          }

          tab.dockedVisible = true;
          tab.lastDockedBounds = targetBounds;

          if ((wasHidden || justAttached || needsResync) && !tab.view.webContents.isDestroyed()) {
            const wcWithInvalidate = tab.view.webContents as WebContents & {
              invalidate?: () => void;
            };
            wcWithInvalidate.invalidate?.();
            // Schedule a deferred cross-frame repaint nudge for Linux Wayland/Ozone where
            // first-attach or same-tick bounds changes can be coalesced before Viz commits.
            this.scheduleCompositorRepaint(tab, { nudge: true, delayMs: 32 });
          }

          if (fitScaleChanged || effectiveSizeChanged) {
            this.emitState();
          }
        } catch {
          // ignore window transition errors
        }
      } else {
        // Keep the WebContentsView attached to its host window with non-zero bounds while
        // hidden (`setVisible(false)`) instead of calling `removeChildView`:
        // 1. Avoids Linux Electron compositor blank-surface regressions on rapid re-attach.
        // 2. Preserves real layout geometry so background CDP snapshot/click/screenshot work.
        this.clearRepaintTimers(tab);
        try {
          tab.view.setVisible(false);
          tab.dockedVisible = false;
        } catch {
          // ignore if already destroyed
        }
      }
    }
  }

  // ── Renderer UI IPC Actions ──

  setDockedViewport(
    win: BrowserWindow | null,
    bounds: BrowserBounds | null,
    visible: boolean,
    opts?: { tabId?: string | null; ownerId?: string },
  ): void {
    const hostWin = (win && !win.isDestroyed() ? win : null) ?? this.host.getHostWindow();
    if (!hostWin || hostWin.isDestroyed()) return;

    const existing = this.dockedPanes.get(hostWin);
    // Reject stale async `visible: false` cleanup calls from a previously unmounted BrowserPane
    // after a freshly mounted pane has already claimed this window.
    if (!visible && opts?.ownerId && existing?.ownerId && opts.ownerId !== existing.ownerId) {
      return;
    }

    const nextOwnerId = opts?.ownerId ?? existing?.ownerId ?? null;
    const nextTabId = opts?.tabId !== undefined ? opts.tabId : (existing?.tabId ?? null);
    const nextBounds = bounds ?? existing?.bounds ?? { x: 0, y: 0, width: 0, height: 0 };

    this.dockedPanes.set(hostWin, {
      bounds: nextBounds,
      visible,
      tabId: nextTabId,
      ownerId: nextOwnerId,
    });
    if (visible && nextTabId && this.tabs.has(nextTabId)) {
      this.activeTabId = nextTabId;
      const active = this.tabs.get(nextTabId);
      if (active) active.lastUsedAt = this.now();
    }
    this.syncDockedAttachment();
  }

  async uiOpen(url: string, opts?: BrowserOpenOptions): Promise<BrowserStateSnapshot> {
    await this.cmdOpen(
      {
        action: "open",
        url,
        tabId: opts?.tabId,
        newTab: opts?.newTab,
        viewport: opts?.viewport,
        deviceEmulation: opts?.deviceEmulation,
        conversationId: opts?.conversationId ?? null,
        cwd: opts?.cwd ?? null,
      },
      false,
    );
    return this.getState();
  }

  async uiNavigate(direction: BrowserNavigateDirection, tabId?: string): Promise<BrowserStateSnapshot> {
    const tab = this.resolveTab(tabId, false);
    tab.lastUsedAt = this.now();
    const wc = tab.view.webContents;
    if (direction === "back" && wc.navigationHistory.canGoBack()) {
      tab.loadError = null;
      wc.navigationHistory.goBack();
    } else if (direction === "forward" && wc.navigationHistory.canGoForward()) {
      tab.loadError = null;
      wc.navigationHistory.goForward();
    } else if (direction === "stop") {
      wc.stop();
      tab.loading = false;
    } else if (direction === "reload" || direction === "hard_reload") {
      const wasCrashed = tab.crashed !== null;
      tab.loadError = null;
      tab.crashed = null;
      tab.pendingDialog = null;
      if (wasCrashed && tab.url && tab.url !== "about:blank") {
        void wc.loadURL(tab.url).catch(() => {});
      } else if (direction === "hard_reload" && typeof wc.reloadIgnoringCache === "function") {
        wc.reloadIgnoringCache();
      } else {
        wc.reload();
      }
    }
    this.emitState();
    return this.getState();
  }

  async uiCaptureScreenshot(tabId?: string): Promise<BrowserScreenshotResult> {
    const tab = this.resolveTab(tabId, false);
    tab.lastUsedAt = this.now();
    return this.cmdScreenshot(tab, {
      action: "screenshot",
      tabId: tab.tabId,
      fullPage: false,
      maxWidth: 1600,
      quality: 82,
    });
  }

  async uiPickElement(tabId?: string): Promise<BrowserPickedElement | null> {
    const tab = this.resolveTab(tabId, false);
    tab.lastUsedAt = this.now();
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) return null;
    try {
      wc.focus();
    } catch {
      // ignore focus errors
    }
    const raw = (await wc.executeJavaScript(buildStartElementPickerScript(), true)) as
      | Omit<BrowserPickedElement, "tabId" | "url">
      | null
      | undefined;
    if (!raw || typeof raw !== "object" || typeof raw.selector !== "string") return null;
    return {
      tabId: tab.tabId,
      url: wc.getURL() || tab.url,
      tag: raw.tag,
      selector: raw.selector,
      text: raw.text,
      rect: raw.rect,
      styles: raw.styles ?? {},
      attributes: raw.attributes ?? {},
    };
  }

  async uiCancelPickElement(tabId?: string): Promise<void> {
    const targetId = tabId ?? this.activeTabId;
    if (!targetId) return;
    const tab = this.tabs.get(targetId);
    if (!tab || tab.view.webContents.isDestroyed()) return;
    try {
      await tab.view.webContents.executeJavaScript(buildCancelElementPickerScript(), true);
    } catch {
      // ignore if page navigated away
    }
  }

  async uiClearSiteData(tabId?: string): Promise<BrowserStateSnapshot> {
    const tab = this.resolveTab(tabId, false);
    tab.lastUsedAt = this.now();
    const rawUrl = tab.view.webContents.getURL() || tab.url;
    const browserSession = session.fromPartition(BROWSER_PARTITION) as Session & {
      clearStorageData?: (opts: { origin?: string; storages?: string[] }) => Promise<void>;
      clearCache?: () => Promise<void>;
    };
    let origin: string | undefined;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        origin = parsed.origin;
      }
    } catch {
      // ignore invalid URL
    }
    if (origin && typeof browserSession.clearStorageData === "function") {
      await browserSession.clearStorageData({
        origin,
        storages: [
          "cookies",
          "localstorage",
          "indexdb",
          "serviceworkers",
          "cachestorage",
          "websql",
        ],
      });
    }
    if (typeof browserSession.clearCache === "function") {
      await browserSession.clearCache().catch(() => {});
    }
    tab.consoleEntries = [];
    tab.networkErrors = [];
    tab.networkRequests = [];
    tab.pendingRequests.clear();
    if (origin && !tab.view.webContents.isDestroyed()) {
      if (typeof tab.view.webContents.reloadIgnoringCache === "function") {
        tab.view.webContents.reloadIgnoringCache();
      } else {
        tab.view.webContents.reload();
      }
    }
    this.emitState();
    return this.getState();
  }

  async uiDuplicateTab(tabId?: string): Promise<BrowserStateSnapshot> {
    const source = this.resolveTab(tabId, false);
    const targetUrl = source.view.webContents.getURL() || source.url || "about:blank";
    const dup = this.createTab(
      targetUrl,
      source.viewportPreset,
      {
        conversationId: source.ownerConversationId,
        cwd: source.ownerCwd,
      },
      { deviceEmulation: source.deviceEmulation },
    );
    dup.customViewport = source.customViewport ? { ...source.customViewport } : null;
    this.activeTabId = dup.tabId;
    this.applyViewportLayout(dup);
    if (targetUrl && targetUrl !== "about:blank") {
      void dup.view.webContents.loadURL(targetUrl).catch(() => {});
    }
    this.emitState();
    return this.getState();
  }

  uiCloseOtherTabs(tabId?: string): BrowserStateSnapshot {
    const keep = this.resolveTab(tabId, false);
    const sameScope = (candidate: ManagedTab): boolean => {
      if (keep.ownerConversationId !== null) {
        return candidate.ownerConversationId === keep.ownerConversationId;
      }
      return true;
    };
    for (const tab of [...this.tabs.values()]) {
      if (tab.tabId === keep.tabId) continue;
      if (!sameScope(tab)) continue;
      this.destroyTab(tab);
    }
    this.activeTabId = keep.tabId;
    this.syncDockedAttachment();
    this.emitState();
    return this.getState();
  }

  async uiOpenDownload(id: string): Promise<void> {
    const found = this.downloads.find((d) => d.id === id);
    if (!found || !found.savePath) {
      throw new Error("未找到对应的下载记录。");
    }
    const err = await shell.openPath(found.savePath);
    if (err) {
      throw new Error(`无法打开文件: ${err}`);
    }
  }

  uiRevealDownload(id: string): void {
    const found = this.downloads.find((d) => d.id === id);
    if (!found || !found.savePath) return;
    shell.showItemInFolder(found.savePath);
  }

  uiDismissDownload(id?: string): BrowserStateSnapshot {
    if (!id) {
      this.downloads.length = 0;
    } else {
      const idx = this.downloads.findIndex((d) => d.id === id);
      if (idx >= 0) this.downloads.splice(idx, 1);
    }
    this.emitState();
    return this.getState();
  }

  async uiHandleDialog(
    accept: boolean,
    opts?: { promptText?: string; tabId?: string },
  ): Promise<BrowserStateSnapshot> {
    const tab = this.resolveTab(opts?.tabId, false);
    await this.cmdDialog(tab, {
      action: "dialog",
      accept,
      promptText: opts?.promptText,
      tabId: tab.tabId,
    });
    this.emitState();
    return this.getState();
  }

  async uiSetProxyMode(mode: BrowserProxyMode): Promise<BrowserStateSnapshot> {
    const nextMode: BrowserProxyMode = mode === "direct" ? "direct" : "system";
    this.proxyMode = nextMode;
    const browserSession = session.fromPartition(BROWSER_PARTITION) as Session & {
      setProxy?: (config: { mode: "direct" | "system" }) => Promise<void>;
    };
    this.ensureBrowserSessionConfigured(browserSession);
    if (typeof browserSession.setProxy === "function") {
      await browserSession.setProxy({ mode: nextMode });
    }
    await this.refreshProxySummary(browserSession);
    this.emitState();
    return this.getState();
  }

  async uiGetNetworkBody(
    requestId: number,
    tabId?: string,
  ): Promise<BrowserNetworkBodyResult> {
    const tab = this.resolveTab(tabId, false);
    return this.cmdNetworkBody(tab, {
      action: "network_body",
      requestId,
      maxChars: 8_000,
      tabId: tab.tabId,
    });
  }

  uiToggleDevTools(tabId?: string): BrowserStateSnapshot {
    const tab = this.resolveTab(tabId, false);
    tab.lastUsedAt = this.now();
    const wc = tab.view.webContents;
    if (wc.isDevToolsOpened()) {
      wc.closeDevTools();
      tab.devtoolsOpen = false;
    } else {
      wc.openDevTools({ mode: "detach" });
      tab.devtoolsOpen = true;
    }
    this.emitState();
    return this.getState();
  }

  uiSetZoom(zoomFactor: number, tabId?: string): BrowserStateSnapshot {
    const tab = this.resolveTab(tabId, false);
    tab.lastUsedAt = this.now();
    const safeZoom = Number.isFinite(zoomFactor)
      ? Math.round(Math.max(0.5, Math.min(2, zoomFactor)) * 100) / 100
      : 1;
    tab.zoomFactor = safeZoom;
    this.applyEffectiveZoom(tab);
    this.emitState();
    return this.getState();
  }

  async uiOpenExternal(tabId?: string): Promise<void> {
    const tab = this.resolveTab(tabId, false);
    const rawUrl = tab.view.webContents.getURL() || tab.url;
    const checked = validateBrowserUrl(rawUrl);
    if (!checked.ok || checked.url === "about:blank") {
      throw new Error("当前标签页没有可在系统浏览器打开的有效网址。");
    }
    await shell.openExternal(checked.url);
  }

  uiFindInPage(
    text: string,
    opts?: { forward?: boolean; findNext?: boolean; tabId?: string },
  ): void {
    const tab = this.resolveTab(opts?.tabId, false);
    tab.lastUsedAt = this.now();
    const wc = tab.view.webContents;
    if (!text) {
      wc.stopFindInPage("clearSelection");
      return;
    }
    wc.findInPage(text, {
      forward: opts?.forward !== false,
      findNext: opts?.findNext === true,
    });
  }

  uiStopFindInPage(tabId?: string): void {
    const tab = this.resolveTab(tabId, false);
    tab.view.webContents.stopFindInPage("clearSelection");
  }

  uiSelectTab(tabId: string): BrowserStateSnapshot {
    const tab = this.tabs.get(tabId);
    if (tab) {
      tab.lastUsedAt = this.now();
      this.activeTabId = tabId;
      this.syncDockedAttachment();
      this.emitState();
    }
    return this.getState();
  }

  uiCloseTab(tabId?: string): BrowserStateSnapshot {
    const targetId = tabId ?? this.activeTabId;
    if (!targetId) return this.getState();
    const tab = this.tabs.get(targetId);
    if (!tab) return this.getState();
    this.destroyTab(tab);
    this.syncDockedAttachment();
    this.emitState();
    return this.getState();
  }

  uiSetViewportPreset(preset: BrowserViewportPreset, tabId?: string): BrowserStateSnapshot {
    const tab = this.resolveTab(tabId, false);
    if (
      tab.popoutWin &&
      !tab.popoutWin.isDestroyed() &&
      tab.viewportPreset === "desktop" &&
      !tab.customViewport &&
      preset !== "desktop"
    ) {
      const [curW, curH] = tab.popoutWin.getContentSize();
      if (curW >= 480 && curH >= 320) {
        tab.lastDesktopPopoutSize = { width: curW, height: curH };
      }
    }
    tab.viewportPreset = preset;
    tab.customViewport = null;
    if (preset === "desktop") {
      tab.deviceEmulation = false;
    }
    this.applyViewportLayout(tab, { forceRepaint: true });
    void this.applyDeviceEmulation(tab);
    this.emitState();
    return this.getState();
  }

  uiSetDeviceEmulation(enabled: boolean, tabId?: string): BrowserStateSnapshot {
    const tab = this.resolveTab(tabId, false);
    const nextEnabled = Boolean(enabled);
    if (
      nextEnabled &&
      tab.popoutWin &&
      !tab.popoutWin.isDestroyed() &&
      tab.viewportPreset === "desktop" &&
      !tab.customViewport
    ) {
      const [curW, curH] = tab.popoutWin.getContentSize();
      if (curW >= 480 && curH >= 320) {
        tab.lastDesktopPopoutSize = { width: curW, height: curH };
      }
    }
    tab.deviceEmulation = nextEnabled;
    if (nextEnabled && tab.viewportPreset === "desktop" && !tab.customViewport) {
      tab.viewportPreset = "mobile";
    }
    this.applyViewportLayout(tab, { forceRepaint: true });
    void this.applyDeviceEmulation(tab);
    this.emitState();
    return this.getState();
  }

  uiTogglePopout(tabId?: string): BrowserStateSnapshot {
    const tab = this.resolveTab(tabId, false);
    if (tab.popoutWin && !tab.popoutWin.isDestroyed()) {
      // Dock back into main window
      const win = tab.popoutWin;
      tab.popoutWin = null;
      try {
        win.contentView.removeChildView(tab.view);
      } catch {}
      win.close();
      this.activeTabId = tab.tabId;
      this.syncDockedAttachment();
      this.emitState();
      return this.getState();
    }

    // Pop out into dedicated window
    this.detachFromDockedWindow(tab);
    const profile = BROWSER_VIEWPORT_PROFILES[tab.viewportPreset];
    const presetW = tab.customViewport?.width ?? profile.width;
    const presetH =
      tab.customViewport?.height ??
      (tab.deviceEmulation ? profile.height : null);
    const initialW = presetW ?? tab.lastDesktopPopoutSize?.width ?? DEFAULT_POPOUT_WIDTH;
    const initialH = presetH ?? tab.lastDesktopPopoutSize?.height ?? DEFAULT_POPOUT_HEIGHT;
    const pop = new BrowserWindow({
      width: initialW,
      height: initialH,
      minWidth: 380,
      minHeight: 420,
      title: `AutumnFlow Browser — ${tab.title}`,
      autoHideMenuBar: true,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    tab.popoutWin = pop;
    pop.contentView.addChildView(tab.view);
    const resizePop = () => {
      if (pop.isDestroyed()) return;
      const [w, h] = pop.getContentSize();
      if (tab.viewportPreset === "desktop" && !tab.customViewport && w >= 480 && h >= 320) {
        tab.lastDesktopPopoutSize = { width: w, height: h };
      }
      const layout = this.computeViewportLayout({
        preset: tab.viewportPreset,
        customViewport: tab.customViewport,
        deviceEmulation: tab.deviceEmulation,
        container: { x: 0, y: 0, width: w, height: h },
        zoomFactor: 1,
      });
      const prevFit = tab.viewportFitScale;
      tab.viewportFitScale = layout.fitScale;
      tab.effectiveViewport = layout.effectiveViewport;
      tab.view.setVisible(true);
      tab.view.setBounds(layout.bounds);
      if (Math.abs(prevFit - layout.fitScale) > 0.0005 || tab.zoomFactor !== 1 || layout.fitScale !== 1) {
        this.applyEffectiveZoom(tab);
      }
    };
    resizePop();
    pop.on("resize", resizePop);
    pop.on("close", () => {
      if (this.disposed) return;
      if (tab.popoutWin === pop) {
        tab.popoutWin = null;
        try {
          pop.contentView.removeChildView(tab.view);
        } catch {}
        this.activeTabId = tab.tabId;
        this.syncDockedAttachment();
        this.emitState();
      }
    });
    this.emitState();
    return this.getState();
  }

  uiResumeAfterHuman(): BrowserStateSnapshot {
    this.pausedForHuman = false;
    this.pauseReason = null;
    this.pauseTabId = null;
    this.pauseConversationId = null;
    this.emitState();
    return this.getState();
  }

  uiGetConsole(tabId?: string): BrowserConsoleResult {
    const tab = this.resolveTab(tabId, false);
    tab.lastUsedAt = this.now();
    this.ensureDebuggerAttached(tab, ["Runtime", "Network"]);
    return {
      tabId: tab.tabId,
      url: tab.url,
      consoleEntries: [...tab.consoleEntries],
      networkErrors: [...tab.networkErrors],
      networkRequests: [...tab.networkRequests],
    };
  }

  uiClearConsole(tabId?: string): BrowserStateSnapshot {
    const tab = this.resolveTab(tabId, false);
    tab.consoleEntries = [];
    tab.networkErrors = [];
    tab.networkRequests = [];
    tab.pendingRequests.clear();
    this.emitState();
    return this.getState();
  }

  private destroyTab(tab: ManagedTab): void {
    this.tabs.delete(tab.tabId);
    this.detachFromDockedWindow(tab);
    for (const pane of this.dockedPanes.values()) {
      if (pane.tabId === tab.tabId) {
        pane.tabId = null;
      }
    }
    if (this.pauseTabId === tab.tabId) {
      this.pausedForHuman = false;
      this.pauseReason = null;
      this.pauseTabId = null;
      this.pauseConversationId = null;
    }
    if (tab.popoutWin && !tab.popoutWin.isDestroyed()) {
      const pop = tab.popoutWin;
      tab.popoutWin = null;
      try {
        pop.contentView.removeChildView(tab.view);
      } catch {}
      pop.destroy();
    }
    for (const popup of [...tab.popupWindows]) {
      try {
        if (!popup.isDestroyed()) popup.destroy();
      } catch {}
    }
    tab.popupWindows.clear();
    try {
      if (tab.debuggerAttached && !tab.view.webContents.isDestroyed()) {
        tab.view.webContents.debugger.detach();
      }
    } catch {}
    try {
      if (!tab.view.webContents.isDestroyed()) {
        tab.view.webContents.close();
      }
    } catch {}
    if (this.activeTabId === tab.tabId) {
      this.activeTabId = this.tabs.keys().next().value ?? null;
    }
  }

  // ── CDP Low-Level Helpers ──

  private async sendCdp<T = Record<string, unknown>>(
    tab: ManagedTab,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T> {
    tab.lastUsedAt = this.now();
    this.ensureDebuggerAttached(tab, requiredDomainsForCdpMethod(method));
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) throw new Error("浏览器标签页已关闭");
    return (await wc.debugger.sendCommand(method, params)) as T;
  }

  private async listChildFrames(tab: ManagedTab): Promise<{
    mainFrameId: string;
    frames: BrowserFrameInfo[];
    parentById: Map<string, string>;
  }> {
    this.ensureDebuggerAttached(tab, []);
    const wc = tab.view.webContents;
    if (wc.isDestroyed() || !tab.debuggerAttached) {
      return { mainFrameId: "", frames: [], parentById: new Map() };
    }
    try {
      const res = (await wc.debugger.sendCommand("Page.getFrameTree")) as {
        frameTree?: CdpFrameTree;
      };
      return flattenChildFrames(res?.frameTree);
    } catch {
      return { mainFrameId: "", frames: [], parentById: new Map() };
    }
  }

  private async resolveFrameTarget(
    tab: ManagedTab,
    frameQuery: string,
  ): Promise<{ frame: BrowserFrameInfo; parentById: Map<string, string> }> {
    const tree = await this.listChildFrames(tab);
    const matched = resolveFrameQuery(tree.frames, frameQuery);
    if (!matched) {
      const avail =
        tree.frames.length > 0
          ? tree.frames
              .slice(0, 10)
              .map((f) => `[${f.index}] ${f.name || "(unnamed)"} (${f.url})`)
              .join(", ")
          : "(当前页面没有子 iframe)";
      throw new Error(`未找到匹配的 iframe "${frameQuery}"。可用 frame：${avail}`);
    }
    return { frame: matched, parentById: tree.parentById };
  }

  private async computeFrameOffset(
    tab: ManagedTab,
    frameId: string,
    parentById?: Map<string, string>,
  ): Promise<{ x: number; y: number }> {
    let parents = parentById;
    if (!parents) {
      const tree = await this.listChildFrames(tab);
      parents = tree.parentById;
    }
    let offsetX = 0;
    let offsetY = 0;
    let current: string | undefined = frameId;
    let guard = 0;
    while (current && parents.has(current) && guard < 8) {
      guard += 1;
      try {
        const owner = await this.sendCdp<{ backendNodeId?: number }>(tab, "DOM.getFrameOwner", {
          frameId: current,
        });
        if (typeof owner.backendNodeId === "number") {
          const box = await this.sendCdp<{ model?: { content?: number[]; border?: number[] } }>(
            tab,
            "DOM.getBoxModel",
            { backendNodeId: owner.backendNodeId },
          );
          const quad = box.model?.content ?? box.model?.border;
          if (quad && quad.length >= 2) {
            offsetX += quad[0]!;
            offsetY += quad[1]!;
          }
        }
      } catch {
        break;
      }
      current = parents.get(current);
    }
    return { x: Math.round(offsetX), y: Math.round(offsetY) };
  }

  private async evaluateInFrame<T = unknown>(
    tab: ManagedTab,
    frameId: string,
    expression: string,
    opts?: { awaitPromise?: boolean; timeout?: number },
  ): Promise<{
    result?: { value?: T; description?: string; type?: string };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  }> {
    const world = await this.sendCdp<{ executionContextId?: number }>(
      tab,
      "Page.createIsolatedWorld",
      { frameId, worldName: "autumnflow-frame" },
    );
    if (typeof world.executionContextId !== "number") {
      throw new Error(`无法在 iframe (${frameId}) 中创建执行上下文。`);
    }
    return this.sendCdp<{
      result?: { value?: T; description?: string; type?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(tab, "Runtime.evaluate", {
      contextId: world.executionContextId,
      expression,
      returnByValue: true,
      ...(opts?.awaitPromise ? { awaitPromise: true } : {}),
      ...(opts?.timeout ? { timeout: opts.timeout } : {}),
    });
  }

  private async resolveElementCenter(
    tab: ManagedTab,
    opts: { ref?: string; selector?: string; frame?: string },
  ): Promise<{ x: number; y: number; backendDOMNodeId?: number; frameId?: string }> {
    if (opts.ref) {
      const target = tab.refMap[opts.ref];
      if (!target) {
        throw new Error(`元素引用 "${opts.ref}" 已失效或不存在，请先调用 browser_snapshot 获取最新页面快照。`);
      }
      const refFrameId = opts.frame
        ? (await this.resolveFrameTarget(tab, opts.frame)).frame.frameId
        : tab.refFrameMap[opts.ref];
      await this.sendCdp(tab, "DOM.scrollIntoViewIfNeeded", {
        backendNodeId: target.backendDOMNodeId,
      }).catch(() => {});
      const box = await this.sendCdp<{ model?: { content?: number[]; border?: number[] } }>(
        tab,
        "DOM.getBoxModel",
        { backendNodeId: target.backendDOMNodeId },
      );
      const quad = box.model?.border ?? box.model?.content;
      if (!quad || quad.length < 8) {
        throw new Error(`元素 "${opts.ref}" 当前不可见或无布局框，请先滚动或重新获取 snapshot。`);
      }
      const x = Math.round((quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4);
      const y = Math.round((quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4);
      // Note: CDP DOM.getBoxModel already returns coordinates in top-level viewport space
      // even for nodes inside child iframes; do not double-add the iframe owner offset here.
      return { x, y, backendDOMNodeId: target.backendDOMNodeId, frameId: refFrameId };
    }

    if (opts.selector) {
      const expr = `(() => {
        const el = document.querySelector(${JSON.stringify(opts.selector)});
        if (!el) return null;
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: r.width, h: r.height };
      })()`;
      if (opts.frame) {
        const { frame, parentById } = await this.resolveFrameTarget(tab, opts.frame);
        const evaluated = await this.evaluateInFrame<{ x: number; y: number; w: number; h: number } | null>(
          tab,
          frame.frameId,
          expr,
        );
        const rect = evaluated.result?.value;
        if (!rect || (rect.w === 0 && rect.h === 0)) {
          throw new Error(`在 iframe "${opts.frame}" 中未找到可见元素 selector="${opts.selector}"`);
        }
        const offset = await this.computeFrameOffset(tab, frame.frameId, parentById);
        return { x: rect.x + offset.x, y: rect.y + offset.y, frameId: frame.frameId };
      }
      const evaluated = await this.sendCdp<{ result?: { value?: { x: number; y: number; w: number; h: number } | null } }>(
        tab,
        "Runtime.evaluate",
        { expression: expr, returnByValue: true },
      );
      const rect = evaluated.result?.value;
      if (!rect || (rect.w === 0 && rect.h === 0)) {
        throw new Error(`未找到可见元素 selector="${opts.selector}"`);
      }
      return { x: rect.x, y: rect.y };
    }

    throw new Error("必须提供 ref（来自 browser_snapshot）或 selector。");
  }

  private async ensureDomainEnabled(tab: ManagedTab, domain: CdpDomain): Promise<void> {
    this.ensureDebuggerAttached(tab, []);
    if (tab.enabledCdpDomains.has(domain)) return;
    const wc = tab.view.webContents;
    if (wc.isDestroyed() || !tab.debuggerAttached) return;
    tab.enabledCdpDomains.add(domain);
    try {
      await wc.debugger.sendCommand(`${domain}.enable`);
    } catch {
      tab.enabledCdpDomains.delete(domain);
    }
  }

  /**
   * Race a CDP command (e.g. click/press/eval) against `Page.javascriptDialogOpening`.
   * Chromium blocks `Input.dispatchMouseEvent` / `Runtime.evaluate` synchronously while a
   * JS alert/confirm/prompt modal is open, so resolving on the dialog event prevents deadlock.
   */
  private async raceWithDialog<T>(
    tab: ManagedTab,
    op: Promise<T>,
  ): Promise<{ kind: "result"; value: T } | { kind: "dialog"; dialog: BrowserPendingDialog }> {
    if (tab.pendingDialog) {
      void op.catch(() => {});
      return { kind: "dialog", dialog: tab.pendingDialog };
    }
    let notifyRef: ((dialog: BrowserPendingDialog) => void) | null = null;
    const dialogPromise = new Promise<{ kind: "dialog"; dialog: BrowserPendingDialog }>((resolve) => {
      notifyRef = (dialog) => resolve({ kind: "dialog", dialog });
      tab.dialogWaiters.add(notifyRef);
    });
    const opPromise = op.then((value) => ({ kind: "result" as const, value }));
    try {
      return await Promise.race([opPromise, dialogPromise]);
    } finally {
      if (notifyRef) tab.dialogWaiters.delete(notifyRef);
    }
  }

  private async dispatchClickAt(tab: ManagedTab, x: number, y: number, doubleClick = false): Promise<void> {
    await this.withFocusEmulation(tab, async () => {
      await this.sendCdp(tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      const clickCount = doubleClick ? 2 : 1;
      for (let i = 1; i <= clickCount; i++) {
        await this.sendCdp(tab, "Input.dispatchMouseEvent", {
          type: "mousePressed",
          x,
          y,
          button: "left",
          buttons: 1,
          clickCount: i,
        });
        await this.sendCdp(tab, "Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x,
          y,
          button: "left",
          buttons: 0,
          clickCount: i,
        });
      }
    });
  }

  private async withFocusEmulation<T>(tab: ManagedTab, fn: () => Promise<T>): Promise<T> {
    await this.sendCdp(tab, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
    try {
      return await fn();
    } finally {
      await this.sendCdp(tab, "Emulation.setFocusEmulationEnabled", { enabled: false }).catch(() => {});
    }
  }

  private async dispatchKey(tab: ManagedTab, rawKey: string): Promise<void> {
    const parsed = parseKeyChord(rawKey);
    if (!parsed) {
      throw new Error(`不支持的按键名或组合键: ${rawKey}`);
    }
    await this.withFocusEmulation(tab, async () => {
      if (parsed.insertOnly && parsed.text) {
        await this.sendCdp(tab, "Input.insertText", { text: parsed.text });
        return;
      }
      await this.sendCdp(tab, "Input.dispatchKeyEvent", {
        type: parsed.text ? "keyDown" : "rawKeyDown",
        key: parsed.key,
        ...(parsed.code ? { code: parsed.code } : {}),
        windowsVirtualKeyCode: parsed.windowsVirtualKeyCode,
        nativeVirtualKeyCode: parsed.windowsVirtualKeyCode,
        ...(parsed.modifiers ? { modifiers: parsed.modifiers } : {}),
        ...(parsed.text ? { text: parsed.text, unmodifiedText: parsed.text } : {}),
        ...(parsed.commands ? { commands: parsed.commands } : {}),
      });
      await this.sendCdp(tab, "Input.dispatchKeyEvent", {
        type: "keyUp",
        key: parsed.key,
        ...(parsed.code ? { code: parsed.code } : {}),
        windowsVirtualKeyCode: parsed.windowsVirtualKeyCode,
        nativeVirtualKeyCode: parsed.windowsVirtualKeyCode,
        ...(parsed.modifiers ? { modifiers: parsed.modifiers } : {}),
      });
    });
  }

  private assertNoPendingDialog(tab: ManagedTab): void {
    if (!tab.pendingDialog) return;
    const d = tab.pendingDialog;
    throw new Error(
      `当前页面存在未处理的 JS ${d.type} 弹窗（"${d.message}"），阻塞了页面操作。请先调用 browser_dialog 处理该弹窗。`,
    );
  }

  // ── Agent MCP Command Execution ──

  async executeCommand(command: BrowserCommand): Promise<BrowserCommandResult> {
    if (command.action === "tabs") {
      return this.cmdTabs(command);
    }

    if (command.action === "open") {
      return this.cmdOpen(command, true);
    }

    const scope: BrowserScope = {
      conversationId: command.conversationId ?? null,
      cwd: command.cwd ?? null,
    };
    const tab = this.resolveTab(command.tabId, false, scope);
    const labelMap: Record<BrowserCommand["action"], string> = {
      open: "正在打开页面…",
      viewport: "正在切换视口…",
      snapshot: "正在读取页面结构…",
      click: "正在点击元素…",
      hover: "正在悬停元素…",
      wait_for: "正在等待页面条件…",
      type: "正在输入内容…",
      select: "正在选择下拉选项…",
      upload: "正在上传文件…",
      press: "正在发送按键…",
      drag: "正在拖拽元素…",
      dialog: "正在处理页面弹窗…",
      scroll: "正在滚动页面…",
      navigate: "正在导航…",
      console: "正在读取控制台日志…",
      network_body: "正在读取接口响应体…",
      eval: "正在执行页面查询…",
      screenshot: "正在截取画面…",
      tabs: "正在切换标签…",
      request_human: "等待人工接管…",
    };

    tab.lastUsedAt = this.now();
    tab.agentControlled = true;
    tab.agentActionLabel = labelMap[command.action];
    this.emitState();

    try {
      if (
        command.action !== "dialog" &&
        command.action !== "console" &&
        command.action !== "network_body" &&
        command.action !== "request_human" &&
        command.action !== "viewport"
      ) {
        this.assertNoPendingDialog(tab);
      }

      switch (command.action) {
        case "viewport":
          return await this.cmdViewport(tab, command);
        case "snapshot":
          return await this.cmdSnapshot(tab, command);
        case "click":
          return await this.cmdClick(tab, command);
        case "hover":
          return await this.cmdHover(tab, command);
        case "wait_for":
          return await this.cmdWaitFor(tab, command);
        case "type":
          return await this.cmdType(tab, command);
        case "select":
          return await this.cmdSelect(tab, command);
        case "upload":
          return await this.cmdUpload(tab, command);
        case "press":
          return await this.cmdPress(tab, command);
        case "drag":
          return await this.cmdDrag(tab, command);
        case "dialog":
          return await this.cmdDialog(tab, command);
        case "scroll":
          return await this.cmdScroll(tab, command);
        case "navigate":
          return await this.cmdNavigate(tab, command);
        case "console":
          return this.cmdConsole(tab, command);
        case "network_body":
          return await this.cmdNetworkBody(tab, command);
        case "eval":
          return await this.cmdEval(tab, command);
        case "screenshot":
          return await this.cmdScreenshot(tab, command);
        case "request_human":
          return this.cmdRequestHuman(tab, command);
        default: {
          const _exhaustive: never = command;
          throw new Error(`不支持的浏览器命令: ${String((_exhaustive as { action?: unknown }).action)}`);
        }
      }
    } finally {
      tab.agentControlled = false;
      tab.agentActionLabel = null;
      this.emitState();
    }
  }

  private async cmdOpen(
    cmd: Extract<BrowserCommand, { action: "open" }>,
    fromAgent: boolean,
  ): Promise<BrowserActionResult> {
    const checked = validateBrowserUrl(cmd.url);
    if (!checked.ok) {
      throw new Error(checked.error);
    }

    const scope: BrowserScope = {
      conversationId: cmd.conversationId ?? null,
      cwd: cmd.cwd ?? null,
    };

    let tab: ManagedTab;
    const requestedEmulation = cmd.deviceEmulation;
    const effectiveInitialViewport =
      cmd.viewport ?? (requestedEmulation === true ? "mobile" : "desktop");
    if (cmd.tabId) {
      tab = this.resolveTab(cmd.tabId, false, scope);
      if (cmd.viewport) {
        tab.viewportPreset = cmd.viewport;
        tab.customViewport = null;
        if (cmd.viewport === "desktop" && requestedEmulation === undefined) {
          tab.deviceEmulation = false;
        }
      }
      if (requestedEmulation !== undefined) {
        tab.deviceEmulation = requestedEmulation;
        if (requestedEmulation && tab.viewportPreset === "desktop" && !tab.customViewport) {
          tab.viewportPreset = "mobile";
        }
      }
      if (fromAgent) this.ensureDebuggerAttached(tab, ["Runtime", "Network"]);
    } else if (cmd.newTab) {
      tab = this.createTab(checked.url, effectiveInitialViewport, scope, {
        attachDiagnostics: fromAgent,
        deviceEmulation: requestedEmulation === true,
      });
    } else {
      // Reuse only a tab owned by this same conversation (or compatible unowned tab when unscoped).
      // Never hijack a tab belonging to a different conversation or workspace.
      const existing = this.findScopedTab(scope, false);
      if (existing) {
        tab = existing;
        this.adoptUnownedTab(tab, scope);
        if (cmd.viewport) {
          tab.viewportPreset = cmd.viewport;
          tab.customViewport = null;
          if (cmd.viewport === "desktop" && requestedEmulation === undefined) {
            tab.deviceEmulation = false;
          }
        }
        if (requestedEmulation !== undefined) {
          tab.deviceEmulation = requestedEmulation;
          if (requestedEmulation && tab.viewportPreset === "desktop" && !tab.customViewport) {
            tab.viewportPreset = "mobile";
          }
        }
        if (fromAgent) this.ensureDebuggerAttached(tab, ["Runtime", "Network"]);
      } else {
        tab = this.createTab(checked.url, effectiveInitialViewport, scope, {
          attachDiagnostics: fromAgent,
          deviceEmulation: requestedEmulation === true,
        });
      }
    }
    tab.lastUsedAt = this.now();

    if (!fromAgent || this.activeTabId === null || !this.hasForeignDockedPane(tab.ownerConversationId)) {
      this.activeTabId = tab.tabId;
    }
    if (fromAgent) {
      if (this.pauseTabId === null || this.pauseTabId === tab.tabId) {
        this.pausedForHuman = false;
        this.pauseReason = null;
        this.pauseTabId = null;
        this.pauseConversationId = null;
      }
      tab.agentControlled = true;
      tab.agentActionLabel = `正在打开 ${checked.url}`;
      this.host.notifyAgentOpenedBrowser({
        tabId: tab.tabId,
        url: checked.url,
        conversationId: tab.ownerConversationId,
        cwd: tab.ownerCwd,
      });
    }
    this.applyViewportLayout(tab);
    if (requestedEmulation !== undefined || this.isMobileEmulationActive(tab)) {
      await this.applyDeviceEmulation(tab);
    }
    this.emitState();

    try {
      await this.loadUrlAndWait(tab, checked.url);
      return {
        ok: true,
        tabId: tab.tabId,
        url: tab.url,
        title: tab.title,
        detail: `已加载 ${tab.url}`,
      };
    } finally {
      if (fromAgent) {
        tab.agentControlled = false;
        tab.agentActionLabel = null;
        this.emitState();
      }
    }
  }

  private async loadUrlAndWait(tab: ManagedTab, url: string): Promise<void> {
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) throw new Error("浏览器标签页已关闭");
    tab.refMap = {};
    tab.loading = true;
    this.emitState();

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(); // Resolve on timeout with partial load instead of failing slow external sites
      }, 22_000);

      const onFinish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onFail = (_e: unknown, errorCode: number, errorDescription: string, _url: string, isMainFrame: boolean) => {
        if (!isMainFrame || errorCode === -3) return; // -3 is ERR_ABORTED (redirect/superseded)
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`页面加载失败 (${errorCode}): ${errorDescription}`));
      };
      const cleanup = () => {
        clearTimeout(timer);
        wc.removeListener("did-finish-load", onFinish);
        wc.removeListener("did-fail-load", onFail);
      };

      wc.once("did-finish-load", onFinish);
      wc.on("did-fail-load", onFail);
      wc.loadURL(url).catch((err: unknown) => {
        // Electron rejects loadURL with ERR_ABORTED on rapid redirects; ignore -3.
        const code = (err as { code?: string; errno?: number })?.errno;
        if (code === -3) return;
        if (settled) return;
        settled = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });

    tab.url = wc.getURL() || url;
    tab.title = wc.getTitle() || tab.url;
    tab.loading = false;
    this.emitState();
  }

  private async cmdViewport(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "viewport" }>,
  ): Promise<BrowserActionResult> {
    const hasCustomDims = cmd.width !== undefined || cmd.height !== undefined;
    if (!cmd.preset && !hasCustomDims && cmd.deviceEmulation === undefined) {
      throw new Error(
        "browser_viewport 至少需要提供 preset（desktop/tablet/mobile）、width/height 或 deviceEmulation 之一。",
      );
    }

    if (
      tab.popoutWin &&
      !tab.popoutWin.isDestroyed() &&
      tab.viewportPreset === "desktop" &&
      !tab.customViewport &&
      (cmd.preset === "tablet" ||
        cmd.preset === "mobile" ||
        hasCustomDims ||
        cmd.deviceEmulation === true)
    ) {
      const [curW, curH] = tab.popoutWin.getContentSize();
      if (curW >= 480 && curH >= 320) {
        tab.lastDesktopPopoutSize = { width: curW, height: curH };
      }
    }

    if (hasCustomDims) {
      const baseWidth =
        cmd.width ??
        tab.customViewport?.width ??
        BROWSER_VIEWPORT_PROFILES[cmd.preset ?? tab.viewportPreset].width ??
        tab.effectiveViewport?.width ??
        1280;
      const clampedW = Math.round(Math.max(320, Math.min(baseWidth, 1920)));
      const clampedH =
        cmd.height !== undefined
          ? Math.round(Math.max(320, Math.min(cmd.height, 1600)))
          : tab.customViewport?.height ?? null;
      if (cmd.preset) {
        tab.viewportPreset = cmd.preset;
      }
      tab.customViewport = { width: clampedW, height: clampedH };
    } else if (cmd.preset) {
      tab.viewportPreset = cmd.preset;
      tab.customViewport = null;
      if (cmd.preset === "desktop" && cmd.deviceEmulation === undefined) {
        tab.deviceEmulation = false;
      }
    }

    if (cmd.deviceEmulation !== undefined) {
      tab.deviceEmulation = cmd.deviceEmulation;
      if (cmd.deviceEmulation && tab.viewportPreset === "desktop" && !tab.customViewport) {
        tab.viewportPreset = "mobile";
      }
    }

    this.applyViewportLayout(tab, { forceRepaint: true });
    await this.applyDeviceEmulation(tab);
    tab.refMap = {};
    tab.refFrameMap = {};
    this.emitState();

    const eff = tab.effectiveViewport ?? {
      width: tab.view.getBounds().width,
      height: tab.view.getBounds().height,
    };
    const scaleSuffix =
      tab.viewportFitScale < 0.999
        ? `（按 ${Math.round(tab.viewportFitScale * 100)}% 缩放适配当前面板）`
        : "";
    const emuSuffix = this.isMobileEmulationActive(tab) ? " · 已开启移动设备模拟（Touch + UA）" : "";
    tab.url = tab.view.webContents.getURL() || tab.url;
    tab.title = tab.view.webContents.getTitle() || tab.title;
    return {
      ok: true,
      tabId: tab.tabId,
      url: tab.url,
      title: tab.title,
      detail: `已无刷新切换视口为 ${tab.viewportPreset} (${eff.width}×${eff.height})${scaleSuffix}${emuSuffix}`,
      value: {
        preset: tab.viewportPreset,
        width: eff.width,
        height: eff.height,
        fitScale: tab.viewportFitScale,
        deviceEmulation: this.isMobileEmulationActive(tab),
        customViewport: tab.customViewport,
      },
    };
  }

  private async cmdSnapshot(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "snapshot" }>,
  ): Promise<BrowserSnapshotResult> {
    let activeFrame: BrowserFrameInfo | null = null;
    let childFrames: BrowserFrameInfo[] = [];

    if (cmd.frame) {
      const resolved = await this.resolveFrameTarget(tab, cmd.frame);
      activeFrame = resolved.frame;
    }

    const res = await this.sendCdp<{ nodes?: CdpAxNode[] }>(
      tab,
      "Accessibility.getFullAXTree",
      activeFrame ? { frameId: activeFrame.frameId } : undefined,
    );
    const built = buildAxSnapshot(res.nodes ?? [], {
      interactiveOnly: cmd.interactiveOnly,
      maxNodes: cmd.maxNodes,
    });
    tab.refMap = built.refMap;
    tab.refFrameMap = {};
    if (activeFrame) {
      for (const ref of Object.keys(built.refMap)) {
        tab.refFrameMap[ref] = activeFrame.frameId;
      }
    } else {
      const tree = await this.listChildFrames(tab);
      childFrames = tree.frames;
    }

    return {
      tabId: tab.tabId,
      url: tab.view.webContents.getURL() || tab.url,
      title: tab.view.webContents.getTitle() || tab.title,
      refCount: built.refCount,
      truncated: built.truncated,
      snapshot: built.snapshot,
      consoleErrors: tab.consoleEntries.filter((e) => e.level === "error").length,
      networkErrors: tab.networkErrors.length,
      ...(childFrames.length > 0 ? { frames: childFrames } : {}),
      ...(activeFrame ? { activeFrame } : {}),
    };
  }

  private async cmdClick(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "click" }>,
  ): Promise<BrowserActionResult> {
    await this.ensureDomainEnabled(tab, "Page");
    const pos = await this.resolveElementCenter(tab, {
      ref: cmd.ref,
      selector: cmd.selector,
      frame: cmd.frame,
    });
    const outcome = await this.raceWithDialog(
      tab,
      this.dispatchClickAt(tab, pos.x, pos.y, cmd.doubleClick === true),
    );
    if (outcome.kind === "result") {
      await new Promise((r) => setTimeout(r, 180));
    }
    tab.url = tab.view.webContents.getURL() || tab.url;
    tab.title = tab.view.webContents.getTitle() || tab.title;
    const dialog = outcome.kind === "dialog" ? outcome.dialog : tab.pendingDialog;
    const dialogNote = dialog
      ? `（触发了 ${dialog.type} 弹窗: "${dialog.message}"，请调用 browser_dialog 处理）`
      : "";
    return {
      ok: true,
      tabId: tab.tabId,
      url: tab.url,
      title: tab.title,
      detail: `已点击 (${pos.x}, ${pos.y})${dialogNote}`,
      ...(dialog ? { value: { pendingDialog: dialog } } : {}),
    };
  }

  private async cmdHover(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "hover" }>,
  ): Promise<BrowserActionResult> {
    const pos = await this.resolveElementCenter(tab, {
      ref: cmd.ref,
      selector: cmd.selector,
      frame: cmd.frame,
    });
    await this.sendCdp(tab, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: pos.x,
      y: pos.y,
    });
    await new Promise((r) => setTimeout(r, 140));
    tab.url = tab.view.webContents.getURL() || tab.url;
    tab.title = tab.view.webContents.getTitle() || tab.title;
    return {
      ok: true,
      tabId: tab.tabId,
      url: tab.url,
      title: tab.title,
      detail: `已悬停 (${pos.x}, ${pos.y})`,
    };
  }

  private async cmdWaitFor(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "wait_for" }>,
  ): Promise<BrowserActionResult> {
    const text = cmd.text?.trim() || "";
    const selector = cmd.selector?.trim() || "";
    const urlIncludes = cmd.urlIncludes?.trim() || "";
    const waitForIdle = cmd.networkIdle === true;
    if (!text && !selector && !urlIncludes && !waitForIdle) {
      throw new Error(
        "browser_wait_for 必须至少提供 text、selector、urlIncludes 或 networkIdle: true 之一。",
      );
    }
    if (waitForIdle) {
      this.ensureDebuggerAttached(tab, ["Network"]);
    }
    const desiredState = cmd.state === "hidden" ? "hidden" : "visible";
    const timeoutMs = Math.max(200, Math.min(cmd.timeoutMs ?? 5_000, 15_000));
    const idleMs = Math.max(200, Math.min(cmd.idleMs ?? 500, 3_000));
    const startedAt = this.now();

    const checkDomExpr =
      text || selector
        ? `(() => {
      const sel = ${JSON.stringify(selector)};
      const needle = ${JSON.stringify(text)};
      const isVisible = (el) => {
        if (!el) return false;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      let matched = true;
      if (sel) {
        const nodes = Array.from(document.querySelectorAll(sel));
        const visibleNodes = nodes.filter(isVisible);
        if (visibleNodes.length === 0) {
          matched = false;
        } else if (needle) {
          matched = visibleNodes.some((n) => (n.textContent || "").includes(needle));
        }
      } else if (needle) {
        const bodyText = document.body ? (document.body.innerText || document.body.textContent || "") : "";
        matched = bodyText.includes(needle);
      }
      return matched;
    })()`
        : null;

    while (true) {
      let domOk = true;
      if (checkDomExpr) {
        const evalRes = await this.sendCdp<{ result?: { value?: unknown } }>(
          tab,
          "Runtime.evaluate",
          { expression: checkDomExpr, returnByValue: true },
        );
        const isPresent = evalRes.result?.value === true;
        domOk = desiredState === "visible" ? isPresent : !isPresent;
      }

      let urlOk = true;
      if (urlIncludes) {
        const currentUrl = tab.view.webContents.getURL() || tab.url;
        const hasSub = currentUrl.includes(urlIncludes);
        urlOk = desiredState === "visible" ? hasSub : !hasSub;
      }

      let idleOk = true;
      if (waitForIdle) {
        const quietElapsed = this.now() - tab.lastNetworkActivityAt;
        idleOk = tab.activeNetworkRequestIds.size === 0 && quietElapsed >= idleMs;
      }

      if (domOk && urlOk && idleOk) {
        const elapsed = Math.max(0, this.now() - startedAt);
        tab.url = tab.view.webContents.getURL() || tab.url;
        tab.title = tab.view.webContents.getTitle() || tab.title;
        const desc = [
          selector || text ? desiredState : "",
          urlIncludes ? `urlIncludes="${urlIncludes}"` : "",
          waitForIdle ? `networkIdle(${idleMs}ms)` : "",
        ]
          .filter(Boolean)
          .join(" + ");
        return {
          ok: true,
          tabId: tab.tabId,
          url: tab.url,
          title: tab.title,
          detail: `条件已满足（${desc}，耗时 ${elapsed}ms）`,
        };
      }
      if (this.now() - startedAt >= timeoutMs) {
        const targetDesc = [
          selector ? `selector="${selector}"` : "",
          text ? `text="${text}"` : "",
          urlIncludes ? `urlIncludes="${urlIncludes}"` : "",
          waitForIdle ? `networkIdle(pending=${tab.activeNetworkRequestIds.size})` : "",
        ]
          .filter(Boolean)
          .join(" 且 ");
        throw new Error(`等待超时 (${timeoutMs}ms)：${targetDesc} 未满足条件。`);
      }
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  private async cmdType(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "type" }>,
  ): Promise<BrowserActionResult> {
    let targetFrameId: string | undefined;
    if (cmd.ref || cmd.selector) {
      const pos = await this.resolveElementCenter(tab, {
        ref: cmd.ref,
        selector: cmd.selector,
        frame: cmd.frame,
      });
      targetFrameId = pos.frameId;
      await this.dispatchClickAt(tab, pos.x, pos.y, false);
      if (pos.backendDOMNodeId !== undefined) {
        await this.sendCdp(tab, "DOM.focus", { backendNodeId: pos.backendDOMNodeId }).catch(() => {});
      }
    }

    if (cmd.clear) {
      const clearExpr = `(() => {
        const el = document.activeElement;
        if (el && ("value" in el)) {
          const proto = Object.getPrototypeOf(el);
          const desc = Object.getOwnPropertyDescriptor(proto, "value");
          if (desc && desc.set) desc.set.call(el, "");
          else el.value = "";
          el.dispatchEvent(new Event("input", { bubbles: true }));
        } else if (el && el.isContentEditable) {
          el.textContent = "";
        }
      })()`;
      if (targetFrameId) {
        await this.evaluateInFrame(tab, targetFrameId, clearExpr).catch(() => {});
      } else {
        await this.sendCdp(tab, "Runtime.evaluate", { expression: clearExpr }).catch(() => {});
      }
    }

    if (cmd.text) {
      await this.withFocusEmulation(tab, () =>
        this.sendCdp(tab, "Input.insertText", { text: cmd.text }),
      );
    }
    if (cmd.submit) {
      await this.dispatchKey(tab, "Enter");
      await new Promise((r) => setTimeout(r, 200));
    }

    tab.url = tab.view.webContents.getURL() || tab.url;
    tab.title = tab.view.webContents.getTitle() || tab.title;
    return {
      ok: true,
      tabId: tab.tabId,
      url: tab.url,
      title: tab.title,
      detail: cmd.submit ? "已输入并提交" : "已输入文本",
    };
  }

  private async cmdSelect(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "select" }>,
  ): Promise<BrowserActionResult> {
    if (!cmd.ref && !cmd.selector) {
      throw new Error("browser_select 必须提供 ref（来自 browser_snapshot）或 selector。");
    }
    if (cmd.value === undefined && cmd.label === undefined && cmd.index === undefined) {
      throw new Error("browser_select 必须提供 value、label 或 index 之一。");
    }

    interface SelectOutcome {
      ok: boolean;
      error?: string;
      value?: string;
      label?: string;
      index?: number;
    }

    const selectFnSource = `function(criteria) {
      const el = this;
      if (!el || String(el.tagName || "").toUpperCase() !== "SELECT") {
        return { ok: false, error: "目标元素不是原生 <select> 下拉框（若是自定义下拉菜单，请使用 browser_click 展开后再点选项）。" };
      }
      if (el.disabled) {
        return { ok: false, error: "目标 <select> 元素处于禁用状态（disabled）。" };
      }
      const options = Array.from(el.options || []);
      if (options.length === 0) {
        return { ok: false, error: "目标 <select> 没有任何可选项。" };
      }
      let matchedIndex = -1;
      if (typeof criteria.index === "number" && Number.isInteger(criteria.index)) {
        if (criteria.index >= 0 && criteria.index < options.length) {
          matchedIndex = criteria.index;
        }
      } else if (typeof criteria.value === "string") {
        matchedIndex = options.findIndex((o) => o.value === criteria.value);
      } else if (typeof criteria.label === "string") {
        const needle = criteria.label.trim();
        matchedIndex = options.findIndex((o) => (o.textContent || o.label || "").trim() === needle);
        if (matchedIndex === -1) {
          const lower = needle.toLowerCase();
          matchedIndex = options.findIndex(
            (o) => (o.textContent || o.label || "").trim().toLowerCase() === lower,
          );
        }
      }
      if (matchedIndex === -1) {
        const preview = options
          .slice(0, 15)
          .map((o, i) => "[" + i + "] " + JSON.stringify((o.textContent || "").trim()) + " (value=" + JSON.stringify(o.value) + ")")
          .join(", ");
        return { ok: false, error: "未找到匹配的选项。可用选项：" + preview };
      }
      const chosen = options[matchedIndex];
      if (chosen.disabled) {
        return { ok: false, error: "目标选项处于禁用状态（disabled）。" };
      }
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      el.focus();
      const proto = Object.getPrototypeOf(el);
      const desc = Object.getOwnPropertyDescriptor(proto, "value");
      el.selectedIndex = matchedIndex;
      if (desc && desc.set) {
        desc.set.call(el, chosen.value);
      } else {
        el.value = chosen.value;
      }
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return {
        ok: true,
        value: chosen.value,
        label: (chosen.textContent || chosen.label || "").trim(),
        index: matchedIndex,
      };
    }`;

    const criteria = {
      ...(cmd.value !== undefined ? { value: cmd.value } : {}),
      ...(cmd.label !== undefined ? { label: cmd.label } : {}),
      ...(cmd.index !== undefined ? { index: cmd.index } : {}),
    };

    let outcome: SelectOutcome | undefined;
    if (cmd.ref) {
      const target = tab.refMap[cmd.ref];
      if (!target) {
        throw new Error(`元素引用 "${cmd.ref}" 已失效或不存在，请先调用 browser_snapshot 获取最新页面快照。`);
      }
      const resolved = await this.sendCdp<{ object?: { objectId?: string } }>(
        tab,
        "DOM.resolveNode",
        { backendNodeId: target.backendDOMNodeId },
      );
      const objectId = resolved.object?.objectId;
      if (!objectId) {
        throw new Error(`无法解析元素引用 "${cmd.ref}" 对应的 DOM 节点，请重新获取 browser_snapshot。`);
      }
      const callRes = await this.sendCdp<{ result?: { value?: SelectOutcome } }>(
        tab,
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration: selectFnSource,
          arguments: [{ value: criteria }],
          returnByValue: true,
        },
      );
      outcome = callRes.result?.value;
    } else if (cmd.selector) {
      const expr = `(() => {
        const el = document.querySelector(${JSON.stringify(cmd.selector)});
        if (!el) return { ok: false, error: ${JSON.stringify(`未找到元素 selector="${cmd.selector}"`)} };
        return (${selectFnSource}).call(el, ${JSON.stringify(criteria)});
      })()`;
      if (cmd.frame) {
        const { frame } = await this.resolveFrameTarget(tab, cmd.frame);
        const evalRes = await this.evaluateInFrame<SelectOutcome>(tab, frame.frameId, expr);
        outcome = evalRes.result?.value;
      } else {
        const evalRes = await this.sendCdp<{ result?: { value?: SelectOutcome } }>(
          tab,
          "Runtime.evaluate",
          {
            expression: expr,
            returnByValue: true,
          },
        );
        outcome = evalRes.result?.value;
      }
    }

    if (!outcome?.ok) {
      throw new Error(outcome?.error || "选择下拉选项失败。");
    }

    await new Promise((r) => setTimeout(r, 120));
    tab.url = tab.view.webContents.getURL() || tab.url;
    tab.title = tab.view.webContents.getTitle() || tab.title;
    return {
      ok: true,
      tabId: tab.tabId,
      url: tab.url,
      title: tab.title,
      detail: `已选择选项 [${outcome.index}] "${outcome.label}" (value=${JSON.stringify(outcome.value)})`,
      value: {
        value: outcome.value,
        label: outcome.label,
        index: outcome.index,
      },
    };
  }

  private async cmdUpload(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "upload" }>,
  ): Promise<BrowserActionResult> {
    if (!cmd.ref && !cmd.selector) {
      throw new Error("browser_upload 必须提供 ref（来自 browser_snapshot）或 selector。");
    }
    if (!Array.isArray(cmd.paths) || cmd.paths.length === 0) {
      throw new Error("browser_upload 的 paths 必须包含至少一个本地文件路径。");
    }

    const baseDir = cmd.cwd?.trim() || tab.ownerCwd || "";
    const resolvedPaths: string[] = [];
    for (const raw of cmd.paths) {
      const trimmed = typeof raw === "string" ? raw.trim() : "";
      if (!trimmed) {
        throw new Error("browser_upload 包含空文件路径。");
      }
      const absPath = path.isAbsolute(trimmed)
        ? trimmed
        : baseDir
          ? path.resolve(baseDir, trimmed)
          : "";
      if (!absPath) {
        throw new Error(`相对路径 "${trimmed}" 无法解析：请提供绝对路径或在工作区会话内调用。`);
      }
      if (!fs.existsSync(absPath)) {
        throw new Error(`待上传文件不存在: ${absPath}`);
      }
      const stat = fs.statSync(absPath);
      if (!stat.isFile()) {
        throw new Error(`待上传路径不是普通文件: ${absPath}`);
      }
      resolvedPaths.push(absPath);
    }

    let backendNodeId: number;
    if (cmd.ref) {
      const target = tab.refMap[cmd.ref];
      if (!target) {
        throw new Error(`元素引用 "${cmd.ref}" 已失效或不存在，请先调用 browser_snapshot 获取最新页面快照。`);
      }
      backendNodeId = target.backendDOMNodeId;
    } else {
      const doc = await this.sendCdp<{ root?: { nodeId?: number } }>(tab, "DOM.getDocument", {
        depth: 1,
      });
      const rootNodeId = doc.root?.nodeId;
      if (typeof rootNodeId !== "number") {
        throw new Error("无法获取页面文档根节点。");
      }
      const queried = await this.sendCdp<{ nodeId?: number }>(tab, "DOM.querySelector", {
        nodeId: rootNodeId,
        selector: cmd.selector!,
      });
      if (!queried.nodeId) {
        throw new Error(`未找到文件上传控件 selector="${cmd.selector}"`);
      }
      const described = await this.sendCdp<{
        node?: { backendNodeId?: number; nodeName?: string; attributes?: string[] };
      }>(tab, "DOM.describeNode", { nodeId: queried.nodeId });
      if (typeof described.node?.backendNodeId !== "number") {
        throw new Error(`无法解析文件上传控件 selector="${cmd.selector}"`);
      }
      backendNodeId = described.node.backendNodeId;
    }

    const nodeInfo = await this.sendCdp<{
      node?: { nodeName?: string; attributes?: string[] };
    }>(tab, "DOM.describeNode", { backendNodeId });
    const nodeName = String(nodeInfo.node?.nodeName || "").toUpperCase();
    const attrs = Array.isArray(nodeInfo.node?.attributes) ? nodeInfo.node.attributes : [];
    let inputType = "";
    let hasMultiple = false;
    for (let i = 0; i + 1 < attrs.length; i += 2) {
      const key = String(attrs[i] || "").toLowerCase();
      const val = String(attrs[i + 1] || "").toLowerCase();
      if (key === "type") inputType = val;
      if (key === "multiple") hasMultiple = true;
    }
    if (nodeName !== "INPUT" || inputType !== "file") {
      throw new Error(
        `目标元素不是 <input type="file"> 文件上传控件（实际为 <${nodeName.toLowerCase() || "unknown"}${inputType ? ` type="${inputType}"` : ""}>）。`,
      );
    }
    if (resolvedPaths.length > 1 && !hasMultiple) {
      throw new Error("目标 <input type=\"file\"> 未声明 multiple 属性，仅支持上传单个文件。");
    }

    await this.sendCdp(tab, "DOM.setFileInputFiles", {
      files: resolvedPaths,
      backendNodeId,
    });
    await new Promise((r) => setTimeout(r, 150));

    tab.url = tab.view.webContents.getURL() || tab.url;
    tab.title = tab.view.webContents.getTitle() || tab.title;
    const names = resolvedPaths.map((p) => path.basename(p));
    return {
      ok: true,
      tabId: tab.tabId,
      url: tab.url,
      title: tab.title,
      detail: `已设置 ${names.length} 个上传文件：${names.join(", ")}`,
      value: {
        files: names,
        count: names.length,
      },
    };
  }

  private async cmdPress(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "press" }>,
  ): Promise<BrowserActionResult> {
    await this.ensureDomainEnabled(tab, "Page");
    const outcome = await this.raceWithDialog(tab, this.dispatchKey(tab, cmd.key));
    if (outcome.kind === "result") {
      await new Promise((r) => setTimeout(r, 120));
    }
    const dialog = outcome.kind === "dialog" ? outcome.dialog : tab.pendingDialog;
    const dialogNote = dialog
      ? `（触发了 ${dialog.type} 弹窗: "${dialog.message}"，请调用 browser_dialog 处理）`
      : "";
    return {
      ok: true,
      tabId: tab.tabId,
      url: tab.view.webContents.getURL() || tab.url,
      title: tab.view.webContents.getTitle() || tab.title,
      detail: `已发送按键 ${cmd.key}${dialogNote}`,
      ...(dialog ? { value: { pendingDialog: dialog } } : {}),
    };
  }

  private async cmdDrag(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "drag" }>,
  ): Promise<BrowserActionResult> {
    if (!cmd.fromRef && !cmd.fromSelector) {
      throw new Error("browser_drag 必须提供起点 fromRef 或 fromSelector。");
    }
    if (!cmd.toRef && !cmd.toSelector) {
      throw new Error("browser_drag 必须提供终点 toRef 或 toSelector。");
    }
    this.ensureDebuggerAttached(tab, ["Page"]);
    const from = await this.resolveElementCenter(tab, {
      ref: cmd.fromRef,
      selector: cmd.fromSelector,
    });
    const to = await this.resolveElementCenter(tab, {
      ref: cmd.toRef,
      selector: cmd.toSelector,
    });
    const steps = Math.max(2, Math.min(cmd.steps ?? 10, 30));

    await this.sendCdp(tab, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: from.x,
      y: from.y,
    });
    await this.sendCdp(tab, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: from.x,
      y: from.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    for (let i = 1; i <= steps; i++) {
      const ratio = i / steps;
      const nx = Math.round(from.x + (to.x - from.x) * ratio);
      const ny = Math.round(from.y + (to.y - from.y) * ratio);
      await this.sendCdp(tab, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: nx,
        y: ny,
        button: "left",
        buttons: 1,
      });
      await new Promise((r) => setTimeout(r, 14));
    }
    await this.sendCdp(tab, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: to.x,
      y: to.y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
    await new Promise((r) => setTimeout(r, 150));

    tab.url = tab.view.webContents.getURL() || tab.url;
    tab.title = tab.view.webContents.getTitle() || tab.title;
    return {
      ok: true,
      tabId: tab.tabId,
      url: tab.url,
      title: tab.title,
      detail: `已从 (${from.x}, ${from.y}) 拖拽至 (${to.x}, ${to.y})`,
      value: { from: { x: from.x, y: from.y }, to: { x: to.x, y: to.y } },
    };
  }

  private async cmdDialog(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "dialog" }>,
  ): Promise<BrowserActionResult> {
    const prevDialog = tab.pendingDialog;
    await this.sendCdp(tab, "Page.handleJavaScriptDialog", {
      accept: cmd.accept,
      ...(cmd.promptText !== undefined ? { promptText: cmd.promptText } : {}),
    });
    tab.pendingDialog = null;
    await new Promise((r) => setTimeout(r, 100));
    tab.url = tab.view.webContents.getURL() || tab.url;
    tab.title = tab.view.webContents.getTitle() || tab.title;
    const actionText = cmd.accept ? "确定" : "取消";
    const msgPart = prevDialog ? `（${prevDialog.type}: "${prevDialog.message}"）` : "";
    return {
      ok: true,
      tabId: tab.tabId,
      url: tab.url,
      title: tab.title,
      detail: `已${actionText}页面弹窗${msgPart}`,
      value: {
        accepted: cmd.accept,
        ...(prevDialog ? { dialog: prevDialog } : {}),
      },
    };
  }

  private async cmdScroll(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "scroll" }>,
  ): Promise<BrowserActionResult> {
    const amount = Math.max(80, Math.min(cmd.amount ?? 560, 2400));
    let x = 200;
    let y = 200;
    if (cmd.ref) {
      const pos = await this.resolveElementCenter(tab, { ref: cmd.ref });
      x = pos.x;
      y = pos.y;
    } else {
      const b = tab.view.getBounds();
      if (b.width > 0 && b.height > 0) {
        x = Math.floor(b.width / 2);
        y = Math.floor(b.height / 2);
      }
    }
    const deltaX = cmd.direction === "right" ? amount : cmd.direction === "left" ? -amount : 0;
    const deltaY = cmd.direction === "down" ? amount : cmd.direction === "up" ? -amount : 0;
    await this.sendCdp(tab, "Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x,
      y,
      deltaX,
      deltaY,
    });
    await new Promise((r) => setTimeout(r, 180));
    return {
      ok: true,
      tabId: tab.tabId,
      url: tab.view.webContents.getURL() || tab.url,
      title: tab.view.webContents.getTitle() || tab.title,
      detail: `已向 ${cmd.direction} 滚动 ${amount}px`,
    };
  }

  private async cmdNavigate(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "navigate" }>,
  ): Promise<BrowserActionResult> {
    const wc = tab.view.webContents;
    if (cmd.direction === "back") {
      if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    } else if (cmd.direction === "forward") {
      if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    } else if (cmd.direction === "hard_reload" && typeof wc.reloadIgnoringCache === "function") {
      wc.reloadIgnoringCache();
    } else {
      wc.reload();
    }
    await new Promise((r) => setTimeout(r, 400));
    tab.url = wc.getURL() || tab.url;
    tab.title = wc.getTitle() || tab.title;
    return {
      ok: true,
      tabId: tab.tabId,
      url: tab.url,
      title: tab.title,
      detail: `导航动作 ${cmd.direction} 已执行`,
    };
  }

  private cmdConsole(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "console" }>,
  ): BrowserConsoleResult {
    this.ensureDebuggerAttached(tab, ["Runtime", "Network"]);
    const limit = Math.max(1, Math.min(cmd.limit ?? 50, 200));
    const filtered = tab.consoleEntries.filter((entry) => {
      if (cmd.level === "error") return entry.level === "error";
      if (cmd.level === "warn") return entry.level === "error" || entry.level === "warn";
      return true;
    });
    const consoleEntries = filtered.slice(-limit);
    const networkErrors = cmd.includeNetworkErrors === false ? [] : tab.networkErrors.slice(-limit);
    let networkRequests: BrowserNetworkRequest[] | undefined;
    if (cmd.includeNetworkRequests) {
      const reqFilter = cmd.networkFilter ?? "api";
      const matched =
        reqFilter === "all"
          ? tab.networkRequests
          : tab.networkRequests.filter(
              (r) => !r.resourceType || API_RESOURCE_TYPES.has(r.resourceType) || r.status === null || r.status >= 400,
            );
      networkRequests = matched.slice(-limit);
    }
    if (cmd.clear) {
      tab.consoleEntries = [];
      tab.networkErrors = [];
      tab.networkRequests = [];
      tab.pendingRequests.clear();
      this.emitState();
    }
    return {
      tabId: tab.tabId,
      url: tab.view.webContents.getURL() || tab.url,
      consoleEntries,
      networkErrors,
      ...(networkRequests !== undefined ? { networkRequests } : {}),
    };
  }

  private async cmdNetworkBody(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "network_body" }>,
  ): Promise<BrowserNetworkBodyResult> {
    this.ensureDebuggerAttached(tab, ["Network"]);
    const maxChars = Math.max(256, Math.min(cmd.maxChars ?? 4_000, 16_000));
    const urlNeedle = cmd.urlIncludes?.trim() || "";

    let entry: BrowserNetworkRequest | undefined;
    if (typeof cmd.requestId === "number") {
      entry = tab.networkRequests.find((r) => r.id === cmd.requestId);
    } else if (urlNeedle) {
      for (let i = tab.networkRequests.length - 1; i >= 0; i--) {
        const candidate = tab.networkRequests[i]!;
        if (candidate.url.includes(urlNeedle)) {
          entry = candidate;
          break;
        }
      }
    } else {
      for (let i = tab.networkRequests.length - 1; i >= 0; i--) {
        const candidate = tab.networkRequests[i]!;
        if (candidate.cdpRequestId && (!candidate.resourceType || API_RESOURCE_TYPES.has(candidate.resourceType))) {
          entry = candidate;
          break;
        }
      }
    }

    if (!entry) {
      throw new Error(
        typeof cmd.requestId === "number"
          ? `未找到编号为 #${cmd.requestId} 的网络请求记录（请先调用 browser_console({ includeNetworkRequests: true }) 查看请求编号）。`
          : urlNeedle
            ? `未找到 URL 包含 "${urlNeedle}" 的网络请求记录。`
            : "当前标签页没有已捕获的 API 网络请求记录。",
      );
    }
    if (!entry.cdpRequestId) {
      throw new Error(`请求 #${entry.id} (${entry.url}) 未能完成响应，没有可读取的响应体。`);
    }

    const res = await this.sendCdp<{ body?: string; base64Encoded?: boolean }>(
      tab,
      "Network.getResponseBody",
      { requestId: entry.cdpRequestId },
    );
    const rawBody = typeof res.body === "string" ? res.body : "";
    const base64Encoded = res.base64Encoded === true;
    const mime = (entry.mimeType || "").toLowerCase();
    const isTextLike =
      !mime ||
      mime.includes("json") ||
      mime.includes("text") ||
      mime.includes("xml") ||
      mime.includes("javascript") ||
      mime.includes("svg") ||
      mime.includes("html") ||
      mime.includes("x-www-form-urlencoded");

    let textBody: string;
    let truncated = false;
    if (base64Encoded) {
      const buf = Buffer.from(rawBody, "base64");
      if (isTextLike) {
        const decoded = buf.toString("utf-8");
        truncated = decoded.length > maxChars;
        textBody = truncated ? `${decoded.slice(0, maxChars)}\n…(truncated, ${decoded.length} chars total)` : decoded;
      } else {
        textBody = `[binary response: ${entry.mimeType || "application/octet-stream"}, ${buf.length} bytes]`;
      }
    } else {
      truncated = rawBody.length > maxChars;
      textBody = truncated ? `${rawBody.slice(0, maxChars)}\n…(truncated, ${rawBody.length} chars total)` : rawBody;
    }

    return {
      tabId: tab.tabId,
      requestId: entry.id,
      method: entry.method,
      url: entry.url,
      status: entry.status,
      mimeType: entry.mimeType,
      truncated,
      base64Encoded,
      body: textBody,
    };
  }

  private async cmdEval(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "eval" }>,
  ): Promise<BrowserActionResult> {
    let res: {
      result?: { value?: unknown; description?: string; type?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (cmd.frame) {
      const { frame } = await this.resolveFrameTarget(tab, cmd.frame);
      res = await this.evaluateInFrame(tab, frame.frameId, cmd.expression, {
        awaitPromise: true,
        timeout: 10_000,
      });
    } else {
      res = await this.sendCdp<{
        result?: { value?: unknown; description?: string; type?: string };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>(tab, "Runtime.evaluate", {
        expression: cmd.expression,
        awaitPromise: true,
        returnByValue: true,
        timeout: 10_000,
      });
    }
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description || res.exceptionDetails.text || "脚本执行异常",
      );
    }
    const rawValue = res.result?.value !== undefined ? res.result.value : res.result?.description ?? null;
    const serialized = typeof rawValue === "string" ? clampString(rawValue, 8_000) : rawValue;
    return {
      ok: true,
      tabId: tab.tabId,
      url: tab.view.webContents.getURL() || tab.url,
      title: tab.view.webContents.getTitle() || tab.title,
      value: serialized,
    };
  }

  private async sendCdpWithTimeout<T = Record<string, unknown>>(
    tab: ManagedTab,
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
  ): Promise<T> {
    if (timeoutMs <= 0) {
      return this.sendCdp<T>(tab, method, params);
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        this.sendCdp<T>(tab, method, params),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            timer = null;
            reject(new CdpTimeoutError(method, timeoutMs));
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private encodeScreenshotImage(
    tab: ManagedTab,
    initialImg: Electron.NativeImage,
    maxWidth: number,
    quality: number,
    preEncodedJpeg?: Buffer<ArrayBufferLike>,
  ): BrowserScreenshotResult {
    let img = initialImg;
    let size = img.getSize();
    let finalBuf: Buffer<ArrayBufferLike>;
    if (size.width > maxWidth) {
      img = img.resize({ width: maxWidth, quality: "good" });
      size = img.getSize();
      finalBuf = img.toJPEG(quality);
    } else if (preEncodedJpeg) {
      finalBuf = preEncodedJpeg;
    } else {
      finalBuf = img.toJPEG(quality);
    }
    return {
      tabId: tab.tabId,
      url: tab.view.webContents.getURL() || tab.url,
      title: tab.view.webContents.getTitle() || tab.title,
      mimeType: "image/jpeg",
      width: size.width,
      height: size.height,
      base64: finalBuf.toString("base64"),
    };
  }

  private async cmdScreenshot(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "screenshot" }>,
  ): Promise<BrowserScreenshotResult> {
    const quality = Math.max(35, Math.min(cmd.quality ?? 68, 92));
    const maxWidth = Math.max(480, Math.min(cmd.maxWidth ?? 1280, 1920));
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) throw new Error("浏览器标签页已关闭");

    // For visible viewport-only screenshots, prefer Electron's native `capturePage()` over CDP
    // `Page.captureScreenshot` so Chromium never enters DevTools emulation/capture paths that can
    // desync renderer viewport dimensions or scrolling on Wayland/Linux.
    if (
      !cmd.fullPage &&
      this.isTabVisiblyDisplayed(tab) &&
      typeof wc.capturePage === "function"
    ) {
      try {
        const capturedImg = await wc.capturePage();
        if (capturedImg && typeof capturedImg.isEmpty === "function" && !capturedImg.isEmpty()) {
          return this.encodeScreenshotImage(tab, capturedImg, maxWidth, quality);
        }
      } catch {
        // Fall through to CDP Page.captureScreenshot when native surface capture is unavailable
      }
    }

    const fullPage = cmd.fullPage === true;
    const wasVisibleAtStart = this.isTabVisiblyDisplayed(tab);
    tab.screenshotInFlight += 1;
    if (fullPage || !wasVisibleAtStart) {
      tab.viewportResyncNeeded = true;
    }

    let cdpTimedOut = false;
    try {
      const captured = await this.sendCdpWithTimeout<{ data?: string }>(
        tab,
        "Page.captureScreenshot",
        {
          format: "jpeg",
          quality,
          ...(fullPage ? { captureBeyondViewport: true } : {}),
        },
        this.screenshotTimeoutMs,
      );
      if (!captured.data) {
        throw new Error("页面截图失败：未返回图像数据");
      }
      const rawBuf = Buffer.from(captured.data, "base64");
      const img = nativeImage.createFromBuffer(rawBuf);
      return this.encodeScreenshotImage(tab, img, maxWidth, quality, rawBuf);
    } catch (err) {
      if (err instanceof CdpTimeoutError) {
        cdpTimedOut = true;
        // Detaching the CDP debugger aborts any pending Chromium PageHandler::CaptureScreenshot
        // callback so its ScreenshotCaptured cleanup cannot later overwrite RenderWidgetHostView
        // back to a stale pre-attach size (e.g. 1280x800) when the user views this tab.
        this.resetDebugger(tab);
        throw new Error(
          this.isTabVisiblyDisplayed(tab)
            ? `页面截图超时 (${this.screenshotTimeoutMs}ms)，请重试。`
            : "页面截图超时：当前标签页处于后台隐藏状态，无法完成渲染帧采集。请切换到该标签页后再试，或改用 browser_snapshot 读取页面结构。",
        );
      }
      throw err;
    } finally {
      tab.screenshotInFlight = Math.max(0, tab.screenshotInFlight - 1);
      if (cdpTimedOut || fullPage || !wasVisibleAtStart || !this.isTabVisiblyDisplayed(tab)) {
        tab.viewportResyncNeeded = true;
      }
      if (tab.screenshotInFlight === 0 && !wc.isDestroyed() && this.isTabVisiblyDisplayed(tab)) {
        this.resyncVisibleBounds(tab, { delayMs: 24 });
      }
    }
  }

  private cmdTabs(cmd: Extract<BrowserCommand, { action: "tabs" }>): {
    tabs: BrowserTabInfo[];
    activeTabId: string | null;
  } {
    const scope: BrowserScope = {
      conversationId: cmd.conversationId ?? null,
      cwd: cmd.cwd ?? null,
    };

    if (cmd.op === "select" && cmd.tabId) {
      const target = this.tabs.get(cmd.tabId);
      if (!target) {
        throw new Error(`找不到浏览器标签页: ${cmd.tabId}`);
      }
      if (
        scope.conversationId != null &&
        target.ownerConversationId != null &&
        target.ownerConversationId !== scope.conversationId
      ) {
        throw new Error(`标签页 ${cmd.tabId} 属于其他会话，无法在当前会话中切换。`);
      }
      if (!this.hasForeignDockedPane(target.ownerConversationId)) {
        this.activeTabId = target.tabId;
        this.syncDockedAttachment();
        this.emitState();
      }
    } else if (cmd.op === "close") {
      if (cmd.tabId) {
        const target = this.tabs.get(cmd.tabId);
        if (
          target &&
          scope.conversationId != null &&
          target.ownerConversationId != null &&
          target.ownerConversationId !== scope.conversationId
        ) {
          throw new Error(`标签页 ${cmd.tabId} 属于其他会话，无法在当前会话中关闭。`);
        }
        this.uiCloseTab(cmd.tabId);
      } else if (scope.conversationId != null) {
        const owned = this.findScopedTab(scope, false);
        if (owned) this.uiCloseTab(owned.tabId);
      } else {
        this.uiCloseTab();
      }
    }

    const st = this.getState();
    if (scope.conversationId != null) {
      const scopedTabs = st.tabs.filter((t) => t.ownerConversationId === scope.conversationId);
      const scopedActiveId =
        scopedTabs.find((t) => t.tabId === st.activeTabId)?.tabId ??
        scopedTabs[scopedTabs.length - 1]?.tabId ??
        null;
      return { tabs: scopedTabs, activeTabId: scopedActiveId };
    }
    return { tabs: st.tabs, activeTabId: st.activeTabId };
  }

  private cmdRequestHuman(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "request_human" }>,
  ): BrowserActionResult {
    // Detach any active CDP debugger while handing control to the user so interactive login,
    // 2FA, or human-verification flows run without an attached DevTools session; subsequent
    // agent commands lazily re-attach on demand.
    this.resetDebugger(tab);
    if (!this.hasForeignDockedPane(tab.ownerConversationId)) {
      this.activeTabId = tab.tabId;
    }
    this.pausedForHuman = true;
    this.pauseReason = cmd.reason.trim() || "请直接在内置浏览器中完成登录或验证操作。";
    this.pauseTabId = tab.tabId;
    this.pauseConversationId = tab.ownerConversationId;
    this.host.notifyAgentOpenedBrowser({
      tabId: tab.tabId,
      url: tab.url,
      conversationId: tab.ownerConversationId,
      cwd: tab.ownerCwd,
      humanRequired: true,
      pauseReason: this.pauseReason,
    });
    this.syncDockedAttachment();
    this.emitState();
    return {
      ok: true,
      tabId: tab.tabId,
      url: tab.url,
      title: tab.title,
      detail: `已暂停自动化并提示用户在工作台浏览器中接管：${this.pauseReason}`,
    };
  }

  // ── Loopback WebSocket Bridge to Studio MCP ──

  startBridge(opts: { mcpPort: number; token: string }): void {
    this.bridgeStopped = false;
    const url = `ws://127.0.0.1:${opts.mcpPort}${BROWSER_BRIDGE_ROUTE}`;

    const connect = () => {
      if (this.bridgeStopped || this.disposed) return;
      try {
        const ws = new WebSocket(url, {
          headers: { Authorization: `Bearer ${opts.token}` },
          handshakeTimeout: 3_000,
          maxPayload: 12 * 1024 * 1024,
        });
        this.bridgeWs = ws;

        ws.on("message", async (raw) => {
          let key = "";
          try {
            const msg = JSON.parse(raw.toString()) as { key?: unknown; command?: BrowserCommand };
            if (typeof msg.key !== "string" || !msg.command || typeof msg.command.action !== "string") {
              return;
            }
            key = msg.key;
            const result = await this.executeCommand(msg.command);
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ key, ok: true, result }));
            }
          } catch (err) {
            if (key && ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  key,
                  ok: false,
                  error: err instanceof Error ? err.message : String(err),
                }),
              );
            }
          }
        });

        const scheduleReconnect = () => {
          if (this.bridgeWs === ws) this.bridgeWs = null;
          if (this.bridgeStopped || this.disposed) return;
          if (this.bridgeRetryTimer) clearTimeout(this.bridgeRetryTimer);
          this.bridgeRetryTimer = setTimeout(connect, 2_000);
        };

        ws.on("error", () => {
          // Will trigger close -> scheduleReconnect
        });
        ws.on("close", scheduleReconnect);
      } catch {
        if (!this.bridgeStopped && !this.disposed) {
          this.bridgeRetryTimer = setTimeout(connect, 2_000);
        }
      }
    };

    connect();
  }

  dispose(): void {
    this.disposed = true;
    this.bridgeStopped = true;
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = null;
    }
    if (this.bridgeRetryTimer) {
      clearTimeout(this.bridgeRetryTimer);
      this.bridgeRetryTimer = null;
    }
    try {
      this.bridgeWs?.close();
    } catch {}
    this.bridgeWs = null;
    for (const tab of [...this.tabs.values()]) {
      this.destroyTab(tab);
    }
  }
}
