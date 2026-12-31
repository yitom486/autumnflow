import React, { useMemo, useState } from "react";
import { Clock, Server, ShieldCheck, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  ToolApproval,
  ToolApprovalCode,
  type ToolApprovalParameter,
} from "@/components/agents/tool-approval";
import ApprovalCard, {
  type ApprovalOptionItem,
  type ApprovalQuestion,
} from "@/components/primitives/ApprovalCard";
import { ElicitationCard } from "@/components/universal/ElicitationCard";
import type { PendingElicitation, PendingPermission } from "@/lib/universal-api";
import type { CreateElicitationResponse } from "@agentclientprotocol/sdk";
import { analyzePermissionOpsRisk } from "../../../shared/ops-risk";
import {
  deriveSuggestedAllowRule,
  type SuggestedPermissionRule,
} from "../../../shared/permission-rules";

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
  /** Optional one-click "remember allow rule" callback saving a fine-grained rule & approving. */
  onRememberPermissionRule?: (p: PendingPermission, rule: SuggestedPermissionRule) => void;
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
function isActivelyTypingInField(el: Element | null): boolean {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    return el.value.trim().length > 0;
  }
  return el instanceof HTMLElement && el.isContentEditable && (el.textContent?.trim().length ?? 0) > 0;
}

function formatRemainingPermissionTtl(
  expiresAt: number | undefined,
  nowMs: number,
): string | null {
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return null;
  const remainingMs = expiresAt - nowMs;
  if (remainingMs <= 0) return "即将过期";
  if (remainingMs >= 60 * 60 * 1000) {
    const hours = Math.min(24, Math.ceil(remainingMs / (60 * 60 * 1000)));
    return `剩余 ${hours}h`;
  }
  const mins = Math.max(1, Math.ceil(remainingMs / (60 * 1000)));
  return `剩余 ${mins}m`;
}

function normalizePermissionOptionLabel(name: string, kind?: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    if (kind === "allow_always") return "本会话始终允许";
    if (kind === "reject_once" || kind === "reject_always") return "拒绝";
    return "允许一次";
  }
  if (/^(?:approve|allow)(?:\s+once)?$/i.test(trimmed)) return "允许一次";
  if (/^(?:always\s+allow|allow\s+always|(?:approve|allow)\s+for\s+session)$/i.test(trimmed)) {
    return "本会话始终允许";
  }
  if (/^(?:cancel|deny|reject(?:\s+once)?|decline|abort)$/i.test(trimmed)) return "拒绝";
  if (/^(?:reject\s+always|always\s+reject|always\s+deny)$/i.test(trimmed)) return "始终拒绝";
  return trimmed;
}

