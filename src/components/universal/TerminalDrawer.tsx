import { readTerminalStream } from "@/lib/terminal-stream";
import { resultSummary, TerminalResultView } from "./TerminalResultView";
import type { ShellStatus, TerminalResult } from "../../../shared/terminal-context";
import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { SearchAddon } from "@xterm/addon-search";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import "@xterm/xterm/css/xterm.css";
import { Terminal as TerminalIcon, X, Maximize2, Minimize2, Trash2, Folder, Square, Search, ChevronUp, ChevronDown, Download, RefreshCw, Power, Plus } from "lucide-react";
import { Textarea } from "@/components/ui/textarea";
import { openFile } from "@/lib/workbench-actions";
import { Button } from "@/components/ui/button";
import { useQueryClient } from "@tanstack/react-query";
import { acpKeys, useWorkspaceDefaultQuery } from "@/lib/acp-queries";
import { stageTerminalContext } from "@/lib/terminal-attachments";
import { ptyStatus, ptyResize, ptyWsCandidateBases, buildPtyWsUrl } from "@/lib/universal-api";
import { apiFetch, getGatewayBase, withTokenQuery } from "@/lib/gateway-auth";
import { parseWslDistro } from "@/lib/wsl-distro";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
export { parseWslDistro };

/** 抽屉传输模式：pty=真交互 shell；oneshot=单次执行（PTY 不可用时回落）。 */
export type TerminalMode = "probing" | "pty" | "oneshot";

/** 终端输出写屏上限：超长保留开头和退出信息，避免巨量输出卡死 xterm。 */
export const TERMINAL_OUTPUT_CAP = 131072;

/**
 * 输出截断（纯函数，可测）：决定本块写多少、是否已触顶。
 * 达到上限后继续读到结束，取消读取会停止正在执行的命令。
 */
export function applyTerminalCap(
  written: number,
  chunk: string,
  cap: number = TERMINAL_OUTPUT_CAP
): { write: string; capped: boolean } {
  if (written >= cap) return { write: "", capped: true };
  if (written + chunk.length > cap) return { write: chunk.slice(0, cap - written), capped: true };
  return { write: chunk, capped: false };
}

/** xterm 配色所需的主题通道（读自 :root 计算样式，随 data-theme 切换）。 */
export interface TerminalCssVars {
  background: string;
  card: string;
  cardForeground: string;
  primary: string;
}

/** 读主题变量；非浏览器/DOM 缺省时回退深色默认（happy-dom 单测走此分支）。 */
export function readTerminalCssVars(): TerminalCssVars {
  const fallback: TerminalCssVars = {
    background: "#121212",
    card: "#181818",
    cardForeground: "#f5f5f5",
    primary: "#f5f5f5",
  };
  try {
    const cs = getComputedStyle(document.documentElement);
    const pick = (name: string, fb: string) => {
      const v = cs.getPropertyValue(name).trim();
      return v ? `hsl(${v})` : fb;
    };
    return {
      background: pick("--background", fallback.background),
      card: pick("--card", fallback.card),
      cardForeground: pick("--card-foreground", fallback.cardForeground),
      primary: pick("--primary", fallback.primary),
    };
  } catch {
    return fallback;
  }
}

/** 只有 light 主题是浅色（见 useThemeStore.THEMES），其余 dark/oled/dim 皆深色。 */
export function isLightTerminalTheme(): boolean {
  try {
    return document.documentElement.getAttribute("data-theme") === "light";
  } catch {
    return false;
  }
}

/**
 * 主题感知 xterm 配色（纯函数，可测）：底/字/光标跟随主题卡片，
 * ANSI 语义色在浅色下压暗保对比（尤其 black/white 必须对调，否则白底看不见）。
 */
export function buildXtermTheme(vars: TerminalCssVars, light: boolean): ITheme {
  return {
    background: vars.card,
    foreground: vars.cardForeground,
    cursor: vars.primary,
    cursorAccent: vars.card,
    selectionBackground: light ? "rgba(163, 87, 0, 0.2)" : "rgba(255, 166, 4, 0.26)",
    // xterm 6 默认滑块是不透明浅灰，在深色底上很刺眼；改成跟随明暗的半透明中性色
    scrollbarSliderBackground: light ? "rgba(0, 0, 0, 0.14)" : "rgba(255, 255, 255, 0.12)",
    scrollbarSliderHoverBackground: light ? "rgba(0, 0, 0, 0.24)" : "rgba(255, 255, 255, 0.2)",
    scrollbarSliderActiveBackground: light ? "rgba(0, 0, 0, 0.32)" : "rgba(255, 255, 255, 0.28)",
    black: light ? "#737373" : "#404040",
    red: light ? "#dc2626" : "#f87171",
    green: light ? "#16a34a" : "#4ade80",
    yellow: light ? "#a16207" : "#facc15",
    blue: light ? "#2563eb" : "#60a5fa",
    magenta: light ? "#9333ea" : "#c084fc",
    cyan: light ? "#0891b2" : "#38bdf8",
    white: light ? "#262626" : "#fafafa",
  };
}

export interface TerminalReport {
  state: string;
  shell: string;
  cwd?: string;
  restricted: boolean;
  shareable: boolean;
  busy: boolean;
  summary?: string;
  resultShared: boolean;
}

export interface TerminalDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  cwd: string | null;
  shareWith?: number;
  onReport: (id: string, report: TerminalReport) => void;
  onStatus?: () => void;
  /** Stable id for this terminal window (per-window geometry + labels). */
  windowId: string;
  docked?: boolean;
  onDock?: () => void;
  onOpenGit?: () => void;
  toolbar?: HTMLElement | null;
  prefill?: string;
  onReturn?: () => void;
  canSend?: boolean;
  owner: number;
  /** Short visible label (#1, #2) so multiple windows are distinguishable. */
  label?: string;
  /** Stacking order when multiple terminal windows are open. */
  zIndex?: number;
  /** Cascade position for a newly opened window (no stored geometry yet). */
  initialGeom?: TerminalGeom | null;
  /** Open another independent terminal window. */
  onNewWindow?: () => void;
  /** Bring this window to front. */
  onActivate?: () => void;
  /** Only the active window consumes card prefills / card cwd. */
  active?: boolean;
}

/**
 * 导出文件名（纯函数，可测）：terminal-<目录短名>-<时间戳>.log。
 */
export function buildTerminalExportFilename(cwd: string, now: number = Date.now()): string {
  const short = (cwd.split(/[/\\]/).filter(Boolean).pop() || "terminal").replace(/[^\w\-一-鿿]+/g, "_");
  return `terminal-${short}-${now}.log`;
}

