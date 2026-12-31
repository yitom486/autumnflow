import React, { Suspense, lazy, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRestoreHistory } from "@/hooks/useRestoreHistory";
import { AcpAssistantProvider } from "@/components/assistant/AcpAssistantProvider";
import { AcpComposer } from "@/components/assistant/AcpComposer";
import { SteerReceipts } from "@/components/assistant/SteerReceipts";
import { AssistantChatView } from "@/components/assistant/AssistantChatView";
import { StudioHeader } from "@/components/universal/StudioHeader";
import { StatusBar } from "@/components/universal/StatusBar";
const ExternalHistoryDialog = lazy(() =>
  import("@/components/universal/SessionHistoryTools").then((m) => ({ default: m.ExternalHistoryDialog })),
);
const SessionDeleteDialog = lazy(() =>
  import("@/components/universal/SessionDeleteDialog").then((m) => ({ default: m.SessionDeleteDialog })),
);
import { Sidebar } from "@/components/universal/Sidebar";
const InteractionPanel = lazy(() =>
  import("@/components/universal/InteractionPanel").then((m) => ({ default: m.InteractionPanel })),
);
import { BackgroundTasksBar } from "@/components/universal/BackgroundTasksBar";
import { SessionWorkspace } from "@/components/workbench/SessionWorkspace";
import { StudioModals } from "@/components/universal/StudioModals";
import { Skeleton } from "@/components/ui/skeleton";
import { TitleBar } from "@/components/universal/TitleBar";
import { WallpaperLayer } from "@/components/universal/WallpaperLayer";
import { useWorkbenchStore } from "@/stores/useWorkbenchStore";
import { ResizablePanelGroup, ResizablePanel, ResizableHandle } from "@/components/ui/resizable";
import { usePanelRef, useDefaultLayout, type PanelSize } from "react-resizable-panels";
import {
  useAppBootAndShortcuts,
  useConversationStream,
  useStudioActions,
  useStudioNotifications,
  useStudioSessionView,
  useTaskCompletionNotification,
  useWorkbenchCommands,
} from "@/hooks";
import { projectTranscriptAndLiveToMessages, projectTranscriptMessages } from "@/lib/durable-view-adapter";
import { useStudioShallow, useStudioStore } from "@/stores/useStudioStore";

const FileTreePanel = lazy(() => import("@/components/workbench/FileTreePanel"));
const EditorPane = lazy(() => import("@/components/workbench/EditorPane"));

function useSyncPanel(
  ref: ReturnType<typeof usePanelRef>,
  open: boolean,
  onSync?: () => void,
) {
  useLayoutEffect(() => {
    const p = ref.current;
    if (!p) return;
    if (open && p.isCollapsed()) {
      onSync?.();
      p.expand();
    } else if (!open && !p.isCollapsed()) {
      onSync?.();
      p.collapse();
    }
  }, [ref, open, onSync]);
}

interface StudioChatPaneProps {
  activeConversationId: number | null;
  activeAgentId: string;
  view: ReturnType<typeof useStudioSessionView>;
  actions: ReturnType<typeof useStudioActions>;
  resolvedSessionId: string | null;
  sessionError: string | null;
  sessionLoading: boolean;
  onDeleteConversation: (id: number | null) => void;
  onOpenDiff: (file?: string | null) => void;
  belowChat: (returnToLatest?: () => void) => React.ReactNode;
}

/**
 * Isolated streaming subscriber for the active conversation's `live` and
 * `transcript` Chord watches. Keeps 30Hz text deltas confined to the thread
 * while `<App />`, `<Sidebar />`, `<StudioHeader />`, `<InteractionPanel />`,
 * and `<AcpComposer />` (passed as the stable `belowChat` slot) skip re-renders.
 */
