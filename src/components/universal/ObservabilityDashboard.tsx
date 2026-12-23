import { useState } from "react";
import {
  Activity,
  CircleDot,
  Database,
  Pause,
  Play,
  RefreshCw,
  Sparkles,
  TriangleAlert,
  XCircle,
} from "lucide-react";
import {
  useObservabilityOverview,
  useObservabilityTrace,
  useObservabilityTraces,
} from "@/lib/acp-queries";
import { buildDiagnosisPrompt } from "@/lib/observability-diagnosis";
import { cn } from "@/lib/utils";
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
import {
  EMPTY_OBSERVABILITY_TOKEN_SUMMARY,
  EMPTY_OBSERVABILITY_TOOL_SUMMARY,
} from "../../../shared/observability";
import {
  WINDOWS,
  formatTime,
  type DashboardSection,
  type WindowId,
} from "./observability/observability-formatters";
import {
  DailyTokenTrendCard,
  MetricStrip,
  ThroughputCard,
  TokenBreakdownCard,
} from "./observability/ObservabilityMetricsAndCharts";
import {
  AgentComparisonCard,
  ToolActivityCard,
} from "./observability/ObservabilityBreakdownCards";
import {
  LoadingBlock,
  ServiceHealthGrid,
  TraceListItem,
  TraceWaterfall,
} from "./observability/ObservabilityTracesView";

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
