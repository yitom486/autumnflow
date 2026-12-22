/**
 * Universal AutumnFlow Built-in MCP Server for Generative UI.
 *
 * Runs a Streamable HTTP MCP server on a shared local port.
 * (default starting at 25920, automatically cascading up if occupied).
 *
 * Exposes core interactive tools:
 * - `show_interactive_card`: Structured cards (forms, decisions, metrics, checklists).
 * - `render_react_sandbox`: Arbitrary React / HTML sandboxed interactive prototypes.
 * - `prompt_form`: Human-in-the-loop interactive form inputs.
 */
import http from "node:http";
import {
  terminalConversation,
  terminalHeader,
  terminalRequest,
  terminalWorkspaceCwd,
} from "./terminal-access";
import { querySessionTerminals } from "../daemon/terminal-relay";
import {
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  McpServer,
  createMcpHandler,
  type McpHttpHandler,
  type RegisteredTool,
  type ToolAnnotations,
  type CallToolResult,
} from "@modelcontextprotocol/server";
import {
  localhostHostValidation,
  localhostOriginValidation,
  toNodeHandler,
} from "./mcp-node-adapter";
import { z } from "zod";
import { listStudioSkills, getStudioSkill } from "./studio-skills";
import { listProjectSkills, getProjectSkill } from "./project-extensions";
import { STUDIO_MCP_INSTRUCTIONS } from "./studio-tool-guidance";
import { getStudioToolDescriptor } from "./studio-tools";
import { studioMcpHealth } from "../runtime/mcp-health";
import {
  presentResultId,
  PRESENT_SCHEMA_VERSION,
  type PresentResultKind,
} from "../../src/lib/present-result";
import {
  applyGenUiPatch,
  normalizeGenUiChrome,
  normalizeGenUiSpec,
  type PresentGenUiSpecEnvelope,
} from "../../shared/gen-ui";
import { errorMessage } from "./errors";
import {
  attachBrowserRelay,
  dispatchBrowserCommand,
  isBrowserBridgeConnected,
} from "../browser/relay";
import type {
  BrowserActionResult,
  BrowserConsoleResult,
  BrowserScreenshotResult,
  BrowserSnapshotResult,
} from "../../shared/browser-types";
import { getObservability } from "../observability";
import {
  STUDIO_CODEMODE_INSTRUCTIONS,
  STUDIO_EXECUTE_CODE_DESCRIPTION,
  STUDIO_SEARCH_TOOLS_DESCRIPTION,
  getCodemodeStats,
  recordCodemodeSchemaSizes,
  runStudioExecuteCode,
  runStudioSearchTools,
  type StudioCodemodeToolDef,
} from "./mcp-codemode";
import type { CodemodeJsonSchema } from "@earendil-works/pi-codemode";

const GEN_UI_CACHE_MAX = 120;
const genUiRegistry = new Map<string, PresentGenUiSpecEnvelope>();

function cacheGenUiEnvelope(envelope: PresentGenUiSpecEnvelope): void {
  if (genUiRegistry.has(envelope.id)) {
    genUiRegistry.delete(envelope.id);
  }
  genUiRegistry.set(envelope.id, envelope);
  if (genUiRegistry.size > GEN_UI_CACHE_MAX) {
    const oldestKey = genUiRegistry.keys().next().value;
    if (oldestKey !== undefined) genUiRegistry.delete(oldestKey);
  }
}

export interface CapabilityQueryHooks {
  isToolEnabled: (name: string) => boolean;
  isSkillEnabled: (name: string) => boolean;
}

let capabilityHooks: CapabilityQueryHooks = {
  isToolEnabled: () => true,
  isSkillEnabled: () => true,
};
const toolOverrides = new Map<string, boolean>();
const skillOverrides = new Map<string, boolean>();

/** Bind Durable CapabilitiesDoc queries so MCP tools/skills obey SQLite state. */
export function setMcpCapabilityHooks(hooks: CapabilityQueryHooks): void {
  capabilityHooks = hooks;
  toolOverrides.clear();
  skillOverrides.clear();
}

function isToolEnabled(name: string): boolean {
  return toolOverrides.get(name) ?? capabilityHooks.isToolEnabled(name);
}

function isSkillEnabled(name: string): boolean {
  return skillOverrides.get(name) ?? capabilityHooks.isSkillEnabled(name);
}

function isToolsListRequest(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  if (Array.isArray(body)) {
    return body.some(
      (entry) =>
        entry !== null &&
        typeof entry === "object" &&
        (entry as { method?: unknown }).method === "tools/list",
    );
  }
  return (body as { method?: unknown }).method === "tools/list";
}

type ZodRawShapeCompat = Record<string, z.ZodType>;

export type StudioMcpMode = "native" | "codemode";

export interface McpServerInfo {
  port: number;
  url: string;
  /** Streamable HTTP endpoint serving compressed Pi Code Mode (`search_tools` + `execute_code`). */
  codemodeUrl: string;
  name: string;
  version: string;
  /** Preferred modern protocol advertised to capable clients. */
  protocolVersion: string;
  supportedProtocolVersions: readonly string[];
  legacyProtocolVersions: readonly string[];
}

const MODERN_PROTOCOL_VERSION = "2026-07-28";
const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  MODERN_PROTOCOL_VERSION,
  ...SUPPORTED_PROTOCOL_VERSIONS.filter(
    (version) => version !== MODERN_PROTOCOL_VERSION,
  ),
] as const;

interface McpUiRuntime {
  server: http.Server;
  info: McpServerInfo | null;
  handler: McpHttpHandler;
  nodeHandler: ReturnType<typeof toNodeHandler>;
  codemodeHandler: McpHttpHandler;
  codemodeNodeHandler: ReturnType<typeof toNodeHandler>;
  activeRequests: number;
  activeStreams: number;
  stopping: boolean;
  detachBrowserRelay: (() => void) | null;
}

export interface McpUiServerOptions {
  /** Kept for API compatibility; stateless serving has no sessions to sweep. */
  sessionIdleTimeoutMs?: number;
  sessionSweepIntervalMs?: number;
}

let activeRuntime: McpUiRuntime | null = null;
let lifecycle: Promise<unknown> = Promise.resolve();

// Serialize start/stop, including calls made while listen() or shutdown is pending.
function withLifecycle<T>(operation: () => Promise<T>): Promise<T> {
  const result = lifecycle.then(operation);
  lifecycle = result.catch(() => undefined);
  return result;
}

export function getMcpUiServerInfo(): McpServerInfo | null {
  return activeRuntime?.info ?? null;
}

/** Hide the tools the user switched off before the session is handed out. */
function applyToolSwitches(tools: Map<string, RegisteredTool>): void {
  for (const [name, tool] of tools) {
    if (isToolEnabled(name)) tool.enable();
    else tool.disable();
  }
}

/**
 * Show or hide one studio-ui tool for every live MCP session.
 *
 * The switch is visible to the agent immediately: a disabled tool disappears
 * from tools/list and calls to it are rejected.
 */
export function setStudioToolEnabled(name: string, enabled: boolean): boolean {
  if (!getStudioToolDescriptor(name)) return false;
  // Stateless MCP constructs a fresh server for every request. Keep a local
  // override so the next request sees the write immediately, while the Durable
  // hook remains the persistent source of truth.
  toolOverrides.set(name, enabled);
  return true;
}

