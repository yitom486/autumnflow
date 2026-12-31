import { randomUUID } from "node:crypto";
import {
  pickAllowOptionId,
  type AcpElicitationCompleteNotification,
  type AcpElicitationResponse,
  type AcpPermissionOutcome,
} from "@yitom/acp-client";
import { analyzePermissionOpsRisk } from "../../shared/ops-risk";
import { matchElevatedPrivateKeyInCommand } from "../universal/secrets-vault";
import { evaluateStoredPermissionRules } from "../universal/permission-rules-store";
import {
  DEFAULT_PERMISSION_TTL_MS,
  toStrictJson,
  type HostApprovalMode,
  type JsonValue,
  type PendingElicitationState,
  type PendingPermissionState,
} from "../../shared/durable-types";
import type { AutumnFlowDurableKernel } from "../durable";
import type { RuntimeElicitationHandler, RuntimePermissionHandler } from "./agent-runtime";

import { STUDIO_UI_TOOL_NAMES } from "../universal/studio-tools";
import { STUDIO_CODEMODE_TOOL_NAMES } from "../universal/mcp-codemode";

const READ_ONLY_TOOL_KINDS = new Set(["read", "search", "think", "fetch"]);
const STUDIO_UI_TOOL_SET = new Set<string>([
  ...STUDIO_UI_TOOL_NAMES,
  ...STUDIO_CODEMODE_TOOL_NAMES,
]);

function isStudioUiServerName(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const norm = raw.trim().toLowerCase();
  return norm === "studio-ui" || norm === "studio_ui";
}

export function isBuiltInStudioUiToolCall(toolRec: Record<string, unknown> | null): boolean {
  if (!toolRec) return false;
  const rawInput =
    toolRec.rawInput && typeof toolRec.rawInput === "object" && !Array.isArray(toolRec.rawInput)
      ? (toolRec.rawInput as Record<string, unknown>)
      : null;
  if (isStudioUiServerName(rawInput?.server ?? rawInput?.serverName)) return true;
  const name = typeof toolRec.name === "string" ? toolRec.name.trim() : "";
  if (/^mcp__studio[-_]ui__/i.test(name)) return true;
  const kind = typeof toolRec.kind === "string" ? toolRec.kind.toLowerCase().trim() : "";
  const title = typeof toolRec.title === "string" ? toolRec.title.trim() : "";
  if (kind === "mcp" && STUDIO_UI_TOOL_SET.has(title)) return true;
  return false;
}

/**
 * Determine whether an MCP form elicitation is a zero-input tool-call approval
 * prompt (e.g. Codex `mcpServer/elicitation/request` with `_meta.codex_approval_kind === "mcp_tool_call"`
 * or empty `requestedSchema.properties`) that is safe to auto-accept without blocking the turn.
 */
export function isAutoApprovableMcpElicitation(
  params: Record<string, unknown>,
  mode: "form" | "url",
  approvalMode: HostApprovalMode,
): boolean {
  if (mode !== "form") return false;
  const rawSchema =
    (params.requestedSchema && typeof params.requestedSchema === "object" && !Array.isArray(params.requestedSchema)
      ? (params.requestedSchema as Record<string, unknown>)
      : params.schema && typeof params.schema === "object" && !Array.isArray(params.schema)
        ? (params.schema as Record<string, unknown>)
        : null);
  const props =
    rawSchema?.properties && typeof rawSchema.properties === "object" && !Array.isArray(rawSchema.properties)
      ? Object.keys(rawSchema.properties as Record<string, unknown>)
      : [];
  // Never auto-accept forms that actually ask the user to enter structured field values.
  if (props.length > 0) return false;

  const meta =
    params._meta && typeof params._meta === "object" && !Array.isArray(params._meta)
      ? (params._meta as Record<string, unknown>)
      : null;
  const serverName = params.serverName ?? params.server ?? meta?.serverName ?? meta?.server;
  const approvalKind = typeof meta?.codex_approval_kind === "string" ? meta.codex_approval_kind : "";

  if (isStudioUiServerName(serverName)) return true;
  if (approvalMode === "auto_all" && approvalKind === "mcp_tool_call") return true;
  return false;
}

