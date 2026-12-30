/**
 * Workbench Native Browser Pane.
 *
 * Hosts Electron's native `WebContentsView` docked inside the right workbench tab,
 * with URL navigation, multi-tab strip, responsive viewport presets, per-page zoom,
 * in-page find (Ctrl+F), DevTools toggle, crash/load-error recovery, live Console/Network
 * diagnostics drawer (with 1-click send-to-chat), 1-click Popout/Dock window toggle,
 * and Agent human-takeover banner.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  RotateCw,
  Globe,
  Monitor,
  Tablet,
  Smartphone,
  Hand,
  ExternalLink,
  PanelRightClose,
  Terminal,
  Plus,
  X,
  AlertTriangle,
  Bot,
  CheckCircle2,
  Trash2,
  Search,
  ChevronUp,
  ChevronDown,
  Code2,
  Copy,
  Check,
  Minus,
  MessageSquareShare,
  Square,
  Camera,
  Crosshair,
  Download,
  Eraser,
  FolderOpen,
  Network,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { sendDropToComposer } from "@/lib/composer-bridge";
import { toBrowserConversationKey, useWorkbenchStore } from "@/stores/useWorkbenchStore";
import { useStudioStore } from "@/stores/useStudioStore";
import type {
  BrowserConsoleEntry,
  BrowserFindResult,
  BrowserNetworkError,
  BrowserNetworkRequest,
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

const RECENT_URLS_KEY = "af_browser_recent_urls_v1";
const MAX_RECENT_URLS = 6;
const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;

type ConsoleFilter = "all" | "error" | "warn" | "network";

function loadRecentUrls(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_URLS_KEY) || "[]") as unknown;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((u): u is string => typeof u === "string" && /^https?:\/\//i.test(u))
      .slice(0, MAX_RECENT_URLS);
  } catch {
    return [];
  }
}

function saveRecentUrl(url: string): string[] {
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return loadRecentUrls();
  const next = [trimmed, ...loadRecentUrls().filter((item) => item !== trimmed)].slice(0, MAX_RECENT_URLS);
  try {
    localStorage.setItem(RECENT_URLS_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota errors
  }
  return next;
}

function nextZoomStep(current: number, direction: "in" | "out"): number {
  const safe = Number.isFinite(current) ? current : 1;
  if (direction === "in") {
    return ZOOM_STEPS.find((step) => step > safe + 0.01) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1];
  }
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i--) {
    if (ZOOM_STEPS[i] < safe - 0.01) return ZOOM_STEPS[i];
  }
  return ZOOM_STEPS[0];
}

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
  const [consoleFilter, setConsoleFilter] = useState<ConsoleFilter>("all");
  const [consoleEntries, setConsoleEntries] = useState<BrowserConsoleEntry[]>([]);
  const [networkErrors, setNetworkErrors] = useState<BrowserNetworkError[]>([]);
  const [networkRequests, setNetworkRequests] = useState<BrowserNetworkRequest[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showAllTabs, setShowAllTabs] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [sentDiagnostics, setSentDiagnostics] = useState(false);
  const [sentScreenshot, setSentScreenshot] = useState(false);
  const [pickingElement, setPickingElement] = useState(false);
  const [sentPickedElement, setSentPickedElement] = useState(false);
  const [dialogPrompt, setDialogPrompt] = useState("");
  const [expandedReqId, setExpandedReqId] = useState<number | null>(null);
  const [reqBodies, setReqBodies] = useState<Record<number, { loading: boolean; text?: string; error?: string }>>({});
  const [recentUrls, setRecentUrls] = useState<string[]>(() => loadRecentUrls());
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findResult, setFindResult] = useState<BrowserFindResult | null>(null);

  const hostRef = useRef<HTMLDivElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const mountOwnerIdRef = useRef<string>(makePaneOwnerId());
  const lastViewportSigRef = useRef<string | null>(null);

  // Hide native WebContentsView whenever any full-screen overlay modal, lightbox,
  // or floating terminal is active so OS-composited Chromium never draws over dialogs.
  const modalOccluded = useWorkbenchStore(
    (s) =>
      s.settingsOpen ||
      s.paletteOpen ||
      s.workspacePickerOpen ||
      s.browserOcclusionCount > 0,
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

  const activeTabId = activeTab?.tabId ?? null;
  const isCrashed = Boolean(activeTab?.crashed);
  const hasLoadError = Boolean(activeTab?.loadError && !activeTab.crashed);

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
    const offFind = api.onFindResult?.((result) => {
      if (!alive) return;
      setFindResult(result);
    });
    const offShortcut = api.onShortcut?.((action) => {
      if (!alive) return;
      if (action.kind === "focus_url") {
        requestAnimationFrame(() => {
          urlInputRef.current?.focus();
          urlInputRef.current?.select();
        });
      } else if (action.kind === "find") {
        setFindOpen(true);
        requestAnimationFrame(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        });
      } else if (action.kind === "new_tab") {
        void api
          .open("about:blank", {
            newTab: true,
            conversationId: useStudioStore.getState().activeConversationId,
            cwd: useStudioStore.getState().currentWorkspace,
          })
          .then((next) => {
            if (!alive) return;
            setState(next);
            requestAnimationFrame(() => {
              urlInputRef.current?.focus();
              urlInputRef.current?.select();
            });
          })
          .catch(() => {});
      }
    });
    return () => {
      alive = false;
      off();
      offFind?.();
      offShortcut?.();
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
    if (activeTab?.url && /^https?:\/\//i.test(activeTab.url)) {
      setRecentUrls(saveRecentUrl(activeTab.url));
    }
  }, [activeTab?.tabId, activeTab?.url, urlFocused]);

  useEffect(() => {
    setFindResult(null);
    setPickingElement(false);
    setExpandedReqId(null);
    setReqBodies({});
  }, [activeTabId]);

  useEffect(() => {
    setDialogPrompt(activeTab?.pendingDialog?.defaultPrompt ?? "");
  }, [activeTab?.pendingDialog?.openedAt, activeTab?.pendingDialog?.defaultPrompt]);

  const closeFindBar = useCallback(() => {
    setFindOpen(false);
    setFindResult(null);
    if (api && activeTabId) {
      void api.stopFindInPage?.(activeTabId).catch(() => {});
    }
  }, [api, activeTabId]);

  const triggerFind = useCallback(
    (query: string, opts?: { forward?: boolean; findNext?: boolean }) => {
      if (!api || !activeTabId) return;
      if (!query) {
        setFindResult(null);
        void api.stopFindInPage?.(activeTabId).catch(() => {});
        return;
      }
      void api
        .findInPage?.(query, {
          forward: opts?.forward !== false,
          findNext: opts?.findNext === true,
          tabId: activeTabId,
        })
        .catch(() => {});
    },
    [api, activeTabId],
  );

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
      setNetworkRequests((prev) => {
        const next = res.networkRequests ?? [];
        if (
          prev.length === next.length &&
          (prev.length === 0 ||
            (prev[prev.length - 1]?.id === next[next.length - 1]?.id &&
              prev[prev.length - 1]?.status === next[next.length - 1]?.status))
        ) {
          return prev;
        }
        return next;
      });
    } catch {
      // ignore if tab closed
    }
  }, [api, activeTab]);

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
      const shouldShow = Boolean(
        el && activeTab && !activeTab.poppedOut && !activeTab.crashed && !occluded,
      );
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
      if (el) {
        ro.observe(el);
        // Observe sibling workbench panels (chat / filetree) so horizontal `left` shifts
        // update WebContentsView bounds even when `hostRef`'s own width/height stay unchanged.
        const panelGroup = el.closest("section")?.parentElement?.parentElement;
        if (panelGroup) {
          for (const child of Array.from(panelGroup.children)) {
            if (child instanceof HTMLElement && child !== el) ro.observe(child);
          }
        }
      }
      if (typeof document !== "undefined" && document.body) ro.observe(document.body);
    }
    const onResize = () => schedule(true);
    const onFocus = () => schedule(true);
    const onVisibility = () => {
      if (typeof document !== "undefined" && !document.hidden) schedule(true);
    };
    window.addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("scroll", onResize);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("scroll", onResize);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [
    api,
    syncBounds,
    consoleOpen,
    findOpen,
    hasLoadError,
    isCrashed,
    errorMsg,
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
      const opened = next.tabs.find((t) => t.tabId === next.activeTabId);
      if (opened?.url && /^https?:\/\//i.test(opened.url)) {
        setRecentUrls(saveRecentUrl(opened.url));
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

  const handleToggleDeviceEmulation = async () => {
    if (!api?.setDeviceEmulation || !activeTab) return;
    try {
      const next = await api.setDeviceEmulation(!activeTab.deviceEmulation, activeTab.tabId);
      setState(next);
    } catch {}
  };

  const handleZoom = async (factor: number) => {
    if (!api?.setZoom || !activeTab) return;
    try {
      const next = await api.setZoom(factor, activeTab.tabId);
      setState(next);
    } catch {}
  };

  const handleCopyUrl = async () => {
    const targetUrl = activeTab?.url;
    if (!targetUrl || targetUrl === "about:blank") return;
    try {
      if (window.autumnflow?.workbench?.copyText) {
        await window.autumnflow.workbench.copyText(targetUrl);
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(targetUrl);
      }
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 1600);
    } catch {}
  };

  const handleOpenExternal = async () => {
    if (!api?.openExternal || !activeTab) return;
    try {
      await api.openExternal(activeTab.tabId);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleDevTools = async () => {
    if (!api?.toggleDevTools || !activeTab) return;
    try {
      const next = await api.toggleDevTools(activeTab.tabId);
      setState(next);
    } catch {}
  };

  const handleSendScreenshotToChat = async () => {
    if (!api?.captureScreenshot || !activeTab) return;
    setErrorMsg(null);
    try {
      const shot = await api.captureScreenshot(activeTab.tabId);
      const bin = atob(shot.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const ext = shot.mimeType === "image/png" ? "png" : "jpg";
      const file = new File([bytes], `browser-${activeTab.tabId}.${ext}`, {
        type: shot.mimeType,
      });
      sendDropToComposer({
        files: [file],
        text: `内置浏览器当前页面截图（${shot.url}，${shot.width}×${shot.height}）：`,
      });
      setSentScreenshot(true);
      setTimeout(() => setSentScreenshot(false), 1800);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleElementPicker = async () => {
    if (!api?.pickElement || !activeTab) return;
    if (pickingElement) {
      setPickingElement(false);
      await api.cancelPickElement?.(activeTab.tabId).catch(() => {});
      return;
    }
    setErrorMsg(null);
    setPickingElement(true);
    try {
      const picked = await api.pickElement(activeTab.tabId);
      if (picked) {
        const lines: string[] = [
          `我在内置浏览器（${picked.url}）点选了页面元素：`,
          `- Selector: \`${picked.selector}\` (\`<${picked.tag}>\`, ${picked.rect.width}×${picked.rect.height} at ${picked.rect.x},${picked.rect.y})`,
        ];
        if (picked.text) lines.push(`- 文本: ${JSON.stringify(picked.text)}`);
        const attrPairs = Object.entries(picked.attributes);
        if (attrPairs.length > 0) {
          lines.push(`- 属性: ${attrPairs.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")}`);
        }
        const stylePairs = Object.entries(picked.styles);
        if (stylePairs.length > 0) {
          lines.push(`- 关键样式: ${stylePairs.map(([k, v]) => `${k}: ${v}`).join("; ")}`);
        }
        sendDropToComposer({ text: lines.join("\n") });
        setSentPickedElement(true);
        setTimeout(() => setSentPickedElement(false), 1800);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setPickingElement(false);
    }
  };

  const handleClearSiteData = async () => {
    if (!api?.clearSiteData || !activeTab) return;
    setErrorMsg(null);
    try {
      const next = await api.clearSiteData(activeTab.tabId);
      setState(next);
      setConsoleEntries([]);
      setNetworkErrors([]);
      setNetworkRequests([]);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleProxyMode = async () => {
    if (!api?.setProxyMode) return;
    const nextMode = state.proxy?.mode === "direct" ? "system" : "direct";
    try {
      const next = await api.setProxyMode(nextMode);
      setState(next);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleNetworkBody = async (reqId: number) => {
    if (!api?.getNetworkBody || !activeTab) return;
    if (expandedReqId === reqId) {
      setExpandedReqId(null);
      return;
    }
    setExpandedReqId(reqId);
    if (reqBodies[reqId]?.text !== undefined || reqBodies[reqId]?.loading) return;
    setReqBodies((prev) => ({ ...prev, [reqId]: { loading: true } }));
    try {
      const res = await api.getNetworkBody(reqId, activeTab.tabId);
      setReqBodies((prev) => ({
        ...prev,
        [reqId]: { loading: false, text: res.body || "(空响应体)" },
      }));
    } catch (err) {
      setReqBodies((prev) => ({
        ...prev,
        [reqId]: {
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        },
      }));
    }
  };

  const filteredConsoleEntries = useMemo(() => {
    if (consoleFilter === "network") return [];
    if (consoleFilter === "error") return consoleEntries.filter((e) => e.level === "error");
    if (consoleFilter === "warn") {
      return consoleEntries.filter((e) => e.level === "error" || e.level === "warn");
    }
    return consoleEntries;
  }, [consoleEntries, consoleFilter]);

  const filteredNetworkErrors = useMemo(() => {
    if (consoleFilter === "error" || consoleFilter === "warn") return [];
    return networkErrors;
  }, [networkErrors, consoleFilter]);

  const handleSendDiagnosticsToChat = () => {
    if (!activeTab) return;
    const lines: string[] = [
      `请帮我排查内置浏览器页面的以下报错（${activeTab.url}）：`,
    ];
    if (filteredNetworkErrors.length > 0) {
      lines.push("", "Network Errors:");
      for (const n of filteredNetworkErrors.slice(-15)) {
        lines.push(`- [${n.method} ${n.status ?? "NET"}] ${n.url} — ${n.errorText}`);
      }
    }
    if (filteredConsoleEntries.length > 0) {
      lines.push("", "Console Logs:");
      for (const e of filteredConsoleEntries.slice(-25)) {
        const loc = e.url ? ` (${e.url}${e.line ? `:${e.line}` : ""})` : "";
        lines.push(`- [${e.level.toUpperCase()}] ${e.text}${loc}`);
      }
    }
    sendDropToComposer({ text: lines.join("\n") });
    setSentDiagnostics(true);
    setTimeout(() => setSentDiagnostics(false), 1800);
  };

  const handlePaneKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "f" && activeTab && api?.findInPage) {
      e.preventDefault();
      setFindOpen(true);
      requestAnimationFrame(() => {
        findInputRef.current?.focus();
        findInputRef.current?.select();
      });
    } else if (mod && e.key.toLowerCase() === "l") {
      e.preventDefault();
      urlInputRef.current?.focus();
      urlInputRef.current?.select();
    } else if (e.key === "Escape" && findOpen) {
      e.preventDefault();
      closeFindBar();
    }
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
  const currentZoom = activeTab?.zoomFactor ?? 1;
  const viewportFitScale = activeTab?.viewportFitScale ?? 1;
  const effectiveViewport = activeTab?.effectiveViewport ?? null;
  const showViewportBadge = Boolean(
    activeTab &&
      effectiveViewport &&
      (activeTab.viewportPreset !== "desktop" ||
        activeTab.customViewport ||
        activeTab.deviceEmulation ||
        viewportFitScale < 0.999),
  );
  const hasRealUrl = Boolean(activeTab?.url && activeTab.url !== "about:blank");
  const activeFindMatches =
    findResult && findResult.tabId === activeTabId ? findResult : null;
  const quickLaunchUrls = Array.from(
    new Set([...recentUrls, "http://localhost:5173", "http://localhost:3000"]),
  ).slice(0, 6);

  return (
    <div
      className="flex h-full flex-col bg-background text-foreground select-none outline-none"
      onKeyDown={handlePaneKeyDown}
    >
      {/* Sub-tabs strip when >= 1 tab in scope or other sessions have open tabs */}
      {(visibleTabs.length > 0 || otherTabs.length > 0) && (
        <div
          className="flex h-7 shrink-0 items-center gap-1 overflow-x-auto border-b border-border bg-muted/30 px-1.5 text-[11px]"
          onDoubleClick={(e) => {
            if (e.target === e.currentTarget) {
              void handleOpenUrl("about:blank", true);
            }
          }}
        >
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
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    void api.closeTab(tab.tabId).then(setState).catch(() => {});
                  }
                }}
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
                {tab.crashed || tab.loadError ? (
                  <AlertTriangle className="h-3 w-3 shrink-0 text-destructive" />
                ) : (
                  <Globe className={cn("h-3 w-3 shrink-0", tab.loading && "animate-spin text-primary")} />
                )}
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

      {/* Navigation + Viewport + Zoom + Diagnostics Toolbar */}
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border px-2">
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
            onClick={(e) =>
              activeTab &&
              void api
                .navigate(
                  activeTab.loading ? "stop" : e.shiftKey ? "hard_reload" : "reload",
                  activeTab.tabId,
                )
                .then(setState)
            }
            title={
              activeTab?.loading
                ? "停止加载"
                : "刷新 (Ctrl+R) · Shift+点击 强制忽略缓存刷新 (Ctrl+Shift+R)"
            }
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-35"
          >
            {activeTab?.loading ? (
              <Square className="h-3 w-3 fill-current" />
            ) : (
              <RotateCw className="h-3.5 w-3.5" />
            )}
          </button>
        </div>

        <form
          className="relative flex-1 min-w-0"
          onSubmit={(e) => {
            e.preventDefault();
            void handleOpenUrl();
          }}
        >
          <input
            ref={urlInputRef}
            type="text"
            value={urlInput}
            onFocus={() => setUrlFocused(true)}
            onBlur={() => setUrlFocused(false)}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="输入网址（如 http://localhost:5173 或 https://...）后按回车"
            spellCheck={false}
            aria-label="内置浏览器地址栏"
            className={cn(
              "h-7 w-full rounded-md border border-border bg-muted/40 pl-2.5 font-mono text-xs text-foreground outline-none focus:border-ring focus:bg-background",
              hasRealUrl ? "pr-7" : "pr-2.5",
            )}
          />
          {hasRealUrl && (
            <button
              type="button"
              onClick={() => void handleCopyUrl()}
              title={copiedUrl ? "已复制网址" : "复制当前网址"}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              {copiedUrl ? (
                <Check className="h-3 w-3 text-success" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
            </button>
          )}
        </form>

        {/* Viewport Presets & Mobile Device Emulation */}
        {activeTab && (
          <div className="hidden sm:flex items-center gap-0.5 rounded-md border border-border p-0.5 text-muted-foreground">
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
                  activeTab.viewportPreset === id && !activeTab.customViewport
                    ? "bg-accent text-foreground"
                    : "hover:text-foreground",
                )}
              >
                <Icon className="h-3.5 w-3.5" />
              </button>
            ))}
            {api.setDeviceEmulation && (
              <>
                <span className="mx-0.5 h-3.5 w-px bg-border" />
                <button
                  type="button"
                  title={
                    activeTab.deviceEmulation
                      ? "关闭真实移动设备模拟（Touch + 移动 UA + 标准机屏高）"
                      : "开启真实移动设备模拟（Touch + 移动 UA + 标准机屏高）"
                  }
                  onClick={() => void handleToggleDeviceEmulation()}
                  className={cn(
                    "rounded p-1 transition-colors",
                    activeTab.deviceEmulation
                      ? "bg-primary/15 text-primary"
                      : "hover:text-foreground",
                  )}
                >
                  <Hand className="h-3.5 w-3.5" />
                </button>
              </>
            )}
            {showViewportBadge && effectiveViewport && (
              <span
                title={
                  viewportFitScale < 0.999
                    ? `当前逻辑视口 ${effectiveViewport.width}×${effectiveViewport.height}，已按 ${Math.round(viewportFitScale * 100)}% 缩放以完整适配当前面板`
                    : `当前逻辑视口 ${effectiveViewport.width}×${effectiveViewport.height}`
                }
                className="hidden xl:inline-flex items-center rounded bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground tabular-nums"
              >
                {effectiveViewport.width}×{effectiveViewport.height}
                {viewportFitScale < 0.999 ? ` · ${Math.round(viewportFitScale * 100)}%` : ""}
              </span>
            )}
          </div>
        )}

        {/* Per-page Zoom Controls */}
        {activeTab && api.setZoom && (
          <div className="hidden lg:flex items-center rounded-md border border-border p-0.5 text-muted-foreground">
            <button
              type="button"
              onClick={() => void handleZoom(nextZoomStep(currentZoom, "out"))}
              disabled={currentZoom <= ZOOM_STEPS[0]}
              title="缩小页面"
              className="rounded p-1 hover:bg-accent hover:text-foreground disabled:opacity-35"
            >
              <Minus className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={() => void handleZoom(1)}
              title="重置页面缩放为 100%"
              className="min-w-9 rounded px-1 py-0.5 font-mono text-[10px] tabular-nums hover:bg-accent hover:text-foreground"
            >
              {Math.round(currentZoom * 100)}%
            </button>
            <button
              type="button"
              onClick={() => void handleZoom(nextZoomStep(currentZoom, "in"))}
              disabled={currentZoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]}
              title="放大页面"
              className="rounded p-1 hover:bg-accent hover:text-foreground disabled:opacity-35"
            >
              <Plus className="h-3 w-3" />
            </button>
          </div>
        )}

        {/* 1-Click Send Screenshot & Pick Element to Chat */}
        {activeTab && hasRealUrl && api.captureScreenshot && (
          <button
            type="button"
            onClick={() => void handleSendScreenshotToChat()}
            title="截取当前画面发给左侧对话"
            className={cn(
              "rounded-md border border-border p-1.5 transition-colors",
              sentScreenshot
                ? "border-success/40 bg-success/10 text-success"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            {sentScreenshot ? <Check className="h-3.5 w-3.5" /> : <Camera className="h-3.5 w-3.5" />}
          </button>
        )}

        {activeTab && hasRealUrl && api.pickElement && (
          <button
            type="button"
            onClick={() => void handleToggleElementPicker()}
            title={
              pickingElement
                ? "正在取元素：点击页面任意元素发给对话（再点或按 Esc 取消）"
                : "点选页面元素（选择器 + 尺寸 + 样式）发给对话"
            }
            className={cn(
              "rounded-md border border-border p-1.5 transition-colors",
              pickingElement
                ? "border-primary/40 bg-primary/15 text-primary"
                : sentPickedElement
                  ? "border-success/40 bg-success/10 text-success"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            {sentPickedElement ? (
              <Check className="h-3.5 w-3.5" />
            ) : (
              <Crosshair className="h-3.5 w-3.5" />
            )}
          </button>
        )}

        {/* Clear Site Cookies / Storage & Hard Reload */}
        {activeTab && hasRealUrl && api.clearSiteData && (
          <button
            type="button"
            onClick={() => void handleClearSiteData()}
            title="清理当前站点 Cookie / 缓存并强制刷新"
            className="hidden md:inline-flex rounded-md border border-border p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
          >
            <Eraser className="h-3.5 w-3.5" />
          </button>
        )}

        {/* Find in Page */}
        {activeTab && api.findInPage && (
          <button
            type="button"
            onClick={() => {
              if (findOpen) {
                closeFindBar();
              } else {
                setFindOpen(true);
                requestAnimationFrame(() => {
                  findInputRef.current?.focus();
                  findInputRef.current?.select();
                });
              }
            }}
            title="页内查找 (Ctrl+F)"
            className={cn(
              "rounded-md border border-border p-1.5 text-muted-foreground transition-colors",
              findOpen ? "bg-accent text-foreground" : "hover:bg-accent hover:text-foreground",
            )}
          >
            <Search className="h-3.5 w-3.5" />
          </button>
        )}

        {/* DevTools Toggle */}
        {activeTab && api.toggleDevTools && (
          <button
            type="button"
            onClick={() => void handleToggleDevTools()}
            title={activeTab.devtoolsOpen ? "关闭开发者工具" : "打开开发者工具 (DevTools)"}
            className={cn(
              "rounded-md border border-border p-1.5 transition-colors",
              activeTab.devtoolsOpen
                ? "border-primary/30 bg-primary/15 text-primary"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            <Code2 className="h-3.5 w-3.5" />
          </button>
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

        {/* Open in System Browser */}
        {activeTab && api.openExternal && hasRealUrl && (
          <button
            type="button"
            onClick={() => void handleOpenExternal()}
            title="在系统默认浏览器中打开"
            className="rounded-md border border-border p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
          >
            <ArrowUpRight className="h-3.5 w-3.5" />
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

      {/* In-page Find Bar */}
      {findOpen && activeTab && (
        <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-border bg-muted/30 px-2.5 text-xs">
          <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <input
            ref={findInputRef}
            type="text"
            value={findQuery}
            onChange={(e) => {
              const next = e.target.value;
              setFindQuery(next);
              triggerFind(next, { forward: true, findNext: false });
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                triggerFind(findQuery, { forward: !e.shiftKey, findNext: true });
              } else if (e.key === "Escape") {
                e.preventDefault();
                closeFindBar();
              }
            }}
            placeholder="在当前页面中查找…"
            aria-label="页内查找"
            className="h-6 flex-1 min-w-0 rounded border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
          />
          {findQuery && (
            <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
              {activeFindMatches
                ? `${activeFindMatches.matches > 0 ? activeFindMatches.activeMatchOrdinal : 0}/${activeFindMatches.matches}`
                : "…"}
            </span>
          )}
          <button
            type="button"
            disabled={!findQuery}
            onClick={() => triggerFind(findQuery, { forward: false, findNext: true })}
            title="上一个匹配 (Shift+Enter)"
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-35"
          >
            <ChevronUp className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={!findQuery}
            onClick={() => triggerFind(findQuery, { forward: true, findNext: true })}
            title="下一个匹配 (Enter)"
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-35"
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={closeFindBar}
            title="关闭查找 (Esc)"
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Pending Native JS Dialog Banner (alert / confirm / prompt) */}
      {activeTab?.pendingDialog && api.handleDialog && (
        <div className="flex shrink-0 items-center gap-2 border-b border-primary/30 bg-primary/10 px-3 py-1.5 text-xs text-foreground">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span className="truncate font-medium">
            页面 {activeTab.pendingDialog.type} 弹窗：{activeTab.pendingDialog.message || "(空内容)"}
          </span>
          {activeTab.pendingDialog.type === "prompt" && (
            <input
              type="text"
              value={dialogPrompt}
              onChange={(e) => setDialogPrompt(e.target.value)}
              placeholder="输入回复文本…"
              className="h-6 w-36 rounded border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
            />
          )}
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {activeTab.pendingDialog.type !== "alert" && (
              <button
                type="button"
                onClick={() =>
                  void api.handleDialog?.(false, { tabId: activeTab.tabId }).then(setState)
                }
                className="rounded-md border border-border bg-background px-2 py-0.5 text-[11px] text-foreground hover:bg-accent"
              >
                取消
              </button>
            )}
            <button
              type="button"
              onClick={() =>
                void api
                  .handleDialog?.(true, {
                    promptText:
                      activeTab.pendingDialog?.type === "prompt" ? dialogPrompt : undefined,
                    tabId: activeTab.tabId,
                  })
                  .then(setState)
              }
              className="rounded-md bg-primary px-2.5 py-0.5 text-[11px] font-medium text-primary-foreground hover:bg-primary/90"
            >
              确定
            </button>
          </div>
        </div>
      )}

      {/* Human Takeover Banner */}
      {showHumanBanner && (
        <div className="flex shrink-0 items-center gap-2 border-b border-warning/30 bg-warning/10 px-3 py-1.5 text-xs text-foreground">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warning" />
          <span className="flex-1 truncate">
            需要你手动操作：{state.pauseReason || "请直接在下方页面中完成登录或验证"}
          </span>
          {activeTab && !activeTab.poppedOut && (
            <button
              type="button"
              onClick={() => void api.togglePopout(activeTab.tabId).then(setState)}
              title="弹出到独立大窗口完成登录或验证"
              className="flex shrink-0 items-center gap-1 rounded-md border border-border bg-background/80 px-2 py-1 text-[11px] text-foreground hover:bg-accent"
            >
              <ExternalLink className="h-3 w-3" />
              <span>独立窗口</span>
            </button>
          )}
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

      {/* Persistent Main-frame Load Error Banner */}
      {hasLoadError && activeTab?.loadError && (
        <div className="flex shrink-0 items-center gap-2 border-b border-destructive/30 bg-destructive/10 px-3 py-1.5 text-[11px] text-destructive">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="flex-1 truncate">
            页面加载失败 ({activeTab.loadError.code})：{activeTab.loadError.description}
          </span>
          <button
            type="button"
            onClick={() => void api.navigate("reload", activeTab.tabId).then(setState)}
            className="shrink-0 rounded border border-destructive/40 bg-background/80 px-2 py-0.5 text-[11px] text-foreground hover:bg-accent"
          >
            重试
          </button>
          {api.openExternal && hasRealUrl && (
            <button
              type="button"
              onClick={() => void handleOpenExternal()}
              className="shrink-0 rounded border border-border bg-background/80 px-2 py-0.5 text-[11px] text-foreground hover:bg-accent"
            >
              系统浏览器打开
            </button>
          )}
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
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1 max-w-lg">
              {quickLaunchUrls.map((url) => {
                const label = url.replace(/^https?:\/\//i, "").replace(/\/$/, "");
                return (
                  <button
                    key={url}
                    type="button"
                    onClick={() => void handleOpenUrl(url)}
                    title={url}
                    className="max-w-56 truncate rounded-md border border-border bg-background px-2.5 py-1 font-mono text-xs text-foreground hover:bg-accent"
                  >
                    {label}
                  </button>
                );
              })}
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
        ) : activeTab.crashed ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
            <AlertTriangle className="h-8 w-8 text-destructive/80" />
            <div className="space-y-1">
              <p className="text-sm font-medium text-foreground">当前网页渲染进程异常退出</p>
              <p className="font-mono text-xs text-muted-foreground">
                reason: {activeTab.crashed.reason} (exitCode={activeTab.crashed.exitCode})
              </p>
              <p className="font-mono text-[11px] text-muted-foreground/80 max-w-md truncate">
                {activeTab.url}
              </p>
            </div>
            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => void api.navigate("reload", activeTab.tabId).then(setState)}
                className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
              >
                重新加载页面
              </button>
              {api.openExternal && hasRealUrl && (
                <button
                  type="button"
                  onClick={() => void handleOpenExternal()}
                  className="rounded-md border border-border bg-background px-3 py-1.5 text-xs text-foreground hover:bg-accent"
                >
                  在系统浏览器打开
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

      {/* Compact Downloads Strip */}
      {state.downloads && state.downloads.length > 0 && (
        <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-t border-border bg-muted/30 px-2.5 py-1 text-[11px]">
          <Download className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          {state.downloads.slice(0, 4).map((dl) => {
            const pct =
              dl.totalBytes > 0
                ? Math.min(100, Math.round((dl.receivedBytes / dl.totalBytes) * 100))
                : null;
            return (
              <div
                key={dl.id}
                className="flex shrink-0 items-center gap-1 rounded border border-border bg-background px-2 py-0.5"
                title={dl.savePath}
              >
                <button
                  type="button"
                  disabled={dl.state !== "completed"}
                  onClick={() => void api.openDownload?.(dl.id).catch(() => {})}
                  className="max-w-40 truncate text-foreground hover:underline disabled:no-underline disabled:opacity-80"
                >
                  {dl.filename}
                </button>
                <span
                  className={cn(
                    "font-mono text-[10px] tabular-nums",
                    dl.state === "completed"
                      ? "text-success"
                      : dl.state === "progressing"
                        ? "text-primary"
                        : "text-destructive",
                  )}
                >
                  {dl.state === "completed"
                    ? "完成"
                    : dl.state === "progressing"
                      ? pct !== null
                        ? `${pct}%`
                        : "下载中"
                      : dl.state === "cancelled"
                        ? "已取消"
                        : "失败"}
                </span>
                {dl.state === "completed" && (
                  <>
                    <button
                      type="button"
                      onClick={() => void api.revealDownload?.(dl.id)}
                      title="在文件管理器中显示"
                      className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      <FolderOpen className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        sendDropToComposer({
                          text: `浏览器刚下载的文件路径：\`${dl.savePath}\``,
                        })
                      }
                      title="把文件路径发给对话"
                      className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      <MessageSquareShare className="h-3 w-3" />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => void api.dismissDownload?.(dl.id).then(setState)}
                  title="关闭下载记录"
                  className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </div>
            );
          })}
          {state.downloads.length > 1 && (
            <button
              type="button"
              onClick={() => void api.dismissDownload?.().then(setState)}
              className="ml-auto shrink-0 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              清空
            </button>
          )}
        </div>
      )}

      {/* Collapsible Console & Network Diagnostics Drawer */}
      {consoleOpen && activeTab && (
        <div className="flex h-48 shrink-0 flex-col border-t border-border bg-background select-text">
          <div className="flex h-7 shrink-0 items-center justify-between gap-2 border-b border-border px-2.5 text-[11px] text-muted-foreground">
            <div className="flex items-center gap-1">
              {(
                [
                  { id: "all", label: `全部 (${consoleEntries.length + networkErrors.length})` },
                  {
                    id: "error",
                    label: `错误 (${consoleEntries.filter((e) => e.level === "error").length})`,
                  },
                  {
                    id: "warn",
                    label: `警告 (${consoleEntries.filter((e) => e.level === "error" || e.level === "warn").length})`,
                  },
                  {
                    id: "network",
                    label: `网络 (${networkRequests.length > 0 ? networkRequests.length : networkErrors.length})`,
                  },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setConsoleFilter(tab.id)}
                  className={cn(
                    "rounded px-1.5 py-0.5 text-[10px] transition-colors",
                    consoleFilter === tab.id
                      ? "bg-accent text-foreground font-medium"
                      : "hover:bg-accent/60 hover:text-foreground",
                  )}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-1">
              {api.setProxyMode && state.proxy && (
                <button
                  type="button"
                  onClick={() => void handleToggleProxyMode()}
                  title={
                    state.proxy.mode === "direct"
                      ? "当前为直连模式，点击切回跟随系统代理"
                      : `当前：${state.proxy.summary}，点击切换为直连（排查代理分流/连接失败）`
                  }
                  className={cn(
                    "inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] transition-colors",
                    state.proxy.mode === "direct"
                      ? "border-warning/40 bg-warning/10 text-warning"
                      : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
                  )}
                >
                  <Network className="h-3 w-3" />
                  <span className="max-w-36 truncate">{state.proxy.summary}</span>
                </button>
              )}
              {(filteredConsoleEntries.length > 0 || filteredNetworkErrors.length > 0) && (
                <button
                  type="button"
                  onClick={handleSendDiagnosticsToChat}
                  title="将当前筛选的浏览器报错发送到对话框让 Agent 排查"
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] hover:bg-accent hover:text-foreground transition-colors"
                >
                  {sentDiagnostics ? (
                    <>
                      <Check className="h-3 w-3 text-success" />
                      <span className="text-success">已发送</span>
                    </>
                  ) : (
                    <>
                      <MessageSquareShare className="h-3 w-3" />
                      <span>发给对话</span>
                    </>
                  )}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  void api.clearConsole(activeTab.tabId).then(setState);
                  setConsoleEntries([]);
                  setNetworkErrors([]);
                  setNetworkRequests([]);
                  setExpandedReqId(null);
                  setReqBodies({});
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
            {consoleFilter === "network" ? (
              networkRequests.length > 0 ? (
                networkRequests.map((r) => {
                  const isErr = r.status === null || r.status >= 400;
                  const canInspect = Boolean(r.cdpRequestId && api.getNetworkBody);
                  const isExpanded = expandedReqId === r.id;
                  const bodyState = reqBodies[r.id];
                  return (
                    <div
                      key={`req-${r.id}`}
                      className={cn(
                        "rounded px-2 py-0.5 break-all",
                        isErr
                          ? "bg-destructive/10 text-destructive"
                          : "text-muted-foreground",
                      )}
                    >
                      <div
                        role={canInspect ? "button" : undefined}
                        tabIndex={canInspect ? 0 : undefined}
                        onClick={canInspect ? () => void handleToggleNetworkBody(r.id) : undefined}
                        onKeyDown={
                          canInspect
                            ? (e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  void handleToggleNetworkBody(r.id);
                                }
                              }
                            : undefined
                        }
                        className={cn(canInspect && "cursor-pointer hover:underline")}
                        title={canInspect ? "点击查看或收起响应体" : undefined}
                      >
                        <span className="font-semibold mr-1.5">
                          [#{r.id} {r.method} {r.status ?? "NET"}]
                        </span>
                        {r.resourceType && (
                          <span className="opacity-70 mr-1.5">[{r.resourceType}]</span>
                        )}
                        <span>{r.url}</span>
                        {typeof r.durationMs === "number" && (
                          <span className="opacity-60 ml-1.5">{r.durationMs}ms</span>
                        )}
                        {r.errorText && <span className="ml-1.5">— {r.errorText}</span>}
                      </div>
                      {isExpanded && bodyState && (
                        <div className="mt-1 rounded border border-border bg-muted/40 p-1.5 text-[10px] text-foreground">
                          {bodyState.loading ? (
                            <span className="text-muted-foreground">正在读取响应体…</span>
                          ) : bodyState.error ? (
                            <span className="text-destructive">{bodyState.error}</span>
                          ) : (
                            <div className="space-y-1">
                              <div className="flex items-center justify-between text-muted-foreground">
                                <span>{r.mimeType || "response body"}</span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    sendDropToComposer({
                                      text: `接口 \`${r.method} ${r.url}\` (${r.status ?? "ERR"}) 响应体：\n\`\`\`\n${(bodyState.text || "").slice(0, 3000)}\n\`\`\``,
                                    })
                                  }
                                  className="inline-flex items-center gap-1 rounded px-1 py-0.5 hover:bg-accent hover:text-foreground"
                                >
                                  <MessageSquareShare className="h-2.5 w-2.5" />
                                  <span>发给对话</span>
                                </button>
                              </div>
                              <pre className="max-h-28 overflow-auto whitespace-pre-wrap break-all font-mono">
                                {bodyState.text}
                              </pre>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              ) : filteredNetworkErrors.length > 0 ? (
                filteredNetworkErrors.map((n) => (
                  <div key={`net-${n.id}`} className="rounded bg-destructive/10 px-2 py-1 text-destructive">
                    <span className="font-semibold">
                      [{n.method} {n.status ?? "NET"}]
                    </span>{" "}
                    {n.url} — {n.errorText}
                  </div>
                ))
              ) : (
                <div className="text-muted-foreground/70">当前筛选条件下暂无网络请求记录。</div>
              )
            ) : (
              <>
                {filteredConsoleEntries.length === 0 && filteredNetworkErrors.length === 0 && (
                  <div className="text-muted-foreground/70">当前筛选条件下暂无控制台日志或网络报错。</div>
                )}
                {filteredNetworkErrors.map((n) => (
                  <div key={`net-${n.id}`} className="rounded bg-destructive/10 px-2 py-1 text-destructive">
                    <span className="font-semibold">
                      [{n.method} {n.status ?? "NET"}]
                    </span>{" "}
                    {n.url} — {n.errorText}
                  </div>
                ))}
                {filteredConsoleEntries.map((entry) => (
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
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default BrowserPane;
