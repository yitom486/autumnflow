import { cn } from "@/lib/utils";
import React, { Suspense, lazy, useState, useRef, useEffect, useCallback, useContext } from "react";
import { QueryClientContext, useQueryClient } from "@tanstack/react-query";
import {
  Bot,
  Activity,
  Plug,
  PlugZap,
  RefreshCw,
  ShieldCheck,
  ShieldAlert,
  GitFork,
  Cpu,
  FileDiff,
  Plus,
  MoreHorizontal,
  XCircle,
  Trash2,
  LogOut,
  Info,
  ChevronDown,
  Terminal,
  Globe,
  FolderTree,
  KeyRound,
  Lock,
  Minimize2,
  RotateCcw,
  Search,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ContextMeter, type ContextSegment } from "@/components/agents/context-meter";
import type { AcpAgentQuota } from "@yitom/acp-client";
import { agentQuota, type AgentSummary } from "@/lib/universal-api";
import { supportsCodeMode } from "../../../shared/acp-code-mode";
import { Switch } from "@/components/motion/switch";
const DeepSeekCredentialsDialog = lazy(() =>
  import("./DeepSeekCredentialsDialog").then((m) => ({ default: m.DeepSeekCredentialsDialog })),
);
const CapabilityPanel = lazy(() =>
  import("./CapabilityPanel").then((m) => ({ default: m.CapabilityPanel })),
);
import { WorkspaceDropdown } from "./WorkspaceDropdown";
import { GatewayDot } from "./GatewayDot";
import type { RecentWorkspace } from "@/stores/useStudioStore";
import { QuotaCard, QuotaRing } from "./QuotaCard";
import { SubagentMenu } from "./SessionHistoryTools";
import { BROWSER_TAB_ID, useWorkbenchStore } from "@/stores/useWorkbenchStore";
import { invalidateGit, useGitNumstatQuery } from "@/lib/acp-queries";

export interface StudioHeaderProps {
  /** 编辑器打开时聊天栏变窄：隐藏中间的会话标题，避免挤压重叠 */
  compact?: boolean;
  agents: AgentSummary[];
  activeAgentId: string;
  onSelectAgent: (id: string) => void;
  onConnect: () => void;
  connecting: boolean;
  onOpenAuth: () => void;
  onLogout: () => void;
  authOk?: boolean | null;

  conversationId?: number | null;
  sessionId: string | null;
  sessionTitle?: string;
  usage?: { used: number; size: number; cost?: { amount: number; currency: string }; cacheHitRate?: number } | null;

  currentWorkspace: string | null;
  recentWorkspaces: RecentWorkspace[];
  onSelectWorkspace: (path: string, name?: string) => void;

  terminalOpen: boolean;
  onToggleTerminal: () => void;

  hasChangesCwd: boolean;
  /** Optional effective workspace cwd used to display a lightweight repo-wide git change badge on the header Changes button. */
  changesCwd?: string | null;
  supportsFork: boolean;
  supportsCompaction?: boolean;
  supportsCompactionInstructions?: boolean;
  supportsRewind?: boolean;
  supportsProviders: boolean;
  codeModeOn?: boolean;
  onToggleCodeMode?: (enabled: boolean) => void;
  busy: boolean;
  isStreaming: boolean;

  onNewSession: () => void;
  onForkSession: () => void;
  onCompactSession?: (instructions?: string | null) => void | Promise<void>;
  onRewindSession?: (dryRun?: boolean) => void | Promise<void>;
  onOpenProviders: () => void;
  onOpenChanges: () => void;
  onOpenObservability?: () => void;
  onOpenCommandPalette?: () => void;
  onOpenSecrets?: () => void;
  onOpenPermissionRules?: () => void;
  onCloseSession: () => void;
  onDeleteSession: () => void;
  onClearMessages: () => void;
}

const MenuItem: React.FC<{ icon: React.ComponentType<{ className?: string }>; label: string; onClick: () => void; disabled?: boolean }> = ({ icon: I, label, onClick, disabled }) => (
  <button type="button" onClick={onClick} disabled={disabled} className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-40 transition-colors">
    <I className="w-3.5 h-3.5" />
    <span>{label}</span>
  </button>
);

function formatChangesTitle(
  hasChangesCwd: boolean,
  summary?: { totalFiles: number; totalAdditions: number; totalDeletions: number } | null,
): string {
  if (!hasChangesCwd) return "未选择工作区";
  if (!summary || summary.totalFiles === 0) return "查看本地代码变更 (Ctrl+Shift+D)";
  if (summary.totalAdditions > 0 || summary.totalDeletions > 0) {
    const parts: string[] = [];
    if (summary.totalAdditions > 0) parts.push(`+${summary.totalAdditions}`);
    if (summary.totalDeletions > 0) parts.push(`−${summary.totalDeletions}`);
    return `查看本地代码变更（${summary.totalFiles} 个文件，${parts.join(" ")}）(Ctrl+Shift+D)`;
  }
  return `查看本地代码变更（${summary.totalFiles} 个文件）(Ctrl+Shift+D)`;
}