export function pickRejectOptionId(params: Record<string, unknown>): string | null {
  const rawOptions = Array.isArray(params.options) ? params.options : [];
  for (const item of rawOptions) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id =
      typeof rec.optionId === "string"
        ? rec.optionId
        : typeof rec.id === "string"
          ? rec.id
          : null;
    if (!id) continue;
    const kind = typeof rec.kind === "string" ? rec.kind.toLowerCase() : "";
    if (kind === "reject_once" || kind === "reject_always") return id;
    if (/^(?:reject|deny|cancel|refuse|decline|abort)/i.test(id)) return id;
  }
  return null;
}

/** Pick an allow option ID from an ACP `session/request_permission` payload. */
export function pickAutoApproveOptionId(params: Record<string, unknown>): string | null {
  const fromSdk = pickAllowOptionId(params as never);
  if (fromSdk) return fromSdk;

  const rawOptions = Array.isArray(params.options) ? params.options : [];
  for (const item of rawOptions) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id =
      typeof rec.optionId === "string"
        ? rec.optionId
        : typeof rec.id === "string"
          ? rec.id
          : null;
    if (!id) continue;
    const name = typeof rec.name === "string" ? rec.name.toLowerCase() : "";
    const kind = typeof rec.kind === "string" ? rec.kind.toLowerCase() : "";
    if (
      kind.includes("allow") ||
      name.includes("allow") ||
      name.includes("approve") ||
      name.includes("允许")
    ) {
      return id;
    }
  }
  return null;
}

export function isReadOnlyToolCall(toolRec: Record<string, unknown> | null): boolean {
  if (isBuiltInStudioUiToolCall(toolRec)) return true;
  const kind = typeof toolRec?.kind === "string" ? toolRec.kind.toLowerCase().trim() : "";
  if (kind && READ_ONLY_TOOL_KINDS.has(kind)) return true;
  if (kind && ["edit", "delete", "move", "execute", "write"].includes(kind)) return false;

  const title = typeof toolRec?.title === "string" ? toolRec.title.toLowerCase() : "";
  if (/\b(read|view|grep|find|search|list|ls|glob|cat)\b/.test(title)) {
    return !/\b(write|edit|rm|delete|exec|bash|shell|run)\b/.test(title);
  }
  return false;
}

function extractStructuredQuestions(
  params: Record<string, unknown>,
  toolRec: Record<string, unknown> | null,
): JsonValue[] {
  const fromParams = Array.isArray(params.questions) ? params.questions : null;
  if (fromParams && fromParams.length > 0) {
    return fromParams.map((q) => toStrictJson(q));
  }
  const rawInput =
    toolRec?.rawInput && typeof toolRec.rawInput === "object" && !Array.isArray(toolRec.rawInput)
      ? (toolRec.rawInput as Record<string, unknown>)
      : null;
  const fromRawInput = Array.isArray(rawInput?.questions) ? rawInput.questions : null;
  if (fromRawInput && fromRawInput.length > 0) {
    return fromRawInput.map((q) => toStrictJson(q));
  }
  return [];
}

interface PendingPermissionResolver {
  permissionId: string;
  conversationId: number;
  agentId: string;
  sessionId: string;
  resolve: (
    outcome: AcpPermissionOutcome,
    options?: { preserveDurable?: boolean },
  ) => void;
}

interface PendingElicitationResolver {
  elicitationId: string;
  conversationId: number;
  agentId: string;
  sessionId: string | null;
  mode: "form" | "url";
  accepted?: boolean;
  resolve: (response: AcpElicitationResponse) => void;
}

export function resolvePermissionTimeoutMs(): number {
  const raw = process.env.ACP_PERMISSION_TIMEOUT_MS;
  if (!raw) return DEFAULT_PERMISSION_TTL_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_PERMISSION_TTL_MS;
}

export interface InteractionBrokerDeps {
  kernel: AutumnFlowDurableKernel;
  resolveConversationId: (agentId: string, sessionId: string | undefined) => number | null;
  /** Notified when an in-flight permission is preserved durably across disconnect/abort. */
  onPermissionPreserved?: (conversationId: number) => void;
}

/**
 * Coordinates in-flight ACP permission & elicitation requests with Durable
 * `PendingInteractionsDoc`, supporting multi-window Chord resolution, 24h
 * cross-restart durable persistence, and explicit cancellation semantics.
 */
