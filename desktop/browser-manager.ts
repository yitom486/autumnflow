/**
 * Electron 44 Native Browser Manager (`WebContentsView` + Chromium CDP).
 *
 * Powers BOTH:
 * 1. Embedded Workbench Browser Tab (with 1-click Popout window)
 * 2. Low-token Studio MCP `browser_*` automation via native `webContents.debugger`
 *    (Accessibility Tree + short `ref` IDs, Console/Network capture, on-demand JPEG screenshots).
 */
import { BrowserWindow, WebContentsView, nativeImage, session } from "electron";
import type { WebContents } from "electron";
import WebSocket from "ws";
import {
  BROWSER_VIEWPORT_WIDTHS,
  type BrowserActionResult,
  type BrowserAgentOpenEvent,
  type BrowserBounds,
  type BrowserCommand,
  type BrowserCommandResult,
  type BrowserConsoleEntry,
  type BrowserConsoleResult,
  type BrowserNetworkError,
  type BrowserOpenOptions,
  type BrowserScope,
  type BrowserScreenshotResult,
  type BrowserSnapshotResult,
  type BrowserStateSnapshot,
  type BrowserTabInfo,
  type BrowserViewportPreset,
} from "../shared/browser-types";
import { normalizeBrowserWorkspace } from "../shared/browser-scope";
import {
  buildAxSnapshot,
  validateBrowserUrl,
  type AxRefTarget,
  type CdpAxNode,
} from "../server/browser/ax-snapshot";
import { BROWSER_BRIDGE_ROUTE } from "../server/browser/relay";

const BROWSER_PARTITION = "persist:autumnflow-browser";
const MAX_CONSOLE_ENTRIES = 200;
const MAX_NETWORK_ERRORS = 100;
const DEFAULT_MAX_BROWSER_TABS = 8;
const DEFAULT_BROWSER_TAB_IDLE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_BROWSER_SWEEP_INTERVAL_MS = 60 * 1000;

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
  /** Window whose contentView currently holds `view` as a docked child. */
  attachedWin: BrowserWindow | null;
  /** Last visibility state applied to the docked view (tracks hidden -> visible repaint transitions). */
  dockedVisible: boolean;
  /** Last bounds applied while docked (used to detect unchanged-bounds repaint nudges). */
  lastDockedBounds: BrowserBounds | null;
  url: string;
  title: string;
  loading: boolean;
  viewportPreset: BrowserViewportPreset;
  consoleEntries: BrowserConsoleEntry[];
  networkErrors: BrowserNetworkError[];
  consoleSeq: number;
  networkSeq: number;
  refMap: Record<string, AxRefTarget>;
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

interface KeyDef {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  text?: string;
}

const KEY_MAP: Record<string, KeyDef> = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  Home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  End: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
  Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  " ": { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
};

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
}

export interface BrowserManagerOptions {
  /** Maximum open WebContentsView tabs kept alive simultaneously (`0` disables cap). Default: 8. */
  maxTabs?: number;
  /** Auto-destroy hidden idle tabs after this many ms (`0` disables). Default: 15 min. */
  idleTabTtlMs?: number;
  /** Periodic idle tab sweep interval in ms (`0` disables timer). Default: 60s. */
  sweepIntervalMs?: number;
  /** Clock override for tests. */
  now?: () => number;
}

