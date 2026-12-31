import { useCallback, useRef } from "react";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SessionItem } from "@/components/universal/Sidebar";
import type { SessionSettings } from "@/components/universal/SessionSettingsModal";
import { useSteerReceipts } from "@/hooks/useSteerReceipts";
import { useSlashCommands } from "@/hooks/useSlashCommands";
import type { StudioSessionView } from "@/hooks/useStudioSessionView";
import { withChordRef } from "@/lib/chord-client";
import { reportError } from "@/lib/error-bus";
import { formatGenerativeActionPrompt, type GenerativeCardAction } from "@/lib/present-result";
import { expandPromptCommand } from "@/lib/slash-commands";
import { isSameCwd } from "@/lib/threads";
import {
  findConfigOption,
  gitCreateWorktree,
  isAuthRequiredError,
  logoutAgent,
  type Attachment,
  type PendingElicitation,
  type PendingPermission,
} from "@/lib/universal-api";
import { savePermissionRule } from "@/lib/permission-rules-api";
import type { SuggestedPermissionRule } from "../../shared/permission-rules";
import { useStudioStore, sessionOf } from "@/stores/useStudioStore";
import { AgentRuntime, ConversationView } from "../../shared/contracts";
import {
  normalizeDurablePromptBlock,
  queuedSteerRequestId,
  toStrictJson,
  type BackgroundTaskItem,
  type DurableImage,
  type DurablePromptBlock,
  type HostApprovalMode,
  type JsonValue,
  type TrustedMcpRule,
} from "../../shared/durable-types";

function makeRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface UseStudioActionsOptions {
  activeConversationId: number | null;
  attachments: Attachment[];
  view: StudioSessionView;
  draftCodeMode: boolean;
  setDraftCodeMode: (enabled: boolean) => void;
  setSessionError: (err: string | null) => void;
  setSessionLoading: (loading: boolean) => void;
  setSystemBanner: (msg: string | null) => void;
}

/**
 * All Chord RPC mutations & orchestration handlers for Studio conversations,
 * runtimes, prompts, approvals, modes, and config options.
 */
