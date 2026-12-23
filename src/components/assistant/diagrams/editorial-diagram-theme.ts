export type DiagramType =
  | "mindmap"
  | "architecture"
  | "sequence"
  | "flowchart"
  | "quadrant"
  | "timeline";

export type AccentColor =
  | "emerald"
  | "blue"
  | "indigo"
  | "violet"
  | "amber"
  | "rose"
  | "cyan";

export interface EditorialDiagramCardProps {
  title: string;
  diagramType: DiagramType;
  description?: string;
  theme?: "light" | "dark" | "system";
  accent?: AccentColor;
  data: Record<string, unknown>;
}

/** 图表数据来自 MCP / JSON，进入渲染前按各图形状收窄。 */
export function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export interface ArchitectureNode extends Record<string, unknown> {
  id?: string;
  label?: string;
  title?: string;
  subtext?: string;
  type?: string;
  badge?: string;
  highlighted?: boolean;
  focus?: boolean;
}

export interface ArchitectureLayer extends Record<string, unknown> {
  id?: string;
  title?: string;
  name?: string;
  nodes?: ArchitectureNode[];
}

export interface ArchitectureConnection extends Record<string, unknown> {
  from?: string;
  to?: string;
  label?: string;
  highlighted?: boolean;
  dashed?: boolean;
}

export interface SequenceParticipant {
  id?: string;
  name?: string;
  label?: string;
}

export interface SequenceMessage extends Record<string, unknown> {
  from?: string | number;
  source?: string | number;
  fromParticipant?: string | number;
  to?: string | number;
  target?: string | number;
  toParticipant?: string | number;
  type?: string;
  dashed?: boolean;
  highlighted?: boolean;
  label?: string;
  text?: string;
  name?: string;
  title?: string;
}

export interface FlowStep extends Record<string, unknown> {
  id?: string | number;
  name?: string;
  label?: string;
  description?: string;
  subtext?: string;
  status?: string;
  isCurrent?: boolean;
  active?: boolean;
  highlighted?: boolean;
}

export interface FlowConnection extends Record<string, unknown> {
  from?: string | number;
  to?: string | number;
  source?: string | number;
  target?: string | number;
  label?: string;
}

export interface QuadrantItem extends Record<string, unknown> {
  label?: string;
  subtext?: string;
  quadrant?: number | string;
  x?: number;
  y?: number;
  highlighted?: boolean;
}

export interface AxisConfig {
  label?: string;
  low?: string;
  high?: string;
  left?: string;
  right?: string;
  bottom?: string;
  top?: string;
}

export interface Milestone extends Record<string, unknown> {
  period?: string;
  title?: string;
  description?: string;
  status?: string;
  highlighted?: boolean;
  date?: string;
  phase?: string;
}

export interface AccentStyleTokens {
  readonly border: string;
  readonly bg: string;
  readonly text: string;
  readonly fill: string;
  readonly stroke: string;
  readonly dot: string;
}

// 1-Accent 聚焦配色方案字典
export const ACCENT_MAP: Readonly<Record<AccentColor, AccentStyleTokens>> = {
  emerald: {
    border: "border-emerald-500/60",
    bg: "bg-emerald-500/10",
    text: "text-emerald-500 dark:text-emerald-400",
    fill: "#10b981",
    stroke: "#10b981",
    dot: "bg-emerald-500",
  },
  blue: {
    border: "border-blue-500/60",
    bg: "bg-blue-500/10",
    text: "text-blue-500 dark:text-blue-400",
    fill: "#3b82f6",
    stroke: "#3b82f6",
    dot: "bg-blue-500",
  },
  indigo: {
    border: "border-indigo-500/60",
    bg: "bg-indigo-500/10",
    text: "text-indigo-500 dark:text-indigo-400",
    fill: "#6366f1",
    stroke: "#6366f1",
    dot: "bg-indigo-500",
  },
  violet: {
    border: "border-violet-500/60",
    bg: "bg-violet-500/10",
    text: "text-violet-500 dark:text-violet-400",
    fill: "#8b5cf6",
    stroke: "#8b5cf6",
    dot: "bg-violet-500",
  },
  amber: {
    border: "border-amber-500/60",
    bg: "bg-amber-500/10",
    text: "text-amber-500 dark:text-amber-400",
    fill: "#f59e0b",
    stroke: "#f59e0b",
    dot: "bg-amber-500",
  },
  rose: {
    border: "border-rose-500/60",
    bg: "bg-rose-500/10",
    text: "text-rose-500 dark:text-rose-400",
    fill: "#f43f5e",
    stroke: "#f43f5e",
    dot: "bg-rose-500",
  },
  cyan: {
    border: "border-cyan-500/60",
    bg: "bg-cyan-500/10",
    text: "text-cyan-500 dark:text-cyan-400",
    fill: "#06b6d4",
    stroke: "#06b6d4",
    dot: "bg-cyan-500",
  },
};

