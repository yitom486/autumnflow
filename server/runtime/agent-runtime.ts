/**
 * Single managed ACP / native-protocol agent runtime backed directly by
 * `@yitom/acp-client/plugin`'s `AcpClientEngine`.
 *
 * Unlike the previous `AgentConnection` (which bypassed `AcpClientEngine` with
 * raw `sdkConnection` + manual RPC calls), `ManagedAgentRuntime` runs every
 * agent through `AcpClientEngine` so all native tools, dialects, capability
 * narrowing, trusted MCP auto-approval, MCP health recovery, steering, forking,
 * rewinding, and compaction work uniformly across every runtime.
 */
import { terminalContext, terminalPrompt } from "../../shared/terminal-context";
import { resolveAccountProvider } from "../../shared/agent-accounts";
import { getManagedAccountsStore } from "./accounts-store";
import * as path from "node:path";
import * as acp from "@agentclientprotocol/sdk/unstable";
import {
  DEFAULT_RUNTIME_REGISTRY,
  parseMcpHttpSupported,
  resolveDeclaredCapabilities,
  sessionControls,
  type AcpAgentCapabilities,
  type AcpAgentQuota,
  type AcpAvailableCommand,
  type AcpConnectionStatus,
  type AcpElicitationCompleteNotification,
  type AcpElicitationResponse,
  type AcpListSessionsOptions,
  type AcpPermissionMode,
  type AcpPermissionOutcome,
  type AcpPromptContentBlock,
  type AcpRuntimePlugin,
  type AcpSessionControls,
  type AcpSessionEvent,
  type AcpSessionPage,
  type AcpTrustedMcpRule,
  type AppError,
  type Result,
} from "@yitom/acp-client";
import {
  AcpClientEngine,
  createDefaultAcpPorts,
  type AcpClientCallbacks,
  type AcpCompactSessionOptions,
  type AcpCreateSessionOptions,
  type AcpForkSessionOptions,
  type AcpPromptOptions,
  type AcpRewindSessionOptions,
  type AcpSessionOpened,
  type AcpSteerOptions,
} from "@yitom/acp-client/plugin";
import type { AcpTerminalOutputSnapshot } from "@yitom/acp-client/internal";
import { getMcpUiServerInfo } from "../universal/mcp-ui-server";
import { supportsCodeMode } from "../../shared/acp-code-mode";
import { ensureStudioResources } from "../universal/studio-agent-resources";
import { getStudioResourcesDir } from "../universal/studio-resource-path";
import {
  computeMcpServersFingerprint,
  normalizeAcpMcpServers,
  readGlobalMcpServers,
  sanitizeMcpServerMeta,
  type AcpMcpServerEntry,
  type FilteredMcpServerEntry,
  type GlobalMcpConfigResult,
  type McpTransportKind,
} from "../universal/mcp-config";
import { expandVaultSecretRefs } from "../universal/secrets-vault";
import { TerminalAuthentication } from "../universal/terminal-auth";
import { whichCommand } from "../universal/platform/spawn";
import {
  applyAdaptiveBuildEnv,
  deprioritizeSubprocess,
  wrapCommandForLinuxScope,
} from "../universal/resource-limits";
import {
  toStrictJson,
  type DurablePromptBlock,
  type JsonValue,
  type TrustedMcpRule,
} from "../../shared/durable-types";
import {
  computeModelVariantGroups,
  resolveModelVariantSelection,
  resolveNativeCodexHome,
  resolveRuntimePlugin,
  type ModelVariantGroupView,
  type RuntimeAgentProfile,
} from "./catalog";
import {
  createStudioAcpEngineTransport,
  decorateTransportWithSessionCwd,
  sessionCwdStorage,
  StudioHostGuard,
  type HostTerminalEvent,
} from "./host-fs";
import { getStudioMcpHealthSnapshot, studioMcpHealth, type McpHealthSnapshot } from "./mcp-health";

/** Last-resort idle ceiling for a prompt; long builds/tests may be silent for minutes. */
const PROMPT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Default bounded ceiling to wait for newly injected external MCP servers to finish
 * cold-start initialization after `openSession` on runtimes with live status probing
 * (`codex-native`, `claude-sdk`). Override with `AUTUMNFLOW_MCP_READY_TIMEOUT_MS` (`0` disables).
 */
const DEFAULT_MCP_READY_TIMEOUT_MS = 5_000;
const MAX_MCP_READY_TIMEOUT_MS = 15_000;
const DEFAULT_MCP_READY_POLL_MS = 100;
const MIN_MCP_READY_POLL_MS = 25;

const MCP_SERVER_PENDING_STATUSES = new Set([
  "starting",
  "pending",
  "connecting",
  "initializing",
]);

/** Whether a live runtime MCP server status indicates startup/initialization is still in flight. */
export function isMcpServerPendingStatus(status: string): boolean {
  return MCP_SERVER_PENDING_STATUSES.has(status.trim().toLowerCase());
}

function resolveMcpReadyTimeoutMs(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override)) {
    return Math.max(0, Math.min(MAX_MCP_READY_TIMEOUT_MS, Math.floor(override)));
  }
  const rawEnv = process.env.AUTUMNFLOW_MCP_READY_TIMEOUT_MS?.trim();
  if (rawEnv !== undefined && rawEnv !== "") {
    const parsed = Number(rawEnv);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.max(0, Math.min(MAX_MCP_READY_TIMEOUT_MS, Math.floor(parsed)));
    }
  }
  return DEFAULT_MCP_READY_TIMEOUT_MS;
}

function resolveMcpReadyPollMs(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override)) {
    return Math.max(MIN_MCP_READY_POLL_MS, Math.min(1_000, Math.floor(override)));
  }
  return DEFAULT_MCP_READY_POLL_MS;
}

