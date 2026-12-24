import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CapabilityPanel } from "../../src/components/universal/CapabilityPanel";

const {
  useStudioCatalog,
  getMcpInfo,
  getMcpDiagnostics,
  reloadMcpServersApi,
  setCapability,
  getProjectCapabilities,
  setProjectMcpTrustApi,
  setProjectExtensionEnabledApi,
} = vi.hoisted(() => ({
  useStudioCatalog: vi.fn(),
  getMcpInfo: vi.fn(),
  getMcpDiagnostics: vi.fn(),
  reloadMcpServersApi: vi.fn(),
  setCapability: vi.fn(),
  getProjectCapabilities: vi.fn(),
  setProjectMcpTrustApi: vi.fn(),
  setProjectExtensionEnabledApi: vi.fn(),
}));

vi.mock("../../src/hooks/useChordStudio", () => ({
  useStudioCatalog,
}));

vi.mock("../../src/lib/universal-api", async (original) => ({
  ...(await original<typeof import("../../src/lib/universal-api")>()),
  getMcpInfo,
  getMcpDiagnostics,
  reloadMcpServersApi,
  getProjectCapabilities,
  setProjectMcpTrustApi,
  setProjectExtensionEnabledApi,
}));

function makeCatalogState(overrides?: {
  tools?: Record<string, boolean>;
  skills?: Record<string, boolean>;
}) {
  return {
    agents: [
      {
        id: "codex",
        capabilities: { mcpHttp: true },
        agentCapabilities: { mcpCapabilities: { http: true, stdio: false } },
      },
    ],
    capabilities: {
      tools: {
        show_interactive_card: true,
        render_editorial_diagram: false,
        ...overrides?.tools,
      },
      skills: {
        "diagram-design": true,
        "generative-ui": false,
        ...overrides?.skills,
      },
    },
    toolDescriptors: [
      {
        name: "show_interactive_card",
        title: "富交互卡片",
        summary: "决策 / 清单 / 指标 / 表单四类结构化卡片",
      },
      {
        name: "render_editorial_diagram",
        title: "出版级图表",
        summary: "架构 / 时序 / 流程矢量图",
      },
    ],
    skillDescriptors: [
      { name: "diagram-design", title: "出版级矢量图表设计", description: "图表设计规范" },
      { name: "generative-ui", title: "生成式交互卡片规范", description: "卡片设计规范" },
    ],
    mcpHealth: {
      discoveries: 2,
      disconnects: 0,
      activeClients: 1,
      requests: 12,
      failures: 1,
      activeRequests: 3,
      lastRequestAt: "2026-12-10T00:00:01.000Z",
      lastDiscoveredAt: "2026-12-10T00:00:00.000Z",
      hasDiscoveredClient: true,
    },
    setCapability,
  };
}

beforeEach(() => {
  useStudioCatalog.mockReset();
  getMcpInfo.mockReset();
  getMcpDiagnostics.mockReset();
  reloadMcpServersApi.mockReset();
  setCapability.mockReset();
  getProjectCapabilities.mockReset();
  setProjectMcpTrustApi.mockReset();
  setProjectExtensionEnabledApi.mockReset();
  useStudioCatalog.mockReturnValue(makeCatalogState());
  getMcpInfo.mockResolvedValue({
    name: "studio-ui",
    url: "http://127.0.0.1:25920/mcp",
    port: 25920,
  });
  getMcpDiagnostics.mockResolvedValue(null);
  getProjectCapabilities.mockResolvedValue(null);
  setCapability.mockResolvedValue({ tools: {}, skills: {} });
});

afterEach(() => {
  document.body.innerHTML = "";
});

function switches(): HTMLElement[] {
  return Array.from(document.querySelectorAll('[role="switch"]')) as HTMLElement[];
}

function panel(): HTMLElement | null {
  return document.querySelector('[role="dialog"]');
}