const HeaderChangesButtonView: React.FC<{
  disabled: boolean;
  hasChangesCwd: boolean;
  onOpenChanges: () => void;
  summary?: { totalFiles: number; totalAdditions: number; totalDeletions: number } | null;
}> = ({ disabled, hasChangesCwd, onOpenChanges, summary }) => {
  const count = summary && summary.totalFiles > 0 ? summary.totalFiles : 0;
  return (
    <button
      type="button"
      data-slot="header-changes-button"
      onClick={onOpenChanges}
      disabled={disabled}
      title={formatChangesTitle(hasChangesCwd, summary)}
      className={cn(
        "inline-flex h-6 items-center gap-1.5 rounded-[5px] px-2 text-xs transition-colors cursor-pointer disabled:opacity-45 disabled:pointer-events-none",
        "text-muted-foreground hover:text-foreground hover:bg-background/70",
      )}
    >
      <FileDiff className="w-3.5 h-3.5" />
      <span className="hidden @2xl:inline">变更</span>
      {count > 0 && (
        <span
          data-slot="header-changes-count"
          className="rounded-full bg-muted px-1.5 py-px font-mono text-[10px] font-semibold leading-tight text-foreground tabular-nums"
        >
          {count > 99 ? "99+" : count}
        </span>
      )}
    </button>
  );
};

const HeaderChangesButtonLive: React.FC<{
  cwd: string;
  isStreaming: boolean;
  disabled: boolean;
  onOpenChanges: () => void;
}> = ({ cwd, isStreaming, disabled, onOpenChanges }) => {
  const qc = useQueryClient();
  const prevStreamingRef = useRef(isStreaming);
  const query = useGitNumstatQuery(cwd, true);

  useEffect(() => {
    if (prevStreamingRef.current && !isStreaming) {
      invalidateGit(qc);
    }
    prevStreamingRef.current = isStreaming;
  }, [isStreaming, qc]);

  return (
    <HeaderChangesButtonView
      disabled={disabled}
      hasChangesCwd={true}
      onOpenChanges={onOpenChanges}
      summary={query.data ?? null}
    />
  );
};

const HeaderChangesButton: React.FC<{
  cwd: string | null | undefined;
  hasChangesCwd: boolean;
  isStreaming: boolean;
  disabled: boolean;
  onOpenChanges: () => void;
}> = ({ cwd, hasChangesCwd, isStreaming, disabled, onOpenChanges }) => {
  const queryClient = useContext(QueryClientContext);
  if (queryClient && cwd) {
    return (
      <HeaderChangesButtonLive
        cwd={cwd}
        isStreaming={isStreaming}
        disabled={disabled}
        onOpenChanges={onOpenChanges}
      />
    );
  }
  return (
    <HeaderChangesButtonView
      disabled={disabled}
      hasChangesCwd={hasChangesCwd}
      onOpenChanges={onOpenChanges}
    />
  );
};

/**
 * Compact agent chip: dot + agent name (+ shield). Click → popover with agent
 * picker, connect, pid / protocol / version / capabilities and auth actions.
 * Keeps the header to one non-wrapping line at any width.
 */
