import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  ExternalLink,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Smartphone,
  Terminal,
  Trash2,
  UserCheck,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import {
  SIGN_IN_SETTLED_PHASES,
  type AccountProviderId,
  type AgentAccountsSnapshot,
  type HostSignInFlowView,
  type SignInMode,
} from "../../../shared/agent-accounts";
import {
  cancelAgentSignIn,
  createAgentAccount,
  deleteAgentAccount,
  fetchAgentAccounts,
  saveCurrentAgentAccount,
  selectAgentAccount,
  startAgentSignIn,
  submitAgentSignInCode,
} from "@/lib/universal-api";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function phaseBadge(flow: HostSignInFlowView): {
  label: string;
  variant: "default" | "secondary" | "outline" | "success" | "warning" | "destructive";
} {
  switch (flow.phase) {
    case "starting":
      return { label: "正在启动", variant: "secondary" };
    case "waiting":
      return { label: "等待浏览器授权", variant: "warning" };
    case "verifying":
      return { label: "验证并重连中", variant: "default" };
    case "signedIn":
      return { label: "登录成功", variant: "success" };
    case "cancelled":
      return { label: "已取消", variant: "outline" };
    case "expired":
      return { label: "已超时", variant: "warning" };
    case "failed":
      return { label: "登录失败", variant: "destructive" };
  }
}

function providerLabel(provider: AccountProviderId): string {
  switch (provider) {
    case "antigravity":
      return "Antigravity (Google OAuth)";
    case "codex":
      return "Codex / ChatGPT (独立 CODEX_HOME)";
    case "opencode":
      return "OpenCode (独立 XDG_DATA_HOME)";
  }
}

export interface AccountManagerSectionProps {
  agentId: string;
  onAuthenticated: () => void;
  onStartTerminal: (terminal: { ptyId: string; cwd: string }) => void;
}

