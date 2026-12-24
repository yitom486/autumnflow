import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as http from "node:http";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import {
  createHost,
  memoryLinkPair,
  webSocketLink,
  type Host,
  type WebSocketLike,
} from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AgentRuntime,
  ConversationList,
  ConversationView,
  StudioCatalog,
  type StudioPrincipal,
} from "../../shared/contracts";
import { AutumnFlowDurableKernel } from "../../server/durable";
import { RuntimeManager } from "../../server/runtime";
import {
  attachNodeChordWebSocket,
  CHORD_WS_PATH,
  StudioChordHost,
} from "../../server/chord";
import { projectTranscriptMessages } from "../../src/lib/durable-view-adapter";
import { ensureGatewayToken } from "../../server/universal/security";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIXTURE_AGENT = path.resolve(__dirname, "../fixtures/mock-acp-agent.ts");

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 8000,
  stepMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

async function createClientHost(): Promise<Host<StudioPrincipal>> {
  const client = createHost<StudioPrincipal>({
    onError: (err) => {
      console.error("[TestClientHost]", err);
    },
  });
  await client.load([], BACKGROUND_CONTEXT);
  return client;
}

describe("Chord multi-client real-time delta sync & WebSocket transport", () => {
  let tempDir = "";
  let workspace = "";
  let kernel: AutumnFlowDurableKernel;
  let manager: RuntimeManager;
  let chordHost: StudioChordHost;
  let httpServer: http.Server;
  let detachWs: (() => void) | null = null;
  let port = 0;

  beforeAll(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "af-chord-test-"));
    workspace = path.join(tempDir, "ws");
    await fsp.mkdir(workspace, { recursive: true });

    kernel = await AutumnFlowDurableKernel.open({
      dbPath: path.join(tempDir, "chord.sqlite"),
      toolOutputsDir: path.join(tempDir, "tool-outputs"),
    });
    manager = new RuntimeManager(kernel);
    await manager.init();

    await manager.upsertCustomAgent({
      id: "mock-chord-acp",
      name: "mock-chord-acp",
      title: "Mock Chord Agent",
      description: "Test agent for Chord sync",
      homepage: null,
      runtimeId: "mock-chord-acp",
      command: process.platform === "win32" ? "bun.exe" : "bun",
      args: ["run", FIXTURE_AGENT],
      env: {},
      defaultCwd: workspace,
      authHint: null,
      installHint: null,
    });

    chordHost = await StudioChordHost.start({ kernel, runtimeManager: manager });

    httpServer = http.createServer((_req, res) => {
      res.writeHead(404).end();
    });
    detachWs = await attachNodeChordWebSocket(httpServer, chordHost);
    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    port = (httpServer.address() as { port: number }).port;
  }, 20000);

  afterAll(async () => {
    detachWs?.();
    await new Promise<void>((resolve) => httpServer?.close(() => resolve()));
    await chordHost?.close();
    await manager?.shutdown();
    await kernel?.close();
    if (tempDir) {
      await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("rejects unauthenticated WebSocket upgrades on /api/chord with 401", async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${CHORD_WS_PATH}`);
      ws.once("unexpected-response", (_req, res) => {
        resolve(res.statusCode ?? 0);
        ws.terminate();
      });
      ws.once("open", () => {
        ws.close();
        reject(new Error("Expected 401 rejection, but socket opened"));
      });
      ws.once("error", () => {
        // unexpected-response already resolves above
      });
    });
    expect(status).toBe(401);
  });

  it("pages past 500 entries without gaps, duplicates or a stuck earlier button", async () => {
    const client = await createClientHost();
    const [serverLink, clientLink] = memoryLinkPair();
    chordHost.acceptLink(serverLink);
    client.connect(clientLink, { principal: { kind: "server" } }, BACKGROUND_CONTEXT);
    const list = await client.get(ConversationList, {}, BACKGROUND_CONTEXT);
    const { conversationId } = await list.create(
      { agentId: "mock-chord-acp", cwd: workspace, title: "Long history" },
      BACKGROUND_CONTEXT,
    );
    const ids = await kernel.appendImportedEntries(conversationId, Array.from({ length: 525 }, (_, i) => ({
      kind: "af.system" as const,
      data: { text: String(i), kind: null, createdAt: Date.now() },
    })));
    const view = await client.get(ConversationView, { conversationId }, BACKGROUND_CONTEXT);
    try {
      const middle = await view.readHistory({ entryId: ids[100], direction: "around" }, BACKGROUND_CONTEXT);
      const before = await view.readHistory({ entryId: middle.oldestEntryId!, direction: "before" }, BACKGROUND_CONTEXT);
      const after = await view.readHistory({ entryId: middle.entries.at(-1)!.id, direction: "after" }, BACKGROUND_CONTEXT);
      expect([...before.entries, ...middle.entries, ...after.entries].map((e) => e.id)).toEqual(ids.slice(40, 160));
      expect(view.transcript.value.entries).toHaveLength(60);
      for (const loaded of [200, 200, 65, 0]) {
        expect((await view.loadEarlier({ limit: 200 }, BACKGROUND_CONTEXT)).loaded).toBe(loaded);
      }
      await waitUntil(() => !view.transcript.value.hasEarlier);
      expect(view.transcript.value.entries.map((entry) => entry.id)).toEqual(ids);
    } finally {
      view.release();
      list.release();
      await client.close(BACKGROUND_CONTEXT);
    }
  }, 15000);

  it("syncs multi-window live turns, cross-window permission resolution, and catalog deltas over WebSocket + memoryLinkPair", async () => {
    const token = ensureGatewayToken();

    // Client A connects over REAL authenticated WebSocket (`/api/chord?token=...`).
    // Always pass the socket to `webSocketLink()` synchronously before `open` so
    // `binaryType = "arraybuffer"` and the message listener are attached before the
    // server's initial `hello` frame arrives.
    const clientA = await createClientHost();
    const wsA = new WebSocket(
      `ws://127.0.0.1:${port}${CHORD_WS_PATH}?token=${encodeURIComponent(token)}`,
    );
    clientA.connect(
      webSocketLink(wsA as unknown as WebSocketLike),
      { principal: { kind: "server" } },
      BACKGROUND_CONTEXT,
    );

    // Client B connects over in-memory Chord link pair (simulating a second window).
    const clientB = await createClientHost();
    const [linkServer, linkClient] = memoryLinkPair();
    chordHost.acceptLink(linkServer);
    clientB.connect(linkClient, { principal: { kind: "server" } }, BACKGROUND_CONTEXT);

    // Acquire StudioCatalog & ConversationList on both clients.
    const catalogA = await clientA.get(StudioCatalog, {}, BACKGROUND_CONTEXT);
    const catalogB = await clientB.get(StudioCatalog, {}, BACKGROUND_CONTEXT);
    const listA = await clientA.get(ConversationList, {}, BACKGROUND_CONTEXT);
    const listB = await clientB.get(ConversationList, {}, BACKGROUND_CONTEXT);

    expect(catalogA.agents.value.some((a) => a.id === "mock-chord-acp")).toBe(true);

    // Capability toggle on Client A propagates live to Client B via Chord delta.
    await catalogA.setCapability(
      { kind: "tools", name: "prompt_form", enabled: false },
      BACKGROUND_CONTEXT,
    );
    await waitUntil(() => catalogB.capabilities.value.tools.prompt_form === false);
    expect(catalogB.capabilities.value.tools.prompt_form).toBe(false);

    // Connect runtime via AgentRuntime contract.
    const agentRefA = await clientA.get(
      AgentRuntime,
      { agentId: "mock-chord-acp" },
      BACKGROUND_CONTEXT,
    );
    const connectedStatus = await agentRefA.connect({ cwd: workspace }, BACKGROUND_CONTEXT);
    expect(connectedStatus.connected).toBe(true);

    // Create conversation from Client A -> appears in Client B's ConversationList.
    const created = await listA.create(
      { agentId: "mock-chord-acp", cwd: workspace, title: "Dual Window Test" },
      BACKGROUND_CONTEXT,
    );
    await waitUntil(() => String(created.conversationId) in listB.catalog.value.byId);

    // Both Client A and Client B hold the SAME ConversationView.
    const viewA = await clientA.get(
      ConversationView,
      { conversationId: created.conversationId },
      BACKGROUND_CONTEXT,
    );
    const viewB = await clientB.get(
      ConversationView,
      { conversationId: created.conversationId },
      BACKGROUND_CONTEXT,
    );

    // Client A sends a prompt that requests permission.
    const sendRes = await viewA.send(
      { requestId: "chord-req-1", text: "trigger_permission" },
      BACKGROUND_CONTEXT,
    );
    expect(sendRes.outcome).toBe("started");

    // Client B sees the pending permission AND catalog awaitingInteraction + attachedConversationIds live!
    await waitUntil(
      () =>
        viewB.interactions.value.permissions.length === 1 &&
        listB.catalog.value.byId[String(created.conversationId)]?.awaitingInteraction === true &&
        listB.attachedConversationIds.value.includes(created.conversationId),
    );
    const perm = viewB.interactions.value.permissions[0];
    expect(perm.kind).toBe("permission");

    // Client B approves the permission -> turn settles on BOTH Client A and Client B!
    const resolved = await viewB.respondPermission(
      { permissionId: perm.permissionId, outcome: { outcome: "selected", optionId: "allow" } },
      BACKGROUND_CONTEXT,
    );
    expect(resolved.resolved).toBe(true);

    await waitUntil(
      () =>
        !viewA.live.value.active &&
        viewA.transcript.value.entries.some((e) => e.kind === "af.turn") &&
        viewB.transcript.value.entries.some((e) => e.kind === "af.turn") &&
        listB.catalog.value.byId[String(created.conversationId)]?.lastTurnStatus === "done",
    );
    expect(listB.attachedConversationIds.value).toContain(created.conversationId);

    const turnA = viewA.transcript.value.entries.find((e) => e.kind === "af.turn");
    const turnB = viewB.transcript.value.entries.find((e) => e.kind === "af.turn");
    expect(turnA?.kind).toBe("af.turn");
    expect(turnB?.kind).toBe("af.turn");
    if (turnA?.kind === "af.turn" && turnB?.kind === "af.turn") {
      expect(turnA.data.text).toContain("allow");
      expect(turnB.data.text).toBe(turnA.data.text);
    }

    // Clean up clients.
    viewA.release();
    viewB.release();
    agentRefA.release();
    catalogA.release();
    catalogB.release();
    listA.release();
    listB.release();
    await clientA.close(BACKGROUND_CONTEXT);
    await clientB.close(BACKGROUND_CONTEXT);
    wsA.close();
  }, 25000);

  it("streams >18 MiB transcripts over WebSocket without hitting the 16 MiB wire limit and preserves deduplicated user images", async () => {
    const token = ensureGatewayToken();
    const client = await createClientHost();
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}${CHORD_WS_PATH}?token=${encodeURIComponent(token)}`,
    );
    client.connect(
      webSocketLink(ws as unknown as WebSocketLike),
      { principal: { kind: "server" } },
      BACKGROUND_CONTEXT,
    );

    const list = await client.get(ConversationList, {}, BACKGROUND_CONTEXT);
    const { conversationId } = await list.create(
      { agentId: "mock-chord-acp", cwd: workspace, title: "Large >18MiB Session" },
      BACKGROUND_CONTEXT,
    );

    // Build >18 MiB of entries (high-entropy tool outputs + duplicated user image blocks)
    const sampleImgB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const imported: Parameters<AutumnFlowDurableKernel["appendImportedEntries"]>[1] = [];
    const now = Date.now();
    // 20 turns * ~960 KB = ~19.2 MiB
    for (let i = 0; i < 20; i++) {
      // Mix deterministic pseudo-random hex so it cannot trivially compress away to nothing
      const chunk = Array.from({ length: 12_000 }, (_, k) => ((i * 97 + k * 31) & 0xff).toString(16).padStart(2, "0")).join("");
      const toolCalls = Array.from({ length: 40 }, (_, t) => ({
        id: `tc-${i}-${t}`,
        title: `Run step ${i}-${t}`,
        kind: "bash",
        name: "bash",
        status: "completed" as const,
        startedAt: now + i,
        completedAt: now + i + 1,
        rawInput: { cmd: `echo ${t}`, payload: chunk.slice(0, 8000) },
        locations: [],
        rawOutput: chunk.slice(0, 16000),
        rawError: null,
        content: [],
        outputOverflow: null,
        exitCode: 0,
        subagentId: null,
        subagentLabel: null,
      }));
      imported.push({
        kind: "af.turn",
        data: {
          turnId: `large-turn-${i}`,
          externalTurnId: null,
          userEntryId: null,
          status: "done",
          stopReason: "end_turn",
          errorMessage: null,
          errorKind: null,
          errorNextAction: null,
          text: `Turn ${i} summary`,
          progressText: null,
          thought: null,
          thoughtTiming: null,
          toolCalls,
          plan: [],
          contentBlocks: [],
          artifacts: [],
          images: [],
          usage: null,
          model: null,
          mode: null,
          startedAt: now + i,
          completedAt: now + i + 1,
        },
      });
    }
    // Newest entry: af.user with duplicated image in both blocks and images
    imported.push({
      kind: "af.user",
      data: {
        requestId: "large-img-req",
        text: "Check image",
        displayText: "Check image",
        blocks: [
          { type: "text", text: "Check image" },
          { type: "image", data: sampleImgB64, mimeType: "image/png", name: "shot.png" },
        ],
        images: [{ src: `data:image/png;base64,${sampleImgB64}`, mimeType: "image/png", name: "shot.png" }],
        externalMessageId: null,
        createdAt: now + 100,
      },
    });

    await kernel.appendImportedEntries(conversationId, imported);

    const view = await client.get(ConversationView, { conversationId }, BACKGROUND_CONTEXT);
    try {
      expect(view.state.value.kind).toBe("live");
      expect(view.transcript.value.entries.length).toBeGreaterThan(0);
      expect(view.transcript.value.entries.length).toBeLessThan(imported.length);
      expect(view.transcript.value.hasEarlier).toBe(true);

      const projected = projectTranscriptMessages(view.transcript.value);
      const lastUser = projected.find((m) => m.role === "user");
      expect(lastUser?.images).toEqual([
        { src: `data:image/png;base64,${sampleImgB64}`, mimeType: "image/png" },
      ]);

      const page1 = await view.loadEarlier({ limit: 60 }, BACKGROUND_CONTEXT);
      expect(page1.loaded).toBeGreaterThan(0);
    } finally {
      view.release();
      list.release();
      await client.close(BACKGROUND_CONTEXT);
      ws.close();
    }
  }, 25000);
});
