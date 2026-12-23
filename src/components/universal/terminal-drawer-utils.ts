import type { ITheme } from "@xterm/xterm";

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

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
  cap: number = TERMINAL_OUTPUT_CAP,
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
  const short = (cwd.split(/[/\\]/).filter(Boolean).pop() || "terminal").replace(
    /[^\w\-一-鿿]+/g,
    "_",
  );
  return `terminal-${short}-${now}.log`;
}

/** 新 PTY 会话 id（纯函数，可测）：时间戳 + 随机尾。 */
export function newPtyId(now: number = Date.now(), rand: number = Math.random()): string {
  return `pty-${now}-${rand.toString(36).slice(2, 8)}`;
}

/** 浮动终端几何（纯函数，可测；组件只负责指针事件接线）。 */
export interface TerminalGeom {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const TERMINAL_MIN_W = 380;
export const TERMINAL_MIN_H = 200;
export const TERMINAL_GEOM_KEY = "acp_terminal_geom";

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

export function moveTerminalGeom(
  g: TerminalGeom,
  dx: number,
  dy: number,
  vw: number,
  vh: number,
): TerminalGeom {
  return clampTerminalGeom({ ...g, x: g.x + dx, y: g.y + dy }, vw, vh);
}

export type TerminalResizeDir = "n" | "s" | "e" | "w" | "nw" | "ne" | "sw" | "se";

export function resizeTerminalGeom(
  g: TerminalGeom,
  dir: TerminalResizeDir,
  dx: number,
  dy: number,
  vw: number,
  vh: number,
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

export function loadTerminalGeom(key: string = TERMINAL_GEOM_KEY): TerminalGeom | null {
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
