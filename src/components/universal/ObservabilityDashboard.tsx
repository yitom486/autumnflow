import { memo, useMemo, useState } from "react";
import {
  Activity,
  BarChart3,
  Bot,
  CheckCircle2,
  ChevronRight,
  CircleDot,
  Coins,
  Cpu,
  Database,
  Gauge,
  Layers,
  Pause,
  Play,
  RefreshCw,
  Server,
  Sparkles,
  TriangleAlert,
  Wrench,
  XCircle,
} from "lucide-react";
import {
  useObservabilityOverview,
  useObservabilityTrace,
  useObservabilityTraces,
} from "@/lib/acp-queries";
import { buildDiagnosisPrompt } from "@/lib/observability-diagnosis";
import { cn } from "@/lib/utils";
import {
  BarChart,
  BarChartLegend,
  BarChartPlot,
  BarChartTooltip,
  type BarChartSeries,
} from "@/components/charts/bar-chart";
import {
  DonutChart,
  DonutChartCenter,
  DonutChartLegend,
  DonutChartPlot,
  type DonutSegment,
} from "@/components/charts/donut-chart";
import {
  StatusBar,
  StatusBarLegend,
  StatusBarPlot,
  StatusBarTooltip,
  type StatusBarDatum,
  type StatusBarStatus,
} from "@/components/charts/status-bar";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/motion/tabs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import {
  EMPTY_OBSERVABILITY_TOKEN_SUMMARY,
  EMPTY_OBSERVABILITY_TOOL_SUMMARY,
  type ObservabilityAgentStat,
  type ObservabilityDailyTokenPoint,
  type ObservabilityOverview,
  type ObservabilitySpanView,
  type ObservabilityThroughputBucket,
  type ObservabilityTokenSummary,
  type ObservabilityToolSummary,
  type ObservabilityTraceSummary,
  type ObservabilityTraceView,
} from "../../../shared/observability";

const HOUR = 60 * 60 * 1000;
const WINDOWS = [
  { id: "1h", label: "1 小时", value: HOUR },
  { id: "6h", label: "6 小时", value: 6 * HOUR },
  { id: "24h", label: "24 小时", value: 24 * HOUR },
  { id: "7d", label: "7 天", value: 7 * 24 * HOUR },
  { id: "30d", label: "30 天", value: 30 * 24 * HOUR },
] as const;

type WindowId = (typeof WINDOWS)[number]["id"];
type DashboardSection = "overview" | "traces";

const HEALTH_STATUSES: readonly StatusBarStatus[] = [
  { id: "operational", label: "正常", color: "hsl(var(--success))" },
  { id: "degraded", label: "部分失败", color: "hsl(var(--warning))" },
  { id: "outage", label: "全部失败", color: "hsl(var(--destructive))" },
  { id: "idle", label: "空闲", color: "hsl(var(--muted-foreground) / 0.25)" },
];

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 ms";
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  return `${(ms / 60_000).toFixed(1)} min`;
}

function formatPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(value >= 0.995 ? 0 : 1)}%`;
}

function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 1 : 2)}M`;
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(2)}K`;
  return Math.round(value).toLocaleString("en-US");
}

function formatCost(costUsd: number | null, currency: string | null): string {
  if (costUsd === null || !Number.isFinite(costUsd) || costUsd <= 0) return "—";
  const prefix = !currency || currency === "USD" ? "$" : `${currency} `;
  if (costUsd < 0.01) return `${prefix}${costUsd.toFixed(4)}`;
  return `${prefix}${costUsd.toFixed(2)}`;
}

function formatTime(ms: number): string {
  return new Date(ms).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatCompactBytes(chars: number): string {
  if (!Number.isFinite(chars) || chars <= 0) return "0 B";
  if (chars >= 1_000_000) return `${(chars / 1_000_000).toFixed(1)} MB`;
  if (chars >= 1_000) return `${(chars / 1_000).toFixed(1)} KB`;
  return `${Math.round(chars)} B`;
}

function formatBucket(ms: number, windowMs: number): string {
  const date = new Date(ms);
  if (windowMs > 7 * 24 * HOUR) {
    return `${date.getMonth() + 1}/${date.getDate()}`;
  }
  if (windowMs > 6 * HOUR) {
    return `${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, "0")}:00`;
  }
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function outcomeTone(outcome: string): "success" | "warning" | "destructive" | "neutral" {
  if (outcome === "ok") return "success";
  if (outcome === "cancelled") return "warning";
  if (outcome === "interrupted") return "neutral";
  return "destructive";
}

function outcomeLabel(outcome: string): string {
  if (outcome === "ok") return "成功";
  if (outcome === "cancelled") return "已取消";
  if (outcome === "interrupted") return "已中断";
  if (outcome === "error") return "失败";
  return "未知";
}

const MetricCard = memo(function MetricCard({
  label,
  value,
  hint,
  icon: Icon,
  tone = "default",
}: {
  label: string;
  value: string;
  hint: string;
  icon: React.ComponentType<{ className?: string }>;
  tone?: "default" | "success" | "warning" | "destructive";
}) {
  return (
    <Card size="sm" className="gap-1.5 py-3">
      <CardHeader className="flex flex-row items-start justify-between gap-2 pb-0">
        <div className="min-w-0">
          <CardDescription className="text-[11px]">{label}</CardDescription>
          <CardTitle className="mt-1 text-xl leading-none font-semibold tracking-tight tabular-nums">
            {value}
          </CardTitle>
        </div>
        <span
          className={cn(
            "grid size-7 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground",
            tone === "success" && "bg-success/15 text-success",
            tone === "warning" && "bg-warning/15 text-warning",
            tone === "destructive" && "bg-destructive/10 text-destructive",
          )}
        >
          <Icon className="size-3.5" />
        </span>
      </CardHeader>
      <CardContent className="pt-0">
        <p className="truncate text-[11px] text-muted-foreground" title={hint}>
          {hint}
        </p>
      </CardContent>
    </Card>
  );
});

const MetricStrip = memo(function MetricStrip({
  totals,
  tokens,
}: {
  totals: ObservabilityOverview["totals"];
  tokens: ObservabilityTokenSummary;
}) {
  const outputTotal = tokens.outputTokens + tokens.additiveThoughtTokens;
  const tokenHint =
    tokens.turnsWithUsage > 0
      ? `新输入 ${formatCompactTokens(tokens.uncachedInputTokens)} · 输出 ${formatCompactTokens(outputTotal)}${tokens.stepCount > 0 ? ` · ${tokens.stepCount} 步` : ""}`
      : "当前窗口暂无结算 Token";

  const cacheHint =
    tokens.contextPeakRatio !== null
      ? `缓存读 ${formatCompactTokens(tokens.cachedReadTokens)} · 上下文峰值 ${formatPercent(tokens.contextPeakRatio)}`
      : tokens.cachedReadTokens > 0
        ? `缓存命中 ${formatCompactTokens(tokens.cachedReadTokens)}`
        : "暂无缓存命中数据";

  return (
    <section className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-5">
      <MetricCard
        label="轮次"
        value={totals.turns.toLocaleString("en-US")}
        hint={`成功 ${totals.ok} · 错误 ${totals.errors} · 活跃 ${totals.activeTurns}`}
        icon={Activity}
      />
      <MetricCard
        label="成功率"
        value={totals.turns > 0 ? formatPercent(totals.successRate) : "—"}
        hint={`取消 ${totals.cancelled} · 中断 ${totals.interrupted}`}
        icon={CheckCircle2}
        tone={
          totals.turns === 0
            ? "default"
            : totals.successRate >= 0.95
              ? "success"
              : totals.successRate >= 0.8
                ? "warning"
                : "destructive"
        }
      />
      <MetricCard
        label="P95 延迟"
        value={formatDuration(totals.latency.p95Ms)}
        hint={`P50 ${formatDuration(totals.latency.p50Ms)} · Max ${formatDuration(totals.latency.maxMs)}`}
        icon={Gauge}
        tone={totals.latency.p95Ms > 60_000 ? "warning" : "default"}
      />
      <MetricCard
        label="净消耗 Token"
        value={tokens.turnsWithUsage > 0 ? formatCompactTokens(tokens.netTokens) : "—"}
        hint={tokenHint}
        icon={Coins}
      />
      <MetricCard
        label="缓存命中率"
        value={formatPercent(tokens.cacheHitRate)}
        hint={cacheHint}
        icon={Layers}
        tone={
          tokens.cacheHitRate === null
            ? "default"
            : tokens.cacheHitRate >= 0.7
              ? "success"
              : "warning"
        }
      />
    </section>
  );
});

const ThroughputCard = memo(function ThroughputCard({
  throughput,
  windowMs,
  windowLabel,
}: {
  throughput: readonly ObservabilityThroughputBucket[];
  windowMs: number;
  windowLabel: string;
}) {
  const { categories, series, statusData } = useMemo(() => {
    const cats: string[] = [];
    const okValues: number[] = [];
    const errValues: number[] = [];
    const statusItems: StatusBarDatum[] = [];

    for (const bucket of throughput) {
      const label = formatBucket(bucket.bucketMs, windowMs);
      const okCount = Math.max(0, bucket.total - bucket.errors);
      cats.push(label);
      okValues.push(okCount);
      errValues.push(bucket.errors);

      const status =
        bucket.total === 0
          ? "idle"
          : bucket.errors === 0
            ? "operational"
            : bucket.errors >= bucket.total
              ? "outage"
              : "degraded";
      statusItems.push({
        id: String(bucket.bucketMs),
        label,
        status,
        description:
          bucket.total === 0
            ? "无轮次"
            : `共 ${bucket.total} 轮 · 正常 ${okCount} · 失败 ${bucket.errors}`,
      });
    }

    const barSeries: BarChartSeries[] = [
      {
        id: "ok",
        name: "正常轮次",
        color: "hsl(var(--primary))",
        values: okValues,
      },
      {
        id: "errors",
        name: "失败轮次",
        color: "hsl(var(--destructive))",
        values: errValues,
      },
    ];

    return { categories: cats, series: barSeries, statusData: statusItems };
  }, [throughput, windowMs]);

  return (
    <Card size="sm" className="min-w-0">
      <CardHeader className="flex flex-row items-center justify-between gap-2 border-b border-border/60">
        <div>
          <CardTitle className="text-sm">吞吐与健康走势</CardTitle>
          <CardDescription className="text-[11px]">
            最近 {windowLabel} 按时钟对齐分桶的轮次分布
          </CardDescription>
        </div>
        <Badge variant="outline" className="font-mono text-[10px]">
          {throughput.length} buckets
        </Badge>
      </CardHeader>
      <CardContent className="space-y-4 pt-3">
        <BarChart
          series={series}
          categories={categories}
          layout="stacked"
          orientation="vertical"
          label="轮次吞吐与错误分布"
          formatValue={(v) => `${Math.round(v)} 轮`}
          formatTick={(v) => String(Math.round(v))}
          labels={{
            noData: "当前窗口暂无吞吐记录",
            total: "合计",
          }}
        >
          <BarChartPlot height={196} />
          <BarChartTooltip />
          <BarChartLegend />
        </BarChart>

        <div className="border-t border-border/50 pt-3">
          <div className="mb-1.5 flex items-center justify-between text-[11px] text-muted-foreground">
            <span>分桶健康状态条</span>
            <span>悬停或聚焦查看单桶明细</span>
          </div>
          <StatusBar
            data={statusData}
            statuses={HEALTH_STATUSES}
            label="分桶健康历史"
            className="space-y-2"
            labels={{
              period: "时段",
              status: "状态",
              details: "详情",
              empty: "暂无分桶数据",
            }}
          >
            <StatusBarPlot barClassName="h-5" />
            <StatusBarTooltip />
            <StatusBarLegend />
          </StatusBar>
        </div>
      </CardContent>
    </Card>
  );
});

const TokenBreakdownCard = memo(function TokenBreakdownCard({
  tokens,
}: {
  tokens: ObservabilityTokenSummary;
}) {
  const segments = useMemo<DonutSegment[]>(() => {
    const out: DonutSegment[] = [];
    if (tokens.uncachedInputTokens > 0) {
      out.push({
        id: "uncached",
        name: "新输入 (Uncached)",
        value: tokens.uncachedInputTokens,
        color: "hsl(var(--signal))",
      });
    }
    if (tokens.cachedReadTokens > 0) {
      out.push({
        id: "cachedRead",
        name: "缓存命中 (Cache Read)",
        value: tokens.cachedReadTokens,
        color: "hsl(var(--success))",
      });
    }
    if (tokens.cachedWriteTokens > 0) {
      out.push({
        id: "cachedWrite",
        name: "缓存写入 (Cache Write)",
        value: tokens.cachedWriteTokens,
        color: "hsl(var(--warning))",
      });
    }
    const outputTotal = tokens.outputTokens + tokens.additiveThoughtTokens;
    if (outputTotal > 0) {
      out.push({
        id: "output",
        name: tokens.thoughtTokens > 0 ? "输出（含思考）" : "输出 (Output)",
        value: outputTotal,
        color: "hsl(var(--primary))",
      });
    }
    return out;
  }, [tokens]);

  const totalOutput = tokens.outputTokens + tokens.additiveThoughtTokens;

  return (
    <Card size="sm" className="flex min-w-0 flex-col">
      <CardHeader className="flex flex-row items-center justify-between gap-2 border-b border-border/60">
        <div>
          <CardTitle className="text-sm">Token 核算与上下文水位</CardTitle>
          <CardDescription className="text-[11px]">
            区分净新消耗与缓存命中，上下文水位不跨轮累加
          </CardDescription>
        </div>
        <Badge variant="outline" className="font-mono text-[10px]">
          {tokens.turnsWithUsage} 轮结算{tokens.stepCount > 0 ? ` · ${tokens.stepCount} 步` : ""}
        </Badge>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col justify-between gap-3 pt-3">
        {segments.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center py-8 text-center">
            <Coins className="mb-2 size-5 text-muted-foreground/60" />
            <p className="text-xs text-muted-foreground">当前窗口暂无已结算的 Token 用量记录。</p>
            <p className="mt-1 text-[11px] text-muted-foreground/80">
              完成一轮带 usage 上报的对话后将自动汇总。
            </p>
          </div>
        ) : (
          <DonutChart
            segments={segments}
            thickness={20}
            gap={3}
            label="Token 用量构成"
            formatValue={formatCompactTokens}
            labels={{ total: "总交互量" }}
          >
            <div className="grid items-center gap-3 sm:grid-cols-[minmax(0,11.5rem)_1fr]">
              <DonutChartPlot className="max-w-44">
                <DonutChartCenter totalLabel="总交互 Token" />
              </DonutChartPlot>
              <DonutChartLegend className="space-y-0.5" />
            </div>
          </DonutChart>
        )}

        <div className="space-y-2 border-t border-border/50 pt-3">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            <div className="rounded-lg bg-muted/50 px-2.5 py-2">
              <p className="text-[10px] text-muted-foreground">累计输入</p>
              <p className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-foreground">
                {formatCompactTokens(tokens.totalPromptTokens)}
              </p>
              <p className="truncate text-[10px] text-muted-foreground">
                新 {formatCompactTokens(tokens.uncachedInputTokens)} · 写 {formatCompactTokens(tokens.cachedWriteTokens)}
              </p>
            </div>
            <div className="rounded-lg bg-muted/50 px-2.5 py-2">
              <p className="text-[10px] text-muted-foreground">累计输出</p>
              <p className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-foreground">
                {formatCompactTokens(totalOutput)}
              </p>
              <p className="truncate text-[10px] text-muted-foreground">
                {tokens.thoughtTokens > 0 ? `含思考 ${formatCompactTokens(tokens.thoughtTokens)}` : "回复与工具调用"}
              </p>
            </div>
            <div className="rounded-lg bg-muted/50 px-2.5 py-2">
              <p className="text-[10px] text-muted-foreground">净新消耗</p>
              <p className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-foreground">
                {formatCompactTokens(tokens.netTokens)}
              </p>
              <p className="truncate text-[10px] text-muted-foreground">
                缓存读 {formatCompactTokens(tokens.cachedReadTokens)}
              </p>
            </div>
            <div className="rounded-lg bg-muted/50 px-2.5 py-2">
              <p className="text-[10px] text-muted-foreground">上下文峰值 / 均值</p>
              <p className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-foreground">
                {formatPercent(tokens.contextPeakRatio)} / {formatPercent(tokens.contextAvgRatio)}
              </p>
            </div>
            <div className="rounded-lg bg-muted/50 px-2.5 py-2">
              <p className="text-[10px] text-muted-foreground">水位会话数</p>
              <p className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-foreground">
                {tokens.contextSessions} 会话
              </p>
            </div>
            <div className="rounded-lg bg-muted/50 px-2.5 py-2">
              <p className="text-[10px] text-muted-foreground">估算费用</p>
              <p className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-foreground">
                {formatCost(tokens.estimatedCostUsd, tokens.currency)}
              </p>
            </div>
          </div>

          <p className="text-[10px] leading-relaxed text-muted-foreground">
            口径说明：净新消耗 = 新输入 + 缓存写 + 输出（不含缓存读，推理子项不重复计入）；上下文水位仅取会话单步快照峰值/均值，绝不跨轮累加。
            {tokens.snapshotOnlyAgents.length > 0 && (
              <>
                {" "}
                历史快照 Agent：<span className="font-mono text-foreground">{tokens.snapshotOnlyAgents.join(", ")}</span>（旧轮次未记录整轮多步累计）。
              </>
            )}
          </p>
        </div>
      </CardContent>
    </Card>
  );
});

const DAILY_SERIES_META = [
  { id: "uncached", label: "新输入", color: "hsl(var(--signal))" },
  { id: "cachedWrite", label: "缓存写", color: "hsl(var(--warning))" },
  { id: "output", label: "输出", color: "hsl(var(--primary))" },
  { id: "cachedRead", label: "缓存命中", color: "hsl(var(--success))" },
] as const;

type DailySeriesId = (typeof DAILY_SERIES_META)[number]["id"];

const DailyTokenTrendCard = memo(function DailyTokenTrendCard({
  daily,
}: {
  daily: readonly ObservabilityDailyTokenPoint[];
}) {
  const [hidden, setHidden] = useState<ReadonlySet<DailySeriesId>>(() => new Set());

  const toggleSeries = (id: DailySeriesId) => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else if (DAILY_SERIES_META.length - next.size > 1) {
        next.add(id);
      }
      return next;
    });
  };

  const { categories, series, activeDays, peakDay, totalNet } = useMemo(() => {
    const cats = daily.map((d) => d.day.slice(5));
    const built: BarChartSeries[] = [];
    for (const meta of DAILY_SERIES_META) {
      if (hidden.has(meta.id)) continue;
      built.push({
        id: meta.id,
        name: meta.label,
        color: meta.color,
        values: daily.map((d) => {
          if (meta.id === "uncached") return d.uncachedInputTokens;
          if (meta.id === "cachedWrite") return d.cachedWriteTokens;
          if (meta.id === "output") return d.outputTokens + d.additiveThoughtTokens;
          return d.cachedReadTokens;
        }),
      });
    }
    let daysWithData = 0;
    let netSum = 0;
    let best: ObservabilityDailyTokenPoint | null = null;
    for (const d of daily) {
      if (d.totalTokens > 0) daysWithData += 1;
      netSum += d.netTokens;
      if (d.totalTokens > 0 && (!best || d.totalTokens > best.totalTokens)) {
        best = d;
      }
    }
    return {
      categories: cats,
      series: built,
      activeDays: daysWithData,
      peakDay: best,
      totalNet: netSum,
    };
  }, [daily, hidden]);

  return (
    <Card size="sm" className="min-w-0">
      <CardHeader className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60">
        <div>
          <CardTitle className="flex items-center gap-1.5 text-sm">
            <BarChart3 className="size-3.5 text-muted-foreground" />
            每日 Token 消耗分析
          </CardTitle>
          <CardDescription className="text-[11px]">
            按本地自然日堆叠统计 · 点击下方标签可隐藏「缓存命中」以看清净新输入与输出走势
          </CardDescription>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline" className="font-mono text-[10px]">
            近 {daily.length} 天 · 活跃 {activeDays} 天
          </Badge>
          {activeDays > 0 && (
            <Badge variant="outline" className="font-mono text-[10px]">
              净新累计 {formatCompactTokens(totalNet)}
            </Badge>
          )}
          {peakDay && (
            <Badge variant="outline" className="font-mono text-[10px]">
              峰值 {peakDay.day.slice(5)} ({formatCompactTokens(peakDay.totalTokens)})
            </Badge>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-3 pt-3">
        <BarChart
          series={series}
          categories={categories}
          layout="stacked"
          orientation="vertical"
          label="每日 Token 消耗堆叠图"
          formatValue={formatCompactTokens}
          formatTick={formatCompactTokens}
          labels={{
            noData: "最近时间段暂无每日 Token 结算记录",
            total: "当日合计",
          }}
        >
          <BarChartPlot height={200} />
          <BarChartTooltip />
          <BarChartLegend />
        </BarChart>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {DAILY_SERIES_META.map((meta) => {
              const isHidden = hidden.has(meta.id);
              const isLastVisible = !isHidden && DAILY_SERIES_META.length - hidden.size <= 1;
              return (
                <Button
                  key={meta.id}
                  type="button"
                  size="sm"
                  variant={isHidden ? "ghost" : "outline"}
                  disabled={isLastVisible}
                  onClick={() => toggleSeries(meta.id)}
                  aria-pressed={!isHidden}
                  className={cn(
                    "h-6 gap-1.5 px-2 text-[10px]",
                    isHidden && "opacity-50",
                  )}
                >
                  <span
                    className="size-2 rounded-full"
                    style={{ backgroundColor: meta.color }}
                  />
                  {meta.label}
                </Button>
              );
            })}
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() =>
              setHidden((prev) =>
                prev.has("cachedRead") ? new Set() : new Set<DailySeriesId>(["cachedRead"]),
              )
            }
            className="h-6 px-2 text-[10px] text-muted-foreground"
          >
            {hidden.has("cachedRead") ? "恢复显示缓存命中" : "仅看净新消耗（隐藏缓存读）"}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
});

const ToolActivityCard = memo(function ToolActivityCard({
  tools,
}: {
  tools: ObservabilityToolSummary;
}) {
  const maxToolCalls = Math.max(1, ...tools.topTools.map((item) => item.calls));
  const failRate = tools.totalCalls > 0 ? tools.failedCalls / tools.totalCalls : null;

  return (
    <Card size="sm" className="min-w-0">
      <CardHeader className="flex flex-row items-center justify-between gap-2 border-b border-border/60">
        <div>
          <CardTitle className="flex items-center gap-1.5 text-sm">
            <Wrench className="size-3.5 text-muted-foreground" />
            工具调用与轮次构成
          </CardTitle>
          <CardDescription className="text-[11px]">
            工具频次、失败率，以及含工具轮次与纯对话轮次的真实 Token 均值对比
          </CardDescription>
        </div>
        <Badge variant="outline" className="font-mono text-[10px]">
          {tools.totalCalls} 次调用
        </Badge>
      </CardHeader>
      <CardContent className="space-y-3 pt-3">
        <div className="grid grid-cols-3 gap-2">
          <div className="rounded-lg bg-muted/50 px-2.5 py-2">
            <p className="text-[10px] text-muted-foreground">总调用 / 均每轮</p>
            <p className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-foreground">
              {tools.totalCalls} · {tools.avgCallsPerTurn}/轮
            </p>
            <p className="truncate text-[10px] text-muted-foreground">
              失败 {tools.failedCalls}
              {failRate !== null ? ` (${formatPercent(failRate)})` : ""}
            </p>
          </div>
          <div className="rounded-lg bg-muted/50 px-2.5 py-2">
            <p className="text-[10px] text-muted-foreground">含工具轮次均值</p>
            <p className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-foreground">
              {tools.toolTurnsAvgNetTokens !== null
                ? `${formatCompactTokens(tools.toolTurnsAvgNetTokens)} 净新`
                : "—"}
            </p>
            <p className="truncate text-[10px] text-muted-foreground">
              {tools.toolTurns} 轮
              {tools.toolTurnsAvgTotalTokens !== null
                ? ` · 总 ${formatCompactTokens(tools.toolTurnsAvgTotalTokens)}`
                : ""}
            </p>
          </div>
          <div className="rounded-lg bg-muted/50 px-2.5 py-2">
            <p className="text-[10px] text-muted-foreground">纯对话轮次均值</p>
            <p className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-foreground">
              {tools.chatOnlyTurnsAvgNetTokens !== null
                ? `${formatCompactTokens(tools.chatOnlyTurnsAvgNetTokens)} 净新`
                : "—"}
            </p>
            <p className="truncate text-[10px] text-muted-foreground">
              {tools.chatOnlyTurns} 轮
              {tools.chatOnlyTurnsAvgTotalTokens !== null
                ? ` · 总 ${formatCompactTokens(tools.chatOnlyTurnsAvgTotalTokens)}`
                : ""}
            </p>
          </div>
        </div>

        {tools.topTools.length === 0 ? (
          <p className="py-4 text-center text-xs text-muted-foreground">
            当前窗口暂无工具调用记录。
          </p>
        ) : (
          <div className="space-y-2">
            {tools.topTools.map((tool) => {
              const pct = Math.max(4, Math.round((tool.calls / maxToolCalls) * 100));
              return (
                <div key={`${tool.kind}:${tool.name}`} className="space-y-1 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate font-mono text-[11px] text-foreground">
                        {tool.name}
                      </span>
                      <Badge variant="outline" className="h-4 px-1 text-[9px] text-muted-foreground">
                        {tool.kind}
                      </Badge>
                    </div>
                    <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                      <span className="text-foreground">{tool.calls} 次</span>
                      {tool.failures > 0 && (
                        <span className="ml-1 text-destructive">· 失败 {tool.failures}</span>
                      )}
                      {tool.outputChars > 0 && (
                        <span className="ml-1">· {formatCompactBytes(tool.outputChars)}</span>
                      )}
                    </span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                    <div
                      className={cn(
                        "h-full rounded-full",
                        tool.failures > 0 ? "bg-warning" : "bg-primary/80",
                      )}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <p className="border-t border-border/50 pt-2 text-[10px] leading-relaxed text-muted-foreground">
          说明：模型 API 账单不按单个工具拆分 Token，此处基于本地持久化工具记录统计真实调用分布及工具轮次与纯对话轮次的 Token 均值对比。
        </p>
      </CardContent>
    </Card>
  );
});

const AgentComparisonCard = memo(function AgentComparisonCard({
  agents,
}: {
  agents: readonly ObservabilityAgentStat[];
}) {
  return (
    <Card size="sm" className="min-w-0">
      <CardHeader className="flex flex-row items-center justify-between gap-2 border-b border-border/60">
        <div>
          <CardTitle className="text-sm">Agent 对比</CardTitle>
          <CardDescription className="text-[11px]">
            轮次、失败数、P95 延迟、净 Token 消耗与缓存命中率
          </CardDescription>
        </div>
        <Badge variant="outline" className="font-mono text-[10px]">
          {agents.length} agents
        </Badge>
      </CardHeader>
      <CardContent className="pt-2">
        {agents.length === 0 ? (
          <p className="py-6 text-center text-xs text-muted-foreground">当前窗口没有轮次或 Token 数据。</p>
        ) : (
          <div className="divide-y divide-border/50">
            <div className="grid grid-cols-[minmax(120px,1.4fr)_repeat(5,minmax(68px,0.8fr))] gap-2 px-2 py-1.5 text-[10px] font-medium text-muted-foreground">
              <span>Agent</span>
              <span className="text-right">轮次 / 失败</span>
              <span className="text-right">P95 延迟</span>
              <span className="text-right">净新 Token</span>
              <span className="text-right">缓存命中</span>
              <span className="text-right">上下文峰值</span>
            </div>
            {agents.map((agent) => (
              <div
                key={agent.agentId}
                className="grid grid-cols-[minmax(120px,1.4fr)_repeat(5,minmax(68px,0.8fr))] items-center gap-2 rounded-lg px-2 py-2 text-xs transition-colors hover:bg-muted/50"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="grid size-6 shrink-0 place-items-center rounded-md bg-muted">
                    <Bot className="size-3.5 text-muted-foreground" />
                  </span>
                  <span className="truncate font-medium text-foreground">{agent.agentId}</span>
                  {agent.tokens?.snapshotOnly && (
                    <Badge variant="outline" className="h-4 shrink-0 px-1 text-[9px] text-muted-foreground">
                      快照
                    </Badge>
                  )}
                </div>
                <span className="text-right font-mono text-[11px] tabular-nums">
                  <span className="text-foreground">{agent.turns}</span>
                  <span className="mx-0.5 text-muted-foreground">/</span>
                  <span className={agent.errors > 0 ? "text-destructive" : "text-muted-foreground"}>
                    {agent.errors}
                  </span>
                </span>
                <span className="text-right font-mono text-[11px] tabular-nums text-muted-foreground">
                  {agent.turns > 0 ? formatDuration(agent.latency.p95Ms) : "—"}
                </span>
                <span className="text-right font-mono text-[11px] tabular-nums text-foreground">
                  {agent.tokens && agent.tokens.turnsWithUsage > 0
                    ? formatCompactTokens(agent.tokens.netTokens)
                    : "—"}
                </span>
                <span className="text-right font-mono text-[11px] tabular-nums text-muted-foreground">
                  {agent.tokens ? formatPercent(agent.tokens.cacheHitRate) : "—"}
                </span>
                <span className="text-right font-mono text-[11px] tabular-nums text-muted-foreground">
                  {agent.tokens ? formatPercent(agent.tokens.contextPeakRatio) : "—"}
                </span>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
});

const ServiceRow: React.FC<{
  label: string;
  value: React.ReactNode;
}> = ({ label, value }) => (
  <div className="flex items-start justify-between gap-3 text-[11px]">
    <span className="shrink-0 text-muted-foreground">{label}</span>
    <span className="min-w-0 text-right font-mono text-foreground">{value}</span>
  </div>
);

const ServiceHealthGrid = memo(function ServiceHealthGrid({
  overview,
}: {
  overview: ObservabilityOverview;
}) {
  return (
    <section className="grid gap-3 md:grid-cols-3">
      <Card size="sm">
        <CardHeader className="flex flex-row items-center justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-1.5 text-sm">
              <Cpu className="size-3.5 text-muted-foreground" />
              {overview.services.daemon.mode === "daemon" ? "Daemon" : "本地核心"}
            </CardTitle>
            <CardDescription className="text-[11px]">
              {overview.services.daemon.mode === "daemon" ? "独立持久化执行核心" : "网关内执行核心"}
            </CardDescription>
          </div>
          <Badge variant={overview.services.daemon.healthy ? "success" : "destructive"}>
            {overview.services.daemon.healthy ? "healthy" : "down"}
          </Badge>
        </CardHeader>
        <CardContent className="space-y-1.5">
          <ServiceRow label="PID" value={overview.services.daemon.pid ?? "—"} />
          <ServiceRow
            label="Uptime"
            value={
              overview.services.daemon.uptimeMs == null
                ? "—"
                : formatDuration(overview.services.daemon.uptimeMs)
            }
          />
          <ServiceRow
            label="活跃 / 排队"
            value={`${overview.totals.activeTurns} / ${overview.totals.queuedPrompts}`}
          />
          <ServiceRow
            label="待审批 / 待输入"
            value={`${overview.totals.pendingApprovals} / ${overview.totals.pendingElicitations}`}
          />
          <ServiceRow label="连接 Agent" value={overview.totals.connectedAgents} />
          <ServiceRow label="Draining" value={overview.services.daemon.draining ? "yes" : "no"} />
        </CardContent>
      </Card>

      <Card size="sm">
        <CardHeader className="flex flex-row items-center justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-1.5 text-sm">
              <Server className="size-3.5 text-muted-foreground" />
              MCP
            </CardTitle>
            <CardDescription className="text-[11px]">无状态 Streamable HTTP</CardDescription>
          </div>
          <Badge variant={overview.services.mcp.running ? "success" : "warning"}>
            {overview.services.mcp.running ? "running" : "stopped"}
          </Badge>
        </CardHeader>
        <CardContent className="space-y-1.5">
          <ServiceRow label="模式" value={overview.services.mcp.mode} />
          <ServiceRow label="首选协议" value={overview.services.mcp.protocolVersion} />
          <ServiceRow label="活跃请求" value={overview.services.mcp.activeRequests} />
          <ServiceRow
            label="请求 / 失败"
            value={`${overview.services.mcp.requests} / ${overview.services.mcp.failures}`}
          />
          <ServiceRow
            label="最近请求"
            value={
              overview.services.mcp.lastRequestAt
                ? formatTime(Date.parse(overview.services.mcp.lastRequestAt))
                : "—"
            }
          />
          <ServiceRow label="端口" value={overview.services.mcp.port ?? "—"} />
        </CardContent>
      </Card>

      <Card size="sm">
        <CardHeader className="flex flex-row items-center justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-1.5 text-sm">
              <Database className="size-3.5 text-muted-foreground" />
              Telemetry
            </CardTitle>
            <CardDescription className="text-[11px]">本地优先存储</CardDescription>
          </div>
          <Badge variant={overview.services.telemetry.enabled ? "success" : "neutral"}>
            {overview.services.telemetry.enabled ? "on" : "off"}
          </Badge>
        </CardHeader>
        <CardContent className="space-y-1.5">
          <ServiceRow label="存储" value={overview.services.telemetry.storage} />
          <ServiceRow label="丢弃 spans" value={overview.services.telemetry.droppedSpans} />
          <ServiceRow label="丢弃 metrics" value={overview.services.telemetry.droppedMeasurements} />
          <ServiceRow
            label="DB"
            value={
              <span
                className="block max-w-[160px] truncate"
                title={overview.services.telemetry.dbPath ?? ""}
              >
                {overview.services.telemetry.dbPath ?? "disabled"}
              </span>
            }
          />
        </CardContent>
      </Card>
    </section>
  );
});

const TraceListItem = memo(function TraceListItem({
  trace,
  active,
  onSelect,
}: {
  trace: ObservabilityTraceSummary;
  active?: boolean;
  onSelect: (traceId: string) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onSelect(trace.traceId)}
      className={cn(
        "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-muted",
        active && "bg-muted ring-1 ring-border",
      )}
    >
      <span
        className={cn(
          "size-2 shrink-0 rounded-full bg-success",
          trace.outcome === "error" && "bg-destructive",
          (trace.outcome === "cancelled" || trace.outcome === "interrupted") && "bg-warning",
        )}
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="truncate font-mono text-[11px] text-foreground">
            {trace.traceId.slice(0, 12)}
          </span>
          <Badge variant={outcomeTone(trace.outcome)} className="h-4 px-1.5 text-[9px]">
            {outcomeLabel(trace.outcome)}
          </Badge>
        </span>
        <span className="mt-0.5 flex items-center gap-2 text-[10px] text-muted-foreground">
          <span className="truncate">{trace.agentId ?? "unknown"}</span>
          <span>{formatDuration(trace.durationMs)}</span>
          <span>{trace.spanCount} spans</span>
        </span>
      </span>
      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
    </button>
  );
});

function spanDepth(span: ObservabilitySpanView, byId: Map<string, ObservabilitySpanView>): number {
  let depth = 0;
  let current = span;
  const seen = new Set<string>();
  while (current.parentId && !seen.has(current.parentId)) {
    seen.add(current.parentId);
    const parent = byId.get(current.parentId);
    if (!parent) break;
    depth += 1;
    current = parent;
    if (depth > 12) break;
  }
  return depth;
}

const TraceWaterfall = memo(function TraceWaterfall({
  trace,
}: {
  trace: ObservabilityTraceView;
}) {
  const byId = useMemo(
    () => new Map(trace.spans.map((span) => [span.id, span])),
    [trace.spans],
  );
  const spans = useMemo(
    () => trace.spans.slice().sort((left, right) => left.startedMs - right.startedMs),
    [trace.spans],
  );
  const total = Math.max(1, trace.endedMs - trace.startedMs);

  return (
    <Card size="sm" className="min-w-0">
      <CardHeader className="border-b border-border/60">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <CardTitle className="text-sm">Trace 瀑布</CardTitle>
            <CardDescription className="mt-1 truncate font-mono text-[10px]">
              {trace.traceId}
            </CardDescription>
          </div>
          <Badge variant={outcomeTone(trace.outcome)} className="shrink-0">
            {outcomeLabel(trace.outcome)} · {formatDuration(trace.durationMs)}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="max-h-[340px] space-y-1.5 overflow-y-auto pt-3">
        {trace.errorKind && (
          <div className="mb-2 rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive">
            {trace.errorKind}
          </div>
        )}
        {spans.map((span) => {
          const left = Math.max(0, ((span.startedMs - trace.startedMs) / total) * 100);
          const width = Math.max(0.8, (span.durationMs / total) * 100);
          const depth = spanDepth(span, byId);
          return (
            <div
              key={span.id}
              className="grid grid-cols-[minmax(120px,0.9fr)_2fr_62px] items-center gap-2"
            >
              <div
                className="min-w-0 truncate text-[11px]"
                style={{ paddingLeft: `${Math.min(depth, 8) * 10}px` }}
                title={span.name}
              >
                {span.name}
              </div>
              <div className="relative h-4 overflow-hidden rounded-sm bg-muted/60">
                <span
                  className={cn(
                    "absolute top-0 h-full rounded-sm bg-primary/80",
                    span.status === "error" && "bg-destructive/80",
                  )}
                  style={{ left: `${left}%`, width: `${width}%` }}
                />
              </div>
              <span className="text-right font-mono text-[10px] tabular-nums text-muted-foreground">
                {formatDuration(span.durationMs)}
              </span>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
});

const LoadingBlock: React.FC = () => (
  <div className="space-y-2 rounded-xl border border-border/60 p-3">
    <Skeleton className="h-4 w-1/3" />
    <Skeleton className="h-3 w-full" />
    <Skeleton className="h-3 w-4/5" />
  </div>
);

export interface ObservabilityDashboardProps {
  isOpen: boolean;
  onClose: () => void;
  onDiagnose: (prompt: string) => void;
}

export function ObservabilityDashboard({
  isOpen,
  onClose,
  onDiagnose,
}: ObservabilityDashboardProps) {
  const [windowId, setWindowId] = useState<WindowId>("24h");
  const [section, setSection] = useState<DashboardSection>("overview");
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null);

  const activeWindow = WINDOWS.find((item) => item.id === windowId) ?? WINDOWS[2];
  const windowMs = activeWindow.value;
  const pollMs: number | false = autoRefresh ? 15_000 : false;

  const overviewQuery = useObservabilityOverview(windowMs, isOpen, pollMs);
  const tracesQuery = useObservabilityTraces(
    { limit: 60, windowMs, errors: errorsOnly || undefined },
    isOpen && section === "traces",
    pollMs,
  );
  const traceQuery = useObservabilityTrace(selectedTraceId, isOpen && section === "traces");

  const overview = overviewQuery.data;
  const tokens = overview?.tokens ?? EMPTY_OBSERVABILITY_TOKEN_SUMMARY;
  const tools = overview?.tools ?? EMPTY_OBSERVABILITY_TOOL_SUMMARY;
  const traces = tracesQuery.data ?? overview?.recent ?? [];

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        overlayClassName="backdrop-blur-none bg-background/70"
        className="flex h-[min(88vh,880px)] max-w-[min(1240px,calc(100vw-24px))] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(1240px,calc(100vw-24px))]"
      >
        <DialogHeader className="shrink-0 border-b border-border px-5 py-3.5 pr-12">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <DialogTitle className="flex items-center gap-2 text-base">
                <Activity className="size-4 text-primary" />
                AI 原生运维看板
              </DialogTitle>
              <DialogDescription className="mt-0.5 text-xs text-muted-foreground">
                本地 SQLite 聚合 · 不含提示词与工具输出正文 ·{" "}
                {autoRefresh ? "每 15 秒刷新" : "自动刷新已暂停"}
              </DialogDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Tabs<WindowId>
                value={windowId}
                onValueChange={setWindowId}
                variant="segment"
              >
                <TabsList
                  aria-label="时间窗口"
                  className="border border-border bg-muted/40 p-0.5"
                >
                  {WINDOWS.map((item) => (
                    <TabsTrigger
                      key={item.id}
                      value={item.id}
                      className="px-2.5 py-1 text-[11px]"
                    >
                      {item.label}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>

              <Button
                size="sm"
                variant="outline"
                onClick={() => setAutoRefresh((prev) => !prev)}
                aria-pressed={!autoRefresh}
                className="h-7 gap-1 px-2.5 text-[11px]"
              >
                {autoRefresh ? (
                  <>
                    <Pause className="size-3" />
                    暂停
                  </>
                ) : (
                  <>
                    <Play className="size-3" />
                    继续
                  </>
                )}
              </Button>

              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  void overviewQuery.refetch();
                  if (section === "traces") {
                    void tracesQuery.refetch();
                    if (selectedTraceId) void traceQuery.refetch();
                  }
                }}
                disabled={overviewQuery.isFetching}
                className="h-7 gap-1 px-2.5 text-[11px]"
              >
                <RefreshCw
                  className={cn("size-3", overviewQuery.isFetching && "animate-spin")}
                />
                刷新
              </Button>
            </div>
          </div>
        </DialogHeader>

        <div className="min-h-0 flex-1 overflow-y-auto bg-muted/20 px-5 py-4">
          {overviewQuery.isError && (
            <div
              role="alert"
              className="mb-4 flex items-start gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
              <span>
                {overviewQuery.error instanceof Error
                  ? overviewQuery.error.message
                  : "运维总览读取失败"}
              </span>
            </div>
          )}
          {overview?.truncated && (
            <div className="mb-4 flex items-start gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
              <span>
                当前时间窗口的数据量超过单次扫描预算，指标仅统计最近 5,000 轮；请缩短窗口或结合 Trace 列表定位。
              </span>
            </div>
          )}

          {overviewQuery.isLoading && !overview ? (
            <div className="grid gap-3 lg:grid-cols-3">
              <LoadingBlock />
              <LoadingBlock />
              <LoadingBlock />
            </div>
          ) : overview ? (
            <Tabs<DashboardSection>
              value={section}
              onValueChange={setSection}
              variant="pill"
              className="space-y-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <TabsList aria-label="看板视图" className="border border-border/70 bg-card/80">
                  <TabsTrigger value="overview" className="px-3 py-1 text-xs">
                    总览与 Token
                  </TabsTrigger>
                  <TabsTrigger value="traces" className="px-3 py-1 text-xs">
                    Trace 与服务
                    {overview.recentErrors.length > 0 && (
                      <span className="ml-1.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive/15 px-1 font-mono text-[10px] text-destructive">
                        {overview.recentErrors.length}
                      </span>
                    )}
                  </TabsTrigger>
                </TabsList>

                <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      className={cn(
                        "size-2 rounded-full",
                        overview.services.daemon.healthy ? "bg-success" : "bg-destructive",
                      )}
                    />
                    核心 {overview.services.daemon.healthy ? "正常" : "异常"}
                  </span>
                  <span>·</span>
                  <span>MCP {overview.services.mcp.running ? "运行中" : "已停止"}</span>
                  <span>·</span>
                  <span>连接 {overview.totals.connectedAgents} Agent</span>
                </div>
              </div>

              <TabsContent value="overview" className="mt-0 space-y-4">
                <MetricStrip totals={overview.totals} tokens={tokens} />

                <section className="grid gap-3 xl:grid-cols-[1.35fr_1fr]">
                  <ThroughputCard
                    throughput={overview.throughput}
                    windowMs={windowMs}
                    windowLabel={activeWindow.label}
                  />
                  <TokenBreakdownCard tokens={tokens} />
                </section>

                <DailyTokenTrendCard daily={tokens.daily} />

                <section className="grid gap-3 xl:grid-cols-2">
                  <AgentComparisonCard agents={overview.agents} />
                  <ToolActivityCard tools={tools} />
                </section>
              </TabsContent>

              <TabsContent value="traces" className="mt-0 space-y-4">
                <ServiceHealthGrid overview={overview} />

                <section className="grid gap-3 xl:grid-cols-[1fr_1.35fr]">
                  <Card size="sm" className="min-w-0">
                    <CardHeader className="flex flex-row items-center justify-between gap-2 border-b border-border/60">
                      <div>
                        <CardTitle className="text-sm">最近 Trace</CardTitle>
                        <CardDescription className="text-[11px]">
                          点击查看 span 瀑布
                        </CardDescription>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Button
                          size="sm"
                          variant={errorsOnly ? "destructive" : "outline"}
                          onClick={() => setErrorsOnly((prev) => !prev)}
                          className="h-6 px-2 text-[10px]"
                        >
                          仅看错误
                        </Button>
                        <Badge variant="outline" className="font-mono text-[10px]">
                          {tracesQuery.isFetching ? "syncing" : `${traces.length} traces`}
                        </Badge>
                      </div>
                    </CardHeader>
                    <CardContent className="max-h-[340px] overflow-y-auto pt-2">
                      {traces.length === 0 ? (
                        <p className="py-8 text-center text-xs text-muted-foreground">
                          {errorsOnly
                            ? "当前窗口没有失败 trace。"
                            : "还没有 trace。发起一轮对话后会自动出现。"}
                        </p>
                      ) : (
                        <div className="space-y-1">
                          {traces.slice(0, 40).map((trace) => (
                            <TraceListItem
                              key={trace.traceId}
                              trace={trace}
                              active={trace.traceId === selectedTraceId}
                              onSelect={setSelectedTraceId}
                            />
                          ))}
                        </div>
                      )}
                    </CardContent>
                  </Card>

                  <div className="min-w-0">
                    {selectedTraceId ? (
                      traceQuery.isLoading ? (
                        <LoadingBlock />
                      ) : traceQuery.data ? (
                        <TraceWaterfall trace={traceQuery.data} />
                      ) : traceQuery.isError ? (
                        <div className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                          {traceQuery.error instanceof Error
                            ? traceQuery.error.message
                            : "Trace 读取失败"}
                        </div>
                      ) : null
                    ) : (
                      <Card size="sm" className="flex h-full min-h-[260px] flex-col items-center justify-center p-6 text-center">
                        <Activity className="mb-2 size-5 text-muted-foreground/60" />
                        <p className="text-xs font-medium text-foreground">
                          选择一条 Trace 查看 Span 瀑布
                        </p>
                        <p className="mt-1 text-[11px] text-muted-foreground">
                          支持查看每一步工具调用与模型响应的耗时分布
                        </p>
                      </Card>
                    )}
                  </div>
                </section>

                {overview.recentErrors.length > 0 && (
                  <Card size="sm">
                    <CardHeader className="flex flex-row items-center gap-2 border-b border-border/60">
                      <XCircle className="size-4 text-destructive" />
                      <div>
                        <CardTitle className="text-sm">最近错误</CardTitle>
                        <CardDescription className="text-[11px]">
                          已脱敏的错误类型与关联 trace
                        </CardDescription>
                      </div>
                    </CardHeader>
                    <CardContent className="space-y-1 pt-2">
                      {overview.recentErrors.map((trace) => (
                        <button
                          key={trace.traceId}
                          type="button"
                          onClick={() => setSelectedTraceId(trace.traceId)}
                          className="flex w-full items-start gap-2 rounded-lg px-2 py-2 text-left transition-colors hover:bg-muted"
                        >
                          <CircleDot className="mt-0.5 size-3 shrink-0 text-destructive" />
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-2">
                              <span className="font-mono text-[10px] text-muted-foreground">
                                {trace.traceId.slice(0, 14)}
                              </span>
                              <span className="text-[10px] text-muted-foreground">
                                {trace.agentId ?? "unknown"}
                              </span>
                              <span className="text-[10px] text-muted-foreground">
                                {formatTime(trace.startedMs)}
                              </span>
                            </span>
                            <span className="mt-0.5 block truncate text-[11px] text-destructive">
                              {trace.errorKind ?? "UNKNOWN_ERROR"}
                            </span>
                          </span>
                        </button>
                      ))}
                    </CardContent>
                  </Card>
                )}
              </TabsContent>
            </Tabs>
          ) : null}
        </div>

        <DialogFooter className="shrink-0 border-t border-border bg-background px-5 py-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <Database className="size-3.5" />
            本地 trace 保留 7 天。点击「让 AI 诊断」会向当前智能体发送健康状态和匿名汇总指标。
          </p>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline" onClick={onClose}>
              关闭
            </Button>
            <Button
              size="sm"
              onClick={() => {
                if (!overview) return;
                onDiagnose(buildDiagnosisPrompt(overview));
              }}
              disabled={!overview}
            >
              <Sparkles className="size-3.5" />
              让 AI 诊断
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