export const AgentStatusChip: React.FC<{
  agents: AgentSummary[];
  activeAgentId: string;
  onSelectAgent: (id: string) => void;
  onConnect: () => void;
  connecting: boolean;
  onOpenAuth: () => void;
  onLogout: () => void;
  authOk?: boolean | null;
  conversationId?: number | null;
  sessionId?: string | null;
  /** Agent selection is only allowed on new-session drafts; existing sessions stay locked to their bound runtime. */
  canSwitchAgent?: boolean;
  onNewSession?: () => void;
  codeModeOn?: boolean;
  onToggleCodeMode?: (enabled: boolean) => void;
  currentWorkspace?: string | null;
  onOpenCapabilities?: () => void;
}> = ({
  agents,
  activeAgentId,
  onSelectAgent,
  onConnect,
  connecting,
  onOpenAuth,
  onLogout,
  authOk,
  conversationId = null,
  sessionId,
  canSwitchAgent,
  onNewSession,
  codeModeOn = false,
  onToggleCodeMode,
  currentWorkspace = null,
  onOpenCapabilities,
}) => {
  const [open, setOpen] = useState(false);
  const [refreshingQuota, setRefreshingQuota] = useState(false);
  const [deepseekCredOpen, setDeepseekCredOpen] = useState(false);
  const [capabilityOpen, setCapabilityOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  const [refreshedQuota, setRefreshedQuota] = useState<AcpAgentQuota | null>(null);

  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    const k = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", h);
    document.addEventListener("keydown", k);
    return () => {
      document.removeEventListener("mousedown", h);
      document.removeEventListener("keydown", k);
    };
  }, [open]);

  const active = agents.find((a) => a.id === activeAgentId);

  const isMatchingRefreshedQuota =
    refreshedQuota &&
    (refreshedQuota.runtimeId === activeAgentId ||
      (active?.runtimeId && refreshedQuota.runtimeId === active.runtimeId));
  const quota = active?.status?.quota ?? (isMatchingRefreshedQuota ? refreshedQuota : null);
  const connected = Boolean(active?.status?.connected);
  const caps = active?.status?.agentCapabilities;
  const capsRecord = caps !== null && typeof caps === "object" ? (caps as Record<string, unknown>) : {};
  const proto = active?.status?.protocolVersion;
  const agentInfoRaw = active?.status?.agentInfo;
  const agentInfo = agentInfoRaw !== null && typeof agentInfoRaw === "object" ? (agentInfoRaw as Record<string, unknown>) : undefined;
  const pid = active?.status?.pid;
  const isAuthed = authOk === true || (authOk !== false && quota?.status === "ok");
  const nativeCodeModeSupported = supportsCodeMode(capsRecord);
  const dot = connected ? "bg-success" : connecting ? "bg-warning animate-pulse" : "bg-muted-foreground/40";

  const handleRefreshQuota = useCallback(async () => {
    setRefreshingQuota(true);
    try {
      const res = await agentQuota(activeAgentId);
      if (res?.ok && res.quota && typeof res.quota === "object" && !Array.isArray(res.quota)) {
        setRefreshedQuota(res.quota as unknown as AcpAgentQuota);
      }
    } catch (e) {
      console.warn("探测配额失败:", e);
    } finally {
      setRefreshingQuota(false);
    }
  }, [activeAgentId]);

  // 切换智能体或展开卡片时，自动静默触发最新配额探测
  useEffect(() => {
    if (activeAgentId) {
      void handleRefreshQuota();
    }
  }, [activeAgentId, open, handleRefreshQuota]);

  const rawTitle = active?.title || activeAgentId;
  const displayTitle = rawTitle.includes("OpenCode (") ? "OpenCode" : rawTitle;
  const allowSwitch = canSwitchAgent ?? !sessionId;

  return (
    <div ref={ref} className="relative flex items-center gap-1.5 min-w-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid="agent-chip"
        title={`${displayTitle} · ${connected ? "已连接" : connecting ? "连接中" : "未连接"}${connected && isAuthed ? " · 已认证" : ""}${quota?.primaryWindow ? ` · 限额剩余: ${quota.primaryWindow.percentLeft}%` : ""}`}
        className="h-7 min-w-0 max-w-[240px] flex items-center gap-1.5 rounded-md border border-transparent hover:border-border hover:bg-muted pl-2 pr-1.5 text-[13px] font-medium text-foreground"
      >
        <span className={cn("w-1.5 h-1.5 rounded-full shrink-0", dot)} />
        <span className="truncate">{displayTitle}</span>
        {quota?.primaryWindow ? (
          <div className="flex items-center gap-1 shrink-0" title={`${quota.primaryWindow.label || "限额"}剩余: ${quota.primaryWindow.percentLeft}%`}>
            <QuotaRing percentLeft={quota.primaryWindow.percentLeft} size={14} className="shrink-0" />
            <span className="text-[10px] font-mono text-muted-foreground">{quota.primaryWindow.percentLeft}%</span>
          </div>
        ) : quota?.credits && quota.credits.unlimited !== true && quota.credits.balance !== undefined && Number.isFinite(Number(quota.credits.balance)) ? (
          <span
            className="px-1.5 py-0.2 rounded text-[10px] font-mono bg-success/15 text-success font-semibold shrink-0"
            title={`账户余额${quota.credits.currency ? ` (${quota.credits.currency})` : ""}`}
          >
            {quota.credits.currency === "CNY" ? "¥" : quota.credits.currency === "USD" ? "$" : ""}
            {Number(quota.credits.balance).toFixed(2)}
          </span>
        ) : quota?.account?.plan && !quota.account.plan.includes("(") && quota.account.plan.length <= 8 ? (
          <span className="px-1.5 py-0.2 rounded text-[10px] font-mono bg-success/15 text-success font-semibold shrink-0" title={`订阅计划: ${quota.account.plan}`}>
            {quota.account.plan}
          </span>
        ) : null}
        {connected && isAuthed && <ShieldCheck className="w-3 h-3 text-success shrink-0" aria-label="已认证" />}
        {connected && authOk === false && <ShieldAlert className="w-3 h-3 text-warning shrink-0" aria-label="需认证" />}
        <ChevronDown className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
      </button>
      {!connected && (
        <Button size="sm" variant="default" onClick={onConnect} disabled={connecting} className="h-7 px-2.5 text-xs gap-1.5 font-medium shadow-none shrink-0">
          {connecting ? <RefreshCw className="w-3 h-3 animate-spin" /> : <Plug className="w-3 h-3" />}
          <span>{connecting ? "连接中" : "连接"}</span>
        </Button>
      )}
      {open && (
        <div role="dialog" aria-label="智能体状态" className="absolute left-0 top-full mt-1.5 w-80 rounded-lg border border-border bg-popover shadow-lg text-xs z-50 whitespace-normal">
          {allowSwitch ? (
            <div className="p-1 max-h-56 overflow-y-auto border-b border-border/60">
              {agents.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  onClick={() => {
                    onSelectAgent(a.id);
                    setOpen(false);
                  }}
                  className={cn("w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left hover:bg-accent", a.id === activeAgentId ? "text-foreground font-medium bg-accent/60" : "text-muted-foreground")}
                >
                  <span className={cn("w-1.5 h-1.5 rounded-full shrink-0", a.status?.connected ? "bg-success" : "bg-muted-foreground/30")} />
                  <span className="truncate flex-1">{a.title.replace(/\s*\([^)]*\)/g, "").trim()}</span>
                  {a.status?.quota?.primaryWindow && (
                    <span className="text-[10px] font-mono text-muted-foreground">
                      {a.status.quota.primaryWindow.percentLeft}%
                    </span>
                  )}
                  {a.status?.connected && <span className="text-[10px] text-success">已连接</span>}
                </button>
              ))}
            </div>
          ) : (
            <div
              data-testid="agent-locked-notice"
              className="flex items-center justify-between gap-2 px-3 py-2 border-b border-border/60 bg-muted/30"
            >
              <span className="text-[11px] text-muted-foreground">当前会话已锁定此智能体</span>
              {onNewSession && (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onNewSession();
                  }}
                  className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-accent transition-colors cursor-pointer shrink-0"
                >
                  <Plus className="w-3 h-3" /> 新建会话切换
                </button>
              )}
            </div>
          )}
          <div className="p-3 space-y-1.5 text-[11px] text-muted-foreground">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-foreground truncate">{displayTitle}</span>
              {connected && <span className="font-mono text-[10px]">ACP v{proto ?? "1"}</span>}
            </div>
            <div className="flex items-center gap-1.5">
              <PlugZap className={cn("w-3 h-3", connected ? "text-success" : "text-muted-foreground")} />
              <span>{connected ? "已连接" : connecting ? "连接中…" : "未连接"}</span>
              {connected && pid ? <span className="font-mono">· pid {pid}</span> : null}
              {typeof agentInfo?.version === "string" && <span className="font-mono">· v{agentInfo.version}</span>}
            </div>
            {connected && (
              <div className="flex items-center gap-1.5">
                {isAuthed ? (
                  <>
                    <ShieldCheck className="w-3 h-3 text-success shrink-0" />
                    <span>
                      已认证
                      {quota?.account?.email || quota?.account?.name ? (
                        <>（账号: <strong className="font-mono text-foreground font-medium">{quota.account.email || quota.account.name}</strong>）</>
                      ) : (
                        "（复用本地登录凭据）"
                      )}
                    </span>
                  </>
                ) : authOk === false ? (
                  <>
                    <ShieldAlert className="w-3 h-3 text-warning shrink-0" />
                    <span>需要登录认证</span>
                  </>
                ) : (
                  <>
                    <ShieldCheck className="w-3 h-3 shrink-0" />
                    <span>认证状态探测中</span>
                  </>
                )}
              </div>
            )}
            <QuotaCard
              quota={quota}
              agentTitle={active?.title}
              agentId={activeAgentId}
              refreshing={refreshingQuota}
              onRefresh={handleRefreshQuota}
            />
            <div className="pt-2 flex items-center gap-2 flex-wrap">
              {onToggleCodeMode && (
                <div
                  className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/30 px-2.5 py-1 text-xs text-muted-foreground"
                  title={
                    nativeCodeModeSupported
                      ? "会话级：新建或恢复会话后生效；启用智能体原生 PTC Code Mode，由模型写代码调用工具"
                      : "会话级：新建会话后生效；启用 AutumnFlow 内置 Pi Code Mode 沙箱，将 studio-ui 10+ 工具压缩为 search_tools + execute_code，显著节省上下文 Token"
                  }
                >
                  <Switch
                    checked={codeModeOn}
                    onCheckedChange={onToggleCodeMode}
                    ariaLabel="Code mode"
                    className="gap-1.5"
                  />
                  <span className="font-medium text-foreground/90 select-none">Code mode</span>
                  <span className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground border border-border/60">
                    {nativeCodeModeSupported ? "原生 PTC" : "MCP 压缩"}
                  </span>
                </div>
              )}
              {!connected && (
                <Button size="sm" onClick={() => { onConnect(); }} disabled={connecting} className="h-7 px-2.5 text-xs gap-1.5">
                  <Plug className="w-3 h-3" /> {connecting ? "连接中" : "连接"}
                </Button>
              )}
              <Button
                size="sm"
                variant={authOk === false ? "outline" : "ghost"}
                onClick={() => { setOpen(false); onOpenAuth(); }}
                className={
                  authOk === false
                    ? "h-7 px-2.5 text-xs gap-1.5 border-warning/40 text-warning hover:bg-warning/10"
                    : "h-7 px-2.5 text-xs gap-1.5 text-muted-foreground hover:text-foreground"
                }
                title="管理账号、重新登录或一键切换账号"
              >
                {authOk === false ? <ShieldAlert className="w-3 h-3" /> : <KeyRound className="w-3 h-3" />}
                {authOk === false ? "去认证" : "账号与登录"}
              </Button>
              {connected && (
                <Button size="sm" variant="ghost" onClick={() => { setOpen(false); onLogout(); }} className="h-7 px-2.5 text-xs gap-1.5 text-muted-foreground hover:text-destructive">
                  <LogOut className="w-3 h-3" /> 退出登录
                </Button>
              )}
              {activeAgentId === "deepseek" && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => { setOpen(false); setDeepseekCredOpen(true); }}
                  className="h-7 px-2.5 text-xs gap-1.5 text-muted-foreground hover:text-foreground"
                >
                  <KeyRound className="w-3 h-3" /> DeepSeek 凭据
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setOpen(false);
                  if (onOpenCapabilities) onOpenCapabilities();
                  else setCapabilityOpen(true);
                }}
                className="h-7 px-2.5 text-xs gap-1.5 text-muted-foreground hover:text-foreground"
                title="查看并切换智能体可用的 MCP 工具与内置技能"
              >
                <PlugZap className="w-3 h-3" /> MCP 与技能
              </Button>
            </div>
          </div>
        </div>
      )}
      {deepseekCredOpen && (
        <Suspense fallback={null}>
          <DeepSeekCredentialsDialog
            isOpen={deepseekCredOpen}
            onClose={() => setDeepseekCredOpen(false)}
            agentId={activeAgentId}
            onChanged={handleRefreshQuota}
          />
        </Suspense>
      )}
      {capabilityOpen && (
        <Suspense fallback={null}>
          <CapabilityPanel
            isOpen={capabilityOpen}
            onClose={() => setCapabilityOpen(false)}
            agentId={activeAgentId}
            cwd={currentWorkspace}
            conversationId={conversationId}
          />
        </Suspense>
      )}
    </div>
  );
};

