import React, { useCallback, useEffect, useState } from "react";
import {
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldBan,
  ShieldCheck,
  Sparkles,
  Trash2,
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
import { Switch } from "@/components/motion/switch";
import { useBrowserOcclusion } from "@/hooks/useBrowserOcclusion";
import { cn } from "@/lib/utils";
import {
  fetchPermissionRules,
  removePermissionRule,
  savePermissionRule,
  setPermissionRuleEnabled,
} from "@/lib/permission-rules-api";
import type {
  PermissionRule,
  PermissionRuleEffect,
  PermissionRuleMatcherType,
  PermissionRuleScope,
  UpsertPermissionRuleInput,
} from "../../../shared/permission-rules";

export interface PermissionRulesModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentWorkspace?: string | null;
}

const MATCHER_LABELS: Record<PermissionRuleMatcherType, string> = {
  command_prefix: "命令前缀",
  command_glob: "命令通配",
  path_glob: "路径通配",
  tool_name: "工具名",
};

const QUICK_PRESETS: Array<{ label: string; input: UpsertPermissionRuleInput }> = [
  {
    label: "禁止读取 .env*",
    input: {
      effect: "deny",
      matcherType: "path_glob",
      pattern: "**/.env*",
      scope: "global",
      note: "防止读取环境变量密钥文件",
    },
  },
  {
    label: "禁止访问 ~/.ssh/*",
    input: {
      effect: "deny",
      matcherType: "path_glob",
      pattern: "**/.ssh/*",
      scope: "global",
      note: "防止读取或修改 SSH 私钥目录",
    },
  },
  {
    label: "放行 bun test",
    input: {
      effect: "allow",
      matcherType: "command_prefix",
      pattern: "bun test",
      scope: "global",
      note: "单元测试自动放行",
    },
  },
  {
    label: "放行 git status",
    input: {
      effect: "allow",
      matcherType: "command_prefix",
      pattern: "git status",
      scope: "global",
      note: "只读 Git 状态检查",
    },
  },
];