const StudioChatPane: React.FC<StudioChatPaneProps> = ({
  activeConversationId,
  activeAgentId,
  view,
  actions,
  resolvedSessionId,
  sessionError,
  sessionLoading,
  onDeleteConversation,
  onOpenDiff,
  belowChat,
}) => {
  const stream = useConversationStream(view.convView.ref);
  const messages = useMemo(
    () => projectTranscriptAndLiveToMessages(stream.transcript, stream.live),
    [stream.transcript, stream.live],
  );
  const isStreaming = stream.live ? Boolean(stream.live.active) : view.isStreaming;
  useTaskCompletionNotification({
    conversationId: activeConversationId,
    conversationTitle: view.headerSessionTitle,
    agentName: view.activeAgent?.title || view.activeAgent?.name,
    isRunning: isStreaming,
    liveTurnId: stream.live?.turnId ?? null,
    messages,
  });
  const refState = view.convView.refState;
  const conversationLoadError =
    activeConversationId !== null
      ? refState?.kind === "failed"
        ? refState.cause.error.message || "会话同步失败"
        : refState?.kind === "ended"
          ? refState.error.message || "会话连接已断开"
          : null
      : null;

  const contentReady =
    activeConversationId === null
      ? view.convView.contentReady
      : view.convView.contentReady &&
        ((stream.transcript !== undefined && stream.live !== undefined) ||
          refState?.kind === "failed" ||
          refState?.kind === "ended");

  const recentWorkspaces = useStudioStore((st) => st.recentWorkspaces);
  const additionalDirs = view.convView.meta?.additionalDirectories;
  const extraRoots = useMemo(
    () => Array.from(new Set([...(additionalDirs ?? []), ...recentWorkspaces.map((w) => w.path)])),
    [additionalDirs, recentWorkspaces],
  );
  const history = useRestoreHistory(messages, contentReady, stream.transcript, stream.live, view.convView.readHistory);
  const returnToLatest = history.browsing || history.keepLatest ? history.jumpToLatest : undefined;
  const composer = useMemo(() => belowChat(returnToLatest), [belowChat, returnToLatest]);

  return (
    <AcpAssistantProvider
      messages={history.threadMessages}
      isRunning={isStreaming}
      historyWindow={history.browsing}
      hasEarlier={history.hasEarlier}
      onLoadEarlier={history.loadEarlier}
      conversationId={activeConversationId}
      conversations={view.sessions}
      onSend={(t) => {
        const text = t ?? "";
        if (actions.runLocal(text)) return;
        returnToLatest?.();
        void actions.handleSend(text, { delivery: "auto" });
      }}
      onStop={() => void actions.handleStop()}
      onNewSession={actions.handleNewSession}
      onOpenConversation={(convId) => {
        const row = view.convList.catalog?.byId[String(convId)];
        useStudioStore.getState().setActiveConversationId(convId, {
          agentId: row?.agentId || activeAgentId,
          sessionId: row?.externalSessionId ?? null,
        });
      }}
      onDeleteConversation={onDeleteConversation}
      onEditPrompt={async (text, _parent, parts) => {
        if (parts?.length) {
          await actions.handleSend(text, { preserveDraft: true, parts });
          return;
        }
        if (!actions.runLocal(text)) await actions.handleSend(text, { delivery: "auto", preserveDraft: true });
      }}
    >
      <AssistantChatView
        messages={history.threadMessages}
        contentReady={contentReady}
        onCancelRestore={history.keepLatest}
        onLoadNewer={history.hasNewer ? history.loadNewer : undefined}
        historyLoading={!!history.loading}
        onJumpToLatest={history.browsing ? history.jumpToLatest : undefined}
        pendingPermissions={view.permissions}
        pendingElicitations={view.elicitations}
        capabilities={view.runtimeCaps}
        sessionControls={view.runtimeControls}
        goal={view.goalText}
        planProposed={view.convView.meta?.planProposed}
        onApprovePlanProposed={() => void actions.handleApprovePlanProposed()}
        onDismissPlanProposed={() => void actions.handleDismissPlanProposed()}
        onSelectSuggestion={(p) => {
          if (!actions.runLocal(p)) void actions.handleSend(p, { delivery: "auto", preserveDraft: true });
        }}
        agentName={view.activeAgent?.title || view.activeAgent?.name || "Agent"}
        agents={view.agents}
        activeAgentId={activeAgentId}
        onSelectAgent={(id) => actions.handleSelectAgent(id, { keepDraft: true })}
        onOpenDiff={onOpenDiff}
        connected={view.connected}
        sessionId={resolvedSessionId}
        sessionError={sessionError}
        sessionLoading={sessionLoading}
        conversationLoadError={conversationLoadError}
        onRetryConversation={() => view.convView.ref?.retry()}
        onEnsureSession={() => void actions.handleEnsureSession()}
        onNewSession={() => actions.handleNewSession()}
        cwd={view.convView.meta?.cwd || view.effectiveCwd}
        extraRoots={extraRoots}
        onGenerativeAction={actions.handleGenerativeAction}
        onForkAtEntry={(entryId) => void actions.handleForkSession(entryId)}
        onRewindToEntry={(entryId, dryRun) =>
          void actions.handleRewindSession({ targetEntryId: entryId, dryRun })
        }
        onResumeInterrupted={(msg) => void actions.handleResumeInterrupted(msg)}
      />
      <SteerReceipts
        receipts={actions.steerReceipts}
        history={projectTranscriptMessages(stream.transcript)}
        turnId={stream.live?.active ? stream.live.turnId : null}
      />
      {composer}
    </AcpAssistantProvider>
  );
};

