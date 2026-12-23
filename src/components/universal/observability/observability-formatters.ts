import type { StatusBarStatus } from "@/components/charts/status-bar";

export const HOUR = 60 * 60 * 1000;

export const WINDOWS = [
  { id: "1h", label: "1 小时", value: HOUR },
  { id: "6h", label: "6 小时", value: 6 * HOUR },
  { id: "24h", label: "24 小时", value: 24 * HOUR },
  { id: "7d", label: "7 天", value: 7 * 24 * HOUR },
  { id: "30d", label: "30 天", value: 30 * 24 * HOUR },
] as const;

export type WindowId = (typeof WINDOWS)[number]["id"];
export type DashboardSection = "overview" | "traces";

export const HEALTH_STATUSES: readonly StatusBarStatus[] = [
  { id: "operational", label: "正常", color: "hsl(var(--success))" },
  { id: "degraded", label: "部分失败", color: "hsl(var(--warning))" },
  { id: "outage", label: "全部失败", color: "hsl(var(--destructive))" },
  { id: "idle", label: "空闲", color: "hsl(var(--muted-foreground) / 0.25)" },
];

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 ms";
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  return `${(ms / 60_000).toFixed(1)} min`;
}

export function formatPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(value >= 0.995 ? 0 : 1)}%`;
}

export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 1 : 2)}M`;
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(2)}K`;
  return Math.round(value).toLocaleString("en-US");
}

export function formatCost(costUsd: number | null, currency: string | null): string {
  if (costUsd === null || !Number.isFinite(costUsd) || costUsd <= 0) return "—";
  const prefix = !currency || currency === "USD" ? "$" : `${currency} `;
  if (costUsd < 0.01) return `${prefix}${costUsd.toFixed(4)}`;
  return `${prefix}${costUsd.toFixed(2)}`;
}

export function formatTime(ms: number): string {
  return new Date(ms).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function formatCompactBytes(chars: number): string {
  if (!Number.isFinite(chars) || chars <= 0) return "0 B";
  if (chars >= 1_000_000) return `${(chars / 1_000_000).toFixed(1)} MB`;
  if (chars >= 1_000) return `${(chars / 1_000).toFixed(1)} KB`;
  return `${Math.round(chars)} B`;
}

export function formatBucket(ms: number, windowMs: number): string {
  const date = new Date(ms);
  if (windowMs > 7 * 24 * HOUR) {
    return `${date.getMonth() + 1}/${date.getDate()}`;
  }
  if (windowMs > 6 * HOUR) {
    return `${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, "0")}:00`;
  }
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function outcomeTone(outcome: string): "success" | "warning" | "destructive" | "neutral" {
  if (outcome === "ok") return "success";
  if (outcome === "cancelled") return "warning";
  if (outcome === "interrupted") return "neutral";
  return "destructive";
}

export function outcomeLabel(outcome: string): string {
  if (outcome === "ok") return "成功";
  if (outcome === "cancelled") return "已取消";
  if (outcome === "interrupted") return "已中断";
  if (outcome === "error") return "失败";
  return "未知";
}
