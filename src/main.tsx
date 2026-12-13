import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { HostProvider } from "@earendil-works/chord/react";
import App from "@/App";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { ErrorToast } from "@/components/ErrorToast";
import { UpdateNotice } from "@/components/UpdateNotice";
import { SettingsModal } from "@/components/workbench/SettingsModal";
import { CommandPalette } from "@/components/workbench/CommandPalette";
import { WorkspacePickerModal } from "@/components/universal/WorkspacePickerModal";
import { GatewayTokenGate } from "@/components/GatewayTokenGate";
import { initChordClient } from "@/lib/chord-client";
import { installGlobalErrorCapture, reportError } from "@/lib/error-bus";
import { bootstrapGatewayToken, isCookieAuth, verifyGatewayToken } from "@/lib/gateway-auth";
import "@/index.css";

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
            <SettingsModal />
            <CommandPalette />
            <WorkspacePickerModal />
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
