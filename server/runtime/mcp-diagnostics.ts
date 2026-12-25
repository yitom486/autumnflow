/**
 * End-to-end MCP observability & diagnostic synthesizer.
 *
 * Combines configuration discovery (global `mcp.json`, project `.agents/.agent/.mcp.json`,
 * session `ConversationMeta.mcpServers`, built-in `studio-ui`), session injection ledgers,
 * drift detection, and live runtime MCP probes (`codex-native` `mcpServerStatus/list`,
 * `claude-sdk` `claude/mcp/status`, `studio-ui` health) into a single sanitized report
 * so developers can immediately distinguish every failure stage without exposing secrets.
 */
import type { JsonValue } from "../../shared/durable-types";
import type { AutumnFlowDurableKernel } from "../durable";
import {
  normalizeAcpMcpServers,
  readGlobalMcpServers,
  sanitizeMcpServerMeta,
  type FilteredMcpServerEntry,
  type McpTransportKind,
} from "../universal/mcp-config";
import { getMcpUiServerInfo } from "../universal/mcp-ui-server";
import {
  inspectProjectExtensions,
  resolveActiveProjectMcpServers,
  type ProjectMcpTrustStatus,
} from "../universal/project-extensions";
import { getStudioResourcesDir } from "../universal/studio-resource-path";
import {
  isMcpServerPendingStatus,
  type LiveRuntimeMcpProbe,
  type LiveRuntimeMcpServerStatus,
  type ManagedAgentRuntime,
  type McpConfigLayer,
  type SessionMcpInjectionReport,
} from "./agent-runtime";
import { getStudioMcpHealthSnapshot, type McpHealthSnapshot } from "./mcp-health";

export type McpServerDiagnosticState =
  | "unconfigured"
  | "untrusted"
  | "changed"
  | "disabled"
  | "filtered"
  | "configured_not_injected"
  | "starting"
  | "init_failed"
  | "discovery_failed"
  | "connected"
  | "injected_unverified";

export interface McpServerDiagnosticEntry {
  name: string;
  source: McpConfigLayer | "runtime-native";
  transport: McpTransportKind | "unknown";
  command: string | null;
  args: string[];
  envKeys: string[];
  url: string | null;
  headerKeys: string[];
  state: McpServerDiagnosticState;
  stateLabel: string;
  reason: string | null;
  injectedIntoSession: boolean;
  runtimeStatus: string | null;
  tools: string[];
  toolsError: string | null;
}

export interface McpDiagnosticsSnapshot {
  generatedAt: string;
  agentId: string | null;
  cwd: string | null;
  runtimeEnv: {
    runtimeId: string;
    command: string;
    resolvedCommand: string | null;
    args: string[];
    codexHome: string | null;
    accountProvider: string | null;
    activeAccountId: string | null;
    connected: boolean;
    agentInfo: JsonValue;
  } | null;
  globalConfig: {
    path: string;
    exists: boolean;
    serverCount: number;
    error: string | null;
    warnings: string[];
  };
  projectConfig: {
    cwd: string;
    sourcesFound: string[];
    trustStatus: ProjectMcpTrustStatus;
    mcpTrusted: boolean;
    serverCount: number;
    activeCount: number;
    warnings: string[];
  } | null;
  session: {
    conversationId: number | null;
    externalSessionId: string | null;
    attached: boolean;
    sessionConfiguredCount: number;
    mcpStatus: "none" | "accepted" | "not_accepted" | "not_opened";
    restoreMethod: "new" | "resume" | "load" | null;
    openedAt: string | null;
    driftDetected: boolean;
  };
  runtimeProbe: LiveRuntimeMcpProbe;
  studioUiHealth: McpHealthSnapshot;
  servers: McpServerDiagnosticEntry[];
  filtered: FilteredMcpServerEntry[];
  warnings: string[];
}

const STATE_LABELS: Record<McpServerDiagnosticState, string> = {
  unconfigured: "未配置",
  untrusted: "待信任（未注入）",
  changed: "配置变更需重新信任",
  disabled: "已禁用（未注入）",
  filtered: "配置无效被过滤",
  configured_not_injected: "已配置但未传入会话",
  starting: "正在启动",
  init_failed: "初始化失败",
  discovery_failed: "工具发现失败",
  connected: "正常运行",
  injected_unverified: "已注入（运行时未回报详情）",
};

