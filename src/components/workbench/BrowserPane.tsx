/**
 * Workbench Native Browser Pane.
 *
 * Hosts Electron's native `WebContentsView` docked inside the right workbench tab,
 * with URL navigation, multi-tab strip, responsive viewport presets, live Console/Network
 * diagnostics drawer, 1-click Popout/Dock window toggle, and Agent human-takeover banner.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  RotateCw,
  Globe,
  Monitor,
  Tablet,
  Smartphone,
  ExternalLink,
  PanelRightClose,
  Terminal,
  Plus,
  X,
  AlertTriangle,
  Bot,
  CheckCircle2,
  Trash2,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { toBrowserConversationKey, useWorkbenchStore } from "@/stores/useWorkbenchStore";
import { useStudioStore } from "@/stores/useStudioStore";
import type {
  BrowserConsoleEntry,
  BrowserNetworkError,
  BrowserStateSnapshot,
  BrowserViewportPreset,
} from "../../../shared/browser-types";
import { partitionBrowserTabsByScope, resolveActiveScopedTab } from "../../../shared/browser-scope";

const EMPTY_STATE: BrowserStateSnapshot = {
  available: false,
  mode: "unavailable",
  activeTabId: null,
  tabs: [],
  pausedForHuman: false,
  pauseReason: null,
  pauseTabId: null,
  pauseConversationId: null,
};

function makePaneOwnerId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `bpane-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export const BrowserPane: React.FC = () => {
  const api = typeof window !== "undefined" ? window.autumnflow?.browser : undefined;
  const [state, setState] = useState<BrowserStateSnapshot>(EMPTY_STATE);
  const [urlInput, setUrlInput] = useState("http://localhost:5173");
  const [urlFocused, setUrlFocused] = useState(false);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [consoleEntries, setConsoleEntries] = useState<BrowserConsoleEntry[]>([]);
  const [networkErrors, setNetworkErrors] = useState<BrowserNetworkError[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showAllTabs, setShowAllTabs] = useState(false);
  const hostRef = useRef<HTMLDivElement>(null);
  const mountOwnerIdRef = useRef<string>(makePaneOwnerId());
  const lastViewportSigRef = useRef<string | null>(null);

  // Hide native WebContentsView whenever a full-screen overlay modal is open in React
  // so native Chromium never draws over dialogs or command palettes.
  const modalOccluded = useWorkbenchStore(
    (s) => s.settingsOpen || s.paletteOpen || s.workspacePickerOpen,
  );
  const studioOccluded = useStudioStore(
    (s) => s.settingsOpen || s.authOpen || s.gitChangesOpen,
  );
  const occluded = modalOccluded || studioOccluded;

  const activeConversationId = useStudioStore((s) => s.activeConversationId);
  const activeCwd = useStudioStore((s) => s.currentWorkspace);
  const activeWorkspaceKey = useWorkbenchStore((s) => s.activeWorkspaceKey);
  const sidebarOpen = useWorkbenchStore((s) => s.sidebarOpen);
  const fileTreeOpen = useWorkbenchStore((s) => s.fileTreeOpen);
  const convKey = toBrowserConversationKey(activeConversationId, activeWorkspaceKey);
  const preferredTabId = useWorkbenchStore((s) => s.browserTabByConversation[convKey] ?? null);

  useEffect(() => {
    setShowAllTabs(false);
  }, [convKey]);

  const { scopedTabs, otherTabs } = useMemo(
    () =>
      partitionBrowserTabsByScope(state.tabs, {
        conversationId: activeConversationId,
        cwd: activeCwd,
      }),
    [state.tabs, activeConversationId, activeCwd],
  );
  const visibleTabs = showAllTabs ? state.tabs : scopedTabs;
  const activeTab = useMemo(
    () =>
      resolveActiveScopedTab(visibleTabs, {
        conversationId: activeConversationId,
        preferredTabId,
        globalActiveTabId: state.activeTabId,
      }),
    [visibleTabs, activeConversationId, preferredTabId, state.activeTabId],
  );

  const showHumanBanner = Boolean(
    state.pausedForHuman &&
      (state.pauseTabId == null ||
        state.pauseTabId === activeTab?.tabId ||
        (activeConversationId != null && state.pauseConversationId === activeConversationId)),
  );

  useEffect(() => {
    if (!api) return;
    const ownerId = mountOwnerIdRef.current;
    let alive = true;
    void api
      .getState()
      .then((snap) => {
        if (!alive) return;
        setState(snap);
      })
      .catch(() => {});

    const off = api.onState((snap) => {
      if (!alive) return;
      setState(snap);
    });
    return () => {
      alive = false;
      off();
      lastViewportSigRef.current = null;
      void api.setViewport({ visible: false, tabId: null, ownerId }).catch(() => {});
    };
  }, [api]);

  useEffect(() => {
    if (!urlFocused) {
      if (activeTab?.url) {
        setUrlInput(activeTab.url === "about:blank" ? "" : activeTab.url);
      } else {
        setUrlInput("http://localhost:5173");
      }
    }
  }, [activeTab?.tabId, activeTab?.url, urlFocused]);

  const refreshConsole = useCallback(async () => {
    if (!api || !activeTab) return;
    if (typeof document !== "undefined" && document.hidden) return;
    try {
      const res = await api.getConsole(activeTab.tabId);
      setConsoleEntries((prev) => {
        const next = res.consoleEntries;
        if (
          prev.length === next.length &&
          (prev.length === 0 ||
            (prev[prev.length - 1]?.timestamp === next[next.length - 1]?.timestamp &&
              prev[prev.length - 1]?.text === next[next.length - 1]?.text))
        ) {
          return prev;
        }
        return next;
      });
      setNetworkErrors((prev) => {
        const next = res.networkErrors;
        if (
          prev.length === next.length &&
          (prev.length === 0 ||
            (prev[prev.length - 1]?.timestamp === next[next.length - 1]?.timestamp &&
              prev[prev.length - 1]?.url === next[next.length - 1]?.url))
        ) {
          return prev;
        }
        return next;
      });
    } catch {
      // ignore if tab closed
    }
  }, [api, activeTab]);

  const activeTabId = activeTab?.tabId ?? null;
  const activeTabErrorSig = `${activeTab?.consoleErrorCount ?? 0}:${activeTab?.networkErrorCount ?? 0}:${activeTab?.url ?? ""}`;

  useEffect(() => {
    if (!consoleOpen || !activeTabId) return;
    void refreshConsole();
    const timer = setInterval(() => void refreshConsole(), 3000);
    return () => clearInterval(timer);
  }, [consoleOpen, activeTabId, activeTabErrorSig, refreshConsole]);

  // Keep Electron WebContentsView bounds glued to our viewport placeholder div,
  // scoped strictly to this conversation's resolved `activeTab` and this mount's `ownerId`.
  const syncBounds = useCallback(
    (force = false) => {
      if (!api) return;
      const ownerId = mountOwnerIdRef.current;
      const el = hostRef.current;
      const targetTabId = activeTab?.tabId ?? null;
      const shouldShow = Boolean(el && activeTab && !activeTab.poppedOut && !occluded);
      if (!shouldShow || !el || !targetTabId) {
        const sig = `hidden:${targetTabId ?? ""}`;
        if (!force && lastViewportSigRef.current === sig) return;
        lastViewportSigRef.current = sig;
        void api.setViewport({ visible: false, tabId: targetTabId, ownerId }).catch(() => {});
        return;
      }
      const r = el.getBoundingClientRect();
      if (r.width < 40 || r.height < 40) {
        const sig = `hidden:small:${targetTabId}`;
        if (!force && lastViewportSigRef.current === sig) return;
        lastViewportSigRef.current = sig;
        void api.setViewport({ visible: false, tabId: targetTabId, ownerId }).catch(() => {});
        return;
      }
      const bounds = {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
      };
      const sig = `visible:${targetTabId}:${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
      if (!force && lastViewportSigRef.current === sig) return;
      lastViewportSigRef.current = sig;
      void api
        .setViewport({
          visible: true,
          bounds,
          tabId: targetTabId,
          ownerId,
        })
        .catch(() => {});
    },
    [api, activeTab, occluded],
  );

  useEffect(() => {
    if (!api) return;
    const el = hostRef.current;
    let raf = 0;
    let pendingForce = false;
    const schedule = (force = false) => {
      if (force) pendingForce = true;
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const shouldForce = pendingForce;
        pendingForce = false;
        syncBounds(shouldForce);
      });
    };
    schedule(true);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => schedule(false)) : null;
    if (ro) {
      if (el) ro.observe(el);
      // Observing body catches horizontal `left` shifts when sidebar/chat panels resize
      // without changing `hostRef`'s own width/height.
      if (typeof document !== "undefined" && document.body) ro.observe(document.body);
    }
    const onResize = () => schedule(false);
    const onFocus = () => schedule(true);
    const onVisibility = () => {
      if (typeof document !== "undefined" && !document.hidden) schedule(true);
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener("resize", onResize);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [
    api,
    syncBounds,
    consoleOpen,
    sidebarOpen,
    fileTreeOpen,
    convKey,
    activeTab?.tabId,
    activeTab?.poppedOut,
    occluded,
    showHumanBanner,
    activeTab?.agentControlled,
  ]);

  const handleSelectTab = async (tabId: string) => {
    if (!api) return;
    useWorkbenchStore
      .getState()
      .setConversationBrowserTab(activeConversationId, tabId, activeWorkspaceKey);
    try {
      const next = await api.selectTab(tabId);
      setState(next);
    } catch {}
  };

  const handleOpenUrl = async (target?: string, newTab = false) => {
    if (!api) return;
    const raw = (target ?? urlInput).trim();
    if (!raw) return;
    setErrorMsg(null);
    try {
      const next = await api.open(raw, {
        tabId: newTab ? undefined : activeTab?.tabId,
        newTab,
        conversationId: activeConversationId,
        cwd: activeCwd,
      });
      setState(next);
      if (next.activeTabId) {
        useWorkbenchStore
          .getState()
          .setConversationBrowserTab(activeConversationId, next.activeTabId, activeWorkspaceKey);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePreset = async (preset: BrowserViewportPreset) => {
    if (!api || !activeTab) return;
    try {
      const next = await api.setViewportPreset(preset, activeTab.tabId);
      setState(next);
    } catch {}
  };

  if (!api) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-xs text-muted-foreground">
        <Globe className="h-8 w-8 text-muted-foreground/60" />
        <div className="space-y-1 max-w-md">
          <p className="text-sm font-medium text-foreground">内置工作台浏览器仅在桌面端（Electron）原生可用</p>
          <p>
            桌面端内置基于 Chromium 的零额外依赖浏览器视图与低成本 CDP 自动化；当前处于纯 Web 浏览器模式。
          </p>
        </div>
      </div>
    );
  }

  const totalErrors = (activeTab?.consoleErrorCount ?? 0) + (activeTab?.networkErrorCount ?? 0);

  return (
    <div className="flex h-full flex-col bg-background text-foreground select-none">
      {/* Sub-tabs strip when >= 1 tab in scope or other sessions have open tabs */}
      {(visibleTabs.length > 0 || otherTabs.length > 0) && (
        <div className="flex h-7 shrink-0 items-center gap-1 overflow-x-auto border-b border-border bg-muted/30 px-1.5 text-[11px]">
          {visibleTabs.map((tab) => {
            const isSelected = tab.tabId === activeTab?.tabId;
            const isForeign =
              tab.ownerConversationId != null && tab.ownerConversationId !== activeConversationId;
            return (
              <div
                key={tab.tabId}
                role="button"
                tabIndex={0}
                onClick={() => void handleSelectTab(tab.tabId)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    void handleSelectTab(tab.tabId);
                  }
                }}
                className={cn(
                  "group flex h-5 max-w-48 shrink-0 cursor-pointer items-center gap-1.5 rounded px-2 transition-colors",
                  isSelected
                    ? "bg-background text-foreground border border-border/80"
                    : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                )}
                title={tab.ownerCwd ? `${tab.url} (${tab.ownerCwd})` : tab.url}
              >
                <Globe className={cn("h-3 w-3 shrink-0", tab.loading && "animate-spin text-primary")} />
                <span className="truncate">{tab.title || tab.url || "新标签页"}</span>
                {showAllTabs && isForeign && (
                  <span className="shrink-0 rounded bg-muted px-1 font-mono text-[9px] text-muted-foreground">
                    #{tab.ownerConversationId}
                  </span>
                )}
                {tab.poppedOut && (
                  <ExternalLink className="h-2.5 w-2.5 shrink-0 text-primary" />
                )}
                <button
                  type="button"
                  aria-label="关闭浏览器标签"
                  onClick={(e) => {
                    e.stopPropagation();
                    void api.closeTab(tab.tabId).then(setState).catch(() => {});
                  }}
                  className="ml-0.5 rounded p-0.5 opacity-60 hover:bg-accent hover:opacity-100"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            onClick={() => void handleOpenUrl("about:blank", true)}
            title="新建浏览器标签页"
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <Plus className="h-3 w-3" />
          </button>
          {otherTabs.length > 0 && (
            <button
              type="button"
              onClick={() => setShowAllTabs((v) => !v)}
              title={showAllTabs ? "切回仅显示当前会话关联的标签页" : "查看其他会话在后台打开的标签页"}
              className={cn(
                "ml-auto shrink-0 rounded px-1.5 py-0.5 text-[10px] transition-colors",
                showAllTabs
                  ? "bg-primary/15 text-primary"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              {showAllTabs ? "仅看当前会话" : `其他会话 (${otherTabs.length})`}
            </button>
          )}
        </div>
      )}

      {/* Navigation + Viewport + Diagnostics Toolbar */}
      <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border px-2">
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            disabled={!activeTab?.canGoBack}
            onClick={() => activeTab && void api.navigate("back", activeTab.tabId).then(setState)}
            title="后退"
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-35"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={!activeTab?.canGoForward}
            onClick={() => activeTab && void api.navigate("forward", activeTab.tabId).then(setState)}
            title="前进"
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-35"
          >
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={!activeTab}
            onClick={() => activeTab && void api.navigate("reload", activeTab.tabId).then(setState)}
            title="刷新"
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-35"
          >
            <RotateCw className={cn("h-3.5 w-3.5", activeTab?.loading && "animate-spin")} />
          </button>
        </div>

        <form
          className="flex-1 min-w-0"
          onSubmit={(e) => {
            e.preventDefault();
            void handleOpenUrl();
          }}
        >
          <input
            type="text"
            value={urlInput}
            onFocus={() => setUrlFocused(true)}
            onBlur={() => setUrlFocused(false)}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="输入网址（如 http://localhost:5173 或 https://...）后按回车"
            spellCheck={false}
            aria-label="内置浏览器地址栏"
            className="h-7 w-full rounded-md border border-border bg-muted/40 px-2.5 font-mono text-xs text-foreground outline-none focus:border-ring focus:bg-background"
          />
        </form>

        {/* Viewport Presets */}
        {activeTab && (
          <div className="flex items-center rounded-md border border-border p-0.5 text-muted-foreground">
            {(
              [
                { id: "desktop", label: "桌面视口", icon: Monitor },
                { id: "tablet", label: "平板视口 (768px)", icon: Tablet },
                { id: "mobile", label: "手机视口 (390px)", icon: Smartphone },
              ] as const
            ).map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                title={label}
                onClick={() => void handlePreset(id)}
                className={cn(
                  "rounded p-1 transition-colors",
                  activeTab.viewportPreset === id
                    ? "bg-accent text-foreground"
                    : "hover:text-foreground",
                )}
              >
                <Icon className="h-3.5 w-3.5" />
              </button>
            ))}
          </div>
        )}

        {/* Console / Network Diagnostics Toggle */}
        {activeTab && (
          <button
            type="button"
            onClick={() => setConsoleOpen((v) => !v)}
            title="控制台与网络报错"
            className={cn(
              "flex h-7 items-center gap-1 rounded-md border border-border px-2 text-[11px] transition-colors",
              consoleOpen
                ? "bg-accent text-foreground"
                : totalErrors > 0
                  ? "border-destructive/40 bg-destructive/10 text-destructive hover:bg-destructive/15"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            <Terminal className="h-3.5 w-3.5" />
            <span className="tabular-nums">{totalErrors > 0 ? totalErrors : "日志"}</span>
          </button>
        )}

        {/* Popout / Dock Toggle */}
        {activeTab && (
          <button
            type="button"
            onClick={() => void api.togglePopout(activeTab.tabId).then(setState)}
            title={activeTab.poppedOut ? "停靠回右侧工作台" : "弹出为独立浏览器窗口"}
            className={cn(
              "flex h-7 items-center gap-1 rounded-md border border-border px-2 text-[11px] transition-colors",
              activeTab.poppedOut
                ? "bg-primary/15 text-primary border-primary/30"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            {activeTab.poppedOut ? (
              <>
                <PanelRightClose className="h-3.5 w-3.5" />
                <span>停靠</span>
              </>
            ) : (
              <>
                <ExternalLink className="h-3.5 w-3.5" />
                <span className="hidden xl:inline">弹出</span>
              </>
            )}
          </button>
        )}
      </div>

      {/* Human Takeover Banner */}
      {showHumanBanner && (
        <div className="flex shrink-0 items-center gap-2 border-b border-warning/30 bg-warning/10 px-3 py-1.5 text-xs text-foreground">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warning" />
          <span className="flex-1 truncate">
            需要你手动操作：{state.pauseReason || "请直接在下方页面中完成登录或验证"}
          </span>
          <button
            type="button"
            onClick={() => void api.resumeHuman().then(setState)}
            className="flex shrink-0 items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground hover:bg-primary/90"
          >
            <CheckCircle2 className="h-3 w-3" />
            <span>我已完成</span>
          </button>
        </div>
      )}

      {/* Agent Active Control Strip */}
      {activeTab?.agentControlled && !showHumanBanner && (
        <div className="flex shrink-0 items-center gap-2 border-b border-primary/25 bg-primary/10 px-3 py-1 text-[11px] text-primary">
          <Bot className="h-3.5 w-3.5 shrink-0 animate-pulse" />
          <span className="truncate">{activeTab.agentActionLabel || "Agent 正在操作内置浏览器…"}</span>
        </div>
      )}

      {errorMsg && (
        <div className="flex shrink-0 items-center justify-between border-b border-destructive/30 bg-destructive/10 px-3 py-1 text-[11px] text-destructive">
          <span className="truncate">{errorMsg}</span>
          <button type="button" onClick={() => setErrorMsg(null)} className="ml-2 hover:opacity-80">
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {/* Native WebContentsView Mount Area */}
      <div
        ref={hostRef}
        className="relative flex-1 min-h-0 bg-muted/20"
      >
        {!activeTab ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
            <Globe className="h-8 w-8 text-muted-foreground/50" />
            <div className="space-y-1">
              <p className="text-sm font-medium text-foreground">AutumnFlow 原生内置浏览器</p>
              <p className="text-xs text-muted-foreground max-w-sm">
                输入本地开发地址或任意网页即可浏览；同时所有接入的 Agent（Codex / Claude / OpenCode / Pi）均可低成本直接操作当前页面。
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => void handleOpenUrl("http://localhost:5173")}
                className="rounded-md border border-border bg-background px-2.5 py-1 font-mono text-xs text-foreground hover:bg-accent"
              >
                localhost:5173
              </button>
              <button
                type="button"
                onClick={() => void handleOpenUrl("http://localhost:3000")}
                className="rounded-md border border-border bg-background px-2.5 py-1 font-mono text-xs text-foreground hover:bg-accent"
              >
                localhost:3000
              </button>
              {otherTabs.length > 0 && !showAllTabs && (
                <button
                  type="button"
                  onClick={() => setShowAllTabs(true)}
                  className="rounded-md border border-border bg-muted/50 px-2.5 py-1 text-xs text-foreground hover:bg-accent"
                >
                  查看其他会话的 {otherTabs.length} 个标签页
                </button>
              )}
            </div>
          </div>
        ) : activeTab.poppedOut ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
            <ExternalLink className="h-7 w-7 text-primary/70" />
            <div className="space-y-1">
              <p className="text-sm font-medium text-foreground">当前页面已在独立窗口中打开</p>
              <p className="font-mono text-xs text-muted-foreground max-w-md truncate">{activeTab.url}</p>
            </div>
            <button
              type="button"
              onClick={() => void api.togglePopout(activeTab.tabId).then(setState)}
              className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
            >
              停靠回右侧工作台
            </button>
          </div>
        ) : occluded ? (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            已暂停浏览器视图以避免遮挡弹窗
          </div>
        ) : null}
      </div>

      {/* Collapsible Console & Network Diagnostics Drawer */}
      {consoleOpen && activeTab && (
        <div className="flex h-44 shrink-0 flex-col border-t border-border bg-background select-text">
          <div className="flex h-7 shrink-0 items-center justify-between border-b border-border px-2.5 text-[11px] text-muted-foreground">
            <span>
              Console ({consoleEntries.length}) · Network Errors ({networkErrors.length})
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  void api.clearConsole(activeTab.tabId).then(setState);
                  setConsoleEntries([]);
                  setNetworkErrors([]);
                }}
                title="清空日志"
                className="rounded p-1 hover:bg-accent hover:text-foreground"
              >
                <Trash2 className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => setConsoleOpen(false)}
                title="收起"
                className="rounded p-1 hover:bg-accent hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          </div>
          <div className="flex-1 overflow-y-auto p-2 font-mono text-[11px] space-y-1">
            {consoleEntries.length === 0 && networkErrors.length === 0 && (
              <div className="text-muted-foreground/70">暂无控制台日志或网络报错。</div>
            )}
            {networkErrors.map((n) => (
              <div key={`net-${n.id}`} className="rounded bg-destructive/10 px-2 py-1 text-destructive">
                <span className="font-semibold">[{n.status ?? "NET"}]</span> {n.url} — {n.errorText}
              </div>
            ))}
            {consoleEntries.map((entry) => (
              <div
                key={`con-${entry.id}`}
                className={cn(
                  "rounded px-2 py-0.5 break-all",
                  entry.level === "error"
                    ? "bg-destructive/10 text-destructive"
                    : entry.level === "warn"
                      ? "bg-warning/10 text-warning"
                      : "text-muted-foreground",
                )}
              >
                <span className="uppercase opacity-70 mr-1.5">[{entry.level}]</span>
                <span>{entry.text}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

export default BrowserPane;
