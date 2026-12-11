/**
 * 顶栏网关连接点：直接反映 Chord WebSocket 实时同步链路状态。
 * 点一下进设置 → 网关页；不再做 30s HTTP 轮询。
 */
import React from "react";
import { getGatewayBase, type GatewayAuthState } from "@/lib/gateway-auth";
import { useChordLinkStatus } from "@/hooks/useChordStudio";
import { useWorkbenchStore } from "@/stores/useWorkbenchStore";
import { cn } from "@/lib/utils";

export const GATEWAY_HEALTH_STALE_MS = 10000;
export const GATEWAY_HEALTH_INTERVAL_MS = 30000;

/** 健康态 → 圆点样式（纯函数，保留兼容性可测）。 */
export function healthDotClass(state: GatewayAuthState | undefined, fetching: boolean): string {
  if (fetching || state === undefined) return "bg-muted-foreground animate-pulse";
  if (state === "ok") return "bg-success";
  if (state === "unauthorized") return "bg-warning";
  return "bg-destructive";
}

export const GatewayDot: React.FC = () => {
  const openSettings = useWorkbenchStore((s) => s.openSettings);
  const status = useChordLinkStatus();
  const base = getGatewayBase();

  const dotClass =
    status === "connected"
      ? "bg-success"
      : status === "connecting" || status === "reconnecting"
        ? "bg-warning animate-pulse"
        : "bg-destructive";

  const label =
    status === "connected"
      ? `Chord 实时同步中 · ${base || "本地"}`
      : status === "connecting"
        ? `正在连接网关 · ${base || "本地"}…`
        : status === "reconnecting"
          ? `网关重连中 · ${base || "本地"}`
          : `网关未连接 · ${base || "本地"}（点此去设置页检查）`;

  return (
    <button
      type="button"
      onClick={() => openSettings("gateway")}
      className="flex items-center gap-1.5 rounded-md px-1.5 py-1 text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
      title={label}
      aria-label={label}
    >
      <span className={cn("h-2 w-2 rounded-full shrink-0", dotClass)} />
      <span className="font-mono text-[10px] hidden @lg:inline">网关</span>
    </button>
  );
};
