/**
 * 工作台 UI 状态：侧栏 / 文件树 / 设置 / 命令面板开关，以及编辑器标签页。
 * 标签页语义同 VS Code：单击文件 = 预览标签（斜体，下一次预览会替换它），
 * 双击或开始编辑 = 固定。dirty = text !== savedText。
 */
import { create } from "zustand";
import { normalizeCwd } from "@/lib/threads";

export const BROWSER_TAB_ID = "__workbench_browser__";
export const DEFAULT_WORKSPACE_KEY = "__default__";

export function toWorkspaceKey(cwd?: string | null): string {
  const normalized = normalizeCwd(cwd);
  return normalized || DEFAULT_WORKSPACE_KEY;
}

export interface WorkspaceTabBucket {
  tabs: EditorTab[];
  activeId: string | null;
}

export interface OpenBrowserTabOptions {
  /** Originating workspace directory path (routes into that workspace's tab bucket). */
  cwd?: string | null;
  /** Originating conversation ID (associates the browser tab with that session). */
  conversationId?: number | null;
  /** Specific Electron browser tab ID to remember for that session. */
  tabId?: string | null;
  /** Currently active conversation in this window (prevents same-workspace background hijack). */
  activeConversationId?: number | null;
  /** True when triggered by an agent MCP tool call rather than an explicit user click. */
  fromAgent?: boolean;
}

export function toBrowserConversationKey(
  conversationId: number | null | undefined,
  workspaceKey: string,
): string {
  return conversationId != null ? String(conversationId) : `draft:${workspaceKey}`;
}

function makeBrowserEditorTab(): EditorTab {
  return {
    id: BROWSER_TAB_ID,
    path: "内置浏览器",
    kind: "browser",
    text: "",
    savedText: "",
    mtimeMs: null,
    preview: false,
  };
}

export interface EditorTab {
  /** Include the workspace so identical relative paths cannot share an editor buffer. */
  id: string;
  cwd?: string;
  path: string;
  kind: "file" | "diff" | "browser";
  text: string;
  savedText: string;
  mtimeMs: number | null;
  preview: boolean;
  loading?: boolean;
  error?: string;
  /** 磁盘上的新内容（外部 / AI 修改了，但本地有未保存改动）→ 冲突条 */
  conflict?: { text: string; mtimeMs: number } | null;
  /** AI / 外部修改后自动重载时，新增或修改的行（1-based），短暂高亮 */
  flashLines?: number[];
  flashAt?: number;
  /** 视图：Markdown 只读渲染 / 可视化编辑 / HTML & SVG 预览 / 源码 / 笔记本 / 媒体（图片/PDF/音视频） / 2GB 分块大文件视图 */
  view?: "preview" | "wysiwyg" | "source" | "notebook" | "media" | "large";
  /** 超过 2MB（最高 2GB）的大文件标记：只读流式/分块加载，不把全量内容装进内存 */
  largeFile?: boolean;
  /** 工作区只读流式预览挂载令牌（供原生 HTML / 音视频 / PDF 零缓冲流式预览） */
  mountToken?: string;
  /** 二进制预览（图片 / PDF）生成的 blob URL */
  mediaUrl?: string;
  /** 媒体 / 原始文件 MIME 类型 */
  mimeType?: string;
  /** 原始文件字节大小 */
  fileSize?: number;
  /** 是否来自当前工作区之外的本地关联目录（如同级文档仓） */
  external?: boolean;
  /** 磁盘文件的行尾换行符（Windows 为 \r\n，Linux/macOS 为 \n），保存时恢复原样以防 Git 产生全局 diff */
  eol?: "\r\n" | "\n";
  /** 保存请求在途（RTT 内 UI 转“保存中”，同 tab 并发保存合并，不静默吞） */
  saving?: boolean;
}

export type SettingsTab = "general" | "appearance" | "notifications" | "gateway" | "about";

