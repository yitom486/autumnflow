import { useMemo, useState } from "react";
import {
  Activity,
  Bot,
  CheckCircle2,
  ChevronRight,
  CircleDot,
  Clock3,
  Database,
  Gauge,
  RefreshCw,
  Sparkles,
  TriangleAlert,
  XCircle,
} from "lucide-react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  XAxis,
} from "recharts";
import {
  useObservabilityOverview,
  useObservabilityTrace,
  useObservabilityTraces,
} from "@/lib/acp-queries";
import { cn } from "@/lib/utils";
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
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import type {
  ObservabilityOverview,
  ObservabilitySpanView,
  ObservabilityTraceSummary,
  ObservabilityTraceView,
} from "../../../shared/observability";

const HOUR = 60 * 60 * 1000;
const WINDOWS = [
  { label: "1 小时", value: HOUR },
  { label: "6 小时", value: 6 * HOUR },
  { label: "24 小时", value: 24 * HOUR },
  { label: "7 天", value: 7 * 24 * HOUR },
] as const;

const throughputConfig = {
  total: { label: "轮次", color: "var(--chart-1)" },
  errors: { label: "错误", color: "var(--destructive)" },
} satisfies ChartConfig;

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 ms";
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  return `${(ms / 60_000).toFixed(1)} min`;
}