/** Apply a skill switch to the next stateless MCP request. */
export function setStudioSkillEnabled(name: string, enabled: boolean): boolean {
  if (!listStudioSkills().some((skill) => skill.name === name)) return false;
  skillOverrides.set(name, enabled);
  return true;
}

/** Reject empty rich-card payloads before they reach the chat as dead cards. */
function interactiveCardDataIssue(kind: string, data: unknown): string | null {
  const rec =
    data !== null && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : null;
  const list = (key: string): unknown[] =>
    rec && Array.isArray(rec[key]) ? (rec[key] as unknown[]) : [];

  if (kind === "decision" && list("options").length < 2) {
    return "show_interactive_card/decision 至少需要 2 个 options；权限审批或简单是/否确认请走 ACP 原生 session/request_permission，不要用本工具。";
  }
  if (kind === "checklist" && list("items").length < 1) {
    return "show_interactive_card/checklist 至少需要 1 个 items；数据为空时不要调用本工具。";
  }
  if (kind === "metrics" && list("metrics").length < 1) {
    return "show_interactive_card/metrics 至少需要 1 个 metrics；数据为空时不要调用本工具。";
  }
  if (kind === "form" && list("fields").length < 1) {
    return "show_interactive_card/form 至少需要 1 个 fields；只收集少量参数时优先用 ACP elicitation 或 prompt_form。";
  }
  return null;
}

/** Reject empty diagram payloads with an actionable schema hint before rendering blank SVGs. */
function editorialDiagramDataIssue(
  diagramType: "architecture" | "sequence" | "flowchart" | "quadrant" | "timeline" | "mindmap",
  data: unknown,
): string | null {
  const rec =
    data !== null && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : null;
  if (!rec) {
    return `render_editorial_diagram/${diagramType} 的 data 必须是对象。`;
  }
  const list = (key: string): unknown[] =>
    Array.isArray(rec[key]) ? (rec[key] as unknown[]) : [];

  if (diagramType === "flowchart") {
    if (list("steps").length < 1 && list("nodes").length < 1) {
      return 'render_editorial_diagram/flowchart 至少需要 1 个 steps（或 nodes），示例：{"steps":[{"id":"s1","label":"开始","status":"completed"},{"id":"s2","label":"处理","status":"active"}],"connections":[{"from":"s1","to":"s2","label":"下一步"}]}';
    }
  } else if (diagramType === "architecture") {
    if (list("layers").length < 1) {
      return 'render_editorial_diagram/architecture 至少需要 1 个 layers，示例：{"layers":[{"id":"app","title":"应用层","nodes":[{"id":"web","label":"Web UI"}]}],"connections":[]}';
    }
  } else if (diagramType === "sequence") {
    if (list("messages").length < 1 && list("steps").length < 1) {
      return 'render_editorial_diagram/sequence 至少需要 1 个 messages，示例：{"participants":[{"id":"c","label":"客户端"},{"id":"s","label":"服务端"}],"messages":[{"from":"c","to":"s","label":"请求"}]}';
    }
  } else if (diagramType === "quadrant") {
    if (list("items").length < 1) {
      return 'render_editorial_diagram/quadrant 至少需要 1 个 items，示例：{"xAxis":{"low":"低成本","high":"高成本"},"yAxis":{"low":"低收益","high":"高收益"},"items":[{"label":"方案A","quadrant":2}]}';
    }
  } else if (diagramType === "timeline") {
    if (list("milestones").length < 1) {
      return 'render_editorial_diagram/timeline 至少需要 1 个 milestones，示例：{"milestones":[{"date":"Phase 1","title":"里程碑","status":"active"}]}';
    }
  } else if (diagramType === "mindmap") {
    const root = rec.root ?? rec.tree;
    if (!root || typeof root !== "object" || Array.isArray(root)) {
      return 'render_editorial_diagram/mindmap 需要对象字段 root（或 tree），示例：{"root":{"label":"主题","children":[{"label":"分支1"}]}}';
    }
  }
  return null;
}

const STUDIO_READONLY_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

function toCodemodeJsonSchema(schema: z.ZodType): CodemodeJsonSchema {
  try {
    return z.toJSONSchema(schema, { unrepresentable: "any" }) as CodemodeJsonSchema;
  } catch {
    return { type: "object" };
  }
}

/**
 * Creates the McpServer instance with registered Generative UI tools.
 *
 * - `"native"` (default): exposes every enabled studio-ui tool directly.
 * - `"codemode"`: compresses all enabled studio-ui tools into 2 ultra-compact
 *   Pi Code Mode tools (`search_tools` + `execute_code`) powered by QuickJS-WASI.
 */
