/**
 * 工作区文件树：react-arborist（虚拟滚动 + 完整键盘导航 + 拖拽移动 + 行内重命名），
 * 目录懒加载（/fs/list），文件监听（/fs/watch）自动刷新，git 状态徽标（/git/status）。
 */
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Tree, type NodeApi, type NodeRendererProps, type TreeApi } from "react-arborist";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import {
  ChevronRight, File, FileCode2, FileJson, FileText, Folder, FolderOpen, FilePlus2, FolderPlus, RefreshCw, ChevronsDownUp, Image as ImageIcon, Link2, Search, Eye,
} from "lucide-react";
import { fsCreate, fsDelete, fsList, fsRename, fsWatch, type FsEntry, type FsWatchEvent } from "@/lib/fs-api";
import { gitStatus, searchWorkspace, type SearchMatch } from "@/lib/universal-api";
import { openDiff, openFile, applyWatchEvents } from "@/lib/workbench-actions";
import { useWorkbenchStore } from "@/stores/useWorkbenchStore";
import { cn } from "@/lib/utils";
import { SPRING_SWAP } from "@/lib/ease";
import { ACP_PATH_MIME, encodeDragRefs, setActiveDragRefs } from "@/lib/composer-drop";
import { reportError } from "@/lib/error-bus";

interface TreeNode {
  id: string; // 相对路径
  name: string;
  type: FsEntry["type"];
  symlink?: boolean;
  ignored?: boolean;
  children?: TreeNode[] | null; // dir: 数组（未加载为空数组 + loaded=false）；file: null
  loaded?: boolean;
}

const toNode = (e: FsEntry): TreeNode => ({
  id: e.path,
  name: e.name,
  type: e.type,
  symlink: e.symlink,
  ignored: e.ignored,
  children: e.type === "dir" ? [] : null,
  loaded: false,
});

export function areNodeListsEqual(a: readonly TreeNode[], b: readonly TreeNode[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.name !== y.name ||
      x.type !== y.type ||
      Boolean(x.symlink) !== Boolean(y.symlink) ||
      Boolean(x.ignored) !== Boolean(y.ignored) ||
      Boolean(x.loaded) !== Boolean(y.loaded) ||
      x.children !== y.children
    ) {
      return false;
    }
  }
  return true;
}

/** 刷新一层时保留已展开子目录的子树；条目与元数据无变化时返回原数组引用避免整树重算。 */
export function mergeLoaded(old: TreeNode[], fresh: TreeNode[]): TreeNode[] {
  const byId = new Map(old.map((n) => [n.id, n]));
  const merged = fresh.map((n) => {
    const prev = byId.get(n.id);
    if (!prev) return n;
    const sameMeta =
      prev.name === n.name &&
      prev.type === n.type &&
      Boolean(prev.symlink) === Boolean(n.symlink) &&
      Boolean(prev.ignored) === Boolean(n.ignored);
    if (prev.type === "dir" && n.type === "dir" && prev.loaded) {
      return sameMeta ? prev : { ...n, children: prev.children, loaded: true };
    }
    return sameMeta && !prev.loaded ? prev : n;
  });
  return areNodeListsEqual(old, merged) ? old : merged;
}

export function replaceChildren(nodes: TreeNode[], dir: string, children: TreeNode[]): TreeNode[] {
  if (dir === "") return mergeLoaded(nodes, children);
  let changed = false;
  const next = nodes.map((n) => {
    if (n.id === dir) {
      const merged = mergeLoaded(n.children || [], children);
      if (merged === n.children && n.loaded) return n;
      changed = true;
      return { ...n, children: merged, loaded: true };
    }
    if (n.children && dir.startsWith(n.id + "/")) {
      const sub = replaceChildren(n.children, dir, children);
      if (sub === n.children) return n;
      changed = true;
      return { ...n, children: sub };
    }
    return n;
  });
  return changed ? next : nodes;
}
function findNode(nodes: TreeNode[], id: string): TreeNode | undefined {
  for (const n of nodes) {
    if (n.id === id) return n;
    if (n.children && id.startsWith(n.id + "/")) {
      const f = findNode(n.children, id);
      if (f) return f;
    }
  }
}