export const CLIENT_GENERATIVE_UI_HINT = [
  "【AutumnFlow 客户端交互与可视化能力 / Client Interactive UI】",
  "当前客户端已内置 `studio-ui` MCP（若工具被延迟暴露，先通过目录检索确认真实签名）。请遵循「形式服从内容结构」的启发式原则，保持开放与多样的表达方式：",
  "- **文字最清晰时直接写简洁 Markdown**：常规代码问答、简短说明或改动总结无需套卡片。",
  "- **鼓励自由选型与组合（不要把所有可视化都默认画成流程图）**：当视觉结构、并排对比、数据分布、分层导览、动手试参或定制演示能让读者更快建立直觉或直接交互时，按内容结构自主选择最贴合的载体：",
  "  - **声明式 GenUI（`present_gen_ui` / `patch_gen_ui` 或正文流式 ```` ```gen-ui ````）**：34 种主题自适应原语可自由混搭——覆盖并排对比（`Compare`）、图表与热力图（`Chart` / `Heatmap` / `Table` / `Matrix`）、分层导览（`Tabs` / `Accordion` / `Stepper` / `Tree` / `Timeline`）、信息与视觉（`Metric` / `KeyValue` / `Progress` / `Callout` / `FlipCard` / `Math` / `SvgVisual`）以及 0ms 本地响应控件（`Slider` / `Switch` / `Segmented` / `Select` / `Checklist` / `Quiz` / `ActionChips`）。支持单组件、嵌套树/数组或扁平 `{ root, elements, state?, computed? }` 写法。",
  "  - **出版级矢量图表（`render_editorial_diagram`）**：表达流程/状态（`flowchart`）、分层架构（`architecture`）、交互时序（`sequence`）、四象限权衡（`quadrant`）、里程碑（`timeline`）与可折叠思维导图（`mindmap`），自带缩放与 SVG 导出，优先于纯文本 Mermaid。",
  "  - **轻量结构化卡片（`show_interactive_card`）与表单（`prompt_form`）**：快速呈现方案抉择（`decision`）、核对清单（`checklist`）、关键指标（`metrics`）或收集多字段输入（原生 ACP 表单不可用时用 `prompt_form`；权限审批走原生 `request_permission`）。",
  "  - **自由交互沙箱（`render_react_sandbox`）**：需要高度定制的动态演示、画布实验或交互微工具时，可直接编写预编译 TSX/HTML（自动适配宿主主题）。",
  "- **多步骤任务实时进展**：执行 3 步以上复杂任务且运行时无原生 focus/plan 工具时，阶段切换调用 `report_focus`、有序步骤调用 `report_steps`（简单问答勿调用）。",
  "- **内置原生浏览器（本地 Web 自测 & 外部网页操控）**：调用 `browser_open` / `browser_viewport`（无刷新切桌面/平板/手机及移动模拟） / `browser_snapshot`（优先紧凑 AXTree + `ref`，支持 `frame` 穿透子 iframe） / `browser_click` / `browser_hover` / `browser_wait_for`（支持文本、选择器、`urlIncludes`、`networkIdle`） / `browser_type` / `browser_select` / `browser_upload` / `browser_press`（支持组合键如 `Control+a`） / `browser_drag` / `browser_dialog`（处理 JS alert/confirm/prompt） / `browser_console` + `browser_network_body`（按需读接口响应体） / `browser_screenshot`；遇登录、2FA 或验证码时调用 `browser_request_human`。",
  "- **按需查阅完整原语与组合参考**：调用 `get_studio_skill({name:\"generative-ui\" | \"diagram-design\" | \"browser\"})`（未知标识先查 `list_studio_skills`）。",
].join("\n");

export interface AgentRuntimeStatusView {
  id: string;
  runtimeId: string;
  name: string;
  title: string;
  description: string;
  homepage: string | null;
  command: string;
  args: string[];
  defaultCwd: string | null;
  authHint: string;
  installHint: string;
  builtin: boolean;
  connectionStatus: AcpConnectionStatus;
  connected: boolean;
  protocolVersion: number | null;
  agentInfo: JsonValue;
  agentCapabilities: JsonValue;
  capabilities: AcpAgentCapabilities;
  controls: AcpSessionControls;
  authMethods: JsonValue[];
  authStatus: JsonValue;
  meta: JsonValue;
  quota: JsonValue;
  resources: JsonValue;
  mcpHealth: McpHealthSnapshot;
  supportsModelVariantFamilies: boolean;
  lastError: string | null;
  startedAt: string | null;
}

export type RuntimePermissionHandler = NonNullable<AcpClientCallbacks["onPermissionRequest"]>;
export type RuntimeElicitationHandler = NonNullable<AcpClientCallbacks["onElicitationRequest"]>;

export interface ManagedRuntimeCallbacks {
  onStatusChange?: (agentId: string, status: AgentRuntimeStatusView) => void;
  onSessionEvent?: (agentId: string, event: AcpSessionEvent) => void;
  onSessionUpdate?: (agentId: string, params: Record<string, unknown>) => void;
  onPermissionRequest?: (
    agentId: string,
    payload: Parameters<RuntimePermissionHandler>[0],
  ) => Promise<AcpPermissionOutcome>;
  onElicitationRequest?: (
    agentId: string,
    payload: Parameters<RuntimeElicitationHandler>[0],
  ) => Promise<AcpElicitationResponse>;
  onElicitationComplete?: (agentId: string, params: AcpElicitationCompleteNotification) => void;
  onActivity?: (agentId: string, sessionId: string, kind: string, detail?: unknown) => void;
  onTerminalEvent?: (agentId: string, event: HostTerminalEvent) => void;
  onStderrLine?: (agentId: string, line: string) => void;
}

export type McpConfigLayer = "builtin" | "global" | "project" | "session";

export interface InjectedMcpServerRecord {
  name: string;
  source: McpConfigLayer;
  transport: McpTransportKind;
  command: string | null;
  args: string[];
  envKeys: string[];
  url: string | null;
  headerKeys: string[];
}

export interface SessionMcpReadinessSummary {
  status: "skipped" | "ready" | "timed_out" | "probe_error";
  waitedMs: number;
  pendingServers: string[];
}

export interface SessionMcpInjectionReport {
  sessionId: string;
  cwd: string;
  openedAt: string;
  restoreMethod: "new" | "resume" | "load";
  mcpStatus: "none" | "accepted" | "not_accepted";
  appliedFingerprint: string;
  servers: InjectedMcpServerRecord[];
  warnings: string[];
  filtered: FilteredMcpServerEntry[];
  readiness?: SessionMcpReadinessSummary;
}

export interface LiveRuntimeMcpServerStatus {
  name: string;
  runtimeStatus: string;
  tools: string[];
  toolsError: string | null;
  authStatus: string | null;
  serverInfo: { name: string; version: string } | null;
}

export interface LiveRuntimeMcpProbe {
  supported: boolean;
  probedAt: string | null;
  error: string | null;
  servers: LiveRuntimeMcpServerStatus[];
}

export interface McpReadinessWaitResult extends SessionMcpReadinessSummary {
  probe: LiveRuntimeMcpProbe;
}

export interface PlannedSessionMcp {
  servers: AcpMcpServerEntry[];
  records: InjectedMcpServerRecord[];
  warnings: string[];
  filtered: FilteredMcpServerEntry[];
  fingerprint: string;
  globalConfig: GlobalMcpConfigResult;
}

export interface OpenRuntimeSessionOptions {
  terminalAccessHeader?: { name: string; value: string };
  cwd?: string | null;
  additionalDirectories?: string[];
  resumeSessionId?: string | null;
  restorePolicy?: AcpCreateSessionOptions["restorePolicy"];
  /** Optional SDK-level permission mode override (defaults to `"manual"` so `InteractionBroker` enforces all safety redlines). */
  permissionMode?: AcpPermissionMode;
  codeMode?: boolean;
  trustedMcpTools?: TrustedMcpRule[];
  mcpServers?: unknown[];
  /** Explicit provenance-tagged layers (`project` < `session`), merged over global `mcp.json`. */
  mcpLayers?: {
    project?: unknown[];
    session?: unknown[];
  };
  suppressReplayUpdates?: boolean;
  nativeOptions?: Record<string, unknown>;
  /** Override bounded cold-start readiness wait ceiling for external MCP servers (`0` disables). */
  mcpReadyTimeoutMs?: number;
  /** Override poll interval while waiting for external MCP servers to finish cold-start. */
  mcpReadyPollMs?: number;
}