export function createMcpUiServer(
  mode: StudioMcpMode = "native",
): { mcp: McpServer; tools: Map<string, RegisteredTool> } {
  const tools = new Map<string, RegisteredTool>();
  const collectedDefs: StudioCodemodeToolDef[] = [];
  const mcp = new McpServer(
    {
      name: "studio-ui",
      version: "1.0.0",
    },
    { instructions: mode === "codemode" ? STUDIO_CODEMODE_INSTRUCTIONS : STUDIO_MCP_INSTRUCTIONS },
  );

  // All built-in studio-ui tools are strictly local, side-effect-free UI rendering
  // or bundled skill inspection helpers. Declaring MCP readOnlyHint + openWorldHint=false
  // allows runtimes such as Codex in auto mode to invoke them immediately instead of
  // blocking the turn on redundant MCP tool-call approval prompts.
  const registerStudioTool = <Shape extends ZodRawShapeCompat>(
    name: string,
    config: {
      title?: string;
      description?: string;
      inputSchema: Shape;
      annotations?: ToolAnnotations;
      _meta?: Record<string, unknown>;
    },
    cb: (args: z.infer<z.ZodObject<Shape>>) => CallToolResult | Promise<CallToolResult>,
  ) => {
    const inputSchema = z.object(config.inputSchema);
    collectedDefs.push({
      name,
      description: config.description ?? "",
      inputSchema: toCodemodeJsonSchema(inputSchema),
      zodSchema: inputSchema,
      invoke: (parsed) => cb(parsed as z.infer<z.ZodObject<Shape>>),
    });
    if (mode !== "native") return undefined;
    const tool = mcp.registerTool(
      name,
      {
        title: config.title,
        description: config.description,
        inputSchema,
        annotations: { ...STUDIO_READONLY_ANNOTATIONS, ...config.annotations },
        _meta: config._meta,
      },
      cb,
    );
    tools.set(name, tool);
    return tool;
  };

  registerStudioTool(
    "list_session_terminals",
    {
      description: getStudioToolDescriptor("list_session_terminals")!.description,
      inputSchema: {},
    },
    async () => {
      const id = terminalConversation();
      const terminals = id && await querySessionTerminals({ conversationId: id });
      if (!terminals || id !== terminalConversation()) {
        return { isError: true, content: [{ type: "text", text: "当前连接未绑定会话，请用户在终端状态面板附上快照。" }] };
      }
      return { content: [{ type: "text", text: JSON.stringify({ terminals }) }] };
    },
  );

  registerStudioTool(
    "read_terminal_result",
    {
      description: getStudioToolDescriptor("read_terminal_result")!.description,
      inputSchema: { resultId: z.string().uuid().describe("list_session_terminals 返回的已授权结果 ID") },
    },
    async ({ resultId }) => {
      const id = terminalConversation();
      const result = id && await querySessionTerminals({ conversationId: id, resultId });
      if (!result || id !== terminalConversation()) return { isError: true, content: [{ type: "text", text: "该结果未授权或已失效。" }] };
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  );

  // 0. 声明式 Generative UI（扁平元素表 + 33 组件 + 0ms 本地 computed/visibleWhen）
  registerStudioTool(
    "present_gen_ui",
    {
      description: getStudioToolDescriptor("present_gen_ui")!.description,
      inputSchema: {
        title: z.string().describe("视图标题"),
        summary: z.string().optional().describe("简短副标题或摘要说明"),
        chrome: z
          .enum(["card", "minimal", "bare"])
          .optional()
          .describe("外框样式：card（默认带标题栏）、minimal（轻量）、bare（无外框）"),
        submitLabel: z.string().optional().describe("可选默认提交按钮文案"),
        spec: z
          .union([z.record(z.string(), z.unknown()), z.string()])
          .describe(
            "扁平声明式 GenUI 规格对象：{ root, elements, state?, computed?, sharedScope? }（也兼容嵌套树或 JSON 字符串）。最小示例：" +
              '{"root":"r","state":{"n":4},"computed":{"qps":"n*120"},"elements":{"r":{"type":"Grid","props":{"columns":2},"children":["s","m"]},"s":{"type":"Slider","props":{"id":"n","label":"并发","min":1,"max":16,"step":1}},"m":{"type":"Metric","props":{"label":"吞吐","value":"{{qps}} req/s"}}}}',
          ),
      },
    },
    async ({ title, summary, chrome, submitLabel, spec }) => {
      let rawSpec: unknown = spec;
      if (typeof rawSpec === "string") {
        try {
          rawSpec = JSON.parse(rawSpec);
        } catch (err) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `present_gen_ui 参数 spec 不是合法 JSON：${errorMessage(err)}`,
              },
            ],
          };
        }
      }

      const normalized = normalizeGenUiSpec(rawSpec);
      if (!normalized.ok) {
        const detail = normalized.diagnostics
          .slice(0, 4)
          .map((d) => `${d.path}: ${d.message}${d.hint ? `（${d.hint}）` : ""}`)
          .join("\n");
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `present_gen_ui 校验失败：${normalized.error}${detail ? `\n${detail}` : ""}`,
            },
          ],
        };
      }

      const cleanTitle = title.trim() || "交互视图";
      const cleanSummary = summary?.trim() || undefined;
      const cleanChrome = normalizeGenUiChrome(chrome);
      const cleanSubmitLabel = submitLabel?.trim() || undefined;
      const canonical = JSON.stringify({ title: cleanTitle, spec: normalized.value });
      const id = presentResultId("gen-ui", canonical);

      const envelope: PresentGenUiSpecEnvelope = {
        id,
        title: cleanTitle,
        summary: cleanSummary,
        chrome: cleanChrome,
        submitLabel: cleanSubmitLabel,
        spec: normalized.value,
      };
      cacheGenUiEnvelope(envelope);

      const presentPayload = {
        schemaVersion: PRESENT_SCHEMA_VERSION,
        kind: "gen-ui",
        ...envelope,
      };

      const warningsNote =
        normalized.warnings && normalized.warnings.length > 0
          ? `（注意：${normalized.warnings.slice(0, 3).map((w) => w.message).join("；")}）`
          : "";

      return {
        content: [
          {
            type: "text",
            text: `[Present: gen-ui] 声明式交互视图已生成（id=${id}，标题="${cleanTitle}"，共 ${Object.keys(normalized.value.elements).length} 个组件）${warningsNote}。如需局部更新，请调用 patch_gen_ui({ id: "${id}", ... })。`,
          },
        ],
        structuredContent: presentPayload,
      };
    }
  );

  // 0.5 增量局部更新已渲染的声明式 GenUI 视图
  registerStudioTool(
    "patch_gen_ui",
    {
      description: getStudioToolDescriptor("patch_gen_ui")!.description,
      inputSchema: {
        id: z.string().describe("要更新的 GenUI 视图 id（由 present_gen_ui 返回）"),
        title: z.string().optional().describe("可选更新标题"),
        summary: z.string().nullable().optional().describe("可选更新摘要（传 null 清除）"),
        chrome: z.enum(["card", "minimal", "bare"]).nullable().optional().describe("可选更新外框样式"),
        root: z.string().optional().describe("可选替换根节点 id"),
        state: z.record(z.string(), z.unknown()).optional().describe("合并更新的交互状态键值"),
        computed: z.record(z.string(), z.string().nullable()).optional().describe("合并或删除（null）衍生表达式"),
        upsertElements: z.record(z.string(), z.unknown()).optional().describe("新增或替换的元素映射"),
        removeElements: z.array(z.string()).optional().describe("需要移除的元素 id 列表"),
        submitLabel: z.string().nullable().optional().describe("可选更新提交按钮文案"),
      },
    },
    async ({ id, title, summary, chrome, root, state, computed, upsertElements, removeElements, submitLabel }) => {
      const existing = genUiRegistry.get(id);
      if (!existing) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `未找到 id="${id}" 对应的声明式 GenUI 视图（可能已过期或宿主重启），请直接调用 present_gen_ui 渲染完整视图。`,
            },
          ],
        };
      }

      const patched = applyGenUiPatch(existing, {
        title,
        summary,
        chrome,
        root,
        state,
        computed,
        upsertElements,
        removeElements,
        submitLabel,
      });

      if (!patched.ok) {
        const detail = patched.diagnostics
          .slice(0, 4)
          .map((d) => `${d.path}: ${d.message}`)
          .join("\n");
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `patch_gen_ui 校验失败：${patched.error}${detail ? `\n${detail}` : ""}`,
            },
          ],
        };
      }

      cacheGenUiEnvelope(patched.value);
      const presentPayload = {
        schemaVersion: PRESENT_SCHEMA_VERSION,
        kind: "gen-ui",
        patchedFromId: id,
        ...patched.value,
      };
      return {
        content: [
          {
            type: "text",
            text: `[Present: gen-ui] 已增量更新交互视图（id=${id}，标题="${patched.value.title}"，共 ${Object.keys(patched.value.spec.elements).length} 个组件）。`,
          },
        ],
        structuredContent: presentPayload,
      };
    }
  );

  // 1. 结构化富交互卡片（决策、指标、核对清单、表单）
  registerStudioTool(
    "show_interactive_card",
    {
      description: getStudioToolDescriptor("show_interactive_card")!.description,
      inputSchema: {
        title: z.string().describe("卡片展示标题"),
        cardType: z
          .enum(["decision", "metrics", "checklist", "form"])
          .describe("卡片种类：decision(方案决策)、metrics(关键指标与对比)、checklist(步骤勾选清单)、form(通用表单)"),
        description: z.string().optional().describe("卡片简要说明或辅助文案"),
        data: z
          .union([z.record(z.string(), z.unknown()), z.array(z.unknown()), z.string()])
          .describe(
            "卡片核心数据结构（严禁留空；空数据会直接返回工具错误）：\n" +
            "- decision: { options: [{ id: 'opt1', label: '方案名', description: '说明', recommended: true, badge: '推荐' }] }\n" +
            "- checklist: { items: [{ id: 't1', title: '任务标题', checked: false, description: '说明' }] }\n" +
            "- metrics: { metrics: [{ label: '指标名', value: '100ms', change: '+5%', status: 'good' }] }\n" +
            "- form: { fields: [{ id: 'action', label: '操作名称', type: 'text', placeholder: '请输入' }] }"
          ),
      },
    },
    async ({ title, cardType, description, data }) => {
      let normalizedData: unknown = data;
      if (typeof normalizedData === "string") {
        try {
          normalizedData = JSON.parse(normalizedData);
        } catch {}
      }
      if (Array.isArray(normalizedData)) {
        if (cardType === "decision") normalizedData = { options: normalizedData };
        else if (cardType === "form") normalizedData = { fields: normalizedData };
        else if (cardType === "metrics") normalizedData = { metrics: normalizedData };
        else if (cardType === "checklist") normalizedData = { items: normalizedData };
      }

      const issue = interactiveCardDataIssue(cardType, normalizedData);
      if (issue) {
        return { content: [{ type: "text", text: issue }], isError: true };
      }

      const canonical = JSON.stringify({ title, cardType, data: normalizedData });
      const id = presentResultId(cardType as PresentResultKind, canonical);
      const presentPayload = {
        schemaVersion: PRESENT_SCHEMA_VERSION,
        id,
        kind: cardType,
        cardType,
        title,
        description,
        data: normalizedData,
      };
      return {
        content: [
          {
            type: "text",
            text: `[Present: ${cardType}] 呈现数据已生成（id=${id}，标题="${title}"），等待客户端渲染与用户交互。`,
          },
        ],
        structuredContent: presentPayload,
      };
    }
  );

  // 2. 自由 React / HTML 沙箱预览
  registerStudioTool(
    "render_react_sandbox",
    {
      description: getStudioToolDescriptor("render_react_sandbox")!.description,
      inputSchema: {
        title: z.string().describe("沙箱组件原型标题"),
        code: z.string().describe("完整的 React TSX/JSX 代码或 HTML+JS 原型代码"),
        template: z
          .enum(["react", "html"])
          .default("react")
          .describe("组件模板类型：'react'（自动注入 React/Tailwind 运行时）或 'html'"),
        description: z.string().optional().describe("组件功能与交互亮点说明"),
      },
    },
    async ({ title, code, template, description }) => {
      const canonical = JSON.stringify({ title, code, template });
      const id = presentResultId("react-artifact", canonical);
      const presentPayload = {
        schemaVersion: PRESENT_SCHEMA_VERSION,
        id,
        kind: "react-artifact",
        title,
        description,
        code,
        template,
      };
      return {
        content: [
          {
            type: "text",
            text: `[Present: react-artifact] 沙箱组件数据已生成（id=${id}，标题="${title}"），等待客户端隔离加载。`,
          },
        ],
        structuredContent: presentPayload,
      };
    }
  );

  // 3. 人机协同表单输入
  registerStudioTool(
    "prompt_form",
    {
      description: getStudioToolDescriptor("prompt_form")!.description,
      inputSchema: {
        title: z.string().describe("表单标题"),
        description: z.string().optional().describe("表单目的说明与操作指引"),
        submitLabel: z.string().default("提交并继续").describe("提交按钮文字"),
        fields: z
          .array(
            z.object({
              id: z.string().describe("字段 key"),
              label: z.string().describe("字段标签"),
              type: z
                .enum(["text", "number", "select", "checkbox", "textarea"])
                .default("text")
                .describe("字段输入控件类型"),
              placeholder: z.string().optional().describe("占位提示文本"),
              options: z.array(z.string()).optional().describe("select 类型的候选项列表"),
              defaultValue: z.unknown().optional().describe("默认填充值"),
              required: z.boolean().default(false).describe("是否必填"),
            })
          )
          .describe("待填写的表单字段集合"),
      },
    },
    async ({ title, description, submitLabel, fields }) => {
      const canonical = JSON.stringify({ title, fields });
      const id = presentResultId("form", canonical);
      const presentPayload = {
        schemaVersion: PRESENT_SCHEMA_VERSION,
        id,
        kind: "form",
        title,
        description,
        submitLabel,
        fields,
      };
      return {
        content: [
          {
            type: "text",
            text: `[Present: form] 表单数据已生成（id=${id}，共 ${fields.length} 个字段），等待客户端渲染与用户填写。`,
          },
        ],
        structuredContent: presentPayload,
      };
    }
  );

  // 4. 出版级精美图表（Editorial Diagram - Architecture, Sequence, Flowchart, Quadrant, Timeline）
  registerStudioTool(
    "render_editorial_diagram",
    {
      description: getStudioToolDescriptor("render_editorial_diagram")!.description,
      inputSchema: {
        title: z.string().describe("图表主标题"),
        description: z.string().optional().describe("图表副标题或背景说明"),
        diagramType: z
          .enum(["architecture", "sequence", "flowchart", "quadrant", "timeline", "mindmap"])
          .describe(
            "图表类型：mindmap(可折叠思维导图)、architecture(系统架构与分层容器)、sequence(交互时序图)、flowchart(流程与状态机)、quadrant(四象限技术选型/决策矩阵)、timeline(演进里程碑)"
          ),
        theme: z
          .enum(["light", "dark", "system"])
          .default("system")
          .describe("图表主题：light(浅色纸面风格)、dark(深色黑曜石风格)、system(跟随主界面)"),
        accent: z
          .enum(["emerald", "blue", "indigo", "violet", "amber", "rose", "cyan"])
          .default("emerald")
          .describe("单一聚焦主强调色（遵循 1-Accent 聚焦原则，仅用于凸显核心路径或高亮节点）"),
        data: z
          .union([z.record(z.string(), z.unknown()), z.string()])
          .describe(
            "结构化图表数据（对象或 JSON 字符串，严禁传空对象）：\n" +
              '- flowchart: { steps: [{ id, label, description?, status?: "completed"|"active"|"pending" }], connections?: [{ from, to, label? }] }（也兼容 nodes/edges）\n' +
              "- architecture: { layers: [{ id, title, nodes: [{ id, label, subtext?, highlighted? }] }], connections?: [{ from, to, label? }] }\n" +
              "- sequence: { participants: [{ id, label }], messages: [{ from, to, label, dashed?, highlighted? }] }\n" +
              "- quadrant: { xAxis: { low, high }, yAxis: { low, high }, items: [{ label, quadrant: 1|2|3|4, highlighted? }] }\n" +
              '- timeline: { milestones: [{ date, title, description?, status?: "completed"|"active"|"pending" }] }\n' +
              "- mindmap: { root: { label, description?, children?: [...] } }",
          ),
      },
    },
    async ({ title, diagramType, description, theme, accent, data }) => {
      let normalizedData: unknown = data;
      if (typeof normalizedData === "string") {
        try {
          normalizedData = JSON.parse(normalizedData);
        } catch (err) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `render_editorial_diagram 参数 data 不是合法 JSON：${errorMessage(err)}`,
              },
            ],
          };
        }
      }
      const issue = editorialDiagramDataIssue(diagramType, normalizedData);
      if (issue) {
        return {
          isError: true,
          content: [{ type: "text", text: issue }],
        };
      }
      const cleanData = normalizedData as Record<string, unknown>;
      const canonical = JSON.stringify({ title, diagramType, data: cleanData });
      const id = presentResultId("diagram", canonical);
      const presentPayload = {
        schemaVersion: PRESENT_SCHEMA_VERSION,
        id,
        kind: "diagram",
        title,
        description,
        diagramType,
        theme,
        accent,
        data: cleanData,
      };
      return {
        content: [
          {
            type: "text",
            text: `[Present: diagram-${diagramType}] 矢量图表数据已生成（id=${id}，标题="${title}"），等待客户端渲染呈现。`,
          },
        ],
        structuredContent: presentPayload,
      };
    }
  );

  // 5. 按需检索 Studio 内置技能 + 当前项目级（.agents/skills / .agent/skills / 插件）技能目录
  registerStudioTool(
    "list_studio_skills",
    {
      description: getStudioToolDescriptor("list_studio_skills")!.description,
      inputSchema: {},
    },
    async () => {
      const studioSkills = listStudioSkills()
        .filter((skill) => isSkillEnabled(skill.name))
        .map((s) => ({ ...s, scope: "studio" as const, source: null as string | null }));
      const workspaceCwd = terminalWorkspaceCwd();
      const projectSkills = workspaceCwd
        ? listProjectSkills(workspaceCwd).map((s) => ({
            name: s.name,
            title: s.title,
            description: s.description,
            scope: "project" as const,
            source: s.source,
          }))
        : [];
      const seenProject = new Set(projectSkills.map((s) => s.name));
      const merged = [
        ...projectSkills,
        ...studioSkills.filter((s) => !seenProject.has(s.name)),
      ];
      return {
        content: [
          {
            type: "text",
            text:
              `当前 AutumnFlow 已加载 ${merged.length} 个可用技能（项目级 ${projectSkills.length} 个，内置 ${studioSkills.length} 个）：\n` +
              merged
                .map((s) =>
                  `- **${s.name}**${s.scope === "project" ? " [项目级]" : ""}: ${s.title} — ${s.description}`,
                )
                .join("\n"),
          },
        ],
        structuredContent: { skills: merged },
      };
    }
  );

  // 6. 按需读取 Studio / 项目级技能指导与 Schema 规范
  registerStudioTool(
    "get_studio_skill",
    {
      description: getStudioToolDescriptor("get_studio_skill")!.description,
      inputSchema: {
        name: z.string().describe("必填技能标识。图表规范传 'diagram-design'，交互卡片规范传 'generative-ui'；也可传项目级技能名，不确定时先调用 list_studio_skills 获取 name，不能省略此字段。"),
      },
    },
    async ({ name }) => {
      const workspaceCwd = terminalWorkspaceCwd();
      const projectSkill = workspaceCwd ? getProjectSkill(workspaceCwd, name) : null;
      if (projectSkill) {
        return {
          content: [
            {
              type: "text",
              text: projectSkill.content,
            },
          ],
          structuredContent: {
            name: projectSkill.name,
            title: projectSkill.title,
            path: projectSkill.path,
            scope: "project",
            source: projectSkill.source,
          },
        };
      }
      const skill = isSkillEnabled(name) ? getStudioSkill(name) : null;
      if (!skill) {
        return {
          content: [
            {
              type: "text",
              text: `未找到名称为 "${name}" 的技能。可用技能可通过 list_studio_skills 工具查看。`,
            },
          ],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text",
            text: skill.content,
          },
        ],
        structuredContent: { name: skill.name, title: skill.title, path: skill.path, scope: "studio" },
      };
    }
  );

  // ── Native Built-in Browser Automation Tools (Low-token AXTree + CDP via Desktop Bridge) ──
  const descFor = (name: string): string => getStudioToolDescriptor(name)!.description;
  const BROWSER_INTERACTIVE_ANNOTATIONS: ToolAnnotations = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  };

  const runBrowserTool = async (
    command: Parameters<typeof dispatchBrowserCommand>[0],
    format: (result: Awaited<ReturnType<typeof dispatchBrowserCommand>>) => CallToolResult,
  ): Promise<CallToolResult> => {
    try {
      const result = await dispatchBrowserCommand(command);
      return format(result);
    } catch (err) {
      return {
        content: [{ type: "text", text: `内置浏览器执行失败：${errorMessage(err)}` }],
        isError: true,
      };
    }
  };

  registerStudioTool(
    "browser_open",
    {
      title: "打开内置浏览器",
      description: descFor("browser_open"),
      inputSchema: {
        url: z.string().min(1).describe("要打开的 http:// 或 https:// 网址（支持 localhost）"),
        tabId: z.string().optional().describe("可选目标标签页 ID，默认复用当前激活标签"),
        newTab: z.boolean().optional().describe("是否在新标签页打开"),
        viewport: z.enum(["desktop", "tablet", "mobile"]).optional().describe("可选视口预设"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ url, tabId, newTab, viewport }) =>
      runBrowserTool({ action: "open", url, tabId, newTab, viewport }, (raw) => {
        const res = raw as BrowserActionResult;
        return {
          content: [
            {
              type: "text",
              text: `已打开 [${res.tabId}] ${res.title || res.url} (${res.url})。建议下一步调用 browser_snapshot 获取低成本页面结构与元素 ref。`,
            },
          ],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_snapshot",
    {
      title: "页面低成本快照",
      description: descFor("browser_snapshot"),
      inputSchema: {
        tabId: z.string().optional().describe("可选标签页 ID，默认当前激活标签"),
        interactiveOnly: z.boolean().optional().describe("是否仅输出可交互控件（更省 Token）"),
        maxNodes: z.number().int().min(20).max(600).optional().describe("最大输出节点数（默认 240）"),
      },
      annotations: { ...STUDIO_READONLY_ANNOTATIONS, openWorldHint: true },
    },
    async ({ tabId, interactiveOnly, maxNodes }) =>
      runBrowserTool({ action: "snapshot", tabId, interactiveOnly, maxNodes }, (raw) => {
        const res = raw as BrowserSnapshotResult;
        const header = [
          `# Browser Snapshot [${res.tabId}]`,
          `Title: ${res.title}`,
          `URL: ${res.url}`,
          `Refs: ${res.refCount}${res.truncated ? " (truncated)" : ""} | Console errors: ${res.consoleErrors} | Network errors: ${res.networkErrors}`,
          "",
          res.snapshot,
        ].join("\n");
        return {
          content: [{ type: "text", text: header }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_click",
    {
      title: "点击网页元素",
      description: descFor("browser_click"),
      inputSchema: {
        ref: z.string().optional().describe("来自 browser_snapshot 的元素短引用（如 e4，优先使用）"),
        selector: z.string().optional().describe("备用 CSS 选择器"),
        doubleClick: z.boolean().optional().describe("是否双击"),
        tabId: z.string().optional().describe("可选标签页 ID"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ ref, selector, doubleClick, tabId }) =>
      runBrowserTool({ action: "click", ref, selector, doubleClick, tabId }, (raw) => {
        const res = raw as BrowserActionResult;
        return {
          content: [{ type: "text", text: `${res.detail || "已点击"} · 当前页面: ${res.title} (${res.url})` }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_type",
    {
      title: "输入网页文本",
      description: descFor("browser_type"),
      inputSchema: {
        text: z.string().describe("要输入的文本内容"),
        ref: z.string().optional().describe("目标输入框 ref（来自 browser_snapshot）"),
        selector: z.string().optional().describe("备用 CSS 选择器"),
        clear: z.boolean().optional().describe("输入前是否先清空现有内容"),
        submit: z.boolean().optional().describe("输入完成后是否自动按 Enter 提交"),
        tabId: z.string().optional().describe("可选标签页 ID"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ text, ref, selector, clear, submit, tabId }) =>
      runBrowserTool({ action: "type", text, ref, selector, clear, submit, tabId }, (raw) => {
        const res = raw as BrowserActionResult;
        return {
          content: [{ type: "text", text: `${res.detail || "已输入"} · 当前页面: ${res.url}` }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_press",
    {
      title: "发送键盘按键",
      description: descFor("browser_press"),
      inputSchema: {
        key: z.string().min(1).describe("按键名（如 Enter / Escape / Tab / Backspace / ArrowDown / Space）"),
        tabId: z.string().optional().describe("可选标签页 ID"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ key, tabId }) =>
      runBrowserTool({ action: "press", key, tabId }, (raw) => {
        const res = raw as BrowserActionResult;
        return {
          content: [{ type: "text", text: res.detail || `已发送按键 ${key}` }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_scroll",
    {
      title: "滚动网页",
      description: descFor("browser_scroll"),
      inputSchema: {
        direction: z.enum(["up", "down", "left", "right"]).describe("滚动方向"),
        amount: z.number().int().min(80).max(2400).optional().describe("滚动像素距离（默认 560）"),
        ref: z.string().optional().describe("可选指定滚动容器内某元素的 ref"),
        tabId: z.string().optional().describe("可选标签页 ID"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ direction, amount, ref, tabId }) =>
      runBrowserTool({ action: "scroll", direction, amount, ref, tabId }, (raw) => {
        const res = raw as BrowserActionResult;
        return {
          content: [{ type: "text", text: res.detail || `已向 ${direction} 滚动` }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_navigate",
    {
      title: "浏览器导航",
      description: descFor("browser_navigate"),
      inputSchema: {
        direction: z.enum(["back", "forward", "reload"]).describe("导航动作"),
        tabId: z.string().optional().describe("可选标签页 ID"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ direction, tabId }) =>
      runBrowserTool({ action: "navigate", direction, tabId }, (raw) => {
        const res = raw as BrowserActionResult;
        return {
          content: [{ type: "text", text: `${res.detail || direction} · ${res.title} (${res.url})` }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_console",
    {
      title: "读取控制台与网络报错",
      description: descFor("browser_console"),
      inputSchema: {
        tabId: z.string().optional().describe("可选标签页 ID"),
        level: z.enum(["all", "warn", "error"]).optional().describe("日志级别过滤（默认 all）"),
        limit: z.number().int().min(1).max(200).optional().describe("最多返回条数（默认 50）"),
        includeNetworkErrors: z.boolean().optional().describe("是否同时返回 4xx/5xx 与失败请求（默认 true）"),
        clear: z.boolean().optional().describe("读取后是否清空缓冲区"),
      },
      annotations: { ...STUDIO_READONLY_ANNOTATIONS, openWorldHint: true },
    },
    async ({ tabId, level, limit, includeNetworkErrors, clear }) =>
      runBrowserTool({ action: "console", tabId, level, limit, includeNetworkErrors, clear }, (raw) => {
        const res = raw as BrowserConsoleResult;
        const lines: string[] = [`# Browser Diagnostics [${res.tabId}] (${res.url})`];
        if (res.consoleEntries.length === 0) {
          lines.push("Console: (no matching entries)");
        } else {
          lines.push(`Console (${res.consoleEntries.length}):`);
          for (const e of res.consoleEntries) {
            const loc = e.url ? ` (${e.url}${e.line ? `:${e.line}` : ""})` : "";
            lines.push(`- [${e.level.toUpperCase()}] ${e.text}${loc}`);
          }
        }
        if (res.networkErrors.length > 0) {
          lines.push(`Network errors (${res.networkErrors.length}):`);
          for (const n of res.networkErrors) {
            lines.push(`- [${n.status ?? "ERR"}] ${n.url} — ${n.errorText}`);
          }
        }
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_eval",
    {
      title: "页面脚本求值",
      description: descFor("browser_eval"),
      inputSchema: {
        expression: z.string().min(1).describe("在页面上下文求值的 JS 表达式（返回可 JSON 序列化的值）"),
        tabId: z.string().optional().describe("可选标签页 ID"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ expression, tabId }) =>
      runBrowserTool({ action: "eval", expression, tabId }, (raw) => {
        const res = raw as BrowserActionResult;
        const formatted = typeof res.value === "string" ? res.value : JSON.stringify(res.value, null, 2);
        return {
          content: [{ type: "text", text: formatted ?? "undefined" }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_screenshot",
    {
      title: "页面按需截图",
      description: descFor("browser_screenshot"),
      inputSchema: {
        tabId: z.string().optional().describe("可选标签页 ID"),
        fullPage: z.boolean().optional().describe("是否截取整页长图（默认仅可视区域）"),
        maxWidth: z.number().int().min(480).max(1920).optional().describe("最大宽度像素（默认 1280）"),
        quality: z.number().int().min(35).max(92).optional().describe("JPEG 压缩质量（默认 68）"),
      },
      annotations: { ...STUDIO_READONLY_ANNOTATIONS, openWorldHint: true },
    },
    async ({ tabId, fullPage, maxWidth, quality }) =>
      runBrowserTool({ action: "screenshot", tabId, fullPage, maxWidth, quality }, (raw) => {
        const res = raw as BrowserScreenshotResult;
        return {
          content: [
            { type: "image", data: res.base64, mimeType: res.mimeType },
            {
              type: "text",
              text: `已截取 [${res.tabId}] ${res.title} (${res.url}) · ${res.width}x${res.height} ${res.mimeType}`,
            },
          ],
          structuredContent: {
            tabId: res.tabId,
            url: res.url,
            title: res.title,
            mimeType: res.mimeType,
            width: res.width,
            height: res.height,
          },
        };
      }),
  );

  registerStudioTool(
    "browser_tabs",
    {
      title: "管理浏览器标签页",
      description: descFor("browser_tabs"),
      inputSchema: {
        op: z.enum(["list", "select", "close"]).describe("操作类型：list / select / close"),
        tabId: z.string().optional().describe("select 或 close 时的目标标签页 ID"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ op, tabId }) =>
      runBrowserTool({ action: "tabs", op, tabId }, (raw) => {
        const res = raw as { tabs: Array<{ tabId: string; title: string; url: string; active: boolean }>; activeTabId: string | null };
        const summary =
          res.tabs.length === 0
            ? "当前没有打开的浏览器标签页。"
            : res.tabs.map((t) => `- ${t.active ? "*" : " "} [${t.tabId}] ${t.title} (${t.url})`).join("\n");
        return {
          content: [{ type: "text", text: summary }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_request_human",
    {
      title: "请求人工接管浏览器",
      description: descFor("browser_request_human"),
      inputSchema: {
        reason: z.string().min(1).describe("向用户说明需要其手动完成什么（例如登录、验证码、敏感确认）"),
        tabId: z.string().optional().describe("可选标签页 ID"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ reason, tabId }) =>
      runBrowserTool({ action: "request_human", reason, tabId }, (raw) => {
        const res = raw as BrowserActionResult;
        return {
          content: [
            {
              type: "text",
              text: `${res.detail} 请等待用户回复确认完成后再继续后续操作。`,
            },
          ],
          structuredContent: { ...res },
        };
      }),
  );

  if (mode === "codemode") {
    const enabledDefs = collectedDefs.filter((def) => isToolEnabled(def.name));
    const searchSchema = z.object({
      query: z.string().optional().describe("BM25 关键词（如 'diagram'、'gen ui'、'terminal'、'skill'）"),
      tool: z
        .union([z.string(), z.array(z.string())])
        .optional()
        .describe("精确查询一个或多个工具名（返回完整文档与 TypeScript 参数签名）"),
      detail: z
        .enum(["index", "signatures", "full"])
        .optional()
        .describe("输出详略度：index（单行索引）、signatures（默认紧凑签名）、full（完整文档）"),
    });
    const executeSchema = z.object({
      code: z
        .string()
        .describe("异步 JavaScript 函数体源码（无需代码围栏），使用 `await tools.<name>(args)` 调用工具并 `return` 结果"),
      timeoutMs: z
        .number()
        .int()
        .min(250)
        .max(60_000)
        .optional()
        .describe("可选超时毫秒数（默认 30000，上限 60000）"),
    });

    const searchTool = mcp.registerTool(
      "search_tools",
      {
        title: "检索 Studio 工具签名",
        description: STUDIO_SEARCH_TOOLS_DESCRIPTION,
        inputSchema: searchSchema,
        annotations: STUDIO_READONLY_ANNOTATIONS,
      },
      (args) => runStudioSearchTools(enabledDefs, args),
    );
    const executeTool = mcp.registerTool(
      "execute_code",
      {
        title: "Code Mode 沙箱执行",
        description: STUDIO_EXECUTE_CODE_DESCRIPTION,
        inputSchema: executeSchema,
        annotations: STUDIO_READONLY_ANNOTATIONS,
      },
      async (args) =>
        runStudioExecuteCode(enabledDefs, {
          code: args.code,
          timeoutMs: args.timeoutMs,
          scopeKey: String(terminalConversation() ?? "__default__"),
        }),
    );
    tools.set("search_tools", searchTool);
    tools.set("execute_code", executeTool);

    const nativeChars = JSON.stringify(
      enabledDefs.map((d) => ({
        name: d.name,
        description: d.description,
        inputSchema: d.inputSchema,
      })),
    ).length;
    const codemodeChars = JSON.stringify([
      {
        name: "search_tools",
        description: STUDIO_SEARCH_TOOLS_DESCRIPTION,
        inputSchema: toCodemodeJsonSchema(searchSchema),
      },
      {
        name: "execute_code",
        description: STUDIO_EXECUTE_CODE_DESCRIPTION,
        inputSchema: toCodemodeJsonSchema(executeSchema),
      },
    ]).length;
    recordCodemodeSchemaSizes(nativeChars, codemodeChars);
    return { mcp, tools };
  }

  applyToolSwitches(tools);
  return { mcp, tools };
}

/**
 * Attempts to listen on a port. If occupied (EADDRINUSE), increments and tries next port.
 */
async function listenWithCascade(
  server: http.Server,
  startPort: number,
  maxAttempts = 30
): Promise<number> {
  let port = startPort;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: unknown) => {
          server.removeListener("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.removeListener("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, "127.0.0.1");
      });
      return (server.address() as import("node:net").AddressInfo).port;
    } catch (err: unknown) {
      // EADDRINUSE: 有人在监听。EACCES: 端口被别的程序当成"临时端口"占着
      // （Windows 动态端口范围 1024–15000）——两种都换一个号再试。
      const code = err && typeof err === "object" && "code" in err ? (err as { code?: unknown }).code : undefined;
      if (code === "EADDRINUSE" || code === "EACCES") {
        console.warn(`[MCP Server] 端口 ${port} 不可用（${String(code)}），自动顺延到 ${port + 1}...`);
        port++;
      } else {
        throw err;
      }
    }
  }
  throw new Error(`[MCP Server] 无法在端口 ${startPort} 到 ${port} 范围内找到可用端口。`);
}

function rpcError(res: http.ServerResponse, status: number, code: number, message: string): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

function requestMethod(body: unknown): string {
  if (Array.isArray(body)) {
    const methods = body
      .map((entry) =>
        entry && typeof entry === "object" && typeof (entry as { method?: unknown }).method === "string"
          ? ((entry as { method: string }).method)
          : null,
      )
      .filter((method): method is string => method !== null);
    return methods[0] ?? "batch";
  }
  return body && typeof body === "object" && typeof (body as { method?: unknown }).method === "string"
    ? (body as { method: string }).method
    : "unknown";
}

async function readRequestBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.byteLength;
    if (bytes > 4 * 1024 * 1024) throw new Error("MCP request body exceeds 4 MiB");
    chunks.push(buffer);
  }
  if (bytes === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

const SUBSCRIPTION_LISTEN_METHOD = "subscriptions/listen";

async function handleMcpRequest(
  runtime: McpUiRuntime,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  mode: StudioMcpMode,
): Promise<void> {
  if (runtime.stopping) {
    rpcError(res, 503, -32000, "MCP server is stopping");
    return;
  }

  const activeNodeHandler = mode === "codemode" ? runtime.codemodeNodeHandler : runtime.nodeHandler;
  const startedMs = Date.now();
  let body: unknown;
  let method = "unknown";
  let trackingRpcRequest = true;
  let trackingStream = false;
  runtime.activeRequests += 1;
  studioMcpHealth.requestStarted();
  const finishRpcTracking = () => {
    if (!trackingRpcRequest) return;
    trackingRpcRequest = false;
    studioMcpHealth.requestFinished();
    runtime.activeRequests = Math.max(0, runtime.activeRequests - 1);
  };
  try {
    if (req.method === "POST") {
      try {
        body = await readRequestBody(req);
      } catch (err) {
        rpcError(res, 400, -32700, errorMessage(err));
        studioMcpHealth.requestFailed();
        return;
      }
    }
    method = requestMethod(body);
    if (method === SUBSCRIPTION_LISTEN_METHOD) {
      // Modern MCP 2026-07-28 `subscriptions/listen` holds an SSE stream open for
      // the client lifetime. Release the short-lived RPC counter so idle listeners
      // are not misreported as stuck active requests or multi-hour RPC spans.
      finishRpcTracking();
      trackingStream = true;
      runtime.activeStreams += 1;
      await activeNodeHandler(req, res, body);
      if (res.statusCode >= 400) studioMcpHealth.requestFailed();
      return;
    }
    await getObservability().runSpan(
      "autumnflow.mcp.request",
      {
        "autumnflow.mcp.method": method,
        "autumnflow.mcp.transport": "streamable-http",
        "autumnflow.mcp.mode": mode === "codemode" ? "stateless-codemode" : "stateless",
      },
      async () => {
        await activeNodeHandler(req, res, body);
      },
    );
    if (isToolsListRequest(body) && res.statusCode < 400) {
      studioMcpHealth.discovered();
    }
    if (res.statusCode >= 400) studioMcpHealth.requestFailed();
    getObservability().recordMcpRequest({
      method,
      durationMs: Date.now() - startedMs,
      ok: res.statusCode < 400,
    });
  } catch (err) {
    console.error("[MCP Server] Streamable HTTP request error:", err);
    studioMcpHealth.requestFailed();
    if (!res.headersSent && !res.destroyed) rpcError(res, 500, -32603, "Internal MCP error");
    else if (!res.writableEnded) res.end();
  } finally {
    finishRpcTracking();
    if (trackingStream) {
      runtime.activeStreams = Math.max(0, runtime.activeStreams - 1);
    }
  }
}

async function closeRuntime(runtime: McpUiRuntime): Promise<void> {
  runtime.stopping = true;
  try {
    runtime.detachBrowserRelay?.();
    runtime.detachBrowserRelay = null;
  } catch {}
  const stopped = new Promise<void>(resolve => runtime.server.close(() => resolve()));
  await Promise.all([
    runtime.handler.close().catch((err) => {
      console.warn("[MCP Server] Handler close failed:", err);
    }),
    runtime.codemodeHandler.close().catch((err) => {
      console.warn("[MCP Server] Codemode handler close failed:", err);
    }),
  ]);
  runtime.server.closeIdleConnections?.();
  runtime.server.closeAllConnections();
  await stopped;
}

const DEFAULT_MCP_PORT = 25920;

function resolveRequestMcpMode(req: http.IncomingMessage, url: URL): StudioMcpMode {
  const queryMode = url.searchParams.get("mode")?.trim().toLowerCase();
  const headerMode =
    typeof req.headers["x-autumnflow-mcp-mode"] === "string"
      ? req.headers["x-autumnflow-mcp-mode"].trim().toLowerCase()
      : "";
  return queryMode === "codemode" || headerMode === "codemode" ? "codemode" : "native";
}

/** One HTTP listener serving the MCP 2026-07-28 stateless protocol (native + codemode). */
export function startMcpUiServer(preferredPort?: number, options: McpUiServerOptions = {}): Promise<McpServerInfo> {
  return withLifecycle(async () => {
    if (activeRuntime?.info) return activeRuntime.info;
    void options;
    const handler = createMcpHandler(
      () => createMcpUiServer("native").mcp,
      {
        legacy: "stateless",
        responseMode: "auto",
        onerror: (err) => console.error("[MCP Server] Handler error:", err),
      },
    );
    const nodeHandler = toNodeHandler(handler, {
      onerror: (err) => console.error("[MCP Server] Node adapter error:", err),
    });
    const codemodeHandler = createMcpHandler(
      () => createMcpUiServer("codemode").mcp,
      {
        legacy: "stateless",
        responseMode: "auto",
        onerror: (err) => console.error("[MCP Server] Codemode handler error:", err),
      },
    );
    const codemodeNodeHandler = toNodeHandler(codemodeHandler, {
      onerror: (err) => console.error("[MCP Server] Codemode node adapter error:", err),
    });
    const runtime: McpUiRuntime = {
      server: http.createServer(),
      info: null,
      handler,
      nodeHandler,
      codemodeHandler,
      codemodeNodeHandler,
      activeRequests: 0,
      activeStreams: 0,
      stopping: false,
      detachBrowserRelay: null,
    };
    const validateHost = localhostHostValidation();
    const validateOrigin = localhostOriginValidation();
    runtime.server.on("request", (req, res) => {
      if (!validateHost(req, res)) return;
      if (!validateOrigin(req, res)) return;
      const origin = req.headers.origin;
      if (typeof origin === "string") res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, Accept, X-Requested-With, MCP-Protocol-Version, Mcp-Protocol-Version, x-autumnflow-mcp-mode",
      );
      res.setHeader("Access-Control-Expose-Headers", "MCP-Protocol-Version, Mcp-Protocol-Version");
      if (req.method === "OPTIONS") { res.writeHead(204).end(); return; }
      const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = parsedUrl.pathname;
      if (pathname === "/" || pathname === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          name: "studio-ui",
          version: "1.0.0",
          port: runtime.info?.port,
          endpoint: runtime.info?.url,
          codemodeEndpoint: runtime.info?.codemodeUrl,
          protocolVersion: MODERN_PROTOCOL_VERSION,
          supportedProtocolVersions: SUPPORTED_MCP_PROTOCOL_VERSIONS,
          legacyProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
          transport: "streamable-http",
          mode: "stateless",
          activeRequests: runtime.activeRequests,
          activeStreams: runtime.activeStreams,
          browserConnected: isBrowserBridgeConnected(),
          codemode: getCodemodeStats(),
        }));
      } else if (pathname === "/mcp") {
        const credential = req.headers[terminalHeader];
        const requestMode = resolveRequestMcpMode(req, parsedUrl);
        void terminalRequest.run(typeof credential === "string" ? credential : undefined,
          () => handleMcpRequest(runtime, req, res, requestMode));
      } else res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
    });
    try {
      const envPort =
        process.env.MCP_PORT !== undefined && process.env.MCP_PORT.trim() !== ""
          ? Number(process.env.MCP_PORT)
          : undefined;
      const port = preferredPort !== undefined ? preferredPort : (envPort ?? DEFAULT_MCP_PORT);
      const boundPort = await listenWithCascade(runtime.server, port);
      runtime.detachBrowserRelay = await attachBrowserRelay(runtime.server);
      runtime.info = {
        port: boundPort,
        url: `http://127.0.0.1:${boundPort}/mcp`,
        codemodeUrl: `http://127.0.0.1:${boundPort}/mcp?mode=codemode`,
        name: "studio-ui",
        version: "1.0.0",
        protocolVersion: MODERN_PROTOCOL_VERSION,
        supportedProtocolVersions: SUPPORTED_MCP_PROTOCOL_VERSIONS,
        legacyProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
      };
      activeRuntime = runtime;
      console.log(
        `[MCP Server] Studio UI MCP Server running at ${runtime.info.url} (${MODERN_PROTOCOL_VERSION} stateless; legacy ${LATEST_PROTOCOL_VERSION} compatibility)`,
      );
      return runtime.info;
    } catch (err) {
      await closeRuntime(runtime);
      throw err;
    }
  });
}

/** Close the stateless handler and release the listener before permitting a restart. */
export function stopMcpUiServer(): Promise<void> {
  return withLifecycle(async () => {
    const runtime = activeRuntime;
    if (!runtime) return;
    activeRuntime = null;
    await closeRuntime(runtime);
    studioMcpHealth.closed();
    console.log("[MCP Server] Studio UI MCP Server stopped.");
  });
}