/** git status 并发合并（纯逻辑，可测）：进行中再调只记 queued，finish 返回是否需补跑一次。 */
export class RefreshCoalescer {
  private busy = false;
  private queued = false;
  begin(): boolean {
    if (this.busy) {
      this.queued = true;
      return false;
    }
    this.busy = true;
    return true;
  }
  finish(): boolean {
    const q = this.queued;
    this.busy = false;
    this.queued = false;
    return q;
  }
}

export const STATUS_LABEL: Record<string, string> = { M: "已修改", A: "已添加", D: "已删除", R: "已重命名", "?": "未跟踪", U: "冲突", C: "已复制" };
export function statusClass(s: string): string {
  if (s === "D" || s === "U") return "text-destructive";
  if (s === "A" || s === "?") return "text-success";
  return "text-warning";
}

export interface GitMaps {
  readonly fileMap: Map<string, string>;
  readonly dirSet: Set<string>;
}

/** 文件状态 → 所在目录汇总（目录显示一个圆点） */
export function buildGitMaps(files: Array<{ path: string; status: string }>, prefix = ""): GitMaps {
  const fileMap = new Map<string, string>();
  const dirSet = new Set<string>();
  for (const f of files) {
    let p = f.path;
    const isDirEntry = p.endsWith("/");
    if (prefix) {
      if (!p.startsWith(prefix)) continue;
      p = p.slice(prefix.length);
    }
    p = p.replace(/\/$/, "");
    if (!p) continue;
    fileMap.set(p, f.status);
    if (isDirEntry) dirSet.add(p);
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) dirSet.add(parts.slice(0, i).join("/"));
  }
  return { fileMap, dirSet };
}

export function areGitMapsEqual(a: GitMaps, b: GitMaps): boolean {
  if (a === b) return true;
  if (a.fileMap.size !== b.fileMap.size || a.dirSet.size !== b.dirSet.size) return false;
  for (const [k, v] of a.fileMap) {
    if (b.fileMap.get(k) !== v) return false;
  }
  for (const d of a.dirSet) {
    if (!b.dirSet.has(d)) return false;
  }
  return true;
}

/** 仅当批次中出现结构增删或尚未标记为 M 的文件变动时才需重新拉取 git status。 */
export function shouldRefreshGitForEvents(
  events: ReadonlyArray<Pick<FsWatchEvent, "type" | "path">>,
  fileMap: ReadonlyMap<string, string>,
): boolean {
  if (events.length === 0) return false;
  for (const e of events) {
    if (e.type !== "change") return true;
    const st = fileMap.get(e.path);
    if (st !== "M") return true;
  }
  return false;
}

const GIT_WATCH_DEBOUNCE_MS = 900;

function fileIcon(name: string) {
  const ext = name.split(".").pop()?.toLowerCase() || "";
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rs", "go", "java", "c", "cpp", "h", "css", "html", "sh", "vue", "svelte"].includes(ext)) return FileCode2;
  if (["json", "jsonc"].includes(ext)) return FileJson;
  if (["md", "markdown", "txt", "log", "yml", "yaml", "toml"].includes(ext)) return FileText;
  if (["png", "jpg", "jpeg", "gif", "svg", "webp", "ico"].includes(ext)) return ImageIcon;
  return File;
}

function fileColor(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() || "";
  if (["ts", "tsx"].includes(ext)) return "text-sky-500";
  if (["js", "jsx", "mjs", "cjs"].includes(ext)) return "text-amber-400";
  if (["json", "jsonc"].includes(ext)) return "text-amber-500";
  if (["css", "scss", "less"].includes(ext)) return "text-violet-400";
  if (["md", "markdown", "txt"].includes(ext)) return "text-emerald-500";
  if (["png", "jpg", "jpeg", "svg", "ico", "webp"].includes(ext)) return "text-pink-400";
  if (["py"].includes(ext)) return "text-blue-400";
  if (["rs"].includes(ext)) return "text-orange-500";
  return "text-muted-foreground";
}

/**
 * 文件夹图标：开合两个图标弹簧互换（移植自 beUI 的 file-tree）。
 * 用户开了"减少动态效果"时就不播动画，直接换图标。
 */
