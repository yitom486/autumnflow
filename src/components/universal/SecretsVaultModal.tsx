import React, { useCallback, useEffect, useState } from "react";
import {
  Check,
  Copy,
  KeyRound,
  Lock,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Wrench,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { useBrowserOcclusion } from "@/hooks/useBrowserOcclusion";
import { cn } from "@/lib/utils";
import {
  fetchSecretsVault,
  fixVaultPrivateKeyPermissions,
  removeVaultPrivateKey,
  removeVaultSecret,
  saveVaultPrivateKey,
  saveVaultSecret,
} from "@/lib/secrets-api";
import {
  formatSecretRef,
  type PrivateKeyAccessLevel,
  type PrivateKeyKind,
  type PrivateKeyProfileSummary,
  type SecretCategory,
  type SecretSummary,
  type VaultScope,
} from "../../../shared/secrets-vault";

export interface SecretsVaultModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentWorkspace?: string | null;
}

type VaultTab = "secrets" | "keys";

const CATEGORY_LABELS: Record<SecretCategory, string> = {
  api_key: "API Key",
  mcp_token: "MCP Token",
  database: "数据库凭据",
  env_var: "环境变量",
  other: "其他",
};

const KEY_KIND_LABELS: Record<PrivateKeyKind, string> = {
  ssh_key: "SSH 私钥",
  gcp_service_account: "GCP 服务账号",
  tls_cert: "TLS 证书/私钥",
  other: "其他凭据文件",
};