/** Convert Durable `TrustedMcpRule[]` into `@yitom/acp-client`'s `AcpTrustedMcpRule[]`. */
export function toAcpTrustedMcpRules(rules: readonly TrustedMcpRule[] | undefined): AcpTrustedMcpRule[] {
  if (!rules || rules.length === 0) return [];
  const grouped = new Map<string, Set<string> | "*">();
  for (const rule of rules) {
    const serverName = rule.serverName.trim();
    if (!serverName) continue;
    const toolName = rule.toolName?.trim() || null;
    if (!toolName || toolName === "*") {
      grouped.set(serverName, "*");
      continue;
    }
    const existing = grouped.get(serverName);
    if (existing === "*") continue;
    if (existing) existing.add(toolName);
    else grouped.set(serverName, new Set([toolName]));
  }
  const out: AcpTrustedMcpRule[] = [];
  for (const [serverName, tools] of grouped) {
    out.push({
      serverName,
      tools: tools === "*" ? "*" : [...tools],
    });
  }
  return out;
}

/** Convert Durable prompt blocks into official ACP v1 `AcpPromptContentBlock[]`. */
export function toAcpPromptBlocks(blocks: readonly DurablePromptBlock[]): AcpPromptContentBlock[] {
  const out: AcpPromptContentBlock[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "text":
        out.push({ type: "text", text: block.text });
        break;
      case "image": {
        const commaIdx = block.data.startsWith("data:") ? block.data.indexOf(",") : -1;
        const rawBase64 = commaIdx >= 0 ? block.data.slice(commaIdx + 1) : block.data;
        out.push({ type: "image", mimeType: block.mimeType, data: rawBase64 });
        break;
      }
      case "audio":
        out.push({ type: "audio", mimeType: block.mimeType, data: block.data });
        break;
      case "resource_link":
        out.push({
          type: "resource_link",
          uri: block.uri,
          name: block.name || block.uri,
          mimeType: block.mimeType,
        });
        break;
      case "resource": {
        const context = terminalContext(block);
        if (context) {
          out.push({ type: "text", text: terminalPrompt(context) });
        } else if (block.text !== null) {
          out.push({
            type: "resource",
            resource: { uri: block.uri, text: block.text, mimeType: block.mimeType },
          });
        } else {
          out.push({
            type: "resource",
            resource: { uri: block.uri, blob: block.blob ?? "", mimeType: block.mimeType },
          });
        }
        break;
      }
    }
  }
  return out;
}

export class ManagedAgentRuntime {
  readonly profile: RuntimeAgentProfile;
  readonly hostGuard: StudioHostGuard;

  private readonly callbacks: ManagedRuntimeCallbacks;
  private readonly terminalAuth: TerminalAuthentication;
  private readonly plugin: AcpRuntimePlugin;
  private engine: AcpClientEngine | null = null;
  private connectInFlight: Promise<AgentRuntimeStatusView> | null = null;
  private connectionStatus: AcpConnectionStatus = "disconnected";
  private lastError: string | null = null;
  private startedAt: string | null = null;
  private lastQuota: AcpAgentQuota | null = null;
  private resourcesDir: string | null = null;
  private readonly sessionMcpReports = new Map<string, SessionMcpInjectionReport>();
  private readonly pendingTerminalAccounts = new Map<string, { provider: "opencode"; accountId: string }>();

  constructor(profile: RuntimeAgentProfile, callbacks: ManagedRuntimeCallbacks = {}) {
    this.profile = profile;
    this.callbacks = callbacks;
    this.hostGuard = new StudioHostGuard(
      profile.id,
      (sessionId, kind, detail) => {
        this.callbacks.onActivity?.(profile.id, sessionId, kind, detail);
      },
      (event) => {
        this.callbacks.onTerminalEvent?.(profile.id, event);
      },
    );
    this.terminalAuth = new TerminalAuthentication({
      id: profile.id,
      name: profile.name,
      title: profile.title,
      command: profile.command,
      args: profile.args,
      env: profile.env,
      defaultCwd: profile.defaultCwd ?? undefined,
      builtin: profile.builtin,
    });
    this.plugin = resolveRuntimePlugin(profile, { ...process.env, ...profile.env });
  }

  get id(): string {
    return this.profile.id;
  }

  get runtimePlugin(): AcpRuntimePlugin {
    return this.engine?.runtimePlugin ?? this.plugin;
  }

  get connected(): boolean {
    return Boolean(this.engine?.isConnected);
  }

  get capabilities(): AcpAgentCapabilities {
    if (this.engine) return this.engine.capabilities;
    return resolveDeclaredCapabilities(this.plugin.capabilities);
  }

  get controls(): AcpSessionControls {
    return sessionControls(this.capabilities, this.runtimePlugin.dialect?.checkpointKind);
  }

  status(): AgentRuntimeStatusView {
    const init = this.engine?.initializeResponse ?? null;
    const rawCaps = (init?.agentCapabilities ?? null) as Record<string, unknown> | null;
    const initMeta = (init?._meta ?? null) as Record<string, unknown> | null;
    const capsMeta = (rawCaps?._meta ?? null) as Record<string, unknown> | null;

    return {
      id: this.profile.id,
      runtimeId: this.profile.runtimeId,
      name: this.profile.name,
      title: this.profile.title,
      description: this.profile.description,
      homepage: this.profile.homepage,
      command: this.profile.command,
      args: [...this.profile.args],
      defaultCwd: this.profile.defaultCwd,
      authHint: this.profile.authHint,
      installHint: this.profile.installHint,
      builtin: this.profile.builtin,
      connectionStatus: this.connectionStatus,
      connected: this.connected,
      protocolVersion: typeof init?.protocolVersion === "number" ? init.protocolVersion : null,
      agentInfo: toStrictJson(init?.agentInfo ?? null),
      agentCapabilities: toStrictJson(rawCaps),
      capabilities: this.capabilities,
      controls: this.controls,
      authMethods: Array.isArray(init?.authMethods)
        ? init.authMethods.map((m) => toStrictJson(m))
        : [],
      authStatus: toStrictJson(initMeta?.authStatus ?? capsMeta?.authStatus ?? null),
      meta: toStrictJson(initMeta),
      quota: toStrictJson(this.lastQuota ?? this.engine?.getCachedQuota() ?? null),
      resources: toStrictJson(this.engine?.resourceReport ?? null),
      mcpHealth: getStudioMcpHealthSnapshot(),
      supportsModelVariantFamilies: Boolean(this.runtimePlugin.dialect?.modelVariantFamilies),
      lastError: this.lastError,
      startedAt: this.startedAt,
    };
  }

  private emitStatus(): void {
    this.callbacks.onStatusChange?.(this.profile.id, this.status());
  }

  private resolveDefaultWorkspaceRoot(overrideCwd?: string | null): string {
    const candidate = overrideCwd?.trim() || this.profile.defaultCwd?.trim() || process.cwd();
    return path.resolve(candidate);
  }