export const AccountManagerSection: React.FC<AccountManagerSectionProps> = ({
  agentId,
  onAuthenticated,
  onStartTerminal,
}) => {
  const [snapshot, setSnapshot] = useState<AgentAccountsSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [pastedCode, setPastedCode] = useState("");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: "info" | "error" | "success"; text: string } | null>(null);
  const lastNotifiedFlowRef = useRef<string | null>(null);

  const loadSnapshot = useCallback(async () => {
    try {
      const next = await fetchAgentAccounts(agentId);
      setSnapshot(next);
      if (
        next.flow?.phase === "signedIn" &&
        lastNotifiedFlowRef.current !== next.flow.flowId
      ) {
        lastNotifiedFlowRef.current = next.flow.flowId;
        setPastedCode("");
        setNotice({ tone: "success", text: next.flow.hint || "登录成功，已自动切换账号并重连。" });
        onAuthenticated();
      }
    } catch (err) {
      setNotice({ tone: "error", text: `读取账号列表失败：${errorMessage(err)}` });
    } finally {
      setLoading(false);
    }
  }, [agentId, onAuthenticated]);

  useEffect(() => {
    setLoading(true);
    setNotice(null);
    setPastedCode("");
    void loadSnapshot();
  }, [loadSnapshot]);

  const activeFlow = snapshot?.flow ?? null;
  const flowRunning = Boolean(activeFlow && !SIGN_IN_SETTLED_PHASES.has(activeFlow.phase));

  useEffect(() => {
    if (!flowRunning) return;
    const timer = window.setInterval(() => {
      void loadSnapshot();
    }, 1200);
    return () => window.clearInterval(timer);
  }, [flowRunning, loadSnapshot]);

  const copyText = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1500);
  };

  const handleSelect = async (accountId: string) => {
    setBusyAction(`select:${accountId}`);
    setNotice(null);
    try {
      const next = await selectAgentAccount(agentId, accountId);
      setSnapshot(next);
      setNotice({ tone: "success", text: "已切换账号并重新连接智能体。" });
      onAuthenticated();
    } catch (err) {
      setNotice({ tone: "error", text: `切换账号失败：${errorMessage(err)}` });
    } finally {
      setBusyAction(null);
    }
  };

  const handleStartSignIn = async (opts: { mode?: SignInMode; accountId?: string; label?: string }) => {
    setBusyAction(`signin:${opts.mode ?? "default"}:${opts.accountId ?? "new"}`);
    setNotice(null);
    setPastedCode("");
    try {
      const res = await startAgentSignIn(agentId, opts);
      setSnapshot(res.snapshot);
      if (res.terminal) {
        onStartTerminal(res.terminal);
      }
    } catch (err) {
      setNotice({ tone: "error", text: `发起登录失败：${errorMessage(err)}` });
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateProfile = async () => {
    setBusyAction("create");
    setNotice(null);
    try {
      const next = await createAgentAccount(agentId);
      setSnapshot(next);
      setNotice({ tone: "info", text: "已新建隔离账号目录，点击该账号右侧「登录」即可完成认证。" });
    } catch (err) {
      setNotice({ tone: "error", text: `新建账号失败：${errorMessage(err)}` });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveCurrent = async () => {
    setBusyAction("save-current");
    setNotice(null);
    try {
      const next = await saveCurrentAgentAccount(agentId);
      setSnapshot(next);
      setNotice({ tone: "success", text: "已将当前 Antigravity 登录凭据保存到账号列表。" });
    } catch (err) {
      setNotice({ tone: "error", text: errorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDelete = async (accountId: string) => {
    setBusyAction(`delete:${accountId}`);
    setNotice(null);
    try {
      const next = await deleteAgentAccount(agentId, accountId);
      setSnapshot(next);
      setNotice({ tone: "info", text: "已删除托管账号。" });
      onAuthenticated();
    } catch (err) {
      setNotice({ tone: "error", text: `删除失败：${errorMessage(err)}` });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSubmitCode = async () => {
    if (!activeFlow || !pastedCode.trim()) return;
    setBusyAction("submit-code");
    setNotice(null);
    try {
      const next = await submitAgentSignInCode(agentId, activeFlow.flowId, pastedCode.trim());
      setSnapshot(next);
      setPastedCode("");
    } catch (err) {
      setNotice({ tone: "error", text: errorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancelFlow = async () => {
    if (!activeFlow) return;
    setBusyAction("cancel");
    try {
      const next = await cancelAgentSignIn(agentId, activeFlow.flowId);
      setSnapshot(next);
    } catch (err) {
      setNotice({ tone: "error", text: errorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  };

  if (loading && !snapshot) {
    return (
      <div className="flex items-center gap-2 rounded-xl border border-border bg-background/60 p-3 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" />
        <span>正在读取账号与登录状态…</span>
      </div>
    );
  }

  if (!snapshot) return null;

  const badge = activeFlow ? phaseBadge(activeFlow) : null;

  return (
    <section className="space-y-3 rounded-xl border border-border bg-background/60 p-3.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <UserCheck className="size-3.5 text-primary shrink-0" />
          <span className="font-semibold text-foreground truncate">
            账号与换号 · {providerLabel(snapshot.provider)}
          </span>
        </div>
        <button
          type="button"
          onClick={() => void loadSnapshot()}
          disabled={Boolean(busyAction)}
          title="刷新账号状态"
          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground transition-colors cursor-pointer"
        >
          <RefreshCw className={`size-3 ${busyAction ? "animate-spin" : ""}`} />
        </button>
      </div>

      {/* Saved & System Accounts List */}
      <div className="space-y-1.5">
        {snapshot.accounts.map((acc) => {
          const isSwitching = busyAction === `select:${acc.id}`;
          return (
            <div
              key={acc.id}
              data-account-id={acc.id}
              className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-2 transition-colors ${
                acc.active
                  ? "border-primary/50 bg-primary/5"
                  : "border-border/70 bg-card/60 hover:bg-muted/40"
              }`}
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex items-center gap-1.5">
                  <span
                    className={`size-1.5 shrink-0 rounded-full ${
                      acc.signedIn ? "bg-success" : "bg-muted-foreground/40"
                    }`}
                    title={acc.signedIn ? "已检测到登录凭据" : "未检测到凭据"}
                  />
                  <span className="truncate font-medium text-foreground">{acc.label}</span>
                  {acc.isSystemDefault && (
                    <Badge variant="outline" className="h-4 px-1 text-[10px]">
                      默认
                    </Badge>
                  )}
                  {acc.active && (
                    <Badge variant="default" className="h-4 px-1 text-[10px]">
                      当前
                    </Badge>
                  )}
                </div>
                {acc.subtitle && (
                  <p className="truncate text-[11px] text-muted-foreground pl-3">{acc.subtitle}</p>
                )}
              </div>

              <div className="flex items-center gap-1 shrink-0">
                {!acc.active && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={Boolean(busyAction) || flowRunning}
                    onClick={() => void handleSelect(acc.id)}
                    className="h-6 px-2 text-[11px]"
                  >
                    {isSwitching ? "切换中…" : "切换"}
                  </Button>
                )}
                {snapshot.provider === "codex" && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={Boolean(busyAction) || flowRunning}
                    onClick={() => void handleStartSignIn({ mode: "browser", accountId: acc.id })}
                    className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                    title="重新登录此账号"
                  >
                    重登
                  </Button>
                )}
                {snapshot.provider === "opencode" && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={Boolean(busyAction) || flowRunning}
                    onClick={() => void handleStartSignIn({ mode: "terminal", accountId: acc.id })}
                    className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                    title="在内置终端中登录或更新 Provider 凭据"
                  >
                    <Terminal className="size-3 mr-1" />
                    登录
                  </Button>
                )}
                {!acc.isSystemDefault && (
                  <button
                    type="button"
                    disabled={Boolean(busyAction) || flowRunning}
                    onClick={() => void handleDelete(acc.id)}
                    title="删除此托管账号"
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-colors cursor-pointer disabled:opacity-40"
                  >
                    <Trash2 className="size-3" />
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Primary Sign-In / Add Account Actions */}
      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
        {snapshot.provider === "antigravity" && (
          <>
            <Button
              size="sm"
              variant="default"
              disabled={Boolean(busyAction) || flowRunning}
              onClick={() => void handleStartSignIn({ mode: "oauth-callback" })}
              className="h-7 px-2.5 text-xs gap-1.5"
            >
              <KeyRound className="size-3.5" />
              Google 登录 / 换号
            </Button>
            {snapshot.canSaveCurrentSnapshot && (
              <Button
                size="sm"
                variant="outline"
                disabled={Boolean(busyAction) || flowRunning}
                onClick={() => void handleSaveCurrent()}
                className="h-7 px-2.5 text-xs gap-1.5"
                title="把当前本机已登录的 Google 凭据保存成快照，方便以后一键切回"
              >
                <Save className="size-3.5" />
                保存当前登录为账号
              </Button>
            )}
          </>
        )}

        {snapshot.provider === "codex" && (
          <>
            <Button
              size="sm"
              variant="default"
              disabled={Boolean(busyAction) || flowRunning}
              onClick={() => void handleStartSignIn({ mode: "browser" })}
              className="h-7 px-2.5 text-xs gap-1.5"
            >
              <Plus className="size-3.5" />
              添加 ChatGPT 账号（浏览器）
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={Boolean(busyAction) || flowRunning}
              onClick={() => void handleStartSignIn({ mode: "device-code" })}
              className="h-7 px-2.5 text-xs gap-1.5"
              title="生成一次性设备码，适合远程 SSH / WSL / 无浏览器环境"
            >
              <Smartphone className="size-3.5" />
              设备码登录
            </Button>
          </>
        )}

        {snapshot.provider === "opencode" && (
          <>
            <Button
              size="sm"
              variant="default"
              disabled={Boolean(busyAction) || flowRunning}
              onClick={() =>
                void handleStartSignIn({ mode: "terminal", accountId: snapshot.activeAccountId })
              }
              className="h-7 px-2.5 text-xs gap-1.5"
            >
              <Terminal className="size-3.5" />
              终端登录当前账号
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={Boolean(busyAction) || flowRunning}
              onClick={() => void handleCreateProfile()}
              className="h-7 px-2.5 text-xs gap-1.5"
            >
              <Plus className="size-3.5" />
              新建隔离账号
            </Button>
          </>
        )}
      </div>

      {/* Active / Recent Structured Sign-In Flow Card */}
      {activeFlow && badge && (
        <div
          data-testid="host-sign-in-flow"
          className="space-y-2.5 rounded-lg border border-border bg-card p-3"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {flowRunning && <Loader2 className="size-3.5 animate-spin text-primary" />}
              <Badge variant={badge.variant} className="text-[10px]">
                {badge.label}
              </Badge>
              <span className="text-[11px] text-muted-foreground">
                {activeFlow.mode === "oauth-callback"
                  ? "Google OAuth 回调登录"
                  : activeFlow.mode === "device-code"
                    ? "OpenAI 设备码登录"
                    : "浏览器 OAuth 登录"}
              </span>
            </div>
            {flowRunning && (
              <button
                type="button"
                onClick={() => void handleCancelFlow()}
                className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-destructive transition-colors cursor-pointer"
              >
                <XCircle className="size-3.5" />
                取消
              </button>
            )}
          </div>

          {activeFlow.hint && <p className="text-[11px] text-muted-foreground">{activeFlow.hint}</p>}

          {activeFlow.url && (
            <div className="space-y-1.5 rounded-md border border-border/70 bg-muted/30 p-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-foreground">授权链接</span>
                <div className="flex items-center gap-1">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => window.open(activeFlow.url!, "_blank", "noopener,noreferrer")}
                    className="h-6 px-2 text-[11px] gap-1"
                  >
                    <ExternalLink className="size-3" />
                    打开浏览器
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => copyText("url", activeFlow.url!)}
                    className="h-6 px-2 text-[11px] gap-1"
                  >
                    {copiedKey === "url" ? (
                      <Check className="size-3 text-success" />
                    ) : (
                      <Copy className="size-3" />
                    )}
                    {copiedKey === "url" ? "已复制" : "复制"}
                  </Button>
                </div>
              </div>
              <p className="break-all font-mono text-[10px] text-muted-foreground line-clamp-2">
                {activeFlow.url}
              </p>
            </div>
          )}

          {activeFlow.userCode && (
            <div className="flex items-center justify-between gap-2 rounded-md border border-primary/30 bg-primary/5 px-3 py-2">
              <div>
                <div className="text-[10px] text-muted-foreground">一次性设备码</div>
                <div className="font-mono text-base font-bold tracking-widest text-foreground select-all">
                  {activeFlow.userCode}
                </div>
              </div>
              <Button
                size="sm"
                variant="outline"
                onClick={() => copyText("device-code", activeFlow.userCode!)}
                className="h-7 px-2.5 text-xs gap-1"
              >
                {copiedKey === "device-code" ? (
                  <Check className="size-3.5 text-success" />
                ) : (
                  <Copy className="size-3.5" />
                )}
                {copiedKey === "device-code" ? "已复制" : "复制设备码"}
              </Button>
            </div>
          )}

          {activeFlow.needsCodeInput && activeFlow.phase === "waiting" && (
            <div className="space-y-1.5">
              <label className="block text-[11px] font-medium text-foreground">
                粘贴登录后的回调页面链接或授权码
              </label>
              <div className="flex items-center gap-1.5">
                <Input
                  value={pastedCode}
                  onChange={(e) => setPastedCode(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && pastedCode.trim()) {
                      e.preventDefault();
                      void handleSubmitCode();
                    }
                  }}
                  placeholder="https://antigravity.google/oauth-callback?code=... 或单行授权码"
                  className="h-8 text-xs font-mono"
                />
                <Button
                  size="sm"
                  onClick={() => void handleSubmitCode()}
                  disabled={!pastedCode.trim() || busyAction === "submit-code"}
                  className="h-8 px-3 text-xs shrink-0"
                >
                  {busyAction === "submit-code" ? "提交中…" : "提交验证"}
                </Button>
              </div>
            </div>
          )}

          {activeFlow.error && (
            <p className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
              {activeFlow.error}
            </p>
          )}
        </div>
      )}

      {notice && (
        <div
          className={`rounded-lg border px-2.5 py-2 text-[11px] ${
            notice.tone === "error"
              ? "border-destructive/30 bg-destructive/10 text-destructive"
              : notice.tone === "success"
                ? "border-success/30 bg-success/10 text-success"
                : "border-border bg-card text-muted-foreground"
          }`}
        >
          {notice.text}
        </div>
      )}
    </section>
  );
};
