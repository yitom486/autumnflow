import React, { useEffect, useState } from "react";
import { Plug, PlugZap, TriangleAlert, Wrench } from "lucide-react";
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
import { getMcpInfo, type McpServerInfoView } from "@/lib/universal-api";

export interface CapabilityPanelProps {
  isOpen: boolean;
  onClose: () => void;
  agentId: string;
}

/**
 * MCP 工具与技能面板（直连 Chord StudioCatalog，零轮询、多窗口即时同步）。
 * 关闭时不挂载 Chord 订阅，避免多余 hold。
 */
export const CapabilityPanel: React.FC<CapabilityPanelProps> = ({ isOpen, onClose, agentId }) => {
  if (!isOpen) return null;
  return <CapabilityPanelDialog onClose={onClose} agentId={agentId} />;
};

const CapabilityPanelDialog: React.FC<{ onClose: () => void; agentId: string }> = ({
  onClose,
  agentId,
}) => {
  const {
    agents,
    capabilities,
    toolDescriptors,
    skillDescriptors,
    mcpHealth,
    setCapability,
  } = useStudioCatalog();

  const [serverInfo, setServerInfo] = useState<McpServerInfoView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);

  useEffect(() => {
    void getMcpInfo().then(setServerInfo).catch(() => {});
  }, []);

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

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-w-[min(880px,calc(100vw-32px))] max-h-[88vh] overflow-y-auto border-border bg-card p-5">
        <DialogHeader className="text-left">
          <DialogTitle className="flex items-center gap-2 text-base">
            <PlugZap className="w-5 h-5 text-primary" /> MCP 与技能
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            智能体当前能调用的内置 MCP 工具、可读取的技能与连接健康度（SQLite Durable 持久化）。
          </DialogDescription>
        </DialogHeader>

        {error && (
          <div role="alert" className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            <TriangleAlert className="w-3.5 h-3.5 mt-px shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <section className="rounded-lg border border-border/60">
          <header className="flex items-center gap-2 border-b border-border/60 px-3 py-2 text-xs font-medium">
            <Plug className="w-3.5 h-3.5 text-muted-foreground" /> MCP 服务与健康监控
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
          工具开关经 Chord 同步到所有窗口，并在下一次 MCP 请求中生效；被关闭的工具会从 tools/list 中移除。
        </p>
        <DialogFooter>
          <Button size="sm" variant="outline" onClick={onClose}>完成</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
