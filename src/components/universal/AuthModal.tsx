import React, { useEffect, useState } from "react";
import { X, ShieldCheck, LogOut, RefreshCw, HardDriveDownload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import type { AgentSummary, PendingElicitation } from "@/lib/universal-api";
import { authenticateAgent, refreshAgentLogin } from "@/lib/universal-api";
import { resolveAccountProvider } from "../../../shared/agent-accounts";
import { AcpAuthTerminal } from "./AcpAuthTerminal";
import { AccountManagerSection } from "./AccountManagerSection";
import { ElicitationCard, type ElicitationCardProps } from "./ElicitationCard";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

type JsonRecord = Record<string, unknown>;
function asRecord(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : undefined;
}

export interface UniversalAuthModalProps {
  isOpen: boolean;
  onClose: () => void;
  agent: AgentSummary | undefined;
  onAuthenticated: () => void;
  onLogout: () => void;
  /** Local-auth probe result from App. */
  authOk?: boolean | null;
  pendingElicitations?: PendingElicitation[];
  respondingId?: string | null;
  onElicitationRespond?: ElicitationCardProps["onRespond"];
}

export const UniversalAuthModal: React.FC<UniversalAuthModalProps> = ({
  isOpen,
  onClose,
  agent,
  onAuthenticated,
  onLogout,
  authOk,
  pendingElicitations = [],
  respondingId = null,
  onElicitationRespond,
}) => {
  const [methodId, setMethodId] = useState("");
  const [terminal, setTerminal] = useState<{ ptyId: string; cwd: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => { if (!isOpen) setTerminal(null); }, [isOpen]);

  if (!isOpen) return null;
  const methods = agent?.status?.authMethods || [];
  const activeMethod = methodId || methods[0]?.id || "";
  const nativeCodex = agent?.runtimeId === "codex-native";
  const canRefreshLocalLogin = agent?.id === "codex" || /codex-acp/i.test(agent?.command || "");
  const accountProvider = resolveAccountProvider(agent?.id, agent?.runtimeId, agent?.command);

  const refreshLocalLogin = async () => {
    if (!agent) return;
    setRefreshing(true);
    setMsg(null);
    try {
      const { refreshed } = await refreshAgentLogin(agent.id);
      const what = [refreshed.auth && "登录态", refreshed.config && "配置"].filter(Boolean).join("与");
      setMsg(nativeCodex ? "已重新连接本机 Codex。" : what ? `已从本机同步${what}并重连。` : "本机登录态已是最新，已重连。");
      onAuthenticated();
    } catch (e: unknown) {
      setMsg("同步本机登录态失败: " + errorMessage(e));
    } finally {
      setRefreshing(false);
    }
  };

  const runAuth = async () => {
    if (!agent || !activeMethod) {
      setMsg("该 Agent 未广播 authMethods，无需认证或暂不支持。");
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const result = await authenticateAgent(agent.id, activeMethod);
      if (result?.terminal) { setTerminal(result.terminal); return; }
      setMsg("认证成功，可以开始会话。");
      onAuthenticated();
    } catch (e: unknown) {
      setMsg("认证失败: " + errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-background/80">
      <div role="dialog" aria-modal="true" aria-label="智能体认证" className="w-full max-w-xl max-h-[90vh] overflow-y-auto rounded-2xl border border-border bg-card p-6 text-foreground space-y-4">
        <div className="flex items-center justify-between border-b border-border pb-3">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-5 h-5 text-success" />
            <div>
              <h2 className="font-bold">账号与认证 · {agent?.title || agent?.id}</h2>
              <p className="text-xs text-muted-foreground font-mono">{agent?.command} {(agent?.args || []).join(" ")}</p>
            </div>
          </div>
          <button onClick={onClose} className="p-1 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted">
            <X className="w-5 h-5" />
          </button>
        </div>

        {accountProvider && agent && (
          <AccountManagerSection
            agentId={agent.id}
            onAuthenticated={onAuthenticated}
            onStartTerminal={(term) => {
              setMsg(null);
              setTerminal(term);
            }}
          />
        )}

        {authOk === true && (
          <div className="p-3 rounded-xl bg-success/10 border border-success/30 text-xs text-success">
            当前认证已通过，可以创建会话。
          </div>
        )}
        {agent?.authHint && (
          <div className="p-3 rounded-xl bg-background border border-border text-xs text-muted-foreground">
            壳原则 · {agent.authHint}
          </div>
        )}
        {authOk === false && (
          <div className="p-3 rounded-xl bg-warning/30 border border-warning/30 text-xs text-warning">
            当前运行时需要认证。请按下方提示完成配置，再重新连接。
          </div>
        )}
        {canRefreshLocalLogin && (
          <div className="p-3 rounded-xl border border-border bg-background text-xs space-y-2">
            <p className="text-muted-foreground">
              {nativeCodex
                ? "原生 Codex 使用本机的登录和会话。终端登录完成后，点击重新连接。"
                : "此 Codex 桥使用应用自己的登录副本。本机登录更新后，可以在这里同步并重连。"}
            </p>
            <Button size="sm" variant="outline" onClick={refreshLocalLogin} disabled={refreshing || busy} className="text-xs gap-1.5">
              <HardDriveDownload className="w-3.5 h-3.5" /> {refreshing ? "正在连接…" : nativeCodex ? "重新连接 Codex" : "同步本机登录态并重连"}
            </Button>
          </div>
        )}

        {methods.length === 0 ? (
          !agent?.authHint && <p className="text-xs text-muted-foreground">此运行时由自身管理凭据。请按其官方文档完成认证。</p>
        ) : (
          <div className="space-y-2">
            {methods.map((m) => (
              <label key={m.id} className={`flex gap-2 p-2.5 rounded-xl border cursor-pointer text-xs ${activeMethod === m.id ? "border-primary bg-muted/40" : "border-border"}`}>
                <input type="radio" name="authm" checked={activeMethod === m.id} onChange={() => setMethodId(m.id)} />
                <div>
                  <div className="font-semibold text-foreground">{m.name || m.id} <span className="font-mono text-muted-foreground">{m.id}</span></div>
                  {m.description && <div className="text-muted-foreground">{m.description}</div>}
                  {"type" in m && <Badge variant="outline" className="mt-1 text-[10px] font-mono">{m.type === "terminal" ? "终端登录" : m.type}</Badge>}
                </div>
              </label>
            ))}
          </div>
        )}

        {terminal && agent && <AcpAuthTerminal key={terminal.ptyId} agentId={agent.id} {...terminal}
          onComplete={() => { setTerminal(null); setMsg("认证完成，已重新连接智能体。"); onAuthenticated(); }}
          onError={message => { setTerminal(null); setMsg(message); }} />}
        {onElicitationRespond && pendingElicitations.filter(item => item.agentId === agent?.id).map(item => <ElicitationCard key={item.elicitationId} e={item} onRespond={onElicitationRespond} busy={respondingId === item.elicitationId} />)}

        {msg && <div className="text-xs p-2.5 rounded-xl bg-background border border-border text-muted-foreground">{msg}</div>}

        <div className="flex justify-between pt-2 border-t border-border">
          <Button size="sm" variant="outline" onClick={onLogout} disabled={!Boolean(asRecord(asRecord(agent?.status.agentCapabilities)?.auth)?.logout) || busy || !!terminal} className="text-xs gap-1.5">
            <LogOut className="w-3.5 h-3.5" /> logout
          </Button>
          <div className="flex gap-2">
            <Button size="sm" variant="secondary" onClick={onClose} className="text-xs">关闭</Button>
            <Button size="sm" variant="default" onClick={runAuth} disabled={busy || !!terminal || !activeMethod} className="text-xs gap-1.5">
              <RefreshCw className={`w-3.5 h-3.5 ${busy ? "animate-spin" : ""}`} /> {busy ? "认证中..." : "authenticate"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
};
