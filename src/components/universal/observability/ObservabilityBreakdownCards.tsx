import { memo } from "react";
import { Bot, Wrench } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import type {
  ObservabilityAgentStat,
  ObservabilityToolSummary,
} from "../../../../shared/observability";
import {
  formatCompactBytes,
  formatCompactTokens,
  formatDuration,
  formatPercent,
} from "./observability-formatters";

export const ToolActivityCard = memo(function ToolActivityCard({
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

export const AgentComparisonCard = memo(function AgentComparisonCard({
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
          <p className="py-6 text-center text-xs text-muted-foreground">
            当前窗口没有轮次或 Token 数据。
          </p>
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