export const PermissionRulesModal: React.FC<PermissionRulesModalProps> = ({
  isOpen,
  onClose,
  currentWorkspace,
}) => {
  useBrowserOcclusion(isOpen);

  const [rules, setRules] = useState<PermissionRule[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [showForm, setShowForm] = useState(false);
  const [effect, setEffect] = useState<PermissionRuleEffect>("allow");
  const [matcherType, setMatcherType] = useState<PermissionRuleMatcherType>("command_prefix");
  const [pattern, setPattern] = useState("");
  const [scope, setScope] = useState<PermissionRuleScope>("global");
  const [note, setNote] = useState("");

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setRules(await fetchPermissionRules());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isOpen) void refresh();
  }, [isOpen, refresh]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await savePermissionRule({
        effect,
        matcherType,
        pattern,
        scope,
        workspaceCwd: scope === "workspace" ? currentWorkspace ?? null : null,
        note: note || null,
      });
      setPattern("");
      setNote("");
      setShowForm(false);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleAddPreset = async (input: UpsertPermissionRuleInput) => {
    setError(null);
    try {
      await savePermissionRule(input);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggle = async (rule: PermissionRule, enabled: boolean) => {
    setError(null);
    try {
      await setPermissionRuleEnabled(rule.id, enabled);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDelete = async (id: string) => {
    setError(null);
    try {
      await removePermissionRule(id);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl max-h-[82vh] flex flex-col gap-3 p-5 overflow-hidden">
        <DialogHeader className="space-y-1">
          <DialogTitle className="flex items-center gap-2 text-base">
            <ShieldCheck className="size-4 text-primary" />
            细粒度权限规则集
          </DialogTitle>
          <DialogDescription className="text-xs">
            「禁止（Deny）」规则始终优先于「允许（Allow）」规则；高危运维操作、安全告警与智能体提问永远不会被普通允许规则绕过。
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
              <Sparkles className="size-3" />
              快捷模板：
            </span>
            {QUICK_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => void handleAddPreset(preset.input)}
                className="rounded-full border border-border bg-muted/40 px-2 py-0.5 text-[11px] text-foreground transition-colors hover:bg-accent cursor-pointer"
              >
                + {preset.label}
              </button>
            ))}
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
              onClick={() => setShowForm((v) => !v)}
              className="h-7 gap-1 px-2.5 text-xs"
            >
              <Plus className="size-3.5" />
              新建规则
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

        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1">
          {showForm && (
            <form
              onSubmit={(e) => void handleCreate(e)}
              className="space-y-2.5 rounded-xl border border-border bg-muted/30 p-3 text-xs"
            >
              <div className="grid grid-cols-3 gap-2">
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-muted-foreground">动作</label>
                  <select
                    value={effect}
                    onChange={(e) => setEffect(e.target.value as PermissionRuleEffect)}
                    className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground"
                  >
                    <option value="allow">自动允许（Allow）</option>
                    <option value="deny">直接拒绝（Deny）</option>
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-muted-foreground">匹配维度</label>
                  <select
                    value={matcherType}
                    onChange={(e) => setMatcherType(e.target.value as PermissionRuleMatcherType)}
                    className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground"
                  >
                    {Object.entries(MATCHER_LABELS).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-muted-foreground">作用域</label>
                  <select
                    value={scope}
                    onChange={(e) => setScope(e.target.value as PermissionRuleScope)}
                    className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground"
                  >
                    <option value="global">全局</option>
                    {currentWorkspace && <option value="workspace">仅当前工作区</option>}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-muted-foreground">匹配表达式 *</label>
                  <Input
                    value={pattern}
                    onChange={(e) => setPattern(e.target.value)}
                    placeholder={
                      matcherType === "command_prefix"
                        ? "如 bun test / git diff"
                        : matcherType === "path_glob"
                          ? "如 **/.env* / **/.ssh/*"
                          : matcherType === "tool_name"
                            ? "如 mcp__simhub__*"
                            : "如 pytest *-k*"
                    }
                    className="h-8 font-mono text-xs"
                    required
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-muted-foreground">备注（可选）</label>
                  <Input
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="规则说明"
                    className="h-8 text-xs"
                  />
                </div>
              </div>

              <div className="flex justify-end gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setShowForm(false)}
                  className="h-7 text-xs"
                >
                  取消
                </Button>
                <Button type="submit" size="sm" disabled={saving} className="h-7 text-xs">
                  {saving ? "保存中…" : "保存规则"}
                </Button>
              </div>
            </form>
          )}

          {rules.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border py-8 text-center text-xs text-muted-foreground">
              暂无自定义权限规则。可点击上方快捷模板，或在权限确认弹窗中一键「记住规则」。
            </div>
          ) : (
            rules.map((rule) => (
              <div
                key={rule.id}
                className={cn(
                  "flex items-center justify-between gap-3 rounded-xl border border-border bg-card px-3 py-2.5",
                  !rule.enabled && "opacity-60",
                )}
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {rule.effect === "deny" ? (
                      <Badge
                        variant="outline"
                        className="gap-1 border-destructive/40 bg-destructive/10 text-[10px] text-destructive"
                      >
                        <ShieldBan className="size-3" />
                        禁止
                      </Badge>
                    ) : (
                      <Badge
                        variant="outline"
                        className="gap-1 border-success/40 bg-success/10 text-[10px] text-success"
                      >
                        <ShieldCheck className="size-3" />
                        允许
                      </Badge>
                    )}
                    <Badge variant="secondary" className="text-[10px]">
                      {MATCHER_LABELS[rule.matcherType]}
                    </Badge>
                    <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                      {rule.pattern}
                    </code>
                    <Badge variant="outline" className="text-[10px]">
                      {rule.scope === "workspace" ? "工作区" : "全局"}
                    </Badge>
                  </div>
                  {rule.note && <div className="text-[11px] text-muted-foreground">{rule.note}</div>}
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <Switch
                    checked={rule.enabled}
                    onCheckedChange={(checked) => void handleToggle(rule, checked)}
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={`删除规则 ${rule.pattern}`}
                    onClick={() => void handleDelete(rule.id)}
                    className="h-7 px-2 text-muted-foreground hover:text-destructive"
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              </div>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};
