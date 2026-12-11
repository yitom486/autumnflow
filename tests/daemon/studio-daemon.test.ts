// @vitest-environment node
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { serve } from "@hono/node-server";
import { WebSocket as WsClient } from "ws";
import { createHost, webSocketLink, type WebSocketLike } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ConversationList, StudioCatalog, type StudioPrincipal } from "../../shared/contracts";
import { attachNodeChordProxy } from "../../server/chord";
import {
  probeExistingDaemon,
  readDaemonDescriptor,
  setActiveDaemonClient,
  startStudioDaemonServer,
  type RunningStudioDaemon,
} from "../../server/daemon";
import { buildApp, shutdownBridges } from "../../server/gateway";
import { shutdownStudioCore } from "../../server/studio-core";
import { ensureGatewayToken } from "../../server/universal/security";

async function startProxyGateway(daemonWsUrl: string, token: string) {
  const app = buildApp();
  let port = 0;
  const server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
    const srv = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info: AddressInfo) => {
      port = info.port;
      resolve(srv);
    });
    srv.once("error", reject);
  });
  const detachProxy = await attachNodeChordProxy(server as never, daemonWsUrl, token);
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/api/chord?token=${encodeURIComponent(token)}`,
    async close() {
      detachProxy();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        setTimeout(resolve, 500).unref?.();
      });
      await shutdownBridges();
    },
  };
}

async function connectChordClient(wsUrl: string) {
  const host = createHost<StudioPrincipal>({
    onError: () => {},
  });
  await host.load([], BACKGROUND_CONTEXT);
  const ws = new WsClient(wsUrl);
  const link = webSocketLink(ws as unknown as WebSocketLike);
  host.connect(link, { principal: { kind: "server" } }, BACKGROUND_CONTEXT);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Chord WS open timeout")), 5_000);
    ws.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  return {
    host,
    async close() {
      try {
        ws.close();
      } catch {
        // ignore
      }
      await host.close(BACKGROUND_CONTEXT).catch(() => {});
    },
  };
}

async function waitFor<T>(fn: () => T | undefined | null, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value !== undefined && value !== null) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

describe("standalone Chord StudioCore daemon", () => {
  let tmpDir: string;
  let daemon: RunningStudioDaemon | null = null;
  let prevHome: string | undefined;

  beforeEach(async () => {
    prevHome = process.env.AUTUMNFLOW_HOME;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-daemon-test-"));
    process.env.AUTUMNFLOW_HOME = tmpDir;
    setActiveDaemonClient(null);
    await shutdownStudioCore();
  });

  afterEach(async () => {
    setActiveDaemonClient(null);
    if (daemon) {
      await daemon.close("test cleanup");
      daemon = null;
    }
    await shutdownStudioCore();
    if (prevHome === undefined) delete process.env.AUTUMNFLOW_HOME;
    else process.env.AUTUMNFLOW_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("proxies Chord WS & HTTP routes across a gateway restart without stopping the daemon", async () => {
    const token = ensureGatewayToken();
    daemon = await startStudioDaemonServer({
      port: 0,
      mode: "development",
      appHome: tmpDir,
      skipMcp: true,
      kernel: { dbPath: path.join(tmpDir, "autumnflow.sqlite") },
    });

    // State file written & health endpoint requires auth
    const desc = readDaemonDescriptor("development", tmpDir);
    expect(desc?.pid).toBe(process.pid);
    expect(desc?.port).toBe(daemon.descriptor.port);

    const unauth = await fetch(`${daemon.baseUrl}/daemon/health`);
    expect(unauth.status).toBe(401);

    const client = await probeExistingDaemon({ mode: "development", appHome: tmpDir, token });
    expect(client).not.toBeNull();
    setActiveDaemonClient(client);

    // Gateway #1 proxies both HTTP and binary Chord WebSocket frames to the daemon
    const gw1 = await startProxyGateway(client!.wsUrl, token);
    const chord1 = await connectChordClient(gw1.wsUrl);
    try {
      const daemonInfoRes = await fetch(`${gw1.baseUrl}/api/universal/daemon`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(daemonInfoRes.status).toBe(200);
      const daemonInfo = (await daemonInfoRes.json()) as { ok: boolean; mode: string; healthy: boolean };
      expect(daemonInfo.ok).toBe(true);
      expect(daemonInfo.mode).toBe("daemon");
      expect(daemonInfo.healthy).toBe(true);

      const agentsRes = await fetch(`${gw1.baseUrl}/api/universal/agents`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(agentsRes.status).toBe(200);
      const agentsBody = (await agentsRes.json()) as { ok: boolean; agents: unknown[] };
      expect(agentsBody.ok).toBe(true);
      expect(agentsBody.agents.length).toBeGreaterThan(0);

      // Hold StudioCatalog & ConversationList across the binary WS proxy
      const catalogObj = await chord1.host.get(StudioCatalog, {}, BACKGROUND_CONTEXT);
      const listObj = await chord1.host.get(ConversationList, {}, BACKGROUND_CONTEXT);

      expect(catalogObj.agents.value.length).toBeGreaterThan(0);

      const created = await listObj.create(
        {
          agentId: "claude",
          title: "Persist across gateway restart",
          openImmediately: false,
        },
        BACKGROUND_CONTEXT,
      );
      expect(created.conversationId).toBeGreaterThan(0);

      await waitFor(() =>
        listObj.catalog.value.byId[String(created.conversationId)] ?? null,
      );

      // Shut down Gateway #1 — daemon MUST stay alive and keep state untouched!
      await chord1.close();
      await gw1.close();

      const healthAfterGwShutdown = await client!.health();
      expect(healthAfterGwShutdown?.ok).toBe(true);
      expect(healthAfterGwShutdown?.pid).toBe(process.pid);

      // Boot Gateway #2 attached to the SAME daemon and verify state survived intact
      setActiveDaemonClient(client);
      const gw2 = await startProxyGateway(client!.wsUrl, token);
      const chord2 = await connectChordClient(gw2.wsUrl);
      try {
        const listObj2 = await chord2.host.get(ConversationList, {}, BACKGROUND_CONTEXT);
        const persistedRow = await waitFor(
          () => listObj2.catalog.value.byId[String(created.conversationId)] ?? null,
        );
        expect(persistedRow.title).toBe("Persist across gateway restart");
      } finally {
        await chord2.close();
        await gw2.close();
      }
    } finally {
      await daemon.close("test done");
      daemon = null;
    }

    // Descriptor file cleaned up on daemon shutdown
    expect(readDaemonDescriptor("development", tmpDir)).toBeNull();
  });

  it("supports graceful drain shutdown via POST /daemon/shutdown", async () => {
    const token = ensureGatewayToken();
    let shutdownCallbackCalled = false;
    daemon = await startStudioDaemonServer({
      port: 0,
      mode: "development",
      appHome: tmpDir,
      skipMcp: true,
      kernel: { dbPath: path.join(tmpDir, "drain-daemon.sqlite") },
      onShutdownRequested: () => {
        shutdownCallbackCalled = true;
      },
    });

    const client = await probeExistingDaemon({ mode: "development", appHome: tmpDir, token });
    expect(client).not.toBeNull();

    const beforeHealth = await client!.health();
    expect(beforeHealth?.activeWork.draining).toBe(false);

    const accepted = await client!.requestShutdown({ drain: true, drainTimeoutMs: 5_000 });
    expect(accepted).toBe(true);

    await waitFor(() => (shutdownCallbackCalled ? true : null), 5_000);
    expect(readDaemonDescriptor("development", tmpDir)).toBeNull();
    daemon = null;
  });
});
