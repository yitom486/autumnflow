import { memo, useMemo, useState } from "react";
import { Activity, BarChart3, CheckCircle2, Coins, Gauge, Layers } from "lucide-react";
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
} from "@/components/charts/status-bar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import type {
  ObservabilityDailyTokenPoint,
  ObservabilityOverview,
  ObservabilityThroughputBucket,
  ObservabilityTokenSummary,
} from "../../../../shared/observability";
import {
  HEALTH_STATUSES,
  formatBucket,
  formatCompactTokens,
  formatCost,
  formatDuration,
  formatPercent,
} from "./observability-formatters";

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

export const MetricStrip = memo(function MetricStrip({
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

export const ThroughputCard = memo(function ThroughputCard({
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

export const TokenBreakdownCard = memo(function TokenBreakdownCard({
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

export const DailyTokenTrendCard = memo(function DailyTokenTrendCard({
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
