import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { buildAxSnapshot, validateBrowserUrl, type CdpAxNode } from "../../server/browser/ax-snapshot";
import {
  BROWSER_BRIDGE_ROUTE,
  dispatchBrowserCommand,
  setLocalBrowserExecutor,
} from "../../server/browser/relay";
import { startMcpUiServer, stopMcpUiServer } from "../../server/universal/mcp-ui-server";
import { getStudioSkill } from "../../server/universal/studio-skills";
import { ensureGatewayToken } from "../../server/universal/security";
import { prepareTerminalAccess, revokeTerminalAccess } from "../../server/universal/terminal-access";
import {
  partitionBrowserTabsByScope,
  resolveActiveScopedTab,
} from "../../shared/browser-scope";
import type { BrowserCommand, BrowserTabInfo } from "../../shared/browser-types";

describe("Native Built-in Browser (AXTree, URL guard, Relay, MCP)", () => {
  afterEach(async () => {
    setLocalBrowserExecutor(null);
    await stopMcpUiServer().catch(() => {});
  });

  it("validates allowed http/https/localhost/about:blank URLs and blocks dangerous schemes", () => {
    expect(validateBrowserUrl("localhost:5173")).toEqual({ ok: true, url: "http://localhost:5173/" });
    expect(validateBrowserUrl("example.com/docs")).toEqual({ ok: true, url: "https://example.com/docs" });
    expect(validateBrowserUrl("about:blank")).toEqual({ ok: true, url: "about:blank" });

    for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "chrome://settings", "data:text/html,hi", ""]) {
      expect(validateBrowserUrl(bad).ok).toBe(false);
    }
  });

  it("compiles CDP AXTree nodes into compact low-token refs and deduplicates inner static text", () => {
    const nodes: CdpAxNode[] = [
      { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Login" }, childIds: ["2", "3", "6"] },
      {
        nodeId: "2",
        role: { value: "heading" },
        name: { value: "Sign in" },
        properties: [{ name: "level", value: { value: 1 } }],
      },
      { nodeId: "3", role: { value: "generic" }, childIds: ["4", "5"] },
      {
        nodeId: "4",
        role: { value: "textbox" },
        name: { value: "Email" },
        value: { value: "user@example.com" },
        backendDOMNodeId: 101,
        properties: [{ name: "required", value: { value: true } }],
      },
      {
        nodeId: "5",
        role: { value: "button" },
        name: { value: "Continue" },
        backendDOMNodeId: 102,
        childIds: ["5a"],
      },
      { nodeId: "5a", role: { value: "StaticText" }, name: { value: "Continue" } },
      { nodeId: "6", ignored: true, role: { value: "button" }, name: { value: "Hidden" }, backendDOMNodeId: 103 },
    ];

    const full = buildAxSnapshot(nodes);
    expect(full.truncated).toBe(false);
    expect(full.refCount).toBe(2);
    expect(full.refMap.e1?.backendDOMNodeId).toBe(101);
    expect(full.refMap.e2?.backendDOMNodeId).toBe(102);
    expect(full.snapshot).toContain('- heading "Sign in" [level=1]');
    expect(full.snapshot).toContain('- textbox "Email" [ref=e1 value="user@example.com" required]');
    expect(full.snapshot).toContain('- button "Continue" [ref=e2]');
    expect(full.snapshot).not.toContain("Hidden");
    // StaticText inside button with identical label must be skipped
    expect(full.snapshot).not.toContain('text: "Continue"');

    const interactive = buildAxSnapshot(nodes, { interactiveOnly: true });
    expect(interactive.snapshot).not.toContain("heading");
    expect(interactive.refCount).toBe(2);
  });

  it("loads the bundled browser skill and executes browser_* MCP tools through the relay", async () => {
    const prevSkillsDir = process.env.AUTUMNFLOW_SKILLS_DIR;
    process.env.AUTUMNFLOW_SKILLS_DIR = path.resolve(process.cwd(), "server", "universal", "skills");
    const skill = getStudioSkill("browser");
    if (prevSkillsDir === undefined) delete process.env.AUTUMNFLOW_SKILLS_DIR;
    else process.env.AUTUMNFLOW_SKILLS_DIR = prevSkillsDir;
    expect(skill).not.toBeNull();
    expect(skill?.content).toContain("browser_snapshot");
    expect(skill?.content).toContain("browser_viewport");
    expect(skill?.content).toContain("browser_select");
    expect(skill?.content).toContain("browser_upload");
    expect(skill?.content).toContain("browser_dialog");
    expect(skill?.content).toContain("browser_network_body");
    expect(skill?.content).toContain("browser_request_human");

    const calls: string[] = [];
    setLocalBrowserExecutor(async (cmd) => {
      calls.push(cmd.action);
      if (cmd.action === "open") {
        return { ok: true, tabId: "btab-1", url: cmd.url, title: "Demo App" };
      }
      if (cmd.action === "viewport") {
        return {
          ok: true,
          tabId: "btab-1",
          url: "http://localhost:5173/",
          title: "Demo App",
          detail: "已无刷新切换视口为 mobile (390×844)",
          value: { preset: cmd.preset ?? "mobile", width: 390, height: 844, deviceEmulation: Boolean(cmd.deviceEmulation) },
        };
      }
      if (cmd.action === "snapshot") {
        return {
          tabId: "btab-1",
          url: "http://localhost:5173/",
          title: "Demo App",
          refCount: 1,
          truncated: false,
          snapshot: '- button "Run" [ref=e1]',
          consoleErrors: 0,
          networkErrors: 0,
        };
      }
      if (cmd.action === "console") {
        return {
          tabId: "btab-1",
          url: "http://localhost:5173/",
          consoleEntries: [],
          networkErrors: [],
          ...(cmd.includeNetworkRequests
            ? {
                networkRequests: [
                  {
                    id: 1,
                    url: "http://localhost:5173/api/health",
                    method: "GET",
                    status: 200,
                    resourceType: "Fetch",
                    durationMs: 14,
                    timestamp: Date.now(),
                  },
                ],
              }
            : {}),
        };
      }
      if (cmd.action === "network_body") {
        return {
          tabId: "btab-1",
          requestId: 1,
          method: "GET",
          url: "http://localhost:5173/api/health",
          status: 200,
          mimeType: "application/json",
          truncated: false,
          base64Encoded: false,
          body: '{"status":"healthy"}',
        };
      }
      if (cmd.action === "screenshot") {
        return {
          tabId: "btab-1",
          url: "http://localhost:5173/",
          title: "Demo App",
          mimeType: "image/jpeg",
          width: 800,
          height: 600,
          base64: "AAAA",
        };
      }
      return { ok: true, tabId: "btab-1", url: "http://localhost:5173/", title: "Demo App", detail: "ok" };
    });

    const info = await startMcpUiServer(0);
    const rpc = async (name: string, args: Record<string, unknown>) => {
      const resp = await fetch(info.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      const text = await resp.text();
      const ct = resp.headers.get("content-type") || "";
      const jsonStr = ct.includes("text/event-stream")
        ? text
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .filter(Boolean)
            .pop() || "{}"
        : text;
      return JSON.parse(jsonStr) as {
        result?: { content?: Array<{ type: string; text?: string; data?: string }>; isError?: boolean };
      };
    };

    const openRes = await rpc("browser_open", { url: "http://localhost:5173" });
    expect(openRes.result?.isError).not.toBe(true);
    expect(openRes.result?.content?.[0]?.text).toContain("btab-1");

    const snapRes = await rpc("browser_snapshot", {});
    expect(snapRes.result?.content?.[0]?.text).toContain('- button "Run" [ref=e1]');

    const hoverRes = await rpc("browser_hover", { ref: "e1" });
    expect(hoverRes.result?.isError).not.toBe(true);

    const waitRes = await rpc("browser_wait_for", { text: "Loaded", timeoutMs: 1000 });
    expect(waitRes.result?.isError).not.toBe(true);

    const vpRes = await rpc("browser_viewport", { preset: "mobile", deviceEmulation: true });
    expect(vpRes.result?.isError).not.toBe(true);
    expect(vpRes.result?.content?.[0]?.text).toContain("390×844");

    const selectRes = await rpc("browser_select", { ref: "e1", label: "Option A" });
    expect(selectRes.result?.isError).not.toBe(true);

    const uploadRes = await rpc("browser_upload", { ref: "e1", paths: ["/tmp/demo.txt"] });
    expect(uploadRes.result?.isError).not.toBe(true);

    const pressRes = await rpc("browser_press", { key: "Control+a" });
    expect(pressRes.result?.isError).not.toBe(true);

    const dragRes = await rpc("browser_drag", { fromRef: "e1", toSelector: "#dropzone" });
    expect(dragRes.result?.isError).not.toBe(true);

    const dialogRes = await rpc("browser_dialog", { accept: true });
    expect(dialogRes.result?.isError).not.toBe(true);

    const navRes = await rpc("browser_navigate", { direction: "hard_reload" });
    expect(navRes.result?.isError).not.toBe(true);

    const consoleRes = await rpc("browser_console", { includeNetworkRequests: true, networkFilter: "api" });
    expect(consoleRes.result?.isError).not.toBe(true);
    expect(consoleRes.result?.content?.[0]?.text).toContain("[#1 GET 200]");
    expect(consoleRes.result?.content?.[0]?.text).toContain("/api/health");

    const bodyRes = await rpc("browser_network_body", { requestId: 1 });
    expect(bodyRes.result?.isError).not.toBe(true);
    expect(bodyRes.result?.content?.[0]?.text).toContain('{"status":"healthy"}');

    const shotRes = await rpc("browser_screenshot", {});
    expect(shotRes.result?.content?.[0]?.type).toBe("image");
    expect(shotRes.result?.content?.[0]?.data).toBe("AAAA");

    expect(calls).toEqual([
      "open",
      "snapshot",
      "hover",
      "wait_for",
      "viewport",
      "select",
      "upload",
      "press",
      "drag",
      "dialog",
      "navigate",
      "console",
      "network_body",
      "screenshot",
    ]);
  });

  it("authenticates /browser-bridge WebSocket relay and forwards commands end-to-end", async () => {
    const info = await startMcpUiServer(0);
    const token = ensureGatewayToken();
    const bridgeUrl = `ws://127.0.0.1:${info.port}${BROWSER_BRIDGE_ROUTE}`;

    // Reject unauthenticated client
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(bridgeUrl);
        ws.once("open", () => {
          ws.close();
          resolve();
        });
        ws.once("error", reject);
      }),
    ).rejects.toBeDefined();

    // Accept authenticated desktop bridge client and serve a command
    const client = await new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(bridgeUrl, {
        headers: { Authorization: `Bearer ${token}` },
      });
      ws.once("open", () => resolve(ws));
      ws.once("error", reject);
    });

    try {
      client.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { key: string; command: { action: string } };
        client.send(
          JSON.stringify({
            key: msg.key,
            ok: true,
            result: { ok: true, tabId: "btab-9", url: "https://example.com/", title: "Example" },
          }),
        );
      });

      const reply = await dispatchBrowserCommand({ action: "open", url: "https://example.com" });
      expect(reply).toMatchObject({ ok: true, tabId: "btab-9", title: "Example" });
    } finally {
      client.close();
    }
  });

  it("propagates session conversationId and workspace cwd from terminal-access headers into browser_* commands", async () => {
    const received: BrowserCommand[] = [];
    setLocalBrowserExecutor(async (cmd) => {
      received.push(cmd);
      return { ok: true, tabId: "btab-7", url: "http://127.0.0.1:41738/", title: "Montree" };
    });

    const access = prepareTerminalAccess();
    access.bind(42, "/repo/montree-chat");
    try {
      const info = await startMcpUiServer(0);
      const resp = await fetch(info.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          [access.header.name]: access.header.value,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "browser_open", arguments: { url: "http://127.0.0.1:41738/" } },
        }),
      });
      expect(resp.ok).toBe(true);
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        action: "open",
        url: "http://127.0.0.1:41738/",
        conversationId: 42,
        cwd: "/repo/montree-chat",
      });
    } finally {
      revokeTerminalAccess(42);
    }
  });

  it("partitions and resolves browser tabs strictly by conversation and workspace scope", () => {
    const mkTab = (overrides: Partial<BrowserTabInfo>): BrowserTabInfo => ({
      tabId: "btab-1",
      url: "http://localhost:5173/",
      title: "Tab",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      active: false,
      poppedOut: false,
      viewportPreset: "desktop",
      consoleErrorCount: 0,
      networkErrorCount: 0,
      agentControlled: false,
      agentActionLabel: null,
      ownerConversationId: null,
      ownerCwd: null,
      ...overrides,
    });

    const tabs: BrowserTabInfo[] = [
      mkTab({ tabId: "btab-10", ownerConversationId: 10, ownerCwd: "/repo/alhazen-study" }),
      mkTab({ tabId: "btab-42", ownerConversationId: 42, ownerCwd: "/repo/montree-chat", active: true }),
      mkTab({ tabId: "btab-manual-alhazen", ownerConversationId: null, ownerCwd: "/repo/alhazen-study" }),
    ];

    const conv10 = partitionBrowserTabsByScope(tabs, {
      conversationId: 10,
      cwd: "/repo/alhazen-study",
    });
    expect(conv10.scopedTabs.map((t) => t.tabId)).toEqual(["btab-10", "btab-manual-alhazen"]);
    expect(conv10.otherTabs.map((t) => t.tabId)).toEqual(["btab-42"]);

    // Even when globalActiveTabId is btab-42, conv 10 resolves its own tab (btab-10), never btab-42
    const active10 = resolveActiveScopedTab(conv10.scopedTabs, {
      conversationId: 10,
      preferredTabId: null,
      globalActiveTabId: "btab-42",
    });
    expect(active10?.tabId).toBe("btab-10");

    // Conversation 99 in an unrelated workspace sees 0 scoped tabs and 3 otherTabs
    const conv99 = partitionBrowserTabsByScope(tabs, {
      conversationId: 99,
      cwd: "/repo/other",
    });
    expect(conv99.scopedTabs).toEqual([]);
    expect(conv99.otherTabs).toHaveLength(3);
  });
});