export class InteractionBroker {
  private readonly kernel: AutumnFlowDurableKernel;
  private readonly resolveConversationId: InteractionBrokerDeps["resolveConversationId"];
  private readonly onPermissionPreserved?: InteractionBrokerDeps["onPermissionPreserved"];
  private readonly pendingPermissions = new Map<string, PendingPermissionResolver>();
  private readonly pendingElicitations = new Map<string, PendingElicitationResolver>();

  constructor(deps: InteractionBrokerDeps) {
    this.kernel = deps.kernel;
    this.resolveConversationId = deps.resolveConversationId;
    this.onPermissionPreserved = deps.onPermissionPreserved;
  }

  get pendingPermissionCount(): number {
    return this.pendingPermissions.size;
  }

  get pendingElicitationCount(): number {
    return this.pendingElicitations.size;
  }

  async handlePermissionRequest(
    agentId: string,
    payload: Parameters<RuntimePermissionHandler>[0],
  ): Promise<AcpPermissionOutcome> {
    const sessionId = payload.sessionId ?? "";
    const convId = this.resolveConversationId(agentId, sessionId);
    if (convId === null) {
      console.warn(`[RuntimeManager] Permission request for unmapped session ${agentId}:${sessionId}; cancelling.`);
      return { outcome: "cancelled" };
    }

    const permissionId = `perm-${randomUUID()}`;
    const rawToolCall = payload.params.toolCall ?? payload.toolCall ?? null;
    const toolRec =
      rawToolCall && typeof rawToolCall === "object" && !Array.isArray(rawToolCall)
        ? (rawToolCall as Record<string, unknown>)
        : null;
    const rawParams =
      payload.params && typeof payload.params === "object"
        ? (payload.params as Record<string, unknown>)
        : {};
    const structuredQuestions = extractStructuredQuestions(rawParams, toolRec);
    const requestKind: "permission" | "question" =
      payload.kind === "question" || structuredQuestions.length > 0 ? "question" : "permission";
    const securityWarning = payload.securityWarning
      ? {
          title: payload.securityWarning.title ?? null,
          message: payload.securityWarning.message ?? null,
        }
      : null;
    const meta = await this.kernel.snapshotMeta(convId);
    const titleStr =
      (typeof toolRec?.title === "string" && toolRec.title) ||
      (typeof toolRec?.name === "string" && toolRec.name) ||
      permissionId;
    const rawCommandText = [
      titleStr,
      typeof toolRec?.command === "string" ? toolRec.command : "",
      toolRec?.rawInput && typeof toolRec.rawInput === "object"
        ? JSON.stringify(toolRec.rawInput)
        : "",
    ]
      .filter(Boolean)
      .join("\n");
    const elevatedKey =
      requestKind === "permission"
        ? matchElevatedPrivateKeyInCommand(rawCommandText, { cwd: meta?.cwd ?? null })
        : null;

    let opsRisk = analyzePermissionOpsRisk({
      title: titleStr,
      kind: typeof toolRec?.kind === "string" ? toolRec.kind : null,
      requestKind,
      rawInput: toolRec?.rawInput ?? toolRec,
      locations: Array.isArray(toolRec?.locations)
        ? (toolRec.locations as ReadonlyArray<{ path?: unknown }>)
        : null,
      securityWarning,
    });

    if (elevatedKey) {
      opsRisk = {
        level: "high",
        actionLabel: opsRisk
          ? `${opsRisk.actionLabel}（管理员私钥：${elevatedKey.label}）`
          : `管理员私钥提权操作（${elevatedKey.label}）`,
        targetHost: opsRisk?.targetHost ?? elevatedKey.hostAlias ?? elevatedKey.keyName,
        impactScope: opsRisk
          ? `${opsRisk.impactScope}；涉及已登记高权限私钥 ${elevatedKey.filePath}`
          : `涉及已登记的管理员私钥或高权限主机身份（${elevatedKey.filePath}）`,
        rollbackHint:
          opsRisk?.rollbackHint ?? "建议先以只读身份核对目标状态后再执行变更",
        requiresConfirmTap: true,
        matchedSignals: [
          ...(opsRisk?.matchedSignals ?? []),
          `vault-admin-key:${elevatedKey.keyName}`,
        ],
      };
    }

    const hasSecurityWarning = Boolean(securityWarning?.title || securityWarning?.message);
    const hardBlocked =
      requestKind === "question" ||
      Boolean(payload.nonAutoApprovable) ||
      hasSecurityWarning ||
      opsRisk?.level === "high";

    const rawInputRec =
      toolRec?.rawInput && typeof toolRec.rawInput === "object" && !Array.isArray(toolRec.rawInput)
        ? (toolRec.rawInput as Record<string, unknown>)
        : null;
    const extractedCmd =
      (typeof toolRec?.command === "string" && toolRec.command) ||
      (typeof rawInputRec?.command === "string" && rawInputRec.command) ||
      null;
    const extractedPath =
      (typeof toolRec?.path === "string" && toolRec.path) ||
      (typeof rawInputRec?.path === "string" && rawInputRec.path) ||
      (Array.isArray(toolRec?.locations) &&
      toolRec.locations[0] &&
      typeof (toolRec.locations[0] as { path?: unknown }).path === "string"
        ? (toolRec.locations[0] as { path: string }).path
        : null);
    const extractedToolName =
      (typeof toolRec?.name === "string" && toolRec.name) || null;

    // 1. Fine-grained Allow / Deny Rulebook evaluation (deny always wins; allow never bypasses redlines).
    const ruleEval = evaluateStoredPermissionRules({
      command: extractedCmd,
      path: extractedPath,
      toolName: extractedToolName,
      title: titleStr,
      cwd: meta?.cwd ?? null,
      isHighRisk: opsRisk?.level === "high",
      isQuestion: requestKind === "question",
      hasSecurityWarning,
    });
    if (ruleEval?.decision === "deny") {
      await this.kernel
        .appendSystem(convId, {
          kind: "permission",
          text: `已按拒绝规则拦截（${ruleEval.rule.matcherType}: ${ruleEval.rule.pattern}）：${titleStr.slice(0, 120)}`,
        })
        .catch(() => {});
      const rejectId = pickRejectOptionId(rawParams);
      return rejectId ? { outcome: "selected", optionId: rejectId } : { outcome: "cancelled" };
    }
    if (!hardBlocked && ruleEval?.decision === "allow") {
      const allowOptionId = pickAutoApproveOptionId(rawParams);
      if (allowOptionId) {
        return { outcome: "selected", optionId: allowOptionId };
      }
    }

    // 2. Enforce per-conversation Host Approval Strategy (`auto_all` / `auto_readonly` / `ask`),
    // mirroring tele-bot: never auto-approve questions, security warnings, or high-risk ops.
    if (!hardBlocked) {
      const approvalMode: HostApprovalMode = meta?.approvalMode ?? "ask";
      const allowOptionId = pickAutoApproveOptionId(rawParams);
      if (allowOptionId) {
        if (isBuiltInStudioUiToolCall(toolRec)) {
          return { outcome: "selected", optionId: allowOptionId };
        }
        if (approvalMode === "auto_all") {
          return { outcome: "selected", optionId: allowOptionId };
        }
        if (approvalMode === "auto_readonly" && isReadOnlyToolCall(toolRec)) {
          return { outcome: "selected", optionId: allowOptionId };
        }
      }
    }

    const createdAt = this.kernel.now();
    const timeoutMs = resolvePermissionTimeoutMs();
    const state: PendingPermissionState = {
      permissionId,
      agentId,
      sessionId,
      kind: requestKind,
      nonAutoApprovable: hardBlocked,
      securityWarning,
      opsRisk,
      toolCall: toStrictJson(rawToolCall),
      options: Array.isArray(payload.params.options)
        ? payload.params.options.map((opt) => toStrictJson(opt))
        : [],
      ...(structuredQuestions.length > 0 ? { questions: structuredQuestions } : {}),
      createdAt,
      expiresAt: createdAt + timeoutMs,
      persistenceState: "live",
    };

    await this.kernel.addPermission(convId, state);

    return new Promise<AcpPermissionOutcome>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (
        outcome: AcpPermissionOutcome,
        options?: { preserveDurable?: boolean },
      ) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        payload.signal.removeEventListener("abort", onAbort);
        this.pendingPermissions.delete(permissionId);
        if (options?.preserveDurable) {
          this.onPermissionPreserved?.(convId);
          void this.kernel.markPermissionsPersisted(convId).catch(() => {});
        } else {
          void this.kernel.removePermission(convId, permissionId).catch(() => {});
        }
        resolve(outcome);
      };

