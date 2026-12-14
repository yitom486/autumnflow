import React, { Suspense, lazy } from "react";
import { MountOnFirstOpen } from "@/components/MountOnFirstOpen";
import { Skeleton } from "@/components/ui/skeleton";
import type { SessionSettings } from "@/components/universal/SessionSettingsModal";
import type { AgentSummary, ConfigOptionLike, PendingElicitation } from "@/lib/universal-api";

type LazyModalComponent = React.ComponentType<Record<string, unknown>>;

function lazyModal(name: string, loader: () => Promise<LazyModalComponent>) {
  return lazy(() =>
    loader()
      .then((comp) => ({ default: comp }))
      .catch((err) => {
        console.error(`[App] lazy chunk "${name}" failed to load:`, err);
        throw err;
      }),
  );
}

const SessionSettingsModal = lazyModal(
  "SessionSettingsModal",
  () => import("@/components/universal/SessionSettingsModal").then((m) => m.SessionSettingsModal as unknown as LazyModalComponent),
);
const ProvidersModal = lazyModal(
  "ProvidersModal",
  () => import("@/components/universal/ProvidersModal").then((m) => m.ProvidersModal as unknown as LazyModalComponent),
);
const UniversalAuthModal = lazyModal(
  "UniversalAuthModal",
  () => import("@/components/universal/AuthModal").then((m) => m.UniversalAuthModal as unknown as LazyModalComponent),
);
const CustomAgentModal = lazyModal(
  "CustomAgentModal",
  () => import("@/components/universal/CustomAgentModal").then((m) => m.CustomAgentModal as unknown as LazyModalComponent),
);
const GitChangesModal = lazyModal(
  "GitChangesModal",
  () => import("@/components/universal/GitChangesModal").then((m) => m.GitChangesModal as unknown as LazyModalComponent),
);
const TerminalWorkspace = lazyModal(
  "TerminalWorkspace",
  () => import("@/components/universal/TerminalWorkspace").then((m) => m.TerminalWorkspace as unknown as LazyModalComponent),
);
const ModelBrowserModal = lazyModal(
  "ModelBrowserModal",
  () => import("@/components/universal/ModelBrowserModal").then((m) => m.ModelBrowserModal as unknown as LazyModalComponent),
);
const ObservabilityDashboard = lazyModal(
  "ObservabilityDashboard",
  () => import("@/components/universal/ObservabilityDashboard").then((m) => m.ObservabilityDashboard as unknown as LazyModalComponent),
);

function LazyModalFallback() {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/60 backdrop-blur-sm">
      <div className="w-full max-w-md space-y-2 rounded-2xl border border-border bg-card p-4">
        <Skeleton className="h-5 w-2/5" />
        <Skeleton className="h-3.5 w-full" />
        <Skeleton className="h-3.5 w-4/5" />
        <Skeleton className="h-3.5 w-3/5" />
      </div>
    </div>
  );
}

export interface StudioModalsProps {
  agents: AgentSummary[];
  activeAgent?: AgentSummary;
  activeAgentId: string;
  authOk: boolean | null;
  effectiveCwd: string | null;
  elicitations: PendingElicitation[];
  respondingId: string | null;
  busy: boolean;
  sessionLoading: boolean;
  modelOption: ConfigOptionLike | null;
  currentModelId?: string;
  supportsAdditionalDirs: boolean;
  supportsMcpHttp: boolean;
  authOpen: boolean;
  settingsOpen: boolean;
  providersOpen: boolean;
  customOpen: boolean;
  gitChangesOpen: boolean;
  gitDiffFile: string | null;
  terminalOpen: boolean;
  terminalTasks?:React.ReactNode;
  modelsOpen: boolean;
  observabilityOpen: boolean;
  onCloseAuth: () => void;
  onCloseSettings: () => void;
  onCloseProviders: () => void;
  onCloseCustom: () => void;
  onCloseGitChanges: () => void;
  onCloseTerminal: () => void;
  onCloseModels: () => void;
  onCloseObservability: () => void;
  onElicitationRespond: (
    elic: PendingElicitation,
    result: import("@agentclientprotocol/sdk").CreateElicitationResponse,
  ) => Promise<void>;
  onAuthenticated: () => Promise<void>;
  onLogout: () => Promise<void>;
  onCreateSession: (settings: SessionSettings) => Promise<void>;
  onSelectAgentKeepDraft: (agentId: string) => void;
  onEnsureSession: () => Promise<void>;
  onApplyModel: (modelId: string) => Promise<void>;
  onDiagnoseObservability: (prompt: string) => void;
}

