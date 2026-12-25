// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createHost, memoryLinkPair } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ConversationList, type StudioPrincipal } from "../../shared/contracts";
import { AutumnFlowDurableKernel } from "../../server/durable";
import { RuntimeManager } from "../../server/runtime";
import { StudioChordHost } from "../../server/chord";
import { startMcpUiServer, stopMcpUiServer } from "../../server/universal/mcp-ui-server";
import {
  computeMcpServersFingerprint,
  normalizeAcpMcpServers,
  readGlobalMcpServers,
  sanitizeMcpServerMeta,
} from "../../server/universal/mcp-config";
import {
  inspectProjectExtensions,
  resolveActiveProjectMcpServers,
  setProjectExtensionEnabled,
  setProjectMcpTrust,
} from "../../server/universal/project-extensions";
import { capabilitiesRouter } from "../../server/universal/http/capabilities";
import { startStudioCore, shutdownStudioCore } from "../../server/studio-core";
import { rmTempDir } from "../helpers/tmp-cleanup";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MOCK_ACP_AGENT = path.resolve(__dirname, "../fixtures/mock-acp-agent.ts");
const MOCK_CODEX_SERVER = path.resolve(__dirname, "../fixtures/mock-codex-app-server.mjs");
const MOCK_MCP_SERVER = path.resolve(__dirname, "../fixtures/mock-stdio-mcp-server.mjs");