export const InteractionPanel: React.FC<InteractionPanelProps> = ({
  permissions,
  elicitations,
  onRespondPermission,
  onRespondElicitation,
  onTrustMcpTool,
  onRememberPermissionRule,
  respondingId,
}) => {
  const panelRef = React.useRef<HTMLElement | null>(null);
  const previousFocusRef = React.useRef<HTMLElement | null>(null);
  const totalCount = permissions.length + elicitations.length;
  const hasItems = totalCount > 0;
  const hasExpiryTracking = permissions.some((p) => typeof p.expiresAt === "number");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const activeKey =
    permissions[0]?.permissionId ?? elicitations[0]?.elicitationId ?? null;

  React.useEffect(() => {
    if (!hasExpiryTracking) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [hasExpiryTracking]);

  React.useEffect(() => {
    if (!activeKey) {
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected && typeof prev.focus === "function") {
        prev.focus({ preventScroll: true });
      }
      return;
    }

    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      panelRef.current &&
      !panelRef.current.contains(active)
    ) {
      previousFocusRef.current = active;
    }
    if (!isActivelyTypingInField(active)) {
      panelRef.current?.focus({ preventScroll: true });
    }
  }, [activeKey]);

  if (!hasItems) return null;

  return (
    <section
      ref={panelRef}
      role="dialog"
      aria-label="等待你的选择"
      aria-modal="false"
      aria-live="polite"
      tabIndex={-1}
      className="mx-auto w-full max-w-[640px] outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-2xl"
    >
      <div className="max-h-[min(52vh,520px)] space-y-2 overflow-y-auto">
        {totalCount > 1 && (
          <div className="flex items-center justify-between px-1 text-[11px] font-medium text-muted-foreground">
            <span>待确认 {totalCount} 项</span>
            <span>需手动确认或取消会话后关闭</span>
          </div>
        )}

        {permissions.map((p) => (
          <PermissionPrompt
            key={p.permissionId}
            p={p}
            nowMs={nowMs}
            busy={respondingId === p.permissionId}
            onRespond={onRespondPermission}
            onTrustMcpTool={onTrustMcpTool}
            onRememberPermissionRule={onRememberPermissionRule}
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
    </section>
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

const COMMAND_PREVIEW_MAX_LINES = 5;
const COMMAND_PREVIEW_MAX_CHARS = 260;
const PERMISSION_TEXT_MAX_LINES = 5;
const PERMISSION_TEXT_COLLAPSE_CHARS = 220;

function isLongPreviewText(
  text: string,
  maxLines = PERMISSION_TEXT_MAX_LINES,
  maxChars = PERMISSION_TEXT_COLLAPSE_CHARS,
): { isLong: boolean; lineCount: number } {
  const lines = text.split(/\r?\n/);
  return {
    isLong: lines.length > maxLines || text.length > maxChars,
    lineCount: lines.length,
  };
}

function CollapsiblePermissionText({
  text,
  maxLines = PERMISSION_TEXT_MAX_LINES,
  maxChars = PERMISSION_TEXT_COLLAPSE_CHARS,
  testId,
}: {
  text: string;
  maxLines?: number;
  maxChars?: number;
  testId?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const { isLong, lineCount } = isLongPreviewText(text, maxLines, maxChars);
  if (!isLong) return <>{text}</>;

  return (
    <div className="space-y-1">
      {expanded ? (
        <div
          data-clamped="false"
          className="max-h-56 overflow-y-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-md border border-border/50 bg-muted/25 px-2.5 py-2 font-mono text-xs leading-relaxed"
        >
          {text}
        </div>
      ) : (
        <div
          data-clamped="true"
          className="line-clamp-5 whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
        >
          {text}
        </div>
      )}
      <button
        type="button"
        data-testid={testId}
        onClick={() => setExpanded((prev) => !prev)}
        className="text-[11px] font-medium text-primary/90 transition-colors hover:text-primary cursor-pointer"
      >
        {expanded ? "收起" : lineCount > maxLines ? `展开全部（共 ${lineCount} 行）` : "展开完整内容"}
      </button>
    </div>
  );
}

interface ToolPermissionOptionSet {
  allowOnce: { optionId: string; name: string; kind?: string } | null;
  allowAlways: { optionId: string; name: string; kind?: string } | null;
  reject: { optionId: string; name: string; kind?: string } | null;
}

/**
 * Map standard tool permission options (`allow_once` / `allow_always` / `reject_*`)
 * into beUI's `<ToolApproval />` action slots. Returns `null` when the request
 * carries non-standard multi-branch options that belong in `<ApprovalCard />`.
 */
function resolveToolApprovalOptions(
  rawOptions: PendingPermission["options"] | undefined,
): ToolPermissionOptionSet | null {
  if (!rawOptions || rawOptions.length === 0) {
    return {
      allowOnce: { optionId: "allow_once", name: "批准执行", kind: "allow_once" },
      allowAlways: null,
      reject: { optionId: "reject_once", name: "拒绝", kind: "reject_once" },
    };
  }
  let allowOnce: ToolPermissionOptionSet["allowOnce"] = null;
  let allowAlways: ToolPermissionOptionSet["allowAlways"] = null;
  let reject: ToolPermissionOptionSet["reject"] = null;

  for (const opt of rawOptions) {
    const item = {
      optionId: opt.optionId,
      name: opt.name || opt.optionId,
      kind: opt.kind,
    };
    const isReject = isRejectChoice(opt.optionId, opt.kind);
    const isAlwaysAllow =
      opt.kind === "allow_always" ||
      (!opt.kind && /^(?:allow_always|always_allow|trust)/i.test(opt.optionId));

    if (isReject) {
      if (reject && opt.kind === "reject_always") continue;
      if (reject) return null;
      reject = item;
    } else if (isAlwaysAllow) {
      if (allowAlways) return null;
      allowAlways = item;
    } else {
      if (allowOnce) return null;
      allowOnce = item;
    }
  }

  if (!allowOnce && allowAlways) {
    allowOnce = allowAlways;
    allowAlways = null;
  }
  if (!allowOnce) return null;
  return { allowOnce, allowAlways, reject };
}

function CommandPreviewValue({ command }: { command: string }) {
  const [expanded, setExpanded] = useState(false);
  const lines = command.split(/\r?\n/);
  const isLong = lines.length > COMMAND_PREVIEW_MAX_LINES || command.length > COMMAND_PREVIEW_MAX_CHARS;
  const visible =
    isLong && !expanded ? lines.slice(0, COMMAND_PREVIEW_MAX_LINES).join("\n") : command;

  return (
    <div className="space-y-1">
      {expanded ? (
        <div className="max-h-56 overflow-y-auto">
          <ToolApprovalCode code={visible} language="bash" />
        </div>
      ) : (
        <ToolApprovalCode
          code={visible}
          language="bash"
          className={isLong ? "line-clamp-5" : undefined}
        />
      )}
      {isLong && (
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground cursor-pointer"
        >
          {expanded
            ? "收起命令"
            : lines.length > COMMAND_PREVIEW_MAX_LINES
              ? `展开全部（${lines.length} 行）`
              : "展开全部命令"}
        </button>
      )}
    </div>
  );
}

function PermissionPrompt({
  p,
  nowMs,
  onRespond,
  onTrustMcpTool,
  onRememberPermissionRule,
  busy,
}: {
  p: PendingPermission;
  nowMs: number;
  onRespond: InteractionPanelProps["onRespondPermission"];
  onTrustMcpTool?: InteractionPanelProps["onTrustMcpTool"];
  onRememberPermissionRule?: InteractionPanelProps["onRememberPermissionRule"];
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
  const suggestedRule = useMemo(
    () =>
      !p.nonAutoApprovable && !isHighRisk && !isQuestion && !mcpParts
        ? deriveSuggestedAllowRule(tool)
        : null,
    [p.nonAutoApprovable, isHighRisk, isQuestion, mcpParts, tool],
  );

  const toolName = typeof tool?.name === "string" && tool.name ? tool.name : undefined;
  const commandText =
    (typeof tool?.command === "string" && tool.command) ||
    (rawToolInput?.command ? String(rawToolInput.command) : "") ||
    "";
  const pathText =
    (typeof tool?.path === "string" && tool.path) ||
    (rawToolInput?.path ? String(rawToolInput.path) : "") ||
    "";
  const descriptionText =
    typeof tool?.description === "string" && tool.description && tool.description !== toolTitle
      ? tool.description
      : undefined;
  const toolApprovalOptions = useMemo(
    () => (isQuestion ? null : resolveToolApprovalOptions(p.options)),
    [isQuestion, p.options],
  );
  const toolApprovalParameters = useMemo<ToolApprovalParameter[]>(() => {
    const params: ToolApprovalParameter[] = [];
    if (commandText) {
      params.push({
        id: "command",
        label: "命令",
        value: <CommandPreviewValue command={commandText} />,
      });
    }
    if (pathText) {
      params.push({
        id: "path",
        label: "路径",
        value: pathText,
      });
    }
    if (opsRisk?.rollbackHint) {
      params.push({
        id: "rollback",
        label: "回滚建议",
        value: opsRisk.rollbackHint,
      });
    }
    return params;
  }, [commandText, pathText, opsRisk?.rollbackHint]);

  const fullTitle = `【安全授权】执行 ${kindPrefix}${toolTitle}`;
  const titleIsLong = isLongPreviewText(fullTitle).isLong;
  const remainingTtl = formatRemainingPermissionTtl(p.expiresAt, nowMs);
  const isPersisted = p.persistenceState === "persisted";
  const pendingBadgeLabel = isPersisted
    ? remainingTtl
      ? `跨重启保留 · ${remainingTtl}`
      : "跨重启保留"
    : remainingTtl
      ? `待确认 · ${remainingTtl}`
      : "等待授权";
  const allowOnceLabel = toolApprovalOptions?.allowOnce
    ? normalizePermissionOptionLabel(
        toolApprovalOptions.allowOnce.name,
        toolApprovalOptions.allowOnce.kind,
      )
    : "允许一次";
  const allowAlwaysLabel = toolApprovalOptions?.allowAlways
    ? normalizePermissionOptionLabel(
        toolApprovalOptions.allowAlways.name,
        toolApprovalOptions.allowAlways.kind,
      )
    : "本会话始终允许";
  const denyLabel = toolApprovalOptions?.reject
    ? normalizePermissionOptionLabel(
        toolApprovalOptions.reject.name,
        toolApprovalOptions.reject.kind,
      )
    : "拒绝";
  const displayToolSubtitle =
    toolName && toolName !== toolKind && toolName !== toolTitle ? toolName : undefined;

  const handlePermissionDecision = (
    optionId: string | null,
    label: string,
    optionKind?: string,
  ) => {
    if (opsRisk?.requiresConfirmTap && optionId && !isRejectChoice(optionId, optionKind)) {
      setPendingHighRiskChoice({ optionId, label });
      return;
    }
    setPendingHighRiskChoice(null);
    onRespond(p, optionId);
  };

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
    <fieldset
      disabled={busy}
      aria-busy={busy}
      data-persistence-state={p.persistenceState ?? "live"}
      className="min-w-0 space-y-1.5"
    >
      {opsRisk && (
        <div
          role="alert"
          data-ops-risk={opsRisk.level}
          className={
            isHighRisk
              ? "space-y-0.5 rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
              : "space-y-0.5 rounded-xl border border-warning/40 bg-warning/10 px-3 py-1.5 text-xs text-warning"
          }
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <TriangleAlert className="size-3.5 shrink-0" />
            <span className="font-semibold">
              {isHighRisk ? "高危运维操作" : "中危运维提醒"}：{opsRisk.actionLabel}
            </span>
            {opsRisk.targetHost && (
              <span className="inline-flex items-center gap-1 rounded border border-border bg-card/80 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                <Server className="size-3 shrink-0 text-muted-foreground" />
                {opsRisk.targetHost}
              </span>
            )}
          </div>
          <div className="text-[11.5px] leading-snug text-foreground/90">
            <span className="font-medium text-muted-foreground">影响范围：</span>
            {opsRisk.impactScope}
          </div>
        </div>
      )}

      {p.securityWarning && (p.securityWarning.title || p.securityWarning.message) && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
        >
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
          <div className="space-y-0.5">
            {p.securityWarning.title && (
              <div className="font-semibold">{p.securityWarning.title}</div>
            )}
            {p.securityWarning.message && (
              <div className="leading-snug">
                <CollapsiblePermissionText text={p.securityWarning.message} />
              </div>
            )}
          </div>
        </div>
      )}

      {toolApprovalOptions ? (
        <ToolApproval
          compact
          tool={displayToolSubtitle}
          title={<CollapsiblePermissionText text={fullTitle} testId="toggle-permission-title" />}
          description={descriptionText ? <CollapsiblePermissionText text={descriptionText} /> : undefined}
          parameters={toolApprovalParameters}
          defaultOpen={toolApprovalParameters.length > 0 && !isHighRisk && !titleIsLong}
          status={busy ? "approving" : "pending"}
          labels={{
            viewDetails: "查看参数详情",
            allowOnce: allowOnceLabel,
            alwaysAllow: allowAlwaysLabel,
            deny: denyLabel,
            pending: pendingBadgeLabel,
            approving: "提交中…",
            approved: "已批准",
            denied: "已拒绝",
            running: "执行中",
            complete: "已完成",
            error: "失败",
          }}
          onApprove={
            toolApprovalOptions.allowOnce
              ? () =>
                  handlePermissionDecision(
                    toolApprovalOptions.allowOnce!.optionId,
                    allowOnceLabel,
                    toolApprovalOptions.allowOnce!.kind,
                  )
              : undefined
          }
          onAlwaysAllow={
            toolApprovalOptions.allowAlways
              ? () =>
                  handlePermissionDecision(
                    toolApprovalOptions.allowAlways!.optionId,
                    allowAlwaysLabel,
                    toolApprovalOptions.allowAlways!.kind,
                  )
              : undefined
          }
          onDeny={() =>
            handlePermissionDecision(
              toolApprovalOptions.reject?.optionId ?? null,
              denyLabel,
              toolApprovalOptions.reject?.kind ?? "reject_once",
            )
          }
          className="w-full border-border bg-card shadow-lg"
        />
      ) : (
        <div className="space-y-1">
          {(isPersisted || remainingTtl) && (
            <div className="flex items-center justify-end gap-1 px-1 font-mono text-[11px] tabular-nums text-warning">
              <Clock className="size-3 shrink-0" />
              <span>{pendingBadgeLabel}</span>
            </div>
          )}
          <ApprovalCard
            externallyManaged
            showDismissButton={false}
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
        </div>
      )}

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

      {suggestedRule && onRememberPermissionRule && (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-1.5 text-xs">
          <span className="truncate text-muted-foreground">
            快捷规则：<span className="font-mono text-foreground">{suggestedRule.pattern}</span>
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => onRememberPermissionRule(p, suggestedRule)}
            className="h-7 gap-1 text-xs shrink-0"
          >
            <ShieldCheck className="size-3.5 text-success" />
            {suggestedRule.label}
          </Button>
        </div>
      )}
    </fieldset>
  );
}
