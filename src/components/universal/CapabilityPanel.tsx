import React, { useCallback, useEffect, useState } from "react";
import {
  Blocks,
  FileCode2,
  FolderCog,
  Plug,
  PlugZap,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  TerminalSquare,
  TriangleAlert,
  Wrench,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/motion/switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useStudioCatalog } from "@/hooks/useChordStudio";
import {
  getMcpDiagnostics,
  getMcpInfo,
  getProjectCapabilities,
  reloadMcpServersApi,
  setProjectExtensionEnabledApi,
  setProjectMcpTrustApi,
  type McpDiagnosticsSnapshotView,
  type McpServerDiagnosticStateView,
  type McpServerInfoView,
  type ProjectExtensionsSnapshotView,
} from "@/lib/universal-api";

export interface CapabilityPanelProps {
  isOpen: boolean;
  onClose: () => void;
  agentId: string;
  cwd?: string | null;
  conversationId?: number | null;
}

const DIAGNOSTIC_SOURCE_LABEL: Record<string, string> = {
  builtin: "内置",
  global: "全局",
  project: "项目",
  session: "会话",
  "runtime-native": "运行时原生",
};

function diagnosticBadgeClass(state: McpServerDiagnosticStateView): string {
  if (state === "connected") return "border-success/40 bg-success/10 text-success";
  if (state === "init_failed" || state === "discovery_failed" || state === "filtered") {
    return "border-destructive/40 bg-destructive/10 text-destructive";
  }
  if (
    state === "untrusted" ||
    state === "changed" ||
    state === "configured_not_injected" ||
    state === "starting"
  ) {
    return "border-warning/40 bg-warning/10 text-warning";
  }
  return "border-border bg-muted text-muted-foreground";
}

/**
 * MCP 工具、技能与项目级扩展（.agents / .agent / .mcp.json）管理面板。
 * 关闭时不挂载 Chord 订阅，避免多余 hold。
 */
export const CapabilityPanel: React.FC<CapabilityPanelProps> = ({
  isOpen,
  onClose,
  agentId,
  cwd = null,
  conversationId = null,
}) => {
  if (!isOpen) return null;
  return (
    <CapabilityPanelDialog
      onClose={onClose}
      agentId={agentId}
      cwd={cwd}
      conversationId={conversationId}
    />
  );
};