function classifyInjectedServer(
  name: string,
  injectionReport: SessionMcpInjectionReport | null,
  live: LiveRuntimeMcpServerStatus | undefined,
  probeSupported: boolean,
  studioHealth: McpHealthSnapshot,
): { state: McpServerDiagnosticState; reason: string | null } {
  if (!injectionReport) {
    return {
      state: "configured_not_injected",
      reason: "当前会话尚未建立或尚未重连，将在下一次打开/发送时注入",
    };
  }
  if (injectionReport.mcpStatus === "not_accepted") {
    return {
      state: "configured_not_injected",
      reason: "Agent 在 session/new 时拒绝了 mcpServers 参数并回退为空列表",
    };
  }
  if (live) {
    const status = live.runtimeStatus.toLowerCase();
    if (isMcpServerPendingStatus(status)) {
      return { state: "starting", reason: null };
    }
    if (
      status === "failed" ||
      status === "authenticationrequired" ||
      status === "needs-auth" ||
      status === "cancelled"
    ) {
      return {
        state: "init_failed",
        reason: live.toolsError || `运行时状态: ${live.runtimeStatus}`,
      };
    }
    if (live.toolsError) {
      return { state: "discovery_failed", reason: live.toolsError };
    }
    if (status === "disabled") {
      return { state: "disabled", reason: "运行时报告该 MCP 服务处于 disabled 状态" };
    }
    if (status === "connected" || live.tools.length > 0) {
      return { state: "connected", reason: null };
    }
    return {
      state: "injected_unverified",
      reason: `运行时状态: ${live.runtimeStatus}（尚未启动或按需延迟初始化）`,
    };
  }
  if (probeSupported) {
    return {
      state: "configured_not_injected",
      reason: "宿主已传入配置，但当前运行时会话的 MCP 列表未包含该服务（可能需要重建或重连会话）",
    };
  }
  if (name === "studio-ui" && studioHealth.hasDiscoveredClient) {
    return { state: "connected", reason: null };
  }
  return { state: "injected_unverified", reason: null };
}

export interface InspectMcpDiagnosticsDeps {
  kernel: AutumnFlowDurableKernel;
  getRuntime: (agentId: string) => ManagedAgentRuntime | null;
  getOpenedSessionId: (conversationId: number) => string | undefined;
}