interface WorkbenchState {
  sidebarOpen: boolean;
  fileTreeOpen: boolean;
  defaultFileTreeOpen: boolean;
  fileTreeByWorkspace: Record<string, boolean>;
  activeWorkspaceKey: string;
  workspaceTabs: Record<string, WorkspaceTabBucket>;
  /** Last selected/opened built-in browser tab ID per conversation (or draft workspace). */
  browserTabByConversation: Record<string, string>;
  /** Background conversations in the same workspace waiting to surface the browser tab when focused. */
  pendingBrowserByConversation: Record<string, boolean>;
  /** Reference count of active overlays/modals/floating terminals occluding the native WebContentsView. */
  browserOcclusionCount: number;
  settingsOpen: boolean;
  settingsTab: SettingsTab;
  paletteOpen: boolean;
  paletteQuery: string;
  workspacePickerOpen: boolean;
  workspacePickerDistro: string | null;
  workspacePickerInitialPath: string | null;
  workspacePickerTitle: string | null;
  workspacePickerConfirmLabel: string | null;
  workspacePickerOnSelect: ((path: string) => void) | null;
  tabs: EditorTab[];
  activeId: string | null;
  setActiveWorkspace: (cwd?: string | null) => void;
  setSidebarOpen: (v: boolean) => void;
  setFileTreeOpen: (v: boolean) => void;
  pushBrowserOcclusion: () => void;
  popBrowserOcclusion: () => void;
  openSettings: (tab?: SettingsTab) => void;
  closeSettings: () => void;
  setPaletteOpen: (v: boolean, query?: string) => void;
  openWorkspacePicker: (opts?: {
    distro?: string | null;
    initialPath?: string | null;
    title?: string | null;
    confirmLabel?: string | null;
    onSelect?: (path: string) => void;
  }) => void;
  closeWorkspacePicker: () => void;
  openTab: (tab: Omit<EditorTab, "preview"> & { preview?: boolean }) => void;
  openBrowserTab: (opts?: OpenBrowserTabOptions) => void;
  setConversationBrowserTab: (
    conversationId: number | null | undefined,
    tabId: string | null,
    workspaceKey?: string,
  ) => void;
  consumePendingBrowserForConversation: (conversationId: number | null | undefined) => void;
  patchTab: (id: string, patch: Partial<EditorTab>) => void;
  pinTab: (id: string) => void;
  closeTab: (id: string) => void;
  closeOthers: (id: string) => void;
  closeAll: () => void;
  setActive: (id: string) => void;
}

const PREFS_KEY = "acp_workbench_prefs_v1";
const MAX_STORED_WORKSPACE_PREFS = 100;

interface PersistedPrefs {
  sidebarOpen: boolean;
  fileTreeOpen: boolean;
  fileTreeByWorkspace: Record<string, boolean>;
}

function loadPrefs(): PersistedPrefs {
  try {
    const d = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") as Partial<PersistedPrefs> | null;
    const rawMap = d?.fileTreeByWorkspace;
    const fileTreeByWorkspace: Record<string, boolean> = {};
    if (rawMap && typeof rawMap === "object") {
      for (const [k, v] of Object.entries(rawMap)) {
        if (typeof v === "boolean") fileTreeByWorkspace[k] = v;
      }
    }
    return {
      sidebarOpen: d?.sidebarOpen !== false,
      fileTreeOpen: d?.fileTreeOpen === true,
      fileTreeByWorkspace,
    };
  } catch {
    return { sidebarOpen: true, fileTreeOpen: false, fileTreeByWorkspace: {} };
  }
}

function savePrefs(p: PersistedPrefs) {
  try {
    const keys = Object.keys(p.fileTreeByWorkspace);
    let fileTreeByWorkspace = p.fileTreeByWorkspace;
    if (keys.length > MAX_STORED_WORKSPACE_PREFS) {
      fileTreeByWorkspace = Object.fromEntries(
        keys.slice(-MAX_STORED_WORKSPACE_PREFS).map((k) => [k, p.fileTreeByWorkspace[k]!]),
      );
    }
    localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({
        sidebarOpen: p.sidebarOpen,
        fileTreeOpen: p.fileTreeOpen,
        fileTreeByWorkspace,
      }),
    );
  } catch {}
}

function commitActiveBucket(
  s: WorkbenchState,
  tabs: EditorTab[],
  activeId: string | null,
): Pick<WorkbenchState, "tabs" | "activeId" | "workspaceTabs"> {
  return {
    tabs,
    activeId,
    workspaceTabs: {
      ...s.workspaceTabs,
      [s.activeWorkspaceKey]: { tabs, activeId },
    },
  };
}