/** 新 PTY 会话 id（纯函数，可测）：时间戳 + 随机尾。 */
export function newPtyId(now: number = Date.now(), rand: number = Math.random()): string {
  return `pty-${now}-${rand.toString(36).slice(2, 8)}`;
}

/**
 * 工作区是否在 WSL 里：是则返回 distro 名，否则 null（纯函数，可测）。
 * 实现在 `@/lib/wsl-distro`（零依赖，状态栏也用它）；头部已 import 并 re-export。
 */

/** 浮动终端几何（纯函数，可测；组件只负责指针事件接线）。 */
export interface TerminalGeom {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const TERMINAL_MIN_W = 380;
export const TERMINAL_MIN_H = 200;
const TERMINAL_GEOM_KEY = "acp_terminal_geom";

export function defaultTerminalGeom(vw: number, vh: number): TerminalGeom {
  const w = Math.min(720, Math.max(TERMINAL_MIN_W, vw - 32));
  const h = Math.min(340, Math.max(TERMINAL_MIN_H, vh - 200));
  return { w, h, x: Math.max(8, vw - w - 16), y: Math.max(8, vh - h - 16) };
}

export function clampTerminalGeom(g: TerminalGeom, vw: number, vh: number): TerminalGeom {
  const w = Math.min(Math.max(Math.round(g.w), TERMINAL_MIN_W), Math.max(1, vw - 16));
  const h = Math.min(Math.max(Math.round(g.h), TERMINAL_MIN_H), Math.max(1, vh - 16));
  return {
    w,
    h,
    x: Math.min(Math.max(Math.round(g.x), 8), Math.max(8, vw - w - 8)),
    y: Math.min(Math.max(Math.round(g.y), 8), Math.max(8, vh - h - 8)),
  };
}

export function moveTerminalGeom(g: TerminalGeom, dx: number, dy: number, vw: number, vh: number): TerminalGeom {
  return clampTerminalGeom({ ...g, x: g.x + dx, y: g.y + dy }, vw, vh);
}

export type TerminalResizeDir = "n" | "s" | "e" | "w" | "nw" | "ne" | "sw" | "se";

export function resizeTerminalGeom(
  g: TerminalGeom,
  dir: TerminalResizeDir,
  dx: number,
  dy: number,
  vw: number,
  vh: number
): TerminalGeom {
  let { x, y, w, h } = g;
  if (dir.includes("e")) w += dx;
  if (dir.includes("s")) h += dy;
  if (dir.includes("w")) {
    x += dx;
    w -= dx;
  }
  if (dir.includes("n")) {
    y += dy;
    h -= dy;
  }
  // 西/北边触最小尺寸时固定对侧边（x/y 回退多余位移）。
  if (w < TERMINAL_MIN_W && dir.includes("w")) x -= TERMINAL_MIN_W - w;
  if (h < TERMINAL_MIN_H && dir.includes("n")) y -= TERMINAL_MIN_H - h;
  return clampTerminalGeom({ x, y, w, h }, vw, vh);
}

function loadTerminalGeom(key: string = TERMINAL_GEOM_KEY): TerminalGeom | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const g = JSON.parse(raw) as Partial<TerminalGeom>;
    if (
      typeof g.x !== "number" ||
      typeof g.y !== "number" ||
      typeof g.w !== "number" ||
      typeof g.h !== "number"
    ) {
      return null;
    }
    return { x: g.x, y: g.y, w: g.w, h: g.h };
  } catch {
    return null;
  }
}