function FolderSwap({ open, reduce }: { open: boolean; reduce: boolean }) {
  if (reduce) {
    return open
      ? <FolderOpen className="h-3.5 w-3.5 text-primary" />
      : <Folder className="h-3.5 w-3.5 text-primary/75" />;
  }
  return (
    <AnimatePresence initial={false} mode="popLayout">
      <motion.span
        key={open ? "open" : "closed"}
        initial={{ opacity: 0, scale: 0.75, rotate: open ? -8 : 8 }}
        animate={{ opacity: 1, scale: 1, rotate: 0 }}
        exit={{ opacity: 0, scale: 0.75, rotate: open ? 8 : -8 }}
        transition={SPRING_SWAP}
        className="absolute inset-0 grid place-items-center"
      >
        {open
          ? <FolderOpen className="h-3.5 w-3.5 text-primary" />
          : <Folder className="h-3.5 w-3.5 text-primary/75" />}
      </motion.span>
    </AnimatePresence>
  );
}

const joinAbs = (cwd: string, rel: string) => {
  const sep = cwd.includes("\\") && !cwd.includes("/") ? "\\" : "/";
  return rel ? `${cwd.replace(/[\\/]$/, "")}${sep}${rel.split("/").join(sep)}` : cwd;
};

interface MenuState { x: number; y: number; node: TreeNode | null }

interface FileTreeRowContextValue {
  git: GitMaps;
  activeId: string | undefined;
  reduce: boolean;
  cwdRef: React.RefObject<string | null>;
  setMenu: React.Dispatch<React.SetStateAction<MenuState | null>>;
}

const FileTreeRowContext = createContext<FileTreeRowContextValue | null>(null);

/**
 * 稳定身份的树行渲染器：通过 Context 读取 git / activeId，
 * 避免 git 状态或激活标签变化时重建组件函数导致 react-arborist 整棵树卸载重挂与跳动。
 */
const FileTreeRow = React.memo(function FileTreeRow({
  node,
  style,
  dragHandle,
}: NodeRendererProps<TreeNode>) {
  const ctx = useContext(FileTreeRowContext);
  if (!ctx) return null;
  const { git, activeId, reduce, cwdRef, setMenu } = ctx;
  const d = node.data;
  const isDir = d.type === "dir";
  const st = isDir ? null : git.fileMap.get(d.id);
  const dirChanged = isDir && git.dirSet.has(d.id);
  const Icon = d.type === "other" ? Link2 : fileIcon(d.name);

  return (
    <div
      ref={dragHandle}
      style={style}
      className={cn(
        "group relative flex h-full items-center gap-1.5 pr-2 text-xs cursor-pointer select-none rounded-md transition-colors",
        node.isSelected ? "bg-accent/85 font-medium text-foreground ring-1 ring-border/50" : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
        node.isFocused && !node.isSelected && "bg-accent/35",
        d.id === activeId && !node.isSelected && "text-foreground font-medium",
        d.ignored && !node.isSelected && "opacity-55",
      )}
      draggable={true}
      onDragStart={(e) => {
        if (d.type === "other") return;
        const refs = [{ path: d.id, kind: isDir ? ("dir" as const) : ("file" as const) }];
        setActiveDragRefs(refs);
        e.dataTransfer.setData(ACP_PATH_MIME, encodeDragRefs(refs));
        e.dataTransfer.setData("text/plain", `@${d.id}${isDir ? "/" : ""}`);
        e.dataTransfer.effectAllowed = "copyMove";
      }}
      onDragEnd={() => {
        setActiveDragRefs(null);
      }}
      onClick={() => {
        if (isDir) node.toggle();
        else if (cwdRef.current && d.type === "file") void openFile(cwdRef.current, d.id, { pin: false });
      }}
      onDoubleClick={() => {
        if (!isDir && cwdRef.current && d.type === "file") void openFile(cwdRef.current, d.id, { pin: true });
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        node.select();
        setMenu({ x: e.clientX, y: e.clientY, node: d });
      }}
      title={
        st
          ? `${d.id} · ${STATUS_LABEL[st] || st}`
          : d.ignored
            ? `${d.id} · 已被 .gitignore 忽略`
            : d.id
      }
    >
      {/* 静态层级引导线：随滚动与局部状态刷新保持零重播、零抖动 */}
      {node.level > 0 &&
        Array.from({ length: node.level }).map((_, i) => (
          <span
            key={i}
            aria-hidden="true"
            className="pointer-events-none absolute top-0 bottom-0 w-px bg-border/60"
            style={{ left: `${8 + i * 16}px` }}
          />
        ))}

      <span className="w-3.5 shrink-0 flex justify-center z-10">
        {isDir && (
          <motion.span
            initial={false}
            animate={{ rotate: node.isOpen ? 90 : 0 }}
            transition={reduce ? { duration: 0 } : SPRING_SWAP}
            className="grid place-items-center"
          >
            <ChevronRight
              className={cn(
                "h-3.5 w-3.5",
                node.isOpen ? "text-foreground" : "text-muted-foreground/80",
              )}
            />
          </motion.span>
        )}
      </span>
      {isDir ? (
        <span className="relative z-10 grid h-3.5 w-3.5 shrink-0 place-items-center">
          <FolderSwap open={node.isOpen} reduce={!!reduce} />
        </span>
      ) : (
        <Icon
          className={cn(
            "h-3.5 w-3.5 shrink-0 z-10 transition-colors",
            d.type === "other" ? "" : fileColor(d.name),
          )}
        />
      )}
      {node.isEditing ? (
        <input
          autoFocus
          defaultValue={d.name}
          className="h-5 flex-1 min-w-0 rounded-sm border border-ring bg-background px-1 text-xs text-foreground outline-none z-10"
          onFocus={(e) => e.currentTarget.select()}
          onBlur={() => node.reset()}
          onKeyDown={(e) => {
            if (e.key === "Escape") node.reset();
            if (e.key === "Enter") node.submit(e.currentTarget.value);
          }}
        />
      ) : (
        <span className={cn("flex-1 truncate z-10 text-xs", st && statusClass(st), st === "D" && "line-through")}>
          {d.name}
        </span>
      )}
      {st && <span className={cn("ml-1 w-3 text-right font-mono text-[10px] font-semibold z-10", statusClass(st))}>{st === "?" ? "U" : st}</span>}
      {dirChanged && <span className="ml-1 h-1.5 w-1.5 rounded-full bg-warning/80 z-10" aria-label="包含改动" />}
    </div>
  );
});

