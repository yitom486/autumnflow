import { randomUUID } from "node:crypto";
import type {
  AcpElicitationCompleteNotification,
  AcpElicitationResponse,
  AcpPermissionOutcome,
} from "@yitom/acp-client";
import { analyzePermissionOpsRisk } from "../../shared/ops-risk";
import {
  toStrictJson,
  type PendingElicitationState,
  type PendingPermissionState,
} from "../../shared/durable-types";
import type { AutumnFlowDurableKernel } from "../durable";
import type { RuntimeElicitationHandler, RuntimePermissionHandler } from "./agent-runtime";

interface PendingPermissionResolver {
  permissionId: string;
  conversationId: number;
  agentId: string;
  sessionId: string;
  resolve: (outcome: AcpPermissionOutcome) => void;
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

function resolvePermissionTimeoutMs(): number {
  const raw = process.env.ACP_PERMISSION_TIMEOUT_MS;
  if (!raw) return 300_000;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 300_000;
}

export interface InteractionBrokerDeps {
  kernel: AutumnFlowDurableKernel;
  resolveConversationId: (agentId: string, sessionId: string | undefined) => number | null;
}

/**
 * Coordinates in-flight ACP permission & elicitation requests with Durable
 * `PendingInteractionsDoc`, supporting multi-window Chord resolution and clean
 * abort/cancellation semantics.
 */
export class InteractionBroker {
  private readonly kernel: AutumnFlowDurableKernel;
  private readonly resolveConversationId: InteractionBrokerDeps["resolveConversationId"];
  private readonly pendingPermissions = new Map<string, PendingPermissionResolver>();
  private readonly pendingElicitations = new Map<string, PendingElicitationResolver>();

  constructor(deps: InteractionBrokerDeps) {
    this.kernel = deps.kernel;
    this.resolveConversationId = deps.resolveConversationId;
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
    const requestKind = payload.kind === "question" ? "question" : "permission";
    const securityWarning = payload.securityWarning
      ? {
          title: payload.securityWarning.title ?? null,
          message: payload.securityWarning.message ?? null,
        }
      : null;
    const opsRisk = analyzePermissionOpsRisk({
      title:
        (typeof toolRec?.title === "string" && toolRec.title) ||
        (typeof toolRec?.name === "string" && toolRec.name) ||
        permissionId,
      kind: typeof toolRec?.kind === "string" ? toolRec.kind : null,
      requestKind,
      rawInput: toolRec?.rawInput ?? toolRec,
      locations: Array.isArray(toolRec?.locations)
        ? (toolRec.locations as ReadonlyArray<{ path?: unknown }>)
        : null,
      securityWarning,
    });

    const state: PendingPermissionState = {
      permissionId,
      agentId,
      sessionId,
      kind: requestKind,
      nonAutoApprovable: Boolean(payload.nonAutoApprovable) || opsRisk?.level === "high",
      securityWarning,
      opsRisk,
      toolCall: toStrictJson(rawToolCall),
      options: Array.isArray(payload.params.options)
        ? payload.params.options.map((opt) => toStrictJson(opt))
        : [],
      createdAt: this.kernel.now(),
    };

    await this.kernel.addPermission(convId, state);

    return new Promise<AcpPermissionOutcome>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (outcome: AcpPermissionOutcome) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        payload.signal.removeEventListener("abort", onAbort);
        this.pendingPermissions.delete(permissionId);
        void this.kernel.removePermission(convId, permissionId).catch(() => {});
        resolve(outcome);
      };

      const onAbort = () => finish({ outcome: "cancelled" });
      if (payload.signal.aborted) {
        finish({ outcome: "cancelled" });
        return;
      }
      payload.signal.addEventListener("abort", onAbort, { once: true });

      const timeoutMs = resolvePermissionTimeoutMs();
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          finish({ outcome: "cancelled" });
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

  cancelPendingForConversation(conversationId: number): void {
    for (const [, pending] of [...this.pendingPermissions.entries()]) {
      if (pending.conversationId === conversationId) {
        pending.resolve({ outcome: "cancelled" });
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

  cancelPendingForAgent(agentId: string): void {
    for (const [permId, pending] of [...this.pendingPermissions.entries()]) {
      if (pending.agentId === agentId) {
        this.pendingPermissions.delete(permId);
        pending.resolve({ outcome: "cancelled" });
        void this.kernel.removePermission(pending.conversationId, permId).catch(() => {});
      }
    }
    for (const [elicitId, pending] of [...this.pendingElicitations.entries()]) {
      if (pending.agentId === agentId) {
        this.pendingElicitations.delete(elicitId);
        pending.resolve({ action: "cancel" });
        void this.kernel.removeElicitation(pending.conversationId, elicitId).catch(() => {});
      }
    }
  }

  clear(): void {
    this.pendingPermissions.clear();
    this.pendingElicitations.clear();
  }
}