export const StudioHeader: React.FC<StudioHeaderProps> = ({
  agents,
  activeAgentId,
  onSelectAgent,
  onConnect,
  connecting,
  onOpenAuth,
  onLogout,
  authOk,
  conversationId = null,
  sessionId,
  sessionTitle,
  usage,
  currentWorkspace,
  recentWorkspaces,
  onSelectWorkspace,
  terminalOpen,
  onToggleTerminal,
  hasChangesCwd,
  changesCwd = null,
  supportsFork,
  supportsCompaction = false,
  supportsCompactionInstructions = false,
  supportsRewind = false,
  supportsProviders,
  codeModeOn = false,
  onToggleCodeMode,
  busy,
  isStreaming,
  onNewSession,
  onForkSession,
  onCompactSession,
  onRewindSession,
  onOpenProviders,
  onOpenChanges,
  onOpenObservability = () => {},
  onOpenCommandPalette,
  onOpenSecrets,
  onOpenPermissionRules,
  onCloseSession,
  onDeleteSession,
  onClearMessages,
  compact,
}) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const [capabilityOpen, setCapabilityOpen] = useState(false);
  const [compactInputOpen, setCompactInputOpen] = useState(false);
  const [compactInstructions, setCompactInstructions] = useState("");
  const menuRef = useRef<HTMLDivElement>(null);
  const browserTabActive = useWorkbenchStore((s) => s.activeId === BROWSER_TAB_ID);
  const fileTreeOpen = useWorkbenchStore((s) => s.fileTreeOpen);
  const toggleFileTree = useCallback(() => {
    const store = useWorkbenchStore.getState();
    store.setFileTreeOpen(!store.fileTreeOpen);
  }, []);

  const active = agents.find((a) => a.id === activeAgentId);
  const connected = Boolean(active?.status?.connected);

  // Close more menu on outside click
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    if (menuOpen) {
      document.addEventListener("mousedown", handleClickOutside);
    }
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [menuOpen]);

  return (
    <header
      data-slot="af-studio-header"
      className="@container h-12 border-b border-border bg-background px-3 flex items-center justify-between gap-2 shrink-0 z-20 select-none whitespace-nowrap overflow-visible"
    >
      {/* LEFT: compact agent status chip (agent / connection / pid / auth in a popover) + workspace */}
      <div className="flex items-center gap-2 min-w-0 shrink">
        <span className="sr-only">AutumnFlow</span>
        <AgentStatusChip
          agents={agents}
          activeAgentId={activeAgentId}
          onSelectAgent={onSelectAgent}
          onConnect={onConnect}
          connecting={connecting}
          onOpenAuth={onOpenAuth}
          onLogout={onLogout}
          authOk={authOk}
          conversationId={conversationId}
          sessionId={sessionId}
          canSwitchAgent={conversationId == null && !sessionId}
          onNewSession={() => onNewSession()}
          codeModeOn={codeModeOn}
          onToggleCodeMode={onToggleCodeMode}
          currentWorkspace={currentWorkspace}
          onOpenCapabilities={() => setCapabilityOpen(true)}
        />
        <GatewayDot />
        <div className="min-w-0 hidden @lg:block">
          <WorkspaceDropdown
            currentWorkspace={currentWorkspace}
            recentWorkspaces={recentWorkspaces}
            onSelectWorkspace={onSelectWorkspace}
          />
        </div>
      </div>

      {/* CENTER: Current Session Title & Token Usage */}
      <div className={cn("hidden @3xl:flex items-center gap-2 min-w-0 flex-1 justify-center max-w-lg", compact && "!hidden")}>
        {sessionId ? (
          <div className="flex items-center gap-2 min-w-0 px-2 py-1">
            <span
              className="text-[13px] font-medium text-foreground truncate max-w-[260px] sm:max-w-[360px]"
              title={`会话 ${sessionId}`}
            >
              {sessionTitle || "当前会话"}
            </span>
            {usage && usage.size > 0 && (() => {
              const cachedTokens =
                typeof usage.cacheHitRate === "number" && usage.cacheHitRate > 0
                  ? Math.min(usage.used, Math.round(usage.used * usage.cacheHitRate))
                  : 0;
              const segments: ContextSegment[] =
                cachedTokens > 0 && cachedTokens < usage.used
                  ? [
                      { key: "cached", label: "缓存命中", tokens: cachedTokens },
                      { key: "active", label: "当前上下文", tokens: usage.used - cachedTokens },
                    ]
                  : [{ key: "context", label: "当前上下文", tokens: usage.used }];
              const canCompact = Boolean(
                supportsCompaction && onCompactSession && conversationId && !isStreaming && !busy,
              );
              return (
                <div className="hidden lg:inline-flex items-center gap-1.5 pl-2 border-l border-border/60">
                  <ContextMeter
                    segments={segments}
                    limit={usage.size}
                    side="bottom"
                    align="end"
                    onCompact={canCompact ? () => void onCompactSession?.(null) : undefined}
                    compacting={busy}
                    labels={{
                      trigger: "上下文占用：{percent}%，已用 {used} / {limit} tokens",
                      collapse: "收起上下文明细",
                      tokens: "/ {limit} tokens",
                      free: "剩余空间",
                      warning: "接近上下文上限，建议压缩以释放空间。",
                      danger: "上下文即将耗尽，较早消息可能被截断。",
                      compact: "压缩上下文",
                      compacting: "正在压缩…",
                      warningReached: "上下文窗口已用 {percent}%",
                    }}
                  />
                  {usage.cost && (
                    <span className="font-mono text-[10px] text-success tabular-nums">
                      ${usage.cost.amount}
                    </span>
                  )}
                </div>
              );
            })()}
          </div>
        ) : (
          <span className="text-xs text-muted-foreground truncate">尚未开始会话 · 发送第一条消息即新建</span>
        )}
      </div>

      {/* RIGHT: Grouped Workspace Toggles + Primary New Session + More Menu */}
      <div className="flex items-center gap-1.5 shrink-0">
        <SubagentMenu key={`${activeAgentId}:${conversationId ?? "none"}`} conversationId={conversationId} />

        <div
          role="toolbar"
          aria-label="工作区面板"
          className="hidden @lg:inline-flex items-center gap-0.5 rounded-md border border-border bg-muted/35 p-0.5"
        >
          {/* Code Changes / Diff */}
          <HeaderChangesButton
            cwd={changesCwd}
            hasChangesCwd={hasChangesCwd}
            isStreaming={isStreaming}
            disabled={busy || !hasChangesCwd}
            onOpenChanges={onOpenChanges}
          />

          {/* Integrated Terminal Drawer */}
          <button
            type="button"
            onClick={onToggleTerminal}
            title="集成终端 (Ctrl+`)"
            aria-pressed={terminalOpen}
            className={cn(
              "inline-flex h-6 items-center gap-1.5 rounded-[5px] px-2 text-xs transition-colors cursor-pointer",
              terminalOpen
                ? "bg-background text-foreground font-medium shadow-2xs ring-1 ring-border/60"
                : "text-muted-foreground hover:text-foreground hover:bg-background/70",
            )}
          >
            <Terminal className="w-3.5 h-3.5" />
            <span className="hidden @2xl:inline">终端</span>
          </button>

          {/* Native Built-in Browser Tab */}
          <button
            type="button"
            onClick={() => useWorkbenchStore.getState().openBrowserTab()}
            title="打开内置浏览器（本地预览 / 网页自动化）"
            aria-pressed={browserTabActive}
            className={cn(
              "inline-flex h-6 items-center gap-1.5 rounded-[5px] px-2 text-xs transition-colors cursor-pointer",
              browserTabActive
                ? "bg-background text-foreground font-medium shadow-2xs ring-1 ring-border/60"
                : "text-muted-foreground hover:text-foreground hover:bg-background/70",
            )}
          >
            <Globe className="w-3.5 h-3.5" />
            <span className="hidden @2xl:inline">浏览器</span>
          </button>

          {/* Providers */}
          {supportsProviders && (
            <button
              type="button"
              onClick={onOpenProviders}
              disabled={busy}
              title="Providers（模型通道与网关配置）"
              className="inline-flex h-6 items-center gap-1.5 rounded-[5px] px-2 text-xs text-muted-foreground hover:text-foreground hover:bg-background/70 transition-colors cursor-pointer disabled:opacity-45 disabled:pointer-events-none"
            >
              <Cpu className="w-3.5 h-3.5" />
              <span className="hidden @2xl:inline">通道</span>
            </button>
          )}

          {/* Observability */}
          <button
            type="button"
            onClick={onOpenObservability}
            title="AI 原生运维看板（本地 trace、MCP、Daemon 健康）"
            className="inline-flex h-6 items-center gap-1.5 rounded-[5px] px-2 text-xs text-muted-foreground hover:text-foreground hover:bg-background/70 transition-colors cursor-pointer"
          >
            <Activity className="w-3.5 h-3.5" />
            <span className="hidden @2xl:inline">运维</span>
          </button>

          {/* Right-side Workspace File Tree Toggle */}
          <button
            type="button"
            onClick={toggleFileTree}
            title={fileTreeOpen ? "收起文件树 (Ctrl+Shift+E)" : "打开文件树 (Ctrl+Shift+E)"}
            aria-pressed={fileTreeOpen}
            className={cn(
              "inline-flex h-6 items-center gap-1.5 rounded-[5px] px-2 text-xs transition-colors cursor-pointer",
              fileTreeOpen
                ? "bg-background text-foreground font-medium shadow-2xs ring-1 ring-border/60"
                : "text-muted-foreground hover:text-foreground hover:bg-background/70",
            )}
          >
            <FolderTree className="w-3.5 h-3.5" />
            <span className="hidden @2xl:inline">文件</span>
          </button>
        </div>

        {/* Primary New Session Button (Monochromatic High-Contrast) */}
        <button
          type="button"
          onClick={() => onNewSession()}
          disabled={isStreaming || busy}
          title="新会话（可设置工作目录与 MCP）"
          className={`h-7 px-2.5 text-xs gap-1.5 font-medium rounded-md flex items-center cursor-pointer transition-colors disabled:opacity-50 ${
            connected ? "bg-primary text-primary-foreground hover:bg-primary/90" : "border border-border text-foreground hover:bg-muted"
          }`}
        >
          <Plus className="w-3.5 h-3.5" />
          <span className="hidden @md:inline">新会话</span>
        </button>

        {/* More Actions Menu (...) */}
        <div className="relative" ref={menuRef}>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setMenuOpen(!menuOpen)}
            className="h-7 w-7 p-0 flex items-center justify-center shadow-none bg-transparent text-muted-foreground hover:text-foreground"
            title="更多会话与智能体操作"
          >
            <MoreHorizontal className="w-3.5 h-3.5" />
          </Button>

          {menuOpen && (
            <div className="absolute right-0 top-full mt-1.5 w-48 p-1 rounded-lg border border-border bg-popover shadow-lg text-xs z-50">
              <div className="@lg:hidden">
                <div className="px-2.5 py-1.5"><WorkspaceDropdown currentWorkspace={currentWorkspace} recentWorkspaces={recentWorkspaces} onSelectWorkspace={onSelectWorkspace} /></div>
                <MenuItem icon={FileDiff} label="变更" disabled={busy || !hasChangesCwd} onClick={() => { setMenuOpen(false); onOpenChanges(); }} />
                <MenuItem icon={Terminal} label={terminalOpen ? "关闭终端" : "终端"} onClick={() => { setMenuOpen(false); onToggleTerminal(); }} />
                <MenuItem icon={Globe} label="浏览器" onClick={() => { setMenuOpen(false); useWorkbenchStore.getState().openBrowserTab(); }} />
                {supportsProviders && <MenuItem icon={Cpu} label="通道" disabled={busy} onClick={() => { setMenuOpen(false); onOpenProviders(); }} />}
                <MenuItem icon={Activity} label="运维看板" onClick={() => { setMenuOpen(false); onOpenObservability(); }} />
                <MenuItem icon={FolderTree} label={fileTreeOpen ? "收起文件树" : "打开文件树"} onClick={() => { setMenuOpen(false); toggleFileTree(); }} />
                <div className="my-1 border-t border-border/60" />
              </div>
              {supportsFork && (
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onForkSession();
                  }}
                  disabled={busy || !conversationId}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-40 transition-colors"
                >
                  <GitFork className="w-3.5 h-3.5" />
                  <span>Fork 会话</span>
                </button>
              )}

              {supportsCompaction && onCompactSession && (
                <div className="space-y-1">
                  <button
                    type="button"
                    onClick={() => {
                      if (supportsCompactionInstructions && !compactInputOpen) {
                        setCompactInputOpen(true);
                        return;
                      }
                      setMenuOpen(false);
                      setCompactInputOpen(false);
                      void onCompactSession(compactInstructions.trim() || null);
                      setCompactInstructions("");
                    }}
                    disabled={busy || isStreaming || !conversationId}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-40 transition-colors"
                  >
                    <Minimize2 className="w-3.5 h-3.5" />
                    <span>压缩上下文</span>
                  </button>
                  {compactInputOpen && (
                    <div className="px-2 pb-1 space-y-1">
                      <input
                        type="text"
                        value={compactInstructions}
                        onChange={(e) => setCompactInstructions(e.target.value)}
                        placeholder="保留重点（可选）"
                        className="w-full h-7 rounded-md border border-input bg-background px-2 text-[11px] text-foreground outline-none focus:border-ring"
                      />
                      <div className="flex justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => setCompactInputOpen(false)}
                          className="px-2 py-0.5 rounded text-[10px] text-muted-foreground hover:text-foreground"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setMenuOpen(false);
                            setCompactInputOpen(false);
                            void onCompactSession(compactInstructions.trim() || null);
                            setCompactInstructions("");
                          }}
                          className="px-2 py-0.5 rounded bg-primary text-primary-foreground text-[10px]"
                        >
                          执行压缩
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {supportsRewind && onRewindSession && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false);
                      void onRewindSession(true);
                    }}
                    disabled={busy || isStreaming || !conversationId}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-40 transition-colors"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>预演回滚 (Dry-Run)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false);
                      void onRewindSession(false);
                    }}
                    disabled={busy || isStreaming || !conversationId}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-40 transition-colors"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>回滚上一轮</span>
                  </button>
                </>
              )}

              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  onClearMessages();
                }}
                disabled={isStreaming}
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-40 transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>清空消息记录</span>
              </button>

              {sessionId && (
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onCloseSession();
                  }}
                  disabled={busy}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-40 transition-colors"
                >
                  <XCircle className="w-3.5 h-3.5" />
                  <span>关闭会话</span>
                </button>
              )}

              {sessionId && (
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onDeleteSession();
                  }}
                  disabled={busy}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-destructive hover:bg-destructive/10 disabled:opacity-40 transition-colors"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>删除会话</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  setCapabilityOpen(true);
                }}
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
              >
                <PlugZap className="w-3.5 h-3.5" />
                <span>MCP 与技能</span>
              </button>

              {onOpenCommandPalette && (
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onOpenCommandPalette();
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                >
                  <Search className="w-3.5 h-3.5" />
                  <span className="flex-1">命令与全文检索</span>
                  <span className="font-mono text-[10px] opacity-70">⌘K</span>
                </button>
              )}

              {onOpenSecrets && (
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onOpenSecrets();
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                >
                  <Lock className="w-3.5 h-3.5" />
                  <span>密钥与私钥中心</span>
                </button>
              )}

              {onOpenPermissionRules && (
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onOpenPermissionRules();
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>权限规则集</span>
                </button>
              )}

              <div className="my-1 border-t border-border/60" />

              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  onLogout();
                }}
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>退出 Agent 登录</span>
              </button>
            </div>
          )}
        </div>
      </div>
      {capabilityOpen && (
        <Suspense fallback={null}>
          <CapabilityPanel
            isOpen={capabilityOpen}
            onClose={() => setCapabilityOpen(false)}
            agentId={activeAgentId}
            cwd={currentWorkspace}
            conversationId={conversationId}
          />
        </Suspense>
      )}
    </header>
  );
};