export function useStudioActions({
  activeConversationId,
  attachments,
  view,
  draftCodeMode,
  setDraftCodeMode,
  setSessionError,
  setSessionLoading,
  setSystemBanner,
}: UseStudioActionsOptions) {
  const {
    autoSelectedRef,
    studioCatalog,
    convList,
    convView,
    agents,
    effectiveCwd,
    isStreaming,
    availableCommands,
    modes,
    configOptions,
    supportsCompaction,
    supportsSteeringInject,
  } = view;
  const { beginSteer, steerReceipts } = useSteerReceipts(activeConversationId);
  const sendChainRef = useRef<Promise<void>>(Promise.resolve());
  const formRequestIds = useRef(new WeakMap<object, string>());

  const pruneEmptyConversationIfNeeded = useCallback(
    (leavingConversationId: number | null | undefined, nextConversationId?: number | null) => {
      if (leavingConversationId == null || leavingConversationId === nextConversationId) return;
      const row = convList.catalog?.byId?.[String(leavingConversationId)];
      if (!row) return;
      if (
        row.origin !== "created" ||
        row.hasMessages !== false ||
        Boolean(row.title) ||
        row.running ||
        row.awaitingInteraction ||
        row.queuedCount > 0
      ) {
        return;
      }
      const st = useStudioStore.getState();
      const ui = sessionOf(st, String(leavingConversationId));
      if (ui.draft.trim().length > 0 || ui.attachments.length > 0) return;

      st.clearSessionUi(String(leavingConversationId));
      void window.autumnflow?.browser?.closeConversationTabs?.(leavingConversationId).catch(() => {});
      void convList.deleteConversation(leavingConversationId, false).catch(() => {});
    },
    [convList],
  );

  const handleSelectWorkspace = useCallback(
    (path: string, name?: string, openingConversationId?: number) => {
      const prevConvId = useStudioStore.getState().activeConversationId;
      const before = useStudioStore.getState().currentWorkspace;
      useStudioStore.getState().setWorkspace(path, name);
      const after = useStudioStore.getState().currentWorkspace;
      void studioCatalog.recordWorkspace(after || path, name ?? null).catch(() => {});

      if (after && (!before || !isSameCwd(before, after))) {
        // Sidebar immediately opens the requested conversation. Don't first
        // select (or prune on departure from) an unrelated recent conversation.
        if (openingConversationId != null) {
          pruneEmptyConversationIfNeeded(prevConvId, openingConversationId);
          return;
        }
        const activeAgent = useStudioStore.getState().activeAgentId;
        const rows = Object.values(convList.catalog?.byId ?? {})
          .filter((r) => r.origin !== "subagent" && r.agentId === activeAgent && isSameCwd(r.cwd, after))
          .sort((a, b) => (b.lastMessageAt ?? b.createdAt) - (a.lastMessageAt ?? a.createdAt));
        autoSelectedRef.current = true;
        const nextId = rows[0]?.conversationId ?? null;
        pruneEmptyConversationIfNeeded(prevConvId, nextId);
        if (rows[0]) {
          useStudioStore.getState().setActiveConversationId(rows[0].conversationId, {
            agentId: rows[0].agentId,
            sessionId: rows[0].externalSessionId,
          });
        } else {
          useStudioStore.getState().setActiveConversationId(null, { sessionId: null });
        }
      }
    },
    [studioCatalog, convList.catalog, autoSelectedRef, pruneEmptyConversationIfNeeded],
  );

  const handleConnect = useCallback(
    async (agentId?: string) => {
      const targetId = agentId || useStudioStore.getState().activeAgentId;
      useStudioStore.getState().setConnectingId(targetId);
      setSessionError(null);
      try {
        await withChordRef(AgentRuntime, { agentId: targetId }, (ref) =>
          ref.connect({ cwd: effectiveCwd }, BACKGROUND_CONTEXT),
        );
      } catch (err) {
        if (isAuthRequiredError(err)) {
          useStudioStore.getState().setAuthOk(targetId, false);
          useStudioStore.getState().setAuthOpen(true);
        } else {
          reportError("AgentConnect", err);
          setSessionError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        useStudioStore.getState().setConnectingId(null);
      }
    },
    [effectiveCwd, setSessionError],
  );

  const handleSelectAgent = useCallback(
    (agentId: string, _opts?: { keepDraft?: boolean }) => {
      const st = useStudioStore.getState();
      const changed = agentId !== st.activeAgentId;
      autoSelectedRef.current = true;
      setSessionError(null);

      // Conversations are permanently bound to the runtime they were created with.
      // Choosing a different runtime ALWAYS operates on a fresh new-session draft,
      // never mutating an existing conversation or jumping to an unrelated session.
      if (changed) {
        if (st.activeConversationId !== null) {
          st.setActiveConversationId(null, { agentId, sessionId: null });
        } else {
          st.setActiveAgentId(agentId);
        }
      }

      const target = agents.find((a) => a.id === agentId);
      if (!target?.status?.connected && useStudioStore.getState().connectingId !== agentId) {
        void handleConnect(agentId);
      }
    },
    [agents, handleConnect, autoSelectedRef, setSessionError],
  );

  const handleNewSession = useCallback(
    (targetCwd?: string) => {
      const prevConvId = useStudioStore.getState().activeConversationId;
      autoSelectedRef.current = true;
      setSessionError(null);
      if (targetCwd) {
        handleSelectWorkspace(targetCwd);
      }
      pruneEmptyConversationIfNeeded(prevConvId, null);
      useStudioStore.getState().setActiveConversationId(null, { sessionId: null, newDraft: true });
    },
    [handleSelectWorkspace, autoSelectedRef, setSessionError, pruneEmptyConversationIfNeeded],
  );

  const preferredAgentInit = useCallback(
    (agentId: string) => {
      const serverPref = studioCatalog.agentPrefs.byAgent[agentId];
      const localPref = useStudioStore.getState().agentPrefs?.[agentId];
      const useLocal = Boolean(localPref && (!serverPref || localPref.updatedAt > serverPref.updatedAt));
      const configValues: Record<string, string | boolean> = {
        ...(serverPref?.configValues ?? {}),
      };
      if (useLocal && localPref?.configValues) {
        for (const [k, v] of Object.entries(localPref.configValues)) {
          if (typeof v === "string" || typeof v === "boolean") {
            configValues[k] = v;
          }
        }
      }
      const modeId = (useLocal ? localPref?.modeId : undefined) ?? serverPref?.modeId ?? localPref?.modeId ?? null;
      const approvalMode =
        (useLocal ? localPref?.approvalMode : undefined) ??
        serverPref?.approvalMode ??
        localPref?.approvalMode ??
        undefined;
      const modelVariant =
        useLocal && localPref?.modelVariant !== undefined
          ? localPref.modelVariant
          : (serverPref?.modelVariant ?? localPref?.modelVariant ?? undefined);
      return {
        modeId,
        approvalMode,
        ...(Object.keys(configValues).length > 0 ? { configValues } : {}),
        ...(modelVariant !== undefined ? { modelVariant } : {}),
      };
    },
    [studioCatalog.agentPrefs.byAgent],
  );

  const handleCreateSession = useCallback(
    async (settings: SessionSettings) => {
      const st = useStudioStore.getState();
      st.setBusy(true);
      setSessionError(null);
      try {
        const targetAgentId = settings.agentId?.trim() || st.activeAgentId;
        const cwd = settings.cwd?.trim() || effectiveCwd || null;
        if (cwd) handleSelectWorkspace(cwd);
        const origin = useStudioStore.getState();
        const pref = preferredAgentInit(targetAgentId);
        const created = await convList.createConversation({
          agentId: targetAgentId,
          cwd,
          additionalDirectories: settings.additionalDirectories,
          mcpServers: settings.mcpServers.map((s) => toStrictJson(s)),
          codeMode: draftCodeMode,
          ...pref,
          openImmediately: true,
        });
        autoSelectedRef.current = true;
        st.setActiveConversationId(created.conversationId, {
          createdFrom: origin,
          agentId: targetAgentId,
          sessionId: created.externalSessionId,
        });
        st.setSettingsOpen(false);
      } catch (err) {
        const targetAgentId = settings.agentId?.trim() || st.activeAgentId;
        if (isAuthRequiredError(err)) {
          st.setAuthOk(targetAgentId, false);
          st.setAuthOpen(true);
        } else {
          reportError("CreateSession", err);
          setSessionError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        useStudioStore.getState().setBusy(false);
      }
    },
    [convList, draftCodeMode, effectiveCwd, handleSelectWorkspace, autoSelectedRef, setSessionError, preferredAgentInit],
  );

  const handleEnsureSession = useCallback(async () => {
    const st = useStudioStore.getState();
    setSessionLoading(true);
    setSessionError(null);
    try {
      if (st.activeConversationId != null) {
        await convView.ensureOpen();
      } else {
        const pref = preferredAgentInit(st.activeAgentId);
        const created = await convList.createConversation({
          agentId: st.activeAgentId,
          cwd: effectiveCwd,
          codeMode: draftCodeMode,
          ...pref,
          openImmediately: true,
        });
        autoSelectedRef.current = true;
        st.setActiveConversationId(created.conversationId, {
          createdFrom: st,
          agentId: st.activeAgentId,
          sessionId: created.externalSessionId,
        });
      }
    } catch (err) {
      if (isAuthRequiredError(err)) {
        st.setAuthOk(st.activeAgentId, false);
        st.setAuthOpen(true);
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        setSessionError(msg);
        reportError("EnsureSession", err);
      }
    } finally {
      setSessionLoading(false);
    }
  }, [convList, convView, draftCodeMode, effectiveCwd, autoSelectedRef, setSessionError, setSessionLoading, preferredAgentInit]);

  const handleOpenSession = useCallback(
    async (item: SessionItem) => {
      const prevConvId = useStudioStore.getState().activeConversationId;
      autoSelectedRef.current = true;
      setSessionError(null);
      if (item.conversationId != null) {
        pruneEmptyConversationIfNeeded(prevConvId, item.conversationId);
        useStudioStore.getState().setActiveConversationId(item.conversationId, {
          agentId: item.agentId || useStudioStore.getState().activeAgentId,
          sessionId: item.externalSessionId ?? null,
        });
        return;
      }
      if (item.sessionId) {
        try {
          const imported = await convList.importRemoteSession({
            agentId: item.agentId || useStudioStore.getState().activeAgentId,
            externalSessionId: item.sessionId,
            cwd: item.cwd ?? effectiveCwd,
            title: item.title ?? null,
          });
          pruneEmptyConversationIfNeeded(prevConvId, imported.conversationId);
          useStudioStore.getState().setActiveConversationId(imported.conversationId, {
            agentId: item.agentId || useStudioStore.getState().activeAgentId,
            sessionId: item.sessionId,
          });
        } catch (err) {
          reportError("OpenSession", err);
        }
      }
    },
    [convList, effectiveCwd, autoSelectedRef, setSessionError, pruneEmptyConversationIfNeeded],
  );

  const handleDeleteSession = useCallback(
    async (conversationId: number, deleteRemote: boolean) => {
      await convList.deleteConversation(conversationId, deleteRemote);
      void window.autumnflow?.browser?.closeConversationTabs?.(conversationId).catch(() => {});
      const studio = useStudioStore.getState();
      studio.clearSessionUi(String(conversationId));
      if (studio.activeConversationId === conversationId) {
        studio.setActiveConversationId(null, { sessionId: null });
      }
    },
    [convList],
  );

  const handleForkSession = useCallback(
    async (atEntryId?: number) => {
      if (activeConversationId == null) return;
      useStudioStore.getState().setBusy(true);
      try {
        const res = await convView.fork(atEntryId != null ? { atEntryId } : {});
        autoSelectedRef.current = true;
        useStudioStore.getState().setActiveConversationId(res.conversationId, {
          sessionId: res.externalSessionId,
        });
      } catch (err) {
        reportError("ForkSession", err);
      } finally {
        useStudioStore.getState().setBusy(false);
      }
    },
    [activeConversationId, convView, autoSelectedRef],
  );

  const handleForkSessionItem = useCallback(
    async (item: SessionItem) => {
      if (item.conversationId == null) return;
      useStudioStore.getState().setBusy(true);
      try {
        const res = await withChordRef(
          ConversationView,
          { conversationId: item.conversationId },
          (ref) => ref.fork({}, BACKGROUND_CONTEXT),
        );
        autoSelectedRef.current = true;
        useStudioStore.getState().setActiveConversationId(res.conversationId, {
          agentId: item.agentId || useStudioStore.getState().activeAgentId,
          sessionId: res.externalSessionId,
        });
      } catch (err) {
        reportError("ForkSession", err);
      } finally {
        useStudioStore.getState().setBusy(false);
      }
    },
    [autoSelectedRef],
  );

  const handleCompactSession = useCallback(
    async (instructions?: string | null) => {
      if (activeConversationId == null) return;
      useStudioStore.getState().setBusy(true);
      try {
        await convView.compact(instructions || undefined);
      } catch (err) {
        reportError("CompactSession", err);
      } finally {
        useStudioStore.getState().setBusy(false);
      }
    },
    [activeConversationId, convView],
  );

  const handleRewindSession = useCallback(
    async (opts: { targetEntryId?: number; numTurns?: number; dryRun?: boolean }) => {
      if (activeConversationId == null) return;
      useStudioStore.getState().setBusy(true);
      try {
        const res = await convView.rewind(opts);
        if (res.dryRun) {
          const summary =
            typeof res.result === "string"
              ? res.result
              : JSON.stringify(res.result, null, 2);
          setSystemBanner(`回滚预演结果：\n${summary}`);
        }
      } catch (err) {
        reportError("RewindSession", err);
      } finally {
        useStudioStore.getState().setBusy(false);
      }
    },
    [activeConversationId, convView, setSystemBanner],
  );

  const handleSend = useCallback(
    async (
      rawText?: string,
      opts?: { delivery?: "auto" | "queue" | "steer" | "interrupt"; displayText?: string; preserveDraft?: boolean; parts?: DurablePromptBlock[] },
    ) => {
      const st = useStudioStore.getState();
      const text = (rawText ?? "").trim();
      const stagedAttachments = opts?.preserveDraft ? [] : [...attachments];
      let draftKey = String(activeConversationId ?? "");
      const blocks: DurablePromptBlock[] = [...(opts?.parts ?? [])];
      if (!text && !blocks.length && !stagedAttachments.length) return;

      for (const att of stagedAttachments) {
        const normalized = normalizeDurablePromptBlock(att.block, {
          name: att.name,
          mimeType: att.mimeType,
        });
        if (normalized) blocks.push(normalized);
      }
      const images: DurableImage[] = blocks
        .filter((b): b is Extract<DurablePromptBlock, { type: "image" }> => b.type === "image")
        .map((b) => ({
          src: b.data.startsWith("data:") ? b.data : `data:${b.mimeType};base64,${b.data}`,
          mimeType: b.mimeType,
          name: b.name,
        }))
        .filter((img) => Boolean(img.src));

      const requestId = makeRequestId();
      const visibleText = opts?.displayText ?? text;
      const finishSteer = opts?.delivery === "steer" ? beginSteer(requestId, visibleText) : undefined;
      if (!opts?.preserveDraft) st.setAttachments([]);
      setSessionError(null);

      const dispatch = async () => {
        try {
          const cur = useStudioStore.getState();
          let targetConvId = activeConversationId ?? cur.activeConversationId;
          if (activeConversationId == null && cur.activeAgentId !== st.activeAgentId)
            throw new Error("会话已切换，消息已保存到草稿");
          if (targetConvId == null) {
            const pref = preferredAgentInit(cur.activeAgentId);
            const created = await convList.createConversation({
              agentId: cur.activeAgentId,
              cwd: effectiveCwd,
              codeMode: draftCodeMode,
              ...pref,
              openImmediately: true,
            });
            targetConvId = created.conversationId;
            autoSelectedRef.current = true;
            cur.setActiveConversationId(created.conversationId, {
              createdFrom: cur,
              agentId: cur.activeAgentId,
              sessionId: created.externalSessionId,
            });
          }

          draftKey = String(targetConvId);
          const payload = {
            requestId,
            text,
            ...(opts?.displayText ? { displayText: opts.displayText } : {}),
            blocks,
            images,
            delivery: opts?.delivery ?? "auto",
          };

          const result = targetConvId === activeConversationId && convView.ref
            ? await convView.send(payload)
            : await withChordRef(
                ConversationView,
                { conversationId: targetConvId },
                (ref) => ref.send(payload, BACKGROUND_CONTEXT),
              );
          finishSteer?.(result.outcome);
        } catch (err) {
          if (!opts?.preserveDraft) {
            const latest = useStudioStore.getState();
            const draft = sessionOf(latest, draftKey);
            latest.setAttachments([...stagedAttachments, ...draft.attachments], draftKey);
            if (visibleText) latest.setDraft([visibleText, draft.draft].filter(Boolean).join("\n"), draftKey);
          }
          finishSteer?.("restored", err);
          if (isAuthRequiredError(err)) {
            useStudioStore.getState().setAuthOk(st.activeAgentId, false);
            useStudioStore.getState().setAuthOpen(true);
          } else if (!finishSteer) {
            reportError("SendPrompt", err);
            setSessionError(err instanceof Error ? err.message : String(err));
          }
        }
      };

      // Serialize rapid send/queue dispatches in FIFO order so back-to-back submits on a
      // blank draft create a single conversation and enqueue subsequent prompts cleanly.
      const run = sendChainRef.current.then(dispatch, dispatch);
      sendChainRef.current = run.catch(() => {});
      await run;
    },
    [activeConversationId, convList, convView, draftCodeMode, effectiveCwd, attachments, autoSelectedRef, setSessionError, beginSteer, preferredAgentInit],
  );

  const handleStop = useCallback(async () => {
    try {
      await convView.cancel();
    } catch (err) {
      reportError("CancelTurn", err);
    }
  }, [convView]);

  const handleResumeInterrupted = useCallback(
    async (msg: { turnStatus?: string }) => {
      if (isStreaming) return;
      const prompt =
        msg.turnStatus === "interrupted"
          ? "上一轮因后台守护进程重启而中断，请基于当前会话已保留的上下文继续完成剩余工作，不要重复已完成的步骤。"
          : "上一轮中途停止了，请基于当前会话上下文继续完成剩余工作，不要重复已完成的步骤。";
      await handleSend(prompt, {
        delivery: "auto",
        preserveDraft: true,
        displayText: "继续执行",
      });
    },
    [handleSend, isStreaming],
  );

  const handleSteer = useCallback(
    async (text: string) => {
      if (!text.trim()) return;
      const expanded = expandPromptCommand(text, availableCommands);
      const payloadText = expanded ? expanded.prompt : text;
      const displayText = expanded ? expanded.displayText : undefined;
      if (supportsSteeringInject) {
        await handleSend(payloadText, { delivery: "steer", displayText });
      } else {
        await handleSend(payloadText, { delivery: "interrupt", displayText });
      }
    },
    [availableCommands, handleSend, supportsSteeringInject],
  );

  const handleWithdraw = useCallback(
    async (id: string) => {
      const submissionId = Number(id);
      if (!Number.isInteger(submissionId)) return;
      try {
        const { removed } = await convView.withdrawQueued(submissionId);
        const item = view.queuedPrompts.find((q) => q.id === id);
        if (removed && item && activeConversationId != null) {
          const key = String(activeConversationId);
          const state = useStudioStore.getState();
          const current = sessionOf(state, key);
          state.setDraft([current.draft, item.text].filter(Boolean).join("\n"), key);
          state.setAttachments([...current.attachments, ...(item.attachments ?? [])], key);
        }
        if (!removed) setSystemBanner("未撤回，消息已开始或正在插话。");
        return removed;
      } catch (err) {
        reportError("WithdrawQueued", err);
        setSystemBanner(err instanceof Error ? err.message : String(err));
      }
    },
    [convView, activeConversationId, view.queuedPrompts, setSystemBanner],
  );

  const handlePrioritizeQueued = useCallback(
    async (id: string) => {
      const submissionId = Number(id);
      if (!Number.isInteger(submissionId)) return;
      try {
        if (!(await convView.prioritizeQueued(submissionId)).moved) setSystemBanner("队列已更新或消息已在队首。");
      } catch (err) {
        reportError("PrioritizeQueued", err);
        setSystemBanner(err instanceof Error ? err.message : String(err));
      }
    },
    [convView, setSystemBanner],
  );

  const handleSteerQueued = useCallback(
    async (id: string) => {
      const submissionId = Number(id);
      if (!Number.isInteger(submissionId)) return;
      const item = convView.inbox?.items.find((entry) => entry.submissionId === submissionId);
      if (!item) return;
      const finishSteer = beginSteer(queuedSteerRequestId(item), item.displayText || item.text || "附件");
      try {
        const { steered } = await convView.steerQueued(submissionId);
        finishSteer?.(steered ? "steered" : "unavailable");
      } catch (err) {
        finishSteer?.("unconfirmed", err);
      }
    },
    [convView, beginSteer],
  );

  const handleChangeQueue = useCallback(
    async (change: Parameters<typeof convView.changeQueue>[0] | { action: "clear" }) => {
      try {
        if (change.action === "clear") return (await convView.clearInbox()).removed > 0;
        const { changed } = await convView.changeQueue(change);
        if (!changed) setSystemBanner("消息已变更或正在处理，请核对队列后重试。");
        return changed;
      } catch (err) {
        setSystemBanner(err instanceof Error ? err.message : String(err));
        return false;
      }
    },
    [convView, setSystemBanner],
  );

  const handlePermRespond = useCallback(
    async (
      perm: PendingPermission,
      optionId: string | null,
      extra?: boolean | { cancelled?: boolean; answers?: Record<string, string[]> },
    ) => {
      const cancelled = typeof extra === "boolean" ? extra : Boolean(extra?.cancelled);
      const answers = typeof extra === "object" && extra ? extra.answers : undefined;
      useStudioStore.getState().setRespondingId(perm.permissionId);
      try {
        const outcome: JsonValue =
          cancelled || !optionId
            ? { outcome: "cancelled" }
            : answers && Object.keys(answers).length > 0
              ? { outcome: "selected", optionId, answers }
              : { outcome: "selected", optionId };
        await convView.respondPermission(perm.permissionId, outcome);
      } catch (err) {
        reportError("RespondPermission", err);
      } finally {
        useStudioStore.getState().setRespondingId(null);
      }
    },
    [convView],
  );

  const handleTrustMcpTool = useCallback(
    async (perm: PendingPermission, serverName: string, toolName: string) => {
      const rule: TrustedMcpRule = { serverName, toolName };
      useStudioStore.getState().setRespondingId(perm.permissionId);
      try {
        const existing = convView.meta?.trustedMcpTools ?? [];
        const deduped = existing.some(
          (r) => r.serverName === rule.serverName && r.toolName === rule.toolName,
        )
          ? existing
          : [...existing, rule];
        await convView.setTrustedMcpTools(deduped);
        const allowOpt =
          perm.options.find((o) => o.kind === "allow_always") ??
          perm.options.find((o) => o.kind === "allow_once") ??
          perm.options[0];
        if (allowOpt) {
          await convView.respondPermission(perm.permissionId, {
            outcome: "selected",
            optionId: allowOpt.optionId,
          });
        }
      } catch (err) {
        reportError("TrustMcpTool", err);
      } finally {
        useStudioStore.getState().setRespondingId(null);
      }
    },
    [convView],
  );

  const handleRememberPermissionRule = useCallback(
    async (perm: PendingPermission, rule: SuggestedPermissionRule) => {
      useStudioStore.getState().setRespondingId(perm.permissionId);
      try {
        await savePermissionRule({
          effect: "allow",
          matcherType: rule.matcherType,
          pattern: rule.pattern,
          scope: "global",
          note: "从权限确认弹窗一键记住",
        });
        const allowOpt =
          perm.options.find((o) => o.kind === "allow_once") ??
          perm.options.find((o) => o.kind === "allow_always") ??
          perm.options[0];
        if (allowOpt) {
          await convView.respondPermission(perm.permissionId, {
            outcome: "selected",
            optionId: allowOpt.optionId,
          });
        }
      } catch (err) {
        reportError("RememberPermissionRule", err);
      } finally {
        useStudioStore.getState().setRespondingId(null);
      }
    },
    [convView],
  );

  const handleCreateWorktreeSession = useCallback(async () => {
    if (!effectiveCwd) return;
    const branch = `wt/task-${new Date().toISOString().slice(11, 19).replace(/:/g, "")}`;
    try {
      const created = await gitCreateWorktree(effectiveCwd, branch, false);
      useStudioStore.getState().setWorkspace(created.worktreePath);
      setSystemBanner(created.message ?? `已在独立工作树 ${branch} 开启新会话`);
    } catch (err) {
      reportError("CreateWorktreeSession", err);
      setSystemBanner(err instanceof Error ? err.message : String(err));
    }
  }, [effectiveCwd, setSystemBanner]);

  const handleElicRespond = useCallback(
    async (
      elic: PendingElicitation,
      result: import("@agentclientprotocol/sdk").CreateElicitationResponse,
    ) => {
      useStudioStore.getState().setRespondingId(elic.elicitationId);
      try {
        await convView.respondElicitation(elic.elicitationId, toStrictJson(result));
      } catch (err) {
        reportError("RespondElicitation", err);
      } finally {
        useStudioStore.getState().setRespondingId(null);
      }
    },
    [convView],
  );

  const handleSetConfig = useCallback(
    async (configId: string, value: unknown) => {
      const agentId = useStudioStore.getState().activeAgentId;
      const normalizedValue: string | boolean =
        typeof value === "boolean" ? value : String(value ?? "");
      const modePatch =
        configId === "mode" && typeof normalizedValue === "string" && normalizedValue.trim()
          ? normalizedValue.trim()
          : undefined;
      useStudioStore.getState().saveAgentPref(agentId, {
        configValues: { [configId]: normalizedValue },
        ...(modePatch ? { modeId: modePatch } : {}),
      });
      if (activeConversationId == null) {
        try {
          await studioCatalog.saveAgentPref(agentId, {
            configValues: { [configId]: normalizedValue },
            ...(modePatch ? { modeId: modePatch } : {}),
          });
        } catch (err) {
          reportError("SaveAgentPref", err);
        }
        return;
      }
      try {
        await convView.setConfigOption(configId, normalizedValue);
      } catch (err) {
        reportError("SetConfigOption", err);
      }
    },
    [activeConversationId, convView, studioCatalog],
  );

  const handleSelectModelVariant = useCallback(
    async (family: string, effort?: string | null) => {
      const agentId = useStudioStore.getState().activeAgentId;
      const modelVariant = { family, effort: effort ?? null };
      useStudioStore.getState().saveAgentPref(agentId, { modelVariant });
      if (activeConversationId == null) {
        try {
          await studioCatalog.saveAgentPref(agentId, { modelVariant });
        } catch (err) {
          reportError("SaveAgentPref", err);
        }
        return;
      }
      try {
        await convView.setModelVariant(family, effort ?? null);
      } catch (err) {
        reportError("SetModelVariant", err);
      }
    },
    [activeConversationId, convView, studioCatalog],
  );

  const handleApplyModel = useCallback(
    async (modelId: string) => {
      const modelOpt = findConfigOption(configOptions, "model");
      const targetConfigId = modelOpt?.id || modelOpt?.configId || "model";
      await handleSetConfig(targetConfigId, modelId);
      useStudioStore.getState().setModelsOpen(false);
    },
    [configOptions, handleSetConfig],
  );

  const handleSetMode = useCallback(
    async (modeId: string) => {
      const agentId = useStudioStore.getState().activeAgentId;
      useStudioStore.getState().saveAgentPref(agentId, { modeId });
      if (activeConversationId == null) {
        try {
          await studioCatalog.saveAgentPref(agentId, { modeId });
        } catch (err) {
          reportError("SaveAgentPref", err);
        }
        return;
      }
      try {
        await convView.setMode(modeId);
      } catch (err) {
        reportError("SetMode", err);
      }
    },
    [activeConversationId, convView, studioCatalog],
  );

  const handleSetApprovalMode = useCallback(
    async (approvalMode: HostApprovalMode) => {
      const agentId = useStudioStore.getState().activeAgentId;
      useStudioStore.getState().saveAgentPref(agentId, { approvalMode });
      if (activeConversationId == null) {
        try {
          await studioCatalog.saveAgentPref(agentId, { approvalMode });
        } catch (err) {
          reportError("SaveAgentPref", err);
        }
        return;
      }
      try {
        await convView.setApprovalMode(approvalMode);
      } catch (err) {
        reportError("SetApprovalMode", err);
      }
    },
    [activeConversationId, convView, studioCatalog],
  );

  const handleDismissPlanProposed = useCallback(async () => {
    if (activeConversationId == null) return;
    try {
      await convView.dismissPlanProposed();
    } catch (err) {
      reportError("DismissPlanProposed", err);
    }
  }, [activeConversationId, convView]);

  const handleApprovePlanProposed = useCallback(async () => {
    if (activeConversationId != null) {
      try {
        await convView.dismissPlanProposed();
        if (modes?.currentModeId === "plan" && Array.isArray(modes.availableModes)) {
          const execMode =
            modes.availableModes.find(
              (m) => m.id === "auto" || m.id === "accept-edits" || m.id === "default",
            ) ?? modes.availableModes.find((m) => m.id !== "plan");
          if (execMode) {
            await convView.setMode(execMode.id).catch(() => {});
          }
        }
      } catch (err) {
        reportError("ApprovePlanProposed", err);
      }
    }
    await handleSend("已批准以上执行方案，请按计划开始执行。", { delivery: "auto", preserveDraft: true });
  }, [activeConversationId, convView, modes, handleSend]);

  const { runLocal } = useSlashCommands({
    availableCommands,
    modes,
    isStreaming,
    onSetMode: handleSetMode,
    onClearView: () => handleNewSession(),
    onCompact: supportsCompaction ? handleCompactSession : undefined,
    onNotify: (msg) => setSystemBanner(msg),
  });

  const handleSubmitPrompt = useCallback(
    (text: string) => {
      if (runLocal(text)) return;
      const expanded = expandPromptCommand(text, availableCommands);
      if (expanded) {
        void handleSend(expanded.prompt, { delivery: "auto", displayText: expanded.displayText });
      } else {
        void handleSend(text, { delivery: "auto" });
      }
    },
    [availableCommands, runLocal, handleSend],
  );

  const handleGenerativeAction = useCallback(
    async (action: GenerativeCardAction) => {
      const prompt = formatGenerativeActionPrompt(action);
      if (!prompt) return;
      if (isStreaming) {
        throw new Error("智能体正在生成回答中，请稍候再提交。");
      }
      if (activeConversationId == null) {
        throw new Error("原会话不可用，无法提交。");
      }
      const requestId =
        (action.type === "form" ? formRequestIds.current.get(action.values) : undefined) ??
        makeRequestId();
      if (action.type === "form") formRequestIds.current.set(action.values, requestId);
      try {
        await withChordRef(
          ConversationView,
          { conversationId: activeConversationId },
          (ref) => ref.send({ requestId, text: prompt, delivery: "auto" }, BACKGROUND_CONTEXT),
        );
      } catch (err) {
        reportError("GenerativeCardSubmit", err);
        throw new Error("未能确认提交，请检查连接后重试。");
      }
    },
    [activeConversationId, isStreaming],
  );

  const handleToggleCodeMode = useCallback(
    (enabled: boolean) => {
      setDraftCodeMode(enabled);
      if (activeConversationId != null) {
        setSystemBanner(
          enabled
            ? "已为后续新会话启用 Code Mode（当前会话保持原配置）。"
            : "已为后续新会话关闭 Code Mode。",
        );
      }
    },
    [activeConversationId, setDraftCodeMode, setSystemBanner],
  );

  const handleAuthenticated = useCallback(async () => {
    const activeId = useStudioStore.getState().activeAgentId;
    try {
      await withChordRef(AgentRuntime, { agentId: activeId }, (ref) =>
        ref.connect({ cwd: effectiveCwd }, BACKGROUND_CONTEXT),
      );
      useStudioStore.getState().setAuthOk(activeId, true);
    } catch {
      useStudioStore.getState().setAuthOk(activeId, false);
    }
  }, [effectiveCwd]);

  const handleLogout = useCallback(async () => {
    const activeId = useStudioStore.getState().activeAgentId;
    try {
      await logoutAgent(activeId);
    } catch (e: unknown) {
      reportError("AgentLogout", e);
    }
  }, []);

  const handleSetBackgroundTaskNotify = useCallback(
    async (taskId: string, notifyOnExit: boolean) => {
      try {
        await convView.setBackgroundTaskNotify(taskId, notifyOnExit);
      } catch (err) {
        reportError("SetBackgroundTaskNotify", err);
      }
    },
    [convView],
  );

  const handleStopBackgroundTask = useCallback(
    async (taskId: string) => {
      try {
        await convView.stopBackgroundTask(taskId);
      } catch (err) {
        reportError("StopBackgroundTask", err);
      }
    },
    [convView],
  );

  const handleDismissBackgroundTask = useCallback(
    async (taskId: string) => {
      try {
        await convView.dismissBackgroundTask(taskId);
      } catch (err) {
        reportError("DismissBackgroundTask", err);
      }
    },
    [convView],
  );

  const handleInspectBackgroundTerminal = useCallback(
    async (terminalId: string): Promise<{ output: string; truncated?: boolean } | null> => {
      try {
        const res = await convView.terminalDisplayOutput(terminalId);
        if (res && typeof res === "object" && !Array.isArray(res)) {
          const rec = res as Record<string, unknown>;
          return {
            output: typeof rec.output === "string" ? rec.output : "",
            truncated: Boolean(rec.truncated),
          };
        }
        return { output: "" };
      } catch (err) {
        reportError("InspectBackgroundTerminal", err);
        throw err;
      }
    },
    [convView],
  );

  const handleSendBackgroundTaskResult = useCallback(
    async (task: BackgroundTaskItem) => {
      let fullOutput = task.preview ?? "";
      if (task.kind === "terminal" && task.terminalId) {
        try {
          const res = await convView.terminalDisplayOutput(task.terminalId);
          if (res && typeof res === "object" && !Array.isArray(res)) {
            const raw = (res as Record<string, unknown>).output;
            if (typeof raw === "string" && raw.trim()) {
              fullOutput = raw.trim();
            }
          }
        } catch {
          // Fall back to cached preview if terminal snapshot is no longer available.
        }
      }
      const statusText =
        task.status === "completed"
          ? task.exitCode !== null
            ? `exit ${task.exitCode}`
            : "已完成"
          : task.status === "interrupted"
          ? "因进程重启/关机中断"
          : task.status === "failed"
          ? task.exitCode !== null
            ? `失败 (exit ${task.exitCode})`
            : "失败"
          : "已取消";
      const lines = [
        task.status === "interrupted" ? `[后台任务中断恢复]` : `[后台任务结果回报]`,
        `任务: ${task.title}`,
        `状态: ${statusText}`,
      ];
      if (task.command) lines.push(`命令: ${task.command}`);
      if (task.summary) lines.push(`摘要: ${task.summary}`);
      if (fullOutput) {
        const tail = fullOutput.length > 3000 ? `…\n${fullOutput.slice(-3000)}` : fullOutput;
        lines.push(`输出:\n\`\`\`\n${tail}\n\`\`\``);
      }
      lines.push(
        task.status === "interrupted"
          ? "该后台任务在重启时被中断，请先核对外部状态并继续完成或按需重新启动。"
          : "请基于上述结果继续处理。",
      );
      await handleSend(lines.join("\n"), {
        delivery: "auto",
        preserveDraft: true,
        displayText:
          task.status === "interrupted"
            ? `[继续中断后台任务] ${task.title}`
            : `[汇报后台任务] ${task.title} (${statusText})`,
      });
    },
    [convView, handleSend],
  );

  return {
    runLocal,
    handleSelectWorkspace,
    handleConnect,
    handleSelectAgent,
    handleNewSession,
    handleCreateSession,
    handleEnsureSession,
    handleOpenSession,
    handleDeleteSession,
    handleForkSession,
    handleForkSessionItem,
    handleCompactSession,
    handleRewindSession,
    handleSend,
    handleStop,
    handleResumeInterrupted,
    handleSteer,
    steerReceipts,
    handleWithdraw,
    handleChangeQueue,
    handlePrioritizeQueued,
    handleSteerQueued,
    handlePermRespond,
    handleTrustMcpTool,
    handleRememberPermissionRule,
    handleCreateWorktreeSession,
    handleElicRespond,
    handleSetConfig,
    handleSelectModelVariant,
    handleApplyModel,
    handleSetMode,
    handleSetApprovalMode,
    handleApprovePlanProposed,
    handleDismissPlanProposed,
    handleSubmitPrompt,
    handleGenerativeAction,
    handleToggleCodeMode,
    handleAuthenticated,
    handleLogout,
    handleSetBackgroundTaskNotify,
    handleStopBackgroundTask,
    handleDismissBackgroundTask,
    handleInspectBackgroundTerminal,
    handleSendBackgroundTaskResult,
  };
}