async function renderPanel(props: Partial<React.ComponentProps<typeof CapabilityPanel>> = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<CapabilityPanel isOpen agentId="codex" onClose={() => {}} {...props} />);
  });
  return {
    root,
    host,
    async rerender(nextProps: Partial<React.ComponentProps<typeof CapabilityPanel>> = {}) {
      await act(async () => {
        root.render(
          <CapabilityPanel isOpen agentId="codex" onClose={() => {}} {...props} {...nextProps} />,
        );
      });
    },
    async unmount() {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

describe("capability panel (Chord StudioCatalog)", () => {
  it("shows the MCP server, McpConnectionHealth, tools and skills with their state", async () => {
    const view = await renderPanel();
    try {
      const text = panel()?.textContent ?? "";
      expect(panel()?.className).toContain("sm:max-w-[min(880px,calc(100vw-32px))]");
      expect(text).toContain("studio-ui");
      expect(text).toContain("25920");
      expect(text).toContain("已发现客户端");
      expect(text).toContain("活跃请求 3");
      expect(text).toContain("请求 12 · 失败 1");
      expect(text).toContain("tools/list 2 次");
      expect(text).toContain("富交互卡片");
      expect(text).toContain("出版级矢量图表设计");
      expect(text).toContain("1/2 已启用");
      const states = switches().map((el) => el.getAttribute("aria-checked"));
      expect(states).toEqual(["true", "false", "true", "false"]);
      const names = switches().map((el) => el.getAttribute("aria-label"));
      expect(names).toEqual([
        "富交互卡片 开关",
        "出版级图表 开关",
        "出版级矢量图表设计 开关",
        "生成式交互卡片规范 开关",
      ]);
    } finally {
      await view.unmount();
    }
  });

  it("turns a tool off via Chord setCapability and reflects server truth", async () => {
    const view = await renderPanel();
    try {
      await act(async () => switches()[0].click());
      expect(setCapability).toHaveBeenCalledWith("tools", "show_interactive_card", false);
      useStudioCatalog.mockReturnValue(makeCatalogState({ tools: { show_interactive_card: false } }));
      await view.rerender();
      expect(switches()[0].getAttribute("aria-checked")).toBe("false");
    } finally {
      await view.unmount();
    }
  });

  it("reports a toggle failure instead of lying about the state", async () => {
    const view = await renderPanel();
    try {
      setCapability.mockRejectedValueOnce(new Error("切换技能失败"));
      await act(async () => switches()[3].click());
      expect(setCapability).toHaveBeenCalledWith("skills", "generative-ui", true);
      expect(panel()?.querySelector('[role="alert"]')?.textContent).toContain("切换技能失败");
      expect(switches()[3].getAttribute("aria-checked")).toBe("false");
    } finally {
      await view.unmount();
    }
  });

  it("does not mount Chord subscription or render anything while closed", async () => {
    const view = await renderPanel({ isOpen: false });
    try {
      expect(panel()).toBeNull();
      expect(useStudioCatalog).not.toHaveBeenCalled();
      expect(getMcpInfo).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });

  it("displays project-level .agents MCP trust gate and lets user approve trust", async () => {
    const untrustedSnap = {
      cwd: "/repo/demo",
      sourcesFound: [".agents/mcp.json"],
      trustStatus: "untrusted" as const,
      mcpTrusted: false,
      mcpFingerprint: "a".repeat(64),
      trustedAt: null,
      mcpServers: [
        {
          name: "pg-local",
          transport: "stdio" as const,
          command: "npx",
          args: ["-y", "pg-mcp"],
          envKeys: ["DATABASE_URL"],
          url: null,
          headerKeys: [],
          source: ".agents/mcp.json",
          pluginName: null,
          enabled: true,
          active: false,
        },
      ],
      skills: [],
      plugins: [],
      commands: [],
      rules: [],
      warnings: [],
    };
    const trustedSnap = {
      ...untrustedSnap,
      trustStatus: "trusted" as const,
      mcpTrusted: true,
      trustedAt: Date.now(),
      mcpServers: [{ ...untrustedSnap.mcpServers[0]!, active: true }],
    };
    getProjectCapabilities.mockResolvedValue(untrustedSnap);
    setProjectMcpTrustApi.mockResolvedValue({ project: trustedSnap, detachedSessions: 1 });

    const view = await renderPanel({ cwd: "/repo/demo" });
    try {
      const text = panel()?.textContent ?? "";
      expect(text).toContain("pg-local");
      expect(text).toContain("MCP 待信任");
      expect(text).toContain("信任并启用项目 MCP");

      const trustBtn = Array.from(panel()!.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("信任并启用项目 MCP"),
      );
      expect(trustBtn).toBeTruthy();
      await act(async () => trustBtn!.click());
      expect(setProjectMcpTrustApi).toHaveBeenCalledWith("/repo/demo", true, "a".repeat(64));
      expect(panel()?.textContent ?? "").toContain("MCP 已信任");
      expect(panel()?.textContent ?? "").toContain("1 个空闲会话");
    } finally {
      await view.unmount();
    }
  });

  it("renders per-server MCP injection and runtime diagnostics including discovered tools and errors", async () => {
    getMcpDiagnostics.mockResolvedValue({
      generatedAt: "2026-12-25T00:00:00.000Z",
      agentId: "codex",
      cwd: "D:/demo",
      runtimeEnv: {
        runtimeId: "codex-native",
        command: "codex",
        resolvedCommand: "C:/Program Files/Codex/codex.exe",
        args: [],
        codexHome: "C:/Users/demo/.codex",
        accountProvider: "codex",
        activeAccountId: null,
        connected: true,
        agentInfo: { name: "codex", version: "0.178.0" },
      },
      globalConfig: {
        path: "C:/Users/demo/.autumnflow/resources/mcp.json",
        exists: false,
        serverCount: 0,
        error: null,
        warnings: [],
      },
      projectConfig: {
        cwd: "D:/demo",
        sourcesFound: [".agents/mcp.json"],
        trustStatus: "trusted",
        mcpTrusted: true,
        serverCount: 2,
        activeCount: 2,
        warnings: [],
      },
      session: {
        conversationId: 7,
        externalSessionId: "thr_1",
        attached: true,
        sessionConfiguredCount: 0,
        mcpStatus: "accepted",
        restoreMethod: "new",
        openedAt: "2026-12-25T00:00:00.000Z",
        driftDetected: true,
      },
      runtimeProbe: { supported: true, probedAt: "2026-12-25T00:00:00.000Z", error: null, servers: [] },
      filtered: [],
      warnings: ["检测到 MCP 配置已变更"],
      servers: [
        {
          name: "wechat-archive-A",
          source: "project",
          transport: "stdio",
          command: "python",
          args: ["server.py", "--chat", "A"],
          envKeys: [],
          url: null,
          headerKeys: [],
          state: "connected",
          stateLabel: "正常运行",
          reason: null,
          injectedIntoSession: true,
          runtimeStatus: "connected",
          tools: ["conversation_stats", "search_messages"],
          toolsError: null,
        },
        {
          name: "broken-mcp",
          source: "project",
          transport: "stdio",
          command: "python",
          args: ["broken.py"],
          envKeys: [],
          url: null,
          headerKeys: [],
          state: "init_failed",
          stateLabel: "初始化失败",
          reason: "process exited with code 1",
          injectedIntoSession: true,
          runtimeStatus: "failed",
          tools: [],
          toolsError: "process exited with code 1",
        },
      ],
    });

    const view = await renderPanel({ cwd: "D:/demo", conversationId: 7 });
    try {
      const text = panel()?.textContent ?? "";
      expect(text).toContain("MCP 注入与运行时诊断");
      expect(text).toContain("配置已变更 · 下轮自动重载");
      expect(text).toContain("wechat-archive-A");
      expect(text).toContain("正常运行");
      expect(text).toContain("conversation_stats, search_messages");
      expect(text).toContain("broken-mcp");
      expect(text).toContain("初始化失败");
      expect(text).toContain("process exited with code 1");
      expect(text).toContain("C:/Users/demo/.codex");

      const reloadedDiag = {
        ...(await getMcpDiagnostics.mock.results[0]!.value),
        session: {
          ...(await getMcpDiagnostics.mock.results[0]!.value).session,
          driftDetected: false,
        },
        servers: [
          (await getMcpDiagnostics.mock.results[0]!.value).servers[0],
          {
            ...(await getMcpDiagnostics.mock.results[0]!.value).servers[1],
            state: "connected" as const,
            stateLabel: "正常运行",
            tools: ["recovered_tool"],
            toolsError: null,
            reason: null,
          },
        ],
      };
      reloadMcpServersApi.mockResolvedValueOnce({
        reloaded: true,
        detachedSessions: 1,
        diagnostics: reloadedDiag,
      });

      const reloadBtn = Array.from(panel()!.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("重载 MCP"),
      );
      expect(reloadBtn).toBeTruthy();
      await act(async () => reloadBtn!.click());

      expect(reloadMcpServersApi).toHaveBeenCalledWith({
        agentId: "codex",
        cwd: "D:/demo",
        conversationId: 7,
      });
      expect(panel()?.textContent ?? "").toContain("recovered_tool");
      expect(panel()?.textContent ?? "").toContain("已重新加载当前会话的 MCP 服务");
    } finally {
      await view.unmount();
    }
  });
});