export async function buildMcpDiagnostics(
  deps: InspectMcpDiagnosticsDeps,
  query: {
    agentId?: string | null;
    cwd?: string | null;
    conversationId?: number | null;
  },
): Promise<McpDiagnosticsSnapshot> {
  const convId =
    typeof query.conversationId === "number" && Number.isInteger(query.conversationId) && query.conversationId > 0
      ? query.conversationId
      : null;
  const meta = convId !== null ? await deps.kernel.snapshotMeta(convId) : null;
  const effectiveAgentId = (meta?.agentId ?? query.agentId ?? "").trim() || null;
  const runtime = effectiveAgentId ? deps.getRuntime(effectiveAgentId) : null;
  const effectiveCwd =
    (meta?.cwd ?? query.cwd ?? runtime?.profile.defaultCwd ?? "").trim() || null;

  const globalConfig = runtime
    ? await runtime.readGlobalMcpConfig()
    : await readGlobalMcpServers(getStudioResourcesDir());
  const projectSnap = effectiveCwd ? inspectProjectExtensions(effectiveCwd) : null;
  const activeProjectServers = effectiveCwd ? resolveActiveProjectMcpServers(effectiveCwd) : [];
  const rawSessionServers = Array.isArray(meta?.mcpServers) ? meta.mcpServers : [];
  const sessionNorm = normalizeAcpMcpServers(rawSessionServers, {
    source: "session",
    allowReserved: false,
  });

  const openedSessionId =
    convId !== null
      ? (deps.getOpenedSessionId(convId) ?? null)
      : null;
  const externalSessionId = openedSessionId ?? meta?.externalSessionId ?? null;
  const attached = Boolean(openedSessionId && runtime?.connected);
  const injectionReport =
    attached && openedSessionId && runtime
      ? runtime.getSessionMcpReport(openedSessionId)
      : null;

  const desiredPlan = runtime
    ? await runtime.planSessionMcpServers({
        mcpLayers: {
          project: activeProjectServers,
          session: rawSessionServers,
        },
        useStudioCodeMode: Boolean(meta?.codeMode),
      })
    : null;
  const driftDetected = Boolean(
    injectionReport &&
      desiredPlan &&
      injectionReport.appliedFingerprint !== desiredPlan.fingerprint,
  );

  const runtimeProbe: LiveRuntimeMcpProbe =
    attached && openedSessionId && runtime
      ? await runtime.inspectSessionMcpRuntime(openedSessionId)
      : { supported: false, probedAt: null, error: null, servers: [] };

  const liveByName = new Map<string, LiveRuntimeMcpServerStatus>();
  for (const s of runtimeProbe.servers) {
    liveByName.set(s.name, s);
  }
  const injectedByName = new Map<string, NonNullable<SessionMcpInjectionReport["servers"][number]>>();
  for (const s of injectionReport?.servers ?? []) {
    injectedByName.set(s.name, s);
  }

  const studioUiHealth = getStudioMcpHealthSnapshot();
  const entries = new Map<string, McpServerDiagnosticEntry>();

  const putEntry = (entry: McpServerDiagnosticEntry) => {
    entries.set(entry.name, entry);
  };

  // 1. Global layer (`~/.autumnflow/resources/mcp.json`)
  for (const srv of globalConfig.servers) {
    const sanitized = sanitizeMcpServerMeta(srv);
    if (!sanitized) continue;
    const injected = injectedByName.has(srv.name);
    const live = liveByName.get(srv.name);
    const { state, reason } = classifyInjectedServer(
      srv.name,
      injected ? injectionReport : null,
      live,
      runtimeProbe.supported && runtimeProbe.error === null,
      studioUiHealth,
    );
    putEntry({
      ...sanitized,
      source: "global",
      state,
      stateLabel: STATE_LABELS[state],
      reason,
      injectedIntoSession: injected,
      runtimeStatus: live?.runtimeStatus ?? null,
      tools: live?.tools ?? [],
      toolsError: live?.toolsError ?? null,
    });
  }

  // 2. Project layer (`.agents/mcp.json`, `.agent/mcp.json`, `.mcp.json`, plugin MCPs)
  for (const srv of projectSnap?.mcpServers ?? []) {
    const injected = injectedByName.has(srv.name);
    const live = liveByName.get(srv.name);
    let state: McpServerDiagnosticState;
    let reason: string | null = null;
    if (!projectSnap?.mcpTrusted) {
      state = projectSnap?.trustStatus === "changed" ? "changed" : "untrusted";
      reason =
        state === "changed"
          ? "项目 MCP 配置已修改，需在「MCP 与技能」面板重新确认信任后才会注入"
          : "项目级 MCP 默认未启用，需在「MCP 与技能」面板确认信任后才会注入";
    } else if (!srv.enabled) {
      state = "disabled";
      reason = srv.pluginName
        ? `项目插件 "${srv.pluginName}" 或该 MCP 服务已被关闭`
        : "该 MCP 服务已在项目面板中手动关闭";
    } else {
      const classified = classifyInjectedServer(
        srv.name,
        injected ? injectionReport : null,
        live,
        runtimeProbe.supported && runtimeProbe.error === null,
        studioUiHealth,
      );
      state = classified.state;
      reason = classified.reason;
    }
    putEntry({
      name: srv.name,
      source: "project",
      transport: srv.transport,
      command: srv.command,
      args: srv.args,
      envKeys: srv.envKeys,
      url: srv.url,
      headerKeys: srv.headerKeys,
      state,
      stateLabel: STATE_LABELS[state],
      reason,
      injectedIntoSession: injected,
      runtimeStatus: live?.runtimeStatus ?? null,
      tools: live?.tools ?? [],
      toolsError: live?.toolsError ?? null,
    });
  }

  // 3. Session layer (`ConversationMeta.mcpServers`)
  for (const srv of sessionNorm.servers) {
    const sanitized = sanitizeMcpServerMeta(srv);
    if (!sanitized) continue;
    const injected = injectedByName.has(srv.name);
    const live = liveByName.get(srv.name);
    const { state, reason } = classifyInjectedServer(
      srv.name,
      injected ? injectionReport : null,
      live,
      runtimeProbe.supported && runtimeProbe.error === null,
      studioUiHealth,
    );
    putEntry({
      ...sanitized,
      source: "session",
      state,
      stateLabel: STATE_LABELS[state],
      reason,
      injectedIntoSession: injected,
      runtimeStatus: live?.runtimeStatus ?? null,
      tools: live?.tools ?? [],
      toolsError: live?.toolsError ?? null,
    });
  }

  // 4. Built-in `studio-ui`
  const mcpInfo = getMcpUiServerInfo();
  const studioInjected = injectedByName.has("studio-ui");
  const studioLive = liveByName.get("studio-ui");
  if (mcpInfo || studioInjected || studioLive) {
    const { state, reason } = classifyInjectedServer(
      "studio-ui",
      studioInjected ? injectionReport : null,
      studioLive,
      runtimeProbe.supported && runtimeProbe.error === null,
      studioUiHealth,
    );
    putEntry({
      name: "studio-ui",
      source: "builtin",
      transport: "http",
      command: null,
      args: [],
      envKeys: [],
      url: mcpInfo?.url ?? null,
      headerKeys: [],
      state,
      stateLabel: STATE_LABELS[state],
      reason,
      injectedIntoSession: studioInjected,
      runtimeStatus: studioLive?.runtimeStatus ?? null,
      tools: studioLive?.tools ?? [],
      toolsError: studioLive?.toolsError ?? null,
    });
  }

  // 5. Filtered / invalid config entries
  const filtered: FilteredMcpServerEntry[] = [
    ...globalConfig.filtered,
    ...sessionNorm.filtered,
    ...(injectionReport?.filtered ?? []),
  ];
  const dedupedFiltered: FilteredMcpServerEntry[] = [];
  const seenFiltered = new Set<string>();
  for (const item of filtered) {
    const key = `${item.source}:${item.name}:${item.reason}`;
    if (seenFiltered.has(key)) continue;
    seenFiltered.add(key);
    dedupedFiltered.push(item);
    if (!entries.has(item.name) && item.name !== "(unnamed)") {
      putEntry({
        name: item.name,
        source: item.source.startsWith("global") ? "global" : "session",
        transport: "unknown",
        command: null,
        args: [],
        envKeys: [],
        url: null,
        headerKeys: [],
        state: "filtered",
        stateLabel: STATE_LABELS.filtered,
        reason: item.reason,
        injectedIntoSession: false,
        runtimeStatus: null,
        tools: [],
        toolsError: null,
      });
    }
  }

  // 6. Native runtime-only servers (e.g. from user's ~/.codex/config.toml)
  for (const live of runtimeProbe.servers) {
    if (entries.has(live.name)) continue;
    const status = live.runtimeStatus.toLowerCase();
    const state: McpServerDiagnosticState =
      isMcpServerPendingStatus(status)
        ? "starting"
        : status === "failed" ||
            status === "authenticationrequired" ||
            status === "needs-auth" ||
            status === "cancelled"
          ? "init_failed"
          : live.toolsError
            ? "discovery_failed"
            : status === "disabled"
              ? "disabled"
              : "connected";
    putEntry({
      name: live.name,
      source: "runtime-native",
      transport: "unknown",
      command: null,
      args: [],
      envKeys: [],
      url: null,
      headerKeys: [],
      state,
      stateLabel: STATE_LABELS[state],
      reason: live.toolsError,
      injectedIntoSession: false,
      runtimeStatus: live.runtimeStatus,
      tools: live.tools,
      toolsError: live.toolsError,
    });
  }

  const warnings = [
    ...globalConfig.warnings,
    ...(projectSnap?.warnings ?? []),
    ...sessionNorm.warnings,
    ...(driftDetected
      ? ["MCP 配置与当前活跃会话已发生偏移，下一轮对话将自动重载会话并注入最新配置。"]
      : []),
    ...(runtimeProbe.error ? [`实时 MCP 状态探测失败：${runtimeProbe.error}`] : []),
  ];

  const servers = [...entries.values()].sort((a, b) => {
    if (a.name === "studio-ui") return -1;
    if (b.name === "studio-ui") return 1;
    return a.name.localeCompare(b.name);
  });

  return {
    generatedAt: new Date().toISOString(),
    agentId: effectiveAgentId,
    cwd: effectiveCwd,
    runtimeEnv: runtime ? runtime.describeRuntimeEnv() : null,
    globalConfig: {
      path: globalConfig.path,
      exists: globalConfig.exists,
      serverCount: globalConfig.servers.length,
      error: globalConfig.error,
      warnings: globalConfig.warnings,
    },
    projectConfig: projectSnap
      ? {
          cwd: projectSnap.cwd,
          sourcesFound: projectSnap.sourcesFound,
          trustStatus: projectSnap.trustStatus,
          mcpTrusted: projectSnap.mcpTrusted,
          serverCount: projectSnap.mcpServers.length,
          activeCount: projectSnap.mcpServers.filter((s) => s.active).length,
          warnings: projectSnap.warnings,
        }
      : null,
    session: {
      conversationId: convId,
      externalSessionId,
      attached,
      sessionConfiguredCount: sessionNorm.servers.length,
      mcpStatus: injectionReport ? injectionReport.mcpStatus : "not_opened",
      restoreMethod: injectionReport?.restoreMethod ?? null,
      openedAt: injectionReport?.openedAt ?? null,
      driftDetected,
    },
    runtimeProbe,
    studioUiHealth,
    servers,
    filtered: dedupedFiltered,
    warnings,
  };
}