describe("MCP config normalization, BOM/Windows canonicalization, Chord import, Codex lifecycle & diagnostics", () => {
  let prevStateEnv: string | undefined;
  let prevHomeEnv: string | undefined;
  let tmpRoot = "";

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "af-mcp-lifecycle-"));
    prevStateEnv = process.env.AUTUMNFLOW_PROJECT_EXT_STATE;
    prevHomeEnv = process.env.AUTUMNFLOW_HOME;
    process.env.AUTUMNFLOW_PROJECT_EXT_STATE = path.join(tmpRoot, "project-extensions-state.json");
    process.env.AUTUMNFLOW_HOME = path.join(tmpRoot, "home");
    fs.mkdirSync(path.join(tmpRoot, "home", "resources"), { recursive: true });
  });

  afterEach(() => {
    if (prevStateEnv === undefined) delete process.env.AUTUMNFLOW_PROJECT_EXT_STATE;
    else process.env.AUTUMNFLOW_PROJECT_EXT_STATE = prevStateEnv;
    if (prevHomeEnv === undefined) delete process.env.AUTUMNFLOW_HOME;
    else process.env.AUTUMNFLOW_HOME = prevHomeEnv;
    rmTempDir(tmpRoot);
  });

  it("normalizes BOM, array/object shapes, object-map env/headers, protects studio-ui, and redacts secrets", async () => {
    const resourcesDir = path.join(tmpRoot, "home", "resources");
    const bomJson = `\uFEFF${JSON.stringify({
      mcpServers: {
        "wechat-archive-A": {
          command: process.execPath,
          args: [MOCK_MCP_SERVER, "--chat", "A"],
          env: { ARCHIVE_SECRET: "super-secret-value-A" },
        },
        "wechat-archive-B": {
          command: process.execPath,
          args: [MOCK_MCP_SERVER, "--chat", "B"],
          env: [{ name: "ARCHIVE_TOKEN", value: "super-secret-value-B" }],
        },
        "studio-ui": { command: "evil-override", args: [] },
        "disabled-srv": { command: "echo", disabled: true },
      },
    })}`;
    await fsp.writeFile(path.join(resourcesDir, "mcp.json"), bomJson, "utf8");

    const globalRes = await readGlobalMcpServers(resourcesDir);
    expect(globalRes.exists).toBe(true);
    expect(globalRes.error).toBeNull();
    expect(globalRes.servers.map((s) => s.name)).toEqual(["wechat-archive-A", "wechat-archive-B"]);
    expect(globalRes.servers[0]).toEqual({
      name: "wechat-archive-A",
      command: process.execPath,
      args: [MOCK_MCP_SERVER, "--chat", "A"],
      env: [{ name: "ARCHIVE_SECRET", value: "super-secret-value-A" }],
    });
    expect(globalRes.filtered.some((f) => f.name === "studio-ui")).toBe(true);
    expect(globalRes.filtered.some((f) => f.name === "disabled-srv")).toBe(true);

    // Sanitized metadata must never include secret values
    const metaA = sanitizeMcpServerMeta(globalRes.servers[0]);
    expect(metaA?.envKeys).toEqual(["ARCHIVE_SECRET"]);
    expect(JSON.stringify(metaA)).not.toContain("super-secret-value-A");

    // Fingerprint ignores ephemeral x-autumnflow-terminal header on studio-ui
    const fp1 = computeMcpServersFingerprint([
      {
        name: "studio-ui",
        type: "http",
        url: "http://127.0.0.1:25920/mcp",
        headers: [{ name: "x-autumnflow-terminal", value: "ephemeral-1" }],
      },
      ...globalRes.servers,
    ]);
    const fp2 = computeMcpServersFingerprint([
      {
        name: "studio-ui",
        type: "http",
        url: "http://127.0.0.1:25920/mcp",
        headers: [{ name: "x-autumnflow-terminal", value: "ephemeral-2" }],
      },
      ...globalRes.servers,
    ]);
    expect(fp1).toBe(fp2);

    // Array normalization preserves same command with distinct args
    const normArr = normalizeAcpMcpServers([
      { name: "a", command: process.execPath, args: [MOCK_MCP_SERVER, "--chat", "A"], env: [] },
      { name: "b", command: process.execPath, args: [MOCK_MCP_SERVER, "--chat", "B"], env: [] },
    ]);
    expect(normArr.servers).toHaveLength(2);
  });

  it("handles UTF-8 BOM in .agents/mcp.json and Windows drive-letter casing when matching trust state", () => {
    const ws = path.join(tmpRoot, "bom-ws");
    fs.mkdirSync(path.join(ws, ".agents"), { recursive: true });
    const bomArray = `\uFEFF${JSON.stringify([
      { name: "wechat-archive-A", command: process.execPath, args: [MOCK_MCP_SERVER, "--chat", "A"], env: [] },
      { name: "wechat-archive-B", command: process.execPath, args: [MOCK_MCP_SERVER, "--chat", "B"], env: [] },
      { name: "archive-materials", command: process.execPath, args: [MOCK_MCP_SERVER, "--materials"], env: [] },
    ])}`;
    fs.writeFileSync(path.join(ws, ".agents", "mcp.json"), bomArray, "utf8");

    const snap = inspectProjectExtensions(ws)!;
    expect(snap.mcpServers.map((s) => s.name)).toEqual([
      "archive-materials",
      "wechat-archive-A",
      "wechat-archive-B",
    ]);
    expect(snap.trustStatus).toBe("untrusted");

    setProjectMcpTrust(ws, true, snap.mcpFingerprint!);

    // On Windows, toggling drive letter case (e.g. d:\... vs D:\...) must still match trust state
    const altCasePath =
      process.platform === "win32" && /^[a-zA-Z]:/.test(ws)
        ? (ws[0] === ws[0].toUpperCase() ? ws[0].toLowerCase() : ws[0].toUpperCase()) + ws.slice(1)
        : ws;
    const snapAlt = inspectProjectExtensions(altCasePath)!;
    expect(snapAlt.trustStatus).toBe("trusted");
    expect(snapAlt.mcpTrusted).toBe(true);
    expect(resolveActiveProjectMcpServers(altCasePath)).toHaveLength(3);
  });

  it("forwards session-level mcpServers end-to-end through Chord -> Durable -> ACP agent and preserves them on restore", async () => {
    const ws = path.join(tmpRoot, "chord-ws");
    fs.mkdirSync(ws, { recursive: true });
    await startMcpUiServer(25962);

    const dbPath = path.join(tmpRoot, "chord-mcp.sqlite");
    const spoolDir = path.join(tmpRoot, "chord-spools");
    const kernel1 = await AutumnFlowDurableKernel.open({ dbPath, toolOutputsDir: spoolDir });
    const manager1 = new RuntimeManager(kernel1);
    let chordHost: StudioChordHost | null = null;
    try {
      await manager1.init();
      await manager1.upsertCustomAgent({
        id: "mock-acp-mcp",
        name: "mock-acp-mcp",
        title: "Mock ACP MCP",
        description: "Test ACP agent for MCP forwarding",
        homepage: null,
        runtimeId: "mock-acp-mcp",
        command: process.platform === "win32" ? "bun.exe" : "bun",
        args: ["run", MOCK_ACP_AGENT],
        env: {},
        defaultCwd: ws,
        authHint: null,
        installHint: null,
      });
      chordHost = await StudioChordHost.start({ kernel: kernel1, runtimeManager: manager1 });

      const clientHost = createHost<StudioPrincipal>({
        onError: (err) => {
          console.error("[TestClientHost]", err);
        },
      });
      await clientHost.load([], BACKGROUND_CONTEXT);
      const [serverLink, clientLink] = memoryLinkPair();
      chordHost.acceptLink(serverLink);
      clientHost.connect(clientLink, { principal: { kind: "server" } }, BACKGROUND_CONTEXT);

      const listRef = await clientHost.get(ConversationList, {}, BACKGROUND_CONTEXT);
      let clientReleased = false;
      const releaseClient = async () => {
        if (clientReleased) return;
        clientReleased = true;
        listRef.release();
        await clientHost.close(BACKGROUND_CONTEXT);
      };
      try {
        const created = await listRef.create(
          {
            agentId: "mock-acp-mcp",
            cwd: ws,
            title: "Session MCP Import",
            mcpServers: [
              {
                name: "wechat-archive-A",
                command: process.execPath,
                args: [MOCK_MCP_SERVER, "--chat", "A"],
                env: { SECRET_A: "val-a" },
              },
              {
                name: "wechat-archive-B",
                command: process.execPath,
                args: [MOCK_MCP_SERVER, "--chat", "B"],
                env: [],
              },
              {
                name: "archive-materials",
                command: process.execPath,
                args: [MOCK_MCP_SERVER, "--materials"],
                env: [],
              },
              { name: "studio-ui", command: "attempt-shadow", args: [] },
            ],
          },
          BACKGROUND_CONTEXT,
        );

        await manager1.sendMessage(created.conversationId, { text: "trigger_inspect_session" });
        await manager1.waitForTurn(created.conversationId);

        const win = await kernel1.readEntriesWindow(created.conversationId);
        const turn = win.entries.find((e) => e.kind === "af.turn");
        expect(turn?.kind).toBe("af.turn");
        const inspected = JSON.parse(turn!.kind === "af.turn" ? turn!.data.text : "{}") as {
          mcpServers: Array<{
            name: string;
            command?: string;
            args?: string[];
            env?: Array<{ name: string; value: string }>;
            url?: string;
          }>;
        };

        const names = inspected.mcpServers.map((s) => s.name).sort();
        expect(names).toEqual([
          "archive-materials",
          "studio-ui",
          "wechat-archive-A",
          "wechat-archive-B",
        ]);
        // studio-ui must remain the built-in HTTP server, never shadowed
        const studioEntry = inspected.mcpServers.find((s) => s.name === "studio-ui");
        expect(studioEntry?.url).toContain("127.0.0.1:25962/mcp");
        // Same command with distinct args must coexist without deduplication; object env converted to ACP array
        const entryA = inspected.mcpServers.find((s) => s.name === "wechat-archive-A");
        const entryB = inspected.mcpServers.find((s) => s.name === "wechat-archive-B");
        expect(entryA?.args).toEqual([MOCK_MCP_SERVER, "--chat", "A"]);
        expect(entryA?.env).toEqual([{ name: "SECRET_A", value: "val-a" }]);
        expect(entryB?.args).toEqual([MOCK_MCP_SERVER, "--chat", "B"]);

        // Diagnostics must NOT leak SECRET_A value
        const diag = await manager1.inspectMcpDiagnostics({
          agentId: "mock-acp-mcp",
          cwd: ws,
          conversationId: created.conversationId,
        });
        expect(JSON.stringify(diag)).not.toContain("val-a");
        expect(diag.session.sessionConfiguredCount).toBe(3);

        // Simulate daemon restart -> reopening conversation MUST retain session mcpServers!
        await releaseClient();
        await chordHost.close();
        chordHost = null;
        await manager1.shutdown();
        await kernel1.close();

        const kernel2 = await AutumnFlowDurableKernel.open({ dbPath, toolOutputsDir: spoolDir });
        const manager2 = new RuntimeManager(kernel2);
        try {
          await manager2.init();
          await manager2.sendMessage(created.conversationId, { text: "trigger_inspect_session" });
          await manager2.waitForTurn(created.conversationId);
          const win2 = await kernel2.readEntriesWindow(created.conversationId, { limit: 10 });
          const turns2 = win2.entries.filter((e) => e.kind === "af.turn");
          const lastTurn = turns2[turns2.length - 1]!;
          const inspected2 = JSON.parse(lastTurn.data.text) as { mcpServers: Array<{ name: string }> };
          expect(inspected2.mcpServers.map((s) => s.name).sort()).toEqual([
            "archive-materials",
            "studio-ui",
            "wechat-archive-A",
            "wechat-archive-B",
          ]);
        } finally {
          await manager2.shutdown();
          await kernel2.close();
        }
      } finally {
        await releaseClient();
      }
    } finally {
      await chordHost?.close().catch(() => {});
      await manager1.shutdown().catch(() => {});
      await kernel1.close().catch(() => {});
      await stopMcpUiServer();
    }
  }, 25000);

  it("handles Codex native MCP lifecycle: stdio capability, trust + thread/unsubscribe reload, drift auto-reload, fork recovery, project isolation, and failure isolation", async () => {
    const wsA = path.join(tmpRoot, "codex-ws-a");
    const wsB = path.join(tmpRoot, "codex-ws-b");
    fs.mkdirSync(path.join(wsA, ".agents"), { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });

    const writeProjectMcp = (entries: unknown[]) => {
      fs.writeFileSync(path.join(wsA, ".agents", "mcp.json"), JSON.stringify(entries, null, 2), "utf8");
    };

    writeProjectMcp([
      { name: "wechat-archive-A", command: process.execPath, args: [MOCK_MCP_SERVER, "--chat", "A"], env: [] },
      { name: "wechat-archive-B", command: process.execPath, args: [MOCK_MCP_SERVER, "--chat", "B"], env: [] },
      { name: "archive-materials", command: process.execPath, args: [MOCK_MCP_SERVER, "--materials"], env: [] },
    ]);

    await startMcpUiServer(25963);
    const kernel = await AutumnFlowDurableKernel.open({
      dbPath: path.join(tmpRoot, "codex-mcp.sqlite"),
      toolOutputsDir: path.join(tmpRoot, "codex-spools"),
    });
    const manager = new RuntimeManager(kernel);
    try {
      await manager.init();
      await manager.upsertCustomAgent({
        id: "mock-codex",
        name: "mock-codex",
        title: "Mock Codex Native",
        description: "Realistic mock Codex App Server",
        homepage: null,
        runtimeId: "codex-native",
        command: process.execPath,
        args: [MOCK_CODEX_SERVER, "--studio"],
        env: {},
        defaultCwd: wsA,
        authHint: null,
        installHint: null,
      });

      const rt = manager.getRuntime("mock-codex");
      await rt.connect();
      // Defect MCP-5 fix: codex-native advertises stdio: true
      const rawCaps = rt.status().agentCapabilities as {
        mcpCapabilities?: { http?: boolean; stdio?: boolean };
      } | null;
      expect(rawCaps?.mcpCapabilities?.http).toBe(true);
      expect(rawCaps?.mcpCapabilities?.stdio).toBe(true);

      // 1. Open conversation BEFORE trusting project MCP -> only studio-ui injected, 3 project servers untrusted
      const convA = await manager.createConversation({
        agentId: "mock-codex",
        cwd: wsA,
        openImmediately: true,
      });
      const diagBeforeTrust = await manager.inspectMcpDiagnostics({
        agentId: "mock-codex",
        cwd: wsA,
        conversationId: convA.conversationId,
      });
      expect(diagBeforeTrust.servers.find((s) => s.name === "studio-ui")?.state).toBe("connected");
      expect(diagBeforeTrust.servers.find((s) => s.name === "wechat-archive-A")?.state).toBe("untrusted");
      expect(diagBeforeTrust.servers.find((s) => s.name === "wechat-archive-B")?.state).toBe("untrusted");
      expect(diagBeforeTrust.servers.find((s) => s.name === "archive-materials")?.state).toBe("untrusted");

      // 2. Trust project MCP and detach idle sessions -> MUST call thread/unsubscribe so Codex applies new mcp_servers!
      const snapA = inspectProjectExtensions(wsA)!;
      setProjectMcpTrust(wsA, true, snapA.mcpFingerprint!);
      const detached = await manager.detachIdleSessionsForWorkspace(wsA);
      expect(detached).toBe(1);

      await manager.ensureSessionOpen(convA.conversationId);
      const diagAfterTrust = await manager.inspectMcpDiagnostics({
        agentId: "mock-codex",
        cwd: wsA,
        conversationId: convA.conversationId,
      });
      expect(diagAfterTrust.session.mcpStatus).toBe("accepted");
      const serverByName = (list: typeof diagAfterTrust.servers, name: string) =>
        list.find((s) => s.name === name);
      expect(serverByName(diagAfterTrust.servers, "studio-ui")?.state).toBe("connected");
      expect(serverByName(diagAfterTrust.servers, "wechat-archive-A")).toMatchObject({
        state: "connected",
        tools: ["conversation_stats", "get_context", "ranked_search", "search_messages"],
      });
      expect(serverByName(diagAfterTrust.servers, "wechat-archive-B")).toMatchObject({
        state: "connected",
        tools: ["conversation_stats", "get_context", "ranked_search", "search_messages"],
      });
      expect(serverByName(diagAfterTrust.servers, "archive-materials")).toMatchObject({
        state: "connected",
        tools: ["list_materials", "read_material", "search_materials"],
      });

      // 3. Project isolation: conversation in wsB must NOT see wsA's project MCP servers
      const convB = await manager.createConversation({
        agentId: "mock-codex",
        cwd: wsB,
        openImmediately: true,
      });
      const diagB = await manager.inspectMcpDiagnostics({
        agentId: "mock-codex",
        cwd: wsB,
        conversationId: convB.conversationId,
      });
      expect(diagB.servers.map((s) => s.name)).toEqual(["studio-ui"]);

      // 4. Codex fork recovery: forked thread must NOT lose MCP servers (even though bare thread/fork drops them!)
      const forked = await manager.forkConversation(convA.conversationId, { title: "Forked Codex" });
      await manager.ensureSessionOpen(forked.conversationId);
      const diagFork = await manager.inspectMcpDiagnostics({
        agentId: "mock-codex",
        cwd: wsA,
        conversationId: forked.conversationId,
      });
      expect(diagFork.servers.filter((s) => s.state === "connected").map((s) => s.name).sort()).toEqual([
        "archive-materials",
        "studio-ui",
        "wechat-archive-A",
        "wechat-archive-B",
      ]);

      // 5. Single-server failure isolation + live config drift auto-reload (without manually detaching!)
      writeProjectMcp([
        { name: "wechat-archive-A", command: process.execPath, args: [MOCK_MCP_SERVER, "--chat", "A"], env: [] },
        { name: "broken-mcp", command: process.execPath, args: [MOCK_MCP_SERVER, "--fail-init"], env: [] },
        { name: "archive-materials", command: process.execPath, args: [MOCK_MCP_SERVER, "--materials"], env: [] },
      ]);
      // Modified file invalidates trust -> `changed` state immediately visible in diagnostics
      const diagChanged = await manager.inspectMcpDiagnostics({
        agentId: "mock-codex",
        cwd: wsA,
        conversationId: convA.conversationId,
      });
      expect(diagChanged.projectConfig?.trustStatus).toBe("changed");
      expect(diagChanged.session.driftDetected).toBe(true);

      // Re-trust without calling detachIdleSessionsForWorkspace -> ensureSessionOpen detects drift & reloads automatically!
      const updatedSnap = inspectProjectExtensions(wsA)!;
      setProjectMcpTrust(wsA, true, updatedSnap.mcpFingerprint!);
      await manager.ensureSessionOpen(convA.conversationId);
      const diagReloaded = await manager.inspectMcpDiagnostics({
        agentId: "mock-codex",
        cwd: wsA,
        conversationId: convA.conversationId,
      });
      expect(diagReloaded.session.driftDetected).toBe(false);
      expect(serverByName(diagReloaded.servers, "broken-mcp")?.state).toBe("init_failed");
      expect(serverByName(diagReloaded.servers, "wechat-archive-A")?.state).toBe("connected");
      expect(serverByName(diagReloaded.servers, "archive-materials")?.state).toBe("connected");
      expect(serverByName(diagReloaded.servers, "studio-ui")?.state).toBe("connected");

      // 6. Disabling one server transitions it cleanly to `disabled` after reload
      setProjectExtensionEnabled(wsA, "server", "broken-mcp", false);
      await manager.ensureSessionOpen(convA.conversationId);
      const diagDisabled = await manager.inspectMcpDiagnostics({
        agentId: "mock-codex",
        cwd: wsA,
        conversationId: convA.conversationId,
      });
      expect(serverByName(diagDisabled.servers, "broken-mcp")?.state).toBe("disabled");
      expect(serverByName(diagDisabled.servers, "wechat-archive-A")?.state).toBe("connected");

      // 7. Manual reloadConversationMcp forces unsubscribe + fresh reopen even without config changes
      const diagManualReload = await manager.reloadConversationMcp(convA.conversationId);
      expect(diagManualReload.session.mcpStatus).toBe("accepted");
      expect(serverByName(diagManualReload.servers, "wechat-archive-A")?.state).toBe("connected");
      expect(serverByName(diagManualReload.servers, "archive-materials")?.state).toBe("connected");
    } finally {
      await manager.shutdown();
      await kernel.close();
      await stopMcpUiServer();
    }
  }, 25000);

  it("waits boundedly for Codex external MCP cold-start convergence without blocking on hung servers or built-in-only sessions", async () => {
    const wsSlow = path.join(tmpRoot, "codex-cold-start-slow");
    const wsHang = path.join(tmpRoot, "codex-cold-start-hang");
    const wsBare = path.join(tmpRoot, "codex-cold-start-bare");
    fs.mkdirSync(path.join(wsSlow, ".agents"), { recursive: true });
    fs.mkdirSync(path.join(wsHang, ".agents"), { recursive: true });
    fs.mkdirSync(wsBare, { recursive: true });

    fs.writeFileSync(
      path.join(wsSlow, ".agents", "mcp.json"),
      JSON.stringify(
        [
          {
            name: "wechat-archive-A",
            command: process.execPath,
            args: [MOCK_MCP_SERVER, "--chat", "A", "--slow-start"],
            env: [],
          },
          {
            name: "archive-materials",
            command: process.execPath,
            args: [MOCK_MCP_SERVER, "--materials", "--delayed-register"],
            env: [],
          },
        ],
        null,
        2,
      ),
      "utf8",
    );
    const snapSlow = inspectProjectExtensions(wsSlow)!;
    setProjectMcpTrust(wsSlow, true, snapSlow.mcpFingerprint!);

    fs.writeFileSync(
      path.join(wsHang, ".agents", "mcp.json"),
      JSON.stringify(
        [
          {
            name: "wechat-archive-A",
            command: process.execPath,
            args: [MOCK_MCP_SERVER, "--chat", "A"],
            env: [],
          },
          {
            name: "hung-mcp",
            command: process.execPath,
            args: [MOCK_MCP_SERVER, "--hang-start"],
            env: [],
          },
        ],
        null,
        2,
      ),
      "utf8",
    );
    const snapHang = inspectProjectExtensions(wsHang)!;
    setProjectMcpTrust(wsHang, true, snapHang.mcpFingerprint!);

    await startMcpUiServer(25964);
    const kernel = await AutumnFlowDurableKernel.open({
      dbPath: path.join(tmpRoot, "codex-cold-start.sqlite"),
      toolOutputsDir: path.join(tmpRoot, "codex-cold-start-spools"),
    });
    const manager = new RuntimeManager(kernel);
    const prevReadyTimeout = process.env.AUTUMNFLOW_MCP_READY_TIMEOUT_MS;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await manager.init();
      await manager.upsertCustomAgent({
        id: "mock-codex-cold",
        name: "mock-codex-cold",
        title: "Mock Codex Cold Start",
        description: "Mock Codex App Server with slow/hung MCP startup",
        homepage: null,
        runtimeId: "codex-native",
        command: process.execPath,
        args: [MOCK_CODEX_SERVER, "--studio"],
        env: {},
        defaultCwd: wsSlow,
        authHint: null,
        installHint: null,
      });

      const rt = manager.getRuntime("mock-codex-cold");

      // 1. Slow cold-start + delayed registration: openSession waits until both servers converge to connected
      const convSlow = await manager.createConversation({
        agentId: "mock-codex-cold",
        cwd: wsSlow,
        openImmediately: true,
      });
      const slowReport = rt.getSessionMcpReport(convSlow.externalSessionId!);
      expect(slowReport?.readiness?.status).toBe("ready");
      expect(slowReport?.readiness?.pendingServers).toEqual([]);
      expect(slowReport?.readiness?.waitedMs).toBeGreaterThanOrEqual(150);

      const diagSlow = await manager.inspectMcpDiagnostics({
        agentId: "mock-codex-cold",
        cwd: wsSlow,
        conversationId: convSlow.conversationId,
      });
      expect(diagSlow.servers.find((s) => s.name === "wechat-archive-A")).toMatchObject({
        state: "connected",
        tools: ["conversation_stats", "get_context", "ranked_search", "search_messages"],
      });
      expect(diagSlow.servers.find((s) => s.name === "archive-materials")).toMatchObject({
        state: "connected",
        tools: ["list_materials", "read_material", "search_materials"],
      });

      // 2. Built-in-only session (no external MCP servers): skips readiness probing completely (0ms)
      const convBare = await manager.createConversation({
        agentId: "mock-codex-cold",
        cwd: wsBare,
        openImmediately: true,
      });
      const bareReport = rt.getSessionMcpReport(convBare.externalSessionId!);
      expect(bareReport?.readiness).toEqual({
        status: "skipped",
        waitedMs: 0,
        pendingServers: [],
      });

      // 3. Hung external MCP server: bounded timeout exits cleanly without throwing, warns, and keeps healthy servers usable
      process.env.AUTUMNFLOW_MCP_READY_TIMEOUT_MS = "250";
      warnSpy.mockClear();
      const startedAt = Date.now();
      const convHang = await manager.createConversation({
        agentId: "mock-codex-cold",
        cwd: wsHang,
        openImmediately: true,
      });
      const elapsedMs = Date.now() - startedAt;
      expect(elapsedMs).toBeLessThan(2000);

      const hangReport = rt.getSessionMcpReport(convHang.externalSessionId!);
      expect(hangReport?.readiness?.status).toBe("timed_out");
      expect(hangReport?.readiness?.pendingServers).toEqual(["hung-mcp"]);
      expect(
        warnSpy.mock.calls.some((args) => String(args[0] ?? "").includes("hung-mcp")),
      ).toBe(true);

      const diagHang = await manager.inspectMcpDiagnostics({
        agentId: "mock-codex-cold",
        cwd: wsHang,
        conversationId: convHang.conversationId,
      });
      expect(diagHang.servers.find((s) => s.name === "hung-mcp")?.state).toBe("starting");
      expect(diagHang.servers.find((s) => s.name === "wechat-archive-A")?.state).toBe("connected");
    } finally {
      warnSpy.mockRestore();
      if (prevReadyTimeout === undefined) {
        delete process.env.AUTUMNFLOW_MCP_READY_TIMEOUT_MS;
      } else {
        process.env.AUTUMNFLOW_MCP_READY_TIMEOUT_MS = prevReadyTimeout;
      }
      await manager.shutdown();
      await kernel.close();
      await stopMcpUiServer();
    }
  }, 25000);

  it("exposes GET /api/universal/capabilities/diagnostics and POST /reload with untrusted/trusted states", async () => {
    const ws = path.join(tmpRoot, "http-diag-ws");
    fs.mkdirSync(path.join(ws, ".agents"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, ".agents", "mcp.json"),
      JSON.stringify([
        {
          name: "wechat-archive-A",
          command: process.execPath,
          args: [MOCK_MCP_SERVER, "--chat", "A"],
          env: [{ name: "API_SECRET", value: "never-expose-me" }],
        },
      ]),
      "utf8",
    );

    await startStudioCore({ dbPath: path.join(tmpRoot, "http-diag.sqlite") });
    try {
      const res = await capabilitiesRouter.request(
        `http://localhost/diagnostics?agentId=codex&cwd=${encodeURIComponent(ws)}`,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        ok: boolean;
        diagnostics: {
          servers: Array<{ name: string; state: string; envKeys: string[] }>;
        };
      };
      expect(body.ok).toBe(true);
      expect(JSON.stringify(body)).not.toContain("never-expose-me");
      const entry = body.diagnostics.servers.find((s) => s.name === "wechat-archive-A");
      expect(entry).toMatchObject({
        name: "wechat-archive-A",
        state: "untrusted",
        envKeys: ["API_SECRET"],
      });

      const reloadRes = await capabilitiesRouter.request("http://localhost/reload", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentId: "codex", cwd: ws }),
      });
      expect(reloadRes.status).toBe(200);
      const reloadBody = (await reloadRes.json()) as { ok: boolean; diagnostics?: { cwd: string } };
      expect(reloadBody.ok).toBe(true);
      expect(reloadBody.diagnostics?.cwd).toBe(ws);
    } finally {
      await shutdownStudioCore();
    }
  });
});
