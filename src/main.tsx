import React, { Suspense, lazy } from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { HostProvider } from "@earendil-works/chord/react";
import App from "@/App";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { ErrorToast } from "@/components/ErrorToast";
import { UpdateNotice } from "@/components/UpdateNotice";
import { MountOnFirstOpen } from "@/components/MountOnFirstOpen";
import { GatewayTokenGate } from "@/components/GatewayTokenGate";
import { useWorkbenchStore } from "@/stores/useWorkbenchStore";
import { initChordClient } from "@/lib/chord-client";
import { installGlobalErrorCapture, reportError } from "@/lib/error-bus";
import { bootstrapGatewayToken, isCookieAuth, verifyGatewayToken } from "@/lib/gateway-auth";
import "@/index.css";

const SettingsModal = lazy(() =>
  import("@/components/workbench/SettingsModal").then((m) => ({ default: m.SettingsModal })),
);
const CommandPalette = lazy(() =>
  import("@/components/workbench/CommandPalette").then((m) => ({ default: m.CommandPalette })),
);
const WorkspacePickerModal = lazy(() =>
  import("@/components/universal/WorkspacePickerModal").then((m) => ({ default: m.WorkspacePickerModal })),
);

function WorkbenchOverlays() {
  const settingsOpen = useWorkbenchStore((s) => s.settingsOpen);
  const paletteOpen = useWorkbenchStore((s) => s.paletteOpen);
  const workspacePickerOpen = useWorkbenchStore((s) => s.workspacePickerOpen);

  return (
    <>
      <MountOnFirstOpen isOpen={settingsOpen}>
        <Suspense fallback={null}>
          <SettingsModal />
        </Suspense>
      </MountOnFirstOpen>
      <MountOnFirstOpen isOpen={paletteOpen}>
        <Suspense fallback={null}>
          <CommandPalette />
        </Suspense>
      </MountOnFirstOpen>
      <MountOnFirstOpen isOpen={workspacePickerOpen}>
        <Suspense fallback={null}>
          <WorkspacePickerModal />
        </Suspense>
      </MountOnFirstOpen>
    </>
  );
}

installGlobalErrorCapture();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5000,
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

const root = ReactDOM.createRoot(document.getElementById("root")!);

async function renderApp() {
  const chordHost = await initChordClient();
  root.render(
    <React.StrictMode>
      <ErrorBoundary>
        <HostProvider host={chordHost}>
          <QueryClientProvider client={queryClient}>
            <ErrorBoundary>
              <App />
            </ErrorBoundary>
            <ErrorToast />
            <UpdateNotice />
            <WorkbenchOverlays />
          </QueryClientProvider>
        </HostProvider>
      </ErrorBoundary>
    </React.StrictMode>,
  );
}

function renderGate(reason: "missing" | "rejected" | "error", detail?: string) {
  root.render(
    <React.StrictMode>
      <GatewayTokenGate
        reason={reason}
        detail={detail}
        onAuthorized={() => {
          void renderApp();
        }}
      />
      <ErrorToast />
    </React.StrictMode>,
  );
}

/**
 * 启动顺序：先拿网关令牌（Electron preload / 地址栏 ?token= / localStorage），
 * 校验通过后初始化 Chord 客户端并渲染应用；令牌缺失或被拒 → 令牌页。
 */
async function boot() {
  let token: string | null;
  try {
    token = await bootstrapGatewayToken();
  } catch (err) {
    reportError("GatewayAuth", err);
    renderGate("error", `读取网关令牌失败：${(err as Error)?.message || err}`);
    return;
  }
  if (!token && !isCookieAuth()) {
    renderGate("missing");
    return;
  }
  const state = await verifyGatewayToken();
  if (state === "unauthorized") {
    renderGate("rejected");
    return;
  }
  await renderApp();
}

void boot();