const CapabilityPanelDialog: React.FC<{
  onClose: () => void;
  agentId: string;
  cwd: string | null;
  conversationId: number | null;
}> = ({ onClose, agentId, cwd, conversationId }) => {
  const {
    agents,
    capabilities,
    toolDescriptors,
    skillDescriptors,
    mcpHealth,
    setCapability,
  } = useStudioCatalog();

  const [serverInfo, setServerInfo] = useState<McpServerInfoView | null>(null);
  const [project, setProject] = useState<ProjectExtensionsSnapshotView | null>(null);
  const [diagnostics, setDiagnostics] = useState<McpDiagnosticsSnapshotView | null>(null);
  const [projectLoading, setProjectLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);

  const loadDiagnostics = useCallback(async () => {
    try {
      const snap = await getMcpDiagnostics({ agentId, cwd, conversationId });
      setDiagnostics(snap);
    } catch {
      setDiagnostics(null);
    }
  }, [agentId, cwd, conversationId]);

  const loadProject = useCallback(async () => {
    if (!cwd) {
      setProject(null);
      return;
    }
    setProjectLoading(true);
    try {
      const snap = await getProjectCapabilities(cwd);
      setProject(snap);
    } catch {
      setProject(null);
    } finally {
      setProjectLoading(false);
    }
  }, [cwd]);

  useEffect(() => {
    void getMcpInfo().then(setServerInfo).catch(() => {});
  }, []);

  useEffect(() => {
    void loadProject();
  }, [loadProject]);

  useEffect(() => {
    void loadDiagnostics();
  }, [loadDiagnostics]);

  const activeAgent = agents.find((a) => a.id === agentId);
  const httpSupported = Boolean(activeAgent?.capabilities?.mcpHttp);
  const rawCaps = activeAgent?.agentCapabilities as
    | { mcpCapabilities?: { http?: boolean; stdio?: boolean } }
    | null
    | undefined;
  const stdioSupported = Boolean(rawCaps?.mcpCapabilities?.stdio);
  const legacyProtocolCount = (serverInfo?.supportedProtocolVersions ?? []).filter(
    (version) => version !== serverInfo?.protocolVersion,
  ).length;

  const tools = toolDescriptors.map((t) => ({
    ...t,
    enabled: capabilities.tools[t.name] !== false,
  }));
  const skills = skillDescriptors.map((s) => ({
    ...s,
    enabled: capabilities.skills[s.name] !== false,
  }));

  const toggle = async (kind: "tools" | "skills", name: string, enabled: boolean) => {
    setPending(`${kind}:${name}`);
    setError(null);
    try {
      await setCapability(kind, name, enabled);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(null);
    }
  };

  const handleProjectTrust = async (trusted: boolean) => {
    if (!cwd || !project) return;
    setPending("project:trust");
    setError(null);
    setNotice(null);
    try {
      const res = await setProjectMcpTrustApi(
        cwd,
        trusted,
        trusted ? (project.mcpFingerprint ?? undefined) : undefined,
      );
      setProject(res.project);
      void loadDiagnostics();
      setNotice(
        trusted
          ? res.detachedSessions > 0
            ? `已信任本项目 MCP 配置，${res.detachedSessions} 个空闲会话将在下一轮对话自动重新注入生效。`
            : "已信任本项目 MCP 配置，新建或恢复会话时将自动原生注入。"
          : "已撤销本项目 MCP 信任，后续会话将不再注入项目级 MCP。",
      );
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(null);
    }
  };

  const handleProjectToggle = async (
    kind: "server" | "skill" | "plugin",
    name: string,
    enabled: boolean,
  ) => {
    if (!cwd) return;
    setPending(`project:${kind}:${name}`);
    setError(null);
    setNotice(null);
    try {
      const res = await setProjectExtensionEnabledApi(cwd, kind, name, enabled);
      setProject(res.project);
      void loadDiagnostics();
      if ((kind === "server" || kind === "plugin") && res.detachedSessions > 0) {
        setNotice(`已更新项目扩展开关，${res.detachedSessions} 个空闲会话将在下一轮自动重新注入生效。`);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(null);
    }
  };

  const handleReloadMcp = async () => {
    setPending("mcp:reload");
    setError(null);
    setNotice(null);
    try {
      const res = await reloadMcpServersApi({ agentId, cwd, conversationId });
      setDiagnostics(res.diagnostics);
      setNotice(
        conversationId != null
          ? "已重新加载当前会话的 MCP 服务并刷新工具目录。"
          : res.detachedSessions > 0
            ? `已分离 ${res.detachedSessions} 个空闲会话，将在下轮对话自动重连 MCP 服务。`
            : "已刷新 MCP 诊断状态；打开会话后将按最新配置自动注入。",
      );
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(null);
    }
  };

  const hasAnyProjectExt = Boolean(
    project &&
      (project.mcpServers.length > 0 ||
        project.skills.length > 0 ||
        project.plugins.length > 0 ||
        project.commands.length > 0 ||
        project.rules.length > 0 ||
        project.warnings.length > 0),
  );

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="flex max-h-[88vh] w-full max-w-[min(880px,calc(100vw-32px))] sm:max-w-[min(880px,calc(100vw-32px))] flex-col gap-0 overflow-hidden border-border bg-card p-0">
        <DialogHeader className="shrink-0 border-b border-border/60 px-5 py-4 pr-12 text-left">
          <DialogTitle className="flex items-center gap-2 text-base">
            <PlugZap className="w-5 h-5 text-primary shrink-0" /> MCP 与技能
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            管理内置 studio-ui MCP 工具、全局技能，以及当前工作区 .agents / .agent 目录下的项目级 MCP、技能、插件与命令。
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden px-5 py-4 space-y-4">

        {error && (
          <div role="alert" className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            <TriangleAlert className="w-3.5 h-3.5 mt-px shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {notice && (
          <div role="status" className="flex items-start gap-2 rounded-lg border border-success/40 bg-success/10 px-3 py-2 text-xs text-foreground">
            <ShieldCheck className="w-3.5 h-3.5 mt-px shrink-0 text-success" />
            <span>{notice}</span>
          </div>
        )}

        {cwd && (
          <section className="rounded-lg border border-border/60" data-testid="project-extensions-section">
            <header className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-2 text-xs font-medium">
              <span className="flex items-center gap-2 min-w-0">
                <FolderCog className="w-3.5 h-3.5 text-primary shrink-0" />
                <span>项目级扩展（.agents / .agent / .mcp.json）</span>
              </span>
              <div className="flex items-center gap-2 shrink-0">
                {project && project.mcpServers.length > 0 && (
                  <span
                    className={
                      project.trustStatus === "trusted"
                        ? "rounded-full border border-success/40 bg-success/10 px-2 py-0.5 text-[10px] text-success"
                        : "rounded-full border border-warning/40 bg-warning/10 px-2 py-0.5 text-[10px] text-warning"
                    }
                  >
                    {project.trustStatus === "trusted"
                      ? "MCP 已信任"
                      : project.trustStatus === "changed"
                        ? "MCP 配置已变更 · 需重新信任"
                        : "MCP 待信任"}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => void loadProject()}
                  disabled={projectLoading}
                  title="重新扫描当前项目 .agents / .agent 目录"
                  className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${projectLoading ? "animate-spin" : ""}`} />
                </button>
              </div>
            </header>

            <div className="px-3 py-2.5 space-y-3 text-xs">
              <div className="truncate font-mono text-[11px] text-muted-foreground" title={cwd}>
                工作区：{cwd}
              </div>

              {project && project.warnings.length > 0 && (
                <div className="rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 space-y-1 text-[11px] text-foreground">
                  {project.warnings.map((w, i) => (
                    <div key={i} className="flex items-start gap-1.5">
                      <TriangleAlert className="w-3.5 h-3.5 mt-px shrink-0 text-warning" />
                      <span>{w}</span>
                    </div>
                  ))}
                </div>
              )}

              {project && project.mcpServers.length > 0 && !project.mcpTrusted && (
                <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2.5 space-y-2">
                  <div className="flex items-start gap-2">
                    <ShieldAlert className="w-4 h-4 mt-0.5 shrink-0 text-warning" />
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="font-medium text-foreground">
                        {project.trustStatus === "changed"
                          ? "检测到项目 MCP 配置已变化，已暂停自动注入"
                          : `发现 ${project.mcpServers.length} 个项目级 MCP 服务（默认未启用）`}
                      </div>
                      <p className="text-[11px] text-muted-foreground">
                        为防止打开不受信任仓库时自动执行本地命令，请确认下方命令与 URL 安全后再信任启用。后续配置若被修改会自动失效并要求重新确认。
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    <Button
                      size="sm"
                      variant="default"
                      disabled={pending === "project:trust"}
                      onClick={() => void handleProjectTrust(true)}
                      className="h-7 text-xs"
                    >
                      信任并启用项目 MCP
                    </Button>
                  </div>
                </div>
              )}

              {!hasAnyProjectExt ? (
                <p className="text-[11px] text-muted-foreground leading-relaxed">
                  当前项目尚未配置扩展。可在项目根目录创建{" "}
                  <code className="font-mono text-foreground">.agents/mcp.json</code>（或{" "}
                  <code className="font-mono text-foreground">.agents/mcp_config.json</code>、
                  <code className="font-mono text-foreground">.agent/mcp.json</code>、
                  <code className="font-mono text-foreground">.mcp.json</code>）、
                  <code className="font-mono text-foreground">.agents/skills/&lt;name&gt;/SKILL.md</code>、
                  <code className="font-mono text-foreground">.agents/plugins/&lt;name&gt;/</code>、
                  <code className="font-mono text-foreground">.agents/commands/*.md</code> 或{" "}
                  <code className="font-mono text-foreground">.agents/rules/*.md</code>。
                </p>
              ) : (
                <div className="space-y-3">
                  {project && project.plugins.length > 0 && (
                    <div className="rounded-md border border-border/50">
                      <div className="flex items-center justify-between border-b border-border/50 px-2.5 py-1.5 text-[11px] font-medium text-muted-foreground">
                        <span className="flex items-center gap-1.5">
                          <Blocks className="w-3.5 h-3.5" /> 项目插件
                        </span>
                        <span>
                          {project.plugins.filter((p) => p.enabled).length}/{project.plugins.length} 已启用
                        </span>
                      </div>
                      <ul className="divide-y divide-border/40">
                        {project.plugins.map((pl) => (
                          <li key={pl.name} className="flex items-start justify-between gap-3 px-2.5 py-2 min-w-0">
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                                <span className="truncate">{pl.title}</span>
                                {pl.version && (
                                  <span className="font-mono text-[10px] text-muted-foreground shrink-0">v{pl.version}</span>
                                )}
                              </div>
                              {pl.description && (
                                <div className="text-[11px] text-muted-foreground break-words">{pl.description}</div>
                              )}
                              <div className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-[10px] text-muted-foreground/80">
                                <span>{pl.source}</span>
                                {pl.mcpCount > 0 && <span>MCP {pl.mcpCount}</span>}
                                {pl.skillCount > 0 && <span>技能 {pl.skillCount}</span>}
                                {pl.commandCount > 0 && <span>命令 {pl.commandCount}</span>}
                                {pl.ruleCount > 0 && <span>规则 {pl.ruleCount}</span>}
                              </div>
                            </div>
                            <Switch
                              checked={pl.enabled}
                              disabled={pending === `project:plugin:${pl.name}`}
                              onCheckedChange={(checked) => void handleProjectToggle("plugin", pl.name, checked)}
                              ariaLabel={`项目插件 ${pl.title} 开关`}
                              className="shrink-0"
                            />
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {project && project.mcpServers.length > 0 && (
                    <div className="rounded-md border border-border/50">
                      <div className="flex items-center justify-between border-b border-border/50 px-2.5 py-1.5 text-[11px] font-medium text-muted-foreground">
                        <span className="flex items-center gap-1.5">
                          <Plug className="w-3.5 h-3.5" /> 项目 MCP 服务
                        </span>
                        <div className="flex items-center gap-2">
                          <span>
                            {project.mcpServers.filter((s) => s.active).length}/{project.mcpServers.length} 已激活
                          </span>
                          {project.mcpTrusted && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={pending === "project:trust"}
                              onClick={() => void handleProjectTrust(false)}
                              className="h-5 px-1.5 text-[10px] text-muted-foreground hover:text-destructive"
                            >
                              撤销信任
                            </Button>
                          )}
                        </div>
                      </div>
                      <ul className="divide-y divide-border/40">
                        {project.mcpServers.map((srv) => (
                          <li key={srv.name} className="flex items-start justify-between gap-3 px-2.5 py-2 min-w-0">
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono text-xs font-medium text-foreground">{srv.name}</span>
                                <span className="rounded border border-border px-1 py-px font-mono text-[10px] uppercase text-muted-foreground">
                                  {srv.transport}
                                </span>
                                {srv.pluginName && (
                                  <span className="rounded border border-border px-1 py-px text-[10px] text-muted-foreground">
                                    插件: {srv.pluginName}
                                  </span>
                                )}
                                <span className={srv.active ? "text-[10px] text-success" : "text-[10px] text-muted-foreground"}>
                                  {srv.active ? "● 将原生注入" : project.mcpTrusted ? "○ 已禁用" : "○ 待信任"}
                                </span>
                              </div>
                              <div className="truncate font-mono text-[11px] text-muted-foreground" title={srv.url ?? [srv.command, ...srv.args].filter(Boolean).join(" ")}>
                                {srv.url ? srv.url : [srv.command, ...srv.args].filter(Boolean).join(" ")}
                              </div>
                              <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-muted-foreground/80">
                                <span>{srv.source}</span>
                                {srv.envKeys.length > 0 && <span>env: {srv.envKeys.join(", ")}</span>}
                                {srv.headerKeys.length > 0 && <span>headers: {srv.headerKeys.join(", ")}</span>}
                              </div>
                            </div>
                            <Switch
                              checked={srv.enabled}
                              disabled={pending === `project:server:${srv.name}`}
                              onCheckedChange={(checked) => void handleProjectToggle("server", srv.name, checked)}
                              ariaLabel={`项目 MCP ${srv.name} 开关`}
                              className="shrink-0"
                            />
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {project && project.skills.length > 0 && (
                    <div className="rounded-md border border-border/50">
                      <div className="flex items-center justify-between border-b border-border/50 px-2.5 py-1.5 text-[11px] font-medium text-muted-foreground">
                        <span className="flex items-center gap-1.5">
                          <Wrench className="w-3.5 h-3.5" /> 项目技能
                        </span>
                        <span>
                          {project.skills.filter((s) => s.enabled).length}/{project.skills.length} 已启用
                        </span>
                      </div>
                      <ul className="divide-y divide-border/40">
                        {project.skills.map((sk) => (
                          <li key={sk.name} className="flex items-start justify-between gap-3 px-2.5 py-2 min-w-0">
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="text-xs font-medium text-foreground break-words">{sk.title || sk.name}</div>
                              {sk.description && (
                                <div className="text-[11px] text-muted-foreground line-clamp-2 break-words">{sk.description}</div>
                              )}
                              <div className="truncate font-mono text-[10px] text-muted-foreground/80" title={`${sk.name} · ${sk.source}`}>
                                {sk.name} · {sk.source}
                              </div>
                            </div>
                            <Switch
                              checked={sk.enabled}
                              disabled={pending === `project:skill:${sk.name}`}
                              onCheckedChange={(checked) => void handleProjectToggle("skill", sk.name, checked)}
                              ariaLabel={`项目技能 ${sk.title || sk.name} 开关`}
                              className="shrink-0"
                            />
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {project && (project.commands.length > 0 || project.rules.length > 0) && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      {project.commands.length > 0 && (
                        <div className="min-w-0 rounded-md border border-border/50 px-2.5 py-2 space-y-1">
                          <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                            <TerminalSquare className="w-3.5 h-3.5 shrink-0" /> 项目斜杠命令（{project.commands.length}）
                          </div>
                          <ul className="space-y-1">
                            {project.commands.map((cmd) => (
                              <li key={cmd.name} className="truncate text-[11px]" title={`${cmd.source}: ${cmd.description}`}>
                                <span className="font-mono text-foreground">/{cmd.name}</span>
                                {cmd.description && (
                                  <span className="ml-1.5 text-muted-foreground">{cmd.description}</span>
                                )}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {project.rules.length > 0 && (
                        <div className="min-w-0 rounded-md border border-border/50 px-2.5 py-2 space-y-1">
                          <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                            <FileCode2 className="w-3.5 h-3.5 shrink-0" /> 项目规则（{project.rules.length}）
                          </div>
                          <ul className="space-y-1">
                            {project.rules.map((r) => (
                              <li key={r.name} className="truncate text-[11px]" title={r.source}>
                                <span className="text-foreground">{r.title}</span>
                                <span className="ml-1.5 font-mono text-[10px] text-muted-foreground">{r.source}</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </section>
        )}

        {diagnostics && (
          <section className="rounded-lg border border-border/60" data-testid="mcp-diagnostics-section">
            <header className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-2 text-xs font-medium">
              <span className="flex items-center gap-2 min-w-0">
                <PlugZap className="w-3.5 h-3.5 text-primary shrink-0" />
                <span>MCP 注入与运行时诊断</span>
              </span>
              <div className="flex items-center gap-2 shrink-0">
                {diagnostics.session.driftDetected && (
                  <span className="rounded-full border border-warning/40 bg-warning/10 px-2 py-0.5 text-[10px] text-warning">
                    配置已变更 · 下轮自动重载
                  </span>
                )}
                {(conversationId != null || Boolean(cwd)) && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={pending === "mcp:reload"}
                    onClick={() => void handleReloadMcp()}
                    className="h-6 px-2 text-[11px] gap-1"
                    title="重连异常或已更新的 MCP 服务并刷新工具列表"
                  >
                    <RefreshCw className={`w-3 h-3 ${pending === "mcp:reload" ? "animate-spin" : ""}`} />
                    <span>{pending === "mcp:reload" ? "重载中…" : "重载 MCP"}</span>
                  </Button>
                )}
                <button
                  type="button"
                  onClick={() => void loadDiagnostics()}
                  title="刷新 MCP 诊断"
                  aria-label="刷新 MCP 诊断"
                  className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>
              </div>
            </header>
            <div className="px-3 py-2.5 space-y-2.5 text-xs">
              <dl className="grid grid-cols-[7rem_1fr] gap-x-4 gap-y-1 text-[11px]">
                <dt className="text-muted-foreground">会话注入</dt>
                <dd className="flex flex-wrap items-center gap-2 font-mono text-foreground">
                  <span>{diagnostics.session.mcpStatus}</span>
                  {diagnostics.session.restoreMethod && (
                    <span className="text-muted-foreground">({diagnostics.session.restoreMethod})</span>
                  )}
                  <span className="text-muted-foreground">
                    全局 {diagnostics.globalConfig.serverCount} · 项目 {diagnostics.projectConfig?.activeCount ?? 0}/{diagnostics.projectConfig?.serverCount ?? 0} · 会话 {diagnostics.session.sessionConfiguredCount}
                  </span>
                </dd>
                {diagnostics.runtimeEnv?.codexHome && (
                  <>
                    <dt className="text-muted-foreground">CODEX_HOME</dt>
                    <dd className="truncate font-mono text-muted-foreground" title={diagnostics.runtimeEnv.codexHome}>
                      {diagnostics.runtimeEnv.codexHome}
                    </dd>
                  </>
                )}
                {diagnostics.runtimeEnv?.resolvedCommand && (
                  <>
                    <dt className="text-muted-foreground">可执行文件</dt>
                    <dd className="truncate font-mono text-muted-foreground" title={diagnostics.runtimeEnv.resolvedCommand}>
                      {diagnostics.runtimeEnv.resolvedCommand}
                    </dd>
                  </>
                )}
              </dl>

              {diagnostics.warnings.length > 0 && (
                <div className="rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 space-y-1 text-[11px] text-foreground">
                  {diagnostics.warnings.map((w, idx) => (
                    <div key={idx} className="flex items-start gap-1.5">
                      <TriangleAlert className="w-3.5 h-3.5 mt-px shrink-0 text-warning" />
                      <span>{w}</span>
                    </div>
                  ))}
                </div>
              )}

              {diagnostics.servers.length === 0 ? (
                <p className="text-[11px] text-muted-foreground">当前未检测到已配置或已注入的 MCP 服务。</p>
              ) : (
                <ul className="divide-y divide-border/40 rounded-md border border-border/50">
                  {diagnostics.servers.map((srv) => (
                    <li key={srv.name} className="px-2.5 py-2 space-y-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                          <span className="font-mono text-xs font-medium text-foreground">{srv.name}</span>
                          <span className="rounded border border-border px-1 py-px text-[10px] text-muted-foreground">
                            {DIAGNOSTIC_SOURCE_LABEL[srv.source] ?? srv.source}
                          </span>
                          {srv.transport !== "unknown" && (
                            <span className="rounded border border-border px-1 py-px font-mono text-[10px] uppercase text-muted-foreground">
                              {srv.transport}
                            </span>
                          )}
                        </div>
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[10px] ${diagnosticBadgeClass(srv.state)}`}
                        >
                          {srv.stateLabel}
                        </span>
                      </div>
                      {srv.tools.length > 0 && (
                        <div className="font-mono text-[10px] text-muted-foreground break-all">
                          已发现工具 ({srv.tools.length}): {srv.tools.join(", ")}
                        </div>
                      )}
                      {(srv.toolsError || srv.reason) && (
                        <div className="text-[11px] text-muted-foreground break-words">
                          {srv.toolsError || srv.reason}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>
        )}

        <section className="rounded-lg border border-border/60">
          <header className="flex items-center gap-2 border-b border-border/60 px-3 py-2 text-xs font-medium">
            <Plug className="w-3.5 h-3.5 text-muted-foreground" /> 内置 MCP 服务与健康监控
          </header>
          <dl className="grid grid-cols-[7rem_1fr] gap-x-4 gap-y-1.5 px-3 py-2.5 text-xs">
            <dt className="text-muted-foreground">内置服务</dt>
            <dd className="font-mono break-all">
              {serverInfo ? (
                <>
                  <span className="text-foreground">{serverInfo.name}</span>
                  <span className="text-muted-foreground"> · 端口 {serverInfo.port} · </span>
                  <span className="text-muted-foreground break-all">{serverInfo.url}</span>
                </>
              ) : (
                <span className="text-muted-foreground">未启动</span>
              )}
            </dd>
            <dt className="text-muted-foreground">健康状态</dt>
            <dd className="flex flex-wrap items-center gap-3 text-muted-foreground">
              <span className={mcpHealth.hasDiscoveredClient ? "text-success" : "text-muted-foreground"}>
                {mcpHealth.hasDiscoveredClient ? "● 已发现客户端" : "○ 等待发现"}
              </span>
              <span className="font-mono">活跃请求 {mcpHealth.activeRequests}</span>
              <span className="font-mono">请求 {mcpHealth.requests} · 失败 {mcpHealth.failures}</span>
              <span className="font-mono">tools/list {mcpHealth.discoveries} 次</span>
              {mcpHealth.disconnects > 0 && (
                <span className="font-mono text-warning">断连 {mcpHealth.disconnects} 次</span>
              )}
            </dd>
            <dt className="text-muted-foreground">Agent 能力</dt>
            <dd className="flex flex-wrap items-center gap-2">
              <span className={httpSupported ? "text-foreground" : "text-muted-foreground"}>
                HTTP {httpSupported ? "✓" : "✗"}
              </span>
              <span className={stdioSupported ? "text-foreground" : "text-muted-foreground"}>
                stdio {stdioSupported ? "✓" : "✗"}
              </span>
              {!httpSupported && !stdioSupported && (
                <span className="text-muted-foreground">（该 Agent 未声明 MCP 能力，工具可能不会被挂载）</span>
              )}
            </dd>
            <dt className="text-muted-foreground">协议</dt>
            <dd className="flex flex-wrap items-center gap-2 font-mono">
              <span className="text-foreground">{serverInfo?.protocolVersion ?? "—"}</span>
              <span className="text-muted-foreground">stateless</span>
              {legacyProtocolCount > 0 && (
                <span className="text-muted-foreground">
                  兼容 {legacyProtocolCount} 个旧版本
                </span>
              )}
            </dd>
          </dl>
        </section>

        <section className="rounded-lg border border-border/60">
          <header className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-2 text-xs font-medium">
            <span className="flex items-center gap-2">
              <Plug className="w-3.5 h-3.5 text-muted-foreground" /> 工具
            </span>
            <span className="text-muted-foreground">
              {tools.filter((tool) => tool.enabled).length}/{tools.length} 已启用
            </span>
          </header>
          <ul className="divide-y divide-border/40">
            {tools.map((tool) => (
              <li key={tool.name} className="flex items-start justify-between gap-4 px-3 py-2">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-foreground">{tool.title}</div>
                  <div className="text-[11px] text-muted-foreground">{tool.summary}</div>
                  <div className="truncate text-[11px] font-mono text-muted-foreground/80" title={tool.name}>
                    {tool.name}
                  </div>
                </div>
                <Switch
                  checked={tool.enabled}
                  disabled={pending === `tools:${tool.name}`}
                  onCheckedChange={(checked) => void toggle("tools", tool.name, checked)}
                  ariaLabel={`${tool.title} 开关`}
                />
              </li>
            ))}
          </ul>
        </section>

        <section className="rounded-lg border border-border/60">
          <header className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-2 text-xs font-medium">
            <span className="flex items-center gap-2">
              <Wrench className="w-3.5 h-3.5 text-muted-foreground" /> 技能
            </span>
            <span className="text-muted-foreground">
              {skills.filter((skill) => skill.enabled).length}/{skills.length} 已启用
            </span>
          </header>
          {skills.length === 0 ? (
            <p className="px-3 py-4 text-xs text-muted-foreground">没有找到内置技能。</p>
          ) : (
            <ul className="divide-y divide-border/40">
              {skills.map((skill) => (
                <li key={skill.name} className="flex items-start justify-between gap-4 px-3 py-2">
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-foreground">{skill.title || skill.name}</div>
                    <div className="text-[11px] text-muted-foreground">{skill.description}</div>
                    <div className="truncate text-[11px] font-mono text-muted-foreground/80" title={skill.name}>
                      {skill.name}
                    </div>
                  </div>
                  <Switch
                    checked={skill.enabled}
                    disabled={pending === `skills:${skill.name}`}
                    onCheckedChange={(checked) => void toggle("skills", skill.name, checked)}
                    ariaLabel={`${skill.title || skill.name} 开关`}
                  />
                </li>
              ))}
            </ul>
          )}
        </section>

        <p className="text-[11px] text-muted-foreground">
          内置工具开关经 Chord 同步到所有窗口；项目级 MCP 在信任后会自动原生注入各 ACP 智能体会话。
        </p>
        </div>
        <DialogFooter className="m-0 shrink-0 rounded-b-xl border-t border-border/60 bg-muted/30 px-5 py-3">
          <Button size="sm" variant="outline" onClick={onClose}>完成</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