export default function App() {
  const [customOpen, setCustomOpen] = useState(false);
  const [importHistoryOpen, setImportHistoryOpen] = useState(false);
  const [deleteTargetId, setDeleteTargetId] = useState<number | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [draftCodeMode, setDraftCodeMode] = useState(false);
  const [systemBanner, setSystemBanner] = useState<string | null>(null);
  const [observabilityOpen, setObservabilityOpen] = useState(false);

  const s = useStudioShallow();
  const activeConversationId = s.activeConversationId;

  // Live Chord subscriptions & pure Durable projections
  const view = useStudioSessionView(s);
  const terminalCwd = activeConversationId == null
    ? view.effectiveCwd
    : view.convList.catalog?.byId[String(activeConversationId)]?.cwd || view.convView.meta?.cwd || view.effectiveCwd;
  const deleteTarget = deleteTargetId == null ? undefined : view.convList.catalog?.byId[String(deleteTargetId)];
  const deleteAgent = view.agents.find((agent) => agent.id === deleteTarget?.agentId);
  const externalDeleteDisabledReason = !deleteAgent?.status.connected
    ? "连接此会话的智能体后，才能删除它的外部记录。"
    : !deleteAgent.capabilities?.deleteSession
      ? "此智能体不支持删除外部记录。"
      : undefined;

  // Sync theme, valid agent, default workspace & global hotkeys
  useAppBootAndShortcuts({
    agents: view.agents,
    activeAgentId: s.activeAgentId,
    currentWorkspace: s.currentWorkspace,
  });

  // Chord RPC actions for conversations, runtimes, prompts & approvals
  useStudioNotifications({
    activeConversationId,
    view,
  });

  const actions = useStudioActions({
    activeConversationId,
    attachments: s.attachments,
    view,
    draftCodeMode,
    setDraftCodeMode,
    setSessionError,
    setSessionLoading,
    setSystemBanner,
  });

  const handleOpenProviders = useCallback(() => {
    useStudioStore.getState().setProvidersOpen(true);
  }, []);
  const handleManageCustom = useCallback(() => setCustomOpen(true), []);

  const sidebarOpen = useWorkbenchStore((w) => w.sidebarOpen);
  const fileTreeOpen = useWorkbenchStore((w) => w.fileTreeOpen);
  const hasTabs = useWorkbenchStore((w) => w.tabs.length > 0);
  const openNewSessionDialog = useCallback(() => actions.handleNewSession(), [actions.handleNewSession]);
  useWorkbenchCommands({
    onNewSession: openNewSessionDialog,
    onSelectWorkspace: actions.handleSelectWorkspace,
    onOpenConversation: (convId) => {
      const row = view.convList.catalog?.byId[String(convId)];
      useStudioStore.getState().setActiveConversationId(convId, {
        agentId: row?.agentId || useStudioStore.getState().activeAgentId,
        sessionId: row?.externalSessionId ?? null,
      });
    },
  });

  const suppressTreeResizeUntilRef = useRef(0);
  const suppressTreeResize = useCallback(() => {
    suppressTreeResizeUntilRef.current = Date.now() + 200;
  }, []);

  useLayoutEffect(() => {
    suppressTreeResize();
    useWorkbenchStore.getState().setActiveWorkspace(view.effectiveCwd);
    useWorkbenchStore.getState().consumePendingBrowserForConversation(s.activeConversationId);
  }, [view.effectiveCwd, s.activeConversationId, suppressTreeResize]);

  const sidebarPanel = usePanelRef();
  const treePanel = usePanelRef();
  const panelIds = hasTabs ? ["sidebar", "chat", "editor", "filetree"] : ["sidebar", "chat", "filetree"];
  const savedLayout = useDefaultLayout({ id: "acp-workbench-v2", panelIds, storage: localStorage });
  useSyncPanel(sidebarPanel, sidebarOpen);
  useSyncPanel(treePanel, fileTreeOpen, suppressTreeResize);

  const onSidebarResize = useCallback((size: PanelSize) => {
    const open = size.inPixels > 1;
    if (open !== useWorkbenchStore.getState().sidebarOpen) {
      useWorkbenchStore.getState().setSidebarOpen(open);
    }
  }, []);

  const onTreeResize = useCallback((size: PanelSize) => {
    if (Date.now() < suppressTreeResizeUntilRef.current) return;
    const open = size.inPixels > 1;
    if (open !== useWorkbenchStore.getState().fileTreeOpen) {
      useWorkbenchStore.getState().setFileTreeOpen(open);
    }
  }, []);

  const backgroundTasks = view.backgroundTasks.length ? (
    <BackgroundTasksBar
      tasks={view.backgroundTasks}
      onToggleNotify={actions.handleSetBackgroundTaskNotify}
      onStopTask={actions.handleStopBackgroundTask}
      onDismissTask={actions.handleDismissBackgroundTask}
      onSendResultToAgent={actions.handleSendBackgroundTaskResult}
      onInspectTerminal={actions.handleInspectBackgroundTerminal}
    />
  ) : null;
  const effectiveCodeMode = view.convView.meta ? view.convView.meta.codeMode : draftCodeMode;
  const resolvedSessionId =
    view.convView.meta?.externalSessionId ??
    (activeConversationId != null ? String(activeConversationId) : null);

  return (
    <div className="relative flex flex-col h-screen w-screen bg-background text-foreground overflow-clip select-text">
      <WallpaperLayer scope="window" />
      <TitleBar />

      <ResizablePanelGroup
        id="acp-workbench"
        orientation="horizontal"
        className="relative z-10 flex-1 min-h-0 overflow-clip"
        defaultLayout={savedLayout.defaultLayout}
        onLayoutChanged={savedLayout.onLayoutChanged}
      >
        <ResizablePanel
          id="sidebar"
          panelRef={sidebarPanel}
          collapsible
          collapsedSize={0}
          minSize="200px"
          defaultSize="240px"
          maxSize="420px"
          onResize={onSidebarResize}
          className="overflow-clip [&>aside]:w-full [&>aside]:h-full"
        >
          <Sidebar
            onImportHistory={view.supportsList ? () => setImportHistoryOpen(true) : undefined}
            agents={view.agents}
            activeAgentId={s.activeAgentId}
            onSelectAgent={actions.handleSelectAgent}
            onConnectAgent={(id) => void actions.handleConnect(id)}
            connectingId={s.connectingId}
            authOk={view.authOkMap}
            sessions={view.sessions}
            sessionsLoading={view.convList.refState?.kind === "loading" && view.sessions.length === 0}
            activeSessionId={activeConversationId != null ? String(activeConversationId) : null}
            onRefreshSessions={() => {
              void view.agentRuntime.refreshQuota(view.convView.meta?.externalSessionId ?? null, true).catch(() => {});
            }}
            onNewSession={actions.handleNewSession}
            onOpenSession={(item) => void actions.handleOpenSession(item)}
            onForkSession={(item) => void actions.handleForkSessionItem(item)}
            onDeleteSession={(item) => setDeleteTargetId(item.conversationId ?? null)}
            supportsFork={view.supportsFork}
            supportsList={view.supportsList}
            onOpenProviders={handleOpenProviders}
            supportsProviders={view.supportsProviders}
            onManageCustom={handleManageCustom}
            currentWorkspace={s.currentWorkspace}
            recentWorkspaces={s.recentWorkspaces}
            onSelectWorkspace={actions.handleSelectWorkspace}
            onOpenSettings={() => s.setSettingsOpen(true)}
          />
        </ResizablePanel>
        <ResizableHandle className={sidebarOpen ? "" : "w-0"} />

        <ResizablePanel
          id="chat"
          minSize="360px"
          defaultSize={hasTabs ? "480px" : undefined}
          className="overflow-clip"
        >
          <SessionWorkspace cwd={terminalCwd} tasks={backgroundTasks}>
            <StudioHeader
              agents={view.agents}
              activeAgentId={s.activeAgentId}
              onSelectAgent={actions.handleSelectAgent}
              onConnect={() => void actions.handleConnect()}
              connecting={s.connectingId === s.activeAgentId}
              onOpenAuth={() => s.setAuthOpen(true)}
              onLogout={actions.handleLogout}
              authOk={view.authOkMap[s.activeAgentId] ?? null}
              conversationId={activeConversationId}
              sessionId={resolvedSessionId}
              sessionTitle={view.headerSessionTitle}
              usage={view.usage}
              currentWorkspace={s.currentWorkspace}
              recentWorkspaces={s.recentWorkspaces}
              onSelectWorkspace={actions.handleSelectWorkspace}
              terminalOpen={s.terminalOpen}
              onToggleTerminal={() => s.setTerminalOpen(!s.terminalOpen)}
              hasChangesCwd={Boolean(view.effectiveCwd)}
              changesCwd={view.effectiveCwd}
              supportsFork={view.supportsFork}
              supportsCompaction={view.supportsCompaction}
              supportsCompactionInstructions={view.supportsCompactionInstructions}
              supportsRewind={view.supportsRewind}
              supportsProviders={view.supportsProviders}
              codeModeOn={effectiveCodeMode}
              onToggleCodeMode={actions.handleToggleCodeMode}
              busy={s.busy || view.isStreaming}
              isStreaming={view.isStreaming}
              onNewSession={() => actions.handleNewSession()}
              onForkSession={() => void actions.handleForkSession()}
              onCompactSession={actions.handleCompactSession}
              onRewindSession={(dryRun) => void actions.handleRewindSession({ numTurns: 1, dryRun })}
              onOpenProviders={() => s.setProvidersOpen(true)}
              onOpenChanges={() => s.setGitChangesOpen(true)}
              onOpenObservability={() => setObservabilityOpen(true)}
              onOpenCommandPalette={() => s.setCommandPaletteOpen(true)}
              onOpenSecrets={() => s.setSecretsOpen(true)}
              onOpenPermissionRules={() => s.setPermissionRulesOpen(true)}
              onCloseSession={() => actions.handleNewSession()}
              onDeleteSession={() => setDeleteTargetId(activeConversationId)}
              onClearMessages={() => !view.isStreaming && actions.handleNewSession()}
              compact={hasTabs}
            />

            {systemBanner && (
              <div className="px-4 py-2 border-b border-border bg-muted/40 text-xs text-foreground flex items-start justify-between gap-3">
                <pre className="whitespace-pre-wrap break-words font-sans flex-1">{systemBanner}</pre>
                <button
                  type="button"
                  onClick={() => setSystemBanner(null)}
                  className="text-muted-foreground hover:text-foreground shrink-0"
                >
                  关闭
                </button>
              </div>
            )}

            {importHistoryOpen && (
              <Suspense fallback={null}>
                <ExternalHistoryDialog
                  key={s.activeAgentId}
                  agentId={s.activeAgentId}
                  onClose={() => setImportHistoryOpen(false)}
                  onImported={(conversationId) => {
                    view.autoSelectedRef.current = true;
                    useStudioStore.getState().setActiveConversationId(conversationId, {
                      agentId: s.activeAgentId,
                    });
                  }}
                />
              </Suspense>
            )}

            <StudioChatPane
              activeConversationId={activeConversationId}
              activeAgentId={s.activeAgentId}
              view={view}
              actions={actions}
              resolvedSessionId={resolvedSessionId}
              sessionError={sessionError}
              sessionLoading={sessionLoading}
              onDeleteConversation={setDeleteTargetId}
              onOpenDiff={(file) => s.setGitChangesOpen(true, file)}
              belowChat={(returnToLatest) => (
                <>
                  {(view.permissions.length > 0 || (!s.authOpen && view.elicitations.length > 0)) && (
                    <Suspense fallback={null}>
                      <InteractionPanel
                        permissions={view.permissions}
                        elicitations={s.authOpen ? [] : view.elicitations}
                        onRespondPermission={actions.handlePermRespond}
                        onTrustMcpTool={actions.handleTrustMcpTool}
                        onRememberPermissionRule={actions.handleRememberPermissionRule}
                        onRespondElicitation={actions.handleElicRespond}
                        respondingId={s.respondingId}
                      />
                    </Suspense>
                  )}

                  {backgroundTasks}

                  <AcpComposer
                    onSendAttachmentOnly={() => {
                      returnToLatest?.();
                      void actions.handleSend("", { delivery: "queue" });
                    }}
                    onStop={actions.handleStop}
                    queuedPrompts={view.queuedPrompts}
                    queuePaused={view.convView.inbox?.paused}
                    queueBusy={!!(view.convView.inbox?.steeringId || view.convView.inbox?.interruptFor)}
                    onChangeQueue={actions.handleChangeQueue}
                    onInterrupt={(text) => actions.handleSend(text, { delivery: "interrupt" })}
                    onWithdraw={(id) => void actions.handleWithdraw(id)}
                    onPrioritizeQueued={(id) => void actions.handlePrioritizeQueued(id)}
                    onSteerQueued={(id) => void actions.handleSteerQueued(id)}
                    onQueue={(text) => void actions.handleSend(text, { delivery: "queue" })}
                    onSubmitPrompt={(text) => {
                      returnToLatest?.();
                      actions.handleSubmitPrompt(text);
                    }}
                    onSteer={actions.handleSteer}
                    supportsSteeringInject={view.supportsSteeringInject}
                    onClear={() => !view.isStreaming && actions.handleNewSession()}
                    isStreaming={view.isStreaming}
                    commands={view.availableCommands}
                    supportImage={view.supportImage}
                    attachments={s.attachments}
                    setAttachments={(a) => s.setAttachments(a)}
                    agentTitle={view.activeAgent?.title || s.activeAgentId}
                    configOptions={view.configOptions}
                    onSetConfig={(configId, value) => void actions.handleSetConfig(configId, value)}
                    modes={view.modes}
                    onSetMode={(modeId) => void actions.handleSetMode(modeId)}
                    approvalMode={
                      view.convView.meta?.approvalMode ??
                      view.activeAgentPref?.approvalMode ??
                      "ask"
                    }
                    onSetApprovalMode={(mode) => void actions.handleSetApprovalMode(mode)}
                    approvalEnforcement={view.runtimeCaps?.approvalEnforcement}
                    modelVariants={view.convView.modelVariants ?? null}
                    onSelectModelVariant={(family, effort) => void actions.handleSelectModelVariant(family, effort)}
                    onBrowseModels={() => s.setModelsOpen(true)}
                    hasModelCatalog={Boolean(view.modelOption || view.convView.modelVariants?.supported)}
                    connected={view.connected}
                    fallbackModels={null}
                    fallbackCurrentModel={view.currentModelId || ""}
                    savedModelLabel={view.savedModelLabel}
                    onFallbackModel={(modelId) => void actions.handleApplyModel(modelId)}
                    onEnsureSession={() => void actions.handleEnsureSession()}
                    sessionLoading={sessionLoading}
                    currentWorkspace={view.effectiveCwd}
                    recentWorkspaces={s.recentWorkspaces}
                    onSelectWorkspace={actions.handleSelectWorkspace}
                    onOpenChanges={() => s.setGitChangesOpen(true)}
                    onToggleTerminal={() => s.setTerminalOpen(!s.terminalOpen)}
                  />
                </>
              )}
            />
          </SessionWorkspace>
        </ResizablePanel>

        {hasTabs && (
          <>
            <ResizableHandle />
            <ResizablePanel id="editor" minSize="280px" defaultSize="50%" className="overflow-clip">
              <section className="h-full min-w-0 border-l border-border" aria-label="编辑器">
                <Suspense fallback={<div className="p-3"><Skeleton className="h-4 w-48" /></div>}>
                  <EditorPane cwd={view.effectiveCwd} />
                </Suspense>
              </section>
            </ResizablePanel>
          </>
        )}

        <ResizableHandle className={fileTreeOpen ? "" : "w-0"} />
        <ResizablePanel
          id="filetree"
          panelRef={treePanel}
          collapsible
          collapsedSize={0}
          minSize="160px"
          defaultSize="256px"
          maxSize="480px"
          onResize={onTreeResize}
          className="overflow-clip"
        >
          <aside
            data-slot="af-filetree-aside"
            className="h-full border-l border-border bg-sidebar"
            aria-label="文件树"
          >
            {fileTreeOpen && (
              <Suspense fallback={<div className="p-3"><Skeleton className="h-4 w-32" /></div>}>
                <FileTreePanel cwd={view.effectiveCwd} />
              </Suspense>
            )}
          </aside>
        </ResizablePanel>
      </ResizablePanelGroup>

      <StatusBar />

      {deleteTarget && (
        <Suspense fallback={null}>
          <SessionDeleteDialog
            key={deleteTarget.conversationId}
            title={deleteTarget.title ?? `会话 #${deleteTarget.conversationId}`}
            hasExternalRecord={Boolean(deleteTarget.externalSessionId)}
            externalDeleteDisabledReason={externalDeleteDisabledReason}
            onClose={() => setDeleteTargetId(null)}
            onDelete={(deleteRemote) => actions.handleDeleteSession(deleteTarget.conversationId, deleteRemote)}
          />
        </Suspense>
      )}

      <StudioModals
        agents={view.agents}
        activeAgent={view.activeAgent}
        activeAgentId={s.activeAgentId}
        authOk={view.authOkMap[s.activeAgentId] ?? null}
        effectiveCwd={view.effectiveCwd}
        elicitations={view.elicitations}
        respondingId={s.respondingId}
        busy={s.busy}
        sessionLoading={sessionLoading}
        modelOption={view.modelOption}
        currentModelId={view.currentModelId}
        supportsAdditionalDirs={view.supportsAdditionalDirs}
        supportsMcpHttp={view.supportsMcpHttp}
        authOpen={s.authOpen}
        settingsOpen={s.settingsOpen}
        providersOpen={s.providersOpen}
        customOpen={customOpen}
        gitChangesOpen={s.gitChangesOpen}
        gitDiffFile={s.gitDiffFile}
        modelsOpen={s.modelsOpen}
        observabilityOpen={observabilityOpen}
        secretsOpen={s.secretsOpen}
        permissionRulesOpen={s.permissionRulesOpen}
        commandPaletteOpen={s.commandPaletteOpen}
        conversations={Object.values(view.convList.catalog?.byId ?? {})}
        recentWorkspaces={s.recentWorkspaces}
        onCloseAuth={() => s.setAuthOpen(false)}
        onCloseSettings={() => s.setSettingsOpen(false)}
        onCloseProviders={() => s.setProvidersOpen(false)}
        onCloseCustom={() => setCustomOpen(false)}
        onCloseGitChanges={() => s.setGitChangesOpen(false)}
        onCloseModels={() => s.setModelsOpen(false)}
        onCloseObservability={() => setObservabilityOpen(false)}
        onCloseSecrets={() => s.setSecretsOpen(false)}
        onClosePermissionRules={() => s.setPermissionRulesOpen(false)}
        onCloseCommandPalette={() => s.setCommandPaletteOpen(false)}
        onOpenConversation={(convId) => {
          const row = view.convList.catalog?.byId[String(convId)];
          useStudioStore.getState().setActiveConversationId(convId, {
            agentId: row?.agentId || useStudioStore.getState().activeAgentId,
            sessionId: row?.externalSessionId ?? null,
          });
        }}
        onSelectWorkspace={actions.handleSelectWorkspace}
        onNewSession={() => actions.handleNewSession()}
        onCreateWorktreeSession={() => void actions.handleCreateWorktreeSession()}
        onOpenSecrets={() => s.setSecretsOpen(true)}
        onOpenPermissionRules={() => s.setPermissionRulesOpen(true)}
        onOpenChanges={() => s.setGitChangesOpen(true)}
        onToggleTerminal={() => s.setTerminalOpen(!s.terminalOpen)}
        onOpenBrowser={() => useWorkbenchStore.getState().openBrowserTab()}
        onOpenObservability={() => setObservabilityOpen(true)}
        onOpenModels={() => s.setModelsOpen(true)}
        onOpenSettings={() => s.setSettingsOpen(true)}
        onElicitationRespond={actions.handleElicRespond}
        onAuthenticated={actions.handleAuthenticated}
        onLogout={actions.handleLogout}
        onCreateSession={actions.handleCreateSession}
        onSelectAgentKeepDraft={(id) => {
          // Only sync the draft screen when currently on a new-session draft;
          // inside an existing conversation, picking a runtime inside "新会话设置"
          // stays local until the user clicks "创建会话".
          if (useStudioStore.getState().activeConversationId === null) {
            actions.handleSelectAgent(id, { keepDraft: true });
          }
        }}
        onEnsureSession={actions.handleEnsureSession}
        onApplyModel={actions.handleApplyModel}
        onDiagnoseObservability={(prompt) => {
          setObservabilityOpen(false);
          void actions.handleSend(prompt, { delivery: "auto", preserveDraft: true });
        }}
      />
    </div>
  );
}