const normalizeEol = (s: string) => (s ? s.replace(/\r\n/g, "\n") : s);

function revokeTabMedia(tab: EditorTab | undefined): void {
  if (tab?.mediaUrl?.startsWith("blob:") && typeof URL.revokeObjectURL === "function") {
    URL.revokeObjectURL(tab.mediaUrl);
  }
}

export const isDirty = (t: EditorTab) =>
  t.kind === "file" && !t.loading && !t.largeFile && normalizeEol(t.text) !== normalizeEol(t.savedText);

const initialPrefs = loadPrefs();

export const useWorkbenchStore = create<WorkbenchState>((set, get) => ({
  sidebarOpen: initialPrefs.sidebarOpen,
  fileTreeOpen: initialPrefs.fileTreeOpen,
  defaultFileTreeOpen: initialPrefs.fileTreeOpen,
  fileTreeByWorkspace: initialPrefs.fileTreeByWorkspace,
  activeWorkspaceKey: DEFAULT_WORKSPACE_KEY,
  workspaceTabs: {},
  browserTabByConversation: {},
  pendingBrowserByConversation: {},
  browserOcclusionCount: 0,
  settingsOpen: false,
  settingsTab: "general",
  paletteOpen: false,
  paletteQuery: "",
  workspacePickerOpen: false,
  workspacePickerDistro: null,
  workspacePickerInitialPath: null,
  workspacePickerTitle: null,
  workspacePickerConfirmLabel: null,
  workspacePickerOnSelect: null,
  tabs: [],
  activeId: null,
  setActiveWorkspace: (cwd) =>
    set((s) => {
      const nextKey = toWorkspaceKey(cwd);
      if (nextKey === s.activeWorkspaceKey) return s;
      const workspaceTabs: Record<string, WorkspaceTabBucket> = {
        ...s.workspaceTabs,
        [s.activeWorkspaceKey]: { tabs: s.tabs, activeId: s.activeId },
      };
      const restored = workspaceTabs[nextKey] ?? { tabs: [], activeId: null };
      const nextFileTreeOpen =
        nextKey === DEFAULT_WORKSPACE_KEY
          ? s.defaultFileTreeOpen
          : (s.fileTreeByWorkspace[nextKey] ?? s.defaultFileTreeOpen);
      return {
        activeWorkspaceKey: nextKey,
        workspaceTabs,
        tabs: restored.tabs,
        activeId: restored.activeId,
        fileTreeOpen: nextFileTreeOpen,
      };
    }),
  setSidebarOpen: (v) => {
    set({ sidebarOpen: v });
    const curr = get();
    savePrefs({
      sidebarOpen: v,
      fileTreeOpen: curr.defaultFileTreeOpen,
      fileTreeByWorkspace: curr.fileTreeByWorkspace,
    });
  },
  setFileTreeOpen: (v) => {
    const curr = get();
    if (curr.activeWorkspaceKey === DEFAULT_WORKSPACE_KEY) {
      set({ fileTreeOpen: v, defaultFileTreeOpen: v });
      savePrefs({
        sidebarOpen: curr.sidebarOpen,
        fileTreeOpen: v,
        fileTreeByWorkspace: curr.fileTreeByWorkspace,
      });
      return;
    }
    const fileTreeByWorkspace = { ...curr.fileTreeByWorkspace, [curr.activeWorkspaceKey]: v };
    set({ fileTreeOpen: v, fileTreeByWorkspace });
    savePrefs({
      sidebarOpen: curr.sidebarOpen,
      fileTreeOpen: curr.defaultFileTreeOpen,
      fileTreeByWorkspace,
    });
  },
  pushBrowserOcclusion: () =>
    set((s) => ({ browserOcclusionCount: s.browserOcclusionCount + 1 })),
  popBrowserOcclusion: () =>
    set((s) => ({ browserOcclusionCount: Math.max(0, s.browserOcclusionCount - 1) })),
  openSettings: (tab = "general") => set({ settingsOpen: true, settingsTab: tab }),
  closeSettings: () => set({ settingsOpen: false }),
  setPaletteOpen: (v, query = "") => set({ paletteOpen: v, paletteQuery: query }),
  openWorkspacePicker: (opts) =>
    set({
      workspacePickerOpen: true,
      workspacePickerDistro: opts?.distro ?? null,
      workspacePickerInitialPath: opts?.initialPath ?? null,
      workspacePickerTitle: opts?.title ?? null,
      workspacePickerConfirmLabel: opts?.confirmLabel ?? null,
      workspacePickerOnSelect: opts?.onSelect ?? null,
    }),
  closeWorkspacePicker: () =>
    set({
      workspacePickerOpen: false,
      workspacePickerDistro: null,
      workspacePickerInitialPath: null,
      workspacePickerTitle: null,
      workspacePickerConfirmLabel: null,
      workspacePickerOnSelect: null,
    }),
  openTab: (tab) =>
    set((s) => {
      const existing = s.tabs.find((t) => t.id === tab.id);
      if (existing) {
        const tabs = tab.preview === false ? s.tabs.map((t) => (t.id === tab.id ? { ...t, preview: false } : t)) : s.tabs;
        return commitActiveBucket(s, tabs, tab.id);
      }
      const preview = tab.preview !== false;
      let tabs = s.tabs;
      // 新的预览标签替换旧的（未改动的）预览标签
      if (preview) {
        const old = tabs.find((t) => t.preview && !isDirty(t));
        if (old) {
          revokeTabMedia(old);
          tabs = tabs.map((t) => (t.id === old.id ? { ...tab, preview } : t));
        } else tabs = [...tabs, { ...tab, preview }];
      } else tabs = [...tabs, { ...tab, preview }];
      return commitActiveBucket(s, tabs, tab.id);
    }),
  openBrowserTab: (opts) =>
    set((s) => {
      const hasExplicitCwd = Boolean(opts?.cwd && opts.cwd.trim());
      const targetKey = hasExplicitCwd ? toWorkspaceKey(opts?.cwd) : s.activeWorkspaceKey;
      const convKey =
        opts?.conversationId != null
          ? toBrowserConversationKey(opts.conversationId, targetKey)
          : opts?.tabId
            ? toBrowserConversationKey(null, targetKey)
            : null;

      const browserTabByConversation =
        convKey && opts?.tabId
          ? { ...s.browserTabByConversation, [convKey]: opts.tabId }
          : s.browserTabByConversation;

      // Case 1: Agent opened a browser tab from a background workspace -> attach to that
      // workspace's bucket without disturbing the currently viewed workspace.
      if (targetKey !== s.activeWorkspaceKey) {
        const existingBucket = s.workspaceTabs[targetKey] ?? { tabs: [], activeId: null };
        const hasBrowser = existingBucket.tabs.some((t) => t.id === BROWSER_TAB_ID);
        const nextBucketTabs = hasBrowser
          ? existingBucket.tabs
          : [...existingBucket.tabs, makeBrowserEditorTab()];
        const nextPending =
          convKey && s.pendingBrowserByConversation[convKey]
            ? Object.fromEntries(
                Object.entries(s.pendingBrowserByConversation).filter(([k]) => k !== convKey),
              )
            : s.pendingBrowserByConversation;
        return {
          workspaceTabs: {
            ...s.workspaceTabs,
            [targetKey]: { tabs: nextBucketTabs, activeId: BROWSER_TAB_ID },
          },
          browserTabByConversation,
          pendingBrowserByConversation: nextPending,
        };
      }

      // Case 2: Agent opened a browser tab from a *different* conversation inside the same
      // workspace -> remember it for that conversation without stealing focus from the current one.
      if (
        opts?.fromAgent &&
        opts.conversationId != null &&
        opts.activeConversationId != null &&
        opts.conversationId !== opts.activeConversationId
      ) {
        return {
          browserTabByConversation,
          pendingBrowserByConversation: convKey
            ? { ...s.pendingBrowserByConversation, [convKey]: true }
            : s.pendingBrowserByConversation,
        };
      }

      // Case 3: Active conversation (or explicit user action) -> open & activate right now.
      const nextPending =
        convKey && s.pendingBrowserByConversation[convKey]
          ? Object.fromEntries(
              Object.entries(s.pendingBrowserByConversation).filter(([k]) => k !== convKey),
            )
          : s.pendingBrowserByConversation;
      const existing = s.tabs.find((t) => t.id === BROWSER_TAB_ID);
      const nextTabs = existing ? s.tabs : [...s.tabs, makeBrowserEditorTab()];
      return {
        ...commitActiveBucket(s, nextTabs, BROWSER_TAB_ID),
        browserTabByConversation,
        pendingBrowserByConversation: nextPending,
      };
    }),
  setConversationBrowserTab: (conversationId, tabId, workspaceKey) =>
    set((s) => {
      const key = toBrowserConversationKey(conversationId, workspaceKey ?? s.activeWorkspaceKey);
      if (!tabId) {
        if (!(key in s.browserTabByConversation)) return s;
        const next = { ...s.browserTabByConversation };
        delete next[key];
        return { browserTabByConversation: next };
      }
      if (s.browserTabByConversation[key] === tabId) return s;
      return {
        browserTabByConversation: {
          ...s.browserTabByConversation,
          [key]: tabId,
        },
      };
    }),
  consumePendingBrowserForConversation: (conversationId) =>
    set((s) => {
      if (conversationId == null) return s;
      const key = toBrowserConversationKey(conversationId, s.activeWorkspaceKey);
      if (!s.pendingBrowserByConversation[key]) return s;
      const nextPending = { ...s.pendingBrowserByConversation };
      delete nextPending[key];
      const existing = s.tabs.find((t) => t.id === BROWSER_TAB_ID);
      const nextTabs = existing ? s.tabs : [...s.tabs, makeBrowserEditorTab()];
      return {
        ...commitActiveBucket(s, nextTabs, BROWSER_TAB_ID),
        pendingBrowserByConversation: nextPending,
      };
    }),
  patchTab: (id, patch) =>
    set((s) => {
      const applyPatch = (list: EditorTab[]): { next: EditorTab[]; matched: boolean } => {
        let matched = false;
        const next = list.map((t) => {
          if (t.id !== id) return t;
          matched = true;
          if (patch.mediaUrl !== undefined && patch.mediaUrl !== t.mediaUrl) {
            revokeTabMedia(t);
          }
          return { ...t, ...patch };
        });
        return { next, matched };
      };

      const activeResult = applyPatch(s.tabs);
      if (activeResult.matched) {
        return commitActiveBucket(s, activeResult.next, s.activeId);
      }

      // Async read/save/watch resolved after user switched workspaces: patch its background bucket in place.
      let changedKey: string | null = null;
      let patchedBucket: WorkspaceTabBucket | null = null;
      for (const [key, bucket] of Object.entries(s.workspaceTabs)) {
        if (key === s.activeWorkspaceKey) continue;
        const res = applyPatch(bucket.tabs);
        if (res.matched) {
          changedKey = key;
          patchedBucket = { tabs: res.next, activeId: bucket.activeId };
          break;
        }
      }
      if (!changedKey || !patchedBucket) return s;
      return {
        workspaceTabs: {
          ...s.workspaceTabs,
          [changedKey]: patchedBucket,
        },
      };
    }),
  pinTab: (id) =>
    set((s) => commitActiveBucket(s, s.tabs.map((t) => (t.id === id ? { ...t, preview: false } : t)), s.activeId)),
  closeTab: (id) =>
    set((s) => {
      const idx = s.tabs.findIndex((t) => t.id === id);
      if (idx < 0) return s;
      revokeTabMedia(s.tabs[idx]);
      const tabs = s.tabs.filter((t) => t.id !== id);
      const activeId = s.activeId === id ? (tabs[idx] || tabs[idx - 1] || null)?.id ?? null : s.activeId;
      return commitActiveBucket(s, tabs, activeId);
    }),
  closeOthers: (id) =>
    set((s) => {
      for (const t of s.tabs) {
        if (t.id !== id && !isDirty(t)) revokeTabMedia(t);
      }
      const tabs = s.tabs.filter((t) => t.id === id || isDirty(t));
      return commitActiveBucket(s, tabs, id);
    }),
  closeAll: () =>
    set((s) => {
      for (const t of s.tabs) {
        if (!isDirty(t)) revokeTabMedia(t);
      }
      const kept = s.tabs.filter(isDirty);
      return commitActiveBucket(s, kept, kept[0]?.id ?? null);
    }),
  setActive: (id) => set((s) => commitActiveBucket(s, s.tabs, id)),
}));