  private buildExtraEnv(): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = {};
    for (const [key, val] of Object.entries(this.profile.env ?? {})) {
      env[key] =
        typeof val === "string"
          ? expandVaultSecretRefs(val, { cwd: this.profile.defaultCwd ?? null })
          : val;
    }
    const provider = resolveAccountProvider(
      this.profile.id,
      this.profile.runtimeId,
      this.profile.command,
    );
    if (provider) {
      Object.assign(env, getManagedAccountsStore().resolveRuntimeEnv(provider));
    }
    if (this.profile.runtimeId === "codex-native" && !env.CODEX_HOME) {
      const codexHome = resolveNativeCodexHome({ ...process.env, ...env });
      if (codexHome) env.CODEX_HOME = codexHome;
    }
    const merged = applyAdaptiveBuildEnv({ ...process.env, ...env });
    if (merged.CARGO_BUILD_JOBS && !env.CARGO_BUILD_JOBS) {
      env.CARGO_BUILD_JOBS = merged.CARGO_BUILD_JOBS;
    }
    return env;
  }

  private async buildEngine(workspaceRoot: string): Promise<AcpClientEngine> {
    const defaultRules =
      process.env.ACP_DISABLE_UI_PROMPT_HINT === "1" ? "" : CLIENT_GENERATIVE_UI_HINT;
    const resourcesDir = await ensureStudioResources(defaultRules);
    this.resourcesDir = resourcesDir;

    const effectiveEnv = { ...process.env, ...this.buildExtraEnv() };
    const basePlugin = resolveRuntimePlugin(this.profile, effectiveEnv);

    const advertiseTerminalAuth = () => {
      const resolved = whichCommand(this.profile.command) || this.profile.command;
      return this.terminalAuth.available(resolved);
    };

    const decoratedPlugin: AcpRuntimePlugin = basePlugin.transport
      ? {
          ...basePlugin,
          transport: decorateTransportWithSessionCwd(basePlugin.transport, this.hostGuard, {
            advertiseTerminalAuth,
          }),
        }
      : basePlugin;

    const studioTransport = createStudioAcpEngineTransport(this.hostGuard, {
      advertiseTerminalAuth,
    });

    const basePorts = createDefaultAcpPorts({
      runtimeRegistry: DEFAULT_RUNTIME_REGISTRY,
      overrides: {
        transport: studioTransport,
      },
    });
    const baseLauncher = basePorts.processLauncher;
    const ports: typeof basePorts = {
      ...basePorts,
      processLauncher: {
        ...baseLauncher,
        launch: (request) => {
          const mergedPath = request.env?.PATH ?? effectiveEnv.PATH;
          const cmd = request.runtime?.command?.trim();
          const resolvedCmd = cmd ? whichCommand(cmd, mergedPath) : null;
          if (cmd && !resolvedCmd) {
            const hint = this.profile.installHint ? `（${this.profile.installHint}）` : "";
            throw new Error(`未找到可执行命令 "${cmd}"${hint}`);
          }
          const launchReq =
            cmd && request.runtime
              ? (() => {
                  const wrapped = wrapCommandForLinuxScope(
                    resolvedCmd ?? cmd,
                    request.runtime.args ?? [],
                    { label: `AutumnFlow Agent (${this.profile.id})` },
                  );
                  if (!wrapped.isolated) return request;
                  return {
                    ...request,
                    runtime: {
                      ...request.runtime,
                      command: wrapped.command,
                      args: wrapped.args,
                    },
                  };
                })()
              : request;
          const proc = baseLauncher.launch(launchReq);
          const rawChild = proc.rawHandle as
            | {
                pid?: number;
                on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
                stdin?: { on?: (event: string, listener: (...args: unknown[]) => void) => unknown };
              }
            | undefined;
          deprioritizeSubprocess(rawChild?.pid);
          rawChild?.on?.("error", (spawnErr: unknown) => {
            const msg = spawnErr instanceof Error ? spawnErr.message : String(spawnErr);
            console.error(`[Runtime:${this.profile.id}] subprocess error: ${msg}`);
            request.onStderrLine?.(msg);
            request.onExit?.(1, null);
          });
          rawChild?.stdin?.on?.("error", () => {
            // Swallow async EPIPE if subprocess terminates while JSON-RPC flushes.
          });
          return proc;
        },
      },
    };

    return new AcpClientEngine(
      {
        runtime: decoratedPlugin,
        workspaceRoot,
        clientInfo: { name: "autumnflow", version: "0.2.0" },
        // Long builds/tests can be silent for minutes, especially when a
        // pipeline such as `cmd | tail` buffers output. The SDK's default
        // 5-minute idle ceiling aborted those still-running turns as
        // ACP_PROTOCOL_ERROR; keep a 30-minute last-resort ceiling instead.
        promptIdleTimeoutMs: PROMPT_IDLE_TIMEOUT_MS,
        hostCapabilities: {
          readTextFile: true,
          writeTextFile: true,
          terminal: true,
          elicitation: { form: true, url: true },
        },
        env: this.buildExtraEnv(),
        resources: {
          directory: resourcesDir,
          attachSkillsMcp: false,
          configurationScope: "overlay",
        },
        callbacks: {
          onStatusChange: (status, detail) => {
            this.connectionStatus = status;
            if (status === "error" && detail) {
              this.lastError = detail;
            } else if (status === "connected") {
              this.lastError = null;
              this.startedAt = new Date().toISOString();
            } else if (status === "disconnected") {
              this.startedAt = null;
            }
            this.emitStatus();
          },
          onSessionEvent: (event) => {
            this.callbacks.onSessionEvent?.(this.profile.id, event);
          },
          onSessionUpdate: (params) => {
            this.callbacks.onSessionUpdate?.(this.profile.id, params);
          },
          onPermissionRequest: async (payload) => {
            if (!this.callbacks.onPermissionRequest) {
              return { outcome: "cancelled" };
            }
            return this.callbacks.onPermissionRequest(this.profile.id, payload);
          },
          onElicitationRequest: async (payload) => {
            if (!this.callbacks.onElicitationRequest) {
              return { action: "cancel" };
            }
            return this.callbacks.onElicitationRequest(this.profile.id, payload);
          },
          onElicitationComplete: (params) => {
            this.callbacks.onElicitationComplete?.(this.profile.id, params);
          },
          onMcpColdRestart: async () => {
            await this.disconnect("MCP session recovery cold restart");
            await this.connect(workspaceRoot);
          },
          onStderrLine: (line) => {
            this.callbacks.onStderrLine?.(this.profile.id, line);
          },
          onLog: (level, message, meta) => {
            if (level === "error") {
              console.error(`[Runtime:${this.profile.id}] ${message}`, meta ?? "");
            } else if (level === "warn") {
              console.warn(`[Runtime:${this.profile.id}] ${message}`, meta ?? "");
            }
          },
        },
      },
      ports,
    );
  }

  async connect(workspaceRootOverride?: string | null): Promise<AgentRuntimeStatusView> {
    if (this.engine?.isConnected) return this.status();
    if (this.connectInFlight) return this.connectInFlight;

    this.connectInFlight = (async () => {
      try {
        if (this.engine) {
          await this.engine.disconnect("Reconnecting").catch(() => {});
          this.engine = null;
        }
        const root = this.resolveDefaultWorkspaceRoot(workspaceRootOverride);
        const engine = await this.buildEngine(root);
        this.engine = engine;
        const result = await engine.connect();
        if (!result.ok) {
          this.lastError = result.error.message;
          this.connectionStatus = "error";
          this.engine = null;
          this.emitStatus();
          throw new Error(result.error.message);
        }
        this.lastError = null;
        this.connectionStatus = "connected";
        this.emitStatus();
        // Refresh quota in background (except claude-sdk, which reports live rate limits).
        if (this.profile.runtimeId !== "claude-sdk") {
          void this.refreshQuota().catch(() => {});
        }
        return this.status();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastError = msg;
        this.connectionStatus = "error";
        this.engine = null;
        this.emitStatus();
        throw err;
      } finally {
        this.connectInFlight = null;
      }
    })();

    return this.connectInFlight;
  }

  async disconnect(reason?: string): Promise<void> {
    this.terminalAuth.dispose();
    this.hostGuard.releaseAll();
    this.sessionMcpReports.clear();
    const engine = this.engine;
    this.engine = null;
    if (engine) {
      await engine.disconnect(reason ?? "Disconnected by host").catch(() => {});
    }
    this.connectionStatus = "disconnected";
    this.startedAt = null;
    this.emitStatus();
  }

  private async requireEngine(cwd?: string | null): Promise<AcpClientEngine> {
    if (!this.engine?.isConnected) {
      await this.connect(cwd);
    }
    if (!this.engine?.isConnected) {
      throw new Error(`Agent "${this.profile.id}" is not connected`);
    }
    return this.engine;
  }

  private resolveResourcesDir(): string {
    return this.resourcesDir ?? getStudioResourcesDir();
  }

  async readGlobalMcpConfig(): Promise<GlobalMcpConfigResult> {
    return readGlobalMcpServers(this.resolveResourcesDir());
  }

  /**
   * Plan the normalized, deduplicated ACP `mcpServers` list across all layers
   * (`global` < `project` < `session`) while keeping built-in `studio-ui` protected.
   * Always reads `~/.autumnflow/resources/mcp.json` fresh so edits take effect without reconnect.
   */
  async planSessionMcpServers(options: {
    cwd?: string | null;
    mcpServers?: unknown[];
    mcpLayers?: { project?: unknown[]; session?: unknown[] };
    terminalAccessHeader?: OpenRuntimeSessionOptions["terminalAccessHeader"];
    useStudioCodeMode?: boolean;
  } = {}): Promise<PlannedSessionMcp> {
    const engine = this.engine;
    const initCaps = (engine?.initializeResponse?.agentCapabilities ?? {}) as Record<string, unknown>;
    const isNative = Boolean(this.runtimePlugin.transport);
    const supportsHttp = isNative || parseMcpHttpSupported(initCaps);

    const globalConfig = await this.readGlobalMcpConfig();
    const projectNorm = options.mcpLayers?.project
      ? normalizeAcpMcpServers(options.mcpLayers.project, {
          source: "project",
          allowReserved: false,
          workspaceCwd: options.cwd ?? null,
        })
      : { servers: [], lazyServers: [], warnings: [], filtered: [] };
    const rawSessionLayer = options.mcpLayers?.session ?? options.mcpServers ?? [];
    const sessionNorm = normalizeAcpMcpServers(rawSessionLayer, {
      source: "session",
      allowReserved: false,
      workspaceCwd: options.cwd ?? null,
    });

    const warnings = [
      ...globalConfig.warnings,
      ...projectNorm.warnings,
      ...sessionNorm.warnings,
    ];
    const filtered = [
      ...globalConfig.filtered,
      ...projectNorm.filtered,
      ...sessionNorm.filtered,
    ];

    const byName = new Map<string, { entry: AcpMcpServerEntry; source: McpConfigLayer }>();
    for (const entry of globalConfig.servers) {
      byName.set(entry.name, { entry, source: "global" });
    }
    for (const entry of projectNorm.servers) {
      byName.set(entry.name, { entry, source: "project" });
    }
    for (const entry of sessionNorm.servers) {
      byName.set(entry.name, { entry, source: "session" });
    }

    const servers: AcpMcpServerEntry[] = [];
    const records: InjectedMcpServerRecord[] = [];
    for (const { entry, source } of byName.values()) {
      servers.push(entry);
      const meta = sanitizeMcpServerMeta(entry);
      if (meta) {
        records.push({ ...meta, source });
      }
    }

    const mcpInfo = getMcpUiServerInfo();
    if (supportsHttp && mcpInfo) {
      const headers: Array<{ name: string; value: string }> = [];
      if (options.terminalAccessHeader) headers.push(options.terminalAccessHeader);
      if (options.useStudioCodeMode) {
        headers.push({ name: "x-autumnflow-mcp-mode", value: "codemode" });
      }
      const studioEntry: AcpMcpServerEntry = {
        name: "studio-ui",
        type: "http",
        url: options.useStudioCodeMode ? mcpInfo.codemodeUrl : mcpInfo.url,
        headers,
      };
      servers.push(studioEntry);
      const meta = sanitizeMcpServerMeta(studioEntry);
      if (meta) {
        records.push({ ...meta, source: "builtin" });
      }
    }

    return {
      servers,
      records,
      warnings,
      filtered,
      fingerprint: computeMcpServersFingerprint(servers),
      globalConfig,
    };
  }

  getSessionMcpReport(sessionId: string): SessionMcpInjectionReport | null {
    return this.sessionMcpReports.get(sessionId) ?? null;
  }

  describeRuntimeEnv(): {
    runtimeId: string;
    command: string;
    resolvedCommand: string | null;
    args: string[];
    codexHome: string | null;
    accountProvider: string | null;
    activeAccountId: string | null;
    connected: boolean;
    agentInfo: JsonValue;
  } {
    const extraEnv = this.buildExtraEnv();
    const provider = resolveAccountProvider(
      this.profile.id,
      this.profile.runtimeId,
      this.profile.command,
    );
    const activeAccountId = provider ? getManagedAccountsStore().getActiveAccountId(provider) : null;
    const codexHome =
      this.profile.runtimeId === "codex-native"
        ? (extraEnv.CODEX_HOME ?? resolveNativeCodexHome({ ...process.env, ...extraEnv }) ?? null)
        : null;
    const mergedPath = extraEnv.PATH ?? process.env.PATH;
    const resolvedCommand = this.profile.command ? whichCommand(this.profile.command, mergedPath) : null;
    return {
      runtimeId: this.profile.runtimeId,
      command: this.profile.command,
      resolvedCommand,
      args: [...this.profile.args],
      codexHome,
      accountProvider: provider,
      activeAccountId,
      connected: this.connected,
      agentInfo: toStrictJson(this.engine?.initializeResponse?.agentInfo ?? null),
    };
  }

  /**
   * Probe live per-session MCP server connection & tool discovery status directly from
   * runtimes that expose a native inspection RPC (`codex-native`, `claude-sdk`).
   */
  async inspectSessionMcpRuntime(sessionId: string): Promise<LiveRuntimeMcpProbe> {
    if (!this.engine?.isConnected || !sessionId.trim()) {
      return { supported: false, probedAt: null, error: null, servers: [] };
    }
    const probedAt = new Date().toISOString();

    if (this.profile.runtimeId === "codex-native") {
      try {
        const servers: LiveRuntimeMcpServerStatus[] = [];
        let cursor: string | null = null;
        for (let page = 0; page < 10; page += 1) {
          const raw = await this.requestAgent("mcpServerStatus/list", {
            threadId: sessionId,
            ...(cursor ? { cursor } : {}),
          });
          const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
          const data = Array.isArray(rec?.data) ? rec.data : [];
          for (const item of data) {
            if (!item || typeof item !== "object") continue;
            const entry = item as Record<string, unknown>;
            const name = typeof entry.name === "string" ? entry.name : "";
            if (!name) continue;
            const toolsObj =
              entry.tools && typeof entry.tools === "object" && !Array.isArray(entry.tools)
                ? (entry.tools as Record<string, unknown>)
                : {};
            const serverInfoObj =
              entry.serverInfo && typeof entry.serverInfo === "object"
                ? (entry.serverInfo as Record<string, unknown>)
                : null;
            servers.push({
              name,
              runtimeStatus:
                typeof entry.runtimeStatus === "string" ? entry.runtimeStatus : "unknown",
              tools: Object.keys(toolsObj).sort(),
              toolsError: typeof entry.toolsError === "string" ? entry.toolsError : null,
              authStatus: typeof entry.authStatus === "string" ? entry.authStatus : null,
              serverInfo:
                serverInfoObj && typeof serverInfoObj.name === "string"
                  ? {
                      name: serverInfoObj.name,
                      version:
                        typeof serverInfoObj.version === "string" ? serverInfoObj.version : "",
                    }
                  : null,
            });
          }
          const nextCursor =
            typeof rec?.nextCursor === "string" && rec.nextCursor.trim() ? rec.nextCursor : null;
          if (!nextCursor) break;
          cursor = nextCursor;
        }
        servers.sort((a, b) => a.name.localeCompare(b.name));
        return { supported: true, probedAt, error: null, servers };
      } catch (err) {
        return {
          supported: true,
          probedAt,
          error: err instanceof Error ? err.message : String(err),
          servers: [],
        };
      }
    }

    if (this.profile.runtimeId === "claude-sdk") {
      try {
        const raw = await this.requestAgent("claude/mcp/status", { sessionId });
        const items = Array.isArray(raw) ? raw : [];
        const servers: LiveRuntimeMcpServerStatus[] = [];
        for (const item of items) {
          if (!item || typeof item !== "object") continue;
          const entry = item as Record<string, unknown>;
          const name = typeof entry.name === "string" ? entry.name : "";
          if (!name) continue;
          const rawTools = Array.isArray(entry.tools) ? entry.tools : [];
          const tools = rawTools
            .map((t) =>
              typeof t === "string"
                ? t
                : t && typeof t === "object" && typeof (t as { name?: unknown }).name === "string"
                  ? (t as { name: string }).name
                  : "",
            )
            .filter(Boolean)
            .sort();
          servers.push({
            name,
            runtimeStatus: typeof entry.status === "string" ? entry.status : "unknown",
            tools,
            toolsError: typeof entry.error === "string" ? entry.error : null,
            authStatus: null,
            serverInfo: null,
          });
        }
        servers.sort((a, b) => a.name.localeCompare(b.name));
        return { supported: true, probedAt, error: null, servers };
      } catch (err) {
        return {
          supported: true,
          probedAt,
          error: err instanceof Error ? err.message : String(err),
          servers: [],
        };
      }
    }

    return { supported: false, probedAt: null, error: null, servers: [] };
  }

  /** Whether this runtime exposes a native per-session live MCP inspection RPC. */
  supportsLiveMcpProbe(): boolean {
    return this.profile.runtimeId === "codex-native" || this.profile.runtimeId === "claude-sdk";
  }

  /**
   * Poll live per-session MCP status up to a bounded deadline until every expected external
   * MCP server has left transient cold-start states (`starting`/`pending`/`connecting`/`initializing`)
   * and been registered by the runtime. Never throws or blocks beyond `timeoutMs`.
   */
  async waitForSessionMcpReady(
    sessionId: string,
    expectedExternalNames: readonly string[],
    options?: { timeoutMs?: number; pollMs?: number },
  ): Promise<McpReadinessWaitResult> {
    const emptyProbe: LiveRuntimeMcpProbe = {
      supported: this.supportsLiveMcpProbe(),
      probedAt: null,
      error: null,
      servers: [],
    };
    const timeoutMs = resolveMcpReadyTimeoutMs(options?.timeoutMs);
    if (
      expectedExternalNames.length === 0 ||
      timeoutMs <= 0 ||
      !this.engine?.isConnected ||
      !sessionId.trim() ||
      !this.supportsLiveMcpProbe()
    ) {
      return {
        status: "skipped",
        waitedMs: 0,
        pendingServers: [],
        probe: emptyProbe,
      };
    }

    const pollMs = resolveMcpReadyPollMs(options?.pollMs);
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    const minFinalProbeBudgetMs = Math.min(50, timeoutMs);
    let pendingServers = [...expectedExternalNames];
    let lastProbe: LiveRuntimeMcpProbe = emptyProbe;

    while (true) {
      if (!this.engine?.isConnected) {
        return {
          status: "probe_error",
          waitedMs: Date.now() - startedAt,
          pendingServers,
          probe: lastProbe,
        };
      }

      const probeBudgetMs = Math.max(minFinalProbeBudgetMs, deadline - Date.now());
      let timer: ReturnType<typeof setTimeout> | null = null;
      const raceResult = await Promise.race([
        this.inspectSessionMcpRuntime(sessionId).then((probe) => ({
          timedOut: false as const,
          probe,
        })),
        new Promise<{ timedOut: true }>((resolve) => {
          timer = setTimeout(() => resolve({ timedOut: true }), probeBudgetMs);
        }),
      ]);
      if (timer) clearTimeout(timer);

      if (raceResult.timedOut) {
        break;
      }

      const probe = raceResult.probe;
      lastProbe = probe;
      if (!probe.supported) {
        return {
          status: "skipped",
          waitedMs: Date.now() - startedAt,
          pendingServers: [],
          probe,
        };
      }
      if (probe.error !== null) {
        console.warn(
          `[AgentRuntime:${this.id}] MCP cold-start readiness probe failed for session ${sessionId}: ${probe.error}`,
        );
        return {
          status: "probe_error",
          waitedMs: Date.now() - startedAt,
          pendingServers,
          probe,
        };
      }

      const liveByName = new Map(probe.servers.map((server) => [server.name, server]));
      pendingServers = expectedExternalNames.filter((name) => {
        const live = liveByName.get(name);
        if (!live) return true;
        if (live.tools.length > 0 || Boolean(live.toolsError)) return false;
        return isMcpServerPendingStatus(live.runtimeStatus);
      });

      if (pendingServers.length === 0) {
        return {
          status: "ready",
          waitedMs: Date.now() - startedAt,
          pendingServers: [],
          probe,
        };
      }

      const remainingAfterProbe = deadline - Date.now();
      if (remainingAfterProbe <= 0) {
        break;
      }
      const sleepMs = Math.min(pollMs, remainingAfterProbe);
      await new Promise<void>((resolve) => setTimeout(resolve, sleepMs));
    }

    const waitedMs = Date.now() - startedAt;
    console.warn(
      `[AgentRuntime:${this.id}] MCP cold-start readiness wait timed out after ${waitedMs}ms for session ${sessionId}; still pending: ${pendingServers.join(", ")}`,
    );
    return {
      status: "timed_out",
      waitedMs,
      pendingServers,
      probe: lastProbe,
    };
  }

  async openSession(
    options: OpenRuntimeSessionOptions = {},
  ): Promise<AcpSessionOpened & { mcpReport: SessionMcpInjectionReport }> {
    const effectiveCwd = this.resolveDefaultWorkspaceRoot(options.cwd);
    const roots = this.hostGuard.sessionRootsFor(effectiveCwd, options.additionalDirectories);
    const engine = await this.requireEngine(effectiveCwd);
    const initCaps = (engine.initializeResponse?.agentCapabilities ?? {}) as Record<string, unknown>;
    const nativePtc = supportsCodeMode(initCaps);
    const useNativePtc = Boolean(options.codeMode) && nativePtc;
    const useStudioCodeMode = Boolean(options.codeMode) && !nativePtc;
    const mcpPlan = await this.planSessionMcpServers({
      cwd: effectiveCwd,
      mcpServers: options.mcpServers,
      mcpLayers: options.mcpLayers,
      terminalAccessHeader: options.terminalAccessHeader,
      useStudioCodeMode,
    });
    const mcpServers = mcpPlan.servers;
    const trustedMcpTools = toAcpTrustedMcpRules(options.trustedMcpTools);

    const createOpts: AcpCreateSessionOptions = {
      resumeSessionId: options.resumeSessionId ?? null,
      restorePolicy: options.restorePolicy,
      // Default to `"manual"` so every permission request flows through AutumnFlow's
      // InteractionBroker (enforcing structured question, security-warning, and high-risk op redlines).
      permissionMode: options.permissionMode ?? "manual",
      mcpServers,
      mcpHealth: mcpServers.length > 0 ? studioMcpHealth : undefined,
      ...(trustedMcpTools.length > 0 ? { trustedMcpTools } : {}),
      ...(useNativePtc ? { codeMode: "on" as const } : {}),
      ...(options.suppressReplayUpdates !== undefined
        ? { suppressReplayUpdates: options.suppressReplayUpdates }
        : {}),
      ...(options.nativeOptions ? { nativeOptions: options.nativeOptions } : {}),
    };

    const result = await sessionCwdStorage.run(effectiveCwd, () => engine.createSession(createOpts));
    if (!result.ok) {
      throw this.toRuntimeError(result.error);
    }
    this.hostGuard.rememberSessionRoots(result.value.sessionId, roots);

    const expectedExternalNames =
      result.value.openReport.mcpStatus === "accepted"
        ? mcpPlan.records.filter((record) => record.source !== "builtin").map((record) => record.name)
        : [];
    let readiness: SessionMcpReadinessSummary = {
      status: "skipped",
      waitedMs: 0,
      pendingServers: [],
    };
    if (expectedExternalNames.length > 0 && this.supportsLiveMcpProbe()) {
      const waitResult = await this.waitForSessionMcpReady(
        result.value.sessionId,
        expectedExternalNames,
        {
          timeoutMs: options.mcpReadyTimeoutMs,
          pollMs: options.mcpReadyPollMs,
        },
      );
      readiness = {
        status: waitResult.status,
        waitedMs: waitResult.waitedMs,
        pendingServers: waitResult.pendingServers,
      };
    }

    const mcpReport: SessionMcpInjectionReport = {
      sessionId: result.value.sessionId,
      cwd: effectiveCwd,
      openedAt: new Date().toISOString(),
      restoreMethod: result.value.restoreMethod,
      mcpStatus: result.value.openReport.mcpStatus,
      appliedFingerprint: mcpPlan.fingerprint,
      servers: mcpPlan.records,
      warnings: mcpPlan.warnings,
      filtered: mcpPlan.filtered,
      readiness,
    };
    this.sessionMcpReports.set(result.value.sessionId, mcpReport);
    return { ...result.value, mcpReport };
  }

  async promptSession(
    sessionId: string,
    promptText: string,
    options?: AcpPromptOptions,
  ): Promise<Result<unknown, AppError>> {
    const engine = await this.requireEngine();
    return engine.promptSession(sessionId, promptText, options);
  }

  async steerSession(
    sessionId: string,
    promptText: string,
    options?: AcpSteerOptions,
  ): Promise<Result<unknown, AppError>> {
    const engine = await this.requireEngine();
    return engine.steerSession(sessionId, promptText, options);
  }

  async cancelSession(sessionId: string): Promise<Result<void, AppError>> {
    if (!this.engine?.isConnected) {
      return { ok: true, value: undefined };
    }
    return this.engine.cancelSession(sessionId);
  }

  async forkSession(
    sessionId: string,
    options?: AcpForkSessionOptions,
  ): Promise<Result<AcpSessionOpened, AppError>> {
    const engine = await this.requireEngine(options?.cwd);
    const targetCwd = options?.cwd?.trim() || this.hostGuard.getSessionCwd(sessionId);
    const result = targetCwd
      ? await sessionCwdStorage.run(targetCwd, () => engine.forkSession(sessionId, options))
      : await engine.forkSession(sessionId, options);
    if (result.ok && targetCwd) {
      this.hostGuard.rememberSessionRoots(result.value.sessionId, [targetCwd]);
    }
    return result;
  }

  async rewindSession(
    sessionId: string,
    options?: AcpRewindSessionOptions,
  ): Promise<Result<unknown, AppError>> {
    const engine = await this.requireEngine();
    return engine.rewindSession(sessionId, options);
  }

  async compactSession(
    sessionId: string,
    options?: AcpCompactSessionOptions,
  ): Promise<Result<unknown, AppError>> {
    const engine = await this.requireEngine();
    return engine.compactSession(sessionId, options);
  }

  async setSessionMode(sessionId: string, modeId: string): Promise<Result<unknown, AppError>> {
    const engine = await this.requireEngine();
    return engine.setSessionMode(sessionId, modeId);
  }

  async setSessionConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<Result<unknown, AppError>> {
    const engine = await this.requireEngine();
    return engine.setSessionConfigOption(sessionId, configId, value);
  }

  resolveModelVariant(
    rawConfigOptions: unknown,
    family: string,
    effort?: string | null,
  ): { configId: string; value: string } | null {
    return resolveModelVariantSelection(this.runtimePlugin, rawConfigOptions, family, effort);
  }

  async setSessionModelVariant(
    sessionId: string,
    rawConfigOptions: unknown,
    family: string,
    effort?: string | null,
  ): Promise<Result<unknown, AppError>> {
    const resolved = this.resolveModelVariant(rawConfigOptions, family, effort);
    if (!resolved) {
      return {
        ok: false,
        error: {
          code: "INVALID_ARGUMENT",
          message: "No model config option available on this session",
          stage: "configure",
        },
      };
    }
    return this.setSessionConfigOption(sessionId, resolved.configId, resolved.value);
  }

  computeModelVariants(rawConfigOptions: unknown): ModelVariantGroupView {
    return computeModelVariantGroups(this.runtimePlugin, rawConfigOptions);
  }

  setSessionPermissionMode(
    sessionId: string,
    mode: AcpPermissionMode,
  ): Result<void, AppError> {
    if (!this.engine?.isConnected) {
      return {
        ok: false,
        error: { code: "ACP_NOT_CONNECTED", message: "Agent is not connected", stage: "configure" },
      };
    }
    return this.engine.setSessionPermissionMode(sessionId, mode);
  }

  setSessionTrustedMcpTools(
    sessionId: string,
    rules: readonly TrustedMcpRule[],
  ): Result<void, AppError> {
    if (!this.engine?.isConnected) {
      return {
        ok: false,
        error: { code: "ACP_NOT_CONNECTED", message: "Agent is not connected", stage: "configure" },
      };
    }
    return this.engine.setSessionTrustedMcpTools(sessionId, toAcpTrustedMcpRules(rules));
  }

  async listSessions(options: AcpListSessionsOptions = {}): Promise<AcpSessionPage> {
    const engine = await this.requireEngine(options.cwd ?? undefined);
    const result = await engine.listSessions(options);
    if (!result.ok) throw this.toRuntimeError(result.error);
    return result.value;
  }

  async closeSession(sessionId: string): Promise<void> {
    this.sessionMcpReports.delete(sessionId);
    if (!this.engine?.isConnected) return;
    const result = await this.engine.closeSession(sessionId);
    this.hostGuard.forgetSession(sessionId);
    if (!result.ok && result.error.code !== "ACP_UNSUPPORTED") {
      throw this.toRuntimeError(result.error);
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    if (!this.engine?.isConnected) throw new Error("智能体未连接，无法删除外部记录。");
    const result = await this.engine.deleteSession(sessionId);
    if (!result.ok) throw this.toRuntimeError(result.error);
    this.sessionMcpReports.delete(sessionId);
    this.hostGuard.forgetSession(sessionId);
  }

  getAvailableCommands(sessionId: string): AcpAvailableCommand[] | undefined {
    return this.engine?.getAvailableCommands(sessionId);
  }

  waitForAvailableCommands(
    sessionId: string,
    timeoutMs = 150,
  ): Promise<AcpAvailableCommand[] | undefined> {
    if (!this.engine) return Promise.resolve(undefined);
    return this.engine.waitForAvailableCommands(sessionId, timeoutMs);
  }

  async refreshQuota(sessionId?: string, force = false): Promise<AcpAgentQuota | null> {
    if (this.profile.runtimeId === "claude-sdk") return this.lastQuota;
    if (!this.engine) return this.lastQuota;
    try {
      const q = await this.engine.getQuota({ sessionId, force });
      if (q) {
        this.lastQuota = { ...q, runtimeId: this.profile.id };
        this.emitStatus();
      }
      return this.lastQuota;
    } catch {
      return this.lastQuota;
    }
  }

  async authenticate(methodId: string): Promise<
    | { ok: true; terminal?: { ptyId: string; cwd: string } }
    | { ok: false; error: string }
  > {
    const engine = await this.requireEngine();
    const methods = engine.initializeResponse?.authMethods ?? [];
    const method = methods.find((entry) => entry.id === methodId);
    if (!method) {
      return { ok: false, error: `Authentication method "${methodId}" not advertised by ${this.profile.id}` };
    }
    if (method.type === "terminal") {
      const executable = whichCommand(this.profile.command) || this.profile.command;
      if (this.profile.runtimeId === "codex-native") {
        const home = resolveNativeCodexHome({ ...process.env, ...this.profile.env });
        const terminal = this.terminalAuth.start(
          executable,
          { ...(method as acp.AuthMethodTerminal), env: home ? { CODEX_HOME: home } : {} },
          ["login"],
        );
        return { ok: true, terminal };
      }
      const terminal = this.terminalAuth.start(executable, method as acp.AuthMethodTerminal);
      return { ok: true, terminal };
    }
    const result = await engine.authenticate(methodId);
    if (!result.ok) return { ok: false, error: result.error.message };
    this.emitStatus();
    return { ok: true };
  }

  startManagedTerminalAuth(
    args: string[],
    extraEnv: Record<string, string>,
    meta?: { provider: "opencode"; accountId: string },
  ): { ptyId: string; cwd: string } {
    const executable = whichCommand(this.profile.command) || this.profile.command;
    const method: acp.AuthMethodTerminal = {
      id: "managed-terminal-login",
      name: "终端登录",
      args,
      env: extraEnv,
    };
    const terminal = this.terminalAuth.start(executable, method, args);
    if (meta) {
      this.pendingTerminalAccounts.set(terminal.ptyId, meta);
    }
    return terminal;
  }

  async finishTerminalAuth(ptyId: string): Promise<AgentRuntimeStatusView> {
    const pendingMeta = this.pendingTerminalAccounts.get(ptyId);
    this.pendingTerminalAccounts.delete(ptyId);
    this.terminalAuth.finish(ptyId);
    if (pendingMeta?.provider === "opencode") {
      getManagedAccountsStore().refreshOpenCodeAccountMetadata(pendingMeta.accountId, true);
    }
    return this.reconnectAfterAccountChange("Completing terminal authentication");
  }

  cancelTerminalAuth(ptyId: string): void {
    this.pendingTerminalAccounts.delete(ptyId);
    this.terminalAuth.cancel(ptyId);
  }

  async reconnectAfterAccountChange(reason = "Account changed"): Promise<AgentRuntimeStatusView> {
    this.lastQuota = null;
    this.emitStatus();
    await this.disconnect(reason);
    const status = await this.connect();
    void this.refreshQuota(undefined, true).catch(() => {});
    return status;
  }

  async logout(): Promise<void> {
    const engine = await this.requireEngine();
    const result = await engine.logout();
    if (!result.ok) throw this.toRuntimeError(result.error);
    this.emitStatus();
  }

  async requestAgent(method: string, params?: unknown): Promise<unknown> {
    const engine = await this.requireEngine();
    const result = await engine.requestAgent(method, params);
    if (!result.ok) throw this.toRuntimeError(result.error);
    return result.value;
  }

  terminalDisplayOutput(params: acp.TerminalOutputRequest): AcpTerminalOutputSnapshot {
    return this.hostGuard.terminalDisplayOutput(params);
  }

  killTerminalByUser(sessionId: string, terminalId: string): boolean {
    return this.hostGuard.killTerminalByUser(sessionId, terminalId);
  }

  private toRuntimeError(error: AppError): Error {
    const err = new Error(error.message) as Error & {
      code?: string;
      stage?: string;
      nextAction?: string;
      rpcCode?: number;
    };
    err.code = error.code;
    err.stage = error.stage;
    err.nextAction = error.nextAction;
    err.rpcCode = error.rpcCode;
    return err;
  }
}