export class DesktopBrowserManager {
  private readonly host: BrowserManagerHost;
  private readonly tabs = new Map<string, ManagedTab>();
  private readonly dockedPanes = new Map<BrowserWindow, DockedPaneState>();
  private readonly maxTabs: number;
  private readonly idleTabTtlMs: number;
  private readonly now: () => number;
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
        consoleErrorCount: tab.consoleEntries.filter((e) => e.level === "error").length,
        networkErrorCount: tab.networkErrors.length,
        agentControlled: tab.agentControlled,
        agentActionLabel: tab.agentActionLabel,
        ownerConversationId: tab.ownerConversationId,
        ownerCwd: tab.ownerCwd,
      });
    }
    return {
      available: true,
      mode: "electron",
      activeTabId: this.activeTabId,
      tabs: tabList,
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

  // ── Tab Lifecycle & Layout ──

  private createTab(
    initialUrl = "about:blank",
    viewport: BrowserViewportPreset = "desktop",
    scope?: BrowserScope,
    options?: { attachDiagnostics?: boolean },
  ): ManagedTab {
    const tabId = `btab-${++this.tabSeq}`;
    const browserSession = session.fromPartition(BROWSER_PARTITION);
    const view = new WebContentsView({
      webPreferences: {
        session: browserSession,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    // Ensure a sane default viewport even before BrowserPane mounts and syncs docked bounds.
    view.setBounds({
      x: 0,
      y: 0,
      width: BROWSER_VIEWPORT_WIDTHS[viewport] ?? 1280,
      height: 800,
    });

    const tab: ManagedTab = {
      tabId,
      view,
      popoutWin: null,
      attachedWin: null,
      dockedVisible: false,
      lastDockedBounds: null,
      url: initialUrl,
      title: "新标签页",
      loading: false,
      viewportPreset: viewport,
      consoleEntries: [],
      networkErrors: [],
      consoleSeq: 0,
      networkSeq: 0,
      refMap: {},
      debuggerAttached: false,
      enabledCdpDomains: new Set<CdpDomain>(),
      lastUsedAt: this.now(),
      agentControlled: false,
      agentActionLabel: null,
      ownerConversationId: scope?.conversationId ?? null,
      ownerCwd: scope?.cwd?.trim() ? scope.cwd.trim() : null,
    };

    const wc = view.webContents;
    wc.setWindowOpenHandler(({ url }) => {
      const checked = validateBrowserUrl(url);
      if (checked.ok) {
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
      }
      return { action: "deny" };
    });

    wc.on("did-start-loading", () => {
      tab.loading = true;
      this.emitState();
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
    wc.on("did-navigate", (_e, url) => {
      tab.url = url;
      tab.refMap = {};
      this.emitState();
    });
    wc.on("did-navigate-in-page", (_e, url) => {
      tab.url = url;
      tab.refMap = {};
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
    this.evictOverflowTabs(tabId);
    return tab;
  }

  private isTabProtected(tab: ManagedTab): boolean {
    if (tab.dockedVisible) return true;
    if (tab.popoutWin && !tab.popoutWin.isDestroyed()) return true;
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
        } else if (method === "Network.responseReceived") {
          const resp = params.response as { url?: string; status?: number; statusText?: string } | undefined;
          if (resp && typeof resp.status === "number" && resp.status >= 400) {
            this.pushNetworkError(tab, {
              id: ++tab.networkSeq,
              url: clampString(resp.url || "", 300),
              method: "HTTP",
              status: resp.status,
              errorText: resp.statusText || `HTTP ${resp.status}`,
              resourceType: typeof params.type === "string" ? params.type : undefined,
              timestamp: Date.now(),
            });
          }
        } else if (method === "Network.loadingFailed") {
          const errText = typeof params.errorText === "string" ? params.errorText : "Network error";
          if (errText === "net::ERR_ABORTED") return;
          this.pushNetworkError(tab, {
            id: ++tab.networkSeq,
            url: clampString(typeof params.blockedReason === "string" ? params.blockedReason : tab.url, 300),
            method: "FETCH",
            status: null,
            errorText: errText,
            resourceType: typeof params.type === "string" ? params.type : undefined,
            timestamp: Date.now(),
          });
        }
      });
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

  private detachFromDockedWindow(tab: ManagedTab): void {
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

  private computeTargetBounds(tab: ManagedTab, container: BrowserBounds): BrowserBounds {
    const presetWidth = BROWSER_VIEWPORT_WIDTHS[tab.viewportPreset];
    if (!presetWidth || container.width <= presetWidth) {
      return {
        x: Math.round(container.x),
        y: Math.round(container.y),
        width: Math.max(0, Math.round(container.width)),
        height: Math.max(0, Math.round(container.height)),
      };
    }
    const offsetX = Math.floor((container.width - presetWidth) / 2);
    return {
      x: Math.round(container.x + offsetX),
      y: Math.round(container.y),
      width: presetWidth,
      height: Math.max(0, Math.round(container.height)),
    };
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
          if (!desired.win.contentView.children.includes(tab.view)) {
            desired.win.contentView.addChildView(tab.view);
          }
          tab.attachedWin = desired.win;

          const targetBounds = this.computeTargetBounds(tab, desired.bounds);
          const wasHidden = !tab.dockedVisible;
          const sameBounds = this.boundsEqual(tab.lastDockedBounds, targetBounds);

          tab.view.setVisible(true);
          if (wasHidden && sameBounds && targetBounds.width > 40) {
            // Linux Aura/Ozone may keep a stale/blank compositor surface when re-showing a
            // previously hidden WebContentsView with identical bounds. A synchronous 1px nudge
            // + restore forces a fresh frame commit without stealing keyboard focus.
            tab.view.setBounds({ ...targetBounds, width: targetBounds.width - 1 });
            tab.view.setBounds(targetBounds);
          } else {
            tab.view.setBounds(targetBounds);
          }

          if (wasHidden && !tab.view.webContents.isDestroyed()) {
            const wcWithInvalidate = tab.view.webContents as WebContents & {
              invalidate?: () => void;
            };
            wcWithInvalidate.invalidate?.();
          }

          tab.dockedVisible = true;
          tab.lastDockedBounds = targetBounds;
        } catch {
          // ignore window transition errors
        }
      } else {
        // Keep the WebContentsView attached to its host window with non-zero bounds while
        // hidden (`setVisible(false)`) instead of calling `removeChildView`:
        // 1. Avoids Linux Electron compositor blank-surface regressions on rapid re-attach.
        // 2. Preserves real layout geometry so background CDP snapshot/click/screenshot work.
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
        conversationId: opts?.conversationId ?? null,
        cwd: opts?.cwd ?? null,
      },
      false,
    );
    return this.getState();
  }

  async uiNavigate(direction: "back" | "forward" | "reload", tabId?: string): Promise<BrowserStateSnapshot> {
    const tab = this.resolveTab(tabId, false);
    tab.lastUsedAt = this.now();
    const wc = tab.view.webContents;
    if (direction === "back" && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    else if (direction === "forward" && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    else if (direction === "reload") wc.reload();
    this.emitState();
    return this.getState();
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
    tab.viewportPreset = preset;
    if (tab.popoutWin && !tab.popoutWin.isDestroyed()) {
      const targetW = BROWSER_VIEWPORT_WIDTHS[preset];
      if (targetW) {
        const [, h] = tab.popoutWin.getContentSize();
        tab.popoutWin.setContentSize(targetW, Math.max(h, 640));
      }
    } else {
      this.syncDockedAttachment();
    }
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
    const presetW = BROWSER_VIEWPORT_WIDTHS[tab.viewportPreset];
    const pop = new BrowserWindow({
      width: presetW ?? 1160,
      height: 780,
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
      tab.view.setVisible(true);
      tab.view.setBounds({ x: 0, y: 0, width: w, height: h });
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
    };
  }

  uiClearConsole(tabId?: string): BrowserStateSnapshot {
    const tab = this.resolveTab(tabId, false);
    tab.consoleEntries = [];
    tab.networkErrors = [];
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

  private async resolveElementCenter(
    tab: ManagedTab,
    opts: { ref?: string; selector?: string },
  ): Promise<{ x: number; y: number; backendDOMNodeId?: number }> {
    if (opts.ref) {
      const target = tab.refMap[opts.ref];
      if (!target) {
        throw new Error(`元素引用 "${opts.ref}" 已失效或不存在，请先调用 browser_snapshot 获取最新页面快照。`);
      }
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
      return { x, y, backendDOMNodeId: target.backendDOMNodeId };
    }

    if (opts.selector) {
      const expr = `(() => {
        const el = document.querySelector(${JSON.stringify(opts.selector)});
        if (!el) return null;
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: r.width, h: r.height };
      })()`;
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

  private async dispatchClickAt(tab: ManagedTab, x: number, y: number, doubleClick = false): Promise<void> {
    await this.sendCdp(tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    const clickCount = doubleClick ? 2 : 1;
    for (let i = 1; i <= clickCount; i++) {
      await this.sendCdp(tab, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        x,
        y,
        button: "left",
        clickCount: i,
      });
      await this.sendCdp(tab, "Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x,
        y,
        button: "left",
        clickCount: i,
      });
    }
  }

  private async dispatchKey(tab: ManagedTab, rawKey: string): Promise<void> {
    const def = KEY_MAP[rawKey];
    if (def) {
      await this.sendCdp(tab, "Input.dispatchKeyEvent", {
        type: def.text ? "keyDown" : "rawKeyDown",
        key: def.key,
        code: def.code,
        windowsVirtualKeyCode: def.windowsVirtualKeyCode,
        nativeVirtualKeyCode: def.windowsVirtualKeyCode,
        ...(def.text ? { text: def.text, unmodifiedText: def.text } : {}),
      });
      await this.sendCdp(tab, "Input.dispatchKeyEvent", {
        type: "keyUp",
        key: def.key,
        code: def.code,
        windowsVirtualKeyCode: def.windowsVirtualKeyCode,
        nativeVirtualKeyCode: def.windowsVirtualKeyCode,
      });
      return;
    }
    if (rawKey.length === 1) {
      await this.sendCdp(tab, "Input.insertText", { text: rawKey });
      return;
    }
    throw new Error(`不支持的按键名: ${rawKey}`);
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
      snapshot: "正在读取页面结构…",
      click: "正在点击元素…",
      type: "正在输入内容…",
      press: "正在发送按键…",
      scroll: "正在滚动页面…",
      navigate: "正在导航…",
      console: "正在读取控制台日志…",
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
      switch (command.action) {
        case "snapshot":
          return await this.cmdSnapshot(tab, command);
        case "click":
          return await this.cmdClick(tab, command);
        case "type":
          return await this.cmdType(tab, command);
        case "press":
          return await this.cmdPress(tab, command);
        case "scroll":
          return await this.cmdScroll(tab, command);
        case "navigate":
          return await this.cmdNavigate(tab, command);
        case "console":
          return this.cmdConsole(tab, command);
        case "eval":
          return await this.cmdEval(tab, command);
        case "screenshot":
          return await this.cmdScreenshot(tab, command);
        case "request_human":
          return this.cmdRequestHuman(tab, command);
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
    if (cmd.tabId) {
      tab = this.resolveTab(cmd.tabId, false, scope);
      if (cmd.viewport) tab.viewportPreset = cmd.viewport;
      if (fromAgent) this.ensureDebuggerAttached(tab, ["Runtime", "Network"]);
    } else if (cmd.newTab) {
      tab = this.createTab(checked.url, cmd.viewport ?? "desktop", scope, {
        attachDiagnostics: fromAgent,
      });
    } else {
      // Reuse only a tab owned by this same conversation (or compatible unowned tab when unscoped).
      // Never hijack a tab belonging to a different conversation or workspace.
      const existing = this.findScopedTab(scope, false);
      if (existing) {
        tab = existing;
        this.adoptUnownedTab(tab, scope);
        if (cmd.viewport) tab.viewportPreset = cmd.viewport;
        if (fromAgent) this.ensureDebuggerAttached(tab, ["Runtime", "Network"]);
      } else {
        tab = this.createTab(checked.url, cmd.viewport ?? "desktop", scope, {
          attachDiagnostics: fromAgent,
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
    this.syncDockedAttachment();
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

  private async cmdSnapshot(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "snapshot" }>,
  ): Promise<BrowserSnapshotResult> {
    const res = await this.sendCdp<{ nodes?: CdpAxNode[] }>(tab, "Accessibility.getFullAXTree");
    const built = buildAxSnapshot(res.nodes ?? [], {
      interactiveOnly: cmd.interactiveOnly,
      maxNodes: cmd.maxNodes,
    });
    tab.refMap = built.refMap;
    return {
      tabId: tab.tabId,
      url: tab.view.webContents.getURL() || tab.url,
      title: tab.view.webContents.getTitle() || tab.title,
      refCount: built.refCount,
      truncated: built.truncated,
      snapshot: built.snapshot,
      consoleErrors: tab.consoleEntries.filter((e) => e.level === "error").length,
      networkErrors: tab.networkErrors.length,
    };
  }

  private async cmdClick(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "click" }>,
  ): Promise<BrowserActionResult> {
    const pos = await this.resolveElementCenter(tab, { ref: cmd.ref, selector: cmd.selector });
    await this.dispatchClickAt(tab, pos.x, pos.y, cmd.doubleClick === true);
    await new Promise((r) => setTimeout(r, 180));
    tab.url = tab.view.webContents.getURL() || tab.url;
    tab.title = tab.view.webContents.getTitle() || tab.title;
    return {
      ok: true,
      tabId: tab.tabId,
      url: tab.url,
      title: tab.title,
      detail: `已点击 (${pos.x}, ${pos.y})`,
    };
  }

  private async cmdType(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "type" }>,
  ): Promise<BrowserActionResult> {
    if (cmd.ref || cmd.selector) {
      const pos = await this.resolveElementCenter(tab, { ref: cmd.ref, selector: cmd.selector });
      await this.dispatchClickAt(tab, pos.x, pos.y, false);
      if (pos.backendDOMNodeId !== undefined) {
        await this.sendCdp(tab, "DOM.focus", { backendNodeId: pos.backendDOMNodeId }).catch(() => {});
      }
    }

    if (cmd.clear) {
      await this.sendCdp(tab, "Runtime.evaluate", {
        expression: `(() => {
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
        })()`,
      }).catch(() => {});
    }

    if (cmd.text) {
      await this.sendCdp(tab, "Input.insertText", { text: cmd.text });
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

  private async cmdPress(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "press" }>,
  ): Promise<BrowserActionResult> {
    await this.dispatchKey(tab, cmd.key);
    await new Promise((r) => setTimeout(r, 120));
    return {
      ok: true,
      tabId: tab.tabId,
      url: tab.view.webContents.getURL() || tab.url,
      title: tab.view.webContents.getTitle() || tab.title,
      detail: `已发送按键 ${cmd.key}`,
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
    if (cmd.clear) {
      tab.consoleEntries = [];
      tab.networkErrors = [];
      this.emitState();
    }
    return {
      tabId: tab.tabId,
      url: tab.view.webContents.getURL() || tab.url,
      consoleEntries,
      networkErrors,
    };
  }

  private async cmdEval(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "eval" }>,
  ): Promise<BrowserActionResult> {
    const res = await this.sendCdp<{
      result?: { value?: unknown; description?: string; type?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(tab, "Runtime.evaluate", {
      expression: cmd.expression,
      awaitPromise: true,
      returnByValue: true,
      timeout: 10_000,
    });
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

  private async cmdScreenshot(
    tab: ManagedTab,
    cmd: Extract<BrowserCommand, { action: "screenshot" }>,
  ): Promise<BrowserScreenshotResult> {
    const quality = Math.max(35, Math.min(cmd.quality ?? 68, 92));
    const maxWidth = Math.max(480, Math.min(cmd.maxWidth ?? 1280, 1920));
    const captured = await this.sendCdp<{ data?: string }>(tab, "Page.captureScreenshot", {
      format: "jpeg",
      quality,
      ...(cmd.fullPage ? { captureBeyondViewport: true } : {}),
    });
    if (!captured.data) {
      throw new Error("页面截图失败：未返回图像数据");
    }
    const rawBuf = Buffer.from(captured.data, "base64");
    let img = nativeImage.createFromBuffer(rawBuf);
    let size = img.getSize();
    let finalBuf: Buffer<ArrayBufferLike> = rawBuf;
    if (size.width > maxWidth) {
      img = img.resize({ width: maxWidth, quality: "good" });
      size = img.getSize();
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