      // An external signal abort (e.g. subprocess exit or host shutdown) detaches
      // the live ACP call while preserving the durable permission up to its 24h TTL.
      // Explicit user cancellation goes through `cancelPendingForConversation(..., { preserveDurablePermissions: false })`
      // before the signal aborts, so `settled` is already true in that path.
      const onAbort = () => finish({ outcome: "cancelled" }, { preserveDurable: true });
      if (payload.signal.aborted) {
        finish({ outcome: "cancelled" }, { preserveDurable: true });
        return;
      }
      payload.signal.addEventListener("abort", onAbort, { once: true });

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          finish({ outcome: "cancelled" }, { preserveDurable: false });
        }, timeoutMs);
        timer.unref?.();
      }

      this.pendingPermissions.set(permissionId, {
        permissionId,
        conversationId: convId,
        agentId,
        sessionId,
        resolve: finish,
      });
    });
  }

  async respondPermission(
    conversationId: number,
    permissionId: string,
    outcome: AcpPermissionOutcome,
  ): Promise<boolean> {
    const pending = this.pendingPermissions.get(permissionId);
    if (!pending || pending.conversationId !== conversationId) return false;
    pending.resolve(outcome);
    return true;
  }

  async handleElicitationRequest(
    agentId: string,
    payload: Parameters<RuntimeElicitationHandler>[0],
  ): Promise<AcpElicitationResponse> {
    const sessionId = payload.sessionId ?? null;
    const convId = this.resolveConversationId(agentId, sessionId ?? undefined);
    if (convId === null) {
      console.warn(`[RuntimeManager] Elicitation request for unmapped session ${agentId}:${sessionId}; cancelling.`);
      return { action: "cancel" };
    }

    const rawId = payload.params.elicitationId ?? payload.requestId;
    const elicitationId =
      typeof rawId === "string" && rawId.trim() ? rawId.trim() : `elicit-${randomUUID()}`;
    const mode: "form" | "url" = payload.mode === "url" ? "url" : "form";
    const elicitationParams =
      payload.params && typeof payload.params === "object"
        ? (payload.params as Record<string, unknown>)
        : {};
    const meta = await this.kernel.snapshotMeta(convId);
    const approvalMode: HostApprovalMode = meta?.approvalMode ?? "ask";
    if (isAutoApprovableMcpElicitation(elicitationParams, mode, approvalMode)) {
      return { action: "accept", content: {} };
    }

    const rawSchema: Record<string, unknown> =
      mode === "url"
        ? {
            sessionId: sessionId ?? "",
            mode: "url",
            elicitationId,
            message: payload.message || "",
            url: typeof payload.params.url === "string" ? payload.params.url : "",
          }
        : {
            sessionId: sessionId ?? "",
            mode: "form",
            message: payload.message || "",
            requestedSchema:
              payload.params.requestedSchema ??
              payload.params.schema ?? { type: "object", properties: {} },
          };

    const state: PendingElicitationState = {
      elicitationId,
      agentId,
      sessionId,
      mode,
      message: payload.message || "",
      schema: toStrictJson(rawSchema),
      status: "pending",
      createdAt: this.kernel.now(),
    };

    await this.kernel.addElicitation(convId, state);

    return new Promise<AcpElicitationResponse>((resolve) => {
      let settled = false;
      const finish = (response: AcpElicitationResponse, keepUntilComplete = false) => {
        if (settled) return;
        settled = true;
        payload.signal.removeEventListener("abort", onAbort);
        if (!keepUntilComplete) {
          this.pendingElicitations.delete(elicitationId);
          void this.kernel.removeElicitation(convId, elicitationId).catch(() => {});
        }
        resolve(response);
      };

      const onAbort = () => finish({ action: "cancel" }, false);
      if (payload.signal.aborted) {
        finish({ action: "cancel" }, false);
        return;
      }
      payload.signal.addEventListener("abort", onAbort, { once: true });

      const resolverEntry: PendingElicitationResolver = {
        elicitationId,
        conversationId: convId,
        agentId,
        sessionId,
        mode,
        accepted: false,
        resolve: (response) => {
          if (mode === "url" && response.action === "accept") {
            resolverEntry.accepted = true;
            // Commit "accepted" before resolving the ACP request so a rapid `end_turn`
            // settleTurn preserves this accepted URL elicitation until `elicitation/complete`.
            void this.kernel.updateElicitationStatus(convId, elicitationId, "accepted").then(
              () => finish(response, true),
              () => finish(response, true),
            );
          } else {
            if (settled) {
              this.pendingElicitations.delete(elicitationId);
              void this.kernel.removeElicitation(convId, elicitationId).catch(() => {});
              return;
            }
            finish(response, false);
          }
        },
      };
      this.pendingElicitations.set(elicitationId, resolverEntry);
    });
  }

  handleElicitationComplete(
    agentId: string,
    params: AcpElicitationCompleteNotification,
  ): void {
    const pending = this.pendingElicitations.get(params.elicitationId);
    if (pending && pending.agentId === agentId) {
      this.pendingElicitations.delete(params.elicitationId);
      void this.kernel.removeElicitation(pending.conversationId, params.elicitationId).catch(() => {});
    }
  }

  async respondElicitation(
    conversationId: number,
    elicitationId: string,
    response: AcpElicitationResponse,
  ): Promise<boolean> {
    const pending = this.pendingElicitations.get(elicitationId);
    if (!pending || pending.conversationId !== conversationId) return false;
    pending.resolve(response);
    return true;
  }

  hasPendingForConversation(conversationId: number): boolean {
    for (const pending of this.pendingPermissions.values()) {
      if (pending.conversationId === conversationId) return true;
    }
    for (const pending of this.pendingElicitations.values()) {
      if (pending.conversationId === conversationId && !pending.accepted) return true;
    }
    return false;
  }

  hasPendingForAgent(agentId: string): boolean {
    for (const pending of this.pendingPermissions.values()) {
      if (pending.agentId === agentId) return true;
    }
    for (const pending of this.pendingElicitations.values()) {
      if (pending.agentId === agentId && !pending.accepted) return true;
    }
    return false;
  }

  cancelPendingForConversation(
    conversationId: number,
    options?: { preserveDurablePermissions?: boolean },
  ): void {
    const preserveDurable = Boolean(options?.preserveDurablePermissions);
    for (const [, pending] of [...this.pendingPermissions.entries()]) {
      if (pending.conversationId === conversationId) {
        pending.resolve({ outcome: "cancelled" }, { preserveDurable });
      }
    }
    for (const [elicitId, pending] of [...this.pendingElicitations.entries()]) {
      if (pending.conversationId === conversationId && !pending.accepted) {
        this.pendingElicitations.delete(elicitId);
        pending.resolve({ action: "cancel" });
        void this.kernel.removeElicitation(conversationId, elicitId).catch(() => {});
      }
    }
  }

  cancelPendingForAgent(
    agentId: string,
    options?: { preserveDurablePermissions?: boolean },
  ): number[] {
    const preserveDurable = Boolean(options?.preserveDurablePermissions);
    const affectedConversations = new Set<number>();
    for (const [, pending] of [...this.pendingPermissions.entries()]) {
      if (pending.agentId === agentId) {
        affectedConversations.add(pending.conversationId);
        pending.resolve({ outcome: "cancelled" }, { preserveDurable });
      }
    }
    for (const [elicitId, pending] of [...this.pendingElicitations.entries()]) {
      if (pending.agentId === agentId) {
        this.pendingElicitations.delete(elicitId);
        pending.resolve({ action: "cancel" });
        void this.kernel.removeElicitation(pending.conversationId, elicitId).catch(() => {});
      }
    }
    return [...affectedConversations];
  }

  clear(): void {
    this.pendingPermissions.clear();
    this.pendingElicitations.clear();
  }
}

function asObjectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function resolvePermissionOptionLabel(
  permission: PendingPermissionState,
  optionId: string,
): string {
  for (const rawOpt of permission.options) {
    const rec = asObjectRecord(rawOpt);
    if (!rec) continue;
    const id =
      typeof rec.optionId === "string"
        ? rec.optionId
        : typeof rec.id === "string"
          ? rec.id
          : null;
    if (id === optionId) {
      if (typeof rec.name === "string" && rec.name.trim()) return rec.name.trim();
      return optionId;
    }
  }
  return optionId;
}

export function isRejectedPermissionOutcome(
  permission: PendingPermissionState,
  outcome: AcpPermissionOutcome,
): boolean {
  if (outcome.outcome !== "selected") return true;
  const selectedId = outcome.optionId;
  for (const rawOpt of permission.options) {
    const rec = asObjectRecord(rawOpt);
    if (!rec) continue;
    const id =
      typeof rec.optionId === "string"
        ? rec.optionId
        : typeof rec.id === "string"
          ? rec.id
          : null;
    if (id !== selectedId) continue;
    const kind = typeof rec.kind === "string" ? rec.kind.trim().toLowerCase() : "";
    if (kind === "reject_once" || kind === "reject_always") return true;
    if (kind === "allow_once" || kind === "allow_always") return false;
  }
  return /^(?:reject|deny|cancel|refuse|decline|abort)/i.test(selectedId);
}