export const SecretsVaultModal: React.FC<SecretsVaultModalProps> = ({
  isOpen,
  onClose,
  currentWorkspace,
}) => {
  useBrowserOcclusion(isOpen);

  const [tab, setTab] = useState<VaultTab>("secrets");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [secrets, setSecrets] = useState<SecretSummary[]>([]);
  const [privateKeys, setPrivateKeys] = useState<PrivateKeyProfileSummary[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Add/update secret form
  const [showSecretForm, setShowSecretForm] = useState(false);
  const [secName, setSecName] = useState("");
  const [secLabel, setSecLabel] = useState("");
  const [secCategory, setSecCategory] = useState<SecretCategory>("api_key");
  const [secScope, setSecScope] = useState<VaultScope>("global");
  const [secValue, setSecValue] = useState("");
  const [secDesc, setSecDesc] = useState("");

  // Add/update private key form
  const [showKeyForm, setShowKeyForm] = useState(false);
  const [keyName, setKeyName] = useState("");
  const [keyLabel, setKeyLabel] = useState("");
  const [keyKind, setKeyKind] = useState<PrivateKeyKind>("ssh_key");
  const [keyAccess, setKeyAccess] = useState<PrivateKeyAccessLevel>("readonly");
  const [keyPath, setKeyPath] = useState("");
  const [keyHostAlias, setKeyHostAlias] = useState("");
  const [keyUser, setKeyUser] = useState("");
  const [keyScope, setKeyScope] = useState<VaultScope>("global");
  const [keyNote, setKeyNote] = useState("");

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const snap = await fetchSecretsVault(currentWorkspace);
      setSecrets(snap.secrets);
      setPrivateKeys(snap.privateKeys);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [currentWorkspace]);

  useEffect(() => {
    if (isOpen) {
      void refresh();
    }
  }, [isOpen, refresh]);

  const handleCopyRef = async (id: string, name: string) => {
    const ref = formatSecretRef(name);
    try {
      if (window.autumnflow?.workbench?.copyText) {
        await window.autumnflow.workbench.copyText(ref);
      } else {
        await navigator.clipboard.writeText(ref);
      }
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleSaveSecret = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await saveVaultSecret({
        name: secName,
        label: secLabel || secName,
        category: secCategory,
        value: secValue,
        scope: secScope,
        workspaceCwd: secScope === "workspace" ? currentWorkspace ?? null : null,
        description: secDesc || null,
      });
      setSecName("");
      setSecLabel("");
      setSecValue("");
      setSecDesc("");
      setShowSecretForm(false);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteSecret = async (id: string) => {
    setError(null);
    try {
      await removeVaultSecret(id);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await saveVaultPrivateKey(
        {
          name: keyName,
          label: keyLabel || keyName,
          kind: keyKind,
          accessLevel: keyAccess,
          filePath: keyPath,
          hostAlias: keyHostAlias || null,
          username: keyUser || null,
          scope: keyScope,
          workspaceCwd: keyScope === "workspace" ? currentWorkspace ?? null : null,
          requiresElevationConfirm: keyAccess === "admin",
          note: keyNote || null,
        },
        currentWorkspace,
      );
      setKeyName("");
      setKeyLabel("");
      setKeyPath("");
      setKeyHostAlias("");
      setKeyUser("");
      setKeyNote("");
      setShowKeyForm(false);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteKey = async (id: string) => {
    setError(null);
    try {
      await removeVaultPrivateKey(id);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFixKeyMode = async (id: string) => {
    setError(null);
    try {
      await fixVaultPrivateKeyPermissions(id, currentWorkspace);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl max-h-[82vh] flex flex-col gap-3 p-5 overflow-hidden">
        <DialogHeader className="space-y-1">
          <div className="flex items-center justify-between gap-2 pr-6">
            <DialogTitle className="flex items-center gap-2 text-base">
              <Lock className="size-4 text-primary" />
              密钥与私钥安全中心
            </DialogTitle>
            <Badge variant="outline" className="font-mono text-[10.5px] text-success border-success/40 bg-success/10">
              AES-256-GCM · 自动脱敏
            </Badge>
          </div>
          <DialogDescription className="text-xs">
            密钥以只写加密落盘，在 MCP/环境变量中用{" "}
            <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
              secret://名称
            </code>{" "}
            运行时注入，输出流自动打码；私钥仅登记路径与权限体检，绝不复制或喂给模型。
          </DialogDescription>
        </DialogHeader>

        <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setTab("secrets")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer",
                tab === "secrets"
                  ? "bg-secondary text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <KeyRound className="size-3.5" />
              密钥与 Token
              <span className="font-mono text-[11px] tabular-nums opacity-75">{secrets.length}</span>
            </button>
            <button
              type="button"
              onClick={() => setTab("keys")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer",
                tab === "keys"
                  ? "bg-secondary text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <ShieldCheck className="size-3.5" />
              私钥与主机身份
              <span className="font-mono text-[11px] tabular-nums opacity-75">{privateKeys.length}</span>
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={loading}
              onClick={() => void refresh()}
              className="h-7 px-2 text-xs"
            >
              <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() =>
                tab === "secrets"
                  ? setShowSecretForm((v) => !v)
                  : setShowKeyForm((v) => !v)
              }
              className="h-7 gap-1 px-2.5 text-xs"
            >
              <Plus className="size-3.5" />
              {tab === "secrets" ? "新增密钥" : "登记私钥"}
            </Button>
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            <ShieldAlert className="size-3.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto pr-1">
          {tab === "secrets" ? (
            <>
              {showSecretForm && (
                <form
                  onSubmit={(e) => void handleSaveSecret(e)}
                  className="space-y-2.5 rounded-xl border border-border bg-muted/30 p-3 text-xs"
                >
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">
                        引用标识（英文/数字/下划线）*
                      </label>
                      <Input
                        value={secName}
                        onChange={(e) => setSecName(e.target.value)}
                        placeholder="如 cloudflare_token"
                        className="h-8 font-mono text-xs"
                        required
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">显示名称</label>
                      <Input
                        value={secLabel}
                        onChange={(e) => setSecLabel(e.target.value)}
                        placeholder="如 Cloudflare API 令牌"
                        className="h-8 text-xs"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">分类</label>
                      <select
                        value={secCategory}
                        onChange={(e) => setSecCategory(e.target.value as SecretCategory)}
                        className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground"
                      >
                        {Object.entries(CATEGORY_LABELS).map(([k, v]) => (
                          <option key={k} value={k}>
                            {v}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">作用域</label>
                      <select
                        value={secScope}
                        onChange={(e) => setSecScope(e.target.value as VaultScope)}
                        className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground"
                      >
                        <option value="global">全局可用</option>
                        {currentWorkspace && <option value="workspace">仅当前工作区</option>}
                      </select>
                    </div>
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-muted-foreground">
                      密钥明文（加密后仅保留脱敏预览，绝不回显）*
                    </label>
                    <Input
                      type="password"
                      autoComplete="new-password"
                      value={secValue}
                      onChange={(e) => setSecValue(e.target.value)}
                      placeholder="粘贴 API Key / Token / 连接串"
                      className="h-8 font-mono text-xs"
                      required
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-muted-foreground">备注（可选）</label>
                    <Input
                      value={secDesc}
                      onChange={(e) => setSecDesc(e.target.value)}
                      placeholder="用途说明"
                      className="h-8 text-xs"
                    />
                  </div>
                  <div className="flex justify-end gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setShowSecretForm(false)}
                      className="h-7 text-xs"
                    >
                      取消
                    </Button>
                    <Button type="submit" size="sm" disabled={saving} className="h-7 text-xs">
                      {saving ? "加密保存中…" : "加密保存"}
                    </Button>
                  </div>
                </form>
              )}

              {secrets.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border py-8 text-center text-xs text-muted-foreground">
                  暂未登记加密密钥。新增后可在 MCP `headers` / `env` 中直接使用{" "}
                  <code className="font-mono text-foreground">secret://名称</code>，并自动开启全链路防泄露脱敏。
                </div>
              ) : (
                secrets.map((sec) => (
                  <div
                    key={sec.id}
                    className="flex items-start justify-between gap-3 rounded-xl border border-border bg-card p-3"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-semibold text-foreground">{sec.label}</span>
                        <Badge variant="secondary" className="text-[10px]">
                          {CATEGORY_LABELS[sec.category]}
                        </Badge>
                        <Badge variant="outline" className="text-[10px]">
                          {sec.scope === "workspace" ? "工作区" : "全局"}
                        </Badge>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-muted-foreground">
                        <span className="rounded bg-muted px-1.5 py-0.5 text-foreground">
                          {formatSecretRef(sec.name)}
                        </span>
                        <span className="tabular-nums">{sec.maskedPreview}</span>
                      </div>
                      {sec.description && (
                        <div className="text-[11px] text-muted-foreground">{sec.description}</div>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => void handleCopyRef(sec.id, sec.name)}
                        className="h-7 gap-1 px-2 text-[11px]"
                      >
                        {copiedId === sec.id ? (
                          <>
                            <Check className="size-3 text-success" />
                            已复制
                          </>
                        ) : (
                          <>
                            <Copy className="size-3" />
                            复制引用
                          </>
                        )}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`删除密钥 ${sec.label}`}
                        onClick={() => void handleDeleteSecret(sec.id)}
                        className="h-7 px-2 text-muted-foreground hover:text-destructive"
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                ))
              )}
            </>
          ) : (
            <>
              {showKeyForm && (
                <form
                  onSubmit={(e) => void handleSaveKey(e)}
                  className="space-y-2.5 rounded-xl border border-border bg-muted/30 p-3 text-xs"
                >
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">标识 *</label>
                      <Input
                        value={keyName}
                        onChange={(e) => setKeyName(e.target.value)}
                        placeholder="如 hk_prod_admin"
                        className="h-8 font-mono text-xs"
                        required
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">名称</label>
                      <Input
                        value={keyLabel}
                        onChange={(e) => setKeyLabel(e.target.value)}
                        placeholder="如 香港生产管理员私钥"
                        className="h-8 text-xs"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">类型</label>
                      <select
                        value={keyKind}
                        onChange={(e) => setKeyKind(e.target.value as PrivateKeyKind)}
                        className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground"
                      >
                        {Object.entries(KEY_KIND_LABELS).map(([k, v]) => (
                          <option key={k} value={k}>
                            {v}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">权限分级</label>
                      <select
                        value={keyAccess}
                        onChange={(e) => setKeyAccess(e.target.value as PrivateKeyAccessLevel)}
                        className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground"
                      >
                        <option value="readonly">只读身份</option>
                        <option value="admin">管理员（强制二次确认）</option>
                      </select>
                    </div>
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">作用域</label>
                      <select
                        value={keyScope}
                        onChange={(e) => setKeyScope(e.target.value as VaultScope)}
                        className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground"
                      >
                        <option value="global">全局</option>
                        {currentWorkspace && <option value="workspace">仅当前工作区</option>}
                      </select>
                    </div>
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-muted-foreground">
                      本机文件路径（建议放在仓库外，如 ~/.ssh/...）*
                    </label>
                    <Input
                      value={keyPath}
                      onChange={(e) => setKeyPath(e.target.value)}
                      placeholder="~/.ssh/hk_production_home"
                      className="h-8 font-mono text-xs"
                      required
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">
                        关联 SSH 主机别名（可选）
                      </label>
                      <Input
                        value={keyHostAlias}
                        onChange={(e) => setKeyHostAlias(e.target.value)}
                        placeholder="如 pingcode / pse"
                        className="h-8 font-mono text-xs"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">账号（可选）</label>
                      <Input
                        value={keyUser}
                        onChange={(e) => setKeyUser(e.target.value)}
                        placeholder="如 r1-pingcode"
                        className="h-8 font-mono text-xs"
                      />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-muted-foreground">备注（可选）</label>
                    <Input
                      value={keyNote}
                      onChange={(e) => setKeyNote(e.target.value)}
                      placeholder="使用边界或运维说明"
                      className="h-8 text-xs"
                    />
                  </div>
                  <div className="flex justify-end gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setShowKeyForm(false)}
                      className="h-7 text-xs"
                    >
                      取消
                    </Button>
                    <Button type="submit" size="sm" disabled={saving} className="h-7 text-xs">
                      {saving ? "登记中…" : "登记并体检"}
                    </Button>
                  </div>
                </form>
              )}

              {privateKeys.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border py-8 text-center text-xs text-muted-foreground">
                  暂未登记私钥路径。登记后会自动检查文件权限（0600）与是否误放仓库内；管理员私钥触发命令时自动升级为高危二次确认。
                </div>
              ) : (
                privateKeys.map((pk) => {
                  const auditTone =
                    pk.audit.status === "ok"
                      ? "border-success/40 bg-success/10 text-success"
                      : pk.audit.status === "insecure_permissions"
                        ? "border-warning/40 bg-warning/10 text-warning"
                        : "border-destructive/40 bg-destructive/10 text-destructive";
                  return (
                    <div
                      key={pk.id}
                      className="flex items-start justify-between gap-3 rounded-xl border border-border bg-card p-3"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs font-semibold text-foreground">{pk.label}</span>
                          <Badge variant="secondary" className="text-[10px]">
                            {KEY_KIND_LABELS[pk.kind]}
                          </Badge>
                          <Badge
                            variant="outline"
                            className={cn(
                              "text-[10px]",
                              pk.accessLevel === "admin"
                                ? "border-destructive/40 bg-destructive/10 text-destructive"
                                : "border-border text-muted-foreground",
                            )}
                          >
                            {pk.accessLevel === "admin" ? "管理员 · 二次确认" : "只读"}
                          </Badge>
                          <span
                            className={cn(
                              "inline-flex items-center rounded-full border px-1.5 py-0.5 font-mono text-[10px] tabular-nums",
                              auditTone,
                            )}
                          >
                            {pk.audit.message}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-muted-foreground">
                          <span className="truncate">{pk.filePath}</span>
                          {pk.hostAlias && (
                            <span className="rounded bg-muted px-1.5 py-0.5 text-foreground">
                              ssh {pk.hostAlias}
                            </span>
                          )}
                        </div>
                        {pk.note && <div className="text-[11px] text-muted-foreground">{pk.note}</div>}
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {pk.audit.canAutoFixPermissions && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => void handleFixKeyMode(pk.id)}
                            className="h-7 gap-1 px-2 text-[11px]"
                          >
                            <Wrench className="size-3" />
                            修复 0600
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          aria-label={`删除私钥映射 ${pk.label}`}
                          onClick={() => void handleDeleteKey(pk.id)}
                          className="h-7 px-2 text-muted-foreground hover:text-destructive"
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                    </div>
                  );
                })
              )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};
