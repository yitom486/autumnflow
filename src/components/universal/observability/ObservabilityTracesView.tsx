import { memo, useMemo } from "react";
import { ChevronRight, Cpu, Database, Server } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import type {
  ObservabilityOverview,
  ObservabilitySpanView,
  ObservabilityTraceSummary,
  ObservabilityTraceView,
} from "../../../../shared/observability";
import {
  formatDuration,
  formatTime,
  outcomeLabel,
  outcomeTone,
} from "./observability-formatters";

const ServiceRow: React.FC<{
  label: string;
  value: React.ReactNode;
}> = ({ label, value }) => (
  <div className="flex items-start justify-between gap-3 text-[11px]">
    <span className="shrink-0 text-muted-foreground">{label}</span>
    <span className="min-w-0 text-right font-mono text-foreground">{value}</span>
  </div>
);

export const ServiceHealthGrid = memo(function ServiceHealthGrid({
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

export const TraceListItem = memo(function TraceListItem({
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

export const TraceWaterfall = memo(function TraceWaterfall({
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

export const LoadingBlock: React.FC = () => (
  <div className="space-y-2 rounded-xl border border-border/60 p-3">
    <Skeleton className="h-4 w-1/3" />
    <Skeleton className="h-3 w-full" />
    <Skeleton className="h-3 w-4/5" />
  </div>
);