export const TerminalDrawer: React.FC<TerminalDrawerProps> = ({
  isOpen,
  onClose,
  cwd,
  shareWith,
  onReport,
  onStatus,
  windowId,
  docked = false,
  onDock,
  canSend = true,
  owner,
  label,
  zIndex = 40,
  initialGeom = null,
  onNewWindow,
  onOpenGit,
  toolbar,
  prefill,
  onReturn,
  onActivate,
  active = true,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const [maximized, setMaximized] = useState(false);
  const [running, setRunning] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchText, setSearchText] = useState("");
  const [searchCount, setSearchCount] = useState(0);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const serializeAddonRef = useRef<SerializeAddon | null>(null);
  // 传输模式：pty 优先，status 不可用/WS 全败即回落 oneshot（Bun dev）。
  const [mode, setModeState] = useState<TerminalMode>("probing");
  const modeRef = useRef<TerminalMode>("probing");
  const [shellLabel, setShellLabel] = useState("");
  const [shellCwd, setShellCwd] = useState<string>();
  const [status, setStatus] = useState<ShellStatus>();
  const [exit, setExit] = useState("已断开");
  const geomKey = windowId ? `${TERMINAL_GEOM_KEY}_${windowId}` : TERMINAL_GEOM_KEY;
  const [ptyDead, setPtyDead] = useState(false);
  const wsRef = useRef<WebSocket | null>(null);
  const shareable = mode === "pty" && !ptyDead && !!status;
  const [result, setResult] = useState<TerminalResult>();
  const [approved, setApproved] = useState<string>();
  const summary = result && resultSummary(result);
  const resultId = shareWith && shareable && approved === result?.id ? approved : undefined;
  const resultShared = !!resultId;
  const busy = mode === "oneshot" ? running : shareable && (!!status?.commandRunning || status?.foreground === "job");
  const state = ptyDead ? exit : mode === "probing" ? "尚未连接"
    : mode === "oneshot" ? (running ? "单次执行中" : "单次执行 · 空闲")
    : busy ? "前台任务运行中" : status?.foreground === "shell" ? "Shell 在前台" : "PTY 已连接";
  const restricted = !!status?.noNewPrivs;
  useEffect(() => {
    onReport(windowId, { state, shell: shellLabel, cwd: shellCwd, restricted, shareable, busy, summary, resultShared });
  }, [onReport, windowId, state, shellLabel, shellCwd, restricted, shareable, busy, summary, resultShared]);
  useEffect(() => {
    if (!shareWith || !shareable) setApproved(undefined);
  }, [shareWith, shareable]);
  // Wait for a versioned binary status frame. Older gateways forward all
  // messages to the shell and must never receive a control message.
  useEffect(() => {
    const ws = wsRef.current;
    if (shareable && ws?.readyState === WebSocket.OPEN)
      ws.send(new TextEncoder().encode(JSON.stringify({ conversationId: shareWith, title: label, resultId })));
  }, [shareable, shareWith, label, resultId]);
  const ptyKey = "af-pty-id-" + windowId;
  const ptyIdRef = useRef(sessionStorage.getItem(ptyKey) ?? windowId ?? "");
  const commandId = useRef("");
  const [preview, setPreview] = useState("");
  const [ports, setPorts] = useState<string[]>([]);
  const [lastCommand, setLastCommand] = useState("");
  const [hasSelection, setHasSelection] = useState(false);
  const [ending, setEnding] = useState(false);
  const allowed = useRef(canSend);
  allowed.current = canSend;
  const scanOutput = (text: string) => {
    const urls = text.match(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{1,5}\b/gi);
    if (urls)
      setPorts((prev) => [...new Set([...prev, ...urls.map((url) => url.replace("0.0.0.0", "localhost"))])].slice(-6));
  };
  const sendSelection = useRef<() => void>(() => {});
  const executeRef = useRef<(cmd: string, term: Terminal) => Promise<void>>(async () => {});

  const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const setMode = (m: TerminalMode) => {
    modeRef.current = m;
    setModeState(m);
  };
  const [geom, setGeom] = useState<TerminalGeom | null>(null);
  // 拖拽会话（pointer down 时快照，move 时按增量换算，避免闭包过期）。
  const dragRef = useRef<{
    mode: "move" | TerminalResizeDir;
    startX: number;
    startY: number;
    orig: TerminalGeom;
  } | null>(null);
  const runningRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const currentLineRef = useRef("");
  const historyRef = useRef<string[]>([]);
  const historyIdxRef = useRef(-1);

  // NOTE: xterm is intentionally statically imported here and nowhere else
  // (verified: only this file references @xterm/*). App.tsx lazy-loads this
  // drawer, so xterm lands in its own on-demand chunk (manualChunks "xterm").

  /**
   * Resolve the working directory without any hardcoded personal path.
   * Priority: explicit `cwd` prop (App passes the active workspace/session
   * cwd) -> last workspace persisted in localStorage -> server default
   * (/api/universal/workspace/default) -> "" with a placeholder prompting
   * the user to pick a directory (Ctrl+O). Frontend has no process.cwd().
   */
  const [resolvedCwd, setResolvedCwd] = useState<string>(() => {
    if (cwd) return cwd;
    try {
      const last = localStorage.getItem("acp_current_workspace");
      if (last && last.trim()) return last.trim();
    } catch {
      // ignore storage errors, fall through to server default
    }
    return "";
  });

  useEffect(() => {
    if (cwd) {
      setResolvedCwd(cwd);
    }
  }, [cwd]);

  // Shared cached default (same query key as App): no duplicate fetch.
  const workspaceDefaultQuery = useWorkspaceDefaultQuery(!cwd && !resolvedCwd);
  useEffect(() => {
    const path = workspaceDefaultQuery.data?.path;
    if (path && !cwd && !resolvedCwd) setResolvedCwd(path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceDefaultQuery.data]);

  const activeCwd = resolvedCwd;
  sendSelection.current = () => {
    const text = termRef.current?.getSelection();
    if (!text || !isOpen) return;
    const lines = text.split(/\r\n|\r|\n/).length;
    if (stageTerminalContext(owner, {
      title: (label || "终端") + " · " + lines + " 行",
      text,
      cwd: shellCwd || activeCwd,
      shell: mode === "oneshot" ? "单次执行" : shellLabel,
    })) {
      termRef.current?.clearSelection();
      setMaximized(false);
    }
  };
  const liveDirectory = useRef<string | undefined>(undefined);
  const queryClient = useQueryClient();
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshBranch = () => {
    if (refreshTimer.current) clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => {
      void queryClient.invalidateQueries({ queryKey: acpKeys.gitStatus(liveDirectory.current || activeCwd) });
    }, 500);
  };
  const hasCwd = activeCwd.trim().length > 0;

  const printPrompt = (t: Terminal) => {
    const short = hasCwd
      ? activeCwd.split(/[/\\]/).filter(Boolean).pop() || activeCwd
      : "（未选择目录）";
    // 浅色下青色对比不足，改用蓝色；深色保持青色。
    const accent = isLightTerminalTheme() ? "\x1b[34m" : "\x1b[36m";
    const wsl = parseWslDistro(activeCwd);
    const shellTag = wsl ? `WSL ${wsl}` : "Shell";
    t.write(`\r\n${accent}${shellTag} ${short}\x1b[0m\x1b[90m>\x1b[0m `);
  };

  useEffect(() => {
    if (!containerRef.current) return;
    // 首创等首次打开（隐藏时容器 0 宽，fit 会量到 0）；已有实例时隐藏也保留在 DOM 内不断开。
    if (!isOpen && !termRef.current) return;

    if (!termRef.current) {
      const vars = readTerminalCssVars();
      const term = new Terminal({
        cursorBlink: true,
        fontFamily: "'JetBrains Mono', 'Fira Code', Consolas, monospace",
        fontSize: 12,
        lineHeight: 1.25,
        scrollback: 5000,
        theme: buildXtermTheme(vars, isLightTerminalTheme()),
        // term.unicode（下面的 Unicode11Addon 要用）在 xterm 6 里属于 proposed API，
        // 不开这个开关会直接抛错，整个界面掉进 ErrorBoundary。
        allowProposedApi: true,
      });

      const fit = new FitAddon();
      term.loadAddon(fit);
      // 链接可点（输出里的 URL/文件路径直接打开）
      term.loadAddon(new WebLinksAddon());
      term.onSelectionChange(() => setHasSelection(term.hasSelection()));
      term.attachCustomKeyEventHandler((e) => {
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "a") {
          if (e.type === "keydown") {
            e.preventDefault();
            term.selectAll();
          }
          return false;
        }
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === "Enter" && term.hasSelection()) {
          if (e.type === "keydown") {
            e.preventDefault();
            e.stopPropagation();
            sendSelection.current();
          }
          return false;
        }
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
          if (e.type === "keydown") {
            e.preventDefault();
            setSearchOpen(true);
          }
          return false;
        }
        return true;
      });
      term.registerLinkProvider({
        provideLinks(line, callback) {
          const row = term.buffer.active.getLine(line - 1)?.translateToString(true) ?? "";
          const links = Array.from(row.matchAll(/(?:[\w.\-/\\]+\.[\w]+):(\d+)(?::\d+)?/g)).map((match) => {
            const text = match[0],
              start = match.index! + 1;
            const path = text.replace(/:\d+(?::\d+)?$/, "");
            return {
              text,
              range: { start: { x: start, y: line }, end: { x: start + text.length - 1, y: line } },
              activate: () => {
                if (!allowed.current || !activeCwd) return;
                const base = liveDirectory.current ?? activeCwd;
                const absolute = path.startsWith("/") ? path : base + "/" + path;
                if (!absolute.startsWith(activeCwd + "/")) return;
                const rel = absolute.slice(activeCwd.length + 1);
                if (!rel.startsWith("/") && !rel.split("/").includes(".."))
                  void openFile(activeCwd, rel, { line: Number(match[1]) });
              },
            };
          });
          callback(links);
        },
      });
      // CJK/emoji 列宽按 unicode11（中文输出不对齐的根治）
      const unicode11 = new Unicode11Addon();
      term.loadAddon(unicode11);
      term.unicode.activeVersion = "11";
      // 回滚搜索（Ctrl+F 搜索条）
      const search = new SearchAddon();
      term.loadAddon(search);
      searchAddonRef.current = search;
      try {
        search.onDidChangeResults((e) => setSearchCount(e.resultCount));
      } catch {
        // 旧版 addon 无此事件：计数保持 0，只上下跳转
      }
      // 回滚导出（.log 下载）
      const serialize = new SerializeAddon();
      term.loadAddon(serialize);
      serializeAddonRef.current = serialize;
      term.open(containerRef.current);
      termRef.current = term;
      fitAddonRef.current = fit;

      // Welcome header
      term.writeln("\x1b[90mAutumnFlow 终端\x1b[0m");
      if (hasCwd) {
        term.writeln(`\x1b[90m工作目录\x1b[0m ${activeCwd}`);
      } else {
        term.writeln("\x1b[33m[未选择工作目录]\x1b[0m \x1b[90m按 Ctrl+O 选择目录，或等待默认工作区加载\x1b[0m");
      }
      term.writeln("\x1b[90mEnter 运行 · Ctrl+` 显示/隐藏\x1b[0m");

      // Handle key input
      term.onData((data) => {
        // While probing, never interpret early keystrokes as a one-shot command.
        if (modeRef.current === "probing") return;
        // PTY 模式：全量透传给 shell（它自己回显；Ctrl+C 即 \x03 即 SIGINT）。
        if (modeRef.current === "pty") {
          const ws = wsRef.current;
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(data);
            if (data.includes("\r")) refreshBranch();
          }
          return;
        }
        // 运行中只响应 Ctrl+C（取消），其余输入丢弃防交错
        if (runningRef.current) {
          if (data === "\x03") handleCancel();
          return;
        }

        // Ctrl+F 搜索回滚 / Ctrl+L 清屏
        if (data === "\x06") {
          setSearchOpen(true);
          return;
        }
        if (data === "\x0c") {
          handleClear();
          return;
        }

        // Enter
        if (data === "\r") {
          const cmd = currentLineRef.current.trim();
          currentLineRef.current = "";
          historyIdxRef.current = -1;
          if (cmd) {
            historyRef.current.push(cmd);
            void executeRef.current(cmd, term);
          } else {
            printPrompt(term);
          }
          return;
        }

        // Backspace
        if (data === "\x7f" || data === "\b") {
          if (currentLineRef.current.length > 0) {
            currentLineRef.current = currentLineRef.current.slice(0, -1);
            term.write("\b \b");
          }
          return;
        }

        // Arrow Up (history)
        if (data === "\x1b[A") {
          if (historyRef.current.length > 0) {
            const nextIdx = historyIdxRef.current === -1
              ? historyRef.current.length - 1
              : Math.max(0, historyIdxRef.current - 1);
            historyIdxRef.current = nextIdx;
            const target = historyRef.current[nextIdx];
            // Clear current line
            while (currentLineRef.current.length > 0) {
              term.write("\b \b");
              currentLineRef.current = currentLineRef.current.slice(0, -1);
            }
            currentLineRef.current = target;
            term.write(target);
          }
          return;
        }

        // Arrow Down (history)
        if (data === "\x1b[B") {
          if (historyIdxRef.current !== -1) {
            const nextIdx = historyIdxRef.current + 1;
            if (nextIdx >= historyRef.current.length) {
              historyIdxRef.current = -1;
              while (currentLineRef.current.length > 0) {
                term.write("\b \b");
                currentLineRef.current = currentLineRef.current.slice(0, -1);
              }
            } else {
              historyIdxRef.current = nextIdx;
              const target = historyRef.current[nextIdx];
              while (currentLineRef.current.length > 0) {
                term.write("\b \b");
                currentLineRef.current = currentLineRef.current.slice(0, -1);
              }
              currentLineRef.current = target;
              term.write(target);
            }
          }
          return;
        }

        // Printable char
        if (data >= " " || data === "\t") {
          currentLineRef.current += data;
          term.write(data);
        }
      });
    }

    // Fit on open or maximize
    const timer = setTimeout(() => {
      try {
        fitAddonRef.current?.fit();
      } catch {
        // ignore
      }
    }, 100);

    return () => clearTimeout(timer);
  }, [isOpen, activeCwd]);

  // 主题切换时热更新 xterm 配色（不重建终端，输入行/历史保留）。
  useEffect(() => {
    if (!isOpen) return;
    const apply = () => {
      const term = termRef.current;
      if (term) term.options.theme = buildXtermTheme(readTerminalCssVars(), isLightTerminalTheme());
    };
    const mo = new MutationObserver(apply);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class", "style"] });
    return () => mo.disconnect();
  }, [isOpen]);
  // 首次打开时初始化几何：localStorage 优先，校验后按视口钳制。
  useEffect(() => {
    if (!isOpen) return;
    setGeom((prev) => {
      if (prev) return clampTerminalGeom(prev, window.innerWidth, window.innerHeight);
      const stored = loadTerminalGeom(geomKey);
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (stored) return clampTerminalGeom(stored, vw, vh);
      if (initialGeom) return clampTerminalGeom(initialGeom, vw, vh);
      return defaultTerminalGeom(vw, vh);
    });
  }, [isOpen, geomKey, initialGeom]);

  // 几何持久化（拖拽每帧写 localStorage 成本可忽略，失败静默）。
  useEffect(() => {
    if (!geom) return;
    try {
      localStorage.setItem(geomKey, JSON.stringify(geom));
    } catch {
      // ignore storage errors
    }
  }, [geom, geomKey]);

  // 视口变化时把面板钳回可见区。
  useEffect(() => {
    if (!isOpen) return;
    const onResize = () => {
      setGeom((prev) => (prev ? clampTerminalGeom(prev, window.innerWidth, window.innerHeight) : prev));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [isOpen]);

  // 拖拽/缩放走 window 级监听：pointer capture 在标题栏按钮上易丢，冒泡更稳。
  useEffect(() => {
    if (!dragging) return;
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      const dx = e.clientX - d.startX;
      const dy = e.clientY - d.startY;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      setGeom(d.mode === "move" ? moveTerminalGeom(d.orig, dx, dy, vw, vh) : resizeTerminalGeom(d.orig, d.mode, dx, dy, vw, vh));
    };
    const onUp = () => {
      dragRef.current = null;
      setDragging(false);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [dragging]);

  const beginDrag = (e: React.PointerEvent, mode: "move" | TerminalResizeDir) => {
    if (maximized || e.button !== 0) return;
    const cur = geom;
    if (!cur) return;
    e.preventDefault();
    dragRef.current = { mode, startX: e.clientX, startY: e.clientY, orig: cur };
    setDragging(true);
  };

  useEffect(() => {
    // 打开/几何变化后重排 xterm 列数（双 rAF 等布局落定）。
    let raf = 0;
    const fit = () => {
      try {
        fitAddonRef.current?.fit();
      } catch {
        // ignore
      }
    };
    raf = requestAnimationFrame(() => {
      raf = requestAnimationFrame(fit);
    });
    // 列数变化同步给 pty（debounced；oneshot 下空转）。
    notifyPtyResize();
    return () => cancelAnimationFrame(raf);
  }, [maximized, geom, isOpen, searchOpen]);

  const handleCancel = () => {
    const id = commandId.current;
    if (!id) return;
    void apiFetch("/api/universal/terminal/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    })
      .then((result) => {
        if (!result.ok && commandId.current === id) note("尚未确认命令停止，请重试");
      })
      .catch(() => note("网关连接失败，命令可能仍在运行"));
  };

  const executeCommand = async (command: string, term: Terminal) => {
    if (command === "clear" || command === "cls") {
      term.clear();
      printPrompt(term);
      return;
    }

    if (!hasCwd) {
      term.writeln("");
      term.writeln("\x1b[33m[未选择工作目录]\x1b[0m \x1b[90m请先按 Ctrl+O 选择目录后再执行命令\x1b[0m");
      printPrompt(term);
      return;
    }

    if (runningRef.current) return;
    commandId.current = newPtyId();
    setLastCommand(command);
    runningRef.current = true;
    setRunning(true);
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    term.writeln("");
    let written = 0;
    try {
      const res = await apiFetch("/api/universal/terminal/exec", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: activeCwd, command, id: commandId.current, results: true }),
        signal: ctrl.signal,
      });

      if (!res.ok || !res.body) {
        // 网关的 400（如工作目录不存在）带明确原因：原样显示，不只给状态码。
        const detail = await res
          .json()
          .then((b: { error?: string }) => b?.error || "")
          .catch((err: unknown) => {
            console.debug("[TerminalDrawer] 错误响应不是 JSON（已忽略，只显示状态码）:", err);
            return "";
          });
        term.writeln(`\x1b[31m[执行失败: HTTP ${res.status}${detail ? ` · ${detail}` : ""}]\x1b[0m`);
      } else {
        let truncated = false;
        let tail = "";
        for await (const { data: text, result } of readTerminalStream(res)) {
          if (ctrl.signal.aborted) break;
          if (result) setResult(result);
          if (truncated) {
            tail = (tail + text).slice(-256);
            continue;
          }
          scanOutput(text);
          // Normalize newlines for xterm
          const normalized = text.replace(/\r?\n/g, "\r\n");
          const { write, capped } = applyTerminalCap(written, normalized);
          if (write) {
            term.write(write);
            written += write.length;
          }
          if (capped) {
            // Draining keeps the command alive. Cancelling the response kills the process group.
            truncated = true;
            tail = normalized.slice(write.length).slice(-256);
            term.writeln("\r\n\x1b[33m[输出过长，中间内容已省略]\x1b[0m");
          }
        }
        if (truncated && !ctrl.signal.aborted) term.write(tail);
      }
    } catch (err: unknown) {
      const errorName = err !== null && typeof err === "object" && "name" in err
        ? (err as { name?: unknown }).name
        : undefined;
      if (ctrl.signal.aborted || errorName === "AbortError") {
        term.writeln("\x1b[33m[已取消]\x1b[0m");
      } else {
        console.error("[TerminalDrawer] command exec failed:", err);
        term.writeln(`\x1b[31m[错误: ${errorMessage(err)}]\x1b[0m`);
      }
    } finally {
      commandId.current = "";
      abortRef.current = null;
      runningRef.current = false;
      setRunning(false);
      if (!ctrl.signal.aborted) refreshBranch();
      printPrompt(term);
    }
  };

  executeRef.current = executeCommand;
  useEffect(() => {
    if (!isOpen || !active || !prefill) return;
    setPreview(prefill);
  }, [active, isOpen, prefill]);

  // Never type arbitrary tool output into a possibly busy PTY on receipt.
  const runPreview = () => {
    if (!preview.trim() || busy || mode === "probing" || !termRef.current) return;
    if (mode === "pty") {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(preview)) {
        note("命令含控制字符，已停止发送");
        return;
      }
      if (!confirm("将完整内容发送给当前终端。请确认 shell 位于预期目录，当前没有其他程序等待输入。")) return;
      ws.send(preview + "\r");
      setLastCommand(preview);
      refreshBranch();
    } else void executeCommand(preview, termRef.current);
    setPreview("");
    termRef.current.focus();
  };

  const handleClear = () => {
    if (termRef.current) {
      termRef.current.clear();
      if (modeRef.current === "oneshot") printPrompt(termRef.current);
    }
  };

  // 搜索条：输入即跳首个命中；关闭时清高亮。
  useEffect(() => {
    const addon = searchAddonRef.current;
    if (!addon || !termRef.current) return;
    if (!searchOpen || !searchText) {
      try {
        addon.clearActiveDecoration();
      } catch {
        // 旧版 addon 无此 API：忽略
      }
      return;
    }
    addon.findNext(searchText);
  }, [searchOpen, searchText]);

  const handleExport = () => {
    const addon = serializeAddonRef.current;
    if (!addon) return;
    const blob = new Blob([addon.serialize()], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = buildTerminalExportFilename(activeCwd);
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  const note = (text: string) => {
    termRef.current?.writeln(`\r\n\x1b[90m${text}\x1b[0m`);
  };

  const closePty = () => {
    const ws = wsRef.current;
    wsRef.current = null;
    try {
      ws?.close();
    } catch {
      // 关闭中：忽略
    }
  };

  const updateDirectory = (dir?: string) => {
    if (liveDirectory.current === dir) return;
    liveDirectory.current = dir;
    setShellCwd(dir);
    refreshBranch();
  };

  const handleKillPty = async () => {
    if (ending || !ptyIdRef.current || !confirm("结束此 shell 及前台程序？")) return;
    setEnding(true);
    try {
      const res = await apiFetch("/api/universal/terminal/pty/end", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ptyId: ptyIdRef.current }),
      });
      const result = await res.json();
      if (!result.ok) throw new Error(result.error);
      closePty();
      updateDirectory();
      ptyIdRef.current = "";
      sessionStorage.removeItem(ptyKey);
      setStatus(undefined);
      setExit("已结束");
      setPtyDead(true);
      setPorts([]);
      note("[PTY 会话已结束，重连将新建 shell]");
    } catch (err) {
      note(errorMessage(err));
    } finally {
      setEnding(false);
    }
  };

  const enterOneshotFallback = (reason: string | null) => {
    closePty();
    updateDirectory();
    setStatus(undefined);
    setMode("oneshot");
    if (reason) note(`[真 PTY 不可用：${reason}，已回落单次执行模式]`);
    if (termRef.current && !runningRef.current) printPrompt(termRef.current);
  };

  // PTY 连接：候选基址逐个试（同源 → 回环直连），全败即回落 oneshot。
  // ptyId 稳定复用：服务端保留期内的同 id 会话直接续接；无可续接才建新 shell。
  // 每个终端始终使用所属窗口的启动目录。
  const connectPty = (cwdOverride?: string) => {
    const term = termRef.current;
    if (!term) return;
    const sessionCwd = (cwdOverride?.trim() || activeCwd).trim();
    if (!sessionCwd) {
      enterOneshotFallback("未选择工作目录");
      return;
    }

    // ptyId 跨开关/重连保持稳定：同 id 才能续接服务端保留期内的原 shell；
    // 显式杀会话（handleKillPty）会轮转 id，保证下次是全新 shell。
    if (!ptyIdRef.current) ptyIdRef.current = newPtyId();
    const ptyId = ptyIdRef.current;
    sessionStorage.setItem(ptyKey, ptyId);
    const gatewayPort = import.meta.env.DEV ? Number(import.meta.env.VITE_GATEWAY_PORT) : Number(window.location.port);
    const bases = ptyWsCandidateBases(window.location.host, window.location.protocol, gatewayPort, getGatewayBase());
    setStatus(undefined);
    setResult(undefined);
    setMode("probing");
    setPtyDead(false);
    const attempt = (i: number) => {
      if (i >= bases.length) {
        enterOneshotFallback("PTY 连接失败");
        return;
      }
      let settled = false;
      const ws = new WebSocket(withTokenQuery(buildPtyWsUrl(bases[i], ptyId, sessionCwd, 80, 24) + "&trackCwd=status"));
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;
      ws.onopen = () => {
        if (wsRef.current !== ws) {
          ws.close();
          return;
        }
        settled = true;
        wsRef.current = ws;
        setMode("pty");
        setPtyDead(false);
        notifyPtyResize();
      };
      ws.onmessage = (ev) => {
        if (wsRef.current !== ws) return;
        if (ev.data instanceof ArrayBuffer) {
          const dir = new TextDecoder().decode(ev.data);
          if (dir.startsWith("{")) {
            try {
              const frame = JSON.parse(dir);
              if (frame.type === "terminal-result") {
                setResult(frame.result);
                return;
              }
              if (frame.type !== "shell-status") return;
              setStatus(frame);
              if (frame.shell) setShellLabel(frame.shell);
              updateDirectory(frame.cwd ?? undefined);
            } catch { /* ignore invalid metadata */ }
            return;
          }
          if (!dir || (dir.startsWith("/") && !dir.includes("\0"))) updateDirectory(dir || undefined);
        } else if (typeof ev.data === "string") {
          scanOutput(ev.data);
          termRef.current?.write(ev.data);
        }
      };
      ws.onerror = () => {
        if (wsRef.current !== ws) return;
        if (!settled) {
          settled = true;
          try {
            ws.close();
          } catch {
            // 忽略
          }
          attempt(i + 1);
        }
      };
      ws.onclose = (event) => {
        if (wsRef.current !== ws) return;
        if (!settled) {
          settled = true;
          attempt(i + 1);
          return;
        }
        // 建连后的断开：shell 退出或网关重启 → 显式重连入口，不静默重生
        //（自动重生会丢 shell 状态还让人困惑，loud 原则）。
        if (wsRef.current === ws) {
          wsRef.current = null;
          updateDirectory();
          setStatus(undefined);
          setExit(event.reason.startsWith("exited-") ? "已退出 · " + event.reason.slice(7) : "已断开");
          setPtyDead(true);
          if (event.reason === "workspace mismatch") {
            ptyIdRef.current = "";
            sessionStorage.removeItem(ptyKey);
            note("[终端启动目录已变化，重连将新建 shell]");
          } else if (event.reason.startsWith("exited-")) {
            note("[shell 已退出，重连将新建 shell]");
          } else if (event.reason === "superseded") {
            note("[该会话已在其他窗口打开，重连将接管会话]");
          } else {
            note("[PTY 连接断开，点击重连可尝试恢复]");
          }
        }
      };
    };
    attempt(0);
  };

  // 列数同步（fit 后调，debounced；未知会话 404 即忽略，由重连恢复）。
  const notifyPtyResize = () => {
    if (modeRef.current !== "pty" || !ptyIdRef.current) return;
    const term = termRef.current;
    const fit = fitAddonRef.current;
    if (!term || !fit) return;
    let dims: { cols: number; rows: number } | undefined;
    try {
      dims = fit.proposeDimensions() as { cols: number; rows: number } | undefined;
    } catch {
      return;
    }
    if (!dims?.cols || !dims?.rows) return;
    if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
    resizeTimerRef.current = setTimeout(() => {
      ptyResize(ptyIdRef.current, dims.cols, dims.rows).catch(() => {});
    }, 300);
  };

  // 打开即探活，隐藏只藏不杀：WS/shell 跨开关保留，真卸载才断（见下）。
  // 工作目录在创建窗口时绑定，由 TerminalWorkspace 分发命令预览。
  useEffect(() => {
    if (!isOpen || !activeCwd || ptyDead || runningRef.current) return;
    // 活连接仍在：只重排版，不重建（shell 状态零打扰）。
    const live = wsRef.current;
    if (live?.readyState === WebSocket.CONNECTING) return;
    if (modeRef.current === "pty" && live && live.readyState === WebSocket.OPEN) {
      try {
        fitAddonRef.current?.fit();
      } catch {
        // ignore
      }
      notifyPtyResize();
      return;
    }
    let cancelled = false;
    setMode("probing");
    setPtyDead(false);
    const connectCwd = activeCwd;
    ptyStatus()
      .then((s) => {
        if (cancelled) return;
        if (s.shellLabel || s.shell) setShellLabel(s.shellLabel || s.shell || "");
        if (s.available) connectPty(connectCwd);
        else enterOneshotFallback(s.reason);
      })
      .catch(() => {
        if (!cancelled) enterOneshotFallback("网关不可达");
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, activeCwd]);

  // 真卸载才断 WS（隐藏不断，会话保留）。
  useEffect(
    () => () => {
      closePty();
      abortRef.current?.abort();
      termRef.current?.dispose();
      termRef.current = null;
      if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
    },
    [],
  );
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !isOpen || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      fitAddonRef.current?.fit();
      notifyPtyResize();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [isOpen, docked]);
  useEffect(() => {
    if (isOpen && active && !preview) termRef.current?.focus();
  }, [active, isOpen, preview]);

  // 藏而不杀：从未打开过才不占 DOM；打开过后关闭只 display:none，
  // xterm/WS/shell 全保留，重开零重建（兼修“二次打开白屏”：旧代码 return null
  // 拆掉了 xterm 挂载点，重开又不再 open）。hooks 都在上面，提前 return 安全。
  const hidden = !isOpen;
  if (hidden && !termRef.current) return null;

  // 最大化：占视口主体（留边），禁用拖拽/缩放。
  const basePanelStyle: React.CSSProperties = maximized
    ? { left: 16, right: 16, top: 16, bottom: 16 }
    : geom
      ? { left: geom.x, top: geom.y, width: geom.w, height: geom.h }
      : { right: 16, bottom: 16, width: 640, height: 340 };
  const panelStyle: React.CSSProperties = hidden
    ? { ...basePanelStyle, display: "none" }
    : basePanelStyle;
  const wslDistro = parseWslDistro(activeCwd);

  const resizeHandle = (dir: TerminalResizeDir, className: string, cursor: string) => (
    <div
      onPointerDown={(e) => beginDrag(e, dir)}
      className={`absolute z-10 touch-none ${className}`}
      style={{ cursor }}
    />
  );

  const compact = !maximized && toolbar;
  const titleBar = (
    <div
        className={`${compact ? "h-7 w-full px-1" : "h-8 px-2 border-b border-border"} gap-1 overflow-x-auto flex items-center justify-between text-xs bg-card select-none shrink-0 ${maximized || docked ? "" : dragging ? "cursor-grabbing touch-none" : "cursor-move touch-none"}`}
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest("button")) return;
          if (!docked) beginDrag(e, "move");
        }}
      >
        <div className="flex min-w-10 flex-1 items-center gap-1.5 whitespace-nowrap font-medium text-foreground">
          {!compact && <TerminalIcon className="size-3.5 shrink-0 text-muted-foreground" />}
          {!compact && <span className="max-w-24 truncate">终端{label ? ` ${label}` : ""}</span>}
          {shellLabel && !wslDistro ? (
            <span
              className="hidden font-mono text-[10px] px-1.5 py-0.5 rounded border text-muted-foreground border-border bg-transparent max-w-[130px] truncate @[560px]:block"
              title={`实际 shell：${shellLabel}`}
            >
              {shellLabel}
            </span>
          ) : null}
          {/* 传输模式徽标：诚实展示当前是真 shell 还是回落 */}
          <span
            className={`font-mono text-[10px] px-1.5 py-0.5 rounded border ${
              mode === "pty"
                ? "text-muted-foreground border-border bg-transparent"
                : mode === "oneshot"
                  ? "text-warning border-warning/40 bg-warning/10"
                  : "text-muted-foreground border-border/60 bg-muted/40"
            }`}
            title={mode === "pty" ? "真 PTY 交互 shell" : mode === "oneshot" ? "单次执行回落（真 PTY 不可用）" : "正在探测真 PTY…"}
          >
            {mode === "pty" ? "PTY" : mode === "oneshot" ? "单次" : "…"}
          </span>
          {restricted && (
            <span className="text-xs text-warning" title="当前进程继承了 NoNewPrivs 限制，sudo 无法提权。需要管理员权限时请使用系统终端。">
              提权受限
            </span>
          )}
          {wslDistro ? (
            <span
              className="font-mono text-[10px] px-1.5 py-0.5 rounded border text-muted-foreground border-border bg-transparent"
              title={`WSL 发行版 ${wslDistro}：终端/git 经 wsl.exe 执行，文件直读 \\\\wsl$`}
            >
              WSL · {wslDistro}
            </span>
          ) : null}
          <div className="hidden @[520px]:flex min-w-16 items-center gap-1 text-[11px] text-muted-foreground font-mono px-1 max-w-[300px] truncate">
            <Folder className="w-3 h-3 shrink-0" />
            <span className="truncate" title={hasCwd ? (shellCwd ? "当前目录 · " + shellCwd + "\n启动目录 · " : "启动目录 · ") + activeCwd : "未选择工作目录，按 Ctrl+O 选择"}>
              {shellCwd || (hasCwd ? "启动目录 · " + activeCwd : "未选择工作目录（Ctrl+O 选择）")}
            </span>
          </div>
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-0.5 text-muted-foreground">
          {result && isOpen && (
            <TerminalResultView
              key={result.id}
              result={result}
              label={label || "终端"}
              shell={mode === "oneshot" ? "单次执行" : shellLabel}
              owner={owner}
              shared={resultShared}
              onShare={shareable && shareWith ? (enabled) => setApproved(enabled ? result.id : undefined) : undefined}
              onAttach={() => setMaximized(false)}
            />
          )}
          {onStatus && <Button size="xs" variant="ghost" onClick={onStatus}>终端状态</Button>}
          {onOpenGit && <Button size="xs" variant="ghost" onClick={onOpenGit} aria-label="查看终端目录的 Git 变更">Git</Button>}
          {onReturn && <Button size="xs" variant="outline" onClick={onReturn}>返回当前项目</Button>}
          {!docked && onDock && <Button size="xs" variant="ghost" onClick={onDock}>停靠</Button>}
          {ptyDead && mode === "pty" && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => connectPty()}
              className="h-6 px-1.5 text-[11px] gap-1 text-primary hover:text-primary"
              title="重连：3 分钟内续接原会话（含 shell 状态），超期或已退出则新建"
            >
              <RefreshCw className="w-3 h-3" />
              <span className="hidden @[780px]:inline">重连</span>
            </Button>
          )}
          {(running || (mode === "pty" && !ptyDead)) && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                // PTY 下停止 = 发 SIGINT（\x03），与终端里按 Ctrl+C 等价
                if (modeRef.current === "pty") {
                  const ws = wsRef.current;
                  if (ws && ws.readyState === WebSocket.OPEN) ws.send("\x03");
                } else {
                  handleCancel();
                }
              }}
              className="h-6 px-1.5 text-[11px] gap-1 text-destructive hover:text-destructive"
              title={mode === "pty" ? "发送 Ctrl+C 中断前台程序" : "取消当前命令 (Ctrl+C)"}
            >
              <Square className="w-3 h-3 fill-current" />
              <span className="hidden @[780px]:inline">停止</span>
            </Button>
          )}
          {mode === "pty" && !ptyDead && (
            <Button
              size="sm"
              variant="ghost"
              disabled={ending}
              onClick={handleKillPty}
              className="h-6 w-6 p-0 hover:text-destructive"
              title="结束 PTY 会话（立即杀 shell；只关窗口由右上 X 负责）"
            >
              <Power className="w-3.5 h-3.5" />
            </Button>
          )}
          {onNewWindow && (
            <Button
              size="sm"
              variant="ghost"
              onClick={onNewWindow}
              className="h-6 w-6 p-0 hover:text-foreground"
              title="新建终端窗口（独立 shell，可同时开多个）"
            >
              <Plus className="w-3.5 h-3.5" />
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setSearchOpen((v) => !v)}
            className={`h-6 w-6 p-0 ${searchOpen ? "text-foreground bg-muted" : "hover:text-foreground"}`}
            title="搜索回滚 (Ctrl+F)"
          >
            <Search className="w-3.5 h-3.5" />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={handleExport}
            className="h-6 w-6 p-0 hover:text-foreground"
            title="导出回滚为 .log"
          >
            <Download className="w-3.5 h-3.5" />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={handleClear}
            className="h-6 px-1.5 text-[11px] gap-1 hover:text-foreground"
            title="清屏 (Ctrl+L / clear)"
          >
            <Trash2 className="w-3 h-3" />
            <span className="hidden @[780px]:inline">清屏</span>
          </Button>

          <Button
            size="sm"
            variant="ghost"
            onClick={() => setMaximized(!maximized)}
            className="h-6 w-6 p-0 hover:text-foreground"
            title={maximized ? "还原高度" : "最大化"}
          >
            {maximized ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </Button>

          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              if (runningRef.current && !confirm("关闭终端将取消正在执行的命令，继续？")) return;
              if (runningRef.current) handleCancel();
              sessionStorage.removeItem(ptyKey);
              localStorage.removeItem(geomKey);
              onClose();
            }}
            className="h-6 w-6 p-0 hover:text-destructive"
            title="关闭此终端窗口（其他终端窗口保留；Ctrl+` 隐藏全部）"
          >
            <X className="w-3.5 h-3.5" />
          </Button>
        </div>
      </div>
  );

  return (
    <div
      className={docked && !maximized ? "@container relative flex min-w-0 flex-1 flex-col overflow-hidden border-r border-border bg-card" : "@container fixed z-40 bg-card border border-border rounded-xl shadow-xl flex flex-col overflow-hidden"}
      style={docked && !maximized ? { display: hidden ? "none" : undefined } : { ...panelStyle, zIndex }}
      onPointerDownCapture={() => onActivate?.()}
      aria-hidden={hidden}
    >
      {compact ? createPortal(titleBar, compact) : titleBar}

      {/* 搜索条 */}
      {searchOpen && (
        <div className="flex items-center gap-1.5 px-3 py-1.5 border-b border-border/70 bg-muted/40 text-xs shrink-0">
          <Search className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
          <input
            autoFocus
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (e.shiftKey) searchAddonRef.current?.findPrevious(searchText);
                else searchAddonRef.current?.findNext(searchText);
              } else if (e.key === "Escape") {
                setSearchOpen(false);
                setSearchText("");
              }
            }}
            placeholder="搜索回滚… Enter 下一个 · Shift+Enter 上一个 · Esc 关闭"
            className="flex-1 min-w-0 bg-transparent outline-none placeholder:text-muted-foreground/60 text-foreground"
          />
          {searchText && (
            <span className="font-mono text-[10px] text-muted-foreground tabular-nums shrink-0">
              {searchCount > 0 ? `${searchCount} 命中` : "无命中"}
            </span>
          )}
          <button
            type="button"
            onClick={() => searchAddonRef.current?.findPrevious(searchText)}
            className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
            title="上一个 (Shift+Enter)"
          >
            <ChevronUp className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => searchAddonRef.current?.findNext(searchText)}
            className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
            title="下一个 (Enter)"
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => {
              setSearchOpen(false);
              setSearchText("");
            }}
            className="p-1 rounded text-muted-foreground hover:text-destructive hover:bg-muted transition-colors"
            title="关闭 (Esc)"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {(preview || ports.length > 0 || lastCommand) && (
        <div className="flex shrink-0 items-center gap-2 overflow-x-auto border-b border-border px-2 py-1 text-xs">
          {preview ? (
            <>
              <Textarea
                aria-label="待执行命令"
                className="min-h-10 max-h-24 flex-1 font-mono text-xs"
                value={preview}
                onChange={(e) => setPreview(e.target.value)}
              />
              <Button size="xs" disabled={busy || mode === "probing" || ptyDead} onClick={runPreview}>
                {busy ? "终端忙碌" : "执行"}
              </Button>
              <Button variant="ghost" size="xs" onClick={() => setPreview("")}>
                取消
              </Button>
            </>
          ) : (
            <>
              {lastCommand && (
                <Button size="xs" variant="ghost" disabled={running} onClick={() => setPreview(lastCommand)}>
                  再次运行…
                </Button>
              )}
              {ports.map((url) => (
                <a
                  key={url}
                  className="shrink-0 text-primary hover:underline"
                  href={url}
                  target="_blank"
                  rel="noreferrer"
                >
                  {url} ↗
                </a>
              ))}
            </>
          )}
        </div>
      )}
      {/* Terminal Body（底色跟主题卡片走，xterm 画布同色无接缝） */}
      <div className="relative min-h-0 flex-1">
        <div className="h-full overflow-hidden bg-card px-2 py-1" ref={containerRef} />
        {hasSelection && (
          <Button
            size="xs"
            className="absolute right-5 top-1 z-10 shadow-sm"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => sendSelection.current()}
            title="附上完整选区，发送前可预览和移除（Ctrl / ⌘ + Shift + Enter）"
          >
            加入对话
          </Button>
        )}
      </div>

      {/* 八向缩放手柄（最大化时隐藏；拖拽中保持命中） */}
      {!maximized && !docked && (
        <>
          {resizeHandle("n", "left-2 right-2 top-0 h-1.5", "ns-resize")}
          {resizeHandle("s", "left-2 right-2 bottom-0 h-1.5", "ns-resize")}
          {resizeHandle("w", "top-2 bottom-2 left-0 w-1.5", "ew-resize")}
          {resizeHandle("e", "top-2 bottom-2 right-0 w-1.5", "ew-resize")}
          {resizeHandle("nw", "left-0 top-0 w-3 h-3", "nwse-resize")}
          {resizeHandle("se", "right-0 bottom-0 w-3 h-3", "nwse-resize")}
          {resizeHandle("ne", "right-0 top-0 w-3 h-3", "nesw-resize")}
          {resizeHandle("sw", "left-0 bottom-0 w-3 h-3", "nesw-resize")}
        </>
      )}
    </div>
  );
};