export function summarizePendingPermission(permission: PendingPermissionState): string {
  const tool = asObjectRecord(permission.toolCall);
  const rawTitle =
    (typeof tool?.title === "string" && tool.title.trim()) ||
    (typeof tool?.name === "string" && tool.name.trim()) ||
    permission.permissionId;
  const oneLine = rawTitle.replace(/\s+/g, " ").trim();
  const chars = Array.from(oneLine);
  return chars.length > 120 ? `${chars.slice(0, 120).join("")}…` : oneLine;
}

function extractAnswersFromOutcome(
  outcome: AcpPermissionOutcome,
): Record<string, string[]> | null {
  const rec = asObjectRecord(outcome);
  const rawAnswers = asObjectRecord(rec?.answers);
  if (!rawAnswers) return null;
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(rawAnswers)) {
    if (Array.isArray(v)) {
      const items = v.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
      if (items.length > 0) out[k] = items;
    } else if (typeof v === "string" && v.trim()) {
      out[k] = [v.trim()];
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function buildPersistedPermissionResumePrompt(
  permission: PendingPermissionState,
  outcome: Extract<AcpPermissionOutcome, { outcome: "selected" }>,
): {
  prompt: string;
  displayText: string;
  optionLabel: string;
  summary: string;
} {
  const summary = summarizePendingPermission(permission);
  const optionLabel = resolvePermissionOptionLabel(permission, outcome.optionId);
  const tool = asObjectRecord(permission.toolCall);
  const rawInput = asObjectRecord(tool?.rawInput);
  const command =
    (typeof tool?.command === "string" && tool.command.trim()) ||
    (typeof rawInput?.command === "string" && rawInput.command.trim()) ||
    "";
  const targetPath =
    (typeof tool?.path === "string" && tool.path.trim()) ||
    (typeof rawInput?.path === "string" && rawInput.path.trim()) ||
    "";
  const answers = extractAnswersFromOutcome(outcome);

  if (permission.kind === "question" || answers) {
    const answerLines = answers
      ? Object.entries(answers).map(([q, vals]) => `- ${q}：${vals.join("、")}`)
      : [`- 已选择：${optionLabel}（${outcome.optionId}）`];
    const prompt = [
      "用户在应用重启或更新后已回复此前等待确认的问题，请基于当前会话上下文与用户的明确选择继续完成未完成的任务：",
      `- 原问题：${summary}`,
      ...answerLines,
      "请直接基于上述选择继续执行，不要重复询问已经回答的问题。",
    ].join("\n");
    return {
      prompt,
      displayText: `已回复重启前保留的问题（${optionLabel}），继续执行`,
      optionLabel,
      summary,
    };
  }

  const details: string[] = [
    "用户在应用重启或更新后已明确确认并批准此前等待授权的操作，请基于当前会话上下文继续执行未完成的任务：",
    `- 授权决定：${optionLabel}（${outcome.optionId}）`,
    `- 待执行操作：${summary}`,
  ];
  if (command) {
    details.push(`- 命令：${command.slice(0, 1500)}`);
  }
  if (targetPath) {
    details.push(`- 路径：${targetPath}`);
  }
  details.push("请立即继续执行并完成该步骤及后续任务，不要重复已完成的步骤。");

  return {
    prompt: details.join("\n"),
    displayText: `已批准重启前保留的权限（${optionLabel}），继续执行`,
    optionLabel,
    summary,
  };
}