function formatPercent(value: number): string {
  if (!Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(value >= 0.995 ? 0 : 1)}%`;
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

function formatBucket(ms: number, windowMs: number): string {
  const date = new Date(ms);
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

function buildDiagnosisPrompt(overview: ObservabilityOverview): string {
  const payload = {
    generatedAt: new Date(overview.generatedAt).toISOString(),
    windowMs: overview.windowMs,
    truncated: overview.truncated,
    totals: overview.totals,
    agents: overview.agents.slice(0, 8),
    recentErrors: overview.recentErrors.slice(0, 6).map((trace) => ({
      traceId: trace.traceId,
      agentId: trace.agentId,
      durationMs: trace.durationMs,
      outcome: trace.outcome,
      errorKind: trace.errorKind,
    })),
    slowestRecent: overview.recent
      .slice()
      .sort((left, right) => right.durationMs - left.durationMs)
      .slice(0, 6)
      .map((trace) => ({
        traceId: trace.traceId,
        agentId: trace.agentId,
        durationMs: trace.durationMs,
        outcome: trace.outcome,
      })),
    services: overview.services,
  };
  return [
    "你是 AutumnFlow 的 SRE 诊断助手。请基于下面的聚合遥测做一次运维诊断。",
    "数据不含提示词正文、工具输出正文或文件路径；不要臆造未提供的证据。",
    "请严格按四段输出：结论、关键证据、风险、下一步动作。",
    "优先判断：失败是否集中、P95 是否异常、MCP stateless 是否健康、是否存在遥测丢弃。",
    "",
    JSON.stringify(payload, null, 2),
  ].join("\n");
}

const MetricCard: React.FC<{
  label: string;
  value: string;
  hint: string;
  icon: React.ComponentType<{ className?: string }>;
  tone?: "default" | "success" | "warning" | "destructive";
}> = ({ label, value, hint, icon: Icon, tone = "default" }) => (
  <Card size="sm" className="gap-2 py-3">
    <CardHeader className="flex flex-row items-start justify-between gap-2">
      <div className="min-w-0">
        <CardDescription className="text-[11px]">{label}</CardDescription>
        <CardTitle className="mt-1 text-2xl leading-none tabular-nums">{value}</CardTitle>
      </div>
      <span
        className={cn(
          "grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground",
          tone === "success" && "bg-success/15 text-success",
          tone === "warning" && "bg-warning/15 text-warning",
          tone === "destructive" && "bg-destructive/10 text-destructive",
        )}
      >
        <Icon className="size-4" />
      </span>
    </CardHeader>
    <CardContent>
      <p className="truncate text-[11px] text-muted-foreground">{hint}</p>
    </CardContent>
  </Card>
);

const ServiceRow: React.FC<{
  label: string;
  value: React.ReactNode;
}> = ({ label, value }) => (
  <div className="flex items-start justify-between gap-3 text-[11px]">
    <span className="shrink-0 text-muted-foreground">{label}</span>
    <span className="min-w-0 text-right font-mono text-foreground">{value}</span>
  </div>
);

const TraceListItem: React.FC<{
  trace: ObservabilityTraceSummary;
  active?: boolean;
  onSelect: () => void;
}> = ({ trace, active, onSelect }) => (
  <button
    type="button"
    onClick={onSelect}
    className={cn(
      "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-muted",
      active && "bg-muted",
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
        <span className="truncate font-mono text-[11px] text-foreground">{trace.traceId.slice(0, 12)}</span>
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

const TraceWaterfall: React.FC<{ trace: ObservabilityTraceView }> = ({ trace }) => {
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
          <div>
            <CardTitle className="text-sm">Trace 瀑布</CardTitle>
            <CardDescription className="mt-1 font-mono text-[10px]">
              {trace.traceId}
            </CardDescription>
          </div>
          <Badge variant={outcomeTone(trace.outcome)}>
            {outcomeLabel(trace.outcome)} · {formatDuration(trace.durationMs)}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-1.5 pt-3">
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
            <div key={span.id} className="grid grid-cols-[minmax(150px,0.9fr)_2.2fr_66px] items-center gap-2">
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
                    "absolute top-0 h-full rounded-sm bg-primary/70",
                    span.status === "error" && "bg-destructive/70",
                  )}
                  style={{ left: `${left}%`, width: `${width}%` }}
                />
              </div>
              <span className="text-right font-mono text-[10px] text-muted-foreground">
                {formatDuration(span.durationMs)}
              </span>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
};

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
  const [windowMs, setWindowMs] = useState<number>(24 * HOUR);
  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null);
  const overviewQuery = useObservabilityOverview(windowMs, isOpen);
  const tracesQuery = useObservabilityTraces(
    { limit: 60, windowMs },
    isOpen,
  );
  const traceQuery = useObservabilityTrace(selectedTraceId, isOpen);
  const overview = overviewQuery.data;
  const traces = tracesQuery.data ?? overview?.recent ?? [];

  const chartData = useMemo(
    () =>
      (overview?.throughput ?? []).map((bucket) => ({
        bucket: formatBucket(bucket.bucketMs, windowMs),
        total: bucket.total,
        errors: bucket.errors,
      })),
    [overview?.throughput, windowMs],
  );

  return (
    <Dialog open={isOpen} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="flex h-[min(88vh,880px)] max-w-[min(1240px,calc(100vw-24px))] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(1240px,calc(100vw-24px))]">
        <DialogHeader className="shrink-0 border-b border-border px-5 py-4 pr-12">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <DialogTitle className="flex items-center gap-2 text-base">
                <Activity className="size-4 text-primary" />
                AI 原生运维看板
              </DialogTitle>
              <DialogDescription className="mt-1 text-xs text-muted-foreground">
                本地 SQLite trace · 不含提示词与工具输出正文 · 每 5 秒刷新
              </DialogDescription>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <div className="flex rounded-lg border border-border p-0.5" role="group" aria-label="时间窗口">
                {WINDOWS.map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    onClick={() => setWindowMs(item.value)}
                    className={cn(
                      "h-6 rounded-md px-2 text-[11px] text-muted-foreground transition-colors hover:text-foreground",
                      windowMs === item.value && "bg-muted font-medium text-foreground",
                    )}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  void overviewQuery.refetch();
                  void tracesQuery.refetch();
                  if (selectedTraceId) void traceQuery.refetch();
                }}
                disabled={overviewQuery.isFetching}
              >
                <RefreshCw className={cn("size-3.5", overviewQuery.isFetching && "animate-spin")} />
                刷新
              </Button>
            </div>
          </div>
        </DialogHeader>

        <div className="min-h-0 flex-1 overflow-y-auto bg-muted/20 px-5 py-4">
          {overviewQuery.isError && (
            <div role="alert" className="mb-4 flex items-start gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
              <span>{overviewQuery.error instanceof Error ? overviewQuery.error.message : "运维总览读取失败"}</span>
            </div>
          )}
          {overview?.truncated && (
            <div className="mb-4 flex items-start gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
              <span>当前时间窗口的数据量超过单次扫描预算，指标仅统计最近 5,000 轮；请缩短窗口或结合 Trace 列表定位。</span>
            </div>
          )}
          {overviewQuery.isLoading ? (
            <div className="grid gap-3 lg:grid-cols-3">
              <LoadingBlock />
              <LoadingBlock />
              <LoadingBlock />
            </div>
          ) : overview ? (
            <div className="space-y-4">
              <section className="grid gap-2 sm:grid-cols-2 xl:grid-cols-5">
                <MetricCard
                  label="轮次"
                  value={overview.totals.turns.toLocaleString()}
                  hint={`成功 ${overview.totals.ok} · 错误 ${overview.totals.errors}`}
                  icon={Activity}
                />
                <MetricCard
                  label="成功率"
                  value={formatPercent(overview.totals.successRate)}
                  hint={`取消 ${overview.totals.cancelled} · 中断 ${overview.totals.interrupted}`}
                  icon={CheckCircle2}
                  tone={overview.totals.successRate >= 0.95 ? "success" : "warning"}
                />
                <MetricCard
                  label="P95 延迟"
                  value={formatDuration(overview.totals.latency.p95Ms)}
                  hint={`P50 ${formatDuration(overview.totals.latency.p50Ms)} · Max ${formatDuration(overview.totals.latency.maxMs)}`}
                  icon={Gauge}
                  tone={overview.totals.latency.p95Ms > 30_000 ? "warning" : "default"}
                />
                <MetricCard
                  label="活跃工作"
                  value={String(overview.totals.activeTurns)}
                  hint={`排队 ${overview.totals.queuedPrompts} · 待审批 ${overview.totals.pendingApprovals} · 待输入 ${overview.totals.pendingElicitations}`}
                  icon={Clock3}
                  tone={overview.totals.pendingApprovals > 0 ? "warning" : "default"}
                />
                <MetricCard
                  label="连接 Agent"
                  value={String(overview.totals.connectedAgents)}
                  hint={`MCP 活跃请求 ${overview.services.mcp.activeRequests}`}
                  icon={Bot}
                  tone={overview.services.mcp.running ? "success" : "warning"}
                />
              </section>

              <section className="grid gap-3 xl:grid-cols-[1.45fr_1fr]">
                <Card size="sm" className="min-w-0">
                  <CardHeader className="border-b border-border/60">
                    <CardTitle className="text-sm">吞吐与错误</CardTitle>
                    <CardDescription className="text-[11px]">
                      最近 {WINDOWS.find((item) => item.value === windowMs)?.label ?? "窗口"} 的轮次分布
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="pt-3">
                    <ChartContainer config={throughputConfig} className="h-[190px] w-full aspect-auto">
                      <BarChart data={chartData} margin={{ left: 2, right: 8, top: 8, bottom: 0 }}>
                        <CartesianGrid vertical={false} strokeDasharray="3 3" />
                        <XAxis
                          dataKey="bucket"
                          tickLine={false}
                          axisLine={false}
                          tickMargin={8}
                          minTickGap={28}
                        />
                        <ChartTooltip content={<ChartTooltipContent indicator="dot" />} />
                        <Bar dataKey="total" fill="var(--color-total)" radius={[3, 3, 0, 0]} />
                        <Bar dataKey="errors" fill="var(--color-errors)" radius={[3, 3, 0, 0]} />
                      </BarChart>
                    </ChartContainer>
                  </CardContent>
                </Card>

                <div className="grid gap-3 sm:grid-cols-3 xl:grid-cols-1">
                  <Card size="sm">
                    <CardHeader className="flex flex-row items-center justify-between gap-2">
                      <div>
                        <CardTitle className="text-sm">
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
                      <ServiceRow label="Uptime" value={overview.services.daemon.uptimeMs == null ? "—" : formatDuration(overview.services.daemon.uptimeMs)} />
                      <ServiceRow label="活跃轮次" value={overview.services.daemon.activeTurns} />
                      <ServiceRow label="Draining" value={overview.services.daemon.draining ? "yes" : "no"} />
                    </CardContent>
                  </Card>

                  <Card size="sm">
                    <CardHeader className="flex flex-row items-center justify-between gap-2">
                      <div>
                        <CardTitle className="text-sm">MCP</CardTitle>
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
                      <ServiceRow label="请求 / 失败" value={`${overview.services.mcp.requests} / ${overview.services.mcp.failures}`} />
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
                        <CardTitle className="text-sm">Telemetry</CardTitle>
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
                          <span className="block max-w-[150px] truncate" title={overview.services.telemetry.dbPath ?? ""}>
                            {overview.services.telemetry.dbPath ?? "disabled"}
                          </span>
                        }
                      />
                    </CardContent>
                  </Card>
                </div>
              </section>

              <section className="grid gap-3 xl:grid-cols-[1fr_1.25fr]">
                <Card size="sm" className="min-w-0">
                  <CardHeader className="flex flex-row items-center justify-between gap-2 border-b border-border/60">
                    <div>
                      <CardTitle className="text-sm">Agent 对比</CardTitle>
                      <CardDescription className="text-[11px]">轮次、错误与延迟</CardDescription>
                    </div>
                    <Badge variant="outline">{overview.agents.length} agents</Badge>
                  </CardHeader>
                  <CardContent className="max-h-[250px] space-y-1 overflow-y-auto pt-2">
                    {overview.agents.length === 0 ? (
                      <p className="py-6 text-center text-xs text-muted-foreground">当前窗口没有轮次数据。</p>
                    ) : (
                      overview.agents.map((agent) => (
                        <div key={agent.agentId} className="flex items-center gap-3 rounded-lg px-2 py-2 hover:bg-muted/60">
                          <span className="grid size-7 shrink-0 place-items-center rounded-md bg-muted">
                            <Bot className="size-3.5 text-muted-foreground" />
                          </span>
                          <span className="min-w-0 flex-1 truncate text-xs font-medium">{agent.agentId}</span>
                          <span className="w-14 text-right font-mono text-[10px] text-muted-foreground">{agent.turns} turns</span>
                          <span className={cn("w-12 text-right font-mono text-[10px]", agent.errors > 0 ? "text-destructive" : "text-muted-foreground")}>
                            {agent.errors} err
                          </span>
                          <span className="w-16 text-right font-mono text-[10px] text-muted-foreground">
                            p95 {formatDuration(agent.latency.p95Ms)}
                          </span>
                        </div>
                      ))
                    )}
                  </CardContent>
                </Card>

                <Card size="sm" className="min-w-0">
                  <CardHeader className="flex flex-row items-center justify-between gap-2 border-b border-border/60">
                    <div>
                      <CardTitle className="text-sm">最近 Trace</CardTitle>
                      <CardDescription className="text-[11px]">点击查看 span 瀑布</CardDescription>
                    </div>
                    <Badge variant="outline">{tracesQuery.isFetching ? "syncing" : `${traces.length} traces`}</Badge>
                  </CardHeader>
                  <CardContent className="max-h-[250px] overflow-y-auto pt-2">
                    {traces.length === 0 ? (
                      <p className="py-6 text-center text-xs text-muted-foreground">还没有 trace。发起一轮对话后会自动出现。</p>
                    ) : (
                      <div className="space-y-1">
                        {traces.slice(0, 20).map((trace) => (
                          <TraceListItem
                            key={trace.traceId}
                            trace={trace}
                            active={trace.traceId === selectedTraceId}
                            onSelect={() => setSelectedTraceId(trace.traceId)}
                          />
                        ))}
                      </div>
                    )}
                  </CardContent>
                </Card>
              </section>

              {overview.recentErrors.length > 0 && (
                <Card size="sm">
                  <CardHeader className="flex flex-row items-center gap-2 border-b border-border/60">
                    <XCircle className="size-4 text-destructive" />
                    <div>
                      <CardTitle className="text-sm">最近错误</CardTitle>
                      <CardDescription className="text-[11px]">已脱敏的错误类型与关联 trace</CardDescription>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-1 pt-2">
                    {overview.recentErrors.map((trace) => (
                      <button
                        key={trace.traceId}
                        type="button"
                        onClick={() => setSelectedTraceId(trace.traceId)}
                        className="flex w-full items-start gap-2 rounded-lg px-2 py-2 text-left hover:bg-muted"
                      >
                        <CircleDot className="mt-0.5 size-3 shrink-0 text-destructive" />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-2">
                            <span className="font-mono text-[10px] text-muted-foreground">{trace.traceId.slice(0, 14)}</span>
                            <span className="text-[10px] text-muted-foreground">{trace.agentId ?? "unknown"}</span>
                            <span className="text-[10px] text-muted-foreground">{formatTime(trace.startedMs)}</span>
                          </span>
                          <span className="mt-0.5 block truncate text-[11px] text-destructive">{trace.errorKind ?? "UNKNOWN_ERROR"}</span>
                        </span>
                      </button>
                    ))}
                  </CardContent>
                </Card>
              )}

              {selectedTraceId && (
                <section>
                  {traceQuery.isLoading ? (
                    <LoadingBlock />
                  ) : traceQuery.data ? (
                    <TraceWaterfall trace={traceQuery.data} />
                  ) : traceQuery.isError ? (
                    <div className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                      {traceQuery.error instanceof Error ? traceQuery.error.message : "Trace 读取失败"}
                    </div>
                  ) : null}
                </section>
              )}
            </div>
          ) : null}
        </div>

        <DialogFooter className="shrink-0 border-t border-border bg-background px-5 py-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <Database className="size-3.5" />
            本地 trace 保留 7 天；不会上传到云端。
          </p>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline" onClick={onClose}>关闭</Button>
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