/** Lazy-mounted Studio modal suite kept out of the main `App.tsx` shell. */
export const StudioModals: React.FC<StudioModalsProps> = (p) => (
  <>
    <MountOnFirstOpen isOpen={p.authOpen}>
      <Suspense fallback={p.authOpen ? <LazyModalFallback /> : null}>
        <UniversalAuthModal
          pendingElicitations={p.elicitations}
          respondingId={p.respondingId}
          onElicitationRespond={p.onElicitationRespond}
          isOpen={p.authOpen}
          onClose={p.onCloseAuth}
          agent={p.activeAgent}
          onAuthenticated={p.onAuthenticated}
          onLogout={p.onLogout}
          authOk={p.authOk}
        />
      </Suspense>
    </MountOnFirstOpen>

    <MountOnFirstOpen isOpen={p.settingsOpen}>
      <Suspense fallback={p.settingsOpen ? <LazyModalFallback /> : null}>
        <SessionSettingsModal
          isOpen={p.settingsOpen}
          onClose={p.onCloseSettings}
          onCreate={(settings: SessionSettings) => void p.onCreateSession(settings)}
          busy={p.busy}
          defaultCwdHint={p.effectiveCwd || undefined}
          supportsAdditionalDirs={p.supportsAdditionalDirs}
          supportsMcpHttp={p.supportsMcpHttp}
          agents={p.agents}
          activeAgentId={p.activeAgentId}
          onSelectAgent={p.onSelectAgentKeepDraft}
        />
      </Suspense>
    </MountOnFirstOpen>

    <MountOnFirstOpen isOpen={p.providersOpen}>
      <Suspense fallback={p.providersOpen ? <LazyModalFallback /> : null}>
        <ProvidersModal
          isOpen={p.providersOpen}
          onClose={p.onCloseProviders}
          agentId={p.activeAgentId}
        />
      </Suspense>
    </MountOnFirstOpen>

    <MountOnFirstOpen isOpen={p.customOpen}>
      <Suspense fallback={p.customOpen ? <LazyModalFallback /> : null}>
        <CustomAgentModal
          isOpen={p.customOpen}
          onClose={p.onCloseCustom}
          agents={p.agents}
          onChanged={() => {
            // Chord StudioCatalog pushes updated custom agents live automatically.
          }}
        />
      </Suspense>
    </MountOnFirstOpen>

    <MountOnFirstOpen isOpen={p.gitChangesOpen}>
      <Suspense fallback={p.gitChangesOpen ? <LazyModalFallback /> : null}>
        <GitChangesModal
          isOpen={p.gitChangesOpen}
          onClose={p.onCloseGitChanges}
          cwd={p.effectiveCwd}
          initialFilePath={p.gitDiffFile}
        />
      </Suspense>
    </MountOnFirstOpen>

    <MountOnFirstOpen isOpen={p.terminalOpen}>
      <Suspense fallback={p.terminalOpen ? <LazyModalFallback /> : null}>
        <TerminalWorkspace
          isOpen={p.terminalOpen}
          tasks={p.terminalTasks}
          onClose={p.onCloseTerminal}
          cwd={p.effectiveCwd}
        />
      </Suspense>
    </MountOnFirstOpen>

    <MountOnFirstOpen isOpen={p.modelsOpen}>
      <Suspense fallback={p.modelsOpen ? <LazyModalFallback /> : null}>
        <ModelBrowserModal
          isOpen={p.modelsOpen}
          onClose={p.onCloseModels}
          catalog={null}
          modelOption={p.modelOption}
          currentModelId={p.currentModelId}
          discovering={p.sessionLoading}
          onRefresh={() => void p.onEnsureSession()}
          onApply={(modelId: string) => void p.onApplyModel(modelId)}
        />
      </Suspense>
    </MountOnFirstOpen>

    <MountOnFirstOpen isOpen={p.observabilityOpen}>
      <Suspense fallback={p.observabilityOpen ? <LazyModalFallback /> : null}>
        <ObservabilityDashboard
          isOpen={p.observabilityOpen}
          onClose={p.onCloseObservability}
          onDiagnose={p.onDiagnoseObservability}
        />
      </Suspense>
    </MountOnFirstOpen>
  </>
);
