import React, { useMemo, useState } from "react";
import { Server, ShieldAlert, ShieldCheck, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import ApprovalCard, {
  type ApprovalOptionItem,
  type ApprovalQuestion,
} from "@/components/primitives/ApprovalCard";
import { ElicitationCard } from "@/components/universal/ElicitationCard";
import type { PendingElicitation, PendingPermission } from "@/lib/universal-api";
import type { CreateElicitationResponse } from "@agentclientprotocol/sdk";
import { analyzePermissionOpsRisk } from "../../../shared/ops-risk";

export interface InteractionPanelProps {
  permissions: PendingPermission[];
  elicitations: PendingElicitation[];
  onRespondPermission: (
    p: PendingPermission,
    optionId: string | null,
    extra?: boolean | { cancelled?: boolean; answers?: Record<string, string[]> },
  ) => void;
  onRespondElicitation: (e: PendingElicitation, result: CreateElicitationResponse) => void;
  /** Optional one-click trusted MCP tool allowlist callback (`setSessionTrustedMcpTools`). */
  onTrustMcpTool?: (p: PendingPermission, serverName: string, toolName: string) => void;
  respondingId: string | null;
}

interface StructuredQuestionSpec {
  readonly answerKey: string;
  readonly card: ApprovalQuestion;
}

/**
 * Parse structured ACP dialect / provider multi-question payloads
 * (`params.questions` for Cursor/normalized dialects or `toolCall.rawInput.questions`
 * for Claude `AskUserQuestion` / Codex `request_user_input`).
 */
export function parseStructuredQuestions(
  p: PendingPermission,
  tool: Record<string, unknown> | null,
): StructuredQuestionSpec[] {
  const rawInput =
    tool?.rawInput && typeof tool.rawInput === "object" && !Array.isArray(tool.rawInput)
      ? (tool.rawInput as Record<string, unknown>)
      : null;
  const rawList = Array.isArray(p.questions) && p.questions.length > 0
    ? p.questions
    : Array.isArray(rawInput?.questions) && rawInput.questions.length > 0
      ? rawInput.questions
      : null;
  if (!rawList) return [];

  const specs: StructuredQuestionSpec[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const entry = rawList[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const prompt =
      (typeof rec.question === "string" && rec.question.trim()) ||
      (typeof rec.prompt === "string" && rec.prompt.trim()) ||
      (typeof rec.title === "string" && rec.title.trim()) ||
      "";
    if (!prompt) continue;
    const header = typeof rec.header === "string" && rec.header.trim() ? rec.header.trim() : null;
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : null;
    const multi = rec.multiSelect === true || rec.allowMultiple === true;
    const rawOpts = Array.isArray(rec.options) ? rec.options : [];
    const options: ApprovalOptionItem[] = rawOpts
      .map((opt): ApprovalOptionItem | null => {
        if (typeof opt === "string" && opt.trim()) return { label: opt.trim(), value: opt.trim() };
        if (!opt || typeof opt !== "object" || Array.isArray(opt)) return null;
        const oRec = opt as Record<string, unknown>;
        const label =
          (typeof oRec.label === "string" && oRec.label.trim()) ||
          (typeof oRec.name === "string" && oRec.name.trim()) ||
          (typeof oRec.id === "string" && oRec.id.trim()) ||
          "";
        if (!label) return null;
        const value =
          (typeof oRec.id === "string" && oRec.id.trim()) ||
          (typeof oRec.value === "string" && oRec.value.trim()) ||
          label;
        const description =
          typeof oRec.description === "string" && oRec.description.trim()
            ? oRec.description.trim()
            : undefined;
        return { label, value, description };
      })
      .filter((x): x is ApprovalOptionItem => x !== null);
    if (options.length === 0) continue;

    specs.push({
      answerKey: id || prompt,
      card: {
        q: header ? `【${header}】${prompt}` : prompt,
        description: multi ? "可多选（勾选后点击下方按钮继续）" : undefined,
        type: multi ? "check" : "radio",
        options,
      },
    });
  }
  return specs;
}

/**
 * 权限与提问的独立弹窗（由 Durable PendingInteractionsDoc + Chord 实时驱动）。
 *
 * 支持：
 * - 方言分类（`permission` / `question`）与 `nonAutoApprovable` 约束
 * - 高危安全提示横幅（例如 Antigravity `agy.security.warning`）
 * - 一键信任当前会话指定 MCP 工具（`setSessionTrustedMcpTools`）
 */
export const InteractionPanel: React.FC<InteractionPanelProps> = ({
  permissions,
  elicitations,
  onRespondPermission,
  onRespondElicitation,
  onTrustMcpTool,
  respondingId,
}) => {
  if (permissions.length === 0 && elicitations.length === 0) return null;

  return (
    <div
      role="dialog"
      aria-label="等待你的选择"
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-background/70 p-4 pt-[12vh] backdrop-blur-[2px]"
    >
      <div className="w-full max-w-[min(620px,calc(100vw-32px))] space-y-3 rounded-2xl border border-border bg-card p-5 text-foreground shadow-2xl">
        <div className="flex items-start gap-2 border-b border-border pb-3">
          <ShieldAlert className="mt-0.5 w-5 h-5 shrink-0 text-warning" />
          <div>
            <h2 className="text-sm font-bold">智能体正在等待你的选择</h2>
            <p className="text-xs text-muted-foreground">
              多窗口同步生效：批准、拒绝或填写表单后本轮将继续执行。
            </p>
          </div>
        </div>

        {permissions.map((p) => (
          <PermissionPrompt
            key={p.permissionId}
            p={p}
            busy={respondingId === p.permissionId}
            onRespond={onRespondPermission}
            onTrustMcpTool={onTrustMcpTool}
          />
        ))}
        {elicitations.map((e) => (
          <ElicitationCard
            key={e.elicitationId}
            e={e}
            busy={respondingId === e.elicitationId}
            onRespond={(item, result) => onRespondElicitation(item, result)}
          />
        ))}
      </div>
    </div>
  );
};

function getOptionDescription(kind?: string): string | undefined {
  switch (kind) {
    case "allow_once":
      return "仅授权当前一次调用执行";
    case "allow_always":
      return "在当前会话中对此类操作始终放行，不再询问";
    case "reject_once":
      return "拒绝当前执行请求";
    case "reject_always":
      return "在当前会话中对此类操作永久拒绝并拦截";
    default:
      return undefined;
  }
}

/** Parse structured MCP tool names like `mcp__studio-ui__render_editorial_diagram`. */
function extractMcpToolParts(tool: Record<string, unknown> | null): { serverName: string; toolName: string } | null {
  if (!tool) return null;
  const rawName = typeof tool.name === "string" ? tool.name.trim() : "";
  if (!rawName) return null;
  const match = /^mcp__([^_][^/]*?)__(.+)$/.exec(rawName);
  if (match) return { serverName: match[1], toolName: match[2] };
  const colonMatch = /^([a-z0-9_-]+)[:/]([a-z0-9_.-]+)$/i.exec(rawName);
  if (colonMatch) return { serverName: colonMatch[1], toolName: colonMatch[2] };
  return null;
}

function isRejectChoice(optionId: string | null, optionKind?: string): boolean {
  if (!optionId) return true;
  if (optionKind === "reject_once" || optionKind === "reject_always") return true;
  return /^(?:reject|deny|cancel|refuse|decline)/i.test(optionId);
}

function PermissionPrompt({
  p,
  onRespond,
  onTrustMcpTool,
  busy,
}: {
  p: PendingPermission;
  onRespond: InteractionPanelProps["onRespondPermission"];
  onTrustMcpTool?: InteractionPanelProps["onTrustMcpTool"];
  busy: boolean;
}) {
  const [pendingHighRiskChoice, setPendingHighRiskChoice] = useState<{
    optionId: string;
    label: string;
  } | null>(null);

  const tool = (p.toolCall && typeof p.toolCall === "object" ? p.toolCall : null) as Record<string, unknown> | null;
  const toolTitle =
    typeof tool?.title === "string" && tool.title
      ? tool.title
      : typeof tool?.toolCallId === "string" && tool.toolCallId
        ? tool.toolCallId
        : p.permissionId;
  const toolKind = typeof tool?.kind === "string" ? tool.kind : undefined;
  const kindPrefix = toolKind ? `[${toolKind}] ` : "";
  const structuredSpecs = useMemo(() => parseStructuredQuestions(p, tool), [p, tool]);
  const hasStructuredQuestions = structuredSpecs.length > 0;
  const isQuestion = p.kind === "question" || hasStructuredQuestions;
  const rawToolInput = tool?.rawInput && typeof tool.rawInput === "object" ? (tool.rawInput as Record<string, unknown>) : undefined;
  const toolDetail =
    (typeof tool?.command === "string" && tool.command) ||
    (rawToolInput?.command ? String(rawToolInput.command) : "") ||
    (typeof tool?.path === "string" && tool.path) ||
    (rawToolInput?.path ? String(rawToolInput.path) : "") ||
    (typeof tool?.description === "string" && tool.description) ||
    "";

  const opsRisk = useMemo(
    () =>
      p.opsRisk ??
      analyzePermissionOpsRisk({
        title: String(toolTitle),
        kind: typeof tool?.kind === "string" ? tool.kind : null,
        requestKind: isQuestion ? "question" : "permission",
        rawInput: tool?.rawInput ?? tool,
        locations: Array.isArray(tool?.locations) ? tool.locations : null,
        securityWarning: p.securityWarning ?? null,
      }),
    [p.opsRisk, toolTitle, tool, isQuestion, p.securityWarning],
  );

  const isHighRisk = opsRisk?.level === "high";
  const mcpParts =
    !p.nonAutoApprovable && !isHighRisk && !isQuestion ? extractMcpToolParts(tool) : null;

  const options: ApprovalOptionItem[] =
    p.options && p.options.length > 0
      ? p.options.map((o) => ({
          label: o.name || o.optionId,
          description: getOptionDescription(o.kind),
          value: o.optionId,
        }))
      : [
          { label: "允许执行", description: "仅允许当前操作一次", value: "allow_once" },
          { label: "拒绝执行", description: "取消此操作", value: "reject_once" },
        ];

  const fallbackQuestion: ApprovalQuestion = {
    q: isQuestion ? `【智能体提问】${toolTitle}` : `【安全授权】执行 ${kindPrefix}${toolTitle}`,
    description: toolDetail ? String(toolDetail).slice(0, 160) : undefined,
    type: "radio",
    options,
  };
  const cardQuestions = hasStructuredQuestions
    ? structuredSpecs.map((s) => s.card)
    : [fallbackQuestion];

  return (
    <fieldset disabled={busy} aria-busy={busy} className="min-w-0 space-y-2">
      {opsRisk && (
        <div
          role="alert"
          data-ops-risk={opsRisk.level}
          className={
            isHighRisk
              ? "space-y-1.5 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-xs text-destructive"
              : "space-y-1.5 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2.5 text-xs text-warning"
          }
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <TriangleAlert className="w-4 h-4 shrink-0" />
            <span className="font-semibold">
              {isHighRisk ? "高危运维操作" : "中危运维提醒"}：{opsRisk.actionLabel}
            </span>
            {opsRisk.targetHost && (
              <span className="inline-flex items-center gap-1 rounded border border-border bg-card/80 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                <Server className="w-3 h-3 shrink-0 text-muted-foreground" />
                {opsRisk.targetHost}
              </span>
            )}
          </div>
          <div className="text-foreground/90 leading-relaxed">
            <span className="font-medium text-muted-foreground">影响范围：</span>
            {opsRisk.impactScope}
          </div>
          {opsRisk.rollbackHint && (
            <div className="text-muted-foreground leading-relaxed">
              <span className="font-medium">回滚建议：</span>
              {opsRisk.rollbackHint}
            </div>
          )}
        </div>
      )}

      {p.securityWarning && (p.securityWarning.title || p.securityWarning.message) && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <TriangleAlert className="w-4 h-4 mt-0.5 shrink-0" />
          <div className="space-y-0.5">
            {p.securityWarning.title && (
              <div className="font-semibold">{p.securityWarning.title}</div>
            )}
            {p.securityWarning.message && (
              <div className="leading-relaxed">{p.securityWarning.message}</div>
            )}
          </div>
        </div>
      )}

      <ApprovalCard
        externallyManaged
        questions={cardQuestions}
        labels={{
          skip: "拒绝",
          continue: isQuestion ? "下一题" : "授权执行",
          send: busy ? "提交中…" : isQuestion ? "提交回答" : "批准执行",
          customPlaceholder: isQuestion ? "补充自定义回答（可选）…" : "说明或参数补充（可选）…",
          sentMessage: "请求已处理",
        }}
        onSubmitted={(answers, customAnswers) => {
          if (hasStructuredQuestions) {
            const answersMap: Record<string, string[]> = {};
            let firstSelectedValue: string | null = null;
            for (let qi = 0; qi < structuredSpecs.length; qi += 1) {
              const spec = structuredSpecs[qi];
              const pickedIndices = answers[qi] ?? [];
              const values: string[] = [];
              for (const idx of pickedIndices) {
                const item = spec.card.options[idx];
                const val =
                  typeof item === "string" ? item : item?.value || item?.label || "";
                if (val) values.push(val);
              }
              const freeText = customAnswers[qi]?.trim();
              if (freeText) values.push(freeText);
              if (values.length > 0) {
                answersMap[spec.answerKey] = values;
                if (!firstSelectedValue) firstSelectedValue = values[0];
              }
            }
            const optionId =
              p.options?.[0]?.optionId || firstSelectedValue || "allow_once";
            setPendingHighRiskChoice(null);
            onRespond(p, optionId, {
              answers: Object.keys(answersMap).length > 0 ? answersMap : undefined,
            });
            return;
          }

          const selectedIdx = answers[0]?.[0] ?? 0;
          const opt = options[selectedIdx];
          const rawOpt = p.options?.[selectedIdx];
          const optionId =
            typeof opt === "string"
              ? opt
              : opt?.value || rawOpt?.optionId || null;
          const label =
            typeof opt === "string"
              ? opt
              : opt?.label || rawOpt?.name || optionId || "批准执行";
          const freeText = customAnswers[0]?.trim();

          if (opsRisk?.requiresConfirmTap && optionId && !isRejectChoice(optionId, rawOpt?.kind)) {
            setPendingHighRiskChoice({ optionId, label });
            return;
          }
          setPendingHighRiskChoice(null);
          if (isQuestion && (freeText || optionId)) {
            const values = [
              ...(optionId ? [optionId] : []),
              ...(freeText ? [freeText] : []),
            ];
            onRespond(p, optionId || freeText || null, {
              answers: { [String(toolTitle)]: values },
            });
            return;
          }
          onRespond(p, optionId);
        }}
        onDismiss={() => {
          setPendingHighRiskChoice(null);
          onRespond(p, null);
        }}
        className="w-full max-w-full"
      />

      {pendingHighRiskChoice && opsRisk?.requiresConfirmTap && (
        <div
          role="alert"
          data-testid="high-risk-confirm-bar"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/50 bg-destructive/15 px-3 py-2 text-xs"
        >
          <div className="min-w-0 flex-1 text-foreground">
            <span className="font-semibold text-destructive">高危二次确认：</span>
            确认以「{pendingHighRiskChoice.label}」在
            <span className="mx-1 font-mono font-semibold">
              {opsRisk.targetHost ?? "当前环境"}
            </span>
            执行「{opsRisk.actionLabel}」？
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => setPendingHighRiskChoice(null)}
              className="h-7 px-2.5 text-xs"
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={busy}
              onClick={() => {
                const chosen = pendingHighRiskChoice.optionId;
                setPendingHighRiskChoice(null);
                onRespond(p, chosen);
              }}
              className="h-7 px-2.5 text-xs"
            >
              确认执行高危操作
            </Button>
          </div>
        </div>
      )}

      {mcpParts && onTrustMcpTool && (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-1.5 text-xs">
          <span className="text-muted-foreground truncate">
            MCP 工具：<span className="font-mono text-foreground">{mcpParts.serverName}/{mcpParts.toolName}</span>
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => onTrustMcpTool(p, mcpParts.serverName, mcpParts.toolName)}
            className="h-7 gap-1 text-xs shrink-0"
          >
            <ShieldCheck className="w-3.5 h-3.5 text-success" />
            本会话信任并批准
          </Button>
        </div>
      )}
    </fieldset>
  );
}