export interface DiagramSvgPalette {
  readonly cardBg: string;
  readonly cardBorder: string;
  readonly cardBorderStrong: string;
  readonly containerFill: string;
  readonly containerFillMuted: string;
  readonly containerStroke: string;
  readonly highlightFill: string;
  readonly highlightQuadFill: string;
  readonly axisStroke: string;
  readonly arrowNeutral: string;
  readonly titleText: string;
  readonly nodeTitleText: string;
  readonly layerLabelText: string;
  readonly subtextText: string;
  readonly badgeBg: string;
  readonly badgeBorder: string;
  readonly badgeText: string;
  readonly messageText: string;
  readonly dotPending: string;
  readonly dotCurrentStroke: string;
}

const DARK_SVG_PALETTE: DiagramSvgPalette = {
  cardBg: "#181e28",
  cardBorder: "rgba(255, 255, 255, 0.12)",
  cardBorderStrong: "rgba(255, 255, 255, 0.15)",
  containerFill: "rgba(255, 255, 255, 0.02)",
  containerFillMuted: "rgba(255, 255, 255, 0.01)",
  containerStroke: "rgba(255, 255, 255, 0.12)",
  highlightFill: "rgba(16, 185, 129, 0.15)",
  highlightQuadFill: "rgba(16, 185, 129, 0.1)",
  axisStroke: "rgba(255, 255, 255, 0.2)",
  arrowNeutral: "#64748b",
  titleText: "#f8fafc",
  nodeTitleText: "#f1f5f9",
  layerLabelText: "#94a3b8",
  subtextText: "#94a3b8",
  badgeBg: "#1e293b",
  badgeBorder: "rgba(255, 255, 255, 0.18)",
  badgeText: "#e2e8f0",
  messageText: "#e2e8f0",
  dotPending: "#334155",
  dotCurrentStroke: "#ffffff",
};

const LIGHT_SVG_PALETTE: DiagramSvgPalette = {
  cardBg: "#ffffff",
  cardBorder: "#cbd5e1",
  cardBorderStrong: "#cbd5e1",
  containerFill: "rgba(0, 0, 0, 0.02)",
  containerFillMuted: "rgba(0, 0, 0, 0.01)",
  containerStroke: "rgba(0, 0, 0, 0.12)",
  highlightFill: "rgba(16, 185, 129, 0.1)",
  highlightQuadFill: "rgba(16, 185, 129, 0.06)",
  axisStroke: "rgba(0, 0, 0, 0.15)",
  arrowNeutral: "#94a3b8",
  titleText: "#0f172a",
  nodeTitleText: "#0f172a",
  layerLabelText: "#475569",
  subtextText: "#64748b",
  badgeBg: "#ffffff",
  badgeBorder: "#cbd5e1",
  badgeText: "#334155",
  messageText: "#1e293b",
  dotPending: "#cbd5e1",
  dotCurrentStroke: "#0f172a",
};

export function getDiagramSvgPalette(isDark: boolean): DiagramSvgPalette {
  return isDark ? DARK_SVG_PALETTE : LIGHT_SVG_PALETTE;
}