export const FileTreePanel = React.memo(function FileTreePanel({ cwd }: { cwd: string | null }) {
  // 用户在系统里开了"减少动态效果"时，展开/收起的动画就不播。
  const reduce = useReducedMotion() ?? false;
  const [data, setData] = useState<TreeNode[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [git, setGit] = useState(() => buildGitMaps([]));
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchErr, setSearchErr] = useState<string | null>(null);
  const [results, setResults] = useState<{ engine: string; matches: SearchMatch[]; truncated: boolean; elapsedMs: number } | null>(null);
  const searchSeq = useRef(0);
  const treeRef = useRef<TreeApi<TreeNode> | undefined>(undefined);
  const boxRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 240, h: 400 });
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  /** 默认按主流 IDE（VS Code/Cursor）行为显示并置灰 .gitignore 条目，这里可一键收起隐藏。 */
  const [hideIgnored, setHideIgnored] = useState(false);
  const hideIgnoredRef = useRef(hideIgnored);
  hideIgnoredRef.current = hideIgnored;
  /** 当前目录有多少条目被截断了（null = 没有截断）。 */
  const [truncated, setTruncated] = useState<{ total: number; shown: number } | null>(null);
  const dataRef = useRef(data);
  dataRef.current = data;
  const activeId = useWorkbenchStore((s) =>
    s.tabs.find((t) => t.id === s.activeId && t.kind === "file" && (!t.cwd || t.cwd === cwd))?.path,
  );

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    // Measure the CONTENT box (clientWidth/Height include the py-1 padding, which made
    // the tree 8px taller than its box), floor to whole px, batch in rAF and skip
    // no-op updates — otherwise a scrollbar toggling on hover (classic Windows
    // scrollbars) feeds back into the observer: "ResizeObserver loop completed…".
    let raf = 0;
    let last = { w: -1, h: -1 };
    const measure = () => {
      raf = 0;
      const cs = getComputedStyle(el);
      const w = Math.max(0, Math.floor(el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)));
      const h = Math.max(0, Math.floor(el.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom)));
      if (w === last.w && h === last.h) return;
      last = { w, h };
      setSize({ w, h });
    };
    const ro = new ResizeObserver(() => {
      if (!raf) raf = requestAnimationFrame(measure);
    });
    ro.observe(el);
    measure();
    return () => {
      ro.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);

  // 内容搜索：2 字起查，250ms 防抖，过期响应丢弃（只留最新一次）。
  useEffect(() => {
    if (!searchOpen || !cwd) return;
    const q = query.trim();
    if (q.length < 2) {
      setResults(null);
      setSearchErr(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    const seq = ++searchSeq.current;
    const timer = setTimeout(() => {
      void searchWorkspace(cwd, q, 100).then(
        (r) => {
          if (searchSeq.current !== seq) return;
          setResults(r);
          setSearchErr(null);
          setSearching(false);
        },
        (e) => {
          if (searchSeq.current !== seq) return;
          setSearchErr((e as Error).message);
          setSearching(false);
        }
      );
    }, 250);
    return () => clearTimeout(timer);
  }, [searchOpen, cwd, query]);

  const staleDirs = useRef(new Set<string>());
  const pendingDirs = useRef(new Map<string, symbol>());
  const loadDir = useCallback(async (dir: string) => {
    if (!cwd) return;
    const hideIgnored = hideIgnoredRef.current;
    const request = Symbol();
    pendingDirs.current.set(dir, request);
    const isCurrent = () => pendingDirs.current.get(dir) === request &&
      cwdRef.current === cwd && hideIgnoredRef.current === hideIgnored;
    try {
      const res = await fsList(cwd, dir, { hideIgnored });
      if (!isCurrent()) return;
      staleDirs.current.delete(dir);
      setData((d) => replaceChildren(d, dir, res.entries.map(toNode)));
      setTruncated(res.truncated ? { total: res.total ?? res.entries.length, shown: res.entries.length } : null);
      setError(null);
    } catch (e) {
      if (!isCurrent()) return;
      if (dir === "") setError((e as Error).message);
      else reportError("文件树", e);
    } finally {
      if (pendingDirs.current.get(dir) === request) pendingDirs.current.delete(dir);
    }
  }, [cwd]);

  const gitRef = useRef(git);
  gitRef.current = git;
  const gitCoal = useRef(new RefreshCoalescer());
  const refreshGit = useCallback(async () => {
    // 进行中再调只排队，跑完补一次（watch 风暴 + 远端 RTT 下不叠请求）。
    if (!gitCoal.current.begin()) return;
    try {
      do {
        const c = cwdRef.current;
        if (!c) return;
        try {
          // 文件树徽标走轻量的 mode=tree（-unormal + --no-optional-locks），不递归展开海量未跟踪子目录。
          const r = await gitStatus(c, { mode: "tree" });
          if (cwdRef.current !== c) continue;
          const repo = (r.repo || "").replace(/\\/g, "/");
          const here = c.replace(/\\/g, "/");
          const prefix = here.startsWith(repo + "/") ? here.slice(repo.length + 1) + "/" : "";
          const next = buildGitMaps(r.files, prefix);
          setGit((prev) => (areGitMapsEqual(prev, next) ? prev : next));
        } catch (error) {
          if (cwdRef.current !== c) continue;
          const msg = error instanceof Error ? error.message : String(error ?? "");
          const isExpectedDirError =
            msg === "该目录不是 git 仓库" ||
            msg === "cwd 不存在" ||
            msg === "cwd 不是目录" ||
            msg === "cwd 不能为空" ||
            msg === "无效的工作区目录";
          if (!isExpectedDirError) {
            reportError("文件树 Git 状态", error);
          }
          const empty = buildGitMaps([]);
          setGit((prev) => (areGitMapsEqual(prev, empty) ? prev : empty)); // 不是 git 仓库
        }
      } while (gitCoal.current.finish());
    } finally {
      // begin 成功即 busy，finish 已在循环里清零；异常穿透时强制复位防卡死
      gitCoal.current.finish();
    }
  }, []);

  useEffect(() => {
    setData([]);
    setError(null);
    setTruncated(null);
    setGit((prev) => {
      const empty = buildGitMaps([]);
      return areGitMapsEqual(prev, empty) ? prev : empty;
    });
    if (!cwd) return;
    void loadDir("");
    void refreshGit();
    return () => {
      pendingDirs.current.clear();
      staleDirs.current.clear();
    };
  }, [cwd, loadDir, refreshGit]);

  // Reopen the watcher only when its ignore rules change. Chokidar needs a
  // fresh scan to start watching descendants of newly unignored directories.
  const [rulesRevision, setRulesRevision] = useState(0);
  useEffect(() => {
    if (!cwd) return;
    let gitTimer: ReturnType<typeof setTimeout> | null = null;
    let gitStaleWhileHidden = false;
    const scheduleGitRefresh = () => {
      if (typeof document !== "undefined" && document.hidden) {
        gitStaleWhileHidden = true;
        return;
      }
      if (gitTimer) clearTimeout(gitTimer);
      gitTimer = setTimeout(() => {
        gitTimer = null;
        void refreshGit();
      }, GIT_WATCH_DEBOUNCE_MS);
    };
    const onVisibility = () => {
      if (!document.hidden && gitStaleWhileHidden) {
        gitStaleWhileHidden = false;
        void refreshGit();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    const stop = fsWatch(
      cwd,
      (events) => {
        const dirs = new Set(
          events
            .filter((e) => e.type !== "change")
            .map((e) => (e.path.includes("/") ? e.path.slice(0, e.path.lastIndexOf("/")) : "")),
        );
        const rulesChanged = events.some((e) => e.path === ".gitignore" || e.path.endsWith("/.gitignore"));
        if (rulesChanged) {
          setRulesRevision((v) => v + 1);
          if (events.some((e) => e.path === ".gitignore")) {
            dirs.add("");
            // Mark cached subtrees stale but only refresh visible, open folders.
            const invalidate = (nodes: TreeNode[]) => {
              for (const node of nodes) {
                if (!node.loaded && !pendingDirs.current.has(node.id)) continue;
                pendingDirs.current.delete(node.id);
                staleDirs.current.add(node.id);
                if (treeRef.current?.get(node.id)?.isOpen) dirs.add(node.id);
                if (node.children) invalidate(node.children);
              }
            };
            invalidate(dataRef.current);
          }
        }
        for (const d of dirs) {
          const n = d === "" ? null : findNode(dataRef.current, d);
          if (d !== "" && !treeRef.current?.get(d)?.isOpen) {
            if (pendingDirs.current.delete(d) || n?.loaded) staleDirs.current.add(d);
            continue;
          }
          if (d === "" || n?.loaded || pendingDirs.current.has(d) || staleDirs.current.has(d)) void loadDir(d);
        }
        void applyWatchEvents(cwd, events);
        if (rulesChanged) void refreshGit();
        else if (shouldRefreshGitForEvents(events, gitRef.current.fileMap)) {
          scheduleGitRefresh();
        }
      },
      {
        onFatalError: (err) => {
          if (cwdRef.current === cwd) setError(err.message);
        },
      },
    );
    return () => {
      stop();
      if (gitTimer) clearTimeout(gitTimer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [cwd, loadDir, refreshGit, rulesRevision]);

  const onToggle = useCallback((id: string) => {
    const n = findNode(dataRef.current, id);
    if (!n || !treeRef.current?.isOpen(id)) return;
    const refreshOpen = (node: TreeNode) => {
      if ((!node.loaded || staleDirs.current.has(node.id)) && !pendingDirs.current.has(node.id)) void loadDir(node.id);
      for (const child of node.children ?? []) {
        if (child.type === "dir" && treeRef.current?.isOpen(child.id)) refreshOpen(child);
      }
    };
    refreshOpen(n);
  }, [loadDir]);

  const parentOf = (id: string) => (id.includes("/") ? id.slice(0, id.lastIndexOf("/")) : "");

  const guard = async (fn: () => Promise<unknown>, what: string) => {
    try {
      await fn();
    } catch (e) {
      reportError("文件树", new Error(`${what}失败：${(e as Error).message}`));
    }
  };

  const createIn = async (dirId: string, type: "file" | "dir") => {
    if (!cwd) return;
    let name: string | null = null;
    try {
      name = window.prompt(type === "file" ? "新文件名" : "新文件夹名");
    } catch {
      name = type === "file" ? "untitled.txt" : "new-folder";
    }
    if (!name) return;
    const rel = dirId ? `${dirId}/${name}` : name;
    await guard(async () => {
      await fsCreate(cwd, rel, type);
      await loadDir(dirId);
      if (type === "file") void openFile(cwd, rel, { pin: true });
    }, "新建");
  };

  const ctxItems = (node: TreeNode | null) => {
    if (!cwd) return [];
    const dirId = node ? (node.type === "dir" ? node.id : parentOf(node.id)) : "";
    const wb = window.autumnflow?.workbench;
    const copy = (t: string) => (wb ? wb.copyText(t) : navigator.clipboard.writeText(t));
    const items: Array<{ label: string; run: () => void; danger?: boolean } | "sep"> = [
      { label: "新建文件…", run: () => void createIn(dirId, "file") },
      { label: "新建文件夹…", run: () => void createIn(dirId, "dir") },
    ];
    if (node) {
      items.push("sep");
      if (node.type === "file") items.push({ label: "打开（固定标签）", run: () => void openFile(cwd, node.id, { pin: true }) });
      if (node.type === "file" && git.fileMap.has(node.id)) items.push({ label: "查看改动对比", run: () => void openDiff(cwd, node.id) });
      items.push(
        { label: "重命名…", run: () => treeRef.current?.get(node.id)?.edit() },
        { label: "删除（移到回收站）", danger: true, run: () => void guard(async () => {
          if (!window.confirm(`把 ${node.id} 移到回收站？`)) return;
          await fsDelete(cwd, node.id);
          await loadDir(parentOf(node.id));
          const st = useWorkbenchStore.getState();
          st.tabs.filter((t) => (!t.cwd || t.cwd === cwd) && (t.path === node.id || t.path.startsWith(node.id + "/"))).forEach((t) => st.closeTab(t.id));
        }, "删除") },
        "sep",
      );
    }
    const abs = joinAbs(cwd, node?.id || "");
    if (wb) items.push({ label: "在文件管理器中显示", run: () => void wb.reveal(abs) });
    items.push({ label: "复制路径", run: () => void copy(abs) });
    if (node) items.push({ label: "复制相对路径", run: () => void copy(node.id) });
    return items;
  };

  const rowContextValue = useMemo<FileTreeRowContextValue>(
    () => ({
      git,
      activeId,
      reduce,
      cwdRef,
      setMenu,
    }),
    [git, activeId, reduce],
  );

  if (!cwd) {
    return <div className="p-4 text-xs text-muted-foreground">先在左侧选择一个工作区，或用“文件 → 打开文件夹”。</div>;
  }
  const rootName = cwd.split(/[\\/]/).filter(Boolean).pop() || cwd;

  return (
    <div className="flex h-full flex-col" onClick={() => setMenu(null)}>
      <div className="flex h-8 shrink-0 items-center justify-between border-b border-border px-2">
        <span className="truncate text-[11px] font-semibold uppercase tracking-wide text-muted-foreground" title={cwd}>{rootName}</span>
        <div className="flex items-center gap-0.5 text-muted-foreground">
          <button className="rounded p-1 hover:bg-accent hover:text-foreground" title="新建文件" onClick={() => void createIn("", "file")}><FilePlus2 className="h-3.5 w-3.5" /></button>
          <button className="rounded p-1 hover:bg-accent hover:text-foreground" title="新建文件夹" onClick={() => void createIn("", "dir")}><FolderPlus className="h-3.5 w-3.5" /></button>
          <button className="rounded p-1 hover:bg-accent hover:text-foreground" title="内容搜索" onClick={() => { setSearchOpen((v) => !v); setQuery(""); setResults(null); setSearchErr(null); }}><Search className="h-3.5 w-3.5" /></button>
          <button className="rounded p-1 hover:bg-accent hover:text-foreground" title="刷新" onClick={() => { void loadDir(""); void refreshGit(); }}><RefreshCw className="h-3.5 w-3.5" /></button>
          <button className="rounded p-1 hover:bg-accent hover:text-foreground" title="全部折叠" onClick={() => treeRef.current?.closeAll()}><ChevronsDownUp className="h-3.5 w-3.5" /></button>
          <button
            className={cn("rounded p-1 hover:bg-accent hover:text-foreground", !hideIgnored && "bg-accent/70 text-foreground")}
            title={hideIgnored ? "显示被 .gitignore 忽略的条目（置灰显示）" : "隐藏被 .gitignore 忽略的条目"}
            aria-pressed={!hideIgnored}
            onClick={() => {
              const next = !hideIgnored;
              setHideIgnored(next);
              hideIgnoredRef.current = next;
              setData([]);
              void loadDir("");
            }}
          >
            <Eye className={cn("h-3.5 w-3.5", hideIgnored && "opacity-50")} />
          </button>
        </div>
      </div>
      {truncated && (
        <div className="shrink-0 border-b border-border bg-warning/10 px-2 py-1 text-[11px] text-warning">
          该目录有 {truncated.total.toLocaleString()} 个条目，已显示前 {truncated.shown.toLocaleString()} 个
        </div>
      )}
      {searchOpen && (
        <div className="shrink-0 border-b border-border px-2 py-1.5">
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setSearchOpen(false);
                setQuery("");
                setResults(null);
                setSearchErr(null);
              }
            }}
            placeholder="搜工作区内容…（2 字起，Esc 关闭）"
            spellCheck={false}
            className="h-7 w-full rounded-md border border-border bg-background px-2 text-xs outline-none placeholder:text-muted-foreground/60"
            aria-label="工作区内容搜索"
          />
          <div className="mt-1 font-mono text-[10px] text-muted-foreground">
            {searching ? "搜索中…" : searchErr ? <span className="text-destructive">{searchErr}</span> : results ? `${results.matches.length} 命中 · ${results.engine} · ${results.elapsedMs}ms${results.truncated ? " · 已截断" : ""}` : "rg 优先、无则全量扫描"}
          </div>
          {results && results.matches.length > 0 && (
            <div className="mt-1 max-h-64 overflow-y-auto rounded-md border border-border/60">
              {results.matches.map((m, i) => (
                <button
                  key={`${m.file}:${m.line}:${i}`}
                  type="button"
                  onClick={() => cwd && void openFile(cwd, m.file, { pin: true, line: m.line })}
                  className="flex w-full items-baseline gap-2 px-2 py-1 text-left hover:bg-accent"
                  title={`${m.file}:${m.line}`}
                >
                  <span className="shrink-0 font-mono text-[10px] text-primary">
                    {m.file.split("/").pop()}
                    <span className="text-muted-foreground">:{m.line}</span>
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">{m.text.trim()}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      <div
        ref={boxRef}
        className="acp-tree-box flex-1 min-h-0 min-w-0 overflow-hidden py-1"
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY, node: null });
        }}
      >
        {error ? (
          <div className="p-3 text-xs text-destructive">{error}</div>
        ) : (
          <FileTreeRowContext.Provider value={rowContextValue}>
            <Tree<TreeNode>
              ref={treeRef}
              data={data}
              width={size.w}
              height={size.h}
              rowHeight={26}
              indent={16}
              overscanCount={8}
              openByDefault={false}
              disableMultiSelection
              aria-label="工作区文件"
              className="acp-tree"
              rowClassName="outline-none focus:outline-none focus-visible:outline-none"
              onToggle={onToggle}
              disableDrop={({ parentNode }) => !!parentNode && parentNode.data?.type !== "dir" && !parentNode.isRoot}
              onActivate={(n: NodeApi<TreeNode>) => {
                if (n.data.type === "file") void openFile(cwd, n.id, { pin: false });
              }}
              onRename={({ id, name }) => guard(async () => {
                if (!name || name.includes("/") || name.includes("\\")) throw new Error("名称无效");
                const to = parentOf(id) ? `${parentOf(id)}/${name}` : name;
                if (to === id) return;
                await fsRename(cwd, id, to);
                await loadDir(parentOf(id));
              }, "重命名")}
              onMove={({ dragIds, parentId }) => guard(async () => {
                const dest = parentId || "";
                for (const id of dragIds) {
                  const name = id.split("/").pop()!;
                  const to = dest ? `${dest}/${name}` : name;
                  if (to !== id && !dest.startsWith(id + "/")) await fsRename(cwd, id, to);
                  await loadDir(parentOf(id));
                }
                await loadDir(dest);
              }, "移动")}
            >
              {FileTreeRow}
            </Tree>
          </FileTreeRowContext.Provider>
        )}
      </div>
      {menu && (
        <div
          className="fixed z-[95] min-w-48 rounded-md border border-border bg-popover p-1 text-xs text-popover-foreground shadow-lg"
          style={{ left: Math.min(menu.x, window.innerWidth - 210), top: Math.min(menu.y, window.innerHeight - 280) }}
          onClick={(e) => e.stopPropagation()}
        >
          {ctxItems(menu.node).map((it, i) =>
            it === "sep" ? (
              <div key={i} className="my-1 h-px bg-border" />
            ) : (
              <button
                key={i}
                className={cn("flex w-full items-center rounded-sm px-2 py-1.5 text-left hover:bg-accent", it.danger && "text-destructive")}
                onClick={() => { setMenu(null); it.run(); }}
              >
                {it.label}
              </button>
            ),
          )}
        </div>
      )}
    </div>
  );
});

export default FileTreePanel;
